import { Value } from "@sinclair/typebox/value";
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
    HarnessPermissionAnswer,
    HarnessRewindRequest,
    HarnessRewindResult,
    HarnessSessionPorts,
    HarnessSlashCommand,
    HarnessTurnCheckpointInfo,
    HarnessUserInputRequest,
    NativeCommandsPort,
    RewindPort,
    SteeringPort,
} from "@/core/HarnessPorts.js";
import type { ProviderUsage } from "@/core/ProviderUsage.js";
import type { SessionCompaction, SessionCompactionOptions } from "@/core/SessionCompaction.js";
import type {
    SessionCompactionMessage,
    SessionContext,
    SessionInputBlock,
    SessionMessage,
} from "@/core/SessionContext.js";
import type { SessionErrorKind, SessionEvent, SessionStream } from "@/core/SessionEvent.js";
import type { SessionRunRequest } from "@/core/SessionRunRequest.js";
import type { SessionTool } from "@/core/SessionTool.js";
import { EMPTY_SESSION_USAGE, type SessionUsage } from "@/core/SessionUsage.js";
import { ForeignSessionLedger, transcriptFingerprint } from "@/harness/ForeignSessionLedger.js";
import {
    HARNESS_MCP_BRIDGE_NAME,
    HARNESS_MCP_CALL_TOOL,
    McpToolBridge,
    toMcpBridgeResult,
    type McpBridgeCall,
} from "@/harness/McpToolBridge.js";
import { DEFAULT_STOP_GRACE_MS, stopTurnGracefully } from "@/harness/ProcessTreeSupervisor.js";
import {
    RATE_LIMIT_RETRY_MS,
    extractHarnessErrorText,
    isRateLimitedError,
    waitForRetryOrSignal,
} from "@/harness/RateLimitRetryPolicy.js";
import type { AcpAgentLaunch } from "@/protocol/acp/AcpProvider.js";
import { codexUsageFromAppServerRateLimits } from "@/vendors/codex/codexUsageFromRateLimits.js";
import {
    CodexAppServerClient,
    CodexTurnError,
    type CodexServerRequestResult,
} from "@/vendors/codexAppServer/impl/CodexAppServerClient.js";
import {
    codexCommandApprovalParamsSchema,
    codexContextCompactedNotificationSchema,
    codexDeltaNotificationSchema,
    codexFileChangeApprovalParamsSchema,
    codexItemNotificationSchema,
    codexMcpElicitationParamsSchema,
    codexPermissionsApprovalParamsSchema,
    codexRateLimitsUpdatedSchema,
    codexThreadTokenUsageNotificationSchema,
    codexToolRequestUserInputParamsSchema,
    codexTurnCompletedNotificationSchema,
    codexTurnDiffUpdatedNotificationSchema,
    codexTurnPlanUpdatedNotificationSchema,
    codexTurnStartedNotificationSchema,
    type CodexSkillMetadata,
    type CodexThreadItem,
    type CodexToolRequestUserInputParams,
    type CodexTurn,
    type CodexUserInput,
} from "@/vendors/codexAppServer/impl/codexProtocolSchemas.js";
import { CodexResponseEvents } from "@/vendors/codexAppServer/impl/CodexResponseEvents.js";
import {
    codexDeltaInput,
    codexInputMessages,
    codexReplayInput,
    codexUnconsumedTrailingMessages,
    codexUserInputFromBlocks,
    codexUserInputFromMessages,
} from "@/vendors/codexAppServer/impl/codexTranscript.js";

/** Happy's four permission modes mapped onto Codex's sandbox and approval policy. */
export type CodexPermissionMode = "read_only" | "workspace_write" | "auto" | "full_access";

/** Per-turn runtime environment resolved from the caller's execution context. */
export interface CodexTurnEnvironment {
    readonly cwd: string;
    readonly permissionMode?: CodexPermissionMode;
    readonly callbacks?: HarnessCallbacks;
    /** Optional convenience fallback when `callbacks?.requestPermission` is omitted. */
    readonly askPermission?: HarnessCallbacks["requestPermission"];
}

/** Shared options for `CodexAppServerProvider` and `CodexAppServerSession`. */
export interface CodexAppServerProviderOptions {
    readonly launch: AcpAgentLaunch;
    readonly stateDirectory: string;
    readonly environment: (ctx: Context) => CodexTurnEnvironment;
    readonly onAccountUsage?: (usage: ProviderUsage) => void;
    readonly inferenceMaxRetries?: number;
    /** Optional backoff schedule override for transient rate-limit retries (defaults to `RATE_LIMIT_RETRY_MS`). */
    readonly rateLimitRetryDelaysMs?: readonly number[];
    /** Optional warm-stop grace timeout in milliseconds (defaults to `DEFAULT_STOP_GRACE_MS`). */
    readonly stopGraceMs?: number;
    /** Optional JSON-RPC request timeout in milliseconds. */
    readonly requestTimeoutMs?: number;
}

export interface CodexAppServerSessionOptions extends CodexAppServerProviderOptions {
    readonly instructions: string;
    readonly tools: readonly SessionTool[];
}

const CODEX_MODEL_PREFIX = "codex-cli/";
const ALLOWED_EFFORTS: ReadonlySet<string> = new Set([
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
]);
const MAX_ACTION_INPUT = 50_000;
const COMPACT_FALLBACK_SETTLE_MS = 50;
const ABORTED = Symbol("codex_aborted");
const STEERED = Symbol("codex_steered");

type TurnQueueItem =
    | { readonly kind: "text_delta"; readonly delta: string; readonly itemId?: string }
    | { readonly kind: "reasoning_delta"; readonly delta: string }
    | { readonly kind: "item_started"; readonly item: CodexThreadItem }
    | { readonly kind: "item_completed"; readonly item: CodexThreadItem }
    | { readonly kind: "bridge_call"; readonly call: McpBridgeCall }
    | { readonly kind: "turn_end"; readonly turn: CodexTurn }
    | { readonly kind: "turn_error"; readonly error: unknown };

class SingleConsumerQueue<T> {
    readonly #items: T[] = [];
    #waiter: ((item: T) => void) | undefined;

    push(item: T): void {
        const waiter = this.#waiter;
        if (waiter !== undefined) {
            this.#waiter = undefined;
            waiter(item);
            return;
        }
        this.#items.push(item);
    }

    next(): Promise<T> {
        const item = this.#items.shift();
        if (item !== undefined) return Promise.resolve(item);
        return new Promise((resolve) => {
            this.#waiter = resolve;
        });
    }
}

interface LiveTurn {
    readonly items: SingleConsumerQueue<TurnQueueItem>;
    readonly awaiting: Map<string, McpBridgeCall>;
    readonly deferred: SessionMessage[];
    turnId: string | undefined;
    completedTurnId: string | undefined;
    steering: boolean;
    stopped: boolean;
    cancelRequested: boolean;
    reading: Promise<TurnQueueItem> | undefined;
    sent: readonly CodexUserInput[] | undefined;
    sentRequest: SessionRunRequest;
    sentEnvironment: CodexTurnEnvironment;
    usage: SessionUsage | undefined;
    consumed: number;
    settled: Promise<void>;
    resolveSettled: () => void;
    rejectSettled: (error: unknown) => void;
    settledDone: boolean;
}

interface ActiveCompaction {
    readonly threadId: string;
    turnId: string | undefined;
    turnStarted: boolean;
    usage: SessionUsage | undefined;
    fallbackTimer: NodeJS.Timeout | undefined;
    resolve(result: CompactionOutcome): void;
}

type CompactionOutcome =
    | { readonly status: "completed"; readonly turnId?: string; readonly usage?: SessionUsage }
    | { readonly status: "cancelled" }
    | { readonly status: "failed"; readonly message: string };

/**
 * First-class Happy session driving `codex app-server` directly over JSON-RPC v2 without any
 * intermediate ACP translation layer.
 *
 * Exposes segregated capability ports (`steering`, `rewind`, `fork`, `compaction`, `commands`,
 * `checkpoints`), warm process supervision via `ProcessTreeSupervisor`, per-turn checkpoint
 * persistence via `ForeignSessionLedger`, bridged Happy tools via `McpToolBridge`, and bounded
 * transient rate-limit retries via `RateLimitRetryPolicy`.
 */
