import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { parse, TomlDate, type TomlTable, type TomlValue } from "smol-toml";

import { mcpServerFromTable } from "../ConfigModule.js";
import type { ConfigImportPath } from "./configImportPaths.js";
import {
    isRunnableMcpServer,
    MAX_IMPORTED_MCP_SERVERS,
    MISSING_MCP_SERVERS,
    type ImportedMcpServer,
    type ImportedMcpServers,
} from "./ImportedMcpServers.js";
import { readImportFile } from "./readImportFile.js";

/** Grok CLI's `config.toml` is settings, not history; a file past this is refused unparsed. */
const MAX_GROK_CONFIG_BYTES = 4 * 1_024 * 1_024;

const grokMcpServerSchema = Type.Object({
    transport: Type.Optional(Type.String()),
    command: Type.Optional(Type.String({ minLength: 1 })),
    args: Type.Optional(Type.Array(Type.String())),
    env: Type.Optional(Type.Record(Type.String(), Type.String())),
    cwd: Type.Optional(Type.String({ minLength: 1 })),
    url: Type.Optional(Type.String({ minLength: 1 })),
    headers: Type.Optional(Type.Record(Type.String(), Type.String())),
    http_headers: Type.Optional(Type.Record(Type.String(), Type.String())),
    bearer_token_env_var: Type.Optional(Type.String()),
    headers_helper: Type.Optional(Type.Unknown()),
    http_headers_helper: Type.Optional(Type.Unknown()),
    auth: Type.Optional(Type.String()),
    oauth: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    oauth_resource: Type.Optional(Type.Unknown()),
    scopes: Type.Optional(Type.Array(Type.String())),
    enabled: Type.Optional(Type.Boolean()),
    enabled_tools: Type.Optional(Type.Array(Type.String())),
    disabled_tools: Type.Optional(Type.Array(Type.String())),
    startup_timeout_sec: Type.Optional(Type.Number()),
    tool_timeout_sec: Type.Optional(Type.Number()),
});
type GrokMcpServer = Static<typeof grokMcpServerSchema>;

const grokLoginCallbackSchema = Type.Object(
    {
        callback_port: Type.Optional(Type.Unknown()),
        callback_url: Type.Optional(Type.Unknown()),
    },
    { additionalProperties: false },
);

