import { statSync } from "node:fs";

import type * as acp from "@agentclientprotocol/sdk";
import type { Context } from "@steve.kite/stdlib";

import { BaseSession } from "@/core/BaseSession.js";
import type {
    CheckpointPort,
    CompactionPort,
    ForkPort,
    HarnessExternalSessionBindOptions,
    HarnessForkRequest,
    HarnessForkResult,
    HarnessPlanUpdate,
    HarnessSessionPorts,
    HarnessSlashCommand,
    NativeCommandsPort,
    SteeringPort,
} from "@/core/HarnessPorts.js";
import type { SessionCompaction, SessionCompactionOptions } from "@/core/SessionCompaction.js";
import type { SessionInputBlock, SessionMessage } from "@/core/SessionContext.js";
import type { SessionEvent, SessionStream } from "@/core/SessionEvent.js";
import type { SessionRunRequest } from "@/core/SessionRunRequest.js";
import type { SessionTool } from "@/core/SessionTool.js";
import type { SessionUsage } from "@/core/SessionUsage.js";
import {
    ForeignSessionLedger,
    transcriptFingerprint,
    type ForeignTurnCheckpointInput,
} from "@/harness/ForeignSessionLedger.js";
import {
    HARNESS_MCP_CALL_TOOL,
    McpToolBridge,
    toMcpBridgeResult,
    type McpBridgeCall,
} from "@/harness/McpToolBridge.js";
import { harnessErrorKind } from "@/harness/harnessProviderError.js";
import { DEFAULT_STOP_GRACE_MS, stopTurnGracefully } from "@/harness/ProcessTreeSupervisor.js";
import {
    RATE_LIMIT_RETRY_MS,
    extractHarnessErrorText,
    waitForRetryOrSignal,
} from "@/harness/RateLimitRetryPolicy.js";
import { acpProviderError } from "@/protocol/acp/errors/acpErrors.js";
import {
    ACP_APPROVED_TOOLS_META,
    ACP_BRIDGED_CALL_META,
    ACP_REFUSAL_REASON_META,
    type AcpAgentConnection,
    type AcpConnection,
} from "@/protocol/acp/AcpConnection.js";
import type {
    AcpConfigOptionValue,
    AcpPermissionAnswer,
    AcpPermissionRefusal,
    AcpProviderOptions,
    AcpTurnEnvironment,
} from "@/protocol/acp/AcpProvider.js";
import { acpCompactWithAgent } from "@/protocol/acp/impl/acpCompactWithAgent.js";
import { acpAcceptsConfigValue, acpConfigOptionId } from "@/protocol/acp/impl/acpConfigOptions.js";
import { acpConnectionSpawn } from "@/protocol/acp/impl/acpConnectionSpawn.js";
import {
    acpCatchUpPrompt,
    acpPromptFromMessages,
    acpReplayPrompt,
} from "@/protocol/acp/impl/acpPromptFromMessages.js";
import { AcpResponseEvents, acpBridgedCallOfAsk } from "@/protocol/acp/impl/acpResponseEvents.js";
import { AcpTurnQueue } from "@/protocol/acp/impl/AcpTurnQueue.js";

export interface AcpSessionOptions extends AcpProviderOptions {
    readonly instructions: string;
    readonly tools: readonly SessionTool[];
}

const PREVIOUS_PROMPT_GRACE_MS = 10_000;
/** How long a cancelled agent gets to end its prompt and save its session before it is stopped. */
const CANCEL_GRACE_MS = DEFAULT_STOP_GRACE_MS;
/** The most of an ask's raw input shown to the person, in characters. */
const MAX_ACTION_INPUT = 50_000;
const ABORTED = Symbol("acp_aborted");
const STEERED = Symbol("acp_steered");

type TurnItem =
    | { readonly kind: "update"; readonly update: acp.SessionUpdate }
    | { readonly kind: "bridge_call"; readonly call: McpBridgeCall }
    | { readonly kind: "prompt_end"; readonly response: acp.PromptResponse }
    | { readonly kind: "prompt_error"; readonly error: unknown };

/**
 * One foreign prompt in flight. It outlives a Happy response whenever the agent calls a bridged
 * Happy tool: the response ends with that call, Agent Base executes it, and the next run answers
 * the still-open MCP request and keeps draining this same prompt.
 */
interface LiveTurn {
    readonly items: AcpTurnQueue<TurnItem>;
    /** Bridged calls handed to the caller whose results have not arrived yet. */
    readonly awaiting: Map<string, McpBridgeCall>;
    /** Input that arrived while the prompt was still open; sent as the next prompt. */
    readonly deferred: SessionMessage[];
    /**
     * The Happy response ended for steering while this prompt kept running. The next run hands
     * the steering to the agent's own loop and keeps draining this prompt.
     */
    steering: boolean;
    /**
     * The read a response left waiting when steering or an abort won the race. The next response
     * takes it over, so the item it receives is not lost.
     */
    reading: Promise<TurnItem> | undefined;
    /** The prompt last sent, so one the service refused can be sent again. */
    sent: acp.ContentBlock[] | undefined;
}

/**
 * A Happy conversation continued inside a foreign agent's own ACP session.
 *
 * Each run sends only the input the foreign session has not seen yet. When the foreign session
 * cannot be continued — it was lost, or Happy's transcript no longer matches what it saw — a new
 * one is opened and given Happy's instructions and transcript to continue from.
 */
