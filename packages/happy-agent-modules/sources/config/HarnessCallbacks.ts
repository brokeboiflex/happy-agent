import type {
    BaseProvider,
    BaseSession,
    ForeignAgentType,
    HarnessPlanUpdate,
    HarnessSlashCommand,
    HarnessTurnDiffUpdate,
    HarnessUserInputRequest,
    HarnessUserInputResponse,
} from "@slopus/happy-providers";
import type { Context } from "@steve.kite/stdlib";

/** One currently open live foreign harness session tracked by `ConfigModule`. */
export interface LiveForeignSession {
    readonly agentId: string;
    readonly harnessId: string;
    readonly harnessType: ForeignAgentType;
    readonly harnessName: string;
    readonly providerId: string;
    readonly provider: BaseProvider;
    readonly session: BaseSession;
}

/** An interactive structured question raised mid-turn by a foreign harness. */
export interface HarnessUserInputAsk {
    /** The Happy agent the foreign harness runs as. */
    readonly agentId: string;
    readonly harnessId: string;
    /** The harness as people know it, such as "Codex CLI" or "Claude Code". */
    readonly harnessName: string;
    readonly request: HarnessUserInputRequest;
}

/**
 * Puts a foreign harness's structured user-input prompt to the person and resolves with their
 * answers, or `{ cancelled: true, answers: {} }` once `signal` aborts or nobody answers.
 */
export type HarnessUserInputAsker = (
    ctx: Context,
    ask: HarnessUserInputAsk,
    signal: AbortSignal,
) => Promise<HarnessUserInputResponse>;

/** Observes plan snapshots emitted by a foreign harness during a turn. */
export type HarnessPlanListener = (
    agentId: string,
    harnessId: string,
    plan: HarnessPlanUpdate,
) => void;

/** Observes unified turn diffs emitted by a foreign harness during a turn. */
export type HarnessDiffListener = (
    agentId: string,
    harnessId: string,
    diff: HarnessTurnDiffUpdate,
) => void;

/** Observes changes to the slash commands advertised natively by a foreign harness. */
export type HarnessCommandsChangedListener = (
    agentId: string,
    harnessId: string,
    commands: readonly HarnessSlashCommand[],
) => void;

/** Lifecycle event emitted when a live foreign harness session opens or closes. */
export type ForeignSessionChangeEvent =
    | { readonly type: "opened"; readonly live: LiveForeignSession }
    | { readonly type: "closed"; readonly agentId: string; readonly harnessId: string };

/** Observes foreign harness sessions opening and closing. */
export type ForeignSessionChangeListener = (event: ForeignSessionChangeEvent) => void;
