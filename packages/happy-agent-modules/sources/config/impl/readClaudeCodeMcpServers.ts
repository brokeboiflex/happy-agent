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
import { readImportFile } from "./readImportFile.js";

/**
 * `~/.claude.json` also holds Claude Code's per-project history, so it is allowed to be large;
 * a file past this is refused rather than parsed.
 */
const MAX_CLAUDE_SETTINGS_BYTES = 16 * 1_024 * 1_024;

/** The top level of `~/.claude.json`; only `mcpServers` is read and every other key is ignored. */
const claudeSettingsSchema = Type.Object({
    mcpServers: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
});
/**
 * A server Claude Code starts as a process. `type` is optional for these. Other keys Claude Code
 * has for them, such as `timeout` or `alwaysLoad`, change nothing about how the server runs.
 */
const claudeStdioServerSchema = Type.Object({
    type: Type.Optional(Type.Literal("stdio")),
    command: Type.String({ minLength: 1 }),
    args: Type.Optional(Type.Array(Type.String())),
    env: Type.Optional(Type.Record(Type.String(), Type.String())),
});
/**
 * A server Claude Code reaches over streamable HTTP, which it also accepts under the MCP
 * specification's name for the transport. `headersHelper` runs a command for its headers and
 * `oauth` can name a pre-registered client or another authorization server, so either changes
 * how the server is signed in to.
 */
const claudeHttpServerSchema = Type.Object({
    type: Type.Union([Type.Literal("http"), Type.Literal("streamable-http")]),
    url: Type.String({ minLength: 1 }),
    headers: Type.Optional(Type.Record(Type.String(), Type.String())),
    headersHelper: Type.Optional(Type.Unknown()),
    oauth: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
});
/**
 * The `oauth` keys Happy Agent can honour: the scopes to ask for, and `callbackPort`, which only
 * chooses where Claude Code's own browser login returns.
 */
const claudeLoginSchema = Type.Object(
    {
        scopes: Type.Optional(Type.String()),
        callbackPort: Type.Optional(Type.Unknown()),
    },
    { additionalProperties: false },
);
/**
 * Claude Code fills in `${VAR}` and `${VAR:-default}` from its environment in a server's
 * command, arguments, environment, URL, and headers, and leaves some credential variables out of
 * remote servers; Happy Agent would pass them on as written.
 */
const ENVIRONMENT_REFERENCE = /\$\{/u;

/**
 * The servers in the top-level `mcpServers` of Claude Code's `~/.claude.json`, as Happy Agent
 * runs them, each marked as Claude Code's so it starts the way Claude Code starts it. Claude
 * Code's `headers` become Happy Agent's HTTP headers and its `oauth` scopes the scopes Happy
 * Agent's login asks for. A transport Happy Agent does not speak, such as `sse`,
 * an environment variable reference, a headers helper, other `oauth` settings, or an entry it
 * cannot run otherwise is reported as unsupported rather than imported without it.
 */
export async function readClaudeCodeMcpServers(
    file: ConfigImportPath,
): Promise<ImportedMcpServers> {
    const read = await readImportFile(file.path, MAX_CLAUDE_SETTINGS_BYTES);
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
                `Claude Code's settings file ${file.display} is larger than 16 MB, so its MCP servers were not imported.`,
            );
        case "unreadable":
            return failed(
                `Claude Code's settings file ${file.display} could not be read, so its MCP servers were not imported.`,
            );
        case "not_utf8":
            return failed(
                `Claude Code's settings file ${file.display} is not valid UTF-8 text, so its MCP servers were not imported.`,
            );
        case "read":
            break;
    }
    let settings: unknown;
    try {
        settings = JSON.parse(read.text);
    } catch {
        // The parser's own message quotes the file, and the file holds secrets.
        return failed(
            `Claude Code's settings file ${file.display} is not valid JSON, so its MCP servers were not imported.`,
        );
    }
    if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
        return failed(
            `Claude Code's settings file ${file.display} does not hold a JSON object, so its MCP servers were not imported.`,
        );
    }
    if (!Value.Check(claudeSettingsSchema, settings)) {
        return failed(
            `The MCP servers in Claude Code's settings file ${file.display} are not an object, so none were imported.`,
        );
    }
    const entries = Object.entries(settings.mcpServers ?? {});
    if (entries.length > MAX_IMPORTED_MCP_SERVERS) {
        return failed(
            `Claude Code's settings file ${file.display} names more than ${String(MAX_IMPORTED_MCP_SERVERS)} MCP servers, so none were imported.`,
        );
    }
    const servers: Record<string, ImportedMcpServer> = {};
    const unsupported: string[] = [];
    for (const [name, entry] of entries) {
        let server: unknown;
        try {
            server = claudeCodeServer(entry);
        } catch {
            // One entry Happy Agent fails to translate never costs it the others.
            server = undefined;
        }
        if (server !== undefined && isRunnableMcpServer(name, server)) servers[name] = server;
        else unsupported.push(name);
    }
    return { exists: true, servers, unsupported };
}

function claudeCodeServer(entry: unknown): unknown {
    if (Value.Check(claudeStdioServerSchema, entry)) {
        if (
            [entry.command, ...(entry.args ?? []), ...Object.values(entry.env ?? {})].some(
                (value) => ENVIRONMENT_REFERENCE.test(value),
            )
        ) {
            return undefined;
        }
        return {
            ...(entry.args === undefined ? {} : { args: entry.args }),
            ...(entry.env === undefined ? {} : { env: entry.env }),
            command: entry.command,
            imported: { source: "claude_code" },
            transport: "stdio",
        };
    }
    if (Value.Check(claudeHttpServerSchema, entry)) {
        const login = entry.oauth ?? {};
        if (
            [entry.url, ...Object.values(entry.headers ?? {})].some((value) =>
                ENVIRONMENT_REFERENCE.test(value),
            ) ||
            entry.headersHelper !== undefined ||
            !Value.Check(claudeLoginSchema, login)
        ) {
            return undefined;
        }
        const scopes = login.scopes?.split(/\s+/u).filter((scope) => scope.length > 0);
        return {
            ...(entry.headers === undefined ? {} : { headers: entry.headers }),
            imported: { source: "claude_code" },
            ...(scopes === undefined || scopes.length === 0 ? {} : { oauthScopes: scopes }),
            transport: "http",
            url: entry.url,
        };
    }
    return undefined;
}
