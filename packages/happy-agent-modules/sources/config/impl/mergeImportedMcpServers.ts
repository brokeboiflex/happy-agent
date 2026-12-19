import type {
    ConfigImportSkipped,
    KnownConfigImportSource,
    McpServerOrigin,
} from "@slopus/happy-agent-client";

import type { ImportedMcpServer } from "./ImportedMcpServers.js";
import type { ConfigImports } from "./readConfigImports.js";

/** What the user-wide MCP servers are made of: Happy Agent's own catalog and the imports. */
export interface UserMcpSources {
    readonly own: Readonly<Record<string, ImportedMcpServer>>;
    readonly imports: ConfigImports | undefined;
}

/** The user-wide MCP servers once imported ones have joined Happy Agent's own. */
export interface MergedMcpServers {
    /** Happy Agent's own servers first, then each enabled imported source in precedence order. */
    readonly servers: Readonly<Record<string, ImportedMcpServer>>;
    readonly origins: Readonly<Record<string, McpServerOrigin>>;
    /** How many servers each source added. */
    readonly imported: ReadonlyMap<KnownConfigImportSource, number>;
    /** Each source's servers that were not added, and why. */
    readonly skipped: ReadonlyMap<KnownConfigImportSource, readonly ConfigImportSkipped[]>;
}

/**
 * Add the imported MCP servers under Happy Agent's own. A name an earlier source already
 * provides keeps that source's server: Happy Agent's own configuration first, then each enabled
 * imported source in precedence order. This runs against the own catalog as last read, so editing
 * `mcp.toml` takes precedence over an import without another sync.
 */
export function mergeImportedMcpServers(
    own: Readonly<Record<string, ImportedMcpServer>>,
    imports: ConfigImports | undefined,
): MergedMcpServers {
    const servers: Record<string, ImportedMcpServer> = { ...own };
    const origins: Record<string, McpServerOrigin> = Object.fromEntries(
        Object.keys(own).map((name) => [name, "hermit" as const]),
    );
    const imported = new Map<KnownConfigImportSource, number>();
    const skipped = new Map<KnownConfigImportSource, ConfigImportSkipped[]>();
    for (const source of imports?.sources ?? []) {
        if (!source.enabled) {
            imported.set(source.source, 0);
            skipped.set(source.source, []);
            continue;
        }
        const left: ConfigImportSkipped[] = [];
        let added = 0;
        const providedFirst = (name: string): McpServerOrigin | undefined =>
            Object.hasOwn(origins, name) ? origins[name] : undefined;
        for (const [name, server] of Object.entries(source.mcpServers)) {
            const because = providedFirst(name);
            if (because !== undefined) {
                left.push({ kind: "mcpServer", name, because });
                continue;
            }
            servers[name] = server;
            origins[name] = source.source;
            added += 1;
        }
        for (const name of source.unsupportedMcpServers) {
            left.push({ kind: "mcpServer", name, because: providedFirst(name) ?? "unsupported" });
        }
        imported.set(source.source, added);
        skipped.set(source.source, left);
    }
    return { servers, origins, imported, skipped };
}
