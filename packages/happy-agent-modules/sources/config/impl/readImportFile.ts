import { constants } from "node:fs";
import { open } from "node:fs/promises";

/** What reading one imported file found. */
export type ImportFile =
    | { readonly state: "missing" }
    | { readonly state: "too_large" }
    | { readonly state: "unreadable" }
    | { readonly state: "not_utf8" }
    | { readonly state: "read"; readonly text: string };

/**
 * Read one of another tool's user-level files as UTF-8, refusing anything over `maxBytes`.
 *
 * A path that is not there, or that names a folder, is a missing file rather than a failure: the
 * person simply does not use that part of the tool. Anything else that is not a regular file, such
 * as a FIFO, is unreadable and is never waited on. Memory follows the file's size, not the bound,
 * and the text is decoded strictly: invalid bytes would become three-byte replacement characters,
 * text larger than the file that was measured.
 */
export async function readImportFile(path: string, maxBytes: number): Promise<ImportFile> {
    let handle: Awaited<ReturnType<typeof open>>;
    try {
        // Non-blocking, so a FIFO opens at once and is refused below instead of waiting for a writer.
        handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    } catch (error) {
        return isMissing(error) ? { state: "missing" } : { state: "unreadable" };
    }
    let bytes: Buffer;
    try {
        const stats = await handle.stat();
        if (stats.isDirectory()) return { state: "missing" };
        if (!stats.isFile()) return { state: "unreadable" };
        if (stats.size > maxBytes) return { state: "too_large" };
        // One byte past the measured size notices a file that grew; it then grows to the bound.
        let buffer = Buffer.allocUnsafe(stats.size + 1);
        let length = 0;
        for (;;) {
            if (length === buffer.byteLength) {
                if (length > maxBytes) return { state: "too_large" };
                const grown = Buffer.allocUnsafe(Math.min(length * 2, maxBytes + 1));
                buffer.copy(grown, 0, 0, length);
                buffer = grown;
            }
            const { bytesRead } = await handle.read(
                buffer,
                length,
                buffer.byteLength - length,
                length,
            );
            if (bytesRead === 0) break;
            length += bytesRead;
        }
        bytes = buffer.subarray(0, length);
    } catch (error) {
        return isMissing(error) ? { state: "missing" } : { state: "unreadable" };
    } finally {
        await handle.close().catch(() => undefined);
    }
    try {
        return { state: "read", text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
    } catch {
        return { state: "not_utf8" };
    }
}

function isMissing(error: unknown): boolean {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR";
}
