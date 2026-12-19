import { readdir, realpath, stat } from "node:fs/promises";
import { basename, join } from "node:path";

/** The most folders one count walks; past it the count stops and says it is partial. */
const MAX_SCANNED_FOLDERS = 10_000;
/** How long one count may take before it stops and says it is partial. */
const MAX_SCAN_MS = 10_000;

/** One skill a count found. */
export interface ScannedSkill {
    /** The name of the folder holding it. */
    readonly name: string;
    /** Its `SKILL.md` by canonical path, as skill discovery and the global skills catalog name it. */
    readonly document: string;
}

/** What a skill folder held when it was counted. */
export interface SkillFolderScan {
    /** Whether the path is a folder. */
    readonly exists: boolean;
    /** Every folder below it that holds a `SKILL.md`, in walk order. */
    readonly skills: readonly ScannedSkill[];
    /** Set when the folder could not be read, or was too large to walk completely. */
    readonly problem?: "unreadable" | "incomplete";
}

/**
 * Find the skills in one container folder the way agent skill discovery walks it: every folder
 * below the root holding a regular `SKILL.md` is a skill, dot-folders and `node_modules` are
 * passed by, and linked folders are followed once, at their target. A skill is named after its
 * folder rather than by its frontmatter, which the skills module parses; the two agree whenever a
 * skill's `name` matches its folder. The walk is bounded in folders and time, because it only
 * feeds a status report.
 */
export async function scanSkillFolder(root: string): Promise<SkillFolderScan> {
    let canonicalRoot: string;
    try {
        if (!(await stat(root)).isDirectory()) return { exists: false, skills: [] };
        canonicalRoot = await realpath(root);
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return code === "ENOENT" || code === "ENOTDIR"
            ? { exists: false, skills: [] }
            : { exists: true, skills: [], problem: "unreadable" };
    }
    const deadline = Date.now() + MAX_SCAN_MS;
    // Every walked folder by its canonical path, as discovery tracks them, so a link to a folder
    // the walk also reaches directly is one skill, not two. Starting at the canonical root keeps
    // each child's joined path canonical; only links need resolving.
    const visited = new Set([canonicalRoot]);
    const folders = [canonicalRoot];
    const skills: ScannedSkill[] = [];
    for (let index = 0; index < folders.length; index += 1) {
        if (index >= MAX_SCANNED_FOLDERS || Date.now() > deadline) {
            return { exists: true, skills, problem: "incomplete" };
        }
        const folder = folders[index]!;
        let entries;
        try {
            entries = await readdir(folder, { withFileTypes: true });
        } catch {
            if (index === 0) return { exists: true, skills: [], problem: "unreadable" };
            continue;
        }
        for (const entry of entries) {
            if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
            const path = join(folder, entry.name);
            if (entry.isDirectory()) {
                if (visited.has(path)) continue;
                visited.add(path);
                folders.push(path);
            } else if (entry.isFile()) {
                // A SKILL.md directly in the root belongs to no skill: the root only holds them.
                if (entry.name === "SKILL.md" && index > 0) {
                    skills.push({ name: basename(folder), document: path });
                }
            } else if (entry.isSymbolicLink()) {
                try {
                    if (!(await stat(path)).isDirectory()) continue;
                    const target = await realpath(path);
                    if (visited.has(target)) continue;
                    visited.add(target);
                    // Discovery walks a linked folder at its target, and names it from there.
                    folders.push(target);
                } catch {
                    // A dangling or unreadable link hides nothing else.
                }
            }
        }
    }
    return { exists: true, skills };
}
