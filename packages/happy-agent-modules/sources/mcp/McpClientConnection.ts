import { extractWWWAuthenticateParams } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
    CancelledNotificationSchema,
    ElicitRequestSchema,
    type ElicitRequest,
    type RequestId,
} from "@modelcontextprotocol/sdk/types.js";
import type { FetchLike, Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { Compute } from "@slopus/happy-agent-compute";
import { asyncLock, type AsyncLock, type Context } from "@steve.kite/stdlib";

import type { HappyAgentConfigValues } from "../config/index.js";
import type { McpElicitationResult } from "./Mcp.js";
import { MachineStdioTransport } from "./impl/MachineStdioTransport.js";
import { McpNeedsAuthError } from "./impl/McpNeedsAuthError.js";
import { daemonVariable, mcpServerEnvironment } from "./impl/mcpServerEnvironment.js";
import { INVALID_MCP_SERVER_URL, mcpServerUrl } from "./impl/mcpServerUrl.js";
import { McpToolDeadline } from "./impl/McpToolDeadline.js";

type ServerConfig = HappyAgentConfigValues["mcpServers"][string];
/** `signal` aborts when the server withdraws its request or the connection ends. */
type ElicitationHandler = (
    request: ElicitRequest,
    signal: AbortSignal,
) => Promise<McpElicitationResult>;

const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;
const DEFAULT_TOOL_TIMEOUT_MS = 60_000;
/** The longest delay a timer takes; a tool call's own deadline ends it long before. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;
/** The longest hint kept from a server's auth challenge; a longer one is dropped. */
const MAX_CHALLENGE_HINT_LENGTH = 2_048;

/** One live MCP SDK client and the transport/process it owns. */
export class McpClientConnection {
    readonly client: Client;
    readonly config: ServerConfig;
    readonly name: string;
    readonly #callLock: AsyncLock = asyncLock({ reentry: "block" });
    #elicitation: ElicitationHandler | undefined;
    /** Elicitations still waiting on a person, by the server's request ID. */
    readonly #withdrawals = new Map<RequestId, AbortController>();
    /** The last time the server asked for a login, while connecting. */
    #challenge: McpNeedsAuthError | undefined;
    #connected = false;
    /**
     * Called when a connected HTTP server starts refusing requests for want of a login, such as
     * after its token was revoked. The connection itself never starts a login.
     */
    onauthrequired: ((challenge: McpNeedsAuthError) => void) | undefined;

    private constructor(name: string, config: ServerConfig, client: Client) {
        this.name = name;
        this.config = config;
        this.client = client;
        // A request that arrives outside a tool call belongs to no agent, so no person can be
        // asked about it.
        client.setRequestHandler(ElicitRequestSchema, async (request, extra) => {
            const elicitation = this.#elicitation;
            if (elicitation === undefined) return { action: "decline" };
            const withdrawn = new AbortController();
            this.#withdrawals.set(extra.requestId, withdrawn);
            try {
                return await elicitation(
                    request,
                    AbortSignal.any([extra.signal, withdrawn.signal]),
                );
            } finally {
                this.#withdrawals.delete(extra.requestId);
            }
        });
        /*
         * Replaces the SDK's own handler, which ignores a cancellation of request 0: the first
         * request a server sends, and so usually its first elicitation. Left alone, a person could
         * approve a request the server had already given up on. Elicitation is the only request
         * this client serves for long enough to be cancelled.
         */
        client.setNotificationHandler(CancelledNotificationSchema, (notification) => {
            const requestId = notification.params.requestId;
            if (requestId === undefined) return;
            this.#withdrawals.get(requestId)?.abort(notification.params.reason);
        });
    }

    /**
     * @param runner Where a stdio server runs when it is not this machine: a runner's machine and
     * the context its process lives in. HTTP servers are always reached from this machine.
     * @param authorizedFetch For an HTTP server with a saved login, the fetch that presents and
     * refreshes its token. It never starts a login.
     */
    static async connect(
        name: string,
        config: ServerConfig,
        runner?: { readonly ctx: Context; readonly machine: Compute },
        authorizedFetch?: FetchLike,
    ): Promise<McpClientConnection> {
        const client = new Client(
            { name: "happy-agent", version: "1.0.0" },
            { capabilities: { elicitation: { form: {} } } },
        );
        const connection = new McpClientConnection(name, config, client);
        const serverUrl = config.transport === "http" ? mcpServerUrl(config.url) : undefined;
        if (config.transport === "http" && serverUrl === undefined) {
            throw new Error(INVALID_MCP_SERVER_URL);
        }
        const headers = config.transport === "http" ? httpHeaders(config) : undefined;
        const environment =
            config.transport === "stdio" && runner === undefined
                ? mcpServerEnvironment(config)
                : undefined;
        /*
         * No auth provider is given to the SDK. With one, a 401 makes the SDK discover the
         * authorization server and register a client before it would ask for a login, so a
         * background connect would reach out to servers nobody asked it to. A 401 or a 403 for
         * want of scope is noted here instead, and the connect reports that the server needs a
         * login.
         */
        const transport =
            config.transport === "stdio" && runner !== undefined
                ? // The server inherits the runner's own environment, where the variables a Codex
                  // server's `env_vars` names are read too; only configured values travel there.
                  new MachineStdioTransport(runner.ctx, runner.machine, {
                      command: config.command,
                      args: config.args ?? [],
                      ...(config.cwd === undefined ? {} : { cwd: config.cwd }),
                      ...(config.env === undefined ? {} : { environment: config.env }),
                  })
                : config.transport === "stdio"
                  ? new StdioClientTransport({
                        command: config.command,
                        ...(config.args === undefined ? {} : { args: [...config.args] }),
                        ...(config.cwd === undefined ? {} : { cwd: config.cwd }),
                        ...(environment === undefined ? {} : { env: environment }),
                        stderr: "pipe",
                    })
                  : new StreamableHTTPClientTransport(serverUrl!, {
                        requestInit: { headers: headers!.headers },
                        fetch: connection.#watchChallenges(authorizedFetch ?? fetch),
                    });
        if (transport instanceof StdioClientTransport) {
            transport.stderr?.on("data", () => undefined);
        }
        try {
            await client.connect(transport as unknown as Transport, {
                timeout: config.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
            });
            connection.#connected = true;
            return connection;
        } catch (error) {
            await client.close().catch(() => undefined);
            if (connection.#challenge !== undefined) {
                // Refused without a header its configuration reads from a variable that is not
                // set here: the person is told that, not asked for a login it may not need.
                if (headers !== undefined && headers.unset.length > 0) {
                    throw new Error(unsetHeaderVariablesMessage(name, headers.unset));
                }
                // A server with its own configured credential that refuses it has simply failed:
                // a Happy login would be sent beside that credential, not instead of it.
                if (!hasConfiguredAuthorization(config)) throw connection.#challenge;
            }
            throw error;
        }
    }

    /** Note every 401, and every 403 for want of scope, the server answers with. */
    #watchChallenges(fetchFn: FetchLike): FetchLike {
        return async (input, init) => {
            const response = await fetchFn(input, init);
            const challenge = authChallenge(response);
            if (challenge !== undefined) {
                if (this.#connected) this.onauthrequired?.(challenge);
                else this.#challenge = challenge;
            }
            return response;
        };
    }

    async callTool(
        ctx: Context,
        input: { readonly name: string; readonly arguments?: Record<string, unknown> },
        elicitation: ElicitationHandler,
    ): Promise<unknown> {
        return await this.#callLock.runInLock(ctx, async () => {
            const deadline = new McpToolDeadline(
                this.config.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS,
            );
            this.#elicitation = async (request, signal) =>
                await deadline.pausedWhile(async () => await elicitation(request, signal));
            try {
                return await this.client.callTool(
                    {
                        name: input.name,
                        ...(input.arguments === undefined ? {} : { arguments: input.arguments }),
                    },
                    undefined,
                    {
                        timeout: MAX_TIMER_DELAY_MS,
                        signal:
                            ctx.lifetime === undefined
                                ? deadline.signal
                                : AbortSignal.any([ctx.lifetime, deadline.signal]),
                    },
                );
            } finally {
                deadline.dispose();
                this.#elicitation = undefined;
            }
        });
    }

    async close(): Promise<void> {
        await this.client.close();
    }
}

