import { parse, TomlDate, type TomlTable, type TomlValue } from "smol-toml";

import { mcpServerFromTable } from "../ConfigModule.js";
import { codexMcpServerTable } from "./codexMcpServerTable.js";
import type { ConfigImportPath } from "./configImportPaths.js";
import {
    isRunnableMcpServer,
    MAX_IMPORTED_MCP_SERVERS,
    MISSING_MCP_SERVERS,
    type ImportedMcpServer,
    type ImportedMcpServers,
} from "./ImportedMcpServers.js";
import { readImportFile } from "./readImportFile.js";

/** Codex's `config.toml` is settings, not history; a file past this is refused unparsed. */
const MAX_CODEX_CONFIG_BYTES = 4 * 1_024 * 1_024;

/**
 * The `[mcp_servers.<name>]` tables of Codex's `~/.codex/config.toml`, as Happy Agent runs them:
 * translated key by key into its own `mcp.toml` shape and marked as Codex's, with the variables
 * Codex reads from its environment kept as names, so `enabled = false` arrives disabled. A table
 * Happy Agent cannot run the way Codex would is reported as unsupported rather than imported
 * without what it says, and so is one it fails to translate, so one server never costs the rest.
 */
export async function readCodexMcpServers(file: ConfigImportPath): Promise<ImportedMcpServers> {
    const read = await readImportFile(file.path, MAX_CODEX_CONFIG_BYTES);
    const failed = (error: string): ImportedMcpServers => ({
        ...MISSING_MCP_SERVERS,
        exists: true,
        error,
    });
    switch (read.state) {
        case "missing":
            return MISSING_MCP_SERVERS;
        case "too_large":
            return failed(
                `Codex's configuration file ${file.display} is larger than 4 MB, so its MCP servers were not imported.`,
            );
        case "unreadable":
            return failed(
                `Codex's configuration file ${file.display} could not be read, so its MCP servers were not imported.`,
            );
        case "not_utf8":
            return failed(
                `Codex's configuration file ${file.display} is not valid UTF-8 text, so its MCP servers were not imported.`,
            );
        case "read":
            break;
    }
    let configuration: TomlTable;
    try {
        configuration = parse(read.text);
    } catch {
        // The parser's own message quotes the file, and the file may hold secrets.
        return failed(
            `Codex's configuration file ${file.display} is not valid TOML, so its MCP servers were not imported.`,
        );
    }
    const table = configuration["mcp_servers"];
    if (table === undefined) return { exists: true, servers: {}, unsupported: [] };
    if (!isTable(table)) {
        return failed(
            `The mcp_servers setting in Codex's configuration file ${file.display} is not a table, so no MCP servers were imported.`,
        );
    }
    const entries = Object.entries(table);
    if (entries.length > MAX_IMPORTED_MCP_SERVERS) {
        return failed(
            `Codex's configuration file ${file.display} names more than ${String(MAX_IMPORTED_MCP_SERVERS)} MCP servers, so none were imported.`,
        );
    }
    const servers: Record<string, ImportedMcpServer> = {};
    const unsupported: string[] = [];
    for (const [name, entry] of entries) {
        let server: unknown;
        try {
            server = codexServer(name, entry);
        } catch {
            server = undefined;
        }
        if (server !== undefined && isRunnableMcpServer(name, server)) servers[name] = server;
        else unsupported.push(name);
    }
    return { exists: true, servers, unsupported };
}

/** One Codex server in Happy Agent's own shape, marked as Codex's, or undefined. */
function codexServer(name: string, entry: TomlValue): unknown {
    const translated = codexMcpServerTable(entry);
    if (translated === undefined) return undefined;
    const server = mcpServerFromTable(name, translated.table);
    if (server === undefined) return undefined;
    return {
        ...server,
        ...(translated.startupTimeoutMs === undefined
            ? {}
            : { startupTimeoutMs: translated.startupTimeoutMs }),
        imported:
            server.transport === "stdio"
                ? {
                      source: "codex",
                      ...(translated.envVars === undefined ? {} : { envVars: translated.envVars }),
                  }
                : {
                      source: "codex",
                      ...(translated.envHttpHeaders === undefined
                          ? {}
                          : { envHttpHeaders: translated.envHttpHeaders }),
                  },
    };
}

function isTable(value: TomlValue): value is TomlTable {
    return (
        typeof value === "object" &&
        value !== null &&
        !Array.isArray(value) &&
        !(value instanceof TomlDate)
    );
}
