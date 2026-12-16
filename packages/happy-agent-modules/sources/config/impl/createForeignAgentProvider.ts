import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import { agentModuleConfig, agentPermissionMode } from "@slopus/happy-agent-base";
import {
    AcpProvider,
    foreignAgent,
    type AcpPermissionQuestion,
    type AcpTurnEnvironment,
    type BaseProvider,
    type BaseSession,
    type ForeignAgent,
    type ForeignAgentStart,
    type ForeignAgentTurnEnvironment,
    type HarnessCallbacks,
    type HarnessPermissionQuestion,
    type HarnessPlanUpdate,
    type HarnessSlashCommand,
    type HarnessTurnDiffUpdate,
    type HarnessUserInputRequest,
    type HarnessUserInputResponse,
    type ProviderUsage,
    type SessionOptions,
} from "@slopus/happy-providers";
import type { Context } from "@steve.kite/stdlib";

import type { HappyAgentConfigValues, HappyAgentConfiguration } from "../ConfigModule.js";
import type { LiveForeignSession } from "../HarnessCallbacks.js";
import type { HarnessPermissionDecision } from "../HarnessPermission.js";
import { CredentialDiagnosticSources } from "./credentialDiagnosticSanitizer.js";
import {
    harnessAcceptsProvider,
    isAttachedHarness,
    isOwnLoginHarness,
    OWN_LOGIN_HARNESS_TYPES,
    type Harness,
} from "./harnesses.js";
import { withClaudeEntrypointLabel } from "./withClaudeEntrypointLabel.js";

type ConfiguredProvider = HappyAgentConfigValues["providers"][string];

/** The account entry an own-login harness is offered as. */
export type ForeignAgentConfiguredProvider = Extract<
    ConfiguredProvider,
    { readonly type: (typeof OWN_LOGIN_HARNESS_TYPES)[number] }
>;

export function isForeignAgentProvider(
    provider: ConfiguredProvider,
): provider is ForeignAgentConfiguredProvider {
    return (OWN_LOGIN_HARNESS_TYPES as readonly string[]).includes(provider.type);
}

/**
 * One foreign agent on one account: Claude Code or Codex CLI on a `claude` or `codex` provider
 * that harness accepts, or an agent with its own login on the account named after its harness.
 */
export interface ForeignAgentRoute {
    readonly harnessId: string;
    readonly harness: Harness;
    /** The account its models are listed under. */
    readonly providerId: string;
    readonly provider: ConfiguredProvider;
    readonly agent: ForeignAgent;
    /** Whether `[feature.claude_entrypoint_label]` is on. */
    readonly claudeEntrypointLabel: boolean;
}

/** Every route an enabled harness serves, whether or not its account is enabled. */
export function foreignAgentRoutes(
    configuration: HappyAgentConfiguration,
): readonly ForeignAgentRoute[] {
    const { harnesses, providers } = configuration.values;
    const claudeEntrypointLabel = configuration.values.feature.claudeEntrypointLabel.enabled;
    const routes: ForeignAgentRoute[] = [];
    for (const [harnessId, harness] of Object.entries(harnesses)) {
        if (!harness.enabled) continue;
        if (isOwnLoginHarness(harness)) {
            const provider = providers[harnessId];
            if (provider === undefined) continue;
            routes.push({
                harnessId,
                harness,
                providerId: harnessId,
                provider,
                agent: foreignAgent(harness.type, harnessId),
                claudeEntrypointLabel,
            });
            continue;
        }
        if (!isAttachedHarness(harness)) continue;
        for (const [providerId, provider] of Object.entries(providers)) {
            if (!harnessAcceptsProvider(harness, providerId, provider)) continue;
            routes.push({
                harnessId,
                harness,
                providerId,
                provider,
                agent: foreignAgent(harness.type, harnessId),
                claudeEntrypointLabel,
            });
        }
    }
    return routes;
}

/** The foreign agent serving `modelId` on `providerId`, if any does. */
export function foreignAgentRouteForModel(
    configuration: HappyAgentConfiguration,
    providerId: string,
    modelId: string | undefined,
): ForeignAgentRoute | undefined {
    if (modelId === undefined) return undefined;
    return foreignAgentRoutes(configuration).find(
        (route) =>
            route.providerId === providerId && modelId.startsWith(`${route.agent.modelPrefix}/`),
    );
}

