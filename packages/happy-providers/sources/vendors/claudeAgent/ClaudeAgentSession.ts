import type { ChildProcess } from "node:child_process";
import { randomUUID, type UUID } from "node:crypto";

import {
    forkSession as defaultForkSession,
    getSessionInfo as defaultGetSessionInfo,
    getSessionMessages as defaultGetSessionMessages,
    listSessions as defaultListSessions,
    query as defaultQuery,
    type CanUseTool,
    type ElicitationRequest,
    type ElicitationResult,
    type EffortLevel,
    type McpServerConfig,
    type OnElicitation,
    type PermissionMode,
    type PermissionResult,
    type Query,
    type RewindFilesResult,
    type SDKMessage,
    type SDKResultMessage,
    type SDKUserMessage,
    type SlashCommand,
    type SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import type { Context } from "@steve.kite/stdlib";

import { BaseSession } from "@/core/BaseSession.js";
import type {
    CheckpointPort,
    CompactionPort,
    ForkPort,
    HarnessCallbacks,
    HarnessExternalSessionBindOptions,
    HarnessForkRequest,
    HarnessForkResult,
    HarnessRewindCapabilities,
    HarnessRewindRequest,
    HarnessRewindResult,
    HarnessSessionPorts,
    HarnessSlashCommand,
    HarnessTurnCheckpointInfo,
    NativeCommandsPort,
    RewindPort,
    SteeringPort,
} from "@/core/HarnessPorts.js";
import type { ProviderUsage } from "@/core/ProviderUsage.js";
import type { SessionCompaction, SessionCompactionOptions } from "@/core/SessionCompaction.js";
import type { SessionContext, SessionInputBlock, SessionMessage } from "@/core/SessionContext.js";
import type { SessionEvent, SessionStream } from "@/core/SessionEvent.js";
import type { SessionRunRequest } from "@/core/SessionRunRequest.js";
import type { SessionTool } from "@/core/SessionTool.js";
import type { SessionUsage } from "@/core/SessionUsage.js";
import {
    DEFAULT_STOP_GRACE_MS,
    ForeignSessionLedger,
    HARNESS_MCP_BRIDGE_NAME,
    HARNESS_MCP_CALL_TOOL,
    McpToolBridge,
    RATE_LIMIT_RETRY_MS,
    extractHarnessErrorText,
    isRateLimitedError,
    processTreeGroups,
    stopTurnGracefully,
    terminateProcessTree,
    toMcpBridgeResult,
    transcriptFingerprint,
    waitForRetryOrSignal,
    type ForeignCheckpointMatch,
    type McpBridgeCall,
    type ProcessTreeSnapshot,
    type StopTurnOutcome,
} from "@/harness/index.js";
import { AcpTurnQueue } from "@/protocol/acp/impl/AcpTurnQueue.js";
import { CLAUDE_SDK_PRIVACY_ENVIRONMENT } from "@/vendors/claude/claudeSdkPrivacyEnvironment.js";
import { claudeUsageFromRateLimitInfo } from "@/vendors/claude/claudeUsageFromRateLimitInfo.js";
import {
    afterClaudeCodeRenewal,
    spawnClaudeCodeChild,
} from "@/vendors/claude/impl/spawnClaudeCodeChild.js";
import { resolveClaudeCodeExecutablePath } from "@/vendors/claude/resolveClaudeCodeExecutablePath.js";
import { AsyncInputQueue } from "@/vendors/claudeAgent/impl/AsyncInputQueue.js";
import {
    ClaudePlanTracker,
    ClaudeResponseStream,
    buildClaudeUserMessage,
    buildDeltaPrompt,
    buildPromptFromMessages,
    buildReplayPrompt,
    claudeTurnFailure,
    createClaudeTurnError,
    elicitationToUserInputRequest,
    extractChainMessageUuid,
    formatPermissionAction,
    inputMessages,
    isResumeDropsTurnRefusal,
    mapPermissionMode,
    normalizeClaudeModel,
    selectSessionGrants,
    toClaudeEffort,
    toClaudeInputBlocks,
    toHarnessSlashCommand,
    userInputResponseToElicitationResult,
    type ClaudeAgentPermissionMode,
    type ClaudeUserContentBlock,
} from "@/vendors/claudeAgent/impl/claudeAgentHelpers.js";

// Claude Code compacts its own context in this foreign-harness mode, so strip DISABLE_AUTO_COMPACT.
const { DISABLE_AUTO_COMPACT: _, ...CLAUDE_CODE_PRIVACY_ENVIRONMENT } =
    CLAUDE_SDK_PRIVACY_ENVIRONMENT;

const BRIDGE_PREFIX = `mcp__${HARNESS_MCP_BRIDGE_NAME}__`;
const MAX_STDERR_CHARS = 4_000;
const ABORTED = Symbol("claude_agent_aborted");
const STEERED = Symbol("claude_agent_steered");

const REWIND_CAPABILITIES: HarnessRewindCapabilities = Object.freeze({
    conversation: true,
    files: true,
    fileCoverage: "harness_tracked_tools",
    dryRun: true,
});

/** Per-turn runtime environment supplied to `ClaudeAgentSession` from the hosting context. */
export interface ClaudeTurnEnvironment {
    readonly cwd: string;
    readonly permissionMode?: ClaudeAgentPermissionMode;
    readonly callbacks?: HarnessCallbacks;
}

/** Injectable Claude Agent SDK runtime functions; defaults to `@anthropic-ai/claude-agent-sdk`. */
export interface ClaudeAgentSdkRuntime {
    readonly query: typeof defaultQuery;
    readonly forkSession: typeof defaultForkSession;
    readonly listSessions: typeof defaultListSessions;
    readonly getSessionInfo: typeof defaultGetSessionInfo;
    readonly getSessionMessages: typeof defaultGetSessionMessages;
}

/** Default production SDK runtime backed by `@anthropic-ai/claude-agent-sdk`. */
export const defaultClaudeAgentSdkRuntime: ClaudeAgentSdkRuntime = {
    query: defaultQuery,
    forkSession: defaultForkSession,
    listSessions: defaultListSessions,
    getSessionInfo: defaultGetSessionInfo,
    getSessionMessages: defaultGetSessionMessages,
};

export interface ClaudeAgentSessionOptions {
    readonly instructions: string;
    readonly tools: readonly SessionTool[];
    readonly env: NodeJS.ProcessEnv;
    readonly stateDirectory: string;
    readonly environment: (ctx: Context) => ClaudeTurnEnvironment;
    readonly onAccountUsage?: (usage: ProviderUsage) => void;
    readonly pathToClaudeCodeExecutable?: string;
    readonly sdk: ClaudeAgentSdkRuntime;
    /** Optional tuning/test seam for warm-stop grace duration (defaults to `DEFAULT_STOP_GRACE_MS`). */
    readonly stopGraceMs?: number;
    /** Optional test seam overriding OS process-tree inspection for warm-stop verification. */
    readonly inspectProcessTree?: (rootPid: number | undefined) => ProcessTreeSnapshot;
    /** Optional test seam overriding POSIX process-group liveness checks. */
    readonly isGroupAlive?: (group: number) => boolean;
    /** Optional test seam overriding rate-limit retry backoff delays. */
    readonly rateLimitRetryDelaysMs?: readonly number[];
}

type TurnItem =
    | { readonly kind: "sdk_message"; readonly message: SDKMessage }
    | { readonly kind: "bridge_call"; readonly call: McpBridgeCall }
    | {
          readonly kind: "prompt_end";
          readonly result: SDKResultMessage;
          readonly contextTokens: number;
      }
    | { readonly kind: "prompt_error"; readonly error: unknown };

interface ActiveQuery {
    readonly sdkQuery: Query;
    readonly input: AsyncInputQueue<SDKUserMessage>;
    readonly cwd: string;
    readonly children: Set<ChildProcess>;
    rootChild: ChildProcess | undefined;
    nativeSessionId: string;
    appliedModel: string | undefined;
    appliedEffort: EffortLevel | undefined;
    appliedMode: PermissionMode | undefined;
    alive: boolean;
    closed: boolean;
    terminating: boolean;
    exitError: Error | undefined;
    readonly diedController: AbortController;
    readonly exitPromise: Promise<void>;
    readonly resolveExit: () => void;
    ended: Promise<void>;
}

interface LiveTurn {
    readonly items: AcpTurnQueue<TurnItem>;
    readonly awaiting: Map<string, McpBridgeCall>;
    readonly recordCheckpoint: boolean;
    promptUuid: UUID;
    lastChainMessageUuid: string | undefined;
    sentContent: ClaudeUserContentBlock[];
    consumed: number;
    steering: boolean;
    cancelled: boolean;
    reading: Promise<TurnItem> | undefined;
    settled: Promise<void>;
    resolveSettled: () => void;
    rejectSettled: (error: Error) => void;
}

interface PendingResumeTarget {
    readonly sessionId: string;
    readonly cwd: string;
    readonly resumeSessionAt?: string;
    readonly resumeDropsTurn?: string;
}

type ResumeRecoveryMode = "normal" | "retry_without_drops_turn" | "fresh_replay";

interface OpenQuerySpec {
    readonly cwd: string;
    readonly mode: "new" | "resume";
    readonly sessionId: string;
    readonly resumeSessionAt?: string;
    readonly resumeDropsTurn?: string;
}

/**
 * First-class Claude Code foreign-harness session driven directly through `@anthropic-ai/claude-agent-sdk`.
 *
 * Exposes native capabilities through segregated `HarnessSessionPorts`:
 * - `steering`: mid-turn user message injection (`priority: "next"`)
 * - `rewind`: native file checkpoint rewind (`enableFileCheckpointing` + `rewindFiles`) and
 *   non-destructive conversation rewind (`resumeSessionAt` + `resumeDropsTurn` with safe fallback)
 * - `fork`: native `forkSession` branching (`inheritsFileHistory: false`)
 * - `compaction`: handoff summarization reset (`mode: "handoff"`)
 * - `commands`: live slash-command catalog (`supportedCommands()` + `commands_changed` push)
 * - `checkpoints`: persistent per-turn `ForeignSessionLedger` + external session binding
 */
export class ClaudeAgentSession extends BaseSession {
    readonly #options: ClaudeAgentSessionOptions;
    readonly #bridgedTools: readonly SessionTool[];
    readonly #approvedTools: readonly string[];
    readonly #ledger: ForeignSessionLedger;
    readonly #planTracker = new ClaudePlanTracker();
    readonly #asks = new Set<AbortController>();
    readonly #closedCalls = new Set<string>();
    readonly #commandListeners = new Set<(commands: readonly HarnessSlashCommand[]) => void>();
    readonly #temporaryQueries = new Set<ActiveQuery>();
    readonly #destroyController = new AbortController();
    readonly #ports: HarnessSessionPorts;

    #query: ActiveQuery | undefined;
    #turn: LiveTurn | undefined;
    #bridge: McpToolBridge | undefined;
    #environment: ClaudeTurnEnvironment | undefined;
    #ledgerLoaded = false;
    #keptSessionId: string | undefined;
    #pendingResume: PendingResumeTarget | undefined;
    #commands: readonly HarnessSlashCommand[] = [];
    #stopping: Promise<void> = Promise.resolve();
    #stderr = "";
    #destroyed = false;

    constructor(id: string, options: ClaudeAgentSessionOptions) {
        super(id);
        this.#options = options;
        this.#bridgedTools = options.tools.filter((tool) => tool.server === undefined);
        this.#approvedTools = this.#bridgedTools
            .filter((tool) => tool.autoReview === "never")
            .map((tool) => `${BRIDGE_PREFIX}${McpToolBridge.toolName(tool)}`);
        this.#ledger = new ForeignSessionLedger(options.stateDirectory, id);
        this.#ports = this.#createPorts();
    }

    override get ports(): HarnessSessionPorts {
        return this.#ports;
    }

    override run(ctx: Context, request: SessionRunRequest): SessionStream {
        const stopped = new AbortController();
        const lifetime =
            ctx.lifetime === undefined
                ? stopped.signal
                : AbortSignal.any([ctx.lifetime, stopped.signal]);
        const inner = this.#stream(ctx, lifetime, request);
        return {
            [Symbol.asyncIterator]: () => ({
                next: () => inner.next(),
                return: async (value?: unknown) => {
                    stopped.abort();
                    return await inner.return(value as undefined);
                },
            }),
        };
    }

    override async compact(
        ctx: Context,
        options: SessionCompactionOptions,
    ): Promise<SessionCompaction> {
        const original: SessionContext = {
            instructions: options.context.instructions,
            messages: [...options.context.messages],
        };
        if (this.#destroyed) {
            return {
                status: "failed",
                kind: "inference_error",
                message: "The Claude session was closed.",
            };
        }
        if (ctx.lifetime?.aborted) return { status: "cancelled", context: original };
        if (this.#turn !== undefined) {
            return {
                status: "failed",
                kind: "inference_error",
                message: "Cannot compact while a turn is already active.",
            };
        }

        await this.#stopping;
        await this.#ensureLedgerLoaded();
        if (this.#destroyed) {
            return {
                status: "failed",
                kind: "inference_error",
                message: "The Claude session was closed.",
            };
        }
        if (ctx.lifetime?.aborted) return { status: "cancelled", context: original };
        if (this.#turn !== undefined) {
            return {
                status: "failed",
                kind: "inference_error",
                message: "Cannot compact while a turn is already active.",
            };
        }

        const priorPendingResume = this.#pendingResume;
        const priorKeptSessionId = this.#keptSessionId;
        const ask =
            "Summarize this conversation so far for a handoff: the goal, decisions made, files " +
            "changed, current state, and what remains. Reply with the summary only and call no tools." +
            (options.instructions === undefined || options.instructions.trim().length === 0
                ? ""
                : `\n\n${options.instructions.trim()}`);

        let summary = "";
        let usage: SessionUsage | undefined;
        let done: Extract<SessionEvent, { type: "done" }> | undefined;

        for await (const event of this.#stream(
            ctx,
            ctx.lifetime,
            {
                context: {
                    instructions: original.instructions,
                    messages: [
                        ...original.messages,
                        { role: "user", content: [{ type: "text", text: ask }] },
                    ],
                },
                ...(options.model === undefined ? {} : { model: options.model }),
            },
            { recordCheckpoint: false },
        )) {
            if (event.type === "text_delta") summary += event.delta;
            if (event.type === "token_usage") usage = event.usage;
            if (event.type === "done") done = event;
        }

        if (ctx.lifetime?.aborted || done === undefined || done.state === "cancelled") {
            await this.#cleanupFailedCompaction(priorPendingResume, priorKeptSessionId);
            return { status: "cancelled", context: original };
        }
        if (done.state === "error") {
            await this.#cleanupFailedCompaction(priorPendingResume, priorKeptSessionId);
            return { status: "failed", kind: "inference_error", message: done.message };
        }
        if (done.state === "tool_call") {
            await this.#cleanupFailedCompaction(priorPendingResume, priorKeptSessionId);
            return {
                status: "failed",
                kind: "tool_call",
                message: "Claude attempted to call a Happy tool while compacting.",
            };
        }
        if (summary.trim().length === 0) {
            await this.#cleanupFailedCompaction(priorPendingResume, priorKeptSessionId);
            return {
                status: "failed",
                kind: "invalid_summary",
                message: "Claude returned an empty compaction summary.",
            };
        }

        const preservedMessages = original.messages.filter((message) => message.role === "system");
        const replacementContext: SessionContext = {
            instructions: original.instructions,
            messages: [
                ...preservedMessages,
                { role: "user", content: [{ type: "text", text: summary }] },
            ],
        };

        // Close the long-context Claude session so the next turn starts cleanly from the handoff.
        await this.#closeQuery();
        await this.#ledger.clear(ctx);
        this.#pendingResume = undefined;
        this.#keptSessionId = undefined;
        this.#planTracker.reset();

        const estimatedOutput = Math.ceil(summary.length / 4);
        return {
            status: "completed",
            summary,
            preservedMessages,
            usage: usage ?? {
                input: 0,
                output: estimatedOutput,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: estimatedOutput,
            },
            context: replacementContext,
        };
    }

    override async destroy(): Promise<void> {
        if (this.#destroyed) {
            await this.#stopping;
            return;
        }
        this.#destroyed = true;
        this.#destroyController.abort();
        this.#abandonTurn("The Claude session was closed.");
        this.#commandListeners.clear();
        this.#bridge?.close();
        this.#bridge = undefined;

        const queriesToTerminate: ActiveQuery[] = [];
        const active = this.#query;
        this.#query = undefined;
        if (active !== undefined) queriesToTerminate.push(active);
        for (const temporary of this.#temporaryQueries) {
            queriesToTerminate.push(temporary);
        }
        this.#temporaryQueries.clear();

        const graceMs = this.#options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
        for (const queryHandle of queriesToTerminate) {
            this.#terminateQuery(queryHandle, []);
        }
        if (queriesToTerminate.length > 0) {
            await Promise.all(
                queriesToTerminate.map((queryHandle) =>
                    settleWithin(queryHandle.exitPromise, graceMs),
                ),
            );
        }
        await this.#stopping;
    }

    // --- Segregated Capability Ports ---

    #createPorts(): HarnessSessionPorts {
        const steering: SteeringPort = {
            steer: async (input: readonly SessionInputBlock[]): Promise<boolean> => {
                const active = this.#query;
                const turn = this.#turn;
                if (active === undefined || !active.alive || turn === undefined || turn.cancelled) {
                    return false;
                }
                const { message } = buildClaudeUserMessage(toClaudeInputBlocks(input), {
                    priority: "next",
                });
                active.input.push(message);
                return true;
            },
        };

        const rewind: RewindPort = {
            supports: REWIND_CAPABILITIES,
            rewind: (ctx, request) => this.#rewind(ctx, request),
        };

        const fork: ForkPort = {
            fork: (ctx, request) => this.#fork(ctx, request),
        };

        const compaction: CompactionPort = {
            mode: "handoff",
            compact: (ctx, options) => this.compact(ctx, options),
        };

        const commands: NativeCommandsPort = {
            list: () => this.#commands,
            refresh: (ctx) => this.#refreshCommands(ctx),
            subscribe: (listener) => {
                this.#commandListeners.add(listener);
                return () => {
                    this.#commandListeners.delete(listener);
                };
            },
            invoke: (ctx, name, args) => this.#invokeCommand(ctx, name, args),
        };

        const checkpoints: CheckpointPort = {
            latestCheckpoint: (): HarnessTurnCheckpointInfo | undefined =>
                this.#ledger.latestCheckpointInfo(),
            checkpoints: (): readonly HarnessTurnCheckpointInfo[] => this.#ledger.checkpointInfos(),
            bindExternalSession: (sessionId, cwd, consumed, fingerprint, options) =>
                this.#bindExternalSession(sessionId, cwd, consumed, fingerprint, options),
        };

        return { steering, rewind, fork, compaction, commands, checkpoints };
    }

    async #rewind(ctx: Context, request: HarnessRewindRequest): Promise<HarnessRewindResult> {
        if (this.#destroyed) {
            return {
                ok: false,
                canRewind: false,
                error: "The Claude session was closed.",
                fileCoverage: "harness_tracked_tools",
                conversationRewound: false,
                filesRewound: false,
            };
        }
        if (ctx.lifetime?.aborted) {
            return {
                ok: false,
                canRewind: false,
                error: "The rewind request was cancelled.",
                fileCoverage: "harness_tracked_tools",
                conversationRewound: false,
                filesRewound: false,
            };
        }
        if (this.#turn !== undefined) {
            return {
                ok: false,
                canRewind: false,
                error: "Cannot rewind while a turn is active.",
                fileCoverage: "harness_tracked_tools",
                conversationRewound: false,
                filesRewound: false,
            };
        }

        await this.#stopping;
        await this.#ensureLedgerLoaded();

        if (this.#destroyed) {
            return {
                ok: false,
                canRewind: false,
                error: "The Claude session was closed.",
                fileCoverage: "harness_tracked_tools",
                conversationRewound: false,
                filesRewound: false,
            };
        }
        if (ctx.lifetime?.aborted) {
            return {
                ok: false,
                canRewind: false,
                error: "The rewind request was cancelled.",
                fileCoverage: "harness_tracked_tools",
                conversationRewound: false,
                filesRewound: false,
            };
        }
        if (this.#turn !== undefined) {
            return {
                ok: false,
                canRewind: false,
                error: "Cannot rewind while a turn is active.",
                fileCoverage: "harness_tracked_tools",
                conversationRewound: false,
                filesRewound: false,
            };
        }

        const snapshot = this.#ledger.snapshot();
        const allCheckpoints = this.#ledger.allCheckpoints();
        const matched = this.#resolveCheckpointMatch(request);

        const targetSessionId =
            matched?.checkpoint.nativeSessionId ??
            this.#query?.nativeSessionId ??
            snapshot?.activeSessionId;
        const targetCwd =
            matched?.checkpoint.cwd ??
            this.#query?.cwd ??
            snapshot?.cwd ??
            this.#safeResolveCwd(ctx);
        const targetUserMessageId =
            request.nativeUserMessageId ?? matched?.checkpoint.nativeUserMessageId;
        const targetTurnEndId =
            request.nativeTurnEndId ??
            matched?.checkpoint.nativeTurnEndId ??
            matched?.checkpoint.nativeUserMessageId;

        // `resumeDropsTurn` validates that EVERY entry past `resumeSessionAt` belongs to ONE turn.
        // Compare against `allCheckpoints.length - 1` (the full on-disk transcript tail), not
        // `snapshot.activeIndex`, so multi-turn rewinds (`0..2 -> 0`, even when the caller supplies
        // `firstDroppedUserMessageId`) never falsely arm `--resume-drops-turn`.
        let firstDroppedUserMessageId: string | undefined;
        if (matched !== undefined && allCheckpoints.length - 1 === matched.index + 1) {
            const dropped = allCheckpoints[matched.index + 1];
            if (dropped !== undefined && dropped.nativeSessionId === targetSessionId) {
                firstDroppedUserMessageId =
                    request.firstDroppedUserMessageId ?? dropped.nativeUserMessageId;
            }
        }

        const dryRun = request.dryRun === true;

        if (request.scope === "files") {
            const fileResult = await this.#runFileRewind(
                ctx,
                targetSessionId,
                targetCwd,
                targetUserMessageId,
                dryRun,
                false,
            );
            return buildFileRewindResult(fileResult, {
                conversationRewound: false,
                filesRewound: dryRun ? false : fileResult.canRewind,
            });
        }

        if (dryRun) {
            const canRewindConversation =
                targetSessionId !== undefined && targetTurnEndId !== undefined;
            if (!canRewindConversation) {
                return {
                    ok: false,
                    canRewind: false,
                    error: "No conversation checkpoint is available to rewind to.",
                    fileCoverage: "harness_tracked_tools",
                    conversationRewound: false,
                    filesRewound: false,
                };
            }
            if (request.scope === "both") {
                const fileResult = await this.#runFileRewind(
                    ctx,
                    targetSessionId,
                    targetCwd,
                    targetUserMessageId,
                    true,
                    false,
                );
                return buildFileRewindResult(fileResult, {
                    conversationRewound: false,
                    filesRewound: false,
                });
            }
            return {
                ok: true,
                canRewind: true,
                fileCoverage: "harness_tracked_tools",
                conversationRewound: false,
                filesRewound: false,
            };
        }

        if (targetSessionId === undefined || targetTurnEndId === undefined) {
            return {
                ok: false,
                canRewind: false,
                error: "No conversation checkpoint is available to rewind to.",
                fileCoverage: "harness_tracked_tools",
                conversationRewound: false,
                filesRewound: false,
            };
        }

        let fileResult: RewindFilesResult | undefined;
        if (request.scope === "both") {
            fileResult = await this.#runFileRewind(
                ctx,
                targetSessionId,
                targetCwd,
                targetUserMessageId,
                false,
                true,
            );
            if (!fileResult.canRewind) {
                return buildFileRewindResult(fileResult, {
                    conversationRewound: false,
                    filesRewound: false,
                });
            }
        }

        // Conversation rewind closes the live query and arms `resumeSessionAt` for the next run.
        await this.#closeQuery();
        if (this.#destroyed) {
            return {
                ok: false,
                canRewind: false,
                error: "The Claude session was closed.",
                fileCoverage: "harness_tracked_tools",
                conversationRewound: false,
                filesRewound: false,
            };
        }
        if (matched !== undefined) {
            await this.#ledger.rewindToIndex(matched.index);
        }
        this.#keptSessionId = targetSessionId;
        const isRestoringToFullTip =
            snapshot !== undefined &&
            matched !== undefined &&
            matched.index > snapshot.activeIndex &&
            matched.index === allCheckpoints.length - 1;
        this.#pendingResume = isRestoringToFullTip
            ? undefined
            : {
                  sessionId: targetSessionId,
                  cwd: targetCwd ?? process.cwd(),
                  resumeSessionAt: targetTurnEndId,
                  ...(firstDroppedUserMessageId === undefined
                      ? {}
                      : { resumeDropsTurn: firstDroppedUserMessageId }),
              };

        return {
            ok: true,
            canRewind: true,
            ...(fileResult?.filesChanged === undefined
                ? {}
                : { filesChanged: fileResult.filesChanged }),
            ...(fileResult?.insertions === undefined ? {} : { insertions: fileResult.insertions }),
            ...(fileResult?.deletions === undefined ? {} : { deletions: fileResult.deletions }),
            ...(fileResult?.skippedLinks === undefined
                ? {}
                : { skippedLinks: fileResult.skippedLinks }),
            fileCoverage: "harness_tracked_tools",
            conversationRewound: true,
            filesRewound: request.scope === "both",
        };
    }

    async #runFileRewind(
        ctx: Context,
        sessionId: string | undefined,
        cwd: string | undefined,
        userMessageId: string | undefined,
        dryRun: boolean,
        closeTemporaryAfter: boolean,
    ): Promise<RewindFilesResult> {
        if (this.#destroyed) {
            return { canRewind: false, error: "The Claude session was closed." };
        }
        if (ctx.lifetime?.aborted) {
            return { canRewind: false, error: "The rewind request was cancelled." };
        }
        if (sessionId === undefined || userMessageId === undefined) {
            return {
                canRewind: false,
                error: "No file checkpoint is available for the requested turn.",
            };
        }

        const existing = this.#query;
        if (existing !== undefined && existing.alive && existing.nativeSessionId === sessionId) {
            try {
                const result = await existing.sdkQuery.rewindFiles(userMessageId, { dryRun });
                if (ctx.lifetime?.aborted) {
                    return { canRewind: false, error: "The rewind request was cancelled." };
                }
                return result;
            } catch (error) {
                return { canRewind: false, error: extractHarnessErrorText(error) };
            }
        }

        let temporary: ActiveQuery | undefined;
        try {
            temporary = await this.#openQuery({
                cwd: cwd ?? process.cwd(),
                mode: "resume",
                sessionId,
            });
            this.#temporaryQueries.add(temporary);
            if (this.#destroyed || ctx.lifetime?.aborted) {
                return {
                    canRewind: false,
                    error: this.#destroyed
                        ? "The Claude session was closed."
                        : "The rewind request was cancelled.",
                };
            }

            const result = await temporary.sdkQuery.rewindFiles(userMessageId, { dryRun });
            if (this.#destroyed || ctx.lifetime?.aborted) {
                return {
                    canRewind: false,
                    error: this.#destroyed
                        ? "The Claude session was closed."
                        : "The rewind request was cancelled.",
                };
            }

            const activeSessionId = this.#ledger.snapshot()?.activeSessionId;
            if (
                !closeTemporaryAfter &&
                existing === undefined &&
                !this.#destroyed &&
                temporary.alive &&
                this.#query === undefined &&
                this.#pendingResume === undefined &&
                result.canRewind &&
                sessionId === activeSessionId
            ) {
                this.#temporaryQueries.delete(temporary);
                this.#attachPrimaryQuery(temporary);
                temporary = undefined;
            }
            return result;
        } catch (error) {
            return { canRewind: false, error: extractHarnessErrorText(error) };
        } finally {
            if (temporary !== undefined) {
                this.#temporaryQueries.delete(temporary);
                this.#terminateQuery(temporary, []);
                await settleWithin(
                    temporary.exitPromise,
                    this.#options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS,
                );
            }
        }
    }

    async #fork(ctx: Context, request?: HarnessForkRequest): Promise<HarnessForkResult> {
        if (this.#destroyed) {
            throw new Error("The Claude session was closed.");
        }
        if (ctx.lifetime?.aborted) {
            throw new Error("Forking Claude session was cancelled.");
        }
        await this.#stopping;
        await this.#ensureLedgerLoaded();
        if (this.#destroyed) {
            throw new Error("The Claude session was closed.");
        }
        if (ctx.lifetime?.aborted) {
            throw new Error("Forking Claude session was cancelled.");
        }

        const matched =
            request?.upToCheckpointId === undefined
                ? undefined
                : this.#findCheckpointById(request.upToCheckpointId);
        if (
            request?.upToCheckpointId !== undefined &&
            matched === undefined &&
            request.nativeUpToMessageId === undefined &&
            request.nativeLastTurnId === undefined
        ) {
            throw new Error(`Unknown Claude checkpoint "${request.upToCheckpointId}".`);
        }
        const snapshot = this.#ledger.snapshot();
        const sessionId =
            matched?.checkpoint.nativeSessionId ??
            this.#query?.nativeSessionId ??
            snapshot?.activeSessionId;
        if (sessionId === undefined) {
            throw new Error("Cannot fork Claude session before a session has been established.");
        }

        const cwd =
            request?.cwd ??
            matched?.checkpoint.cwd ??
            this.#query?.cwd ??
            snapshot?.cwd ??
            this.#safeResolveCwd(ctx);
        const upToMessageId =
            request?.nativeUpToMessageId ??
            request?.nativeLastTurnId ??
            matched?.checkpoint.nativeTurnEndId ??
            matched?.checkpoint.nativeUserMessageId;

        const forked = await this.#options.sdk.forkSession(sessionId, {
            ...(cwd === undefined ? {} : { dir: cwd }),
            ...(upToMessageId === undefined ? {} : { upToMessageId }),
            ...(request?.title === undefined ? {} : { title: request.title }),
        });

        return {
            nativeSessionId: forked.sessionId,
            inheritsFileHistory: false,
        };
    }

    async #refreshCommands(_ctx: Context): Promise<readonly HarnessSlashCommand[]> {
        const active = this.#query;
        if (active === undefined || !active.alive) return this.#commands;
        try {
            const raw = await active.sdkQuery.supportedCommands();
            if (this.#query === active) {
                this.#updateCommands(raw);
            }
        } catch {
            // Keep existing command list if refresh fails on a closing query.
        }
        return this.#commands;
    }

    async #invokeCommand(ctx: Context, name: string, args?: string): Promise<void> {
        if (this.#destroyed) throw new Error("The Claude session was closed.");
        if (this.#turn !== undefined) {
            throw new Error("Cannot invoke a Claude slash command while a turn is already active.");
        }
        if (ctx.lifetime?.aborted) return;

        await this.#stopping;
        await this.#ensureLedgerLoaded();
        if (this.#destroyed) throw new Error("The Claude session was closed.");
        if (ctx.lifetime?.aborted) return;
        if (this.#turn !== undefined) {
            throw new Error("Cannot invoke a Claude slash command while a turn is already active.");
        }

        const environment = this.#options.environment(ctx);
        this.#environment = environment;

        const cleanName = name.replace(/^\/+/, "");
        const text =
            args !== undefined && args.trim().length > 0
                ? `/${cleanName} ${args.trim()}`
                : `/${cleanName}`;

        const openForCommand = async (
            dropResumeDropsTurn: boolean,
        ): Promise<{ readonly active: ActiveQuery; readonly usedResumeDropsTurn: boolean }> => {
            const pending = this.#pendingResume;
            if (pending !== undefined && pending.cwd === environment.cwd) {
                await this.#closeQuery();
                const resumeDropsTurn = dropResumeDropsTurn ? undefined : pending.resumeDropsTurn;
                if (dropResumeDropsTurn) {
                    this.#pendingResume = {
                        sessionId: pending.sessionId,
                        cwd: pending.cwd,
                        ...(pending.resumeSessionAt === undefined
                            ? {}
                            : { resumeSessionAt: pending.resumeSessionAt }),
                    };
                }
                const resumed = await this.#openQuery({
                    cwd: environment.cwd,
                    mode: "resume",
                    sessionId: pending.sessionId,
                    ...(pending.resumeSessionAt === undefined
                        ? {}
                        : { resumeSessionAt: pending.resumeSessionAt }),
                    ...(resumeDropsTurn === undefined ? {} : { resumeDropsTurn }),
                });
                this.#attachPrimaryQuery(resumed);
                this.#keptSessionId = pending.sessionId;
                return { active: resumed, usedResumeDropsTurn: resumeDropsTurn !== undefined };
            }

            let active = this.#query;
            if (active === undefined || !active.alive || active.cwd !== environment.cwd) {
                await this.#closeQuery();
                const latest = this.#ledger.latest();
                const canResume = latest !== undefined && latest.cwd === environment.cwd;
                active = await this.#openQuery(
                    canResume
                        ? {
                              cwd: environment.cwd,
                              mode: "resume",
                              sessionId: latest.nativeSessionId,
                          }
                        : { cwd: environment.cwd, mode: "new", sessionId: randomUUID() },
                );
                this.#attachPrimaryQuery(active);
                if (canResume) this.#keptSessionId = latest.nativeSessionId;
            }
            return { active, usedResumeDropsTurn: false };
        };

        let { active, usedResumeDropsTurn } = await openForCommand(false);
        await this.#applyTurnOptions(active, undefined, undefined, environment.permissionMode);

        let turn = this.#startTurn(active, [{ type: "text", text }], 0, false);
        const abortedWait = createAbortWaiter(ctx.lifetime, ABORTED);
        try {
            for (;;) {
                turn.reading ??= turn.items.next();
                const item = await Promise.race([turn.reading, abortedWait.promise]);
                if (item !== ABORTED) turn.reading = undefined;
                if (item === ABORTED) {
                    await this.#stopTurn(active, turn);
                    return;
                }
                if (item.kind === "sdk_message") {
                    continue;
                }
                if (item.kind === "prompt_end") {
                    this.#turn = undefined;
                    this.#pendingResume = undefined;
                    return;
                }
                if (item.kind === "prompt_error") {
                    if (
                        !this.#destroyed &&
                        usedResumeDropsTurn &&
                        isResumeDropsTurnRefusal(item.error)
                    ) {
                        await this.#closeQuery();
                        this.#turn = undefined;
                        const retried = await openForCommand(true);
                        active = retried.active;
                        usedResumeDropsTurn = false;
                        await this.#applyTurnOptions(
                            active,
                            undefined,
                            undefined,
                            environment.permissionMode,
                        );
                        turn = this.#startTurn(active, [{ type: "text", text }], 0, false);
                        continue;
                    }
                    this.#turn = undefined;
                    throw item.error;
                }
                if (item.kind === "bridge_call") {
                    item.call.resolve({
                        content: [
                            {
                                type: "text",
                                text: "Bridged Happy tools are unavailable during direct command invocation.",
                            },
                        ],
                        isError: true,
                    });
                }
            }
        } catch (error) {
            if (this.#turn === turn) this.#abandonTurn();
            throw error;
        } finally {
            abortedWait.dispose();
        }
    }

    async #bindExternalSession(
        sessionId: string,
        cwd: string,
        consumed: number,
        fingerprint: string,
        options?: HarnessExternalSessionBindOptions,
    ): Promise<void> {
        await this.#stopping;
        await this.#closeQuery();
        this.#pendingResume = undefined;
        await this.#ledger.clear();
        await this.#ledger.recordTurn(
            {
                nativeSessionId: sessionId,
                cwd,
                consumed,
                fingerprint,
                ...(options?.nativeUserMessageId === undefined
                    ? {}
                    : { nativeUserMessageId: options.nativeUserMessageId }),
                ...(options?.nativeTurnEndId === undefined
                    ? {}
                    : { nativeTurnEndId: options.nativeTurnEndId }),
                ...(options?.forkedFromSessionId === undefined
                    ? {}
                    : { forkedFromSessionId: options.forkedFromSessionId }),
            },
            { persist: true },
        );
        this.#ledgerLoaded = true;
        this.#keptSessionId = sessionId;
        this.#pendingResume = {
            sessionId,
            cwd,
            ...(options?.nativeTurnEndId === undefined
                ? {}
                : { resumeSessionAt: options.nativeTurnEndId }),
        };
    }

    // --- Streaming Turn Execution ---

    async *#stream(
        ctx: Context,
        signal: AbortSignal | undefined,
        request: SessionRunRequest,
        streamOptions?: { readonly recordCheckpoint?: boolean },
    ): AsyncGenerator<SessionEvent> {
        const recordCheckpoint = streamOptions?.recordCheckpoint !== false;
        if (signal?.aborted) {
            yield { type: "done", state: "cancelled" };
            return;
        }
        if (this.#destroyed) {
            yield {
                type: "done",
                state: "error",
                kind: "internal_error",
                message: "The Claude session was closed.",
            };
            return;
        }

        const environment = this.#options.environment(ctx);
        this.#environment = environment;
        yield { type: "block_start" };

        let activeQuery: ActiveQuery;
        let turn: LiveTurn;
        let usedResumeDropsTurn = false;
        let usedResumeSessionAt = false;
        let retriedFreshReplay = false;

        try {
            await this.#stopping;
            await this.#ensureLedgerLoaded();

            if (signal?.aborted) {
                yield { type: "block_stop" };
                yield { type: "done", state: "cancelled" };
                return;
            }
            if (this.#destroyed) {
                yield { type: "block_stop" };
                yield this.#errorDone(new Error("The Claude session was closed."));
                return;
            }

            const live = this.#turn;
            const existingQuery = this.#query;
            if (
                live !== undefined &&
                existingQuery !== undefined &&
                existingQuery.alive &&
                (live.awaiting.size > 0 || live.steering)
            ) {
                activeQuery = existingQuery;
                turn = live;
                this.#continueTurn(activeQuery, turn, request.context.messages);
            } else {
                if (live !== undefined) {
                    if (existingQuery !== undefined && existingQuery.alive) {
                        await this.#stopTurn(existingQuery, live);
                    } else {
                        this.#abandonTurn();
                    }
                }
                const started = await this.#openAndStartTurnWithRecovery(
                    ctx,
                    environment,
                    request,
                    recordCheckpoint,
                );
                activeQuery = started.query;
                turn = started.turn;
                usedResumeDropsTurn = started.usedResumeDropsTurn;
                usedResumeSessionAt = started.usedResumeSessionAt;
                retriedFreshReplay = started.retriedFreshReplay;
            }
        } catch (error) {
            yield { type: "block_stop" };
            yield this.#errorDone(error);
            return;
        }

        const events = new ClaudeResponseStream(this.#closedCalls);
        const abortedWait = createAbortWaiter(signal, ABORTED);
        const steeredWait = createAbortWaiter(request.steered, STEERED);
        const retryDelays = this.#options.rateLimitRetryDelaysMs ?? RATE_LIMIT_RETRY_MS;
        let finished = false;
        let retries = 0;
        let reported = false;

        try {
            for (;;) {
                turn.reading ??= turn.items.next();
                const item = await Promise.race([
                    turn.reading,
                    abortedWait.promise,
                    steeredWait.promise,
                ]);
                if (item !== ABORTED && item !== STEERED) turn.reading = undefined;

                if (item === STEERED) {
                    yield* events.close();
                    yield* events.settleAll();
                    turn.consumed = inputMessages(request.context.messages).length;
                    turn.steering = true;
                    finished = true;
                    const usage = this.#usage(undefined, 0, events.outputCharacters);
                    yield { type: "token_usage", usage };
                    yield { type: "block_stop" };
                    yield {
                        type: "done",
                        state: "normal",
                        tokens: { input: usage.input, output: usage.output },
                    };
                    return;
                }

                if (item === ABORTED) {
                    yield* events.close();
                    yield* events.settleAll();
                    const outcome = await this.#stopTurn(activeQuery, turn);
                    if (outcome === "kept_warm" && recordCheckpoint) {
                        this.#keptSessionId = activeQuery.nativeSessionId;
                    }
                    if (
                        recordCheckpoint &&
                        (outcome === "kept_warm" ||
                            this.#keptSessionId === activeQuery.nativeSessionId)
                    ) {
                        await this.#commitTurnCheckpoint(
                            activeQuery,
                            turn,
                            request.context.messages,
                            true,
                        );
                    }
                    finished = true;
                    yield { type: "block_stop" };
                    yield { type: "done", state: "cancelled" };
                    return;
                }

                if (item.kind === "sdk_message") {
                    for (const event of events.translate(item.message)) {
                        reported = true;
                        this.#pendingResume = undefined;
                        yield event;
                    }
                    continue;
                }

                yield* events.close();
                yield* events.settleAll();

                if (item.kind === "prompt_error") {
                    // 1. Deterministic `--resume-drops-turn` refusal recovery before any output.
                    if (
                        !this.#destroyed &&
                        !reported &&
                        turn.awaiting.size === 0 &&
                        usedResumeDropsTurn &&
                        isResumeDropsTurnRefusal(item.error)
                    ) {
                        await this.#closeQuery();
                        this.#turn = undefined;
                        try {
                            const recovered = await this.#prepareAndStartTurn(
                                ctx,
                                environment,
                                request,
                                "retry_without_drops_turn",
                                recordCheckpoint,
                            );
                            activeQuery = recovered.query;
                            turn = recovered.turn;
                            usedResumeDropsTurn = false;
                            usedResumeSessionAt = recovered.usedResumeSessionAt;
                            continue;
                        } catch (recoveryError) {
                            this.#turn = undefined;
                            finished = true;
                            yield { type: "block_stop" };
                            yield this.#errorDone(recoveryError);
                            return;
                        }
                    }

                    // 2. Fallback to fresh session replay when `resumeSessionAt` itself is rejected.
                    if (
                        !this.#destroyed &&
                        !reported &&
                        turn.awaiting.size === 0 &&
                        usedResumeSessionAt &&
                        !retriedFreshReplay
                    ) {
                        await this.#closeQuery();
                        this.#turn = undefined;
                        try {
                            const recovered = await this.#prepareAndStartTurn(
                                ctx,
                                environment,
                                request,
                                "fresh_replay",
                                recordCheckpoint,
                            );
                            activeQuery = recovered.query;
                            turn = recovered.turn;
                            usedResumeDropsTurn = false;
                            usedResumeSessionAt = false;
                            retriedFreshReplay = true;
                            continue;
                        } catch (recoveryError) {
                            this.#turn = undefined;
                            finished = true;
                            yield { type: "block_stop" };
                            yield this.#errorDone(recoveryError);
                            return;
                        }
                    }

                    // 3. Transient 429 rate-limit retry before any output is emitted.
                    const delayMs = retryDelays[retries];
                    if (
                        !this.#destroyed &&
                        delayMs !== undefined &&
                        !reported &&
                        turn.awaiting.size === 0 &&
                        isRateLimitedError(item.error) &&
                        this.#query === activeQuery &&
                        activeQuery.alive &&
                        this.#turn === turn
                    ) {
                        retries++;
                        yield {
                            type: "retrying",
                            attempt: retries,
                            reason: extractHarnessErrorText(item.error),
                        };
                        const retryAbortSignals: AbortSignal[] = [
                            this.#destroyController.signal,
                            activeQuery.diedController.signal,
                        ];
                        if (signal !== undefined) retryAbortSignals.push(signal);
                        const outcome = await waitForRetryOrSignal(delayMs, {
                            abort: AbortSignal.any(retryAbortSignals),
                            steer: request.steered,
                        });
                        if (
                            !this.#destroyed &&
                            outcome === "elapsed" &&
                            activeQuery.alive &&
                            this.#turn === turn
                        ) {
                            this.#resendPrompt(activeQuery, turn);
                            continue;
                        }
                        this.#turn = undefined;
                        finished = true;
                        yield { type: "block_stop" };
                        if (this.#destroyed) {
                            yield this.#errorDone(new Error("The Claude session was closed."));
                            return;
                        }
                        if (signal?.aborted) {
                            yield { type: "done", state: "cancelled" };
                            return;
                        }
                        if (outcome === "steered") {
                            yield {
                                type: "done",
                                state: "normal",
                                tokens: { input: 0, output: 0 },
                            };
                            return;
                        }
                        yield this.#errorDone(activeQuery.exitError ?? item.error);
                        return;
                    }

                    this.#turn = undefined;
                    finished = true;
                    yield { type: "block_stop" };
                    yield this.#errorDone(item.error);
                    return;
                }

                if (item.kind === "bridge_call") {
                    const { call } = item;
                    this.#pendingResume = undefined;
                    turn.awaiting.set(call.callId, call);
                    turn.consumed = inputMessages(request.context.messages).length;
                    yield {
                        type: "toolcall_start",
                        callId: call.callId,
                        name: call.tool.name,
                        ...(call.tool.namespace === undefined
                            ? {}
                            : { namespace: call.tool.namespace }),
                    };
                    yield {
                        type: "toolcall_end",
                        callId: call.callId,
                        arguments: call.arguments,
                    };
                    const usage = this.#usage(undefined, 0, events.outputCharacters);
                    const tokens = { input: usage.input, output: usage.output };
                    finished = true;
                    yield { type: "token_usage", usage };
                    yield { type: "block_stop" };
                    yield { type: "done", state: "tool_call", tokens };
                    return;
                }

                // `prompt_end` — the Claude turn finished completely.
                const { result, contextTokens } = item;
                this.#turn = undefined;
                this.#pendingResume = undefined;
                const usage = this.#usage(result, contextTokens, events.outputCharacters);
                const tokens = { input: usage.input, output: usage.output };
                if (recordCheckpoint) {
                    await this.#commitTurnCheckpoint(
                        activeQuery,
                        turn,
                        request.context.messages,
                        this.#keptSessionId === activeQuery.nativeSessionId,
                    );
                }
                finished = true;
                yield { type: "token_usage", usage };
                yield { type: "block_stop" };
                if (result.subtype === "error_max_turns") {
                    yield { type: "done", state: "length", tokens };
                } else {
                    yield { type: "done", state: "normal", tokens, endTurn: true };
                }
                return;
            }
        } finally {
            abortedWait.dispose();
            steeredWait.dispose();
            if (!finished) {
                const outcome = await this.#stopTurn(activeQuery, turn);
                if (outcome === "kept_warm" && recordCheckpoint) {
                    this.#keptSessionId = activeQuery.nativeSessionId;
                }
                if (
                    recordCheckpoint &&
                    (outcome === "kept_warm" || this.#keptSessionId === activeQuery.nativeSessionId)
                ) {
                    await this.#commitTurnCheckpoint(
                        activeQuery,
                        turn,
                        request.context.messages,
                        true,
                    ).catch(() => undefined);
                }
            }
        }
    }

    async #openAndStartTurnWithRecovery(
        ctx: Context,
        environment: ClaudeTurnEnvironment,
        request: SessionRunRequest,
        mutateLedger: boolean,
    ): Promise<{
        readonly query: ActiveQuery;
        readonly turn: LiveTurn;
        readonly usedResumeDropsTurn: boolean;
        readonly usedResumeSessionAt: boolean;
        readonly retriedFreshReplay: boolean;
    }> {
        try {
            return await this.#prepareAndStartTurn(
                ctx,
                environment,
                request,
                "normal",
                mutateLedger,
            );
        } catch (error) {
            if (
                !this.#destroyed &&
                this.#pendingResume?.resumeDropsTurn !== undefined &&
                isResumeDropsTurnRefusal(error)
            ) {
                await this.#closeQuery();
                try {
                    return await this.#prepareAndStartTurn(
                        ctx,
                        environment,
                        request,
                        "retry_without_drops_turn",
                        mutateLedger,
                    );
                } catch {
                    if (this.#destroyed) throw error;
                    await this.#closeQuery();
                    return await this.#prepareAndStartTurn(
                        ctx,
                        environment,
                        request,
                        "fresh_replay",
                        mutateLedger,
                    );
                }
            }
            if (!this.#destroyed && this.#pendingResume?.resumeSessionAt !== undefined) {
                await this.#closeQuery();
                return await this.#prepareAndStartTurn(
                    ctx,
                    environment,
                    request,
                    "fresh_replay",
                    mutateLedger,
                );
            }
            throw error;
        }
    }

    async #prepareAndStartTurn(
        ctx: Context,
        environment: ClaudeTurnEnvironment,
        request: SessionRunRequest,
        recovery: ResumeRecoveryMode,
        mutateLedger: boolean,
    ): Promise<{
        readonly query: ActiveQuery;
        readonly turn: LiveTurn;
        readonly usedResumeDropsTurn: boolean;
        readonly usedResumeSessionAt: boolean;
        readonly retriedFreshReplay: boolean;
    }> {
        const messages = request.context.messages;
        const inputs = inputMessages(messages);
        const latest = this.#ledger.latest();

        let activeQuery: ActiveQuery;
        let content: ClaudeUserContentBlock[];
        let usedResumeDropsTurn = false;
        let usedResumeSessionAt = false;
        let retriedFreshReplay = false;

        if (recovery === "fresh_replay") {
            retriedFreshReplay = true;
            await this.#closeQuery();
            if (mutateLedger) {
                this.#pendingResume = undefined;
                this.#keptSessionId = undefined;
                await this.#ledger.clear(ctx);
                this.#planTracker.reset();
            }
            activeQuery = await this.#openQuery({
                cwd: environment.cwd,
                mode: "new",
                sessionId: randomUUID(),
            });
            this.#attachPrimaryQuery(activeQuery);
            content = buildReplayPrompt(request.context.instructions, messages);
        } else {
            const pending = this.#pendingResume;
            if (pending !== undefined && pending.cwd === environment.cwd) {
                const dropsTurn =
                    recovery === "retry_without_drops_turn" ? undefined : pending.resumeDropsTurn;
                if (recovery === "retry_without_drops_turn") {
                    this.#pendingResume = {
                        sessionId: pending.sessionId,
                        cwd: pending.cwd,
                        ...(pending.resumeSessionAt === undefined
                            ? {}
                            : { resumeSessionAt: pending.resumeSessionAt }),
                    };
                }
                const ledgerMatches =
                    latest !== undefined &&
                    latest.nativeSessionId === pending.sessionId &&
                    latest.cwd === environment.cwd &&
                    latest.consumed <= inputs.length &&
                    transcriptFingerprint(inputs.slice(0, latest.consumed)) === latest.fingerprint;
                await this.#closeQuery();
                activeQuery = await this.#openQuery({
                    cwd: environment.cwd,
                    mode: "resume",
                    sessionId: pending.sessionId,
                    ...(pending.resumeSessionAt === undefined
                        ? {}
                        : { resumeSessionAt: pending.resumeSessionAt }),
                    ...(dropsTurn === undefined ? {} : { resumeDropsTurn: dropsTurn }),
                });
                this.#attachPrimaryQuery(activeQuery);
                if (mutateLedger) this.#keptSessionId = pending.sessionId;
                usedResumeDropsTurn = dropsTurn !== undefined;
                usedResumeSessionAt = pending.resumeSessionAt !== undefined;
                content = ledgerMatches
                    ? buildDeltaPrompt(messages, latest.consumed)
                    : buildDeltaPrompt(messages, 0);
            } else {
                if (mutateLedger) this.#pendingResume = undefined;
                const continues =
                    latest !== undefined &&
                    latest.cwd === environment.cwd &&
                    latest.consumed <= inputs.length &&
                    transcriptFingerprint(inputs.slice(0, latest.consumed)) === latest.fingerprint;

                if (continues) {
                    content = buildDeltaPrompt(messages, latest.consumed);
                    const existing = this.#query;
                    if (
                        existing !== undefined &&
                        existing.alive &&
                        existing.nativeSessionId === latest.nativeSessionId &&
                        existing.cwd === environment.cwd
                    ) {
                        activeQuery = existing;
                    } else {
                        await this.#closeQuery();
                        activeQuery = await this.#openQuery({
                            cwd: environment.cwd,
                            mode: "resume",
                            sessionId: latest.nativeSessionId,
                        });
                        this.#attachPrimaryQuery(activeQuery);
                        if (mutateLedger) this.#keptSessionId = latest.nativeSessionId;
                    }
                } else {
                    await this.#closeQuery();
                    if (mutateLedger) {
                        this.#keptSessionId = undefined;
                        await this.#ledger.clear(ctx);
                        this.#planTracker.reset();
                    }
                    activeQuery = await this.#openQuery({
                        cwd: environment.cwd,
                        mode: "new",
                        sessionId: randomUUID(),
                    });
                    this.#attachPrimaryQuery(activeQuery);
                    content = buildReplayPrompt(request.context.instructions, messages);
                }
            }
        }

        await this.#applyTurnOptions(
            activeQuery,
            request.model,
            request.effort,
            environment.permissionMode,
        );
        const turn = this.#startTurn(activeQuery, content, inputs.length, mutateLedger);
        return {
            query: activeQuery,
            turn,
            usedResumeDropsTurn,
            usedResumeSessionAt,
            retriedFreshReplay,
        };
    }

    #continueTurn(
        activeQuery: ActiveQuery,
        turn: LiveTurn,
        messages: readonly SessionMessage[],
    ): void {
        turn.steering = false;
        const extraInput: SessionMessage[] = [];
        for (const message of inputMessages(messages).slice(turn.consumed)) {
            const call = message.role === "tool" ? turn.awaiting.get(message.callId) : undefined;
            if (call !== undefined && message.role === "tool") {
                turn.awaiting.delete(message.callId);
                call.resolve(toMcpBridgeResult(message));
            } else {
                extraInput.push(message);
            }
        }
        if (extraInput.length > 0) {
            const { message } = buildClaudeUserMessage(buildPromptFromMessages(extraInput), {
                priority: "next",
            });
            activeQuery.input.push(message);
        }
        for (const call of turn.awaiting.values()) {
            call.resolve({
                content: [{ type: "text", text: "No result was recorded for this call." }],
                isError: true,
            });
        }
        turn.awaiting.clear();
        turn.consumed = inputMessages(messages).length;
    }

    async #applyTurnOptions(
        activeQuery: ActiveQuery,
        model: string | undefined,
        effort: SessionRunRequest["effort"],
        permissionMode: ClaudeAgentPermissionMode | undefined,
    ): Promise<void> {
        const normalizedModel = normalizeClaudeModel(model);
        if (normalizedModel !== undefined && normalizedModel !== activeQuery.appliedModel) {
            await activeQuery.sdkQuery.setModel(normalizedModel);
            activeQuery.appliedModel = normalizedModel;
        }
        const mappedEffort = toClaudeEffort(effort);
        if (mappedEffort !== undefined && mappedEffort !== activeQuery.appliedEffort) {
            await activeQuery.sdkQuery.applyFlagSettings({ effortLevel: mappedEffort });
            activeQuery.appliedEffort = mappedEffort;
        }
        if (permissionMode !== undefined) {
            const mappedMode = mapPermissionMode(permissionMode);
            if (mappedMode !== activeQuery.appliedMode) {
                await activeQuery.sdkQuery.setPermissionMode(mappedMode);
                activeQuery.appliedMode = mappedMode;
            }
        }
    }

    #startTurn(
        activeQuery: ActiveQuery,
        content: ClaudeUserContentBlock[],
        consumed: number,
        recordCheckpoint: boolean,
    ): LiveTurn {
        if (this.#destroyed) {
            throw new Error("The Claude session was closed.");
        }
        if (!activeQuery.alive || this.#query !== activeQuery) {
            throw activeQuery.exitError ?? new Error("Claude Code exited before the turn began.");
        }
        const { uuid, message } = buildClaudeUserMessage(content);
        const deferred = createDeferred();
        const turn: LiveTurn = {
            items: new AcpTurnQueue(),
            awaiting: new Map(),
            recordCheckpoint,
            promptUuid: uuid,
            lastChainMessageUuid: undefined,
            sentContent: content,
            consumed,
            steering: false,
            cancelled: false,
            reading: undefined,
            settled: deferred.promise,
            resolveSettled: deferred.resolve,
            rejectSettled: deferred.reject,
        };
        this.#turn = turn;
        activeQuery.input.push(message);
        return turn;
    }

    #resendPrompt(activeQuery: ActiveQuery, turn: LiveTurn): void {
        const deferred = createDeferred();
        turn.settled = deferred.promise;
        turn.resolveSettled = deferred.resolve;
        turn.rejectSettled = deferred.reject;
        turn.lastChainMessageUuid = undefined;
        const { uuid, message } = buildClaudeUserMessage(turn.sentContent);
        turn.promptUuid = uuid;
        activeQuery.input.push(message);
    }

    // --- Query Lifecycle, Process Tree Supervision & Warm Stop ---

    async #openQuery(spec: OpenQuerySpec): Promise<ActiveQuery> {
        if (this.#destroyed) throw new Error("The Claude session was closed.");
        const bridge = await this.#ensureBridge();
        if (this.#destroyed) throw new Error("The Claude session was closed.");

        const input = new AsyncInputQueue<SDKUserMessage>();
        const children = new Set<ChildProcess>();
        let resolveExit!: () => void;
        const exitPromise = new Promise<void>((resolve) => {
            resolveExit = resolve;
        });

        const mcpServers: Record<string, McpServerConfig> =
            bridge === undefined
                ? {}
                : {
                      [bridge.serverName]: {
                          type: "http",
                          url: bridge.url,
                          headers: { ...bridge.headers },
                      },
                  };

        const executablePath =
            this.#options.pathToClaudeCodeExecutable ?? resolveClaudeCodeExecutablePath();

        // `sdk.query()` invokes `spawnClaudeCodeProcess` synchronously before returning, so capture
        // `rootChild` in a closure variable prior to constructing `ActiveQuery`.
        let rootChild: ChildProcess | undefined;
        let activeQueryRef: ActiveQuery | undefined;
        let sdkQuery: Query;
        try {
            sdkQuery = this.#options.sdk.query({
                prompt: input,
                options: {
                    cwd: spec.cwd,
                    ...(spec.mode === "resume"
                        ? {
                              resume: spec.sessionId,
                              ...(spec.resumeSessionAt === undefined
                                  ? {}
                                  : { resumeSessionAt: spec.resumeSessionAt }),
                              ...(spec.resumeDropsTurn === undefined
                                  ? {}
                                  : { resumeDropsTurn: spec.resumeDropsTurn }),
                          }
                        : { sessionId: spec.sessionId }),
                    mcpServers,
                    allowedTools: [...this.#approvedTools],
                    enableFileCheckpointing: true,
                    includePartialMessages: true,
                    allowDangerouslySkipPermissions: true,
                    settingSources: ["user", "project", "local"],
                    systemPrompt: { type: "preset", preset: "claude_code" },
                    pathToClaudeCodeExecutable: executablePath,
                    env: {
                        ...process.env,
                        ...this.#options.env,
                        ...CLAUDE_CODE_PRIVACY_ENVIRONMENT,
                    },
                    canUseTool: (toolName, toolInput, options) =>
                        this.#canUseTool(toolName, toolInput, options),
                    onElicitation: (request, options) => this.#onElicitation(request, options),
                    stderr: (data) => {
                        this.#appendStderr(data);
                    },
                    spawnClaudeCodeProcess: (spawnOptions) =>
                        this.#spawnChild(
                            spawnOptions,
                            children,
                            () => activeQueryRef,
                            (child) => {
                                rootChild ??= child;
                                if (
                                    activeQueryRef !== undefined &&
                                    activeQueryRef.rootChild === undefined
                                ) {
                                    activeQueryRef.rootChild = child;
                                }
                            },
                        ),
                },
            });
        } catch (error) {
            input.close();
            for (const child of children) {
                if (child.exitCode === null && child.signalCode === null) {
                    afterClaudeCodeRenewal(child, () => terminateProcessTree(child, []));
                }
            }
            children.clear();
            throw error;
        }

        const activeQuery: ActiveQuery = {
            sdkQuery,
            input,
            cwd: spec.cwd,
            children,
            rootChild,
            nativeSessionId: spec.sessionId,
            appliedModel: undefined,
            appliedEffort: undefined,
            appliedMode: undefined,
            alive: true,
            closed: false,
            terminating: false,
            exitError: undefined,
            diedController: new AbortController(),
            exitPromise,
            resolveExit,
            ended: Promise.resolve(),
        };
        activeQueryRef = activeQuery;
        activeQuery.ended = this.#pump(activeQuery);

        return activeQuery;
    }

    #attachPrimaryQuery(activeQuery: ActiveQuery): void {
        this.#query = activeQuery;
        void activeQuery.sdkQuery
            .supportedCommands()
            .then((commands) => {
                if (!this.#destroyed && this.#query === activeQuery) {
                    this.#updateCommands(commands);
                }
            })
            .catch(() => undefined);
    }

    #spawnChild(
        spawnOptions: SpawnOptions,
        children: Set<ChildProcess>,
        getActiveQuery: () => ActiveQuery | undefined,
        onRootChild: (child: ChildProcess) => void,
    ): ReturnType<typeof spawnClaudeCodeChild> {
        if (this.#destroyed || getActiveQuery()?.closed === true) {
            throw new Error("The Claude session was closed.");
        }
        const child = spawnClaudeCodeChild(spawnOptions, {
            detached: process.platform !== "win32",
            onStderr: (chunk) => {
                this.#appendStderr(chunk);
            },
        });
        children.add(child);
        onRootChild(child);
        const removeChild = (): void => {
            children.delete(child);
        };
        child.once("exit", removeChild);
        child.once("error", removeChild);
        return child;
    }

    async #pump(activeQuery: ActiveQuery): Promise<void> {
        let contextTokens = 0;
        let streamError: unknown;
        try {
            for await (const message of activeQuery.sdkQuery as AsyncIterable<SDKMessage>) {
                if (typeof message.session_id === "string" && message.session_id.length > 0) {
                    activeQuery.nativeSessionId = message.session_id;
                }

                if (
                    message.type === "stream_event" &&
                    message.parent_tool_use_id === null &&
                    message.event.type === "message_start"
                ) {
                    const { usage } = message.event.message;
                    contextTokens =
                        usage.input_tokens +
                        (usage.cache_read_input_tokens ?? 0) +
                        (usage.cache_creation_input_tokens ?? 0);
                }

                if (message.type === "rate_limit_event") {
                    const usage = claudeUsageFromRateLimitInfo(message.rate_limit_info, {
                        capturedAt: Date.now(),
                        providerId: "claude",
                    });
                    if (usage !== null) {
                        try {
                            this.#options.onAccountUsage?.(usage);
                        } catch {
                            // Usage listener errors never interrupt inference.
                        }
                    }
                    continue;
                }

                if (message.type === "system" && message.subtype === "commands_changed") {
                    if (this.#query === activeQuery) {
                        this.#updateCommands(message.commands);
                    }
                    continue;
                }

                if (
                    message.type === "system" &&
                    message.subtype === "status" &&
                    message.permissionMode !== undefined
                ) {
                    activeQuery.appliedMode = message.permissionMode;
                }

                if (message.type === "assistant" && message.error === undefined) {
                    const planUpdate = this.#planTracker.observeAssistantMessage(message);
                    if (planUpdate !== undefined) {
                        try {
                            this.#environment?.callbacks?.reportPlan?.(planUpdate);
                        } catch {
                            // Plan callback errors never interrupt inference.
                        }
                    }
                }

                const turn = this.#query === activeQuery ? this.#turn : undefined;
                const chainUuid = extractChainMessageUuid(message);
                if (chainUuid !== undefined && turn !== undefined) {
                    turn.lastChainMessageUuid = chainUuid;
                }

                if (message.type === "result") {
                    if (turn !== undefined) {
                        this.#withdrawAsks();
                        if (turn.cancelled) {
                            turn.resolveSettled();
                            turn.items.push({ kind: "prompt_end", result: message, contextTokens });
                        } else {
                            const failure = claudeTurnFailure(message);
                            if (failure !== undefined) {
                                const apiStatus =
                                    message.subtype === "success"
                                        ? message.api_error_status
                                        : undefined;
                                turn.resolveSettled();
                                turn.items.push({
                                    kind: "prompt_error",
                                    error: createClaudeTurnError(failure, apiStatus),
                                });
                            } else {
                                if (turn.recordCheckpoint) {
                                    this.#keptSessionId = activeQuery.nativeSessionId;
                                }
                                turn.resolveSettled();
                                turn.items.push({
                                    kind: "prompt_end",
                                    result: message,
                                    contextTokens,
                                });
                            }
                        }
                    }
                    contextTokens = 0;
                    continue;
                }

                if (turn !== undefined) {
                    turn.items.push({ kind: "sdk_message", message });
                }
            }
        } catch (error) {
            streamError = error;
            this.#appendStderr(`\n${extractHarnessErrorText(error)}`);
        } finally {
            activeQuery.alive = false;
            const exitError =
                streamError instanceof Error
                    ? streamError
                    : new Error(
                          streamError === undefined
                              ? `Claude Code ended the turn.\n${this.#stderr.trim()}`.trim()
                              : extractHarnessErrorText(streamError),
                      );
            activeQuery.exitError = exitError;
            activeQuery.diedController.abort();
            const turn = this.#query === activeQuery ? this.#turn : undefined;
            if (this.#query === activeQuery) {
                this.#query = undefined;
            }
            if (turn !== undefined) {
                this.#withdrawAsks();
                turn.rejectSettled(exitError);
                turn.items.push({ kind: "prompt_error", error: exitError });
            }
            if (!activeQuery.closed) {
                this.#forgetUnkeptLedger();
            }
        }
    }

    /**
     * Warm-stop supervision via `ProcessTreeSupervisor`: sends `query.interrupt()`, verifies that
     * the turn settles cleanly and zero descendant processes remain, keeping Claude Code alive and
     * warm when idle. Fails closed and terminates the full process tree otherwise.
     */
    async #stopTurn(activeQuery: ActiveQuery, turn: LiveTurn): Promise<StopTurnOutcome> {
        turn.cancelled = true;
        this.#withdrawAsks();
        this.#resolveAwaitingCalls(turn, "The Happy turn was cancelled.");

        const stopPromise = stopTurnGracefully({
            cancel: () => activeQuery.sdkQuery.interrupt(),
            waitPrompt: turn.settled,
            getRootPid: () => activeQuery.rootChild?.pid,
            ...(this.#options.inspectProcessTree === undefined
                ? {}
                : {
                      inspectProcessTree: () =>
                          this.#options.inspectProcessTree!(activeQuery.rootChild?.pid),
                  }),
            getProcessGroups: () =>
                [...activeQuery.children].flatMap((child) => processTreeGroups(child.pid)),
            ...(this.#options.isGroupAlive === undefined
                ? {}
                : { isGroupAlive: this.#options.isGroupAlive }),
            terminate: (groups) => this.#terminateQuery(activeQuery, groups),
            waitExit: activeQuery.exitPromise,
            graceMs: this.#options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS,
        });

        this.#stopping = stopPromise.then(
            () => undefined,
            () => undefined,
        );
        const outcome = await stopPromise;

        if (this.#turn === turn) {
            this.#turn = undefined;
        }
        if (outcome === "terminated") {
            if (this.#query === activeQuery) {
                this.#query = undefined;
            }
            this.#forgetUnkeptLedger();
        }
        return outcome;
    }

    async #closeQuery(): Promise<void> {
        const active = this.#query;
        this.#query = undefined;
        if (active === undefined) return;
        this.#terminateQuery(active, []);
        await settleWithin(active.exitPromise, this.#options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS);
    }

    #terminateQuery(activeQuery: ActiveQuery, groups: readonly number[]): void {
        activeQuery.closed = true;
        activeQuery.alive = false;
        if (this.#query === activeQuery) {
            this.#query = undefined;
        }
        if (activeQuery.terminating) return;
        activeQuery.terminating = true;

        activeQuery.input.close();
        try {
            activeQuery.sdkQuery.close();
        } catch {
            // Ignore close errors on an already terminated query.
        }

        const running = [...activeQuery.children].filter(
            (child) => child.exitCode === null && child.signalCode === null,
        );
        if (running.length === 0) {
            activeQuery.resolveExit();
            return;
        }

        let remaining = running.length;
        for (const child of running) {
            let settled = false;
            const onDone = (): void => {
                if (settled) return;
                settled = true;
                remaining -= 1;
                if (remaining === 0) activeQuery.resolveExit();
            };
            child.once("exit", onDone);
            child.once("error", onDone);
            afterClaudeCodeRenewal(child, () => terminateProcessTree(child, groups));
        }
    }

    // --- Interactive Callbacks: Permissions & Elicitation ---

    async #canUseTool(
        toolName: string,
        toolInput: Record<string, unknown>,
        options: Parameters<CanUseTool>[2],
    ): Promise<PermissionResult> {
        // Trust provenance from `options.mcpServer`, never tool name alone. An explicit user
        // `permissions.ask` rule still asks the person.
        const isBridged =
            options.mcpServer?.name === HARNESS_MCP_BRIDGE_NAME &&
            (options.mcpServer.source === "dynamic" || options.mcpServer.source === "sdk") &&
            toolName.startsWith(BRIDGE_PREFIX) &&
            options.matchedAskRule === undefined &&
            this.#isKnownBridgedTool(toolName.slice(BRIDGE_PREFIX.length));
        if (isBridged) {
            return { behavior: "allow", updatedInput: toolInput };
        }

        const environment = this.#environment;
        const mode = environment?.permissionMode;
        if (mode === "read_only") {
            return {
                behavior: "deny",
                message: "Not allowed: Happy is currently in Read only mode.",
            };
        }
        if (mode === "full_access") {
            return { behavior: "allow", updatedInput: toolInput };
        }

        const ask = environment?.callbacks?.requestPermission;
        if (ask === undefined) {
            return {
                behavior: "deny",
                message: "Not allowed: Happy's permission mode or the person refused this action.",
            };
        }
        if (this.#turn === undefined) {
            return {
                behavior: "deny",
                message: "The request was withdrawn before anyone answered it.",
            };
        }

        const grants = selectSessionGrants(options.suggestions, options.suppressAlwaysAllowRule);
        const askController = new AbortController();
        this.#asks.add(askController);
        const combinedSignal = AbortSignal.any([options.signal, askController.signal]);
        const abortedWait = createAbortWaiter(combinedSignal, ABORTED);

        try {
            const answer = await Promise.race([
                Promise.resolve(
                    ask(
                        {
                            action: formatPermissionAction(toolName, toolInput, options, grants),
                            allowForSession: grants.length > 0,
                        },
                        combinedSignal,
                    ),
                ),
                abortedWait.promise,
            ]);

            if (answer === ABORTED || combinedSignal.aborted || answer === "cancelled") {
                return {
                    behavior: "deny",
                    message: "The request was withdrawn before anyone answered it.",
                };
            }
            if (answer === "allow_once") {
                return { behavior: "allow", updatedInput: toolInput };
            }
            if (answer === "allow_for_session") {
                return {
                    behavior: "allow",
                    updatedInput: toolInput,
                    ...(grants.length > 0
                        ? {
                              updatedPermissions: grants.map((update) => ({
                                  ...update,
                                  destination: "session" as const,
                              })),
                          }
                        : {}),
                };
            }
            if (typeof answer === "object") {
                return {
                    behavior: "deny",
                    message:
                        answer.reason.length > 0
                            ? answer.reason
                            : "Not allowed: Happy's permission mode or the person refused this action.",
                };
            }
            return {
                behavior: "deny",
                message: "Not allowed: Happy's permission mode or the person refused this action.",
            };
        } catch {
            return {
                behavior: "deny",
                message: combinedSignal.aborted
                    ? "The request was withdrawn before anyone answered it."
                    : "Not allowed: Happy's permission mode or the person refused this action.",
            };
        } finally {
            abortedWait.dispose();
            this.#asks.delete(askController);
        }
    }

    async #onElicitation(
        request: ElicitationRequest,
        options: Parameters<OnElicitation>[1],
    ): Promise<ElicitationResult> {
        const askUserInput = this.#environment?.callbacks?.requestUserInput;
        if (askUserInput === undefined || this.#turn === undefined) {
            return { action: "decline" };
        }

        const { userInput, parsed } = elicitationToUserInputRequest(request, options.requestId);
        const askController = new AbortController();
        this.#asks.add(askController);
        const combinedSignal = AbortSignal.any([options.signal, askController.signal]);
        const abortedWait = createAbortWaiter(combinedSignal, ABORTED);

        try {
            const response = await Promise.race([
                Promise.resolve(askUserInput(userInput, combinedSignal)),
                abortedWait.promise,
            ]);
            if (response === ABORTED || combinedSignal.aborted) {
                return { action: "cancel" };
            }
            return userInputResponseToElicitationResult(response, parsed);
        } catch {
            return combinedSignal.aborted ? { action: "cancel" } : { action: "decline" };
        } finally {
            abortedWait.dispose();
            this.#asks.delete(askController);
        }
    }

    // --- Bridged MCP Tools, Ledger & Helpers ---

    async #ensureBridge(): Promise<McpToolBridge | undefined> {
        if (this.#bridgedTools.length === 0) return undefined;
        if (this.#bridge !== undefined) return this.#bridge;
        const bridge = await McpToolBridge.start({
            tools: this.#bridgedTools,
            onCall: (call) => {
                const turn = this.#turn;
                if (turn === undefined) {
                    call.resolve({
                        content: [{ type: "text", text: "No Happy turn is active." }],
                        isError: true,
                    });
                    return;
                }
                turn.items.push({ kind: "bridge_call", call });
            },
        });
        if (this.#destroyed) {
            bridge.close();
            throw new Error("The Claude session was closed.");
        }
        this.#bridge = bridge;
        return bridge;
    }

    #isKnownBridgedTool(name: string): boolean {
        if (name === HARNESS_MCP_CALL_TOOL) return true;
        return this.#bridgedTools.some((tool) => McpToolBridge.toolName(tool) === name);
    }

    async #ensureLedgerLoaded(): Promise<void> {
        if (this.#ledgerLoaded) return;
        const loaded = await this.#ledger.load();
        this.#ledgerLoaded = true;
        if (loaded === undefined) return;
        this.#keptSessionId = loaded.activeSessionId;

        // If the persisted ledger was rewound prior to restart, re-arm the exact resume cutoff
        // so the first turn (or slash command) after restart truncates at the rewound checkpoint.
        if (
            this.#pendingResume === undefined &&
            loaded.activeIndex >= 0 &&
            loaded.activeIndex < loaded.checkpoints.length - 1
        ) {
            const latest = loaded.checkpoints[loaded.activeIndex];
            if (latest !== undefined) {
                const resumeSessionAt = latest.nativeTurnEndId ?? latest.nativeUserMessageId;
                const droppingSingleTurn = loaded.activeIndex === loaded.checkpoints.length - 2;
                const dropped = droppingSingleTurn
                    ? loaded.checkpoints[loaded.activeIndex + 1]
                    : undefined;
                const resumeDropsTurn =
                    dropped !== undefined && dropped.nativeSessionId === latest.nativeSessionId
                        ? dropped.nativeUserMessageId
                        : undefined;
                this.#pendingResume = {
                    sessionId: latest.nativeSessionId,
                    cwd: latest.cwd,
                    ...(resumeSessionAt === undefined ? {} : { resumeSessionAt }),
                    ...(resumeDropsTurn === undefined ? {} : { resumeDropsTurn }),
                };
            }
        }
    }

    async #cleanupFailedCompaction(
        priorPendingResume: PendingResumeTarget | undefined,
        priorKeptSessionId: string | undefined,
    ): Promise<void> {
        this.#abandonTurn("Claude compaction did not complete.");
        await this.#closeQuery();
        this.#keptSessionId = priorKeptSessionId;
        if (priorPendingResume !== undefined) {
            this.#pendingResume = {
                sessionId: priorPendingResume.sessionId,
                cwd: priorPendingResume.cwd,
                ...(priorPendingResume.resumeSessionAt === undefined
                    ? {}
                    : { resumeSessionAt: priorPendingResume.resumeSessionAt }),
            };
            return;
        }
        const latest = this.#ledger.latest();
        if (latest !== undefined) {
            const resumeSessionAt = latest.nativeTurnEndId ?? latest.nativeUserMessageId;
            this.#pendingResume = {
                sessionId: latest.nativeSessionId,
                cwd: latest.cwd,
                ...(resumeSessionAt === undefined ? {} : { resumeSessionAt }),
            };
        }
    }

    async #commitTurnCheckpoint(
        activeQuery: ActiveQuery,
        turn: LiveTurn,
        messages: readonly SessionMessage[],
        persist: boolean,
    ): Promise<void> {
        const inputs = inputMessages(messages);
        await this.#ledger.recordTurn(
            {
                nativeSessionId: activeQuery.nativeSessionId,
                cwd: activeQuery.cwd,
                consumed: inputs.length,
                fingerprint: transcriptFingerprint(inputs),
                nativeUserMessageId: turn.promptUuid,
                nativeTurnEndId: turn.lastChainMessageUuid ?? turn.promptUuid,
            },
            { persist },
        );
    }

    #forgetUnkeptLedger(): void {
        const latest = this.#ledger.latest();
        if (latest !== undefined && latest.nativeSessionId !== this.#keptSessionId) {
            void this.#ledger.clear().catch(() => undefined);
        }
    }

    #resolveCheckpointMatch(request: HarnessRewindRequest): ForeignCheckpointMatch | undefined {
        if (request.checkpointId !== undefined) {
            const byId = this.#findCheckpointById(request.checkpointId);
            if (byId !== undefined) return byId;
        }
        if (request.nativeTurnEndId !== undefined) {
            const byEnd = this.#ledger.findByNativeId(request.nativeTurnEndId, {
                includeRewound: true,
            });
            if (byEnd !== undefined) return byEnd;
        }
        if (request.nativeUserMessageId !== undefined) {
            const byUser = this.#ledger.findByNativeId(request.nativeUserMessageId, {
                includeRewound: true,
            });
            if (byUser !== undefined) return byUser;
        }
        const snapshot = this.#ledger.snapshot();
        if (
            request.checkpointId === undefined &&
            request.nativeTurnEndId === undefined &&
            request.nativeUserMessageId === undefined &&
            request.firstDroppedUserMessageId === undefined &&
            request.firstDroppedTurnId === undefined &&
            snapshot !== undefined &&
            snapshot.activeIndex >= 0
        ) {
            const checkpoint = snapshot.checkpoints[snapshot.activeIndex];
            if (checkpoint !== undefined) {
                return { index: snapshot.activeIndex, checkpoint };
            }
        }
        return undefined;
    }

    #findCheckpointById(checkpointId: string): ForeignCheckpointMatch | undefined {
        const byNative = this.#ledger.findByNativeId(checkpointId, { includeRewound: true });
        if (byNative !== undefined) return byNative;
        if (/^\d+$/.test(checkpointId)) {
            const index = Number(checkpointId);
            const checkpoint = this.#ledger.allCheckpoints()[index];
            if (checkpoint !== undefined) return { index, checkpoint };
        }
        return undefined;
    }

    #updateCommands(commands: readonly SlashCommand[]): void {
        const next = Object.freeze(commands.map(toHarnessSlashCommand));
        this.#commands = next;
        for (const listener of Array.from(this.#commandListeners)) {
            try {
                listener(next);
            } catch {
                // Subscriber errors must not break command propagation.
            }
        }
        try {
            this.#environment?.callbacks?.onCommandsChanged?.(next);
        } catch {
            // Callback errors must not break command propagation.
        }
    }

    #withdrawAsks(): void {
        for (const ask of this.#asks) ask.abort();
        this.#asks.clear();
    }

    #abandonTurn(reason = "The Claude session was closed."): void {
        this.#withdrawAsks();
        const turn = this.#turn;
        this.#turn = undefined;
        if (turn === undefined) return;
        turn.cancelled = true;
        this.#resolveAwaitingCalls(turn, reason);
        const error = new Error(reason);
        turn.rejectSettled(error);
        turn.items.push({ kind: "prompt_error", error });
    }

    #resolveAwaitingCalls(turn: LiveTurn, message: string): void {
        for (const call of turn.awaiting.values()) {
            call.resolve({
                content: [{ type: "text", text: message }],
                isError: true,
            });
        }
        turn.awaiting.clear();
    }

    #safeResolveCwd(ctx: Context): string | undefined {
        try {
            return this.#options.environment(ctx).cwd;
        } catch {
            return undefined;
        }
    }

    #appendStderr(chunk: string): void {
        this.#stderr = (this.#stderr + chunk).slice(-MAX_STDERR_CHARS);
    }

    #usage(
        result: SDKResultMessage | undefined,
        contextTokens: number,
        outputCharacters: number,
    ): SessionUsage {
        if (result === undefined) {
            const output = Math.ceil(outputCharacters / 4);
            return { input: 0, output, cacheRead: 0, cacheWrite: 0, totalTokens: output };
        }
        const cacheRead = result.usage.cache_read_input_tokens ?? 0;
        const cacheWrite = result.usage.cache_creation_input_tokens ?? 0;
        const input =
            contextTokens > 0 ? contextTokens : result.usage.input_tokens + cacheRead + cacheWrite;
        const output = result.usage.output_tokens;
        return {
            input,
            output,
            cacheRead,
            cacheWrite,
            totalTokens: input + output,
        };
    }

    #errorDone(error: unknown): Extract<SessionEvent, { type: "done"; state: "error" }> {
        const message = extractHarnessErrorText(error);
        const tail = this.#stderr.trim().split("\n").slice(-5).join("\n");
        return {
            type: "done",
            state: "error",
            kind: "internal_error",
            message: tail.length === 0 || message.includes(tail) ? message : `${message}\n${tail}`,
        };
    }
}

