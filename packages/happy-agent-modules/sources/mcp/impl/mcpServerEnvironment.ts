import { resolve } from "node:path";

import type { HappyAgentConfigValues } from "../../config/index.js";

type StdioServerConfig = Extract<
    HappyAgentConfigValues["mcpServers"][string],
    { transport: "stdio" }
>;

/**
 * The variables Codex passes from its own environment to every server it starts
 * (`DEFAULT_ENV_VARS` in Codex's `codex-rs/rmcp-client/src/utils.rs`, which is
 * `WINDOWS_CORE_ENV_VARS` of `codex-rs/protocol/src/shell_environment.rs` on Windows).
 */
const CODEX_DEFAULT_VARIABLES =
    process.platform === "win32"
        ? [
              "PATH",
              "PATHEXT",
              "SHELL",
              "COMSPEC",
              "SYSTEMROOT",
              "WINDIR",
              "SYSTEMDRIVE",
              "USERNAME",
              "USERDOMAIN",
              "USERPROFILE",
              "HOMEDRIVE",
              "HOMEPATH",
              "PROGRAMFILES",
              "PROGRAMFILES(X86)",
              "PROGRAMW6432",
              "PROGRAMDATA",
              "LOCALAPPDATA",
              "APPDATA",
              "TEMP",
              "TMP",
              "TMPDIR",
              "POWERSHELL",
              "PWSH",
          ]
        : [
              "HOME",
              "LOGNAME",
              "PATH",
              "SHELL",
              "USER",
              "__CF_USER_TEXT_ENCODING",
              "LANG",
              "LC_ALL",
              "TERM",
              "TMPDIR",
              "TZ",
          ];

/**
 * Certificate settings Codex also passes when they are set and not empty, made absolute
 * (`CUSTOM_CA_ENV_KEYS` in Codex's `codex-rs/network-proxy/src/certs.rs`).
 */
const CODEX_CERTIFICATE_VARIABLES = [
    "CODEX_CA_CERTIFICATE",
    "SSL_CERT_FILE",
    "REQUESTS_CA_BUNDLE",
    "CURL_CA_BUNDLE",
    "NODE_EXTRA_CA_CERTS",
    "GIT_SSL_CAINFO",
    "CARGO_HTTP_CAINFO",
    "PIP_CERT",
    "BUNDLE_SSL_CA_CERT",
    "npm_config_cafile",
    "NPM_CONFIG_CAFILE",
];

/**
 * The environment a stdio MCP server started on this machine is given, besides the MCP SDK's own
 * safe default (`HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM`, and `USER` outside Windows), which
 * the SDK always puts under it. It follows where the server was configured, as its `imported`
 * marker says:
 *
 * - Happy Agent's own server gets its `env` and nothing else of the daemon's environment, which
 *   can hold provider credentials.
 * - A server imported from Codex gets what Codex gives it: Codex's default variables, the ones
 *   its `env_vars` names, and the certificate settings, read from the daemon's environment now,
 *   then its `env` over them.
 * - A server imported from Claude Code gets what Claude Code gives it: the whole environment of
 *   the program that starts it, here the daemon, with its `env` over it.
 * - A server imported from Antigravity, OpenCode, or Grok CLI gets the SDK's safe default
 *   environment with its configured `env` over it, keeping daemon credentials out of child
 *   processes.
 *
 * Undefined leaves the SDK's default alone. A server on a runner never comes here: it inherits
 * the runner's own environment, where Codex's variables are read as well.
 */
export function mcpServerEnvironment(
    config: StdioServerConfig,
): Record<string, string> | undefined {
    const imported = config.imported;
    if (imported === undefined) return config.env === undefined ? undefined : { ...config.env };
    if (imported.source === "claude_code") return { ...daemonEnvironment(), ...config.env };
    if (imported.source !== "codex") {
        return config.env === undefined ? undefined : { ...config.env };
    }
    const environment = new Map<string, readonly [string, string]>();
    const set = (name: string, value: string) => environment.set(variableKey(name), [name, value]);
    for (const name of [...CODEX_DEFAULT_VARIABLES, ...(imported.envVars ?? [])]) {
        const value = daemonVariable(name);
        if (value !== undefined) set(name, value);
    }
    for (const name of CODEX_CERTIFICATE_VARIABLES) {
        const value = daemonVariable(name);
        if (value !== undefined && value.length > 0) set(name, resolve(value));
    }
    for (const [name, value] of Object.entries(config.env ?? {})) set(name, value);
    return Object.fromEntries(environment.values());
}

/**
 * A variable of the daemon's environment, or undefined. Only a variable counts: a name such as
 * `toString` is a property every object inherits, not one of its variables.
 */
export function daemonVariable(name: string): string | undefined {
    const value = Object.hasOwn(process.env, name) ? process.env[name] : undefined;
    return typeof value === "string" ? value : undefined;
}

function daemonEnvironment(): Record<string, string> {
    return Object.fromEntries(
        Object.entries(process.env).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
    );
}

/** Windows names variables without regard to letter case, as Codex does there. */
function variableKey(name: string): string {
    return process.platform === "win32" ? name.toUpperCase() : name;
}