/** Whether Happy's own loop runs on `providerId`. */
export function happyHarnessAccepts(
    configuration: HappyAgentConfiguration,
    providerId: string,
    provider: ConfiguredProvider,
): boolean {
    if (isForeignAgentProvider(provider)) return false;
    const happy = configuration.values.harnesses["happy"];
    return happy === undefined || harnessAcceptsProvider(happy, providerId, provider);
}

/**
 * The foreign agent behind one route: `ClaudeAgentProvider` for Claude Code,
 * `CodexAppServerProvider` for Codex CLI, and `AcpProvider` for ACP-backed harnesses.
 *
 * The agent runs in the Happy agent's own folder — the one its compute is configured with — under
 * the permission mode the Happy agent is in when each turn starts. Outbound callbacks (permission
 * asks, interactive user-input prompts, plans, turn diffs, and native slash command updates) route
 * through `harnessHooks` and `askPermission`, and live session open/close lifecycle hooks decorate
 * `provider.session` and `session.destroy` in place without wrapping away provider identity or
 * `provider.externalSessions`. Its session records live in a private directory per harness and
 * account, so two accounts never continue each other's foreign sessions.
 */
export function createForeignAgentProvider(
    route: ForeignAgentRoute,
    agentHome: string,
    onAccountUsage?: (usage: ProviderUsage) => void,
    askPermission?: ForeignAgentPermissionAsker,
    environment?: Readonly<NodeJS.ProcessEnv>,
    harnessHooks?: ForeignAgentProviderHooks,
): BaseProvider {
    const directory = foreignAgentDirectory(agentHome, route);
    const effectiveAskPermission = askPermission ?? harnessHooks?.requestPermission;
    const provider = route.agent.createProvider({
        start: {
            ...foreignAgentStart(route, environment),
            // The agent names a reading after its vendor; it belongs to the account it ran on.
            onAccountUsage: (usage) => onAccountUsage?.({ ...usage, providerId: route.providerId }),
        },
        stateDirectory: directory,
        environment: (ctx): ForeignAgentTurnEnvironment => {
            const callbacks: HarnessCallbacks = {
                ...(effectiveAskPermission === undefined
                    ? {}
                    : {
                          requestPermission: (
                              question: HarnessPermissionQuestion,
                              signal: AbortSignal,
                          ) => effectiveAskPermission(ctx, route.harnessId, question, signal),
                      }),
                ...(harnessHooks?.requestUserInput === undefined
                    ? {}
                    : {
                          requestUserInput: (
                              request: HarnessUserInputRequest,
                              signal: AbortSignal,
                          ) =>
                              harnessHooks.requestUserInput!(ctx, route.harnessId, request, signal),
                      }),
                ...(harnessHooks?.reportPlan === undefined
                    ? {}
                    : {
                          reportPlan: (plan: HarnessPlanUpdate) => {
                              harnessHooks.reportPlan!(ctx, route.harnessId, plan);
                          },
                      }),
                ...(harnessHooks?.onDiffUpdated === undefined
                    ? {}
                    : {
                          onDiffUpdated: (diff: HarnessTurnDiffUpdate) => {
                              harnessHooks.onDiffUpdated!(ctx, route.harnessId, diff);
                          },
                      }),
                ...(harnessHooks?.onCommandsChanged === undefined
                    ? {}
                    : {
                          onCommandsChanged: (commands: readonly HarnessSlashCommand[]) => {
                              harnessHooks.onCommandsChanged!(ctx, route.harnessId, commands);
                          },
                      }),
            };
            const hasCallbacks = Object.keys(callbacks).length > 0;
            return {
                ...foreignAgentTurnEnvironment(ctx, directory),
                ...(hasCallbacks ? { callbacks } : {}),
            };
        },
    });
    if (
        harnessHooks?.onSessionOpened !== undefined ||
        harnessHooks?.onSessionClosed !== undefined
    ) {
        decorateForeignProviderSessions(provider, route, harnessHooks);
    }
    return provider;
}

const SENSITIVE_HARNESS_ENV_KEY =
    /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASS|CREDENTIAL|CREDENTIALS|AUTH|COOKIE|APIKEY|CODEX_HOME|CLAUDE_CONFIG_DIR)$/iu;

