import {
    chmod,
    type FileHandle,
    lstat,
    mkdir,
    open,
    opendir,
    readdir,
    realpath,
    rename,
    rm,
    stat,
    utimes,
} from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";

import type { ComputeHostPolicy } from "../ComputeHostPolicy.js";
import type { ComputeFileStat, ComputeFileSystem } from "../ComputeFileSystem.js";
import { assertCanReadPath } from "../sandbox/assertCanReadPath.js";
import { assertCanWritePath } from "../sandbox/assertCanWritePath.js";
import { resolveFileSystemPath } from "../sandbox/impl/resolveFileSystemPath.js";
import { toComputeFileStat } from "../sandbox/impl/toComputeFileStat.js";

export interface HostFileSystemOptions {
    /** The directory relative paths resolve against, in this machine's own paths. */
    cwd: string;
    environment?: NodeJS.ProcessEnv;
    hostPolicy?: ComputeHostPolicy;
    /** The home directory, used to expand `~` and to bound sensitive host reads. */
    home?: string;
    platform?: NodeJS.Platform;
}

/**
 * The real filesystem on this machine, presented against one fixed working directory.
 *
 * Every read is checked with {@link assertCanReadPath} and every write with
 * {@link assertCanWritePath}, using only the immutable boundary carried by that call.
 */
