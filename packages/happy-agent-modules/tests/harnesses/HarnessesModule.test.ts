import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createId } from "@paralleldrive/cuid2";
import {
    AgentBusyError,
    AgentProviders,
    AgentStorage,
    AgentSystemLocal,
    agentId,
    agentPermissionMode,
    openAgentSQLiteDatabase,
    withAgentDatabase,
    type AgentModel,
    type AgentModule,
} from "@slopus/happy-agent-base";
import {
    BaseProvider,
    BaseSession,
    ClaudeAgentProvider,
    ForeignSessionLedger,
    transcriptFingerprint,
    type ClaudeAgentSdkRuntime,
    type ClaudeAgentSession,
    type ExternalSessionListOptions,
    type ExternalSessionListResult,
    type ExternalSessionsPort,
    type ExternalSessionTranscript,
    type ForeignAgentType,
    type HarnessForkRequest,
    type HarnessForkResult,
    type HarnessPlanUpdate,
    type HarnessRewindRequest,
    type HarnessRewindResult,
    type HarnessSessionPorts,
    type HarnessSlashCommand,
    type HarnessTurnCheckpointInfo,
    type HarnessTurnDiffUpdate,
    type ProviderModality,
    type SessionCompaction,
    type SessionCompactionOptions,
    type SessionEvent,
    type SessionMessage,
    type SessionOptions,
    type SessionRunRequest,
    type SessionStream,
} from "@slopus/happy-providers";
import { createRootContext, withLifetime, withLogger, type Context } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AbortModule } from "../../sources/abort/index.js";
import { CompactionsModule } from "../../sources/compactions/index.js";
import { ComputeModule, createComputeModules } from "../../sources/compute/index.js";
import { ConfigModule, type LiveForeignSession } from "../../sources/config/index.js";
import { DurableFunctionsModule } from "../../sources/durableFunctions/index.js";
import { EventsModule } from "../../sources/events/index.js";
import { GitModule } from "../../sources/git/index.js";
import { sanitizeSessionMessagesForContext } from "../../sources/harnesses/HarnessesModule.js";
import {
    HarnessesModule,
    isHarnessAgentCapabilities,
    TurnCheckpointDatabase,
} from "../../sources/harnesses/index.js";
import { HistoryModule } from "../../sources/history/index.js";
import { USER_MESSAGE_ORIGIN_METADATA } from "../../sources/impl/messageOrigin.js";
import { ProjectsModule } from "../../sources/projects/index.js";
import { RunnersModule } from "../../sources/runners/index.js";
import {
    startHappyAgentRuntime,
    type HappyAgentRuntime,
} from "../../sources/runtime/startHappyAgentRuntime.js";
import { SecretsModule } from "../../sources/secrets/index.js";
import {
    SlashCommandsModule,
    type SlashCommandInvocation,
} from "../../sources/slashCommands/index.js";
import { UsageModule } from "../../sources/usage/index.js";
import { WorkspacesModule } from "../../sources/workspaces/index.js";
import { testConfigRootedAt } from "../support/configModule.js";

const DEFAULT_MODEL: AgentModel = {
    defaultEffort: "medium",
    effortLevels: ["low", "medium", "high"],
    id: "test/model",
    name: "Test Model",
    providerId: "test",
};

const SAMPLE_SLASH_INVOCATION: SlashCommandInvocation = {
    mode: {
        effort: "medium",
        modelId: DEFAULT_MODEL.id,
        permissionMode: "auto",
        providerId: DEFAULT_MODEL.providerId,
        serviceTier: null,
    },
};

interface FakeTurnBehavior {
    readonly replyText?: string;
    readonly events?: readonly SessionEvent[];
    readonly onRun?: (ctx: Context, request: SessionRunRequest) => Promise<void> | void;
    readonly gate?: Promise<void>;
    readonly onStarted?: () => void;
    readonly checkpoint?: HarnessTurnCheckpointInfo;
}

class FakeHarnessSession extends BaseSession {
    readonly requests: SessionRunRequest[] = [];
    readonly rewindCalls: HarnessRewindRequest[] = [];
    readonly forkCalls: Array<HarnessForkRequest | undefined> = [];
    readonly commandInvocations: Array<{ readonly name: string; readonly args?: string }> = [];
    destroyCount = 0;

    #ports: HarnessSessionPorts | undefined;
    #turns: FakeTurnBehavior[];
    #checkpoints: HarnessTurnCheckpointInfo[] = [];
    #commands: HarnessSlashCommand[] = [];
    readonly #commandListeners = new Set<(commands: readonly HarnessSlashCommand[]) => void>();

    constructor(
        id: string,
        turns: FakeTurnBehavior[],
        ports?: HarnessSessionPorts,
        initialCommands: readonly HarnessSlashCommand[] = [],
    ) {
        super(id);
        this.#turns = turns;
        this.#ports = ports;
        this.#commands = [...initialCommands];
    }

    override get ports(): HarnessSessionPorts | undefined {
        return this.#ports;
    }

    setPorts(ports: HarnessSessionPorts | undefined): void {
        this.#ports = ports;
    }

    pushTurn(turn: FakeTurnBehavior): void {
        this.#turns.push(turn);
    }

    setCheckpoints(checkpoints: readonly HarnessTurnCheckpointInfo[]): void {
        this.#checkpoints = [...checkpoints];
    }

    latestCheckpointInfo(): HarnessTurnCheckpointInfo | undefined {
        return this.#checkpoints.at(-1);
    }

    allCheckpointInfos(): readonly HarnessTurnCheckpointInfo[] {
        return [...this.#checkpoints];
    }

    listCommands(): readonly HarnessSlashCommand[] {
        return [...this.#commands];
    }

    subscribeCommands(listener: (commands: readonly HarnessSlashCommand[]) => void): () => void {
        this.#commandListeners.add(listener);
        return () => {
            this.#commandListeners.delete(listener);
        };
    }

    emitCommands(commands: readonly HarnessSlashCommand[]): void {
        this.#commands = [...commands];
        for (const listener of Array.from(this.#commandListeners)) {
            listener([...this.#commands]);
        }
    }

    override run(ctx: Context, request: SessionRunRequest): SessionStream {
        this.requests.push(request);
        const turn = this.#turns.shift() ?? { replyText: "ok" };
        const checkpoints = this.#checkpoints;
        return (async function* (): AsyncGenerator<SessionEvent> {
            turn.onStarted?.();
            if (turn.gate !== undefined) await turn.gate;
            if (turn.onRun !== undefined) await turn.onRun(ctx, request);
            if (turn.checkpoint !== undefined) {
                checkpoints.push(turn.checkpoint);
            }
            if (turn.events !== undefined) {
                for (const event of turn.events) {
                    yield event;
                }
                return;
            }
            const text = turn.replyText ?? "ok";
            yield { type: "text_start" };
            yield { type: "text_delta", delta: text };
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

    override destroy(): void {
        this.destroyCount += 1;
    }
}

class FakeHarnessProvider extends BaseProvider {
    static override readonly name = "fake-harness";
    static override readonly inputTypes: readonly ProviderModality[] = ["text"];
    static override readonly outputTypes: readonly ProviderModality[] = ["text"];

    readonly sessions = new Map<string, FakeHarnessSession>();
    readonly createdSessions: FakeHarnessSession[] = [];
    readonly #turns: FakeTurnBehavior[];
    readonly #externalSessions: ExternalSessionsPort | undefined;
    readonly #portsFactory:
        | ((session: FakeHarnessSession) => HarnessSessionPorts | undefined)
        | undefined;
    readonly #initialCommands: readonly HarnessSlashCommand[];

    constructor(
        turns: FakeTurnBehavior[] = [],
        options: {
            readonly externalSessions?: ExternalSessionsPort;
            readonly portsFactory?: (
                session: FakeHarnessSession,
            ) => HarnessSessionPorts | undefined;
            readonly initialCommands?: readonly HarnessSlashCommand[];
        } = {},
    ) {
        super();
        this.#turns = [...turns];
        this.#externalSessions = options.externalSessions;
        this.#portsFactory = options.portsFactory;
        this.#initialCommands = options.initialCommands ?? [];
    }

    override get externalSessions(): ExternalSessionsPort | undefined {
        return this.#externalSessions;
    }

    pushTurn(turn: FakeTurnBehavior): void {
        this.#turns.push(turn);
    }

    override async session(id: string, _options: SessionOptions): Promise<FakeHarnessSession> {
        const existing = this.sessions.get(id);
        if (existing !== undefined && existing.destroyCount === 0) return existing;
        const created = new FakeHarnessSession(id, this.#turns, undefined, this.#initialCommands);
        if (this.#portsFactory !== undefined) {
            created.setPorts(this.#portsFactory(created));
        }
        this.sessions.set(id, created);
        this.createdSessions.push(created);
        return created;
    }
}

interface TestHarnessEnv {
    readonly rootDir: string;
    readonly workspaceDir: string;
    readonly ctx: Context;
    readonly config: ConfigModule;
    readonly events: EventsModule;
    readonly history: HistoryModule;
    readonly workspaces: WorkspacesModule;
    readonly compactions: CompactionsModule;
    readonly harnesses: HarnessesModule;
    readonly slashCommands: SlashCommandsModule;
    readonly system: AgentSystemLocal;
    readonly provider: FakeHarnessProvider;
    setLiveSession(agentId: string, live: LiveForeignSession | undefined): void;
    emitPlan(agentId: string, harnessId: string, plan: HarnessPlanUpdate): void;
    emitDiff(agentId: string, harnessId: string, diff: HarnessTurnDiffUpdate): void;
    emitCommandsChanged(
        agentId: string,
        harnessId: string,
        commands: readonly HarnessSlashCommand[],
    ): void;
    close(): Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
    vi.restoreAllMocks();
    while (cleanups.length > 0) {
        const fn = cleanups.pop()!;
        await fn().catch(() => undefined);
    }
});

async function createTestHarnessEnv(
    options: {
        readonly existingRootDir?: string;
        readonly preserveRootDirOnClose?: boolean;
        readonly toml?: string;
        readonly environment?: Readonly<NodeJS.ProcessEnv>;
        readonly turns?: FakeTurnBehavior[];
        readonly providerExternalSessions?: ExternalSessionsPort;
        readonly portsFactory?: (session: FakeHarnessSession) => HarnessSessionPorts | undefined;
        readonly initialCommands?: readonly HarnessSlashCommand[];
        readonly extraModels?: readonly AgentModel[];
        readonly extraProviders?: ReadonlyArray<{
            readonly id: string;
            readonly provider: BaseProvider;
            readonly kind: "claude" | "codex";
        }>;
    } = {},
): Promise<TestHarnessEnv> {
    const rootDir =
        options.existingRootDir ?? (await mkdtemp(join(tmpdir(), "happy-harnesses-mod-")));
    const workspaceDir = join(rootDir, "work");
    await mkdir(workspaceDir, { recursive: true });

    const config = await testConfigRootedAt(
        rootDir,
        options.toml,
        options.environment === undefined ? undefined : { environment: options.environment },
    );
    const liveSessions = new Map<string, LiveForeignSession>();
    const planListeners = new Set<
        (agentId: string, harnessId: string, plan: HarnessPlanUpdate) => void
    >();
    const diffListeners = new Set<
        (agentId: string, harnessId: string, diff: HarnessTurnDiffUpdate) => void
    >();
    const commandListeners = new Set<
        (agentId: string, harnessId: string, commands: readonly HarnessSlashCommand[]) => void
    >();
    const sessionListeners = new Set<
        (
            event:
                | { readonly type: "opened"; readonly live: LiveForeignSession }
                | { readonly type: "closed"; readonly agentId: string; readonly harnessId: string },
        ) => void
    >();

    vi.spyOn(config, "liveForeignSession").mockImplementation((agentId) =>
        liveSessions.get(agentId),
    );
    vi.spyOn(config, "onHarnessPlan").mockImplementation((listener) => {
        planListeners.add(listener);
        return () => {
            planListeners.delete(listener);
        };
    });
    vi.spyOn(config, "onHarnessDiff").mockImplementation((listener) => {
        diffListeners.add(listener);
        return () => {
            diffListeners.delete(listener);
        };
    });
    vi.spyOn(config, "onHarnessCommandsChanged").mockImplementation((listener) => {
        commandListeners.add(listener);
        return () => {
            commandListeners.delete(listener);
        };
    });
    vi.spyOn(config, "onForeignSessionChanged").mockImplementation((listener) => {
        sessionListeners.add(listener);
        return () => {
            sessionListeners.delete(listener);
        };
    });

    const db = await openAgentSQLiteDatabase(join(rootDir, "agent.db"));
    const rootCtx = createRootContext().named("harnesses-module-test");
    const ctx = withAgentDatabase(rootCtx, db.database);

    const events = new EventsModule();
    const durableFunctions = new DurableFunctionsModule();
    const history = new HistoryModule(events, undefined, config, undefined, durableFunctions);
    const secrets = new SecretsModule();
    const runners = new RunnersModule(config);
    const computeModule = new ComputeModule(config, secrets, runners);
    const compute = createComputeModules(computeModule, undefined, config);
    const abort = new AbortModule(computeModule);
    const git = new GitModule(config, runners);
    const projects = new ProjectsModule(config, git, abort, durableFunctions, runners);
    const workspaces = new WorkspacesModule(
        config,
        projects,
        git,
        abort,
        durableFunctions,
        runners,
    );
    const usage = new UsageModule(events);
    const compactions = new CompactionsModule(events, usage, history);
    const harnesses = new HarnessesModule(
        config,
        events,
        history,
        workspaces,
        compactions,
        compute.skillsModule,
    );
    const slashCommands = new SlashCommandsModule(
        events,
        compactions,
        compute.skillsModule,
        harnesses,
    );

    const provider = new FakeHarnessProvider(options.turns ?? [], {
        ...(options.providerExternalSessions === undefined
            ? {}
            : { externalSessions: options.providerExternalSessions }),
        ...(options.portsFactory === undefined ? {} : { portsFactory: options.portsFactory }),
        ...(options.initialCommands === undefined
            ? {}
            : { initialCommands: options.initialCommands }),
    });
    const providers = new AgentProviders();
    providers.add(DEFAULT_MODEL.providerId, provider, "codex");
    for (const extra of options.extraProviders ?? []) {
        providers.add(extra.id, extra.provider, extra.kind);
    }

    const storage = new AgentStorage({
        acquireLock: async () => ({ release: async () => undefined }),
        database: db.database,
    });

    const modules: AgentModule[] = [
        config,
        durableFunctions,
        events,
        history,
        usage,
        compactions,
        harnesses,
        slashCommands,
        git,
        projects,
        workspaces,
        compute.skillsModule,
        compute.computeModule,
    ];

    const system = await AgentSystemLocal.create(ctx, storage, {
        models: [DEFAULT_MODEL, ...(options.extraModels ?? [])],
        modules,
        provider: DEFAULT_MODEL.providerId,
        providers,
        sendMode: "one-at-a-time",
    });

    const setLiveSession = (agentId: string, live: LiveForeignSession | undefined): void => {
        const previous = liveSessions.get(agentId);
        if (live === undefined) {
            liveSessions.delete(agentId);
            if (previous !== undefined) {
                for (const listener of Array.from(sessionListeners)) {
                    listener({ type: "closed", agentId, harnessId: previous.harnessId });
                }
            }
            return;
        }
        liveSessions.set(agentId, live);
        for (const listener of Array.from(sessionListeners)) {
            listener({ type: "opened", live });
        }
    };

    let closed = false;
    const close = async (): Promise<void> => {
        if (closed) return;
        closed = true;
        await harnesses.close();
        await slashCommands.close();
        await system.close(ctx);
        durableFunctions.stop();
        git.dispose();
        await workspaces.close(ctx);
        await runners.close();
        await computeModule.dispose(ctx);
        config.closeProviders();
        await db.close();
        if (options.preserveRootDirOnClose !== true) {
            await rm(rootDir, { recursive: true, force: true });
        }
    };

    cleanups.push(close);

    return {
        rootDir,
        workspaceDir,
        ctx,
        config,
        events,
        history,
        workspaces,
        compactions,
        harnesses,
        slashCommands,
        system,
        provider,
        setLiveSession,
        emitPlan: (agentId, harnessId, plan) => {
            for (const listener of Array.from(planListeners)) listener(agentId, harnessId, plan);
        },
        emitDiff: (agentId, harnessId, diff) => {
            for (const listener of Array.from(diffListeners)) listener(agentId, harnessId, diff);
        },
        emitCommandsChanged: (agentId, harnessId, commands) => {
            for (const listener of Array.from(commandListeners)) {
                listener(agentId, harnessId, commands);
            }
        },
        close,
    };
}

function makeLiveForeignSession(options: {
    readonly agentId: string;
    readonly harnessId: string;
    readonly harnessType: ForeignAgentType;
    readonly providerId?: string;
    readonly provider: BaseProvider;
    readonly session: BaseSession;
}): LiveForeignSession {
    return {
        agentId: options.agentId,
        harnessId: options.harnessId,
        harnessType: options.harnessType,
        harnessName: options.harnessId,
        providerId: options.providerId ?? DEFAULT_MODEL.providerId,
        provider: options.provider,
        session: options.session,
    };
}

async function waitForCondition(
    predicate: () => Promise<boolean> | boolean,
    timeoutMs = 5_000,
): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("Timed out waiting for condition.");
}

describe("HarnessesModule", () => {
    describe("turn lifecycle and persistence", () => {
        it("captures pre-turn snapshots, commits checkpoints with history links, prunes snapshots, and cleans up on erase", async () => {
            const env = await createTestHarnessEnv();
            await writeFile(join(env.workspaceDir, "app.txt"), "v0\n", "utf8");

            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
            });

            env.provider.pushTurn({
                replyText: "edited v1",
                onRun: async () => {
                    await writeFile(join(env.workspaceDir, "app.txt"), "v1\n", "utf8");
                },
            });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "turn 0" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            env.provider.pushTurn({
                replyText: "edited v2",
                onRun: async () => {
                    await writeFile(join(env.workspaceDir, "app.txt"), "v2\n", "utf8");
                },
            });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "turn 1" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            const checkpoints = await env.harnesses.checkpoints(env.ctx, agent.id);
            expect(checkpoints).toHaveLength(2);
            expect(checkpoints[0]!.turnIndex).toBe(0);
            expect(checkpoints[0]!.workspaceSnapshotTreeSha).toMatch(/^[0-9a-f]{40}$/u);
            expect(checkpoints[0]!.workspaceId).toBeDefined();
            expect(checkpoints[0]!.userMessageId).toBeDefined();
            expect(checkpoints[0]!.assistantMessageId).toBeDefined();
            expect(checkpoints[0]!.harnessId).toBe("happy");
            expect(checkpoints[0]!.harnessType).toBe("happy");

            expect(checkpoints[1]!.turnIndex).toBe(1);
            expect(checkpoints[1]!.parentCheckpointId).toBe(checkpoints[0]!.checkpointId);
            expect(checkpoints[1]!.workspaceSnapshotTreeSha).not.toBe(
                checkpoints[0]!.workspaceSnapshotTreeSha,
            );

            const branch = await env.harnesses.branchState(env.ctx, agent.id);
            expect(branch?.activeTurnIndex).toBe(1);
            expect(branch?.activeCheckpointId).toBe(checkpoints[1]!.checkpointId);

            const workspaceId = checkpoints[0]!.workspaceId!;
            const pruneBeforeErase = await env.harnesses.pruneWorkspaceSnapshots(
                env.ctx,
                workspaceId,
            );
            expect(pruneBeforeErase.removedRefs).toBe(0);

            env.emitPlan(agent.id, "claude_code", {
                entries: [{ content: "Step 1", status: "in_progress" }],
            });
            env.emitDiff(agent.id, "claude_code", { diff: "--- a/app.txt\n+++ b/app.txt\n" });
            expect(env.harnesses.latestPlan(agent.id)?.entries).toHaveLength(1);
            expect(env.harnesses.latestDiff(agent.id)?.diff).toContain("app.txt");

            // Erasing the agent drops durable rows and in-memory caches cleanly.
            await env.system.delete(env.ctx, agent.id, { erase: true });
            expect(await env.harnesses.checkpoints(env.ctx, agent.id)).toEqual([]);
            expect(await env.harnesses.branchState(env.ctx, agent.id)).toBeUndefined();
            expect(env.harnesses.latestPlan(agent.id)).toBeUndefined();
            expect(env.harnesses.latestDiff(agent.id)).toBeUndefined();

            const pruneAfterErase = await env.harnesses.pruneWorkspaceSnapshots(
                env.ctx,
                workspaceId,
            );
            expect(pruneAfterErase.removedRefs).toBe(2);
        }, 15_000);

        it("never breaks a turn when pre-turn workspace snapshot capture fails", async () => {
            const env = await createTestHarnessEnv();
            const missingDir = join(env.rootDir, "does-not-exist");
            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: missingDir } },
            });

            env.provider.pushTurn({ replyText: "still works" });
            await agent.send(env.ctx, { role: "user", content: [{ type: "text", text: "hello" }] });
            await agent.waitForIdle();

            const checkpoints = await env.harnesses.checkpoints(env.ctx, agent.id);
            expect(checkpoints).toHaveLength(1);
            expect(checkpoints[0]!.workspaceSnapshotTreeSha).toBeUndefined();
        });

        it("does not copy stale native checkpoint coordinates or prior assistantMessageId on a cancelled foreign turn", async () => {
            const env = await createTestHarnessEnv();
            await writeFile(join(env.workspaceDir, "note.txt"), "v0\n", "utf8");
            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
            });

            const fakeSession = new FakeHarnessSession(agent.id, []);
            fakeSession.setPorts({
                checkpoints: {
                    latestCheckpoint: () => fakeSession.latestCheckpointInfo(),
                    checkpoints: () => fakeSession.allCheckpointInfos(),
                },
            });
            env.setLiveSession(
                agent.id,
                makeLiveForeignSession({
                    agentId: agent.id,
                    harnessId: "claude_code",
                    harnessType: "claude-code",
                    provider: env.provider,
                    session: fakeSession,
                }),
            );

            // Turn 0 succeeds and records a native checkpoint + assistant reply.
            env.provider.pushTurn({
                replyText: "turn 0 reply",
                onRun: () => {
                    fakeSession.setCheckpoints([
                        {
                            nativeSessionId: "s-live-1",
                            nativeUserMessageId: "u-0",
                            nativeTurnEndId: "e-0",
                            consumed: 1,
                            fingerprint: "fp-0",
                        },
                    ]);
                },
            });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "turn 0" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            // Turn 1 is cancelled before advancing native checkpoints or emitting an assistant reply.
            env.provider.pushTurn({
                events: [{ type: "done", state: "cancelled" }],
            });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "turn 1 cancelled" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            const cps = await env.harnesses.checkpoints(env.ctx, agent.id);
            expect(cps).toHaveLength(2);
            expect(cps[0]!.nativeSessionId).toBe("s-live-1");
            expect(cps[0]!.nativeUserMessageId).toBe("u-0");
            expect(cps[0]!.nativeTurnEndId).toBe("e-0");
            expect(cps[0]!.assistantMessageId).toBeDefined();

            // Cancelled turn 1 must NOT copy turn 0's native IDs or assistantMessageId.
            expect(cps[1]!.nativeSessionId).toBeUndefined();
            expect(cps[1]!.nativeUserMessageId).toBeUndefined();
            expect(cps[1]!.nativeTurnEndId).toBeUndefined();
            expect(cps[1]!.assistantMessageId).toBeUndefined();
            expect(cps[1]!.userMessageId).toBeDefined();
            expect(cps[1]!.userMessageId).not.toBe(cps[0]!.userMessageId);
        }, 15_000);

        it("does not copy Turn 0's native checkpoint onto Turn 1 after a cold restart when Turn 1 is cancelled", async () => {
            const env = await createTestHarnessEnv();
            await writeFile(join(env.workspaceDir, "restart.txt"), "v0\n", "utf8");
            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
            });

            const session0 = new FakeHarnessSession(agent.id, []);
            session0.setPorts({
                checkpoints: {
                    latestCheckpoint: () => session0.latestCheckpointInfo(),
                    checkpoints: () => session0.allCheckpointInfos(),
                },
            });
            env.setLiveSession(
                agent.id,
                makeLiveForeignSession({
                    agentId: agent.id,
                    harnessId: "claude_code",
                    harnessType: "claude-code",
                    provider: env.provider,
                    session: session0,
                }),
            );

            env.provider.pushTurn({
                replyText: "turn 0 reply",
                onRun: () => {
                    session0.setCheckpoints([
                        {
                            nativeSessionId: "s-cold-1",
                            nativeUserMessageId: "u-cold-0",
                            nativeTurnEndId: "e-cold-0",
                            consumed: 1,
                            fingerprint: "fp-cold-0",
                        },
                    ]);
                },
            });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "turn 0" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            // Simulate daemon cold restart: liveForeignSession is undefined during beforeTurn.
            env.setLiveSession(agent.id, undefined);

            const reopenedSession = new FakeHarnessSession(agent.id, []);
            reopenedSession.setCheckpoints([
                {
                    nativeSessionId: "s-cold-1",
                    nativeUserMessageId: "u-cold-0",
                    nativeTurnEndId: "e-cold-0",
                    consumed: 1,
                    fingerprint: "fp-cold-0",
                },
            ]);
            reopenedSession.setPorts({
                checkpoints: {
                    latestCheckpoint: () => reopenedSession.latestCheckpointInfo(),
                    checkpoints: () => reopenedSession.allCheckpointInfos(),
                },
            });

            // Turn 1 reopens the foreign session (loading Turn 0's ledger entry) and cancels before recording Turn 1.
            env.provider.pushTurn({
                onRun: () => {
                    env.setLiveSession(
                        agent.id,
                        makeLiveForeignSession({
                            agentId: agent.id,
                            harnessId: "claude_code",
                            harnessType: "claude-code",
                            provider: env.provider,
                            session: reopenedSession,
                        }),
                    );
                },
                events: [{ type: "done", state: "cancelled" }],
            });
            await agent.send(
                env.ctx,
                {
                    role: "user",
                    content: [{ type: "text", text: "turn 1 cancelled after cold restart" }],
                },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            const cps = await env.harnesses.checkpoints(env.ctx, agent.id);
            expect(cps).toHaveLength(2);
            expect(cps[0]!.nativeSessionId).toBe("s-cold-1");
            expect(cps[0]!.nativeUserMessageId).toBe("u-cold-0");
            expect(cps[0]!.nativeTurnEndId).toBe("e-cold-0");

            // Turn 1 must NOT inherit Turn 0's already-recorded native coordinates or assistantMessageId.
            expect(cps[1]!.nativeSessionId).toBeUndefined();
            expect(cps[1]!.nativeUserMessageId).toBeUndefined();
            expect(cps[1]!.nativeTurnEndId).toBeUndefined();
            expect(cps[1]!.assistantMessageId).toBeUndefined();
        }, 15_000);

        it("ignores a live foreign session when the turn runs on a different provider or Happy model", async () => {
            const claudeProvider = new FakeHarnessProvider();
            const env = await createTestHarnessEnv({
                toml: [
                    "[providers.claude]",
                    'type = "claude"',
                    'api_key = "sk-ant-test-only"',
                    "",
                    "[harnesses.claude_code]",
                    "enabled = true",
                ].join("\n"),
                extraModels: [
                    {
                        defaultEffort: "medium",
                        effortLevels: ["low", "medium", "high"],
                        id: "claude-sonnet-4-5",
                        name: "Claude Sonnet (Happy loop)",
                        providerId: "claude",
                    },
                ],
                extraProviders: [{ id: "claude", provider: claudeProvider, kind: "claude" }],
            });

            const agent = await env.system.create(env.ctx, {});
            const staleClaudeSession = new FakeHarnessSession(agent.id, []);
            staleClaudeSession.setCheckpoints([
                {
                    nativeSessionId: "s-stale",
                    nativeUserMessageId: "u-stale",
                    nativeTurnEndId: "e-stale",
                    consumed: 1,
                    fingerprint: "fp-stale",
                },
            ]);
            staleClaudeSession.setPorts({
                checkpoints: {
                    latestCheckpoint: () => staleClaudeSession.latestCheckpointInfo(),
                    checkpoints: () => staleClaudeSession.allCheckpointInfos(),
                },
            });

            // Live foreign session belongs to provider "claude" / harness "claude_code".
            env.setLiveSession(
                agent.id,
                makeLiveForeignSession({
                    agentId: agent.id,
                    harnessId: "claude_code",
                    harnessType: "claude-code",
                    providerId: "claude",
                    provider: claudeProvider,
                    session: staleClaudeSession,
                }),
            );

            // Turn 0 runs on provider "test" (provider mismatch).
            env.provider.pushTurn({ replyText: "from test provider" });
            await agent.send(env.ctx, { role: "user", content: [{ type: "text", text: "t0" }] });
            await agent.waitForIdle();

            // Turn 1 runs on configured provider "claude" with a Happy-loop model (harness mismatch).
            claudeProvider.pushTurn({ replyText: "from happy loop on claude" });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "t1" }] },
                { provider: "claude", model: "claude-sonnet-4-5" },
            );
            await agent.waitForIdle();

