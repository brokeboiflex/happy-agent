import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type * as acp from "@agentclientprotocol/sdk";
import { createRootContext, withLifetime } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
    deriveHarnessCapabilities,
    type HarnessCallbacks,
    type HarnessPlanUpdate,
    type HarnessSlashCommand,
} from "@/core/HarnessPorts.js";
import { SessionAssistantMessageAccumulator } from "@/core/SessionAssistantMessageAccumulator.js";
import type { SessionMessage } from "@/core/SessionContext.js";
import type { SessionEvent } from "@/core/SessionEvent.js";
import { ForeignSessionLedger, transcriptFingerprint } from "@/harness/ForeignSessionLedger.js";
import type { AcpConnect, AcpConnection } from "@/protocol/acp/AcpConnection.js";
import {
    AcpProvider,
    type AcpAgentLaunch,
    type AcpTurnEnvironment,
} from "@/protocol/acp/AcpProvider.js";
import type { AcpSession } from "@/protocol/acp/AcpSession.js";
import { acpConnectionSpawn } from "@/protocol/acp/impl/acpConnectionSpawn.js";
import { acpSessionRecordWrite } from "@/protocol/acp/impl/acpSessionStore.js";

const AGENT = fileURLToPath(new URL("./fixtures/scriptedAcpAgent.mjs", import.meta.url));

const open: AcpSession[] = [];
afterEach(async () => {
    await Promise.all(open.splice(0).map((session) => session.destroy()));
});

function isProcessAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException | undefined)?.code === "EPERM";
    }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("Timed out waiting for condition.");
}

function createHarness(
    options: {
        env?: Record<string, string>;
        connect?: (launch: AcpAgentLaunch) => AcpConnect;
        providerCallbacks?: HarnessCallbacks;
        turnCallbacks?: HarnessCallbacks;
        askPermission?: AcpTurnEnvironment["askPermission"];
    } = {},
) {
    const directory = mkdtempSync(join(tmpdir(), "acp-native-cap-"));
    const logPath = join(directory, "agent.jsonl");
    const stateDirectory = join(directory, "state");
    const launch: AcpAgentLaunch = {
        command: process.execPath,
        args: [AGENT],
        env: { SCRIPTED_ACP_LOG: logPath, ...options.env },
    };
    const provider = new AcpProvider({
        launch,
        ...(options.connect === undefined ? {} : { connect: options.connect(launch) }),
        stateDirectory,
        ...(options.providerCallbacks === undefined
            ? {}
            : { callbacks: options.providerCallbacks }),
        environment: () => ({
            cwd: directory,
            permissionMode: "workspace_write",
            ...(options.askPermission === undefined
                ? {}
                : { askPermission: options.askPermission }),
            ...(options.turnCallbacks === undefined ? {} : { callbacks: options.turnCallbacks }),
        }),
    });
    const messages: SessionMessage[] = [];

    const readLog = (): Record<string, unknown>[] => {
        if (!existsSync(logPath)) return [];
        const raw = readFileSync(logPath, "utf8").trim();
        if (raw.length === 0) return [];
        return raw.split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    };

    return {
        directory,
        logPath,
        stateDirectory,
        launch,
        provider,
        messages,
        log: readLog,
        async waitForLog(predicate: (entry: Record<string, unknown>) => boolean): Promise<void> {
            await waitUntil(() => readLog().some(predicate), 10_000);
        },
        async session(id = "agent-cap"): Promise<AcpSession> {
            const session = await provider.session(id, { instructions: "Be Happy.", tools: [] });
            open.push(session);
            return session;
        },
        user(text: string): void {
            messages.push({ role: "user", content: [{ type: "text", text }] });
        },
        async run(session: AcpSession, signal?: AbortSignal): Promise<SessionEvent[]> {
            const events: SessionEvent[] = [];
            const accumulator = new SessionAssistantMessageAccumulator();
            const ctx = withLifetime(
                createRootContext().named("acp-cap-test"),
                signal ?? new AbortController().signal,
            );
            for await (const event of session.run(ctx, {
                context: { instructions: "Be Happy.", messages },
                model: "m1",
            })) {
                events.push(event);
                accumulator.add(event);
                if (event.type === "done") break;
            }
            const message = accumulator.message();
            if (message !== undefined) messages.push(message);
            return events;
        },
    };
}

const textOf = (events: readonly SessionEvent[]) =>
    events.map((event) => (event.type === "text_delta" ? event.delta : "")).join("");
const doneOf = (events: readonly SessionEvent[]) => events.find((event) => event.type === "done");

