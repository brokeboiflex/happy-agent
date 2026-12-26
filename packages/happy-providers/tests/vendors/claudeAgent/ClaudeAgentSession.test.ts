import { randomUUID, type UUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
    ElicitationRequest,
    ElicitationResult,
    Options,
    PermissionMode,
    PermissionResult,
    Query,
    RewindFilesResult,
    SDKMessage,
    SDKResultMessage,
    SDKSessionInfo,
    SDKUserMessage,
    SessionMessage as SdkSessionMessage,
    SlashCommand,
} from "@anthropic-ai/claude-agent-sdk";
import { Type } from "@sinclair/typebox";
import { createRootContext, withLifetime } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
    deriveHarnessCapabilities,
    type HarnessCallbacks,
    type HarnessPermissionQuestion,
    type HarnessPlanUpdate,
    type HarnessSlashCommand,
    type HarnessUserInputRequest,
} from "@/core/HarnessPorts.js";
import type { ProviderUsage } from "@/core/ProviderUsage.js";
import { assistantMessageFromEvents } from "@/core/SessionAssistantMessageAccumulator.js";
import type { SessionMessage } from "@/core/SessionContext.js";
import type { SessionEvent } from "@/core/SessionEvent.js";
import type { SessionTool } from "@/core/SessionTool.js";
import {
    ForeignSessionLedger,
    transcriptFingerprint,
    type ProcessTreeSnapshot,
} from "@/harness/index.js";
import {
    ClaudeAgentProvider,
    type ClaudeAgentPermissionMode,
    type ClaudeAgentProviderOptions,
    type ClaudeAgentSdkRuntime,
    type ClaudeTurnEnvironment,
} from "@/vendors/claudeAgent/ClaudeAgentProvider.js";
import type { ClaudeAgentSession } from "@/vendors/claudeAgent/ClaudeAgentSession.js";
import { AsyncInputQueue } from "@/vendors/claudeAgent/impl/AsyncInputQueue.js";

const tempDirs: string[] = [];
const sessionsToDestroy: ClaudeAgentSession[] = [];

afterEach(async () => {
    while (sessionsToDestroy.length > 0) {
        await sessionsToDestroy.pop()!.destroy();
    }
    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
});

function createTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "claude-agent-session-test-"));
    tempDirs.push(dir);
    return dir;
}

function makeCtx(signal?: AbortSignal) {
    const root = createRootContext().named("claude-agent-test");
    return signal === undefined ? root : withLifetime(root, signal);
}

interface FakeQueryController {
    readonly sessionId: string;
    readonly options: Options;
    readonly receivedInputs: SDKUserMessage[];
    readonly setModelCalls: Array<string | undefined>;
    readonly applyFlagSettingsCalls: Array<Record<string, unknown>>;
    readonly setPermissionModeCalls: PermissionMode[];
    readonly rewindFilesCalls: Array<{
        readonly userMessageId: string;
        readonly dryRun: boolean | undefined;
    }>;
    readonly interruptCalls: number[];
    closed: boolean;
    supportedCommandsList: SlashCommand[];
    rewindFilesHandler: (
        userMessageId: string,
        options?: { dryRun?: boolean },
    ) => Promise<RewindFilesResult>;
    interruptHandler?: () => Promise<void>;
    emit(message: SDKMessage): void;
    fail(error: Error): void;
    end(): void;
    nextInput(): Promise<SDKUserMessage>;
}

function createFakeQuery(
    params: {
        readonly prompt: string | AsyncIterable<SDKUserMessage>;
        readonly options?: Options;
    },
    defaults?: {
        readonly initialCommands?: SlashCommand[];
        readonly rewindFiles?: (
            userMessageId: string,
            options?: { dryRun?: boolean },
        ) => Promise<RewindFilesResult>;
        readonly onInput?: (message: SDKUserMessage, controller: FakeQueryController) => void;
    },
): { readonly query: Query; readonly controller: FakeQueryController } {
    const options = params.options ?? {};
    const sessionId = options.resume ?? options.sessionId ?? randomUUID();
    const outQueue = new AsyncInputQueue<SDKMessage>();
    let fatalError: Error | undefined;
    const receivedInputs: SDKUserMessage[] = [];
    const inputWaiters: Array<(message: SDKUserMessage) => void> = [];
    const setModelCalls: Array<string | undefined> = [];
    const applyFlagSettingsCalls: Array<Record<string, unknown>> = [];
    const setPermissionModeCalls: PermissionMode[] = [];
    const rewindFilesCalls: Array<{
        readonly userMessageId: string;
        readonly dryRun: boolean | undefined;
    }> = [];
    const interruptCalls: number[] = [];

    const controller: FakeQueryController = {
        sessionId,
        options,
        receivedInputs,
        setModelCalls,
        applyFlagSettingsCalls,
        setPermissionModeCalls,
        rewindFilesCalls,
        interruptCalls,
        closed: false,
        supportedCommandsList: defaults?.initialCommands ?? [],
        rewindFilesHandler:
            defaults?.rewindFiles ??
            (async () => ({
                canRewind: true,
                filesChanged: [],
                insertions: 0,
                deletions: 0,
            })),
        emit(message) {
            outQueue.push(message);
        },
        fail(error) {
            fatalError = error;
            outQueue.close();
        },
        end() {
            outQueue.close();
        },
        nextInput() {
            return new Promise<SDKUserMessage>((resolve) => {
                inputWaiters.push(resolve);
            });
        },
    };

    // Consume streaming prompt inputs in background.
    if (typeof params.prompt !== "string") {
        void (async () => {
            for await (const message of params.prompt as AsyncIterable<SDKUserMessage>) {
                receivedInputs.push(message);
                const waiter = inputWaiters.shift();
                if (waiter !== undefined) waiter(message);
                defaults?.onInput?.(message, controller);
            }
        })();
    }

    async function* generateMessages(): AsyncGenerator<SDKMessage, void> {
        for await (const message of outQueue) {
            yield message;
        }
        if (fatalError !== undefined) {
            throw fatalError;
        }
    }

    const gen = generateMessages();
    const fakeQuery = {
        next: (...args: [] | [unknown]) => gen.next(...args),
        return: (value?: void | PromiseLike<void>) => gen.return(value as void),
        throw: (err?: unknown) => gen.throw(err),
        [Symbol.asyncIterator]() {
            return this;
        },
        async interrupt() {
            interruptCalls.push(Date.now());
            if (controller.interruptHandler !== undefined) {
                await controller.interruptHandler();
            }
            return undefined;
        },
        async setPermissionMode(mode: PermissionMode) {
            setPermissionModeCalls.push(mode);
        },
        async setModel(model?: string) {
            setModelCalls.push(model);
            if (model === "refused") throw new Error("API error: 429 · model not changed");
        },
        async applyFlagSettings(settings: Record<string, unknown>) {
            applyFlagSettingsCalls.push(settings);
        },
        async supportedCommands() {
            return [...controller.supportedCommandsList];
        },
        async rewindFiles(userMessageId: string, opts?: { dryRun?: boolean }) {
            rewindFilesCalls.push({ userMessageId, dryRun: opts?.dryRun });
            return await controller.rewindFilesHandler(userMessageId, opts);
        },
        close() {
            controller.closed = true;
            outQueue.close();
        },
    } as unknown as Query;

    return { query: fakeQuery, controller };
}

function makeStreamMessageStart(
    sessionId: string,
    usage: {
        input_tokens: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
    },
): SDKMessage {
    return {
        type: "stream_event",
        parent_tool_use_id: null,
        uuid: randomUUID(),
        session_id: sessionId,
        event: {
            type: "message_start",
            message: {
                id: `msg_${randomUUID()}`,
                type: "message",
                role: "assistant",
                model: "claude-sonnet-4-5",
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: {
                    input_tokens: usage.input_tokens,
                    output_tokens: 1,
                    cache_read_input_tokens: usage.cache_read_input_tokens ?? 0,
                    cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0,
                },
            },
        },
    } as unknown as SDKMessage;
}

function makeTextDelta(
    sessionId: string,
    text: string,
    parentToolUseId: string | null = null,
): SDKMessage {
    return {
        type: "stream_event",
        parent_tool_use_id: parentToolUseId,
        uuid: randomUUID(),
        session_id: sessionId,
        event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text },
        },
    } as unknown as SDKMessage;
}

function makeThinkingDelta(sessionId: string, thinking: string): SDKMessage {
    return {
        type: "stream_event",
        parent_tool_use_id: null,
        uuid: randomUUID(),
        session_id: sessionId,
        event: {
            type: "content_block_delta",
            index: 0,
            delta: { type: "thinking_delta", thinking },
        },
    } as unknown as SDKMessage;
}

function makeAssistantMessage(
    sessionId: string,
    content: unknown[],
    options?: { readonly uuid?: UUID; readonly parentToolUseId?: string | null },
): SDKMessage {
    return {
        type: "assistant",
        uuid: options?.uuid ?? randomUUID(),
        session_id: sessionId,
        parent_tool_use_id: options?.parentToolUseId ?? null,
        message: {
            id: `msg_${randomUUID()}`,
            type: "message",
            role: "assistant",
            model: "claude-sonnet-4-5",
            content,
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: { input_tokens: 10, output_tokens: 5 },
        },
    } as unknown as SDKMessage;
}

function makeUserToolResultMessage(
    sessionId: string,
    toolUseId: string,
    content: string,
    options?: {
        readonly uuid?: UUID;
        readonly isError?: boolean;
        readonly parentToolUseId?: string | null;
    },
): SDKMessage {
    return {
        type: "user",
        uuid: options?.uuid ?? randomUUID(),
        session_id: sessionId,
        parent_tool_use_id: options?.parentToolUseId ?? null,
        message: {
            role: "user",
            content: [
                {
                    type: "tool_result",
                    tool_use_id: toolUseId,
                    content,
                    ...(options?.isError === true ? { is_error: true } : {}),
                },
            ],
        },
    } as unknown as SDKMessage;
}

function makeSuccessResult(
    sessionId: string,
    overrides?: Partial<Extract<SDKResultMessage, { subtype: "success" }>>,
): SDKMessage {
    return {
        type: "result",
        subtype: "success",
        duration_ms: 100,
        duration_api_ms: 80,
        is_error: false,
        num_turns: 1,
        result: "ok",
        stop_reason: "end_turn",
        total_cost_usd: 0.01,
        usage: {
            input_tokens: 100,
            output_tokens: 25,
            cache_read_input_tokens: 500,
            cache_creation_input_tokens: 50,
            server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
            service_tier: "standard",
            cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
        },
        modelUsage: {},
        permission_denials: [],
        uuid: randomUUID(),
        session_id: sessionId,
        ...overrides,
    } as unknown as SDKMessage;
}

function makeErrorResult(
    sessionId: string,
    errors: string[],
    subtype: "error_during_execution" | "error_max_turns" = "error_during_execution",
): SDKMessage {
    return {
        type: "result",
        subtype,
        duration_ms: 50,
        duration_api_ms: 0,
        is_error: true,
        num_turns: 0,
        stop_reason: null,
        total_cost_usd: 0,
        usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 },
            service_tier: "standard",
            cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
        },
        modelUsage: {},
        permission_denials: [],
        errors,
        uuid: randomUUID(),
        session_id: sessionId,
    } as unknown as SDKMessage;
}

async function collectEvents(stream: AsyncIterable<SessionEvent>): Promise<SessionEvent[]> {
    const events: SessionEvent[] = [];
    for await (const event of stream) {
        events.push(event);
    }
    return events;
}

function createProvider(
    stateDirectory: string,
    envResolver: () => ClaudeTurnEnvironment,
    sdk: Partial<ClaudeAgentSdkRuntime>,
    extra?: Partial<ClaudeAgentProviderOptions>,
): ClaudeAgentProvider {
    return new ClaudeAgentProvider({
        env: { TEST_CLAUDE_ENV: "1" },
        stateDirectory,
        environment: () => envResolver(),
        pathToClaudeCodeExecutable: "/fake/bin/claude",
        sdk,
        ...extra,
    });
}