export class CodexAppServerSession extends BaseSession {
    readonly #options: CodexAppServerSessionOptions;
    readonly #bridgedTools: readonly SessionTool[];
    readonly #ledger: ForeignSessionLedger;
    readonly #closedCalls = new Set<string>();
    readonly #asks = new Set<AbortController>();
    readonly #commandListeners = new Set<(commands: readonly HarnessSlashCommand[]) => void>();
    readonly #ports: HarnessSessionPorts;
    readonly #destroyController = new AbortController();

    #client: CodexAppServerClient | undefined;
    #connecting: Promise<CodexAppServerClient> | undefined;
    #stopping: Promise<void> = Promise.resolve();
    #threadId: string | undefined;
    #cwd: string | undefined;
    #ledgerLoaded = false;
    #turn: LiveTurn | undefined;
    #compaction: ActiveCompaction | undefined;
    #environment: CodexTurnEnvironment | undefined;
    #bridge: McpToolBridge | undefined;
    #commands: readonly HarnessSlashCommand[] = [];
    #skillsGeneration = 0;
    #destroyed = false;

    constructor(id: string, options: CodexAppServerSessionOptions) {
        super(id);
        this.#options = options;
        this.#bridgedTools = options.tools.filter((tool) => tool.server === undefined);
        this.#ledger = new ForeignSessionLedger(options.stateDirectory, id);
        this.#ports = this.#createPorts();
    }

    override get ports(): HarnessSessionPorts {
        return this.#ports;
    }

    /** Current OS PID of the live `codex app-server` subprocess, if connected. */
    get processPid(): number | undefined {
        return this.#client?.pid;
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
        if (ctx.lifetime?.aborted) {
            return { status: "cancelled", context: options.context };
        }
        if (this.#destroyed) {
            return {
                status: "failed",
                kind: "inference_error",
                message: "The Codex session was closed.",
            };
        }
        if (this.#turn !== undefined) {
            return {
                status: "failed",
                kind: "inference_error",
                message: "Cannot compact while a Codex turn is in progress.",
            };
        }
        if (this.#compaction !== undefined) {
            return {
                status: "failed",
                kind: "inference_error",
                message: "A Codex compaction is already in progress.",
            };
        }

        await this.#stopping;
        await this.#ensureLedgerLoaded();
        const threadId = this.#threadId ?? this.#ledger.snapshot()?.activeSessionId;
        if (threadId === undefined) {
            return {
                status: "failed",
                kind: "inference_error",
                message: "No active Codex thread exists to compact.",
            };
        }

        const environment = this.#options.environment(ctx);
        this.#environment = environment;

        let client: CodexAppServerClient;
        try {
            client = await this.#connect(environment, ctx.lifetime);
            await this.#ensureThreadLoaded(client, threadId, environment);
        } catch (error) {
            if (ctx.lifetime?.aborted) {
                return { status: "cancelled", context: options.context };
            }
            return {
                status: "failed",
                kind: "inference_error",
                message: extractHarnessErrorText(error),
            };
        }

        let compaction: ActiveCompaction | undefined;
        let onAbort: (() => void) | undefined;
        try {
            const outcome = await new Promise<CompactionOutcome>((resolve) => {
                let settled = false;
                const finish = (result: CompactionOutcome): void => {
                    if (settled) return;
                    settled = true;
                    if (compaction?.fallbackTimer !== undefined) {
                        clearTimeout(compaction.fallbackTimer);
                        compaction.fallbackTimer = undefined;
                    }
                    if (this.#compaction === compaction) this.#compaction = undefined;
                    resolve(result);
                };

                compaction = {
                    threadId,
                    turnId: undefined,
                    turnStarted: false,
                    usage: undefined,
                    fallbackTimer: undefined,
                    resolve: finish,
                };
                this.#compaction = compaction;

                if (ctx.lifetime !== undefined) {
                    onAbort = () => {
                        const turnId = compaction?.turnId;
                        if (turnId !== undefined) {
                            void client.turnInterrupt({ threadId, turnId }).catch(() => undefined);
                        }
                        finish({ status: "cancelled" });
                    };
                    if (ctx.lifetime.aborted) {
                        onAbort();
                        return;
                    }
                    ctx.lifetime.addEventListener("abort", onAbort, { once: true });
                }

                void client.threadCompactStart({ threadId }).catch((error: unknown) => {
                    finish({ status: "failed", message: extractHarnessErrorText(error) });
                });
            });

            if (outcome.status === "cancelled") {
                return { status: "cancelled", context: options.context };
            }
            if (outcome.status === "failed") {
                return {
                    status: "failed",
                    kind: "inference_error",
                    message: outcome.message,
                };
            }

            const allMessages = options.context.messages;
            const inputs = codexInputMessages(allMessages);
            const latest = this.#ledger.latest();
            const preservedMessages =
                latest !== undefined &&
                latest.nativeSessionId === threadId &&
                latest.consumed <= inputs.length &&
                transcriptFingerprint(inputs.slice(0, latest.consumed)) === latest.fingerprint
                    ? codexUnconsumedTrailingMessages(allMessages, latest.consumed)
                    : [];

            const compactionMessage: SessionCompactionMessage = {
                role: "compaction",
                content: null,
                encryptedContent: null,
                vendor: {
                    codexThreadId: threadId,
                    ...(outcome.turnId === undefined ? {} : { turnId: outcome.turnId }),
                },
            };
            const nextContext: SessionContext = {
                instructions: options.context.instructions,
                messages: [compactionMessage, ...preservedMessages],
            };
            // Record ONLY the compaction checkpoint in the ledger so any preserved trailing
            // unconsumed messages are delivered as the delta on the immediately following `run()`.
            const compactedInputs = codexInputMessages([compactionMessage]);
            await this.#ledger.recordTurn({
                nativeSessionId: threadId,
                cwd: environment.cwd,
                consumed: compactedInputs.length,
                fingerprint: transcriptFingerprint(compactedInputs),
                ...(outcome.turnId === undefined
                    ? {}
                    : {
                          nativeUserMessageId: outcome.turnId,
                          nativeTurnEndId: outcome.turnId,
                      }),
            });

            return {
                status: "completed",
                compaction: compactionMessage,
                preservedMessages,
                usage: outcome.usage ?? EMPTY_SESSION_USAGE,
                context: nextContext,
            };
        } finally {
            if (onAbort !== undefined) ctx.lifetime?.removeEventListener("abort", onAbort);
            if (compaction?.fallbackTimer !== undefined) {
                clearTimeout(compaction.fallbackTimer);
            }
            if (this.#compaction === compaction) this.#compaction = undefined;
        }
    }