            const cps = await env.harnesses.checkpoints(env.ctx, agent.id);
            expect(cps).toHaveLength(2);
            expect(cps[0]!.harnessId).toBe("happy");
            expect(cps[0]!.harnessType).toBe("happy");
            expect(cps[0]!.nativeSessionId).toBeUndefined();
            expect(cps[1]!.harnessId).toBe("happy");
            expect(cps[1]!.harnessType).toBe("happy");
            expect(cps[1]!.nativeSessionId).toBeUndefined();
        });
    });

    describe("time-consistent rewind and redo", () => {
        it("uses native-first file rewind anchored on firstDropped, keeps turn 0 edits when rewinding to turn 0, and supports redo", async () => {
            const rewindRequests: HarnessRewindRequest[] = [];
            const env = await createTestHarnessEnv();
            const trackedFile = join(env.workspaceDir, "tracked.txt");
            const turn1File = join(env.workspaceDir, "turn1-only.txt");
            await writeFile(trackedFile, "initial\n", "utf8");

            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
            });

            const fakeSession = new FakeHarnessSession(agent.id, []);
            fakeSession.setPorts({
                rewind: {
                    supports: {
                        conversation: true,
                        files: true,
                        fileCoverage: "harness_tracked_tools",
                        dryRun: true,
                    },
                    rewind: async (_ctx, req): Promise<HarnessRewindResult> => {
                        rewindRequests.push(req);
                        if (req.dryRun && req.scope === "conversation") {
                            return {
                                ok: true,
                                canRewind: true,
                                fileCoverage: "none",
                                conversationRewound: false,
                                filesRewound: false,
                            };
                        }
                        if (req.dryRun && req.scope === "files") {
                            return {
                                ok: true,
                                canRewind: true,
                                filesChanged: ["tracked.txt", "turn1-only.txt"],
                                insertions: 1,
                                deletions: 2,
                                skippedLinks: 0,
                                fileCoverage: "harness_tracked_tools",
                                conversationRewound: false,
                                filesRewound: false,
                            };
                        }
                        if (req.scope === "files") {
                            // Native rewindFiles(u-1) restores files to state BEFORE Turn 1 (= AFTER Turn 0).
                            if (req.nativeUserMessageId === "u-1") {
                                await writeFile(trackedFile, "turn-0\n", "utf8");
                                await rm(turn1File, { force: true });
                            } else if (req.nativeUserMessageId === "u-0") {
                                await writeFile(trackedFile, "initial\n", "utf8");
                                await rm(turn1File, { force: true });
                            }
                            return {
                                ok: true,
                                canRewind: true,
                                filesChanged: ["tracked.txt", "turn1-only.txt"],
                                insertions: 1,
                                deletions: 2,
                                skippedLinks: 0,
                                fileCoverage: "harness_tracked_tools",
                                conversationRewound: false,
                                filesRewound: true,
                            };
                        }
                        return {
                            ok: true,
                            canRewind: true,
                            fileCoverage: "harness_tracked_tools",
                            conversationRewound: true,
                            filesRewound: false,
                        };
                    },
                },
                checkpoints: {
                    latestCheckpoint: () => fakeSession.latestCheckpointInfo(),
                    checkpoints: () => fakeSession.allCheckpointInfos(),
                },
            });

            env.setLiveSession(
                agent.id,
                makeLiveForeignSession({
                    agentId: agent.id,
                    harnessId: "claude_code",
                    harnessType: "claude-code",
                    provider: env.provider,
                    session: fakeSession,
                }),
            );

            // Turn 0 edits tracked.txt -> "turn-0\n".
            env.provider.pushTurn({
                replyText: "turn 0 done",
                onRun: async () => {
                    await writeFile(trackedFile, "turn-0\n", "utf8");
                    fakeSession.setCheckpoints([
                        {
                            nativeSessionId: "claude-sess-1",
                            nativeUserMessageId: "u-0",
                            nativeTurnEndId: "e-0",
                            consumed: 1,
                            fingerprint: "fp-0",
                        },
                    ]);
                },
            });
            await agent.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "t0" }],
            });
            await agent.waitForIdle();

            // Turn 1 edits tracked.txt -> "turn-1\n" and creates turn1-only.txt.
            env.provider.pushTurn({
                replyText: "turn 1 done",
                onRun: async () => {
                    await writeFile(trackedFile, "turn-1\n", "utf8");
                    await writeFile(turn1File, "from turn 1\n", "utf8");
                    fakeSession.setCheckpoints([
                        {
                            nativeSessionId: "claude-sess-1",
                            nativeUserMessageId: "u-0",
                            nativeTurnEndId: "e-0",
                            consumed: 1,
                            fingerprint: "fp-0",
                        },
                        {
                            nativeSessionId: "claude-sess-1",
                            nativeUserMessageId: "u-1",
                            nativeTurnEndId: "e-1",
                            consumed: 2,
                            fingerprint: "fp-1",
                        },
                    ]);
                },
            });
            await agent.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "t1" }],
            });
            await agent.waitForIdle();

            const cps = await env.harnesses.checkpoints(env.ctx, agent.id);
            expect(cps).toHaveLength(2);

            // Dry-run for scope: "both" previews files with scope: "files" anchored on firstDropped ("u-1"),
            // and conversation with target ("e-0") + firstDropped ("u-1", "e-1"), with zero mutation.
            const preview = await env.harnesses.rewind(env.ctx, agent.id, {
                targetCheckpointId: cps[0]!.checkpointId,
                scope: "both",
                dryRun: true,
            });
            expect(preview.ok).toBe(true);
            expect(preview.dryRun).toBe(true);
            expect(preview.fileCoverage).toBe("harness_tracked_tools");
            expect(preview.filesChanged).toEqual(["tracked.txt", "turn1-only.txt"]);
            expect(preview.filesRewound).toBe(false);
            expect(preview.conversationRewound).toBe(false);
            expect(await readFile(trackedFile, "utf8")).toBe("turn-1\n");
            expect(await readFile(turn1File, "utf8")).toBe("from turn 1\n");
            expect((await env.harnesses.checkpoints(env.ctx, agent.id))[1]!.isRewound).toBe(false);

            const dryFileCall = rewindRequests.find((r) => r.dryRun && r.scope === "files");
            const dryConvCall = rewindRequests.find((r) => r.dryRun && r.scope === "conversation");
            expect(dryFileCall?.nativeUserMessageId).toBe("u-1");
            expect(dryConvCall?.nativeTurnEndId).toBe("e-0");
            expect(dryConvCall?.firstDroppedUserMessageId).toBe("u-1");
            expect(dryConvCall?.firstDroppedTurnId).toBe("e-1");

            // Real rewind to turn 0 keeps turn 0's edits ("turn-0\n") and drops turn 1 ("turn1-only.txt").
            const rewound = await env.harnesses.rewind(env.ctx, agent.id, {
                targetCheckpointId: cps[0]!.checkpointId,
                scope: "both",
            });
            expect(rewound.ok).toBe(true);
            expect(rewound.fileCoverage).toBe("harness_tracked_tools");
            expect(rewound.filesRewound).toBe(true);
            expect(rewound.conversationRewound).toBe(true);
            expect(rewound.activeTurnIndex).toBe(0);
            expect(rewound.canRedo).toBe(true);
            expect(rewound.preRewindSnapshotTreeSha).toMatch(/^[0-9a-f]{40}$/u);
            expect(await readFile(trackedFile, "utf8")).toBe("turn-0\n");
            await expect(readFile(turn1File, "utf8")).rejects.toThrow();

            const fileCall = rewindRequests.find((r) => !r.dryRun && r.scope === "files");
            const convCall = rewindRequests.find((r) => !r.dryRun && r.scope === "conversation");
            expect(fileCall?.nativeUserMessageId).toBe("u-1");
            expect(convCall?.nativeTurnEndId).toBe("e-0");
            expect(convCall?.firstDroppedUserMessageId).toBe("u-1");
            expect(convCall?.firstDroppedTurnId).toBe("e-1");

            const afterRewindCps = await env.harnesses.checkpoints(env.ctx, agent.id);
            expect(afterRewindCps[0]!.isRewound).toBe(false);
            expect(afterRewindCps[1]!.isRewound).toBe(true);

            // Redo restores turn 1's files from the pre-rewind snapshot and un-marks turn 1.
            const redone = await env.harnesses.redo(env.ctx, agent.id);
            expect(redone.ok).toBe(true);
            expect(redone.filesRestored).toBe(true);
            expect(redone.conversationRestored).toBe(true);
            expect(redone.restoredCheckpointId).toBe(cps[1]!.checkpointId);
            expect(await readFile(trackedFile, "utf8")).toBe("turn-1\n");
            expect(await readFile(turn1File, "utf8")).toBe("from turn 1\n");
            expect((await env.harnesses.checkpoints(env.ctx, agent.id))[1]!.isRewound).toBe(false);
        }, 15_000);

        it("returns a clean no-op when targeting the active tip and marks the tip non-rewindable in checkpointSummaries", async () => {
            const env = await createTestHarnessEnv();
            const filePath = join(env.workspaceDir, "tip.txt");
            await writeFile(filePath, "initial\n", "utf8");

            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
            });

            env.provider.pushTurn({
                onRun: async () => {
                    await writeFile(filePath, "turn-0\n", "utf8");
                },
            });
            await agent.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "t0" }],
            });
            await agent.waitForIdle();

            env.provider.pushTurn({
                onRun: async () => {
                    await writeFile(filePath, "turn-1\n", "utf8");
                },
            });
            await agent.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "t1" }],
            });
            await agent.waitForIdle();

            const cps = await env.harnesses.checkpoints(env.ctx, agent.id);
            const summaries = await env.harnesses.checkpointSummaries(env.ctx, agent.id);
            expect(summaries).toHaveLength(2);
            expect(summaries[0]).toMatchObject({
                id: cps[0]!.checkpointId,
                turnIndex: 0,
                canRewindConversation: true,
                canRewindFiles: true,
                fileCoverage: "workspace_snapshot",
                canFork: true,
            });
            expect(summaries[1]).toMatchObject({
                id: cps[1]!.checkpointId,
                turnIndex: 1,
                canRewindConversation: false,
                canRewindFiles: false,
                fileCoverage: "none",
                canFork: true,
            });

            // Targeting the active tip does NOT revert tip's edits.
            const tipDry = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: 1,
                scope: "files",
                dryRun: true,
            });
            expect(tipDry.ok).toBe(false);
            expect(tipDry.canRewind).toBe(false);
            expect(tipDry.error).toMatch(/Already at the active checkpoint/iu);

            const tipRewind = await env.harnesses.rewind(env.ctx, agent.id, {
                targetCheckpointId: cps[1]!.checkpointId,
                scope: "both",
            });
            expect(tipRewind.ok).toBe(false);
            expect(tipRewind.canRewind).toBe(false);
            expect(tipRewind.filesRewound).toBe(false);
            expect(tipRewind.conversationRewound).toBe(false);
            expect(await readFile(filePath, "utf8")).toBe("turn-1\n");
        }, 15_000);

        it("rewinds to targetTurnIndex: -1 via native-first file rewind and falls back cleanly when Claude declines pre-turn-0 conversation rewind", async () => {
            const calls: HarnessRewindRequest[] = [];
            const env = await createTestHarnessEnv();
            const filePath = join(env.workspaceDir, "first.txt");
            await writeFile(filePath, "initial\n", "utf8");

            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
            });
            const session = new FakeHarnessSession(agent.id, []);
            session.setPorts({
                rewind: {
                    supports: {
                        conversation: true,
                        files: true,
                        fileCoverage: "harness_tracked_tools",
                        dryRun: true,
                    },
                    rewind: async (_ctx, req): Promise<HarnessRewindResult> => {
                        calls.push(req);
                        if (req.scope === "files") {
                            await writeFile(filePath, "initial\n", "utf8");
                            return {
                                ok: true,
                                canRewind: true,
                                filesChanged: ["first.txt"],
                                insertions: 1,
                                deletions: 1,
                                fileCoverage: "harness_tracked_tools",
                                conversationRewound: false,
                                filesRewound: true,
                            };
                        }
                        // Claude declines pre-turn-0 conversation rewind (no kept turnEndId),
                        // and restores cleanly when /redo targets a kept turnEndId.
                        if (req.nativeTurnEndId === undefined) {
                            return {
                                ok: false,
                                canRewind: false,
                                error: "Claude requires a kept turn for resumeSessionAt.",
                                fileCoverage: "none",
                                conversationRewound: false,
                                filesRewound: false,
                            };
                        }
                        return {
                            ok: true,
                            canRewind: true,
                            fileCoverage: "harness_tracked_tools",
                            conversationRewound: true,
                            filesRewound: false,
                        };
                    },
                },
                checkpoints: {
                    latestCheckpoint: () => session.latestCheckpointInfo(),
                    checkpoints: () => session.allCheckpointInfos(),
                },
            });
            env.setLiveSession(
                agent.id,
                makeLiveForeignSession({
                    agentId: agent.id,
                    harnessId: "claude_code",
                    harnessType: "claude-code",
                    provider: env.provider,
                    session,
                }),
            );

            env.provider.pushTurn({
                onRun: async () => {
                    await writeFile(filePath, "turn-0-edit\n", "utf8");
                    session.setCheckpoints([
                        {
                            nativeSessionId: "s-minus-1",
                            nativeUserMessageId: "u-0",
                            nativeTurnEndId: "e-0",
                            consumed: 1,
                            fingerprint: "fp-0",
                        },
                    ]);
                },
            });
            await agent.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "t0" }],
            });
            await agent.waitForIdle();

            const res = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: -1,
                scope: "both",
            });
            expect(res.ok).toBe(true);
            expect(res.activeTurnIndex).toBe(-1);
            expect(res.fileCoverage).toBe("harness_tracked_tools");
            expect(res.filesRewound).toBe(true);
            expect(res.conversationRewound).toBe(true);
            expect(res.requiresReplay).toBe(true);
            expect(res.canRedo).toBe(true);
            expect(await readFile(filePath, "utf8")).toBe("initial\n");

            expect(calls[0]).toMatchObject({ scope: "files", nativeUserMessageId: "u-0" });
            expect(calls[1]).toMatchObject({
                scope: "conversation",
                firstDroppedUserMessageId: "u-0",
                firstDroppedTurnId: "e-0",
            });

            const afterCps = await env.harnesses.checkpoints(env.ctx, agent.id);
            expect(afterCps[0]!.isRewound).toBe(true);

            // Redo restores turn 0 edits and un-marks turn 0.
            const redone = await env.harnesses.redo(env.ctx, agent.id);
            expect(redone.ok).toBe(true);
            expect(redone.filesRestored).toBe(true);
            expect(redone.conversationRestored).toBe(true);
            expect(redone.activeTurnIndex).toBe(0);
            expect(await readFile(filePath, "utf8")).toBe("turn-0-edit\n");
        }, 15_000);

        it("rewinds to targetTurnIndex: -1 with snapshot files and Codex native pre-turn-0 conversation revert", async () => {
            const convCalls: HarnessRewindRequest[] = [];
            const env = await createTestHarnessEnv();
            const filePath = join(env.workspaceDir, "codex.txt");
            await writeFile(filePath, "initial\n", "utf8");

            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
            });
            const session = new FakeHarnessSession(agent.id, []);
            session.setPorts({
                rewind: {
                    supports: {
                        conversation: true,
                        files: false,
                        fileCoverage: "none",
                        dryRun: false,
                    },
                    rewind: async (_ctx, req): Promise<HarnessRewindResult> => {
                        convCalls.push(req);
                        return {
                            ok: true,
                            canRewind: true,
                            fileCoverage: "none",
                            conversationRewound: true,
                            filesRewound: false,
                        };
                    },
                },
                checkpoints: {
                    latestCheckpoint: () => session.latestCheckpointInfo(),
                    checkpoints: () => session.allCheckpointInfos(),
                },
            });
            env.setLiveSession(
                agent.id,
                makeLiveForeignSession({
                    agentId: agent.id,
                    harnessId: "codex_cli",
                    harnessType: "codex-cli",
                    provider: env.provider,
                    session,
                }),
            );

            env.provider.pushTurn({
                onRun: async () => {
                    await writeFile(filePath, "codex-turn-0\n", "utf8");
                    session.setCheckpoints([
                        {
                            nativeSessionId: "thread-1",
                            nativeUserMessageId: "turn-0",
                            nativeTurnEndId: "turn-0",
                            consumed: 1,
                            fingerprint: "fp-c0",
                        },
                    ]);
                },
            });
            await agent.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "c0" }],
            });
            await agent.waitForIdle();

            const res = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: -1,
                scope: "both",
            });
            expect(res.ok).toBe(true);
            expect(res.activeTurnIndex).toBe(-1);
            expect(res.fileCoverage).toBe("workspace_snapshot");
            expect(res.filesRewound).toBe(true);
            expect(res.conversationRewound).toBe(true);
            expect(await readFile(filePath, "utf8")).toBe("initial\n");
            expect(convCalls).toEqual([
                {
                    scope: "conversation",
                    dryRun: false,
                    firstDroppedUserMessageId: "turn-0",
                    firstDroppedTurnId: "turn-0",
                },
            ]);
        }, 15_000);

        it("falls back to WorkspaceCheckpointStore when native rewindFiles returns canRewind: false", async () => {
            const env = await createTestHarnessEnv();
            const filePath = join(env.workspaceDir, "fallback-a.txt");
            await writeFile(filePath, "base-a\n", "utf8");

            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
            });
            const session = new FakeHarnessSession(agent.id, []);
            const nativeSpy = vi.fn(
                async (
                    _ctx: Context,
                    _req: HarnessRewindRequest,
                ): Promise<HarnessRewindResult> => ({
                    ok: false,
                    canRewind: false,
                    error: "File history unavailable.",
                    fileCoverage: "harness_tracked_tools",
                    conversationRewound: false,
                    filesRewound: false,
                }),
            );
            session.setPorts({
                rewind: {
                    supports: {
                        conversation: true,
                        files: true,
                        fileCoverage: "harness_tracked_tools",
                        dryRun: true,
                    },
                    rewind: nativeSpy,
                },
                checkpoints: {
                    latestCheckpoint: () => session.latestCheckpointInfo(),
                    checkpoints: () => session.allCheckpointInfos(),
                },
            });
            env.setLiveSession(
                agent.id,
                makeLiveForeignSession({
                    agentId: agent.id,
                    harnessId: "claude_code",
                    harnessType: "claude-code",
                    provider: env.provider,
                    session,
                }),
            );

            env.provider.pushTurn({
                onRun: async () => {
                    await writeFile(filePath, "turn-0-a\n", "utf8");
                    session.setCheckpoints([
                        {
                            nativeSessionId: "s-a",
                            nativeUserMessageId: "ua-0",
                            nativeTurnEndId: "ea-0",
                            consumed: 1,
                            fingerprint: "fpa-0",
                        },
                    ]);
                },
            });
            await agent.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "edit 0" }],
            });
            await agent.waitForIdle();

            env.provider.pushTurn({
                onRun: async () => {
                    await writeFile(filePath, "turn-1-a\n", "utf8");
                    session.setCheckpoints([
                        {
                            nativeSessionId: "s-a",
                            nativeUserMessageId: "ua-0",
                            nativeTurnEndId: "ea-0",
                            consumed: 1,
                            fingerprint: "fpa-0",
                        },
                        {
                            nativeSessionId: "s-a",
                            nativeUserMessageId: "ua-1",
                            nativeTurnEndId: "ea-1",
                            consumed: 2,
                            fingerprint: "fpa-1",
                        },
                    ]);
                },
            });
            await agent.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "edit 1" }],
            });
            await agent.waitForIdle();

            const cps = await env.harnesses.checkpoints(env.ctx, agent.id);
            const fallback = await env.harnesses.rewind(env.ctx, agent.id, {
                targetCheckpointId: cps[0]!.checkpointId,
                scope: "files",
            });
            expect(nativeSpy).toHaveBeenCalledTimes(1);
            expect(nativeSpy.mock.calls[0]![1].nativeUserMessageId).toBe("ua-1");
            expect(fallback.ok).toBe(true);
            expect(fallback.fileCoverage).toBe("workspace_snapshot");
            expect(fallback.filesRewound).toBe(true);
            expect(await readFile(filePath, "utf8")).toBe("turn-0-a\n");
        }, 15_000);

        it("uses WorkspaceCheckpointStore for files and native conversation rewind on a Codex-style harness", async () => {
            const env = await createTestHarnessEnv();
            const filePath = join(env.workspaceDir, "fallback-b.txt");
            await writeFile(filePath, "base-b\n", "utf8");

            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
            });
            const session = new FakeHarnessSession(agent.id, []);
            const codexRewindSpy = vi.fn(
                async (_ctx: Context, req: HarnessRewindRequest): Promise<HarnessRewindResult> => {
                    expect(req.scope).toBe("conversation");
                    return {
                        ok: true,
                        canRewind: true,
                        fileCoverage: "none",
                        conversationRewound: true,
                        filesRewound: false,
                    };
                },
            );
            session.setPorts({
                rewind: {
                    supports: {
                        conversation: true,
                        files: false,
                        fileCoverage: "none",
                        dryRun: false,
                    },
                    rewind: codexRewindSpy,
                },
                checkpoints: {
                    latestCheckpoint: () => session.latestCheckpointInfo(),
                    checkpoints: () => session.allCheckpointInfos(),
                },
            });
            env.setLiveSession(
                agent.id,
                makeLiveForeignSession({
                    agentId: agent.id,
                    harnessId: "codex_cli",
                    harnessType: "codex-cli",
                    provider: env.provider,
                    session,
                }),
            );

            env.provider.pushTurn({
                onRun: async () => {
                    await writeFile(filePath, "turn-0-b\n", "utf8");
                    session.setCheckpoints([
                        {
                            nativeSessionId: "thread-b",
                            nativeUserMessageId: "turn-b-0",
                            nativeTurnEndId: "turn-b-0",
                            consumed: 1,
                            fingerprint: "fpb-0",
                        },
                    ]);
                },
            });
            await agent.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "codex 0" }],
            });
            await agent.waitForIdle();

            env.provider.pushTurn({
                onRun: async () => {
                    await writeFile(filePath, "turn-1-b\n", "utf8");
                    session.setCheckpoints([
                        {
                            nativeSessionId: "thread-b",
                            nativeUserMessageId: "turn-b-0",
                            nativeTurnEndId: "turn-b-0",
                            consumed: 1,
                            fingerprint: "fpb-0",
                        },
                        {
                            nativeSessionId: "thread-b",
                            nativeUserMessageId: "turn-b-1",
                            nativeTurnEndId: "turn-b-1",
                            consumed: 2,
                            fingerprint: "fpb-1",
                        },
                    ]);
                },
            });
            await agent.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "codex 1" }],
            });
            await agent.waitForIdle();

            const cps = await env.harnesses.checkpoints(env.ctx, agent.id);
            const fallback = await env.harnesses.rewind(env.ctx, agent.id, {
                targetCheckpointId: cps[0]!.checkpointId,
                scope: "both",
            });
            expect(fallback.ok).toBe(true);
            expect(fallback.fileCoverage).toBe("workspace_snapshot");
            expect(fallback.filesRewound).toBe(true);
            expect(fallback.conversationRewound).toBe(true);
            expect(codexRewindSpy).toHaveBeenCalledTimes(1);
            expect(codexRewindSpy.mock.calls[0]![1].firstDroppedTurnId).toBe("turn-b-1");
            expect(await readFile(filePath, "utf8")).toBe("turn-0-b\n");
        }, 15_000);

        it("restores full conversation and files via Agent.replaceContext with resetSession: true when a destructive Codex-style harness refuses native redo", async () => {
            const env = await createTestHarnessEnv();
            const filePath = join(env.workspaceDir, "destructive.txt");
            await writeFile(filePath, "v0\n", "utf8");

            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
            });
            const session = new FakeHarnessSession(agent.id, []);
            session.setPorts({
                rewind: {
                    supports: {
                        conversation: true,
                        files: false,
                        fileCoverage: "none",
                        dryRun: false,
                    },
                    rewind: async (_ctx, req): Promise<HarnessRewindResult> => {
                        if (req.firstDroppedTurnId !== undefined) {
                            // Initial destructive thread/revert succeeds.
                            session.setCheckpoints(session.allCheckpointInfos().slice(0, 1));
                            return {
                                ok: true,
                                canRewind: true,
                                fileCoverage: "none",
                                conversationRewound: true,
                                filesRewound: false,
                            };
                        }
                        // Subsequent /redo targeting the destructively reverted turn is refused cleanly.
                        return {
                            ok: false,
                            canRewind: false,
                            error: "Target checkpoint was destructively reverted.",
                            fileCoverage: "none",
                            conversationRewound: false,
                            filesRewound: false,
                        };
                    },
                },
                checkpoints: {
                    latestCheckpoint: () => session.latestCheckpointInfo(),
                    checkpoints: () => session.allCheckpointInfos(),
                },
            });
            env.setLiveSession(
                agent.id,
                makeLiveForeignSession({
                    agentId: agent.id,
                    harnessId: "codex_cli",
                    harnessType: "codex-cli",
                    provider: env.provider,
                    session,
                }),
            );

            env.provider.pushTurn({
                replyText: "reply d0",
                onRun: async () => {
                    await writeFile(filePath, "v1\n", "utf8");
                    session.setCheckpoints([
                        {
                            nativeSessionId: "thread-d",
                            nativeUserMessageId: "turn-d-0",
                            nativeTurnEndId: "turn-d-0",
                            consumed: 1,
                            fingerprint: "fpd-0",
                        },
                    ]);
                },
            });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "d0" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            env.provider.pushTurn({
                replyText: "reply d1",
                onRun: async () => {
                    await writeFile(filePath, "v2\n", "utf8");
                    session.setCheckpoints([
                        {
                            nativeSessionId: "thread-d",
                            nativeUserMessageId: "turn-d-0",
                            nativeTurnEndId: "turn-d-0",
                            consumed: 1,
                            fingerprint: "fpd-0",
                        },
                        {
                            nativeSessionId: "thread-d",
                            nativeUserMessageId: "turn-d-1",
                            nativeTurnEndId: "turn-d-1",
                            consumed: 2,
                            fingerprint: "fpd-1",
                        },
                    ]);
                },
            });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "d1" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            const initialProviderSession = env.provider.sessions.get(agent.id)!;
            expect(initialProviderSession.destroyCount).toBe(0);

            const rewound = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: 0,
                scope: "both",
            });
            expect(rewound.ok).toBe(true);
            expect(rewound.filesRewound).toBe(true);
            expect(rewound.conversationRewound).toBe(true);
            expect(rewound.requiresReplay).toBe(false);
            expect(await readFile(filePath, "utf8")).toBe("v1\n");
            // Native conversation rewind succeeded -> resetSession: false kept the warm session!
            expect(initialProviderSession.destroyCount).toBe(0);

            // Redo falls back to AgentBase.replaceContext(..., { resetSession: true }) when the
            // destructive harness refuses native restore, restoring BOTH files and conversation!
            const redone = await env.harnesses.redo(env.ctx, agent.id);
            expect(redone.ok).toBe(true);
            expect(redone.filesRestored).toBe(true);
            expect(redone.conversationRestored).toBe(true);
            expect(redone.activeTurnIndex).toBe(1);
            expect(await readFile(filePath, "utf8")).toBe("v2\n");
            expect((await env.harnesses.checkpoints(env.ctx, agent.id))[1]!.isRewound).toBe(false);
            // resetSession: true destroyed the stale provider session!
            expect(initialProviderSession.destroyCount).toBe(1);

            // Turn 2 opens a fresh provider session and receives [Turn 0, Turn 1, "after redo"]!
            env.provider.pushTurn({ replyText: "reply after redo" });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "after redo" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            const freshProviderSession = env.provider.sessions.get(agent.id)!;
            expect(freshProviderSession).not.toBe(initialProviderSession);
            expect(freshProviderSession.requests).toHaveLength(1);
            expect(freshProviderSession.requests[0]!.context.messages).toEqual([
                { role: "user", content: [{ type: "text", text: "d0" }] },
                { role: "assistant", content: [{ type: "text", text: "reply d0" }] },
                { role: "user", content: [{ type: "text", text: "d1" }] },
                { role: "assistant", content: [{ type: "text", text: "reply d1" }] },
                { role: "user", content: [{ type: "text", text: "after redo" }] },
            ]);
        }, 15_000);

        it("integrates with real ClaudeAgentSession for pre-turn-0 decline and rewind/redo restoring native session state", async () => {
            interface FakeSdkQueryRecord {
                readonly sessionId: string;
                readonly options: Record<string, unknown>;
                readonly inputs: Array<{ readonly uuid?: string; readonly text: string }>;
                readonly rewindFilesCalls: Array<{
                    readonly userMessageId: string;
                    readonly dryRun: boolean | undefined;
                }>;
                closed: boolean;
            }

            const queryRecords: FakeSdkQueryRecord[] = [];
            const fileSnapshotsByUserId = new Map<string, string>();
            let workspaceFilePath = "";
            let turnCounter = 0;

            const fakeSdkQuery: ClaudeAgentSdkRuntime["query"] = (params) => {
                const options = (params.options ?? {}) as Record<string, unknown>;
                const sessionId =
                    (typeof options["resume"] === "string" ? options["resume"] : undefined) ??
                    (typeof options["sessionId"] === "string" ? options["sessionId"] : undefined) ??
                    randomUUID();

                const record: FakeSdkQueryRecord = {
                    sessionId,
                    options,
                    inputs: [],
                    rewindFilesCalls: [],
                    closed: false,
                };
                queryRecords.push(record);

                const outQueue: Array<unknown> = [];
                let outWaiter: (() => void) | undefined;
                let outClosed = false;
                const pushOut = (msg: unknown): void => {
                    outQueue.push(msg);
                    const wake = outWaiter;
                    outWaiter = undefined;
                    wake?.();
                };
                const closeOut = (): void => {
                    outClosed = true;
                    const wake = outWaiter;
                    outWaiter = undefined;
                    wake?.();
                };

                if (typeof params.prompt !== "string") {
                    void (async () => {
                        for await (const raw of params.prompt as AsyncIterable<{
                            readonly uuid?: string;
                            readonly message?: {
                                readonly content?:
                                    | string
                                    | ReadonlyArray<{ readonly text?: string }>;
                            };
                        }>) {
                            const rawContent = raw.message?.content;
                            const text =
                                typeof rawContent === "string"
                                    ? rawContent
                                    : Array.isArray(rawContent)
                                      ? rawContent.map((b) => b.text ?? "").join("")
                                      : "";
                            record.inputs.push({
                                ...(raw.uuid === undefined ? {} : { uuid: raw.uuid }),
                                text,
                            });

                            const turnNum = turnCounter;
                            turnCounter += 1;
                            if (raw.uuid !== undefined && workspaceFilePath.length > 0) {
                                // Record pre-turn file state so native rewindFiles(u_k) restores state BEFORE Turn k.
                                const beforeContent = await readFile(workspaceFilePath, "utf8");
                                fileSnapshotsByUserId.set(raw.uuid, beforeContent);
                                await writeFile(workspaceFilePath, `turn-${turnNum}\n`, "utf8");
                            }

                            const reply = `claude-reply-${turnNum}`;
                            const endUuid = randomUUID();
                            pushOut({
                                type: "stream_event",
                                parent_tool_use_id: null,
                                uuid: randomUUID(),
                                session_id: sessionId,
                                event: {
                                    type: "content_block_delta",
                                    index: 0,
                                    delta: { type: "text_delta", text: reply },
                                },
                            });
                            pushOut({
                                type: "assistant",
                                parent_tool_use_id: null,
                                uuid: endUuid,
                                session_id: sessionId,
                                message: {
                                    id: `msg_${randomUUID()}`,
                                    type: "message",
                                    role: "assistant",
                                    model: "claude-sonnet-4-5",
                                    content: [{ type: "text", text: reply }],
                                    stop_reason: "end_turn",
                                    stop_sequence: null,
                                    usage: { input_tokens: 10, output_tokens: 5 },
                                },
                            });
                            pushOut({
                                type: "result",
                                subtype: "success",
                                is_error: false,
                                duration_ms: 5,
                                duration_api_ms: 4,
                                num_turns: 1,
                                result: reply,
                                stop_reason: "end_turn",
                                total_cost_usd: 0,
                                usage: { input_tokens: 10, output_tokens: 5 },
                                modelUsage: {},
                                permission_denials: [],
                                uuid: randomUUID(),
                                session_id: sessionId,
                            });
                        }
                    })();
                }

                async function* generate(): AsyncGenerator<unknown, void> {
                    while (true) {
                        while (outQueue.length > 0) {
                            yield outQueue.shift();
                        }
                        if (outClosed) return;
                        await new Promise<void>((resolve) => {
                            outWaiter = resolve;
                        });
                    }
                }
                const gen = generate();
                return {
                    next: (...args: [] | [unknown]) => gen.next(...args),
                    return: (value?: void | PromiseLike<void>) => gen.return(value as void),
                    throw: (err?: unknown) => gen.throw(err),
                    [Symbol.asyncIterator]() {
                        return this;
                    },
                    async interrupt() {
                        return undefined;
                    },
                    async setPermissionMode() {},
                    async setModel() {},
                    async applyFlagSettings() {},
                    async supportedCommands() {
                        return [];
                    },
                    async rewindFiles(userMessageId: string, opts?: { dryRun?: boolean }) {
                        record.rewindFilesCalls.push({ userMessageId, dryRun: opts?.dryRun });
                        const snapshot = fileSnapshotsByUserId.get(userMessageId);
                        if (snapshot === undefined) {
                            return { canRewind: false, error: "No snapshot for userMessageId" };
                        }
                        if (opts?.dryRun !== true && workspaceFilePath.length > 0) {
                            await writeFile(workspaceFilePath, snapshot, "utf8");
                        }
                        return {
                            canRewind: true,
                            filesChanged: ["real-claude.txt"],
                            insertions: 1,
                            deletions: 1,
                        };
                    },
                    close() {
                        record.closed = true;
                        closeOut();
                    },
                } as unknown as ReturnType<ClaudeAgentSdkRuntime["query"]>;
            };

            const claudeStateDir = await mkdtemp(join(tmpdir(), "happy-real-claude-state-"));
            let realSession: ClaudeAgentSession | undefined;
            let liveEnv: TestHarnessEnv | undefined;

            const realClaudeProvider = new ClaudeAgentProvider({
                stateDirectory: claudeStateDir,
                environment: () => ({ cwd: liveEnv!.workspaceDir, permissionMode: "auto" }),
                sdk: { query: fakeSdkQuery },
            });
            const originalSession = realClaudeProvider.session.bind(realClaudeProvider);
            const runRequests: SessionRunRequest[] = [];
            let destroyCount = 0;
            realClaudeProvider.session = async (id, options) => {
                const created = await originalSession(id, options);
                realSession = created;
                const origRun = created.run.bind(created);
                created.run = (runCtx, req) => {
                    runRequests.push(req);
                    return origRun(runCtx, req);
                };
                const origDestroy = created.destroy.bind(created);
                created.destroy = async () => {
                    destroyCount += 1;
                    try {
                        await origDestroy();
                    } finally {
                        if (realSession === created) {
                            liveEnv?.setLiveSession(id, undefined);
                        }
                    }
                };
                liveEnv?.setLiveSession(
                    id,
                    makeLiveForeignSession({
                        agentId: id,
                        harnessId: "claude_code",
                        harnessType: "claude-code",
                        providerId: "claude_live",
                        provider: realClaudeProvider,
                        session: created,
                    }),
                );
                return created;
            };

            cleanups.push(async () => {
                await realSession?.destroy();
                await rm(claudeStateDir, { recursive: true, force: true });
            });

            const env = await createTestHarnessEnv({
                extraModels: [
                    {
                        defaultEffort: "medium",
                        effortLevels: ["low", "medium", "high"],
                        id: "claude_live/sonnet",
                        name: "Claude Live",
                        providerId: "claude_live",
                    },
                ],
                extraProviders: [
                    { id: "claude_live", provider: realClaudeProvider, kind: "claude" },
                ],
            });
            liveEnv = env;
            workspaceFilePath = join(env.workspaceDir, "real-claude.txt");
            await writeFile(workspaceFilePath, "initial\n", "utf8");

            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
            });

            // Turn 0 & Turn 1 through real ClaudeAgentSession!
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "turn 0 prompt" }] },
                {
                    provider: "claude_live",
                    model: "claude_live/sonnet",
                    metadata: USER_MESSAGE_ORIGIN_METADATA,
                },
            );
            await agent.waitForIdle();

            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "turn 1 prompt" }] },
                {
                    provider: "claude_live",
                    model: "claude_live/sonnet",
                    metadata: USER_MESSAGE_ORIGIN_METADATA,
                },
            );
            await agent.waitForIdle();

            expect(await readFile(workspaceFilePath, "utf8")).toBe("turn-1\n");
            const cps = await env.harnesses.checkpoints(env.ctx, agent.id);
            expect(cps).toHaveLength(2);
            expect(realSession?.ports.checkpoints?.checkpoints()).toHaveLength(2);

            // 1. Rewind both to Turn 0 (keeps Turn 0, drops Turn 1 in real ClaudeAgentSession
            //    with resetSession: false preserving the warm session), then redo() restores BOTH
            //    disk files AND ClaudeAgentSession + AgentBase context to tip so Turn 2 receives
            //    [Turn 0, Turn 1, "turn 2 after redo"] and resumes natively without resumeSessionAt!
            const rewindTo0 = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: 0,
                scope: "both",
            });
            expect(rewindTo0.ok).toBe(true);
            expect(rewindTo0.filesRewound).toBe(true);
            expect(rewindTo0.conversationRewound).toBe(true);
            expect(rewindTo0.requiresReplay).toBe(false);
            expect(await readFile(workspaceFilePath, "utf8")).toBe("turn-0\n");
            expect(realSession!.ports.checkpoints!.checkpoints()).toHaveLength(1);
            expect(destroyCount).toBe(0);

            const redoAfter0 = await env.harnesses.redo(env.ctx, agent.id);
            expect(redoAfter0.ok).toBe(true);
            expect(redoAfter0.filesRestored).toBe(true);
            expect(redoAfter0.conversationRestored).toBe(true);
            expect(redoAfter0.activeTurnIndex).toBe(1);
            expect(await readFile(workspaceFilePath, "utf8")).toBe("turn-1\n");
            expect(realSession!.ports.checkpoints!.checkpoints()).toHaveLength(2);
            expect(destroyCount).toBe(0);

            // Turn 2 resumes the full tip cleanly (NO resumeSessionAt, NO resumeDropsTurn),
            // passes [Turn 0, Turn 1, "turn 2 after redo"] from AgentBase, and sends ONLY Turn 2!
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "turn 2 after redo" }] },
                {
                    provider: "claude_live",
                    model: "claude_live/sonnet",
                    metadata: USER_MESSAGE_ORIGIN_METADATA,
                },
            );
            await agent.waitForIdle();

            expect(runRequests.at(-1)!.context.messages).toEqual([
                { role: "user", content: [{ type: "text", text: "turn 0 prompt" }] },
                { role: "assistant", content: [{ type: "text", text: "claude-reply-0" }] },
                { role: "user", content: [{ type: "text", text: "turn 1 prompt" }] },
                { role: "assistant", content: [{ type: "text", text: "claude-reply-1" }] },
                { role: "user", content: [{ type: "text", text: "turn 2 after redo" }] },
            ]);
            const turn2Query = queryRecords.at(-1)!;
            expect(turn2Query.options["resume"]).toBe(cps[1]!.nativeSessionId);
            expect(turn2Query.options["resumeSessionAt"]).toBeUndefined();
            expect(turn2Query.options["resumeDropsTurn"]).toBeUndefined();
            expect(turn2Query.inputs.map((i) => i.text)).toEqual(["turn 2 after redo"]);
            expect(await readFile(workspaceFilePath, "utf8")).toBe("turn-2\n");

            // 2. targetTurnIndex: -1 dryRun & real against REAL ClaudeAgentSession:
            //    Claude declines pre-turn-0 native conversation rewind, so HarnessesModule falls
            //    back to replaceContext([], { resetSession: true }) which destroys the stale
            //    session and lets the next turn start fresh with ONLY its new prompt!
            const minusOneDry = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: -1,
                scope: "both",
                dryRun: true,
            });
            expect(minusOneDry.ok).toBe(true);
            expect(minusOneDry.canRewind).toBe(true);
            expect(minusOneDry.fileCoverage).toBe("harness_tracked_tools");
            expect(minusOneDry.requiresReplay).toBe(true);
            expect(turn2Query.rewindFilesCalls.at(-1)).toEqual({
                userMessageId: cps[0]!.nativeUserMessageId,
                dryRun: true,
            });

            const minusOneReal = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: -1,
                scope: "both",
            });
            expect(minusOneReal.ok).toBe(true);
            expect(minusOneReal.filesRewound).toBe(true);
            expect(minusOneReal.conversationRewound).toBe(true);
            expect(minusOneReal.requiresReplay).toBe(true);
            expect(minusOneReal.activeTurnIndex).toBe(-1);
            expect(await readFile(workspaceFilePath, "utf8")).toBe("initial\n");
            expect(destroyCount).toBe(1);
            expect(turn2Query.closed).toBe(true);

            // Sending after -1 opens a fresh Claude session with ONLY ["fresh start"]!
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "fresh start" }] },
                {
                    provider: "claude_live",
                    model: "claude_live/sonnet",
                    metadata: USER_MESSAGE_ORIGIN_METADATA,
                },
            );
            await agent.waitForIdle();
            expect(runRequests.at(-1)!.context.messages).toEqual([
                { role: "user", content: [{ type: "text", text: "fresh start" }] },
            ]);
            const freshQuery = queryRecords.at(-1)!;
            expect(freshQuery.options["resume"]).toBeUndefined();
            expect(freshQuery.inputs.map((i) => i.text)).toEqual([
                expect.stringContaining("fresh start"),
            ]);
        }, 15_000);

        it("falls back to WorkspaceCheckpointStore when a dropped turn crossed harnesses", async () => {
            const env = await createTestHarnessEnv();
            const filePath = join(env.workspaceDir, "fallback-c.txt");
            await writeFile(filePath, "base-c\n", "utf8");

            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
            });
            const session = new FakeHarnessSession(agent.id, []);
            const nativeSpy = vi.fn(
                async (): Promise<HarnessRewindResult> => ({
                    ok: true,
                    canRewind: true,
                    fileCoverage: "harness_tracked_tools",
                    conversationRewound: false,
                    filesRewound: true,
                }),
            );
            session.setPorts({
                rewind: {
                    supports: {
                        conversation: true,
                        files: true,
                        fileCoverage: "harness_tracked_tools",
                        dryRun: true,
                    },
                    rewind: nativeSpy,
                },
                checkpoints: {
                    latestCheckpoint: () => session.latestCheckpointInfo(),
                    checkpoints: () => session.allCheckpointInfos(),
                },
            });
            const live = makeLiveForeignSession({
                agentId: agent.id,
                harnessId: "claude_code",
                harnessType: "claude-code",
                provider: env.provider,
                session,
            });
            env.setLiveSession(agent.id, live);

            // Turn 0 runs on Claude.
            env.provider.pushTurn({
                onRun: async () => {
                    await writeFile(filePath, "c-turn-0\n", "utf8");
                    session.setCheckpoints([
                        {
                            nativeSessionId: "s-c",
                            nativeUserMessageId: "uc-0",
                            nativeTurnEndId: "ec-0",
                            consumed: 1,
                            fingerprint: "fpc-0",
                        },
                    ]);
                },
            });
            await agent.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "c0" }],
            });
            await agent.waitForIdle();

            // Turn 1 runs on Happy harness (live foreign session closed).
            env.setLiveSession(agent.id, undefined);
            env.provider.pushTurn({
                onRun: async () => {
                    await writeFile(filePath, "c-turn-1-happy\n", "utf8");
                },
            });
            await agent.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "c1" }],
            });
            await agent.waitForIdle();

            // Even if Claude re-attaches, dropped turn 1 ran on Happy -> must use workspace_snapshot.
            env.setLiveSession(agent.id, live);
            const cps = await env.harnesses.checkpoints(env.ctx, agent.id);
            const fallback = await env.harnesses.rewind(env.ctx, agent.id, {
                targetCheckpointId: cps[0]!.checkpointId,
                scope: "files",
            });
            expect(nativeSpy).not.toHaveBeenCalled();
            expect(fallback.ok).toBe(true);
            expect(fallback.fileCoverage).toBe("workspace_snapshot");
            expect(await readFile(filePath, "utf8")).toBe("c-turn-0\n");
        }, 15_000);

        it("falls back to WorkspaceCheckpointStore for post-fork lineage", async () => {
            const env = await createTestHarnessEnv();
            const filePath = join(env.workspaceDir, "fallback-d.txt");
            await writeFile(filePath, "base-d\n", "utf8");

            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
            });
            const session = new FakeHarnessSession(agent.id, []);
            const nativeSpy = vi.fn(
                async (): Promise<HarnessRewindResult> => ({
                    ok: true,
                    canRewind: true,
                    fileCoverage: "harness_tracked_tools",
                    conversationRewound: false,
                    filesRewound: true,
                }),
            );
            session.setPorts({
                rewind: {
                    supports: {
                        conversation: true,
                        files: true,
                        fileCoverage: "harness_tracked_tools",
                        dryRun: true,
                    },
                    rewind: nativeSpy,
                },
                checkpoints: {
                    latestCheckpoint: () => session.latestCheckpointInfo(),
                    checkpoints: () => session.allCheckpointInfos(),
                },
            });
            env.setLiveSession(
                agent.id,
                makeLiveForeignSession({
                    agentId: agent.id,
                    harnessId: "claude_code",
                    harnessType: "claude-code",
                    provider: env.provider,
                    session,
                }),
            );

            env.provider.pushTurn({
                onRun: async () => {
                    await writeFile(filePath, "turn-0-d\n", "utf8");
                    session.setCheckpoints([
                        {
                            nativeSessionId: "s-d-forked",
                            nativeUserMessageId: "ud-0",
                            nativeTurnEndId: "ed-0",
                            consumed: 1,
                            fingerprint: "fpd-0",
                            forkedFromSessionId: "s-parent",
                        },
                    ]);
                },
            });
            await agent.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "d0" }],
            });
            await agent.waitForIdle();

            env.provider.pushTurn({
                onRun: async () => {
                    await writeFile(filePath, "turn-1-d\n", "utf8");
                    session.setCheckpoints([
                        {
                            nativeSessionId: "s-d-forked",
                            nativeUserMessageId: "ud-0",
                            nativeTurnEndId: "ed-0",
                            consumed: 1,
                            fingerprint: "fpd-0",
                            forkedFromSessionId: "s-parent",
                        },
                        {
                            nativeSessionId: "s-d-forked",
                            nativeUserMessageId: "ud-1",
                            nativeTurnEndId: "ed-1",
                            consumed: 2,
                            fingerprint: "fpd-1",
                            forkedFromSessionId: "s-parent",
                        },
                    ]);
                },
            });
            await agent.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "d1" }],
            });
            await agent.waitForIdle();

            const cps = await env.harnesses.checkpoints(env.ctx, agent.id);
            const fallback = await env.harnesses.rewind(env.ctx, agent.id, {
                targetCheckpointId: cps[0]!.checkpointId,
                scope: "files",
            });
            expect(nativeSpy).not.toHaveBeenCalled();
            expect(fallback.ok).toBe(true);
            expect(fallback.fileCoverage).toBe("workspace_snapshot");
            expect(await readFile(filePath, "utf8")).toBe("turn-0-d\n");
        }, 15_000);

        it("persists preRewindSnapshotTreeSha for redo without marking checkpoints rewound when native conversation rewind fails during scope: both", async () => {
            const env = await createTestHarnessEnv();
            const filePath = join(env.workspaceDir, "partial.txt");
            await writeFile(filePath, "v0\n", "utf8");

            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
            });
            const session = new FakeHarnessSession(agent.id, []);
            session.setPorts({
                rewind: {
                    supports: {
                        conversation: true,
                        files: true,
                        fileCoverage: "harness_tracked_tools",
                        dryRun: true,
                    },
                    rewind: async (_ctx, req): Promise<HarnessRewindResult> => {
                        if (req.scope === "files") {
                            await writeFile(filePath, "v1\n", "utf8");
                            return {
                                ok: true,
                                canRewind: true,
                                filesChanged: ["partial.txt"],
                                insertions: 1,
                                deletions: 1,
                                fileCoverage: "harness_tracked_tools",
                                conversationRewound: false,
                                filesRewound: true,
                            };
                        }
                        throw new Error("Upstream thread/revert rejected request.");
                    },
                },
                checkpoints: {
                    latestCheckpoint: () => session.latestCheckpointInfo(),
                    checkpoints: () => session.allCheckpointInfos(),
                },
            });
            env.setLiveSession(
                agent.id,
                makeLiveForeignSession({
                    agentId: agent.id,
                    harnessId: "claude_code",
                    harnessType: "claude-code",
                    provider: env.provider,
                    session,
                }),
            );

            env.provider.pushTurn({
                onRun: async () => {
                    await writeFile(filePath, "v1\n", "utf8");
                    session.setCheckpoints([
                        {
                            nativeSessionId: "s-partial",
                            nativeUserMessageId: "up-0",
                            nativeTurnEndId: "ep-0",
                            consumed: 1,
                            fingerprint: "fpp-0",
                        },
                    ]);
                },
            });
            await agent.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "p0" }],
            });
            await agent.waitForIdle();

            env.provider.pushTurn({
                onRun: async () => {
                    await writeFile(filePath, "v2\n", "utf8");
                    session.setCheckpoints([
                        {
                            nativeSessionId: "s-partial",
                            nativeUserMessageId: "up-0",
                            nativeTurnEndId: "ep-0",
                            consumed: 1,
                            fingerprint: "fpp-0",
                        },
                        {
                            nativeSessionId: "s-partial",
                            nativeUserMessageId: "up-1",
                            nativeTurnEndId: "ep-1",
                            consumed: 2,
                            fingerprint: "fpp-1",
                        },
                    ]);
                },
            });
            await agent.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "p1" }],
            });
            await agent.waitForIdle();

            const res = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: 0,
                scope: "both",
            });
            expect(res.ok).toBe(false);
            expect(res.canRewind).toBe(false);
            expect(res.filesRewound).toBe(true);
            expect(res.conversationRewound).toBe(false);
            expect(res.error).toContain("Upstream thread/revert rejected request.");
            expect(res.canRedo).toBe(true);
            expect(res.preRewindSnapshotTreeSha).toMatch(/^[0-9a-f]{40}$/u);
            expect(await readFile(filePath, "utf8")).toBe("v1\n");

            // Conversation checkpoints were NOT marked rewound.
            const cps = await env.harnesses.checkpoints(env.ctx, agent.id);
            expect(cps.every((cp) => !cp.isRewound)).toBe(true);
            expect((await env.harnesses.branchState(env.ctx, agent.id))?.activeTurnIndex).toBe(1);

            // Subsequent redo restores the files cleanly.
            const redone = await env.harnesses.redo(env.ctx, agent.id);
            expect(redone.ok).toBe(true);
            expect(redone.filesRestored).toBe(true);
            expect(redone.conversationRestored).toBe(false);
            expect(await readFile(filePath, "utf8")).toBe("v2\n");
        }, 15_000);

        it("supports files-only rewind preserving activeTurnIndex, files-only redo, and refuses dangling redo targets", async () => {
            const env = await createTestHarnessEnv();
            const filePath = join(env.workspaceDir, "files-only.txt");
            await writeFile(filePath, "v0\n", "utf8");

            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
            });

            env.provider.pushTurn({
                onRun: async () => {
                    await writeFile(filePath, "v1\n", "utf8");
                },
            });
            await agent.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "f0" }],
            });
            await agent.waitForIdle();

            env.provider.pushTurn({
                onRun: async () => {
                    await writeFile(filePath, "v2\n", "utf8");
                },
            });
            await agent.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "f1" }],
            });
            await agent.waitForIdle();

            const rewound = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: 0,
                scope: "files",
            });
            expect(rewound.ok).toBe(true);
            expect(rewound.filesRewound).toBe(true);
            expect(rewound.conversationRewound).toBe(false);
            expect(rewound.activeTurnIndex).toBe(1);
            expect(rewound.canRedo).toBe(true);
            expect(await readFile(filePath, "utf8")).toBe("v1\n");
            expect((await env.harnesses.checkpoints(env.ctx, agent.id))[1]!.isRewound).toBe(false);

            const redone = await env.harnesses.redo(env.ctx, agent.id);
            expect(redone.ok).toBe(true);
            expect(redone.filesRestored).toBe(true);
            expect(redone.conversationRestored).toBe(false);
            expect(redone.activeTurnIndex).toBe(1);
            expect(await readFile(filePath, "utf8")).toBe("v2\n");

            // Dangling redoTargetCheckpointId with no file snapshot must return ok: false (never ok: true).
            const db = new TurnCheckpointDatabase();
            await db.upsertBranchState(env.ctx, {
                agentId: agent.id,
                activeTurnIndex: 0,
                redoTargetCheckpointId: "missing-checkpoint-id",
                updatedAt: Date.now(),
            });
            const danglingRedo = await env.harnesses.redo(env.ctx, agent.id);
            expect(danglingRedo.ok).toBe(false);
            expect(danglingRedo.filesRestored).toBe(false);
            expect(danglingRedo.conversationRestored).toBe(false);
            expect(danglingRedo.error).toMatch(/no longer available/iu);
        }, 15_000);

        it("supports dryRun preview, redo, and discards soft-rewound tail on a diverging turn", async () => {
            const env = await createTestHarnessEnv();
            const fileA = join(env.workspaceDir, "a.txt");
            const fileB = join(env.workspaceDir, "b.txt");
            await writeFile(fileA, "line1\n", "utf8");

            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
            });

            env.provider.pushTurn({
                onRun: async () => {
                    await writeFile(fileA, "line1\nline2\n", "utf8");
                },
            });
            await agent.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "turn 0" }],
            });
            await agent.waitForIdle();

            env.provider.pushTurn({
                onRun: async () => {
                    await writeFile(fileB, "created in turn 1\n", "utf8");
                },
            });
            await agent.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "turn 1" }],
            });
            await agent.waitForIdle();

            const cps = await env.harnesses.checkpoints(env.ctx, agent.id);
            expect(cps).toHaveLength(2);

            // Dry run targeting turn 0 previews reverting turn 1 (removing b.txt, keeping a.txt from turn 0).
            const preview = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: 0,
                scope: "files",
                dryRun: true,
            });
            expect(preview.ok).toBe(true);
            expect(preview.dryRun).toBe(true);
            expect(preview.fileCoverage).toBe("workspace_snapshot");
            expect(preview.filesChanged).toEqual(["b.txt"]);
            expect(await readFile(fileB, "utf8")).toBe("created in turn 1\n");

            // Real rewind both to turn 0 keeps turn 0's edits in a.txt and deletes turn 1's b.txt.
            const rewound = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: 0,
                scope: "both",
            });
            expect(rewound.ok).toBe(true);
            expect(rewound.filesRewound).toBe(true);
            expect(rewound.canRedo).toBe(true);
            expect(await readFile(fileA, "utf8")).toBe("line1\nline2\n");
            await expect(readFile(fileB, "utf8")).rejects.toThrow();

            // Redo brings turn 1's b.txt back.
            const redone = await env.harnesses.redo(env.ctx, agent.id);
            expect(redone.ok).toBe(true);
            expect(redone.filesRestored).toBe(true);
            expect(redone.conversationRestored).toBe(true);
            expect(await readFile(fileA, "utf8")).toBe("line1\nline2\n");
            expect(await readFile(fileB, "utf8")).toBe("created in turn 1\n");

            // Second redo reports nothing left to redo.
            const nothing = await env.harnesses.redo(env.ctx, agent.id);
            expect(nothing.ok).toBe(false);
            expect(nothing.error).toContain("Nothing to redo");

            // Rewind to turn 0 again, fork at the soft-rewound head (omits turn 1), then diverge.
            const rewoundAgain = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: 0,
                scope: "both",
            });
            expect(rewoundAgain.ok).toBe(true);
            expect((await env.harnesses.capabilities(env.ctx, agent.id)).redo).toBe(true);

            const forkedAtRewoundHead = await env.harnesses.fork(env.ctx, agent.id, {
                title: "From Soft Rewind",
            });
            expect(forkedAtRewoundHead.upToCheckpointId).toBe(cps[0]!.checkpointId);
            env.provider.pushTurn({ replyText: "from-rewind-reply" });
            const rewoundChild = await env.system.resolve(env.ctx, forkedAtRewoundHead.agentId);
            await rewoundChild.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "after-rewind-fork" }],
            });
            await rewoundChild.waitForIdle();
            const rewoundChildMsgs = env.provider.sessions
                .get(forkedAtRewoundHead.agentId)!
                .requests[0]!.context.messages.filter((m) => m.role === "user")
                .flatMap((m) => m.content)
                .filter((b) => b.type === "text")
                .map((b) => b.text);
            expect(rewoundChildMsgs).toEqual(["turn 0", "after-rewind-fork"]);

            env.provider.pushTurn({
                onRun: async () => {
                    await writeFile(fileA, "diverged\n", "utf8");
                },
            });
            await agent.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "branch B" }],
            });
            await agent.waitForIdle();

            const afterDiverge = await env.harnesses.checkpoints(env.ctx, agent.id);
            expect(afterDiverge).toHaveLength(2);
            expect(afterDiverge.every((cp) => !cp.isRewound)).toBe(true);
            expect(afterDiverge[1]!.checkpointId).not.toBe(cps[1]!.checkpointId);

            const redoAfterDiverge = await env.harnesses.redo(env.ctx, agent.id);
            expect(redoAfterDiverge.ok).toBe(false);
        }, 15_000);

        it("rejects rewind and redo cleanly while an agent turn is actively running", async () => {
            const env = await createTestHarnessEnv();
            await writeFile(join(env.workspaceDir, "busy.txt"), "v0\n", "utf8");

            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
            });

            env.provider.pushTurn({ replyText: "first" });
            await agent.send(env.ctx, { role: "user", content: [{ type: "text", text: "t0" }] });
            await agent.waitForIdle();

            let releaseTurn!: () => void;
            const turnGate = new Promise<void>((resolve) => {
                releaseTurn = resolve;
            });
            let markStarted!: () => void;
            const turnStarted = new Promise<void>((resolve) => {
                markStarted = resolve;
            });

            env.provider.pushTurn({
                replyText: "second",
                gate: turnGate,
                onStarted: markStarted,
            });
            await agent.send(env.ctx, { role: "user", content: [{ type: "text", text: "t1" }] });
            await turnStarted;

            const busyRewind = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: -1,
                scope: "files",
            });
            expect(busyRewind.ok).toBe(false);
            expect(busyRewind.canRewind).toBe(false);
            expect(busyRewind.error).toMatch(/running|busy/iu);

            const busyRedo = await env.harnesses.redo(env.ctx, agent.id);
            expect(busyRedo.ok).toBe(false);
            expect(busyRedo.error).toMatch(/running|busy/iu);

            releaseTurn();
            await agent.waitForIdle();
        });

        it("returns structured errors instead of throwing when workspace snapshot preview or restore fails on a removed workspace", async () => {
            const env = await createTestHarnessEnv();
            const filePath = join(env.workspaceDir, "gone.txt");
            await writeFile(filePath, "v0\n", "utf8");

            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
            });

            env.provider.pushTurn({
                onRun: async () => {
                    await writeFile(filePath, "v1\n", "utf8");
                },
            });
            await agent.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "t0" }],
            });
            await agent.waitForIdle();

            // Remove the workspace directory from disk.
            await rm(env.workspaceDir, { recursive: true, force: true });

            const dryFail = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: -1,
                scope: "files",
                dryRun: true,
            });
            expect(dryFail.ok).toBe(false);
            expect(dryFail.canRewind).toBe(false);
            expect(dryFail.error).toBeDefined();

            const restoreFail = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: -1,
                scope: "files",
            });
            expect(restoreFail.ok).toBe(false);
            expect(restoreFail.canRewind).toBe(false);
            expect(restoreFail.error).toBeDefined();
        }, 15_000);

        it("rewinds conversation and files atomically in place on Happy's own harness, survives AgentSystemLocal reopen, and excludes abandoned diverged turns", async () => {
            const env1 = await createTestHarnessEnv({ preserveRootDirOnClose: true });
            cleanups.push(async () => {
                await rm(env1.rootDir, { recursive: true, force: true });
            });
            const filePath = join(env1.workspaceDir, "happy-inplace.txt");
            await writeFile(filePath, "v0\n", "utf8");

            const agent1 = await env1.system.create(env1.ctx, {
                modules: { compute: { cwd: env1.workspaceDir } },
            });

            env1.provider.pushTurn({
                replyText: "reply 0",
                onRun: async () => {
                    await writeFile(filePath, "v1\n", "utf8");
                },
            });
            await agent1.send(
                env1.ctx,
                { role: "user", content: [{ type: "text", text: "Turn 0" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent1.waitForIdle();

            env1.provider.pushTurn({
                replyText: "reply 1",
                onRun: async () => {
                    await writeFile(filePath, "v2\n", "utf8");
                },
            });
            await agent1.send(
                env1.ctx,
                { role: "user", content: [{ type: "text", text: "Turn 1" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent1.waitForIdle();

            const firstSession = env1.provider.sessions.get(agent1.id)!;
            expect(firstSession.destroyCount).toBe(0);

            // Happy's own harness does not require foreign session replay on dry-run or real rewind.
            const dry = await env1.harnesses.rewind(env1.ctx, agent1.id, {
                targetTurnIndex: 0,
                scope: "both",
                dryRun: true,
            });
            expect(dry.ok).toBe(true);
            expect(dry.canRewind).toBe(true);
            expect(dry.requiresReplay).toBe(false);

            const rewound = await env1.harnesses.rewind(env1.ctx, agent1.id, {
                targetTurnIndex: 0,
                scope: "both",
            });
            expect(rewound.ok).toBe(true);
            expect(rewound.filesRewound).toBe(true);
            expect(rewound.conversationRewound).toBe(true);
            expect(rewound.requiresReplay).toBe(false);
            expect(rewound.activeTurnIndex).toBe(0);
            expect(await readFile(filePath, "utf8")).toBe("v1\n");
            // Non-native conversation rewind destroys the stale provider session (resetSession: true).
            expect(firstSession.destroyCount).toBe(1);

            const agentId = agent1.id;
            const rootDir = env1.rootDir;
            await env1.close();

            // Reopen a brand-new AgentSystemLocal against the exact same SQLite database.
            const env2 = await createTestHarnessEnv({ existingRootDir: rootDir });
            const agent2 = await env2.system.resolve(env2.ctx, agentId);

            env2.provider.pushTurn({
                replyText: "reply 2B",
                onRun: async () => {
                    await writeFile(filePath, "v2B\n", "utf8");
                },
            });
            await agent2.send(
                env2.ctx,
                { role: "user", content: [{ type: "text", text: "Turn 2" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent2.waitForIdle();

            const reopenedSession = env2.provider.sessions.get(agentId)!;
            expect(reopenedSession.requests[0]!.context.messages).toEqual([
                { role: "user", content: [{ type: "text", text: "Turn 0" }] },
                { role: "assistant", content: [{ type: "text", text: "reply 0" }] },
                { role: "user", content: [{ type: "text", text: "Turn 2" }] },
            ]);

            // Run one more turn ("Turn 3B"), then rewind back to "Turn 2" (turnIndex 1):
            // dead abandoned Turn 1 from before the first rewind MUST NOT leak back into context!
            env2.provider.pushTurn({
                replyText: "reply 3B",
                onRun: async () => {
                    await writeFile(filePath, "v3B\n", "utf8");
                },
            });
            await agent2.send(
                env2.ctx,
                { role: "user", content: [{ type: "text", text: "Turn 3B" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent2.waitForIdle();

            const secondRewind = await env2.harnesses.rewind(env2.ctx, agentId, {
                targetTurnIndex: 1,
                scope: "both",
            });
            expect(secondRewind.ok).toBe(true);
            expect(secondRewind.conversationRewound).toBe(true);
            expect(await readFile(filePath, "utf8")).toBe("v2B\n");

            env2.provider.pushTurn({ replyText: "reply 3C" });
            await agent2.send(
                env2.ctx,
                { role: "user", content: [{ type: "text", text: "Turn 3C" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent2.waitForIdle();

            const latestSession = env2.provider.sessions.get(agentId)!;
            expect(latestSession.requests[0]!.context.messages).toEqual([
                { role: "user", content: [{ type: "text", text: "Turn 0" }] },
                { role: "assistant", content: [{ type: "text", text: "reply 0" }] },
                { role: "user", content: [{ type: "text", text: "Turn 2" }] },
                { role: "assistant", content: [{ type: "text", text: "reply 2B" }] },
                { role: "user", content: [{ type: "text", text: "Turn 3C" }] },
            ]);
        }, 20_000);

        it("rewinds in place to targetTurnIndex: -1 with resetSession: true so the next turn receives only the fresh prompt", async () => {
            const env = await createTestHarnessEnv();
            const filePath = join(env.workspaceDir, "minus-one-happy.txt");
            await writeFile(filePath, "initial\n", "utf8");

            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
            });

            env.provider.pushTurn({
                replyText: "first reply",
                onRun: async () => {
                    await writeFile(filePath, "v1\n", "utf8");
                },
            });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "old prompt 0" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            env.provider.pushTurn({
                replyText: "second reply",
                onRun: async () => {
                    await writeFile(filePath, "v2\n", "utf8");
                },
            });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "old prompt 1" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            const oldSession = env.provider.sessions.get(agent.id)!;
            const rewound = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: -1,
                scope: "both",
            });
            expect(rewound.ok).toBe(true);
            expect(rewound.filesRewound).toBe(true);
            expect(rewound.conversationRewound).toBe(true);
            expect(rewound.requiresReplay).toBe(false);
            expect(rewound.activeTurnIndex).toBe(-1);
            expect(await readFile(filePath, "utf8")).toBe("initial\n");
            expect(oldSession.destroyCount).toBe(1);

            env.provider.pushTurn({ replyText: "fresh reply" });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "fresh start" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            const freshSession = env.provider.sessions.get(agent.id)!;
            expect(freshSession).not.toBe(oldSession);
            expect(freshSession.requests[0]!.context.messages).toEqual([
                { role: "user", content: [{ type: "text", text: "fresh start" }] },
            ]);
        }, 15_000);

        it("rolls back TurnCheckpointDatabase atomically on AgentBusyError and preserves preRewindSnapshotTreeSha for file redo recovery", async () => {
            const env = await createTestHarnessEnv();
            const filePath = join(env.workspaceDir, "atomic.txt");
            await writeFile(filePath, "v0\n", "utf8");

            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
            });

            env.provider.pushTurn({
                replyText: "reply 0",
                onRun: async () => {
                    await writeFile(filePath, "v1\n", "utf8");
                },
            });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "turn 0" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            env.provider.pushTurn({
                replyText: "reply 1",
                onRun: async () => {
                    await writeFile(filePath, "v2\n", "utf8");
                },
            });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "turn 1" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            // 1. Conversation-only rewind: if replaceContext fails with AgentBusyError, SQLite
            //    checkpoints and branch state roll back cleanly with zero drift.
            const busyOnce = vi
                .spyOn(env.system, "replaceContext")
                .mockRejectedValueOnce(new AgentBusyError("Agent became busy mid-rewind."));
            const convBusy = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: 0,
                scope: "conversation",
            });
            expect(busyOnce).toHaveBeenCalledTimes(1);
            expect(convBusy.ok).toBe(false);
            expect(convBusy.canRewind).toBe(false);
            expect(convBusy.conversationRewound).toBe(false);
            expect(convBusy.filesRewound).toBe(false);
            expect(convBusy.error).toContain("Agent became busy mid-rewind.");
            expect(
                (await env.harnesses.checkpoints(env.ctx, agent.id)).every((c) => !c.isRewound),
            ).toBe(true);
            expect((await env.harnesses.branchState(env.ctx, agent.id))?.activeTurnIndex).toBe(1);
            busyOnce.mockRestore();

            // 2. scope: "both" with replaceContext throwing AgentBusyError AFTER files were
            //    already rewound: TurnCheckpointDatabase rolls back (no checkpoints marked rewound),
            //    preRewindSnapshotTreeSha is persisted in recovery state, and /redo restores files!
            const busyAfterFiles = vi
                .spyOn(env.system, "replaceContext")
                .mockRejectedValueOnce(new AgentBusyError("Agent became busy after file rewind."));
            const bothBusy = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: 0,
                scope: "both",
            });
            expect(busyAfterFiles).toHaveBeenCalledTimes(1);
            expect(bothBusy.ok).toBe(false);
            expect(bothBusy.canRewind).toBe(false);
            expect(bothBusy.filesRewound).toBe(true);
            expect(bothBusy.conversationRewound).toBe(false);
            expect(bothBusy.canRedo).toBe(true);
            expect(bothBusy.preRewindSnapshotTreeSha).toMatch(/^[0-9a-f]{40}$/u);
            expect(bothBusy.activeTurnIndex).toBe(1);
            expect(await readFile(filePath, "utf8")).toBe("v1\n");

            const cpsAfterFail = await env.harnesses.checkpoints(env.ctx, agent.id);
            expect(cpsAfterFail.every((cp) => !cp.isRewound)).toBe(true);
            const branchAfterFail = await env.harnesses.branchState(env.ctx, agent.id);
            expect(branchAfterFail?.activeTurnIndex).toBe(1);
            expect(branchAfterFail?.preRewindSnapshotTreeSha).toBe(
                bothBusy.preRewindSnapshotTreeSha,
            );
            busyAfterFiles.mockRestore();

            // /redo immediately recovers the workspace files cleanly.
            const redoneFiles = await env.harnesses.redo(env.ctx, agent.id);
            expect(redoneFiles.ok).toBe(true);
            expect(redoneFiles.filesRestored).toBe(true);
            expect(redoneFiles.conversationRestored).toBe(false);
            expect(await readFile(filePath, "utf8")).toBe("v2\n");

            // 3. Real racing turn arriving during slow native rewindFiles (no mock on AgentBase!):
            //    AgentBase.replaceContext() throws real AgentBusyError, rolling back SQLite!
            let releaseRace!: () => void;
            const raceGate = new Promise<void>((resolve) => {
                releaseRace = resolve;
            });
            let raceStarted!: () => void;
            const raceStartedPromise = new Promise<void>((resolve) => {
                raceStarted = resolve;
            });
            const racingSession = new FakeHarnessSession(agent.id, []);
            racingSession.setPorts({
                rewind: {
                    supports: {
                        conversation: false,
                        files: true,
                        fileCoverage: "harness_tracked_tools",
                        dryRun: true,
                    },
                    rewind: async (_ctx, req): Promise<HarnessRewindResult> => {
                        if (req.scope === "files" && !req.dryRun) {
                            await writeFile(filePath, "v1\n", "utf8");
                            // Race a real turn into AgentBase before HarnessesModule enters Step C!
                            env.provider.pushTurn({
                                replyText: "racing reply",
                                gate: raceGate,
                                onStarted: raceStarted,
                            });
                            await agent.send(
                                env.ctx,
                                { role: "user", content: [{ type: "text", text: "racing turn" }] },
                                { metadata: USER_MESSAGE_ORIGIN_METADATA },
                            );
                            await raceStartedPromise;
                            return {
                                ok: true,
                                canRewind: true,
                                filesChanged: ["atomic.txt"],
                                insertions: 1,
                                deletions: 1,
                                fileCoverage: "harness_tracked_tools",
                                conversationRewound: false,
                                filesRewound: true,
                            };
                        }
                        return {
                            ok: false,
                            canRewind: false,
                            fileCoverage: "none",
                            conversationRewound: false,
                            filesRewound: false,
                        };
                    },
                },
                checkpoints: {
                    latestCheckpoint: () => racingSession.latestCheckpointInfo(),
                    checkpoints: () => racingSession.allCheckpointInfos(),
                },
            });
            env.setLiveSession(
                agent.id,
                makeLiveForeignSession({
                    agentId: agent.id,
                    harnessId: "claude_code",
                    harnessType: "claude-code",
                    provider: env.provider,
                    session: racingSession,
                }),
            );
            // Run Turn 2 on this live harness so native file rewind is eligible for Turn 1 -> Turn 2.
            env.provider.pushTurn({
                replyText: "reply 2",
                onRun: async () => {
                    await writeFile(filePath, "v3\n", "utf8");
                    racingSession.setCheckpoints([
                        {
                            nativeSessionId: "s-race",
                            nativeUserMessageId: "u-race-2",
                            nativeTurnEndId: "e-race-2",
                            consumed: 3,
                            fingerprint: "fp-race-2",
                        },
                    ]);
                },
            });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "turn 2" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            const racedRewind = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: 1,
                scope: "both",
            });
            expect(racedRewind.ok).toBe(false);
            expect(racedRewind.filesRewound).toBe(true);
            expect(racedRewind.conversationRewound).toBe(false);
            expect(racedRewind.canRedo).toBe(true);
            expect(racedRewind.preRewindSnapshotTreeSha).toMatch(/^[0-9a-f]{40}$/u);
            expect(racedRewind.error).toMatch(/busy|pending|queued|running/iu);
            expect(
                (await env.harnesses.checkpoints(env.ctx, agent.id)).every((cp) => !cp.isRewound),
            ).toBe(true);

            releaseRace();
            await agent.waitForIdle();
        }, 20_000);

        it("rewinds cleanly without crashing replaceContext when history contains a partial aborted assistant message with an unanswered client tool_call", async () => {
            const env = await createTestHarnessEnv();
            const agent = await env.system.create(env.ctx, {});

            // Turn 0 records a partial/aborted assistant history record carrying text AND an
            // unanswered client tool_call (no matching tool_result) before cancelling!
            const abortedCallId = createId();
            const abortedMsgId = createId();
            env.provider.pushTurn({
                onRun: async () => {
                    const activeRunId = env.events.activeRunId(agent.id);
                    await env.history.record(env.ctx, agent.id, {
                        recordId: abortedMsgId,
                        role: "assistant",
                        ...(activeRunId === undefined ? {} : { runId: activeRunId }),
                        at: Date.now(),
                        blocks: [
                            { type: "text", text: "Partial before abort" },
                            {
                                type: "tool_call",
                                callId: abortedCallId,
                                name: "Bash",
                                arguments: { command: "sleep 60" },
                            },
                        ],
                    });
                },
                events: [{ type: "done", state: "cancelled" }],
            });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "turn 0" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            const cpsAfter0 = await env.harnesses.checkpoints(env.ctx, agent.id);
            expect(cpsAfter0[0]!.assistantMessageId).toBe(abortedMsgId);

            // Turn 1 completes normally.
            env.provider.pushTurn({ replyText: "turn 1 reply" });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "turn 1" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            // Rewind to Turn 0 (keeping the partial/aborted record with unanswered tool_call).
            const rewound = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: 0,
                scope: "conversation",
            });
            expect(rewound.ok).toBe(true);
            expect(rewound.conversationRewound).toBe(true);
            expect(rewound.activeTurnIndex).toBe(0);

            // Next turn runs cleanly on the sanitized transcript: text preserved, unanswered call omitted!
            env.provider.pushTurn({ replyText: "after partial" });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "turn 2" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            const delivered = env.provider.sessions.get(agent.id)!.requests[0]!.context.messages;
            expect(JSON.stringify(delivered)).not.toContain(abortedCallId);
            expect(delivered).toEqual([
                { role: "user", content: [{ type: "text", text: "turn 0" }] },
                { role: "assistant", content: [{ type: "text", text: "Partial before abort" }] },
                { role: "user", content: [{ type: "text", text: "turn 2" }] },
            ]);
        }, 15_000);

        it("sanitizes SessionMessage lists for Agent.replaceContext() stripping tool_call_request, filtering unanswered/duplicate client calls, and preserving server tool calls", async () => {
            const env = await createTestHarnessEnv();
            const agent = await env.system.create(env.ctx, {});

            const answeredClientCallId = createId();
            const unansweredClientCallId = createId();
            const serverCallId = createId();
            const orphanResultId = createId();

            const dirty: SessionMessage[] = [
                {
                    role: "system",
                    content: [
                        { type: "text", text: "System note" },
                        { type: "tool_call_request", name: "Bash", arguments: { cmd: "ls" } },
                    ],
                },
                {
                    role: "user",
                    content: [
                        { type: "text", text: "Run checks" },
                        { type: "tool_call_request", name: "Read", arguments: { path: "a.ts" } },
                    ],
                },
                {
                    role: "assistant",
                    content: [
                        { type: "text", text: "Searching and reading." },
                        {
                            type: "tool_call",
                            callId: serverCallId,
                            name: "web_search",
                            arguments: '{"query":"happy"}',
                            server: true,
                        },
                        {
                            type: "tool_result",
                            callId: serverCallId,
                            content: [{ type: "text", text: "search result" }],
                        },
                        {
                            type: "tool_call",
                            callId: answeredClientCallId,
                            name: "Read",
                            arguments: '{"path":"a.ts"}',
                        },
                        {
                            type: "tool_call",
                            callId: answeredClientCallId, // duplicate client call -> must be dropped
                            name: "Read",
                            arguments: '{"path":"a.ts"}',
                        },
                        {
                            type: "tool_call",
                            callId: unansweredClientCallId, // unanswered client call -> must be dropped
                            name: "Bash",
                            arguments: '{"cmd":"sleep 60"}',
                        },
                    ],
                },
                {
                    role: "tool",
                    callId: answeredClientCallId,
                    content: [{ type: "text", text: "file body" }],
                },
                {
                    role: "tool",
                    callId: answeredClientCallId, // duplicate tool result -> must be dropped
                    content: [{ type: "text", text: "duplicate body" }],
                },
                {
                    role: "tool",
                    callId: orphanResultId, // orphan tool result -> must be dropped
                    content: [{ type: "text", text: "orphan" }],
                },
            ];

            const sanitized = sanitizeSessionMessagesForContext(dirty);
            expect(sanitized).toEqual([
                { role: "system", content: [{ type: "text", text: "System note" }] },
                { role: "user", content: [{ type: "text", text: "Run checks" }] },
                {
                    role: "assistant",
                    content: [
                        { type: "text", text: "Searching and reading." },
                        {
                            type: "tool_call",
                            callId: serverCallId,
                            name: "web_search",
                            arguments: '{"query":"happy"}',
                            server: true,
                        },
                        {
                            type: "tool_result",
                            callId: serverCallId,
                            content: [{ type: "text", text: "search result" }],
                        },
                        {
                            type: "tool_call",
                            callId: answeredClientCallId,
                            name: "Read",
                            arguments: '{"path":"a.ts"}',
                        },
                    ],
                },
                {
                    role: "tool",
                    callId: answeredClientCallId,
                    content: [{ type: "text", text: "file body" }],
                },
            ]);

            // Proves AgentBase's cloneValidatedContextMessages accepts the sanitized list cleanly!
            await agent.replaceContext(env.ctx, sanitized, { resetSession: true });
            env.provider.pushTurn({ replyText: "verified" });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "continue" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            const delivered = env.provider.sessions.get(agent.id)!.requests[0]!.context.messages;
            expect(delivered).toHaveLength(5);
            expect(delivered[2]).toMatchObject({
                role: "assistant",
                content: [
                    { type: "text", text: "Searching and reading." },
                    { type: "tool_call", name: "web_search", server: true },
                    { type: "tool_result", content: [{ type: "text", text: "search result" }] },
                    { type: "tool_call", name: "Read" },
                ],
            });
        }, 15_000);

        it("reports dry-run requiresReplay=true on a live foreign harness without native conversation rewind and resets its ForeignSessionLedger on commit", async () => {
            const env = await createTestHarnessEnv();
            const filePath = join(env.workspaceDir, "acp.txt");
            await writeFile(filePath, "v0\n", "utf8");

            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
            });
            // Live ACP-style foreign session with NO RewindPort.
            const acpSession = new FakeHarnessSession(agent.id, []);
            env.setLiveSession(
                agent.id,
                makeLiveForeignSession({
                    agentId: agent.id,
                    harnessId: "opencode",
                    harnessType: "opencode",
                    provider: env.provider,
                    session: acpSession,
                }),
            );

            env.provider.pushTurn({
                replyText: "acp reply 0",
                onRun: async () => {
                    await writeFile(filePath, "v1\n", "utf8");
                },
            });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "acp turn 0" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            env.provider.pushTurn({
                replyText: "acp reply 1",
                onRun: async () => {
                    await writeFile(filePath, "v2\n", "utf8");
                },
            });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "acp turn 1" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            // Prime a persisted ForeignSessionLedger for this opencode route.
            const stateDir = join(
                env.config.configuration.paths.agentHome,
                "foreign-agents",
                "opencode",
                DEFAULT_MODEL.providerId,
            );
            const ledger = new ForeignSessionLedger(stateDir, agent.id);
            await ledger.recordTurn({
                nativeSessionId: "opencode-sess-1",
                cwd: env.workspaceDir,
                consumed: 2,
                fingerprint: transcriptFingerprint([
                    { role: "user", content: [{ type: "text", text: "acp turn 0" }] },
                    { role: "user", content: [{ type: "text", text: "acp turn 1" }] },
                ]),
            });
            expect(await ledger.load()).toBeDefined();

            // Dry-run reports requiresReplay: true for live foreign harness without native rewind.
            const dryConv = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: 0,
                scope: "conversation",
                dryRun: true,
            });
            expect(dryConv.ok).toBe(true);
            expect(dryConv.canRewind).toBe(true);
            expect(dryConv.requiresReplay).toBe(true);

            const dryBoth = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: 0,
                scope: "both",
                dryRun: true,
            });
            expect(dryBoth.ok).toBe(true);
            expect(dryBoth.canRewind).toBe(true);
            expect(dryBoth.requiresReplay).toBe(true);
            expect(dryBoth.fileCoverage).toBe("workspace_snapshot");

            // Real rewind replaces AgentBase context in place, resets session, and clears stale ledger!
            const rewound = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: 0,
                scope: "both",
            });
            expect(rewound.ok).toBe(true);
            expect(rewound.filesRewound).toBe(true);
            expect(rewound.conversationRewound).toBe(true);
            expect(rewound.requiresReplay).toBe(true);
            expect(await readFile(filePath, "utf8")).toBe("v1\n");
            expect(await ledger.load()).toBeUndefined();
        }, 15_000);

        it("reports requiresReplay=true and clears all on-disk ForeignSessionLedger files on cold-restarted rewind and redo", async () => {
            const env = await createTestHarnessEnv();
            const filePath = join(env.workspaceDir, "cold-foreign.txt");
            await writeFile(filePath, "v0\n", "utf8");

            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
            });

            const claudeSession = new FakeHarnessSession(agent.id, []);
            claudeSession.setPorts({
                checkpoints: {
                    latestCheckpoint: () => claudeSession.latestCheckpointInfo(),
                    checkpoints: () => claudeSession.allCheckpointInfos(),
                },
            });
            env.setLiveSession(
                agent.id,
                makeLiveForeignSession({
                    agentId: agent.id,
                    harnessId: "claude_code",
                    harnessType: "claude-code",
                    provider: env.provider,
                    session: claudeSession,
                }),
            );

            env.provider.pushTurn({
                replyText: "cold reply 0",
                onRun: async () => {
                    await writeFile(filePath, "v1\n", "utf8");
                    claudeSession.setCheckpoints([
                        {
                            nativeSessionId: "cold-sess-1",
                            nativeUserMessageId: "cu-0",
                            nativeTurnEndId: "ce-0",
                            consumed: 1,
                            fingerprint: "cfp-0",
                        },
                    ]);
                },
            });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "cold turn 0" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            env.provider.pushTurn({
                replyText: "cold reply 1",
                onRun: async () => {
                    await writeFile(filePath, "v2\n", "utf8");
                    claudeSession.setCheckpoints([
                        {
                            nativeSessionId: "cold-sess-1",
                            nativeUserMessageId: "cu-0",
                            nativeTurnEndId: "ce-0",
                            consumed: 1,
                            fingerprint: "cfp-0",
                        },
                        {
                            nativeSessionId: "cold-sess-1",
                            nativeUserMessageId: "cu-1",
                            nativeTurnEndId: "ce-1",
                            consumed: 2,
                            fingerprint: "cfp-1",
                        },
                    ]);
                },
            });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "cold turn 1" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            // Write stale on-disk ledgers for BOTH claude_code/test AND a second cross-harness codex_cli route.
            const claudeStateDir = join(
                env.config.configuration.paths.agentHome,
                "foreign-agents",
                "claude_code",
                DEFAULT_MODEL.providerId,
            );
            const codexStateDir = join(
                env.config.configuration.paths.agentHome,
                "foreign-agents",
                "codex_cli",
            );
            const claudeLedger = new ForeignSessionLedger(claudeStateDir, agent.id);
            const codexLedger = new ForeignSessionLedger(codexStateDir, agent.id);
            const fp = transcriptFingerprint([
                { role: "user", content: [{ type: "text", text: "cold turn 0" }] },
                { role: "user", content: [{ type: "text", text: "cold turn 1" }] },
            ]);
            await claudeLedger.recordTurn({
                nativeSessionId: "cold-sess-1",
                cwd: env.workspaceDir,
                consumed: 2,
                fingerprint: fp,
            });
            await codexLedger.recordTurn({
                nativeSessionId: "cold-codex-1",
                cwd: env.workspaceDir,
                consumed: 2,
                fingerprint: fp,
            });

            // Simulate daemon cold restart: liveForeignSession(agentId) is now undefined!
            env.setLiveSession(agent.id, undefined);

            const dryConv = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: 0,
                scope: "conversation",
                dryRun: true,
            });
            expect(dryConv.ok).toBe(true);
            expect(dryConv.canRewind).toBe(true);
            expect(dryConv.requiresReplay).toBe(true);

            const dryBoth = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: 0,
                scope: "both",
                dryRun: true,
            });
            expect(dryBoth.ok).toBe(true);
            expect(dryBoth.canRewind).toBe(true);
            expect(dryBoth.requiresReplay).toBe(true);

            // Cold rewind reports requiresReplay: true AND clears ALL stale foreign ledgers on disk!
            const rewound = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: 0,
                scope: "both",
            });
            expect(rewound.ok).toBe(true);
            expect(rewound.filesRewound).toBe(true);
            expect(rewound.conversationRewound).toBe(true);
            expect(rewound.requiresReplay).toBe(true);
            expect(await readFile(filePath, "utf8")).toBe("v1\n");
            expect(await claudeLedger.load()).toBeUndefined();
            expect(await codexLedger.load()).toBeUndefined();

            // Re-prime a stale ledger while still cold, then verify cold redo() ALSO clears it!
            await claudeLedger.recordTurn({
                nativeSessionId: "cold-sess-stale-after-rewind",
                cwd: env.workspaceDir,
                consumed: 1,
                fingerprint: transcriptFingerprint([
                    { role: "user", content: [{ type: "text", text: "cold turn 0" }] },
                ]),
            });
            expect(await claudeLedger.load()).toBeDefined();

            const redone = await env.harnesses.redo(env.ctx, agent.id);
            expect(redone.ok).toBe(true);
            expect(redone.filesRestored).toBe(true);
            expect(redone.conversationRestored).toBe(true);
            expect(await readFile(filePath, "utf8")).toBe("v2\n");
            expect(await claudeLedger.load()).toBeUndefined();
        }, 15_000);

        it("preserves all runs from a mid-turn steered multi-run turn on rewind and fork via HistoryRecord.position intervals while excluding diverged turns", async () => {
            const env = await createTestHarnessEnv();
            const agent = await env.system.create(env.ctx, {});

            // Turn 0: inference 1 receives initial prompt (run R0); mid-turn person-originated
            // steer opens a SECOND run (R1) inside the SAME AgentBase turn!
            let steered = false;
            env.provider.pushTurn({
                replyText: "part 1 before steer",
                onRun: async () => {
                    if (!steered) {
                        steered = true;
                        await agent.steer(
                            env.ctx,
                            { role: "user", content: [{ type: "text", text: "mid-turn steer" }] },
                            { metadata: USER_MESSAGE_ORIGIN_METADATA },
                        );
                    }
                },
            });
            env.provider.pushTurn({ replyText: "part 2 after steer" });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "turn 0 start" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            // Verify Turn 0 actually produced TWO distinct runIds in HistoryModule AND ONE checkpoint
            // whose contiguous [historyStartPosition, historyEndPosition] covers BOTH runs!
            const historyAfter0 = await env.history.read(env.ctx, agent.id, {
                from: "start",
                limit: 50,
            });
            const distinctRunIds = new Set(
                historyAfter0.messages.map((r) => r.message.runId).filter(Boolean),
            );
            expect(distinctRunIds.size).toBe(2);

            const cpsAfter0 = await env.harnesses.checkpoints(env.ctx, agent.id);
            expect(cpsAfter0).toHaveLength(1);
            expect(cpsAfter0[0]!.historyStartPosition).toBe(0);
            expect(cpsAfter0[0]!.historyEndPosition).toBe(historyAfter0.messages.at(-1)!.position);

            // Turn 1 (branch A, which will be rewound and superseded).
            env.provider.pushTurn({ replyText: "branch A reply" });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "turn 1 branch A" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            // Fork at Turn 0 MUST preserve BOTH R0 ("turn 0 start", "part 1 before steer")
            // AND R1 ("mid-turn steer", "part 2 after steer")!
            const forkedAt0 = await env.harnesses.fork(env.ctx, agent.id, { upToTurnIndex: 0 });
            const forkedChild = await env.system.resolve(env.ctx, forkedAt0.agentId);
            env.provider.pushTurn({ replyText: "fork reply" });
            await forkedChild.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "fork follow up" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await forkedChild.waitForIdle();
            expect(
                env.provider.sessions.get(forkedAt0.agentId)!.requests[0]!.context.messages,
            ).toEqual([
                { role: "user", content: [{ type: "text", text: "turn 0 start" }] },
                { role: "assistant", content: [{ type: "text", text: "part 1 before steer" }] },
                { role: "user", content: [{ type: "text", text: "mid-turn steer" }] },
                { role: "assistant", content: [{ type: "text", text: "part 2 after steer" }] },
                { role: "user", content: [{ type: "text", text: "fork follow up" }] },
            ]);

            // Rewind to Turn 0 MUST preserve BOTH R0 and R1!
            const rewoundTo0 = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: 0,
                scope: "conversation",
            });
            expect(rewoundTo0.ok).toBe(true);
            expect(rewoundTo0.conversationRewound).toBe(true);

            // Diverge with Turn 1B and Turn 2B, then rewind to Turn 1B:
            // BOTH R0+R1 from Turn 0 AND Turn 1B survive, while abandoned Turn 1A is excluded!
            env.provider.pushTurn({ replyText: "branch B reply 1" });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "turn 1 branch B" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            env.provider.pushTurn({ replyText: "branch B reply 2" });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "turn 2 branch B" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            const rewoundTo1B = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: 1,
                scope: "conversation",
            });
            expect(rewoundTo1B.ok).toBe(true);

            env.provider.pushTurn({ replyText: "branch C reply" });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "turn 2 branch C" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            expect(env.provider.sessions.get(agent.id)!.requests[0]!.context.messages).toEqual([
                { role: "user", content: [{ type: "text", text: "turn 0 start" }] },
                { role: "assistant", content: [{ type: "text", text: "part 1 before steer" }] },
                { role: "user", content: [{ type: "text", text: "mid-turn steer" }] },
                { role: "assistant", content: [{ type: "text", text: "part 2 after steer" }] },
                { role: "user", content: [{ type: "text", text: "turn 1 branch B" }] },
                { role: "assistant", content: [{ type: "text", text: "branch B reply 1" }] },
                { role: "user", content: [{ type: "text", text: "turn 2 branch C" }] },
            ]);
        }, 20_000);

        it("preserves durable initialContext seed across rewind(0), rewind(-1), redo(), and nested fork() on forked and imported agents", async () => {
            const env = await createTestHarnessEnv();
            const parentAgent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
            });

            // Agent A runs Parent Turn 0 + Parent Turn 1.
            env.provider.pushTurn({ replyText: "parent reply 0" });
            await parentAgent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "parent turn 0" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await parentAgent.waitForIdle();

            env.provider.pushTurn({ replyText: "parent reply 1" });
            await parentAgent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "parent turn 1" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await parentAgent.waitForIdle();

            // Fork Agent A -> Agent B (persists parent turns as durable initialContext seed!).
            const forkB = await env.harnesses.fork(env.ctx, parentAgent.id, { title: "Child B" });
            const agentB = await env.system.resolve(env.ctx, forkB.agentId);

            // Agent B runs Child Turn 0 + Child Turn 1.
            env.provider.pushTurn({ replyText: "child reply 0" });
            await agentB.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "child turn 0" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agentB.waitForIdle();

            env.provider.pushTurn({ replyText: "child reply 1" });
            await agentB.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "child turn 1" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agentB.waitForIdle();

            // Rewind Agent B to Turn 0 -> keeps [Parent 0, Parent 1, Child 0]!
            const bRewind0 = await env.harnesses.rewind(env.ctx, agentB.id, {
                targetTurnIndex: 0,
                scope: "conversation",
            });
            expect(bRewind0.ok).toBe(true);

            // Nested fork Agent B (at rewound Turn 0) -> Agent C preserves Parent 0, Parent 1, Child 0!
            const forkC = await env.harnesses.fork(env.ctx, agentB.id, { title: "Grandchild C" });
            const agentC = await env.system.resolve(env.ctx, forkC.agentId);
            env.provider.pushTurn({ replyText: "grandchild reply" });
            await agentC.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "grandchild turn 0" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agentC.waitForIdle();
            expect(env.provider.sessions.get(agentC.id)!.requests[0]!.context.messages).toEqual([
                { role: "user", content: [{ type: "text", text: "parent turn 0" }] },
                { role: "assistant", content: [{ type: "text", text: "parent reply 0" }] },
                { role: "user", content: [{ type: "text", text: "parent turn 1" }] },
                { role: "assistant", content: [{ type: "text", text: "parent reply 1" }] },
                { role: "user", content: [{ type: "text", text: "child turn 0" }] },
                { role: "assistant", content: [{ type: "text", text: "child reply 0" }] },
                { role: "user", content: [{ type: "text", text: "grandchild turn 0" }] },
            ]);

            // Redo Agent B -> restores [Parent 0, Parent 1, Child 0, Child 1]!
            const bRedo = await env.harnesses.redo(env.ctx, agentB.id);
            expect(bRedo.ok).toBe(true);
            expect(bRedo.conversationRestored).toBe(true);

            // Rewind Agent B to -1 -> restores [Parent 0, Parent 1] (NOT []!)!
            const bRewindMinus1 = await env.harnesses.rewind(env.ctx, agentB.id, {
                targetTurnIndex: -1,
                scope: "conversation",
            });
            expect(bRewindMinus1.ok).toBe(true);
            expect(bRewindMinus1.activeTurnIndex).toBe(-1);

            env.provider.pushTurn({ replyText: "child retry reply" });
            await agentB.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "child fresh retry" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agentB.waitForIdle();
            expect(env.provider.sessions.get(agentB.id)!.requests[0]!.context.messages).toEqual([
                { role: "user", content: [{ type: "text", text: "parent turn 0" }] },
                { role: "assistant", content: [{ type: "text", text: "parent reply 0" }] },
                { role: "user", content: [{ type: "text", text: "parent turn 1" }] },
                { role: "assistant", content: [{ type: "text", text: "parent reply 1" }] },
                { role: "user", content: [{ type: "text", text: "child fresh retry" }] },
            ]);

            // External session import preserves imported transcript across rewind(0) and rewind(-1)!
            const externalTranscript: ExternalSessionTranscript = {
                summary: {
                    id: "ext-seed-1",
                    cwd: env.workspaceDir,
                    title: "Imported Seed",
                    updatedAt: 1_700_000_000_000,
                    createdAt: 1_699_999_000_000,
                    messageCount: 2,
                },
                messages: [
                    { role: "user", content: [{ type: "text", text: "imported question" }] },
                    { role: "assistant", content: [{ type: "text", text: "imported answer" }] },
                ],
            };
            const fakeExternalProvider = new FakeHarnessProvider([], {
                externalSessions: {
                    list: async () => ({ sessions: [externalTranscript.summary] }),
                    read: async (_ctx, id) =>
                        id === "ext-seed-1" ? externalTranscript : undefined,
                },
            });
            vi.spyOn(env.config, "createForeignProviderForRoute").mockReturnValue({
                route: { harnessId: "claude_code", providerId: "claude" } as never,
                provider: fakeExternalProvider,
            });

            const imported = await env.harnesses.importExternalSession(
                env.ctx,
                "claude_code",
                "ext-seed-1",
                { cwd: env.workspaceDir },
            );
            const importedAgent = await env.system.resolve(env.ctx, imported.agentId);

            env.provider.pushTurn({ replyText: "local reply 0" });
            await importedAgent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "local turn 0" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await importedAgent.waitForIdle();

            env.provider.pushTurn({ replyText: "local reply 1" });
            await importedAgent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "local turn 1" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await importedAgent.waitForIdle();

            const impRewind0 = await env.harnesses.rewind(env.ctx, importedAgent.id, {
                targetTurnIndex: 0,
                scope: "conversation",
            });
            expect(impRewind0.ok).toBe(true);

            env.provider.pushTurn({ replyText: "after import rewind" });
            await importedAgent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "follow up after rewind" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await importedAgent.waitForIdle();

            expect(
                env.provider.sessions.get(importedAgent.id)!.requests[0]!.context.messages,
            ).toEqual([
                { role: "user", content: [{ type: "text", text: "imported question" }] },
                { role: "assistant", content: [{ type: "text", text: "imported answer" }] },
                { role: "user", content: [{ type: "text", text: "local turn 0" }] },
                { role: "assistant", content: [{ type: "text", text: "local reply 0" }] },
                { role: "user", content: [{ type: "text", text: "follow up after rewind" }] },
            ]);
        }, 20_000);

        it("strictly scopes 1-step redo to the latest rewind across mixed-scope consecutive rewinds (both -> conversation -> redo, both -> files -> redo)", async () => {
            const env = await createTestHarnessEnv();
            const filePath = join(env.workspaceDir, "mixed-scope.txt");
            await writeFile(filePath, "v0\n", "utf8");

            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
            });

            for (const [idx, val] of [
                [0, "v1\n"],
                [1, "v2\n"],
                [2, "v3\n"],
            ] as const) {
                env.provider.pushTurn({
                    replyText: `reply ${idx}`,
                    onRun: async () => {
                        await writeFile(filePath, val, "utf8");
                    },
                });
                await agent.send(
                    env.ctx,
                    { role: "user", content: [{ type: "text", text: `turn ${idx}` }] },
                    { metadata: USER_MESSAGE_ORIGIN_METADATA },
                );
                await agent.waitForIdle();
            }

            // Rewind 1: both to Turn 1 -> disk is v2, active turn is 1, redo points to Turn 2 + v3.
            const r1 = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: 1,
                scope: "both",
            });
            expect(r1.ok).toBe(true);
            expect(await readFile(filePath, "utf8")).toBe("v2\n");

            // Rewind 2: conversation-only to Turn 0 -> MUST clear stale v3 preRewindSnapshotTreeSha!
            const r2 = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: 0,
                scope: "conversation",
            });
            expect(r2.ok).toBe(true);
            expect(r2.filesRewound).toBe(false);
            expect(r2.conversationRewound).toBe(true);
            expect(r2.preRewindSnapshotTreeSha).toBeUndefined();
            expect(await readFile(filePath, "utf8")).toBe("v2\n");

            // Redo restores ONLY conversation to Turn 1 and MUST NOT overwrite disk with stale v3!
            const redoAfterConv = await env.harnesses.redo(env.ctx, agent.id);
            expect(redoAfterConv.ok).toBe(true);
            expect(redoAfterConv.filesRestored).toBe(false);
            expect(redoAfterConv.conversationRestored).toBe(true);
            expect(redoAfterConv.activeTurnIndex).toBe(1);
            expect(await readFile(filePath, "utf8")).toBe("v2\n");

            // Now test reverse: Rewind 3 (conversation-only to Turn 0) -> Rewind 4 (files-only to Turn 0):
            // files-only rewind MUST clear stale redoTargetCheckpointId!
            const r3 = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: 0,
                scope: "conversation",
            });
            expect(r3.ok).toBe(true);
            expect(r3.activeTurnIndex).toBe(0);

            // Rewind 4: files-only to -1 (reverts disk from v2 -> v0) while active turn stays 0.
            const r4 = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: -1,
                scope: "files",
            });
            expect(r4.ok).toBe(true);
            expect(r4.filesRewound).toBe(true);
            expect(r4.conversationRewound).toBe(false);
            expect(await readFile(filePath, "utf8")).toBe("v0\n");

            // Redo restores ONLY files (v0 -> v2) and keeps conversation at Turn 0!
            const redoAfterFiles = await env.harnesses.redo(env.ctx, agent.id);
            expect(redoAfterFiles.ok).toBe(true);
            expect(redoAfterFiles.filesRestored).toBe(true);
            expect(redoAfterFiles.conversationRestored).toBe(false);
            expect(redoAfterFiles.activeTurnIndex).toBe(0);
            expect(await readFile(filePath, "utf8")).toBe("v2\n");
        }, 20_000);

        it("rolls back disk files and compensates native conversation restore when redo replaceContext fails, keeping redo cleanly retryable", async () => {
            const env = await createTestHarnessEnv();
            const filePath = join(env.workspaceDir, "redo-rollback.txt");
            await writeFile(filePath, "v0\n", "utf8");

            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
            });

            const nativeCalls: HarnessRewindRequest[] = [];
            const foreignSession = new FakeHarnessSession(agent.id, []);
            foreignSession.setPorts({
                rewind: {
                    supports: {
                        conversation: true,
                        files: false,
                        fileCoverage: "none",
                        dryRun: false,
                    },
                    rewind: async (_ctx, req): Promise<HarnessRewindResult> => {
                        nativeCalls.push(req);
                        return {
                            ok: true,
                            canRewind: true,
                            fileCoverage: "none",
                            conversationRewound: true,
                            filesRewound: false,
                        };
                    },
                },
                checkpoints: {
                    latestCheckpoint: () => foreignSession.latestCheckpointInfo(),
                    checkpoints: () => foreignSession.allCheckpointInfos(),
                },
            });
            env.setLiveSession(
                agent.id,
                makeLiveForeignSession({
                    agentId: agent.id,
                    harnessId: "claude_code",
                    harnessType: "claude-code",
                    provider: env.provider,
                    session: foreignSession,
                }),
            );

            env.provider.pushTurn({
                replyText: "r0",
                onRun: async () => {
                    await writeFile(filePath, "v1\n", "utf8");
                    foreignSession.setCheckpoints([
                        {
                            nativeSessionId: "sess-comp",
                            nativeUserMessageId: "u-c0",
                            nativeTurnEndId: "e-c0",
                            consumed: 1,
                            fingerprint: "fp-c0",
                        },
                    ]);
                },
            });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "t0" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            env.provider.pushTurn({
                replyText: "r1",
                onRun: async () => {
                    await writeFile(filePath, "v2\n", "utf8");
                    foreignSession.setCheckpoints([
                        {
                            nativeSessionId: "sess-comp",
                            nativeUserMessageId: "u-c0",
                            nativeTurnEndId: "e-c0",
                            consumed: 1,
                            fingerprint: "fp-c0",
                        },
                        {
                            nativeSessionId: "sess-comp",
                            nativeUserMessageId: "u-c1",
                            nativeTurnEndId: "e-c1",
                            consumed: 2,
                            fingerprint: "fp-c1",
                        },
                    ]);
                },
            });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "t1" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            // 1. Rewind replaceContext failure after native conversation rewind triggers
            //    best-effort compensating native rewind back to Turn 1!
            const rewindBusySpy = vi
                .spyOn(env.system, "replaceContext")
                .mockRejectedValueOnce(new AgentBusyError("Busy during rewind tx."));
            const failedRewind = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: 0,
                scope: "conversation",
            });
            expect(failedRewind.ok).toBe(false);
            expect(nativeCalls).toHaveLength(2);
            expect(nativeCalls[0]!.nativeTurnEndId).toBe("e-c0");
            expect(nativeCalls[1]!.nativeTurnEndId).toBe("e-c1");
            rewindBusySpy.mockRestore();

            // 2. Real rewind(0, "both") succeeds: disk is v1, activeTurnIndex is 0.
            nativeCalls.length = 0;
            const rewound = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: 0,
                scope: "both",
            });
            expect(rewound.ok).toBe(true);
            expect(await readFile(filePath, "utf8")).toBe("v1\n");

            // 3. Redo fails inside replaceContext AFTER files were restored to v2 and native
            //    conversation restored to e-c1: #redoLocked rolls disk BACK to v1, sends
            //    compensating native rewind back to e-c0, keeps branchState intact, and reports
            //    filesRestored: false so /redo remains cleanly retryable!
            nativeCalls.length = 0;
            const redoBusySpy = vi
                .spyOn(env.system, "replaceContext")
                .mockRejectedValueOnce(new AgentBusyError("Busy during redo tx."));
            const failedRedo = await env.harnesses.redo(env.ctx, agent.id);
            expect(failedRedo.ok).toBe(false);
            expect(failedRedo.filesRestored).toBe(false);
            expect(failedRedo.conversationRestored).toBe(false);
            expect(failedRedo.activeTurnIndex).toBe(0);
            expect(await readFile(filePath, "utf8")).toBe("v1\n");
            expect(nativeCalls).toHaveLength(2);
            expect(nativeCalls[0]!.nativeTurnEndId).toBe("e-c1");
            expect(nativeCalls[1]!.nativeTurnEndId).toBe("e-c0");

            const branchAfterFailedRedo = await env.harnesses.branchState(env.ctx, agent.id);
            expect(branchAfterFailedRedo?.activeTurnIndex).toBe(0);
            expect(branchAfterFailedRedo?.redoTargetCheckpointId).toBeDefined();
            expect(branchAfterFailedRedo?.preRewindSnapshotTreeSha).toBeDefined();
            redoBusySpy.mockRestore();

            // 4. Retrying redo() now succeeds cleanly: restores disk to v2 AND conversation to Turn 1!
            const retriedRedo = await env.harnesses.redo(env.ctx, agent.id);
            expect(retriedRedo.ok).toBe(true);
            expect(retriedRedo.filesRestored).toBe(true);
            expect(retriedRedo.conversationRestored).toBe(true);
            expect(retriedRedo.activeTurnIndex).toBe(1);
            expect(await readFile(filePath, "utf8")).toBe("v2\n");

            env.provider.pushTurn({ replyText: "after retry redo" });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "t2" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();
            expect(env.provider.sessions.get(agent.id)!.requests.at(-1)!.context.messages).toEqual([
                { role: "user", content: [{ type: "text", text: "t0" }] },
                { role: "assistant", content: [{ type: "text", text: "r0" }] },
                { role: "user", content: [{ type: "text", text: "t1" }] },
                { role: "assistant", content: [{ type: "text", text: "r1" }] },
                { role: "user", content: [{ type: "text", text: "t2" }] },
            ]);
        }, 20_000);

        it("excludes legacy 001 checkpoint records (including pos 1) after rewind(-1) and mixed legacy+modern branching", async () => {
            const env = await createTestHarnessEnv();
            const store = new TurnCheckpointDatabase();

            // Subcase A: ID-less legacy 001 checkpoint (no historyStartPosition/historyEndPosition,
            // no userMessageId/assistantMessageId/runId, no branchState.historyHighWaterPosition)
            // -> rewind(-1) -> Turn 0B -> Turn 1B -> rewind(0) & fork(0) MUST exclude legacy pos 0..1!
            const agentA = await env.system.create(env.ctx, {});
            env.provider.pushTurn({ replyText: "legacy reply 0A" });
            await agentA.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "legacy prompt 0A" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agentA.waitForIdle();

            // Confirm HistoryModule holds pos 0 (user) and pos 1 (assistant).
            const historyAfterLegacy = await env.history.read(env.ctx, agentA.id, {
                from: "start",
                limit: 20,
            });
            expect(historyAfterLegacy.messages.map((record) => record.position)).toEqual([0, 1]);

            const [originalCp0] = await env.harnesses.checkpoints(env.ctx, agentA.id);
            await env.ctx.inTx(async (txCtx) => {
                await store.deleteAgent(txCtx, agentA.id);
                await store.insertCheckpoint(txCtx, {
                    checkpointId: originalCp0!.checkpointId,
                    agentId: agentA.id,
                    turnIndex: 0,
                    createdAt: originalCp0!.createdAt,
                    isRewound: false,
                    harnessId: "happy",
                    harnessType: "happy",
                });
                await store.upsertBranchState(txCtx, {
                    agentId: agentA.id,
                    activeTurnIndex: 0,
                    activeCheckpointId: originalCp0!.checkpointId,
                    updatedAt: Date.now(),
                });
            });

            const rewoundBeforeZero = await env.harnesses.rewind(env.ctx, agentA.id, {
                targetTurnIndex: -1,
                scope: "conversation",
            });
            expect(rewoundBeforeZero.ok).toBe(true);
            expect(rewoundBeforeZero.activeTurnIndex).toBe(-1);

            // Turn 0B writes pos 2..3; fallback MUST start at preTurnHistoryPosition + 1 = 2 (NOT 1!).
            env.provider.pushTurn({ replyText: "fresh reply 0B" });
            await agentA.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "fresh prompt 0B" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agentA.waitForIdle();

            const [cp0B] = await env.harnesses.checkpoints(env.ctx, agentA.id);
            expect(cp0B?.turnIndex).toBe(0);
            expect(cp0B?.historyStartPosition).toBe(2);
            expect(cp0B?.historyEndPosition).toBe(3);
            expect(
                (await env.harnesses.branchState(env.ctx, agentA.id))?.historyHighWaterPosition,
            ).toBe(3);

            // Turn 1B writes pos 4..5 so we can rewind(0) and fork(0).
            env.provider.pushTurn({ replyText: "fresh reply 1B" });
            await agentA.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "fresh prompt 1B" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agentA.waitForIdle();

            // Fork at Turn 0B must exclude legacy pos 0 and pos 1 completely.
            const forkedA = await env.harnesses.fork(env.ctx, agentA.id, { upToTurnIndex: 0 });
            const childA = await env.system.resolve(env.ctx, forkedA.agentId);
            env.provider.pushTurn({ replyText: "child A reply" });
            await childA.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "child A prompt" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await childA.waitForIdle();
            expect(env.provider.sessions.get(childA.id)!.requests[0]!.context.messages).toEqual([
                { role: "user", content: [{ type: "text", text: "fresh prompt 0B" }] },
                { role: "assistant", content: [{ type: "text", text: "fresh reply 0B" }] },
                { role: "user", content: [{ type: "text", text: "child A prompt" }] },
            ]);

            // Rewind to Turn 0B must also exclude legacy pos 0 and pos 1 completely.
            const rewoundTo0B = await env.harnesses.rewind(env.ctx, agentA.id, {
                targetTurnIndex: 0,
                scope: "conversation",
            });
            expect(rewoundTo0B.ok).toBe(true);
            env.provider.pushTurn({ replyText: "after rewind A" });
            await agentA.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "after rewind prompt" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agentA.waitForIdle();
            expect(env.provider.sessions.get(agentA.id)!.requests.at(-1)!.context.messages).toEqual(
                [
                    { role: "user", content: [{ type: "text", text: "fresh prompt 0B" }] },
                    { role: "assistant", content: [{ type: "text", text: "fresh reply 0B" }] },
                    { role: "user", content: [{ type: "text", text: "after rewind prompt" }] },
                ],
            );

            // Subcase B: Standard legacy 001 checkpoint (has userMessageId/assistantMessageId/runId,
            // no historyStartPosition/historyEndPosition/historyHighWaterPosition) followed by modern
            // branching (Turn 1A abandoned -> Turn 1B -> Turn 2B) excludes abandoned Turn 1A cleanly.
            const agentB = await env.system.create(env.ctx, {});
            env.provider.pushTurn({ replyText: "legacy B reply 0" });
            await agentB.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "legacy B prompt 0" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agentB.waitForIdle();

            const [cpB0] = await env.harnesses.checkpoints(env.ctx, agentB.id);
            await env.ctx.inTx(async (txCtx) => {
                await store.deleteAgent(txCtx, agentB.id);
                await store.insertCheckpoint(txCtx, {
                    checkpointId: cpB0!.checkpointId,
                    agentId: agentB.id,
                    turnIndex: 0,
                    createdAt: cpB0!.createdAt,
                    isRewound: false,
                    ...(cpB0!.runId === undefined ? {} : { runId: cpB0!.runId }),
                    ...(cpB0!.userMessageId === undefined
                        ? {}
                        : { userMessageId: cpB0!.userMessageId }),
                    ...(cpB0!.assistantMessageId === undefined
                        ? {}
                        : { assistantMessageId: cpB0!.assistantMessageId }),
                    harnessId: "happy",
                    harnessType: "happy",
                });
                await store.upsertBranchState(txCtx, {
                    agentId: agentB.id,
                    activeTurnIndex: 0,
                    activeCheckpointId: cpB0!.checkpointId,
                    updatedAt: Date.now(),
                });
            });

            env.provider.pushTurn({ replyText: "abandoned 1A reply" });
            await agentB.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "abandoned 1A prompt" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agentB.waitForIdle();

            expect(
                (
                    await env.harnesses.rewind(env.ctx, agentB.id, {
                        targetTurnIndex: 0,
                        scope: "conversation",
                    })
                ).ok,
            ).toBe(true);

            env.provider.pushTurn({ replyText: "branch 1B reply" });
            await agentB.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "branch 1B prompt" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agentB.waitForIdle();

            env.provider.pushTurn({ replyText: "branch 2B reply" });
            await agentB.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "branch 2B prompt" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agentB.waitForIdle();

            const forkedB = await env.harnesses.fork(env.ctx, agentB.id, { upToTurnIndex: 1 });
            const childB = await env.system.resolve(env.ctx, forkedB.agentId);
            env.provider.pushTurn({ replyText: "child B reply" });
            await childB.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "child B prompt" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await childB.waitForIdle();
            expect(env.provider.sessions.get(childB.id)!.requests[0]!.context.messages).toEqual([
                { role: "user", content: [{ type: "text", text: "legacy B prompt 0" }] },
                { role: "assistant", content: [{ type: "text", text: "legacy B reply 0" }] },
                { role: "user", content: [{ type: "text", text: "branch 1B prompt" }] },
                { role: "assistant", content: [{ type: "text", text: "branch 1B reply" }] },
                { role: "user", content: [{ type: "text", text: "child B prompt" }] },
            ]);
        }, 20_000);

        it("preserves monotonic historyHighWaterPosition across a zero-record aborted diverging turn so abandoned Turn 1A stays excluded on rewind and fork", async () => {
            const env = await createTestHarnessEnv();
            const agent = await env.system.create(env.ctx, {});

            // Turn 0 (pos 0..1) and Turn 1A (pos 2..3).
            env.provider.pushTurn({ replyText: "reply 0" });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "turn 0" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            env.provider.pushTurn({ replyText: "abandoned 1A reply" });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "abandoned 1A prompt" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            // Rewind to Turn 0; branchState preserves historyHighWaterPosition = 3.
            const rewoundTo0 = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: 0,
                scope: "conversation",
            });
            expect(rewoundTo0.ok).toBe(true);
            expect(
                (await env.harnesses.branchState(env.ctx, agent.id))?.historyHighWaterPosition,
            ).toBe(3);

            // Trigger a genuine zero-record aborted diverging Turn 1B: abort during beforeTurn
            // (before AgentBase consumes queued input into HistoryModule) so afterTurnTransact
            // deletes soft-rewound cp1A while appending ZERO new history records!
            const historyCountBefore1B = (
                await env.history.read(env.ctx, agent.id, { from: "start", limit: 20 })
            ).messages.length;
            expect(historyCountBefore1B).toBe(4);

            const originalHistoryRead = env.history.read.bind(env.history);
            let abortedDuringBeforeTurn = false;
            const abortHookSpy = vi
                .spyOn(env.history, "read")
                .mockImplementation(async (ctx, agentId, options) => {
                    if (
                        !abortedDuringBeforeTurn &&
                        agentId === agent.id &&
                        options?.from === "end" &&
                        options.limit === 1
                    ) {
                        abortedDuringBeforeTurn = true;
                        await agent.abort(env.ctx);
                    }
                    return await originalHistoryRead(ctx, agentId, options);
                });

            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "aborted 1B prompt" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();
            abortHookSpy.mockRestore();

            expect(abortedDuringBeforeTurn).toBe(true);
            expect(
                (await env.history.read(env.ctx, agent.id, { from: "start", limit: 20 })).messages,
            ).toHaveLength(4);
            const cpsAfter1B = await env.harnesses.checkpoints(env.ctx, agent.id, {
                includeRewound: true,
            });
            expect(cpsAfter1B).toHaveLength(2);
            expect(cpsAfter1B[0]!.turnIndex).toBe(0);
            expect(cpsAfter1B[1]!.turnIndex).toBe(1);
            expect(cpsAfter1B[1]!.historyStartPosition).toBeUndefined();
            expect(cpsAfter1B[1]!.historyEndPosition).toBeUndefined();
            expect(
                (await env.harnesses.branchState(env.ctx, agent.id))?.historyHighWaterPosition,
            ).toBe(3);

            // Turn 2B (starts strictly at pos 4, NEVER pos 2!) answers both the previously
            // aborted queue entry (pos 4..5) and "turn 2B" (pos 6..7); Turn 3B occupies pos 8..9.
            env.provider.pushTurn({ replyText: "resumed 1B reply" });
            env.provider.pushTurn({ replyText: "reply 2B" });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "turn 2B" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            env.provider.pushTurn({ replyText: "reply 3B" });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "turn 3B" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            const cpsAfter3B = await env.harnesses.checkpoints(env.ctx, agent.id);
            expect(
                cpsAfter3B.map((cp) => [
                    cp.turnIndex,
                    cp.historyStartPosition,
                    cp.historyEndPosition,
                ]),
            ).toEqual([
                [0, 0, 1],
                [1, undefined, undefined],
                [2, 4, 7],
                [3, 8, 9],
            ]);

            // Fork at Turn 2B must exclude abandoned Turn 1A (pos 2..3).
            const forked = await env.harnesses.fork(env.ctx, agent.id, { upToTurnIndex: 2 });
            const child = await env.system.resolve(env.ctx, forked.agentId);
            env.provider.pushTurn({ replyText: "child reply" });
            await child.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "child follow-up" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await child.waitForIdle();
            const childDelivered = env.provider.sessions.get(child.id)!.requests[0]!.context
                .messages;
            expect(JSON.stringify(childDelivered)).not.toContain("abandoned 1A");
            expect(childDelivered).toEqual([
                { role: "user", content: [{ type: "text", text: "turn 0" }] },
                { role: "assistant", content: [{ type: "text", text: "reply 0" }] },
                { role: "user", content: [{ type: "text", text: "aborted 1B prompt" }] },
                { role: "assistant", content: [{ type: "text", text: "resumed 1B reply" }] },
                { role: "user", content: [{ type: "text", text: "turn 2B" }] },
                { role: "assistant", content: [{ type: "text", text: "reply 2B" }] },
                { role: "user", content: [{ type: "text", text: "child follow-up" }] },
            ]);

            // Rewind to Turn 2B must also exclude abandoned Turn 1A (pos 2..3) and Turn 3B (pos 8..9).
            const rewoundTo2 = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: 2,
                scope: "conversation",
            });
            expect(rewoundTo2.ok).toBe(true);
            env.provider.pushTurn({ replyText: "after rewind 2B" });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "follow-up 2B" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();
            const afterRewindDelivered = env.provider.sessions.get(agent.id)!.requests.at(-1)!
                .context.messages;
            expect(JSON.stringify(afterRewindDelivered)).not.toContain("abandoned 1A");
            expect(afterRewindDelivered).toEqual([
                { role: "user", content: [{ type: "text", text: "turn 0" }] },
                { role: "assistant", content: [{ type: "text", text: "reply 0" }] },
                { role: "user", content: [{ type: "text", text: "aborted 1B prompt" }] },
                { role: "assistant", content: [{ type: "text", text: "resumed 1B reply" }] },
                { role: "user", content: [{ type: "text", text: "turn 2B" }] },
                { role: "assistant", content: [{ type: "text", text: "reply 2B" }] },
                { role: "user", content: [{ type: "text", text: "follow-up 2B" }] },
            ]);
        }, 20_000);

        it("fails cleanly without mutating disk or AgentBase context when history.read errors during rewind or redo, and propagates ctx.lifetime aborts", async () => {
            const env = await createTestHarnessEnv();
            const filePath = join(env.workspaceDir, "history-err.txt");
            await writeFile(filePath, "v0\n", "utf8");

            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
            });

            env.provider.pushTurn({
                replyText: "r0",
                onRun: async () => {
                    await writeFile(filePath, "v1\n", "utf8");
                },
            });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "t0" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            env.provider.pushTurn({
                replyText: "r1",
                onRun: async () => {
                    await writeFile(filePath, "v2\n", "utf8");
                },
            });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "t1" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            // 1. Simulate DB/read error during rewind(0, "both"): MUST return ok=false BEFORE
            //    touching disk files or calling replaceContext (never wiping context with []).
            const replaceSpy = vi.spyOn(env.system, "replaceContext");
            const rewindReadSpy = vi
                .spyOn(env.history, "read")
                .mockRejectedValueOnce(new Error("SQLITE_IOERR: history read failed"));
            const failedRewind = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: 0,
                scope: "both",
            });
            rewindReadSpy.mockRestore();

            expect(failedRewind.ok).toBe(false);
            expect(failedRewind.filesRewound).toBe(false);
            expect(failedRewind.conversationRewound).toBe(false);
            expect(failedRewind.error).toMatch(/SQLITE_IOERR/u);
            expect(replaceSpy).not.toHaveBeenCalled();
            expect(await readFile(filePath, "utf8")).toBe("v2\n");
            expect(
                (await env.harnesses.checkpoints(env.ctx, agent.id)).every((cp) => !cp.isRewound),
            ).toBe(true);

            // Confirm AgentBase context stayed completely intact!
            env.provider.pushTurn({
                replyText: "r2",
                onRun: async () => {
                    await writeFile(filePath, "v3\n", "utf8");
                },
            });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "t2" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();
            expect(env.provider.sessions.get(agent.id)!.requests.at(-1)!.context.messages).toEqual([
                { role: "user", content: [{ type: "text", text: "t0" }] },
                { role: "assistant", content: [{ type: "text", text: "r0" }] },
                { role: "user", content: [{ type: "text", text: "t1" }] },
                { role: "assistant", content: [{ type: "text", text: "r1" }] },
                { role: "user", content: [{ type: "text", text: "t2" }] },
            ]);

            // 2. Real rewind(0, "both") succeeds (disk -> v1, activeTurnIndex -> 0).
            const rewound = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: 0,
                scope: "both",
            });
            expect(rewound.ok).toBe(true);
            expect(await readFile(filePath, "utf8")).toBe("v1\n");

            // 3. Simulate DB/read error during redo(): MUST return ok=false BEFORE touching disk
            //    or calling replaceContext, keeping disk at v1 and redo state intact!
            replaceSpy.mockClear();
            const redoReadSpy = vi
                .spyOn(env.history, "read")
                .mockRejectedValueOnce(new Error("SQLITE_BUSY: history read failed"));
            const failedRedo = await env.harnesses.redo(env.ctx, agent.id);
            redoReadSpy.mockRestore();

            expect(failedRedo.ok).toBe(false);
            expect(failedRedo.filesRestored).toBe(false);
            expect(failedRedo.conversationRestored).toBe(false);
            expect(failedRedo.error).toMatch(/SQLITE_BUSY/u);
            expect(replaceSpy).not.toHaveBeenCalled();
            expect(await readFile(filePath, "utf8")).toBe("v1\n");
            const branchAfterFailedRedo = await env.harnesses.branchState(env.ctx, agent.id);
            expect(branchAfterFailedRedo?.activeTurnIndex).toBe(0);
            expect(branchAfterFailedRedo?.redoTargetCheckpointId).toBeDefined();
            expect(branchAfterFailedRedo?.preRewindSnapshotTreeSha).toBeDefined();
            replaceSpy.mockRestore();

            // 4. Aborted ctx.lifetime MUST propagate (reject) rather than returning ok=false or [].
            const redoAbort = new AbortController();
            const redoAbortReadSpy = vi
                .spyOn(env.history, "read")
                .mockImplementationOnce(async () => {
                    redoAbort.abort(new Error("caller aborted redo"));
                    throw redoAbort.signal.reason;
                });
            await expect(
                env.harnesses.redo(withLifetime(env.ctx, redoAbort.signal), agent.id),
            ).rejects.toThrow(/caller aborted redo/u);
            redoAbortReadSpy.mockRestore();

            // Real redo now succeeds cleanly.
            const redone = await env.harnesses.redo(env.ctx, agent.id);
            expect(redone.ok).toBe(true);
            expect(await readFile(filePath, "utf8")).toBe("v3\n");

            const rewindAbort = new AbortController();
            const rewindAbortReadSpy = vi
                .spyOn(env.history, "read")
                .mockImplementationOnce(async () => {
                    rewindAbort.abort(new Error("caller aborted rewind"));
                    throw rewindAbort.signal.reason;
                });
            await expect(
                env.harnesses.rewind(withLifetime(env.ctx, rewindAbort.signal), agent.id, {
                    targetTurnIndex: 0,
                    scope: "conversation",
                }),
            ).rejects.toThrow(/caller aborted rewind/u);
            rewindAbortReadSpy.mockRestore();
        }, 20_000);

        it("marks zero-record diverging Turn 0B with historyEmpty: true so fork, redo, rewind(0), and ID-less legacy 001 fallbacks exclude abandoned Turn 0A", async () => {
            const env = await createTestHarnessEnv();
            const agent = await env.system.create(env.ctx, {});

            // 1. Turn 0A writes history (pos 0..1), then rewind(-1) soft-rewinds Turn 0A.
            env.provider.pushTurn({ replyText: "abandoned 0A reply" });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "abandoned 0A prompt" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            expect(
                (
                    await env.harnesses.rewind(env.ctx, agent.id, {
                        targetTurnIndex: -1,
                        scope: "conversation",
                    })
                ).ok,
            ).toBe(true);

            // 2. Trigger a genuine zero-record diverging Turn 0B via agent.start() on the idle
            //    rewound history: fires beforeTurn + afterTurnTransact, deletes cp0A, writes ZERO
            //    new history records, marks historyEmpty: true, and leaves AgentBase 100% idle!
            agent.start();
            await agent.waitForIdle();

            const [cp0B] = await env.harnesses.checkpoints(env.ctx, agent.id, {
                includeRewound: true,
            });
            expect(cp0B?.turnIndex).toBe(0);
            expect(cp0B?.historyStartPosition).toBeUndefined();
            expect(cp0B?.historyEndPosition).toBeUndefined();
            expect(cp0B?.historyEmpty).toBe(true);
            expect(cp0B?.userMessageId).toBeUndefined();
            expect(cp0B?.assistantMessageId).toBeUndefined();

            // 3. fork() right after cp0B MUST exclude abandoned Turn 0A (initialContext = []).
            const forkAfter0B = await env.harnesses.fork(env.ctx, agent.id);
            const childAfter0B = await env.system.resolve(env.ctx, forkAfter0B.agentId);
            env.provider.pushTurn({ replyText: "child after 0B reply" });
            await childAfter0B.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "child after 0B prompt" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await childAfter0B.waitForIdle();
            const childAfter0BMessages = env.provider.sessions.get(childAfter0B.id)!.requests[0]!
                .context.messages;
            expect(JSON.stringify(childAfter0BMessages)).not.toContain("abandoned 0A");
            expect(childAfter0BMessages).toEqual([
                { role: "user", content: [{ type: "text", text: "child after 0B prompt" }] },
            ]);

            // 4. rewind(-1) -> redo() to cp0B MUST pass [] to replaceContext (no Turn 0A messages).
            expect(
                (
                    await env.harnesses.rewind(env.ctx, agent.id, {
                        targetTurnIndex: -1,
                        scope: "conversation",
                    })
                ).ok,
            ).toBe(true);
            const replaceSpy = vi.spyOn(env.system, "replaceContext");
            const redoneTo0B = await env.harnesses.redo(env.ctx, agent.id);
            expect(redoneTo0B.ok).toBe(true);
            expect(redoneTo0B.activeTurnIndex).toBe(0);
            expect(redoneTo0B.conversationRestored).toBe(true);
            expect(replaceSpy).toHaveBeenCalledTimes(1);
            expect(replaceSpy.mock.calls[0]![2]).toEqual([]);
            replaceSpy.mockClear();

            // 5. Run Turn 1B (writes new history starting at pos 2), then verify BOTH
            //    fork({ upToTurnIndex: 0 }) and rewind({ targetTurnIndex: 0 }) exclude Turn 0A!
            env.provider.pushTurn({ replyText: "reply 1B" });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "turn 1B prompt" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            const forkAt0After1B = await env.harnesses.fork(env.ctx, agent.id, {
                upToTurnIndex: 0,
            });
            const childAt0 = await env.system.resolve(env.ctx, forkAt0After1B.agentId);
            env.provider.pushTurn({ replyText: "child at 0 reply" });
            await childAt0.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "child at 0 prompt" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await childAt0.waitForIdle();
            expect(env.provider.sessions.get(childAt0.id)!.requests[0]!.context.messages).toEqual([
                { role: "user", content: [{ type: "text", text: "child at 0 prompt" }] },
            ]);

            const rewoundTo0After1B = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: 0,
                scope: "conversation",
            });
            expect(rewoundTo0After1B.ok).toBe(true);
            expect(replaceSpy).toHaveBeenCalledTimes(1);
            expect(replaceSpy.mock.calls[0]![2]).toEqual([]);
            replaceSpy.mockRestore();

            env.provider.pushTurn({ replyText: "after rewind 0 reply" });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "after rewind 0 prompt" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();
            expect(env.provider.sessions.get(agent.id)!.requests.at(-1)!.context.messages).toEqual([
                { role: "user", content: [{ type: "text", text: "after rewind 0 prompt" }] },
            ]);

            // 6. Legacy 001 ID-less checkpoint -> rewind(-1) -> zero-record Turn 0B with
            //    runId === undefined MUST NOT steal legacy Turn 0A's message IDs.
            const legacyAgent = await env.system.create(env.ctx, {});
            env.provider.pushTurn({ replyText: "legacy 0A reply" });
            await legacyAgent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "legacy 0A prompt" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await legacyAgent.waitForIdle();

            const store = new TurnCheckpointDatabase();
            const [legacyOrigCp0] = await env.harnesses.checkpoints(env.ctx, legacyAgent.id);
            await env.ctx.inTx(async (txCtx) => {
                await store.deleteAgent(txCtx, legacyAgent.id);
                await store.insertCheckpoint(txCtx, {
                    checkpointId: legacyOrigCp0!.checkpointId,
                    agentId: legacyAgent.id,
                    turnIndex: 0,
                    createdAt: legacyOrigCp0!.createdAt,
                    isRewound: false,
                    harnessId: "happy",
                    harnessType: "happy",
                });
                await store.upsertBranchState(txCtx, {
                    agentId: legacyAgent.id,
                    activeTurnIndex: 0,
                    activeCheckpointId: legacyOrigCp0!.checkpointId,
                    updatedAt: Date.now(),
                });
            });

            expect(
                (
                    await env.harnesses.rewind(env.ctx, legacyAgent.id, {
                        targetTurnIndex: -1,
                        scope: "conversation",
                    })
                ).ok,
            ).toBe(true);

            // Simulate runId === undefined and a zero-record Turn 0B.
            const activeRunSpy = vi.spyOn(env.events, "activeRunId").mockReturnValue(undefined);
            const activeRunInTxSpy = vi
                .spyOn(env.events, "activeRunIdInTransaction")
                .mockResolvedValue(undefined);

            legacyAgent.start();
            await legacyAgent.waitForIdle();

            activeRunSpy.mockRestore();
            activeRunInTxSpy.mockRestore();

            const [legacyCp0B] = await env.harnesses.checkpoints(env.ctx, legacyAgent.id, {
                includeRewound: true,
            });
            expect(legacyCp0B?.turnIndex).toBe(0);
            expect(legacyCp0B?.userMessageId).toBeUndefined();
            expect(legacyCp0B?.assistantMessageId).toBeUndefined();
            expect(legacyCp0B?.historyStartPosition).toBeUndefined();
            expect(legacyCp0B?.historyEndPosition).toBeUndefined();
            expect(legacyCp0B?.historyEmpty).toBe(true);
            expect(
                (await env.harnesses.branchState(env.ctx, legacyAgent.id))
                    ?.historyHighWaterPosition,
            ).toBe(1);

            // Forking right after legacyCp0B also excludes legacy Turn 0A!
            const forkedLegacy = await env.harnesses.fork(env.ctx, legacyAgent.id);
            const childLegacy = await env.system.resolve(env.ctx, forkedLegacy.agentId);
            env.provider.pushTurn({ replyText: "legacy child reply" });
            await childLegacy.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "legacy child prompt" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await childLegacy.waitForIdle();
            expect(
                env.provider.sessions.get(childLegacy.id)!.requests[0]!.context.messages,
            ).toEqual([{ role: "user", content: [{ type: "text", text: "legacy child prompt" }] }]);
        }, 20_000);
    });

    describe("forking", () => {
        it("forks natively with ledger priming, slices history to cutoff, and falls back when native fork throws", async () => {
            const env = await createTestHarnessEnv();
            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
                metadata: { title: "Original Chat" },
            });

            const forkRequests: Array<HarnessForkRequest | undefined> = [];
            let shouldFailFork = false;
            const fakeSession = new FakeHarnessSession(agent.id, []);
            fakeSession.setPorts({
                fork: {
                    fork: async (_ctx, req): Promise<HarnessForkResult> => {
                        forkRequests.push(req);
                        if (shouldFailFork) {
                            throw new Error("Historical cutoff fork is not supported over ACP.");
                        }
                        return {
                            nativeSessionId: "native-forked-99",
                            inheritsFileHistory: false,
                        };
                    },
                },
                checkpoints: {
                    latestCheckpoint: () => fakeSession.latestCheckpointInfo(),
                    checkpoints: () => fakeSession.allCheckpointInfos(),
                },
            });
            env.setLiveSession(
                agent.id,
                makeLiveForeignSession({
                    agentId: agent.id,
                    harnessId: "claude_code",
                    harnessType: "claude-code",
                    provider: env.provider,
                    session: fakeSession,
                }),
            );

            env.provider.pushTurn({
                replyText: "answer 0",
                onRun: () => {
                    fakeSession.setCheckpoints([
                        {
                            nativeSessionId: "native-parent-1",
                            nativeUserMessageId: "u0",
                            nativeTurnEndId: "e0",
                            consumed: 1,
                            fingerprint: "fp0",
                        },
                    ]);
                },
            });
            await agent.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "question 0" }],
            });
            await agent.waitForIdle();

            env.provider.pushTurn({
                replyText: "answer 1",
                onRun: () => {
                    fakeSession.setCheckpoints([
                        {
                            nativeSessionId: "native-parent-1",
                            nativeUserMessageId: "u0",
                            nativeTurnEndId: "e0",
                            consumed: 1,
                            fingerprint: "fp0",
                        },
                        {
                            nativeSessionId: "native-parent-1",
                            nativeUserMessageId: "u1",
                            nativeTurnEndId: "e1",
                            consumed: 2,
                            fingerprint: "fp1",
                        },
                    ]);
                },
            });
            await agent.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "question 1" }],
            });
            await agent.waitForIdle();

            const cps = await env.harnesses.checkpoints(env.ctx, agent.id);
            expect(cps).toHaveLength(2);

            // Native fork at turn 0.
            const forked = await env.harnesses.fork(env.ctx, agent.id, {
                upToCheckpointId: cps[0]!.checkpointId,
                title: "Branched Chat",
            });
            expect(forked.sourceAgentId).toBe(agent.id);
            expect(forked.upToCheckpointId).toBe(cps[0]!.checkpointId);
            expect(forked.nativeSessionId).toBe("native-forked-99");
            expect(forked.inheritsFileHistory).toBe(false);
            expect(forkRequests[0]).toMatchObject({
                upToCheckpointId: cps[0]!.checkpointId,
                nativeUpToMessageId: "e0",
                nativeLastTurnId: "e0",
                title: "Branched Chat",
                cwd: env.workspaceDir,
            });

            const childConfig = await env.system.config(env.ctx, forked.agentId);
            expect(childConfig?.metadata?.["title"]).toBe("Branched Chat");
            expect(childConfig?.metadata?.["forkedFromAgentId"]).toBe(agent.id);

            // Verify ForeignSessionLedger was primed for the new child agent with forkedFromSessionId.
            const stateDir = join(
                env.config.configuration.paths.agentHome,
                "foreign-agents",
                "claude_code",
                DEFAULT_MODEL.providerId,
            );
            const childLedger = new ForeignSessionLedger(stateDir, forked.agentId);
            const loaded = await childLedger.load();
            expect(loaded?.activeSessionId).toBe("native-forked-99");
            expect(loaded?.forkedFromSessionId).toBe("native-parent-1");
            expect(loaded?.cwd).toBe(env.workspaceDir);
            const expectedInputs: SessionMessage[] = [
                { role: "user", content: [{ type: "text", text: "question 0" }] },
            ];
            expect(loaded?.checkpoints[0]?.consumed).toBe(1);
            expect(loaded?.checkpoints[0]?.fingerprint).toBe(transcriptFingerprint(expectedInputs));

            // Verify child agent's installed initialContext contains only turn 0 (sliced at checkpoint 0).
            env.provider.pushTurn({ replyText: "child reply" });
            const childAgent = await env.system.resolve(env.ctx, forked.agentId);
            await childAgent.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "follow up" }],
            });
            await childAgent.waitForIdle();
            const childProviderSession = env.provider.sessions.get(forked.agentId)!;
            const firstRequestMessages = childProviderSession.requests[0]!.context.messages;
            const userTexts = firstRequestMessages
                .filter((m) => m.role === "user")
                .flatMap((m) => m.content)
                .filter((b) => b.type === "text")
                .map((b) => b.text);
            expect(userTexts).toEqual(["question 0", "follow up"]);

            // Fallback when native ForkPort throws (e.g. ACP historical cutoff refusal).
            shouldFailFork = true;
            const fallbackFork = await env.harnesses.fork(env.ctx, agent.id, {
                upToTurnIndex: 0,
                title: "Replay Fallback",
            });
            expect(fallbackFork.nativeSessionId).toBeUndefined();
            expect(fallbackFork.inheritsFileHistory).toBe(false);
            expect(fallbackFork.agentId).not.toBe(agent.id);
        });

        it("skips native ForkPort when forked at a -1 rewound head or across a mismatched harness", async () => {
            const env = await createTestHarnessEnv();
            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
            });

            const claudeForkSpy = vi.fn(
                async (): Promise<HarnessForkResult> => ({
                    nativeSessionId: "should-not-happen-claude",
                    inheritsFileHistory: false,
                }),
            );
            const claudeSession = new FakeHarnessSession(agent.id, []);
            claudeSession.setPorts({
                fork: { fork: claudeForkSpy },
                checkpoints: {
                    latestCheckpoint: () => claudeSession.latestCheckpointInfo(),
                    checkpoints: () => claudeSession.allCheckpointInfos(),
                },
            });
            env.setLiveSession(
                agent.id,
                makeLiveForeignSession({
                    agentId: agent.id,
                    harnessId: "claude_code",
                    harnessType: "claude-code",
                    provider: env.provider,
                    session: claudeSession,
                }),
            );

            // Turn 0 runs on Claude.
            env.provider.pushTurn({
                replyText: "claude answer 0",
                onRun: () => {
                    claudeSession.setCheckpoints([
                        {
                            nativeSessionId: "s-claude-0",
                            nativeUserMessageId: "uc-0",
                            nativeTurnEndId: "ec-0",
                            consumed: 1,
                            fingerprint: "fpc-0",
                        },
                    ]);
                },
            });
            await agent.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "claude prompt 0" }],
            });
            await agent.waitForIdle();

            // Rewind conversation to -1 -> forking now must NOT call native ForkPort and must yield empty initial context!
            const rewoundToStart = await env.harnesses.rewind(env.ctx, agent.id, {
                targetTurnIndex: -1,
                scope: "conversation",
            });
            expect(rewoundToStart.ok).toBe(true);

            const emptyFork = await env.harnesses.fork(env.ctx, agent.id, {
                title: "Empty Rewound Fork",
            });
            expect(claudeForkSpy).not.toHaveBeenCalled();
            expect(emptyFork.nativeSessionId).toBeUndefined();

            env.provider.pushTurn({ replyText: "fresh child reply" });
            const emptyChild = await env.system.resolve(env.ctx, emptyFork.agentId);
            await emptyChild.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "only new message" }],
            });
            await emptyChild.waitForIdle();
            const emptyChildMsgs = env.provider.sessions
                .get(emptyFork.agentId)!
                .requests[0]!.context.messages.filter((m) => m.role === "user")
                .flatMap((m) => m.content)
                .filter((b) => b.type === "text")
                .map((b) => b.text);
            expect(emptyChildMsgs).toEqual(["only new message"]);

            // Redo turn 0, then run turn 1 on a different harness ("codex_cli").
            await env.harnesses.redo(env.ctx, agent.id);
            const codexForkSpy = vi.fn(
                async (): Promise<HarnessForkResult> => ({
                    nativeSessionId: "should-not-happen-codex",
                    inheritsFileHistory: false,
                }),
            );
            const codexSession = new FakeHarnessSession(agent.id, []);
            codexSession.setPorts({
                fork: { fork: codexForkSpy },
                checkpoints: {
                    latestCheckpoint: () => codexSession.latestCheckpointInfo(),
                    checkpoints: () => codexSession.allCheckpointInfos(),
                },
            });
            env.setLiveSession(
                agent.id,
                makeLiveForeignSession({
                    agentId: agent.id,
                    harnessId: "codex_cli",
                    harnessType: "codex-cli",
                    provider: env.provider,
                    session: codexSession,
                }),
            );
            env.provider.pushTurn({
                replyText: "codex answer 1",
                onRun: () => {
                    codexSession.setCheckpoints([
                        {
                            nativeSessionId: "s-codex-1",
                            nativeUserMessageId: "tx-1",
                            nativeTurnEndId: "tx-1",
                            consumed: 2,
                            fingerprint: "fpx-1",
                        },
                    ]);
                },
            });
            await agent.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "codex prompt 1" }],
            });
            await agent.waitForIdle();

            // Forking at turn 0 (which ran on claude_code) while live is codex_cli must NOT call codex's ForkPort!
            const crossFork = await env.harnesses.fork(env.ctx, agent.id, {
                upToTurnIndex: 0,
                title: "Cross Harness Fork",
            });
            expect(codexForkSpy).not.toHaveBeenCalled();
            expect(crossFork.nativeSessionId).toBeUndefined();
        }, 15_000);

        it("primes the detached ledger cwd when natively forking a workspace-less agent", async () => {
            const env = await createTestHarnessEnv();
            const agent = await env.system.create(env.ctx, {});
            const session = new FakeHarnessSession(agent.id, []);
            session.setPorts({
                fork: {
                    fork: async (): Promise<HarnessForkResult> => ({
                        nativeSessionId: "detached-fork-1",
                        inheritsFileHistory: false,
                    }),
                },
                checkpoints: {
                    latestCheckpoint: () => session.latestCheckpointInfo(),
                    checkpoints: () => session.allCheckpointInfos(),
                },
            });
            env.setLiveSession(
                agent.id,
                makeLiveForeignSession({
                    agentId: agent.id,
                    harnessId: "claude_code",
                    harnessType: "claude-code",
                    provider: env.provider,
                    session,
                }),
            );

            env.provider.pushTurn({
                replyText: "detached answer",
                onRun: () => {
                    session.setCheckpoints([
                        {
                            nativeSessionId: "detached-parent-1",
                            nativeUserMessageId: "ud-0",
                            nativeTurnEndId: "ed-0",
                            consumed: 1,
                            fingerprint: "fpd-0",
                        },
                    ]);
                },
            });
            await agent.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "detached prompt" }],
            });
            await agent.waitForIdle();

            const forked = await env.harnesses.fork(env.ctx, agent.id);
            expect(forked.nativeSessionId).toBe("detached-fork-1");

            const stateDir = join(
                env.config.configuration.paths.agentHome,
                "foreign-agents",
                "claude_code",
                DEFAULT_MODEL.providerId,
            );
            const loaded = await new ForeignSessionLedger(stateDir, forked.agentId).load();
            expect(loaded?.activeSessionId).toBe("detached-fork-1");
            expect(loaded?.cwd).toBe(join(stateDir, "detached"));
        });

        it("preserves chronological assistant [thinking, tool_call, tool_result, text] block ordering when forking", async () => {
            const env = await createTestHarnessEnv();
            const agent = await env.system.create(env.ctx, {});

            env.provider.pushTurn({
                events: [
                    { type: "reasoning_start" },
                    { type: "reasoning_delta", delta: "Check README first." },
                    { type: "reasoning_end" },
                    { type: "toolcall_start", callId: "c1", name: "Read", server: true },
                    { type: "toolcall_end", callId: "c1", arguments: '{"path":"README.md"}' },
                    { type: "toolcall_result_start", callId: "c1" },
                    {
                        type: "toolcall_result_end",
                        callId: "c1",
                        content: [{ type: "text", text: "README body" }],
                    },
                    { type: "text_start" },
                    { type: "text_delta", delta: "Final answer after reading." },
                    { type: "text_end" },
                    { type: "done", state: "normal", tokens: { input: 10, output: 15 } },
                ],
            });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "inspect readme" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            const forked = await env.harnesses.fork(env.ctx, agent.id);
            env.provider.pushTurn({ replyText: "next" });
            const child = await env.system.resolve(env.ctx, forked.agentId);
            await child.send(env.ctx, {
                role: "user",
                content: [{ type: "text", text: "follow up" }],
            });
            await child.waitForIdle();

            const childMessages = env.provider.sessions.get(forked.agentId)!.requests[0]!.context
                .messages;
            expect(childMessages).toEqual([
                { role: "user", content: [{ type: "text", text: "inspect readme" }] },
                {
                    role: "assistant",
                    content: [
                        { type: "reasoning", text: "Check README first." },
                        {
                            type: "tool_call",
                            callId: expect.any(String),
                            name: "Read",
                            arguments: '{"path":"README.md"}',
                        },
                    ],
                },
                {
                    role: "tool",
                    callId: expect.any(String),
                    content: [{ type: "text", text: "README body" }],
                },
                {
                    role: "assistant",
                    content: [{ type: "text", text: "Final answer after reading." }],
                },
                { role: "user", content: [{ type: "text", text: "follow up" }] },
            ]);
            const assistantTurn = childMessages[1]!;
            const toolTurn = childMessages[2]!;
            expect(assistantTurn.role).toBe("assistant");
            expect(toolTurn.role).toBe("tool");
            if (assistantTurn.role === "assistant" && toolTurn.role === "tool") {
                const callBlock = assistantTurn.content[1]!;
                expect(callBlock.type).toBe("tool_call");
                if (callBlock.type === "tool_call") {
                    expect(callBlock.callId).toBe(toolTurn.callId);
                }
            }
        });

        it("logs a warning and preserves canonical replay when primeForkLedger fails during fork()", async () => {
            const env = await createTestHarnessEnv();
            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
            });
            const session = new FakeHarnessSession(agent.id, []);
            session.setPorts({
                fork: {
                    fork: async (): Promise<HarnessForkResult> => ({
                        nativeSessionId: "fork-ledger-fail-1",
                        inheritsFileHistory: false,
                    }),
                },
                checkpoints: {
                    latestCheckpoint: () => session.latestCheckpointInfo(),
                    checkpoints: () => session.allCheckpointInfos(),
                },
            });
            env.setLiveSession(
                agent.id,
                makeLiveForeignSession({
                    agentId: agent.id,
                    harnessId: "claude_code",
                    harnessType: "claude-code",
                    provider: env.provider,
                    session,
                }),
            );
            env.provider.pushTurn({
                replyText: "parent reply 0",
                onRun: () => {
                    session.setCheckpoints([
                        {
                            nativeSessionId: "parent-ledger-1",
                            nativeUserMessageId: "u-0",
                            nativeTurnEndId: "e-0",
                            consumed: 1,
                            fingerprint: "fp-0",
                        },
                    ]);
                },
            });
            await agent.send(
                env.ctx,
                { role: "user", content: [{ type: "text", text: "parent prompt 0" }] },
                { metadata: USER_MESSAGE_ORIGIN_METADATA },
            );
            await agent.waitForIdle();

            const ledgerSpy = vi
                .spyOn(ForeignSessionLedger.prototype, "recordTurn")
                .mockRejectedValueOnce(new Error("EACCES: read-only ledger dir"));
            const warnSpy = vi.fn();
            const loggedCtx = withLogger(env.ctx, {
                trace: vi.fn(),
                debug: vi.fn(),
                info: vi.fn(),
                warn: warnSpy,
                error: vi.fn(),
                fatal: vi.fn(),
            });
            try {
                const forked = await env.harnesses.fork(loggedCtx, agent.id, {
                    title: "Resilient Fork",
                });
                expect(forked.nativeSessionId).toBe("fork-ledger-fail-1");
                expect(ledgerSpy).toHaveBeenCalledTimes(1);
                expect(warnSpy).toHaveBeenCalledWith(
                    expect.any(Object),
                    expect.stringContaining("native session ledger could not be written"),
                    { agentId: forked.agentId },
                    expect.any(Error),
                );

                // The forked agent still exists and replays canonical context on its next turn.
                const child = await env.system.resolve(env.ctx, forked.agentId);
                env.provider.pushTurn({ replyText: "child reply" });
                await child.send(env.ctx, {
                    role: "user",
                    content: [{ type: "text", text: "child follow-up" }],
                });
                await child.waitForIdle();
                expect(
                    env.provider.sessions.get(forked.agentId)!.requests[0]!.context.messages,
                ).toEqual([
                    { role: "user", content: [{ type: "text", text: "parent prompt 0" }] },
                    { role: "assistant", content: [{ type: "text", text: "parent reply 0" }] },
                    { role: "user", content: [{ type: "text", text: "child follow-up" }] },
                ]);
            } finally {
                ledgerSpy.mockRestore();
            }
        });
    });

    describe("external sessions", () => {
        it("lists and imports external sessions with strict cwd boundary enforcement and ledger priming", async () => {
            const env = await createTestHarnessEnv();
            const allowedRoot = join(env.rootDir, "allowed");
            const allowedProject = join(allowedRoot, "proj");
            const siblingPrefixSpoof = join(env.rootDir, "allowed-evil");
            const outsideDir = join(env.rootDir, "outside");
            const escapeLink = join(allowedRoot, "escape-link");
            await mkdir(allowedProject, { recursive: true });
            await mkdir(siblingPrefixSpoof, { recursive: true });
            await mkdir(outsideDir, { recursive: true });
            await symlink(outsideDir, escapeLink);

            const canonicalProject = await realpath(allowedProject);
            const externalTranscript: ExternalSessionTranscript = {
                summary: {
                    id: "ext-sess-42",
                    cwd: outsideDir, // Untrusted summary cwd outside allowedRoot!
                    title: "Imported Investigation",
                    updatedAt: 1_700_000_000_000,
                    createdAt: 1_699_999_000_000,
                    messageCount: 2,
                },
                messages: [
                    { role: "user", content: [{ type: "text", text: "Check logs" }] },
                    { role: "assistant", content: [{ type: "text", text: "Logs look clean." }] },
                ],
            };

            const listSpy = vi.fn(
                async (
                    _ctx: Context,
                    _opts?: ExternalSessionListOptions,
                ): Promise<ExternalSessionListResult> => ({
                    sessions: [externalTranscript.summary],
                    nextCursor: null,
                }),
            );
            const readSpy = vi.fn(
                async (
                    _ctx: Context,
                    id: string,
                    _opts?: { readonly cwd?: string },
                ): Promise<ExternalSessionTranscript | undefined> =>
                    id === "ext-sess-42" ? externalTranscript : undefined,
            );

            const fakeExternalProvider = new FakeHarnessProvider([], {
                externalSessions: { list: listSpy, read: readSpy },
            });
            vi.spyOn(env.config, "createForeignProviderForRoute").mockImplementation(
                (harnessId, providerId) =>
                    harnessId === "claude_code"
                        ? {
                              route: {
                                  harnessId: "claude_code",
                                  providerId: providerId ?? "claude",
                              } as never,
                              provider: fakeExternalProvider,
                          }
                        : undefined,
            );

            // Listing sessions works for configured harness and returns empty for unknown harness.
            const listed = await env.harnesses.listExternalSessions(env.ctx, "claude_code", {
                cwd: allowedProject,
                limit: 10,
            });
            expect(listed.sessions).toHaveLength(1);
            expect(listed.sessions[0]!.id).toBe("ext-sess-42");
            expect(listSpy).toHaveBeenCalledWith(env.ctx, { cwd: allowedProject, limit: 10 });

            const unknownList = await env.harnesses.listExternalSessions(
                env.ctx,
                "unknown_harness",
            );
            expect(unknownList).toEqual({ sessions: [] });

            // Security: reject outside path, prefix-spoofed sibling, .. traversal, symlink escape, and untrusted summary.cwd.
            await expect(
                env.harnesses.importExternalSession(env.ctx, "claude_code", "ext-sess-42", {
                    cwd: outsideDir,
                    allowedRoots: [allowedRoot],
                }),
            ).rejects.toThrow(/outside the allowed workspace roots/iu);

            await expect(
                env.harnesses.importExternalSession(env.ctx, "claude_code", "ext-sess-42", {
                    cwd: siblingPrefixSpoof,
                    allowedRoots: [allowedRoot],
                }),
            ).rejects.toThrow(/outside the allowed workspace roots/iu);

            await expect(
                env.harnesses.importExternalSession(env.ctx, "claude_code", "ext-sess-42", {
                    cwd: join(allowedProject, "..", "..", "outside"),
                    allowedRoots: [allowedRoot],
                }),
            ).rejects.toThrow(/outside the allowed workspace roots/iu);

            await expect(
                env.harnesses.importExternalSession(env.ctx, "claude_code", "ext-sess-42", {
                    cwd: escapeLink,
                    allowedRoots: [allowedRoot],
                }),
            ).rejects.toThrow(/outside the allowed workspace roots/iu);

            await expect(
                env.harnesses.importExternalSession(env.ctx, "claude_code", "ext-sess-42", {
                    allowedRoots: [allowedRoot],
                }),
            ).rejects.toThrow(/outside the allowed workspace roots/iu);

            await expect(
                env.harnesses.importExternalSession(env.ctx, "claude_code", "missing-id", {
                    cwd: allowedProject,
                    allowedRoots: [allowedRoot],
                }),
            ).rejects.toThrow(/was not found/iu);

            // Valid import inside allowedRoot succeeds and primes ForeignSessionLedger.
            const imported = await env.harnesses.importExternalSession(
                env.ctx,
                "claude_code",
                "ext-sess-42",
                {
                    cwd: allowedProject,
                    allowedRoots: [allowedRoot],
                },
            );
            expect(imported.messageCount).toBe(2);
            expect(imported.summary.cwd).toBe(canonicalProject);

            const stateDir = join(
                env.config.configuration.paths.agentHome,
                "foreign-agents",
                "claude_code",
                "claude",
            );
            const ledger = new ForeignSessionLedger(stateDir, imported.agentId);
            const primed = await ledger.load();
            expect(primed?.activeSessionId).toBe("ext-sess-42");
            expect(primed?.cwd).toBe(canonicalProject);
            expect(primed?.checkpoints[0]?.consumed).toBe(1);
            expect(primed?.checkpoints[0]?.fingerprint).toBe(
                transcriptFingerprint([externalTranscript.messages[0]!]),
            );
        });

        it("erases the newly created agent and rethrows when primeExternalSessionLedger fails during importExternalSession()", async () => {
            const env = await createTestHarnessEnv();
            const externalTranscript: ExternalSessionTranscript = {
                summary: {
                    id: "ext-ledger-fail",
                    cwd: env.workspaceDir,
                    title: "Ledger Failure Session",
                    updatedAt: 1_700_000_000_000,
                    createdAt: 1_699_999_000_000,
                    messageCount: 1,
                },
                messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
            };
            const fakeExternalProvider = new FakeHarnessProvider([], {
                externalSessions: {
                    list: async () => ({
                        sessions: [externalTranscript.summary],
                        nextCursor: null,
                    }),
                    read: async () => externalTranscript,
                },
            });
            vi.spyOn(env.config, "createForeignProviderForRoute").mockReturnValue({
                route: { harnessId: "claude_code", providerId: "claude" } as never,
                provider: fakeExternalProvider,
            });

            let createdAgentId: string | undefined;
            const origCommit = env.harnesses.commitExternalSessionImport.bind(env.harnesses);
            const commitSpy = vi
                .spyOn(env.harnesses, "commitExternalSessionImport")
                .mockImplementation(async (ctx, prepared, extra) => {
                    const res = await origCommit(ctx, prepared, extra);
                    createdAgentId = res.agentId;
                    return res;
                });
            const ledgerSpy = vi
                .spyOn(ForeignSessionLedger.prototype, "recordTurn")
                .mockRejectedValueOnce(new Error("ENOSPC: ledger write failed"));
            try {
                await expect(
                    env.harnesses.importExternalSession(env.ctx, "claude_code", "ext-ledger-fail", {
                        cwd: env.workspaceDir,
                    }),
                ).rejects.toThrow("ENOSPC: ledger write failed");
                expect(createdAgentId).toBeDefined();
                // Zero orphaned agent remains in AgentSystem or initialContext store!
                expect(await env.system.config(env.ctx, createdAgentId!)).toBeUndefined();
            } finally {
                commitSpy.mockRestore();
                ledgerSpy.mockRestore();
            }
        });
    });

    describe("slash commands", () => {
        it("contributes normalized non-colliding harness slash commands and always routes execution through agents.send", async () => {
            const env = await createTestHarnessEnv();
            // Install a real workspace skill named "my-skill" to prove collision filtering with SkillsModule.
            const skillDir = join(env.workspaceDir, ".agents", "skills", "my-skill");
            await mkdir(skillDir, { recursive: true });
            await writeFile(
                join(skillDir, "SKILL.md"),
                "---\nname: my-skill\ndescription: Project skill.\n---\nDo the project skill.\n",
                "utf8",
            );

            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
            });

            const nativeInvocations: Array<{ readonly name: string; readonly args?: string }> = [];
            const updatedAgents: string[] = [];
            const stopUpdated = env.harnesses.onCommandsUpdated((agentId) => {
                updatedAgents.push(agentId);
            });

            const sessionWithInvoke = new FakeHarnessSession(agent.id, [], undefined, [
                {
                    name: "compact", // Collides with CompactionsModule -> must be skipped!
                    description: "Duplicate compact",
                    hasArguments: false,
                    source: "harness",
                },
                {
                    name: "my-skill", // Collides with SkillsModule -> must be skipped!
                    description: "Duplicate skill",
                    hasArguments: true,
                    source: "harness",
                },
                {
                    name: "/review", // Leading slash trimmed!
                    description: "Run native code review.",
                    hasArguments: true,
                    source: "harness",
                },
                {
                    name: "review", // Duplicate within harness list -> skipped!
                    description: "Second review",
                    hasArguments: true,
                    source: "harness",
                },
                {
                    name: "status",
                    description: "   ", // Empty description -> fallback description!
                    hasArguments: false,
                    source: "harness",
                },
                {
                    name: "bad name with spaces!", // Invalid name -> dropped!
                    description: "Invalid",
                    hasArguments: false,
                    source: "harness",
                },
            ]);
            sessionWithInvoke.setPorts({
                commands: {
                    list: () => sessionWithInvoke.listCommands(),
                    subscribe: (listener) => sessionWithInvoke.subscribeCommands(listener),
                    invoke: async (_ctx, name, args) => {
                        nativeInvocations.push({ name, ...(args === undefined ? {} : { args }) });
                    },
                },
            });

            env.setLiveSession(
                agent.id,
                makeLiveForeignSession({
                    agentId: agent.id,
                    harnessId: "claude_code",
                    harnessType: "claude-code",
                    provider: env.provider,
                    session: sessionWithInvoke,
                }),
            );
            expect(updatedAgents).toContain(agent.id);

            const catalog = await env.slashCommands.refresh(env.ctx, agent.id);
            const names = catalog.commands.map((c) => c.descriptor.name);
            expect(names).toContain("compact");
            expect(names).toContain("my-skill");
            expect(names).toContain("review");
            expect(names).toContain("status");
            expect(names).not.toContain("bad name with spaces!");

            const reviewCmd = catalog.commands.find(
                (c) => c.descriptor.name === "review",
            )!.descriptor;
            expect(reviewCmd.kind).toBe("harness");
            expect(reviewCmd.hasArguments).toBe(true);

            const statusCmd = catalog.commands.find(
                (c) => c.descriptor.name === "status",
            )!.descriptor;
            expect(statusCmd.description).toBe("Run /status.");

            // Even when a live Claude session attaches ports.commands.invoke, slash commands MUST
            // route through agents.send(...) preserving mode/permissionMode/streaming/checkpoints
            // and NEVER call direct ports.commands.invoke!
            let observedPermissionMode: string | undefined;
            let observedAgentId: string | undefined;
            env.provider.pushTurn({
                replyText: "review ok",
                onRun: (runCtx) => {
                    observedPermissionMode = agentPermissionMode(runCtx);
                    observedAgentId = agentId(runCtx);
                },
            });
            await env.slashCommands.invoke(env.ctx, agent.id, "review", {
                ...SAMPLE_SLASH_INVOCATION,
                mode: {
                    ...SAMPLE_SLASH_INVOCATION.mode,
                    permissionMode: "read_only",
                },
                arguments: "auth changes",
            });
            await agent.waitForIdle();
            expect(nativeInvocations).toEqual([]);
            expect(observedPermissionMode).toBe("read_only");
            expect(observedAgentId).toBe(agent.id);
            const claudeProviderSession = env.provider.sessions.get(agent.id)!;
            expect(claudeProviderSession.requests.at(-1)!.context.messages.at(-1)).toEqual({
                role: "user",
                content: [{ type: "text", text: "/review auth changes" }],
            });

            // Sessions without NativeCommandsPort.invoke also queue `/name [args]` via agents.send.
            const sessionWithoutInvoke = new FakeHarnessSession(agent.id, [], undefined, [
                {
                    name: "doctor",
                    description: "Run harness diagnostics.",
                    hasArguments: true,
                    source: "harness",
                },
            ]);
            sessionWithoutInvoke.setPorts({
                commands: {
                    list: () => sessionWithoutInvoke.listCommands(),
                    subscribe: (listener) => sessionWithoutInvoke.subscribeCommands(listener),
                },
            });
            env.setLiveSession(
                agent.id,
                makeLiveForeignSession({
                    agentId: agent.id,
                    harnessId: "opencode",
                    harnessType: "opencode",
                    provider: env.provider,
                    session: sessionWithoutInvoke,
                }),
            );

            env.provider.pushTurn({ replyText: "diagnostics ok" });
            await env.slashCommands.invoke(env.ctx, agent.id, "doctor", {
                ...SAMPLE_SLASH_INVOCATION,
                arguments: "--verbose",
            });
            await agent.waitForIdle();

            const providerSession = env.provider.sessions.get(agent.id)!;
            const lastMsg = providerSession.requests.at(-1)!.context.messages.at(-1);
            expect(lastMsg).toEqual({
                role: "user",
                content: [{ type: "text", text: "/doctor --verbose" }],
            });

            // Emitting updated commands notifies listeners.
            updatedAgents.length = 0;
            sessionWithoutInvoke.emitCommands([
                {
                    name: "clear",
                    description: "Clear screen.",
                    hasArguments: false,
                    source: "harness",
                },
            ]);
            expect(updatedAgents).toEqual([agent.id]);
            stopUpdated();
        });

        it("routes Claude slash commands through agents.send without blocking on turn completion and preserves read_only permissionMode", async () => {
            const env = await createTestHarnessEnv();
            const agent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
                metadata: { initialMode: SAMPLE_SLASH_INVOCATION.mode },
            });
            const updateMetadataSpy = vi.spyOn(env.system, "updateMetadata");

            const directInvokeSpy = vi.fn(async () => undefined);
            const liveClaudeSession = new FakeHarnessSession(agent.id, [], undefined, [
                {
                    name: "review",
                    description: "Review staged changes.",
                    hasArguments: true,
                    source: "harness",
                },
            ]);
            liveClaudeSession.setPorts({
                commands: {
                    list: () => liveClaudeSession.listCommands(),
                    subscribe: (listener) => liveClaudeSession.subscribeCommands(listener),
                    invoke: directInvokeSpy,
                },
            });
            env.setLiveSession(
                agent.id,
                makeLiveForeignSession({
                    agentId: agent.id,
                    harnessId: "claude_code",
                    harnessType: "claude-code",
                    provider: env.provider,
                    session: liveClaudeSession,
                }),
            );

            let releaseTurn!: () => void;
            const turnGate = new Promise<void>((resolve) => {
                releaseTurn = resolve;
            });
            let observedPermissionMode: string | undefined;
            let turnStarted = false;
            env.provider.pushTurn({
                replyText: "read-only review result",
                gate: turnGate,
                onStarted: () => {
                    turnStarted = true;
                },
                onRun: (runCtx) => {
                    observedPermissionMode = agentPermissionMode(runCtx);
                },
            });

            // invokeSlashCommand returns as soon as the message is queued (202 Accepted semantics),
            // never waiting for the gated turn or bypassing agents.send, and updates lastMode /
            // clears initialMode just like SkillsModule and POST /v0/agents/:id/messages.
            const requestedMode = {
                providerId: DEFAULT_MODEL.providerId,
                modelId: DEFAULT_MODEL.id,
                effort: "high",
                serviceTier: null,
                permissionMode: "read_only" as const,
            };
            await env.harnesses.invokeSlashCommand(env.ctx, agent.id, "review", {
                arguments: "src/index.ts",
                mutationId: "mut-slash-ro",
                mode: requestedMode,
            });
            expect(directInvokeSpy).not.toHaveBeenCalled();
            expect(updateMetadataSpy).toHaveBeenCalledWith(expect.anything(), agent.id, {
                lastMode: requestedMode,
                initialMode: null,
            });
            const updatedConfig = await env.system.config(env.ctx, agent.id);
            expect(updatedConfig?.metadata?.["lastMode"]).toEqual(requestedMode);
            expect(updatedConfig?.metadata?.["initialMode"]).toBeNull();

            await vi.waitFor(() => expect(turnStarted).toBe(true));
            releaseTurn();
            await agent.waitForIdle();

            expect(observedPermissionMode).toBe("read_only");
            const providerSession = env.provider.sessions.get(agent.id)!;
            const lastRequest = providerSession.requests.at(-1)!;
            expect(lastRequest.effort).toBe("high");
            expect(lastRequest.context.messages.at(-1)).toEqual({
                role: "user",
                content: [{ type: "text", text: "/review src/index.ts" }],
            });
            expect(await env.harnesses.checkpoints(env.ctx, agent.id)).toHaveLength(1);
        });

        it("clears stale cached slash commands and fires onCommandsUpdated when a live session is replaced", async () => {
            const env = await createTestHarnessEnv();
            const agent = await env.system.create(env.ctx, {});
            const updates: string[] = [];
            const stop = env.harnesses.onCommandsUpdated((agentId) => updates.push(agentId));

            // Session 1 exposes /review.
            const session1 = new FakeHarnessSession(agent.id, [], undefined, [
                {
                    name: "review",
                    description: "Review PR.",
                    hasArguments: false,
                    source: "harness",
                },
            ]);
            session1.setPorts({
                commands: {
                    list: () => session1.listCommands(),
                    subscribe: (listener) => session1.subscribeCommands(listener),
                },
            });
            env.setLiveSession(
                agent.id,
                makeLiveForeignSession({
                    agentId: agent.id,
                    harnessId: "claude_code",
                    harnessType: "claude-code",
                    provider: env.provider,
                    session: session1,
                }),
            );
            expect(
                (await env.harnesses.slashCommands(env.ctx, agent.id)).map((c) => c.name),
            ).toEqual(["review"]);
            expect(updates).toEqual([agent.id]);

            // Replaced with Session 2 that has NO commands port -> stale cache must be cleared & notified!
            updates.length = 0;
            const session2 = new FakeHarnessSession(agent.id, []);
            env.setLiveSession(
                agent.id,
                makeLiveForeignSession({
                    agentId: agent.id,
                    harnessId: "codex_cli",
                    harnessType: "codex-cli",
                    provider: env.provider,
                    session: session2,
                }),
            );
            expect(await env.harnesses.slashCommands(env.ctx, agent.id)).toEqual([]);
            expect((await env.harnesses.capabilities(env.ctx, agent.id)).nativeCommands).toBe(
                false,
            );
            expect(updates).toEqual([agent.id]);

            // Session 3 exposes /status, then replaced by Session 4 whose commands.list() is empty.
            const session3 = new FakeHarnessSession(agent.id, [], undefined, [
                {
                    name: "status",
                    description: "Status.",
                    hasArguments: false,
                    source: "harness",
                },
            ]);
            session3.setPorts({
                commands: {
                    list: () => session3.listCommands(),
                    subscribe: (listener) => session3.subscribeCommands(listener),
                },
            });
            env.setLiveSession(
                agent.id,
                makeLiveForeignSession({
                    agentId: agent.id,
                    harnessId: "claude_code",
                    harnessType: "claude-code",
                    provider: env.provider,
                    session: session3,
                }),
            );
            expect(
                (await env.harnesses.slashCommands(env.ctx, agent.id)).map((c) => c.name),
            ).toEqual(["status"]);

            updates.length = 0;
            const session4 = new FakeHarnessSession(agent.id, [], undefined, []);
            session4.setPorts({
                commands: {
                    list: () => session4.listCommands(),
                    subscribe: (listener) => session4.subscribeCommands(listener),
                },
            });
            env.setLiveSession(
                agent.id,
                makeLiveForeignSession({
                    agentId: agent.id,
                    harnessId: "opencode",
                    harnessType: "opencode",
                    provider: env.provider,
                    session: session4,
                }),
            );
            expect(await env.harnesses.slashCommands(env.ctx, agent.id)).toEqual([]);
            expect(updates).toEqual([agent.id]);

            // A late onHarnessCommandsChanged event from a superseded harness must be ignored!
            updates.length = 0;
            env.emitCommandsChanged(agent.id, "claude_code", [
                {
                    name: "stale-cmd",
                    description: "Should be ignored.",
                    hasArguments: false,
                    source: "harness",
                },
            ]);
            expect(await env.harnesses.slashCommands(env.ctx, agent.id)).toEqual([]);
            expect(updates).toEqual([]);

            stop();
        });
    });

    describe("capabilities and runtime wiring", () => {
        it("derives closed HarnessAgentCapabilities from ports, existing workspace dir, live fork lineage, and redo state", async () => {
            const env = await createTestHarnessEnv();
            const agentNoWorkspace = await env.system.create(env.ctx, {});
            const capsNoWorkspace = await env.harnesses.capabilities(env.ctx, agentNoWorkspace.id);
            expect(isHarnessAgentCapabilities(capsNoWorkspace)).toBe(true);
            expect(capsNoWorkspace).toEqual({
                steering: "interrupt",
                compaction: "none",
                rewind: {
                    conversation: true,
                    files: false,
                    fileCoverage: "none",
                    dryRun: true,
                },
                fork: true,
                redo: false,
                nativeCommands: false,
                externalSessions: false,
            });

            // Workspace configured to a missing directory must NOT claim rewind.files: true!
            const missingDirAgent = await env.system.create(env.ctx, {
                modules: { compute: { cwd: join(env.rootDir, "nonexistent-dir") } },
            });
            const capsMissingDir = await env.harnesses.capabilities(env.ctx, missingDirAgent.id);
            expect(capsMissingDir.rewind).toEqual({
                conversation: true,
                files: false,
                fileCoverage: "none",
                dryRun: true,
            });

            const agentWithWorkspace = await env.system.create(env.ctx, {
                modules: { compute: { cwd: env.workspaceDir } },
            });
            const capsHappyWorkspace = await env.harnesses.capabilities(
                env.ctx,
                agentWithWorkspace.id,
            );
            expect(capsHappyWorkspace).toEqual({
                steering: "interrupt",
                compaction: "none",
                rewind: {
                    conversation: true,
                    files: true,
                    fileCoverage: "workspace_snapshot",
                    dryRun: true,
                },
                fork: true,
                redo: false,
                nativeCommands: false,
                externalSessions: false,
            });

            // Attach a Codex-like session (live steering, native compaction, conversation rewind, no native file rewind, externalSessions on provider).
            const providerWithExternal = new FakeHarnessProvider([], {
                externalSessions: {
                    list: async () => ({ sessions: [] }),
                    read: async () => undefined,
                },
            });
            const codexLikeSession = new FakeHarnessSession(agentWithWorkspace.id, []);
            codexLikeSession.setPorts({
                steering: { steer: async () => true },
                compaction: {
                    mode: "native",
                    compact: async (_ctx, options) => ({
                        status: "cancelled",
                        context: options.context,
                    }),
                },
                rewind: {
                    supports: {
                        conversation: true,
                        files: false,
                        fileCoverage: "none",
                        dryRun: false,
                    },
                    rewind: async () => ({
                        ok: true,
                        canRewind: true,
                        fileCoverage: "none",
                        conversationRewound: true,
                        filesRewound: false,
                    }),
                },
                fork: {
                    fork: async () => ({ nativeSessionId: "f1", inheritsFileHistory: false }),
                },
                commands: {
                    list: () => [],
                    subscribe: () => () => undefined,
                },
            });
            env.setLiveSession(
                agentWithWorkspace.id,
                makeLiveForeignSession({
                    agentId: agentWithWorkspace.id,
                    harnessId: "codex_cli",
                    harnessType: "codex-cli",
                    provider: providerWithExternal,
                    session: codexLikeSession,
                }),
            );

            const capsCodex = await env.harnesses.capabilities(env.ctx, agentWithWorkspace.id);
            expect(isHarnessAgentCapabilities(capsCodex)).toBe(true);
            expect(capsCodex).toEqual({
                steering: "live",
                compaction: "native",
                rewind: {
                    conversation: true,
                    files: true,
                    fileCoverage: "workspace_snapshot",
                    dryRun: true,
                },
                fork: true,
                redo: false,
                nativeCommands: true,
                externalSessions: true,
            });

            // Freshly forked Claude-like session BEFORE any SQLite turn already reports workspace_snapshot via liveLatest.forkedFromSessionId.
            const claudeLikeSession = new FakeHarnessSession(agentWithWorkspace.id, []);
            claudeLikeSession.setPorts({
                rewind: {
                    supports: {
                        conversation: true,
                        files: true,
                        fileCoverage: "harness_tracked_tools",
                        dryRun: true,
                    },
                    rewind: async () => ({
                        ok: true,
                        canRewind: true,
                        fileCoverage: "harness_tracked_tools",
                        conversationRewound: false,
                        filesRewound: true,
                    }),
                },
                checkpoints: {
                    latestCheckpoint: () => claudeLikeSession.latestCheckpointInfo(),
                    checkpoints: () => claudeLikeSession.allCheckpointInfos(),
                },
            });
            env.setLiveSession(
                agentWithWorkspace.id,
                makeLiveForeignSession({
                    agentId: agentWithWorkspace.id,
                    harnessId: "claude_code",
                    harnessType: "claude-code",
                    provider: providerWithExternal,
                    session: claudeLikeSession,
                }),
            );
            expect(
                (await env.harnesses.capabilities(env.ctx, agentWithWorkspace.id)).rewind
                    .fileCoverage,
            ).toBe("harness_tracked_tools");

            // Setting live forkedFromSessionId before turn 0 immediately downgrades fileCoverage.
            claudeLikeSession.setCheckpoints([
                {
                    nativeSessionId: "s-pre-turn-fork",
                    consumed: 1,
                    fingerprint: "fp-pre-turn",
                    forkedFromSessionId: "s-origin",
                },
            ]);
            expect(
                (await env.harnesses.capabilities(env.ctx, agentWithWorkspace.id)).rewind
                    .fileCoverage,
            ).toBe("workspace_snapshot");

            // Plan removal clears cached plan.
            env.emitPlan(agentWithWorkspace.id, "codex_cli", {
                entries: [{ content: "Plan", status: "pending" }],
            });
            expect(env.harnesses.latestPlan(agentWithWorkspace.id)).toBeDefined();
            env.emitPlan(agentWithWorkspace.id, "codex_cli", {
                removed: true,
                entries: [],
            });
            expect(env.harnesses.latestPlan(agentWithWorkspace.id)).toBeUndefined();
        }, 15_000);

        it("wires HarnessesModule into startHappyAgentRuntime with background slash command refresh and clean shutdown", async () => {
            const happyHome = await mkdtemp(join(tmpdir(), "happy-harnesses-runtime-"));
            const workspaceDir = join(happyHome, "workspace");
            await mkdir(workspaceDir, { recursive: true });
            const filePath = join(workspaceDir, "runtime.txt");
            await writeFile(filePath, "initial\n", "utf8");

            let capturedCommandsListener:
                | ((
                      agentId: string,
                      harnessId: string,
                      commands: readonly HarnessSlashCommand[],
                  ) => void)
                | undefined;
            let listenerUnsubscribed = false;

            const originalOnCommandsChanged = ConfigModule.prototype.onHarnessCommandsChanged;
            vi.spyOn(ConfigModule.prototype, "onHarnessCommandsChanged").mockImplementation(
                function (this: ConfigModule, listener) {
                    capturedCommandsListener = listener;
                    const realUnsub = originalOnCommandsChanged.call(this, listener);
                    return () => {
                        listenerUnsubscribed = true;
                        realUnsub();
                    };
                },
            );

            const provider = new FakeHarnessProvider();
            const providers = new AgentProviders();
            providers.add("gym", provider, "codex");

            let runtime: HappyAgentRuntime | undefined;
            cleanups.push(async () => {
                await runtime?.close();
                await rm(happyHome, { recursive: true, force: true });
            });

            runtime = await startHappyAgentRuntime({
                happyHome,
                inference: {
                    models: [
                        {
                            defaultEffort: "medium",
                            effortLevels: ["low", "medium", "high"],
                            id: "gym/model",
                            name: "Gym Model",
                            providerId: "gym",
                        },
                    ],
                    providers,
                },
            });

            expect(runtime.harnesses).toBe(runtime.modules.harnesses);
            expect(capturedCommandsListener).toBeDefined();

            const agent = await runtime.system.create(runtime.ctx, {
                modules: { compute: { cwd: workspaceDir } },
            });
            expect(agent.module("harnesses")).toBeDefined();

            // Prime the cached catalog first, then emit harness commands to prove
            // startHappyAgentRuntime's background slashCommands.refresh updates it!
            const initialCatalog = await runtime.modules.slashCommands.catalog(
                runtime.ctx,
                agent.id,
            );
            expect(initialCatalog.some((c) => c.name === "runtime-review")).toBe(false);

            capturedCommandsListener!(agent.id, "claude_code", [
                {
                    name: "runtime-review",
                    description: "Run review in runtime.",
                    hasArguments: true,
                    source: "harness",
                },
            ]);
            await waitForCondition(async () => {
                const catalog = await runtime!.modules.slashCommands.catalog(
                    runtime!.ctx,
                    agent.id,
                );
                return catalog.some((c) => c.name === "runtime-review");
            });

            // Turn checkpoints and rewind/redo work end-to-end through runtime.harnesses.
            provider.pushTurn({
                replyText: "edited",
                onRun: async () => {
                    await writeFile(filePath, "turn-0\n", "utf8");
                },
            });
            await agent.send(runtime.ctx, {
                role: "user",
                content: [{ type: "text", text: "edit runtime.txt" }],
            });
            await agent.waitForIdle();

            const dbCtx = withAgentDatabase(runtime.ctx, runtime.database);
            const rewound = await runtime.harnesses.rewind(dbCtx, agent.id, {
                targetTurnIndex: -1,
                scope: "files",
            });
            expect(rewound.ok).toBe(true);
            expect(await readFile(filePath, "utf8")).toBe("initial\n");

            const redone = await runtime.harnesses.redo(dbCtx, agent.id);
            expect(redone.ok).toBe(true);
            expect(await readFile(filePath, "utf8")).toBe("turn-0\n");

            // Closing the runtime cleanly closes HarnessesModule and unsubscribes config listeners.
            await runtime.close();
            runtime = undefined;
            expect(listenerUnsubscribed).toBe(true);
        }, 15_000);

        it("degrades misconfigured throwing foreign harness routes to externalSessions: false in listHarnesses() without failing sibling harnesses", async () => {
            const fakeHome = await mkdtemp(join(tmpdir(), "happy-harnesses-list-home-"));
            cleanups.push(async () => {
                await rm(fakeHome, { recursive: true, force: true });
            });
            const env = await createTestHarnessEnv({
                toml: [
                    "[providers.claude]",
                    'type = "claude"',
                    "enabled = true",
                    "[providers.codex]",
                    'type = "codex"',
                    "enabled = true",
                    "[harnesses.claude_code]",
                    "enabled = true",
                    // Real throwing config: Claude Code rejects custom start.args in createProvider().
                    'args = ["--unsupported-custom-flag"]',
                    "[harnesses.codex_cli]",
                    "enabled = true",
                ].join("\n"),
                environment: {
                    HAPPY_AGENT_APPLICATIONS_DIRECTORY: "",
                    HAPPY_AGENT_PROGRAM_DIRECTORIES: "",
                    HOME: fakeHome,
                    PATH: "/usr/bin:/bin",
                },
            });

            // Confirm claude_code genuinely throws in createForeignProviderForRoute on this config.
            expect(() => env.config.createForeignProviderForRoute("claude_code", "claude")).toThrow(
                /does not accept custom start\.args/iu,
            );

            expect(env.harnesses.listHarnesses()).toEqual([
                {
                    id: "claude_code",
                    name: "Claude Code",
                    type: "claude-code",
                    providerId: "claude",
                    externalSessions: false,
                },
                {
                    id: "codex_cli",
                    name: "Codex CLI",
                    type: "codex-cli",
                    providerId: "codex",
                    externalSessions: true,
                },
            ]);
        });
    });
});
