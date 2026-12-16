import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Type } from "@sinclair/typebox";
import { createRootContext, withLifetime } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it } from "vitest";

import {
    deriveHarnessCapabilities,
    type HarnessCallbacks,
    type HarnessPermissionQuestion,
    type HarnessPlanUpdate,
    type HarnessSlashCommand,
    type HarnessTurnDiffUpdate,
    type HarnessUserInputRequest,
} from "@/core/HarnessPorts.js";
import type { ProviderUsage } from "@/core/ProviderUsage.js";
import { SessionAssistantMessageAccumulator } from "@/core/SessionAssistantMessageAccumulator.js";
import type { SessionMessage } from "@/core/SessionContext.js";
import type { SessionEvent } from "@/core/SessionEvent.js";
import type { SessionTool } from "@/core/SessionTool.js";
import { transcriptFingerprint } from "@/harness/ForeignSessionLedger.js";
import { CodexAppServerProvider } from "@/vendors/codexAppServer/CodexAppServerProvider.js";
import type {
    CodexAppServerProviderOptions,
    CodexAppServerSession,
    CodexPermissionMode,
} from "@/vendors/codexAppServer/CodexAppServerSession.js";
import { codexItemResultText } from "@/vendors/codexAppServer/impl/codexTranscript.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/scriptedNativeAppServer.mjs", import.meta.url));
const ctx = createRootContext().named("codex-native-test");

const cleanupDirs: string[] = [];
const cleanupSessions: CodexAppServerSession[] = [];

afterEach(() => {
    while (cleanupSessions.length > 0) {
        cleanupSessions.pop()!.destroy();
    }
    while (cleanupDirs.length > 0) {
        rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
    }
});

interface TestRig {
    readonly dir: string;
    readonly cwd: string;
    readonly stateFile: string;
    readonly provider: CodexAppServerProvider;
    readState(): {
        rpcLog: Array<{ method: string; params: Record<string, unknown>; pid: number }>;
        threads: Record<string, { id: string; turns: Array<{ id: string }> }>;
        rateLimitAttempts: number;
    };
}

function createRig(options?: {
    permissionMode?: CodexPermissionMode;
    callbacks?: HarnessCallbacks;
    onAccountUsage?: (usage: ProviderUsage) => void;
    env?: NodeJS.ProcessEnv;
    seedState?: Record<string, unknown>;
    rateLimitRetryDelaysMs?: readonly number[];
    stopGraceMs?: number;
}): TestRig {
    const dir = mkdtempSync(join(tmpdir(), "codex-native-adapter-"));
    cleanupDirs.push(dir);
    const cwd = join(dir, "work");
    const stateDirectory = join(dir, "state");
    const stateFile = join(dir, "codex-server-state.json");
    if (options?.seedState !== undefined) {
        writeFileSync(stateFile, JSON.stringify(options.seedState, null, 2));
    }

    const providerOptions: CodexAppServerProviderOptions = {
        launch: {
            command: process.execPath,
            args: [FIXTURE],
            env: {
                CODEX_TEST_STATE_FILE: stateFile,
                ...options?.env,
            },
        },
        stateDirectory,
        environment: () => ({
            cwd: dir,
            permissionMode: options?.permissionMode ?? "workspace_write",
            ...(options?.callbacks === undefined ? {} : { callbacks: options.callbacks }),
        }),
        ...(options?.onAccountUsage === undefined
            ? {}
            : { onAccountUsage: options.onAccountUsage }),
        rateLimitRetryDelaysMs: options?.rateLimitRetryDelaysMs ?? [10, 10],
        stopGraceMs: options?.stopGraceMs ?? 1_500,
    };

    const provider = new CodexAppServerProvider(providerOptions);
    return {
        dir,
        cwd,
        stateFile,
        provider,
        readState: () => JSON.parse(readFileSync(stateFile, "utf8")),
    };
}

async function collectTurn(
    session: CodexAppServerSession,
    messages: SessionMessage[],
    options?: {
        signal?: AbortSignal;
        steered?: AbortSignal;
        model?: string;
        instructions?: string;
    },
): Promise<{
    events: SessionEvent[];
    text: string;
    done: Extract<SessionEvent, { type: "done" }> | undefined;
}> {
    const runCtx = options?.signal ? withLifetime(ctx, options.signal) : ctx;
    const events: SessionEvent[] = [];
    const accumulator = new SessionAssistantMessageAccumulator();
    for await (const event of session.run(runCtx, {
        context: { instructions: options?.instructions ?? "Be concise.", messages },
        ...(options?.model === undefined ? {} : { model: options.model }),
        ...(options?.steered === undefined ? {} : { steered: options.steered }),
    })) {
        events.push(event);
        accumulator.add(event);
    }
    const assistant = accumulator.message();
    if (assistant !== undefined) messages.push(assistant);
    const text = events
        .filter((e): e is Extract<SessionEvent, { type: "text_delta" }> => e.type === "text_delta")
        .map((e) => e.delta)
        .join("");
    const done = events.find(
        (e): e is Extract<SessionEvent, { type: "done" }> => e.type === "done",
    );
    return { events, text, done };
}

