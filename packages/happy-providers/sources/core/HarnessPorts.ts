import type { Context } from "@steve.kite/stdlib";

import type { BaseProvider } from "@/core/BaseProvider.js";
import type { BaseSession } from "@/core/BaseSession.js";
import type { SessionCompaction, SessionCompactionOptions } from "@/core/SessionCompaction.js";
import type { SessionInputBlock, SessionMessage } from "@/core/SessionContext.js";

/** What file mutations a rewind operation can actually roll back. */
export type HarnessFileRewindCoverage = "harness_tracked_tools" | "workspace_snapshot" | "none";

/** Which layers a rewind operation targets. */
export type HarnessRewindScope = "conversation" | "files" | "both";

/** Request to rewind conversation history, tracked files, or both to an earlier turn checkpoint. */
export interface HarnessRewindRequest {
    readonly checkpointId?: string;
    readonly nativeUserMessageId?: string;
    readonly nativeTurnEndId?: string;
    readonly firstDroppedUserMessageId?: string;
    readonly firstDroppedTurnId?: string;
    readonly scope: HarnessRewindScope;
    readonly dryRun?: boolean;
}

/** Result of a rewind or dry-run rewind preview against a harness session. */
export interface HarnessRewindResult {
    readonly ok: boolean;
    readonly canRewind: boolean;
    readonly error?: string;
    readonly filesChanged?: readonly string[];
    readonly insertions?: number;
    readonly deletions?: number;
    readonly skippedLinks?: number;
    readonly fileCoverage: HarnessFileRewindCoverage;
    readonly conversationRewound: boolean;
    readonly filesRewound: boolean;
    readonly requiresReplay?: boolean;
}

/** Static/negotiated rewind capabilities exposed by a `RewindPort` and `HarnessCapabilities`. */
export interface HarnessRewindCapabilities {
    readonly conversation: boolean;
    readonly files: boolean;
    readonly fileCoverage: HarnessFileRewindCoverage;
    readonly dryRun: boolean;
}

/** Optional capability port for rewinding conversation state and/or harness-tracked files. */
export interface RewindPort {
    readonly supports: HarnessRewindCapabilities;
    rewind(ctx: Context, request: HarnessRewindRequest): Promise<HarnessRewindResult>;
}

/** Request to fork a harness session from its current point or an earlier turn checkpoint. */
export interface HarnessForkRequest {
    readonly upToCheckpointId?: string;
    readonly nativeUpToMessageId?: string;
    readonly nativeLastTurnId?: string;
    readonly title?: string;
    readonly cwd?: string;
}

/** Native session identity created by a `ForkPort.fork()` operation. */
export interface HarnessForkResult {
    readonly nativeSessionId: string;
    readonly inheritsFileHistory: boolean;
}

/** Optional capability port for branching a harness session natively. */
export interface ForkPort {
    fork(ctx: Context, request?: HarnessForkRequest): Promise<HarnessForkResult>;
}

/** Optional capability port for injecting live user input into a running harness turn. */
export interface SteeringPort {
    steer(input: readonly SessionInputBlock[]): Promise<boolean>;
}

/** How a harness compacts conversation history. */
export type HarnessCompactionMode = "native" | "handoff";

/** Optional capability port declaring whether compaction is native or summary handoff. */
export interface CompactionPort {
    readonly mode: HarnessCompactionMode;
    compact(ctx: Context, options: SessionCompactionOptions): Promise<SessionCompaction>;
}

/** One slash command advertised natively by a harness session. */
export interface HarnessSlashCommand {
    readonly name: string;
    readonly description: string;
    readonly argumentHint?: string;
    readonly hasArguments: boolean;
    readonly source: "harness";
}

/** Optional capability port for observing and invoking harness-native slash commands. */
export interface NativeCommandsPort {
    list(): readonly HarnessSlashCommand[];
    refresh?(ctx: Context): Promise<readonly HarnessSlashCommand[]>;
    subscribe(listener: (commands: readonly HarnessSlashCommand[]) => void): () => void;
    invoke?(ctx: Context, name: string, args?: string): Promise<void>;
}

/** Summary metadata for one external session stored natively by a harness CLI/server. */
export interface ExternalSessionSummary {
    readonly id: string;
    readonly cwd: string | null;
    readonly title: string | null;
    readonly updatedAt: number | null;
    readonly createdAt: number | null;
    readonly messageCount?: number;
}

/** Pagination and directory filter for listing external harness sessions. */
export interface ExternalSessionListOptions {
    readonly cwd?: string;
    readonly cursor?: string;
    readonly limit?: number;
}

/** One page of external sessions returned by a provider's `ExternalSessionsPort`. */
export interface ExternalSessionListResult {
    readonly sessions: readonly ExternalSessionSummary[];
    readonly nextCursor?: string | null;
}

/** External session metadata together with its canonical Happy transcript messages. */
export interface ExternalSessionTranscript {
    readonly summary: ExternalSessionSummary;
    readonly messages: readonly SessionMessage[];
}

/** Optional provider-level port for discovering and reading native external sessions. */
export interface ExternalSessionsPort {
    list(ctx: Context, options?: ExternalSessionListOptions): Promise<ExternalSessionListResult>;
    read(
        ctx: Context,
        externalSessionId: string,
        options?: { readonly cwd?: string },
    ): Promise<ExternalSessionTranscript | undefined>;
}

/** One selectable option inside a structured harness user-input question. */
export interface HarnessUserInputOption {
    readonly label: string;
    readonly description?: string;
}