export function createHostFileSystem(options: HostFileSystemOptions): ComputeFileSystem {
    const cwd = options.cwd;
    const home = options.home ?? homedir();
    const hostPolicy = options.hostPolicy ?? {};
    const resolvePath = (path: string) => resolveFileSystemPath(path, cwd, home);
    const readPathOptions = {
        ...(options.environment === undefined ? {} : { environment: options.environment }),
        homeDirectory: home,
        ...(options.platform === undefined ? {} : { platform: options.platform }),
    };
    const writePathOptions =
        options.environment === undefined ? {} : { environment: options.environment };
    return {
        cwd,
        home,
        async chmod(permissions, path, fileMode) {
            const target = resolvePath(path);
            await assertCanWritePath(cwd, target, permissions, hostPolicy, writePathOptions);
            await chmod(target, fileMode);
        },
        async exists(permissions, path) {
            const target = resolvePath(path);
            await assertCanReadPath(cwd, target, permissions, hostPolicy, readPathOptions);
            try {
                await lstat(target);
                return true;
            } catch (error) {
                if (
                    error instanceof Error &&
                    "code" in error &&
                    ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")
                ) {
                    return false;
                }
                throw error;
            }
        },
        async lstat(permissions, path) {
            const target = resolvePath(path);
            await assertCanReadPath(cwd, target, permissions, hostPolicy, readPathOptions);
            return toComputeFileStat(await lstat(target));
        },
        async lstatMany(permissions, paths) {
            const results: (ComputeFileStat | undefined)[] = [];
            for (let offset = 0; offset < paths.length; offset += 32) {
                const batch = paths.slice(offset, offset + 32);
                results.push(
                    ...(await Promise.all(
                        batch.map(async (path) => {
                            try {
                                return await this.lstat(permissions, path);
                            } catch {
                                return undefined;
                            }
                        }),
                    )),
                );
            }
            return results;
        },
        async mkdir(permissions, path, mkdirOptions) {
            const target = resolvePath(path);
            await assertCanWritePath(cwd, target, permissions, hostPolicy, writePathOptions);
            await mkdir(target, { recursive: mkdirOptions?.recursive ?? false });
        },
        async move(permissions, source, destination) {
            const sourceTarget = resolvePath(source);
            const destinationTarget = resolvePath(destination);
            await assertCanWritePath(cwd, sourceTarget, permissions, hostPolicy, writePathOptions);
            await assertCanWritePath(
                cwd,
                destinationTarget,
                permissions,
                hostPolicy,
                writePathOptions,
            );
            await rename(sourceTarget, destinationTarget);
        },
        async realpath(permissions, path) {
            const target = resolvePath(path);
            await assertCanReadPath(cwd, target, permissions, hostPolicy, readPathOptions);
            return realpath(target);
        },
        async readFile(permissions, path) {
            const target = resolvePath(path);
            await assertCanReadPath(cwd, target, permissions, hostPolicy, readPathOptions);
            return (await readRegularFile(target, READ_FLAGS)).toString("utf8");
        },
        async readFileBuffer(permissions, path, readOptions) {
            const target = resolvePath(path);
            await assertCanReadPath(cwd, target, permissions, hostPolicy, readPathOptions);
            const flags =
                readOptions?.noFollow === true ? READ_WITHOUT_FOLLOWING_FLAGS : READ_FLAGS;
            return readOptions?.maxBytes === undefined
                ? readRegularFile(target, flags)
                : readRegularFileWithLimit(target, readOptions.maxBytes, flags);
        },
        async readdir(permissions, path) {
            const target = resolvePath(path);
            await assertCanReadPath(cwd, target, permissions, hostPolicy, readPathOptions);
            return readdir(target);
        },
        async readdirPage(permissions, path, pageOptions) {
            if (!Number.isSafeInteger(pageOptions.limit) || pageOptions.limit < 0) {
                throw new Error("Directory page limits must be non-negative integers.");
            }
            const target = resolvePath(path);
            await assertCanReadPath(cwd, target, permissions, hostPolicy, readPathOptions);
            const capacity = pageOptions.limit + 1;
            const entries: DirectoryHeapEntry[] = [];
            const after =
                pageOptions.after === undefined ? undefined : Buffer.from(pageOptions.after);
            const directory = await opendir(target);
            for await (const entry of directory) {
                const candidate = { bytes: Buffer.from(entry.name), name: entry.name };
                if (after !== undefined && Buffer.compare(candidate.bytes, after) <= 0) continue;
                addToBoundedMaxHeap(entries, candidate, capacity);
            }
            entries.sort(compareDirectoryHeapEntries);
            const hasMore = entries.length > pageOptions.limit;
            if (hasMore) entries.pop();
            return { entries: entries.map((entry) => entry.name), hasMore };
        },
        async rm(permissions, path, rmOptions) {
            const target = resolvePath(path);
            await assertCanWritePath(cwd, target, permissions, hostPolicy, writePathOptions);
            await rm(target, {
                recursive: rmOptions?.recursive ?? false,
                force: rmOptions?.force ?? false,
            });
        },
        async setModificationTime(permissions, path, mtimeMs) {
            const target = resolvePath(path);
            await assertCanWritePath(cwd, target, permissions, hostPolicy, writePathOptions);
            const time = new Date(mtimeMs);
            await utimes(target, time, time);
        },
        async stat(permissions, path) {
            const target = resolvePath(path);
            await assertCanReadPath(cwd, target, permissions, hostPolicy, readPathOptions);
            return toComputeFileStat(await stat(target));
        },
        async writeFile(permissions, path, content) {
            const target = resolvePath(path);
            await assertCanWritePath(cwd, target, permissions, hostPolicy, writePathOptions);
            await writeRegularFile(target, content);
        },
    };
}

interface DirectoryHeapEntry {
    bytes: Buffer;
    name: string;
}

function compareDirectoryHeapEntries(left: DirectoryHeapEntry, right: DirectoryHeapEntry): number {
    return Buffer.compare(left.bytes, right.bytes);
}

/**
 * Keeps the lexicographically smallest `capacity` names while scanning a directory once.
 *
 * A directory too large to list at once is paged, so only one page plus the sentinel that reveals
 * whether more remain is ever held in memory, rather than sorting the whole directory.
 */
function addToBoundedMaxHeap(
    heap: DirectoryHeapEntry[],
    entry: DirectoryHeapEntry,
    capacity: number,
): void {
    if (heap.length < capacity) {
        heap.push(entry);
        let index = heap.length - 1;
        while (index > 0) {
            const parent = Math.floor((index - 1) / 2);
            if (compareDirectoryHeapEntries(heap[parent]!, heap[index]!) >= 0) break;
            [heap[parent], heap[index]] = [heap[index]!, heap[parent]!];
            index = parent;
        }
        return;
    }
    if (compareDirectoryHeapEntries(entry, heap[0]!) >= 0) return;
    heap[0] = entry;
    let index = 0;
    while (true) {
        const left = index * 2 + 1;
        const right = left + 1;
        if (left >= heap.length) return;
        const larger =
            right < heap.length && compareDirectoryHeapEntries(heap[right]!, heap[left]!) > 0
                ? right
                : left;
        if (compareDirectoryHeapEntries(heap[index]!, heap[larger]!) >= 0) return;
        [heap[index], heap[larger]] = [heap[larger]!, heap[index]!];
        index = larger;
    }
}