const KNOWN_VENDOR_CREDENTIAL_ENV_KEYS = [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CONFIG_DIR",
    "OPENAI_API_KEY",
    "CODEX_HOME",
    "GEMINI_API_KEY",
] as const;

/**
 * Record every credential value, path, config key, and sensitive environment variable consulted
 * when constructing a foreign agent provider for `route` into `sources`.
 */
export function recordForeignRouteDiagnostics(
    route: ForeignAgentRoute,
    sources: CredentialDiagnosticSources,
    environment?: Readonly<NodeJS.ProcessEnv>,
): void {
    const { harness, provider, agent } = route;
    if (harness.apiKey !== undefined) {
        sources.add(`harnesses.${route.harnessId}.api_key`);
        sources.add(harness.apiKey);
    }
    let credentialEnv: NodeJS.ProcessEnv = {};
    if (provider.type === "claude") {
        sources.configured("oauth_token", provider.oauthToken);
        sources.configured("api_key", provider.apiKey);
        sources.configured("auth_token", provider.authToken);
        sources.configured("config_dir", provider.configDir);
        sources.path(provider.configDir);
        sources.configured("base_url", provider.baseUrl);
        credentialEnv = agent.credentialEnvironment({
            ...(provider.oauthToken === undefined ? {} : { oauthToken: provider.oauthToken }),
            ...(provider.apiKey === undefined ? {} : { apiKey: provider.apiKey }),
            ...(provider.authToken === undefined ? {} : { authToken: provider.authToken }),
            ...(provider.configDir === undefined ? {} : { configDir: provider.configDir }),
        });
    } else if (provider.type === "codex") {
        sources.configured("api_key", provider.apiKey);
        sources.configured("auth_file", provider.authFile);
        sources.path(provider.authFile);
        if (provider.authFile !== undefined) {
            const authDir = dirname(provider.authFile);
            if (authDir !== "." && authDir !== ".." && authDir !== dirname(authDir)) {
                sources.path(authDir);
            }
        }
        sources.configured("base_url", provider.baseUrl);
        const configDir =
            provider.authFile !== undefined && basename(provider.authFile) === "auth.json"
                ? dirname(provider.authFile)
                : undefined;
        credentialEnv = agent.credentialEnvironment({
            ...(provider.apiKey === undefined ? {} : { apiKey: provider.apiKey }),
            ...(configDir === undefined ? {} : { configDir }),
        });
    } else if (provider.type === "antigravity" || provider.type === "opencode") {
        sources.configured("api_key", provider.apiKey);
        credentialEnv = agent.credentialEnvironment(
            provider.apiKey === undefined ? {} : { apiKey: provider.apiKey },
        );
    }
    for (const [key, value] of Object.entries(credentialEnv)) {
        sources.environment(key, value);
    }
    if (harness.env !== undefined) {
        for (const [key, value] of Object.entries(harness.env)) {
            if (SENSITIVE_HARNESS_ENV_KEY.test(key)) {
                sources.add(`harnesses.${route.harnessId}.env.${key}`);
                sources.environment(key, value);
            }
        }
    }
    const readEnv = (key: string): string | undefined =>
        environment !== undefined && Object.hasOwn(environment, key)
            ? environment[key]
            : process.env[key];
    for (const key of KNOWN_VENDOR_CREDENTIAL_ENV_KEYS) {
        const value = readEnv(key);
        sources.environment(key, value);
        if (key === "CLAUDE_CONFIG_DIR" || key === "CODEX_HOME") {
            sources.path(value);
        }
    }
    const home = environment?.["HOME"]?.trim() || homedir();
    if (
        provider.type === "claude" &&
        provider.configDir === undefined &&
        !readEnv("CLAUDE_CONFIG_DIR")?.trim()
    ) {
        sources.path(join(home, ".claude"));
    }
    if (
        provider.type === "codex" &&
        provider.authFile === undefined &&
        !readEnv("CODEX_HOME")?.trim()
    ) {
        sources.path(join(home, ".codex"));
        sources.path(join(home, ".codex", "auth.json"));
    }
}

/**
 * Construct a foreign agent provider wrapped with `CredentialDiagnosticSanitizer`, redacting its
 * configured credentials, paths, sensitive env variables, and hostnames from construction errors,
 * session/run/compact errors, and `externalSessions.list`/`read` errors.
 */
