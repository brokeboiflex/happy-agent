import { readRegularFile } from "../../utils/readRegularFile.js";

/**
 * Read one bounded security document.
 *
 * A security policy is prompt text, so it is read whole up to `maxBytes` and decoded as UTF-8 at
 * exactly that byte bound — the caller's budget is a budget on the prompt, not on the file. A file
 * that is not there, or a path that is not a regular file at all, such as a folder or a FIFO, is an
 * absent document rather than a failure, and is never waited on; every other read error
 * propagates, so a caller can refuse to act on a policy it could not read instead of acting on
 * half of one. A document with nothing but whitespace in it is the same as no document. Memory
 * follows the document's size within the bound.
 */
export async function readSecurityDocument(
    path: string,
    maxBytes: number,
): Promise<string | undefined> {
    const read = await readRegularFile(path, maxBytes, "truncate");
    if (read.state !== "read") return undefined;
    const text = read.bytes.toString("utf8");
    return text.trim().length > 0 ? text : undefined;
}
