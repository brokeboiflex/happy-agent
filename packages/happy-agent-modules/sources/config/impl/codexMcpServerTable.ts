import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { TomlValue } from "smol-toml";

/** A variable Codex passes to a server it starts: a name, or a name and where it is read. */
const codexEnvironmentVariableSchema = Type.Union([
    Type.String(),
    Type.Object({ name: Type.String(), source: Type.Optional(Type.String()) }),
]);

/**
 * The `oauth` table keys that only choose where Codex's own browser login returns. Happy Agent
 * signs in with its own callback, so they change nothing for it; every other key, such as a
 * pre-registered `client_id`, decides how the server is signed in to.
 */
const codexLoginCallbackSchema = Type.Object(
    {
        callback_port: Type.Optional(Type.Unknown()),
        callback_url: Type.Optional(Type.Unknown()),
    },
    { additionalProperties: false },
);

/**
 * One `[mcp_servers.<name>]` table as Codex reads it (`RawMcpServerConfig` in Codex's
 * `codex-rs/config/src/mcp_types.rs`). Codex ignores keys it does not know, such as
 * `transport`, so this schema lets them through and they are left out. Keys Codex knows but
 * that change nothing about how Happy Agent reaches or signs in to the server (`required`,
 * `startup_readiness`, `supports_parallel_tool_calls`, `tool_input_schema_max_bytes`,
 * `omit_tools_from`, `default_tools_approval_mode`, `tools`, `name`, and
 * `http_headers_helper_env_vars` without a helper) are left out too: Happy Agent reviews every
 * MCP call under its own permission model.
 */
const codexMcpServerSchema = Type.Object({
    command: Type.Optional(Type.String()),
    args: Type.Optional(Type.Array(Type.String())),
    env: Type.Optional(Type.Record(Type.String(), Type.String())),
    env_vars: Type.Optional(Type.Array(codexEnvironmentVariableSchema)),
    cwd: Type.Optional(Type.String()),
    url: Type.Optional(Type.String()),
    bearer_token: Type.Optional(Type.Unknown()),
    bearer_token_env_var: Type.Optional(Type.String()),
    http_headers: Type.Optional(Type.Record(Type.String(), Type.String())),
    env_http_headers: Type.Optional(Type.Record(Type.String(), Type.String())),
    http_headers_helper: Type.Optional(Type.Unknown()),
    environment_id: Type.Optional(Type.String()),
    auth: Type.Optional(Type.String()),
    enabled: Type.Optional(Type.Boolean()),
    enabled_tools: Type.Optional(Type.Array(Type.String())),
    disabled_tools: Type.Optional(Type.Array(Type.String())),
    startup_timeout_sec: Type.Optional(Type.Number()),
    startup_timeout_ms: Type.Optional(Type.Integer({ minimum: 0 })),
    tool_timeout_sec: Type.Optional(Type.Number()),
    scopes: Type.Optional(Type.Array(Type.String())),
    oauth: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    oauth_resource: Type.Optional(Type.Unknown()),
});
type CodexMcpServer = Static<typeof codexMcpServerSchema>;

/** Keys Codex refuses on a server it starts as a process, and on one it reaches by URL. */
const NOT_FOR_STDIO = [
    "url",
    "bearer_token_env_var",
    "bearer_token",
    "http_headers_helper",
    "http_headers",
    "env_http_headers",
    "oauth",
    "oauth_resource",
    "auth",
] as const;
const NOT_FOR_HTTP = ["args", "env", "env_vars", "cwd", "bearer_token"] as const;

/**
 * Variables Codex never hands a server it starts, whatever its configuration says
 * (`NON_INHERITABLE_ENV_VARS` in Codex's `codex-rs/protocol/src/shell_environment.rs`): its own
 * credentials and workload identity. Compared without regard to letter case, as Codex does.
 */
const NON_INHERITABLE_VARIABLES = [
    "CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN",
    "NODE_REPL_AUTH_TOKEN",
    "CODEX_GUARDIAN_DECISIONS_API_KEY",
    "OPENAI_FEDERATION_RULE_ID",
    "OPENAI_IDENTITY_TOKEN_FILE",
    "OPENAI_IDENTITY_TOKEN_SOURCE",
    "OPENAI_SPIFFE_AUDIENCE",
    "OPENAI_SPIFFE_ID",
    "OPENAI_WORKLOAD_IDENTITY_CONTEXT",
].map((name) => name.toUpperCase());

/** Whether Codex hands the variable `name` to a server it starts. */
function inheritable(name: string): boolean {
    return !NON_INHERITABLE_VARIABLES.includes(name.toUpperCase());
}