function authChallenge(response: Response): McpNeedsAuthError | undefined {
    if (response.status !== 401 && response.status !== 403) return undefined;
    const { error, resourceMetadataUrl, scope } = extractWWWAuthenticateParams(response);
    const insufficientScope = response.status === 403;
    if (insufficientScope && error !== "insufficient_scope") return undefined;
    const metadata = resourceMetadataUrl?.href;
    return new McpNeedsAuthError({
        insufficientScope,
        ...(metadata === undefined || metadata.length > MAX_CHALLENGE_HINT_LENGTH
            ? {}
            : { resourceMetadataUrl: metadata }),
        ...(scope === undefined || scope.length > MAX_CHALLENGE_HINT_LENGTH ? {} : { scope }),
    });
}

/**
 * Whether the server's configuration gives it an Authorization header of its own: a static one,
 * a bearer token variable, or, for a server imported from Codex, a header read from a variable.
 */
export function hasConfiguredAuthorization(config: ServerConfig): boolean {
    if (config.transport !== "http") return false;
    const environmentHeaders =
        config.imported?.source === "codex" ? (config.imported.envHttpHeaders ?? {}) : {};
    return (
        config.bearerTokenEnvVar !== undefined ||
        [...Object.keys(config.headers ?? {}), ...Object.keys(environmentHeaders)].some(
            (name) => name.toLowerCase() === "authorization",
        )
    );
}

