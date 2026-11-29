import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import nodePath from "node:path";

/** The largest file a workflow may be given: it is held in memory once to be uploaded. */
export const MAX_COMFYUI_INPUT_BYTES = 64 * 1024 * 1024;
/** How many names are tried before a folder is declared full of them. */
const MAX_NAME_ATTEMPTS = 1000;

/**
 * An absolute path from one a tool was given: absolute already, or beginning with `~/` for the
 * home directory of this machine.
 */
export function comfyuiLocalPath(path: string): string {
    if (path === "~") return os.homedir();
    if (path.startsWith("~/") || path.startsWith("~\\"))
        return nodePath.join(os.homedir(), path.slice(2));
    if (!nodePath.isAbsolute(path))
        throw new Error(
            `"${path}" is not an absolute path. Give the full path, or one beginning with ~/ for the home directory.`,
        );
    return nodePath.normalize(path);
}

/** Refuse a path a workflow cannot be given: one that is missing, not a file, or too large. */
export async function checkComfyuiInput(path: string): Promise<void> {
    const stats = await stat(path).catch(() => undefined);
    if (stats === undefined) throw new Error(`The input file ${path} does not exist.`);
    if (!stats.isFile()) throw new Error(`The input ${path} is not a file.`);
    if (stats.size > MAX_COMFYUI_INPUT_BYTES)
        throw new Error(
            `The input file ${path} is larger than the ${String(MAX_COMFYUI_INPUT_BYTES / 1024 / 1024)} MB a workflow may be given.`,
        );
}

/** The bytes of a regular file a workflow is given. */
export async function readComfyuiInput(path: string): Promise<Buffer> {
    await checkComfyuiInput(path);
    return await readFile(path);
}

export async function sha256OfFile(path: string): Promise<string> {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
    return hash.digest("hex");
}

/** `name.ext`, then `name (2).ext`, `name (3).ext`: the names tried when one is taken. */
function candidate(name: string, attempt: number): string {
    if (attempt === 1) return name;
    const extension = nodePath.extname(name);
    return `${name.slice(0, name.length - extension.length)} (${String(attempt)})${extension}`;
}

/**
 * Put a finished file into `folder` under `name`, or under the next free name beside it when
 * something else already has that one. Nothing is ever replaced. A file that is already there
 * with the same bytes is the same delivery made twice, and is returned as it is, so delivering
 * again after a restart leaves no duplicate.
 */
export async function publishComfyuiFile(
    source: string,
    file: { readonly size: number; readonly sha256: string },
    folder: string,
    name: string,
): Promise<string> {
    await mkdir(folder, { recursive: true });
    for (let attempt = 1; attempt <= MAX_NAME_ATTEMPTS; attempt++) {
        const target = nodePath.join(folder, candidate(name, attempt));
        const existing = await lstat(target).catch(() => undefined);
        if (existing !== undefined) {
            if (
                existing.isFile() &&
                existing.size === file.size &&
                (await sha256OfFile(target)) === file.sha256
            )
                return target;
            continue;
        }
        try {
            // Exclusive, so a file that appeared in the meantime is never written over.
            await copyFile(source, target, constants.COPYFILE_EXCL);
            return target;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
    }
    throw new Error(`${folder} already holds too many files named like ${name}.`);
}