/**
 * One Codex server as a table of Happy Agent's own `mcp.toml`, ready for its reader, and what
 * that table cannot say: the variables Codex reads from its environment, by name.
 */
export interface CodexMcpServerTable {
    readonly table: Record<string, TomlValue>;
    /** Codex's `startup_timeout_ms`, which `mcp.toml` has no key for. */
    readonly startupTimeoutMs?: number;
    /** For a server Codex starts, the variables `env_vars` names, passed where it starts. */
    readonly envVars?: readonly string[];
    /** For a server Codex reaches by URL, header by header, the variable its value is read from. */
    readonly envHttpHeaders?: Readonly<Record<string, string>>;
}

/**
 * Translate one of Codex's `[mcp_servers.<name>]` tables into Happy Agent's own `mcp.toml`
 * shape. What Codex reads from its environment, `env_vars` and `env_http_headers`, stays a
 * variable name, read where the server starts or from where it is reached, never here: a value
 * read on the daemon's machine would otherwise travel with the server to a runner. Codex's own
 * credential variables are left out, as Codex leaves them out. Undefined means Happy Agent cannot
 * run the server the way Codex would: a key that changes how it is reached or signed in to
 * (`http_headers_helper`, `auth` other than `oauth`, a pre-registered `oauth` client,
 * `oauth_resource`, a remote `environment_id` or `env_vars` source), or a table Codex itself
 * refuses.
 */
export function codexMcpServerTable(entry: TomlValue): CodexMcpServerTable | undefined {
    if (!Value.Check(codexMcpServerSchema, entry)) return undefined;
    const server: CodexMcpServer = entry;
    const set = (key: keyof CodexMcpServer) => server[key] !== undefined;
    if (server.command !== undefined) {
        if (NOT_FOR_STDIO.some(set)) return undefined;
    } else if (server.url !== undefined) {
        if (NOT_FOR_HTTP.some(set)) return undefined;
    } else {
        return undefined;
    }
    if (server.http_headers_helper !== undefined || server.oauth_resource !== undefined) {
        return undefined;
    }
    if (server.auth !== undefined && server.auth !== "oauth") return undefined;
    if (server.environment_id !== undefined && server.environment_id !== "local") return undefined;
    if (server.oauth !== undefined && !Value.Check(codexLoginCallbackSchema, server.oauth)) {
        return undefined;
    }

    const envVars: string[] = [];
    for (const variable of server.env_vars ?? []) {
        const { name, source } =
            typeof variable === "string" ? { name: variable, source: undefined } : variable;
        // A remote environment's variables are read on that machine, which Happy Agent cannot.
        if (source !== undefined && source !== "local") return undefined;
        if (inheritable(name) && !envVars.includes(name)) envVars.push(name);
    }
    const env =
        server.env === undefined
            ? undefined
            : Object.fromEntries(Object.entries(server.env).filter(([name]) => inheritable(name)));
    const envHttpHeaders =
        server.env_http_headers === undefined || Object.keys(server.env_http_headers).length === 0
            ? undefined
            : Object.fromEntries(Object.entries(server.env_http_headers));

    const table: Record<string, TomlValue> = {
        ...(server.command === undefined ? {} : { command: server.command }),
        ...(server.args === undefined ? {} : { args: server.args }),
        ...(server.cwd === undefined ? {} : { cwd: server.cwd }),
        ...(env === undefined ? {} : { env }),
        ...(server.url === undefined ? {} : { url: server.url }),
        ...(server.bearer_token_env_var === undefined
            ? {}
            : { bearer_token_env_var: server.bearer_token_env_var }),
        ...(server.http_headers === undefined ? {} : { http_headers: server.http_headers }),
        ...(server.scopes === undefined ? {} : { oauth_scopes: server.scopes }),
        ...(server.enabled === undefined ? {} : { enabled: server.enabled }),
        ...(server.enabled_tools === undefined ? {} : { enabled_tools: server.enabled_tools }),
        ...(server.disabled_tools === undefined ? {} : { disabled_tools: server.disabled_tools }),
        ...(server.startup_timeout_sec === undefined
            ? {}
            : { startup_timeout_sec: server.startup_timeout_sec }),
        ...(server.tool_timeout_sec === undefined
            ? {}
            : { tool_timeout_sec: server.tool_timeout_sec }),
    };
    return {
        table,
        // Codex uses milliseconds only when the timeout is not given in seconds.
        ...(server.startup_timeout_sec === undefined && server.startup_timeout_ms !== undefined
            ? { startupTimeoutMs: server.startup_timeout_ms }
            : {}),
        ...(envVars.length === 0 ? {} : { envVars }),
        ...(envHttpHeaders === undefined ? {} : { envHttpHeaders }),
    };
}