/*
 * Every open of a file's contents is non-blocking. Opening a named pipe waits until something opens
 * its other end, so a pipe sitting where a file was expected — an `mcp.toml`, a `happy.toml`, any
 * path an agent names — would otherwise hold the call, and a libuv worker with it, forever. With
 * `O_NONBLOCK` a read opens at once and a write fails at once with `ENXIO`; what was opened is then
 * checked to be a regular file before anything is read or written. The flag changes nothing for a
 * regular file. Windows has neither `O_NONBLOCK` nor `O_NOFOLLOW`, nor named pipes in its
 * filesystem, so there the flags fall back to plain reads and writes.
 */
const NON_BLOCKING = constants.O_NONBLOCK ?? 0;
const READ_FLAGS = constants.O_RDONLY | NON_BLOCKING;
const READ_WITHOUT_FOLLOWING_FLAGS = READ_FLAGS | (constants.O_NOFOLLOW ?? 0);
const WRITE_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | NON_BLOCKING;

/** Reads a whole regular file. */
async function readRegularFile(path: string, flags: number): Promise<Buffer> {
    const file = await open(path, flags);
    try {
        await assertOpenedRegularFile(file, "read", path);
        return await file.readFile();
    } finally {
        await file.close();
    }
}

/**
 * Reads a regular file while refusing to buffer more than the caller allowed.
 *
 * The read stops one byte past the budget so exceeding it is detected without ever holding the
 * whole of an oversized file, which is what a bounded read of untrusted content needs.
 */
async function readRegularFileWithLimit(
    path: string,
    maxBytes: number,
    flags: number,
): Promise<Buffer> {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
        throw new Error("The file read limit must be a non-negative safe integer.");
    }
    const file = await open(path, flags);
    const chunks: Buffer[] = [];
    let length = 0;
    try {
        await assertOpenedRegularFile(file, "read", path);
        while (length <= maxBytes) {
            const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1 - length));
            const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
            if (bytesRead === 0) return Buffer.concat(chunks, length);
            chunks.push(chunk.subarray(0, bytesRead));
            length += bytesRead;
        }
        throw new Error(`Could not read '${path}' because it exceeds ${String(maxBytes)} bytes.`);
    } finally {
        await file.close();
    }
}

/** Replaces a regular file's contents, creating the file when it does not exist. */
async function writeRegularFile(path: string, content: string | Uint8Array): Promise<void> {
    let file: FileHandle;
    try {
        file = await open(path, WRITE_FLAGS, 0o666);
    } catch (error) {
        // A non-blocking open for writing fails with ENXIO only on a special file, such as a pipe
        // nothing is reading.
        if ((error as NodeJS.ErrnoException).code === "ENXIO") {
            throw new Error(`Could not write '${path}' because it is not a regular file.`, {
                cause: error,
            });
        }
        throw error;
    }
    try {
        await assertOpenedRegularFile(file, "write", path);
        await file.writeFile(content);
    } finally {
        await file.close();
    }
}

/**
 * Refuses anything opened that is not a regular file: a named pipe, a socket, or a device.
 *
 * The check asks about the descriptor already open, so nothing can be swapped in between the check
 * and the read or write. A directory is left to the read itself, which fails with the `EISDIR` that
 * callers treat as "no such file".
 */
async function assertOpenedRegularFile(
    file: FileHandle,
    operation: "read" | "write",
    path: string,
): Promise<void> {
    const metadata = await file.stat();
    if (metadata.isFile() || metadata.isDirectory()) return;
    throw new Error(`Could not ${operation} '${path}' because it is not a regular file.`);
}
