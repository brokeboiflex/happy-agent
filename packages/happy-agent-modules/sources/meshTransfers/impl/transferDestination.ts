import { createHash, type Hash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, realpath } from "node:fs/promises";
import nodePath from "node:path";
import { isTransferPathInside } from "./transferPaths.js";
import { evaluateTransferPath, type TransferPolicy } from "./transferPolicy.js";
import { expandTransferLocation, TransferRefusal } from "./transferSource.js";

/**
 * The folder a transfer writes into, created if it is missing and resolved through every link.
 * The policy is asked about where the folder really is: the part of the path that exists is
 * resolved first, so a link on the way cannot carry the transfer somewhere it may not write.
 */
export async function resolveTransferDestination(
    location: string,
    home: string,
    policy: TransferPolicy,
): Promise<string> {
    const asked = expandTransferLocation(location, home);
    // A denied place is refused by its name alone, before anything there is looked at.
    const lexical = evaluateTransferPath(policy, asked);
    if (!lexical.allowed && lexical.code === "denied")
        throw new TransferRefusal("denied", lexical.message);
    // Walk up to the deepest folder that exists; what is below it is still only a name.
    let existing = asked;
    const missing: string[] = [];
    for (;;) {
        const stats = await lstat(existing).catch(() => undefined);
        if (stats !== undefined) break;
        const parent = nodePath.dirname(existing);
        if (parent === existing)
            throw new TransferRefusal("not_found", `No part of ${asked} exists on this node.`);
        missing.unshift(nodePath.basename(existing));
        existing = parent;
    }
    const resolved = nodePath.join(await realpath(existing), ...missing);
    const decision = evaluateTransferPath(policy, resolved);
    if (!decision.allowed) throw new TransferRefusal("denied", decision.message);
    await mkdir(resolved, { recursive: true });
    const real = await realpath(resolved);
    if (!(await lstat(real)).isDirectory())
        throw new TransferRefusal("invalid_path", `${real} is not a folder.`);
    return real;
}

/**
 * Makes the folders a transfer writes below its destination, one level at a time. A level that
 * already exists must be a real folder: a link there could lead outside the destination, so it is
 * refused rather than followed. Folders it has already checked are remembered.
 */
export class TransferFolders {
    readonly #root: string;
    readonly #platform: NodeJS.Platform;
    readonly #known = new Set<string>();

    /** `root` is the destination folder, already resolved and allowed. */
    constructor(root: string, platform: NodeJS.Platform = process.platform) {
        this.#root = root;
        this.#platform = platform;
    }

    /** The absolute path for `segments` below the destination; nothing is created. */
    path(segments: readonly string[]): string {
        const target = nodePath.join(this.#root, ...segments);
        if (!isTransferPathInside(target, this.#root, this.#platform))
            throw new Error(`${target} lies outside ${this.#root}.`);
        return target;
    }

    /** Make sure the folder `segments` names exists and is a folder, and return its path. */
    async ensure(segments: readonly string[]): Promise<string> {
        let current = this.#root;
        for (let depth = 0; depth < segments.length; depth++) {
            current = this.path(segments.slice(0, depth + 1));
            if (this.#known.has(current)) continue;
            let stats = await lstat(current).catch(() => undefined);
            if (stats === undefined) {
                await mkdir(current).catch((error: NodeJS.ErrnoException) => {
                    // Another file of the same transfer may have made it a moment ago.
                    if (error.code !== "EEXIST") throw error;
                });
                stats = await lstat(current);
            }
            if (!stats.isDirectory())
                throw new Error(
                    stats.isSymbolicLink()
                        ? `${current} is a link, and a transfer never writes through one.`
                        : `${current} exists and is not a folder.`,
                );
            this.#known.add(current);
        }
        return current;
    }
}

/**
 * Where a file is written until it is whole and checked. The name carries the transfer, so two
 * transfers to one place never share a partial file, and a transfer finds its own again after an
 * interruption.
 */
export function transferPartPath(target: string, transferId: string): string {
    const name = nodePath.basename(target);
    const suffix = `.${transferId}.part`;
    const part =
        Buffer.byteLength(name) + suffix.length <= 255
            ? `${name}${suffix}`
            : `${createHash("sha256").update(name).digest("hex").slice(0, 32)}${suffix}`;
    return nodePath.join(nodePath.dirname(target), part);
}

/**
 * Feed the first `length` bytes of a local file into `hash`, as a stream. Used to take up a
 * running hash where a partial file ends, and to compare a file that is already there.
 */
export async function hashLocalBytes(
    hash: Hash,
    path: string,
    length: number,
    signal?: AbortSignal,
): Promise<void> {
    if (length <= 0) return;
    await new Promise<void>((resolve, reject) => {
        const stream = createReadStream(path, { start: 0, end: length - 1, signal });
        let read = 0;
        stream.on("data", (chunk) => {
            read += chunk.length;
            hash.update(chunk);
        });
        stream.on("error", reject);
        stream.on("end", () => {
            if (read === length) resolve();
            else reject(new Error(`${path} is shorter than expected.`));
        });
    });
}