export class AcpSession extends BaseSession {
    readonly #options: AcpSessionOptions;
    readonly #bridgedTools: readonly SessionTool[];
    readonly #ledger: ForeignSessionLedger;
    #connection: AcpConnection | undefined;
    #connecting: Promise<AcpConnection> | undefined;
    #acpSessionId: string | undefined;
    #cwd: string | undefined;
    /**
     * In-memory checkpoint for a newly opened session that has not yet answered its first prompt.
     * Kept off disk until the agent answers so a hung/crashed opening prompt replays cleanly.
     */
    #unkeptRecord: ForeignTurnCheckpointInput | undefined;
    #recordLoaded = false;
    /**
     * The foreign session known to keep what it was sent: one that answered a prompt, or one
     * restored from a stored record or external binding. An agent may save a new session only once
     * it ends a prompt, so a session stopped before answering its first one may come back empty.
     * Until a session is known here, where it stands is kept in memory only and is dropped when
     * its agent stops.
     */
    #keptSessionId: string | undefined;
    #turn: LiveTurn | undefined;
    #previousPrompt: Promise<unknown> = Promise.resolve();
    /** Settles once a stopped turn (warm or terminated) has finished, so successors never overlap. */
    #stopping: Promise<void> = Promise.resolve();
    #replaying = false;
    #openingNewSession = false;
    #restoringSessionId: string | undefined;
    readonly #pendingCommandsBySession = new Map<string, readonly HarnessSlashCommand[]>();
    #commands: readonly HarnessSlashCommand[] = Object.freeze([]);
    readonly #commandListeners = new Set<(commands: readonly HarnessSlashCommand[]) => void>();
    /** What the latest run was given: its permission mode, callbacks, and how to reach the person. */
    #environment: AcpTurnEnvironment | undefined;
    /** Questions put to the person that the agent is still waiting on. */
    readonly #asks = new Set<AbortController>();
    #bridge: McpToolBridge | undefined;
    readonly #applied = new Map<string, string | boolean>();
    /** The configuration options the foreign session last advertised. */
    #advertised: acp.SessionConfigOption[] | undefined;
    readonly #closedCalls = new Set<string>();
    #contextUsed = 0;
    #destroyed = false;

    readonly #steeringPort: SteeringPort;
    readonly #forkPort: ForkPort;
    readonly #compactionPort: CompactionPort;
    readonly #commandsPort: NativeCommandsPort;
    readonly #checkpointsPort: CheckpointPort;

    constructor(id: string, options: AcpSessionOptions) {
        super(id);
        this.#options = options;
        // Provider-owned server tools stay with the provider that owns them.
        this.#bridgedTools = options.tools.filter((tool) => tool.server === undefined);
        this.#ledger = new ForeignSessionLedger(options.stateDirectory, id);

        this.#steeringPort = {
            steer: async (input: readonly SessionInputBlock[]): Promise<boolean> => {
                const connection = this.#connection;
                const sessionId = this.#acpSessionId;
                const steer = connection?.conn.steer;
                if (connection === undefined || sessionId === undefined || steer === undefined) {
                    return false;
                }
                const prompt = acpPromptFromMessages(
                    [{ role: "user", content: input }],
                    images(connection),
                );
                return await steer.call(connection.conn, { sessionId, prompt }).catch(() => false);
            },
        };