export function createProtectedForeignAgentProvider(
    route: ForeignAgentRoute,
    agentHome: string,
    hosts: readonly string[],
    onAccountUsage?: (usage: ProviderUsage) => void,
    askPermission?: ForeignAgentPermissionAsker,
    environment?: Readonly<NodeJS.ProcessEnv>,
    harnessHooks?: ForeignAgentProviderHooks,
): BaseProvider {
    const sources = new CredentialDiagnosticSources(route.providerId, hosts);
    recordForeignRouteDiagnostics(route, sources, environment);
    try {
        const concrete = createForeignAgentProvider(
            route,
            agentHome,
            onAccountUsage,
            askPermission,
            environment,
            harnessHooks,
        );
        return sources.snapshot().protect(concrete);
    } catch (error) {
        throw sources.snapshot().error(error);
    }
}

function decorateForeignProviderSessions(
    provider: BaseProvider,
    route: ForeignAgentRoute,
    harnessHooks: ForeignAgentProviderHooks,
): void {
    const openSession = provider.session.bind(provider);
    const onSessionOpened = harnessHooks.onSessionOpened;
    const onSessionClosed = harnessHooks.onSessionClosed;
    const harnessName =
        route.harness.name ?? (route.agent.type === "acp" ? route.harnessId : route.agent.label);
    const trackedSessions = new WeakSet<BaseSession>();
    Object.defineProperty(provider, "session", {
        configurable: true,
        writable: true,
        value: async (sessionId: string, options: SessionOptions): Promise<BaseSession> => {
            const session = await openSession(sessionId, options);
            if (!trackedSessions.has(session)) {
                trackedSessions.add(session);
                const destroy = session.destroy.bind(session);
                let closed = false;
                const markClosed = (): void => {
                    if (closed) return;
                    closed = true;
                    onSessionClosed?.(sessionId, session);
                };
                Object.defineProperty(session, "destroy", {
                    configurable: true,
                    writable: true,
                    value: (): void | Promise<void> => {
                        let result: void | Promise<void>;
                        try {
                            result = destroy();
                        } catch (error) {
                            markClosed();
                            throw error;
                        }
                        if (
                            result !== undefined &&
                            typeof (result as PromiseLike<void>).then === "function"
                        ) {
                            return Promise.resolve(result).finally(markClosed);
                        }
                        markClosed();
                        return result;
                    },
                });
            }
            onSessionOpened?.({
                agentId: sessionId,
                harnessId: route.harnessId,
                harnessType: route.agent.type,
                harnessName,
                providerId: route.providerId,
                provider,
                session,
            });
            return session;
        },
    });
}

/**
 * The foreign agent behind one route, started with none of its own tools, so it reads only
 * through the Happy tools its session is given and changes nothing: Happy's permission reviewer
 * on that route. Every turn runs read-only, whatever mode its caller is in, and nothing it asks
 * about is put to anyone. Throws when the route's agent cannot be started this way.
 */
export function createReadOnlyForeignAgentProvider(
    route: ForeignAgentRoute,
    agentHome: string,
    environment?: Readonly<NodeJS.ProcessEnv>,
): AcpProvider {
    const agent = route.agent;
    if (agent.connectReadOnly === undefined) {
        throw new Error(`${agent.label} cannot be started without its own tools.`);
    }
    const directory = join(foreignAgentDirectory(agentHome, route), "read-only");
    return new AcpProvider({
        connect: agent.connectReadOnly(foreignAgentStart(route, environment)),
        stateDirectory: directory,
        environment: (ctx) => ({
            ...foreignAgentTurnEnvironment(ctx, directory),
            permissionMode: "read_only",
        }),
        profile: agent.profile,
    });
}

/** Decides what a route's foreign agent asks, on behalf of `ctx`'s agent. */
export type ForeignAgentPermissionAsker = (
    ctx: Context,
    harnessId: string,
    question: AcpPermissionQuestion,
    signal: AbortSignal,
) => Promise<HarnessPermissionDecision>;

/** Handles structured mid-turn user-input prompts from a foreign agent. */
export type ForeignAgentUserInputAsker = (
    ctx: Context,
    harnessId: string,
    request: HarnessUserInputRequest,
    signal: AbortSignal,
) => Promise<HarnessUserInputResponse>;

