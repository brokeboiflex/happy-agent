import type { PlatformPath } from "node:path";

import { computePermissions, type Compute } from "@slopus/happy-agent-compute";

import { MAX_FOLDER_LISTING_ENTRIES, MAX_FOLDER_LISTING_NAMES } from "../ProjectFolderListing.js";

const PRODUCT = computePermissions("full_access");
/** Paths inspected per filesystem call. */
const STAT_BATCH = 256;

/** A folder directly inside the listed one, before it is matched against the catalog. */
export interface FolderListingEntry {
    readonly name: string;
    readonly path: string;
    readonly git: boolean;
}

/**
 * The folders directly inside `folder` on `machine`: directories and symbolic links that resolve
 * to one, without names beginning with `.`, sorted case-insensitively and capped. `truncated` says
 * the folder held more than was returned, either past the entry cap or past the names a listing
 * reads at all. A failure reading `folder` itself is the caller's; an entry that cannot be
 * inspected is left out.
 */
export async function listFolderEntries(
    machine: Compute,
    paths: PlatformPath,
    folder: string,
    unprobed: ReadonlySet<string> = new Set(),
): Promise<{ readonly entries: readonly FolderListingEntry[]; readonly truncated: boolean }> {
    // One bounded page: a backend reads the whole directory for every page it serves, so asking
    // for the cap at once reads it once.
    const page = await machine.fs.readdirPage(PRODUCT, folder, {
        limit: MAX_FOLDER_LISTING_NAMES,
    });
    let truncated = page.hasMore;
    const names = page.entries.filter((name) => !name.startsWith("."));

    const folders: string[] = [];
    for (let offset = 0; offset < names.length; offset += STAT_BATCH) {
        const batch = names.slice(offset, offset + STAT_BATCH);
        const stats = await machine.fs.lstatMany(
            PRODUCT,
            batch.map((name) => paths.join(folder, name)),
        );
        const resolved = await Promise.all(
            batch.map(async (name, index) => {
                const stat = stats[index];
                if (stat === undefined) return false;
                if (stat.isDirectory) return true;
                if (!stat.isSymbolicLink) return false;
                try {
                    return (await machine.fs.stat(PRODUCT, paths.join(folder, name))).isDirectory;
                } catch {
                    // A link to nothing, or to somewhere unreadable, is not a folder to offer.
                    return false;
                }
            }),
        );
        batch.forEach((name, index) => {
            if (resolved[index] === true) folders.push(name);
        });
    }

    folders.sort(byNameIgnoringCase);
    if (folders.length > MAX_FOLDER_LISTING_ENTRIES) truncated = true;
    const kept = folders.slice(0, MAX_FOLDER_LISTING_ENTRIES);

    const entries: FolderListingEntry[] = [];
    for (let offset = 0; offset < kept.length; offset += STAT_BATCH) {
        const batch = kept.slice(offset, offset + STAT_BATCH);
        // Looking inside an unprobed folder could raise a privacy prompt on the machine, so its
        // `git` stays false rather than asking for access merely to list its parent.
        const probed = batch.filter((name) => !unprobed.has(name));
        const gitEntries = await machine.fs.lstatMany(
            PRODUCT,
            probed.map((name) => paths.join(folder, name, ".git")),
        );
        const git = new Set(probed.filter((_, index) => gitEntries[index] !== undefined));
        for (const name of batch) {
            entries.push({ name, path: paths.join(folder, name), git: git.has(name) });
        }
    }
    return { entries, truncated };
}

/**
 * The folders in a macOS home whose contents the system guards with a privacy prompt. Listing the
 * home never looks inside them; browsing into one is the person's own request and may prompt.
 */
export const PRIVACY_GUARDED_HOME_FOLDERS: ReadonlySet<string> = new Set([
    "Applications",
    "Desktop",
    "Documents",
    "Downloads",
    "Library",
    "Movies",
    "Music",
    "Pictures",
]);

/** Case-insensitive, with names differing only in case kept in a stable order. */
function byNameIgnoringCase(left: string, right: string): number {
    const a = left.toLowerCase();
    const b = right.toLowerCase();
    if (a !== b) return a < b ? -1 : 1;
    return left < right ? -1 : left > right ? 1 : 0;
}
