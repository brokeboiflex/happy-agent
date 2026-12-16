import type { Context } from "@steve.kite/stdlib";

import type { BaseProvider } from "@/core/BaseProvider.js";
import type { HarnessCallbacks } from "@/core/HarnessPorts.js";
import type { ProviderUsage } from "@/core/ProviderUsage.js";
import type { SessionReasoningEffort } from "@/core/SessionRunRequest.js";
import type { AcpConnect } from "@/protocol/acp/AcpConnection.js";
import {
    AcpProvider,
    type AcpAgentLaunch,
    type AcpAgentProfile,
    type AcpPermissionMode,
    type AcpTurnEnvironment,
} from "@/protocol/acp/AcpProvider.js";
import type { AcpSelectValue } from "@/protocol/acp/impl/acpConfigOptions.js";
import { acpConnectionSpawn } from "@/protocol/acp/impl/acpConnectionSpawn.js";

/**
 * The foreign agents Happy can drive, by harness type: Claude Code and Codex through their own
 * typed APIs; Antigravity, OpenCode, and any other agent through the Agent Client Protocol.
 */
export type ForeignAgentType = "claude-code" | "codex-cli" | "antigravity" | "opencode" | "acp";

export const FOREIGN_AGENT_TYPES: readonly ForeignAgentType[] = [
    "claude-code",
    "codex-cli",
    "antigravity",
    "opencode",
    "acp",
];

/**
 * One model a foreign agent serves, under Happy's `<prefix>/<the agent's model value>` ID. The
 * prefix is the agent's type, or `acp/<harness>` for a configured ACP agent.
 */
export interface ForeignAgentModel {
    readonly id: string;
    readonly name: string;
    readonly effortLevels: readonly SessionReasoningEffort[];
    readonly defaultEffort: SessionReasoningEffort;
    readonly contextWindow: number;
}

/** Credentials a foreign agent may be started with instead of its CLI's default login. */
export interface ForeignAgentCredentials {
    readonly apiKey?: string;
    readonly authToken?: string;
    readonly oauthToken?: string;
    /** The agent CLI's own configuration directory, such as `CLAUDE_CONFIG_DIR` or `CODEX_HOME`. */
    readonly configDir?: string;
}

/** What configuration says about starting one account's agent. */
export interface ForeignAgentStart {
    /**
     * The program to start instead of the agent's default, when the agent starts one. For
     * `claude-code`, this overrides the Claude Agent SDK's `pathToClaudeCodeExecutable`.
     */
    readonly command?: string;
    /**
     * Arguments for a configured `command`. Rejected when non-empty on `claude-code`, because
     * the Claude Agent SDK owns Claude Code's CLI arguments.
     */
    readonly args?: readonly string[];
    /** The credentials' environment and any configured extra variables. */
    readonly env: NodeJS.ProcessEnv;
    /** Told the account limits the agent reports while it works, under its vendor's provider key. */
    readonly onAccountUsage?: (usage: ProviderUsage) => void;
}

/** Per-turn runtime environment resolved for any foreign agent provider. */
export interface ForeignAgentTurnEnvironment {
    readonly cwd: string;
    readonly permissionMode?: AcpPermissionMode;
    readonly callbacks?: HarnessCallbacks;
    /** Legacy permission callback; used when `callbacks.requestPermission` is absent. */
    readonly askPermission?: NonNullable<AcpTurnEnvironment["askPermission"]>;
}

/** Options accepted by `ForeignAgent.createProvider`. */
export interface ForeignAgentProviderOptions {
    readonly start: ForeignAgentStart;
    readonly stateDirectory: string;
    readonly environment: (ctx: Context) => ForeignAgentTurnEnvironment;
    readonly callbacks?: HarnessCallbacks;
}

/** Everything that differs between foreign agents, across native and ACP provider implementations. */
export interface ForeignAgent {
    readonly type: ForeignAgentType;
    readonly label: string;
    /** The model ID prefix, without its trailing slash. */
    readonly modelPrefix: string;
    /**
     * Construct the provider for this foreign agent: `ClaudeAgentProvider` for Claude Code,
     * `CodexAppServerProvider` for Codex CLI, and `AcpProvider` for ACP-backed agents.
     */
    createProvider(options: ForeignAgentProviderOptions): BaseProvider;
    /**
     * How to reach the agent: a first-party driver over the vendor's own typed API, which takes
     * steering mid-turn, or an ACP adapter process. `start` carries the configured overrides.
     */
    connect(start: ForeignAgentStart): AcpConnect;
    /**
     * How to reach the agent with none of its own tools, so it can only read through the Happy
     * tools its session is given, for work that must change nothing, such as reviewing another
     * agent's action. Only an agent that can be started this way has it; it throws when `start`
     * names a command Happy cannot hold to that.
     */
    connectReadOnly?(start: ForeignAgentStart): AcpConnect;
    /** The models assumed until the agent has been asked which it serves. */
    readonly models: readonly ForeignAgentModel[];
    /**
     * Whether the agent reports thinking levels only for the selected model, so discovery selects
     * each model in turn to learn its efforts.
     */
    readonly effortsPerModel?: boolean;
    /** Turn the values of the agent's own model selector into Happy models. */
    readonly modelsFromSelector: (
        values: readonly AcpSelectValue[],
    ) => readonly ForeignAgentModel[];
    readonly profile: AcpAgentProfile;
    /** Environment that hands the configured credentials to the agent's own CLI. */
    credentialEnvironment(credentials: ForeignAgentCredentials): NodeJS.ProcessEnv;
}