describe("AcpAdapter native capabilities & hexagonal ports", () => {
    it.skipIf(process.platform === "win32")(
        "keeps the ACP process warm on clean cancel with zero children, and hard-terminates both agent and child when a lingering child survives",
        async () => {
            // 1. Warm stop: clean cancel with zero children reuses the exact same PID.
            const warm = createHarness();
            const warmSession = await warm.session("warm-agent");
            warm.user("wait for me");
            const warmAbort = new AbortController();
            const warmRunning = warm.run(warmSession, warmAbort.signal);
            await warm.waitForLog((e) => e.method === "prompt");
            warmAbort.abort();
            expect(doneOf(await warmRunning)).toMatchObject({ state: "cancelled" });

            warm.user("after warm stop");
            expect(textOf(await warm.run(warmSession))).toBe("echo:after warm stop");
            const warmLog = warm.log();
            expect(new Set(warmLog.map((e) => e.pid)).size).toBe(1);
            expect(warmLog.filter((e) => e.method === "loadSession")).toHaveLength(0);

            // 2. Forced termination: a lingering child forces full process-tree kill and reload.
            const dirty = createHarness();
            const dirtySession = await dirty.session("dirty-agent");
            dirty.user("spawn child");
            const dirtyAbort = new AbortController();
            const dirtyRunning = dirty.run(dirtySession, dirtyAbort.signal);
            await dirty.waitForLog((e) => e.method === "spawnChild");
            const childPid = dirty.log().find((e) => e.method === "spawnChild")?.childPid as number;
            expect(Number.isInteger(childPid)).toBe(true);
            expect(isProcessAlive(childPid)).toBe(true);

            dirtyAbort.abort();
            expect(doneOf(await dirtyRunning)).toMatchObject({ state: "cancelled" });

            // Trigger next turn (waits for stopTurnGracefully to finish terminating).
            dirty.user("after dirty stop");
            expect(textOf(await dirty.run(dirtySession))).toBe("echo:after dirty stop");
            // Both the original agent process and the lingering child must be dead.
            await waitUntil(() => !isProcessAlive(childPid), 5_000);
            expect(isProcessAlive(childPid)).toBe(false);
            const dirtyLog = dirty.log();
            expect(new Set(dirtyLog.map((e) => e.pid)).size).toBe(2);
            expect(dirtyLog.filter((e) => e.method === "loadSession")).toHaveLength(1);
        },
        30_000,
    );

    it("fails closed and terminates custom in-process connections without pid or inspectProcessTree on stop", async () => {
        const terminated = vi.fn();
        let connectCount = 0;
        let resolveExit!: (error: Error) => void;
        let resolvePrompt!: (response: acp.PromptResponse) => void;

        const customConnect: AcpConnect = async () => {
            connectCount++;
            const exited = new Promise<Error>((resolve) => {
                resolveExit = resolve;
            });
            return {
                conn: {
                    newSession: async () => ({ sessionId: `custom-${connectCount}` }),
                    loadSession: async () => ({}),
                    resumeSession: async () => ({}),
                    setSessionConfigOption: async () => ({ configOptions: [] }),
                    prompt: async () =>
                        await new Promise<acp.PromptResponse>((resolve) => {
                            resolvePrompt = resolve;
                        }),
                    cancel: async () => {
                        resolvePrompt({ stopReason: "cancelled" });
                    },
                },
                init: {
                    protocolVersion: 1,
                    agentCapabilities: { loadSession: true },
                } as acp.InitializeResponse,
                exited,
                stderr: () => "",
                processGroups: () => [],
                terminate: (groups) => {
                    terminated(groups);
                    resolveExit(new Error("terminated"));
                },
            } satisfies AcpConnection;
        };

        const h = createHarness({ connect: () => customConnect });
        const session = await h.session("custom-inproc");
        h.user("turn 1");
        const abort = new AbortController();
        const running = h.run(session, abort.signal);
        await waitUntil(() => resolvePrompt !== undefined);
        abort.abort();
        expect(doneOf(await running)).toMatchObject({ state: "cancelled" });

        // Next turn reconnects because custom connection without pid/inspectProcessTree failed closed.
        resolvePrompt = undefined as unknown as typeof resolvePrompt;
        h.user("turn 2");
        const second = h.run(session);
        await waitUntil(() => resolvePrompt !== undefined);
        resolvePrompt({ stopReason: "end_turn" });
        await second;
        expect(terminated).toHaveBeenCalledTimes(1);
        expect(connectCount).toBe(2);
    }, 15_000);

    it("captures available_commands_update (early and mid-turn) on commands port, subscribers, and callbacks.onCommandsChanged without breaking 429 retries", async () => {
        const callbackHistory: (readonly HarnessSlashCommand[])[] = [];
        const subscriberHistory: (readonly HarnessSlashCommand[])[] = [];
        const h = createHarness({
            env: {
                SCRIPTED_ACP_COMMANDS: JSON.stringify([
                    {
                        name: "init_cmd",
                        description: "Announced during newSession",
                        input: { hint: "<topic>" },
                    },
                ]),
            },
            turnCallbacks: {
                onCommandsChanged: (commands) => callbackHistory.push(commands),
            },
        });
        const session = await h.session("cmd-agent");
        const unsubscribe = session.ports.commands!.subscribe((commands) =>
            subscriberHistory.push(commands),
        );
        expect(session.ports.commands!.list()).toEqual([]);

        // Turn 1: early available_commands_update during newSession is captured immediately.
        h.user("hello");
        await h.run(session);
        expect(session.ports.commands!.list()).toEqual([
            {
                name: "init_cmd",
                description: "Announced during newSession",
                argumentHint: "<topic>",
                hasArguments: true,
                source: "harness",
            },
        ]);
        expect(subscriberHistory).toHaveLength(1);
        expect(callbackHistory).toHaveLength(1);

        // Turn 2: mid-turn available_commands_update updates list, notifies active subscribers,
        // and respects unsubscribe.
        h.user("announce commands");
        await h.run(session);
        const expectedUpdated: HarnessSlashCommand[] = [
            {
                name: "review",
                description: "Review recent changes",
                argumentHint: "<target>",
                hasArguments: true,
                source: "harness",
            },
            {
                name: "compact_plan",
                description: "Summarize current plan",
                hasArguments: false,
                source: "harness",
            },
        ];
        expect(session.ports.commands!.list()).toEqual(expectedUpdated);
        expect(subscriberHistory.at(-1)).toEqual(expectedUpdated);
        expect(callbackHistory.at(-1)).toEqual(expectedUpdated);

        unsubscribe();

        // Turn 3: available_commands_update right before 429 must NOT suppress rate-limit retry.
        h.user("throttled with commands");
        const retryEvents = await h.run(session);
        expect(retryEvents.some((e) => e.type === "retrying")).toBe(true);
        expect(doneOf(retryEvents)).toMatchObject({ state: "normal" });
        expect(session.ports.commands!.list()).toEqual([
            {
                name: "retry_safe",
                description: "Emitted before 429",
                hasArguments: false,
                source: "harness",
            },
        ]);
        // Unsubscribed listener did not receive the 3rd update.
        expect(subscriberHistory).toHaveLength(2);
    }, 30_000);

    it("forwards ACP plan, plan_update (items/markdown/file), and plan_removed to callbacks.reportPlan", async () => {
        const plans: HarnessPlanUpdate[] = [];
        const h = createHarness({
            providerCallbacks: {
                reportPlan: (plan) => plans.push(plan),
            },
        });
        const session = await h.session("plan-agent");
        h.user("send plan");
        expect(textOf(await h.run(session))).toBe("plan-sent");

        expect(plans).toEqual([
            {
                entries: [
                    { content: "Inspect protocol", priority: "high", status: "completed" },
                    { content: "Implement adapter", priority: "medium", status: "in_progress" },
                ],
            },
            {
                planId: "plan-1",
                entries: [{ content: "Ship tests", priority: "low", status: "pending" }],
            },
            {
                planId: "plan-2",
                explanation: "# Detailed markdown plan",
                entries: [],
            },
            {
                planId: "plan-3",
                explanation: "file:///tmp/plan.md",
                entries: [],
            },
            {
                planId: "plan-1",
                removed: true,
                entries: [],
            },
        ]);
    }, 30_000);

    it("prefers callbacks.requestPermission over legacy askPermission while preserving askPermission fallback", async () => {
        const callbackSpy = vi.fn(async () => "allow_once" as const);
        const legacySpy = vi.fn(async () => "deny" as const);

        const h = createHarness({
            turnCallbacks: { requestPermission: callbackSpy },
            askPermission: legacySpy,
        });
        const session = await h.session("perm-agent");
        h.user("needs permission");
        expect(textOf(await h.run(session))).toBe("permission=yes");
        expect(callbackSpy).toHaveBeenCalledTimes(1);
        expect(legacySpy).not.toHaveBeenCalled();

        // Fallback to providerCallbacks.requestPermission when turnCallbacks omits it.
        const providerSpy = vi.fn(async () => "allow_for_session" as const);
        const h2 = createHarness({
            providerCallbacks: { requestPermission: providerSpy },
            askPermission: legacySpy,
        });
        const session2 = await h2.session("perm-agent-2");
        h2.user("needs permission");
        expect(textOf(await h2.run(session2))).toBe("permission=always");
        expect(providerSpy).toHaveBeenCalledTimes(1);
        expect(legacySpy).not.toHaveBeenCalled();
    }, 30_000);

    it("dynamically exposes ForkPort only when sessionCapabilities.fork is advertised and forks without mutating the parent session", async () => {
        // Without sessionCapabilities.fork: fork port is absent.
        const plain = createHarness();
        const plainSession = await plain.session("no-fork");
        expect(plainSession.ports.fork).toBeUndefined();
        expect(deriveHarnessCapabilities(plainSession, plain.provider)).toEqual({
            steering: "interrupt",
            compaction: "handoff",
            rewind: {
                conversation: false,
                files: false,
                fileCoverage: "none",
                dryRun: false,
            },
            fork: false,
            nativeCommands: true,
            externalSessions: true,
        });
        plain.user("hello");
        await plain.run(plainSession);
        expect(plainSession.ports.fork).toBeUndefined();
        expect(deriveHarnessCapabilities(plainSession, plain.provider).fork).toBe(false);

        // With sessionCapabilities.fork: fork port appears dynamically after connect and calls session/fork.
        const forkable = createHarness({
            env: {
                SCRIPTED_ACP_CAPABILITIES: JSON.stringify({
                    sessionCapabilities: { fork: {}, resume: {} },
                }),
            },
        });
        const session = await forkable.session("forkable-agent");
        expect(session.ports.fork).toBeUndefined();
        forkable.user("hello parent");
        await forkable.run(session);

        expect(session.ports.fork).toBeDefined();
        expect(deriveHarnessCapabilities(session, forkable.provider).fork).toBe(true);
        const parentSessionId = session.ports.checkpoints!.latestCheckpoint()!.nativeSessionId;

        const ctx = createRootContext().named("fork-test");
        const forked = await session.ports.fork!.fork(ctx, { title: "Exploratory branch" });
        expect(forked.nativeSessionId).toMatch(/^fork-/u);
        expect(forked.nativeSessionId).not.toBe(parentSessionId);
        expect(forked.inheritsFileHistory).toBe(false);

        expect(forkable.log().find((e) => e.method === "forkSession")).toMatchObject({
            sourceSessionId: parentSessionId,
            sessionId: forked.nativeSessionId,
            title: "Exploratory branch",
        });

        // Parent session stays on its original nativeSessionId on subsequent turns.
        forkable.user("parent continues");
        await forkable.run(session);
        expect(session.ports.checkpoints!.latestCheckpoint()!.nativeSessionId).toBe(
            parentSessionId,
        );
    }, 30_000);

    it("dynamically exposes SteeringPort when conn.steer is implemented", async () => {
        const h = createHarness({
            connect: (launch) => async (cwd, client, signal) => {
                const connection = await acpConnectionSpawn(launch, cwd, client, signal);
                const conn = connection.conn as acp.ClientSideConnection;
                return {
                    ...connection,
                    conn: Object.assign(Object.create(conn) as typeof conn, {
                        steer: async (params: { sessionId: string; prompt: acp.ContentBlock[] }) =>
                            (
                                await conn.extMethod("_happy/steer", {
                                    sessionId: params.sessionId,
                                    text: params.prompt
                                        .map((b) => (b.type === "text" ? b.text : ""))
                                        .join(""),
                                })
                            ).taken === true,
                    }),
                };
            },
        });
        const session = await h.session("steer-port-agent");
        expect(session.ports.steering).toBeUndefined();
        expect(deriveHarnessCapabilities(session, h.provider).steering).toBe("interrupt");

        h.user("wait for live steer");
        const running = h.run(session);
        await h.waitForLog((e) => e.method === "prompt");

        expect(session.ports.steering).toBeDefined();
        expect(deriveHarnessCapabilities(session, h.provider).steering).toBe("live");
        await expect(
            session.ports.steering!.steer([{ type: "text", text: "direct-steer" }]),
        ).resolves.toBe(true);
        expect(textOf(await running)).toBe("steered:direct-steer");
    }, 30_000);

    it("persists per-turn checkpoints via ForeignSessionLedger, upgrades legacy v1 records transparently, and restores sessions bound via bindExternalSession", async () => {
        // 1. Multi-turn checkpoints in v2 ledger.
        const h = createHarness({
            env: {
                SCRIPTED_ACP_CAPABILITIES: JSON.stringify({
                    sessionCapabilities: { resume: {}, list: {}, fork: {} },
                }),
            },
        });
        const session = await h.session("ledger-agent");
        h.user("turn one");
        await h.run(session);
        const cp1 = session.ports.checkpoints!.latestCheckpoint();
        expect(cp1).toBeDefined();
        expect(cp1!.consumed).toBe(1);
        expect(session.ports.checkpoints!.checkpoints()).toHaveLength(1);

        h.user("turn two");
        await h.run(session);
        const cp2 = session.ports.checkpoints!.latestCheckpoint();
        expect(cp2!.nativeSessionId).toBe(cp1!.nativeSessionId);
        expect(cp2!.consumed).toBe(2);
        expect(session.ports.checkpoints!.checkpoints()).toHaveLength(2);

        // Verify v2 format on disk.
        const ledger = new ForeignSessionLedger(h.stateDirectory, "ledger-agent");
        const onDisk = await ledger.load();
        expect(onDisk?.version).toBe(2);
        expect(onDisk?.checkpoints).toHaveLength(2);

        // 2. Transparent upgrade from legacy v1 acpSessionStore file.
        const legacyInput: SessionMessage[] = [
            { role: "user", content: [{ type: "text", text: "legacy turn" }] },
        ];
        await acpSessionRecordWrite(h.stateDirectory, "legacy-agent", {
            acpSessionId: cp1!.nativeSessionId,
            cwd: h.directory,
            consumed: 1,
            fingerprint: transcriptFingerprint(legacyInput),
        });
        const legacySession = await h.session("legacy-agent");
        h.messages.splice(
            0,
            h.messages.length,
            ...legacyInput,
            { role: "assistant", content: [{ type: "text", text: "old reply" }] },
            { role: "user", content: [{ type: "text", text: "continued after upgrade" }] },
        );
        expect(textOf(await h.run(legacySession))).toBe("echo:continued after upgrade");
        expect(h.log().some((e) => e.method === "resumeSession")).toBe(true);
        const upgradedLedger = new ForeignSessionLedger(h.stateDirectory, "legacy-agent");
        const upgradedRecord = await upgradedLedger.load();
        expect(upgradedRecord?.version).toBe(2);
        expect(upgradedRecord?.checkpoints).toHaveLength(2);

        // 3. CheckpointPort.bindExternalSession() restores an external session on the next turn.
        const boundHistory: SessionMessage[] = [
            { role: "user", content: [{ type: "text", text: "imported prompt" }] },
        ];
        const boundSession = await h.session("bound-agent");
        await boundSession.ports.checkpoints!.bindExternalSession!(
            cp1!.nativeSessionId,
            h.directory,
            1,
            transcriptFingerprint(boundHistory),
            { forkedFromSessionId: "origin-session" },
        );
        expect(boundSession.ports.checkpoints!.latestCheckpoint()).toMatchObject({
            nativeSessionId: cp1!.nativeSessionId,
            consumed: 1,
            forkedFromSessionId: "origin-session",
        });

        // Verify persistence works even on a brand new session instance for the same ID.
        await boundSession.destroy();
        const reopenedBound = await h.session("bound-agent");
        h.messages.splice(
            0,
            h.messages.length,
            ...boundHistory,
            { role: "assistant", content: [{ type: "text", text: "imported answer" }] },
            { role: "user", content: [{ type: "text", text: "new turn on bound session" }] },
        );
        expect(textOf(await h.run(reopenedBound))).toBe("echo:new turn on bound session");
        expect(
            h
                .log()
                .filter(
                    (e) => e.method === "resumeSession" && e.sessionId === cp1!.nativeSessionId,
                ),
        ).toHaveLength(2);
    }, 30_000);

    it("exposes ExternalSessionsPort on AcpProvider for list() and loadSession replay read(), returning empty/undefined cleanly when unsupported", async () => {
        // 1. Unsupported agent (no sessionCapabilities.list, loadSession: false).
        const unsupported = createHarness({
            env: {
                SCRIPTED_ACP_CAPABILITIES: JSON.stringify({ loadSession: false }),
            },
        });
        const ctx = createRootContext().named("ext-sessions-test");
        expect(unsupported.provider.externalSessions).toBeDefined();
        await expect(unsupported.provider.externalSessions!.list(ctx)).resolves.toEqual({
            sessions: [],
        });
        await expect(
            unsupported.provider.externalSessions!.read(ctx, "missing-session"),
        ).resolves.toBeUndefined();

        // 2. Supported agent: list() with cwd/cursor/limit and read() capturing full replay into SessionMessage[].
        const replayUpdates: acp.SessionUpdate[] = [
            {
                sessionUpdate: "session_info_update",
                title: "Refactor Auth Flow",
                updatedAt: "2026-12-16T10:00:00.000Z",
            },
            {
                sessionUpdate: "user_message_chunk",
                messageId: "u1",
                content: { type: "text", text: "Please inspect " },
            },
            {
                sessionUpdate: "user_message_chunk",
                messageId: "u1",
                content: { type: "text", text: "auth.ts" },
            },
            {
                sessionUpdate: "agent_thought_chunk",
                messageId: "a1",
                content: { type: "text", text: "Checking auth module." },
            },
            {
                sessionUpdate: "tool_call",
                toolCallId: "tc-1",
                title: "Read auth.ts",
                kind: "read",
                status: "completed",
                content: [
                    { type: "content", content: { type: "text", text: "export const ok = true;" } },
                ],
            },
            {
                sessionUpdate: "agent_message_chunk",
                messageId: "a1",
                content: { type: "text", text: "Everything in auth.ts looks clean." },
            },
            {
                sessionUpdate: "user_message_chunk",
                messageId: "u2",
                content: { type: "text", text: "Great, ship it." },
            },
            {
                sessionUpdate: "agent_message_chunk",
                messageId: "a2",
                content: { type: "text", text: "Shipped!" },
            },
        ];

        const supported = createHarness({
            env: {
                SCRIPTED_ACP_CAPABILITIES: JSON.stringify({
                    loadSession: true,
                    sessionCapabilities: { list: {} },
                }),
                SCRIPTED_ACP_PAGE_SIZE: "1",
                SCRIPTED_ACP_REPLAY: JSON.stringify(replayUpdates),
            },
        });

        // Pre-populate two sessions in the agent's session registry.
        writeFileSync(
            `${supported.logPath}.sessions`,
            JSON.stringify({
                "ext-1": {
                    sessionId: "ext-1",
                    cwd: supported.directory,
                    title: "First external",
                    updatedAt: "2026-12-15T09:00:00.000Z",
                    _meta: { createdAt: "2026-12-15T08:00:00.000Z" },
                },
                "ext-2": {
                    sessionId: "ext-2",
                    cwd: supported.directory,
                    title: "Second external",
                    updatedAt: "2026-12-16T09:00:00.000Z",
                },
            }),
        );

        const page1 = await supported.provider.externalSessions!.list(ctx, {
            cwd: supported.directory,
        });
        expect(page1.sessions).toEqual([
            {
                id: "ext-1",
                cwd: supported.directory,
                title: "First external",
                updatedAt: Date.parse("2026-12-15T09:00:00.000Z"),
                createdAt: Date.parse("2026-12-15T08:00:00.000Z"),
            },
        ]);
        expect(page1.nextCursor).toBe("1");

        const page2 = await supported.provider.externalSessions!.list(ctx, {
            cwd: supported.directory,
            cursor: page1.nextCursor!,
        });
        expect(page2.sessions).toEqual([
            {
                id: "ext-2",
                cwd: supported.directory,
                title: "Second external",
                updatedAt: Date.parse("2026-12-16T09:00:00.000Z"),
                createdAt: null,
            },
        ]);
        expect(page2.nextCursor).toBeUndefined();

        // Unknown session ID returns undefined cleanly.
        await expect(
            supported.provider.externalSessions!.read(ctx, "does-not-exist"),
        ).resolves.toBeUndefined();

        // Reading ext-1 captures replayed chunks into canonical SessionMessage[].
        const transcript = await supported.provider.externalSessions!.read(ctx, "ext-1");
        expect(transcript).toBeDefined();
        expect(transcript!.summary).toEqual({
            id: "ext-1",
            cwd: supported.directory,
            title: "Refactor Auth Flow",
            updatedAt: Date.parse("2026-12-16T10:00:00.000Z"),
            createdAt: Date.parse("2026-12-15T08:00:00.000Z"),
            messageCount: 4,
        });
        expect(transcript!.messages).toEqual([
            {
                role: "user",
                content: [{ type: "text", text: "Please inspect auth.ts" }],
            },
            {
                role: "assistant",
                content: [
                    { type: "reasoning", text: "Checking auth module." },
                    {
                        type: "tool_call",
                        callId: "tc-1",
                        name: "read",
                        arguments: JSON.stringify({
                            title: "Read auth.ts",
                            description: "Read auth.ts",
                        }),
                        server: true,
                    },
                    {
                        type: "tool_result",
                        callId: "tc-1",
                        content: [{ type: "text", text: "export const ok = true;" }],
                    },
                    { type: "text", text: "Everything in auth.ts looks clean." },
                ],
            },
            {
                role: "user",
                content: [{ type: "text", text: "Great, ship it." }],
            },
            {
                role: "assistant",
                content: [{ type: "text", text: "Shipped!" }],
            },
        ]);

        // Every throwaway probe process must have exited cleanly.
        const probePids = [...new Set(supported.log().map((e) => e.pid as number))];
        expect(probePids.length).toBeGreaterThanOrEqual(4);
        for (const pid of probePids) {
            await waitUntil(() => !isProcessAlive(pid), 5_000);
            expect(isProcessAlive(pid)).toBe(false);
        }
    }, 30_000);

    it("supports custom conn.forkSession alias, CompactionPort handoff clearing the ledger, loadSession external binding, and list() limit truncation", async () => {
        // 1. Custom conn.forkSession alias when sessionCapabilities.fork is advertised.
        const forkSpy = vi.fn(async (params: acp.ForkSessionRequest) => ({
            sessionId: `alias-fork-${params.sessionId}`,
        }));
        const customFork = createHarness({
            connect: () => async () => ({
                conn: {
                    newSession: async () => ({ sessionId: "origin-1" }),
                    loadSession: async () => ({}),
                    resumeSession: async () => ({}),
                    setSessionConfigOption: async () => ({ configOptions: [] }),
                    prompt: async () => ({ stopReason: "end_turn" }),
                    cancel: async () => undefined,
                    forkSession: forkSpy,
                },
                init: {
                    protocolVersion: 1,
                    agentCapabilities: { sessionCapabilities: { fork: {} } },
                } as acp.InitializeResponse,
                exited: new Promise<Error>(() => undefined),
                stderr: () => "",
                processGroups: () => [],
                terminate: () => undefined,
            }),
        });
        const forkSession = await customFork.session("fork-alias");
        customFork.user("seed");
        await customFork.run(forkSession);
        expect(forkSession.ports.fork).toBeDefined();
        const forkResult = await forkSession.ports.fork!.fork(
            createRootContext().named("alias-fork"),
            { title: "Alias branch" },
        );
        expect(forkResult).toEqual({
            nativeSessionId: "alias-fork-origin-1",
            inheritsFileHistory: false,
        });
        expect(forkSpy).toHaveBeenCalledTimes(1);

        // 2. CompactionPort (mode: "handoff") delegates to compact() and clears persisted ledger.
        const compactHarness = createHarness();
        const compactSession = await compactHarness.session("compact-agent");
        expect(compactSession.ports.compaction?.mode).toBe("handoff");
        compactHarness.user("original message");
        await compactHarness.run(compactSession);
        expect(compactSession.ports.checkpoints!.latestCheckpoint()).toBeDefined();

        const compacted = await compactSession.ports.compaction!.compact(
            createRootContext().named("compact-test"),
            {
                context: {
                    instructions: "Be Happy.",
                    messages: compactHarness.messages,
                },
            },
        );
        expect(compacted.status).toBe("completed");
        expect(compactSession.ports.checkpoints!.latestCheckpoint()).toBeUndefined();
        const afterCompactDisk = await new ForeignSessionLedger(
            compactHarness.stateDirectory,
            "compact-agent",
        ).load();
        expect(afterCompactDisk).toBeUndefined();

        // 3. bindExternalSession restores via loadSession when resume capability is absent, and
        // list() honors client-side `limit` cleanly.
        const loadOnly = createHarness({
            env: {
                SCRIPTED_ACP_CAPABILITIES: JSON.stringify({
                    loadSession: true,
                    sessionCapabilities: { list: {} },
                }),
            },
        });
        writeFileSync(
            `${loadOnly.logPath}.sessions`,
            JSON.stringify({
                "load-ext-1": {
                    sessionId: "load-ext-1",
                    cwd: loadOnly.directory,
                    title: "One",
                    updatedAt: "2026-12-16T01:00:00.000Z",
                },
                "load-ext-2": {
                    sessionId: "load-ext-2",
                    cwd: loadOnly.directory,
                    title: "Two",
                    updatedAt: "2026-12-16T02:00:00.000Z",
                },
            }),
        );
        const limited = await loadOnly.provider.externalSessions!.list(
            createRootContext().named("limit-test"),
            { cwd: loadOnly.directory, limit: 1 },
        );
        expect(limited.sessions).toHaveLength(1);
        expect(limited.nextCursor).toBeUndefined();

        const boundLoad = await loadOnly.session("bound-load");
        const prefix: SessionMessage[] = [
            { role: "user", content: [{ type: "text", text: "imported via load" }] },
        ];
        await boundLoad.ports.checkpoints!.bindExternalSession!(
            "load-ext-1",
            loadOnly.directory,
            1,
            transcriptFingerprint(prefix),
        );
        loadOnly.messages.push(
            ...prefix,
            { role: "assistant", content: [{ type: "text", text: "replied" }] },
            { role: "user", content: [{ type: "text", text: "follow up" }] },
        );
        expect(textOf(await loadOnly.run(boundLoad))).toBe("echo:follow up");
        expect(
            loadOnly
                .log()
                .filter((e) => e.method === "loadSession" && e.sessionId === "load-ext-1"),
        ).toHaveLength(1);
    }, 30_000);

    it("handles non-existent cwd, throwing environment(ctx), -32601 fallback, empty nextCursor, post-connect abort, driver exit fast-fail, and missing launch/connect on externalSessions", async () => {
        const ctx = createRootContext().named("ext-hardening");

        // 1. Provider without launch or connect exposes externalSessions === undefined.
        const unconfigured = new AcpProvider({
            stateDirectory: mkdtempSync(join(tmpdir(), "acp-no-launch-")),
            environment: () => ({ cwd: tmpdir() }),
        });
        expect(unconfigured.externalSessions).toBeUndefined();

        // 2. Non-existent cwd + throwing environment(ctx) still spawns cleanly and preserves the
        // exact requested protocol cwd for list() and read().
        const directory = mkdtempSync(join(tmpdir(), "acp-ext-nocwd-"));
        const logPath = join(directory, "agent.jsonl");
        const missingCwd = join(directory, "does-not-exist-on-disk");
        writeFileSync(
            `${logPath}.sessions`,
            JSON.stringify({
                "ghost-1": {
                    sessionId: "ghost-1",
                    cwd: missingCwd,
                    title: "Archived workspace",
                    updatedAt: "2026-12-16T05:00:00.000Z",
                },
            }),
        );
        const throwingEnvProvider = new AcpProvider({
            launch: {
                command: process.execPath,
                args: [AGENT],
                env: {
                    SCRIPTED_ACP_LOG: logPath,
                    SCRIPTED_ACP_CAPABILITIES: JSON.stringify({
                        loadSession: true,
                        sessionCapabilities: { list: {} },
                    }),
                    SCRIPTED_ACP_REPLAY: JSON.stringify([
                        {
                            sessionUpdate: "user_message_chunk",
                            content: { type: "text", text: "from archived dir" },
                        },
                    ]),
                },
            },
            stateDirectory: join(directory, "state"),
            environment: () => {
                throw new Error("no active agent context");
            },
        });

        const listed = await throwingEnvProvider.externalSessions!.list(ctx, { cwd: missingCwd });
        expect(listed.sessions).toHaveLength(1);
        expect(listed.sessions[0]).toMatchObject({
            id: "ghost-1",
            cwd: missingCwd,
            title: "Archived workspace",
        });

        const transcript = await throwingEnvProvider.externalSessions!.read(ctx, "ghost-1", {
            cwd: missingCwd,
        });
        expect(transcript).toBeDefined();
        expect(transcript!.summary.cwd).toBe(missingCwd);
        expect(transcript!.messages).toEqual([
            { role: "user", content: [{ type: "text", text: "from archived dir" }] },
        ]);
        const agentLog = readFileSync(logPath, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as Record<string, unknown>);
        expect(agentLog.find((e) => e.method === "listSessions")).toMatchObject({
            cwd: missingCwd,
        });
        expect(agentLog.find((e) => e.method === "loadSession")).toMatchObject({
            sessionId: "ghost-1",
            cwd: missingCwd,
        });

        // 3. -32601 methodNotFound in list() returns { sessions: [] } cleanly, and empty
        // nextCursor: "" is omitted.
        const methodNotFoundProvider = new AcpProvider({
            stateDirectory: join(directory, "state"),
            environment: () => ({ cwd: directory }),
            connect: async () => {
                let resolveExit!: (err: Error) => void;
                const exited = new Promise<Error>((resolve) => {
                    resolveExit = resolve;
                });
                return {
                    conn: {
                        newSession: async () => ({ sessionId: "unused" }),
                        loadSession: async () => ({}),
                        resumeSession: async () => ({}),
                        setSessionConfigOption: async () => ({ configOptions: [] }),
                        prompt: async () => ({ stopReason: "end_turn" }),
                        cancel: async () => undefined,
                        listSessions: async () => {
                            throw Object.assign(new Error("Method not found"), { code: -32601 });
                        },
                    },
                    init: {
                        protocolVersion: 1,
                        agentCapabilities: { sessionCapabilities: { list: {} } },
                    } as acp.InitializeResponse,
                    exited,
                    stderr: () => "",
                    processGroups: () => [],
                    terminate: () => resolveExit(new Error("terminated")),
                };
            },
        });
        await expect(methodNotFoundProvider.externalSessions!.list(ctx)).resolves.toEqual({
            sessions: [],
        });

        const emptyCursorProvider = new AcpProvider({
            stateDirectory: join(directory, "state"),
            environment: () => ({ cwd: directory }),
            connect: async () => {
                let resolveExit!: (err: Error) => void;
                const exited = new Promise<Error>((resolve) => {
                    resolveExit = resolve;
                });
                return {
                    conn: {
                        newSession: async () => ({ sessionId: "unused" }),
                        loadSession: async () => ({}),
                        resumeSession: async () => ({}),
                        setSessionConfigOption: async () => ({ configOptions: [] }),
                        prompt: async () => ({ stopReason: "end_turn" }),
                        cancel: async () => undefined,
                        listSessions: async () => ({
                            sessions: [{ sessionId: "s1", cwd: directory }],
                            nextCursor: "",
                        }),
                    },
                    init: {
                        protocolVersion: 1,
                        agentCapabilities: { sessionCapabilities: { list: {} } },
                    } as acp.InitializeResponse,
                    exited,
                    stderr: () => "",
                    processGroups: () => [],
                    terminate: () => resolveExit(new Error("terminated")),
                };
            },
        });
        const emptyCursorResult = await emptyCursorProvider.externalSessions!.list(ctx);
        expect(emptyCursorResult.sessions).toHaveLength(1);
        expect(emptyCursorResult).not.toHaveProperty("nextCursor");

        // 4. Post-connect abort must terminate without calling RPCs in body.
        const postConnectAbort = new AbortController();
        const postConnectListSpy = vi.fn(async () => ({ sessions: [] }));
        const postConnectTerminateSpy = vi.fn();
        const postConnectAbortProvider = new AcpProvider({
            stateDirectory: join(directory, "state"),
            environment: () => ({ cwd: directory }),
            connect: async () => {
                let resolveExit!: (err: Error) => void;
                const exited = new Promise<Error>((resolve) => {
                    resolveExit = resolve;
                });
                // Abort fires right before connect resolves.
                postConnectAbort.abort();
                return {
                    conn: {
                        newSession: async () => ({ sessionId: "unused" }),
                        loadSession: async () => ({}),
                        resumeSession: async () => ({}),
                        setSessionConfigOption: async () => ({ configOptions: [] }),
                        prompt: async () => ({ stopReason: "end_turn" }),
                        cancel: async () => undefined,
                        listSessions: postConnectListSpy,
                    },
                    init: {
                        protocolVersion: 1,
                        agentCapabilities: { sessionCapabilities: { list: {} } },
                    } as acp.InitializeResponse,
                    exited,
                    stderr: () => "",
                    processGroups: () => [],
                    terminate: () => {
                        postConnectTerminateSpy();
                        resolveExit(new Error("terminated"));
                    },
                };
            },
        });
        await expect(
            postConnectAbortProvider.externalSessions!.list(
                withLifetime(ctx, postConnectAbort.signal),
            ),
        ).rejects.toThrow(/cancelled/i);
        expect(postConnectListSpy).not.toHaveBeenCalled();
        expect(postConnectTerminateSpy).toHaveBeenCalled();

        // 5. Unexpected driver exit during findSessionInfo in read() fast-fails instead of
        // swallowing into loadSession or waiting 30s.
        const loadAfterExitSpy = vi.fn(async () => ({}));
        const fastFailProvider = new AcpProvider({
            stateDirectory: join(directory, "state"),
            environment: () => ({ cwd: directory }),
            connect: async () => {
                let resolveExit!: (err: Error) => void;
                const exited = new Promise<Error>((resolve) => {
                    resolveExit = resolve;
                });
                return {
                    conn: {
                        newSession: async () => ({ sessionId: "unused" }),
                        loadSession: loadAfterExitSpy,
                        resumeSession: async () => ({}),
                        setSessionConfigOption: async () => ({ configOptions: [] }),
                        prompt: async () => ({ stopReason: "end_turn" }),
                        cancel: async () => undefined,
                        listSessions: async () => {
                            // Driver dies while listSessions is pending.
                            setTimeout(() => resolveExit(new Error("agent crashed")), 20);
                            return await new Promise<acp.ListSessionsResponse>(() => undefined);
                        },
                    },
                    init: {
                        protocolVersion: 1,
                        agentCapabilities: {
                            loadSession: true,
                            sessionCapabilities: { list: {} },
                        },
                    } as acp.InitializeResponse,
                    exited,
                    stderr: () => "",
                    processGroups: () => [],
                    terminate: () => resolveExit(new Error("terminated")),
                };
            },
        });
        const startedAt = Date.now();
        await expect(
            fastFailProvider.externalSessions!.read(ctx, "target-session"),
        ).rejects.toThrow("agent crashed");
        expect(Date.now() - startedAt).toBeLessThan(2_000);
        expect(loadAfterExitSpy).not.toHaveBeenCalled();
    }, 30_000);

    it("isolates throwing command subscribers, skips listeners unsubscribed mid-notification, and clears stale commands on bindExternalSession and compact", async () => {
        const receivedA: number[] = [];
        const receivedB: number[] = [];
        const receivedC: number[] = [];
        const callbackUpdates: (readonly HarnessSlashCommand[])[] = [];

        const h = createHarness({
            providerCallbacks: {
                onCommandsChanged: (commands) => callbackUpdates.push(commands),
            },
        });
        const session = await h.session("cmd-resilience");

        let unsubscribeB: (() => void) | undefined;
        session.ports.commands!.subscribe((commands) => {
            receivedA.push(commands.length);
            unsubscribeB?.();
            throw new Error("subscriber A boom");
        });
        unsubscribeB = session.ports.commands!.subscribe((commands) => {
            receivedB.push(commands.length);
        });
        session.ports.commands!.subscribe((commands) => {
            receivedC.push(commands.length);
        });

        h.user("announce commands");
        await h.run(session);
        // Listener A threw and unsubscribed B mid-notification; B was skipped, C still ran.
        expect(receivedA).toEqual([2]);
        expect(receivedB).toEqual([]);
        expect(receivedC).toEqual([2]);
        expect(session.ports.commands!.list()).toHaveLength(2);

        // bindExternalSession clears stale commands and notifies subscribers + callback.
        await session.ports.checkpoints!.bindExternalSession!(
            "external-fresh",
            h.directory,
            0,
            transcriptFingerprint([]),
        );
        expect(session.ports.commands!.list()).toEqual([]);
        expect(receivedC).toEqual([2, 0]);
        expect(callbackUpdates.at(-1)).toEqual([]);

        // Re-announce commands on a fresh turn, then verify completed compact() clears them too.
        h.messages.splice(0, h.messages.length);
        h.user("announce commands");
        await h.run(session);
        expect(session.ports.commands!.list()).toHaveLength(2);

        const compacted = await session.ports.compaction!.compact(
            createRootContext().named("compact-clears-cmds"),
            { context: { instructions: "Be Happy.", messages: h.messages } },
        );
        expect(compacted.status).toBe("completed");
        expect(session.ports.commands!.list()).toEqual([]);
        expect(callbackUpdates.at(-1)).toEqual([]);
    }, 30_000);

    it("preserves parent environment during fork(), resolves cold cwd from ledger, honors connect/fork aborts, and rejects historical cutoffs", async () => {
        const directory = mkdtempSync(join(tmpdir(), "acp-fork-hardening-"));
        const coldCwd = join(directory, "recorded-workspace");
        const otherCwd = join(directory, "different-env-workspace");

        const parentPlanSpy = vi.fn();
        const forkCtxPlanSpy = vi.fn();
        let activeCtxMode: "parent" | "fork" = "parent";
        let capturedClient: acp.Client | undefined;
        let resolveConnect: (() => void) | undefined;
        let blockNextConnect = false;
        let blockFork = false;
        let resolveExit!: (err: Error) => void;
        const forkCalls: acp.ForkSessionRequest[] = [];

        const provider = new AcpProvider({
            stateDirectory: join(directory, "state"),
            environment: () =>
                activeCtxMode === "parent"
                    ? {
                          cwd: coldCwd,
                          permissionMode: "workspace_write",
                          callbacks: { reportPlan: parentPlanSpy },
                      }
                    : {
                          cwd: otherCwd,
                          permissionMode: "read_only",
                          callbacks: { reportPlan: forkCtxPlanSpy },
                      },
            connect: async (_cwd, client, signal) => {
                capturedClient = client;
                if (blockNextConnect) {
                    await new Promise<void>((resolve, reject) => {
                        resolveConnect = resolve;
                        signal?.addEventListener(
                            "abort",
                            () => reject(new Error("aborted connect")),
                            {
                                once: true,
                            },
                        );
                    });
                }
                const exited = new Promise<Error>((resolve) => {
                    resolveExit = resolve;
                });
                return {
                    conn: {
                        newSession: async () => ({ sessionId: "origin-session" }),
                        loadSession: async () => ({}),
                        resumeSession: async () => ({}),
                        setSessionConfigOption: async () => ({ configOptions: [] }),
                        prompt: async () => ({ stopReason: "end_turn" }),
                        cancel: async () => undefined,
                        forkSession: async (params) => {
                            forkCalls.push(params);
                            if (blockFork) {
                                return await new Promise<acp.ForkSessionResponse>(() => undefined);
                            }
                            return { sessionId: `forked-${forkCalls.length}` };
                        },
                    },
                    init: {
                        protocolVersion: 1,
                        agentCapabilities: { sessionCapabilities: { fork: {} } },
                    } as acp.InitializeResponse,
                    exited,
                    stderr: () => "",
                    processGroups: () => [],
                    terminate: () => resolveExit(new Error("terminated")),
                };
            },
        });

        const session = await provider.session("fork-hardening", {
            instructions: "Be Happy.",
            tools: [],
        });
        open.push(session);

        // Seed parent session with one turn under parent environment.
        const ctx = createRootContext().named("fork-hardening");
        for await (const event of session.run(ctx, {
            context: {
                instructions: "Be Happy.",
                messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
            },
        })) {
            if (event.type === "done") break;
        }
        const forkPort = session.ports.fork!;
        expect(forkPort).toBeDefined();

        // 1. Rejects all historical cutoff fields explicitly without calling forkSession.
        await expect(forkPort.fork(ctx, { upToCheckpointId: "cp-1" })).rejects.toThrow(
            /historical cutoff/i,
        );
        await expect(forkPort.fork(ctx, { nativeUpToMessageId: "msg-1" })).rejects.toThrow(
            /historical cutoff/i,
        );
        await expect(forkPort.fork(ctx, { nativeLastTurnId: "turn-1" })).rejects.toThrow(
            /historical cutoff/i,
        );
        expect(forkCalls).toHaveLength(0);

        // 2. Forking under a different ctx environment must NOT mutate parent `#environment`.
        activeCtxMode = "fork";
        const warmFork = await forkPort.fork(ctx);
        expect(warmFork).toEqual({ nativeSessionId: "forked-1", inheritsFileHistory: false });
        // Emit a plan notification on the parent session: must go to parentPlanSpy, not forkCtxPlanSpy.
        await capturedClient!.sessionUpdate({
            sessionId: "origin-session",
            update: {
                sessionUpdate: "plan",
                entries: [{ content: "Parent step", priority: "high", status: "in_progress" }],
            },
        });
        expect(parentPlanSpy).toHaveBeenCalledTimes(1);
        expect(forkCtxPlanSpy).not.toHaveBeenCalled();

        // 3. Cold fork after connection drop resolves `cwd` from persisted ledger (`coldCwd`),
        // not from the fork caller's `environment(ctx).cwd` (`otherCwd`).
        resolveExit(new Error("dropped"));
        await new Promise((resolve) => setTimeout(resolve, 25));
        const coldFork = await forkPort.fork(ctx);
        expect(coldFork).toEqual({ nativeSessionId: "forked-2", inheritsFileHistory: false });
        expect(forkCalls.at(-1)?.cwd).toBe(coldCwd);

        // 4. Abort during connect fails promptly.
        resolveExit(new Error("dropped again"));
        await new Promise((resolve) => setTimeout(resolve, 25));
        blockNextConnect = true;
        const connectAbort = new AbortController();
        const connectForkPromise = forkPort.fork(withLifetime(ctx, connectAbort.signal));
        await waitUntil(() => resolveConnect !== undefined);
        connectAbort.abort();
        await expect(connectForkPromise).rejects.toThrow(/cancelled|aborted/i);
        blockNextConnect = false;
        resolveConnect = undefined;

        // 5. Abort during forkMethod RPC fails promptly.
        blockFork = true;
        const rpcAbort = new AbortController();
        const rpcForkPromise = forkPort.fork(withLifetime(ctx, rpcAbort.signal));
        await waitUntil(() => forkCalls.length === 3);
        rpcAbort.abort();
        await expect(rpcForkPromise).rejects.toThrow(/cancelled/i);
    }, 30_000);

    it("does not treat metadata-only updates as agent work for 429 retry and clears #unkeptRecord on destroy()", async () => {
        const directory = mkdtempSync(join(tmpdir(), "acp-meta-destroy-"));
        let promptAttempts = 0;
        let clientRef: acp.Client | undefined;
        let resolveSlowPrompt: ((r: acp.PromptResponse) => void) | undefined;

        const provider = new AcpProvider({
            stateDirectory: join(directory, "state"),
            environment: () => ({ cwd: directory, permissionMode: "workspace_write" }),
            connect: async (_cwd, client) => {
                clientRef = client;
                let resolveExit!: (err: Error) => void;
                const exited = new Promise<Error>((resolve) => {
                    resolveExit = resolve;
                });
                return {
                    conn: {
                        newSession: async () => ({ sessionId: "meta-s1" }),
                        loadSession: async () => ({}),
                        resumeSession: async () => ({}),
                        setSessionConfigOption: async () => ({ configOptions: [] }),
                        prompt: async (params) => {
                            promptAttempts++;
                            const text = params.prompt
                                .map((b) => (b.type === "text" ? b.text : ""))
                                .join("");
                            if (text.includes("slow-first")) {
                                return await new Promise<acp.PromptResponse>((resolve) => {
                                    resolveSlowPrompt = resolve;
                                });
                            }
                            if (promptAttempts === 1) {
                                // Emit metadata-only updates before a transient 429 error.
                                await clientRef!.sessionUpdate({
                                    sessionId: params.sessionId,
                                    update: {
                                        sessionUpdate: "current_mode_update",
                                        currentModeId: "auto",
                                    },
                                });
                                await clientRef!.sessionUpdate({
                                    sessionId: params.sessionId,
                                    update: {
                                        sessionUpdate: "session_info_update",
                                        title: "Metadata only",
                                    },
                                });
                                throw new Error("429 Too Many Requests");
                            }
                            await clientRef!.sessionUpdate({
                                sessionId: params.sessionId,
                                update: {
                                    sessionUpdate: "agent_message_chunk",
                                    content: { type: "text", text: "recovered" },
                                },
                            });
                            return { stopReason: "end_turn" };
                        },
                        cancel: async () => undefined,
                    },
                    init: {
                        protocolVersion: 1,
                        agentCapabilities: { loadSession: true },
                    } as acp.InitializeResponse,
                    exited,
                    stderr: () => "",
                    processGroups: () => [],
                    terminate: () => resolveExit(new Error("terminated")),
                };
            },
        });

        // 1. Metadata-only updates before 429 do NOT suppress rate-limit retry.
        const session = await provider.session("meta-retry", { instructions: "", tools: [] });
        open.push(session);
        const events: SessionEvent[] = [];
        for await (const event of session.run(createRootContext().named("meta-test"), {
            context: {
                instructions: "",
                messages: [{ role: "user", content: [{ type: "text", text: "try meta" }] }],
            },
        })) {
            events.push(event);
            if (event.type === "done") break;
        }
        expect(events.some((e) => e.type === "retrying")).toBe(true);
        expect(textOf(events)).toBe("recovered");
        expect(promptAttempts).toBe(2);

        // 2. destroy() clears #unkeptRecord so a racing prompt resolution never writes to disk.
        const destroySession = await provider.session("destroy-race", {
            instructions: "",
            tools: [],
        });
        open.push(destroySession);
        const abort = new AbortController();
        const runPromise = (async () => {
            for await (const event of destroySession.run(
                withLifetime(createRootContext().named("destroy-race"), abort.signal),
                {
                    context: {
                        instructions: "",
                        messages: [
                            { role: "user", content: [{ type: "text", text: "slow-first" }] },
                        ],
                    },
                },
            )) {
                if (event.type === "done") break;
            }
        })();
        await waitUntil(() => resolveSlowPrompt !== undefined);
        // Abort sets #unkeptRecord while prompt is still unresolved, then destroy() clears it.
        abort.abort();
        await runPromise;
        destroySession.destroy();
        // Now the old prompt resolves after destroy(); nothing may be persisted to disk.
        resolveSlowPrompt!({ stopReason: "cancelled" });
        await new Promise((resolve) => setTimeout(resolve, 50));
        const diskAfterDestroy = await new ForeignSessionLedger(
            join(directory, "state"),
            "destroy-race",
        ).load();
        expect(diskAfterDestroy).toBeUndefined();
    }, 30_000);

    it("prevents unhandled rejections and post-abort fork RPCs when ctx.lifetime aborts during fork connect/sessionMeta, and passes existing spawnCwd to options.connect while preserving protocol cwd", async () => {
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => unhandled.push(reason);
        process.on("unhandledRejection", onUnhandled);
        try {
            const directory = mkdtempSync(join(tmpdir(), "acp-fork-r2-"));
            const missingProtocolCwd = join(directory, "non-existent-workspace");
            const filePathNotDir = join(directory, "regular-file.txt");
            writeFileSync(filePathNotDir, "not a dir");

            const observedConnectCwds: string[] = [];
            const observedNewSessionCwds: string[] = [];
            const observedForkCalls: acp.ForkSessionRequest[] = [];
            let abortDuringConnect: AbortController | undefined;
            let rejectOnConnect = false;
            let abortDuringMeta: AbortController | undefined;

            const provider = new AcpProvider({
                stateDirectory: join(directory, "state"),
                environment: () => ({ cwd: missingProtocolCwd, permissionMode: "workspace_write" }),
                profile: {
                    systemPromptMeta: (prompt) => {
                        abortDuringMeta?.abort();
                        return { systemPrompt: prompt };
                    },
                },
                connect: async (spawnCwd) => {
                    observedConnectCwds.push(spawnCwd);
                    if (abortDuringConnect !== undefined) {
                        // Simulate abort happening right as connect rejects (pre-aborted raceWithAbort).
                        abortDuringConnect.abort();
                        if (rejectOnConnect) {
                            throw new Error("connect failed on abort");
                        }
                    }
                    let resolveExit!: (err: Error) => void;
                    const exited = new Promise<Error>((resolve) => {
                        resolveExit = resolve;
                    });
                    return {
                        conn: {
                            newSession: async (params) => {
                                observedNewSessionCwds.push(params.cwd);
                                return { sessionId: "origin-missing-cwd" };
                            },
                            loadSession: async () => ({}),
                            resumeSession: async () => ({}),
                            setSessionConfigOption: async () => ({ configOptions: [] }),
                            prompt: async () => ({ stopReason: "end_turn" }),
                            cancel: async () => undefined,
                            forkSession: async (params) => {
                                observedForkCalls.push(params);
                                return { sessionId: `forked-${observedForkCalls.length}` };
                            },
                        },
                        init: {
                            protocolVersion: 1,
                            agentCapabilities: { sessionCapabilities: { fork: {} } },
                        } as acp.InitializeResponse,
                        exited,
                        stderr: () => "",
                        processGroups: () => [],
                        terminate: () => resolveExit(new Error("terminated")),
                    };
                },
            });

            const session = await provider.session("fork-r2", {
                instructions: "Be Happy.",
                tools: [],
            });
            open.push(session);
            const ctx = createRootContext().named("fork-r2");

            // 1. Non-existent environment.cwd: options.connect receives an existing directory
            // (spawnCwd), while newSession still receives the exact protocol cwd.
            for await (const event of session.run(ctx, {
                context: {
                    instructions: "Be Happy.",
                    messages: [{ role: "user", content: [{ type: "text", text: "seed" }] }],
                },
            })) {
                if (event.type === "done") break;
            }
            expect(observedConnectCwds).toHaveLength(1);
            expect(statSync(observedConnectCwds[0]!).isDirectory()).toBe(true);
            expect(observedConnectCwds[0]).not.toBe(missingProtocolCwd);
            expect(observedNewSessionCwds).toEqual([missingProtocolCwd]);

            // 2. Abort during sessionMeta (right before forkMethod) cancels cleanly without
            // calling forkSession.
            const forkPort = session.ports.fork!;
            abortDuringMeta = new AbortController();
            await expect(forkPort.fork(withLifetime(ctx, abortDuringMeta.signal))).rejects.toThrow(
                /cancelled/i,
            );
            expect(observedForkCalls).toHaveLength(0);
            abortDuringMeta = undefined;

            // 3. Cold fork after abort+rejection inside connect must produce zero unhandled
            // rejections and zero forkSession RPC calls.
            const coldSession = await provider.session("fork-r2", {
                instructions: "Be Happy.",
                tools: [],
            });
            open.push(coldSession);
            // Force a cold connection by binding an external session to a fresh AcpSession whose
            // connection hasn't been opened yet, then verify a real cold fork resolves record.cwd!
            const coldForkPort = forkPort;
            await session.ports.checkpoints!.bindExternalSession!(
                "bound-cold-id",
                missingProtocolCwd,
                1,
                transcriptFingerprint([]),
            );
            // Tear down live connection so next fork must reconnect cold.
            session.destroy();

            // Create a fresh session against the same persisted ledger, connect once to obtain
            // ForkPort, drop connection (clearing #cwd), then exercise connect abort+reject and
            // clean cold fork from ledger.
            let dropConnection!: (err: Error) => void;
            const coldObservedCwds: string[] = [];
            const coldForkCalls: acp.ForkSessionRequest[] = [];
            const coldProvider = new AcpProvider({
                stateDirectory: join(directory, "state"),
                environment: () => ({ cwd: filePathNotDir, permissionMode: "workspace_write" }),
                connect: async (spawnCwd) => {
                    coldObservedCwds.push(spawnCwd);
                    if (abortDuringConnect !== undefined) {
                        abortDuringConnect.abort();
                        if (rejectOnConnect) {
                            throw new Error("connect rejected after abort");
                        }
                    }
                    const exited = new Promise<Error>((resolve) => {
                        dropConnection = resolve;
                    });
                    return {
                        conn: {
                            newSession: async () => ({ sessionId: "unused" }),
                            loadSession: async () => ({}),
                            resumeSession: async () => ({}),
                            setSessionConfigOption: async () => ({ configOptions: [] }),
                            prompt: async () => ({ stopReason: "end_turn" }),
                            cancel: async () => undefined,
                            forkSession: async (params) => {
                                coldForkCalls.push(params);
                                return { sessionId: `cold-fork-${coldForkCalls.length}` };
                            },
                        },
                        init: {
                            protocolVersion: 1,
                            agentCapabilities: {
                                loadSession: true,
                                sessionCapabilities: { fork: {} },
                            },
                        } as acp.InitializeResponse,
                        exited,
                        stderr: () => "",
                        processGroups: () => [],
                        terminate: () => dropConnection(new Error("terminated")),
                    };
                },
            });
            const persistedSession = await coldProvider.session("fork-r2", {
                instructions: "",
                tools: [],
            });
            open.push(persistedSession);
            for await (const event of persistedSession.run(ctx, {
                context: {
                    instructions: "",
                    messages: [{ role: "user", content: [{ type: "text", text: "warm up" }] }],
                },
            })) {
                if (event.type === "done") break;
            }
            const persistedForkPort = persistedSession.ports.fork!;
            // Drop connection: clears #connection, #acpSessionId, and #cwd.
            dropConnection(new Error("dropped"));
            await new Promise((resolve) => setTimeout(resolve, 25));

            // Abort + rejection during cold connect: must NOT trigger unhandledRejection!
            abortDuringConnect = new AbortController();
            rejectOnConnect = true;
            await expect(
                persistedForkPort.fork(withLifetime(ctx, abortDuringConnect.signal)),
            ).rejects.toThrow(/cancelled/i);
            abortDuringConnect = undefined;
            rejectOnConnect = false;
            await new Promise((resolve) => setTimeout(resolve, 25));
            expect(coldForkCalls).toHaveLength(0);
            expect(unhandled).toEqual([]);

            // Subsequent cold fork resolves `cwd` from persisted ledger (not filePathNotDir), and
            // `connect` received an existing directory rather than filePathNotDir (avoiding ENOTDIR).
            await persistedSession.ports.checkpoints!.bindExternalSession!(
                "bound-ledger-session",
                missingProtocolCwd,
                1,
                transcriptFingerprint([]),
            );
            const recovered = await persistedForkPort.fork(ctx);
            expect(recovered).toEqual({
                nativeSessionId: "cold-fork-1",
                inheritsFileHistory: false,
            });
            expect(coldForkCalls[0]?.cwd).toBe(missingProtocolCwd);
            for (const dir of coldObservedCwds) {
                expect(statSync(dir).isDirectory()).toBe(true);
            }
            // Unused handle sanity check: destroyed parent fork rejects cleanly.
            await expect(coldForkPort.fork(ctx)).rejects.toThrow(/closed/i);

            // 4. ExternalSessionsPort: regular file path does not trigger ENOTDIR, and empty
            // matched.cwd falls through to envCwd / spawnCwd.
            const loadCwds: string[] = [];
            const extSpawnCwds: string[] = [];
            const extProvider = new AcpProvider({
                stateDirectory: join(directory, "state"),
                environment: () => ({ cwd: directory }),
                connect: async (spawnCwd) => {
                    extSpawnCwds.push(spawnCwd);
                    let resolveExit!: (err: Error) => void;
                    const exited = new Promise<Error>((resolve) => {
                        resolveExit = resolve;
                    });
                    return {
                        conn: {
                            newSession: async () => ({ sessionId: "unused" }),
                            loadSession: async (params) => {
                                loadCwds.push(params.cwd);
                                return {};
                            },
                            resumeSession: async () => ({}),
                            setSessionConfigOption: async () => ({ configOptions: [] }),
                            prompt: async () => ({ stopReason: "end_turn" }),
                            cancel: async () => undefined,
                            listSessions: async () => ({
                                sessions: [{ sessionId: "empty-cwd-session", cwd: "" }],
                            }),
                        },
                        init: {
                            protocolVersion: 1,
                            agentCapabilities: {
                                loadSession: true,
                                sessionCapabilities: { list: {} },
                            },
                        } as acp.InitializeResponse,
                        exited,
                        stderr: () => "",
                        processGroups: () => [],
                        terminate: () => resolveExit(new Error("terminated")),
                    };
                },
            });
            // Passing a regular file as requested cwd must fall back to an existing directory.
            await extProvider.externalSessions!.list(ctx, { cwd: filePathNotDir });
            expect(statSync(extSpawnCwds[0]!).isDirectory()).toBe(true);
            expect(extSpawnCwds[0]).toBe(directory);

            // Empty matched.cwd falls through to envCwd (`directory`).
            const readEmptyCwd = await extProvider.externalSessions!.read(ctx, "empty-cwd-session");
            expect(readEmptyCwd?.summary.cwd).toBe(directory);
            expect(loadCwds).toEqual([directory]);
            expect(unhandled).toEqual([]);
        } finally {
            process.removeListener("unhandledRejection", onUnhandled);
        }
    }, 30_000);
});