    override destroy(): void {
        this.#destroyed = true;
        this.#destroyController.abort();
        this.#abandonTurn(new Error("The Codex session was closed."));
        if (this.#compaction !== undefined) {
            this.#compaction.resolve({
                status: "failed",
                message: "The Codex session was closed.",
            });
            this.#compaction = undefined;
        }
        this.#commandListeners.clear();
        this.#closedCalls.clear();
        this.#bridge?.close();
        this.#bridge = undefined;
        const client = this.#client;
        this.#client = undefined;
        this.#connecting = undefined;
        this.#threadId = undefined;
        this.#cwd = undefined;
        if (client !== undefined) {
            client.terminate(client.processGroups());
        }
    }

    #createPorts(): HarnessSessionPorts {
        const steering: SteeringPort = {
            steer: async (input: readonly SessionInputBlock[]): Promise<boolean> => {
                const client = this.#client;
                const threadId = this.#threadId;
                const turn = this.#turn;
                if (client === undefined || threadId === undefined || turn?.turnId === undefined) {
                    return false;
                }
                const codexInput = codexUserInputFromBlocks(input);
                if (codexInput.length === 0) return false;
                try {
                    await client.turnSteer({
                        threadId,
                        input: codexInput,
                        expectedTurnId: turn.turnId,
                    });
                    return true;
                } catch {
                    return false;
                }
            },
        };

        const rewind: RewindPort = {
            supports: {
                conversation: true,
                files: false,
                fileCoverage: "none",
                dryRun: false,
            },
            rewind: async (
                ctx: Context,
                request: HarnessRewindRequest,
            ): Promise<HarnessRewindResult> => await this.#rewind(ctx, request),
        };

        const fork: ForkPort = {
            fork: async (ctx: Context, request?: HarnessForkRequest): Promise<HarnessForkResult> =>
                await this.#fork(ctx, request),
        };

        const compaction: CompactionPort = {
            mode: "native",
            compact: async (
                ctx: Context,
                options: SessionCompactionOptions,
            ): Promise<SessionCompaction> => await this.compact(ctx, options),
        };

        const commands: NativeCommandsPort = {
            list: (): readonly HarnessSlashCommand[] => this.#commands,
            refresh: async (ctx: Context): Promise<readonly HarnessSlashCommand[]> => {
                const environment = this.#options.environment(ctx);
                this.#environment = environment;
                const client = await this.#connect(environment, ctx.lifetime);
                return await this.#reloadSkills(client, environment.cwd, true);
            },
            subscribe: (
                listener: (commands: readonly HarnessSlashCommand[]) => void,
            ): (() => void) => {
                this.#commandListeners.add(listener);
                return () => {
                    this.#commandListeners.delete(listener);
                };
            },
        };

        const checkpoints: CheckpointPort = {
            latestCheckpoint: (): HarnessTurnCheckpointInfo | undefined =>
                this.#ledger.latestCheckpointInfo(),
            checkpoints: (): readonly HarnessTurnCheckpointInfo[] => this.#ledger.checkpointInfos(),
            bindExternalSession: async (
                sessionId: string,
                cwd: string,
                consumed: number,
                fingerprint: string,
                options?: HarnessExternalSessionBindOptions,
            ): Promise<void> => {
                await this.#ensureLedgerLoaded();
                const current = this.#ledger.snapshot();
                if (current !== undefined && current.activeSessionId !== sessionId) {
                    await this.#ledger.clear();
                }
                await this.#ledger.recordTurn({
                    nativeSessionId: sessionId,
                    cwd,
                    consumed,
                    fingerprint,
                    ...(options?.forkedFromSessionId === undefined
                        ? {}
                        : { forkedFromSessionId: options.forkedFromSessionId }),
                    ...(options?.nativeUserMessageId === undefined
                        ? {}
                        : { nativeUserMessageId: options.nativeUserMessageId }),
                    ...(options?.nativeTurnEndId === undefined
                        ? {}
                        : { nativeTurnEndId: options.nativeTurnEndId }),
                });
                if (this.#threadId !== sessionId) {
                    this.#threadId = undefined;
                    this.#cwd = undefined;
                }
            },
        };

        return { steering, rewind, fork, compaction, commands, checkpoints };
    }

    async *#stream(
        ctx: Context,
        signal: AbortSignal | undefined,
        request: SessionRunRequest,
    ): AsyncGenerator<SessionEvent> {
        if (signal?.aborted) {
            yield { type: "done", state: "cancelled" };
            return;
        }

        const environment = this.#options.environment(ctx);
        this.#environment = environment;
        yield { type: "block_start" };

        let client: CodexAppServerClient | undefined;
        let turn: LiveTurn;
        try {
            await this.#stopping;
            client = await this.#connect(environment, signal);
            await this.#ensureLedgerLoaded();
            const live = this.#turn;
            if (
                live !== undefined &&
                (live.awaiting.size > 0 || live.steering) &&
                this.#threadId !== undefined
            ) {
                turn = live;
                await this.#continueTurn(client, turn, request.context.messages);
            } else {
                this.#abandonTurn();
                const input = await this.#prepareThread(ctx, client, environment, request);
                const inputs = codexInputMessages(request.context.messages);
                turn = this.#startTurn(client, input, request, environment, inputs.length);
            }
        } catch (error) {
            yield { type: "block_stop" };
            if (signal?.aborted) {
                yield { type: "done", state: "cancelled" };
                return;
            }
            yield errorDone(error, client?.stderr() ?? "");
            return;
        }

        const events = new CodexResponseEvents(this.#closedCalls);
        const aborted = abortPromise(signal, ABORTED);
        const steered = abortPromise(request.steered, STEERED);
        const retryDelays = this.#options.rateLimitRetryDelaysMs ?? RATE_LIMIT_RETRY_MS;
        const maxRetries =
            this.#options.inferenceMaxRetries === undefined
                ? retryDelays.length
                : Math.min(retryDelays.length, Math.max(0, this.#options.inferenceMaxRetries));

        let finished = false;
        let retries = 0;
        let reported = false;

        try {
            for (;;) {
                turn.reading ??= turn.items.next();
                const item = await Promise.race([turn.reading, aborted.promise, steered.promise]);
                if (item !== ABORTED && item !== STEERED) turn.reading = undefined;

                if (item === STEERED) {
                    yield* events.close();
                    yield* events.settleAll();
                    turn.steering = true;
                    turn.consumed = codexInputMessages(request.context.messages).length;
                    finished = true;
                    const usage = this.#usage(turn.usage, events.outputCharacters);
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
                    await this.#stopTurn(client, turn, request.context.messages);
                    finished = true;
                    yield { type: "block_stop" };
                    yield { type: "done", state: "cancelled" };
                    return;
                }

                if (item.kind === "text_delta") {
                    reported = true;
                    yield* events.textDelta(item.delta, item.itemId);
                    continue;
                }
                if (item.kind === "reasoning_delta") {
                    reported = true;
                    yield* events.reasoningDelta(item.delta);
                    continue;
                }
                if (item.kind === "item_started") {
                    reported = true;
                    yield* events.itemStarted(item.item);
                    continue;
                }
                if (item.kind === "item_completed") {
                    reported = true;
                    yield* events.itemCompleted(item.item);
                    continue;
                }

                if (item.kind === "turn_end" && turn.deferred.length > 0) {
                    const nextMessages = turn.deferred.splice(0);
                    const nextInput = codexUserInputFromMessages(nextMessages);
                    if (nextInput.length > 0) {
                        this.#resetTurnSettlement(turn);
                        this.#sendTurn(client, turn, nextInput, request, environment);
                        continue;
                    }
                }

                yield* events.close();
                yield* events.settleAll();

                if (item.kind === "turn_error") {
                    const waitMs = retries < maxRetries ? retryDelays[retries] : undefined;
                    if (
                        waitMs !== undefined &&
                        turn.sent !== undefined &&
                        isRateLimitedError(item.error) &&
                        !reported &&
                        turn.awaiting.size === 0 &&
                        this.#client === client &&
                        this.#turn === turn
                    ) {
                        retries++;
                        yield {
                            type: "retrying",
                            attempt: retries,
                            reason: extractHarnessErrorText(item.error),
                        };
                        const retryAbort =
                            signal === undefined
                                ? this.#destroyController.signal
                                : AbortSignal.any([signal, this.#destroyController.signal]);
                        const outcome = await waitForRetryOrSignal(waitMs, {
                            abort: retryAbort,
                            steer: request.steered,
                        });
                        if (outcome === "elapsed") {
                            if (
                                !this.#destroyed &&
                                this.#client === client &&
                                this.#threadId !== undefined &&
                                this.#turn === turn
                            ) {
                                this.#resetTurnSettlement(turn);
                                this.#sendTurn(client, turn, turn.sent, request, environment);
                                continue;
                            }
                            if (this.#turn === turn) this.#turn = undefined;
                            this.#closedCalls.clear();
                            finished = true;
                            yield { type: "block_stop" };
                            yield errorDone(
                                this.#destroyed
                                    ? new Error("The Codex session was closed.")
                                    : item.error,
                                client.stderr(),
                            );
                            return;
                        }
                        if (this.#turn === turn) this.#turn = undefined;
                        this.#closedCalls.clear();
                        finished = true;
                        yield { type: "block_stop" };
                        if (outcome === "aborted") {
                            if (this.#destroyed && !signal?.aborted) {
                                yield errorDone(
                                    new Error("The Codex session was closed."),
                                    client.stderr(),
                                );
                            } else {
                                yield { type: "done", state: "cancelled" };
                            }
                            return;
                        }
                        yield { type: "done", state: "normal", tokens: { input: 0, output: 0 } };
                        return;
                    }
                    if (this.#turn === turn) this.#turn = undefined;
                    this.#closedCalls.clear();
                    finished = true;
                    yield { type: "block_stop" };
                    yield errorDone(item.error, client.stderr());
                    return;
                }

                if (item.kind === "bridge_call") {
                    const { call } = item;
                    turn.awaiting.set(call.callId, call);
                    turn.consumed = codexInputMessages(request.context.messages).length;
                    yield {
                        type: "toolcall_start",
                        callId: call.callId,
                        name: call.tool.name,
                        ...(call.tool.namespace === undefined
                            ? {}
                            : { namespace: call.tool.namespace }),
                    };
                    yield { type: "toolcall_end", callId: call.callId, arguments: call.arguments };
                    const usage = this.#usage(turn.usage, events.outputCharacters);
                    finished = true;
                    yield { type: "token_usage", usage };
                    yield { type: "block_stop" };
                    yield {
                        type: "done",
                        state: "tool_call",
                        tokens: { input: usage.input, output: usage.output },
                    };
                    return;
                }

                // `item.kind === "turn_end"`
                const completedTurn = item.turn;
                if (this.#turn === turn) this.#turn = undefined;
                this.#closedCalls.clear();
                if (this.#threadId !== undefined) {
                    await this.#recordTurnCheckpoint(
                        request.context.messages,
                        completedTurn.id,
                        true,
                    );
                }
                const usage = this.#usage(turn.usage, events.outputCharacters);
                const tokens = { input: usage.input, output: usage.output };
                finished = true;
                yield { type: "token_usage", usage };
                yield { type: "block_stop" };
                if (completedTurn.status === "interrupted") {
                    yield { type: "done", state: "cancelled" };
                } else {
                    yield { type: "done", state: "normal", tokens, endTurn: true };
                }
                return;
            }
        } finally {
            aborted.cleanup();
            steered.cleanup();
            if (!finished) {
                this.#stopping = this.#stopTurn(client, turn, request.context.messages);
            }
        }
    }

    async #continueTurn(
        client: CodexAppServerClient,
        turn: LiveTurn,
        messages: readonly SessionMessage[],
    ): Promise<void> {
        turn.steering = false;
        const allInputs = codexInputMessages(messages);
        const pendingMessages: SessionMessage[] = [];
        for (const message of allInputs.slice(turn.consumed)) {
            const call = message.role === "tool" ? turn.awaiting.get(message.callId) : undefined;
            if (call !== undefined && message.role === "tool") {
                turn.awaiting.delete(message.callId);
                call.resolve(toMcpBridgeResult(message));
            } else {
                pendingMessages.push(message);
            }
        }

        if (pendingMessages.length > 0) {
            const steerInput = codexUserInputFromMessages(pendingMessages);
            let taken = false;
            if (
                steerInput.length > 0 &&
                this.#threadId !== undefined &&
                turn.turnId !== undefined
            ) {
                try {
                    await client.turnSteer({
                        threadId: this.#threadId,
                        input: steerInput,
                        expectedTurnId: turn.turnId,
                    });
                    taken = true;
                } catch {
                    taken = false;
                }
            }
            if (!taken) {
                turn.deferred.push(...pendingMessages);
            }
        }

        for (const call of turn.awaiting.values()) {
            call.resolve({
                content: [{ type: "text", text: "No result was recorded for this call." }],
                isError: true,
            });
        }
        turn.awaiting.clear();
        turn.consumed = allInputs.length;
    }

    async #connect(
        environment: CodexTurnEnvironment,
        signal?: AbortSignal,
    ): Promise<CodexAppServerClient> {
        if (this.#destroyed) throw new Error("The Codex session was closed.");
        if (this.#client !== undefined) return this.#client;
        await this.#stopping;
        if (this.#client !== undefined) return this.#client;

        this.#connecting ??= (async () => {
            const client = new CodexAppServerClient({
                launch: this.#options.launch,
                cwd: environment.cwd,
                onNotification: (method, params) =>
                    this.#handleNotification(client, method, params),
                onServerRequest: (method, params) =>
                    this.#handleServerRequest(client, method, params),
                ...(this.#options.requestTimeoutMs === undefined
                    ? {}
                    : { requestTimeoutMs: this.#options.requestTimeoutMs }),
            });
            const connectSignal =
                signal === undefined
                    ? this.#destroyController.signal
                    : AbortSignal.any([signal, this.#destroyController.signal]);
            await client.initialize(connectSignal);
            return client;
        })().then(
            (client) => {
                this.#connecting = undefined;
                if (this.#destroyed) {
                    client.terminate(client.processGroups());
                    throw new Error("The Codex session was closed.");
                }
                this.#client = client;
                void client.exited.then((error) => {
                    if (this.#client !== client) return;
                    this.#client = undefined;
                    this.#threadId = undefined;
                    this.#cwd = undefined;
                    if (this.#turn !== undefined) {
                        this.#settleTurnError(this.#turn, error);
                        this.#turn.items.push({ kind: "turn_error", error });
                    }
                    if (this.#compaction !== undefined) {
                        this.#compaction.resolve({
                            status: "failed",
                            message: extractHarnessErrorText(error),
                        });
                    }
                });
                // Non-fatal background skill loading so native commands populate automatically.
                void this.#reloadSkills(client, environment.cwd, false).catch(() => undefined);
                return client;
            },
            (error: unknown) => {
                this.#connecting = undefined;
                throw error;
            },
        );

        return await this.#connecting;
    }

    async #ensureLedgerLoaded(): Promise<void> {
        if (this.#ledgerLoaded) return;
        await this.#ledger.load();
        this.#ledgerLoaded = true;
    }

    async #prepareThread(
        ctx: Context,
        client: CodexAppServerClient,
        environment: CodexTurnEnvironment,
        request: SessionRunRequest,
    ): Promise<CodexUserInput[]> {
        const messages = request.context.messages;
        const inputs = codexInputMessages(messages);
        const snapshot = this.#ledger.snapshot();
        const latest = this.#ledger.latest();

        // Continuing an existing thread at an active checkpoint.
        const continues =
            latest !== undefined &&
            latest.cwd === environment.cwd &&
            latest.consumed <= inputs.length &&
            transcriptFingerprint(inputs.slice(0, latest.consumed)) === latest.fingerprint;
        if (continues) {
            const delta = codexDeltaInput(messages, latest.consumed);
            if (this.#threadId === latest.nativeSessionId && this.#cwd === environment.cwd) {
                return delta;
            }
            if (await this.#tryResumeThread(client, latest.nativeSessionId, environment)) {
                return delta;
            }
        }

        // Continuing a thread that was rewound before turn 0 (empty history on the same thread).
        if (
            latest === undefined &&
            snapshot !== undefined &&
            snapshot.activeIndex === -1 &&
            snapshot.cwd === environment.cwd
        ) {
            if (
                (this.#threadId === snapshot.activeSessionId && this.#cwd === environment.cwd) ||
                (await this.#tryResumeThread(client, snapshot.activeSessionId, environment))
            ) {
                return codexReplayInput(request.context.instructions, messages);
            }
        }

        // Start a fresh Codex thread and replay Happy instructions + history.
        const config = await this.#mcpConfig();
        const started = await client.threadStart({
            cwd: environment.cwd,
            approvalPolicy: "never",
            ...(Object.keys(config).length === 0 ? {} : { config }),
        });
        this.#threadId = started.thread.id;
        this.#cwd = environment.cwd;
        await this.#ledger.clear(ctx);
        return codexReplayInput(request.context.instructions, messages);
    }

    async #tryResumeThread(
        client: CodexAppServerClient,
        threadId: string,
        environment: CodexTurnEnvironment,
    ): Promise<boolean> {
        try {
            const config = await this.#mcpConfig();
            const resumed = await client.threadResume({
                threadId,
                cwd: environment.cwd,
                approvalPolicy: "never",
                ...(Object.keys(config).length === 0 ? {} : { config }),
                excludeTurns: true,
            });
            this.#threadId = resumed.thread.id;
            this.#cwd = environment.cwd;
            return true;
        } catch {
            return false;
        }
    }

    async #ensureThreadLoaded(
        client: CodexAppServerClient,
        threadId: string,
        environment: CodexTurnEnvironment,
    ): Promise<void> {
        if (this.#threadId === threadId && this.#cwd === environment.cwd) return;
        const config = await this.#mcpConfig();
        const resumed = await client.threadResume({
            threadId,
            cwd: environment.cwd,
            approvalPolicy: "never",
            ...(Object.keys(config).length === 0 ? {} : { config }),
            excludeTurns: true,
        });
        this.#threadId = resumed.thread.id;
        this.#cwd = environment.cwd;
    }

    async #mcpConfig(): Promise<Record<string, unknown>> {
        const bridge = await this.#ensureBridge();
        if (bridge === undefined) return {};
        const approvedTools = this.#bridgedTools
            .filter((tool) => tool.autoReview === "never")
            .map((tool) => McpToolBridge.toolName(tool));
        return {
            mcp_servers: {
                [bridge.serverName]: {
                    url: bridge.url,
                    http_headers: { ...bridge.headers },
                    default_tools_approval_mode: "auto",
                    ...(approvedTools.length > 0
                        ? {
                              tools: Object.fromEntries(
                                  approvedTools.map((name) => [name, { approval_mode: "approve" }]),
                              ),
                          }
                        : {}),
                },
            },
        };
    }

    async #ensureBridge(): Promise<McpToolBridge | undefined> {
        if (this.#bridgedTools.length === 0) return undefined;
        if (this.#destroyed) throw new Error("The Codex session was closed.");
        if (this.#bridge !== undefined) return this.#bridge;
        const started = await McpToolBridge.start({
            tools: this.#bridgedTools,
            onCall: (call) => {
                const turn = this.#turn;
                if (this.#destroyed || turn === undefined || turn.stopped) {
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
            started.close();
            throw new Error("The Codex session was closed.");
        }
        if (this.#bridge !== undefined) {
            started.close();
            return this.#bridge;
        }
        this.#bridge = started;
        return this.#bridge;
    }

    #startTurn(
        client: CodexAppServerClient,
        input: readonly CodexUserInput[],
        request: SessionRunRequest,
        environment: CodexTurnEnvironment,
        consumed: number,
    ): LiveTurn {
        let resolveSettled!: () => void;
        let rejectSettled!: (error: unknown) => void;
        const settled = new Promise<void>((resolve, reject) => {
            resolveSettled = resolve;
            rejectSettled = reject;
        });
        settled.catch(() => undefined);

        const turn: LiveTurn = {
            items: new SingleConsumerQueue(),
            awaiting: new Map(),
            deferred: [],
            turnId: undefined,
            completedTurnId: undefined,
            steering: false,
            stopped: false,
            cancelRequested: false,
            reading: undefined,
            sent: input,
            sentRequest: request,
            sentEnvironment: environment,
            usage: undefined,
            consumed,
            settled,
            resolveSettled,
            rejectSettled,
            settledDone: false,
        };
        this.#turn = turn;
        this.#sendTurn(client, turn, input, request, environment);
        return turn;
    }

    #resetTurnSettlement(turn: LiveTurn): void {
        let resolveSettled!: () => void;
        let rejectSettled!: (error: unknown) => void;
        const settled = new Promise<void>((resolve, reject) => {
            resolveSettled = resolve;
            rejectSettled = reject;
        });
        settled.catch(() => undefined);
        turn.turnId = undefined;
        turn.completedTurnId = undefined;
        turn.settled = settled;
        turn.resolveSettled = resolveSettled;
        turn.rejectSettled = rejectSettled;
        turn.settledDone = false;
    }

    #settleTurnOk(turn: LiveTurn): void {
        if (turn.settledDone) return;
        turn.settledDone = true;
        turn.resolveSettled();
    }

    #settleTurnError(turn: LiveTurn, error: unknown): void {
        if (turn.settledDone) return;
        turn.settledDone = true;
        turn.rejectSettled(error);
    }

    #sendTurn(
        client: CodexAppServerClient,
        turn: LiveTurn,
        input: readonly CodexUserInput[],
        request: SessionRunRequest,
        environment: CodexTurnEnvironment,
    ): void {
        const threadId = this.#threadId!;
        turn.sent = input;
        const model = normalizeCodexModel(request.model);
        const effort = normalizeCodexEffort(request.effort);
        const policy = codexTurnPolicy(environment.permissionMode, environment.cwd);

        void client
            .turnStart({
                threadId,
                input,
                ...(model === undefined ? {} : { model }),
                ...(effort === undefined ? {} : { effort }),
                ...(request.serviceTier === undefined ? {} : { serviceTier: request.serviceTier }),
                ...(request.structuredOutput === undefined
                    ? {}
                    : { outputSchema: request.structuredOutput.schema }),
                ...policy,
            })
            .then(
                (started) => {
                    turn.turnId = started.turn.id;
                    if (turn.cancelRequested) {
                        void client
                            .turnInterrupt({ threadId, turnId: started.turn.id })
                            .catch(() => undefined);
                    }
                },
                (error: unknown) => {
                    if (this.#turn === turn) this.#withdrawAsks();
                    this.#settleTurnError(turn, error);
                    turn.items.push({ kind: "turn_error", error });
                },
            );
    }

    async #stopTurn(
        client: CodexAppServerClient,
        turn: LiveTurn,
        messages: readonly SessionMessage[],
    ): Promise<void> {
        if (turn.stopped) return;
        turn.stopped = true;
        turn.cancelRequested = true;
        this.#withdrawAsks();
        for (const call of turn.awaiting.values()) {
            call.resolve({
                content: [{ type: "text", text: "The Happy turn was cancelled." }],
                isError: true,
            });
        }
        turn.awaiting.clear();

        const threadId = this.#threadId;
        const outcome = await stopTurnGracefully({
            cancel: () => {
                if (threadId !== undefined && turn.turnId !== undefined) {
                    return client.turnInterrupt({ threadId, turnId: turn.turnId });
                }
                return undefined;
            },
            waitPrompt: turn.settled,
            getRootPid: () => client.pid,
            getProcessGroups: () => client.processGroups(),
            terminate: (groups) => client.terminate(groups),
            waitExit: client.exited,
            graceMs: this.#options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS,
        });

        if (this.#turn === turn) this.#turn = undefined;
        this.#closedCalls.clear();

        if (outcome === "kept_warm") {
            if (threadId !== undefined) {
                const turnId = turn.completedTurnId ?? turn.turnId;
                await this.#recordTurnCheckpoint(messages, turnId, true).catch(() => undefined);
            }
            return;
        }

        if (this.#client === client) {
            this.#client = undefined;
            this.#threadId = undefined;
            this.#cwd = undefined;
        }
    }

    #abandonTurn(reason?: Error): void {
        this.#withdrawAsks();
        this.#closedCalls.clear();
        const turn = this.#turn;
        this.#turn = undefined;
        if (turn === undefined) return;
        turn.stopped = true;
        for (const call of turn.awaiting.values()) {
            call.resolve({
                content: [{ type: "text", text: "The Happy turn was cancelled." }],
                isError: true,
            });
        }
        turn.awaiting.clear();
        const error = reason ?? new Error("The Codex turn was abandoned.");
        this.#settleTurnError(turn, error);
        turn.items.push({ kind: "turn_error", error });
    }

    #withdrawAsks(): void {
        for (const controller of this.#asks) controller.abort();
        this.#asks.clear();
    }

    async #recordTurnCheckpoint(
        messages: readonly SessionMessage[],
        turnId: string | undefined,
        persist: boolean,
    ): Promise<void> {
        if (this.#threadId === undefined || this.#cwd === undefined) return;
        const inputs = codexInputMessages(messages);
        await this.#ledger.recordTurn(
            {
                nativeSessionId: this.#threadId,
                cwd: this.#cwd,
                consumed: inputs.length,
                fingerprint: transcriptFingerprint(inputs),
                ...(turnId === undefined
                    ? {}
                    : { nativeUserMessageId: turnId, nativeTurnEndId: turnId }),
            },
            { persist },
        );
    }

    async #rewind(ctx: Context, request: HarnessRewindRequest): Promise<HarnessRewindResult> {
        if (request.scope === "files") {
            return {
                ok: false,
                canRewind: false,
                error: "Codex app-server does not support native file rewind.",
                fileCoverage: "none",
                conversationRewound: false,
                filesRewound: false,
            };
        }
        if (request.dryRun === true) {
            return {
                ok: false,
                canRewind: false,
                error: "Codex app-server does not support dry-run rewind.",
                fileCoverage: "none",
                conversationRewound: false,
                filesRewound: false,
            };
        }
        if (this.#turn !== undefined || this.#compaction !== undefined) {
            return {
                ok: false,
                canRewind: false,
                error: "Cannot rewind while a Codex operation is in progress.",
                fileCoverage: "none",
                conversationRewound: false,
                filesRewound: false,
            };
        }

        await this.#stopping;
        await this.#ensureLedgerLoaded();

        const snapshot = this.#ledger.snapshot();
        const threadId = this.#threadId ?? snapshot?.activeSessionId;
        if (threadId === undefined) {
            return {
                ok: false,
                canRewind: false,
                error: "No active Codex thread exists to rewind.",
                fileCoverage: "none",
                conversationRewound: false,
                filesRewound: false,
            };
        }

        const activeCheckpoints = this.#ledger.checkpoints();
        let beforeTurnId = request.firstDroppedTurnId ?? request.firstDroppedUserMessageId;
        let targetIndex: number | undefined;

        const keptId =
            request.nativeTurnEndId ?? request.nativeUserMessageId ?? request.checkpointId;

        if (beforeTurnId !== undefined) {
            const droppedMatch = this.#ledger.findByNativeId(beforeTurnId);
            if (droppedMatch !== undefined) {
                targetIndex = droppedMatch.index - 1;
            } else if (keptId !== undefined) {
                const keptMatch = this.#ledger.findByNativeId(keptId);
                if (keptMatch !== undefined) targetIndex = keptMatch.index;
            }
        } else if (keptId !== undefined) {
            const keptMatch = this.#ledger.findByNativeId(keptId);
            if (keptMatch === undefined) {
                return {
                    ok: false,
                    canRewind: false,
                    error: `Target checkpoint "${keptId}" was not found in the Codex session ledger.`,
                    fileCoverage: "none",
                    conversationRewound: false,
                    filesRewound: false,
                };
            }
            if (keptMatch.index === activeCheckpoints.length - 1) {
                return {
                    ok: true,
                    canRewind: true,
                    fileCoverage: "none",
                    conversationRewound: true,
                    filesRewound: false,
                };
            }
            const nextCheckpoint = activeCheckpoints[keptMatch.index + 1];
            beforeTurnId = nextCheckpoint?.nativeTurnEndId ?? nextCheckpoint?.nativeUserMessageId;
            targetIndex = keptMatch.index;
        }

        if (beforeTurnId === undefined) {
            return {
                ok: false,
                canRewind: false,
                error: "Rewind requires a target checkpoint or firstDroppedTurnId identifying the Codex turn to revert before.",
                fileCoverage: "none",
                conversationRewound: false,
                filesRewound: false,
            };
        }

        const environment = this.#options.environment(ctx);
        this.#environment = environment;
        try {
            const client = await this.#connect(environment, ctx.lifetime);
            await this.#ensureThreadLoaded(client, threadId, environment);
            await client.threadRevert({ threadId, beforeTurnId });
            if (targetIndex !== undefined && this.#ledger.snapshot() !== undefined) {
                await this.#ledger.rewindToIndex(targetIndex);
            }
            return {
                ok: true,
                canRewind: true,
                fileCoverage: "none",
                conversationRewound: true,
                filesRewound: false,
            };
        } catch (error) {
            return {
                ok: false,
                canRewind: false,
                error: extractHarnessErrorText(error),
                fileCoverage: "none",
                conversationRewound: false,
                filesRewound: false,
            };
        }
    }

    async #fork(ctx: Context, request?: HarnessForkRequest): Promise<HarnessForkResult> {
        if (this.#turn !== undefined || this.#compaction !== undefined) {
            throw new Error("Cannot fork while a Codex operation is in progress.");
        }
        await this.#stopping;
        await this.#ensureLedgerLoaded();

        const threadId = this.#threadId ?? this.#ledger.snapshot()?.activeSessionId;
        if (threadId === undefined) {
            throw new Error("No active Codex thread exists to fork.");
        }

        const requestedTurn =
            request?.nativeLastTurnId ?? request?.nativeUpToMessageId ?? request?.upToCheckpointId;
        let lastTurnId: string | undefined;
        if (requestedTurn !== undefined) {
            const match = this.#ledger.findByNativeId(requestedTurn);
            lastTurnId =
                match?.checkpoint.nativeTurnEndId ??
                match?.checkpoint.nativeUserMessageId ??
                requestedTurn;
        }

        const environment = this.#options.environment(ctx);
        this.#environment = environment;
        const client = await this.#connect(environment, ctx.lifetime);
        const forked = await client.threadFork({
            threadId,
            ...(lastTurnId === undefined ? {} : { lastTurnId }),
            excludeTurns: true,
            ...(request?.cwd === undefined ? {} : { cwd: request.cwd }),
        });
        return {
            nativeSessionId: forked.thread.id,
            inheritsFileHistory: false,
        };
    }

    async #reloadSkills(
        client: CodexAppServerClient,
        cwd: string | undefined,
        forceReload: boolean,
    ): Promise<readonly HarnessSlashCommand[]> {
        const generation = ++this.#skillsGeneration;
        const response = await client.skillsList({
            ...(cwd === undefined ? {} : { cwds: [cwd] }),
            ...(forceReload ? { forceReload: true } : {}),
        });
        if (generation !== this.#skillsGeneration || this.#destroyed) {
            return this.#commands;
        }
        const next = skillsToSlashCommands(response.data.flatMap((entry) => entry.skills));
        if (!slashCommandsEqual(this.#commands, next)) {
            this.#commands = next;
            for (const listener of this.#commandListeners) {
                try {
                    listener(next);
                } catch {
                    // Subscriber errors must not disrupt session notifications.
                }
            }
            try {
                this.#environment?.callbacks?.onCommandsChanged?.(next);
            } catch {
                // Host callback errors must not disrupt session notifications.
            }
        }
        return this.#commands;
    }

    async #handleNotification(
        client: CodexAppServerClient,
        method: string,
        params: unknown,
    ): Promise<void> {
        if (method === "account/rateLimits/updated") {
            if (!Value.Check(codexRateLimitsUpdatedSchema, params)) return;
            const usage = codexUsageFromAppServerRateLimits(params.rateLimits, {
                capturedAt: Date.now(),
                providerId: "codex",
            });
            if (usage !== null) {
                try {
                    this.#options.onAccountUsage?.(usage);
                } catch {
                    // Listener errors never fail the turn.
                }
            }
            return;
        }

        if (method === "skills/changed") {
            const cwd = this.#cwd ?? this.#environment?.cwd;
            void this.#reloadSkills(client, cwd, true).catch(() => undefined);
            return;
        }

        if (method === "turn/started" && Value.Check(codexTurnStartedNotificationSchema, params)) {
            if (this.#compaction !== undefined && params.threadId === this.#compaction.threadId) {
                this.#compaction.turnStarted = true;
                this.#compaction.turnId = params.turn.id;
            }
            return;
        }

        if (
            method === "thread/compacted" &&
            Value.Check(codexContextCompactedNotificationSchema, params)
        ) {
            this.#handleCompactionMarker(params.threadId, params.turnId);
            return;
        }

        if (
            method === "turn/completed" &&
            Value.Check(codexTurnCompletedNotificationSchema, params)
        ) {
            if (this.#compaction !== undefined && params.threadId === this.#compaction.threadId) {
                const compaction = this.#compaction;
                const turn = params.turn;
                if (turn.status === "failed") {
                    compaction.resolve({
                        status: "failed",
                        message: extractHarnessErrorText(new CodexTurnError(turn.error)),
                    });
                } else if (turn.status === "interrupted") {
                    compaction.resolve({ status: "cancelled" });
                } else {
                    compaction.resolve({
                        status: "completed",
                        turnId: turn.id,
                        ...(compaction.usage === undefined ? {} : { usage: compaction.usage }),
                    });
                }
                return;
            }

            if (params.threadId !== this.#threadId) return;
            const turn = this.#turn;
            if (
                turn === undefined ||
                (turn.turnId !== undefined && turn.turnId !== params.turn.id)
            ) {
                return;
            }
            turn.completedTurnId = params.turn.id;
            this.#withdrawAsks();
            if (params.turn.status === "failed") {
                const error = new CodexTurnError(params.turn.error);
                this.#settleTurnError(turn, error);
                turn.items.push({ kind: "turn_error", error });
                return;
            }
            this.#settleTurnOk(turn);
            turn.items.push({ kind: "turn_end", turn: params.turn });
            return;
        }

        if (
            method === "thread/tokenUsage/updated" &&
            Value.Check(codexThreadTokenUsageNotificationSchema, params)
        ) {
            const last = params.tokenUsage.last;
            const usage: SessionUsage = {
                input: last.inputTokens,
                output: last.outputTokens,
                cacheRead: last.cachedInputTokens,
                cacheWrite: last.cacheWriteInputTokens ?? 0,
                totalTokens: last.totalTokens,
            };
            if (this.#compaction !== undefined && params.threadId === this.#compaction.threadId) {
                this.#compaction.usage = usage;
                return;
            }
            if (params.threadId === this.#threadId && this.#turn !== undefined) {
                this.#turn.usage = usage;
            }
            return;
        }

        if (
            method === "turn/plan/updated" &&
            Value.Check(codexTurnPlanUpdatedNotificationSchema, params)
        ) {
            if (params.threadId !== this.#threadId) return;
            try {
                this.#environment?.callbacks?.reportPlan?.({
                    turnId: params.turnId,
                    ...(params.explanation == null ? {} : { explanation: params.explanation }),
                    entries: params.plan.map((step) => ({
                        content: step.step,
                        status: step.status === "inProgress" ? "in_progress" : step.status,
                    })),
                });
            } catch {
                // Outbound callback failures never disrupt the stream.
            }
            return;
        }

        if (
            method === "turn/diff/updated" &&
            Value.Check(codexTurnDiffUpdatedNotificationSchema, params)
        ) {
            if (params.threadId !== this.#threadId) return;
            try {
                this.#environment?.callbacks?.onDiffUpdated?.({
                    turnId: params.turnId,
                    diff: params.diff,
                });
            } catch {
                // Outbound callback failures never disrupt the stream.
            }
            return;
        }

        if (
            method === "item/agentMessage/delta" &&
            Value.Check(codexDeltaNotificationSchema, params)
        ) {
            if (params.threadId !== this.#threadId || this.#turn === undefined) return;
            this.#turn.items.push({
                kind: "text_delta",
                delta: params.delta,
                ...(params.itemId === undefined ? {} : { itemId: params.itemId }),
            });
            return;
        }

        if (
            (method === "item/reasoning/summaryTextDelta" ||
                method === "item/reasoning/textDelta") &&
            Value.Check(codexDeltaNotificationSchema, params)
        ) {
            if (params.threadId !== this.#threadId || this.#turn === undefined) return;
            this.#turn.items.push({ kind: "reasoning_delta", delta: params.delta });
            return;
        }

        if (method === "item/started" && Value.Check(codexItemNotificationSchema, params)) {
            if (params.threadId !== this.#threadId || this.#turn === undefined) return;
            this.#turn.items.push({ kind: "item_started", item: params.item });
            return;
        }

        if (method === "item/completed" && Value.Check(codexItemNotificationSchema, params)) {
            if (params.item.type === "contextCompaction") {
                this.#handleCompactionMarker(params.threadId, params.turnId);
                return;
            }
            if (params.threadId !== this.#threadId || this.#turn === undefined) return;
            this.#turn.items.push({ kind: "item_completed", item: params.item });
        }
    }

    #handleCompactionMarker(threadId: string, turnId: string | undefined): void {
        const compaction = this.#compaction;
        if (compaction === undefined || compaction.threadId !== threadId) return;
        if (turnId !== undefined && compaction.turnId === undefined) {
            compaction.turnId = turnId;
        }
        // If `turn/started` was observed, wait for `turn/completed` so the turn finishes cleanly.
        if (compaction.turnStarted) return;
        if (compaction.fallbackTimer !== undefined) return;
        compaction.fallbackTimer = setTimeout(() => {
            compaction.resolve({
                status: "completed",
                ...(compaction.turnId === undefined ? {} : { turnId: compaction.turnId }),
                ...(compaction.usage === undefined ? {} : { usage: compaction.usage }),
            });
        }, COMPACT_FALLBACK_SETTLE_MS);
        compaction.fallbackTimer.unref();
    }

    async #handleServerRequest(
        client: CodexAppServerClient,
        method: string,
        params: unknown,
    ): Promise<CodexServerRequestResult> {
        if (method === "item/tool/requestUserInput") {
            if (!Value.Check(codexToolRequestUserInputParamsSchema, params)) {
                return { ok: false, code: -32602, message: "Invalid requestUserInput params." };
            }
            if (!this.#ownsThread(client, params.threadId)) {
                return { ok: true, result: { answers: {} } };
            }
            return { ok: true, result: await this.#answerUserInput(params) };
        }

        if (method === "item/commandExecution/requestApproval") {
            if (!Value.Check(codexCommandApprovalParamsSchema, params)) {
                return { ok: false, code: -32602, message: "Invalid command approval params." };
            }
            if (!this.#ownsThread(client, params.threadId)) {
                return { ok: true, result: { decision: "cancel" } };
            }
            const allowForSession = Array.isArray(params.availableDecisions)
                ? params.availableDecisions.includes("acceptForSession")
                : params.networkApprovalContext == null;
            const answer = await this.#decidePermission(
                joinNonEmpty([params.command, params.reason]) || "Run a command",
                allowForSession,
            );
            return {
                ok: true,
                result: {
                    decision:
                        answer === "allow_once"
                            ? "accept"
                            : answer === "allow_for_session"
                              ? allowForSession
                                  ? "acceptForSession"
                                  : "accept"
                              : answer === "cancelled"
                                ? "cancel"
                                : "decline",
                },
            };
        }

        if (method === "item/fileChange/requestApproval") {
            if (!Value.Check(codexFileChangeApprovalParamsSchema, params)) {
                return { ok: false, code: -32602, message: "Invalid file change approval params." };
            }
            if (!this.#ownsThread(client, params.threadId)) {
                return { ok: true, result: { decision: "cancel" } };
            }
            const action = joinNonEmpty([
                "Change files",
                params.reason,
                params.grantRoot ? `Grant root: ${params.grantRoot}` : undefined,
            ]);
            const answer = await this.#decidePermission(action, true);
            return {
                ok: true,
                result: {
                    decision:
                        answer === "allow_once"
                            ? "accept"
                            : answer === "allow_for_session"
                              ? "acceptForSession"
                              : answer === "cancelled"
                                ? "cancel"
                                : "decline",
                },
            };
        }

        if (method === "item/permissions/requestApproval") {
            if (!Value.Check(codexPermissionsApprovalParamsSchema, params)) {
                return { ok: false, code: -32602, message: "Invalid permissions approval params." };
            }
            if (!this.#ownsThread(client, params.threadId)) {
                return { ok: true, result: { permissions: {} } };
            }
            const action = joinNonEmpty([
                "Grant more access",
                params.reason,
                truncateActionInput(params.permissions),
            ]);
            const answer = await this.#decidePermission(action, true);
            if (answer === "allow_once") {
                return { ok: true, result: { permissions: params.permissions, scope: "turn" } };
            }
            if (answer === "allow_for_session") {
                return { ok: true, result: { permissions: params.permissions, scope: "session" } };
            }
            return { ok: true, result: { permissions: {} } };
        }

        if (method === "mcpServer/elicitation/request") {
            if (!Value.Check(codexMcpElicitationParamsSchema, params)) {
                return { ok: false, code: -32602, message: "Invalid MCP elicitation params." };
            }
            if (!this.#ownsThread(client, params.threadId)) {
                return { ok: true, result: { action: "cancel" } };
            }
            if (params._meta?.codex_approval_kind === "mcp_tool_call") {
                const toolName = /run tool "([^"]+)"/u.exec(params.message ?? "")?.[1];
                if (this.#isBridgedHappyTool(params.serverName, toolName)) {
                    // Happy's own agent loop enforces permissions, sandbox, and review when the
                    // bridged tool executes via McpToolBridge.
                    return { ok: true, result: { action: "accept", content: {} } };
                }
            }
            const action = joinNonEmpty([
                params.message ?? `Call MCP server "${params.serverName}"`,
                truncateActionInput(params._meta?.tool_params),
            ]);
            const answer = await this.#decidePermission(action, false);
            if (answer === "allow_once" || answer === "allow_for_session") {
                return { ok: true, result: { action: "accept", content: {} } };
            }
            return {
                ok: true,
                result: { action: answer === "cancelled" ? "cancel" : "decline" },
            };
        }

        return { ok: false, code: -32601, message: `Happy does not handle ${method}.` };
    }

    #ownsThread(client: CodexAppServerClient, threadId: string): boolean {
        if (this.#threadId === undefined) return false;
        const known = new Set([this.#threadId]);
        const running = this.#turn !== undefined ? [this.#threadId] : [];
        return client.resolveOwnerThread(threadId, known, running) === this.#threadId;
    }

    #isBridgedHappyTool(serverName: string, toolName: string | undefined): boolean {
        if (serverName !== HARNESS_MCP_BRIDGE_NAME || toolName === undefined) return false;
        if (toolName === HARNESS_MCP_CALL_TOOL) return true;
        return this.#bridgedTools.some((tool) => McpToolBridge.toolName(tool) === toolName);
    }

    async #decidePermission(
        action: string,
        allowForSession: boolean,
    ): Promise<"allow_once" | "allow_for_session" | "deny" | "cancelled"> {
        const environment = this.#environment;
        const mode = environment?.permissionMode;
        if (mode === "read_only") return "deny";
        if (mode === "full_access") return "allow_once";

        const ask = environment?.callbacks?.requestPermission ?? environment?.askPermission;
        if (ask === undefined) return "deny";
        if (this.#turn === undefined) return "cancelled";

        const withdrawn = new AbortController();
        this.#asks.add(withdrawn);
        try {
            const answer: HarnessPermissionAnswer = await ask(
                { action: truncateActionText(action), allowForSession },
                withdrawn.signal,
            );
            if (withdrawn.signal.aborted) return "cancelled";
            return typeof answer === "string" ? answer : answer.answer;
        } catch {
            return withdrawn.signal.aborted ? "cancelled" : "deny";
        } finally {
            this.#asks.delete(withdrawn);
        }
    }

    async #answerUserInput(
        params: CodexToolRequestUserInputParams,
    ): Promise<{ readonly answers: Record<string, { readonly answers: string[] }> }> {
        const ask = this.#environment?.callbacks?.requestUserInput;
        if (ask === undefined || this.#turn === undefined) {
            return { answers: {} };
        }
        const request: HarnessUserInputRequest = {
            requestId: params.itemId,
            questions: params.questions.map((question) => ({
                id: question.id,
                header: question.header,
                question: question.question,
                ...(question.options == null
                    ? {}
                    : {
                          options: question.options.map((option) => ({
                              label: option.label,
                              ...(option.description === undefined
                                  ? {}
                                  : { description: option.description }),
                          })),
                      }),
                ...(question.isOther === undefined ? {} : { isOther: question.isOther }),
                ...(question.isSecret === undefined ? {} : { isSecret: question.isSecret }),
            })),
        };

        const withdrawn = new AbortController();
        this.#asks.add(withdrawn);
        try {
            const response = await ask(request, withdrawn.signal);
            if (withdrawn.signal.aborted || response.cancelled) {
                return { answers: {} };
            }
            const answers: Record<string, { readonly answers: string[] }> = {};
            for (const [questionId, values] of Object.entries(response.answers)) {
                answers[questionId] = { answers: [...values] };
            }
            return { answers };
        } catch {
            return { answers: {} };
        } finally {
            this.#asks.delete(withdrawn);
        }
    }

    #usage(reported: SessionUsage | undefined, outputCharacters: number): SessionUsage {
        if (reported !== undefined) return reported;
        const output = Math.ceil(outputCharacters / 4);
        return {
            input: 0,
            output,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: output,
        };
    }
}