/** Observes plan snapshots emitted by a foreign agent during a turn. */
export type ForeignAgentPlanListener = (
    ctx: Context,
    harnessId: string,
    plan: HarnessPlanUpdate,
) => void;

/** Observes unified turn diffs emitted by a foreign agent during a turn. */
export type ForeignAgentDiffListener = (
    ctx: Context,
    harnessId: string,
    diff: HarnessTurnDiffUpdate,
) => void;

/** Observes changes to slash commands advertised by a foreign agent. */
export type ForeignAgentCommandsChangedListener = (
    ctx: Context,
    harnessId: string,
    commands: readonly HarnessSlashCommand[],
) => void;

/** Outbound harness callbacks and live session lifecycle hooks for a foreign agent provider. */
export interface ForeignAgentProviderHooks {
    readonly requestPermission?: ForeignAgentPermissionAsker;
    readonly requestUserInput?: ForeignAgentUserInputAsker;
    readonly reportPlan?: ForeignAgentPlanListener;
    readonly onDiffUpdated?: ForeignAgentDiffListener;
    readonly onCommandsChanged?: ForeignAgentCommandsChangedListener;
    readonly onSessionOpened?: (live: LiveForeignSession) => void;
    readonly onSessionClosed?: (agentId: string, session: BaseSession) => void;
}

/** The private directory one route keeps its state in. */
export function foreignAgentDirectory(agentHome: string, route: ForeignAgentRoute): string {
    const harness = join(agentHome, "foreign-agents", encodeURIComponent(route.harnessId));
    return route.harnessId === route.providerId
        ? harness
        : join(harness, encodeURIComponent(route.providerId));
}

/**
 * How one route's agent is started: the account's credentials in the form its CLI reads them,
 * and the harness's command, arguments and extra variables. Claude Code also gets Happy's
 * entrypoint label when that feature is on.
 */
export function foreignAgentStart(
    route: ForeignAgentRoute,
    environment?: Readonly<NodeJS.ProcessEnv>,
): ForeignAgentStart {
    const { harness, provider, agent } = route;
    const credentials =
        provider.type === "claude"
            ? {
                  ...(provider.oauthToken === undefined ? {} : { oauthToken: provider.oauthToken }),
                  ...(provider.apiKey === undefined ? {} : { apiKey: provider.apiKey }),
                  ...(provider.authToken === undefined ? {} : { authToken: provider.authToken }),
                  ...(provider.configDir === undefined ? {} : { configDir: provider.configDir }),
              }
            : provider.type === "codex"
              ? {
                    ...(provider.apiKey === undefined ? {} : { apiKey: provider.apiKey }),
                    ...(provider.authFile === undefined
                        ? {}
                        : { configDir: codexHome(provider.authFile) }),
                }
              : provider.type === "antigravity" || provider.type === "opencode"
                ? provider.apiKey === undefined
                    ? {}
                    : { apiKey: provider.apiKey }
                : {};
    return {
        ...(harness.command === undefined ? {} : { command: harness.command }),
        ...(harness.args === undefined ? {} : { args: harness.args }),
        env: withClaudeEntrypointLabel(
            { ...environment, ...agent.credentialEnvironment(credentials), ...harness.env },
            agent.type === "claude-code" && route.claudeEntrypointLabel,
        ),
    };
}

/** Codex reads its login from `$CODEX_HOME/auth.json`. */
function codexHome(authFile: string): string {
    if (basename(authFile) !== "auth.json") {
        throw new Error(
            `Codex CLI reads its login from a folder's auth.json; "${authFile}" is not one.`,
        );
    }
    return dirname(authFile);
}

/**
 * A request without an agent's compute, such as naming a chat, still starts a whole foreign
 * agent. It gets an empty private folder and read-only access instead of the daemon's own folder.
 */
function foreignAgentTurnEnvironment(ctx: Context, stateDirectory: string): AcpTurnEnvironment {
    const compute = agentModuleConfig(ctx, "compute");
    if (typeof compute?.["cwd"] === "string" && compute["cwd"].length > 0) {
        return { cwd: compute["cwd"], permissionMode: agentPermissionMode(ctx) };
    }
    const cwd = join(stateDirectory, "detached");
    mkdirSync(cwd, { recursive: true, mode: 0o700 });
    return { cwd, permissionMode: "read_only" };
}
