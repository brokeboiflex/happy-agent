import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, IncomingMessage, ServerResponse, type Server } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Value } from "@sinclair/typebox/value";
import { sql } from "drizzle-orm";
import {
    AgentProviders,
    openAgentSQLiteDatabase,
    withAgentDatabase,
} from "@slopus/happy-agent-base";
import {
    agentCapabilitiesResponseSchema,
    agentCheckpointsResponseSchema,
    agentCheckpointsUpdatedPayloadSchema,
    agentDiffUpdatedPayloadSchema,
    agentPlanUpdatedPayloadSchema,
    forkAgentResponseSchema,
    HappyAgentClient,
    harnessListResponseSchema,
    importExternalHarnessSessionResponseSchema,
    listExternalHarnessSessionsResponseSchema,
    redoAgentResponseSchema,
    rewindAgentResponseSchema,
    type HappyAgentEvent,
} from "@slopus/happy-agent-client";
import {
    BaseProvider,
    BaseSession,
    type ExternalSessionListOptions,
    type ExternalSessionListResult,
    type ExternalSessionsPort,
    type ExternalSessionTranscript,
    type HarnessPlanUpdate,
    type HarnessTurnDiffUpdate,
    type ProviderModality,
    type SessionCompaction,
    type SessionCompactionOptions,
    type SessionEvent,
    type SessionOptions,
    type SessionRunRequest,
    type SessionStream,
} from "@slopus/happy-providers";
import { createRootContext, type Context } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiModule } from "../../sources/api/ApiModule.js";
import { ConfigModule } from "../../sources/config/ConfigModule.js";
import { TurnCheckpointDatabase, WorkspaceCheckpointStore } from "../../sources/harnesses/index.js";
import {
    startHappyAgentRuntime,
    type HappyAgentRuntime,
} from "../../sources/runtime/startHappyAgentRuntime.js";
import { timeLeft } from "../support/testTimeLeft.js";
import { TeamAuthenticationError, withTeamUser } from "../../sources/team/index.js";

const DEFAULT_MODE = {
    providerId: "gym",
    modelId: "gym/model",
    effort: "medium",
    serviceTier: null,
    permissionMode: "auto" as const,
};

interface TurnScript {
    readonly matchText?: string;
    readonly replyText: string;
    readonly onRun?: () => Promise<void> | void;
    readonly onStarted?: () => void;
    readonly gate?: Promise<void>;
}

function requestHasUserText(request: SessionRunRequest, needle: string): boolean {
    for (const message of request.context.messages) {
        if (message.role !== "user") continue;
        for (const block of message.content) {
            if (block.type === "text" && block.text.includes(needle)) {
                return true;
            }
        }
    }
    return false;
}

class ScriptedHarnessSession extends BaseSession {
    readonly #turns: TurnScript[];

    constructor(id: string, turns: TurnScript[]) {
        super(id);
        this.#turns = turns;
    }

    override run(ctx: Context, request: SessionRunRequest): SessionStream {
        const matchIndex = this.#turns.findIndex(
            (candidate) =>
                candidate.matchText === undefined ||
                requestHasUserText(request, candidate.matchText),
        );
        const turn = matchIndex >= 0 ? this.#turns.splice(matchIndex, 1)[0]! : { replyText: "ok" };
        return (async function* (): AsyncGenerator<SessionEvent> {
            turn.onStarted?.();
            if (turn.gate !== undefined) {
                await turn.gate;
            }
            if (ctx.lifetime?.aborted) {
                return;
            }
            if (turn.onRun !== undefined) {
                await turn.onRun();
            }
            yield { type: "text_start" };
            yield { type: "text_delta", delta: turn.replyText };
            yield { type: "text_end" };
            yield { type: "done", state: "normal", tokens: { input: 10, output: 5 } };
        })();
    }

    override compact(
        _ctx: Context,
        _options: SessionCompactionOptions,
    ): Promise<SessionCompaction> {
        return Promise.reject(new Error("Compaction not configured in test session."));
    }

    override destroy(): void {}
}

class ScriptedHarnessProvider extends BaseProvider {
    static override readonly name = "scripted-harness";
    static override readonly inputTypes: readonly ProviderModality[] = ["text"];
    static override readonly outputTypes: readonly ProviderModality[] = ["text"];

    readonly #turns: TurnScript[] = [];
    readonly #externalSessions?: ExternalSessionsPort;

    constructor(externalSessions?: ExternalSessionsPort) {
        super();
        if (externalSessions !== undefined) {
            this.#externalSessions = externalSessions;
        }
    }

    override get externalSessions(): ExternalSessionsPort | undefined {
        return this.#externalSessions;
    }

    pushTurn(turn: TurnScript): void {
        this.#turns.push(turn);
    }

