import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

import type { ConfigImportPath } from "./configImportPaths.js";
import {
    isRunnableMcpServer,
    MAX_IMPORTED_MCP_SERVERS,
    MISSING_MCP_SERVERS,
    type ImportedMcpServer,
    type ImportedMcpServers,
} from "./ImportedMcpServers.js";
import { readImportFile, type ImportFile } from "./readImportFile.js";

/** Antigravity's MCP config is settings, not history; a file past this is refused unparsed. */
const MAX_ANTIGRAVITY_CONFIG_BYTES = 4 * 1_024 * 1_024;

const antigravityConfigSchema = Type.Object({
    mcpServers: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
});

const antigravityStdioServerSchema = Type.Object({
    type: Type.Optional(Type.Literal("stdio")),
    command: Type.String({ minLength: 1 }),
    args: Type.Optional(Type.Array(Type.String())),
    env: Type.Optional(Type.Record(Type.String(), Type.String())),
    cwd: Type.Optional(Type.String({ minLength: 1 })),
    disabled: Type.Optional(Type.Boolean()),
    enabled: Type.Optional(Type.Boolean()),
});

const antigravityHttpServerSchema = Type.Object({
    type: Type.Optional(Type.Union([Type.Literal("http"), Type.Literal("streamable-http")])),
    serverUrl: Type.Optional(Type.String({ minLength: 1 })),
    url: Type.Optional(Type.String({ minLength: 1 })),
    headers: Type.Optional(Type.Record(Type.String(), Type.String())),
    headersHelper: Type.Optional(Type.Unknown()),
    oauth: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    disabled: Type.Optional(Type.Boolean()),
    enabled: Type.Optional(Type.Boolean()),
});

const antigravityLoginSchema = Type.Object(
    {
        scopes: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())])),
        callbackPort: Type.Optional(Type.Unknown()),
    },
    { additionalProperties: false },
);

const ENVIRONMENT_REFERENCE = /\$\{/u;

/**
 * Read Antigravity's `mcpServers` from the first existing candidate file
 * (`~/.gemini/config/mcp_config.json`, falling back to `~/.gemini/settings.json`).
 * Supports stdio (`command`/`args`/`env`/`cwd`) and streamable HTTP (`serverUrl` or `url`,
 * `headers`). Entries using unsupported transports (`sse`), `${VAR}` references, header helpers,
 * or pre-registered OAuth clients are reported as unsupported.
 */
export async function readAntigravityMcpServers(
    candidates: readonly ConfigImportPath[],
): Promise<ImportedMcpServers> {
    let chosen: { readonly file: ConfigImportPath; readonly read: ImportFile } | undefined;
    for (const file of candidates) {
        const read = await readImportFile(file.path, MAX_ANTIGRAVITY_CONFIG_BYTES);
        if (read.state === "missing") continue;
        // Antigravity initializes `~/.gemini/config/mcp_config.json` as an empty 0-byte file on
        // first run (including `agy models` probes); treat a blank file as absent so it neither
        // reports a bogus JSON error nor shadows `~/.gemini/settings.json`.
        if (read.state === "read" && read.text.trim().length === 0) continue;
        chosen = { file, read };
        break;
    }
    if (chosen === undefined) return MISSING_MCP_SERVERS;
    const { file, read } = chosen;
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
                `Antigravity's configuration file ${file.display} is larger than 4 MB, so its MCP servers were not imported.`,
            );
        case "unreadable":
            return failed(
                `Antigravity's configuration file ${file.display} could not be read, so its MCP servers were not imported.`,
            );
        case "not_utf8":
            return failed(
                `Antigravity's configuration file ${file.display} is not valid UTF-8 text, so its MCP servers were not imported.`,
            );
        case "read":
            break;
    }
    let settings: unknown;
    try {
        settings = JSON.parse(read.text);
    } catch {
        return failed(
            `Antigravity's configuration file ${file.display} is not valid JSON, so its MCP servers were not imported.`,
        );
    }
    if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
        return failed(
            `Antigravity's configuration file ${file.display} does not hold a JSON object, so its MCP servers were not imported.`,
        );
    }
    if (!Value.Check(antigravityConfigSchema, settings)) {
        return failed(
            `The MCP servers in Antigravity's configuration file ${file.display} are not an object, so none were imported.`,
        );
    }
    const entries = Object.entries(settings.mcpServers ?? {});
    if (entries.length > MAX_IMPORTED_MCP_SERVERS) {
        return failed(
            `Antigravity's configuration file ${file.display} names more than ${String(MAX_IMPORTED_MCP_SERVERS)} MCP servers, so none were imported.`,
        );
    }
    const servers: Record<string, ImportedMcpServer> = {};
    const unsupported: string[] = [];
    for (const [name, entry] of entries) {
        let server: unknown;
        try {
            server = antigravityServer(entry);
        } catch {
            server = undefined;
        }
        if (server !== undefined && isRunnableMcpServer(name, server)) servers[name] = server;
        else unsupported.push(name);
    }
    return { exists: true, servers, unsupported };
}

function antigravityServer(entry: unknown): unknown {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined;
    const raw = entry as Record<string, unknown>;
    const disabled = raw["disabled"] === true || raw["enabled"] === false;
    // Reject mixed stdio and HTTP definitions.
    const hasCommand = raw["command"] !== undefined;
    const hasUrl = raw["serverUrl"] !== undefined || raw["url"] !== undefined;
    if (hasCommand && hasUrl) return undefined;

    if (hasCommand && Value.Check(antigravityStdioServerSchema, entry)) {
        if (
            [
                entry.command,
                ...(entry.args ?? []),
                ...(entry.cwd === undefined ? [] : [entry.cwd]),
                ...Object.values(entry.env ?? {}),
            ].some((value) => ENVIRONMENT_REFERENCE.test(value))
        ) {
            return undefined;
        }
        return {
            ...(entry.args === undefined ? {} : { args: entry.args }),
            ...(entry.cwd === undefined ? {} : { cwd: entry.cwd }),
            ...(entry.env === undefined ? {} : { env: entry.env }),
            ...(disabled ? { enabled: false } : {}),
            command: entry.command,
            imported: { source: "antigravity" },
            transport: "stdio",
        };
    }

    if (hasUrl && Value.Check(antigravityHttpServerSchema, entry)) {
        const url = entry.serverUrl ?? entry.url;
        if (url === undefined) return undefined;
        const login = entry.oauth ?? {};
        if (
            [url, ...Object.values(entry.headers ?? {})].some((value) =>
                ENVIRONMENT_REFERENCE.test(value),
            ) ||
            entry.headersHelper !== undefined ||
            !Value.Check(antigravityLoginSchema, login)
        ) {
            return undefined;
        }
        const scopes =
            typeof login.scopes === "string"
                ? login.scopes.split(/\s+/u).filter((scope) => scope.length > 0)
                : Array.isArray(login.scopes)
                  ? login.scopes.filter((scope) => scope.length > 0)
                  : undefined;
        return {
            ...(entry.headers === undefined ? {} : { headers: entry.headers }),
            ...(disabled ? { enabled: false } : {}),
            imported: { source: "antigravity" },
            ...(scopes === undefined || scopes.length === 0 ? {} : { oauthScopes: scopes }),
            transport: "http",
            url,
        };
    }

    return undefined;
}