describe("CodexAppServerProvider & CodexAppServerSession", () => {
    it("derives closed harness capabilities directly from native ports", async () => {
        const rig = createRig();
        const session = await rig.provider.session("cap-session", {
            instructions: "Hi",
            tools: [],
        });
        cleanupSessions.push(session);

        expect(rig.provider.name).toBe("codex-cli");
        expect(rig.provider.inputTypes).toEqual(["text", "image"]);
        expect(rig.provider.outputTypes).toEqual(["text"]);
        expect(deriveHarnessCapabilities(session, rig.provider)).toEqual({
            steering: "live",
            compaction: "native",
            rewind: {
                conversation: true,
                files: false,
                fileCoverage: "none",
                dryRun: false,
            },
            fork: true,
            nativeCommands: true,
            externalSessions: true,
        });
    });

    it("streams reasoning, native server tools, text deltas, token usage, and records per-turn checkpoints", async () => {
        const rig = createRig();
        const session = await rig.provider.session("stream-session", {
            instructions: "You are helpful.",
            tools: [],
        });
        cleanupSessions.push(session);

        const messages: SessionMessage[] = [
            { role: "user", content: [{ type: "text", text: "turn one" }] },
        ];
        const first = await collectTurn(session, messages, { model: "codex-cli/gpt-6.2-sol" });

        expect(first.done).toEqual({
            type: "done",
            state: "normal",
            tokens: { input: 120, output: 30 },
            endTurn: true,
        });
        expect(
            first.events.some((e) => e.type === "reasoning_delta" && e.delta === "thinking..."),
        ).toBe(true);
        expect(
            first.events.some(
                (e) => e.type === "toolcall_start" && e.server === true && e.name === "execute",
            ),
        ).toBe(true);
        expect(first.events).toContainEqual({
            type: "token_usage",
            usage: { input: 120, output: 30, cacheRead: 40, cacheWrite: 10, totalTokens: 150 },
        });
        expect(first.text).toContain("reply:turn-1:");

        // Turn 2 sends only the delta user prompt on the same thread.
        messages.push({ role: "user", content: [{ type: "text", text: "turn two" }] });
        const second = await collectTurn(session, messages);
        expect(second.text).toBe("reply:turn-2:turn two");

        const checkpoints = session.ports.checkpoints!.checkpoints();
        expect(checkpoints).toHaveLength(2);
        expect(checkpoints[0]).toMatchObject({
            nativeSessionId: "thread-1",
            nativeTurnEndId: "turn-1",
            nativeUserMessageId: "turn-1",
            consumed: 1,
        });
        expect(checkpoints[1]).toMatchObject({
            nativeSessionId: "thread-1",
            nativeTurnEndId: "turn-2",
            nativeUserMessageId: "turn-2",
            consumed: 2,
        });
        expect(session.ports.checkpoints!.latestCheckpoint()?.nativeTurnEndId).toBe("turn-2");

        // Verify normalized model name was sent on turn/start.
        const turnStarts = rig.readState().rpcLog.filter((r) => r.method === "turn/start");
        expect(turnStarts[0]!.params["model"]).toBe("gpt-6.2-sol");
    });

    it("bridges Happy MCP tools with pause/resume, auto-approving bridged elicitation and avoiding duplicate tool events", async () => {
        const permissionQuestions: HarnessPermissionQuestion[] = [];
        const rig = createRig({
            callbacks: {
                requestPermission: async (question) => {
                    permissionQuestions.push(question);
                    return "deny";
                },
            },
        });

        const tools: SessionTool[] = [
            {
                name: "lookup_ticket",
                description: "Look up a ticket by ID.",
                parameters: Type.Object({ id: Type.String() }),
            },
            {
                name: "list_projects",
                description: "Read-only project list.",
                parameters: Type.Object({}),
                autoReview: "never",
            },
        ];

        const session = await rig.provider.session("bridge-session", {
            instructions: "Use tools.",
            tools,
        });
        cleanupSessions.push(session);

        const messages: SessionMessage[] = [
            { role: "user", content: [{ type: "text", text: "bridge-call" }] },
        ];
        const paused = await collectTurn(session, messages);

        expect(paused.done?.state).toBe("tool_call");
        const toolStart = paused.events.find(
            (e): e is Extract<SessionEvent, { type: "toolcall_start" }> =>
                e.type === "toolcall_start",
        );
        const toolEnd = paused.events.find(
            (e): e is Extract<SessionEvent, { type: "toolcall_end" }> => e.type === "toolcall_end",
        );
        expect(toolStart).toBeDefined();
        expect(toolStart?.name).toBe("lookup_ticket");
        expect(toolStart?.server).toBeUndefined();
        expect(JSON.parse(toolEnd!.arguments)).toEqual({ id: "T-42" });

        // Happy's own bridged tool elicitation must NOT prompt the user twice.
        expect(permissionQuestions).toHaveLength(0);

        // Provide tool result and resume the SAME open Codex turn.
        messages.push({
            role: "tool",
            callId: toolStart!.callId,
            content: [{ type: "text", text: "Ticket T-42 is OPEN" }],
        });
        const resumed = await collectTurn(session, messages);

        expect(resumed.done?.state).toBe("normal");
        // Bridged happy mcpToolCall notifications from Codex must be suppressed (no duplicate server toolcall).
        expect(resumed.events.filter((e) => e.type === "toolcall_start")).toHaveLength(0);
        expect(JSON.parse(resumed.text)).toEqual({
            elicitation: { action: "accept", content: {} },
            toolOutput: "Ticket T-42 is OPEN",
        });

        // Verify thread/start configured McpToolBridge with default_tools_approval_mode: "auto"
        // and approval_mode: "approve" ONLY for autoReview === "never".
        const threadStart = rig.readState().rpcLog.find((r) => r.method === "thread/start");
        expect(threadStart).toBeDefined();
        const happyConfig = (
            threadStart!.params["config"] as {
                mcp_servers: { happy: Record<string, unknown> };
            }
        ).mcp_servers.happy;
        expect(happyConfig["default_tools_approval_mode"]).toBe("auto");
        expect(happyConfig["tools"]).toEqual({ list_projects: { approval_mode: "approve" } });
    });

    it("supports live mid-turn steering via both SteeringPort.steer and request.steered", async () => {
        const rig = createRig();
        const session = await rig.provider.session("steer-session", {
            instructions: "Steer test.",
            tools: [],
        });
        cleanupSessions.push(session);

        // 1. Direct SteeringPort.steer() mid-turn.
        const messages1: SessionMessage[] = [
            { role: "user", content: [{ type: "text", text: "steer-wait" }] },
        ];
        const deltas1: string[] = [];
        for await (const event of session.run(ctx, {
            context: { instructions: "Steer test.", messages: messages1 },
        })) {
            if (event.type === "text_delta") {
                deltas1.push(event.delta);
                if (event.delta === "waiting-for-steer") {
                    const accepted = await session.ports.steering!.steer([
                        { type: "text", text: "direct-steer-input" },
                    ]);
                    expect(accepted).toBe(true);
                }
            }
        }
        expect(deltas1.join("")).toBe("waiting-for-steer|steered:direct-steer-input");
        // Calling steer while idle returns false.
        expect(await session.ports.steering!.steer([{ type: "text", text: "too-late" }])).toBe(
            false,
        );

        // 2. Agent Base `request.steered` pause & continuation on next run().
        const steerController = new AbortController();
        const messages2: SessionMessage[] = [
            { role: "user", content: [{ type: "text", text: "steer-wait" }] },
            {
                role: "assistant",
                content: [{ type: "text", text: "waiting-for-steer|steered:direct-steer-input" }],
            },
            { role: "user", content: [{ type: "text", text: "steer-wait" }] },
        ];
        const firstHalf: string[] = [];
        for await (const event of session.run(ctx, {
            context: { instructions: "Steer test.", messages: messages2 },
            steered: steerController.signal,
        })) {
            if (event.type === "text_delta") {
                firstHalf.push(event.delta);
                if (event.delta === "waiting-for-steer") {
                    steerController.abort();
                }
            }
        }
        expect(firstHalf.join("")).toBe("waiting-for-steer");

        messages2.push(
            { role: "assistant", content: [{ type: "text", text: "waiting-for-steer" }] },
            { role: "user", content: [{ type: "text", text: "signal-steer-input" }] },
        );
        const secondHalf = await collectTurn(session, messages2);
        expect(secondHalf.text).toBe("|steered:signal-steer-input");
        expect(secondHalf.done?.state).toBe("normal");
    });

    it("keeps codex app-server warm (same PID) after clean interrupt with zero descendants, and terminates when a child process lingers", async () => {
        // 1. Warm stop path (no lingering child processes).
        const warmRig = createRig({ stopGraceMs: 2_000 });
        const warmSession = await warmRig.provider.session("warm-stop-session", {
            instructions: "Test.",
            tools: [],
        });
        cleanupSessions.push(warmSession);

        const warmMessages: SessionMessage[] = [
            { role: "user", content: [{ type: "text", text: "warm-hang" }] },
        ];
        const abortWarm = new AbortController();
        let pidBeforeWarmStop: number | undefined;
        let warmDone: Extract<SessionEvent, { type: "done" }> | undefined;

        for await (const event of warmSession.run(withLifetime(ctx, abortWarm.signal), {
            context: { instructions: "Test.", messages: warmMessages },
        })) {
            if (event.type === "text_delta" && event.delta === "working") {
                pidBeforeWarmStop = warmSession.processPid;
                abortWarm.abort();
            }
            if (event.type === "done") warmDone = event;
        }
        expect(warmDone?.state).toBe("cancelled");
        expect(pidBeforeWarmStop).toBeTypeOf("number");
        expect(warmSession.processPid).toBe(pidBeforeWarmStop);

        // Next turn MUST run on the exact same warm process PID.
        warmMessages.push(
            { role: "assistant", content: [{ type: "text", text: "working" }] },
            { role: "user", content: [{ type: "text", text: "echo-pid" }] },
        );
        const afterWarm = await collectTurn(warmSession, warmMessages);
        expect(afterWarm.text).toBe(`pid:${pidBeforeWarmStop}:echo-pid`);
        expect(warmSession.processPid).toBe(pidBeforeWarmStop);

        // 2. Busy descendant child path -> ProcessTreeSupervisor MUST fail closed and terminate.
        const busyRig = createRig({ stopGraceMs: 2_000 });
        const busySession = await busyRig.provider.session("busy-stop-session", {
            instructions: "Test.",
            tools: [],
        });
        cleanupSessions.push(busySession);

        const busyMessages: SessionMessage[] = [
            { role: "user", content: [{ type: "text", text: "busy-child-hang" }] },
        ];
        const abortBusy = new AbortController();
        let pidBeforeBusyStop: number | undefined;

        for await (const event of busySession.run(withLifetime(ctx, abortBusy.signal), {
            context: { instructions: "Test.", messages: busyMessages },
        })) {
            if (event.type === "text_delta" && event.delta === "spawned-child") {
                pidBeforeBusyStop = busySession.processPid;
                abortBusy.abort();
            }
        }
        expect(pidBeforeBusyStop).toBeTypeOf("number");
        // Supervisor terminated the process because its sleeper child was still alive.
        expect(busySession.processPid).toBeUndefined();

        // Next turn spawns a brand-new codex app-server with a DIFFERENT PID.
        const nextBusy = await collectTurn(busySession, [
            { role: "user", content: [{ type: "text", text: "echo-pid" }] },
        ]);
        expect(busySession.processPid).toBeTypeOf("number");
        expect(busySession.processPid).not.toBe(pidBeforeBusyStop);
        expect(nextBusy.text).toContain(`pid:${busySession.processPid}:`);
    });

    it("rewinds conversation via thread/revert, truncates ledger, never claims filesRewound, and rejects file-only scope", async () => {
        const rig = createRig();
        const session = await rig.provider.session("rewind-session", {
            instructions: "Test.",
            tools: [],
        });
        cleanupSessions.push(session);

        const messages: SessionMessage[] = [
            { role: "user", content: [{ type: "text", text: "alpha" }] },
        ];
        await collectTurn(session, messages);
        messages.push({ role: "user", content: [{ type: "text", text: "beta" }] });
        await collectTurn(session, messages);
        messages.push({ role: "user", content: [{ type: "text", text: "gamma" }] });
        await collectTurn(session, messages);

        expect(session.ports.checkpoints!.checkpoints().map((c) => c.nativeTurnEndId)).toEqual([
            "turn-1",
            "turn-2",
            "turn-3",
        ]);

        // Scope "files" must fail cleanly without calling thread/revert or touching the ledger.
        const filesOnly = await session.ports.rewind!.rewind(ctx, {
            scope: "files",
            firstDroppedTurnId: "turn-2",
        });
        expect(filesOnly).toMatchObject({
            ok: false,
            canRewind: false,
            fileCoverage: "none",
            conversationRewound: false,
            filesRewound: false,
        });
        expect(session.ports.checkpoints!.checkpoints()).toHaveLength(3);

        // Rewind to kept checkpoint "turn-1" with scope "both": reverts before "turn-2",
        // reports conversationRewound: true, filesRewound: false, fileCoverage: "none".
        const rewound = await session.ports.rewind!.rewind(ctx, {
            scope: "both",
            nativeTurnEndId: "turn-1",
        });
        expect(rewound).toEqual({
            ok: true,
            canRewind: true,
            fileCoverage: "none",
            conversationRewound: true,
            filesRewound: false,
        });

        const revertCalls = rig.readState().rpcLog.filter((r) => r.method === "thread/revert");
        expect(revertCalls).toHaveLength(1);
        expect(revertCalls[0]!.params).toEqual({
            threadId: "thread-1",
            beforeTurnId: "turn-2",
        });

        // Ledger now sits at turn-1.
        expect(session.ports.checkpoints!.checkpoints().map((c) => c.nativeTurnEndId)).toEqual([
            "turn-1",
        ]);

        // Continuing from the rewound transcript sends ONLY the new delta on thread-1!
        const rewoundMessages = messages.slice(0, 2);
        rewoundMessages.push({ role: "user", content: [{ type: "text", text: "beta-v2" }] });
        const branchTurn = await collectTurn(session, rewoundMessages);
        expect(branchTurn.text).toBe("reply:turn-4:beta-v2");
        expect(session.ports.checkpoints!.checkpoints().map((c) => c.nativeTurnEndId)).toEqual([
            "turn-1",
            "turn-4",
        ]);
    });

    it("forks natively via thread/fork with lastTurnId and inheritsFileHistory: false", async () => {
        const rig = createRig();
        const session = await rig.provider.session("fork-parent", {
            instructions: "Test.",
            tools: [],
        });
        cleanupSessions.push(session);

        const messages: SessionMessage[] = [
            { role: "user", content: [{ type: "text", text: "first" }] },
        ];
        await collectTurn(session, messages);
        messages.push({ role: "user", content: [{ type: "text", text: "second" }] });
        await collectTurn(session, messages);

        const forked = await session.ports.fork!.fork(ctx, {
            nativeLastTurnId: "turn-1",
        });
        expect(forked).toEqual({
            nativeSessionId: "fork-2",
            inheritsFileHistory: false,
        });

        const forkRpc = rig.readState().rpcLog.find((r) => r.method === "thread/fork");
        expect(forkRpc?.params).toEqual({
            threadId: "thread-1",
            lastTurnId: "turn-1",
            excludeTurns: true,
        });
        expect(rig.readState().threads["fork-2"]!.turns.map((t) => t.id)).toEqual(["turn-1"]);
    });

    it("performs native compaction via thread/compact/start and continues cleanly on the compacted thread", async () => {
        const rig = createRig();
        const session = await rig.provider.session("compact-session", {
            instructions: "System prompt.",
            tools: [],
        });
        cleanupSessions.push(session);

        const messages: SessionMessage[] = [
            { role: "user", content: [{ type: "text", text: "long history" }] },
        ];
        await collectTurn(session, messages);

        const compacted = await session.ports.compaction!.compact(ctx, {
            context: { instructions: "System prompt.", messages },
        });
        expect(compacted.status).toBe("completed");
        if (compacted.status !== "completed") throw new Error("Expected completed compaction");
        expect(compacted.usage).toEqual({
            input: 50,
            output: 15,
            cacheRead: 20,
            cacheWrite: 0,
            totalTokens: 65,
        });
        expect(compacted.context.messages).toHaveLength(1);
        expect(compacted.context.messages[0]!.role).toBe("compaction");

        // Adopting compacted.context and running a follow-up continues the SAME thread with delta only.
        const nextMessages: SessionMessage[] = [
            ...compacted.context.messages,
            { role: "user", content: [{ type: "text", text: "after-compact" }] },
        ];
        const nextTurn = await collectTurn(session, nextMessages, {
            instructions: "System prompt.",
        });
        expect(nextTurn.text).toBe("reply:turn-3:after-compact");
        const starts = rig.readState().rpcLog.filter((r) => r.method === "thread/start");
        expect(starts).toHaveLength(1);

        // Failed compaction reports status: "failed".
        const failRig = createRig({ env: { CODEX_TEST_COMPACT_FAIL: "1" } });
        const failSession = await failRig.provider.session("compact-fail", {
            instructions: "Test.",
            tools: [],
        });
        cleanupSessions.push(failSession);
        const failMsgs: SessionMessage[] = [
            { role: "user", content: [{ type: "text", text: "hi" }] },
        ];
        await collectTurn(failSession, failMsgs);
        const failed = await failSession.compact(ctx, {
            context: { instructions: "Test.", messages: failMsgs },
        });
        expect(failed).toEqual({
            status: "failed",
            kind: "inference_error",
            message: "Compaction failed upstream",
        });
    });

    it("lists and reads external Codex sessions into canonical Happy SessionMessage[] and returns undefined when missing", async () => {
        const rig = createRig({
            seedState: {
                nextThread: 3,
                nextTurn: 3,
                rpcLog: [],
                rateLimitAttempts: 0,
                skills: [],
                threads: {
                    "ext-1": {
                        id: "ext-1",
                        cwd: "/repo/app",
                        name: "Fix auth",
                        preview: "Please fix auth",
                        createdAt: 1700000000,
                        updatedAt: 1700000500,
                        turns: [
                            {
                                id: "t-1",
                                status: "completed",
                                items: [
                                    {
                                        id: "u-1",
                                        type: "userMessage",
                                        content: [
                                            {
                                                type: "text",
                                                text: "Check login.ts",
                                                text_elements: [],
                                            },
                                            { type: "image", url: "data:image/png;base64,QUJD" },
                                        ],
                                    },
                                    {
                                        id: "r-1",
                                        type: "reasoning",
                                        summary: ["Inspecting login flow"],
                                    },
                                    {
                                        id: "c-1",
                                        type: "commandExecution",
                                        command: "cat login.ts",
                                        cwd: "/repo/app",
                                        status: "completed",
                                        aggregatedOutput: "export const ok = 1;",
                                    },
                                    {
                                        id: "h-1",
                                        type: "mcpToolCall",
                                        server: "happy",
                                        tool: "open_browser",
                                        arguments: { url: "https://example.com" },
                                        status: "completed",
                                        result: { content: [{ type: "text", text: "Opened." }] },
                                    },
                                    {
                                        id: "a-1",
                                        type: "agentMessage",
                                        text: "All fixed.",
                                    },
                                ],
                            },
                        ],
                    },
                    "ext-2": {
                        id: "ext-2",
                        cwd: "/repo/other",
                        name: null,
                        preview: "Refactor tests",
                        createdAt: 1700001000,
                        updatedAt: 1700001200,
                        turns: [],
                    },
                },
            },
        });

        const page1 = await rig.provider.externalSessions.list(ctx, { limit: 1 });
        expect(page1.sessions).toEqual([
            {
                id: "ext-1",
                cwd: "/repo/app",
                title: "Fix auth",
                createdAt: 1700000000_000,
                updatedAt: 1700000500_000,
            },
        ]);
        expect(page1.nextCursor).toBe("1");

        const filtered = await rig.provider.externalSessions.list(ctx, { cwd: "/repo/other" });
        expect(filtered.sessions).toEqual([
            {
                id: "ext-2",
                cwd: "/repo/other",
                title: "Refactor tests",
                createdAt: 1700001000_000,
                updatedAt: 1700001200_000,
            },
        ]);

        const transcript = await rig.provider.externalSessions.read(ctx, "ext-1");
        expect(transcript).toBeDefined();
        expect(transcript!.summary.messageCount).toBe(4);
        expect(transcript!.messages).toEqual([
            {
                role: "user",
                content: [
                    { type: "text", text: "Check login.ts" },
                    { type: "image", mimeType: "image/png", data: "QUJD" },
                ],
            },
            {
                role: "assistant",
                content: [
                    { type: "reasoning", text: "Inspecting login flow" },
                    {
                        type: "tool_call",
                        callId: "c-1",
                        name: "execute",
                        arguments: JSON.stringify({
                            title: "cat login.ts",
                            description: "cat login.ts",
                            input: { command: "cat login.ts", cwd: "/repo/app" },
                        }),
                        server: true,
                    },
                    {
                        type: "tool_result",
                        callId: "c-1",
                        content: [{ type: "text", text: "export const ok = 1;" }],
                    },
                    {
                        type: "tool_call",
                        callId: "h-1",
                        name: "open_browser",
                        arguments: JSON.stringify({ url: "https://example.com" }),
                    },
                ],
            },
            {
                role: "tool",
                callId: "h-1",
                content: [{ type: "text", text: "Opened." }],
            },
            {
                role: "assistant",
                content: [{ type: "text", text: "All fixed." }],
            },
        ]);

        // Missing thread returns undefined.
        const missing = await rig.provider.externalSessions.read(ctx, "does-not-exist");
        expect(missing).toBeUndefined();
    });

    it("loads skills via skills/list and refreshes live on skills/changed notifying subscribers and callbacks", async () => {
        const callbackUpdates: Array<readonly HarnessSlashCommand[]> = [];
        const rig = createRig({
            callbacks: {
                onCommandsChanged: (commands) => callbackUpdates.push(commands),
            },
        });
        const session = await rig.provider.session("skills-session", {
            instructions: "Test.",
            tools: [],
        });
        cleanupSessions.push(session);

        const subscribedUpdates: Array<readonly HarnessSlashCommand[]> = [];
        const unsubscribe = session.ports.commands!.subscribe((commands) =>
            subscribedUpdates.push(commands),
        );

        const initial = await session.ports.commands!.refresh!(ctx);
        expect(initial).toEqual([
            {
                name: "review-code",
                description: "Review code changes",
                hasArguments: true,
                source: "harness",
            },
        ]);
        expect(session.ports.commands!.list()).toEqual(initial);
        expect(subscribedUpdates).toHaveLength(1);
        expect(callbackUpdates).toHaveLength(1);

        // Trigger live `skills/changed` during a turn and wait for background reload.
        const updatedPromise = new Promise<readonly HarnessSlashCommand[]>((resolve) => {
            const off = session.ports.commands!.subscribe((commands) => {
                if (commands.some((c) => c.name === "deploy-prod")) {
                    off();
                    resolve(commands);
                }
            });
        });
        await collectTurn(session, [
            { role: "user", content: [{ type: "text", text: "trigger-skills-changed" }] },
        ]);
        const updated = await updatedPromise;

        expect(updated.map((c) => c.name)).toEqual(["review-code", "deploy-prod"]);
        expect(session.ports.commands!.list().map((c) => c.name)).toEqual([
            "review-code",
            "deploy-prod",
        ]);
        expect(callbackUpdates[callbackUpdates.length - 1]!.map((c) => c.name)).toEqual([
            "review-code",
            "deploy-prod",
        ]);
        unsubscribe();
    });

    it("routes plan, diff, rate limits, requestUserInput, and all 4 approvals (including subagent routing) to HarnessCallbacks", async () => {
        const plans: HarnessPlanUpdate[] = [];
        const diffs: HarnessTurnDiffUpdate[] = [];
        const usages: ProviderUsage[] = [];
        const permissionQuestions: HarnessPermissionQuestion[] = [];
        const userInputRequests: HarnessUserInputRequest[] = [];

        const rig = createRig({
            onAccountUsage: (usage) => usages.push(usage),
            callbacks: {
                reportPlan: (plan) => plans.push(plan),
                onDiffUpdated: (diff) => diffs.push(diff),
                requestPermission: async (question) => {
                    permissionQuestions.push(question);
                    switch (permissionQuestions.length) {
                        case 1:
                            return "allow_for_session"; // subagent commandExecution
                        case 2:
                            return "allow_once"; // fileChange
                        case 3:
                            return "allow_for_session"; // permissions
                        default:
                            return { answer: "deny", reason: "External MCP denied" }; // subagent github MCP
                    }
                },
                requestUserInput: async (request) => {
                    userInputRequests.push(request);
                    return {
                        cancelled: false,
                        answers: { db: ["SQLite"] },
                    };
                },
            },
        });

        const session = await rig.provider.session("callbacks-session", {
            instructions: "Test.",
            tools: [],
        });
        cleanupSessions.push(session);

        const result = await collectTurn(session, [
            { role: "user", content: [{ type: "text", text: "callbacks-all" }] },
        ]);

        expect(result.done?.state).toBe("normal");
        expect(plans).toEqual([
            {
                turnId: "turn-1",
                explanation: "Implement feature in two steps",
                entries: [
                    { content: "Inspect files", status: "completed" },
                    { content: "Write adapter", status: "in_progress" },
                    { content: "Verify tests", status: "pending" },
                ],
            },
        ]);
        expect(diffs).toEqual([
            {
                turnId: "turn-1",
                diff: "--- a/demo.ts\n+++ b/demo.ts\n+export const ok = true;\n",
            },
        ]);
        expect(usages).toMatchObject([
            {
                providerId: "codex",
                windows: { fiveHour: { usedPercent: 37, resetsAt: 1793791365_000 } },
            },
        ]);
        expect(permissionQuestions.map((q) => q.allowForSession)).toEqual([
            true,
            true,
            true,
            false,
        ]);
        expect(permissionQuestions[0]!.action).toContain("rm -rf /outside/tmp");
        expect(permissionQuestions[3]!.action).toContain("create_issue");
        expect(userInputRequests).toEqual([
            {
                requestId: "ui-1",
                questions: [
                    {
                        id: "db",
                        header: "Database",
                        question: "Pick a database engine",
                        isOther: false,
                        isSecret: false,
                        options: [
                            { label: "SQLite", description: "Embedded" },
                            { label: "Postgres", description: "Server" },
                        ],
                    },
                ],
            },
        ]);

        expect(JSON.parse(result.text)).toEqual({
            cmdDecision: { decision: "acceptForSession" },
            fileDecision: { decision: "accept" },
            permDecision: { permissions: { network: { enabled: true } }, scope: "session" },
            mcpDecision: { action: "decline" },
            userInput: { answers: { db: { answers: ["SQLite"] } } },
        });
    });

    it("retries transient rateLimitExceeded turn.error but never retries usageLimitExceeded", async () => {
        // 1. Transient rateLimitExceeded -> retries and succeeds.
        const retryRig = createRig({ rateLimitRetryDelaysMs: [10, 10] });
        const retrySession = await retryRig.provider.session("retry-429", {
            instructions: "Test.",
            tools: [],
        });
        cleanupSessions.push(retrySession);

        const recovered = await collectTurn(retrySession, [
            { role: "user", content: [{ type: "text", text: "rate-limit-once" }] },
        ]);
        expect(recovered.done?.state).toBe("normal");
        expect(recovered.text).toBe("recovered-after-429");
        expect(recovered.events.filter((e) => e.type === "retrying")).toMatchObject([
            { type: "retrying", attempt: 1 },
        ]);

        // 2. Permanent usageLimitExceeded (even with "429" in message) -> zero retries, billing_error.
        const limitRig = createRig({ rateLimitRetryDelaysMs: [10, 10] });
        const limitSession = await limitRig.provider.session("usage-limit-session", {
            instructions: "Test.",
            tools: [],
        });
        cleanupSessions.push(limitSession);

        const failed = await collectTurn(limitSession, [
            { role: "user", content: [{ type: "text", text: "usage-limit" }] },
        ]);
        expect(failed.events.filter((e) => e.type === "retrying")).toHaveLength(0);
        expect(failed.done).toMatchObject({
            type: "done",
            state: "error",
            kind: "billing_error",
        });
        const turnStarts = limitRig.readState().rpcLog.filter((r) => r.method === "turn/start");
        expect(turnStarts).toHaveLength(1);
    });

    it("binds an external Codex thread via CheckpointPort.bindExternalSession and resumes it seamlessly on the next turn", async () => {
        const rig = createRig({
            seedState: {
                nextThread: 5,
                nextTurn: 3,
                rpcLog: [],
                rateLimitAttempts: 0,
                skills: [],
                threads: {
                    "bound-thread-99": {
                        id: "bound-thread-99",
                        cwd: "/placeholder",
                        name: "Imported work",
                        preview: "Initial question",
                        createdAt: 1700000000,
                        updatedAt: 1700000100,
                        turns: [{ id: "turn-1", status: "completed", items: [] }],
                    },
                },
            },
        });
        const session = await rig.provider.session("bound-session", {
            instructions: "Test.",
            tools: [],
        });
        cleanupSessions.push(session);

        const priorMessages: SessionMessage[] = [
            { role: "user", content: [{ type: "text", text: "Initial question" }] },
            { role: "assistant", content: [{ type: "text", text: "Initial answer" }] },
        ];
        const priorInputs = priorMessages.filter((m) => m.role !== "assistant");

        await session.ports.checkpoints!.bindExternalSession!(
            "bound-thread-99",
            rig.dir,
            priorInputs.length,
            transcriptFingerprint(priorInputs),
            {
                forkedFromSessionId: "source-thread-1",
                nativeTurnEndId: "turn-1",
                nativeUserMessageId: "turn-1",
            },
        );

        expect(session.ports.checkpoints!.latestCheckpoint()).toMatchObject({
            nativeSessionId: "bound-thread-99",
            forkedFromSessionId: "source-thread-1",
            nativeTurnEndId: "turn-1",
            consumed: 1,
        });

        const nextMessages: SessionMessage[] = [
            ...priorMessages,
            { role: "user", content: [{ type: "text", text: "Continue from bound thread" }] },
        ];
        const resumed = await collectTurn(session, nextMessages);
        expect(resumed.done?.state).toBe("normal");
        expect(resumed.text).toBe("reply:turn-3:Continue from bound thread");

        const log = rig.readState().rpcLog;
        expect(log.some((r) => r.method === "thread/start")).toBe(false);
        const resumeCall = log.find((r) => r.method === "thread/resume");
        expect(resumeCall?.params).toMatchObject({
            threadId: "bound-thread-99",
            excludeTurns: true,
        });
    });

    it("rewinds across session restarts via persisted ledger and supports rewinding before turn 1", async () => {
        const rig = createRig();
        const sessionA = await rig.provider.session("restart-rewind", {
            instructions: "Test.",
            tools: [],
        });
        cleanupSessions.push(sessionA);

        const messages: SessionMessage[] = [
            { role: "user", content: [{ type: "text", text: "first turn" }] },
        ];
        await collectTurn(sessionA, messages);
        messages.push({ role: "user", content: [{ type: "text", text: "second turn" }] });
        await collectTurn(sessionA, messages);
        sessionA.destroy();

        // New session instance with same ID loads ledger from disk and rewinds before any run().
        const sessionB = await rig.provider.session("restart-rewind", {
            instructions: "Test.",
            tools: [],
        });
        cleanupSessions.push(sessionB);

        const rewound = await sessionB.ports.rewind!.rewind(ctx, {
            scope: "conversation",
            firstDroppedTurnId: "turn-2",
        });
        expect(rewound).toEqual({
            ok: true,
            canRewind: true,
            fileCoverage: "none",
            conversationRewound: true,
            filesRewound: false,
        });
        expect(sessionB.ports.checkpoints!.checkpoints().map((c) => c.nativeTurnEndId)).toEqual([
            "turn-1",
        ]);

        // Rewind before turn-1 drops all turns (activeIndex = -1) while keeping thread-1 reusable.
        const rewoundAll = await sessionB.ports.rewind!.rewind(ctx, {
            scope: "conversation",
            firstDroppedTurnId: "turn-1",
        });
        expect(rewoundAll.ok).toBe(true);
        expect(sessionB.ports.checkpoints!.checkpoints()).toEqual([]);
        expect(sessionB.ports.checkpoints!.latestCheckpoint()).toBeUndefined();

        const freshTurn = await collectTurn(sessionB, [
            { role: "user", content: [{ type: "text", text: "brand-new-start" }] },
        ]);
        expect(freshTurn.done?.state).toBe("normal");
        expect(freshTurn.text).toContain("brand-new-start");
        // Reused thread-1 instead of creating a second thread.
        const threadStarts = rig.readState().rpcLog.filter((r) => r.method === "thread/start");
        expect(threadStarts).toHaveLength(1);
    });

    it("falls back to thread/read(includeTurns: true) when thread/turns/list is unsupported", async () => {
        const rig = createRig({
            env: { CODEX_TEST_UNSUPPORTED_TURNS_LIST: "1" },
            seedState: {
                nextThread: 2,
                nextTurn: 2,
                rpcLog: [],
                rateLimitAttempts: 0,
                skills: [],
                threads: {
                    "legacy-1": {
                        id: "legacy-1",
                        cwd: "/repo/legacy",
                        name: "Legacy thread",
                        preview: "Hello",
                        createdAt: 1700000000,
                        updatedAt: 1700000050,
                        turns: [
                            {
                                id: "t-legacy",
                                status: "completed",
                                items: [
                                    {
                                        id: "u-legacy",
                                        type: "userMessage",
                                        content: [
                                            { type: "text", text: "Legacy hi", text_elements: [] },
                                        ],
                                    },
                                    {
                                        id: "a-legacy",
                                        type: "agentMessage",
                                        text: "Legacy reply",
                                    },
                                ],
                            },
                        ],
                    },
                },
            },
        });

        const transcript = await rig.provider.externalSessions.read(ctx, "legacy-1");
        expect(transcript).toBeDefined();
        expect(transcript!.messages).toEqual([
            { role: "user", content: [{ type: "text", text: "Legacy hi" }] },
            { role: "assistant", content: [{ type: "text", text: "Legacy reply" }] },
        ]);
    });

    it("enforces read_only / full_access / auto policies, handles cancelled requestUserInput, never retries usageNotIncluded, and encodes images", async () => {
        let promptCount = 0;
        const readOnlyRig = createRig({
            permissionMode: "read_only",
            callbacks: {
                requestPermission: async () => {
                    promptCount++;
                    return "allow_once";
                },
                requestUserInput: async () => ({ cancelled: true, answers: {} }),
            },
        });
        const readOnlySession = await readOnlyRig.provider.session("ro-session", {
            instructions: "Test.",
            tools: [],
        });
        cleanupSessions.push(readOnlySession);

        const roResult = await collectTurn(readOnlySession, [
            { role: "user", content: [{ type: "text", text: "callbacks-all" }] },
        ]);
        expect(promptCount).toBe(0);
        expect(JSON.parse(roResult.text)).toEqual({
            cmdDecision: { decision: "decline" },
            fileDecision: { decision: "decline" },
            permDecision: { permissions: {} },
            mcpDecision: { action: "decline" },
            userInput: { answers: {} },
        });
        const roTurnStart = readOnlyRig.readState().rpcLog.find((r) => r.method === "turn/start");
        expect(roTurnStart?.params).toMatchObject({
            approvalPolicy: "never",
            sandboxPolicy: { type: "readOnly", networkAccess: false },
        });

        // Full access accepts all approvals without prompting, and encodes images as data URIs.
        let fullPromptCount = 0;
        const fullRig = createRig({
            permissionMode: "full_access",
            callbacks: {
                requestPermission: async () => {
                    fullPromptCount++;
                    return "deny";
                },
                requestUserInput: async () => ({ cancelled: false, answers: { db: ["Postgres"] } }),
            },
        });
        const fullSession = await fullRig.provider.session("fa-session", {
            instructions: "Test.",
            tools: [],
        });
        cleanupSessions.push(fullSession);

        const faResult = await collectTurn(fullSession, [
            {
                role: "user",
                content: [
                    { type: "text", text: "callbacks-all" },
                    { type: "image", mimeType: "image/png", data: "QUJD" },
                ],
            },
        ]);
        expect(fullPromptCount).toBe(0);
        expect(JSON.parse(faResult.text)).toEqual({
            cmdDecision: { decision: "accept" },
            fileDecision: { decision: "accept" },
            permDecision: { permissions: { network: { enabled: true } }, scope: "turn" },
            mcpDecision: { action: "accept", content: {} },
            userInput: { answers: { db: { answers: ["Postgres"] } } },
        });
        const faTurnStart = fullRig.readState().rpcLog.find((r) => r.method === "turn/start");
        expect(faTurnStart?.params).toMatchObject({
            approvalPolicy: "never",
            sandboxPolicy: { type: "dangerFullAccess" },
        });
        expect(faTurnStart?.params["input"]).toContainEqual({
            type: "image",
            url: "data:image/png;base64,QUJD",
        });

        // Auto mode sets approvalsReviewer: "auto_review", and usageNotIncluded is never retried.
        const autoRig = createRig({ permissionMode: "auto" });
        const autoSession = await autoRig.provider.session("auto-session", {
            instructions: "Test.",
            tools: [],
        });
        cleanupSessions.push(autoSession);
        const notIncluded = await collectTurn(autoSession, [
            { role: "user", content: [{ type: "text", text: "usage-not-included" }] },
        ]);
        expect(notIncluded.events.filter((e) => e.type === "retrying")).toHaveLength(0);
        expect(notIncluded.done).toMatchObject({
            type: "done",
            state: "error",
            kind: "billing_error",
        });
        const autoTurnStart = autoRig.readState().rpcLog.find((r) => r.method === "turn/start");
        expect(autoTurnStart?.params).toMatchObject({
            approvalPolicy: "on-request",
            approvalsReviewer: "auto_review",
        });
    });

    it("handles Codex 0.160.1 imageGeneration items (result: string) in streaming turn/completed and externalSessions.read, and pairs functionCallOutput inside assistant", async () => {
        const rig = createRig();
        const session = await rig.provider.session("image-gen-session", {
            instructions: "Test.",
            tools: [],
        });
        cleanupSessions.push(session);

        // 1. Streaming turn/completed carrying an imageGeneration item with `result: string` must not drop.
        const result = await collectTurn(session, [
            { role: "user", content: [{ type: "text", text: "image-gen-turn" }] },
        ]);
        expect(result.done?.state).toBe("normal");
        expect(result.text).toBe("generated-image");

        // 2. Unit-check codexItemResultText for string result and object result variants.
        expect(
            codexItemResultText({
                id: "img-1",
                type: "imageGeneration",
                result: "iVBORw0KGgo=",
                status: "completed",
            }),
        ).toBe("iVBORw0KGgo=");
        expect(
            codexItemResultText({
                id: "mcp-1",
                type: "mcpToolCall",
                result: { content: [], structuredContent: { ok: true } },
            }),
        ).toBe('{"ok":true}');

        // 3. externalSessions.read() handles both imageGeneration and functionCallOutput cleanly.
        const readRig = createRig({
            seedState: {
                nextThread: 2,
                nextTurn: 2,
                rpcLog: [],
                rateLimitAttempts: 0,
                skills: [],
                threads: {
                    "ext-img-fn": {
                        id: "ext-img-fn",
                        cwd: "/nonexistent/deleted-worktree",
                        name: "Image + Function",
                        preview: "Draw and run",
                        createdAt: 1700000000,
                        updatedAt: 1700000050,
                        turns: [
                            {
                                id: "t-img-1",
                                status: "completed",
                                items: [
                                    {
                                        id: "u-1",
                                        type: "userMessage",
                                        content: [
                                            {
                                                type: "text",
                                                text: "Draw circle",
                                                text_elements: [],
                                            },
                                        ],
                                    },
                                    {
                                        id: "img-1",
                                        type: "imageGeneration",
                                        status: "completed",
                                        result: "iVBORw0KGgo=",
                                        revisedPrompt: "Red circle",
                                    },
                                    {
                                        id: "fn-1",
                                        type: "functionCallOutput",
                                        name: "check_status",
                                        namespace: "ops",
                                        output: "all green",
                                    },
                                    {
                                        id: "a-1",
                                        type: "agentMessage",
                                        text: "Done drawing.",
                                    },
                                ],
                            },
                        ],
                    },
                },
            },
        });

        const transcript = await readRig.provider.externalSessions.read(ctx, "ext-img-fn", {
            cwd: "/nonexistent/deleted-worktree",
        });
        expect(transcript).toBeDefined();
        // Zero orphan `role: "tool"` messages; functionCallOutput is paired inside `assistant`.
        expect(transcript!.messages.some((m) => m.role === "tool")).toBe(false);
        expect(transcript!.messages).toEqual([
            { role: "user", content: [{ type: "text", text: "Draw circle" }] },
            {
                role: "assistant",
                content: [
                    {
                        type: "tool_call",
                        callId: "fn-1",
                        name: "ops__check_status",
                        arguments: JSON.stringify({
                            title: "ops__check_status",
                            description: "ops__check_status",
                        }),
                        server: true,
                    },
                    {
                        type: "tool_result",
                        callId: "fn-1",
                        content: [{ type: "text", text: "all green" }],
                    },
                    { type: "text", text: "Done drawing." },
                ],
            },
        ]);
    });

    it("preserves trailing unconsumed messages during automatic pre-inference compact() and delivers them on the next run()", async () => {
        const rig = createRig();
        const session = await rig.provider.session("auto-compact-session", {
            instructions: "System prompt.",
            tools: [],
        });
        cleanupSessions.push(session);

        // Turn 1 consumed by Codex (ledger consumed: 1).
        const messages: SessionMessage[] = [
            { role: "user", content: [{ type: "text", text: "turn one" }] },
        ];
        await collectTurn(session, messages, { instructions: "System prompt." });

        // AgentBase appends U2 and runs pre-inference compaction before U2 has been sent to Codex.
        const pendingUserMessage: SessionMessage = {
            role: "user",
            content: [{ type: "text", text: "unconsumed-after-compact" }],
        };
        const preCompactMessages: SessionMessage[] = [...messages, pendingUserMessage];

        const compacted = await session.compact(ctx, {
            context: { instructions: "System prompt.", messages: preCompactMessages },
        });
        expect(compacted.status).toBe("completed");
        if (compacted.status !== "completed") throw new Error("Expected completed compaction");
        expect(compacted.preservedMessages).toEqual([pendingUserMessage]);
        expect(compacted.context.messages).toHaveLength(2);
        expect(compacted.context.messages[0]!.role).toBe("compaction");
        expect(compacted.context.messages[1]).toEqual(pendingUserMessage);

        // Immediately run with the compacted context: Codex continues the same thread and receives U2!
        const nextMessages: SessionMessage[] = [...compacted.context.messages];
        const nextTurn = await collectTurn(session, nextMessages, {
            instructions: "System prompt.",
        });
        expect(nextTurn.done?.state).toBe("normal");
        expect(nextTurn.text).toBe("reply:turn-3:unconsumed-after-compact");
        const starts = rig.readState().rpcLog.filter((r) => r.method === "thread/start");
        expect(starts).toHaveLength(1);
    });

    it("terminates active run(), hanging initialize(), and retry backoff promptly when session.destroy() is called", async () => {
        // 1. destroy() mid-turn while waiting on streaming items wakes the generator promptly.
        const midTurnRig = createRig();
        const midTurnSession = await midTurnRig.provider.session("destroy-mid-turn", {
            instructions: "Test.",
            tools: [],
        });
        cleanupSessions.push(midTurnSession);

        let midTurnDone: Extract<SessionEvent, { type: "done" }> | undefined;
        for await (const event of midTurnSession.run(ctx, {
            context: {
                instructions: "Test.",
                messages: [{ role: "user", content: [{ type: "text", text: "warm-hang" }] }],
            },
        })) {
            if (event.type === "text_delta" && event.delta === "working") {
                midTurnSession.destroy();
            }
            if (event.type === "done") midTurnDone = event;
        }
        expect(midTurnDone).toMatchObject({ type: "done", state: "error" });

        // 2. destroy() during a hanging initialize() aborts connection immediately.
        const hangInitRig = createRig({ env: { CODEX_TEST_HANG_INIT: "1" } });
        const hangInitSession = await hangInitRig.provider.session("destroy-init", {
            instructions: "Test.",
            tools: [],
        });
        cleanupSessions.push(hangInitSession);

        const initRunPromise = collectTurn(hangInitSession, [
            { role: "user", content: [{ type: "text", text: "hello" }] },
        ]);
        setTimeout(() => hangInitSession.destroy(), 40);
        const initOutcome = await initRunPromise;
        expect(initOutcome.done).toMatchObject({ type: "done", state: "error" });

        // 3. destroy() during long rate-limit retry backoff wakes immediately instead of waiting.
        const retryRig = createRig({ rateLimitRetryDelaysMs: [60_000] });
        const retrySession = await retryRig.provider.session("destroy-retry", {
            instructions: "Test.",
            tools: [],
        });
        cleanupSessions.push(retrySession);

        let retryDone: Extract<SessionEvent, { type: "done" }> | undefined;
        for await (const event of retrySession.run(ctx, {
            context: {
                instructions: "Test.",
                messages: [{ role: "user", content: [{ type: "text", text: "rate-limit-once" }] }],
            },
        })) {
            if (event.type === "retrying") {
                retrySession.destroy();
            }
            if (event.type === "done") retryDone = event;
        }
        expect(retryDone).toMatchObject({ type: "done", state: "error" });
    });

    it("honors ctx.lifetime abort in ExternalSessionsPort.list() and read() before spawn and mid-request", async () => {
        // 1. Already-aborted ctx.lifetime must reject without spawning any subprocess.
        const preAbortRig = createRig();
        const preAborted = new AbortController();
        preAborted.abort();
        const preAbortedCtx = withLifetime(ctx, preAborted.signal);

        await expect(
            preAbortRig.provider.externalSessions.list(preAbortedCtx, {
                cwd: "/nonexistent/filter-dir",
            }),
        ).rejects.toThrow(/cancelled/i);
        await expect(
            preAbortRig.provider.externalSessions.read(preAbortedCtx, "any-id", {
                cwd: "/nonexistent/filter-dir",
            }),
        ).rejects.toThrow(/cancelled/i);
        expect(existsSync(preAbortRig.stateFile)).toBe(false);

        // 2. Abort after initialize() while thread/list is hanging terminates ephemeral client promptly.
        const hangListRig = createRig({ env: { CODEX_TEST_HANG_THREAD_LIST: "1" } });
        const listController = new AbortController();
        setTimeout(() => listController.abort(), 60);
        await expect(
            hangListRig.provider.externalSessions.list(withLifetime(ctx, listController.signal), {
                cwd: "/nonexistent/filter-dir",
            }),
        ).rejects.toThrow(/cancelled/i);

        // 3. Abort after initialize() while thread/read is hanging terminates ephemeral client promptly.
        const hangReadRig = createRig({ env: { CODEX_TEST_HANG_THREAD_READ: "1" } });
        const readController = new AbortController();
        setTimeout(() => readController.abort(), 60);
        await expect(
            hangReadRig.provider.externalSessions.read(
                withLifetime(ctx, readController.signal),
                "ext-1",
                { cwd: "/nonexistent/filter-dir" },
            ),
        ).rejects.toThrow(/cancelled/i);
    });

    it("derives allowForSession from Codex 0.160.1 commandExecution approval payload (without availableDecisions)", async () => {
        const questions: HarnessPermissionQuestion[] = [];
        const rig = createRig({
            callbacks: {
                requestPermission: async (question) => {
                    questions.push(question);
                    return question.allowForSession ? "allow_for_session" : "allow_once";
                },
            },
        });
        const session = await rig.provider.session("cmd-approval-v2-session", {
            instructions: "Test.",
            tools: [],
        });
        cleanupSessions.push(session);

        const result = await collectTurn(session, [
            { role: "user", content: [{ type: "text", text: "command-approval-v2" }] },
        ]);
        expect(result.done?.state).toBe("normal");
        expect(questions).toHaveLength(2);
        // Normal command (networkApprovalContext: null) allows session-wide approval.
        expect(questions[0]!.allowForSession).toBe(true);
        // Managed-network command (networkApprovalContext non-null) does not offer session-wide approval.
        expect(questions[1]!.allowForSession).toBe(false);
        expect(JSON.parse(result.text)).toEqual({
            normalCmd: { decision: "acceptForSession" },
            networkCmd: { decision: "accept" },
        });
    });
});
