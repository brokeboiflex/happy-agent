import type { Context } from "@steve.kite/stdlib";

import { readRegularFile } from "../../utils/readRegularFile.js";

/**
 * Read one bounded global-instructions document, treating non-file paths as absent.
 *
 * Anything but a regular file, such as a FIFO, is absent without being waited on, and memory
 * follows the document's size within the bound.
 */
export async function readGlobalInstructions(
    _ctx: Context,
    path: string,
    maxBytes: number,
): Promise<string | undefined> {
    // Four extra bytes are enough to finish the UTF-8 code point crossing the byte bound.
    // Returning that first complete code point gives the module its oversize sentinel without
    // ever decoding a partial character as U+FFFD.
    const read = await readRegularFile(path, maxBytes + 4, "truncate");
    if (read.state !== "read") return undefined;
    const bytes = read.bytes;
    if (bytes.byteLength <= maxBytes) return bytes.toString("utf8");

    const decoder = new TextDecoder("utf-8");
    const prefix = decoder.decode(bytes.subarray(0, maxBytes), { stream: true });
    const boundary = decoder.decode(bytes.subarray(maxBytes), { stream: true });
    const nextCodePoint = boundary[Symbol.iterator]().next().value as string | undefined;
    if (nextCodePoint === undefined) return prefix;

    const candidate = `${prefix}${nextCodePoint}`;
    // The reader schema permits one extra JS character. A supplementary code point after an
    // all-ASCII prefix occupies two UTF-16 code units, so use an ASCII sentinel instead; either
    // sentinel is beyond maxBytes and is removed by the module's byte truncation.
    return candidate.length <= maxBytes + 1 ? candidate : `${prefix}x`;
}
