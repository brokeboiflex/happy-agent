import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { readRegularFile, type RegularFileRead } from "../../utils/readRegularFile.js";

/** What the operating systems write into folders on their own. */
const SYSTEM_FILES = [".DS_Store", "Thumbs.db", "desktop.ini"];

/** An exclude file is a few lines; one far larger is left as it is rather than rewritten. */
const MAX_EXCLUDE_BYTES = 1024 * 1024;

/**
 * Files the operating system leaves in every folder a person opens, such as Finder's
 * `.DS_Store`, differ on every computer: committed, they would conflict between computers on
 * their own. They are excluded in this clone only, so the repository itself stays the person's.
 *
 * Git and the person both write `.git/info/exclude`, so it is read without blocking and only when
 * it is a regular UTF-8 file within the bound. Anything else there, such as a FIFO, which reading
 * or rewriting would wait on forever and hold every later sync and the daemon's shutdown, is left
 * alone, as is a file that would not be rewritten byte for byte.
 */
export async function excludeSystemFiles(clone: string): Promise<void> {
    const exclude = join(clone, ".git", "info", "exclude");
    let read: RegularFileRead;
    try {
        read = await readRegularFile(exclude, MAX_EXCLUDE_BYTES, "refuse");
    } catch {
        // Unreadable reads as empty, as it always did; the write below then fails if it must.
        read = { state: "missing" };
    }
    if (read.state === "not_a_file" || read.state === "too_large") return;
    let current = "";
    if (read.state === "read") {
        try {
            current = new TextDecoder("utf-8", { fatal: true }).decode(read.bytes);
        } catch {
            // Rewriting it from lossy text would replace the person's bytes.
            return;
        }
    }
    const lines = new Set(current.split("\n").map((line) => line.trim()));
    const missing = SYSTEM_FILES.filter((name) => !lines.has(name));
    if (missing.length === 0) return;
    await mkdir(dirname(exclude), { recursive: true });
    const separator = current === "" || current.endsWith("\n") ? "" : "\n";
    await writeFile(exclude, `${current}${separator}${missing.join("\n")}\n`);
}
