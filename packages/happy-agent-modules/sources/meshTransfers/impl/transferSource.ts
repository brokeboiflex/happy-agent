import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import nodePath from "node:path";
import {
    MAX_TRANSFER_ENTRIES,
    type MeshTransferManifestEntry,
    type MeshTransferRefusalCode,
} from "../MeshTransfer.js";
import { isTransferPathInside } from "./transferPaths.js";
import {
    evaluateTransferPath,
    transferDeniedLocation,
    type TransferPolicy,
} from "./transferPolicy.js";

/** A transfer procedure that cannot be answered, with the code and sentence its caller is told. */
export class TransferRefusal extends Error {
    readonly code: MeshTransferRefusalCode;
    constructor(code: MeshTransferRefusalCode, message: string) {
        super(message);
        this.name = "TransferRefusal";
        this.code = code;
    }
}

/** A file or folder a peer may read, resolved through every link. */
export interface TransferSource {
    /** The real absolute path of the file or folder. */
    readonly root: string;
    /** Its name: the first name of every listed entry. */
    readonly name: string;
    readonly kind: "file" | "directory";
}
export interface TransferListing {
    readonly entries: MeshTransferManifestEntry[];
    readonly totalBytes: number;
    readonly skipped: { links: number; denied: number };
}
export interface TransferFileExpectation {
    readonly size: number;
    readonly mtimeMs: number;
}

/**
 * An absolute path from what a person or agent wrote: `~` and `~/…` name the home directory of
 * the machine that owns the path, so one node can name a place on another without knowing where
 * its home is. Anything else must already be absolute.
 */
export function expandTransferLocation(location: string, home: string): string {
    if (location === "~") return home;
    if (location.startsWith("~/") || location.startsWith("~\\"))
        return nodePath.join(home, location.slice(2));
    if (!nodePath.isAbsolute(location))
        throw new TransferRefusal(
            "invalid_path",
            `"${location}" is not an absolute path. Give the full path, or one beginning with ~/ for the home directory of the node it is on.`,
        );
    return nodePath.normalize(location);
}

/** Resolve what a peer asked for, and refuse what the policy keeps from it. */
export async function resolveTransferSource(
    location: string,
    home: string,
    policy: TransferPolicy,
): Promise<TransferSource> {
    const asked = expandTransferLocation(location, home);
    // The answer is the same whether a denied path exists or not: nothing is looked at first.
    const lexical = evaluateTransferPath(policy, asked);
    if (!lexical.allowed && lexical.code === "denied")
        throw new TransferRefusal("denied", lexical.message);
    let root: string;
    try {
        root = await realpath(asked);
    } catch (error) {
        // Outside the shared folders, whether something exists is not this peer's to learn.
        if (!lexical.allowed) throw new TransferRefusal("denied", lexical.message);
        throw readFailure(error, asked);
    }
    const decision = evaluateTransferPath(policy, root);
    if (!decision.allowed) throw new TransferRefusal("denied", decision.message);
    const name = nodePath.basename(root);
    if (name === "")
        throw new TransferRefusal("invalid_path", `${root} is a whole volume, not a folder.`);
    const stats = await lstat(root).catch((error: unknown) => {
        throw readFailure(error, root);
    });
    if (stats.isFile()) return { root, name, kind: "file" };
    if (stats.isDirectory()) return { root, name, kind: "directory" };
    throw new TransferRefusal("unsupported_type", `${root} is neither a file nor a folder.`);
}

/**
 * List a source in a fixed order: each folder before what is in it, names in code-point order.
 * Links and special files are left out rather than followed, since a link can lead anywhere, and
 * a denied location inside the folder is left out with everything below it.
 */
export async function listTransferSource(
    source: TransferSource,
    policy: TransferPolicy,
    signal?: AbortSignal,
): Promise<TransferListing> {
    const entries: MeshTransferManifestEntry[] = [];
    const skipped = { links: 0, denied: 0 };
    let totalBytes = 0;
    const add = (entry: MeshTransferManifestEntry): void => {
        if (entries.length >= MAX_TRANSFER_ENTRIES)
            throw new TransferRefusal(
                "too_many_files",
                `${source.root} holds more than ${String(MAX_TRANSFER_ENTRIES)} files and folders. Transfer it in parts, or as one archive.`,
            );
        entries.push(entry);
    };
    const addFile = async (absolute: string, path: string): Promise<void> => {
        const stats = await lstat(absolute);
        add({
            kind: "file",
            path,
            size: stats.size,
            mtimeMs: Math.floor(stats.mtimeMs),
            ...(process.platform === "win32" ? {} : { mode: stats.mode & 0o777 }),
        });
        totalBytes += stats.size;
    };
    if (source.kind === "file") {
        await addFile(source.root, source.name);
        return { entries, totalBytes, skipped };
    }
    // Folders still to read, deepest last so the listing stays in depth-first order.
    const pending: Array<{ absolute: string; path: string }> = [
        { absolute: source.root, path: source.name },
    ];
    while (pending.length > 0) {
        signal?.throwIfAborted();
        const folder = pending.pop()!;
        add({ kind: "directory", path: folder.path });
        const children = await readdir(folder.absolute, { withFileTypes: true });
        children.sort((left, right) =>
            left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
        );
        const folders: Array<{ absolute: string; path: string }> = [];
        for (const child of children) {
            const absolute = nodePath.join(folder.absolute, child.name);
            const path = `${folder.path}/${child.name}`;
            if (!child.isFile() && !child.isDirectory()) {
                skipped.links++;
                continue;
            }
            if (transferDeniedLocation(policy, absolute) !== undefined) {
                skipped.denied++;
                continue;
            }
            if (child.isDirectory()) folders.push({ absolute, path });
            else await addFile(absolute, path);
        }
        pending.push(...folders.reverse());
    }
    return { entries, totalBytes, skipped };
}