        this.#forkPort = {
            fork: async (ctx: Context, request?: HarnessForkRequest): Promise<HarnessForkResult> =>
                await this.#forkSession(ctx, request),
        };

        this.#compactionPort = {
            mode: "handoff",
            compact: async (
                ctx: Context,
                compactionOptions: SessionCompactionOptions,
            ): Promise<SessionCompaction> => await this.compact(ctx, compactionOptions),
        };

        this.#commandsPort = {
            list: () => this.#commands,
            subscribe: (listener) => {
                this.#commandListeners.add(listener);
                return () => {
                    this.#commandListeners.delete(listener);
                };
            },
        };

        this.#checkpointsPort = {
            latestCheckpoint: () => this.#ledger.latestCheckpointInfo(),
            checkpoints: () => this.#ledger.checkpointInfos(),
            bindExternalSession: async (
                sessionId: string,
                cwd: string,
                consumed: number,
                fingerprint: string,
                bindOptions?: HarnessExternalSessionBindOptions,
            ): Promise<void> => {
                await this.#bindExternalSession(sessionId, cwd, consumed, fingerprint, bindOptions);
            },
        };
    }

    override get ports(): HarnessSessionPorts {
        const connection = this.#connection;
        const canSteer = connection?.conn.steer !== undefined;
        const canFork =
            connection?.init.agentCapabilities?.sessionCapabilities?.fork != null &&
            resolveForkMethod(connection.conn) !== undefined;
        return {
            ...(canSteer ? { steering: this.#steeringPort } : {}),
            ...(canFork ? { fork: this.#forkPort } : {}),
            compaction: this.#compactionPort,
            commands: this.#commandsPort,
            checkpoints: this.#checkpointsPort,
        };
    }

    run(ctx: Context, request: SessionRunRequest): SessionStream {
        // A consumer stops a response by returning its iterator. An async generator only honors
        // that at its next `yield`, and a foreign agent can stay silent for minutes inside its own
        // command, so returning also signals the turn directly.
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

    async compact(ctx: Context, options: SessionCompactionOptions): Promise<SessionCompaction> {
        const result = await acpCompactWithAgent(ctx, options, (runCtx, request) =>
            this.#stream(runCtx, runCtx.lifetime, request),
        );
        if (result.status === "completed") {
            // The foreign session still holds the long context; the next run opens a new one
            // from the summary instead.
            this.#acpSessionId = undefined;
            this.#cwd = undefined;
            this.#keptSessionId = undefined;
            this.#unkeptRecord = undefined;
            if (this.#commands.length > 0) {
                this.#setCommands(Object.freeze([]));
            }
            await this.#ledger.clear(ctx);
        } else {
            this.#abandonTurn();
        }
        return result;
    }

    destroy(): void {
        this.#destroyed = true;
        this.#unkeptRecord = undefined;
        this.#abandonTurn();
        this.#commandListeners.clear();
        this.#pendingCommandsBySession.clear();
        this.#bridge?.close();
        this.#bridge = undefined;
        const connection = this.#connection;
        this.#connection = undefined;
        this.#connecting = undefined;
        this.#acpSessionId = undefined;
        this.#cwd = undefined;
        this.#applied.clear();
        this.#advertised = undefined;
        connection?.terminate();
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

        let connection: AcpConnection | undefined;
        let turn: LiveTurn;
        try {
            connection = await this.#connect(environment);
            await this.#loadRecord();
            const live = this.#turn;
            if (
                live !== undefined &&
                (live.awaiting.size > 0 || live.steering) &&
                this.#acpSessionId !== undefined
            ) {
                turn = live;
                await this.#continueTurn(connection, turn, request.context.messages);
            } else {
                this.#abandonTurn();
                await settleWithin(this.#previousPrompt, PREVIOUS_PROMPT_GRACE_MS);
                const prompt = await this.#prepareSession(ctx, connection, environment, request);
                await this.#applyOptions(connection, request, environment);
                turn = this.#startTurn(connection, prompt);
            }
        } catch (error) {
            yield { type: "block_stop" };
            yield errorDone(error, connection?.stderr() ?? "");
            return;
        }

        const events = new AcpResponseEvents(this.#closedCalls);
        const aborted = createAbortWaiter(signal, ABORTED);
        // Steering ends this response so Agent Base can deliver the new input on the next run.
        const steered = createAbortWaiter(request.steered, STEERED);
        let finished = false;
        let retries = 0;
        // Anything the agent reported — text, reasoning, plans, its own tool calls — means it
        // acted on the prompt, and sending it again could repeat that work.
        let reported = false;
        try {
            for (;;) {
                turn.reading ??= turn.items.next();
                const item = await Promise.race([turn.reading, aborted.promise, steered.promise]);
                if (item !== ABORTED && item !== STEERED) turn.reading = undefined;
                if (item === STEERED) {
                    yield* events.close();
                    yield* events.settleAll();
                    await this.#commit(request.context.messages);
                    // An agent whose loop takes input mid-turn keeps going; the steering joins it
                    // on the next run. Any other agent is interrupted.
                    if (connection.conn.steer !== undefined) turn.steering = true;
                    else this.#stopTurn(connection);
                    finished = true;
                    const usage = this.#usage(undefined, events.outputCharacters);
                    yield { type: "token_usage", usage };
                    yield { type: "block_stop" };
                    yield {
                        type: "done",
                        state: "normal",
                        tokens: { input: usage.input, output: usage.output },
                    };
                    return;
                }
                // A consumer stops reading at `done`, so everything that must happen for a turn
                // happens before that event is yielded.
                if (item === ABORTED) {
                    yield* events.close();
                    yield* events.settleAll();
                    // The agent already saw this turn's input, so the next run sends only what is
                    // new rather than repeating a request the user stopped.
                    await this.#commit(request.context.messages);
                    this.#stopTurn(connection);
                    finished = true;
                    yield { type: "block_stop" };
                    yield { type: "done", state: "cancelled" };
                    return;
                }
                if (item.kind === "update") {
                    if (isAgentWorkUpdate(item.update)) {
                        reported = true;
                    }
                    yield* events.update(item.update);
                    continue;
                }
                if (item.kind === "prompt_end" && turn.deferred.length > 0) {
                    const next = turn.deferred.splice(0);
                    this.#sendPrompt(
                        connection,
                        turn,
                        acpPromptFromMessages(next, images(connection)),
                    );
                    continue;
                }
                yield* events.close();
                yield* events.settleAll();
                if (item.kind === "prompt_error") {
                    const wait = RATE_LIMIT_RETRY_MS[retries];
                    if (
                        wait !== undefined &&
                        turn.sent !== undefined &&
                        acpProviderError(item.error).type === "rate_limit" &&
                        !reported &&
                        turn.awaiting.size === 0 &&
                        this.#connection === connection &&
                        this.#turn === turn
                    ) {
                        // Refused before saying anything: the same prompt, a little later.
                        retries++;
                        yield {
                            type: "retrying",
                            attempt: retries,
                            reason: extractHarnessErrorText(item.error),
                        };
                        const waited = await waitForRetryOrSignal(wait, {
                            abort: signal,
                            steer: request.steered,
                        });
                        if (waited === "elapsed") {
                            this.#sendPrompt(connection, turn, turn.sent);
                            continue;
                        }
                        this.#turn = undefined;
                        finished = true;
                        yield { type: "block_stop" };
                        if (waited === "aborted") {
                            yield { type: "done", state: "cancelled" };
                            return;
                        }
                        // The agent never took the refused prompt, so nothing is recorded as
                        // seen: the next run sends it together with the steering, once.
                        yield { type: "done", state: "normal", tokens: { input: 0, output: 0 } };
                        return;
                    }
                    this.#turn = undefined;
                    finished = true;
                    yield { type: "block_stop" };
                    yield errorDone(item.error, connection.stderr());
                    return;
                }
                if (item.kind === "bridge_call") {
                    const { call } = item;
                    turn.awaiting.set(call.callId, call);
                    yield {
                        type: "toolcall_start",
                        callId: call.callId,
                        name: call.tool.name,
                        ...(call.tool.namespace === undefined
                            ? {}
                            : { namespace: call.tool.namespace }),
                    };
                    yield { type: "toolcall_end", callId: call.callId, arguments: call.arguments };
                }
                const response = item.kind === "prompt_end" ? item.response : undefined;
                if (response !== undefined) this.#turn = undefined;
                const usage = this.#usage(response, events.outputCharacters);
                const tokens = { input: usage.input, output: usage.output };
                await this.#commit(request.context.messages);
                finished = true;
                yield { type: "token_usage", usage };
                yield { type: "block_stop" };
                if (response === undefined) {
                    yield { type: "done", state: "tool_call", tokens };
                } else if (response.stopReason === "cancelled") {
                    yield { type: "done", state: "cancelled" };
                } else if (
                    response.stopReason === "max_tokens" ||
                    response.stopReason === "max_turn_requests"
                ) {
                    yield { type: "done", state: "length", tokens };
                } else {
                    yield { type: "done", state: "normal", tokens, endTurn: true };
                }
                return;
            }
        } finally {
            aborted.dispose();
            steered.dispose();
            // A consumer that stopped reading mid-turn stopped it: this is how Agent Base aborts.
            if (!finished) {
                await this.#commit(request.context.messages).catch(() => undefined);
                this.#stopTurn(connection);
            }
        }
    }

    /**
     * Continue a prompt that outlived the last Happy response: answer its open MCP requests with
     * the results Agent Base produced, and hand any new input to the agent's loop when it takes
     * input mid-turn, or keep it for the next prompt when it does not.
     */
    async #continueTurn(
        connection: AcpConnection,
        turn: LiveTurn,
        messages: readonly SessionMessage[],
    ): Promise<void> {
        turn.steering = false;
        const input: SessionMessage[] = [];
        for (const message of inputMessages(messages).slice(this.#currentRecord()?.consumed ?? 0)) {
            const call = message.role === "tool" ? turn.awaiting.get(message.callId) : undefined;
            if (call !== undefined && message.role === "tool") {
                turn.awaiting.delete(message.callId);
                call.resolve(toMcpBridgeResult(message));
            } else {
                input.push(message);
            }
        }
        const steer = connection.conn.steer;
        const taken =
            input.length > 0 &&
            steer !== undefined &&
            (await steer
                .call(connection.conn, {
                    sessionId: this.#acpSessionId!,
                    prompt: acpPromptFromMessages(input, images(connection)),
                })
                .catch(() => false));
        if (!taken) turn.deferred.push(...input);
        for (const call of turn.awaiting.values()) {
            call.resolve({
                content: [{ type: "text", text: "No result was recorded for this call." }],
                isError: true,
            });
        }
        turn.awaiting.clear();
    }

    async #connect(environment: AcpTurnEnvironment, signal?: AbortSignal): Promise<AcpConnection> {
        if (this.#destroyed) throw new Error("The agent session was closed.");
        if (signal?.aborted) throw new Error("The agent connection was cancelled.");
        await raceWithAbort(this.#stopping, signal, "The agent connection was cancelled.");
        if (this.#destroyed) throw new Error("The agent session was closed.");
        if (this.#connection !== undefined) return this.#connection;
        const { connect, launch } = this.#options;
        const spawnCwd = isExistingDirectory(environment.cwd) ? environment.cwd : process.cwd();
        this.#connecting ??= (
            connect === undefined
                ? acpConnectionSpawn(launch!, spawnCwd, this.#client(), signal)
                : connect(spawnCwd, this.#client(), signal)
        ).then(
            (connection) => {
                this.#connecting = undefined;
                // Closed while the agent was starting: nothing will ever end it but this.
                if (this.#destroyed) {
                    connection.terminate();
                    throw new Error("The agent session was closed.");
                }
                this.#connection = connection;
                void connection.exited.then((error) => {
                    // A stopped agent was already detached; its exit belongs to no current turn.
                    if (this.#connection !== connection) return;
                    this.#turn?.items.push({ kind: "prompt_error", error });
                    this.#connection = undefined;
                    this.#acpSessionId = undefined;
                    this.#cwd = undefined;
                    this.#applied.clear();
                    this.#advertised = undefined;
                    this.#forgetUnkeptRecord();
                });
                return connection;
            },
            (error: unknown) => {
                this.#connecting = undefined;
                throw error;
            },
        );
        return await raceWithAbort(this.#connecting, signal, "The agent connection was cancelled.");
    }

    #client(): acp.Client {
        return {
            requestPermission: async (params) => this.#answerPermission(params),
            sessionUpdate: async (params) => {
                const { update } = params;
                if (update.sessionUpdate === "available_commands_update") {
                    this.#handleCommandsUpdate(params.sessionId, update);
                    return;
                }
                if (this.#replaying || params.sessionId !== this.#acpSessionId) return;
                if (update.sessionUpdate === "config_option_update") {
                    this.#advertised = update.configOptions;
                }
                if (update.sessionUpdate === "usage_update") {
                    this.#contextUsed = update.used;
                }
                if (
                    update.sessionUpdate === "plan" ||
                    update.sessionUpdate === "plan_update" ||
                    update.sessionUpdate === "plan_removed"
                ) {
                    this.#forwardPlanUpdate(update);
                }
                this.#turn?.items.push({ kind: "update", update });
            },
        };
    }

    #handleCommandsUpdate(
        sessionId: string,
        update: acp.AvailableCommandsUpdate & { sessionUpdate: "available_commands_update" },
    ): void {
        const mapped = mapAvailableCommands(update.availableCommands);
        if (sessionId === this.#acpSessionId || sessionId === this.#restoringSessionId) {
            this.#setCommands(mapped);
            return;
        }
        if (this.#openingNewSession) {
            this.#pendingCommandsBySession.set(sessionId, mapped);
        }
    }

    #setCommands(commands: readonly HarnessSlashCommand[]): void {
        this.#commands = commands;
        for (const listener of Array.from(this.#commandListeners)) {
            if (!this.#commandListeners.has(listener)) continue;
            try {
                listener(commands);
            } catch {
                // Never let a subscriber error break ACP notifications.
            }
        }
        const callback =
            this.#environment?.callbacks?.onCommandsChanged ??
            this.#options.callbacks?.onCommandsChanged;
        if (callback !== undefined) {
            try {
                callback(commands);
            } catch {
                // Never let a host callback error break ACP notifications.
            }
        }
    }

    #forwardPlanUpdate(
        update:
            | (acp.Plan & { sessionUpdate: "plan" })
            | (acp.PlanUpdate & { sessionUpdate: "plan_update" })
            | (acp.PlanRemoved & { sessionUpdate: "plan_removed" }),
    ): void {
        const reportPlan =
            this.#environment?.callbacks?.reportPlan ?? this.#options.callbacks?.reportPlan;
        if (reportPlan === undefined) return;
        try {
            reportPlan(mapPlanUpdate(update));
        } catch {
            // Never let a host callback error break ACP notifications.
        }
    }

    async #loadRecord(): Promise<void> {
        if (this.#recordLoaded) return;
        const loaded = await this.#ledger.load();
        if (loaded !== undefined) {
            this.#keptSessionId = loaded.activeSessionId;
        }
        this.#recordLoaded = true;
    }

    #currentRecord(): ForeignTurnCheckpointInput | undefined {
        return this.#unkeptRecord ?? this.#ledger.latest();
    }

    async #bindExternalSession(
        sessionId: string,
        cwd: string,
        consumed: number,
        fingerprint: string,
        options?: HarnessExternalSessionBindOptions,
    ): Promise<void> {
        if (this.#destroyed) throw new Error("The agent session was closed.");
        await this.#stopping;
        if (this.#destroyed) throw new Error("The agent session was closed.");
        this.#abandonTurn();
        this.#acpSessionId = undefined;
        this.#cwd = undefined;
        this.#applied.clear();
        this.#advertised = undefined;
        this.#unkeptRecord = undefined;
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
        this.#keptSessionId = sessionId;
        this.#recordLoaded = true;
        if (this.#commands.length > 0) {
            this.#setCommands(Object.freeze([]));
        }
    }

    async #forkSession(ctx: Context, request?: HarnessForkRequest): Promise<HarnessForkResult> {
        if (this.#destroyed) throw new Error("The agent session was closed.");
        if (ctx.lifetime?.aborted) throw new Error("Session fork was cancelled.");
        if (
            request?.upToCheckpointId !== undefined ||
            request?.nativeUpToMessageId !== undefined ||
            request?.nativeLastTurnId !== undefined
        ) {
            throw new Error(
                "ACP session/fork does not support historical cutoff points; fork at the current tip or use clone and replay.",
            );
        }
        await this.#loadRecord();
        if (this.#destroyed) throw new Error("The agent session was closed.");
        if (ctx.lifetime?.aborted) throw new Error("Session fork was cancelled.");
        const record = this.#currentRecord();
        const sourceSessionId = this.#acpSessionId ?? record?.nativeSessionId;
        if (sourceSessionId === undefined) {
            throw new Error("Cannot fork an ACP session before a native session exists.");
        }
        const environment = this.#options.environment(ctx);
        const cwd = request?.cwd ?? this.#cwd ?? record?.cwd ?? environment.cwd;
        const connection = await raceWithAbort(
            this.#connect(environment, ctx.lifetime),
            ctx.lifetime,
            "Session fork was cancelled.",
        );
        const forkMethod = resolveForkMethod(connection.conn);
        if (
            connection.init.agentCapabilities?.sessionCapabilities?.fork == null ||
            forkMethod === undefined
        ) {
            throw new Error("This ACP agent does not support native session forking.");
        }
        const mcpServers = await raceWithAbort(
            this.#mcpServers(connection),
            ctx.lifetime,
            "Session fork was cancelled.",
        );
        const meta = await raceWithAbort(
            this.#sessionMeta(this.#options.instructions),
            ctx.lifetime,
            "Session fork was cancelled.",
        );
        if (this.#destroyed) throw new Error("The agent session was closed.");
        if (ctx.lifetime?.aborted) throw new Error("Session fork was cancelled.");
        const params: acp.ForkSessionRequest = {
            sessionId: sourceSessionId,
            cwd,
            mcpServers,
            _meta: {
                ...meta,
                ...(request?.title === undefined ? {} : { title: request.title }),
            },
        };
        const forked = await raceWithAbort(
            forkMethod(params),
            ctx.lifetime,
            "Session fork was cancelled.",
        );
        return {
            nativeSessionId: forked.sessionId,
            inheritsFileHistory: false,
        };
    }

    /** Open, restore, or keep the foreign session, and return the prompt this run sends. */
    async #prepareSession(
        ctx: Context,
        connection: AcpConnection,
        environment: AcpTurnEnvironment,
        request: SessionRunRequest,
    ): Promise<acp.ContentBlock[]> {
        const messages = request.context.messages;
        const inputs = inputMessages(messages);
        const record = this.#currentRecord();
        const continues =
            record !== undefined &&
            record.cwd === environment.cwd &&
            record.consumed <= inputs.length &&
            transcriptFingerprint(inputs.slice(0, record.consumed)) === record.fingerprint;
        if (continues) {
            const delta = acpDeltaPrompt(messages, record.consumed, images(connection));
            if (this.#acpSessionId === record.nativeSessionId && this.#cwd === environment.cwd) {
                return delta;
            }
            if (
                await this.#restoreSession(
                    connection,
                    record,
                    environment,
                    request.context.instructions,
                )
            ) {
                return delta;
            }
        }

        const instructions = request.context.instructions;
        this.#openingNewSession = true;
        let response: acp.NewSessionResponse;
        let bufferedCommands: readonly HarnessSlashCommand[] | undefined;
        try {
            response = await connection.conn.newSession({
                cwd: environment.cwd,
                mcpServers: await this.#mcpServers(connection),
                _meta: await this.#sessionMeta(instructions),
            } as acp.NewSessionRequest);
            bufferedCommands = this.#pendingCommandsBySession.get(response.sessionId);
        } finally {
            this.#openingNewSession = false;
            this.#pendingCommandsBySession.clear();
        }
        this.#acpSessionId = response.sessionId;
        this.#keptSessionId = undefined;
        this.#advertised = response.configOptions ?? undefined;
        this.#cwd = environment.cwd;
        this.#applied.clear();
        this.#unkeptRecord = undefined;
        if (bufferedCommands !== undefined) {
            this.#setCommands(bufferedCommands);
        } else if (this.#commands.length > 0) {
            this.#setCommands(Object.freeze([]));
        }
        // The replaced session must not be continued by a later process before this one is kept.
        await this.#ledger.clear(ctx);
        let lastResponse = -1;
        messages.forEach((message, index) => {
            if (message.role === "assistant") lastResponse = index;
        });
        return acpReplayPrompt(
            // An agent given them as its system prompt is not told them again.
            this.#options.profile?.systemPromptMeta === undefined ? instructions : "",
            messages.slice(0, lastResponse + 1),
            messages.slice(lastResponse + 1),
            images(connection),
        );
    }

    async #restoreSession(
        connection: AcpConnection,
        record: ForeignTurnCheckpointInput,
        environment: AcpTurnEnvironment,
        instructions: string,
    ): Promise<boolean> {
        const capabilities = connection.init.agentCapabilities;
        const params = {
            sessionId: record.nativeSessionId,
            cwd: environment.cwd,
            mcpServers: await this.#mcpServers(connection),
            _meta: await this.#sessionMeta(instructions),
        };
        this.#restoringSessionId = record.nativeSessionId;
        try {
            if (capabilities?.sessionCapabilities?.resume != null) {
                const resumed = await connection.conn.resumeSession(
                    params as acp.ResumeSessionRequest,
                );
                this.#advertised = resumed.configOptions ?? undefined;
            } else if (capabilities?.loadSession === true) {
                // Loading replays the whole history as notifications; Happy already has it.
                this.#replaying = true;
                try {
                    const loaded = await connection.conn.loadSession(
                        params as acp.LoadSessionRequest,
                    );
                    this.#advertised = loaded.configOptions ?? undefined;
                } finally {
                    this.#replaying = false;
                }
            } else {
                return false;
            }
        } catch {
            return false;
        } finally {
            this.#restoringSessionId = undefined;
        }
        this.#acpSessionId = record.nativeSessionId;
        this.#keptSessionId = record.nativeSessionId;
        this.#cwd = environment.cwd;
        this.#applied.clear();
        return true;
    }

    async #applyOptions(
        connection: AcpConnection,
        request: SessionRunRequest,
        environment: AcpTurnEnvironment,
    ): Promise<void> {
        const profile = this.#options.profile;
        const wanted: AcpConfigOptionValue[] = [
            ...(profile?.modelOptions?.(request.model, request.effort) ?? []),
            ...(environment.permissionMode === undefined
                ? []
                : (profile?.permissionOptions?.(environment.permissionMode) ?? [])),
        ];
        for (const option of wanted) {
            const configId = acpConfigOptionId(this.#advertised, option);
            if (configId === undefined) continue;
            // What was last set is set again when the agent reports another current value:
            // changing one option can reset another, as agy resets the thinking level after a
            // model without one.
            const current = this.#advertised?.find(
                (candidate) => candidate.id === configId,
            )?.currentValue;
            if (
                this.#applied.get(configId) === option.value &&
                (current === undefined || current === option.value)
            ) {
                continue;
            }
            // A value the agent does not offer, such as a model it no longer serves, would fail
            // the whole turn; the agent keeps its current choice instead.
            if (!acpAcceptsConfigValue(this.#advertised, configId, option.value)) continue;
            const changed = await connection.conn.setSessionConfigOption({
                sessionId: this.#acpSessionId!,
                configId,
                ...(typeof option.value === "boolean"
                    ? { type: "boolean", value: option.value }
                    : { value: option.value }),
            } as acp.SetSessionConfigOptionRequest);
            this.#advertised = changed.configOptions;
            this.#applied.set(configId, option.value);
        }
    }

    async #mcpServers(connection: AcpConnection): Promise<acp.McpServer[]> {
        const bridge = await this.#ensureBridge();
        if (bridge === undefined) return [];
        if (connection.init.agentCapabilities?.mcpCapabilities?.http !== true) return [];
        return [
            {
                type: "http",
                name: bridge.serverName,
                url: bridge.url,
                headers: bridge.headerEntries().map(({ name, value }) => ({ name, value })),
            },
        ];
    }

    /**
     * The bridged tools the agent may call without asking, those no call of needs approval, and,
     * for an agent that takes one, its system prompt: Happy's instructions and a guide to its tools.
     */
    async #sessionMeta(instructions: string): Promise<Record<string, unknown>> {
        const approved = {
            [ACP_APPROVED_TOOLS_META]: this.#bridgedTools
                .filter((tool) => tool.autoReview === "never")
                .map((tool) => McpToolBridge.toolName(tool)),
        };
        const systemPromptMeta = this.#options.profile?.systemPromptMeta;
        if (systemPromptMeta === undefined) return approved;
        const bridge = await this.#ensureBridge();
        const guide = bridge === undefined ? "" : bridge.formatToolGuide();
        const prompt = [instructions.trim(), guide].filter((part) => part.length > 0).join("\n\n");
        return { ...approved, ...systemPromptMeta(prompt) };
    }

    async #ensureBridge(): Promise<McpToolBridge | undefined> {
        if (this.#bridgedTools.length === 0) return undefined;
        this.#bridge ??= await McpToolBridge.start({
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
            ...(this.#options.profile?.toolDeclarationBudget === undefined
                ? {}
                : { declarationBudget: this.#options.profile.toolDeclarationBudget }),
        });
        return this.#bridge;
    }

    #startTurn(connection: AcpConnection, prompt: acp.ContentBlock[]): LiveTurn {
        const turn: LiveTurn = {
            items: new AcpTurnQueue(),
            awaiting: new Map(),
            deferred: [],
            steering: false,
            reading: undefined,
            sent: undefined,
        };
        this.#turn = turn;
        this.#sendPrompt(connection, turn, prompt);
        return turn;
    }

    #sendPrompt(connection: AcpConnection, turn: LiveTurn, prompt: acp.ContentBlock[]): void {
        const sessionId = this.#acpSessionId!;
        turn.sent = prompt;
        const promptDone = connection.conn.prompt({ sessionId, prompt }).then(
            async (response) => {
                // An agent that answered a prompt has saved its session, so where this
                // conversation stands in it may now outlive the agent's process.
                //
                // Replay tradeoff: If an agent process was stopped or died before ending its first
                // prompt, the opening prompt will be replayed in a fresh session. The new session
                // may repeat external work (such as tool calls or mutations) that the previous dead
                // process began before hanging or stopping. This duplicate-work tradeoff is preferred
                // over silent loss of opening instructions.
                //
                // Prompts that complete with stopReason "cancelled" (via graceful prompt cancellation)
                // successfully resolve `prompt()` and therefore count as kept by design: the foreign
                // agent acknowledged and saved the session state before closing the turn.
                if (this.#keptSessionId !== sessionId) {
                    this.#keptSessionId = sessionId;
                    if (
                        !this.#destroyed &&
                        this.#turn !== turn &&
                        this.#unkeptRecord?.nativeSessionId === sessionId
                    ) {
                        const unkept = this.#unkeptRecord;
                        this.#unkeptRecord = undefined;
                        await this.#ledger
                            .recordTurn(unkept, { persist: true })
                            .catch(() => undefined);
                    }
                }
                // A prompt that ended waits on nothing it asked.
                if (this.#turn === turn) this.#withdrawAsks();
                turn.items.push({ kind: "prompt_end", response });
            },
            (error: unknown) => {
                if (this.#turn === turn) this.#withdrawAsks();
                turn.items.push({ kind: "prompt_error", error });
                throw error;
            },
        );
        promptDone.catch(() => undefined);
        this.#previousPrompt = promptDone;
    }

    /**
     * Warm-stop supervision: cancel the prompt, wait up to `CANCEL_GRACE_MS` for the turn to
     * settle cleanly, and inspect the process tree. Keep the ACP connection warm only when the
     * prompt settled cleanly AND zero descendant/orphaned processes remain; otherwise fail closed,
     * terminate the full process tree, and await exit so the next turn starts cleanly.
     */
    #stopTurn(connection: AcpConnection): void {
        const prompt = this.#previousPrompt;
        const sessionId = this.#acpSessionId;
        this.#abandonTurn();
        this.#stopping = stopTurnGracefully({
            cancel: () =>
                sessionId === undefined ? undefined : connection.conn.cancel({ sessionId }),
            waitPrompt: prompt,
            getRootPid: () => connection.pid,
            ...(connection.inspectProcessTree === undefined
                ? {}
                : { inspectProcessTree: () => connection.inspectProcessTree!() }),
            getProcessGroups: () => connection.processGroups(),
            terminate: (groups) => {
                if (this.#connection === connection) {
                    this.#connection = undefined;
                    this.#acpSessionId = undefined;
                    this.#cwd = undefined;
                    this.#applied.clear();
                    this.#advertised = undefined;
                }
                connection.terminate(groups);
            },
            waitExit: connection.exited,
            graceMs: CANCEL_GRACE_MS,
        }).then(
            (outcome) => {
                if (outcome === "kept_warm") {
                    if (this.#destroyed) {
                        connection.terminate();
                    }
                    return;
                }
                // A session stopped before it answered any prompt may never have been saved; the
                // next run opens a new one and replays the conversation rather than lose its start.
                this.#forgetUnkeptRecord();
            },
            () => {
                if (this.#connection === connection) {
                    this.#connection = undefined;
                    this.#acpSessionId = undefined;
                    this.#cwd = undefined;
                    this.#applied.clear();
                    this.#advertised = undefined;
                }
                connection.terminate();
                this.#forgetUnkeptRecord();
            },
        );
    }

    /** Drop where the conversation stands in a session its agent may not have kept. */
    #forgetUnkeptRecord(): void {
        this.#unkeptRecord = undefined;
    }

    #withdrawAsks(): void {
        for (const ask of this.#asks) ask.abort();
        this.#asks.clear();
    }

    #abandonTurn(): void {
        // The agent stops waiting on what it asked; each open question is withdrawn.
        this.#withdrawAsks();
        const turn = this.#turn;
        this.#turn = undefined;
        if (turn === undefined) return;
        for (const call of turn.awaiting.values()) {
            call.resolve({
                content: [{ type: "text", text: "The Happy turn was cancelled." }],
                isError: true,
            });
        }
        turn.awaiting.clear();
    }

    async #commit(messages: readonly SessionMessage[]): Promise<void> {
        if (this.#acpSessionId === undefined || this.#cwd === undefined) return;
        const inputs = inputMessages(messages);
        const checkpoint: ForeignTurnCheckpointInput = {
            nativeSessionId: this.#acpSessionId,
            cwd: this.#cwd,
            consumed: inputs.length,
            fingerprint: transcriptFingerprint(inputs),
        };
        // Stored once the agent is known to keep the session; until then it lives only in memory.
        if (this.#acpSessionId === this.#keptSessionId) {
            this.#unkeptRecord = undefined;
            await this.#ledger.recordTurn(checkpoint, { persist: true });
        } else {
            this.#unkeptRecord = checkpoint;
        }
    }

    /**
     * The agent's own permission system asks before acting. A call of a bridged Happy tool goes
     * ahead in every mode: Happy runs it under the conversation's own permission mode, sandbox and
     * reviewer when it arrives, as it runs its own loop's calls, so asking first would only ask
     * twice. Otherwise Read only refuses and Full access allows without asking anyone, and in
     * Workspace write and Auto the ask goes to `callbacks.requestPermission` (or legacy
     * `askPermission`): in Auto, Happy's own reviewer first, and otherwise the person.
     */
    async #answerPermission(
        params: acp.RequestPermissionRequest,
    ): Promise<acp.RequestPermissionResponse> {
        const environment = this.#environment;
        const mode = environment?.permissionMode;
        if (this.#isHappyToolCall(params)) return pick(params, "allow_once");
        if (mode === "read_only") return pick(params, "deny");
        if (mode === "full_access") {
            // Once when it can, else for the session: Full access never refuses for want of it.
            const once = params.options.some((option) => option.kind === "allow_once");
            return pick(params, once ? "allow_once" : "allow_for_session");
        }
        const ask =
            environment?.callbacks?.requestPermission ??
            this.#options.callbacks?.requestPermission ??
            environment?.askPermission;
        if (ask === undefined) return pick(params, "deny");
        // A stopped or finished turn has nobody to ask on its behalf.
        if (this.#turn === undefined) return pick(params, "cancelled");
        const withdrawn = new AbortController();
        this.#asks.add(withdrawn);
        try {
            const answer = await ask(
                {
                    action: permissionAction(params.toolCall),
                    allowForSession: params.options.some(
                        (option) => option.kind === "allow_always",
                    ),
                },
                withdrawn.signal,
            );
            return withdrawn.signal.aborted ? pick(params, "cancelled") : pick(params, answer);
        } catch {
            return pick(params, withdrawn.signal.aborted ? "cancelled" : "deny");
        } finally {
            this.#asks.delete(withdrawn);
        }
    }

    /**
     * Whether the ask is about a call of one of the bridged tools, whose run Happy decides. The
     * name must be one the bridge serves exactly, so an ask the agent merely titled like a Happy
     * call, such as a command that starts with `Run mcp_happy_`, is answered as its own action.
     */
    #isHappyToolCall(params: acp.RequestPermissionRequest): boolean {
        const call = acpBridgedCallOfAsk(
            params.toolCall,
            params.toolCall._meta?.[ACP_BRIDGED_CALL_META],
        );
        if (call === undefined) return false;
        if (call === "description" || call.name === HARNESS_MCP_CALL_TOOL) return true;
        return this.#bridgedTools.some((tool) => McpToolBridge.toolName(tool) === call.name);
    }

    #usage(response: acp.PromptResponse | undefined, outputCharacters: number): SessionUsage {
        const reported = response?.usage ?? undefined;
        const output = reported?.outputTokens ?? Math.ceil(outputCharacters / 4);
        const input = this.#contextUsed > 0 ? this.#contextUsed : (reported?.inputTokens ?? 0);
        return {
            input,
            output,
            cacheRead: reported?.cachedReadTokens ?? 0,
            cacheWrite: reported?.cachedWriteTokens ?? 0,
            totalTokens: input + output,
        };
    }
}

function isAgentWorkUpdate(update: acp.SessionUpdate): boolean {
    switch (update.sessionUpdate) {
        case "agent_message_chunk":
        case "agent_thought_chunk":
        case "tool_call":
        case "tool_call_update":
        case "plan":
        case "plan_update":
        case "plan_removed":
            return true;
        default:
            return false;
    }
}

function resolveForkMethod(
    conn: AcpAgentConnection,
): ((params: acp.ForkSessionRequest) => Promise<acp.ForkSessionResponse>) | undefined {
    const fn = conn.forkSession ?? conn.unstable_forkSession;
    return fn === undefined ? undefined : (params) => fn.call(conn, params);
}

function mapAvailableCommands(
    commands: readonly acp.AvailableCommand[],
): readonly HarnessSlashCommand[] {
    const mapped: HarnessSlashCommand[] = [];
    for (const command of commands) {
        const name = command.name.replace(/^\/+/u, "").trim();
        if (name.length === 0) continue;
        const hint = command.input?.hint;
        mapped.push(
            Object.freeze({
                name,
                description: command.description,
                ...(hint !== undefined && hint.length > 0 ? { argumentHint: hint } : {}),
                hasArguments: command.input != null,
                source: "harness" as const,
            }),
        );
    }
    return Object.freeze(mapped);
}

function mapPlanUpdate(
    update:
        | (acp.Plan & { sessionUpdate: "plan" })
        | (acp.PlanUpdate & { sessionUpdate: "plan_update" })
        | (acp.PlanRemoved & { sessionUpdate: "plan_removed" }),
): HarnessPlanUpdate {
    if (update.sessionUpdate === "plan") {
        return {
            entries: update.entries.map((entry) => ({
                content: entry.content,
                status: entry.status,
                priority: entry.priority,
            })),
        };
    }
    if (update.sessionUpdate === "plan_removed") {
        return {
            planId: update.planId,
            removed: true,
            entries: [],
        };
    }
    const { plan } = update;
    if (plan.type === "items") {
        return {
            planId: plan.planId,
            entries: plan.entries.map((entry) => ({
                content: entry.content,
                status: entry.status,
                priority: entry.priority,
            })),
        };
    }
    if (plan.type === "markdown") {
        return {
            planId: plan.planId,
            explanation: plan.content,
            entries: [],
        };
    }
    return {
        planId: plan.planId,
        explanation: plan.uri,
        entries: [],
    };
}

/** Everything the foreign session consumes. Its own responses are never sent back to it. */
function inputMessages(messages: readonly SessionMessage[]): SessionMessage[] {
    return messages.filter((message) => message.role !== "assistant");
}

/**
 * What a continuing foreign session is sent: the input after the `consumed` it has seen. Its own
 * replies follow that input directly; a reply after any newer input came from somewhere else —
 * another account, harness or model the conversation was switched to — so everything up to the
 * last such reply is passed on as a transcript rather than lost.
 */
function acpDeltaPrompt(
    messages: readonly SessionMessage[],
    consumed: number,
    images: boolean,
): acp.ContentBlock[] {
    let start = 0;
    for (let seen = 0; start < messages.length && seen < consumed; start++) {
        if (messages[start]!.role !== "assistant") seen++;
    }
    while (start < messages.length && messages[start]!.role === "assistant") start++;
    const rest = messages.slice(start);
    const answered = rest.findLastIndex((message) => message.role === "assistant");
    if (answered === -1) return acpPromptFromMessages(rest, images);
    return acpCatchUpPrompt(rest.slice(0, answered + 1), rest.slice(answered + 1), images);
}

function images(connection: AcpConnection): boolean {
    return connection.init.agentCapabilities?.promptCapabilities?.image === true;
}

function errorDone(error: unknown, stderr: string): SessionEvent {
    const message = extractHarnessErrorText(error);
    const tail = stderr.trim().split("\n").slice(-5).join("\n");
    const providerError = acpProviderError(error);
    return {
        type: "done",
        state: "error",
        kind: harnessErrorKind(providerError),
        message: tail.length === 0 ? message : `${message}\n${tail}`,
        providerError,
    };
}

function createAbortWaiter<T>(
    signal: AbortSignal | undefined,
    sentinel: T,
): { readonly promise: Promise<T>; readonly dispose: () => void } {
    if (signal === undefined) {
        return { promise: new Promise<T>(() => undefined), dispose: () => undefined };
    }
    if (signal.aborted) {
        return { promise: Promise.resolve(sentinel), dispose: () => undefined };
    }
    let onAbort: (() => void) | undefined;
    const promise = new Promise<T>((resolve) => {
        onAbort = () => resolve(sentinel);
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

function isExistingDirectory(path: string): boolean {
    if (path.length === 0) return false;
    try {
        return statSync(path).isDirectory();
    } catch {
        return false;
    }
}

async function raceWithAbort<T>(
    promise: Promise<T>,
    signal: AbortSignal | undefined,
    message: string,
): Promise<T> {
    if (signal === undefined) return await promise;
    if (signal.aborted) {
        void promise.catch(() => undefined);
        throw new Error(message);
    }
    let onAbort: (() => void) | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                onAbort = () => reject(new Error(message));
                signal.addEventListener("abort", onAbort, { once: true });
            }),
        ]);
    } finally {
        if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
    }
}

