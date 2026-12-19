import { constants } from "node:fs";
import { open } from "node:fs/promises";

/** What reading one file on this machine within a byte bound found. */
export type RegularFileRead =
    /** Nothing is at the path, or a file stands where a folder on the way should be. */
    | { readonly state: "missing" }
    /** Something that is not a regular file is there: a folder, a FIFO, a socket, or a device. */
    | { readonly state: "not_a_file"; readonly directory: boolean }
    /** The file holds more than the bound, and the caller wants none of such a file. */
    | { readonly state: "too_large" }
    /**
     * The file's bytes, at most the bound of them; `truncated` when it holds more. `mtimeMs` is
     * when the opened file was last modified.
     */
    | {
          readonly state: "read";
          readonly bytes: Buffer;
          readonly truncated: boolean;
          readonly mtimeMs: number;
      };

/**
 * Read at most `maxBytes` of a regular file on this machine, without ever waiting on anything else.
 *
 * The path is opened without blocking, so a FIFO opens at once and is refused instead of waiting
 * for a writer that never comes, which would hold whatever lock or turn the reader holds forever.
 * Whether it is a regular file is asked of the opened file, so a path swapped after an earlier
 * check cannot slip past it. Memory follows the file's size within the bound, never the bound
 * itself: a small file costs a small buffer, however large the bound.
 *
 * A file holding more than `maxBytes` is `too_large` when `beyond` is `"refuse"`, and read as its
 * first `maxBytes` with `truncated` when it is `"truncate"`; either way no more than one byte past
 * the bound is read. Any other failure to open or read throws the system error, which names the
 * path and never the file's contents.
 */
export async function readRegularFile(
    path: string,
    maxBytes: number,
    beyond: "refuse" | "truncate",
): Promise<RegularFileRead> {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
        throw new RangeError("The file read limit must be a non-negative safe integer.");
    }
    let file: Awaited<ReturnType<typeof open>>;
    try {
        file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") return { state: "missing" };
        // Windows refuses to open a folder at all.
        if (code === "EISDIR") return { state: "not_a_file", directory: true };
        throw error;
    }
    try {
        const stats = await file.stat();
        if (!stats.isFile()) return { state: "not_a_file", directory: stats.isDirectory() };
        if (beyond === "refuse" && stats.size > maxBytes) return { state: "too_large" };
        // One byte past the bound tells a file that holds more from one that fits exactly.
        const limit = maxBytes + 1;
        // One byte past the measured size notices a file that grew; the buffer then grows towards
        // the limit.
        let buffer = Buffer.allocUnsafe(Math.min(stats.size + 1, limit));
        let length = 0;
        while (length < limit) {
            if (length === buffer.byteLength) {
                const grown = Buffer.allocUnsafe(Math.min(length * 2, limit));
                buffer.copy(grown, 0, 0, length);
                buffer = grown;
            }
            const { bytesRead } = await file.read(
                buffer,
                length,
                buffer.byteLength - length,
                length,
            );
            if (bytesRead === 0) break;
            length += bytesRead;
        }
        const { mtimeMs } = stats;
        if (length <= maxBytes) {
            return { state: "read", bytes: buffer.subarray(0, length), truncated: false, mtimeMs };
        }
        return beyond === "refuse"
            ? { state: "too_large" }
            : { state: "read", bytes: buffer.subarray(0, maxBytes), truncated: true, mtimeMs };
    } finally {
        await file.close().catch(() => undefined);
    }
}