/**
 * The real path of one listed file. The entry must begin with the source's own name and stay
 * inside it once every link on the way is resolved, and the policy is asked again about where it
 * really is: a listing never names a link, so a request that reaches one did not come from it.
 */
export async function resolveTransferFile(
    source: TransferSource,
    file: string,
    policy: TransferPolicy,
): Promise<string> {
    const segments = file.split("/");
    if (
        segments[0] !== source.name ||
        segments.some(
            (name) => name === "" || name === "." || name === ".." || name.includes("\u0000"),
        ) ||
        (process.platform === "win32" && segments.some((name) => /[\\:]/u.test(name))) ||
        (source.kind === "file" && segments.length !== 1)
    )
        throw new TransferRefusal("invalid_path", `"${file}" is not an entry of ${source.root}.`);
    const candidate = nodePath.join(source.root, ...segments.slice(1));
    let real: string;
    try {
        real = await realpath(candidate);
    } catch (error) {
        throw readFailure(error, candidate);
    }
    if (!isTransferPathInside(real, source.root, policy.platform))
        throw new TransferRefusal("denied", `"${file}" leads outside ${source.root}.`);
    const decision = evaluateTransferPath(policy, real);
    if (!decision.allowed) throw new TransferRefusal("denied", decision.message);
    return real;
}

/** Read exactly `length` bytes at `offset`, from the file the listing described. */
export async function readTransferChunk(
    absolute: string,
    offset: number,
    length: number,
    expected: TransferFileExpectation,
): Promise<Buffer> {
    let handle: Awaited<ReturnType<typeof open>>;
    try {
        handle = await open(absolute, "r");
    } catch (error) {
        throw readFailure(error, absolute);
    }
    try {
        assertUnchanged(await handle.stat(), expected, absolute);
        if (offset + length > expected.size)
            throw new TransferRefusal("invalid_path", "The range lies outside the file.");
        const buffer = Buffer.allocUnsafe(length);
        let filled = 0;
        while (filled < length) {
            const { bytesRead } = await handle.read(
                buffer,
                filled,
                length - filled,
                offset + filled,
            );
            if (bytesRead === 0) throw changed(absolute);
            filled += bytesRead;
        }
        return buffer;
    } finally {
        await handle.close().catch(() => undefined);
    }
}

/**
 * The SHA-256 of a file, or of its first `length` bytes, read as a stream. The file is checked
 * against the listing before and after, so a hash is never given for a file that moved under it.
 */
export async function hashTransferFile(
    absolute: string,
    length: number | undefined,
    expected: TransferFileExpectation | undefined,
    signal?: AbortSignal,
): Promise<string> {
    const before = await lstat(absolute).catch((error: unknown) => {
        throw readFailure(error, absolute);
    });
    if (!before.isFile())
        throw new TransferRefusal("unsupported_type", `${absolute} is not a regular file.`);
    if (expected !== undefined) assertUnchanged(before, expected, absolute);
    const bytes = length ?? before.size;
    const hash = createHash("sha256");
    if (bytes > 0)
        await new Promise<void>((resolve, reject) => {
            const stream = createReadStream(absolute, { start: 0, end: bytes - 1, signal });
            stream.on("data", (chunk) => {
                hash.update(chunk);
            });
            stream.on("error", (error) => reject(readFailure(error, absolute)));
            stream.on("end", resolve);
        });
    if (expected !== undefined) assertUnchanged(await lstat(absolute), expected, absolute);
    return hash.digest("hex");
}

function assertUnchanged(
    stats: { isFile(): boolean; size: number; mtimeMs: number },
    expected: TransferFileExpectation,
    absolute: string,
): void {
    if (
        !stats.isFile() ||
        stats.size !== expected.size ||
        Math.floor(stats.mtimeMs) !== expected.mtimeMs
    )
        throw changed(absolute);
}

function changed(absolute: string): TransferRefusal {
    return new TransferRefusal(
        "changed",
        `${absolute} changed on the sending node while it was being transferred.`,
    );
}

/** A file system error as the sentence a peer is told; other errors pass through. */
function readFailure(error: unknown, absolute: string): unknown {
    if (error instanceof TransferRefusal) return error;
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR")
        return new TransferRefusal("not_found", `${absolute} does not exist on that node.`);
    if (code === "EACCES" || code === "EPERM")
        return new TransferRefusal(
            "denied",
            `That node's operating system refused to read ${absolute}.`,
        );
    if (code === "ABORT_ERR") return error;
    return new TransferRefusal(
        "io_error",
        `${absolute} could not be read on that node${code === undefined ? "" : ` (${code})`}.`,
    );
}