async function settleWithin(promise: Promise<unknown>, ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
        await Promise.race([
            promise.catch(() => undefined),
            new Promise<void>((resolve) => {
                timer = setTimeout(resolve, ms);
                timer.unref();
            }),
        ]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}

/**
 * The agent's option for an answer, or a cancelled outcome when it offers none that fits. A
 * refusal's reason travels in `_meta` for a driver that can tell its model.
 */
function pick(
    params: acp.RequestPermissionRequest,
    decision: AcpPermissionAnswer | AcpPermissionRefusal,
): acp.RequestPermissionResponse {
    if (typeof decision !== "string") {
        const refused = pick(params, decision.answer);
        return { ...refused, _meta: { [ACP_REFUSAL_REASON_META]: decision.reason } };
    }
    const answer = decision;
    if (answer === "cancelled") return { outcome: { outcome: "cancelled" } };
    const kinds: readonly acp.PermissionOptionKind[] =
        answer === "allow_for_session"
            ? ["allow_always", "allow_once"]
            : answer === "allow_once"
              ? ["allow_once"]
              : ["reject_once", "reject_always"];
    for (const kind of kinds) {
        const option = params.options.find((candidate) => candidate.kind === kind);
        if (option !== undefined) {
            return { outcome: { outcome: "selected", optionId: option.optionId } };
        }
    }
    return { outcome: { outcome: "cancelled" } };
}

/** The action an ask is about, as the agent described it; a long input is cut short. */
function permissionAction(toolCall: acp.ToolCallUpdate): string {
    const title = toolCall.title?.trim();
    const raw =
        toolCall.rawInput === undefined || toolCall.rawInput === null
            ? undefined
            : JSON.stringify(toolCall.rawInput);
    const input =
        raw !== undefined && raw.length > MAX_ACTION_INPUT
            ? `${raw.slice(0, MAX_ACTION_INPUT)}… (${raw.length - MAX_ACTION_INPUT} more characters not shown)`
            : raw;
    const text = [title, input].filter((part) => part !== undefined && part.length > 0).join("\n");
    return text.length === 0 ? "An action the agent did not describe." : text;
}