describe("ClaudeAgentProvider & ClaudeAgentSession", () => {
    it("exposes closed capabilities, configures SDK options accurately, streams turns, and tracks checkpoints & usage", async () => {
        const stateDir = createTempDir();
        const cwd = createTempDir();
        const controllers: FakeQueryController[] = [];
        const accountUsages: ProviderUsage[] = [];
        const turn1AssistantUuid = randomUUID();
        const turn1ToolResultUuid = randomUUID();

        const provider = createProvider(
            stateDir,
            () => ({ cwd, permissionMode: "workspace_write" }),
            {
                query: (params) => {
                    const created = createFakeQuery(params, {
                        onInput: (input, ctrl) => {
                            expect(typeof input.uuid).toBe("string");
                            ctrl.emit(
                                makeStreamMessageStart(ctrl.sessionId, {
                                    input_tokens: 20,
                                    cache_read_input_tokens: 300,
                                    cache_creation_input_tokens: 40,
                                }),
                            );
                            ctrl.emit({
                                type: "rate_limit_event",
                                uuid: randomUUID(),
                                session_id: ctrl.sessionId,
                                rate_limit_info: {
                                    status: "allowed",
                                    rateLimitType: "five_hour",
                                    utilization: 0.42,
                                    resetsAt: 1_800_000_000,
                                },
                            } as SDKMessage);
                            ctrl.emit(makeThinkingDelta(ctrl.sessionId, "Let me check."));
                            ctrl.emit(makeTextDelta(ctrl.sessionId, "Running tests now."));
                            // Subagent output must be ignored for main-thread events and chain UUIDs.
                            ctrl.emit(makeTextDelta(ctrl.sessionId, "subagent noise", "parent_tu"));
                            ctrl.emit(
                                makeAssistantMessage(
                                    ctrl.sessionId,
                                    [
                                        { type: "thinking", thinking: "Let me check." },
                                        { type: "text", text: "Running tests now." },
                                        {
                                            type: "tool_use",
                                            id: "tu_bash_1",
                                            name: "Bash",
                                            input: { command: "pnpm test" },
                                        },
                                    ],
                                    { uuid: turn1AssistantUuid },
                                ),
                            );
                            ctrl.emit(
                                makeAssistantMessage(
                                    ctrl.sessionId,
                                    [{ type: "text", text: "subagent message" }],
                                    { parentToolUseId: "parent_tu" },
                                ),
                            );
                            ctrl.emit(
                                makeUserToolResultMessage(
                                    ctrl.sessionId,
                                    "tu_bash_1",
                                    "all green",
                                    {
                                        uuid: turn1ToolResultUuid,
                                    },
                                ),
                            );
                            ctrl.emit(makeTextDelta(ctrl.sessionId, " Done!"));
                            ctrl.emit(makeSuccessResult(ctrl.sessionId));
                        },
                    });
                    controllers.push(created.controller);
                    return created.query;
                },
            },
            { onAccountUsage: (usage) => accountUsages.push(usage) },
        );

        expect(provider.name).toBe("claude-code");
        expect(provider.inputTypes).toEqual(["text", "image"]);
        expect(provider.outputTypes).toEqual(["text"]);

        const tools: SessionTool[] = [
            {
                name: "read_board",
                parameters: Type.Object({}),
                autoReview: "never",
            },
            {
                name: "delete_board",
                parameters: Type.Object({}),
            },
        ];
        const session = await provider.session("conv-1", {
            instructions: "Stay concise.",
            tools,
        });
        sessionsToDestroy.push(session);

        expect(deriveHarnessCapabilities(session, provider)).toEqual({
            steering: "live",
            compaction: "handoff",
            rewind: {
                conversation: true,
                files: true,
                fileCoverage: "harness_tracked_tools",
                dryRun: true,
            },
            fork: true,
            nativeCommands: true,
            externalSessions: true,
        });

        const messages: SessionMessage[] = [
            { role: "user", content: [{ type: "text", text: "Run tests" }] },
        ];
        const events = await collectEvents(
            session.run(makeCtx(), {
                context: { instructions: "Stay concise.", messages },
                model: "claude-code/sonnet",
                effort: "high",
            }),
        );

        // Verify SDK configuration invariants.
        expect(controllers).toHaveLength(1);
        const ctrl = controllers[0]!;
        expect(ctrl.options.enableFileCheckpointing).toBe(true);
        expect(ctrl.options.includePartialMessages).toBe(true);
        expect(ctrl.options.allowDangerouslySkipPermissions).toBe(true);
        expect(ctrl.options.settingSources).toEqual(["user", "project", "local"]);
        expect(ctrl.options.systemPrompt).toEqual({ type: "preset", preset: "claude_code" });
        expect(ctrl.options.pathToClaudeCodeExecutable).toBe("/fake/bin/claude");
        expect(ctrl.options.env?.["TEST_CLAUDE_ENV"]).toBe("1");
        expect(ctrl.options.env?.["DISABLE_AUTO_COMPACT"]).toBeUndefined();
        expect(ctrl.options.env?.["DISABLE_TELEMETRY"]).toBe("1");
        expect(ctrl.options.allowedTools).toEqual(["mcp__happy__read_board"]);
        expect(ctrl.options.mcpServers?.["happy"]).toBeDefined();

        // Model, effort, and permission mode applied cleanly.
        expect(ctrl.options.model).toBe("sonnet");
        expect(ctrl.setModelCalls).toEqual([]);
        expect(ctrl.applyFlagSettingsCalls).toEqual([{ effortLevel: "high" }]);
        expect(ctrl.setPermissionModeCalls).toEqual(["acceptEdits"]);

        // Reconstructed assistant message has zero duplication and proper server tool block.
        const assembled = assistantMessageFromEvents(events);
        expect(assembled).toBeDefined();
        const textBlocks = assembled!.content.filter((b) => b.type === "text");
        expect(textBlocks.map((b) => b.text).join("")).toBe("Running tests now. Done!");
        const reasoningBlocks = assembled!.content.filter((b) => b.type === "reasoning");
        expect(reasoningBlocks.map((b) => b.text).join("")).toBe("Let me check.");
        const toolCall = assembled!.content.find((b) => b.type === "tool_call");
        expect(toolCall).toMatchObject({
            type: "tool_call",
            callId: "tu_bash_1",
            name: "execute",
            server: true,
        });

        // Token usage uses message_start context window (20 + 300 + 40 = 360) and output (25).
        const usageEvent = events.find((e) => e.type === "token_usage");
        expect(usageEvent).toEqual({
            type: "token_usage",
            usage: {
                input: 360,
                output: 25,
                cacheRead: 500,
                cacheWrite: 50,
                totalTokens: 385,
            },
        });
        expect(events.at(-1)).toEqual({
            type: "done",
            state: "normal",
            tokens: { input: 360, output: 25 },
            endTurn: true,
        });

        // Account rate limit callback fired.
        expect(accountUsages).toHaveLength(1);
        expect(accountUsages[0]?.windows.fiveHour?.usedPercent).toBe(42);

        // Checkpoint ledger captured BOTH prompt UUID and last chain message UUID.
        const checkpoint = session.ports.checkpoints!.latestCheckpoint();
        expect(checkpoint).toEqual({
            nativeSessionId: ctrl.sessionId,
            nativeUserMessageId: ctrl.receivedInputs[0]!.uuid,
            nativeTurnEndId: turn1ToolResultUuid,
            consumed: 1,
            fingerprint: transcriptFingerprint(messages),
        });
    });

    it("executes bridged Happy tools over real loopback McpToolBridge and continues the same turn", async () => {
        const stateDir = createTempDir();
        const cwd = createTempDir();
        const controllers: FakeQueryController[] = [];
        let bridgeResponseText = "";

        const provider = createProvider(stateDir, () => ({ cwd, permissionMode: "auto" }), {
            query: (params) => {
                const created = createFakeQuery(params, {
                    onInput: (_input, ctrl) => {
                        const happyServer = ctrl.options.mcpServers?.["happy"];
                        expect(happyServer).toBeDefined();
                        if (happyServer === undefined || !("url" in happyServer)) {
                            throw new Error("Expected HTTP MCP bridge server.");
                        }
                        void (async () => {
                            ctrl.emit(makeTextDelta(ctrl.sessionId, "Calling Happy tool..."));
                            // Call the real loopback HTTP MCP server exposed by McpToolBridge!
                            const response = await fetch(happyServer.url, {
                                method: "POST",
                                headers: {
                                    ...happyServer.headers,
                                    "content-type": "application/json",
                                    accept: "application/json, text/event-stream",
                                },
                                body: JSON.stringify({
                                    jsonrpc: "2.0",
                                    id: 1,
                                    method: "tools/call",
                                    params: {
                                        name: "lookup_ticket",
                                        arguments: { ticketId: "T-42" },
                                    },
                                }),
                            });
                            const body = (await response.json()) as {
                                result?: { content?: Array<{ text?: string }> };
                            };
                            bridgeResponseText = body.result?.content?.[0]?.text ?? "";
                            ctrl.emit(
                                makeTextDelta(
                                    ctrl.sessionId,
                                    `Ticket resolved: ${bridgeResponseText}`,
                                ),
                            );
                            ctrl.emit(makeSuccessResult(ctrl.sessionId));
                        })();
                    },
                });
                controllers.push(created.controller);
                return created.query;
            },
        });

        const session = await provider.session("conv-bridge", {
            instructions: "",
            tools: [
                {
                    name: "lookup_ticket",
                    description: "Lookup a ticket.",
                    parameters: Type.Object({ ticketId: Type.String() }),
                },
            ],
        });
        sessionsToDestroy.push(session);

        const messages: SessionMessage[] = [
            { role: "user", content: [{ type: "text", text: "Check T-42" }] },
        ];
        const firstEvents = await collectEvents(
            session.run(makeCtx(), { context: { instructions: "", messages } }),
        );
        expect(firstEvents.at(-1)?.type).toBe("done");
        expect(firstEvents.at(-1)).toMatchObject({ type: "done", state: "tool_call" });

        const firstAssembled = assistantMessageFromEvents(firstEvents)!;
        const callBlock = firstAssembled.content.find((b) => b.type === "tool_call");
        expect(callBlock).toBeDefined();
        expect(callBlock?.name).toBe("lookup_ticket");
        expect(callBlock?.server).toBeUndefined();
        expect(JSON.parse(callBlock!.arguments)).toEqual({ ticketId: "T-42" });

        // Agent Base executes the tool and resumes the exact same Claude turn with the tool result.
        const secondMessages: SessionMessage[] = [
            ...messages,
            firstAssembled,
            {
                role: "tool",
                callId: callBlock!.callId,
                content: [{ type: "text", text: "Status: Open" }],
            },
        ];
        const secondEvents = await collectEvents(
            session.run(makeCtx(), { context: { instructions: "", messages: secondMessages } }),
        );
        expect(bridgeResponseText).toBe("Status: Open");
        expect(controllers).toHaveLength(1);
        expect(secondEvents.at(-1)).toMatchObject({ type: "done", state: "normal", endTurn: true });
        const secondAssembled = assistantMessageFromEvents(secondEvents)!;
        expect(
            secondAssembled.content
                .filter((b) => b.type === "text")
                .map((b) => b.text)
                .join(""),
        ).toBe("Ticket resolved: Status: Open");
    });

    it("supports live mid-turn steering via SteeringPort and request.steered", async () => {
        const stateDir = createTempDir();
        const cwd = createTempDir();
        const controllers: FakeQueryController[] = [];

        const provider = createProvider(stateDir, () => ({ cwd }), {
            query: (params) => {
                const created = createFakeQuery(params);
                controllers.push(created.controller);
                return created.query;
            },
        });

        const session = await provider.session("conv-steer", { instructions: "", tools: [] });
        sessionsToDestroy.push(session);

        // Steering when idle returns false.
        expect(await session.ports.steering!.steer([{ type: "text", text: "too early" }])).toBe(
            false,
        );

        const steerController = new AbortController();
        const run1Messages: SessionMessage[] = [
            { role: "user", content: [{ type: "text", text: "Start work" }] },
        ];
        // 2. Agent Base request.steered pauses Happy response after streaming partial text
        // and delivers steering on the next run onto the same live turn.
        const run1Events: SessionEvent[] = [];
        const run1Stream = session.run(makeCtx(), {
            context: { instructions: "", messages: run1Messages },
            steered: steerController.signal,
        });
        const run1Consume = (async () => {
            for await (const event of run1Stream) {
                run1Events.push(event);
                if (event.type === "text_delta" && event.delta === "Partial ") {
                    steerController.abort();
                }
            }
        })();

        // Wait for initial prompt to arrive.
        await vi.waitFor(() => expect(controllers[0]?.receivedInputs).toHaveLength(1));
        const ctrl = controllers[0]!;

        // 1. Direct SteeringPort.steer injects a priority: "next" SDKUserMessage mid-turn.
        const steeredDirect = await session.ports.steering!.steer([
            { type: "text", text: "Direct steer note" },
        ]);
        expect(steeredDirect).toBe(true);
        await vi.waitFor(() => expect(ctrl.receivedInputs).toHaveLength(2));
        expect(ctrl.receivedInputs[1]?.priority).toBe("next");
        expect(ctrl.receivedInputs[1]?.uuid).toBeDefined();

        ctrl.emit(makeTextDelta(ctrl.sessionId, "Partial "));
        await run1Consume;
        expect(run1Events.at(-1)).toMatchObject({ type: "done", state: "normal" });
        expect((run1Events.at(-1) as { endTurn?: boolean }).endTurn).toBeUndefined();
        const run1Assembled = assistantMessageFromEvents(run1Events)!;
        expect(run1Assembled).toBeDefined();

        const run2Messages: SessionMessage[] = [
            ...run1Messages,
            run1Assembled,
            { role: "user", content: [{ type: "text", text: "Switch focus now" }] },
        ];
        const run2Promise = collectEvents(
            session.run(makeCtx(), { context: { instructions: "", messages: run2Messages } }),
        );
        await vi.waitFor(() => expect(ctrl.receivedInputs).toHaveLength(3));
        expect(ctrl.receivedInputs[2]?.priority).toBe("next");
        expect(ctrl.receivedInputs[2]?.message.content).toEqual([
            { type: "text", text: "Switch focus now" },
        ]);

        ctrl.emit(makeTextDelta(ctrl.sessionId, "Switched!"));
        ctrl.emit(makeSuccessResult(ctrl.sessionId));
        const run2Events = await run2Promise;
        expect(run2Events.at(-1)).toMatchObject({ type: "done", state: "normal", endTurn: true });
        expect(controllers).toHaveLength(1);
    });

    it("warm-stops an idle Claude process on cancel and fails closed when descendants remain or interrupt hangs", async () => {
        const stateDir = createTempDir();
        const cwd = createTempDir();
        const controllers: FakeQueryController[] = [];
        let snapshot: ProcessTreeSnapshot = {
            inspected: true,
            rootAlive: true,
            rootPgid: 4200,
            descendantPids: [],
            groups: [4200],
        };

        const provider = createProvider(
            stateDir,
            () => ({ cwd }),
            {
                query: (params) => {
                    const created = createFakeQuery(params);
                    created.controller.interruptHandler = async () => {
                        created.controller.emit(makeSuccessResult(created.controller.sessionId));
                    };
                    controllers.push(created.controller);
                    return created.query;
                },
            },
            {
                stopGraceMs: 80,
                inspectProcessTree: () => snapshot,
            },
        );

        const session = await provider.session("conv-warm-stop", { instructions: "", tools: [] });
        sessionsToDestroy.push(session);

        // Turn 1: abort cleanly with zero descendants -> kept_warm!
        const abort1 = new AbortController();
        const run1 = collectEvents(
            session.run(makeCtx(abort1.signal), {
                context: {
                    instructions: "",
                    messages: [{ role: "user", content: [{ type: "text", text: "Work 1" }] }],
                },
            }),
        );
        await vi.waitFor(() => expect(controllers[0]?.receivedInputs).toHaveLength(1));
        abort1.abort();
        const events1 = await run1;
        expect(events1.at(-1)).toEqual({ type: "done", state: "cancelled" });
        expect(controllers[0]!.interruptCalls).toHaveLength(1);
        expect(controllers[0]!.closed).toBe(false);

        // Turn 2: reuses the exact same warm Query!
        const messages2: SessionMessage[] = [
            { role: "user", content: [{ type: "text", text: "Work 1" }] },
            { role: "user", content: [{ type: "text", text: "Work 2" }] },
        ];
        const run2 = collectEvents(
            session.run(makeCtx(), { context: { instructions: "", messages: messages2 } }),
        );
        await vi.waitFor(() => expect(controllers[0]?.receivedInputs).toHaveLength(2));
        controllers[0]!.emit(makeTextDelta(controllers[0]!.sessionId, "Still warm!"));
        controllers[0]!.emit(makeSuccessResult(controllers[0]!.sessionId));
        const events2 = await run2;
        expect(controllers).toHaveLength(1);
        expect(events2.at(-1)).toMatchObject({ type: "done", state: "normal", endTurn: true });

        // Turn 3: lingering descendant PID remains after cancel -> fails closed and terminates!
        snapshot = {
            inspected: true,
            rootAlive: true,
            rootPgid: 4200,
            descendantPids: [4201],
            groups: [4200, 4201],
        };
        const abort3 = new AbortController();
        const messages3: SessionMessage[] = [
            ...messages2,
            assistantMessageFromEvents(events2)!,
            { role: "user", content: [{ type: "text", text: "Work 3" }] },
        ];
        const run3 = collectEvents(
            session.run(makeCtx(abort3.signal), {
                context: { instructions: "", messages: messages3 },
            }),
        );
        await vi.waitFor(() => expect(controllers[0]?.receivedInputs).toHaveLength(3));
        abort3.abort();
        const events3 = await run3;
        expect(events3.at(-1)).toEqual({ type: "done", state: "cancelled" });
        expect(controllers[0]!.closed).toBe(true);

        // Turn 4: starts a brand new resumed query after termination; test hung interrupt timeout!
        snapshot = {
            inspected: true,
            rootAlive: true,
            rootPgid: 5200,
            descendantPids: [],
            groups: [5200],
        };
        const abort4 = new AbortController();
        const messages4: SessionMessage[] = [
            ...messages3,
            { role: "user", content: [{ type: "text", text: "Work 4" }] },
        ];
        const run4 = collectEvents(
            session.run(makeCtx(abort4.signal), {
                context: { instructions: "", messages: messages4 },
            }),
        );
        await vi.waitFor(() => expect(controllers).toHaveLength(2));
        expect(controllers[1]!.options.resume).toBe(controllers[0]!.sessionId);
        // Simulate hung interrupt (never emits a result).
        controllers[1]!.interruptHandler = async () => {};
        await vi.waitFor(() => expect(controllers[1]?.receivedInputs).toHaveLength(1));
        abort4.abort();
        const events4 = await run4;
        expect(events4.at(-1)).toEqual({ type: "done", state: "cancelled" });
        expect(controllers[1]!.closed).toBe(true);
    });

    it("supports RewindPort dryRun, file rewind, conversation+both rewind with resumeSessionAt/resumeDropsTurn, and refusal recovery", async () => {
        const stateDir = createTempDir();
        const cwd = createTempDir();
        const controllers: FakeQueryController[] = [];
        const turn1EndUuid = randomUUID();
        const turn2EndUuid = randomUUID();
        let rejectDropsTurnOnce = true;
        let fileRewindResponse: RewindFilesResult = {
            canRewind: true,
            filesChanged: ["src/app.ts"],
            insertions: 4,
            deletions: 2,
            skippedLinks: 0,
        };

        const provider = createProvider(stateDir, () => ({ cwd }), {
            query: (params) => {
                const created = createFakeQuery(params, {
                    rewindFiles: async () => fileRewindResponse,
                    onInput: (input, ctrl) => {
                        if (ctrl.options.resumeDropsTurn !== undefined && rejectDropsTurnOnce) {
                            rejectDropsTurnOnce = false;
                            ctrl.emit(
                                makeErrorResult(ctrl.sessionId, [
                                    "Resume rejected by --resume-drops-turn: unexpected queued entry",
                                ]),
                            );
                            return;
                        }
                        const text =
                            typeof input.message.content === "string"
                                ? input.message.content
                                : input.message.content
                                      .map((b) => (b.type === "text" ? b.text : ""))
                                      .join("");
                        const endUuid = text.includes("Turn 1")
                            ? turn1EndUuid
                            : text.includes("Turn 2")
                              ? turn2EndUuid
                              : randomUUID();
                        ctrl.emit(makeTextDelta(ctrl.sessionId, `Reply to ${text}`));
                        ctrl.emit(
                            makeAssistantMessage(
                                ctrl.sessionId,
                                [{ type: "text", text: `Reply to ${text}` }],
                                { uuid: endUuid },
                            ),
                        );
                        ctrl.emit(makeSuccessResult(ctrl.sessionId));
                    },
                });
                controllers.push(created.controller);
                return created.query;
            },
        });

        const session = await provider.session("conv-rewind", { instructions: "", tools: [] });
        sessionsToDestroy.push(session);
        const rewind = session.ports.rewind!;

        // Empty session rewind fails cleanly.
        expect(await rewind.rewind(makeCtx(), { scope: "files", dryRun: true })).toMatchObject({
            ok: false,
            canRewind: false,
            fileCoverage: "harness_tracked_tools",
            filesRewound: false,
            conversationRewound: false,
        });

        // Turn 1
        const msg1: SessionMessage[] = [
            { role: "user", content: [{ type: "text", text: "Turn 1" }] },
        ];
        const ev1 = await collectEvents(
            session.run(makeCtx(), { context: { instructions: "", messages: msg1 } }),
        );
        const cp1 = session.ports.checkpoints!.latestCheckpoint()!;
        expect(cp1.nativeTurnEndId).toBe(turn1EndUuid);

        // Turn 2
        const msg2: SessionMessage[] = [
            ...msg1,
            assistantMessageFromEvents(ev1)!,
            { role: "user", content: [{ type: "text", text: "Turn 2" }] },
        ];
        await collectEvents(
            session.run(makeCtx(), { context: { instructions: "", messages: msg2 } }),
        );
        const cp2 = session.ports.checkpoints!.latestCheckpoint()!;
        expect(cp2.nativeTurnEndId).toBe(turn2EndUuid);
        expect(session.ports.checkpoints!.checkpoints()).toHaveLength(2);

        // 1. dryRun preview for scope: "both" does not mutate query or ledger.
        const preview = await rewind.rewind(makeCtx(), {
            checkpointId: turn1EndUuid,
            scope: "both",
            dryRun: true,
        });
        expect(preview).toEqual({
            ok: true,
            canRewind: true,
            filesChanged: ["src/app.ts"],
            insertions: 4,
            deletions: 2,
            skippedLinks: 0,
            fileCoverage: "harness_tracked_tools",
            conversationRewound: false,
            filesRewound: false,
        });
        expect(controllers[0]!.rewindFilesCalls).toEqual([
            { userMessageId: cp2.nativeUserMessageId!, dryRun: true },
        ]);
        expect(controllers[0]!.closed).toBe(false);
        expect(session.ports.checkpoints!.checkpoints()).toHaveLength(2);

        // 2. scope: "files" real rewind calls rewindFiles(dryRun: false) without rewinding chat.
        const filesOnly = await rewind.rewind(makeCtx(), {
            checkpointId: turn1EndUuid,
            scope: "files",
        });
        expect(filesOnly).toMatchObject({
            ok: true,
            canRewind: true,
            filesChanged: ["src/app.ts"],
            fileCoverage: "harness_tracked_tools",
            filesRewound: true,
            conversationRewound: false,
        });
        expect(controllers[0]!.closed).toBe(false);

        // 3. scope: "both" when file rewind fails reports honestly and keeps state atomic.
        fileRewindResponse = { canRewind: false, error: "File history unavailable on fork" };
        const failedBoth = await rewind.rewind(makeCtx(), {
            checkpointId: turn1EndUuid,
            scope: "both",
        });
        expect(failedBoth).toEqual({
            ok: false,
            canRewind: false,
            error: "File history unavailable on fork",
            fileCoverage: "harness_tracked_tools",
            conversationRewound: false,
            filesRewound: false,
        });
        expect(session.ports.checkpoints!.checkpoints()).toHaveLength(2);

        // 4. scope: "both" real rewind succeeds, closes live query, rewinds ledger, arms resumeSessionAt + resumeDropsTurn.
        fileRewindResponse = {
            canRewind: true,
            filesChanged: ["src/app.ts"],
            insertions: 1,
            deletions: 3,
        };
        const bothResult = await rewind.rewind(makeCtx(), {
            checkpointId: turn1EndUuid,
            scope: "both",
        });
        expect(bothResult).toEqual({
            ok: true,
            canRewind: true,
            filesChanged: ["src/app.ts"],
            insertions: 1,
            deletions: 3,
            fileCoverage: "harness_tracked_tools",
            conversationRewound: true,
            filesRewound: true,
        });
        expect(controllers[0]!.closed).toBe(true);
        expect(session.ports.checkpoints!.checkpoints()).toHaveLength(1);
        expect(session.ports.checkpoints!.latestCheckpoint()!.nativeTurnEndId).toBe(turn1EndUuid);

        // 5. Next turn sends resume + resumeSessionAt + resumeDropsTurn; when CLI refuses
        // `--resume-drops-turn`, recovers cleanly by retrying with resumeSessionAt alone!
        const msg3: SessionMessage[] = [
            ...msg1,
            assistantMessageFromEvents(ev1)!,
            { role: "user", content: [{ type: "text", text: "Turn 3 after rewind" }] },
        ];
        const ev3 = await collectEvents(
            session.run(makeCtx(), { context: { instructions: "", messages: msg3 } }),
        );
        expect(ev3.at(-1)).toMatchObject({ type: "done", state: "normal", endTurn: true });
        expect(controllers).toHaveLength(3);
        expect(controllers[1]!.options.resume).toBe(cp1.nativeSessionId);
        expect(controllers[1]!.options.resumeSessionAt).toBe(turn1EndUuid);
        expect(controllers[1]!.options.resumeDropsTurn).toBe(cp2.nativeUserMessageId);
        expect(controllers[2]!.options.resume).toBe(cp1.nativeSessionId);
        expect(controllers[2]!.options.resumeSessionAt).toBe(turn1EndUuid);
        expect(controllers[2]!.options.resumeDropsTurn).toBeUndefined();
        expect(
            assistantMessageFromEvents(ev3)!
                .content.filter((b) => b.type === "text")
                .map((b) => b.text)
                .join(""),
        ).toBe("Reply to Turn 3 after rewind");
    });

    it("starts Claude Code on the new model when the running one refuses the switch", async () => {
        const controllers: FakeQueryController[] = [];
        const cwd = createTempDir();
        const provider = createProvider(join(cwd, "state"), () => ({ cwd }), {
            query: (params) => {
                const { query, controller } = createFakeQuery(params, {
                    onInput: (_message, ctrl) => ctrl.emit(makeSuccessResult(ctrl.sessionId)),
                });
                controllers.push(controller);
                return query;
            },
        });
        const session = await provider.session("switch", { instructions: "", tools: [] });
        try {
            const messages: SessionMessage[] = [];
            for (const model of ["claude-code/sonnet", "claude-code/opus", "claude-code/refused"]) {
                messages.push({ role: "user", content: [{ type: "text", text: model }] });
                const events = await collectEvents(
                    session.run(makeCtx(), { context: { instructions: "", messages }, model }),
                );
                expect(events.at(-1)).toMatchObject({ type: "done", state: "normal" });
            }
            // The accepted switch keeps the process; the refused one resumes the same chat anew.
            expect(controllers.map(({ options }) => options.model)).toEqual(["sonnet", "refused"]);
            expect(controllers[0]!.setModelCalls).toEqual(["opus", "refused"]);
            expect(controllers[1]!.options.resume).toBe(controllers[0]!.sessionId);
        } finally {
            await session.destroy();
        }
    });

    it("falls back to fresh session replay when resumeSessionAt itself fails before output", async () => {
        const stateDir = createTempDir();
        const cwd = createTempDir();
        const controllers: FakeQueryController[] = [];
        const turn1EndUuid = randomUUID();

        const provider = createProvider(stateDir, () => ({ cwd }), {
            query: (params) => {
                const created = createFakeQuery(params, {
                    onInput: (_input, ctrl) => {
                        if (ctrl.options.resumeSessionAt !== undefined) {
                            ctrl.emit(
                                makeErrorResult(ctrl.sessionId, ["Session transcript missing"]),
                            );
                            return;
                        }
                        ctrl.emit(makeTextDelta(ctrl.sessionId, "Fresh reply"));
                        ctrl.emit(
                            makeAssistantMessage(
                                ctrl.sessionId,
                                [{ type: "text", text: "Fresh reply" }],
                                { uuid: turn1EndUuid },
                            ),
                        );
                        ctrl.emit(makeSuccessResult(ctrl.sessionId));
                    },
                });
                controllers.push(created.controller);
                return created.query;
            },
        });

        const session = await provider.session("conv-fallback", {
            instructions: "Be neat.",
            tools: [],
        });
        sessionsToDestroy.push(session);

        const msg1: SessionMessage[] = [
            { role: "user", content: [{ type: "text", text: "Hello" }] },
        ];
        const ev1 = await collectEvents(
            session.run(makeCtx(), { context: { instructions: "Be neat.", messages: msg1 } }),
        );
        await session.ports.rewind!.rewind(makeCtx(), {
            checkpointId: turn1EndUuid,
            scope: "conversation",
        });

        const msg2: SessionMessage[] = [
            ...msg1,
            assistantMessageFromEvents(ev1)!,
            { role: "user", content: [{ type: "text", text: "Next" }] },
        ];
        const ev2 = await collectEvents(
            session.run(makeCtx(), { context: { instructions: "Be neat.", messages: msg2 } }),
        );
        expect(ev2.at(-1)).toMatchObject({ type: "done", state: "normal", endTurn: true });
        expect(controllers).toHaveLength(3);
        expect(controllers[1]!.options.resumeSessionAt).toBe(turn1EndUuid);
        expect(controllers[2]!.options.resume).toBeUndefined();
        expect(controllers[2]!.options.sessionId).toBeDefined();
        const replayText = JSON.stringify(controllers[2]!.receivedInputs[0]!.message.content);
        expect(replayText).toContain("<happy-instructions>");
        expect(replayText).toContain("<conversation-so-far>");
        expect(replayText).toContain("Next");
    });

    it("supports ForkPort with upToMessageId and inheritsFileHistory: false", async () => {
        const stateDir = createTempDir();
        const cwd = createTempDir();
        const turn1EndUuid = randomUUID();
        const forkCalls: Array<{ readonly sessionId: string; readonly options: unknown }> = [];

        const provider = createProvider(stateDir, () => ({ cwd }), {
            query: (params) => {
                const created = createFakeQuery(params, {
                    onInput: (_input, ctrl) => {
                        ctrl.emit(
                            makeAssistantMessage(
                                ctrl.sessionId,
                                [{ type: "text", text: "Turn 1" }],
                                { uuid: turn1EndUuid },
                            ),
                        );
                        ctrl.emit(makeSuccessResult(ctrl.sessionId));
                    },
                });
                return created.query;
            },
            forkSession: async (sessionId, options) => {
                forkCalls.push({ sessionId, options });
                return { sessionId: "forked-session-999" };
            },
        });

        const session = await provider.session("conv-fork", { instructions: "", tools: [] });
        sessionsToDestroy.push(session);

        await collectEvents(
            session.run(makeCtx(), {
                context: {
                    instructions: "",
                    messages: [{ role: "user", content: [{ type: "text", text: "Start" }] }],
                },
            }),
        );

        const result = await session.ports.fork!.fork(makeCtx(), {
            upToCheckpointId: turn1EndUuid,
            title: "Exploration branch",
        });
        expect(result).toEqual({
            nativeSessionId: "forked-session-999",
            inheritsFileHistory: false,
        });
        expect(forkCalls).toEqual([
            {
                sessionId: session.ports.checkpoints!.latestCheckpoint()!.nativeSessionId,
                options: {
                    dir: cwd,
                    upToMessageId: turn1EndUuid,
                    title: "Exploration branch",
                },
            },
        ]);

        await expect(
            session.ports.fork!.fork(makeCtx(), { upToCheckpointId: "unknown-id" }),
        ).rejects.toThrow(/Unknown Claude checkpoint/);
    });

    it("supports ExternalSessionsPort pagination, filtering, and canonical transcript conversion", async () => {
        const stateDir = createTempDir();
        const listCalls: Array<unknown> = [];
        const sampleSessions: SDKSessionInfo[] = [
            {
                sessionId: "ext-1",
                summary: "Auto summary 1",
                customTitle: "Custom Title 1",
                lastModified: 1_700_000_200,
                createdAt: 1_700_000_000,
                cwd: "/workspace/repo",
            },
            {
                sessionId: "ext-2",
                summary: "Auto summary 2",
                lastModified: 1_700_000_100,
                cwd: "/workspace/repo",
            },
        ];
        const rawTranscript: SdkSessionMessage[] = [
            {
                type: "user",
                uuid: "u-1",
                session_id: "ext-1",
                parent_tool_use_id: null,
                parent_agent_id: null,
                message: {
                    role: "user",
                    content: [
                        { type: "text", text: "Inspect this screenshot" },
                        {
                            type: "image",
                            source: { type: "base64", media_type: "image/png", data: "AAAA" },
                        },
                    ],
                },
            },
            {
                type: "assistant",
                uuid: "a-1a",
                session_id: "ext-1",
                parent_tool_use_id: null,
                parent_agent_id: null,
                message: {
                    id: "msg_shared",
                    role: "assistant",
                    content: [
                        { type: "thinking", thinking: "Checking image", signature: "sig123" },
                    ],
                },
            },
            {
                type: "assistant",
                uuid: "a-1b",
                session_id: "ext-1",
                parent_tool_use_id: null,
                parent_agent_id: null,
                message: {
                    id: "msg_shared",
                    role: "assistant",
                    content: [
                        { type: "text", text: "Running grep" },
                        { type: "tool_use", id: "tu-1", name: "Grep", input: { pattern: "foo" } },
                    ],
                },
            },
            // Subagent entry must be omitted from top-level transcript.
            {
                type: "assistant",
                uuid: "a-sub",
                session_id: "ext-1",
                parent_tool_use_id: "tu-1",
                parent_agent_id: "sub-1",
                message: { id: "msg_sub", role: "assistant", content: "subagent internal" },
            },
            {
                type: "user",
                uuid: "u-tool",
                session_id: "ext-1",
                parent_tool_use_id: null,
                parent_agent_id: null,
                message: {
                    role: "user",
                    content: [
                        { type: "tool_result", tool_use_id: "tu-1", content: "src/a.ts:1:foo" },
                    ],
                },
            },
            {
                type: "assistant",
                uuid: "a-2",
                session_id: "ext-1",
                parent_tool_use_id: null,
                parent_agent_id: null,
                message: {
                    id: "msg_final",
                    role: "assistant",
                    content: [{ type: "text", text: "Found foo in src/a.ts." }],
                },
            },
        ];

        const provider = createProvider(stateDir, () => ({ cwd: "/workspace/repo" }), {
            listSessions: async (opts) => {
                listCalls.push(opts);
                return opts?.offset === 2 ? sampleSessions.slice(0, 1) : sampleSessions;
            },
            getSessionInfo: async (id) => sampleSessions.find((s) => s.sessionId === id),
            getSessionMessages: async (id) => (id === "ext-1" ? rawTranscript : []),
        });

        const page1 = await provider.externalSessions.list(makeCtx(), {
            cwd: "/workspace/repo",
            limit: 2,
            cursor: "0",
        });
        expect(listCalls[0]).toEqual({ dir: "/workspace/repo", limit: 2, offset: 0 });
        expect(page1.nextCursor).toBe("2");
        expect(page1.sessions[0]).toEqual({
            id: "ext-1",
            cwd: "/workspace/repo",
            title: "Custom Title 1",
            updatedAt: 1_700_000_200,
            createdAt: 1_700_000_000,
        });

        const page2 = await provider.externalSessions.list(makeCtx(), {
            cwd: "/workspace/repo",
            limit: 2,
            cursor: "2",
        });
        expect(page2.nextCursor).toBeNull();
        expect(page2.sessions).toHaveLength(1);

        await expect(
            provider.externalSessions.list(makeCtx(), { cursor: "not-a-number" }),
        ).rejects.toThrow(RangeError);

        expect(await provider.externalSessions.read(makeCtx(), "missing")).toBeUndefined();

        const transcript = await provider.externalSessions.read(makeCtx(), "ext-1", {
            cwd: "/workspace/repo",
        });
        expect(transcript).toBeDefined();
        expect(transcript!.summary.messageCount).toBe(4);
        expect(transcript!.messages).toEqual([
            {
                role: "user",
                content: [
                    { type: "text", text: "Inspect this screenshot" },
                    { type: "image", mimeType: "image/png", data: "AAAA" },
                ],
            },
            {
                role: "assistant",
                content: [
                    { type: "reasoning", text: "Checking image", reasoning: "sig123" },
                    { type: "text", text: "Running grep" },
                    {
                        type: "tool_call",
                        callId: "tu-1",
                        name: "Grep",
                        arguments: JSON.stringify({ pattern: "foo" }),
                    },
                ],
            },
            {
                role: "tool",
                callId: "tu-1",
                content: [{ type: "text", text: "src/a.ts:1:foo" }],
            },
            {
                role: "assistant",
                content: [{ type: "text", text: "Found foo in src/a.ts." }],
            },
        ]);
    });

    it("supports NativeCommandsPort initial load, live commands_changed push, and refresh without direct invoke bypass", async () => {
        const stateDir = createTempDir();
        const cwd = createTempDir();
        const controllers: FakeQueryController[] = [];
        const callbackUpdates: Array<readonly HarnessSlashCommand[]> = [];
        const subscriberUpdates: Array<readonly HarnessSlashCommand[]> = [];

        const provider = createProvider(
            stateDir,
            () => ({
                cwd,
                callbacks: {
                    onCommandsChanged: (cmds) => callbackUpdates.push(cmds),
                },
            }),
            {
                query: (params) => {
                    const created = createFakeQuery(params, {
                        initialCommands: [
                            { name: "review", description: "Review code", argumentHint: "<path>" },
                        ],
                        onInput: (_input, ctrl) => {
                            ctrl.emit(makeSuccessResult(ctrl.sessionId));
                        },
                    });
                    controllers.push(created.controller);
                    return created.query;
                },
            },
        );

        const session = await provider.session("conv-cmds", { instructions: "", tools: [] });
        sessionsToDestroy.push(session);
        const commandsPort = session.ports.commands!;
        const unsubscribe = commandsPort.subscribe((cmds) => subscriberUpdates.push(cmds));

        expect(commandsPort.list()).toEqual([]);

        await collectEvents(
            session.run(makeCtx(), {
                context: {
                    instructions: "",
                    messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
                },
            }),
        );

        await vi.waitFor(() => expect(commandsPort.list()).toHaveLength(1));
        expect(commandsPort.list()).toEqual([
            {
                name: "review",
                description: "Review code",
                argumentHint: "<path>",
                hasArguments: true,
                source: "harness",
            },
        ]);
        expect(callbackUpdates).toHaveLength(1);
        expect(subscriberUpdates).toHaveLength(1);

        // Live commands_changed push replaces catalog and notifies subscribers + callback.
        const ctrl = controllers[0]!;
        ctrl.emit({
            type: "system",
            subtype: "commands_changed",
            uuid: randomUUID(),
            session_id: ctrl.sessionId,
            commands: [
                { name: "/review", description: "Review code", argumentHint: "<path>" },
                { name: "clear", description: "Clear history", argumentHint: "" },
            ],
        } as SDKMessage);

        await vi.waitFor(() => expect(commandsPort.list()).toHaveLength(2));
        expect(commandsPort.list()[1]).toEqual({
            name: "clear",
            description: "Clear history",
            hasArguments: false,
            source: "harness",
        });
        expect(callbackUpdates).toHaveLength(2);

        // Unsubscribe stops further subscriber updates, while refresh updates list.
        unsubscribe();
        ctrl.supportedCommandsList = [
            { name: "deploy", description: "Deploy app", argumentHint: "<env>" },
        ];
        const refreshed = await commandsPort.refresh!(makeCtx());
        expect(refreshed).toHaveLength(1);
        expect(refreshed[0]?.name).toBe("deploy");
        expect(subscriberUpdates).toHaveLength(2);
        expect(callbackUpdates).toHaveLength(3);

        // NativeCommandsPort intentionally omits invoke() so slash commands run via session.run()
        // with full permission mode, streaming output, and checkpoints.
        expect(commandsPort.invoke).toBeUndefined();
        const slashEvents = await collectEvents(
            session.run(makeCtx(), {
                context: {
                    instructions: "",
                    messages: [
                        { role: "user", content: [{ type: "text", text: "Hi" }] },
                        { role: "user", content: [{ type: "text", text: "/deploy staging" }] },
                    ],
                },
            }),
        );
        expect(slashEvents.at(-1)).toMatchObject({ type: "done", state: "normal" });
        expect(ctrl.receivedInputs.at(-1)?.message.content).toEqual([
            { type: "text", text: "/deploy staging" },
        ]);
    });

    it("routes HarnessCallbacks: requestPermission, requestUserInput (onElicitation), and reportPlan (TodoWrite)", async () => {
        const stateDir = createTempDir();
        const cwd = createTempDir();
        const controllers: FakeQueryController[] = [];
        const permissionQuestions: HarnessPermissionQuestion[] = [];
        const userInputRequests: HarnessUserInputRequest[] = [];
        const planUpdates: HarnessPlanUpdate[] = [];
        let permissionMode: ClaudeAgentPermissionMode = "workspace_write";
        let nextPermissionAnswer: Awaited<
            ReturnType<NonNullable<HarnessCallbacks["requestPermission"]>>
        > = "allow_once";
        let nextElicitationAnswer: Awaited<
            ReturnType<NonNullable<HarnessCallbacks["requestUserInput"]>>
        > = {
            cancelled: false,
            answers: {
                env: ["staging"],
                confirm: ["true"],
                replicas: ["3"],
                tags: ["web", "api"],
            },
        };

        const provider = createProvider(
            stateDir,
            () => ({
                cwd,
                permissionMode,
                callbacks: {
                    requestPermission: async (question, signal) => {
                        permissionQuestions.push(question);
                        if (signal.aborted) return "cancelled";
                        return nextPermissionAnswer;
                    },
                    requestUserInput: async (request) => {
                        userInputRequests.push(request);
                        return nextElicitationAnswer;
                    },
                    reportPlan: (plan) => {
                        planUpdates.push(plan);
                    },
                },
            }),
            {
                query: (params) => {
                    const created = createFakeQuery(params);
                    controllers.push(created.controller);
                    return created.query;
                },
            },
        );

        const session = await provider.session("conv-callbacks", {
            instructions: "",
            tools: [{ name: "my_tool", parameters: Type.Object({}) }],
        });
        sessionsToDestroy.push(session);

        const runPromise = collectEvents(
            session.run(makeCtx(), {
                context: {
                    instructions: "",
                    messages: [
                        { role: "user", content: [{ type: "text", text: "Run callbacks" }] },
                    ],
                },
            }),
        );
        await vi.waitFor(() => expect(controllers[0]?.receivedInputs).toHaveLength(1));
        const ctrl = controllers[0]!;
        const canUseTool = ctrl.options.canUseTool!;
        const onElicitation = ctrl.options.onElicitation!;

        // 1. Bridged Happy tool with dynamic provenance is auto-allowed without prompting.
        const bridgedRes: PermissionResult | null = await canUseTool(
            "mcp__happy__my_tool",
            { a: 1 },
            {
                signal: new AbortController().signal,
                toolUseID: "tu_1",
                requestId: "req_1",
                mcpServer: { name: "happy", source: "dynamic" },
            },
        );
        expect(bridgedRes).toEqual({ behavior: "allow", updatedInput: { a: 1 } });
        expect(permissionQuestions).toHaveLength(0);

        // 2. Untrusted project MCP server spoofed as "happy" MUST still ask permission!
        nextPermissionAnswer = {
            answer: "deny",
            reason: "Untrusted server denied by Auto reviewer",
        };
        const spoofedRes = await canUseTool(
            "mcp__happy__my_tool",
            { a: 1 },
            {
                signal: new AbortController().signal,
                toolUseID: "tu_2",
                requestId: "req_2",
                mcpServer: { name: "happy", source: "project" },
            },
        );
        expect(spoofedRes).toEqual({
            behavior: "deny",
            message: "Untrusted server denied by Auto reviewer",
        });
        expect(permissionQuestions).toHaveLength(1);

        // 3. allow_for_session maps only safe allow rules & addDirectories with destination: "session".
        nextPermissionAnswer = "allow_for_session";
        const sessionGrantRes = await canUseTool(
            "Bash",
            { command: "pnpm test" },
            {
                signal: new AbortController().signal,
                toolUseID: "tu_3",
                requestId: "req_3",
                title: "Run pnpm test",
                suggestions: [
                    {
                        type: "addRules",
                        behavior: "allow",
                        destination: "userSettings",
                        rules: [{ toolName: "Bash", ruleContent: "pnpm test" }],
                    },
                    {
                        type: "setMode",
                        mode: "bypassPermissions",
                        destination: "userSettings",
                    },
                ],
            },
        );
        expect(sessionGrantRes).toEqual({
            behavior: "allow",
            updatedInput: { command: "pnpm test" },
            updatedPermissions: [
                {
                    type: "addRules",
                    behavior: "allow",
                    destination: "session",
                    rules: [{ toolName: "Bash", ruleContent: "pnpm test" }],
                },
            ],
        });
        expect(permissionQuestions[1]?.allowForSession).toBe(true);

        // 4. Aborted permission signal withdraws immediately.
        const withdrawnController = new AbortController();
        withdrawnController.abort();
        const withdrawnRes = await canUseTool(
            "Bash",
            { command: "echo hi" },
            {
                signal: withdrawnController.signal,
                toolUseID: "tu_4",
                requestId: "req_4",
            },
        );
        expect(withdrawnRes).toEqual({
            behavior: "deny",
            message: "The request was withdrawn before anyone answered it.",
        });

        // 5. onElicitation form mode -> requestUserInput -> typed ElicitationResult.
        const elicitationReq: ElicitationRequest = {
            serverName: "deploy-mcp",
            message: "Configure deployment",
            mode: "form",
            requestedSchema: {
                type: "object",
                properties: {
                    env: { type: "string", title: "Environment", enum: ["staging", "prod"] },
                    confirm: { type: "boolean", title: "Confirm" },
                    replicas: { type: "integer", title: "Replicas" },
                    tags: {
                        type: "array",
                        title: "Tags",
                        items: { enum: ["web", "api", "worker"] },
                    },
                },
            },
        };
        const elicitationRes = (await onElicitation(elicitationReq, {
            signal: new AbortController().signal,
            requestId: "elicit_1",
        })) as ElicitationResult;
        expect(userInputRequests).toHaveLength(1);
        expect(userInputRequests[0]?.questions).toHaveLength(4);
        expect(userInputRequests[0]?.questions[3]?.multiSelect).toBe(true);
        expect(elicitationRes).toEqual({
            action: "accept",
            content: {
                env: "staging",
                confirm: true,
                replicas: 3,
                tags: ["web", "api"],
            },
        });

        // 6. onElicitation cancelled -> action: "cancel".
        nextElicitationAnswer = { cancelled: true, answers: {} };
        const cancelledElicit = (await onElicitation(
            { serverName: "auth-mcp", message: "Sign in", mode: "url", url: "https://example.com" },
            { signal: new AbortController().signal, requestId: "elicit_2" },
        )) as ElicitationResult;
        expect(cancelledElicit).toEqual({ action: "cancel" });

        // 7. TodoWrite tool call emits reportPlan.
        ctrl.emit(
            makeAssistantMessage(ctrl.sessionId, [
                {
                    type: "tool_use",
                    id: "tu_todo_1",
                    name: "TodoWrite",
                    input: {
                        todos: [
                            {
                                id: "t1",
                                content: "Write adapter",
                                status: "completed",
                                priority: "high",
                            },
                            {
                                id: "t2",
                                content: "Run verification",
                                status: "in_progress",
                                priority: "medium",
                            },
                        ],
                    },
                },
            ]),
        );
        await vi.waitFor(() => expect(planUpdates).toHaveLength(1));
        expect(planUpdates[0]).toEqual({
            planId: "tu_todo_1",
            entries: [
                { id: "t1", content: "Write adapter", status: "completed", priority: "high" },
                {
                    id: "t2",
                    content: "Run verification",
                    status: "in_progress",
                    priority: "medium",
                },
            ],
        });

        ctrl.emit(makeSuccessResult(ctrl.sessionId));
        await runPromise;

        // Verify permission mode mapping across remaining modes (read_only -> plan, full_access -> bypassPermissions).
        permissionMode = "read_only";
        const r2 = collectEvents(
            session.run(makeCtx(), {
                context: {
                    instructions: "",
                    messages: [
                        { role: "user", content: [{ type: "text", text: "Run callbacks" }] },
                        { role: "user", content: [{ type: "text", text: "Check read only" }] },
                    ],
                },
            }),
        );
        await vi.waitFor(() => expect(ctrl.setPermissionModeCalls).toContain("plan"));
        const readOnlyDenied = await canUseTool(
            "Edit",
            { file_path: "a.ts" },
            { signal: new AbortController().signal, toolUseID: "tu_ro", requestId: "req_ro" },
        );
        expect(readOnlyDenied?.behavior).toBe("deny");
        ctrl.emit(makeSuccessResult(ctrl.sessionId));
        await r2;

        permissionMode = "full_access";
        const r3 = collectEvents(
            session.run(makeCtx(), {
                context: {
                    instructions: "",
                    messages: [
                        { role: "user", content: [{ type: "text", text: "Run callbacks" }] },
                        { role: "user", content: [{ type: "text", text: "Check read only" }] },
                        { role: "user", content: [{ type: "text", text: "Check full access" }] },
                    ],
                },
            }),
        );
        await vi.waitFor(() => expect(ctrl.setPermissionModeCalls).toContain("bypassPermissions"));
        const fullAllowed = await canUseTool(
            "Bash",
            { command: "ls" },
            { signal: new AbortController().signal, toolUseID: "tu_fa", requestId: "req_fa" },
        );
        expect(fullAllowed).toEqual({ behavior: "allow", updatedInput: { command: "ls" } });
        ctrl.emit(makeSuccessResult(ctrl.sessionId));
        await r3;
    });

    it("retries transient 429 rate limits before output and never retries permanent quota exhaustion", async () => {
        const stateDir = createTempDir();
        const cwd = createTempDir();
        let attempt = 0;

        const transientProvider = createProvider(
            stateDir,
            () => ({ cwd }),
            {
                query: (params) => {
                    const created = createFakeQuery(params, {
                        onInput: (_input, ctrl) => {
                            attempt++;
                            if (attempt === 1) {
                                ctrl.emit(
                                    makeSuccessResult(ctrl.sessionId, {
                                        is_error: true,
                                        api_error_status: 429,
                                        result: "429 Too Many Requests: transient burst",
                                    }),
                                );
                                return;
                            }
                            ctrl.emit(makeTextDelta(ctrl.sessionId, "Recovered!"));
                            ctrl.emit(makeSuccessResult(ctrl.sessionId));
                        },
                    });
                    return created.query;
                },
            },
            { rateLimitRetryDelaysMs: [1, 1] },
        );

        const s1 = await transientProvider.session("conv-429-transient", {
            instructions: "",
            tools: [],
        });
        sessionsToDestroy.push(s1);
        const events1 = await collectEvents(
            s1.run(makeCtx(), {
                context: {
                    instructions: "",
                    messages: [{ role: "user", content: [{ type: "text", text: "Ping" }] }],
                },
            }),
        );
        expect(attempt).toBe(2);
        expect(events1.filter((e) => e.type === "retrying")).toHaveLength(1);
        expect(events1.at(-1)).toMatchObject({ type: "done", state: "normal", endTurn: true });

        // Permanent 5-hour quota exhaustion must NEVER retry.
        let permanentCalls = 0;
        const permanentProvider = createProvider(
            createTempDir(),
            () => ({ cwd }),
            {
                query: (params) => {
                    const created = createFakeQuery(params, {
                        onInput: (_input, ctrl) => {
                            permanentCalls++;
                            ctrl.emit(
                                makeSuccessResult(ctrl.sessionId, {
                                    is_error: true,
                                    api_error_status: 429,
                                    result: "5-hour usage limit reached; resets at 5pm",
                                }),
                            );
                        },
                    });
                    return created.query;
                },
            },
            { rateLimitRetryDelaysMs: [1, 1] },
        );

        const s2 = await permanentProvider.session("conv-429-perm", {
            instructions: "",
            tools: [],
        });
        sessionsToDestroy.push(s2);
        const events2 = await collectEvents(
            s2.run(makeCtx(), {
                context: {
                    instructions: "",
                    messages: [{ role: "user", content: [{ type: "text", text: "Ping" }] }],
                },
            }),
        );
        expect(permanentCalls).toBe(1);
        expect(events2.filter((e) => e.type === "retrying")).toHaveLength(0);
        expect(events2.at(-1)).toMatchObject({ type: "done", state: "error" });
    });

    it("supports CheckpointPort.bindExternalSession() and CompactionPort handoff reset", async () => {
        const stateDir = createTempDir();
        const cwd = createTempDir();
        const controllers: FakeQueryController[] = [];

        const provider = createProvider(stateDir, () => ({ cwd }), {
            query: (params) => {
                const created = createFakeQuery(params, {
                    onInput: (input, ctrl) => {
                        const text =
                            typeof input.message.content === "string"
                                ? input.message.content
                                : input.message.content
                                      .map((b) => (b.type === "text" ? b.text : ""))
                                      .join("");
                        const reply = text.includes("Summarize this conversation")
                            ? "Compact summary: goal achieved."
                            : `Continued: ${text}`;
                        ctrl.emit(makeTextDelta(ctrl.sessionId, reply));
                        ctrl.emit(makeSuccessResult(ctrl.sessionId));
                    },
                });
                controllers.push(created.controller);
                return created.query;
            },
        });

        const session = await provider.session("conv-bind-compact", {
            instructions: "",
            tools: [],
        });
        sessionsToDestroy.push(session);

        const priorMessages: SessionMessage[] = [
            { role: "user", content: [{ type: "text", text: "Imported prompt" }] },
            { role: "assistant", content: [{ type: "text", text: "Imported answer" }] },
        ];
        const priorInputs = priorMessages.filter((m) => m.role !== "assistant");
        await session.ports.checkpoints!.bindExternalSession!(
            "imported-claude-session-777",
            cwd,
            priorInputs.length,
            transcriptFingerprint(priorInputs),
            {
                forkedFromSessionId: "source-claude-session-111",
                nativeTurnEndId: "imported-end-uuid",
            },
        );

        expect(session.ports.checkpoints!.latestCheckpoint()).toMatchObject({
            nativeSessionId: "imported-claude-session-777",
            nativeTurnEndId: "imported-end-uuid",
            forkedFromSessionId: "source-claude-session-111",
            consumed: 1,
        });

        // Next run resumes the bound external session with resumeSessionAt and sends ONLY the delta!
        const nextMessages: SessionMessage[] = [
            ...priorMessages,
            { role: "user", content: [{ type: "text", text: "Follow up" }] },
        ];
        const events = await collectEvents(
            session.run(makeCtx(), { context: { instructions: "", messages: nextMessages } }),
        );
        expect(events.at(-1)).toMatchObject({ type: "done", state: "normal", endTurn: true });
        expect(controllers[0]!.options.resume).toBe("imported-claude-session-777");
        expect(controllers[0]!.options.resumeSessionAt).toBe("imported-end-uuid");
        expect(controllers[0]!.receivedInputs[0]!.message.content).toEqual([
            { type: "text", text: "Follow up" },
        ]);

        // Persisted ledger preserves forkedFromSessionId provenance on subsequent turns.
        const persisted = new ForeignSessionLedger(stateDir, "conv-bind-compact");
        const loaded = await persisted.load();
        expect(loaded?.activeSessionId).toBe("imported-claude-session-777");
        expect(loaded?.forkedFromSessionId).toBe("source-claude-session-111");

        // Compaction produces handoff summary, closes old query, and clears ledger for fresh next turn.
        const compacted = await session.ports.compaction!.compact(makeCtx(), {
            context: {
                instructions: "Keep it brief.",
                messages: [
                    { role: "system", content: [{ type: "text", text: "System rule" }] },
                    ...nextMessages,
                ],
            },
        });
        expect(compacted.status).toBe("completed");
        if (compacted.status === "completed") {
            expect(compacted.summary).toBe("Compact summary: goal achieved.");
            expect(compacted.preservedMessages).toHaveLength(1);
            expect(compacted.context.messages).toEqual([
                { role: "system", content: [{ type: "text", text: "System rule" }] },
                {
                    role: "user",
                    content: [{ type: "text", text: "Compact summary: goal achieved." }],
                },
            ]);
        }
        expect(controllers[0]!.closed).toBe(true);
        expect(session.ports.checkpoints!.latestCheckpoint()).toBeUndefined();
    });

    it("supports file rewind & fork from persisted ledger on a restarted session, rejects unknown checkpoints, and handles TaskCreate/TaskUpdate, url elicitation, image inputs, max_turns, and post-output 429", async () => {
        const stateDir = createTempDir();
        const cwd = createTempDir();
        const turn1EndUuid = randomUUID();
        const controllers: FakeQueryController[] = [];
        const planUpdates: HarnessPlanUpdate[] = [];
        const forkCalls: Array<{ readonly sessionId: string; readonly options: unknown }> = [];

        const provider = createProvider(
            stateDir,
            () => ({
                cwd,
                permissionMode: "auto",
                callbacks: {
                    reportPlan: (plan) => planUpdates.push(plan),
                    requestUserInput: async (req) => ({
                        cancelled: false,
                        answers: {
                            [req.questions[0]!.id]: ["Decline"],
                        },
                    }),
                },
            }),
            {
                query: (params) => {
                    const created = createFakeQuery(params, {
                        rewindFiles: async (userMessageId, opts) => ({
                            canRewind: true,
                            filesChanged: [`restarted:${userMessageId}`],
                            insertions: opts?.dryRun ? 2 : 0,
                            deletions: 1,
                        }),
                        onInput: (input, ctrl) => {
                            const text = JSON.stringify(input.message.content);
                            if (text.includes("max-turns")) {
                                ctrl.emit(makeErrorResult(ctrl.sessionId, [], "error_max_turns"));
                                return;
                            }
                            if (text.includes("partial-then-429")) {
                                ctrl.emit(makeTextDelta(ctrl.sessionId, "Started output"));
                                ctrl.emit(
                                    makeSuccessResult(ctrl.sessionId, {
                                        is_error: true,
                                        api_error_status: 429,
                                        result: "429 Too Many Requests",
                                    }),
                                );
                                return;
                            }
                            ctrl.emit(
                                makeAssistantMessage(
                                    ctrl.sessionId,
                                    [
                                        {
                                            type: "tool_use",
                                            id: "tu_tc_1",
                                            name: "TaskCreate",
                                            input: {
                                                subject: "Ship adapter",
                                                description: "Build it",
                                            },
                                        },
                                        {
                                            type: "tool_use",
                                            id: "tu_tu_1",
                                            name: "TaskUpdate",
                                            input: { taskId: "1", status: "in_progress" },
                                        },
                                    ],
                                    { uuid: turn1EndUuid },
                                ),
                            );
                            ctrl.emit(makeSuccessResult(ctrl.sessionId));
                        },
                    });
                    controllers.push(created.controller);
                    return created.query;
                },
                forkSession: async (sessionId, options) => {
                    forkCalls.push({ sessionId, options });
                    return { sessionId: "forked-from-disk" };
                },
            },
            { rateLimitRetryDelaysMs: [1, 1] },
        );

        // First session runs one turn with an image attachment and TaskCreate/TaskUpdate.
        const session1 = await provider.session("conv-restart", { instructions: "", tools: [] });
        sessionsToDestroy.push(session1);
        const msg1: SessionMessage[] = [
            {
                role: "user",
                content: [
                    { type: "text", text: "Check image" },
                    { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
                ],
            },
        ];
        const ev1 = await collectEvents(
            session1.run(makeCtx(), { context: { instructions: "", messages: msg1 } }),
        );
        expect(ev1.at(-1)).toMatchObject({ type: "done", state: "normal", endTurn: true });
        expect(controllers[0]!.receivedInputs[0]!.message.content).toEqual([
            { type: "text", text: "Check image" },
            {
                type: "image",
                source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
            },
        ]);
        expect(planUpdates.at(-1)?.entries).toEqual([
            { id: "1", content: "Ship adapter", status: "in_progress" },
        ]);

        // Test URL elicitation Decline path.
        const urlResult = (await controllers[0]!.options.onElicitation!(
            {
                serverName: "oauth-mcp",
                message: "Authorize access",
                mode: "url",
                url: "https://auth.example.com",
            },
            { signal: new AbortController().signal, requestId: "elicit-url" },
        )) as ElicitationResult;
        // Turn is idle now so elicitation declines cleanly when no turn is active.
        expect(urlResult).toEqual({ action: "decline" });

        // Test error_max_turns -> done state "length".
        const evMaxTurns = await collectEvents(
            session1.run(makeCtx(), {
                context: {
                    instructions: "",
                    messages: [
                        ...msg1,
                        { role: "user", content: [{ type: "text", text: "max-turns" }] },
                    ],
                },
            }),
        );
        expect(evMaxTurns.at(-1)).toMatchObject({ type: "done", state: "length" });

        // Test 429 AFTER output has already streamed -> NEVER retries!
        const evPartial429 = await collectEvents(
            session1.run(makeCtx(), {
                context: {
                    instructions: "",
                    messages: [
                        ...msg1,
                        { role: "user", content: [{ type: "text", text: "max-turns" }] },
                        { role: "user", content: [{ type: "text", text: "partial-then-429" }] },
                    ],
                },
            }),
        );
        expect(evPartial429.filter((e) => e.type === "retrying")).toHaveLength(0);
        expect(evPartial429.at(-1)).toMatchObject({ type: "done", state: "error" });

        const savedCheckpoint = session1.ports.checkpoints!.checkpoints()[0]!;
        await session1.destroy();

        // Brand new session instance on the same conversation ID & stateDirectory (simulates restart).
        const session2 = await provider.session("conv-restart", { instructions: "", tools: [] });
        sessionsToDestroy.push(session2);

        // Unknown checkpoint fails closed instead of falling back to latest.
        expect(
            await session2.ports.rewind!.rewind(makeCtx(), {
                checkpointId: "does-not-exist",
                scope: "files",
                dryRun: true,
            }),
        ).toMatchObject({ ok: false, canRewind: false });

        // File rewind dryRun loads persisted ledger from disk and resumes query to preview files!
        const restartedPreview = await session2.ports.rewind!.rewind(makeCtx(), {
            checkpointId: turn1EndUuid,
            scope: "files",
            dryRun: true,
        });
        expect(restartedPreview).toMatchObject({
            ok: true,
            canRewind: true,
            filesChanged: [`restarted:${savedCheckpoint.nativeUserMessageId}`],
            insertions: 2,
            deletions: 1,
            fileCoverage: "harness_tracked_tools",
            filesRewound: false,
            conversationRewound: false,
        });

        // Fork also works cleanly from persisted ledger.
        const forked = await session2.ports.fork!.fork(makeCtx(), {
            upToCheckpointId: turn1EndUuid,
        });
        expect(forked).toEqual({
            nativeSessionId: "forked-from-disk",
            inheritsFileHistory: false,
        });
        expect(forkCalls[0]).toEqual({
            sessionId: savedCheckpoint.nativeSessionId,
            options: { dir: cwd, upToMessageId: turn1EndUuid },
        });
    });

    it("captures rootChild pid when sdk.query invokes spawnClaudeCodeProcess synchronously before returning", async () => {
        const stateDir = createTempDir();
        const cwd = createTempDir();
        const controllers: FakeQueryController[] = [];
        const inspectedPids: Array<number | undefined> = [];
        let spawnedPid: number | undefined;

        const provider = createProvider(
            stateDir,
            () => ({ cwd }),
            {
                query: (params) => {
                    const spawnAbort = new AbortController();
                    const child = params.options?.spawnClaudeCodeProcess?.({
                        command: process.execPath,
                        args: ["-e", "setInterval(() => {}, 10_000)"],
                        cwd,
                        env: { ...process.env },
                        signal: spawnAbort.signal,
                    });
                    spawnedPid = (child as { pid?: number } | undefined)?.pid;
                    const created = createFakeQuery(params);
                    created.controller.interruptHandler = async () => {
                        created.controller.emit(makeSuccessResult(created.controller.sessionId));
                    };
                    controllers.push(created.controller);
                    return created.query;
                },
            },
            {
                stopGraceMs: 200,
                inspectProcessTree: (rootPid) => {
                    inspectedPids.push(rootPid);
                    return {
                        inspected: rootPid !== undefined,
                        rootAlive: rootPid !== undefined,
                        ...(rootPid === undefined ? {} : { rootPgid: rootPid }),
                        descendantPids: [],
                        groups: rootPid === undefined ? [] : [rootPid],
                    };
                },
            },
        );

        const session = await provider.session("conv-sync-spawn", { instructions: "", tools: [] });
        sessionsToDestroy.push(session);

        const abort = new AbortController();
        const runPromise = collectEvents(
            session.run(makeCtx(abort.signal), {
                context: {
                    instructions: "",
                    messages: [{ role: "user", content: [{ type: "text", text: "Sync spawn" }] }],
                },
            }),
        );
        await vi.waitFor(() => expect(controllers[0]?.receivedInputs).toHaveLength(1));
        expect(spawnedPid).toBeTypeOf("number");
        abort.abort();

        const events = await runPromise;
        expect(events.at(-1)).toEqual({ type: "done", state: "cancelled" });
        expect(inspectedPids.length).toBeGreaterThanOrEqual(2);
        expect(inspectedPids.every((pid) => pid === spawnedPid)).toBe(true);
        expect(controllers[0]!.closed).toBe(false);
    });

    it("ignores synthetic API-error assistant messages for output and retries 429 cleanly, and ignores replay/error UUIDs and multi-block duplicates", async () => {
        const stateDir = createTempDir();
        const cwd = createTempDir();
        const syntheticErrorUuid = randomUUID();
        const replayUserUuid = randomUUID();
        const realAssistantUuid = randomUUID();
        let attempt = 0;

        const provider = createProvider(
            stateDir,
            () => ({ cwd }),
            {
                query: (params) => {
                    const created = createFakeQuery(params, {
                        onInput: (_input, ctrl) => {
                            attempt++;
                            if (attempt === 1) {
                                // Synthetic API-error assistant frame emitted before result.
                                ctrl.emit({
                                    ...makeAssistantMessage(
                                        ctrl.sessionId,
                                        [
                                            {
                                                type: "text",
                                                text: "API Error: 429 Too Many Requests",
                                            },
                                        ],
                                        { uuid: syntheticErrorUuid },
                                    ),
                                    error: "rate_limit",
                                } as SDKMessage);
                                ctrl.emit(
                                    makeSuccessResult(ctrl.sessionId, {
                                        is_error: true,
                                        api_error_status: 429,
                                        result: "API Error: 429 Too Many Requests",
                                    }),
                                );
                                return;
                            }
                            // Replay user message must NOT overwrite chain UUID.
                            ctrl.emit({
                                type: "user",
                                uuid: replayUserUuid,
                                session_id: ctrl.sessionId,
                                parent_tool_use_id: null,
                                isReplay: true,
                                message: { role: "user", content: "replayed prompt" },
                            } as unknown as SDKMessage);
                            // Stream text, then emit assistant message containing two text blocks.
                            ctrl.emit(makeTextDelta(ctrl.sessionId, "Recovered "));
                            ctrl.emit(makeTextDelta(ctrl.sessionId, "cleanly!"));
                            ctrl.emit(
                                makeAssistantMessage(
                                    ctrl.sessionId,
                                    [
                                        { type: "text", text: "Recovered " },
                                        { type: "text", text: "cleanly!" },
                                    ],
                                    { uuid: realAssistantUuid },
                                ),
                            );
                            // Trailing replay user message after real assistant must not override UUID.
                            ctrl.emit({
                                type: "user",
                                uuid: replayUserUuid,
                                session_id: ctrl.sessionId,
                                parent_tool_use_id: null,
                                isReplay: true,
                                message: { role: "user", content: "late replay" },
                            } as unknown as SDKMessage);
                            ctrl.emit(makeSuccessResult(ctrl.sessionId));
                        },
                    });
                    return created.query;
                },
            },
            { rateLimitRetryDelaysMs: [1, 1] },
        );

        const session = await provider.session("conv-synth-429", { instructions: "", tools: [] });
        sessionsToDestroy.push(session);

        const events = await collectEvents(
            session.run(makeCtx(), {
                context: {
                    instructions: "",
                    messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
                },
            }),
        );

        expect(attempt).toBe(2);
        expect(events.filter((e) => e.type === "retrying")).toHaveLength(1);
        expect(events.at(-1)).toMatchObject({ type: "done", state: "normal", endTurn: true });
        const text = assistantMessageFromEvents(events)!
            .content.filter((b) => b.type === "text")
            .map((b) => b.text)
            .join("");
        expect(text).toBe("Recovered cleanly!");
        expect(session.ports.checkpoints!.latestCheckpoint()?.nativeTurnEndId).toBe(
            realAssistantUuid,
        );
    });

    it("persists conversation rewind across restarts, avoids false resumeDropsTurn on consecutive rewinds, and honors pendingResume for slash-command messages through session.run", async () => {
        const stateDir = createTempDir();
        const cwd = createTempDir();
        const controllers: FakeQueryController[] = [];
        const endUuids = [randomUUID(), randomUUID(), randomUUID()];
        let turnCounter = 0;

        const makeSdk = (): Partial<ClaudeAgentSdkRuntime> => ({
            query: (params) => {
                const created = createFakeQuery(params, {
                    onInput: (_input, ctrl) => {
                        const uuid = endUuids[turnCounter] ?? randomUUID();
                        turnCounter++;
                        ctrl.emit(
                            makeAssistantMessage(
                                ctrl.sessionId,
                                [{ type: "text", text: `Reply ${turnCounter}` }],
                                { uuid },
                            ),
                        );
                        ctrl.emit(makeSuccessResult(ctrl.sessionId));
                    },
                });
                controllers.push(created.controller);
                return created.query;
            },
        });

        const provider1 = createProvider(stateDir, () => ({ cwd }), makeSdk());
        const session1 = await provider1.session("conv-double-rewind", {
            instructions: "",
            tools: [],
        });
        sessionsToDestroy.push(session1);

        const messages: SessionMessage[] = [];
        for (let i = 0; i < 3; i++) {
            messages.push({ role: "user", content: [{ type: "text", text: `Turn ${i}` }] });
            const ev = await collectEvents(
                session1.run(makeCtx(), { context: { instructions: "", messages: [...messages] } }),
            );
            messages.push(assistantMessageFromEvents(ev)!);
        }
        const checkpoints = session1.ports.checkpoints!.checkpoints();
        expect(checkpoints).toHaveLength(3);
        const sessionId = checkpoints[0]!.nativeSessionId;

        // First rewind: 2 -> 1 (dropping strictly 1 latest turn).
        await session1.ports.rewind!.rewind(makeCtx(), {
            checkpointId: endUuids[1]!,
            scope: "conversation",
        });

        // Restart into a fresh session instance before running next turn: must restore resumeSessionAt + resumeDropsTurn!
        await session1.destroy();
        const provider2 = createProvider(stateDir, () => ({ cwd }), makeSdk());
        const session2 = await provider2.session("conv-double-rewind", {
            instructions: "",
            tools: [],
        });
        sessionsToDestroy.push(session2);

        // Second consecutive rewind on restarted session: 1 -> 0 (2 turns dropped from transcript -> NO resumeDropsTurn!).
        await session2.ports.rewind!.rewind(makeCtx(), {
            checkpointId: endUuids[0]!,
            scope: "conversation",
        });

        // Restart AGAIN to verify persisted double-rewound ledger reconstructs resumeSessionAt WITHOUT resumeDropsTurn!
        await session2.destroy();
        const provider3 = createProvider(stateDir, () => ({ cwd }), makeSdk());
        const session3 = await provider3.session("conv-double-rewind", {
            instructions: "",
            tools: [],
        });
        sessionsToDestroy.push(session3);

        const postRestartMessages: SessionMessage[] = [
            messages[0]!,
            messages[1]!,
            { role: "user", content: [{ type: "text", text: "After restart" }] },
        ];
        await collectEvents(
            session3.run(makeCtx(), {
                context: { instructions: "", messages: postRestartMessages },
            }),
        );
        const resumedCtrl = controllers.at(-1)!;
        expect(resumedCtrl.options.resume).toBe(sessionId);
        expect(resumedCtrl.options.resumeSessionAt).toBe(endUuids[0]);
        expect(resumedCtrl.options.resumeDropsTurn).toBeUndefined();

        // Now test single rewind + restart + slash-command run() honoring pendingResume!
        const singleStateDir = createTempDir();
        const invokeControllers: FakeQueryController[] = [];
        const singleEndUuids = [randomUUID(), randomUUID()];
        let singleIdx = 0;
        const singleProvider = createProvider(singleStateDir, () => ({ cwd }), {
            query: (params) => {
                const created = createFakeQuery(params, {
                    onInput: (_input, ctrl) => {
                        const uuid = singleEndUuids[singleIdx] ?? randomUUID();
                        singleIdx++;
                        ctrl.emit(
                            makeAssistantMessage(ctrl.sessionId, [{ type: "text", text: "ok" }], {
                                uuid,
                            }),
                        );
                        ctrl.emit(makeSuccessResult(ctrl.sessionId));
                    },
                });
                invokeControllers.push(created.controller);
                return created.query;
            },
        });
        const sA = await singleProvider.session("conv-invoke-rewind", {
            instructions: "",
            tools: [],
        });
        sessionsToDestroy.push(sA);
        const mA: SessionMessage[] = [{ role: "user", content: [{ type: "text", text: "T1" }] }];
        const eA1 = await collectEvents(
            sA.run(makeCtx(), { context: { instructions: "", messages: mA } }),
        );
        const mB: SessionMessage[] = [
            ...mA,
            assistantMessageFromEvents(eA1)!,
            { role: "user", content: [{ type: "text", text: "T2" }] },
        ];
        await collectEvents(sA.run(makeCtx(), { context: { instructions: "", messages: mB } }));
        const cpB = sA.ports.checkpoints!.checkpoints()[1]!;
        await sA.ports.rewind!.rewind(makeCtx(), {
            checkpointId: singleEndUuids[0]!,
            scope: "conversation",
        });
        await sA.destroy();

        const sB = await singleProvider.session("conv-invoke-rewind", {
            instructions: "",
            tools: [],
        });
        sessionsToDestroy.push(sB);
        await collectEvents(
            sB.run(makeCtx(), {
                context: {
                    instructions: "",
                    messages: [
                        ...mA,
                        assistantMessageFromEvents(eA1)!,
                        { role: "user", content: [{ type: "text", text: "/status" }] },
                    ],
                },
            }),
        );
        const cmdCtrl = invokeControllers.at(-1)!;
        expect(cmdCtrl.options.resume).toBe(cpB.nativeSessionId);
        expect(cmdCtrl.options.resumeSessionAt).toBe(singleEndUuids[0]);
        expect(cmdCtrl.options.resumeDropsTurn).toBe(cpB.nativeUserMessageId);
    });

    it("preserves ForeignSessionLedger and closes live query cleanly on empty, tool_call, cancelled, and concurrent compaction", async () => {
        const stateDir = createTempDir();
        const cwd = createTempDir();
        const controllers: FakeQueryController[] = [];
        const turn1EndUuid = randomUUID();
        let compactBehavior: "empty" | "tool_call" | "hang" | "normal" = "normal";

        const provider = createProvider(
            stateDir,
            () => ({ cwd }),
            {
                query: (params) => {
                    const created = createFakeQuery(params, {
                        onInput: (input, ctrl) => {
                            const text = JSON.stringify(input.message.content);
                            if (text.includes("Summarize this conversation")) {
                                if (compactBehavior === "empty") {
                                    ctrl.emit(makeSuccessResult(ctrl.sessionId, { result: "" }));
                                    return;
                                }
                                if (compactBehavior === "tool_call") {
                                    const happyServer = ctrl.options.mcpServers?.["happy"];
                                    if (happyServer !== undefined && "url" in happyServer) {
                                        void fetch(happyServer.url, {
                                            method: "POST",
                                            headers: {
                                                ...happyServer.headers,
                                                "content-type": "application/json",
                                                accept: "application/json, text/event-stream",
                                            },
                                            body: JSON.stringify({
                                                jsonrpc: "2.0",
                                                id: 1,
                                                method: "tools/call",
                                                params: { name: "ping_tool", arguments: {} },
                                            }),
                                        }).catch(() => undefined);
                                    }
                                    return;
                                }
                                if (compactBehavior === "hang") {
                                    return;
                                }
                            }
                            ctrl.emit(makeTextDelta(ctrl.sessionId, "Normal answer"));
                            ctrl.emit(
                                makeAssistantMessage(
                                    ctrl.sessionId,
                                    [{ type: "text", text: "Normal answer" }],
                                    { uuid: text.includes("First") ? turn1EndUuid : randomUUID() },
                                ),
                            );
                            ctrl.emit(makeSuccessResult(ctrl.sessionId));
                        },
                    });
                    controllers.push(created.controller);
                    return created.query;
                },
            },
            { stopGraceMs: 50 },
        );

        const session = await provider.session("conv-compact-failures", {
            instructions: "",
            tools: [{ name: "ping_tool", parameters: Type.Object({}) }],
        });
        sessionsToDestroy.push(session);

        const msg1: SessionMessage[] = [
            { role: "user", content: [{ type: "text", text: "First turn" }] },
        ];
        const ev1 = await collectEvents(
            session.run(makeCtx(), { context: { instructions: "", messages: msg1 } }),
        );
        const origCheckpoint = session.ports.checkpoints!.latestCheckpoint()!;
        expect(origCheckpoint.nativeTurnEndId).toBe(turn1EndUuid);
        const origContext = {
            instructions: "",
            messages: [...msg1, assistantMessageFromEvents(ev1)!],
        };

        // 1. Empty summary compaction must NOT write a checkpoint and MUST close query.
        compactBehavior = "empty";
        const emptyRes = await session.compact(makeCtx(), { context: origContext });
        expect(emptyRes).toMatchObject({ status: "failed", kind: "invalid_summary" });
        expect(controllers[0]!.closed).toBe(true);
        expect(session.ports.checkpoints!.checkpoints()).toEqual([origCheckpoint]);

        // 2. tool_call during compaction must fail cleanly, close the live query, and preserve ledger.
        compactBehavior = "tool_call";
        const toolCallRes = await session.compact(makeCtx(), { context: origContext });
        expect(toolCallRes).toMatchObject({ status: "failed", kind: "tool_call" });
        expect(controllers[1]!.closed).toBe(true);
        expect(session.ports.checkpoints!.checkpoints()).toEqual([origCheckpoint]);

        // 3. Cancelled compaction must close query and preserve ledger.
        compactBehavior = "hang";
        const cancelCtrl = new AbortController();
        const cancelPromise = session.compact(makeCtx(cancelCtrl.signal), { context: origContext });
        await vi.waitFor(() => expect(controllers[2]?.receivedInputs).toHaveLength(1));
        cancelCtrl.abort();
        const cancelledRes = await cancelPromise;
        expect(cancelledRes.status).toBe("cancelled");
        expect(controllers[2]!.closed).toBe(true);
        expect(session.ports.checkpoints!.checkpoints()).toEqual([origCheckpoint]);

        // 4. Subsequent normal turn resumes cleanly at turn1EndUuid without background interference!
        compactBehavior = "normal";
        const ev2 = await collectEvents(
            session.run(makeCtx(), {
                context: {
                    instructions: "",
                    messages: [
                        ...origContext.messages,
                        { role: "user", content: [{ type: "text", text: "Second turn" }] },
                    ],
                },
            }),
        );
        expect(ev2.at(-1)).toMatchObject({ type: "done", state: "normal", endTurn: true });
        expect(controllers[3]!.options.resume).toBe(origCheckpoint.nativeSessionId);
        expect(controllers[3]!.options.resumeSessionAt).toBe(turn1EndUuid);
    });

    it("cleans up cold rewindFiles temporary query on concurrent destroy and validates conversation target on scope=both dryRun", async () => {
        const stateDir = createTempDir();
        const cwd = createTempDir();
        const controllers: FakeQueryController[] = [];
        const turn1EndUuid = randomUUID();
        let resolveRewind!: (result: RewindFilesResult) => void;

        const provider = createProvider(stateDir, () => ({ cwd }), {
            query: (params) => {
                const created = createFakeQuery(params, {
                    rewindFiles: () =>
                        new Promise<RewindFilesResult>((resolve) => {
                            resolveRewind = resolve;
                        }),
                    onInput: (_input, ctrl) => {
                        ctrl.emit(
                            makeAssistantMessage(
                                ctrl.sessionId,
                                [{ type: "text", text: "Saved" }],
                                { uuid: turn1EndUuid },
                            ),
                        );
                        ctrl.emit(makeSuccessResult(ctrl.sessionId));
                    },
                });
                controllers.push(created.controller);
                return created.query;
            },
        });

        // scope: "both" dryRun MUST fail when conversation target (nativeTurnEndId) is missing!
        const emptySession = await provider.session("conv-dryrun-validate", {
            instructions: "",
            tools: [],
        });
        sessionsToDestroy.push(emptySession);
        expect(
            await emptySession.ports.rewind!.rewind(makeCtx(), {
                nativeUserMessageId: "u-only",
                scope: "both",
                dryRun: true,
            }),
        ).toEqual({
            ok: false,
            canRewind: false,
            error: "No conversation checkpoint is available to rewind to.",
            fileCoverage: "harness_tracked_tools",
            conversationRewound: false,
            filesRewound: false,
        });

        // Create persisted checkpoint, then open a cold session to trigger temporary query during rewindFiles.
        const s1 = await provider.session("conv-rewind-destroy", { instructions: "", tools: [] });
        await collectEvents(
            s1.run(makeCtx(), {
                context: {
                    instructions: "",
                    messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
                },
            }),
        );
        await s1.destroy();

        const s2 = await provider.session("conv-rewind-destroy", { instructions: "", tools: [] });
        sessionsToDestroy.push(s2);
        const rewindPromise = s2.ports.rewind!.rewind(makeCtx(), {
            checkpointId: turn1EndUuid,
            scope: "files",
            dryRun: true,
        });
        await vi.waitFor(() => expect(controllers).toHaveLength(2));
        const tempCtrl = controllers[1]!;

        // Destroy while cold rewindFiles is still in flight.
        await s2.destroy();
        expect(tempCtrl.closed).toBe(true);

        resolveRewind({ canRewind: true, filesChanged: ["a.ts"], insertions: 1, deletions: 0 });
        const rewindResult = await rewindPromise;
        expect(rewindResult).toMatchObject({ ok: false, canRewind: false });
        expect(tempCtrl.closed).toBe(true);
    });

    it("does not commit an unkept Turn 1 session to ledger when aborted with terminated, and replays fresh on Turn 2", async () => {
        const stateDir = createTempDir();
        const cwd = createTempDir();
        const controllers: FakeQueryController[] = [];

        const provider = createProvider(
            stateDir,
            () => ({ cwd }),
            {
                query: (params) => {
                    const created = createFakeQuery(params);
                    controllers.push(created.controller);
                    return created.query;
                },
            },
            {
                stopGraceMs: 40,
                inspectProcessTree: () => ({
                    inspected: true,
                    rootAlive: true,
                    rootPgid: 8100,
                    descendantPids: [8101],
                    groups: [8100, 8101],
                }),
            },
        );

        const session = await provider.session("conv-unkept-abort", {
            instructions: "Rule 1",
            tools: [],
        });
        sessionsToDestroy.push(session);

        const abort1 = new AbortController();
        const run1 = collectEvents(
            session.run(makeCtx(abort1.signal), {
                context: {
                    instructions: "Rule 1",
                    messages: [{ role: "user", content: [{ type: "text", text: "First try" }] }],
                },
            }),
        );
        await vi.waitFor(() => expect(controllers[0]?.receivedInputs).toHaveLength(1));
        abort1.abort();
        const ev1 = await run1;
        expect(ev1.at(-1)).toEqual({ type: "done", state: "cancelled" });
        expect(controllers[0]!.closed).toBe(true);
        // Unkept terminated Turn 1 must NOT be recorded in ledger!
        expect(session.ports.checkpoints!.latestCheckpoint()).toBeUndefined();

        // Turn 2 must start a brand-new session (not resume dead Turn 1) with replay prompt!
        const run2 = collectEvents(
            session.run(makeCtx(), {
                context: {
                    instructions: "Rule 1",
                    messages: [
                        { role: "user", content: [{ type: "text", text: "First try" }] },
                        { role: "user", content: [{ type: "text", text: "Second try" }] },
                    ],
                },
            }),
        );
        await vi.waitFor(() => expect(controllers).toHaveLength(2));
        expect(controllers[1]!.options.resume).toBeUndefined();
        expect(controllers[1]!.options.sessionId).toBeDefined();
        expect(controllers[1]!.options.sessionId).not.toBe(controllers[0]!.sessionId);
        const sentText = JSON.stringify(controllers[1]!.receivedInputs[0]!.message.content);
        expect(sentText).toContain("<happy-instructions>");
        expect(sentText).toContain("First try");
        expect(sentText).toContain("Second try");

        controllers[1]!.emit(makeSuccessResult(controllers[1]!.sessionId));
        await run2;
    });

    it("enforces matchedAskRule on bridged Happy tools, avoids coercing blank numeric elicitation input to 0, and respects aborted ctx in fork and run", async () => {
        const stateDir = createTempDir();
        const cwd = createTempDir();
        const controllers: FakeQueryController[] = [];
        const askedActions: string[] = [];

        const provider = createProvider(
            stateDir,
            () => ({
                cwd,
                permissionMode: "workspace_write",
                callbacks: {
                    requestPermission: async (q) => {
                        askedActions.push(q.action);
                        return { answer: "deny", reason: "Explicit ask rule required review" };
                    },
                    requestUserInput: async () => ({
                        cancelled: false,
                        answers: { count: ["   "] },
                    }),
                },
            }),
            {
                query: (params) => {
                    const created = createFakeQuery(params);
                    controllers.push(created.controller);
                    return created.query;
                },
            },
        );

        const session = await provider.session("conv-edge-cases", {
            instructions: "",
            tools: [{ name: "my_tool", parameters: Type.Object({}) }],
        });
        sessionsToDestroy.push(session);

        // Aborted fork rejects immediately.
        const abortedFork = new AbortController();
        abortedFork.abort();
        await expect(session.ports.fork!.fork(makeCtx(abortedFork.signal))).rejects.toThrow(
            /cancelled/i,
        );

        const runPromise = collectEvents(
            session.run(makeCtx(), {
                context: {
                    instructions: "",
                    messages: [{ role: "user", content: [{ type: "text", text: "Check edges" }] }],
                },
            }),
        );
        await vi.waitFor(() => expect(controllers[0]?.receivedInputs).toHaveLength(1));
        const ctrl = controllers[0]!;

        // Bridged Happy tool with matchedAskRule MUST ask callbacks.requestPermission instead of auto-allowing!
        const askRuleRes = await ctrl.options.canUseTool!(
            "mcp__happy__my_tool",
            { x: 1 },
            {
                signal: new AbortController().signal,
                toolUseID: "tu_ask_rule",
                requestId: "req_ask_rule",
                mcpServer: { name: "happy", source: "dynamic" },
                matchedAskRule: { source: "userSettings", toolName: "mcp__happy__my_tool" },
            },
        );
        expect(askedActions).toHaveLength(1);
        expect(askRuleRes).toEqual({
            behavior: "deny",
            message: "Explicit ask rule required review",
        });

        // Blank whitespace numeric elicitation input must NOT coerce to 0.
        const elicitRes = (await ctrl.options.onElicitation!(
            {
                serverName: "form-mcp",
                message: "Enter count",
                mode: "form",
                requestedSchema: {
                    type: "object",
                    properties: {
                        count: { type: "number", title: "Count" },
                    },
                },
            },
            { signal: new AbortController().signal, requestId: "req_blank_num" },
        )) as ElicitationResult;
        expect(elicitRes).toEqual({ action: "accept", content: { count: "   " } });

        ctrl.emit(makeSuccessResult(ctrl.sessionId));
        await runPromise;
    });

    it("preserves both in-memory and on-disk ForeignSessionLedger when compact() diverges (!continues) and fails or cancels", async () => {
        const stateDir = createTempDir();
        const cwd = createTempDir();
        const turn1EndUuid = randomUUID();
        const controllers: FakeQueryController[] = [];

        const provider = createProvider(stateDir, () => ({ cwd }), {
            query: (params) => {
                const created = createFakeQuery(params, {
                    onInput: (input, ctrl) => {
                        const text = JSON.stringify(input.message.content);
                        if (text.includes("Summarize this conversation")) {
                            ctrl.emit(
                                makeErrorResult(ctrl.sessionId, ["Compaction backend error"]),
                            );
                            return;
                        }
                        ctrl.emit(makeTextDelta(ctrl.sessionId, "Original reply"));
                        ctrl.emit(
                            makeAssistantMessage(
                                ctrl.sessionId,
                                [{ type: "text", text: "Original reply" }],
                                { uuid: turn1EndUuid },
                            ),
                        );
                        ctrl.emit(makeSuccessResult(ctrl.sessionId));
                    },
                });
                controllers.push(created.controller);
                return created.query;
            },
        });

        const session = await provider.session("conv-compact-diverge", {
            instructions: "",
            tools: [],
        });
        sessionsToDestroy.push(session);

        const msg1: SessionMessage[] = [
            { role: "user", content: [{ type: "text", text: "Hello world" }] },
        ];
        const ev1 = await collectEvents(
            session.run(makeCtx(), { context: { instructions: "", messages: msg1 } }),
        );
        const origCp = session.ports.checkpoints!.latestCheckpoint()!;
        expect(origCp.nativeTurnEndId).toBe(turn1EndUuid);

        // Prepending a system message forces `!continues` inside `#prepareAndStartTurn()`.
        const failedCompact = await session.compact(makeCtx(), {
            context: {
                instructions: "",
                messages: [
                    { role: "system", content: [{ type: "text", text: "Prepended system note" }] },
                    ...msg1,
                    assistantMessageFromEvents(ev1)!,
                ],
            },
        });
        expect(failedCompact).toMatchObject({ status: "failed", kind: "inference_error" });

        // Both in-memory AND on-disk ForeignSessionLedger must remain completely intact!
        expect(session.ports.checkpoints!.checkpoints()).toEqual([origCp]);
        const onDisk = await new ForeignSessionLedger(stateDir, "conv-compact-diverge").load();
        expect(onDisk?.activeSessionId).toBe(origCp.nativeSessionId);
        expect(onDisk?.checkpoints).toHaveLength(1);
        expect(onDisk?.checkpoints[0]?.nativeTurnEndId).toBe(turn1EndUuid);
    });

    it("unblocks active run() promptly when session.destroy() is called mid-turn without aborting ctx", async () => {
        const stateDir = createTempDir();
        const cwd = createTempDir();
        const controllers: FakeQueryController[] = [];

        const provider = createProvider(stateDir, () => ({ cwd }), {
            query: (params) => {
                const created = createFakeQuery(params);
                controllers.push(created.controller);
                return created.query;
            },
        });

        // destroy() during active run() without aborting ctx.lifetime.
        const session1 = await provider.session("conv-destroy-run", {
            instructions: "",
            tools: [],
        });
        sessionsToDestroy.push(session1);
        const runPromise = collectEvents(
            session1.run(makeCtx(), {
                context: {
                    instructions: "",
                    messages: [{ role: "user", content: [{ type: "text", text: "Hang forever" }] }],
                },
            }),
        );
        await vi.waitFor(() => expect(controllers[0]?.receivedInputs).toHaveLength(1));
        await session1.destroy();
        const events = await runPromise;
        expect(events.at(-1)).toMatchObject({
            type: "done",
            state: "error",
            kind: "internal_error",
        });
    });

    it("recovers from --resume-drops-turn refusal on slash-command run() even after system/init arrives", async () => {
        const stateDir = createTempDir();
        const cwd = createTempDir();
        const controllers: FakeQueryController[] = [];
        const endUuids = [randomUUID(), randomUUID()];
        let turnIndex = 0;
        let rejectOnce = true;

        const provider = createProvider(stateDir, () => ({ cwd }), {
            query: (params) => {
                const created = createFakeQuery(params, {
                    onInput: (_input, ctrl) => {
                        if (ctrl.options.resumeDropsTurn !== undefined && rejectOnce) {
                            rejectOnce = false;
                            // Emit system/init first (as real Claude Code CLI always does).
                            ctrl.emit({
                                type: "system",
                                subtype: "init",
                                uuid: randomUUID(),
                                session_id: ctrl.sessionId,
                                apiKeySource: "none",
                                claude_code_version: "2.1.0",
                                cwd,
                                tools: [],
                                mcp_servers: [],
                                model: "claude-sonnet-4-5",
                                permissionMode: "default",
                                slash_commands: ["status"],
                                output_style: "default",
                                skills: [],
                                plugins: [],
                            } as unknown as SDKMessage);
                            ctrl.emit(
                                makeErrorResult(ctrl.sessionId, [
                                    "Resume rejected by --resume-drops-turn: extra entry in tail",
                                ]),
                            );
                            return;
                        }
                        const uuid = endUuids[turnIndex] ?? randomUUID();
                        turnIndex++;
                        ctrl.emit(
                            makeAssistantMessage(ctrl.sessionId, [{ type: "text", text: "ok" }], {
                                uuid,
                            }),
                        );
                        ctrl.emit(makeSuccessResult(ctrl.sessionId));
                    },
                });
                controllers.push(created.controller);
                return created.query;
            },
        });

        const s1 = await provider.session("conv-cmd-drops-turn", { instructions: "", tools: [] });
        sessionsToDestroy.push(s1);
        const m1: SessionMessage[] = [{ role: "user", content: [{ type: "text", text: "T1" }] }];
        const e1 = await collectEvents(
            s1.run(makeCtx(), { context: { instructions: "", messages: m1 } }),
        );
        const m2: SessionMessage[] = [
            ...m1,
            assistantMessageFromEvents(e1)!,
            { role: "user", content: [{ type: "text", text: "T2" }] },
        ];
        await collectEvents(s1.run(makeCtx(), { context: { instructions: "", messages: m2 } }));
        const cp2 = s1.ports.checkpoints!.checkpoints()[1]!;
        await s1.ports.rewind!.rewind(makeCtx(), {
            checkpointId: endUuids[0]!,
            scope: "conversation",
        });
        await s1.destroy();

        const s2 = await provider.session("conv-cmd-drops-turn", { instructions: "", tools: [] });
        sessionsToDestroy.push(s2);
        const slashEvents = await collectEvents(
            s2.run(makeCtx(), {
                context: {
                    instructions: "",
                    messages: [
                        ...m1,
                        assistantMessageFromEvents(e1)!,
                        { role: "user", content: [{ type: "text", text: "/status" }] },
                    ],
                },
            }),
        );
        expect(slashEvents.at(-1)).toMatchObject({ type: "done", state: "normal" });

        // Attempt 1 had resumeDropsTurn (refused after system/init); Attempt 2 recovered with resumeSessionAt only!
        expect(controllers).toHaveLength(3);
        expect(controllers[1]!.options.resume).toBe(cp2.nativeSessionId);
        expect(controllers[1]!.options.resumeSessionAt).toBe(endUuids[0]);
        expect(controllers[1]!.options.resumeDropsTurn).toBe(cp2.nativeUserMessageId);
        expect(controllers[2]!.options.resume).toBe(cp2.nativeSessionId);
        expect(controllers[2]!.options.resumeSessionAt).toBe(endUuids[0]);
        expect(controllers[2]!.options.resumeDropsTurn).toBeUndefined();
    });

    it("yields done state error (not normal) when query exits during 429 retry backoff", async () => {
        const stateDir = createTempDir();
        const cwd = createTempDir();
        const controllers: FakeQueryController[] = [];

        const provider = createProvider(
            stateDir,
            () => ({ cwd }),
            {
                query: (params) => {
                    const created = createFakeQuery(params, {
                        onInput: (_input, ctrl) => {
                            ctrl.emit(
                                makeSuccessResult(ctrl.sessionId, {
                                    is_error: true,
                                    api_error_status: 429,
                                    result: "429 Too Many Requests",
                                }),
                            );
                        },
                    });
                    controllers.push(created.controller);
                    return created.query;
                },
            },
            // Large backoff delay proves prompt exit on query crash without waiting for backoff timer!
            { rateLimitRetryDelaysMs: [5_000] },
        );

        const session = await provider.session("conv-429-exit", { instructions: "", tools: [] });
        sessionsToDestroy.push(session);

        const events: SessionEvent[] = [];
        for await (const event of session.run(makeCtx(), {
            context: {
                instructions: "",
                messages: [{ role: "user", content: [{ type: "text", text: "Ping" }] }],
            },
        })) {
            events.push(event);
            if (event.type === "retrying") {
                controllers[0]!.fail(new Error("Claude subprocess exited unexpectedly"));
            }
        }

        expect(events.filter((e) => e.type === "retrying")).toHaveLength(1);
        expect(events.at(-1)).toMatchObject({
            type: "done",
            state: "error",
            kind: "internal_error",
        });
        expect((events.at(-1) as { message?: string }).message).toContain(
            "Claude subprocess exited unexpectedly",
        );
    });

    it("keeps ForeignSessionLedger intact on disk when !continues compact() gets an empty result followed immediately by EOF", async () => {
        const stateDir = createTempDir();
        const cwd = createTempDir();
        const turn1EndUuid = randomUUID();

        const provider = createProvider(stateDir, () => ({ cwd }), {
            query: (params) => {
                const created = createFakeQuery(params, {
                    onInput: (input, ctrl) => {
                        const text = JSON.stringify(input.message.content);
                        if (text.includes("Summarize this conversation")) {
                            // Empty success result immediately followed by stream EOF!
                            ctrl.emit(makeSuccessResult(ctrl.sessionId, { result: "" }));
                            ctrl.end();
                            return;
                        }
                        ctrl.emit(makeTextDelta(ctrl.sessionId, "Kept reply"));
                        ctrl.emit(
                            makeAssistantMessage(
                                ctrl.sessionId,
                                [{ type: "text", text: "Kept reply" }],
                                { uuid: turn1EndUuid },
                            ),
                        );
                        ctrl.emit(makeSuccessResult(ctrl.sessionId));
                    },
                });
                return created.query;
            },
        });

        const session = await provider.session("conv-compact-eof", { instructions: "", tools: [] });
        sessionsToDestroy.push(session);

        const msg1: SessionMessage[] = [
            { role: "user", content: [{ type: "text", text: "Initial message" }] },
        ];
        const ev1 = await collectEvents(
            session.run(makeCtx(), { context: { instructions: "", messages: msg1 } }),
        );
        const origCp = session.ports.checkpoints!.latestCheckpoint()!;
        expect(origCp.nativeTurnEndId).toBe(turn1EndUuid);

        // Prepending a system message forces `!continues` -> fresh compaction query -> empty result + EOF.
        const compacted = await session.compact(makeCtx(), {
            context: {
                instructions: "",
                messages: [
                    { role: "system", content: [{ type: "text", text: "System banner" }] },
                    ...msg1,
                    assistantMessageFromEvents(ev1)!,
                ],
            },
        });
        expect(compacted).toMatchObject({ status: "failed", kind: "invalid_summary" });

        // Neither in-memory nor on-disk ledger may be cleared by `#forgetUnkeptLedger()`!
        expect(session.ports.checkpoints!.checkpoints()).toEqual([origCp]);
        const persisted = await new ForeignSessionLedger(stateDir, "conv-compact-eof").load();
        expect(persisted?.activeSessionId).toBe(origCp.nativeSessionId);
        expect(persisted?.checkpoints).toHaveLength(1);
        expect(persisted?.checkpoints[0]?.nativeTurnEndId).toBe(turn1EndUuid);
    });

    it("guards #startTurn against destroy() racing with pending setPermissionMode in run()", async () => {
        const stateDir = createTempDir();
        const cwd = createTempDir();
        let releaseSetMode!: () => void;
        let setModeEntered!: () => void;

        const resetGate = (): Promise<void> =>
            new Promise<void>((resolve) => {
                setModeEntered = resolve;
            });

        const provider = createProvider(stateDir, () => ({ cwd, permissionMode: "auto" }), {
            query: (params) => {
                const created = createFakeQuery(params);
                const originalSetMode = created.query.setPermissionMode.bind(created.query);
                created.query.setPermissionMode = async (mode) => {
                    setModeEntered();
                    await new Promise<void>((resolve) => {
                        releaseSetMode = resolve;
                    });
                    return await originalSetMode(mode);
                };
                return created.query;
            },
        });

        // destroy() while setPermissionMode is pending inside run().
        const entered = resetGate();
        const s1 = await provider.session("conv-race-run", { instructions: "", tools: [] });
        sessionsToDestroy.push(s1);
        const runPromise = collectEvents(
            s1.run(makeCtx(), {
                context: {
                    instructions: "",
                    messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
                },
            }),
        );
        await entered;
        await s1.destroy();
        releaseSetMode();
        const events = await runPromise;
        expect(events.at(-1)).toMatchObject({
            type: "done",
            state: "error",
            kind: "internal_error",
        });
    });

    it("declines pre-turn-0 conversation rewind, ignores firstDroppedUserMessageId on multi-turn rewinds, and clears pendingResume on redo to full tip", async () => {
        const stateDir = createTempDir();
        const cwd = createTempDir();
        const controllers: FakeQueryController[] = [];
        const endUuids = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
        let replyIndex = 0;

        const provider = createProvider(stateDir, () => ({ cwd }), {
            query: (params) => {
                const created = createFakeQuery(params, {
                    onInput: (_input, ctrl) => {
                        const uuid = endUuids[replyIndex] ?? randomUUID();
                        const label = `reply-${replyIndex}`;
                        replyIndex += 1;
                        ctrl.emit(makeTextDelta(ctrl.sessionId, label));
                        ctrl.emit(
                            makeAssistantMessage(ctrl.sessionId, [{ type: "text", text: label }], {
                                uuid,
                            }),
                        );
                        ctrl.emit(makeSuccessResult(ctrl.sessionId));
                    },
                });
                controllers.push(created.controller);
                return created.query;
            },
        });

        const session = await provider.session("conv-pre0-multiturn-redo", {
            instructions: "",
            tools: [],
        });
        sessionsToDestroy.push(session);
        const rewind = session.ports.rewind!;

        // Run 3 turns (0, 1, 2).
        const m0: SessionMessage[] = [{ role: "user", content: [{ type: "text", text: "t0" }] }];
        const ev0 = await collectEvents(
            session.run(makeCtx(), { context: { instructions: "", messages: m0 } }),
        );
        const m1: SessionMessage[] = [
            ...m0,
            assistantMessageFromEvents(ev0)!,
            { role: "user", content: [{ type: "text", text: "t1" }] },
        ];
        const ev1 = await collectEvents(
            session.run(makeCtx(), { context: { instructions: "", messages: m1 } }),
        );
        const m2: SessionMessage[] = [
            ...m1,
            assistantMessageFromEvents(ev1)!,
            { role: "user", content: [{ type: "text", text: "t2" }] },
        ];
        const ev2 = await collectEvents(
            session.run(makeCtx(), { context: { instructions: "", messages: m2 } }),
        );
        const cps = session.ports.checkpoints!.checkpoints();
        expect(cps).toHaveLength(3);

        // 1. Pre-turn-0 conversation rewind (only firstDropped* supplied) must decline cleanly in dryRun and real mode.
        const pre0Dry = await rewind.rewind(makeCtx(), {
            firstDroppedUserMessageId: cps[0]!.nativeUserMessageId!,
            firstDroppedTurnId: cps[0]!.nativeTurnEndId!,
            scope: "conversation",
            dryRun: true,
        });
        expect(pre0Dry.ok).toBe(false);
        expect(pre0Dry.canRewind).toBe(false);

        const pre0Real = await rewind.rewind(makeCtx(), {
            firstDroppedUserMessageId: cps[0]!.nativeUserMessageId!,
            firstDroppedTurnId: cps[0]!.nativeTurnEndId!,
            scope: "conversation",
            dryRun: false,
        });
        expect(pre0Real.ok).toBe(false);
        expect(pre0Real.canRewind).toBe(false);
        expect(session.ports.checkpoints!.checkpoints()).toHaveLength(3);

        // 2. Multi-turn rewind (0..2 -> 0) with caller-supplied firstDroppedUserMessageId must NOT arm resumeDropsTurn!
        const multiRewind = await rewind.rewind(makeCtx(), {
            checkpointId: cps[0]!.nativeTurnEndId!,
            nativeUserMessageId: cps[0]!.nativeUserMessageId!,
            nativeTurnEndId: cps[0]!.nativeTurnEndId!,
            firstDroppedUserMessageId: cps[1]!.nativeUserMessageId!,
            firstDroppedTurnId: cps[1]!.nativeTurnEndId!,
            scope: "conversation",
            dryRun: false,
        });
        expect(multiRewind.ok).toBe(true);
        expect(multiRewind.conversationRewound).toBe(true);
        expect(session.ports.checkpoints!.checkpoints()).toHaveLength(1);

        // 3. Redo back to full tip (index 2) clears #pendingResume so the next turn resumes cleanly without resumeSessionAt/resumeDropsTurn!
        const redoToTip = await rewind.rewind(makeCtx(), {
            checkpointId: cps[2]!.nativeTurnEndId!,
            nativeUserMessageId: cps[2]!.nativeUserMessageId!,
            nativeTurnEndId: cps[2]!.nativeTurnEndId!,
            scope: "conversation",
            dryRun: false,
        });
        expect(redoToTip.ok).toBe(true);
        expect(redoToTip.conversationRewound).toBe(true);
        expect(session.ports.checkpoints!.checkpoints()).toHaveLength(3);

        const m3: SessionMessage[] = [
            ...m2,
            assistantMessageFromEvents(ev2)!,
            { role: "user", content: [{ type: "text", text: "t3 after redo" }] },
        ];
        const ev3 = await collectEvents(
            session.run(makeCtx(), { context: { instructions: "", messages: m3 } }),
        );
        expect(ev3.at(-1)).toMatchObject({ type: "done", state: "normal", endTurn: true });
        expect(controllers[1]!.options.resume).toBe(cps[2]!.nativeSessionId);
        expect(controllers[1]!.options.resumeSessionAt).toBeUndefined();
        expect(controllers[1]!.options.resumeDropsTurn).toBeUndefined();

        // 4. Multi-turn rewind (now 0..3 -> 0) actually opens with resumeSessionAt and NO resumeDropsTurn.
        const cpsAfterRedo = session.ports.checkpoints!.checkpoints();
        expect(cpsAfterRedo).toHaveLength(4);
        await rewind.rewind(makeCtx(), {
            checkpointId: cpsAfterRedo[0]!.nativeTurnEndId!,
            nativeUserMessageId: cpsAfterRedo[0]!.nativeUserMessageId!,
            nativeTurnEndId: cpsAfterRedo[0]!.nativeTurnEndId!,
            firstDroppedUserMessageId: cpsAfterRedo[1]!.nativeUserMessageId!,
            scope: "conversation",
            dryRun: false,
        });
        const mBranch: SessionMessage[] = [
            ...m0,
            assistantMessageFromEvents(ev0)!,
            { role: "user", content: [{ type: "text", text: "branch after multi-turn rewind" }] },
        ];
        await collectEvents(
            session.run(makeCtx(), { context: { instructions: "", messages: mBranch } }),
        );
        expect(controllers[2]!.options.resume).toBe(cpsAfterRedo[0]!.nativeSessionId);
        expect(controllers[2]!.options.resumeSessionAt).toBe(cpsAfterRedo[0]!.nativeTurnEndId);
        expect(controllers[2]!.options.resumeDropsTurn).toBeUndefined();
    });

    it("anchors scope=both file rewind on the first dropped turn (not the kept turn) and rejects active-tip scope=both", async () => {
        const stateDir = createTempDir();
        const cwd = createTempDir();
        const controllers: FakeQueryController[] = [];
        const turn0EndUuid = randomUUID();
        const turn1EndUuid = randomUUID();
        let replyIdx = 0;

        const provider = createProvider(stateDir, () => ({ cwd }), {
            query: (params) => {
                const created = createFakeQuery(params, {
                    rewindFiles: async () => ({
                        canRewind: true,
                        filesChanged: ["src/turn1.ts"],
                        insertions: 0,
                        deletions: 5,
                    }),
                    onInput: (_input, ctrl) => {
                        const uuid =
                            replyIdx === 0
                                ? turn0EndUuid
                                : replyIdx === 1
                                  ? turn1EndUuid
                                  : randomUUID();
                        replyIdx += 1;
                        ctrl.emit(makeTextDelta(ctrl.sessionId, `reply-${replyIdx}`));
                        ctrl.emit(
                            makeAssistantMessage(
                                ctrl.sessionId,
                                [{ type: "text", text: `reply-${replyIdx}` }],
                                { uuid },
                            ),
                        );
                        ctrl.emit(makeSuccessResult(ctrl.sessionId));
                    },
                });
                controllers.push(created.controller);
                return created.query;
            },
        });

        const session = await provider.session("conv-both-anchor", {
            instructions: "",
            tools: [],
        });
        sessionsToDestroy.push(session);
        const rewind = session.ports.rewind!;

        // Execute Turn 0 and Turn 1.
        const m0: SessionMessage[] = [
            { role: "user", content: [{ type: "text", text: "Turn 0" }] },
        ];
        const ev0 = await collectEvents(
            session.run(makeCtx(), { context: { instructions: "", messages: m0 } }),
        );
        const turn0 = session.ports.checkpoints!.checkpoints()[0]!;
        expect(turn0.nativeTurnEndId).toBe(turn0EndUuid);

        const m1: SessionMessage[] = [
            ...m0,
            assistantMessageFromEvents(ev0)!,
            { role: "user", content: [{ type: "text", text: "Turn 1" }] },
        ];
        await collectEvents(
            session.run(makeCtx(), { context: { instructions: "", messages: m1 } }),
        );
        const turn1 = session.ports.checkpoints!.checkpoints()[1]!;
        expect(turn1.nativeTurnEndId).toBe(turn1EndUuid);
        expect(turn1.nativeUserMessageId).not.toBe(turn0.nativeUserMessageId);

        // Targeting the active tip (Turn 1) with scope: "both" MUST fail cleanly without calling rewindFiles!
        const tipDry = await rewind.rewind(makeCtx(), {
            checkpointId: turn1.nativeTurnEndId!,
            scope: "both",
            dryRun: true,
        });
        expect(tipDry).toMatchObject({
            ok: false,
            canRewind: false,
            conversationRewound: false,
            filesRewound: false,
        });
        const tipReal = await rewind.rewind(makeCtx(), {
            checkpointId: turn1.nativeTurnEndId!,
            scope: "both",
        });
        expect(tipReal).toMatchObject({
            ok: false,
            canRewind: false,
            conversationRewound: false,
            filesRewound: false,
        });
        expect(controllers[0]!.rewindFilesCalls).toEqual([]);

        // Rewinding to Turn 0 with scope: "both" MUST pass Turn 1's nativeUserMessageId (the first
        // dropped turn) to query.rewindFiles so Turn 0's edits stay intact while Turn 1 is reverted,
        // and arm resumeSessionAt with Turn 0's nativeTurnEndId!
        const bothRes = await rewind.rewind(makeCtx(), {
            checkpointId: turn0.nativeTurnEndId!,
            scope: "both",
        });
        expect(bothRes).toMatchObject({
            ok: true,
            canRewind: true,
            filesChanged: ["src/turn1.ts"],
            conversationRewound: true,
            filesRewound: true,
        });
        expect(controllers[0]!.rewindFilesCalls).toEqual([
            { userMessageId: turn1.nativeUserMessageId!, dryRun: false },
        ]);

        // Next turn resumes at Turn 0's nativeTurnEndId!
        const mBranch: SessionMessage[] = [
            ...m0,
            assistantMessageFromEvents(ev0)!,
            { role: "user", content: [{ type: "text", text: "Turn 1 replacement" }] },
        ];
        await collectEvents(
            session.run(makeCtx(), { context: { instructions: "", messages: mBranch } }),
        );
        expect(controllers[1]!.options.resume).toBe(turn0.nativeSessionId);
        expect(controllers[1]!.options.resumeSessionAt).toBe(turn0.nativeTurnEndId);
        expect(controllers[1]!.options.resumeDropsTurn).toBe(turn1.nativeUserMessageId);
    });
});