/** One structured question a harness asks the person mid-turn. */
export interface HarnessUserInputQuestion {
    readonly id: string;
    readonly header: string;
    readonly question: string;
    readonly options?: readonly HarnessUserInputOption[];
    readonly isOther?: boolean;
    readonly isSecret?: boolean;
    readonly multiSelect?: boolean;
}

/** Interactive user-input prompt emitted by a harness (e.g. Codex requestUserInput, Claude dialog). */
export interface HarnessUserInputRequest {
    readonly requestId: string;
    readonly questions: readonly HarnessUserInputQuestion[];
}

/** Structured answers returned to a harness for one `HarnessUserInputRequest`. */
export interface HarnessUserInputResponse {
    readonly cancelled: boolean;
    readonly answers: Readonly<Record<string, readonly string[]>>;
}

/** One task/step entry in a harness-reported execution plan. */
export interface HarnessPlanEntry {
    readonly id?: string;
    readonly content: string;
    readonly status: "pending" | "in_progress" | "completed";
    readonly priority?: "low" | "medium" | "high";
}

/** Snapshot of the harness's current execution plan. */
export interface HarnessPlanUpdate {
    readonly planId?: string;
    readonly turnId?: string;
    readonly explanation?: string;
    readonly removed?: boolean;
    readonly entries: readonly HarnessPlanEntry[];
}

/** Unified diff emitted by a harness for an in-flight or completed turn. */
export interface HarnessTurnDiffUpdate {
    readonly turnId?: string;
    readonly diff: string;
}

/** Permission question raised by a foreign harness's own tool loop. */
export interface HarnessPermissionQuestion {
    readonly action: string;
    readonly allowForSession: boolean;
}

/** Decision returned to a foreign harness's permission prompt. */
export type HarnessPermissionAnswer =
    | "allow_once"
    | "allow_for_session"
    | "deny"
    | "cancelled"
    | { readonly answer: "deny"; readonly reason: string };

/** Outbound adapter -> host callbacks for interactive prompts, plans, diffs, and commands. */
export interface HarnessCallbacks {
    readonly requestPermission?: (
        question: HarnessPermissionQuestion,
        signal: AbortSignal,
    ) => Promise<HarnessPermissionAnswer>;
    readonly requestUserInput?: (
        request: HarnessUserInputRequest,
        signal: AbortSignal,
    ) => Promise<HarnessUserInputResponse>;
    readonly reportPlan?: (plan: HarnessPlanUpdate) => void;
    readonly onDiffUpdated?: (diff: HarnessTurnDiffUpdate) => void;
    readonly onCommandsChanged?: (commands: readonly HarnessSlashCommand[]) => void;
}

/** Native checkpoint coordinates captured at the end of a completed harness turn. */
export interface HarnessTurnCheckpointInfo {
    readonly nativeSessionId: string;
    readonly nativeUserMessageId?: string;
    readonly nativeTurnEndId?: string;
    readonly consumed: number;
    readonly fingerprint: string;
    readonly forkedFromSessionId?: string;
}

/** Optional provenance metadata when binding an existing external session to a checkpoint ledger. */
export interface HarnessExternalSessionBindOptions {
    readonly forkedFromSessionId?: string;
    readonly nativeUserMessageId?: string;
    readonly nativeTurnEndId?: string;
}

/** Optional capability port exposing per-turn native checkpoints and external session binding. */
export interface CheckpointPort {
    latestCheckpoint(): HarnessTurnCheckpointInfo | undefined;
    checkpoints(): readonly HarnessTurnCheckpointInfo[];
    bindExternalSession?(
        sessionId: string,
        cwd: string,
        consumed: number,
        fingerprint: string,
        options?: HarnessExternalSessionBindOptions,
    ): Promise<void>;
}

/** Segregated optional capability ports exposed by a `BaseSession`. */
export interface HarnessSessionPorts {
    readonly steering?: SteeringPort;
    readonly rewind?: RewindPort;
    readonly fork?: ForkPort;
    readonly compaction?: CompactionPort;
    readonly commands?: NativeCommandsPort;
    readonly checkpoints?: CheckpointPort;
}

/** How a session handles mid-turn steering input. */
export type HarnessSteeringMode = "live" | "interrupt";

/** Closed, derived capability summary computed purely from a session's and provider's ports. */
export interface HarnessCapabilities {
    readonly steering: HarnessSteeringMode;
    readonly compaction: HarnessCompactionMode | "none";
    readonly rewind: HarnessRewindCapabilities;
    readonly fork: boolean;
    readonly nativeCommands: boolean;
    readonly externalSessions: boolean;
}

/**
 * Derive closed harness capabilities solely from the optional ports exposed by a session and its
 * provider, with zero vendor/harness name branching.
 */
export function deriveHarnessCapabilities(
    session?: Partial<Pick<BaseSession, "ports">>,
    provider?: Partial<Pick<BaseProvider, "externalSessions">>,
): HarnessCapabilities {
    const ports = session?.ports;
    const rewind = ports?.rewind?.supports;
    return {
        steering: ports?.steering !== undefined ? "live" : "interrupt",
        compaction: ports?.compaction?.mode ?? "none",
        rewind:
            rewind === undefined
                ? {
                      conversation: false,
                      files: false,
                      fileCoverage: "none",
                      dryRun: false,
                  }
                : {
                      conversation: rewind.conversation,
                      files: rewind.files,
                      fileCoverage: rewind.fileCoverage,
                      dryRun: rewind.dryRun,
                  },
        fork: ports?.fork !== undefined,
        nativeCommands: ports?.commands !== undefined,
        externalSessions: provider?.externalSessions !== undefined,
    };
}