    override async session(id: string, _options: SessionOptions): Promise<BaseSession> {
        return new ScriptedHarnessSession(id, this.#turns);
    }
}

/**
 * Waits drive a real runtime, whose first turn also builds the workspace's checkpoint repository
 * with fifteen git processes. A turn took about a second beside the rest of the API suite and more
 * than ten under heavier load, which a ten-second wait failed although its test still had time.
 * A wait may use whatever is left of its test's timeout, so only a hang fails it.
 */
async function waitFor<T>(check: () => T | Promise<T>): Promise<NonNullable<T>> {
    const deadline = Date.now() + timeLeft().timeout;
    while (Date.now() < deadline) {
        const value = await check();
        if (value !== undefined && value !== null && value !== false) {
            return value as NonNullable<T>;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("Timed out waiting for condition.");
}

interface RuntimeFixture {
    readonly home: string;
    readonly workspaceDir: string;
    readonly runtime: HappyAgentRuntime;
    readonly client: HappyAgentClient;
    readonly endpoint: string;
    readonly token: string;
    readonly provider: ScriptedHarnessProvider;
    readonly emitPlan: (agentId: string, harnessId: string, plan: HarnessPlanUpdate) => void;
    readonly emitDiff: (agentId: string, harnessId: string, diff: HarnessTurnDiffUpdate) => void;
    readonly close: () => Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
    vi.restoreAllMocks();
    for (const cleanup of cleanups.splice(0).reverse()) {
        await cleanup();
    }
});

async function countStoredAgents(fixture: RuntimeFixture): Promise<number> {
    const rows = await fixture.runtime.database.all<{ count: number }>(
        sql`SELECT COUNT(*) AS count FROM happy_agent_values WHERE key LIKE 'config/%'`,
    );
    return Number(rows[0]?.count ?? 0);
}

async function createRuntimeFixture(): Promise<RuntimeFixture> {
    const home = await realpath(await mkdtemp(join(tmpdir(), "api-harnesses-routes-")));
    const workspaceDir = join(home, "workspace");
    await mkdir(workspaceDir, { recursive: true });

    const planListeners = new Set<
        (agentId: string, harnessId: string, plan: HarnessPlanUpdate) => void
    >();
    const diffListeners = new Set<
        (agentId: string, harnessId: string, diff: HarnessTurnDiffUpdate) => void
    >();

    const origOnPlan = ConfigModule.prototype.onHarnessPlan;
    vi.spyOn(ConfigModule.prototype, "onHarnessPlan").mockImplementation(
        function (this: ConfigModule, listener) {
            planListeners.add(listener);
            const unsub = origOnPlan.call(this, listener);
            return () => {
                planListeners.delete(listener);
                unsub();
            };
        },
    );

    const origOnDiff = ConfigModule.prototype.onHarnessDiff;
    vi.spyOn(ConfigModule.prototype, "onHarnessDiff").mockImplementation(
        function (this: ConfigModule, listener) {
            diffListeners.add(listener);
            const unsub = origOnDiff.call(this, listener);
            return () => {
                diffListeners.delete(listener);
                unsub();
            };
        },
    );

    const provider = new ScriptedHarnessProvider();
    const providers = new AgentProviders();
    providers.add("gym", provider, "gym");

    let server: Server | undefined;
    let endpoint = "";
    const runtime = await startHappyAgentRuntime({
        happyHome: join(home, ".happy"),
        inference: {
            providers,
            models: [
                {
                    id: "gym/model",
                    providerId: "gym",
                    name: "Gym Model",
                    defaultEffort: "medium",
                    effortLevels: ["low", "medium", "high"],
                },
            ],
        },
        onPrepared: async (prepared) => {
            server = createServer((request, response) => {
                void prepared.api.handleRequest(
                    prepared.context("api-harnesses-test.http"),
                    request,
                    response,
                );
            });
            await new Promise<void>((resolve, reject) => {
                server!.once("error", reject);
                server!.listen(0, "127.0.0.1", resolve);
            });
            const address = server.address();
            if (!address || typeof address === "string") {
                throw new Error("Missing HTTP server address.");
            }
            endpoint = `http://127.0.0.1:${address.port}`;
        },
    });

    const token = runtime.api.token()!;
    runtime.modules.config.setProviderEnabled("gym", true);
    const client = new HappyAgentClient({ endpoint, token });

    const close = async () => {
        server?.closeAllConnections();
        if (server !== undefined) {
            await new Promise<void>((resolve) => server!.close(() => resolve()));
            server = undefined;
        }
        await runtime.close();
        await rm(home, { recursive: true, force: true });
    };
    cleanups.push(close);

    return {
        home,
        workspaceDir,
        runtime,
        client,
        endpoint,
        token,
        provider,
        emitPlan: (agentId, harnessId, plan) => {
            for (const listener of Array.from(planListeners)) listener(agentId, harnessId, plan);
        },
        emitDiff: (agentId, harnessId, diff) => {
            for (const listener of Array.from(diffListeners)) listener(agentId, harnessId, diff);
        },
        close,
    };
}

describe("API harnesses routes and SSE events", () => {
    it("serves capabilities, checkpoints, dryRun/real rewind, redo, fork, and live SSE events end-to-end", async () => {
        const fixture = await createRuntimeFixture();
        const filePath = join(fixture.workspaceDir, "app.txt");
        await writeFile(filePath, "initial\n", "utf8");

        // 1. Health advertises capabilities.harnesses: true.
        const health = await fixture.client.getHealth();
        expect(health.capabilities?.harnesses).toBe(true);

        // 2. Register project & create agent.
        const { project } = await fixture.client.registerProject({ path: fixture.workspaceDir });
        const { agent } = await fixture.client.createAgent({
            workspaceId: project.id,
            title: "Harness API Test",
        });

        // 3. Open a real SSE stream and collect live events.
        const sseController = new AbortController();
        const receivedEvents: HappyAgentEvent[] = [];
        let sseReady = false;
        const sseTask = (async () => {
            try {
                for await (const frame of fixture.client.streamEvents({
                    after: fixture.runtime.api.cursor(),
                    signal: sseController.signal,
                })) {
                    if (frame.kind === "hello") {
                        sseReady = true;
                    } else if (frame.kind === "event") {
                        receivedEvents.push(frame.event);
                    }
                }
            } catch {
                // Aborted on cleanup.
            }
        })();
        cleanups.push(async () => {
            sseController.abort();
            await sseTask;
        });
        await waitFor(() => sseReady);

        // 4. Initial capabilities & checkpoints before any turns.
        const initialCaps = await fixture.client.getAgentCapabilities(agent.id);
        expect(Value.Check(agentCapabilitiesResponseSchema, initialCaps)).toBe(true);
        expect(initialCaps.plan).toBeNull();
        expect(initialCaps.diff).toBeNull();
        expect(initialCaps.capabilities.rewind.files).toBe(true);
        expect(initialCaps.capabilities.rewind.fileCoverage).toBe("workspace_snapshot");
        expect(initialCaps.capabilities.fork).toBe(true);
        expect(initialCaps.capabilities.redo).toBe(false);

        const initialCheckpoints = await fixture.client.getAgentCheckpoints(agent.id);
        expect(Value.Check(agentCheckpointsResponseSchema, initialCheckpoints)).toBe(true);
        expect(initialCheckpoints).toEqual({
            checkpoints: [],
            activeTurnIndex: -1,
            activeCheckpointId: null,
            canRedo: false,
        });

        // 5. Live plan & diff SSE projection + GET /capabilities reflection.
        const livePlan: HarnessPlanUpdate = {
            planId: "plan-1",
            turnId: "turn-0",
            explanation: "Step through implementation",
            entries: [
                { id: "step-1", content: "Write app.txt", status: "in_progress", priority: "high" },
            ],
        };
        const liveDiff: HarnessTurnDiffUpdate = {
            turnId: "turn-0",
            diff: "--- a/app.txt\n+++ b/app.txt\n@@ -1 +1 @@\n-initial\n+turn-0\n",
        };
        fixture.emitPlan(agent.id, "claude", livePlan);
        fixture.emitDiff(agent.id, "claude", liveDiff);

        const planEvent = await waitFor(() =>
            receivedEvents.find(
                (event) =>
                    event.type === "agent.plan.updated" && event.payload.agentId === agent.id,
            ),
        );
        expect(planEvent.type).toBe("agent.plan.updated");
        if (planEvent.type === "agent.plan.updated") {
            expect(Value.Check(agentPlanUpdatedPayloadSchema, planEvent.payload)).toBe(true);
            expect(planEvent.payload.plan).toEqual(livePlan);
        }

        const diffEvent = await waitFor(() =>
            receivedEvents.find(
                (event) =>
                    event.type === "agent.diff.updated" && event.payload.agentId === agent.id,
            ),
        );
        expect(diffEvent.type).toBe("agent.diff.updated");
        if (diffEvent.type === "agent.diff.updated") {
            expect(Value.Check(agentDiffUpdatedPayloadSchema, diffEvent.payload)).toBe(true);
            expect(diffEvent.payload.diff).toEqual(liveDiff);
        }

        const capsWithPlanAndDiff = await fixture.client.getAgentCapabilities(agent.id);
        expect(capsWithPlanAndDiff.plan).toEqual(livePlan);
        expect(capsWithPlanAndDiff.diff).toEqual(liveDiff);

        // Removing plan clears GET /capabilities plan and emits plan.removed=true over SSE.
        fixture.emitPlan(agent.id, "claude", { removed: true, entries: [] });
        await waitFor(() =>
            receivedEvents.some(
                (event) =>
                    event.type === "agent.plan.updated" &&
                    event.payload.agentId === agent.id &&
                    event.payload.plan.removed === true,
            ),
        );
        expect((await fixture.client.getAgentCapabilities(agent.id)).plan).toBeNull();

        // 6. Execute Turn 0 and Turn 1, observing live agent.checkpoints.updated over SSE.
        fixture.provider.pushTurn({
            matchText: "Write turn-0",
            replyText: "wrote turn-0",
            onRun: async () => {
                await writeFile(filePath, "turn-0\n", "utf8");
            },
        });
        await fixture.client.sendMessage(agent.id, {
            text: "Write turn-0",
            mode: DEFAULT_MODE,
        });
        const cpEvent0 = await waitFor(() =>
            receivedEvents.find(
                (event) =>
                    event.type === "agent.checkpoints.updated" &&
                    event.payload.agentId === agent.id &&
                    event.payload.activeTurnIndex === 0,
            ),
        );
        expect(cpEvent0.type).toBe("agent.checkpoints.updated");
        if (cpEvent0.type === "agent.checkpoints.updated") {
            expect(Value.Check(agentCheckpointsUpdatedPayloadSchema, cpEvent0.payload)).toBe(true);
            expect(cpEvent0.payload.checkpoints).toHaveLength(1);
            expect(cpEvent0.payload.capabilities.fork).toBe(true);
            expect(cpEvent0.payload.checkpoints[0]!.canFork).toBe(true);
        }

        fixture.provider.pushTurn({
            matchText: "Write turn-1",
            replyText: "wrote turn-1",
            onRun: async () => {
                await writeFile(filePath, "turn-1\n", "utf8");
            },
        });
        await fixture.client.sendMessage(agent.id, {
            text: "Write turn-1",
            mode: DEFAULT_MODE,
        });
        await waitFor(() =>
            receivedEvents.find(
                (event) =>
                    event.type === "agent.checkpoints.updated" &&
                    event.payload.agentId === agent.id &&
                    event.payload.activeTurnIndex === 1,
            ),
        );
        await waitFor(
            async () => (await fixture.client.getAgent(agent.id)).agent.status === "idle",
        );

        const afterTwoTurns = await fixture.client.getAgentCheckpoints(agent.id);
        expect(Value.Check(agentCheckpointsResponseSchema, afterTwoTurns)).toBe(true);
        expect(afterTwoTurns.checkpoints).toHaveLength(2);
        expect(afterTwoTurns.activeTurnIndex).toBe(1);
        expect(afterTwoTurns.canRedo).toBe(false);
        const cp0 = afterTwoTurns.checkpoints[0]!;
        const cp1 = afterTwoTurns.checkpoints[1]!;
        expect(afterTwoTurns.activeCheckpointId).toBe(cp1.id);
        expect(cp0.canRewindConversation).toBe(true);
        expect(cp0.canRewindFiles).toBe(true);
        expect(cp1.canRewindFiles).toBe(false);
        expect(await readFile(filePath, "utf8")).toBe("turn-1\n");

        // 7. Dry-run rewind previews changed files without mutating disk, DB, or emitting events.
        const checkpointEventsBeforeDryRun = receivedEvents.filter(
            (event) => event.type === "agent.checkpoints.updated",
        ).length;
        const dryRun = await fixture.client.rewindAgent(agent.id, {
            checkpointId: cp0.id,
            scope: "both",
            dryRun: true,
        });
        expect(Value.Check(rewindAgentResponseSchema, dryRun)).toBe(true);
        expect(dryRun.result.ok).toBe(true);
        expect(dryRun.result.canRewind).toBe(true);
        expect(dryRun.result.dryRun).toBe(true);
        expect(dryRun.result.filesChanged).toContain("app.txt");
        expect(dryRun.activeTurnIndex).toBe(1);
        expect(dryRun.canRedo).toBe(false);
        expect(await readFile(filePath, "utf8")).toBe("turn-1\n");

        // Dry-run targeting the active tip returns 200 with canRewind: false for clean UI inspection.
        const dryRunTip = await fixture.client.rewindAgent(agent.id, {
            checkpointId: cp1.id,
            scope: "both",
            dryRun: true,
        });
        expect(dryRunTip.result.ok).toBe(false);
        expect(dryRunTip.result.canRewind).toBe(false);
        expect(dryRunTip.result.error).toBeDefined();
        expect(
            receivedEvents.filter((event) => event.type === "agent.checkpoints.updated").length,
        ).toBe(checkpointEventsBeforeDryRun);

        // 8. Real rewind restores disk & conversation, echoes mutationId once (no duplicate event).
        const rewound = await fixture.client.rewindAgent(agent.id, {
            checkpointId: cp0.id,
            scope: "both",
            dryRun: false,
            mutationId: "mut-rewind-1",
        });
        expect(Value.Check(rewindAgentResponseSchema, rewound)).toBe(true);
        expect(rewound.result.ok).toBe(true);
        expect(rewound.result.conversationRewound).toBe(true);
        expect(rewound.result.filesRewound).toBe(true);
        expect(rewound.result.canRedo).toBe(true);
        expect(rewound.activeTurnIndex).toBe(0);
        expect(rewound.activeCheckpointId).toBe(cp0.id);
        expect(rewound.canRedo).toBe(true);
        expect(rewound.capabilities.redo).toBe(true);
        expect(await readFile(filePath, "utf8")).toBe("turn-0\n");

        await waitFor(() =>
            receivedEvents.some(
                (event) =>
                    event.type === "agent.checkpoints.updated" &&
                    event.payload.mutationId === "mut-rewind-1",
            ),
        );
        // Give any accidental async listener a beat to ensure zero duplicate emission.
        await new Promise((resolve) => setTimeout(resolve, 80));
        expect(
            receivedEvents.filter(
                (event) =>
                    event.type === "agent.checkpoints.updated" &&
                    event.payload.mutationId === "mut-rewind-1",
            ),
        ).toHaveLength(1);

        // 9. Redo restores both files and conversation, echoes mutationId once.
        const redone = await fixture.client.redoAgent(agent.id, { mutationId: "mut-redo-1" });
        expect(Value.Check(redoAgentResponseSchema, redone)).toBe(true);
        expect(redone.result.ok).toBe(true);
        expect(redone.result.conversationRestored).toBe(true);
        expect(redone.result.filesRestored).toBe(true);
        expect(redone.activeTurnIndex).toBe(1);
        expect(redone.activeCheckpointId).toBe(cp1.id);
        expect(redone.canRedo).toBe(false);
        expect(redone.capabilities.redo).toBe(false);
        expect(await readFile(filePath, "utf8")).toBe("turn-1\n");

        await waitFor(() =>
            receivedEvents.some(
                (event) =>
                    event.type === "agent.checkpoints.updated" &&
                    event.payload.mutationId === "mut-redo-1",
            ),
        );
        await new Promise((resolve) => setTimeout(resolve, 80));
        expect(
            receivedEvents.filter(
                (event) =>
                    event.type === "agent.checkpoints.updated" &&
                    event.payload.mutationId === "mut-redo-1",
            ),
        ).toHaveLength(1);

        // Second redo with nothing left to redo -> 409 conflict.
        await expect(fixture.client.redoAgent(agent.id)).rejects.toMatchObject({
            status: 409,
            code: "conflict",
        });

        // 10. Fork at cp0 creates a workspace-attached agent and emits agent.created with mutationId.
        const forked = await fixture.client.forkAgent(agent.id, {
            upToCheckpointId: cp0.id,
            title: "Forked branch",
            mutationId: "mut-fork-1",
        });
        expect(Value.Check(forkAgentResponseSchema, forked)).toBe(true);
        expect(forked.agent.id).not.toBe(agent.id);
        expect(forked.agent.workspaceId).toBe(project.id);
        expect(forked.agent.title).toBe("Forked branch");
        expect(forked.agent.canSendMessages).toBe(true);
        expect(forked.agent.userVisible).toBe(true);
        expect(forked.nativeSessionId).toBeNull();
        expect(forked.inheritsFileHistory).toBe(false);
        expect(forked.upToCheckpointId).toBe(cp0.id);

        // The forked agent is immediately readable through focused agent GET.
        const fetchedFork = await fixture.client.getAgent(forked.agent.id);
        expect(fetchedFork.agent.id).toBe(forked.agent.id);

        const createdEvent = await waitFor(() =>
            receivedEvents.find(
                (event) =>
                    event.type === "agent.created" && event.payload.agent.id === forked.agent.id,
            ),
        );
        expect(createdEvent.type).toBe("agent.created");
        if (createdEvent.type === "agent.created") {
            expect(createdEvent.payload.mutationId).toBe("mut-fork-1");
        }
        await new Promise((resolve) => setTimeout(resolve, 80));
        expect(
            receivedEvents.filter(
                (event) =>
                    event.type === "agent.created" && event.payload.agent.id === forked.agent.id,
            ),
        ).toHaveLength(1);

        // Verify the forked agent retains Turn 0 (and excludes Turn 1) on a REAL HTTP sendMessage
        // carrying a concrete model selection (regression test for AgentBase #hasBoundSelection).
        let forkedSeenTexts: string[] = [];
        fixture.provider.pushTurn({
            matchText: "fork follow-up",
            replyText: "fork reply",
        });
        const origSession = fixture.provider.session.bind(fixture.provider);
        vi.spyOn(fixture.provider, "session").mockImplementation(async (id, options) => {
            const inner = await origSession(id, options);
            const origRun = inner.run.bind(inner);
            inner.run = (ctx, req) => {
                if (requestHasUserText(req, "fork follow-up")) {
                    forkedSeenTexts = req.context.messages.flatMap((msg) =>
                        msg.role === "user" || msg.role === "assistant"
                            ? msg.content.flatMap((b) => (b.type === "text" ? [b.text] : []))
                            : [],
                    );
                }
                return origRun(ctx, req);
            };
            return inner;
        });
        await fixture.client.sendMessage(forked.agent.id, {
            text: "fork follow-up",
            mode: DEFAULT_MODE,
        });
        await waitFor(() => forkedSeenTexts.length > 0);
        await waitFor(
            async () => (await fixture.client.getAgent(forked.agent.id)).agent.status === "idle",
        );
        expect(forkedSeenTexts).toContain("Write turn-0");
        expect(forkedSeenTexts).toContain("wrote turn-0");
        expect(forkedSeenTexts).toContain("fork follow-up");
        expect(forkedSeenTexts.join("\n")).not.toContain("Write turn-1");

        // 11. Rewinding before Turn 0 (-1) MUST report activeTurnIndex: -1 AND activeCheckpointId: null.
        const rewoundBeforeZero = await fixture.client.rewindAgent(agent.id, {
            targetTurnIndex: -1,
            scope: "both",
            dryRun: false,
            mutationId: "mut-rewind-neg1",
        });
        expect(rewoundBeforeZero.activeTurnIndex).toBe(-1);
        expect(rewoundBeforeZero.activeCheckpointId).toBeNull();
        expect(rewoundBeforeZero.checkpoints).toEqual([]);
        expect(rewoundBeforeZero.canRedo).toBe(true);
        expect(await readFile(filePath, "utf8")).toBe("initial\n");

        const checkpointsAfterNeg1 = await fixture.client.getAgentCheckpoints(agent.id);
        expect(checkpointsAfterNeg1).toEqual({
            checkpoints: [],
            activeTurnIndex: -1,
            activeCheckpointId: null,
            canRedo: true,
        });
    }, 30_000);

    it("enforces 404, 400, and 409 busy/conflict boundaries on agent harness routes", async () => {
        const fixture = await createRuntimeFixture();
        const { project } = await fixture.client.registerProject({ path: fixture.workspaceDir });
        const { agent } = await fixture.client.createAgent({
            workspaceId: project.id,
            title: "Errors Test",
        });

        // Unknown agent -> 404 across all 5 agent routes.
        const missingAgent = "zzzzzzzzzzzzzzzzzzzzzzzz";
        await expect(fixture.client.getAgentCapabilities(missingAgent)).rejects.toMatchObject({
            status: 404,
            code: "not_found",
        });
        await expect(fixture.client.getAgentCheckpoints(missingAgent)).rejects.toMatchObject({
            status: 404,
            code: "not_found",
        });
        await expect(
            fixture.client.rewindAgent(missingAgent, { targetTurnIndex: -1, scope: "both" }),
        ).rejects.toMatchObject({ status: 404, code: "not_found" });
        await expect(fixture.client.redoAgent(missingAgent)).rejects.toMatchObject({
            status: 404,
            code: "not_found",
        });
        await expect(fixture.client.forkAgent(missingAgent)).rejects.toMatchObject({
            status: 404,
            code: "not_found",
        });

        // Run one turn so we have a real checkpoint to test mismatches against.
        fixture.provider.pushTurn({ matchText: "hello", replyText: "turn-0" });
        await fixture.client.sendMessage(agent.id, { text: "hello", mode: DEFAULT_MODE });
        const cpAfter0 = await waitFor(async () => {
            const state = await fixture.client.getAgentCheckpoints(agent.id);
            return state.checkpoints.length === 1 ? state : undefined;
        });
        const cp0 = cpAfter0.checkpoints[0]!;

        // Unknown checkpoint -> 404.
        await expect(
            fixture.client.rewindAgent(agent.id, {
                checkpointId: "unknowncp123",
                scope: "both",
            }),
        ).rejects.toMatchObject({ status: 404, code: "not_found" });
        await expect(
            fixture.client.rewindAgent(agent.id, {
                targetTurnIndex: 99,
                scope: "conversation",
            }),
        ).rejects.toMatchObject({ status: 404, code: "not_found" });
        await expect(
            fixture.client.forkAgent(agent.id, { upToCheckpointId: "unknowncp123" }),
        ).rejects.toMatchObject({ status: 404, code: "not_found" });

        // Mismatched checkpointId & targetTurnIndex -> 400.
        await expect(
            fixture.client.rewindAgent(agent.id, {
                checkpointId: cp0.id,
                targetTurnIndex: 5,
                scope: "conversation",
            }),
        ).rejects.toMatchObject({ status: 400, code: "invalid_request" });
        await expect(
            fixture.client.forkAgent(agent.id, {
                upToCheckpointId: cp0.id,
                upToTurnIndex: 5,
            }),
        ).rejects.toMatchObject({ status: 400, code: "invalid_request" });

        // Malformed request bodies -> 400.
        const rawInvalidRewind = await fetch(`${fixture.endpoint}/v0/agents/${agent.id}/rewind`, {
            method: "POST",
            headers: {
                authorization: `Bearer ${fixture.token}`,
                "content-type": "application/json",
            },
            body: JSON.stringify({ scope: "both" }), // missing checkpointId and targetTurnIndex
        });
        expect(rawInvalidRewind.status).toBe(400);
        expect(await rawInvalidRewind.json()).toMatchObject({ code: "invalid_request" });

        const rawExtraField = await fetch(`${fixture.endpoint}/v0/agents/${agent.id}/redo`, {
            method: "POST",
            headers: {
                authorization: `Bearer ${fixture.token}`,
                "content-type": "application/json",
            },
            body: JSON.stringify({ unexpected: true }),
        });
        expect(rawExtraField.status).toBe(400);
        expect(await rawExtraField.json()).toMatchObject({ code: "invalid_request" });

        // Busy agent -> non-dry-run rewind and redo return 409 conflict; dryRun still returns 200.
        let releaseGate!: () => void;
        const gate = new Promise<void>((resolve) => {
            releaseGate = resolve;
        });
        let started = false;
        fixture.provider.pushTurn({
            matchText: "stay busy",
            replyText: "gated-turn",
            gate,
            onStarted: () => {
                started = true;
            },
        });
        await fixture.client.sendMessage(agent.id, { text: "stay busy", mode: DEFAULT_MODE });
        await waitFor(() => started);

        try {
            await expect(
                fixture.client.rewindAgent(agent.id, {
                    targetTurnIndex: -1,
                    scope: "both",
                    dryRun: false,
                }),
            ).rejects.toMatchObject({ status: 409, code: "conflict" });

            await expect(fixture.client.redoAgent(agent.id)).rejects.toMatchObject({
                status: 409,
                code: "conflict",
            });

            const dryRunWhileBusy = await fixture.client.rewindAgent(agent.id, {
                targetTurnIndex: -1,
                scope: "both",
                dryRun: true,
            });
            expect(dryRunWhileBusy.result.ok).toBe(false);
            expect(dryRunWhileBusy.result.canRewind).toBe(false);
        } finally {
            releaseGate();
        }
        await waitFor(async () => {
            const state = await fixture.client.getAgentCheckpoints(agent.id);
            return state.checkpoints.length === 2;
        });
    }, 30_000);

    it("lists and imports external harness sessions with workspace attachment, path guards, and validation", async () => {
        const fixture = await createRuntimeFixture();
        const outsideDir = join(fixture.home, "outside-project");
        const subDir = join(fixture.workspaceDir, "packages", "nested");
        await mkdir(outsideDir, { recursive: true });
        await mkdir(subDir, { recursive: true });
        const { project } = await fixture.client.registerProject({ path: fixture.workspaceDir });

        const listCalls: ExternalSessionListOptions[] = [];
        const readCalls: Array<{ id: string; cwd?: string }> = [];
        const externalPort: ExternalSessionsPort = {
            async list(
                _ctx: Context,
                options?: ExternalSessionListOptions,
            ): Promise<ExternalSessionListResult> {
                listCalls.push(options ?? {});
                if (options?.cursor === "not-a-number") {
                    throw new RangeError(
                        'Invalid external session pagination cursor "not-a-number".',
                    );
                }
                if (options?.cursor === "unsanitized") {
                    return {
                        sessions: [
                            {
                                id: "",
                                cwd: fixture.workspaceDir,
                                title: "Dropped empty id",
                                updatedAt: 100,
                                createdAt: 100,
                            },
                            {
                                id: "sanitized-1",
                                cwd: fixture.workspaceDir,
                                title: "x".repeat(5_000),
                                updatedAt: Number.NaN,
                                createdAt: Number.POSITIVE_INFINITY,
                                messageCount: -5,
                            },
                        ],
                        nextCursor: "",
                    };
                }
                return {
                    sessions: [
                        {
                            id: "ext-sess-1",
                            cwd: fixture.workspaceDir,
                            title: "External refactor",
                            updatedAt: 1_755_400_000_000,
                            createdAt: 1_755_399_000_000,
                            messageCount: 2,
                        },
                    ],
                    nextCursor: "next-page-token",
                };
            },
            async read(
                _ctx: Context,
                externalSessionId: string,
                options?: { readonly cwd?: string },
            ): Promise<ExternalSessionTranscript | undefined> {
                readCalls.push({
                    id: externalSessionId,
                    ...(options?.cwd === undefined ? {} : { cwd: options.cwd }),
                });
                if (externalSessionId === "ext-sess-1") {
                    return {
                        summary: {
                            id: "ext-sess-1",
                            cwd: fixture.workspaceDir,
                            title: "External refactor",
                            updatedAt: 1_755_400_000_000,
                            createdAt: 1_755_399_000_000,
                            messageCount: 2,
                        },
                        messages: [
                            { role: "user", content: [{ type: "text", text: "Hello external" }] },
                            {
                                role: "assistant",
                                content: [{ type: "text", text: "Hi from external harness" }],
                            },
                        ],
                    };
                }
                if (externalSessionId === "ext-subdir") {
                    return {
                        summary: {
                            id: "ext-subdir",
                            cwd: subDir,
                            title: "Subdir session",
                            updatedAt: 1_755_400_000_000,
                            createdAt: 1_755_399_000_000,
                            messageCount: 1,
                        },
                        messages: [
                            { role: "user", content: [{ type: "text", text: "Subdir prompt" }] },
                        ],
                    };
                }
                if (externalSessionId === "ext-no-cwd") {
                    return {
                        summary: {
                            id: "ext-no-cwd",
                            cwd: null,
                            title: "No cwd session",
                            updatedAt: 1_755_400_000_000,
                            createdAt: 1_755_399_000_000,
                            messageCount: 1,
                        },
                        messages: [
                            { role: "user", content: [{ type: "text", text: "Fallback cwd" }] },
                        ],
                    };
                }
                if (externalSessionId === "ext-outside") {
                    return {
                        summary: {
                            id: "ext-outside",
                            cwd: outsideDir,
                            title: "Outside project session",
                            updatedAt: 1_755_400_000_000,
                            createdAt: 1_755_399_000_000,
                            messageCount: 1,
                        },
                        messages: [
                            { role: "user", content: [{ type: "text", text: "Outside work" }] },
                        ],
                    };
                }
                return undefined;
            },
        };

        const foreignProvider = new ScriptedHarnessProvider(externalPort);
        const resolveRouteSpy = vi
            .spyOn(fixture.runtime.modules.config, "createForeignProviderForRoute")
            .mockImplementation((harnessId, providerId) => {
                if (harnessId !== "claude") return undefined;
                return {
                    provider: foreignProvider,
                    route: {
                        harnessId: "claude",
                        harnessType: "claude-code",
                        providerId: providerId ?? "claude",
                    } as never,
                };
            });

        // 1. GET /v0/harnesses lists enabled foreign harnesses with authoritative externalSessions flags.
        const noExternalProvider = new ScriptedHarnessProvider();
        const enabledRoutesSpy = vi
            .spyOn(fixture.runtime.modules.config, "enabledForeignHarnessRoutes")
            .mockReturnValue([
                {
                    id: "claude",
                    name: "Claude Code",
                    type: "claude-code",
                    providerId: "claude",
                },
                {
                    id: "opencode",
                    name: "OpenCode",
                    type: "opencode",
                    providerId: "opencode",
                },
            ]);
        resolveRouteSpy.mockImplementation((harnessId, providerId) => {
            if (harnessId === "claude") {
                return {
                    provider: foreignProvider,
                    route: {
                        harnessId: "claude",
                        harnessType: "claude-code",
                        providerId: providerId ?? "claude",
                    } as never,
                };
            }
            if (harnessId === "opencode") {
                return {
                    provider: noExternalProvider,
                    route: {
                        harnessId: "opencode",
                        harnessType: "opencode",
                        providerId: providerId ?? "opencode",
                    } as never,
                };
            }
            return undefined;
        });

        const harnessesList = await fixture.client.listHarnesses();
        expect(Value.Check(harnessListResponseSchema, harnessesList)).toBe(true);
        expect(harnessesList).toEqual({
            harnesses: [
                {
                    id: "claude",
                    name: "Claude Code",
                    type: "claude-code",
                    providerId: "claude",
                    externalSessions: true,
                },
                {
                    id: "opencode",
                    name: "OpenCode",
                    type: "opencode",
                    providerId: "opencode",
                    externalSessions: false,
                },
            ],
        });
        const postHarnessesRes = await fetch(`${fixture.endpoint}/v0/harnesses`, {
            method: "POST",
            headers: { authorization: `Bearer ${fixture.token}` },
        });
        expect(postHarnessesRes.status).toBe(405);
        enabledRoutesSpy.mockRestore();

        // 1b. List external sessions with query params.
        const listed = await fixture.client.listExternalHarnessSessions("claude", {
            cwd: fixture.workspaceDir,
            cursor: "cur-0",
            limit: 15,
            providerId: "claude",
        });
        expect(Value.Check(listExternalHarnessSessionsResponseSchema, listed)).toBe(true);
        expect(listed.sessions).toHaveLength(1);
        expect(listed.nextCursor).toBe("next-page-token");
        expect(resolveRouteSpy).toHaveBeenCalledWith("claude", "claude");
        expect(listCalls).toEqual([{ cwd: fixture.workspaceDir, cursor: "cur-0", limit: 15 }]);

        // Invalid provider cursor RangeError maps cleanly to 400 invalid_request.
        await expect(
            fixture.client.listExternalHarnessSessions("claude", { cursor: "not-a-number" }),
        ).rejects.toMatchObject({ status: 400, code: "invalid_request" });

        // Provider summaries & empty nextCursor are sanitized to satisfy response schemas.
        const sanitized = await fixture.client.listExternalHarnessSessions("claude", {
            cursor: "unsanitized",
        });
        expect(Value.Check(listExternalHarnessSessionsResponseSchema, sanitized)).toBe(true);
        expect(sanitized.nextCursor).toBeNull();
        expect(sanitized.sessions).toEqual([
            {
                id: "sanitized-1",
                cwd: fixture.workspaceDir,
                title: "x".repeat(4_096),
                updatedAt: null,
                createdAt: null,
                messageCount: 0,
            },
        ]);

        // 2. Reject invalid query params & path-traversal segments with 400.
        const badLimit = await fetch(
            `${fixture.endpoint}/v0/harnesses/claude/external-sessions?limit=0`,
            { headers: { authorization: `Bearer ${fixture.token}` } },
        );
        expect(badLimit.status).toBe(400);

        const unknownParam = await fetch(
            `${fixture.endpoint}/v0/harnesses/claude/external-sessions?foo=bar`,
            { headers: { authorization: `Bearer ${fixture.token}` } },
        );
        expect(unknownParam.status).toBe(400);

        const traversalHarness = await fetch(
            `${fixture.endpoint}/v0/harnesses/..%2Fevil/external-sessions`,
            { headers: { authorization: `Bearer ${fixture.token}` } },
        );
        expect(traversalHarness.status).toBe(400);

        const traversalSession = await fetch(
            `${fixture.endpoint}/v0/harnesses/claude/external-sessions/..%2Fsecret/import`,
            {
                method: "POST",
                headers: {
                    authorization: `Bearer ${fixture.token}`,
                    "content-type": "application/json",
                },
                body: JSON.stringify({}),
            },
        );
        expect(traversalSession.status).toBe(400);

        // 3. Import with explicit workspaceId + model attaches atomically, populates compute/env/
        //    secretScope, sets initial lastMode at creation time (NO agent.updated before
        //    agent.created), emits agent.created ONCE, and preserves initialContext on real sendMessage.
        const harnessOfSpy = vi
            .spyOn(fixture.runtime.modules.config, "harnessOf")
            .mockImplementation((providerId, modelId) =>
                providerId === DEFAULT_MODE.providerId && modelId === DEFAULT_MODE.modelId
                    ? "claude"
                    : "happy",
            );
        const cursorBefore = fixture.runtime.api.cursor();
        const imported = await fixture.client.importExternalHarnessSession("claude", "ext-sess-1", {
            workspaceId: project.id,
            providerId: DEFAULT_MODE.providerId,
            model: DEFAULT_MODE.modelId,
            title: "Imported Claude chat",
            mutationId: "mut-import-1",
        });
        harnessOfSpy.mockRestore();
        expect(Value.Check(importExternalHarnessSessionResponseSchema, imported)).toBe(true);
        expect(imported.agent.workspaceId).toBe(project.id);
        expect(imported.agent.title).toBe("Imported Claude chat");
        expect(imported.messageCount).toBe(2);
        expect(imported.summary.id).toBe("ext-sess-1");

        const dbCtx = withAgentDatabase(fixture.runtime.ctx, fixture.runtime.database);
        const importedConfig = await fixture.runtime.system.config(dbCtx, imported.agent.id);
        expect(importedConfig?.environment?.workingDirectory).toBe(fixture.workspaceDir);
        expect(importedConfig?.modules?.["compute"]).toMatchObject({
            cwd: fixture.workspaceDir,
            secretScope: { projectId: project.id, workspaceId: project.id },
        });
        expect(importedConfig?.metadata?.["lastMode"]).toMatchObject({
            providerId: DEFAULT_MODE.providerId,
            modelId: DEFAULT_MODE.modelId,
        });

        const fetchedImported = await fixture.client.getAgent(imported.agent.id);
        expect(fetchedImported.agent.id).toBe(imported.agent.id);

        const eventsPage = await fixture.client.getEvents({ after: cursorBefore, limit: 50 });
        const importAgentEvents = eventsPage.events.filter(
            (event) =>
                (event.type === "agent.created" && event.payload.agent.id === imported.agent.id) ||
                (event.type === "agent.updated" && event.payload.agentId === imported.agent.id),
        );
        const createdEventsForImport = importAgentEvents.filter(
            (event) => event.type === "agent.created",
        );
        expect(createdEventsForImport).toHaveLength(1);
        expect(createdEventsForImport[0]!.type).toBe("agent.created");
        if (createdEventsForImport[0]!.type === "agent.created") {
            expect(createdEventsForImport[0]!.payload.mutationId).toBe("mut-import-1");
        }
        // Zero agent.updated may precede agent.created!
        expect(importAgentEvents[0]!.type).toBe("agent.created");

        // Send a REAL HTTP message with DEFAULT_MODE to the imported agent and verify its seeded
        // external transcript is preserved in full (regression test for AgentBase #hasBoundSelection).
        let importedSeenTexts: string[] = [];
        fixture.provider.pushTurn({
            matchText: "import follow-up",
            replyText: "import reply",
        });
        const origSession = fixture.provider.session.bind(fixture.provider);
        vi.spyOn(fixture.provider, "session").mockImplementation(async (id, options) => {
            const inner = await origSession(id, options);
            const origRun = inner.run.bind(inner);
            inner.run = (ctx, req) => {
                if (requestHasUserText(req, "import follow-up")) {
                    importedSeenTexts = req.context.messages.flatMap((msg) =>
                        msg.role === "user" || msg.role === "assistant"
                            ? msg.content.flatMap((b) => (b.type === "text" ? [b.text] : []))
                            : [],
                    );
                }
                return origRun(ctx, req);
            };
            return inner;
        });
        await fixture.client.sendMessage(imported.agent.id, {
            text: "import follow-up",
            mode: DEFAULT_MODE,
        });
        await waitFor(() => importedSeenTexts.length > 0);
        await waitFor(
            async () => (await fixture.client.getAgent(imported.agent.id)).agent.status === "idle",
        );
        expect(importedSeenTexts).toContain("Hello external");
        expect(importedSeenTexts).toContain("Hi from external harness");
        expect(importedSeenTexts).toContain("import follow-up");

        // 4. Security boundary when workspaceId is supplied and cwd is OMITTED:
        //    - transcript.summary.cwd escaping workspaceId root MUST fail with 403 forbidden
        //    - provider.externalSessions.read MUST NOT receive ownership.root as cwd
        readCalls.length = 0;
        await expect(
            fixture.client.importExternalHarnessSession("claude", "ext-outside", {
                workspaceId: project.id,
            }),
        ).rejects.toMatchObject({ status: 403, code: "forbidden" });
        expect(readCalls).toEqual([{ id: "ext-outside" }]);

        //    - explicit cwd escaping workspaceId root also fails with 403 forbidden
        await expect(
            fixture.client.importExternalHarnessSession("claude", "ext-sess-1", {
                workspaceId: project.id,
                cwd: outsideDir,
            }),
        ).rejects.toMatchObject({ status: 403, code: "forbidden" });

        //    - valid subdirectory transcript.summary.cwd inside workspaceId root is preserved
        const importedSubdir = await fixture.client.importExternalHarnessSession(
            "claude",
            "ext-subdir",
            { workspaceId: project.id },
        );
        expect(importedSubdir.summary.cwd).toBe(subDir);
        const subdirConfig = await fixture.runtime.system.config(dbCtx, importedSubdir.agent.id);
        expect(subdirConfig?.environment?.workingDirectory).toBe(subDir);
        expect(subdirConfig?.modules?.["compute"]).toMatchObject({ cwd: subDir });

        //    - transcript without cwd falls back to workspaceId's root (defaultCwd)
        const importedFallback = await fixture.client.importExternalHarnessSession(
            "claude",
            "ext-no-cwd",
            { workspaceId: project.id },
        );
        expect(importedFallback.summary.cwd).toBe(fixture.workspaceDir);

        // 5. Importing WITHOUT workspaceId registers/resolves the directory as a project and attaches.
        const importedWithoutWorkspace = await fixture.client.importExternalHarnessSession(
            "claude",
            "ext-outside",
            {},
        );
        expect(
            Value.Check(importExternalHarnessSessionResponseSchema, importedWithoutWorkspace),
        ).toBe(true);
        expect(importedWithoutWorkspace.summary.cwd).toBe(outsideDir);
        const fetchedOutsideAgent = await fixture.client.getAgent(
            importedWithoutWorkspace.agent.id,
        );
        expect(fetchedOutsideAgent.agent.id).toBe(importedWithoutWorkspace.agent.id);

        // 6. Importing WITHOUT workspaceId when the matching project is archived fails with 409
        //    and leaks ZERO orphaned agents into AgentSystem.
        const outsideProjectId = importedWithoutWorkspace.agent.workspaceId;
        const { project: outsideProject } = await fixture.client.getProject(outsideProjectId);
        await fixture.client.archiveProject(outsideProjectId, {
            ifMatch: outsideProject.version,
        });
        const agentsBeforeFailedImport = await countStoredAgents(fixture);
        await expect(
            fixture.client.importExternalHarnessSession("claude", "ext-outside", {}),
        ).rejects.toMatchObject({ status: 409, code: "conflict" });
        expect(await countStoredAgents(fixture)).toBe(agentsBeforeFailedImport);

        // 7. Unknown session or unknown harness -> 404.
        await expect(
            fixture.client.importExternalHarnessSession("claude", "does-not-exist", {
                workspaceId: project.id,
            }),
        ).rejects.toMatchObject({ status: 404, code: "not_found" });
        await expect(
            fixture.client.importExternalHarnessSession("unknown-harness", "ext-sess-1", {
                workspaceId: project.id,
            }),
        ).rejects.toMatchObject({ status: 404, code: "not_found" });
    }, 30_000);

    it("defaults initial lastMode to an enabled model on the imported harness when body.model and body.providerId are omitted", async () => {
        const home = await realpath(await mkdtemp(join(tmpdir(), "api-harnesses-import-mode-")));
        const workspaceDir = join(home, "workspace");
        await mkdir(workspaceDir, { recursive: true });

        const gymProvider = new ScriptedHarnessProvider();
        const claudeProvider = new ScriptedHarnessProvider({
            async list(): Promise<ExternalSessionListResult> {
                return { sessions: [] };
            },
            async read(
                _ctx: Context,
                externalSessionId: string,
            ): Promise<ExternalSessionTranscript | undefined> {
                if (externalSessionId !== "ext-claude-default") return undefined;
                return {
                    summary: {
                        id: "ext-claude-default",
                        cwd: workspaceDir,
                        title: "Imported Claude session",
                        updatedAt: 1_755_400_000_000,
                        createdAt: 1_755_399_000_000,
                        messageCount: 2,
                    },
                    messages: [
                        { role: "user", content: [{ type: "text", text: "Hello Claude" }] },
                        { role: "assistant", content: [{ type: "text", text: "Hi there" }] },
                    ],
                };
            },
        });
        const providers = new AgentProviders();
        providers.add("gym", gymProvider, "gym");
        providers.add("claude", claudeProvider, "claude");

        let server: Server | undefined;
        let endpoint = "";
        const runtime = await startHappyAgentRuntime({
            happyHome: join(home, ".happy"),
            inference: {
                providers,
                models: [
                    {
                        id: "gym/model",
                        providerId: "gym",
                        name: "Gym Default Model",
                        defaultEffort: "medium",
                        effortLevels: ["low", "medium", "high"],
                    },
                    {
                        id: "claude-sonnet-4-6",
                        providerId: "claude",
                        name: "Claude Sonnet 4.6",
                        defaultEffort: "high",
                        effortLevels: ["low", "medium", "high"],
                    },
                ],
            },
            onPrepared: async (prepared) => {
                server = createServer((request, response) => {
                    void prepared.api.handleRequest(
                        prepared.context("api-harnesses-import-mode.http"),
                        request,
                        response,
                    );
                });
                await new Promise<void>((resolve, reject) => {
                    server!.once("error", reject);
                    server!.listen(0, "127.0.0.1", resolve);
                });
                const address = server.address();
                if (!address || typeof address === "string") {
                    throw new Error("Missing HTTP server address.");
                }
                endpoint = `http://127.0.0.1:${address.port}`;
            },
        });
        cleanups.push(async () => {
            server?.closeAllConnections();
            if (server !== undefined) {
                await new Promise<void>((resolve) => server!.close(() => resolve()));
                server = undefined;
            }
            await runtime.close();
            await rm(home, { recursive: true, force: true });
        });

        runtime.modules.config.setProviderEnabled("gym", true);
        runtime.modules.config.setProviderEnabled("claude", true);

        // Daemon default model is on "happy" harness (`gym/model`), while the imported session
        // belongs to foreign harness `"claude_code"` (`providerId: "claude"`).
        vi.spyOn(runtime.modules.config, "harnessOf").mockImplementation((providerId) =>
            providerId === "claude" ? "claude_code" : "happy",
        );
        vi.spyOn(runtime.modules.config, "createForeignProviderForRoute").mockImplementation(
            (harnessId, providerId) => {
                if (harnessId !== "claude_code") return undefined;
                return {
                    provider: claudeProvider,
                    route: {
                        harnessId: "claude_code",
                        harnessType: "claude-code",
                        providerId: providerId ?? "claude",
                    } as never,
                };
            },
        );

        const client = new HappyAgentClient({ endpoint, token: runtime.api.token()! });
        const { project } = await client.registerProject({ path: workspaceDir });

        // Omit BOTH `model` and `providerId` (exact payload sent by Happy Desktop Import dialog!).
        const cursorBefore = runtime.api.cursor();
        const imported = await client.importExternalHarnessSession(
            "claude_code",
            "ext-claude-default",
            {
                workspaceId: project.id,
                mutationId: "mut-import-no-model",
            },
        );

        const modeResponse = await client.getAgentMode(imported.agent.id);
        expect(modeResponse.mode).toEqual({
            providerId: "claude",
            modelId: "claude-sonnet-4-6",
            effort: "high",
            serviceTier: null,
            permissionMode: runtime.modules.config.configuration.values.defaults.permissionMode,
        });

        // Initial lastMode is stamped at creation time with zero preceding agent.updated events.
        const eventsPage = await client.getEvents({ after: cursorBefore, limit: 50 });
        const agentEvents = eventsPage.events.filter(
            (event) =>
                (event.type === "agent.created" && event.payload.agent.id === imported.agent.id) ||
                (event.type === "agent.updated" && event.payload.agentId === imported.agent.id),
        );
        expect(agentEvents[0]?.type).toBe("agent.created");
    }, 30_000);

    it("enforces enabled-only, same-providerId, and same-harnessId invariants when stamping imported initial lastMode", async () => {
        const home = await realpath(await mkdtemp(join(tmpdir(), "api-harnesses-import-strict-")));
        const workspaceDir = join(home, "workspace");
        await mkdir(workspaceDir, { recursive: true });

        const externalPort: ExternalSessionsPort = {
            async list(): Promise<ExternalSessionListResult> {
                return { sessions: [] };
            },
            async read(
                _ctx: Context,
                externalSessionId: string,
            ): Promise<ExternalSessionTranscript | undefined> {
                return {
                    summary: {
                        id: externalSessionId,
                        cwd: workspaceDir,
                        title: `Session ${externalSessionId}`,
                        updatedAt: 1_755_400_000_000,
                        createdAt: 1_755_399_000_000,
                        messageCount: 1,
                    },
                    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
                };
            },
        };
        const gymProvider = new ScriptedHarnessProvider();
        const claudePrimary = new ScriptedHarnessProvider(externalPort);
        const claudeSecondary = new ScriptedHarnessProvider(externalPort);
        const providers = new AgentProviders();
        providers.add("gym", gymProvider, "gym");
        providers.add("claude-primary", claudePrimary, "claude");
        providers.add("claude-secondary", claudeSecondary, "claude");

        let server: Server | undefined;
        let endpoint = "";
        const runtime = await startHappyAgentRuntime({
            happyHome: join(home, ".happy"),
            inference: {
                providers,
                models: [
                    {
                        id: "gym/model",
                        providerId: "gym",
                        name: "Gym Model",
                        defaultEffort: "medium",
                        effortLevels: ["low", "medium", "high"],
                    },
                    {
                        id: "claude-happy-loop",
                        providerId: "claude-primary",
                        name: "Claude Happy Loop",
                        defaultEffort: "medium",
                        effortLevels: ["low", "medium", "high"],
                    },
                    {
                        id: "claude-sonnet-primary",
                        providerId: "claude-primary",
                        name: "Claude Sonnet Primary",
                        defaultEffort: "medium",
                        effortLevels: ["low", "medium", "high"],
                    },
                    {
                        id: "claude-sonnet-secondary",
                        providerId: "claude-secondary",
                        name: "Claude Sonnet Secondary",
                        defaultEffort: "high",
                        effortLevels: ["low", "medium", "high"],
                    },
                ],
            },
            onPrepared: async (prepared) => {
                server = createServer((request, response) => {
                    void prepared.api.handleRequest(
                        prepared.context("api-harnesses-import-strict.http"),
                        request,
                        response,
                    );
                });
                await new Promise<void>((resolve, reject) => {
                    server!.once("error", reject);
                    server!.listen(0, "127.0.0.1", resolve);
                });
                const address = server.address();
                if (!address || typeof address === "string") {
                    throw new Error("Missing HTTP server address.");
                }
                endpoint = `http://127.0.0.1:${address.port}`;
            },
        });
        cleanups.push(async () => {
            server?.closeAllConnections();
            if (server !== undefined) {
                await new Promise<void>((resolve) => server!.close(() => resolve()));
                server = undefined;
            }
            await runtime.close();
            await rm(home, { recursive: true, force: true });
        });

        runtime.modules.config.setProviderEnabled("gym", true);
        runtime.modules.config.setProviderEnabled("claude-primary", true);
        runtime.modules.config.setProviderEnabled("claude-secondary", true);

        // `claude-happy-loop` on `claude-primary` runs on Happy's own loop ("happy"), whereas
        // `claude-sonnet-primary` and `claude-sonnet-secondary` both run on harness `"claude_code"`.
        vi.spyOn(runtime.modules.config, "harnessOf").mockImplementation((providerId, modelId) => {
            if (providerId === "claude-primary" && modelId === "claude-sonnet-primary") {
                return "claude_code";
            }
            if (providerId === "claude-secondary" && modelId === "claude-sonnet-secondary") {
                return "claude_code";
            }
            return "happy";
        });
        vi.spyOn(runtime.modules.config, "createForeignProviderForRoute").mockImplementation(
            (harnessId, providerId) => {
                if (harnessId !== "claude_code") return undefined;
                const resolvedProviderId = providerId ?? "claude-primary";
                if (
                    resolvedProviderId !== "claude-primary" &&
                    resolvedProviderId !== "claude-secondary"
                ) {
                    return undefined;
                }
                return {
                    provider:
                        resolvedProviderId === "claude-primary" ? claudePrimary : claudeSecondary,
                    route: {
                        harnessId: "claude_code",
                        harnessType: "claude-code",
                        providerId: resolvedProviderId,
                    } as never,
                };
            },
        );

        const client = new HappyAgentClient({ endpoint, token: runtime.api.token()! });
        const { project } = await client.registerProject({ path: workspaceDir });

        // 1. Two enabled providers serve the same harness: importing via `claude-secondary` MUST
        //    stamp `providerId: "claude-secondary"` (matching its primed ForeignSessionLedger),
        //    never `claude-primary`.
        const importedSecondary = await client.importExternalHarnessSession(
            "claude_code",
            "ext-secondary",
            { workspaceId: project.id, providerId: "claude-secondary" },
        );
        expect((await client.getAgentMode(importedSecondary.agent.id)).mode).toEqual({
            providerId: "claude-secondary",
            modelId: "claude-sonnet-secondary",
            effort: "high",
            serviceTier: null,
            permissionMode: runtime.modules.config.configuration.values.defaults.permissionMode,
        });

        // 2. Explicit `body.model` naming a "happy" harness model on the SAME `providerId` MUST
        //    NOT stamp the Happy-loop model onto the foreign-harness imported agent!
        const importedWrongHarnessModel = await client.importExternalHarnessSession(
            "claude_code",
            "ext-wrong-harness",
            {
                workspaceId: project.id,
                providerId: "claude-primary",
                model: "claude-happy-loop",
            },
        );
        expect((await client.getAgentMode(importedWrongHarnessModel.agent.id)).mode).toBeNull();

        // 3. When `prepared.providerId` is disabled (present ONLY in `offeredModels`, NOT `models`),
        //    lastMode MUST stay null — neither falling back to `offeredModels` nor picking enabled
        //    sibling provider `claude-primary` on the same harness!
        runtime.modules.config.setProviderEnabled("claude-secondary", false);
        expect(runtime.modules.config.models.some((m) => m.providerId === "claude-secondary")).toBe(
            false,
        );
        expect(
            runtime.modules.config.offeredModels.some((m) => m.providerId === "claude-secondary"),
        ).toBe(true);
        const importedDisabledProvider = await client.importExternalHarnessSession(
            "claude_code",
            "ext-disabled-provider",
            { workspaceId: project.id, providerId: "claude-secondary" },
        );
        expect((await client.getAgentMode(importedDisabledProvider.agent.id)).mode).toBeNull();
    }, 30_000);

    it("rejects remote runner workspaces and non-ready workspaces on external session import without orphan leaks", async () => {
        const fixture = await createRuntimeFixture();
        const targetDir = join(fixture.home, "non-ready-workspace");
        await mkdir(targetDir, { recursive: true });
        const { project } = await fixture.client.registerProject({ path: fixture.workspaceDir });

        const externalPort: ExternalSessionsPort = {
            async list(): Promise<ExternalSessionListResult> {
                return { sessions: [] };
            },
            async read(): Promise<ExternalSessionTranscript> {
                return {
                    summary: {
                        id: "ext-local-1",
                        cwd: targetDir,
                        title: "Local Session",
                        updatedAt: 1_755_400_000_000,
                        createdAt: 1_755_399_000_000,
                        messageCount: 1,
                    },
                    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
                };
            },
        };
        const foreignProvider = new ScriptedHarnessProvider(externalPort);
        vi.spyOn(
            fixture.runtime.modules.config,
            "createForeignProviderForRoute",
        ).mockImplementation((harnessId) =>
            harnessId === "claude"
                ? {
                      provider: foreignProvider,
                      route: {
                          harnessId: "claude",
                          harnessType: "claude-code",
                          providerId: "claude",
                      } as never,
                  }
                : undefined,
        );

        const agentsBefore = await countStoredAgents(fixture);

        // 1. Remote runner workspace -> 409 conflict ("External session import requires a local workspace.").
        const locationSpy = vi
            .spyOn(fixture.runtime.modules.projects, "location")
            .mockReturnValue({ path: fixture.workspaceDir, runnerId: "runner-remote-1" });
        await expect(
            fixture.client.importExternalHarnessSession("claude", "ext-local-1", {
                workspaceId: project.id,
            }),
        ).rejects.toMatchObject({
            status: 409,
            code: "conflict",
            message: "External session import requires a local workspace.",
        });
        locationSpy.mockRestore();
        expect(await countStoredAgents(fixture)).toBe(agentsBefore);

        // 2. Non-ready workspace matched by canonicalCwd -> 409 not_initialized (never falls
        //    through to projects.register and leaks zero orphaned agents!).
        expect(fixture.runtime.modules.config.configuration.values.features.workspaces).toBe(true);
        const fakeWorkspace = {
            id: "wsinit1234567890abcdef",
            projectRef: project.id,
            path: targetDir,
            status: "initializing" as const,
        };
        const getByPathSpy = vi
            .spyOn(fixture.runtime.modules.workspaces, "getByPath")
            .mockResolvedValue(fakeWorkspace as never);
        const getWsSpy = vi
            .spyOn(fixture.runtime.modules.workspaces, "get")
            .mockResolvedValue(fakeWorkspace as never);
        const registerSpy = vi.spyOn(fixture.runtime.modules.projects, "register");
        try {
            await expect(
                fixture.client.importExternalHarnessSession("claude", "ext-local-1", {}),
            ).rejects.toMatchObject({ status: 409, code: "not_initialized" });
            expect(registerSpy).not.toHaveBeenCalled();
            expect(await countStoredAgents(fixture)).toBe(agentsBefore);
        } finally {
            getByPathSpy.mockRestore();
            getWsSpy.mockRestore();
            registerSpy.mockRestore();
        }

        // 3. Remote default runner configured -> POST /import without workspaceId returns 409
        //    BEFORE calling projects.register() (never registering a remote project).
        const defaultRunnerSpy = vi
            .spyOn(fixture.runtime.modules.runners, "defaultRunnerId", "get")
            .mockReturnValue("runner-default-remote");
        const registerSpy2 = vi.spyOn(fixture.runtime.modules.projects, "register");
        try {
            await expect(
                fixture.client.importExternalHarnessSession("claude", "ext-local-1", {}),
            ).rejects.toMatchObject({
                status: 409,
                code: "conflict",
                message: "External session import requires a local workspace.",
            });
            expect(registerSpy2).not.toHaveBeenCalled();
            expect(await countStoredAgents(fixture)).toBe(agentsBefore);
        } finally {
            defaultRunnerSpy.mockRestore();
            registerSpy2.mockRestore();
        }
    }, 30_000);

    it("rejects subtask and archived-workspace forks, strips stale parent metadata, and serializes checkpoint SSE ordering", async () => {
        const fixture = await createRuntimeFixture();
        const filePath = join(fixture.workspaceDir, "order.txt");
        await writeFile(filePath, "base\n", "utf8");
        const { project } = await fixture.client.registerProject({ path: fixture.workspaceDir });
        const { agent } = await fixture.client.createAgent({
            workspaceId: project.id,
            title: "Parent Chat",
        });

        const dbCtx = withAgentDatabase(fixture.runtime.ctx, fixture.runtime.database);

        // 1. Subtask / child agent cannot be forked (409 conflict) and reports fork: false /
        //    canFork: false consistently across GET /capabilities, GET /checkpoints, and SSE.
        const cursorBeforeChild = fixture.runtime.api.cursor();
        const childAgent = await fixture.runtime.system.create(
            dbCtx,
            {
                modules: { compute: { cwd: fixture.workspaceDir } },
                metadata: {
                    title: "Child Subtask",
                    subtask: true,
                    version: 1,
                    updatedAt: Date.now(),
                },
            },
            { parent: agent.id },
        );
        fixture.provider.pushTurn({ matchText: "child turn 0", replyText: "child reply 0" });
        await childAgent.send(
            dbCtx,
            { role: "user", content: [{ type: "text", text: "child turn 0" }] },
            { provider: DEFAULT_MODE.providerId, model: DEFAULT_MODE.modelId },
        );
        await childAgent.waitForIdle();
        const childCpEvent = await waitFor(async () => {
            const page = await fixture.client.getEvents({ after: cursorBeforeChild, limit: 100 });
            return page.events.find(
                (event) =>
                    event.type === "agent.checkpoints.updated" &&
                    event.payload.agentId === childAgent.id,
            );
        });
        expect(childCpEvent.type).toBe("agent.checkpoints.updated");
        if (childCpEvent.type === "agent.checkpoints.updated") {
            expect(childCpEvent.payload.capabilities.fork).toBe(false);
            expect(childCpEvent.payload.checkpoints).toHaveLength(1);
            expect(childCpEvent.payload.checkpoints[0]!.canFork).toBe(false);
        }
        expect((await fixture.client.getAgentCapabilities(childAgent.id)).capabilities.fork).toBe(
            false,
        );
        const childCheckpoints = await fixture.client.getAgentCheckpoints(childAgent.id);
        expect(childCheckpoints.checkpoints).toHaveLength(1);
        expect(childCheckpoints.checkpoints[0]!.canFork).toBe(false);
        await expect(fixture.client.forkAgent(childAgent.id)).rejects.toMatchObject({
            status: 409,
            code: "conflict",
        });

        // 2. Populate stale per-agent transient metadata + safe durable metadata on parent,
        //    then fork and verify transient metadata is stripped while safe metadata survives.
        await fixture.runtime.system.updateMetadata(dbCtx, agent.id, {
            draft: { text: "unsent draft", attachments: [] },
            draftUpdatedAt: 1_755_000_000_000,
            unread: { count: 3, since: 1_755_000_000_000 },
            orderKey: "a0",
            subagents: { total: 1, running: 0 },
            subtask: true,
            subtaskOrderKey: "z9",
            subtaskWorkspaceId: project.id,
            subtasksOrderedAt: 1_755_000_000_000,
            lastPersonMessageAt: 1_755_000_000_000,
            lastMode: DEFAULT_MODE,
            importedHarnessId: "claude",
            version: 99,
        });
        const cursorBeforeFork = fixture.runtime.api.cursor();
        const forked = await fixture.client.forkAgent(agent.id, {
            title: "Clean Fork",
            mutationId: "mut-clean-fork",
        });
        const forkedConfig = await fixture.runtime.system.config(dbCtx, forked.agent.id);
        expect(forkedConfig?.provenance?.createdAt).toBeGreaterThan(0);
        expect(forkedConfig?.metadata).toMatchObject({
            title: "Clean Fork",
            lastMode: DEFAULT_MODE,
            importedHarnessId: "claude",
            forkedFromAgentId: agent.id,
            version: 1,
        });
        for (const forbiddenKey of [
            "draft",
            "draftUpdatedAt",
            "unread",
            "orderKey",
            "subagents",
            "subtask",
            "subtaskOrderKey",
            "subtaskWorkspaceId",
            "subtasksOrderedAt",
            "archivedAt",
            "lastPersonMessageAt",
        ]) {
            expect(forkedConfig?.metadata).not.toHaveProperty(forbiddenKey);
        }
        // Exactly one agent.created event for the replay-only forked agent, carrying mutationId.
        const forkEvents = await fixture.client.getEvents({ after: cursorBeforeFork, limit: 50 });
        const forkCreatedEvents = forkEvents.events.filter(
            (event) => event.type === "agent.created" && event.payload.agent.id === forked.agent.id,
        );
        expect(forkCreatedEvents).toHaveLength(1);
        expect(forkCreatedEvents[0]!.type).toBe("agent.created");
        if (forkCreatedEvents[0]!.type === "agent.created") {
            expect(forkCreatedEvents[0]!.payload.mutationId).toBe("mut-clean-fork");
        }

        // 3. FIFO ordering of agent.checkpoints.updated across a delayed turn-end projection and
        //    an immediate POST /rewind: the rewind event MUST land strictly after the turn-end event.
        fixture.provider.pushTurn({
            matchText: "fifo turn 0",
            replyText: "fifo reply 0",
            onRun: async () => {
                await writeFile(filePath, "fifo-0\n", "utf8");
            },
        });
        await fixture.client.sendMessage(agent.id, { text: "fifo turn 0", mode: DEFAULT_MODE });
        await waitFor(async () => {
            const cps = await fixture.client.getAgentCheckpoints(agent.id);
            const focused = await fixture.client.getAgent(agent.id);
            return cps.checkpoints.length === 1 && focused.agent.status === "idle";
        });
        const cp0 = (await fixture.client.getAgentCheckpoints(agent.id)).checkpoints[0]!;

        const cursorBeforeRace = fixture.runtime.api.cursor();
        let releaseFirstProjection!: () => void;
        const firstProjectionGate = new Promise<void>((resolve) => {
            releaseFirstProjection = resolve;
        });
        let armTurn1Delay = false;
        let blockedTurn1Projection = false;
        const unsubTurn1Hook = fixture.runtime.harnesses.onCheckpointsUpdated((id) => {
            if (id === agent.id) {
                armTurn1Delay = true;
            }
        });
        const origProjectForAgent = fixture.runtime.modules.projects.projectForAgent.bind(
            fixture.runtime.modules.projects,
        );
        const projectForAgentSpy = vi
            .spyOn(fixture.runtime.modules.projects, "projectForAgent")
            .mockImplementation(async (c, id) => {
                if (id === agent.id && armTurn1Delay && !blockedTurn1Projection) {
                    armTurn1Delay = false;
                    blockedTurn1Projection = true;
                    await firstProjectionGate;
                }
                return await origProjectForAgent(c, id);
            });

        fixture.provider.pushTurn({
            matchText: "fifo turn 1",
            replyText: "fifo reply 1",
            onRun: async () => {
                await writeFile(filePath, "fifo-1\n", "utf8");
            },
        });
        await fixture.client.sendMessage(agent.id, { text: "fifo turn 1", mode: DEFAULT_MODE });
        await waitFor(() => blockedTurn1Projection);
        unsubTurn1Hook();
        await waitFor(
            async () => (await fixture.client.getAgent(agent.id)).agent.status === "idle",
        );

        // Start POST /rewind while Turn 1's onCheckpointsUpdated projection is parked in
        // #queueAgentWork: rewind MUST wait behind Turn 1's queued work rather than jumping ahead.
        let rewindSettled = false;
        const rewindPromise = fixture.client
            .rewindAgent(agent.id, {
                checkpointId: cp0.id,
                scope: "both",
                dryRun: false,
                mutationId: "mut-fifo-rewind",
            })
            .then((res) => {
                rewindSettled = true;
                return res;
            });
        await new Promise((resolve) => setTimeout(resolve, 80));
        expect(rewindSettled).toBe(false);
        releaseFirstProjection();
        const rewindRes = await rewindPromise;
        projectForAgentSpy.mockRestore();
        expect(rewindRes.activeTurnIndex).toBe(0);

        const raceEvents = (
            await fixture.client.getEvents({ after: cursorBeforeRace, limit: 100 })
        ).events.filter(
            (event) =>
                event.type === "agent.checkpoints.updated" && event.payload.agentId === agent.id,
        );
        expect(raceEvents.length).toBeGreaterThanOrEqual(2);
        const lastCheckpointEvent = raceEvents.at(-1)!;
        expect(lastCheckpointEvent.type).toBe("agent.checkpoints.updated");
        if (lastCheckpointEvent.type === "agent.checkpoints.updated") {
            expect(lastCheckpointEvent.payload.mutationId).toBe("mut-fifo-rewind");
            expect(lastCheckpointEvent.payload.activeTurnIndex).toBe(0);
            expect(lastCheckpointEvent.payload.activeCheckpointId).toBe(cp0.id);
            expect(lastCheckpointEvent.payload.canRedo).toBe(true);
        }

        // Archived agents report capabilities.fork: false and checkpoints[].canFork: false.
        fixture.provider.pushTurn({ matchText: "forked turn 0", replyText: "forked reply 0" });
        await fixture.client.sendMessage(forked.agent.id, {
            text: "forked turn 0",
            mode: DEFAULT_MODE,
        });
        await waitFor(async () => {
            const cps = await fixture.client.getAgentCheckpoints(forked.agent.id);
            const focused = await fixture.client.getAgent(forked.agent.id);
            return cps.checkpoints.length === 1 && focused.agent.status === "idle";
        });
        expect((await fixture.client.getAgentCapabilities(forked.agent.id)).capabilities.fork).toBe(
            true,
        );
        expect(
            (await fixture.client.getAgentCheckpoints(forked.agent.id)).checkpoints[0]!.canFork,
        ).toBe(true);
        await fixture.client.archiveAgent(forked.agent.id);
        expect((await fixture.client.getAgentCapabilities(forked.agent.id)).capabilities.fork).toBe(
            false,
        );
        expect(
            (await fixture.client.getAgentCheckpoints(forked.agent.id)).checkpoints[0]!.canFork,
        ).toBe(false);

        // 4. Forking an agent whose owning project is archived fails with 409 conflict, reports
        //    fork: false / canFork: false, and leaks zero orphaned agents.
        const { project: currentProject } = await fixture.client.getProject(project.id);
        await fixture.client.archiveProject(project.id, {
            ifMatch: currentProject.version,
        });
        expect((await fixture.client.getAgentCapabilities(agent.id)).capabilities.fork).toBe(false);
        const archivedProjectCheckpoints = await fixture.client.getAgentCheckpoints(agent.id);
        expect(archivedProjectCheckpoints.checkpoints.length).toBeGreaterThan(0);
        expect(archivedProjectCheckpoints.checkpoints.every((cp) => !cp.canFork)).toBe(true);
        const agentsBeforeArchivedFork = await countStoredAgents(fixture);
        await expect(fixture.client.forkAgent(agent.id)).rejects.toMatchObject({
            status: 409,
            code: "conflict",
        });
        expect(await countStoredAgents(fixture)).toBe(agentsBeforeArchivedFork);
    }, 30_000);

    it("never suppresses concurrent turn checkpoint events during racing POST /rewind and emits redo partial-failure branchState updates before 409", async () => {
        const fixture = await createRuntimeFixture();
        const filePath = join(fixture.workspaceDir, "race.txt");
        await writeFile(filePath, "v0\n", "utf8");
        const { project } = await fixture.client.registerProject({ path: fixture.workspaceDir });
        const { agent } = await fixture.client.createAgent({
            workspaceId: project.id,
            title: "Concurrency Race Test",
        });

        // Build Turn 0 and Turn 1 so we have cp0 and cp1.
        fixture.provider.pushTurn({
            matchText: "turn 0",
            replyText: "reply 0",
            onRun: async () => {
                await writeFile(filePath, "v1\n", "utf8");
            },
        });
        await fixture.client.sendMessage(agent.id, { text: "turn 0", mode: DEFAULT_MODE });
        await waitFor(async () => {
            const cps = await fixture.client.getAgentCheckpoints(agent.id);
            const focused = await fixture.client.getAgent(agent.id);
            return cps.checkpoints.length === 1 && focused.agent.status === "idle";
        });

        fixture.provider.pushTurn({
            matchText: "turn 1",
            replyText: "reply 1",
            onRun: async () => {
                await writeFile(filePath, "v2\n", "utf8");
            },
        });
        await fixture.client.sendMessage(agent.id, { text: "turn 1", mode: DEFAULT_MODE });
        await waitFor(async () => {
            const cps = await fixture.client.getAgentCheckpoints(agent.id);
            const focused = await fixture.client.getAgent(agent.id);
            return cps.checkpoints.length === 2 && focused.agent.status === "idle";
        });
        const cp0 = (await fixture.client.getAgentCheckpoints(agent.id)).checkpoints[0]!;

        // (a) Turn 2 commits while a racing/failing POST /rewind is in flight inside harnesses.rewind:
        //     Turn 2's `source: "turn"` agent.checkpoints.updated event MUST still be emitted!
        const cursorBeforeRace = fixture.runtime.api.cursor();
        let enteredRestore!: () => void;
        const restoreEntered = new Promise<void>((resolve) => {
            enteredRestore = resolve;
        });
        let releaseRestore!: () => void;
        const restoreGate = new Promise<void>((resolve) => {
            releaseRestore = resolve;
        });
        const restoreSpy = vi
            .spyOn(WorkspaceCheckpointStore.prototype, "restore")
            .mockImplementationOnce(async () => {
                enteredRestore();
                await restoreGate;
                throw new Error("simulated racing rewind restore failure");
            });

        const racingRewindPromise = fixture.client
            .rewindAgent(agent.id, {
                checkpointId: cp0.id,
                scope: "both",
                dryRun: false,
                mutationId: "mut-racing-rewind-fail",
            })
            .catch((error: unknown) => error);

        await restoreEntered;

        // While POST /rewind is paused inside #checkpointMutationCaptures.run(...), run Turn 2 to completion.
        fixture.provider.pushTurn({
            matchText: "turn 2 during rewind",
            replyText: "reply 2",
            onRun: async () => {
                await writeFile(filePath, "v3\n", "utf8");
            },
        });
        await fixture.client.sendMessage(agent.id, {
            text: "turn 2 during rewind",
            mode: DEFAULT_MODE,
        });
        await waitFor(async () => {
            const cps = await fixture.client.getAgentCheckpoints(agent.id);
            const focused = await fixture.client.getAgent(agent.id);
            return cps.checkpoints.length === 3 && focused.agent.status === "idle";
        });

        releaseRestore();
        const rewindErr = await racingRewindPromise;
        restoreSpy.mockRestore();
        expect(rewindErr).toMatchObject({ status: 409, code: "conflict" });

        // Turn 2's checkpoint update MUST have reached the event journal unsuppressed!
        const turn2Event = await waitFor(async () => {
            const page = await fixture.client.getEvents({ after: cursorBeforeRace, limit: 100 });
            return page.events.find(
                (event) =>
                    event.type === "agent.checkpoints.updated" &&
                    event.payload.agentId === agent.id &&
                    event.payload.activeTurnIndex === 2 &&
                    event.payload.checkpoints.length === 3,
            );
        });
        expect(turn2Event.type).toBe("agent.checkpoints.updated");

        // (b) Redo partial-failure branchState mutation emits agent.checkpoints.updated reflecting
        //     updated `canRedo: false` BEFORE returning 409!
        //     Do a files-only rewind so branchState has ONLY preRewindSnapshotTreeSha (no redoTargetCheckpointId).
        const filesRewind = await fixture.client.rewindAgent(agent.id, {
            checkpointId: cp0.id,
            scope: "files",
            dryRun: false,
            mutationId: "mut-files-only-rewind",
        });
        expect(filesRewind.canRedo).toBe(true);
        expect(await readFile(filePath, "utf8")).toBe("v1\n");

        const cursorBeforeRedoFail = fixture.runtime.api.cursor();
        // Let redo's initial file restore succeed, fail the DB commit transaction once to enter
        // rollbackRedoPartialFailure, and fail the compensating rollback restore so branchState
        // commits with preRewindSnapshotTreeSha cleared (`canRedo: false`) and fires `source: "redo"`.
        const origRestore = WorkspaceCheckpointStore.prototype.restore;
        let restoreCallCount = 0;
        const partialRestoreSpy = vi
            .spyOn(WorkspaceCheckpointStore.prototype, "restore")
            .mockImplementation(
                async function (
                    this: WorkspaceCheckpointStore,
                    workspaceId,
                    cwd,
                    treeSha,
                    options,
                ) {
                    restoreCallCount += 1;
                    if (restoreCallCount === 2) {
                        throw new Error("simulated compensating file rollback failure");
                    }
                    return await origRestore.call(this, workspaceId, cwd, treeSha, options);
                },
            );
        const origUpsertBranch = TurnCheckpointDatabase.prototype.upsertBranchState;
        let upsertBranchCalls = 0;
        const upsertBranchSpy = vi
            .spyOn(TurnCheckpointDatabase.prototype, "upsertBranchState")
            .mockImplementation(async function (this: TurnCheckpointDatabase, txCtx, record) {
                upsertBranchCalls += 1;
                if (upsertBranchCalls === 1) {
                    throw new Error("simulated redo commit failure");
                }
                return await origUpsertBranch.call(this, txCtx, record);
            });

        try {
            await expect(
                fixture.client.redoAgent(agent.id, { mutationId: "mut-redo-partial-fail" }),
            ).rejects.toMatchObject({ status: 409, code: "conflict" });
        } finally {
            partialRestoreSpy.mockRestore();
            upsertBranchSpy.mockRestore();
        }

        // Immediately upon receiving 409 (no wait needed!), the journal already holds the
        // updated agent.checkpoints.updated event with canRedo: false and our mutationId!
        const redoEvents = (
            await fixture.client.getEvents({ after: cursorBeforeRedoFail, limit: 100 })
        ).events.filter(
            (event) =>
                event.type === "agent.checkpoints.updated" && event.payload.agentId === agent.id,
        );
        expect(redoEvents).toHaveLength(1);
        const redoFailEvent = redoEvents[0]!;
        expect(redoFailEvent.type).toBe("agent.checkpoints.updated");
        if (redoFailEvent.type === "agent.checkpoints.updated") {
            expect(redoFailEvent.payload.canRedo).toBe(false);
            expect(redoFailEvent.payload.capabilities.redo).toBe(false);
            expect(redoFailEvent.payload.mutationId).toBe("mut-redo-partial-fail");
        }
        expect((await fixture.client.getAgentCheckpoints(agent.id)).canRedo).toBe(false);
    }, 30_000);

    it("returns 404 with zero ghost checkpoint events when agent is erased while rewind projection is queued", async () => {
        const fixture = await createRuntimeFixture();
        const filePath = join(fixture.workspaceDir, "erase.txt");
        await writeFile(filePath, "v0\n", "utf8");
        const { project } = await fixture.client.registerProject({ path: fixture.workspaceDir });
        const { agent } = await fixture.client.createAgent({
            workspaceId: project.id,
            title: "Erase Race Test",
        });

        fixture.provider.pushTurn({
            matchText: "erase turn 0",
            replyText: "erase reply 0",
            onRun: async () => {
                await writeFile(filePath, "v1\n", "utf8");
            },
        });
        await fixture.client.sendMessage(agent.id, { text: "erase turn 0", mode: DEFAULT_MODE });
        await waitFor(async () => {
            const cps = await fixture.client.getAgentCheckpoints(agent.id);
            const focused = await fixture.client.getAgent(agent.id);
            return cps.checkpoints.length === 1 && focused.agent.status === "idle";
        });
        const cp0 = (await fixture.client.getAgentCheckpoints(agent.id)).checkpoints[0]!;

        // Park Turn 1's onCheckpointsUpdated projection on #agentEventChains before ctx.inTx.
        let releaseGate!: () => void;
        const turn1ProjectionGate = new Promise<void>((resolve) => {
            releaseGate = resolve;
        });
        let armTurn1Delay = false;
        let blockedTurn1Projection = false;
        let rewindCommitted = false;
        const unsubHook = fixture.runtime.harnesses.onCheckpointsUpdated((id, source) => {
            if (id === agent.id && source === "turn") {
                armTurn1Delay = true;
            } else if (id === agent.id && source === "rewind") {
                rewindCommitted = true;
            }
        });
        const origProjectForAgent = fixture.runtime.modules.projects.projectForAgent.bind(
            fixture.runtime.modules.projects,
        );
        const projectForAgentSpy = vi
            .spyOn(fixture.runtime.modules.projects, "projectForAgent")
            .mockImplementation(async (c, id) => {
                if (id === agent.id && armTurn1Delay && !blockedTurn1Projection) {
                    armTurn1Delay = false;
                    blockedTurn1Projection = true;
                    await turn1ProjectionGate;
                }
                return await origProjectForAgent(c, id);
            });

        const cursorBeforeEraseRace = fixture.runtime.api.cursor();
        try {
            fixture.provider.pushTurn({
                matchText: "erase turn 1",
                replyText: "erase reply 1",
                onRun: async () => {
                    await writeFile(filePath, "v2\n", "utf8");
                },
            });
            await fixture.client.sendMessage(agent.id, {
                text: "erase turn 1",
                mode: DEFAULT_MODE,
            });
            await waitFor(() => blockedTurn1Projection);
            await waitFor(
                async () => (await fixture.client.getAgent(agent.id)).agent.status === "idle",
            );

            // Start POST /rewind: harnesses.rewind commits and queues capture.queued behind Turn 1.
            const rewindPromise = fixture.client
                .rewindAgent(agent.id, {
                    checkpointId: cp0.id,
                    scope: "both",
                    dryRun: false,
                    mutationId: "mut-rewind-erased",
                })
                .catch((error: unknown) => error);
            await waitFor(() => rewindCommitted);

            // Erase the agent BEFORE releasing the queue!
            const dbCtx = withAgentDatabase(fixture.runtime.ctx, fixture.runtime.database);
            await fixture.runtime.system.delete(dbCtx, agent.id, { erase: true });

            releaseGate();
            const rewindErr = await rewindPromise;
            expect(rewindErr).toMatchObject({ status: 404, code: "not_found" });

            // Wait for agent.removed to land in the journal and give any stray microtask a beat.
            await waitFor(async () => {
                const page = await fixture.client.getEvents({
                    after: cursorBeforeEraseRace,
                    limit: 100,
                });
                return page.events.some(
                    (event) => event.type === "agent.removed" && event.payload.agentId === agent.id,
                );
            });
            await new Promise((resolve) => setTimeout(resolve, 80));

            const finalEvents = (
                await fixture.client.getEvents({ after: cursorBeforeEraseRace, limit: 100 })
            ).events;
            const removedIndex = finalEvents.findIndex(
                (event) => event.type === "agent.removed" && event.payload.agentId === agent.id,
            );
            expect(removedIndex).toBeGreaterThanOrEqual(0);
            const ghostCheckpoints = finalEvents.filter(
                (event, index) =>
                    event.type === "agent.checkpoints.updated" &&
                    event.payload.agentId === agent.id &&
                    (event.payload.mutationId === "mut-rewind-erased" || index > removedIndex),
            );
            expect(ghostCheckpoints).toEqual([]);
        } finally {
            unsubHook();
            projectForAgentSpy.mockRestore();
            releaseGate();
        }
    }, 30_000);

    it("returns 503 without post-close queue work or unhandled rejections when ApiModule closes while rewind projection is queued", async () => {
        const fixture = await createRuntimeFixture();
        const filePath = join(fixture.workspaceDir, "close.txt");
        await writeFile(filePath, "v0\n", "utf8");
        const { project } = await fixture.client.registerProject({ path: fixture.workspaceDir });
        const { agent } = await fixture.client.createAgent({
            workspaceId: project.id,
            title: "Close Race Test",
        });

        fixture.provider.pushTurn({
            matchText: "close turn 0",
            replyText: "close reply 0",
            onRun: async () => {
                await writeFile(filePath, "v1\n", "utf8");
            },
        });
        await fixture.client.sendMessage(agent.id, { text: "close turn 0", mode: DEFAULT_MODE });
        await waitFor(async () => {
            const cps = await fixture.client.getAgentCheckpoints(agent.id);
            const focused = await fixture.client.getAgent(agent.id);
            return cps.checkpoints.length === 1 && focused.agent.status === "idle";
        });
        const cp0 = (await fixture.client.getAgentCheckpoints(agent.id)).checkpoints[0]!;

        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => {
            unhandled.push(reason);
        };
        process.on("unhandledRejection", onUnhandled);

        let releaseGate!: () => void;
        const turn1ProjectionGate = new Promise<void>((resolve) => {
            releaseGate = resolve;
        });
        let armTurn1Delay = false;
        let blockedTurn1Projection = false;
        let rewindCommitted = false;
        const unsubHook = fixture.runtime.harnesses.onCheckpointsUpdated((id, source) => {
            if (id === agent.id && source === "turn") {
                armTurn1Delay = true;
            } else if (id === agent.id && source === "rewind") {
                rewindCommitted = true;
            }
        });
        const origProjectForAgent = fixture.runtime.modules.projects.projectForAgent.bind(
            fixture.runtime.modules.projects,
        );
        const projectForAgentSpy = vi
            .spyOn(fixture.runtime.modules.projects, "projectForAgent")
            .mockImplementation(async (c, id) => {
                if (id === agent.id && armTurn1Delay && !blockedTurn1Projection) {
                    armTurn1Delay = false;
                    blockedTurn1Projection = true;
                    await turn1ProjectionGate;
                }
                return await origProjectForAgent(c, id);
            });

        try {
            fixture.provider.pushTurn({
                matchText: "close turn 1",
                replyText: "close reply 1",
                onRun: async () => {
                    await writeFile(filePath, "v2\n", "utf8");
                },
            });
            await fixture.client.sendMessage(agent.id, {
                text: "close turn 1",
                mode: DEFAULT_MODE,
            });
            await waitFor(() => blockedTurn1Projection);
            await waitFor(
                async () => (await fixture.client.getAgent(agent.id)).agent.status === "idle",
            );

            const rewindPromise = fixture.client
                .rewindAgent(agent.id, {
                    checkpointId: cp0.id,
                    scope: "both",
                    dryRun: false,
                    mutationId: "mut-rewind-closing",
                })
                .catch((error: unknown) => error);
            await waitFor(() => rewindCommitted);

            // Close ApiModule while capture.queued is still waiting behind Turn 1's parked work.
            const closePromise = fixture.runtime.api.close();
            releaseGate();

            const [rewindErr] = await Promise.all([rewindPromise, closePromise]);
            expect(rewindErr).toMatchObject({ status: 503, code: "draining" });

            await new Promise((resolve) => setTimeout(resolve, 60));
            expect(unhandled).toEqual([]);
        } finally {
            process.off("unhandledRejection", onUnhandled);
            unsubHook();
            projectForAgentSpy.mockRestore();
            releaseGate();
        }
    }, 30_000);

    it("refuses external harness session routes in team mode with 501 while allowing team agent capabilities", async () => {
        const directory = await mkdtemp(join(tmpdir(), "api-harnesses-team-"));
        const dbOwner = await openAgentSQLiteDatabase(join(directory, "team.sqlite"));
        const ctx = withAgentDatabase(
            createRootContext().named("api-harnesses-team-test"),
            dbOwner.database,
        );
        const subscribe = () => () => undefined;
        const passive = new Proxy({}, { get: () => subscribe }) as never;
        const version = "01991f3a-5c1e-7000-8000-2f9a1b3c4d5e";
        const capabilities = {
            steering: "interrupt" as const,
            compaction: "none" as const,
            rewind: {
                conversation: true,
                files: false,
                fileCoverage: "none" as const,
                dryRun: true,
            },
            fork: true,
            redo: false,
            nativeCommands: false,
            externalSessions: true,
        };
        let checkpointsUpdatedListener:
            | ((agentId: string, source: "turn" | "rewind" | "redo") => void)
            | undefined;
        const harnesses = {
            onCheckpointsUpdated: (
                listener: (agentId: string, source: "turn" | "rewind" | "redo") => void,
            ) => {
                checkpointsUpdatedListener = listener;
                return () => {
                    checkpointsUpdatedListener = undefined;
                };
            },
            onPlanUpdated: subscribe,
            onDiffUpdated: subscribe,
            capabilities: vi.fn(async () => capabilities),
            checkpointSummaries: vi.fn(async () => []),
            branchState: vi.fn(async () => undefined),
            latestPlan: vi.fn(() => undefined),
            latestDiff: vi.fn(() => undefined),
            listHarnesses: vi.fn(() => [
                {
                    id: "claude_code",
                    name: "Claude Code",
                    type: "claude-code" as const,
                    providerId: "claude",
                    externalSessions: true,
                },
            ]),
            listExternalSessions: vi.fn(),
            importExternalSession: vi.fn(),
        };
        const team = {
            enabled: true,
            onProfileUpdated: subscribe,
            onDraftUpdated: subscribe,
            authenticationMethods: () => [],
            authenticate: async (context: Context, authorization: string) => {
                if (authorization !== "Bearer member") throw new TeamAuthenticationError();
                return withTeamUser(context, {
                    id: "memberone",
                    authentication: "workos",
                    subject: "user_fixture",
                    firstName: "Member",
                    lastName: null,
                    email: "member@example.com",
                    isOwner: false,
                    photo: null,
                    createdAt: 0,
                    updatedAt: 0,
                    version,
                });
            },
        };
        const bots = {
            onEvent: subscribe,
            forAgent: async () => undefined,
            forWorkspace: async () => undefined,
        };
        const projects = {
            onEvent: subscribe,
            projectForAgent: async () => ({ id: "proj1" }),
            get: async (_c: Context, id: string) =>
                id === "proj1" ? { id: "proj1", status: "active" } : undefined,
            location: () => ({ path: directory }),
        };
        const workspaces = { onEvent: subscribe, workspaceForAgent: async () => undefined };
        const modules: unknown[] = [
            passive, // 0 abort
            {
                // 1 config
                onDefaultModelChanged: subscribe,
                onMcpConfigurationStatusChanged: subscribe,
                onForeignAgentModelsChanged: subscribe,
                onProviderServiceTiersChanged: subscribe,
                configuration: {
                    paths: { tokenPath: join(directory, "token") },
                    values: { features: { workspaces: false } },
                },
            },
            { subscribe }, // 2 events
            passive, // 3 cloud
            passive, // 4 compactions
            bots, // 5 bots
            projects, // 6 projects
            workspaces, // 7 workspaces
            passive, // 8 terminals
            passive, // 9 files
            passive, // 10 git
            { onPending: subscribe, onAppend: subscribe, onToolSpawn: subscribe }, // 11 history
            passive, // 12 permissions
            passive, // 13 userInput
            passive, // 14 usage
            passive, // 15 providerUsage
            passive, // 16 providerScan
            passive, // 17 happy
            passive, // 18 profile
            passive, // 19 compute
            passive, // 20 slashCommands
            passive, // 21 secrets
            team, // 22 team
            passive, // 23 connections
            passive, // 24 node
        ];
        // Optional modules 25..50 stay undefined; index 51 is harnesses.
        while (modules.length < 51) modules.push(undefined);
        modules.push(harnesses);

        const api = new (ApiModule as unknown as new (...args: unknown[]) => ApiModule)(...modules);
        try {
            await api.beforeStart(ctx, {
                config: async (_c: Context, id: string) =>
                    id === "agentone" ? { metadata: {} } : undefined,
                parentOf: async () => null,
            } as never);
            await api.markReady();

            const call = async (
                method: string,
                path: string,
                authorization: string,
                rawBody?: string,
            ) => {
                const socket = new Socket();
                try {
                    const request = new IncomingMessage(socket);
                    request.method = method;
                    request.url = path;
                    request.headers = { authorization, "content-type": "application/json" };
                    if (rawBody !== undefined) request.push(rawBody);
                    request.push(null);
                    const response = new ServerResponse(request);
                    const end = vi.spyOn(response, "end").mockImplementation(() => response);
                    await api.handleRequest(ctx, request, response);
                    return { status: response.statusCode, body: String(end.mock.calls[0]?.[0]) };
                } finally {
                    socket.destroy();
                }
            };

            const health = await call("GET", "/v0/health", "Bearer member");
            expect(health.status).toBe(200);
            expect(JSON.parse(health.body).capabilities.harnesses).toBe(true);

            // GET /v0/harnesses stays readable in team mode but forces externalSessions: false.
            const harnessesRes = await call("GET", "/v0/harnesses", "Bearer member");
            expect(harnessesRes.status).toBe(200);
            expect(JSON.parse(harnessesRes.body)).toEqual({
                harnesses: [
                    {
                        id: "claude_code",
                        name: "Claude Code",
                        type: "claude-code",
                        providerId: "claude",
                        externalSessions: false,
                    },
                ],
            });
            const unauthHarnesses = await call("GET", "/v0/harnesses", "Bearer stranger");
            expect(unauthHarnesses.status).toBe(401);

            // External sessions return 501 BEFORE parsing query or malformed JSON body.
            const listRefused = await call(
                "GET",
                "/v0/harnesses/claude/external-sessions?limit=invalid",
                "Bearer member",
            );
            expect(listRefused.status).toBe(501);
            expect(JSON.parse(listRefused.body)).toMatchObject({ code: "unsupported" });

            const importRefused = await call(
                "POST",
                "/v0/harnesses/claude/external-sessions/sess-1/import",
                "Bearer member",
                "{not-valid-json",
            );
            expect(importRefused.status).toBe(501);
            expect(JSON.parse(importRefused.body)).toMatchObject({ code: "unsupported" });
            expect(harnesses.listExternalSessions).not.toHaveBeenCalled();
            expect(harnesses.importExternalSession).not.toHaveBeenCalled();

            // Agent capabilities & checkpoints still work for authenticated team members, and
            // capabilities.externalSessions MUST be masked to false in team mode on both
            // GET /v0/agents/:id/capabilities and agent.checkpoints.updated events.
            const capsRes = await call("GET", "/v0/agents/agentone/capabilities", "Bearer member");
            expect(capsRes.status).toBe(200);
            expect(JSON.parse(capsRes.body)).toEqual({
                capabilities: { ...capabilities, externalSessions: false },
                plan: null,
                diff: null,
            });

            const cursorBeforeCpEvent = api.cursor();
            expect(checkpointsUpdatedListener).toBeDefined();
            checkpointsUpdatedListener!("agentone", "turn");
            const cpEvent = await waitFor(async () => {
                const evRes = await call(
                    "GET",
                    `/v0/events?after=${encodeURIComponent(cursorBeforeCpEvent)}&limit=20`,
                    "Bearer member",
                );
                expect(evRes.status).toBe(200);
                const parsed = JSON.parse(evRes.body) as {
                    readonly events: readonly HappyAgentEvent[];
                };
                return parsed.events.find(
                    (event) =>
                        event.type === "agent.checkpoints.updated" &&
                        event.payload.agentId === "agentone",
                );
            });
            expect(cpEvent.type).toBe("agent.checkpoints.updated");
            if (cpEvent.type === "agent.checkpoints.updated") {
                expect(cpEvent.payload.capabilities.externalSessions).toBe(false);
            }

            const cpRes = await call("GET", "/v0/agents/agentone/checkpoints", "Bearer member");
            expect(cpRes.status).toBe(200);
            expect(JSON.parse(cpRes.body)).toEqual({
                checkpoints: [],
                activeTurnIndex: -1,
                activeCheckpointId: null,
                canRedo: false,
            });

            // Unauthenticated callers are rejected with 401.
            const unauth = await call("GET", "/v0/agents/agentone/capabilities", "Bearer stranger");
            expect(unauth.status).toBe(401);
        } finally {
            await api.close();
            await dbOwner.close();
            await rm(directory, { recursive: true, force: true });
        }
    });

    it("suppresses capabilities.harnesses and answers 404 when ApiModule has no HarnessesModule", async () => {
        const directory = await mkdtemp(join(tmpdir(), "api-no-harnesses-"));
        const ctx = createRootContext().named("api-no-harnesses-test");
        const subscribe = () => () => undefined;
        const passive = new Proxy({}, { get: () => subscribe }) as never;
        const modules: unknown[] = [
            passive,
            {
                onDefaultModelChanged: subscribe,
                onMcpConfigurationStatusChanged: subscribe,
                onForeignAgentModelsChanged: subscribe,
                onProviderServiceTiersChanged: subscribe,
                configuration: {
                    paths: { tokenPath: join(directory, "token") },
                    values: { features: { workspaces: false } },
                },
            },
            { subscribe },
            ...Array.from({ length: 8 }, () => passive),
            { onPending: subscribe, onAppend: subscribe, onToolSpawn: subscribe },
            ...Array.from({ length: 10 }, () => passive),
            { enabled: false, onProfileUpdated: subscribe, onDraftUpdated: subscribe },
            passive,
            passive,
        ];
        const api = new (ApiModule as unknown as new (...args: unknown[]) => ApiModule)(...modules);
        try {
            await api.beforeStart(ctx, {} as never);
            await api.markReady();
            const token = api.token()!;
            const call = async (method: string, path: string) => {
                const socket = new Socket();
                try {
                    const request = new IncomingMessage(socket);
                    request.method = method;
                    request.url = path;
                    request.headers = { authorization: `Bearer ${token}` };
                    request.push(null);
                    const response = new ServerResponse(request);
                    const end = vi.spyOn(response, "end").mockImplementation(() => response);
                    await api.handleRequest(ctx, request, response);
                    return { status: response.statusCode, body: String(end.mock.calls[0]?.[0]) };
                } finally {
                    socket.destroy();
                }
            };
            const health = await call("GET", "/v0/health");
            expect(health.status).toBe(200);
            expect(JSON.parse(health.body).capabilities).not.toHaveProperty("harnesses");

            expect((await call("GET", "/v0/agents/agentone/capabilities")).status).toBe(404);
            expect((await call("GET", "/v0/harnesses")).status).toBe(404);
            expect((await call("GET", "/v0/harnesses/claude/external-sessions")).status).toBe(404);
        } finally {
            await api.close();
            await rm(directory, { recursive: true, force: true });
        }
    });

    it("fires HarnessesModule live hooks on committed turns, rewind, redo, and cleans up on close", async () => {
        const fixture = await createRuntimeFixture();
        const filePath = join(fixture.workspaceDir, "hook.txt");
        await writeFile(filePath, "v0\n", "utf8");
        const { project } = await fixture.client.registerProject({ path: fixture.workspaceDir });
        const { agent } = await fixture.client.createAgent({ workspaceId: project.id });

        const checkpointCalls: Array<readonly [string, string]> = [];
        const planCalls: HarnessPlanUpdate[] = [];
        const diffCalls: HarnessTurnDiffUpdate[] = [];

        // A throwing listener must never break sibling listeners.
        const unsubBad = fixture.runtime.harnesses.onCheckpointsUpdated(() => {
            throw new Error("boom");
        });
        const unsubCp = fixture.runtime.harnesses.onCheckpointsUpdated((id, source) => {
            checkpointCalls.push([id, source]);
        });
        const unsubPlan = fixture.runtime.harnesses.onPlanUpdated((_id, plan) => {
            planCalls.push(plan);
        });
        const unsubDiff = fixture.runtime.harnesses.onDiffUpdated((_id, diff) => {
            diffCalls.push(diff);
        });

        fixture.emitPlan(agent.id, "claude", {
            entries: [{ content: "Plan item", status: "pending" }],
        });
        fixture.emitDiff(agent.id, "claude", { diff: "+line\n" });
        expect(planCalls).toHaveLength(1);
        expect(diffCalls).toHaveLength(1);

        fixture.provider.pushTurn({
            matchText: "edit",
            replyText: "done",
            onRun: async () => {
                await writeFile(filePath, "v1\n", "utf8");
            },
        });
        await fixture.client.sendMessage(agent.id, { text: "edit", mode: DEFAULT_MODE });
        await waitFor(() => checkpointCalls.length === 1);
        await waitFor(
            async () => (await fixture.client.getAgent(agent.id)).agent.status === "idle",
        );
        expect(checkpointCalls).toEqual([[agent.id, "turn"]]);

        const dbCtx = withAgentDatabase(fixture.runtime.ctx, fixture.runtime.database);
        // Dry-run must NOT fire onCheckpointsUpdated.
        await fixture.runtime.harnesses.rewind(dbCtx, agent.id, {
            targetTurnIndex: -1,
            scope: "both",
            dryRun: true,
        });
        expect(checkpointCalls).toHaveLength(1);

        // Real rewind fires onCheckpointsUpdated once with source: "rewind".
        const rewound = await fixture.runtime.harnesses.rewind(dbCtx, agent.id, {
            targetTurnIndex: -1,
            scope: "both",
            dryRun: false,
        });
        expect(rewound.ok).toBe(true);
        expect(checkpointCalls).toEqual([
            [agent.id, "turn"],
            [agent.id, "rewind"],
        ]);

        // Real redo fires onCheckpointsUpdated once with source: "redo".
        const redone = await fixture.runtime.harnesses.redo(dbCtx, agent.id);
        expect(redone.ok).toBe(true);
        expect(checkpointCalls).toEqual([
            [agent.id, "turn"],
            [agent.id, "rewind"],
            [agent.id, "redo"],
        ]);

        unsubBad();
        unsubCp();
        unsubPlan();
        unsubDiff();
    }, 30_000);
});