/** The agent's own model value for a Happy `<prefix>/<model>` ID. */
export function foreignAgentModelName(
    prefix: string,
    model: string | undefined,
): string | undefined {
    const head = `${prefix}/`;
    return model?.startsWith(head) === true ? model.slice(head.length) : undefined;
}

/** Whether a Happy model ID names a foreign agent's model. */
export function isForeignAgentModel(model: string): boolean {
    return FOREIGN_AGENT_TYPES.some((type) => model.startsWith(`${type}/`));
}

const HAPPY_EFFORTS: readonly SessionReasoningEffort[] = [
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
];

/**
 * Happy models from a model selector whose values carry their efforts in `_meta`, as the
 * first-party drivers report them. Efforts Happy has no name for are left out, and a value with
 * none is offered at medium.
 */
export function foreignModelsWithEfforts(
    prefix: string,
    values: readonly AcpSelectValue[],
    shape: (
        value: string,
        name: string,
    ) => { readonly name: string; readonly contextWindow: number },
): readonly ForeignAgentModel[] {
    return values.map(({ value, name, meta }) => {
        const offered = Array.isArray(meta?.["efforts"]) ? (meta["efforts"] as unknown[]) : [];
        const efforts = HAPPY_EFFORTS.filter((effort) => offered.includes(effort));
        const effortLevels = efforts.length === 0 ? (["medium"] as const) : efforts;
        const preferred = meta?.["defaultEffort"];
        const defaultEffort =
            effortLevels.find((effort) => effort === preferred) ??
            (effortLevels.includes("medium") ? "medium" : effortLevels[0]!);
        return { id: `${prefix}/${value}`, ...shape(value, name), effortLevels, defaultEffort };
    });
}

/** The ACP adapter `start` names, or `fallback` when configuration names none. */
export function foreignAgentLaunch(
    start: ForeignAgentStart,
    fallback: AcpAgentLaunch | undefined,
): AcpAgentLaunch {
    const command = start.command ?? fallback?.command;
    if (command === undefined) throw new Error("The agent has no command to start.");
    const args = start.command === undefined ? (fallback?.args ?? []) : (start.args ?? []);
    return { command, args, env: start.env };
}

/** Speak ACP to an adapter process. */
export function acpSpawnConnect(launch: AcpAgentLaunch): AcpConnect {
    return (cwd, client, signal) => acpConnectionSpawn(launch, cwd, client, signal);
}

/**
 * Merge provider-level default callbacks with per-turn callbacks and bridge legacy `askPermission`
 * into `callbacks.requestPermission` when no explicit `requestPermission` callback is provided.
 */
export function resolveForeignAgentCallbacks(
    turn: ForeignAgentTurnEnvironment,
    defaults?: HarnessCallbacks,
): HarnessCallbacks | undefined {
    const requestPermission =
        turn.callbacks?.requestPermission ?? defaults?.requestPermission ?? turn.askPermission;
    const requestUserInput = turn.callbacks?.requestUserInput ?? defaults?.requestUserInput;
    const reportPlan = turn.callbacks?.reportPlan ?? defaults?.reportPlan;
    const onDiffUpdated = turn.callbacks?.onDiffUpdated ?? defaults?.onDiffUpdated;
    const onCommandsChanged = turn.callbacks?.onCommandsChanged ?? defaults?.onCommandsChanged;

    if (
        requestPermission === undefined &&
        requestUserInput === undefined &&
        reportPlan === undefined &&
        onDiffUpdated === undefined &&
        onCommandsChanged === undefined
    ) {
        return undefined;
    }

    return {
        ...(requestPermission === undefined ? {} : { requestPermission }),
        ...(requestUserInput === undefined ? {} : { requestUserInput }),
        ...(reportPlan === undefined ? {} : { reportPlan }),
        ...(onDiffUpdated === undefined ? {} : { onDiffUpdated }),
        ...(onCommandsChanged === undefined ? {} : { onCommandsChanged }),
    };
}

/**
 * Resolve one turn's normalized `{ cwd, permissionMode?, callbacks? }` for first-party providers
 * (`ClaudeAgentProvider`, `CodexAppServerProvider`), merging provider-level default callbacks and
 * bridging legacy `askPermission` into `callbacks.requestPermission`.
 */
export function adaptForeignAgentTurnEnvironment(
    options: Pick<ForeignAgentProviderOptions, "environment" | "callbacks">,
    ctx: Context,
): {
    readonly cwd: string;
    readonly permissionMode?: AcpPermissionMode;
    readonly callbacks?: HarnessCallbacks;
} {
    const turn = options.environment(ctx);
    const callbacks = resolveForeignAgentCallbacks(turn, options.callbacks);
    return {
        cwd: turn.cwd,
        ...(turn.permissionMode === undefined ? {} : { permissionMode: turn.permissionMode }),
        ...(callbacks === undefined ? {} : { callbacks }),
    };
}

/** Construct an `AcpProvider` from an ACP-backed `ForeignAgent`'s `connect` and `profile`. */
export function createAcpForeignAgentProvider(
    agent: Pick<ForeignAgent, "connect" | "profile">,
    options: ForeignAgentProviderOptions,
): AcpProvider {
    return new AcpProvider({
        connect: agent.connect(options.start),
        stateDirectory: options.stateDirectory,
        environment: options.environment,
        ...(options.callbacks === undefined ? {} : { callbacks: options.callbacks }),
        profile: agent.profile,
    });
}
