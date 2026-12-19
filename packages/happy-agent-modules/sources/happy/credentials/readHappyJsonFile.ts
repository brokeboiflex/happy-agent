import { readRegularFile } from "../../utils/readRegularFile.js";

/** A login or settings file is a few hundred bytes; anything far larger is not one of them. */
const MAX_HAPPY_JSON_BYTES = 1024 * 1024;

/**
 * One of Happy's small JSON files, such as `access.key` or `settings.json`, parsed, or undefined
 * when it is missing, unreadable, over 1 MB, not UTF-8, not JSON, or not a regular file.
 *
 * Happy CLI owns the files in its home, so anything may stand there. The file is opened without
 * blocking, so a FIFO is refused instead of holding daemon start, a pairing, or a machine
 * registration while it waits for a writer that never comes.
 */
export async function readHappyJsonFile(path: string): Promise<unknown> {
    try {
        const read = await readRegularFile(path, MAX_HAPPY_JSON_BYTES, "refuse");
        if (read.state !== "read") return undefined;
        return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(read.bytes)) as unknown;
    } catch {
        return undefined;
    }
}
