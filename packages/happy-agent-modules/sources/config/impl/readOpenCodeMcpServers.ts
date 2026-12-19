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

/** OpenCode's configuration file is settings, not history; a file past this is refused unparsed. */
const MAX_OPENCODE_CONFIG_BYTES = 4 * 1_024 * 1_024;

const opencodeConfigSchema = Type.Object({
    mcp: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
});

const opencodeLocalServerSchema = Type.Object({
    type: Type.Literal("local"),
    command: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
    environment: Type.Optional(Type.Record(Type.String(), Type.String())),
    cwd: Type.Optional(Type.String({ minLength: 1 })),
    enabled: Type.Optional(Type.Boolean()),
    disabled: Type.Optional(Type.Boolean()),
});

const opencodeOAuthObjectSchema = Type.Object(
    {
        scope: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
);

const opencodeRemoteServerSchema = Type.Object({
    type: Type.Literal("remote"),
    url: Type.String({ minLength: 1 }),
    headers: Type.Optional(Type.Record(Type.String(), Type.String())),
    oauth: Type.Optional(Type.Union([Type.Boolean(), Type.Record(Type.String(), Type.Unknown())])),
    enabled: Type.Optional(Type.Boolean()),
    disabled: Type.Optional(Type.Boolean()),
});

/** OpenCode expands `{env:VAR}` and `{file:...}`, and `${VAR}` is also unsafe to send verbatim. */
const INTERPOLATION_REFERENCE = /\{(?:env|file):|\$\{/u;

/**
 * Read OpenCode's `mcp` servers from the first existing candidate file
 * (`~/.config/opencode/opencode.jsonc`, falling back to `~/.config/opencode/opencode.json`).
 * Supports JSONC comments and trailing commas, direct `mcp.<name>` entries, and nested
 * `mcp.servers.<name>` maps (with direct entries taking precedence).
 */
export async function readOpenCodeMcpServers(
    candidates: readonly ConfigImportPath[],
): Promise<ImportedMcpServers> {
    let chosen: { readonly file: ConfigImportPath; readonly read: ImportFile } | undefined;
    for (const file of candidates) {
        const read = await readImportFile(file.path, MAX_OPENCODE_CONFIG_BYTES);
        if (read.state !== "missing") {
            chosen = { file, read };
            break;
        }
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
                `OpenCode's configuration file ${file.display} is larger than 4 MB, so its MCP servers were not imported.`,
            );
        case "unreadable":
            return failed(
                `OpenCode's configuration file ${file.display} could not be read, so its MCP servers were not imported.`,
            );
        case "not_utf8":
            return failed(
                `OpenCode's configuration file ${file.display} is not valid UTF-8 text, so its MCP servers were not imported.`,
            );
        case "read":
            break;
    }
    let settings: unknown;
    try {
        settings = JSON.parse(stripJsonc(read.text));
    } catch {
        return failed(
            `OpenCode's configuration file ${file.display} is not valid JSON, so its MCP servers were not imported.`,
        );
    }
    if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
        return failed(
            `OpenCode's configuration file ${file.display} does not hold a JSON object, so its MCP servers were not imported.`,
        );
    }
    if (!Value.Check(opencodeConfigSchema, settings)) {
        return failed(
            `The mcp setting in OpenCode's configuration file ${file.display} is not an object, so no MCP servers were imported.`,
        );
    }
    const entries = collectOpenCodeMcpEntries(settings.mcp ?? {});
    if (entries.length > MAX_IMPORTED_MCP_SERVERS) {
        return failed(
            `OpenCode's configuration file ${file.display} names more than ${String(MAX_IMPORTED_MCP_SERVERS)} MCP servers, so none were imported.`,
        );
    }
    const servers: Record<string, ImportedMcpServer> = {};
    const unsupported: string[] = [];
    for (const [name, entry] of entries) {
        let server: unknown;
        try {
            server = opencodeServer(entry);
        } catch {
            server = undefined;
        }
        if (server !== undefined && isRunnableMcpServer(name, server)) servers[name] = server;
        else unsupported.push(name);
    }
    return { exists: true, servers, unsupported };
}

/**
 * Collect MCP server entries from OpenCode's `mcp` object. Direct entries live under `mcp.<name>`,
 * while some configs nest servers under `mcp.servers.<name>`. When `mcp.servers` is a plain object
 * without its own `type`, `command`, or `url`, its entries are unpacked after direct entries
 * (so a direct entry of the same name wins).
 */
function collectOpenCodeMcpEntries(mcp: Record<string, unknown>): [string, unknown][] {
    const entries: [string, unknown][] = [];
    const seen = new Set<string>();
    let nestedServers: Record<string, unknown> | undefined;
    for (const [name, value] of Object.entries(mcp)) {
        if (name === "servers" && isNestedServersMap(value)) {
            nestedServers = value;
            continue;
        }
        seen.add(name);
        entries.push([name, value]);
    }
    if (nestedServers !== undefined) {
        for (const [name, value] of Object.entries(nestedServers)) {
            if (seen.has(name)) continue;
            seen.add(name);
            entries.push([name, value]);
        }
    }
    return entries;
}

function isNestedServersMap(value: unknown): value is Record<string, unknown> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    return (
        record["type"] === undefined &&
        record["command"] === undefined &&
        record["url"] === undefined
    );
}

