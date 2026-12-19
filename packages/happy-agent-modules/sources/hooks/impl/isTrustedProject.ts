import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Whether a folder is, or is inside, one the person trusted with project hooks. A folder counts as
 * trusted when it is inside a listed folder either as the path it was opened at or as the real
 * folder it is, so what looks trusted is trusted: a listed path written through a link trusts its
 * project, and so does a folder reached through a link inside a trusted project. Only that link's
 * own path extends trust; the folder it points to, opened at its own place, is not trusted. A
 * folder that does not exist trusts nothing, and a relative entry matches nothing.
 */
export async function isTrustedProject(cwd: string, trusted: readonly string[]): Promise<boolean> {
    const folder = await realFolder(cwd);
    if (folder === undefined) return false;
    const opened = resolve(cwd);
    for (const entry of trusted) {
        const expanded =
            entry === "~" || entry.startsWith("~/") ? join(homedir(), entry.slice(1)) : entry;
        if (!isAbsolute(expanded)) continue;
        if (isWithin(resolve(expanded), opened)) return true;
        const root = await realFolder(expanded);
        if (root !== undefined && isWithin(root, folder)) return true;
    }
    return false;
}

function isWithin(root: string, folder: string): boolean {
    const path = relative(root, folder);
    return path === "" || (path.split(sep)[0] !== ".." && !isAbsolute(path));
}

async function realFolder(path: string): Promise<string | undefined> {
    try {
        return await realpath(path);
    } catch {
        return undefined;
    }
}
