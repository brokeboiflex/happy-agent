import nodePath from "node:path";

/** The longest relative path a manifest entry may carry, in characters. */
export const MAX_TRANSFER_PATH_LENGTH = 4096;
/** The longest single name most file systems accept, in UTF-8 bytes. */
const MAX_SEGMENT_BYTES = 255;

/** The characters Windows forbids in a name, besides the control characters below a space. */
const WINDOWS_ILLEGAL = new Set('<>:"|?*\\');
/** `CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`, and the console handles. */
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)$/iu;

export type SanitizedTransferPath =
    | {
          readonly ok: true;
          /** The relative path to write under the destination, with `/` between names. */
          readonly path: string;
          readonly segments: readonly string[];
          /** Whether any name had to change to be legal on the receiving platform. */
          readonly changed: boolean;
      }
    | { readonly ok: false; readonly reason: string };

/** The path rules of the platform that receives the files; tests name another platform's. */
export function transferPathModule(platform: NodeJS.Platform): nodePath.PlatformPath {
    return platform === "win32" ? nodePath.win32 : nodePath.posix;
}

/** macOS and Windows volumes fold letter case by default; Linux ones do not. */
export function transferFoldsCase(platform: NodeJS.Platform): boolean {
    return platform === "win32" || platform === "darwin";
}

/**
 * Turn one POSIX relative path from the wire into names the receiving platform can write.
 *
 * Anything that could leave the destination is refused outright, on every platform: an absolute
 * path, an empty, `.` or `..` name, a NUL, and a bare drive letter. On Windows a name that begins
 * with a drive letter is refused too, since `C:name` addresses another volume or a stream. Names
 * that are merely illegal on Windows are made legal instead, so a folder from a Mac still arrives
 * whole: the characters `< > : " | ? * \` and control characters become `_`, a reserved device
 * name such as `CON` or `LPT1.txt` gets a leading `_`, and a trailing space or period is replaced
 * by a trailing `_`.
 */
export function sanitizeTransferPath(
    wirePath: string,
    platform: NodeJS.Platform,
): SanitizedTransferPath {
    if (wirePath.length === 0) return refuse("The path is empty.");
    if (wirePath.length > MAX_TRANSFER_PATH_LENGTH) return refuse("The path is too long.");
    if (wirePath.includes("\u0000")) return refuse("The path contains a NUL character.");
    if (wirePath.startsWith("/")) return refuse("The path is absolute.");
    const segments: string[] = [];
    let changed = false;
    for (const name of wirePath.split("/")) {
        if (name === "") return refuse("The path has an empty name in it.");
        if (name === "." || name === "..") return refuse(`The path contains "${name}".`);
        if (/^[A-Za-z]:$/u.test(name)) return refuse(`The path contains the drive "${name}".`);
        let safe = name;
        if (platform === "win32") {
            if (/^[A-Za-z]:/u.test(name))
                return refuse(`The name "${name}" begins with a drive letter.`);
            if (name.startsWith("\\\\") || name.startsWith("\\"))
                return refuse(`The name "${name}" is an absolute Windows path.`);
            safe = sanitizeWindowsName(name);
        }
        if (Buffer.byteLength(safe) > MAX_SEGMENT_BYTES)
            return refuse(`The name "${name.slice(0, 48)}…" is too long.`);
        if (safe !== name) changed = true;
        segments.push(safe);
    }
    return { ok: true, path: segments.join("/"), segments, changed };
}

function refuse(reason: string): SanitizedTransferPath {
    return { ok: false, reason };
}

/** One name, made legal for Windows. Never returns an empty, `.` or `..` name. */
export function sanitizeWindowsName(name: string): string {
    let safe = "";
    for (const character of name)
        safe +=
            WINDOWS_ILLEGAL.has(character) || character.codePointAt(0)! < 0x20 ? "_" : character;
    const trimmed = safe.replace(/[ .]+$/u, "");
    if (trimmed !== safe) safe = `${trimmed}_`;
    // Windows reserves a device name whatever follows its first period: `NUL.tar.gz` is `NUL`.
    const base = safe.split(".", 1)[0]!.trimEnd();
    if (WINDOWS_RESERVED.test(base)) safe = `_${safe}`;
    return safe === "" ? "_" : safe;
}