function normalizeCodexModel(model: string | undefined): string | undefined {
    if (model === undefined || model.length === 0) return undefined;
    return model.startsWith(CODEX_MODEL_PREFIX) ? model.slice(CODEX_MODEL_PREFIX.length) : model;
}

function normalizeCodexEffort(effort: string | undefined): string | undefined {
    if (effort === undefined || !ALLOWED_EFFORTS.has(effort)) return undefined;
    return effort;
}

function codexTurnPolicy(
    mode: CodexPermissionMode | undefined,
    cwd: string,
): Record<string, unknown> {
    if (mode === "full_access") {
        return { approvalPolicy: "never", sandboxPolicy: { type: "dangerFullAccess" } };
    }
    if (mode === "read_only") {
        return {
            approvalPolicy: "never",
            sandboxPolicy: { type: "readOnly", networkAccess: false },
        };
    }
    return {
        approvalPolicy: "on-request",
        approvalsReviewer: mode === "auto" ? "auto_review" : "user",
        sandboxPolicy: {
            type: "workspaceWrite",
            writableRoots: [cwd],
            networkAccess: false,
            excludeTmpdirEnvVar: false,
            excludeSlashTmp: false,
        },
    };
}

function skillsToSlashCommands(skills: readonly CodexSkillMetadata[]): HarnessSlashCommand[] {
    const seen = new Set<string>();
    const commands: HarnessSlashCommand[] = [];
    for (const skill of skills) {
        if (!skill.enabled || skill.name.length === 0 || seen.has(skill.name)) continue;
        seen.add(skill.name);
        const description =
            nonEmpty(skill.interface?.shortDescription) ??
            nonEmpty(skill.shortDescription) ??
            skill.description;
        commands.push({
            name: skill.name,
            description,
            hasArguments: true,
            source: "harness",
        });
    }
    return commands;
}