export type { ClaudeAgentPermissionMode };

function buildFileRewindResult(
    fileResult: RewindFilesResult,
    flags: { readonly conversationRewound: boolean; readonly filesRewound: boolean },
): HarnessRewindResult {
    return {
        ok: fileResult.canRewind,
        canRewind: fileResult.canRewind,
        ...(fileResult.error === undefined ? {} : { error: fileResult.error }),
        ...(fileResult.filesChanged === undefined ? {} : { filesChanged: fileResult.filesChanged }),
        ...(fileResult.insertions === undefined ? {} : { insertions: fileResult.insertions }),
        ...(fileResult.deletions === undefined ? {} : { deletions: fileResult.deletions }),
        ...(fileResult.skippedLinks === undefined ? {} : { skippedLinks: fileResult.skippedLinks }),
        fileCoverage: "harness_tracked_tools",
        conversationRewound: flags.conversationRewound,
        filesRewound: flags.filesRewound,
    };
}

function createDeferred(): {
    readonly promise: Promise<void>;
    readonly resolve: () => void;
    readonly reject: (error: Error) => void;
} {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    // Prevent unhandled rejection noise when callers are not currently awaiting `settled`.
    promise.catch(() => undefined);
    return { promise, resolve, reject };
}

function createAbortWaiter<T>(
    signal: AbortSignal | undefined,
    value: T,
): { readonly promise: Promise<T>; readonly dispose: () => void } {
    if (signal === undefined) {
        return { promise: new Promise<T>(() => {}), dispose: () => {} };
    }
    if (signal.aborted) {
        return { promise: Promise.resolve(value), dispose: () => {} };
    }
    let onAbort: (() => void) | undefined;
    const promise = new Promise<T>((resolve) => {
        onAbort = () => resolve(value);
        signal.addEventListener("abort", onAbort, { once: true });
    });
    return {
        promise,
        dispose: () => {
            if (onAbort !== undefined) {
                signal.removeEventListener("abort", onAbort);
                onAbort = undefined;
            }
        },
    };
}

async function settleWithin(promise: Promise<unknown>, ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
        await Promise.race([
            promise.then(
                () => undefined,
                () => undefined,
            ),
            new Promise<void>((resolve) => {
                timer = setTimeout(resolve, Math.max(0, ms));
                timer.unref();
            }),
        ]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}