/** Grok expands `${VAR}` and `{{session_id}}`; Happy Agent would send them verbatim. */
const TEMPLATE_REFERENCE = /\$\{|\{\{/u;

/**
 * Read `[mcp_servers.<name>]` from Grok CLI's `~/.grok/config.toml`.
 * Entries using unsupported transports (`sse`), `${VAR}` or `{{...}}` interpolations, header
 * helpers, or pre-registered OAuth clients are skipped as unsupported.
 */
export async function readGrokMcpServers(file: ConfigImportPath): Promise<ImportedMcpServers> {
    const read = await readImportFile(file.path, MAX_GROK_CONFIG_BYTES);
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
                `Grok CLI's configuration file ${file.display} is larger than 4 MB, so its MCP servers were not imported.`,
            );
        case "unreadable":
            return failed(
                `Grok CLI's configuration file ${file.display} could not be read, so its MCP servers were not imported.`,
            );
        case "not_utf8":
            return failed(
                `Grok CLI's configuration file ${file.display} is not valid UTF-8 text, so its MCP servers were not imported.`,
            );
        case "read":
            break;
    }
    let configuration: TomlTable;
    try {
        configuration = parse(read.text);
    } catch {
        return failed(
            `Grok CLI's configuration file ${file.display} is not valid TOML, so its MCP servers were not imported.`,
        );
    }
    const table = configuration["mcp_servers"];
    if (table === undefined) return { exists: true, servers: {}, unsupported: [] };
    if (!isTable(table)) {
        return failed(
            `The mcp_servers setting in Grok CLI's configuration file ${file.display} is not a table, so no MCP servers were imported.`,
        );
    }
    const entries = Object.entries(table);
    if (entries.length > MAX_IMPORTED_MCP_SERVERS) {
        return failed(
            `Grok CLI's configuration file ${file.display} names more than ${String(MAX_IMPORTED_MCP_SERVERS)} MCP servers, so none were imported.`,
        );
    }
    const servers: Record<string, ImportedMcpServer> = {};
    const unsupported: string[] = [];
    for (const [name, entry] of entries) {
        let server: unknown;
        try {
            server = grokServer(name, entry);
        } catch {
            server = undefined;
        }
        if (server !== undefined && isRunnableMcpServer(name, server)) servers[name] = server;
        else unsupported.push(name);
    }
    return { exists: true, servers, unsupported };
}

function grokServer(name: string, entry: TomlValue): unknown {
    if (!Value.Check(grokMcpServerSchema, entry)) return undefined;
    const raw: GrokMcpServer = entry;
    if (
        raw.headers_helper !== undefined ||
        raw.http_headers_helper !== undefined ||
        raw.oauth_resource !== undefined
    ) {
        return undefined;
    }
    if (raw.auth !== undefined && raw.auth !== "oauth") return undefined;
    if (raw.oauth !== undefined && !Value.Check(grokLoginCallbackSchema, raw.oauth)) {
        return undefined;
    }
    const hasCommand = raw.command !== undefined;
    const hasUrl = raw.url !== undefined;
    if (hasCommand === hasUrl) return undefined;

    if (hasCommand) {
        if (raw.transport !== undefined && raw.transport !== "stdio") return undefined;
        if (
            raw.headers !== undefined ||
            raw.http_headers !== undefined ||
            raw.bearer_token_env_var !== undefined ||
            raw.auth !== undefined ||
            raw.oauth !== undefined
        ) {
            return undefined;
        }
        if (
            [
                raw.command!,
                ...(raw.args ?? []),
                ...(raw.cwd === undefined ? [] : [raw.cwd]),
                ...Object.values(raw.env ?? {}),
            ].some((value) => TEMPLATE_REFERENCE.test(value))
        ) {
            return undefined;
        }
        const table: Record<string, TomlValue> = {
            command: raw.command!,
            ...(raw.args === undefined ? {} : { args: raw.args }),
            ...(raw.cwd === undefined ? {} : { cwd: raw.cwd }),
            ...(raw.env === undefined ? {} : { env: raw.env }),
            ...(raw.enabled === undefined ? {} : { enabled: raw.enabled }),
            ...(raw.enabled_tools === undefined ? {} : { enabled_tools: raw.enabled_tools }),
            ...(raw.disabled_tools === undefined ? {} : { disabled_tools: raw.disabled_tools }),
            ...(raw.startup_timeout_sec === undefined
                ? {}
                : { startup_timeout_sec: raw.startup_timeout_sec }),
            ...(raw.tool_timeout_sec === undefined
                ? {}
                : { tool_timeout_sec: raw.tool_timeout_sec }),
        };
        const server = mcpServerFromTable(name, table);
        if (server === undefined) return undefined;
        return { ...server, imported: { source: "grok" } };
    }

    if (
        raw.transport !== undefined &&
        raw.transport !== "http" &&
        raw.transport !== "streamable-http"
    ) {
        return undefined;
    }
    if (raw.args !== undefined || raw.env !== undefined || raw.cwd !== undefined) return undefined;
    const mergedHeaders =
        raw.http_headers !== undefined || raw.headers !== undefined
            ? { ...raw.http_headers, ...raw.headers }
            : undefined;
    if (
        [raw.url!, ...Object.values(mergedHeaders ?? {})].some((value) =>
            TEMPLATE_REFERENCE.test(value),
        )
    ) {
        return undefined;
    }
    const table: Record<string, TomlValue> = {
        url: raw.url!,
        ...(mergedHeaders === undefined ? {} : { http_headers: mergedHeaders }),
        ...(raw.bearer_token_env_var === undefined
            ? {}
            : { bearer_token_env_var: raw.bearer_token_env_var }),
        ...(raw.scopes === undefined ? {} : { oauth_scopes: raw.scopes }),
        ...(raw.enabled === undefined ? {} : { enabled: raw.enabled }),
        ...(raw.enabled_tools === undefined ? {} : { enabled_tools: raw.enabled_tools }),
        ...(raw.disabled_tools === undefined ? {} : { disabled_tools: raw.disabled_tools }),
        ...(raw.startup_timeout_sec === undefined
            ? {}
            : { startup_timeout_sec: raw.startup_timeout_sec }),
        ...(raw.tool_timeout_sec === undefined ? {} : { tool_timeout_sec: raw.tool_timeout_sec }),
    };
    const server = mcpServerFromTable(name, table);
    if (server === undefined) return undefined;
    return { ...server, imported: { source: "grok" } };
}

function isTable(value: TomlValue): value is TomlTable {
    return (
        typeof value === "object" &&
        value !== null &&
        !Array.isArray(value) &&
        !(value instanceof TomlDate)
    );
}