function slashCommandsEqual(
    a: readonly HarnessSlashCommand[],
    b: readonly HarnessSlashCommand[],
): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        const left = a[i]!;
        const right = b[i]!;
        if (
            left.name !== right.name ||
            left.description !== right.description ||
            left.argumentHint !== right.argumentHint ||
            left.hasArguments !== right.hasArguments
        ) {
            return false;
        }
    }
    return true;
}

function nonEmpty(value: string | null | undefined): string | undefined {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function joinNonEmpty(parts: readonly (string | null | undefined)[]): string {
    return parts
        .filter((part): part is string => typeof part === "string" && part.length > 0)
        .join("\n");
}

function truncateActionInput(value: unknown): string | undefined {
    if (value === undefined || value === null) return undefined;
    const raw = typeof value === "string" ? value : JSON.stringify(value);
    if (raw === undefined || raw.length === 0) return undefined;
    return truncateActionText(raw);
}

function truncateActionText(text: string): string {
    if (text.length <= MAX_ACTION_INPUT) return text;
    return `${text.slice(0, MAX_ACTION_INPUT)}… (${text.length - MAX_ACTION_INPUT} more characters not shown)`;
}

function errorKindOf(error: unknown): SessionErrorKind {
    if (error instanceof CodexTurnError) {
        if (error.codexErrorInfo === "contextWindowExceeded") return "context_overflow";
        if (
            error.codexErrorInfo === "usageLimitExceeded" ||
            error.codexErrorInfo === "usageNotIncluded" ||
            error.codexErrorInfo === "sessionBudgetExceeded"
        ) {
            return "billing_error";
        }
    }
    return "internal_error";
}

function errorDone(error: unknown, stderr: string): SessionEvent {
    const message = extractHarnessErrorText(error);
    const tail = stderr.trim().split("\n").slice(-5).join("\n");
    return {
        type: "done",
        state: "error",
        kind: errorKindOf(error),
        message: tail.length === 0 ? message : `${message}\n${tail}`,
    };
}

function abortPromise<T>(
    signal: AbortSignal | undefined,
    marker: T,
): { readonly promise: Promise<T>; readonly cleanup: () => void } {
    let onAbort: (() => void) | undefined;
    const promise = new Promise<T>((resolve) => {
        if (signal === undefined) return;
        if (signal.aborted) {
            resolve(marker);
            return;
        }
        onAbort = () => resolve(marker);
        signal.addEventListener("abort", onAbort, { once: true });
    });
    const cleanup = (): void => {
        if (onAbort !== undefined) {
            signal?.removeEventListener("abort", onAbort);
            onAbort = undefined;
        }
    };
    return { promise, cleanup };
}
