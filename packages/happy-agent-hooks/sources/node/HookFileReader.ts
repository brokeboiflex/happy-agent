import { stat } from "node:fs/promises";

import { readRegularFile } from "./readRegularFile.js";

/** The largest hook file read, the bound of every Happy Agent configuration file. */
const MAX_HOOK_FILE_BYTES = 1_048_576;

/**
 * Reads files hooks are written in, each parsed again only when its size or modification time
 * changed. A missing file has no hooks; a broken one is reported once per version and contributes
 * nothing, so one bad edit never stops the hooks in the other files. So does anything but a
 * regular file, such as a FIFO, which is never waited on, and a file over the bound.
 */
export class HookFileReader {
    readonly #cache = new Map<string, { readonly stamp: string; readonly parsed: unknown }>();
    readonly #reported = new Set<string>();

    /**
     * What `parse` makes of the file, or undefined when it has no hooks to give. What `parse`
     * throws becomes the report, so it must not repeat the file's text, which may hold secrets.
     */
    async read<Parsed extends { readonly warnings: readonly string[] }>(
        path: string,
        parse: (text: string, label: string) => Parsed | undefined,
        report: (message: string) => void,
    ): Promise<Parsed | undefined> {
        let stamp: string;
        try {
            const info = await stat(path);
            stamp = `${String(info.mtimeMs)}:${String(info.size)}`;
        } catch {
            this.#cache.delete(path);
            return undefined;
        }
        const cached = this.#cache.get(path);
        // One path is always read with the same parser, so what it made is what it makes.
        if (cached?.stamp === stamp) return cached.parsed as Parsed | undefined;
        const reportOnce = (message: string): void => {
            const key = `${path}@${stamp}:${message}`;
            if (this.#reported.has(key)) return;
            this.#reported.add(key);
            report(message);
        };
        let parsed: Parsed | undefined;
        try {
            const text = await readText(path);
            if (text === undefined) {
                this.#cache.delete(path);
                return undefined;
            }
            parsed = parse(text, path);
        } catch (error) {
            reportOnce(`Hooks in ${path} were skipped: ${failureOf(error)}`);
        }
        for (const warning of parsed?.warnings ?? []) reportOnce(warning);
        this.#cache.set(path, { stamp, parsed });
        return parsed;
    }
}

/** The text of one hook file, or undefined when it is not there. */
async function readText(path: string): Promise<string | undefined> {
    const read = await readRegularFile(path, MAX_HOOK_FILE_BYTES, "refuse");
    switch (read.state) {
        case "missing":
            return undefined;
        case "not_a_file":
            throw new Error("it is not a regular file.");
        case "too_large":
            throw new Error(`it is larger than the ${String(MAX_HOOK_FILE_BYTES)}-byte limit.`);
        case "read":
            try {
                return new TextDecoder("utf-8", { fatal: true }).decode(read.bytes);
            } catch {
                throw new Error("it is not valid UTF-8 text.");
            }
    }
}

/** A JSON parser may quote the text around its mistake, so a mistake is only said to be one. */
function failureOf(error: unknown): string {
    if (error instanceof SyntaxError) return "it is not valid JSON.";
    return error instanceof Error ? error.message : String(error);
}