/** What two names are compared by on a volume that folds case and Unicode composition. */
export function transferCollisionKey(path: string, platform: NodeJS.Platform): string {
    const composed = path.normalize("NFC");
    return transferFoldsCase(platform) ? composed.toLowerCase() : composed;
}

export interface TransferPlanEntry {
    readonly kind: "file" | "directory";
    /** The POSIX relative path the sending node listed. */
    readonly path: string;
}
export type TransferPlannedTarget =
    | {
          readonly ok: true;
          readonly kind: "file" | "directory";
          readonly source: string;
          /** The relative path to write, `/`-separated, legal on the receiving platform. */
          readonly target: string;
          readonly renamed: boolean;
      }
    | {
          readonly ok: false;
          readonly kind: "file" | "directory";
          readonly source: string;
          readonly reason: string;
      };

/**
 * Decide where every listed entry is written, in the order given.
 *
 * Two entries may claim one place once names are made legal, or on a volume that folds letter
 * case: `Readme.md` beside `README.md`, or a file `build` beside a folder `Build`. The first
 * entry keeps the place and each later one is refused with the reason, rather than one silently
 * replacing the other or two folders merging into one. Entries below a refused folder are
 * refused with it.
 */
export function planTransferTargets(
    entries: readonly TransferPlanEntry[],
    platform: NodeJS.Platform,
): TransferPlannedTarget[] {
    /** Folded path of every claimed place, with what claimed it and how it was spelled. */
    const claimed = new Map<string, { kind: "file" | "directory"; target: string; from: string }>();
    return entries.map((entry): TransferPlannedTarget => {
        const sanitized = sanitizeTransferPath(entry.path, platform);
        if (!sanitized.ok)
            return { ok: false, kind: entry.kind, source: entry.path, reason: sanitized.reason };
        const { segments } = sanitized;
        for (let depth = 1; depth <= segments.length; depth++) {
            const target = segments.slice(0, depth).join("/");
            const kind = depth === segments.length ? entry.kind : "directory";
            const key = transferCollisionKey(target, platform);
            const holder = claimed.get(key);
            if (holder === undefined) {
                // A folder is claimed by the first entry that names it, listed or implied.
                claimed.set(key, { kind, target, from: entry.path });
                continue;
            }
            // Only a folder may be named again, and only spelled the way it was first.
            if (kind === "directory" && holder.kind === "directory" && holder.target === target)
                continue;
            return {
                ok: false,
                kind: entry.kind,
                source: entry.path,
                reason:
                    holder.from === entry.path
                        ? "It is listed twice."
                        : `On this machine "${target}" and "${holder.target}" are the same place, and "${holder.from}" already has it.`,
            };
        }
        return {
            ok: true,
            kind: entry.kind,
            source: entry.path,
            target: sanitized.path,
            renamed: sanitized.changed,
        };
    });
}

/** The first free `name (2)`, `name (3)`, … beside an existing `name`; the extension is kept. */
export function renamedTransferRoot(name: string, taken: (candidate: string) => boolean): string {
    if (!taken(name)) return name;
    const dot = name.lastIndexOf(".");
    const stem = dot > 0 ? name.slice(0, dot) : name;
    const extension = dot > 0 ? name.slice(dot) : "";
    for (let index = 2; index < 10000; index++) {
        const candidate = `${stem} (${String(index)})${extension}`;
        if (!taken(candidate)) return candidate;
    }
    throw new Error(`No free name beside "${name}" was found.`);
}

/**
 * Whether `child` is `parent` or lies inside it, by the receiving platform's rules. Both must be
 * absolute and already resolved; nothing here touches the file system.
 */
export function isTransferPathInside(
    child: string,
    parent: string,
    platform: NodeJS.Platform,
): boolean {
    const paths = transferPathModule(platform);
    const fold = (value: string): string =>
        transferFoldsCase(platform) ? value.normalize("NFC").toLowerCase() : value;
    const relative = paths.relative(fold(paths.resolve(parent)), fold(paths.resolve(child)));
    if (relative === "") return true;
    // A name may itself begin with two periods; only a whole `..` step leaves the parent.
    return (
        relative !== ".." && !relative.startsWith(`..${paths.sep}`) && !paths.isAbsolute(relative)
    );
}