function opencodeServer(entry: unknown): unknown {
    if (Value.Check(opencodeLocalServerSchema, entry)) {
        const [command, ...args] = entry.command;
        if (command === undefined) return undefined;
        if (
            [
                command,
                ...args,
                ...(entry.cwd === undefined ? [] : [entry.cwd]),
                ...Object.values(entry.environment ?? {}),
            ].some((value) => INTERPOLATION_REFERENCE.test(value))
        ) {
            return undefined;
        }
        const disabled = entry.enabled === false || entry.disabled === true;
        return {
            ...(args.length === 0 ? {} : { args }),
            ...(entry.cwd === undefined ? {} : { cwd: entry.cwd }),
            ...(entry.environment === undefined ? {} : { env: entry.environment }),
            ...(disabled ? { enabled: false } : {}),
            command,
            imported: { source: "opencode" },
            transport: "stdio",
        };
    }

    if (Value.Check(opencodeRemoteServerSchema, entry)) {
        if (
            [entry.url, ...Object.values(entry.headers ?? {})].some((value) =>
                INTERPOLATION_REFERENCE.test(value),
            )
        ) {
            return undefined;
        }
        let scopes: string[] | undefined;
        if (entry.oauth === false) {
            // Explicitly disabling OAuth changes auth semantics that Happy Agent cannot enforce.
            return undefined;
        } else if (typeof entry.oauth === "object" && entry.oauth !== null) {
            if (!Value.Check(opencodeOAuthObjectSchema, entry.oauth)) return undefined;
            scopes = entry.oauth.scope?.split(/\s+/u).filter((scope) => scope.length > 0);
        }
        const disabled = entry.enabled === false || entry.disabled === true;
        return {
            ...(entry.headers === undefined ? {} : { headers: entry.headers }),
            ...(disabled ? { enabled: false } : {}),
            imported: { source: "opencode" },
            ...(scopes === undefined || scopes.length === 0 ? {} : { oauthScopes: scopes }),
            transport: "http",
            url: entry.url,
        };
    }

    return undefined;
}

/**
 * Strip `//` line comments, `/* ... *\/` block comments, and trailing commas before `}` or `]`
 * outside double-quoted JSON strings. Unterminated block comments are left invalid so JSON.parse
 * rejects the file cleanly.
 */
export function stripJsonc(source: string): string {
    const withoutComments: string[] = [];
    let index = 0;
    const length = source.length;
    let inString = false;
    let escaped = false;
    while (index < length) {
        const ch = source[index]!;
        if (inString) {
            withoutComments.push(ch);
            if (escaped) escaped = false;
            else if (ch === "\\") escaped = true;
            else if (ch === '"') inString = false;
            index += 1;
            continue;
        }
        if (ch === '"') {
            inString = true;
            withoutComments.push(ch);
            index += 1;
            continue;
        }
        if (ch === "/" && source[index + 1] === "/") {
            index += 2;
            while (index < length && source[index] !== "\n" && source[index] !== "\r") index += 1;
            continue;
        }
        if (ch === "/" && source[index + 1] === "*") {
            const close = source.indexOf("*/", index + 2);
            if (close === -1) return source;
            index = close + 2;
            continue;
        }
        withoutComments.push(ch);
        index += 1;
    }

    // Remove trailing commas immediately preceding `}` or `]` outside strings.
    const text = withoutComments.join("");
    const result: string[] = [];
    inString = false;
    escaped = false;
    for (let i = 0; i < text.length; i += 1) {
        const ch = text[i]!;
        if (inString) {
            result.push(ch);
            if (escaped) escaped = false;
            else if (ch === "\\") escaped = true;
            else if (ch === '"') inString = false;
            continue;
        }
        if (ch === '"') {
            inString = true;
            result.push(ch);
            continue;
        }
        if (ch === ",") {
            let lookahead = i + 1;
            while (lookahead < text.length && /\s/u.test(text[lookahead]!)) lookahead += 1;
            if (text[lookahead] === "}" || text[lookahead] === "]") continue;
        }
        result.push(ch);
    }
    return result.join("");
}