/** A header the configuration reads from a variable that is not set, by their names. */
interface UnsetHeaderVariable {
    readonly header: string;
    readonly variable: string;
}

/**
 * The headers sent to an HTTP server, read now from this machine's environment where the
 * configuration names a variable, and the headers left out because their variable is not set.
 * A Codex header read from a variable replaces a static one of the same name, and is left out,
 * as Codex leaves it out, when the variable is not set or is blank.
 */
function httpHeaders(config: Extract<ServerConfig, { transport: "http" }>): {
    readonly headers: Headers;
    readonly unset: readonly UnsetHeaderVariable[];
} {
    const headers = new Headers(config.headers);
    if (config.bearerTokenEnvVar !== undefined) {
        const token = daemonVariable(config.bearerTokenEnvVar)?.trim();
        if (token === undefined || token.length === 0) {
            throw new Error(
                `MCP bearer token environment variable ${config.bearerTokenEnvVar} is missing.`,
            );
        }
        headers.set("Authorization", `Bearer ${token}`);
    }
    const unset: UnsetHeaderVariable[] = [];
    if (config.imported?.source === "codex") {
        for (const [header, variable] of Object.entries(config.imported.envHttpHeaders ?? {})) {
            const value = daemonVariable(variable);
            if (value === undefined || value.trim().length === 0) {
                unset.push({ header, variable });
                continue;
            }
            headers.set(header, value);
        }
    }
    return { headers, unset };
}

/** Why a server refused a connection that left out headers whose variables are not set. */
function unsetHeaderVariablesMessage(name: string, unset: readonly UnsetHeaderVariable[]): string {
    const headers = list(unset.map(({ header }) => `"${header}"`));
    const variables = list(unset.map(({ variable }) => variable));
    return unset.length === 1
        ? `MCP server "${name}" refused the connection. Its configuration reads the ${headers} header from the environment variable ${variables}, which is not set where Hermit runs.`
        : `MCP server "${name}" refused the connection. Its configuration reads the ${headers} headers from the environment variables ${variables}, which are not set where Hermit runs.`;
}

function list(items: readonly string[]): string {
    return items.length <= 1
        ? (items[0] ?? "")
        : `${items.slice(0, -1).join(", ")} and ${items.at(-1)!}`;
}
