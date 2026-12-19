import { KNOWN_CONFIG_IMPORT_SOURCES } from "@slopus/happy-agent-client";

import type { ConfigImportsApplyCause } from "./configImportsApplyError.js";
import { mergeImportedMcpServers, type UserMcpSources } from "./mergeImportedMcpServers.js";
import type { ConfigImports } from "./readConfigImports.js";

/** What `GET /v0/config` shows of the imports and of the user-wide MCP servers. */
export interface ConfigImportsView {
    /** The user-wide MCP servers agents have: what the MCP module last put into use. */
    readonly mcpInUse: UserMcpSources;
    /** What the last finished sync read, or undefined before the first one. */
    readonly read: ConfigImports | undefined;
    /** Why what that sync read could not be put into use. */
    readonly applyCauses: readonly ConfigImportsApplyCause[];
}

/**
 * The user-wide MCP servers agents are given from `sources`, after precedence, with their
 * origins, in canonical form: Happy Agent's own and the imported ones, so a change to either
 * changes it, while editing a server an earlier source outranks, or reordering a file, does not.
 */
export function mcpServersKey(sources: UserMcpSources): string {
    const { servers, origins } = mergeImportedMcpServers(sources.own, sources.imports);
    return canonicalJson(
        Object.fromEntries(
            Object.entries(origins).map(([name, origin]) => [name, [origin, servers[name]]]),
        ),
    );
}

/**
 * Everything clients are told of when it changes: the servers in use, the imported servers the
 * sync read compared against the own servers in use, the imported instructions and skill folders,
 * per-source enablement and instructions-source selection, and why a change is not in use. Counts,
 * skipped items, errors, and the time of reading are status only, so they never count as a change.
 */
export function configImportsKey(view: ConfigImportsView): string {
    return JSON.stringify([
        mcpServersKey(view.mcpInUse),
        mcpServersKey({ own: view.mcpInUse.own, imports: view.read }),
        instructionsKey(view.read),
        skillDirectoriesKey(view.read),
        settingsKey(view.read),
        view.applyCauses,
    ]);
}

/** The imported instructions, which agents read after the global instructions document. */
function instructionsKey(imports: ConfigImports | undefined): string {
    return JSON.stringify(
        (imports?.sources ?? []).flatMap((read) =>
            read.instructions === undefined ? [] : [read.instructions],
        ),
    );
}

/** The imported skill folders, in order. */
export function skillDirectoriesKey(imports: ConfigImports | undefined): string {
    return JSON.stringify((imports?.sources ?? []).flatMap((read) => read.skillDirectories));
}

const DEFAULT_SETTINGS_KEY = JSON.stringify({
    instructionsSource: "auto",
    enabled: KNOWN_CONFIG_IMPORT_SOURCES.map((source) => [source, true]),
});

/** User-controlled import preferences reflected in `GET /v0/config`. */
function settingsKey(imports: ConfigImports | undefined): string {
    if (imports === undefined) return DEFAULT_SETTINGS_KEY;
    return JSON.stringify({
        instructionsSource: imports.instructionsSource,
        enabled: imports.sources.map((read) => [read.source, read.enabled]),
    });
}

/** JSON with every object's keys sorted; arrays, such as a server's arguments, keep their order. */
function canonicalJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
    if (value !== null && typeof value === "object") {
        return `{${Object.entries(value as Record<string, unknown>)
            .sort(([left], [right]) => byText(left, right))
            .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
            .join(",")}}`;
    }
    return JSON.stringify(value) ?? "null";
}

function byText(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
}
