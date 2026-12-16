import { createHash } from "node:crypto";
import { readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { createId } from "@paralleldrive/cuid2";
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import {
    agentModuleConfig,
    type AgentConfig,
    type AgentModule,
    type AgentModuleHooks,
    type AgentSystemRef,
} from "@slopus/happy-agent-base";
import {
    invokeSlashCommandRequestSchema,
    MAX_SLASH_COMMAND_DESCRIPTION_LENGTH,
    MAX_SLASH_COMMAND_NAME_LENGTH,
    type InvokeSlashCommandRequest,
} from "@slopus/happy-agent-client";
import {
    deriveHarnessCapabilities,
    ForeignSessionLedger,
    transcriptFingerprint,
    type ExternalSessionListResult,
    type ExternalSessionSummary,
    type HarnessForkResult,
    type HarnessPlanUpdate,
    type HarnessRewindRequest,
    type HarnessRewindResult,
    type HarnessSlashCommand,
    type HarnessTurnCheckpointInfo,
    type HarnessTurnDiffUpdate,
    type SessionAgentBlock,
    type SessionAssistantBlock,
    type SessionInputBlock,
    type SessionMessage,
    type SessionOutputBlock,
} from "@slopus/happy-providers";
import { afterCommit, mapAsyncLock, type Context, type MapAsyncLock } from "@steve.kite/stdlib";

import { CompactionsModule } from "../compactions/index.js";
import { ConfigModule, type LiveForeignSession } from "../config/index.js";
import { EventsModule } from "../events/index.js";
import {
    HistoryModule,
    MAX_HISTORY_PAGE_SIZE,
    type HistoryMessage,
    type HistoryRecord,
} from "../history/index.js";
import { USER_MESSAGE_ORIGIN_METADATA } from "../impl/messageOrigin.js";
import { SkillsModule } from "../skills/index.js";
import {
    slashCommandDefinitionSchema,
    type SlashCommandContributor,
    type SlashCommandDefinition,
} from "../slashCommands/index.js";
import { WorkspacesModule } from "../workspaces/index.js";
import {
    assertHarnessId,
    assertWorkspaceSnapshotId,
    harnessAgentCapabilitiesSchema,
    harnessCheckpointSummarySchema,
    harnessIdSchema,
    harnessModuleForkRequestSchema,
    harnessModuleForkResultSchema,
    harnessModuleRedoResultSchema,
    harnessModuleRewindRequestSchema,
    harnessModuleRewindResultSchema,
    harnessNativeIdSchema,
    harnessSummarySchema,
    harnessTypeSchema,
    isWorkspaceSnapshotId,
    MAX_HARNESS_COUNT,
    MAX_HARNESS_DIFF_FILES,
    MAX_HARNESS_ERROR_LENGTH,
    MAX_HARNESS_ID_LENGTH,
    MAX_HARNESS_NATIVE_ID_LENGTH,
    MAX_HARNESS_PATH_LENGTH,
    MAX_HARNESS_TITLE_LENGTH,
    type HarnessAgentCapabilities,
    type HarnessBranchStateRecord,
    type HarnessCheckpointSummary,
    type HarnessFileRewindCoverage,
    type HarnessModuleForkRequest,
    type HarnessModuleForkResult,
    type HarnessModuleRedoResult,
    type HarnessModuleRewindRequest,
    type HarnessModuleRewindResult,
    type HarnessSummary,
    type HarnessTurnCheckpointRecord,
    type HarnessType,
} from "./HarnessTypes.js";
import { WorkspaceCheckpointStore } from "./impl/WorkspaceCheckpointStore.js";
import {
    harnessCheckpointMigrations,
    TurnCheckpointDatabase,
    type ListCheckpointsOptions,
} from "./persistence/TurnCheckpointDatabase.js";

const MAX_CACHED_AGENTS = 1_000;
const MAX_FORK_HISTORY_PAGES = 200;
const MAX_EXTERNAL_SESSION_LIST_LIMIT = 1_000;
const MAX_ALLOWED_ROOTS = 256;
const HISTORY_TAIL_SAMPLE_LIMIT = 20;

const computeCwdConfigSchema = Type.Object(
    {
        cwd: Type.String({
            minLength: 1,
            maxLength: MAX_HARNESS_PATH_LENGTH,
            pattern: "^[^\\u0000]+$",
        }),
    },
    { additionalProperties: true },
);

const importedHarnessMetadataSchema = Type.Object(
    {
        importedHarnessId: harnessIdSchema,
    },
    { additionalProperties: true },
);

const externalSessionPathSchema = Type.String({
    minLength: 1,
    maxLength: MAX_HARNESS_PATH_LENGTH,
    pattern: "^[^\\u0000]+$",
});

export const harnessExternalSessionListOptionsSchema = Type.Object(
    {
        providerId: Type.Optional(harnessIdSchema),
        cwd: Type.Optional(externalSessionPathSchema),
        cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 1_024 })),
        limit: Type.Optional(
            Type.Integer({ minimum: 1, maximum: MAX_EXTERNAL_SESSION_LIST_LIMIT }),
        ),
    },
    { additionalProperties: false },
);
export type HarnessExternalSessionListOptions = Static<
    typeof harnessExternalSessionListOptionsSchema
>;

export const harnessExternalSessionImportOptionsSchema = Type.Object(
    {
        providerId: Type.Optional(harnessIdSchema),
        cwd: Type.Optional(externalSessionPathSchema),
        defaultCwd: Type.Optional(externalSessionPathSchema),
        model: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
        title: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_HARNESS_TITLE_LENGTH })),
        allowedRoots: Type.Optional(
            Type.Array(externalSessionPathSchema, { maxItems: MAX_ALLOWED_ROOTS }),
        ),
    },
    { additionalProperties: false },
);
export type HarnessExternalSessionImportOptions = Static<
    typeof harnessExternalSessionImportOptionsSchema
>;

/** Optional API-level config fields merged into an imported external session's `AgentConfig`. */
export interface HarnessImportedAgentConfig {
    readonly provenance?: AgentConfig["provenance"];
    readonly environment?: AgentConfig["environment"];
    readonly compute?: Readonly<Record<string, unknown>>;
    readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Validated, side-effect-free external session payload ready for atomic DB creation. */
export interface PreparedExternalSessionImport {
    readonly harnessId: string;
    readonly providerId: string;
    readonly externalSessionId: string;
    readonly canonicalCwd: string;
    readonly stateDirectory: string;
    readonly sanitizedSeed: readonly SessionMessage[];
    readonly title?: string;
    readonly model?: string;
    readonly summary: ExternalSessionSummary;
    readonly messageCount: number;
}

/** Validated, side-effect-free fork payload ready for atomic DB creation and attachment. */
export interface PreparedHarnessFork {
    readonly sourceAgentId: string;
    readonly parentOfSource: string | null;
    readonly forkedConfig: AgentConfig;
    readonly messages: readonly SessionMessage[];
    readonly upToCheckpointId?: string;
    readonly nativeSessionId?: string;
    readonly inheritsFileHistory: boolean;
    readonly nativeLedger?: {
        readonly stateDirectory: string;
        readonly cwd: string;
        readonly nativeSessionId: string;
        readonly parentNativeSessionId?: string;
    };
}

export const harnessExternalSessionSummarySchema = Type.Object(
    {
        id: harnessNativeIdSchema,
        cwd: Type.Union([Type.String({ maxLength: MAX_HARNESS_PATH_LENGTH }), Type.Null()]),
        title: Type.Union([Type.String({ maxLength: 4_096 }), Type.Null()]),
        updatedAt: Type.Union([Type.Number(), Type.Null()]),
        createdAt: Type.Union([Type.Number(), Type.Null()]),
        messageCount: Type.Optional(Type.Integer({ minimum: 0, maximum: MAX_HARNESS_COUNT })),
    },
    { additionalProperties: false },
);

export const harnessExternalSessionImportResultSchema = Type.Object(
    {
        agentId: harnessIdSchema,
        summary: harnessExternalSessionSummarySchema,
        messageCount: Type.Integer({ minimum: 0, maximum: MAX_HARNESS_COUNT }),
    },
    { additionalProperties: false },
);
export type HarnessExternalSessionImportResult = Static<
    typeof harnessExternalSessionImportResultSchema
>;

export type HarnessCommandsUpdatedListener = (agentId: string) => void;
export type HarnessCheckpointsUpdateSource = "turn" | "rewind" | "redo";
export type HarnessCheckpointsUpdatedListener = (
    agentId: string,
    source: HarnessCheckpointsUpdateSource,
) => void;
export type HarnessPlanUpdatedListener = (agentId: string, plan: HarnessPlanUpdate) => void;
export type HarnessDiffUpdatedListener = (agentId: string, diff: HarnessTurnDiffUpdate) => void;

export type HarnessErrorCode =
    | "not_found"
    | "unsupported"
    | "invalid_input"
    | "forbidden"
    | "conflict";

/** Typed error raised by `HarnessesModule` across module/API boundaries. */
export class HarnessError extends Error {
    readonly code: HarnessErrorCode;

    constructor(code: HarnessErrorCode, message: string) {
        super(message);
        this.name = "HarnessError";
        this.code = code;
    }
}

interface NativeCheckpointSnapshot {
    readonly count: number;
    readonly latestKey: string | null;
}

interface PendingTurnState {
    readonly turnId: string;
    readonly workspaceId?: string;
    readonly cwd?: string;
    readonly treeSha?: string;
    readonly startedAt: number;
    readonly preTurnNativeCheckpoint: NativeCheckpointSnapshot;
    readonly preTurnHistoryPosition?: number;
}

/**
 * Coordinates harness-native and fallback workspace capabilities across every agent:
 * per-turn workspace checkpoints, native-first file/conversation rewind with selective Git
 * snapshot fallback, 1-step redo, conversation forking, external session discovery/import,
 * derived capability reporting, and native harness slash commands.
 */
export class HarnessesModule implements AgentModule, SlashCommandContributor {
    readonly name = "harnesses";
    readonly migrations = harnessCheckpointMigrations;

    readonly #config: ConfigModule;
    readonly #events: EventsModule;
    readonly #history: HistoryModule;
    readonly #workspaces: WorkspacesModule;
    readonly #compactions: CompactionsModule;
    readonly #skills: SkillsModule;
    readonly #snapshots: WorkspaceCheckpointStore;
    readonly #db: TurnCheckpointDatabase;

    readonly #latestPlans = new Map<string, HarnessPlanUpdate>();
    readonly #latestDiffs = new Map<string, HarnessTurnDiffUpdate>();
    readonly #latestCommands = new Map<string, readonly HarnessSlashCommand[]>();
    readonly #pendingTurnState = new Map<string, PendingTurnState>();
    readonly #sessionCommandUnsubscribes = new Map<string, () => void>();
    readonly #commandsUpdatedListeners = new Set<HarnessCommandsUpdatedListener>();
    readonly #checkpointsUpdatedListeners = new Set<HarnessCheckpointsUpdatedListener>();
    readonly #planUpdatedListeners = new Set<HarnessPlanUpdatedListener>();
    readonly #diffUpdatedListeners = new Set<HarnessDiffUpdatedListener>();
    readonly #agentLocks: MapAsyncLock<string> = mapAsyncLock();

    #configUnsubscribes: (() => void)[] = [];
    #agents: AgentSystemRef | undefined;
    #closed = false;

    constructor(
        config: ConfigModule,
        events: EventsModule,
        history: HistoryModule,
        workspaces: WorkspacesModule,
        compactions: CompactionsModule,
        skills: SkillsModule,
    ) {
        this.#config = config;
        this.#events = events;
        this.#history = history;
        this.#workspaces = workspaces;
        this.#compactions = compactions;
        this.#skills = skills;
        this.#snapshots = new WorkspaceCheckpointStore(
            join(config.configuration.paths.agentHome, "snapshots"),
        );
        this.#db = new TurnCheckpointDatabase();
    }

    /** Subscribe to changes in an agent's harness-advertised slash command catalog. */
    onCommandsUpdated(listener: HarnessCommandsUpdatedListener): () => void {
        this.#commandsUpdatedListeners.add(listener);
        return () => {
            this.#commandsUpdatedListeners.delete(listener);
        };
    }

    /** Subscribe to committed checkpoint lineage, rewind, and redo updates for an agent. */
    onCheckpointsUpdated(listener: HarnessCheckpointsUpdatedListener): () => void {
        this.#checkpointsUpdatedListeners.add(listener);
        return () => {
            this.#checkpointsUpdatedListeners.delete(listener);
        };
    }

    /** Subscribe to live harness execution plan updates for an agent. */
    onPlanUpdated(listener: HarnessPlanUpdatedListener): () => void {
        this.#planUpdatedListeners.add(listener);
        return () => {
            this.#planUpdatedListeners.delete(listener);
        };
    }

    /** Subscribe to live harness unified turn diff updates for an agent. */
    onDiffUpdated(listener: HarnessDiffUpdatedListener): () => void {
        this.#diffUpdatedListeners.add(listener);
        return () => {
            this.#diffUpdatedListeners.delete(listener);
        };
    }

    /** Most recent execution plan snapshot emitted by a foreign harness for `agentId`. */
    latestPlan(agentId: string): HarnessPlanUpdate | undefined {
        assertHarnessId(agentId, "agentId");
        const plan = this.#latestPlans.get(agentId);
        return plan === undefined ? undefined : structuredClone(plan);
    }

    /** Most recent unified turn diff emitted by a foreign harness for `agentId`. */
    latestDiff(agentId: string): HarnessTurnDiffUpdate | undefined {
        assertHarnessId(agentId, "agentId");
        const diff = this.#latestDiffs.get(agentId);
        return diff === undefined ? undefined : structuredClone(diff);
    }

    /** Durable per-turn checkpoints stored for `agentId`. */
    async checkpoints(
        ctx: Context,
        agentId: string,
        options?: ListCheckpointsOptions,
    ): Promise<readonly HarnessTurnCheckpointRecord[]> {
        return await this.#db.listCheckpoints(ctx, agentId, options);
    }

    /** Durable active lineage head and soft-revert redo state for `agentId`. */
    async branchState(
        ctx: Context,
        agentId: string,
    ): Promise<HarnessBranchStateRecord | undefined> {
        return await this.#db.getBranchState(ctx, agentId);
    }

    /**
     * Closed per-checkpoint capability summaries suitable for attaching to history runs.
     *
     * Targeting checkpoint `i` keeps turns `0..i` and drops turns `i+1..tip`, so file rewind
     * eligibility and coverage are anchored on `firstDropped = activeCheckpoints[i + 1]`. The
     * active tip drops nothing and reports `canRewindFiles: false, fileCoverage: "none"`.
     */
    async checkpointSummaries(
        ctx: Context,
        agentId: string,
    ): Promise<readonly HarnessCheckpointSummary[]> {
        assertHarnessId(agentId, "agentId");
        const live = this.#config.liveForeignSession(agentId);
        const activeCheckpoints = await this.#db.listCheckpoints(ctx, agentId, {
            includeRewound: false,
        });
        const cwd = await this.#agentCwd(ctx, agentId);
        const hasWorkspaceDir = cwd !== undefined && (await isExistingDirectory(cwd));

        return activeCheckpoints.map((checkpoint, index) => {
            const firstDroppedIndex = index + 1;
            const firstDropped = activeCheckpoints[firstDroppedIndex];
            if (firstDropped === undefined) {
                const tipSummary: HarnessCheckpointSummary = {
                    id: checkpoint.checkpointId,
                    turnIndex: checkpoint.turnIndex,
                    canRewindConversation: false,
                    canRewindFiles: false,
                    fileCoverage: "none",
                    canFork: true,
                };
                if (!Value.Check(harnessCheckpointSummarySchema, tipSummary)) {
                    throw new Error("HarnessesModule produced an invalid checkpoint summary.");
                }
                return tipSummary;
            }
            const nativeFileEligible = isNativeFileRewindEligible(
                live,
                activeCheckpoints,
                firstDroppedIndex,
            );
            const hasSnapshot =
                firstDropped.workspaceSnapshotTreeSha !== undefined && hasWorkspaceDir;
            const fileCoverage: HarnessFileRewindCoverage = nativeFileEligible
                ? "harness_tracked_tools"
                : hasSnapshot
                  ? "workspace_snapshot"
                  : "none";
            const summary: HarnessCheckpointSummary = {
                id: checkpoint.checkpointId,
                turnIndex: checkpoint.turnIndex,
                canRewindConversation:
                    this.#agents !== undefined ||
                    isNativeConversationRewindEligible(live, activeCheckpoints, index),
                canRewindFiles: nativeFileEligible || hasSnapshot,
                fileCoverage,
                canFork: true,
            };
            if (!Value.Check(harnessCheckpointSummarySchema, summary)) {
                throw new Error("HarnessesModule produced an invalid checkpoint summary.");
            }
            return summary;
        });
    }

    /**
     * Derive closed per-agent capabilities purely from the active session's optional ports,
     * live workspace directory availability, and durable redo state — zero vendor branching.
     */
    async capabilities(ctx: Context, agentId: string): Promise<HarnessAgentCapabilities> {
        assertHarnessId(agentId, "agentId");
        const live = this.#config.liveForeignSession(agentId);
        const base = deriveHarnessCapabilities(live?.session, live?.provider);
        const [cwd, branchState, activeCheckpoints] = await Promise.all([
            this.#agentCwd(ctx, agentId),
            this.#db.getBranchState(ctx, agentId),
            this.#db.listCheckpoints(ctx, agentId, { includeRewound: false }),
        ]);

        const hasWorkspaceSnapshots = cwd !== undefined && (await isExistingDirectory(cwd));

        const latestCheckpoint = activeCheckpoints.at(-1);
        const liveLatest = live?.session.ports?.checkpoints?.latestCheckpoint();
        const nativeFilesDisqualifiedByLineage =
            liveLatest?.forkedFromSessionId !== undefined ||
            (latestCheckpoint !== undefined &&
                (latestCheckpoint.forkedFromSessionId !== undefined ||
                    (live !== undefined &&
                        latestCheckpoint.harnessId !== undefined &&
                        latestCheckpoint.harnessId !== live.harnessId)));
        const effectiveNativeFiles = base.rewind.files && !nativeFilesDisqualifiedByLineage;
        const moduleCanRewindConversation = this.#agents !== undefined;
        const conversationRewind = moduleCanRewindConversation || base.rewind.conversation;

        const rewind = hasWorkspaceSnapshots
            ? {
                  conversation: conversationRewind,
                  files: true,
                  fileCoverage: (effectiveNativeFiles
                      ? "harness_tracked_tools"
                      : "workspace_snapshot") as HarnessFileRewindCoverage,
                  dryRun: true,
              }
            : {
                  conversation: conversationRewind,
                  files: effectiveNativeFiles,
                  fileCoverage: effectiveNativeFiles
                      ? base.rewind.fileCoverage
                      : ("none" as HarnessFileRewindCoverage),
                  dryRun:
                      moduleCanRewindConversation ||
                      (effectiveNativeFiles
                          ? base.rewind.dryRun
                          : base.rewind.conversation && base.rewind.dryRun),
              };

        const canRedo =
            branchState !== undefined &&
            (branchState.preRewindSnapshotTreeSha !== undefined ||
                branchState.redoTargetCheckpointId !== undefined);

        const result: HarnessAgentCapabilities = {
            steering: base.steering,
            compaction: base.compaction,
            rewind,
            fork: this.#agents !== undefined || base.fork,
            redo: canRedo,
            nativeCommands:
                base.nativeCommands || (this.#latestCommands.get(agentId)?.length ?? 0) > 0,
            externalSessions: base.externalSessions,
        };
        if (!Value.Check(harnessAgentCapabilitiesSchema, result)) {
            throw new Error("HarnessesModule produced invalid agent capabilities.");
        }
        return result;
    }

    /**
     * Garbage-collect unreferenced snapshot anchor refs in `workspaceId`'s isolated bare Git
     * repository using all tree SHAs still referenced by checkpoints or active redo state.
     */
    async pruneWorkspaceSnapshots(
        ctx: Context,
        workspaceId: string,
    ): Promise<{ readonly removedRefs: number }> {
        assertWorkspaceSnapshotId(workspaceId);
        const referenced = await this.#db.listReferencedTreeShas(ctx, workspaceId);
        return await this.#snapshots.prune(workspaceId, referenced, { signal: ctx.lifetime });
    }

    /**
     * Rewind an agent's workspace files, conversation state, or both to a target checkpoint using
     * the native-first file rewind policy with automatic selective Git snapshot fallback.
     *
     * Targeting checkpoint `k` (`-1 <= k < tip`) keeps turns `0..k` (state after turn `k`) and
     * reverts turns `k+1..tip` anchored on `firstDropped = activeCheckpoints[k + 1]`.
     */
    async rewind(
        ctx: Context,
        agentId: string,
        request: HarnessModuleRewindRequest,
    ): Promise<HarnessModuleRewindResult> {
        assertHarnessId(agentId, "agentId");
        if (!Value.Check(harnessModuleRewindRequestSchema, request)) {
            throw new Error("The rewind request is invalid.");
        }
        return await this.#agentLocks.runInLock(
            ctx,
            agentId,
            async (lockCtx) => await this.#rewindLocked(lockCtx, agentId, request),
        );
    }

    /**
     * Undo the latest soft rewind for `agentId`, restoring pre-rewind workspace files,
     * atomically restoring `AgentBase` conversation context in place via `replaceContext()`,
     * and un-marking soft-rewound checkpoints.
     */
    async redo(ctx: Context, agentId: string): Promise<HarnessModuleRedoResult> {
        assertHarnessId(agentId, "agentId");
        return await this.#agentLocks.runInLock(
            ctx,
            agentId,
            async (lockCtx) => await this.#redoLocked(lockCtx, agentId),
        );
    }

    /**
     * Prepare a fork of `agentId` at its current head or an earlier checkpoint without mutating
     * SQLite or writing any child ledger yet. Callers composing agent creation with workspace
     * attachment inside one transaction can run `prepareFork` -> `commitFork` -> `primeForkLedger`.
     */
    async prepareFork(
        ctx: Context,
        agentId: string,
        request: HarnessModuleForkRequest = {},
    ): Promise<PreparedHarnessFork> {
        assertHarnessId(agentId, "agentId");
        if (!Value.Check(harnessModuleForkRequestSchema, request)) {
            throw new HarnessError("invalid_input", "The fork request is invalid.");
        }
        return await this.#agentLocks.runInLock(
            ctx,
            agentId,
            async (lockCtx) => await this.#prepareForkLocked(lockCtx, agentId, request),
        );
    }

    /**
     * Create the forked agent and persist its initial context seed inside `ctx`'s transaction.
     * Composable inside an outer `ctx.inTx(...)` alongside workspace/project attachment.
     */
    async commitFork(
        ctx: Context,
        prepared: PreparedHarnessFork,
    ): Promise<HarnessModuleForkResult> {
        const agents = this.#requireAgents();
        const created = await ctx.inTx(async (txCtx) => {
            const agentRef = await agents.create(txCtx, prepared.forkedConfig, {
                parent: prepared.parentOfSource,
                initialContext: { messages: [...prepared.messages] },
            });
            if (prepared.messages.length > 0) {
                await this.#db.setInitialContext(txCtx, agentRef.id, prepared.messages);
            }
            return agentRef;
        });
        const result: HarnessModuleForkResult = {
            agentId: created.id,
            sourceAgentId: prepared.sourceAgentId,
            ...(prepared.upToCheckpointId === undefined
                ? {}
                : { upToCheckpointId: prepared.upToCheckpointId }),
            ...(prepared.nativeSessionId === undefined
                ? {}
                : { nativeSessionId: prepared.nativeSessionId }),
            inheritsFileHistory: prepared.inheritsFileHistory,
        };
        if (!Value.Check(harnessModuleForkResultSchema, result)) {
            throw new Error("HarnessesModule produced an invalid fork result.");
        }
        return result;
    }

    /** Write the forked child's native `ForeignSessionLedger` after DB creation commits. */
    async primeForkLedger(prepared: PreparedHarnessFork, agentId: string): Promise<void> {
        assertHarnessId(agentId, "agentId");
        if (prepared.nativeLedger === undefined) return;
        const inputs = inputMessages(prepared.messages);
        const ledger = new ForeignSessionLedger(prepared.nativeLedger.stateDirectory, agentId);
        await ledger.recordTurn({
            nativeSessionId: prepared.nativeLedger.nativeSessionId,
            cwd: prepared.nativeLedger.cwd,
            consumed: inputs.length,
            fingerprint: transcriptFingerprint(inputs),
            ...(prepared.nativeLedger.parentNativeSessionId === undefined
                ? {}
                : { forkedFromSessionId: prepared.nativeLedger.parentNativeSessionId }),
        });
    }

    /**
     * Fork an agent's conversation at its current head or an earlier checkpoint into a new agent.
     * Uses native `ForkPort` when compatible and available, priming the child's
     * `ForeignSessionLedger`, and falls back cleanly to canonical history replay otherwise.
     */
    async fork(
        ctx: Context,
        agentId: string,
        request: HarnessModuleForkRequest = {},
    ): Promise<HarnessModuleForkResult> {
        const prepared = await this.prepareFork(ctx, agentId, request);
        const committed = await this.commitFork(ctx, prepared);
        try {
            await this.primeForkLedger(prepared, committed.agentId);
        } catch (error: unknown) {
            ctx.log.warn(
                "The forked agent's native session ledger could not be written; next turn will replay canonical context.",
                { agentId: committed.agentId },
                error,
            );
        }
        return committed;
    }

    /** List enabled configured foreign harnesses with authoritative capability flags. */
    listHarnesses(): readonly HarnessSummary[] {
        const summaries: HarnessSummary[] = [];
        for (const route of this.#config.enabledForeignHarnessRoutes()) {
            let externalSessions = false;
            try {
                const resolved = this.#config.createForeignProviderForRoute(
                    route.id,
                    route.providerId,
                );
                externalSessions = resolved?.provider.externalSessions !== undefined;
            } catch {
                // A misconfigured harness route must degrade to externalSessions: false rather
                // than failing the entire catalog with 500.
                externalSessions = false;
            }
            const summary: HarnessSummary = {
                id: route.id,
                name: boundedString(route.name, MAX_HARNESS_TITLE_LENGTH) ?? route.id,
                type: route.type,
                providerId: route.providerId,
                externalSessions,
            };
            if (!Value.Check(harnessSummarySchema, summary)) {
                throw new Error("HarnessesModule produced an invalid harness summary.");
            }
            summaries.push(summary);
        }
        return summaries;
    }

    /** Discover external sessions stored natively by a configured foreign harness. */
    async listExternalSessions(
        ctx: Context,
        harnessId: string,
        options: HarnessExternalSessionListOptions = {},
    ): Promise<ExternalSessionListResult> {
        assertHarnessId(harnessId, "harnessId");
        if (!Value.Check(harnessExternalSessionListOptionsSchema, options)) {
            throw new HarnessError(
                "invalid_input",
                "The external session list options are invalid.",
            );
        }
        const resolved = this.#config.createForeignProviderForRoute(harnessId, options.providerId);
        if (resolved === undefined || resolved.provider.externalSessions === undefined) {
            return { sessions: [] };
        }
        let raw: ExternalSessionListResult;
        try {
            raw = await resolved.provider.externalSessions.list(ctx, {
                ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
                ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
                ...(options.limit === undefined ? {} : { limit: options.limit }),
            });
        } catch (error: unknown) {
            if (error instanceof RangeError) {
                throw new HarnessError("invalid_input", sanitizeErrorMessage(error.message));
            }
            throw error;
        }
        const sessions: ExternalSessionSummary[] = [];
        for (const entry of raw.sessions) {
            const sanitized = sanitizeExternalSessionSummary(entry);
            if (sanitized !== undefined) {
                sessions.push(sanitized);
            }
        }
        const nextCursor = sanitizeExternalSessionCursor(raw.nextCursor);
        return {
            sessions,
            ...(nextCursor === undefined ? {} : { nextCursor }),
        };
    }

    /**
     * Read and validate an external harness session without creating an agent or writing a ledger.
     * Callers composing import with workspace registration/attachment inside one transaction can
     * run `prepareExternalSessionImport` -> `commitExternalSessionImport` ->
     * `primeExternalSessionLedger`.
     */
    async prepareExternalSessionImport(
        ctx: Context,
        harnessId: string,
        externalSessionId: string,
        options: HarnessExternalSessionImportOptions = {},
    ): Promise<PreparedExternalSessionImport> {
        assertHarnessId(harnessId, "harnessId");
        if (!Value.Check(harnessNativeIdSchema, externalSessionId)) {
            throw new HarnessError("invalid_input", "Invalid external session identifier.");
        }
        if (!Value.Check(harnessExternalSessionImportOptionsSchema, options)) {
            throw new HarnessError(
                "invalid_input",
                "The external session import options are invalid.",
            );
        }
        this.#requireAgents();
        const resolved = this.#config.createForeignProviderForRoute(harnessId, options.providerId);
        if (resolved === undefined) {
            throw new HarnessError(
                "not_found",
                `Foreign harness "${harnessId}" is not configured or enabled.`,
            );
        }
        if (resolved.provider.externalSessions === undefined) {
            throw new HarnessError(
                "unsupported",
                `Harness "${harnessId}" does not support importing external sessions.`,
            );
        }

        const preValidatedCwd =
            options.cwd === undefined
                ? undefined
                : await validateExternalSessionCwd(options.cwd, options.allowedRoots);

        let transcript;
        try {
            transcript = await resolved.provider.externalSessions.read(
                ctx,
                externalSessionId,
                preValidatedCwd === undefined ? undefined : { cwd: preValidatedCwd },
            );
        } catch (error: unknown) {
            if (error instanceof RangeError) {
                throw new HarnessError("invalid_input", sanitizeErrorMessage(error.message));
            }
            throw error;
        }
        if (transcript === undefined) {
            throw new HarnessError(
                "not_found",
                `External session "${externalSessionId}" was not found for harness "${harnessId}".`,
            );
        }

        const transcriptCwd =
            typeof transcript.summary.cwd === "string" && transcript.summary.cwd.trim().length > 0
                ? transcript.summary.cwd
                : undefined;
        const rawTargetCwd = preValidatedCwd ?? transcriptCwd ?? options.defaultCwd;
        if (rawTargetCwd === undefined || rawTargetCwd.trim().length === 0) {
            throw new HarnessError(
                "invalid_input",
                "Importing an external session requires an existing working directory.",
            );
        }
        const canonicalCwd =
            preValidatedCwd !== undefined
                ? preValidatedCwd
                : await validateExternalSessionCwd(rawTargetCwd, options.allowedRoots);

        const sanitizedSeed = sanitizeSessionMessagesForContext(transcript.messages);
        const title = options.title ?? nonEmptyTrimmed(transcript.summary.title);
        const messageCount = Math.min(MAX_HARNESS_COUNT, sanitizedSeed.length);
        const summary = sanitizeExternalSessionSummary(transcript.summary, {
            fallbackId: externalSessionId,
            cwdOverride: canonicalCwd,
            messageCountOverride: messageCount,
        });
        if (summary === undefined) {
            throw new HarnessError("invalid_input", "Invalid external session summary.");
        }
        const stateDirectory = foreignStateDirectory(
            this.#config.configuration.paths.agentHome,
            resolved.route.harnessId,
            resolved.route.providerId,
        );
        return {
            harnessId: resolved.route.harnessId,
            providerId: resolved.route.providerId,
            externalSessionId,
            canonicalCwd,
            stateDirectory,
            sanitizedSeed,
            ...(title === undefined ? {} : { title }),
            ...(options.model === undefined ? {} : { model: options.model }),
            summary,
            messageCount,
        };
    }

    /**
     * Create the imported agent and persist its initial context seed inside `ctx`'s transaction.
     * Composable inside an outer `ctx.inTx(...)` alongside workspace/project attachment.
     */
    async commitExternalSessionImport(
        ctx: Context,
        prepared: PreparedExternalSessionImport,
        extraConfig?: HarnessImportedAgentConfig,
    ): Promise<HarnessExternalSessionImportResult> {
        const agents = this.#requireAgents();
        const config: AgentConfig = {
            ...(extraConfig?.provenance === undefined
                ? {}
                : { provenance: extraConfig.provenance }),
            ...(extraConfig?.environment === undefined
                ? {}
                : { environment: extraConfig.environment }),
            modules: {
                compute: {
                    ...extraConfig?.compute,
                    cwd: prepared.canonicalCwd,
                },
            },
            metadata: {
                ...extraConfig?.metadata,
                ...(prepared.title === undefined ? {} : { title: prepared.title }),
                ...(prepared.model === undefined ? {} : { importedModelId: prepared.model }),
                importedExternalSessionId: prepared.externalSessionId,
                importedHarnessId: prepared.harnessId,
            },
        };
        const created = await ctx.inTx(async (txCtx) => {
            const agentRef = await agents.create(txCtx, config, {
                parent: null,
                initialContext: { messages: [...prepared.sanitizedSeed] },
            });
            if (prepared.sanitizedSeed.length > 0) {
                await this.#db.setInitialContext(txCtx, agentRef.id, prepared.sanitizedSeed);
            }
            return agentRef;
        });

        const result: HarnessExternalSessionImportResult = {
            agentId: created.id,
            summary: prepared.summary,
            messageCount: prepared.messageCount,
        };
        if (!Value.Check(harnessExternalSessionImportResultSchema, result)) {
            throw new Error("HarnessesModule produced an invalid external session import result.");
        }
        return result;
    }

    /** Write the imported agent's native `ForeignSessionLedger` after DB creation commits. */
    async primeExternalSessionLedger(
        prepared: PreparedExternalSessionImport,
        agentId: string,
    ): Promise<void> {
        assertHarnessId(agentId, "agentId");
        const inputs = inputMessages(prepared.sanitizedSeed);
        const ledger = new ForeignSessionLedger(prepared.stateDirectory, agentId);
        await ledger.recordTurn({
            nativeSessionId: prepared.externalSessionId,
            cwd: prepared.canonicalCwd,
            consumed: inputs.length,
            fingerprint: transcriptFingerprint(inputs),
        });
    }

    /**
     * Import an external harness session into a new Happy agent, hydrating its canonical initial
     * context and priming its `ForeignSessionLedger` so its next turn resumes natively.
     */
    async importExternalSession(
        ctx: Context,
        harnessId: string,
        externalSessionId: string,
        options: HarnessExternalSessionImportOptions = {},
    ): Promise<HarnessExternalSessionImportResult> {
        const prepared = await this.prepareExternalSessionImport(
            ctx,
            harnessId,
            externalSessionId,
            options,
        );
        const committed = await this.commitExternalSessionImport(ctx, prepared);
        try {
            await this.primeExternalSessionLedger(prepared, committed.agentId);
        } catch (error: unknown) {
            try {
                await this.#requireAgents().erase(ctx, committed.agentId);
            } catch {
                // Best-effort cleanup of the newly created agent if ledger priming fails.
            }
            throw error;
        }
        return committed;
    }

    /** Contribute non-colliding native harness slash commands for `agentId`. */
    async slashCommands(ctx: Context, agentId: string): Promise<readonly SlashCommandDefinition[]> {
        assertHarnessId(agentId, "agentId");
        const live = this.#config.liveForeignSession(agentId);
        const rawCommands =
            live?.session.ports?.commands !== undefined
                ? live.session.ports.commands.list()
                : (this.#latestCommands.get(agentId) ?? []);
        if (rawCommands.length === 0) return [];

        const reserved = new Set<string>(["compact"]);
        try {
            const compactionCommands = await this.#compactions.slashCommands(ctx, agentId);
            for (const command of compactionCommands) reserved.add(command.name);
        } catch {
            // Preserve default reserved command set if compaction commands fail to load.
        }
        try {
            const skillCommands = await this.#skills.slashCommands(ctx, agentId);
            for (const command of skillCommands) reserved.add(command.name);
        } catch {
            // Never let skill scanning failures hide harness commands.
        }

        const seen = new Set<string>();
        const definitions: SlashCommandDefinition[] = [];
        for (const raw of rawCommands) {
            const normalizedName = raw.name.trim().replace(/^\/+/u, "");
            if (
                normalizedName.length === 0 ||
                normalizedName.length > MAX_SLASH_COMMAND_NAME_LENGTH ||
                reserved.has(normalizedName) ||
                seen.has(normalizedName)
            ) {
                continue;
            }
            const rawDescription = raw.description.trim();
            const description = (
                rawDescription.length > 0 ? rawDescription : `Run /${normalizedName}.`
            ).slice(0, MAX_SLASH_COMMAND_DESCRIPTION_LENGTH);
            const definition: SlashCommandDefinition = {
                name: normalizedName,
                description,
                hasArguments: Boolean(raw.hasArguments),
                kind: "harness",
            };
            if (!Value.Check(slashCommandDefinitionSchema, definition)) {
                continue;
            }
            seen.add(normalizedName);
            definitions.push(definition);
        }
        return definitions;
    }

    /** Invoke a harness-owned slash command natively or by queueing `/name [args]` when needed. */
    async invokeSlashCommand(
        ctx: Context,
        agentId: string,
        name: string,
        input: InvokeSlashCommandRequest,
    ): Promise<void> {
        assertHarnessId(agentId, "agentId");
        if (!Value.Check(slashCommandDefinitionSchema.properties.name, name)) {
            throw new Error(`Invalid slash command name "${name}".`);
        }
        if (!Value.Check(invokeSlashCommandRequestSchema, input)) {
            throw new Error("The slash command invocation is invalid.");
        }
        const live = this.#config.liveForeignSession(agentId);
        if (live?.session.ports?.commands?.invoke !== undefined) {
            await live.session.ports.commands.invoke(ctx, name, input.arguments);
            return;
        }
        const agents = this.#requireAgents();
        const args = input.arguments;
        const text = args !== undefined && args.length > 0 ? `/${name} ${args}` : `/${name}`;
        await agents.send(
            ctx,
            agentId,
            { role: "user", content: [{ type: "text", text }] },
            {
                effort: input.mode.effort as never,
                id: createId(),
                metadata: {
                    ...USER_MESSAGE_ORIGIN_METADATA,
                    ...(input.mutationId === undefined ? {} : { mutationId: input.mutationId }),
                    mode: input.mode,
                },
                model: input.mode.modelId,
                permissionMode: input.mode.permissionMode,
                provider: input.mode.providerId,
                serviceTier: input.mode.serviceTier as never,
            },
        );
    }

    readonly beforeStart = (_ctx: Context, agents: AgentSystemRef): AgentModuleHooks => {
        this.#unsubscribeConfigListeners();
        this.#closed = false;
        this.#agents = agents;
        this.#configUnsubscribes = [
            this.#config.onHarnessPlan((agentId, _harnessId, plan) => {
                if (this.#closed) return;
                const cloned = structuredClone(plan);
                if (cloned.removed === true) {
                    this.#latestPlans.delete(agentId);
                } else {
                    setBoundedMapEntry(this.#latestPlans, agentId, cloned);
                }
                this.#notifyPlanUpdated(agentId, cloned);
            }),
            this.#config.onHarnessDiff((agentId, _harnessId, diff) => {
                if (this.#closed) return;
                const cloned = structuredClone(diff);
                setBoundedMapEntry(this.#latestDiffs, agentId, cloned);
                this.#notifyDiffUpdated(agentId, cloned);
            }),
            this.#config.onHarnessCommandsChanged((agentId, harnessId, commands) => {
                if (this.#closed) return;
                const live = this.#config.liveForeignSession(agentId);
                if (live !== undefined && live.harnessId !== harnessId) return;
                this.#updateCachedCommands(agentId, commands);
            }),
            this.#config.onForeignSessionChanged((event) => {
                if (this.#closed) return;
                if (event.type === "opened") {
                    this.#attachLiveSession(event.live);
                } else {
                    this.#detachLiveSession(event.agentId);
                }
            }),
        ];
        return this.#hooks;
    };

    /** Unsubscribe all harness listeners and drop bounded in-memory caches cleanly. */
    async close(): Promise<void> {
        this.#closed = true;
        this.#unsubscribeConfigListeners();
        for (const unsubscribe of this.#sessionCommandUnsubscribes.values()) {
            try {
                unsubscribe();
            } catch {
                // Closing must never throw from a listener teardown.
            }
        }
        this.#sessionCommandUnsubscribes.clear();
        this.#latestPlans.clear();
        this.#latestDiffs.clear();
        this.#latestCommands.clear();
        this.#pendingTurnState.clear();
        this.#commandsUpdatedListeners.clear();
        this.#checkpointsUpdatedListeners.clear();
        this.#planUpdatedListeners.clear();
        this.#diffUpdatedListeners.clear();
    }

    readonly #hooks: AgentModuleHooks = {
        beforeTurn: async (ctx, scope, turn) => {
            const agentId = scope.agent.id;
            const activeLive = this.#activeLiveForTurn(
                agentId,
                scope.agent.provider,
                scope.agent.model,
            );
            const preTurnNativeCheckpoint = captureNativeCheckpointSnapshot(activeLive);
            const preTurnHistoryPosition = await this.#latestHistoryPosition(ctx, agentId);
            const compute = agentModuleConfig(ctx, "compute");
            const cwd = Value.Check(computeCwdConfigSchema, compute) ? compute.cwd : undefined;
            if (cwd === undefined) {
                setBoundedMapEntry(this.#pendingTurnState, agentId, {
                    turnId: turn.turnId,
                    startedAt: Date.now(),
                    preTurnNativeCheckpoint,
                    ...(preTurnHistoryPosition === undefined ? {} : { preTurnHistoryPosition }),
                });
                return undefined;
            }
            const workspaceId = await this.#resolveWorkspaceSnapshotId(ctx, agentId, cwd);
            try {
                const captured = await this.#snapshots.capture(workspaceId, cwd, {
                    signal: ctx.lifetime,
                });
                setBoundedMapEntry(this.#pendingTurnState, agentId, {
                    turnId: turn.turnId,
                    workspaceId,
                    cwd,
                    treeSha: captured.treeSha,
                    startedAt: captured.createdAt,
                    preTurnNativeCheckpoint,
                    ...(preTurnHistoryPosition === undefined ? {} : { preTurnHistoryPosition }),
                });
            } catch (error: unknown) {
                setBoundedMapEntry(this.#pendingTurnState, agentId, {
                    turnId: turn.turnId,
                    workspaceId,
                    cwd,
                    startedAt: Date.now(),
                    preTurnNativeCheckpoint,
                    ...(preTurnHistoryPosition === undefined ? {} : { preTurnHistoryPosition }),
                });
                ctx.log.warn(
                    "Could not capture pre-turn workspace checkpoint snapshot; turn will continue without a file snapshot.",
                    { agentId, workspaceId },
                    error,
                );
            }
            return undefined;
        },

        afterTurnTransact: async (ctx, scope, turn) => {
            const agentId = scope.agent.id;
            const pending = this.#pendingTurnState.get(agentId);
            const matchedPending = pending?.turnId === turn.turnId ? pending : undefined;
            if (matchedPending !== undefined) {
                afterCommit(ctx, () => {
                    if (this.#pendingTurnState.get(agentId)?.turnId === turn.turnId) {
                        this.#pendingTurnState.delete(agentId);
                    }
                });
            }

            // Load branchState and all checkpoints BEFORE discarding any soft-rewound tail so the
            // monotonic history high-water mark stays strictly past abandoned branch records (even
            // across zero-record aborted turns or legacy 001 checkpoints lacking position bounds).
            const branchState = await this.#db.getBranchState(ctx, agentId);
            const allCheckpointsBeforeDelete = await this.#db.listCheckpoints(ctx, agentId, {
                includeRewound: true,
            });
            let maxRecordedHistoryEndPosition = branchState?.historyHighWaterPosition ?? -1;
            for (const checkpoint of allCheckpointsBeforeDelete) {
                if (
                    checkpoint.historyEndPosition !== undefined &&
                    checkpoint.historyEndPosition > maxRecordedHistoryEndPosition
                ) {
                    maxRecordedHistoryEndPosition = checkpoint.historyEndPosition;
                }
            }
            if (allCheckpointsBeforeDelete.length > 0 && maxRecordedHistoryEndPosition < 0) {
                const legacyEnd = await this.#resolveLegacyCheckpointHistoryEndPosition(
                    ctx,
                    agentId,
                    allCheckpointsBeforeDelete,
                );
                if (legacyEnd !== undefined && legacyEnd > maxRecordedHistoryEndPosition) {
                    maxRecordedHistoryEndPosition = legacyEnd;
                }
            }

            if (branchState !== undefined) {
                await this.#db.deleteRewoundCheckpoints(ctx, agentId);
            }

            const activeCheckpoints = await this.#db.listCheckpoints(ctx, agentId, {
                includeRewound: false,
            });
            const parentCheckpoint = activeCheckpoints.at(-1);

            const configuredHarnessId = this.#config.harnessOf(
                scope.agent.provider,
                scope.agent.model,
            );
            const activeLive = this.#activeLiveForTurn(
                agentId,
                scope.agent.provider,
                scope.agent.model,
            );
            const postNativeSnapshot = captureNativeCheckpointSnapshot(activeLive);
            const preNativeSnapshot = matchedPending?.preTurnNativeCheckpoint;
            const nativeAdvanced =
                activeLive !== undefined &&
                postNativeSnapshot.latestKey !== null &&
                (preNativeSnapshot === undefined ||
                    postNativeSnapshot.count !== preNativeSnapshot.count ||
                    postNativeSnapshot.latestKey !== preNativeSnapshot.latestKey);
            const candidateNativeCp = nativeAdvanced
                ? activeLive.session.ports?.checkpoints?.latestCheckpoint()
                : undefined;
            const nativeAlreadyRecorded =
                candidateNativeCp !== undefined &&
                activeCheckpoints.some(
                    (checkpoint) =>
                        checkpoint.nativeSessionId !== undefined &&
                        checkpoint.nativeSessionId === candidateNativeCp.nativeSessionId &&
                        ((candidateNativeCp.nativeUserMessageId !== undefined &&
                            candidateNativeCp.nativeUserMessageId ===
                                checkpoint.nativeUserMessageId) ||
                            (candidateNativeCp.nativeTurnEndId !== undefined &&
                                candidateNativeCp.nativeTurnEndId === checkpoint.nativeTurnEndId)),
                );
            const nativeCp = nativeAlreadyRecorded ? undefined : candidateNativeCp;
            const baseTurnIndex = Math.max(
                branchState?.activeTurnIndex ?? -1,
                parentCheckpoint?.turnIndex ?? -1,
            );
            const nextTurnIndex = baseTurnIndex + 1;

            const runId = await this.#resolveRunIdInTx(ctx, agentId);
            const candidateStart =
                maxRecordedHistoryEndPosition >= 0
                    ? maxRecordedHistoryEndPosition + 1
                    : allCheckpointsBeforeDelete.length === 0 ||
                        matchedPending?.preTurnHistoryPosition === undefined
                      ? 0
                      : matchedPending.preTurnHistoryPosition + 1;
            const minTurnHistoryPosition = candidateStart > 0 ? candidateStart : undefined;
            const { userMessageId, assistantMessageId } = await this.#latestTurnHistoryMessageIds(
                ctx,
                agentId,
                runId,
                parentCheckpoint,
                minTurnHistoryPosition,
            );
            const postTurnHistoryPosition = await this.#latestHistoryPosition(ctx, agentId);
            let historyStartPosition: number | undefined;
            let historyEndPosition: number | undefined;
            if (
                postTurnHistoryPosition !== undefined &&
                postTurnHistoryPosition >= candidateStart
            ) {
                historyStartPosition = candidateStart;
                historyEndPosition = postTurnHistoryPosition;
            }
            const historyEmpty =
                historyStartPosition === undefined && historyEndPosition === undefined;
            const nextHistoryHighWaterPosition = Math.max(
                maxRecordedHistoryEndPosition,
                postTurnHistoryPosition ?? -1,
            );

            const harnessId = activeLive?.harnessId ?? configuredHarnessId;
            const harnessType = this.#resolveHarnessType(activeLive, harnessId);
            const workspaceId = matchedPending?.workspaceId ?? branchState?.workspaceId;
            const now = Date.now();
            const checkpointId = createId();

            const safeHarnessId = boundedString(harnessId, MAX_HARNESS_ID_LENGTH);
            const safeRunId = boundedString(runId, MAX_HARNESS_ID_LENGTH);
            const safeUserMessageId = boundedString(userMessageId, MAX_HARNESS_ID_LENGTH);
            const safeAssistantMessageId = boundedString(assistantMessageId, MAX_HARNESS_ID_LENGTH);
            const safeNativeSessionId = boundedString(
                nativeCp?.nativeSessionId,
                MAX_HARNESS_NATIVE_ID_LENGTH,
            );
            const safeNativeUserMessageId = boundedString(
                nativeCp?.nativeUserMessageId,
                MAX_HARNESS_NATIVE_ID_LENGTH,
            );
            const safeNativeTurnEndId = boundedString(
                nativeCp?.nativeTurnEndId,
                MAX_HARNESS_NATIVE_ID_LENGTH,
            );
            const safeForkedFromSessionId = boundedString(
                nativeCp?.forkedFromSessionId,
                MAX_HARNESS_NATIVE_ID_LENGTH,
            );

            const record: HarnessTurnCheckpointRecord = {
                checkpointId,
                agentId,
                turnIndex: nextTurnIndex,
                createdAt: now,
                isRewound: false,
                ...(parentCheckpoint === undefined
                    ? {}
                    : { parentCheckpointId: parentCheckpoint.checkpointId }),
                ...(safeRunId === undefined ? {} : { runId: safeRunId }),
                ...(safeUserMessageId === undefined ? {} : { userMessageId: safeUserMessageId }),
                ...(safeAssistantMessageId === undefined
                    ? {}
                    : { assistantMessageId: safeAssistantMessageId }),
                ...(historyStartPosition === undefined ? {} : { historyStartPosition }),
                ...(historyEndPosition === undefined ? {} : { historyEndPosition }),
                ...(historyEmpty ? { historyEmpty: true } : {}),
                ...(workspaceId === undefined ? {} : { workspaceId }),
                ...(matchedPending?.treeSha === undefined
                    ? {}
                    : { workspaceSnapshotTreeSha: matchedPending.treeSha }),
                ...(safeHarnessId === undefined ? {} : { harnessId: safeHarnessId }),
                harnessType,
                ...(safeNativeSessionId === undefined
                    ? {}
                    : { nativeSessionId: safeNativeSessionId }),
                ...(safeNativeUserMessageId === undefined
                    ? {}
                    : { nativeUserMessageId: safeNativeUserMessageId }),
                ...(safeNativeTurnEndId === undefined
                    ? {}
                    : { nativeTurnEndId: safeNativeTurnEndId }),
                ...(safeForkedFromSessionId === undefined
                    ? {}
                    : { forkedFromSessionId: safeForkedFromSessionId }),
            };

            await this.#db.insertCheckpoint(ctx, record);
            await this.#db.upsertBranchState(ctx, {
                agentId,
                activeTurnIndex: nextTurnIndex,
                activeCheckpointId: checkpointId,
                ...(workspaceId === undefined ? {} : { workspaceId }),
                ...(nextHistoryHighWaterPosition >= 0
                    ? { historyHighWaterPosition: nextHistoryHighWaterPosition }
                    : {}),
                updatedAt: now,
            });
            afterCommit(ctx, () => {
                this.#notifyCheckpointsUpdated(agentId, "turn");
            });
        },

        afterAgentSettled: (_ctx, scope) => {
            this.#pendingTurnState.delete(scope.agent.id);
        },

        agentArchived: (_ctx, _scope, agent) => {
            this.#clearAgentMemory(agent.id);
        },

        agentErasedTransact: async (ctx, _scope, agent) => {
            await this.#db.deleteAgent(ctx, agent.id);
            afterCommit(ctx, () => {
                this.#clearAgentMemory(agent.id);
            });
        },
    };

    async #rewindLocked(
        ctx: Context,
        agentId: string,
        request: HarnessModuleRewindRequest,
    ): Promise<HarnessModuleRewindResult> {
        const dryRun = request.dryRun === true;
        const branchState = await this.#db.getBranchState(ctx, agentId);
        const currentCanRedo =
            branchState !== undefined &&
            (branchState.preRewindSnapshotTreeSha !== undefined ||
                branchState.redoTargetCheckpointId !== undefined);

        if (await this.#isAgentBusy(ctx, agentId)) {
            return validateRewindResult({
                ok: false,
                canRewind: false,
                dryRun,
                error: "Cannot rewind while the agent is actively running a turn.",
                fileCoverage: "none",
                conversationRewound: false,
                filesRewound: false,
                canRedo: currentCanRedo,
            });
        }

        if (request.targetCheckpointId === undefined && request.targetTurnIndex === undefined) {
            return validateRewindResult({
                ok: false,
                canRewind: false,
                dryRun,
                error: "A target checkpoint ID or turn index is required.",
                fileCoverage: "none",
                conversationRewound: false,
                filesRewound: false,
                canRedo: currentCanRedo,
            });
        }

        const allCheckpoints = await this.#db.listCheckpoints(ctx, agentId, {
            includeRewound: true,
        });
        const activeCheckpoints = allCheckpoints.filter((checkpoint) => !checkpoint.isRewound);

        const isBeforeTurnZero =
            request.targetCheckpointId === undefined && request.targetTurnIndex === -1;
        let targetIndex: number;
        let target: HarnessTurnCheckpointRecord | undefined;

        if (isBeforeTurnZero) {
            if (activeCheckpoints.length === 0) {
                return validateRewindResult({
                    ok: false,
                    canRewind: false,
                    dryRun,
                    error: "No turn checkpoints exist to rewind.",
                    fileCoverage: "none",
                    conversationRewound: false,
                    filesRewound: false,
                    canRedo: currentCanRedo,
                });
            }
            targetIndex = -1;
            target = undefined;
        } else {
            targetIndex = findCheckpointIndex(
                activeCheckpoints,
                request.targetCheckpointId,
                request.targetTurnIndex,
            );
            if (targetIndex === -1) {
                const alreadyRewound =
                    request.targetCheckpointId !== undefined &&
                    allCheckpoints.some(
                        (checkpoint) =>
                            checkpoint.checkpointId === request.targetCheckpointId &&
                            checkpoint.isRewound,
                    );
                return validateRewindResult({
                    ok: false,
                    canRewind: false,
                    dryRun,
                    error: alreadyRewound
                        ? "The target checkpoint is already rewound; use redo to restore it."
                        : "The requested rewind checkpoint was not found.",
                    fileCoverage: "none",
                    conversationRewound: false,
                    filesRewound: false,
                    canRedo: currentCanRedo,
                });
            }
            target = activeCheckpoints[targetIndex]!;
        }

        const firstDroppedIndex = targetIndex + 1;
        const firstDropped = activeCheckpoints[firstDroppedIndex];
        if (firstDropped === undefined) {
            return validateRewindResult({
                ok: false,
                canRewind: false,
                dryRun,
                ...(target === undefined ? {} : { targetCheckpointId: target.checkpointId }),
                activeTurnIndex: target?.turnIndex ?? -1,
                error: "Already at the active checkpoint; nothing to rewind.",
                fileCoverage: "none",
                conversationRewound: false,
                filesRewound: false,
                canRedo: currentCanRedo,
            });
        }

        const live = this.#config.liveForeignSession(agentId);
        const nativeFileEligible = isNativeFileRewindEligible(
            live,
            activeCheckpoints,
            firstDroppedIndex,
        );
        const nativeConversationEligible = isNativeConversationRewindEligible(
            live,
            activeCheckpoints,
            targetIndex,
        );

        const agentConfig =
            this.#agents === undefined ? undefined : await this.#agents.config(ctx, agentId);
        const cwd = computeCwdFromConfig(agentConfig);
        const workspaceId =
            firstDropped.workspaceId ??
            target?.workspaceId ??
            branchState?.workspaceId ??
            (cwd === undefined
                ? undefined
                : await this.#resolveWorkspaceSnapshotId(ctx, agentId, cwd));
        const hasFallbackSnapshot =
            firstDropped.workspaceSnapshotTreeSha !== undefined &&
            cwd !== undefined &&
            workspaceId !== undefined;
        const hasForeignHarness = hasForeignHarnessCheckpoint(
            live,
            activeCheckpoints,
            firstDroppedIndex,
            target,
            importedHarnessIdFromConfig(agentConfig),
        );

        const nativeFileRequestBase = buildNativeFileRewindRequest(firstDropped);
        const nativeConversationRequestBase = buildNativeConversationRewindRequest(
            target,
            firstDropped,
        );
        const wantsFiles = request.scope === "files" || request.scope === "both";
        const wantsConversation = request.scope === "conversation" || request.scope === "both";

        if (dryRun) {
            return await this.#rewindDryRun(ctx, {
                request,
                target,
                firstDropped,
                live,
                nativeFileRequestBase,
                nativeConversationRequestBase,
                nativeFileEligible,
                nativeConversationEligible,
                hasFallbackSnapshot,
                hasForeignHarness,
                workspaceId,
                cwd,
                currentCanRedo,
            });
        }

        const targetActiveTurnIndex = target?.turnIndex ?? -1;
        const agents = wantsConversation ? this.#requireAgents() : undefined;
        let rewoundMessages: SessionMessage[] = [];
        if (wantsConversation) {
            try {
                const seed = (await this.#db.getInitialContext(ctx, agentId)) ?? [];
                if (target === undefined) {
                    rewoundMessages = sanitizeSessionMessagesForContext(seed);
                } else {
                    const historyRecords = await this.#readAllHistoryRecords(ctx, agentId);
                    const lineageCheckpoints = activeCheckpoints.slice(0, targetIndex + 1);
                    const slicedRecords = sliceHistoryRecordsForLineage(
                        historyRecords,
                        lineageCheckpoints,
                        firstDropped,
                    );
                    rewoundMessages = sanitizeSessionMessagesForContext([
                        ...seed,
                        ...historyRecordsToSessionMessages(slicedRecords),
                    ]);
                }
            } catch (error: unknown) {
                if (ctx.lifetime?.aborted) throw error;
                const previousTurnIndex =
                    branchState?.activeTurnIndex ??
                    activeCheckpoints.at(-1)?.turnIndex ??
                    targetActiveTurnIndex;
                return validateRewindResult({
                    ok: false,
                    canRewind: false,
                    dryRun: false,
                    ...(target === undefined ? {} : { targetCheckpointId: target.checkpointId }),
                    activeTurnIndex: previousTurnIndex,
                    error: sanitizeErrorMessage(
                        error instanceof Error ? error.message : String(error),
                    ),
                    fileCoverage: "none",
                    conversationRewound: false,
                    filesRewound: false,
                    canRedo: currentCanRedo,
                });
            }
        }

        // Step A: Rewind files anchored on `firstDropped` (native-first + selective snapshot fallback).
        let filesRewound = false;
        let fileCoverage: HarnessFileRewindCoverage = "none";
        let filesChanged: readonly string[] | undefined;
        let insertions: number | undefined;
        let deletions: number | undefined;
        let skippedLinks: number | undefined;
        let preRewindSnapshotTreeSha: string | undefined;

        if (wantsFiles) {
            if (nativeFileEligible && live?.session.ports?.rewind !== undefined) {
                if (workspaceId !== undefined && cwd !== undefined) {
                    try {
                        const pre = await this.#snapshots.capture(workspaceId, cwd, {
                            signal: ctx.lifetime,
                        });
                        preRewindSnapshotTreeSha = pre.treeSha;
                    } catch (error: unknown) {
                        if (ctx.lifetime?.aborted) throw error;
                        ctx.log.warn(
                            "Could not capture pre-rewind snapshot before native file rewind.",
                            { agentId, workspaceId },
                            error,
                        );
                    }
                }

                let nativeFileRes: HarnessRewindResult;
                try {
                    nativeFileRes = await live.session.ports.rewind.rewind(ctx, {
                        ...nativeFileRequestBase,
                        scope: "files",
                        dryRun: false,
                    });
                } catch (error: unknown) {
                    if (ctx.lifetime?.aborted) throw error;
                    nativeFileRes = {
                        ok: false,
                        canRewind: false,
                        error: error instanceof Error ? error.message : String(error),
                        fileCoverage: "harness_tracked_tools",
                        conversationRewound: false,
                        filesRewound: false,
                    };
                }

                if (nativeFileRes.ok && nativeFileRes.canRewind && nativeFileRes.filesRewound) {
                    filesRewound = true;
                    fileCoverage = nativeFileRes.fileCoverage;
                    filesChanged = sanitizeDiffFiles(nativeFileRes.filesChanged);
                    insertions = clampNonNegativeCount(nativeFileRes.insertions);
                    deletions = clampNonNegativeCount(nativeFileRes.deletions);
                    skippedLinks = clampNonNegativeCount(nativeFileRes.skippedLinks);
                } else if (hasFallbackSnapshot) {
                    const restored = await this.#tryRestoreSnapshot(
                        ctx,
                        workspaceId!,
                        cwd!,
                        firstDropped.workspaceSnapshotTreeSha!,
                    );
                    if (!restored.ok) {
                        return validateRewindResult({
                            ok: false,
                            canRewind: false,
                            dryRun: false,
                            ...(target === undefined
                                ? {}
                                : { targetCheckpointId: target.checkpointId }),
                            error: restored.error,
                            fileCoverage: "none",
                            conversationRewound: false,
                            filesRewound: false,
                            canRedo: currentCanRedo,
                        });
                    }
                    filesRewound = true;
                    fileCoverage = "workspace_snapshot";
                    filesChanged = restored.result.filesChanged;
                    insertions = restored.result.insertions;
                    deletions = restored.result.deletions;
                    skippedLinks = restored.result.skippedLinks;
                    preRewindSnapshotTreeSha = restored.result.preRestoreTreeSha;
                } else {
                    return validateRewindResult({
                        ok: false,
                        canRewind: false,
                        dryRun: false,
                        ...(target === undefined
                            ? {}
                            : { targetCheckpointId: target.checkpointId }),
                        error: sanitizeErrorMessage(
                            nativeFileRes.error ??
                                "No file checkpoint is available for the requested turn.",
                        ),
                        fileCoverage: "none",
                        conversationRewound: false,
                        filesRewound: false,
                        canRedo: currentCanRedo,
                    });
                }
            } else if (hasFallbackSnapshot) {
                const restored = await this.#tryRestoreSnapshot(
                    ctx,
                    workspaceId!,
                    cwd!,
                    firstDropped.workspaceSnapshotTreeSha!,
                );
                if (!restored.ok) {
                    return validateRewindResult({
                        ok: false,
                        canRewind: false,
                        dryRun: false,
                        ...(target === undefined
                            ? {}
                            : { targetCheckpointId: target.checkpointId }),
                        error: restored.error,
                        fileCoverage: "none",
                        conversationRewound: false,
                        filesRewound: false,
                        canRedo: currentCanRedo,
                    });
                }
                filesRewound = true;
                fileCoverage = "workspace_snapshot";
                filesChanged = restored.result.filesChanged;
                insertions = restored.result.insertions;
                deletions = restored.result.deletions;
                skippedLinks = restored.result.skippedLinks;
                preRewindSnapshotTreeSha = restored.result.preRestoreTreeSha;
            } else {
                return validateRewindResult({
                    ok: false,
                    canRewind: false,
                    dryRun: false,
                    ...(target === undefined ? {} : { targetCheckpointId: target.checkpointId }),
                    error: "No workspace snapshot or native file checkpoint is available for the requested turn.",
                    fileCoverage: "none",
                    conversationRewound: false,
                    filesRewound: false,
                    canRedo: currentCanRedo,
                });
            }
        }

        // Step B: Attempt native conversation rewind when eligible; atomic in-place replacement
        // runs inside Step C's transaction for every harness.
        let nativeConversationRewound = false;
        let nativeRequiresReplay: boolean | undefined;
        let conversationError: string | undefined;

        if (
            wantsConversation &&
            nativeConversationEligible &&
            live?.session.ports?.rewind !== undefined
        ) {
            if (await this.#isAgentBusy(ctx, agentId)) {
                conversationError = "Cannot rewind while the agent is actively running a turn.";
            } else {
                let nativeConvRes: HarnessRewindResult;
                try {
                    nativeConvRes = await live.session.ports.rewind.rewind(ctx, {
                        ...nativeConversationRequestBase,
                        scope: "conversation",
                        dryRun: false,
                    });
                } catch (error: unknown) {
                    if (ctx.lifetime?.aborted) throw error;
                    nativeConvRes = {
                        ok: false,
                        canRewind: false,
                        error: error instanceof Error ? error.message : String(error),
                        fileCoverage: "none",
                        conversationRewound: false,
                        filesRewound: false,
                    };
                }
                if (nativeConvRes.ok && nativeConvRes.conversationRewound) {
                    nativeConversationRewound = true;
                    nativeRequiresReplay = nativeConvRes.requiresReplay;
                } else if (target !== undefined) {
                    conversationError = sanitizeErrorMessage(
                        nativeConvRes.error ?? "Native conversation rewind failed.",
                    );
                }
            }
        }

        const previousActiveCheckpointId =
            branchState?.activeCheckpointId ?? activeCheckpoints.at(-1)?.checkpointId;
        const previousActiveCheckpoint =
            (previousActiveCheckpointId === undefined
                ? undefined
                : activeCheckpoints.find(
                      (checkpoint) => checkpoint.checkpointId === previousActiveCheckpointId,
                  )) ?? activeCheckpoints.at(-1);
        const previousActiveTurnIndex =
            branchState?.activeTurnIndex ??
            activeCheckpoints.at(-1)?.turnIndex ??
            targetActiveTurnIndex;

        const effectiveWorkspaceId =
            workspaceId ??
            firstDropped.workspaceId ??
            target?.workspaceId ??
            branchState?.workspaceId;

        // If native conversation rewind failed for a kept checkpoint, never corrupt conversation
        // lineage, but persist `preRewindSnapshotTreeSha` when files were rewound so `/redo` works.
        if (conversationError !== undefined) {
            if (filesRewound && preRewindSnapshotTreeSha !== undefined) {
                await this.#persistFileRedoRecovery(
                    ctx,
                    agentId,
                    previousActiveTurnIndex,
                    previousActiveCheckpointId,
                    undefined,
                    preRewindSnapshotTreeSha,
                    effectiveWorkspaceId,
                    branchState?.historyHighWaterPosition,
                );
            }
            return validateRewindResult({
                ok: false,
                canRewind: false,
                dryRun: false,
                ...(target === undefined ? {} : { targetCheckpointId: target.checkpointId }),
                activeTurnIndex: previousActiveTurnIndex,
                error: conversationError,
                ...(filesChanged === undefined ? {} : { filesChanged: [...filesChanged] }),
                ...(insertions === undefined ? {} : { insertions }),
                ...(deletions === undefined ? {} : { deletions }),
                ...(skippedLinks === undefined ? {} : { skippedLinks }),
                fileCoverage,
                conversationRewound: false,
                filesRewound,
                canRedo: currentCanRedo || (filesRewound && preRewindSnapshotTreeSha !== undefined),
                ...(filesRewound && preRewindSnapshotTreeSha !== undefined
                    ? { preRewindSnapshotTreeSha }
                    : {}),
            });
        }

        // Step C: Atomically persist checkpoint range, 1-step scope-matched redo state, and AgentBase context.
        const nextActiveTurnIndex = wantsConversation
            ? targetActiveTurnIndex
            : previousActiveTurnIndex;
        const nextActiveCheckpointId = wantsConversation
            ? target?.checkpointId
            : previousActiveCheckpointId;
        const nextRedoTargetCheckpointId =
            wantsConversation &&
            previousActiveCheckpointId !== undefined &&
            previousActiveCheckpointId !== target?.checkpointId
                ? previousActiveCheckpointId
                : undefined;
        const nextPreRewindSnapshotTreeSha = wantsFiles ? preRewindSnapshotTreeSha : undefined;
        const resetSession = !nativeConversationRewound;

        try {
            await ctx.inTx(async (txCtx) => {
                if (wantsConversation) {
                    await this.#db.setRewoundRange(txCtx, agentId, targetActiveTurnIndex);
                }
                await this.#db.upsertBranchState(txCtx, {
                    agentId,
                    activeTurnIndex: nextActiveTurnIndex,
                    ...(nextActiveCheckpointId === undefined
                        ? {}
                        : { activeCheckpointId: nextActiveCheckpointId }),
                    ...(nextRedoTargetCheckpointId === undefined
                        ? {}
                        : { redoTargetCheckpointId: nextRedoTargetCheckpointId }),
                    ...(nextPreRewindSnapshotTreeSha === undefined
                        ? {}
                        : { preRewindSnapshotTreeSha: nextPreRewindSnapshotTreeSha }),
                    ...(effectiveWorkspaceId === undefined
                        ? {}
                        : { workspaceId: effectiveWorkspaceId }),
                    ...(branchState?.historyHighWaterPosition === undefined
                        ? {}
                        : { historyHighWaterPosition: branchState.historyHighWaterPosition }),
                    updatedAt: Date.now(),
                });
                if (wantsConversation) {
                    if (resetSession) {
                        // Register BEFORE replaceContext so stale foreign ledgers (warm, cold, or
                        // cross-harness) are cleared before AgentBase destroys the session and
                        // releases any deferred turn start.
                        afterCommit(txCtx, async () => {
                            await this.#clearForeignLedgers(
                                ctx,
                                agentId,
                                live,
                                allCheckpoints,
                                agentConfig,
                            );
                        });
                    }
                    await agents!.replaceContext(txCtx, agentId, rewoundMessages, {
                        resetSession,
                    });
                }
                afterCommit(txCtx, () => {
                    this.#notifyCheckpointsUpdated(agentId, "rewind");
                });
            });
        } catch (error: unknown) {
            if (ctx.lifetime?.aborted) throw error;
            if (
                nativeConversationRewound &&
                live?.session.ports?.rewind !== undefined &&
                previousActiveCheckpoint !== undefined
            ) {
                try {
                    await live.session.ports.rewind.rewind(ctx, {
                        checkpointId: previousActiveCheckpoint.checkpointId,
                        ...(previousActiveCheckpoint.nativeUserMessageId === undefined
                            ? {}
                            : {
                                  nativeUserMessageId: previousActiveCheckpoint.nativeUserMessageId,
                              }),
                        ...(previousActiveCheckpoint.nativeTurnEndId === undefined
                            ? {}
                            : { nativeTurnEndId: previousActiveCheckpoint.nativeTurnEndId }),
                        scope: "conversation",
                        dryRun: false,
                    });
                } catch {
                    // Best-effort compensating rewind; destructive native ports may decline.
                }
            }
            if (filesRewound && preRewindSnapshotTreeSha !== undefined) {
                await this.#persistFileRedoRecovery(
                    ctx,
                    agentId,
                    previousActiveTurnIndex,
                    previousActiveCheckpointId,
                    undefined,
                    preRewindSnapshotTreeSha,
                    effectiveWorkspaceId,
                    branchState?.historyHighWaterPosition,
                );
            }
            return validateRewindResult({
                ok: false,
                canRewind: false,
                dryRun: false,
                ...(target === undefined ? {} : { targetCheckpointId: target.checkpointId }),
                activeTurnIndex: previousActiveTurnIndex,
                error: sanitizeErrorMessage(error instanceof Error ? error.message : String(error)),
                ...(filesChanged === undefined ? {} : { filesChanged: [...filesChanged] }),
                ...(insertions === undefined ? {} : { insertions }),
                ...(deletions === undefined ? {} : { deletions }),
                ...(skippedLinks === undefined ? {} : { skippedLinks }),
                fileCoverage,
                conversationRewound: false,
                filesRewound,
                canRedo: currentCanRedo || (filesRewound && preRewindSnapshotTreeSha !== undefined),
                ...(filesRewound && preRewindSnapshotTreeSha !== undefined
                    ? { preRewindSnapshotTreeSha }
                    : {}),
            });
        }

        const conversationRewound = wantsConversation;
        const requiresReplay = wantsConversation
            ? nativeConversationRewound
                ? (nativeRequiresReplay ?? false)
                : hasForeignHarness
            : undefined;
        const canRedo =
            nextRedoTargetCheckpointId !== undefined || nextPreRewindSnapshotTreeSha !== undefined;

        return validateRewindResult({
            ok: true,
            canRewind: true,
            dryRun: false,
            ...(target === undefined ? {} : { targetCheckpointId: target.checkpointId }),
            activeTurnIndex: nextActiveTurnIndex,
            ...(filesChanged === undefined ? {} : { filesChanged: [...filesChanged] }),
            ...(insertions === undefined ? {} : { insertions }),
            ...(deletions === undefined ? {} : { deletions }),
            ...(skippedLinks === undefined ? {} : { skippedLinks }),
            fileCoverage,
            conversationRewound,
            filesRewound,
            canRedo,
            ...(nextPreRewindSnapshotTreeSha === undefined
                ? {}
                : { preRewindSnapshotTreeSha: nextPreRewindSnapshotTreeSha }),
            ...(requiresReplay === undefined ? {} : { requiresReplay }),
        });
    }

    async #rewindDryRun(
        ctx: Context,
        input: {
            readonly request: HarnessModuleRewindRequest;
            readonly target: HarnessTurnCheckpointRecord | undefined;
            readonly firstDropped: HarnessTurnCheckpointRecord;
            readonly live: LiveForeignSession | undefined;
            readonly nativeFileRequestBase: Omit<HarnessRewindRequest, "scope" | "dryRun">;
            readonly nativeConversationRequestBase: Omit<HarnessRewindRequest, "scope" | "dryRun">;
            readonly nativeFileEligible: boolean;
            readonly nativeConversationEligible: boolean;
            readonly hasFallbackSnapshot: boolean;
            readonly hasForeignHarness: boolean;
            readonly workspaceId: string | undefined;
            readonly cwd: string | undefined;
            readonly currentCanRedo: boolean;
        },
    ): Promise<HarnessModuleRewindResult> {
        const {
            request,
            target,
            firstDropped,
            live,
            nativeFileRequestBase,
            nativeConversationRequestBase,
            nativeFileEligible,
            nativeConversationEligible,
            hasFallbackSnapshot,
            hasForeignHarness,
            workspaceId,
            cwd,
            currentCanRedo,
        } = input;

        const targetActiveTurnIndex = target?.turnIndex ?? -1;
        const targetIdField =
            target === undefined ? {} : { targetCheckpointId: target.checkpointId };

        if (request.scope === "conversation") {
            if (nativeConversationEligible && live?.session.ports?.rewind !== undefined) {
                if (live.session.ports.rewind.supports.dryRun) {
                    let nativeRes: HarnessRewindResult;
                    try {
                        nativeRes = await live.session.ports.rewind.rewind(ctx, {
                            ...nativeConversationRequestBase,
                            scope: "conversation",
                            dryRun: true,
                        });
                    } catch (error: unknown) {
                        if (ctx.lifetime?.aborted) throw error;
                        if (target === undefined) {
                            return validateRewindResult({
                                ok: true,
                                canRewind: true,
                                dryRun: true,
                                activeTurnIndex: -1,
                                fileCoverage: "none",
                                conversationRewound: false,
                                filesRewound: false,
                                canRedo: currentCanRedo,
                                requiresReplay: true,
                            });
                        }
                        return validateRewindResult({
                            ok: false,
                            canRewind: false,
                            dryRun: true,
                            ...targetIdField,
                            error: sanitizeErrorMessage(
                                error instanceof Error ? error.message : String(error),
                            ),
                            fileCoverage: "none",
                            conversationRewound: false,
                            filesRewound: false,
                            canRedo: currentCanRedo,
                        });
                    }
                    if (target === undefined && (!nativeRes.ok || !nativeRes.canRewind)) {
                        return validateRewindResult({
                            ok: true,
                            canRewind: true,
                            dryRun: true,
                            activeTurnIndex: -1,
                            fileCoverage: "none",
                            conversationRewound: false,
                            filesRewound: false,
                            canRedo: currentCanRedo,
                            requiresReplay: true,
                        });
                    }
                    return validateRewindResult({
                        ok: nativeRes.ok,
                        canRewind: nativeRes.canRewind,
                        dryRun: true,
                        ...(nativeRes.error === undefined
                            ? {}
                            : { error: sanitizeErrorMessage(nativeRes.error) }),
                        ...targetIdField,
                        activeTurnIndex: targetActiveTurnIndex,
                        fileCoverage: "none",
                        conversationRewound: false,
                        filesRewound: false,
                        canRedo: currentCanRedo,
                        ...(nativeRes.ok && nativeRes.canRewind
                            ? { requiresReplay: nativeRes.requiresReplay ?? false }
                            : nativeRes.requiresReplay === undefined
                              ? {}
                              : { requiresReplay: nativeRes.requiresReplay }),
                    });
                }
                return validateRewindResult({
                    ok: true,
                    canRewind: true,
                    dryRun: true,
                    ...targetIdField,
                    activeTurnIndex: targetActiveTurnIndex,
                    fileCoverage: "none",
                    conversationRewound: false,
                    filesRewound: false,
                    canRedo: currentCanRedo,
                    requiresReplay: false,
                });
            }
            return validateRewindResult({
                ok: true,
                canRewind: true,
                dryRun: true,
                ...targetIdField,
                activeTurnIndex: targetActiveTurnIndex,
                fileCoverage: "none",
                conversationRewound: false,
                filesRewound: false,
                canRedo: currentCanRedo,
                requiresReplay: hasForeignHarness,
            });
        }

        // Evaluate conversation rewindability first when `scope === "both"`.
        let requiresReplay: boolean | undefined;
        if (request.scope === "both") {
            if (nativeConversationEligible && live?.session.ports?.rewind !== undefined) {
                if (live.session.ports.rewind.supports.dryRun) {
                    let convDry: HarnessRewindResult;
                    try {
                        convDry = await live.session.ports.rewind.rewind(ctx, {
                            ...nativeConversationRequestBase,
                            scope: "conversation",
                            dryRun: true,
                        });
                    } catch (error: unknown) {
                        if (ctx.lifetime?.aborted) throw error;
                        if (target === undefined) {
                            convDry = {
                                ok: false,
                                canRewind: false,
                                fileCoverage: "none",
                                conversationRewound: false,
                                filesRewound: false,
                            };
                        } else {
                            return validateRewindResult({
                                ok: false,
                                canRewind: false,
                                dryRun: true,
                                ...targetIdField,
                                error: sanitizeErrorMessage(
                                    error instanceof Error ? error.message : String(error),
                                ),
                                fileCoverage: "none",
                                conversationRewound: false,
                                filesRewound: false,
                                canRedo: currentCanRedo,
                            });
                        }
                    }
                    if (!convDry.ok || !convDry.canRewind) {
                        if (target === undefined) {
                            requiresReplay = true;
                        } else {
                            return validateRewindResult({
                                ok: false,
                                canRewind: false,
                                dryRun: true,
                                ...targetIdField,
                                error: sanitizeErrorMessage(
                                    convDry.error ??
                                        "Conversation cannot be rewound to the requested checkpoint.",
                                ),
                                fileCoverage: "none",
                                conversationRewound: false,
                                filesRewound: false,
                                canRedo: currentCanRedo,
                            });
                        }
                    } else {
                        requiresReplay = convDry.requiresReplay ?? false;
                    }
                } else {
                    requiresReplay = false;
                }
            } else {
                requiresReplay = hasForeignHarness;
            }
        }

        // File preview is ALWAYS anchored on `firstDropped` (`scope: "files"` for native port!).
        if (
            nativeFileEligible &&
            live?.session.ports?.rewind !== undefined &&
            live.session.ports.rewind.supports.dryRun
        ) {
            let nativeRes: HarnessRewindResult;
            try {
                nativeRes = await live.session.ports.rewind.rewind(ctx, {
                    ...nativeFileRequestBase,
                    scope: "files",
                    dryRun: true,
                });
            } catch (error: unknown) {
                if (ctx.lifetime?.aborted) throw error;
                nativeRes = {
                    ok: false,
                    canRewind: false,
                    error: error instanceof Error ? error.message : String(error),
                    fileCoverage: "harness_tracked_tools",
                    conversationRewound: false,
                    filesRewound: false,
                };
            }
            if (nativeRes.ok && nativeRes.canRewind) {
                const filesChanged = sanitizeDiffFiles(nativeRes.filesChanged);
                const insertions = clampNonNegativeCount(nativeRes.insertions);
                const deletions = clampNonNegativeCount(nativeRes.deletions);
                const skippedLinks = clampNonNegativeCount(nativeRes.skippedLinks);
                const finalRequiresReplay = requiresReplay ?? nativeRes.requiresReplay;
                return validateRewindResult({
                    ok: true,
                    canRewind: true,
                    dryRun: true,
                    ...targetIdField,
                    activeTurnIndex: targetActiveTurnIndex,
                    ...(filesChanged === undefined ? {} : { filesChanged: [...filesChanged] }),
                    ...(insertions === undefined ? {} : { insertions }),
                    ...(deletions === undefined ? {} : { deletions }),
                    ...(skippedLinks === undefined ? {} : { skippedLinks }),
                    fileCoverage: nativeRes.fileCoverage,
                    conversationRewound: false,
                    filesRewound: false,
                    canRedo: currentCanRedo,
                    ...(finalRequiresReplay === undefined
                        ? {}
                        : { requiresReplay: finalRequiresReplay }),
                });
            }
            if (!hasFallbackSnapshot) {
                return validateRewindResult({
                    ok: false,
                    canRewind: false,
                    dryRun: true,
                    ...targetIdField,
                    error: sanitizeErrorMessage(
                        nativeRes.error ?? "No file checkpoint is available for this turn.",
                    ),
                    fileCoverage: "none",
                    conversationRewound: false,
                    filesRewound: false,
                    canRedo: currentCanRedo,
                });
            }
        }

        if (hasFallbackSnapshot) {
            let preview;
            try {
                preview = await this.#snapshots.previewRestore(
                    workspaceId!,
                    cwd!,
                    firstDropped.workspaceSnapshotTreeSha!,
                    { signal: ctx.lifetime },
                );
            } catch (error: unknown) {
                if (ctx.lifetime?.aborted) throw error;
                return validateRewindResult({
                    ok: false,
                    canRewind: false,
                    dryRun: true,
                    ...targetIdField,
                    error: sanitizeErrorMessage(
                        error instanceof Error ? error.message : String(error),
                    ),
                    fileCoverage: "none",
                    conversationRewound: false,
                    filesRewound: false,
                    canRedo: currentCanRedo,
                });
            }
            return validateRewindResult({
                ok: true,
                canRewind: true,
                dryRun: true,
                ...targetIdField,
                activeTurnIndex: targetActiveTurnIndex,
                filesChanged: [...preview.filesChanged],
                insertions: preview.insertions,
                deletions: preview.deletions,
                skippedLinks: preview.skippedLinks,
                fileCoverage: "workspace_snapshot",
                conversationRewound: false,
                filesRewound: false,
                canRedo: currentCanRedo,
                ...(requiresReplay === undefined ? {} : { requiresReplay }),
            });
        }

        return validateRewindResult({
            ok: false,
            canRewind: false,
            dryRun: true,
            ...targetIdField,
            error: "No workspace snapshot or native file checkpoint is available for this turn.",
            fileCoverage: "none",
            conversationRewound: false,
            filesRewound: false,
            canRedo: currentCanRedo,
        });
    }

    async #redoLocked(ctx: Context, agentId: string): Promise<HarnessModuleRedoResult> {
        if (await this.#isAgentBusy(ctx, agentId)) {
            return validateRedoResult({
                ok: false,
                error: "Cannot redo while the agent is actively running a turn.",
                conversationRestored: false,
                filesRestored: false,
            });
        }

        const branchState = await this.#db.getBranchState(ctx, agentId);
        if (
            branchState === undefined ||
            (branchState.preRewindSnapshotTreeSha === undefined &&
                branchState.redoTargetCheckpointId === undefined)
        ) {
            return validateRedoResult({
                ok: false,
                error: "Nothing to redo.",
                conversationRestored: false,
                filesRestored: false,
            });
        }

        const redoTarget =
            branchState.redoTargetCheckpointId === undefined
                ? undefined
                : await this.#db.getCheckpoint(ctx, agentId, branchState.redoTargetCheckpointId);

        if (branchState.preRewindSnapshotTreeSha === undefined && redoTarget === undefined) {
            return validateRedoResult({
                ok: false,
                error: "Redo target checkpoint is no longer available.",
                conversationRestored: false,
                filesRestored: false,
            });
        }

        const wantsConversationRestore = redoTarget !== undefined;
        const agents = wantsConversationRestore ? this.#requireAgents() : undefined;
        const agentConfig =
            this.#agents === undefined ? undefined : await this.#agents.config(ctx, agentId);
        const allCheckpoints = wantsConversationRestore
            ? await this.#db.listCheckpoints(ctx, agentId, { includeRewound: true })
            : [];
        let restoredMessages: SessionMessage[] = [];
        if (redoTarget !== undefined) {
            try {
                const seed = (await this.#db.getInitialContext(ctx, agentId)) ?? [];
                const redoIndex = allCheckpoints.findIndex(
                    (checkpoint) => checkpoint.checkpointId === redoTarget.checkpointId,
                );
                const lineageCheckpoints =
                    redoIndex === -1 ? [redoTarget] : allCheckpoints.slice(0, redoIndex + 1);
                const nextCheckpoint = redoIndex === -1 ? undefined : allCheckpoints[redoIndex + 1];
                const historyRecords = await this.#readAllHistoryRecords(ctx, agentId);
                const slicedRecords = sliceHistoryRecordsForLineage(
                    historyRecords,
                    lineageCheckpoints,
                    nextCheckpoint,
                );
                restoredMessages = sanitizeSessionMessagesForContext([
                    ...seed,
                    ...historyRecordsToSessionMessages(slicedRecords),
                ]);
            } catch (error: unknown) {
                if (ctx.lifetime?.aborted) throw error;
                return validateRedoResult({
                    ok: false,
                    activeTurnIndex: branchState.activeTurnIndex,
                    error: sanitizeErrorMessage(
                        error instanceof Error ? error.message : String(error),
                    ),
                    conversationRestored: false,
                    filesRestored: false,
                });
            }
        }

        let filesRestored = false;
        let filesChanged: readonly string[] | undefined;
        let insertions: number | undefined;
        let deletions: number | undefined;
        let skippedLinks: number | undefined;
        let preRedoTreeSha: string | undefined;
        let redoWorkspaceId: string | undefined;
        let redoCwd: string | undefined;

        if (branchState.preRewindSnapshotTreeSha !== undefined) {
            const cwd = computeCwdFromConfig(agentConfig);
            const workspaceId =
                branchState.workspaceId ??
                (cwd === undefined
                    ? undefined
                    : await this.#resolveWorkspaceSnapshotId(ctx, agentId, cwd));
            if (cwd === undefined || workspaceId === undefined) {
                return validateRedoResult({
                    ok: false,
                    error: "Cannot restore workspace files because the agent has no workspace directory.",
                    conversationRestored: false,
                    filesRestored: false,
                });
            }
            const restored = await this.#tryRestoreSnapshot(
                ctx,
                workspaceId,
                cwd,
                branchState.preRewindSnapshotTreeSha,
            );
            if (!restored.ok) {
                return validateRedoResult({
                    ok: false,
                    error: restored.error,
                    conversationRestored: false,
                    filesRestored: false,
                });
            }
            filesRestored = true;
            filesChanged = restored.result.filesChanged;
            insertions = restored.result.insertions;
            deletions = restored.result.deletions;
            skippedLinks = restored.result.skippedLinks;
            preRedoTreeSha = restored.result.preRestoreTreeSha;
            redoWorkspaceId = workspaceId;
            redoCwd = cwd;
        }

        const live =
            redoTarget !== undefined ? this.#config.liveForeignSession(agentId) : undefined;
        let nativeConversationRestored = false;

        const rollbackRedoPartialFailure = async (
            failureError: string,
        ): Promise<HarnessModuleRedoResult> => {
            if (nativeConversationRestored && live?.session.ports?.rewind !== undefined) {
                const previousActiveCheckpoint =
                    branchState.activeCheckpointId === undefined
                        ? undefined
                        : allCheckpoints.find(
                              (checkpoint) =>
                                  checkpoint.checkpointId === branchState.activeCheckpointId,
                          );
                const firstDroppedAfterPrevious = allCheckpoints.find(
                    (checkpoint) => checkpoint.turnIndex > branchState.activeTurnIndex,
                );
                if (firstDroppedAfterPrevious !== undefined) {
                    try {
                        await live.session.ports.rewind.rewind(ctx, {
                            ...buildNativeConversationRewindRequest(
                                previousActiveCheckpoint,
                                firstDroppedAfterPrevious,
                            ),
                            scope: "conversation",
                            dryRun: false,
                        });
                    } catch {
                        // Best-effort compensating native rewind.
                    }
                }
            }

            let effectiveFilesRestored = filesRestored;
            if (
                filesRestored &&
                preRedoTreeSha !== undefined &&
                redoWorkspaceId !== undefined &&
                redoCwd !== undefined
            ) {
                const rollback = await this.#tryRestoreSnapshot(
                    ctx,
                    redoWorkspaceId,
                    redoCwd,
                    preRedoTreeSha,
                );
                if (rollback.ok) {
                    effectiveFilesRestored = false;
                } else {
                    // Files remained restored while conversation rollback held; clear the stale
                    // file snapshot pointer while keeping redoTargetCheckpointId retryable.
                    try {
                        await ctx.inTx(async (txCtx) => {
                            await this.#db.upsertBranchState(txCtx, {
                                agentId,
                                activeTurnIndex: branchState.activeTurnIndex,
                                ...(branchState.activeCheckpointId === undefined
                                    ? {}
                                    : { activeCheckpointId: branchState.activeCheckpointId }),
                                ...(branchState.redoTargetCheckpointId === undefined
                                    ? {}
                                    : {
                                          redoTargetCheckpointId:
                                              branchState.redoTargetCheckpointId,
                                      }),
                                ...(branchState.workspaceId === undefined
                                    ? {}
                                    : { workspaceId: branchState.workspaceId }),
                                ...(branchState.historyHighWaterPosition === undefined
                                    ? {}
                                    : {
                                          historyHighWaterPosition:
                                              branchState.historyHighWaterPosition,
                                      }),
                                updatedAt: Date.now(),
                            });
                            afterCommit(txCtx, () => {
                                this.#notifyCheckpointsUpdated(agentId, "redo");
                            });
                        });
                    } catch {
                        // Best-effort branch state cleanup; surface original error.
                    }
                }
            }

            return validateRedoResult({
                ok: false,
                error: sanitizeErrorMessage(failureError),
                activeTurnIndex: branchState.activeTurnIndex,
                ...(effectiveFilesRestored && filesChanged !== undefined
                    ? { filesChanged: [...filesChanged] }
                    : {}),
                ...(effectiveFilesRestored && insertions !== undefined ? { insertions } : {}),
                ...(effectiveFilesRestored && deletions !== undefined ? { deletions } : {}),
                ...(effectiveFilesRestored && skippedLinks !== undefined ? { skippedLinks } : {}),
                conversationRestored: false,
                filesRestored: effectiveFilesRestored,
            });
        };

        if (redoTarget !== undefined) {
            const liveLatest = live?.session.ports?.checkpoints?.latestCheckpoint();
            const shouldRestoreNativeConversation =
                live?.session.ports?.rewind?.supports.conversation === true &&
                redoTarget.harnessId === live.harnessId &&
                redoTarget.nativeSessionId !== undefined &&
                (liveLatest === undefined ||
                    liveLatest.nativeSessionId === redoTarget.nativeSessionId);
            if (shouldRestoreNativeConversation && live?.session.ports?.rewind !== undefined) {
                if (await this.#isAgentBusy(ctx, agentId)) {
                    return await rollbackRedoPartialFailure(
                        "Cannot redo while the agent is actively running a turn.",
                    );
                }
                let nativeRedo: HarnessRewindResult;
                try {
                    nativeRedo = await live.session.ports.rewind.rewind(ctx, {
                        checkpointId: redoTarget.checkpointId,
                        ...(redoTarget.nativeUserMessageId === undefined
                            ? {}
                            : { nativeUserMessageId: redoTarget.nativeUserMessageId }),
                        ...(redoTarget.nativeTurnEndId === undefined
                            ? {}
                            : { nativeTurnEndId: redoTarget.nativeTurnEndId }),
                        scope: "conversation",
                        dryRun: false,
                    });
                } catch (error: unknown) {
                    if (ctx.lifetime?.aborted) throw error;
                    nativeRedo = {
                        ok: false,
                        canRewind: false,
                        error: error instanceof Error ? error.message : String(error),
                        fileCoverage: "none",
                        conversationRewound: false,
                        filesRewound: false,
                    };
                }
                if (nativeRedo.ok && nativeRedo.conversationRewound) {
                    nativeConversationRestored = true;
                }
            }
        }

        const nextActiveTurnIndex =
            redoTarget !== undefined ? redoTarget.turnIndex : branchState.activeTurnIndex;
        const nextActiveCheckpointId =
            redoTarget !== undefined ? redoTarget.checkpointId : branchState.activeCheckpointId;
        const resetSession = !nativeConversationRestored;
        let conversationRestored = false;

        if (filesRestored || wantsConversationRestore) {
            try {
                await ctx.inTx(async (txCtx) => {
                    if (redoTarget !== undefined) {
                        await this.#db.setRewoundRange(txCtx, agentId, redoTarget.turnIndex);
                    }
                    await this.#db.upsertBranchState(txCtx, {
                        agentId,
                        activeTurnIndex: nextActiveTurnIndex,
                        ...(nextActiveCheckpointId === undefined
                            ? {}
                            : { activeCheckpointId: nextActiveCheckpointId }),
                        ...(branchState.workspaceId === undefined
                            ? {}
                            : { workspaceId: branchState.workspaceId }),
                        ...(branchState.historyHighWaterPosition === undefined
                            ? {}
                            : { historyHighWaterPosition: branchState.historyHighWaterPosition }),
                        updatedAt: Date.now(),
                    });
                    if (redoTarget !== undefined) {
                        if (resetSession) {
                            afterCommit(txCtx, async () => {
                                await this.#clearForeignLedgers(
                                    ctx,
                                    agentId,
                                    live,
                                    allCheckpoints,
                                    agentConfig,
                                );
                            });
                        }
                        await agents!.replaceContext(txCtx, agentId, restoredMessages, {
                            resetSession,
                        });
                    }
                    afterCommit(txCtx, () => {
                        this.#notifyCheckpointsUpdated(agentId, "redo");
                    });
                });
                conversationRestored = wantsConversationRestore;
            } catch (error: unknown) {
                if (ctx.lifetime?.aborted) throw error;
                return await rollbackRedoPartialFailure(
                    error instanceof Error ? error.message : String(error),
                );
            }
        }

        if (!filesRestored && !conversationRestored) {
            return validateRedoResult({
                ok: false,
                error: "Redo target checkpoint is no longer available.",
                conversationRestored: false,
                filesRestored: false,
            });
        }

        return validateRedoResult({
            ok: true,
            ...(nextActiveCheckpointId === undefined
                ? {}
                : { restoredCheckpointId: nextActiveCheckpointId }),
            activeTurnIndex: nextActiveTurnIndex,
            ...(filesChanged === undefined ? {} : { filesChanged: [...filesChanged] }),
            ...(insertions === undefined ? {} : { insertions }),
            ...(deletions === undefined ? {} : { deletions }),
            ...(skippedLinks === undefined ? {} : { skippedLinks }),
            conversationRestored,
            filesRestored,
        });
    }

    async #prepareForkLocked(
        ctx: Context,
        agentId: string,
        request: HarnessModuleForkRequest,
    ): Promise<PreparedHarnessFork> {
        const agents = this.#requireAgents();
        const parentConfig = await agents.config(ctx, agentId);
        if (parentConfig === undefined) {
            throw new HarnessError("not_found", `Agent "${agentId}" was not found.`);
        }

        const allCheckpoints = await this.#db.listCheckpoints(ctx, agentId, {
            includeRewound: true,
        });
        const activeCheckpoints = allCheckpoints.filter((checkpoint) => !checkpoint.isRewound);
        const hasRewoundTail = activeCheckpoints.length < allCheckpoints.length;
        let upToCheckpoint: HarnessTurnCheckpointRecord | undefined;
        let nextCheckpoint: HarnessTurnCheckpointRecord | undefined;
        let lineageCheckpoints: readonly HarnessTurnCheckpointRecord[] = activeCheckpoints;
        let emptyBecauseRewoundBeforeTurnZero = false;
        if (request.upToCheckpointId !== undefined || request.upToTurnIndex !== undefined) {
            const matchedIndex = findCheckpointIndex(
                activeCheckpoints,
                request.upToCheckpointId,
                request.upToTurnIndex,
            );
            if (matchedIndex === -1) {
                const alreadyRewound =
                    (request.upToCheckpointId !== undefined &&
                        allCheckpoints.some(
                            (checkpoint) =>
                                checkpoint.checkpointId === request.upToCheckpointId &&
                                checkpoint.isRewound,
                        )) ||
                    (request.upToCheckpointId === undefined &&
                        request.upToTurnIndex !== undefined &&
                        allCheckpoints.some(
                            (checkpoint) =>
                                checkpoint.turnIndex === request.upToTurnIndex &&
                                checkpoint.isRewound,
                        ));
                throw new HarnessError(
                    alreadyRewound ? "conflict" : "not_found",
                    alreadyRewound
                        ? "The requested fork checkpoint is already rewound."
                        : "The requested fork checkpoint was not found.",
                );
            }
            upToCheckpoint = activeCheckpoints[matchedIndex]!;
            nextCheckpoint = activeCheckpoints[matchedIndex + 1];
            lineageCheckpoints = activeCheckpoints.slice(0, matchedIndex + 1);
        } else if (hasRewoundTail) {
            upToCheckpoint = activeCheckpoints.at(-1);
            nextCheckpoint = allCheckpoints.find((checkpoint) => checkpoint.isRewound);
            lineageCheckpoints = activeCheckpoints;
            if (upToCheckpoint === undefined) {
                emptyBecauseRewoundBeforeTurnZero = true;
            }
        }

        const seed = (await this.#db.getInitialContext(ctx, agentId)) ?? [];
        const historyRecords = emptyBecauseRewoundBeforeTurnZero
            ? []
            : await this.#readAllHistoryRecords(ctx, agentId);
        const slicedRecords = emptyBecauseRewoundBeforeTurnZero
            ? []
            : lineageCheckpoints.length === 0
              ? historyRecords
              : sliceHistoryRecordsForLineage(historyRecords, lineageCheckpoints, nextCheckpoint);
        const messages = sanitizeSessionMessagesForContext([
            ...seed,
            ...historyRecordsToSessionMessages(slicedRecords),
        ]);

        const cwd = computeCwdFromConfig(parentConfig);
        const live = this.#config.liveForeignSession(agentId);
        const forkAnchor = upToCheckpoint ?? activeCheckpoints.at(-1);
        const liveLatest = live?.session.ports?.checkpoints?.latestCheckpoint();
        const parentNativeSessionId = forkAnchor?.nativeSessionId ?? liveLatest?.nativeSessionId;

        const nativeForkCompatible =
            !emptyBecauseRewoundBeforeTurnZero &&
            live?.session.ports?.fork !== undefined &&
            (forkAnchor === undefined ||
                (forkAnchor.harnessId === live.harnessId &&
                    forkAnchor.nativeSessionId !== undefined &&
                    (liveLatest === undefined ||
                        liveLatest.nativeSessionId === forkAnchor.nativeSessionId)));

        let nativeFork: HarnessForkResult | undefined;
        if (nativeForkCompatible && live?.session.ports?.fork !== undefined) {
            try {
                const nativeUpToMessageId =
                    upToCheckpoint?.nativeTurnEndId ?? upToCheckpoint?.nativeUserMessageId;
                nativeFork = await live.session.ports.fork.fork(ctx, {
                    ...(upToCheckpoint === undefined
                        ? {}
                        : { upToCheckpointId: upToCheckpoint.checkpointId }),
                    ...(nativeUpToMessageId === undefined ? {} : { nativeUpToMessageId }),
                    ...(upToCheckpoint?.nativeTurnEndId === undefined
                        ? {}
                        : { nativeLastTurnId: upToCheckpoint.nativeTurnEndId }),
                    ...(request.title === undefined ? {} : { title: request.title }),
                    ...(cwd === undefined ? {} : { cwd }),
                });
            } catch (error: unknown) {
                if (ctx.lifetime?.aborted) throw error;
                ctx.log.warn(
                    "Native harness fork failed; falling back to replay-only fork.",
                    { agentId, harnessId: live.harnessId },
                    error,
                );
                nativeFork = undefined;
            }
        }

        const forkedConfig = buildForkedAgentConfig(
            parentConfig,
            agentId,
            upToCheckpoint?.checkpointId,
            request.title,
        );
        const parentOfSource = await agents.parentOf(ctx, agentId);
        const nativeLedger =
            nativeFork !== undefined && live !== undefined
                ? (() => {
                      const stateDirectory = foreignStateDirectory(
                          this.#config.configuration.paths.agentHome,
                          live.harnessId,
                          live.providerId,
                      );
                      return {
                          stateDirectory,
                          cwd: cwd ?? join(stateDirectory, "detached"),
                          nativeSessionId: nativeFork.nativeSessionId,
                          ...(parentNativeSessionId === undefined ? {} : { parentNativeSessionId }),
                      };
                  })()
                : undefined;

        return {
            sourceAgentId: agentId,
            parentOfSource,
            forkedConfig,
            messages,
            ...(upToCheckpoint === undefined
                ? {}
                : { upToCheckpointId: upToCheckpoint.checkpointId }),
            ...(nativeFork === undefined ? {} : { nativeSessionId: nativeFork.nativeSessionId }),
            inheritsFileHistory: nativeFork?.inheritsFileHistory ?? false,
            ...(nativeLedger === undefined ? {} : { nativeLedger }),
        };
    }

    async #clearForeignLedgers(
        ctx: Context,
        agentId: string,
        live: LiveForeignSession | undefined,
        checkpoints: readonly HarnessTurnCheckpointRecord[],
        agentConfig: AgentConfig | undefined,
    ): Promise<void> {
        const directories = await this.#collectForeignLedgerDirectories(
            live,
            checkpoints,
            agentConfig,
        );
        for (const stateDirectory of directories) {
            try {
                await new ForeignSessionLedger(stateDirectory, agentId).clear(ctx);
            } catch {
                // Best-effort ledger invalidation; next turn still validates fingerprint.
            }
        }
    }

    async #collectForeignLedgerDirectories(
        live: LiveForeignSession | undefined,
        checkpoints: readonly HarnessTurnCheckpointRecord[],
        agentConfig: AgentConfig | undefined,
    ): Promise<readonly string[]> {
        const agentHome = this.#config.configuration.paths.agentHome;
        const directories = new Set<string>();
        const addRoute = (harnessId: string, providerId: string): void => {
            if (harnessId.length === 0 || harnessId === "happy" || providerId.length === 0) return;
            directories.add(foreignStateDirectory(agentHome, harnessId, providerId));
        };

        if (live !== undefined) {
            addRoute(live.harnessId, live.providerId);
        }

        const foreignHarnessIds = new Set<string>();
        for (const checkpoint of checkpoints) {
            if (checkpoint.harnessId !== undefined && checkpoint.harnessId !== "happy") {
                foreignHarnessIds.add(checkpoint.harnessId);
            }
        }
        const importedHarnessId = importedHarnessIdFromConfig(agentConfig);
        if (importedHarnessId !== undefined && importedHarnessId !== "happy") {
            foreignHarnessIds.add(importedHarnessId);
        }
        for (const harnessId of Object.keys(this.#config.configuration.values.harnesses)) {
            if (harnessId !== "happy") foreignHarnessIds.add(harnessId);
        }

        const providerIds = new Set<string>(
            Object.keys(this.#config.configuration.values.providers),
        );
        if (live !== undefined) providerIds.add(live.providerId);

        for (const harnessId of foreignHarnessIds) {
            addRoute(harnessId, harnessId);
            for (const providerId of providerIds) {
                addRoute(harnessId, providerId);
            }
        }

        const foreignAgentsRoot = join(agentHome, "foreign-agents");
        try {
            const harnessEntries = await readdir(foreignAgentsRoot, { withFileTypes: true });
            for (const harnessEntry of harnessEntries) {
                if (!harnessEntry.isDirectory()) continue;
                const harnessDir = join(foreignAgentsRoot, harnessEntry.name);
                directories.add(harnessDir);
                try {
                    const subEntries = await readdir(harnessDir, { withFileTypes: true });
                    for (const subEntry of subEntries) {
                        if (!subEntry.isDirectory() || subEntry.name === "sessions") continue;
                        directories.add(join(harnessDir, subEntry.name));
                    }
                } catch {
                    // Ignore unreadable or concurrently removed subdirectory.
                }
            }
        } catch {
            // `<agentHome>/foreign-agents` does not exist yet — nothing on disk to clear.
        }

        return [...directories];
    }

    async #latestHistoryPosition(ctx: Context, agentId: string): Promise<number | undefined> {
        try {
            const page = await this.#history.read(ctx, agentId, { from: "end", limit: 1 });
            return page.messages.at(-1)?.position;
        } catch (error: unknown) {
            if (ctx.lifetime?.aborted) throw error;
            return undefined;
        }
    }

    async #resolveLegacyCheckpointHistoryEndPosition(
        ctx: Context,
        agentId: string,
        checkpoints: readonly HarnessTurnCheckpointRecord[],
    ): Promise<number | undefined> {
        const knownRecordIds = new Set<string>();
        const knownRunIds = new Set<string>();
        for (const checkpoint of checkpoints) {
            if (checkpoint.assistantMessageId !== undefined) {
                knownRecordIds.add(checkpoint.assistantMessageId);
            }
            if (checkpoint.userMessageId !== undefined) {
                knownRecordIds.add(checkpoint.userMessageId);
            }
            if (checkpoint.runId !== undefined) {
                knownRunIds.add(checkpoint.runId);
            }
        }
        if (knownRecordIds.size === 0 && knownRunIds.size === 0) return undefined;
        try {
            const page = await this.#history.read(ctx, agentId, {
                from: "end",
                limit: HISTORY_TAIL_SAMPLE_LIMIT,
            });
            let maxPosition: number | undefined;
            for (const record of page.messages) {
                if (
                    knownRecordIds.has(record.message.recordId) ||
                    (record.message.runId !== undefined && knownRunIds.has(record.message.runId))
                ) {
                    if (maxPosition === undefined || record.position > maxPosition) {
                        maxPosition = record.position;
                    }
                }
            }
            return maxPosition;
        } catch (error: unknown) {
            if (ctx.lifetime?.aborted) throw error;
            return undefined;
        }
    }

    async #persistFileRedoRecovery(
        ctx: Context,
        agentId: string,
        activeTurnIndex: number,
        activeCheckpointId: string | undefined,
        redoTargetCheckpointId: string | undefined,
        preRewindSnapshotTreeSha: string,
        workspaceId: string | undefined,
        historyHighWaterPosition: number | undefined,
    ): Promise<void> {
        await ctx.inTx(async (txCtx) => {
            await this.#db.upsertBranchState(txCtx, {
                agentId,
                activeTurnIndex,
                ...(activeCheckpointId === undefined ? {} : { activeCheckpointId }),
                ...(redoTargetCheckpointId === undefined ? {} : { redoTargetCheckpointId }),
                preRewindSnapshotTreeSha,
                ...(workspaceId === undefined ? {} : { workspaceId }),
                ...(historyHighWaterPosition === undefined ? {} : { historyHighWaterPosition }),
                updatedAt: Date.now(),
            });
            afterCommit(txCtx, () => {
                this.#notifyCheckpointsUpdated(agentId, "rewind");
            });
        });
    }

    async #tryRestoreSnapshot(
        ctx: Context,
        workspaceId: string,
        cwd: string,
        treeSha: string,
    ): Promise<
        | {
              readonly ok: true;
              readonly result: Awaited<ReturnType<WorkspaceCheckpointStore["restore"]>>;
          }
        | { readonly ok: false; readonly error: string }
    > {
        try {
            const result = await this.#snapshots.restore(workspaceId, cwd, treeSha, {
                signal: ctx.lifetime,
            });
            return { ok: true, result };
        } catch (error: unknown) {
            if (ctx.lifetime?.aborted) throw error;
            return {
                ok: false,
                error: sanitizeErrorMessage(error instanceof Error ? error.message : String(error)),
            };
        }
    }

    #attachLiveSession(live: LiveForeignSession): void {
        const previousUnsubscribe = this.#sessionCommandUnsubscribes.get(live.agentId);
        if (previousUnsubscribe !== undefined) {
            try {
                previousUnsubscribe();
            } catch {
                // Ignore listener teardown errors from a replaced session.
            }
            this.#sessionCommandUnsubscribes.delete(live.agentId);
        }

        const commandsPort = live.session.ports?.commands;
        if (commandsPort === undefined) {
            const hadCommands = (this.#latestCommands.get(live.agentId)?.length ?? 0) > 0;
            this.#latestCommands.delete(live.agentId);
            if (hadCommands) {
                this.#notifyCommandsUpdated(live.agentId);
            }
            return;
        }

        this.#updateCachedCommands(live.agentId, commandsPort.list());

        const unsubscribe = commandsPort.subscribe((commands) => {
            if (this.#closed) return;
            // Guard against stale notifications from an already-replaced session.
            if (this.#config.liveForeignSession(live.agentId)?.session !== live.session) return;
            this.#updateCachedCommands(live.agentId, commands);
        });
        this.#sessionCommandUnsubscribes.set(live.agentId, unsubscribe);
    }

    #detachLiveSession(agentId: string): void {
        const unsubscribe = this.#sessionCommandUnsubscribes.get(agentId);
        if (unsubscribe !== undefined) {
            try {
                unsubscribe();
            } catch {
                // Ignore listener teardown errors.
            }
            this.#sessionCommandUnsubscribes.delete(agentId);
        }
        const hadCommands = (this.#latestCommands.get(agentId)?.length ?? 0) > 0;
        this.#latestCommands.delete(agentId);
        if (hadCommands) {
            this.#notifyCommandsUpdated(agentId);
        }
    }

    #updateCachedCommands(agentId: string, commands: readonly HarnessSlashCommand[]): void {
        const previous = this.#latestCommands.get(agentId);
        const cloned = structuredClone(commands) as readonly HarnessSlashCommand[];
        if (previous === undefined && cloned.length === 0) {
            setBoundedMapEntry(this.#latestCommands, agentId, cloned);
            return;
        }
        if (previous !== undefined && commandsEqual(previous, cloned)) {
            return;
        }
        setBoundedMapEntry(this.#latestCommands, agentId, cloned);
        this.#notifyCommandsUpdated(agentId);
    }

    #notifyCommandsUpdated(agentId: string): void {
        if (this.#closed) return;
        for (const listener of Array.from(this.#commandsUpdatedListeners)) {
            try {
                listener(agentId);
            } catch {
                // Bookkeeping listeners must never break live harness callbacks.
            }
        }
    }

    #notifyCheckpointsUpdated(agentId: string, source: HarnessCheckpointsUpdateSource): void {
        if (this.#closed) return;
        for (const listener of Array.from(this.#checkpointsUpdatedListeners)) {
            try {
                listener(agentId, source);
            } catch {
                // Checkpoint listeners must never break committed turns or rewind/redo.
            }
        }
    }

    #notifyPlanUpdated(agentId: string, plan: HarnessPlanUpdate): void {
        if (this.#closed) return;
        for (const listener of Array.from(this.#planUpdatedListeners)) {
            try {
                listener(agentId, structuredClone(plan));
            } catch {
                // Plan listeners must never break live harness callbacks.
            }
        }
    }

    #notifyDiffUpdated(agentId: string, diff: HarnessTurnDiffUpdate): void {
        if (this.#closed) return;
        for (const listener of Array.from(this.#diffUpdatedListeners)) {
            try {
                listener(agentId, structuredClone(diff));
            } catch {
                // Diff listeners must never break live harness callbacks.
            }
        }
    }

    #clearAgentMemory(agentId: string): void {
        this.#latestPlans.delete(agentId);
        this.#latestDiffs.delete(agentId);
        this.#latestCommands.delete(agentId);
        this.#pendingTurnState.delete(agentId);
        const unsubscribe = this.#sessionCommandUnsubscribes.get(agentId);
        if (unsubscribe !== undefined) {
            try {
                unsubscribe();
            } catch {
                // Ignore listener teardown errors.
            }
            this.#sessionCommandUnsubscribes.delete(agentId);
        }
    }

    #unsubscribeConfigListeners(): void {
        const existing = this.#configUnsubscribes;
        this.#configUnsubscribes = [];
        for (const unsubscribe of existing) {
            try {
                unsubscribe();
            } catch {
                // Closing must never throw from a listener teardown.
            }
        }
    }

    #requireAgents(): AgentSystemRef {
        if (this.#agents === undefined) {
            throw new Error("The harnesses module has not started.");
        }
        return this.#agents;
    }

    #activeLiveForTurn(
        agentId: string,
        providerId: string,
        modelId: string | undefined,
    ): LiveForeignSession | undefined {
        const live = this.#config.liveForeignSession(agentId);
        if (live === undefined) return undefined;
        if (live.providerId !== providerId) return undefined;
        const configuredHarnessId = this.#config.harnessOf(providerId, modelId);
        if (configuredHarnessId === live.harnessId) return live;
        if (
            configuredHarnessId === "happy" &&
            this.#config.configuration.values.providers[providerId] === undefined
        ) {
            return live;
        }
        return undefined;
    }

    async #isAgentBusy(ctx: Context, agentId: string): Promise<boolean> {
        if (this.#events.activeRunId(agentId) !== undefined) return true;
        try {
            return (await this.#events.activeRunIdInTransaction(ctx, agentId)) !== undefined;
        } catch {
            return false;
        }
    }

    async #resolveRunIdInTx(ctx: Context, agentId: string): Promise<string | undefined> {
        try {
            const active = await this.#events.activeRunIdInTransaction(ctx, agentId);
            if (active !== undefined) return active;
        } catch {
            // Events table may be absent in minimal isolated harnesses.
        }
        return this.#events.activeRunId(agentId);
    }

    async #latestTurnHistoryMessageIds(
        ctx: Context,
        agentId: string,
        runId: string | undefined,
        parentCheckpoint: HarnessTurnCheckpointRecord | undefined,
        minPosition?: number,
    ): Promise<{
        readonly userMessageId?: string;
        readonly assistantMessageId?: string;
    }> {
        try {
            const page = await this.#history.read(ctx, agentId, {
                from: "end",
                limit: HISTORY_TAIL_SAMPLE_LIMIT,
            });
            const afterMin =
                minPosition === undefined
                    ? page.messages
                    : page.messages.filter((record) => record.position >= minPosition);
            const scopedRecords =
                runId === undefined
                    ? afterMin
                    : afterMin.filter((record) => record.message.runId === runId);

            let userRecord: HistoryRecord | undefined;
            let agentInputRecord: HistoryRecord | undefined;
            let assistantRecord: HistoryRecord | undefined;

            for (let index = scopedRecords.length - 1; index >= 0; index -= 1) {
                const record = scopedRecords[index]!;
                const role = record.message.role;
                if (assistantRecord === undefined && role === "assistant") {
                    assistantRecord = record;
                } else if (userRecord === undefined && role === "user") {
                    userRecord = record;
                } else if (agentInputRecord === undefined && role === "agent") {
                    agentInputRecord = record;
                }
                if (userRecord !== undefined && assistantRecord !== undefined) break;
            }

            const candidateInput = userRecord ?? agentInputRecord;
            const effectiveInput =
                candidateInput !== undefined &&
                candidateInput.message.recordId !== parentCheckpoint?.userMessageId
                    ? candidateInput
                    : undefined;
            const effectiveAssistant =
                assistantRecord !== undefined &&
                assistantRecord.message.recordId !== parentCheckpoint?.assistantMessageId &&
                (effectiveInput === undefined || assistantRecord.position > effectiveInput.position)
                    ? assistantRecord
                    : undefined;

            return {
                ...(effectiveInput === undefined
                    ? {}
                    : { userMessageId: effectiveInput.message.recordId }),
                ...(effectiveAssistant === undefined
                    ? {}
                    : { assistantMessageId: effectiveAssistant.message.recordId }),
            };
        } catch (error: unknown) {
            if (ctx.lifetime?.aborted) throw error;
            return {};
        }
    }

    async #readAllHistoryRecords(ctx: Context, agentId: string): Promise<readonly HistoryRecord[]> {
        ctx.lifetime?.throwIfAborted();
        const records: HistoryRecord[] = [];
        let page = await this.#history.read(ctx, agentId, {
            from: "start",
            limit: MAX_HISTORY_PAGE_SIZE,
        });
        records.push(...page.messages);
        for (
            let pageCount = 1;
            page.nextCursor !== undefined && pageCount < MAX_FORK_HISTORY_PAGES;
            pageCount += 1
        ) {
            ctx.lifetime?.throwIfAborted();
            page = await this.#history.read(ctx, agentId, {
                cursor: page.nextCursor,
                limit: MAX_HISTORY_PAGE_SIZE,
            });
            if (page.messages.length === 0) break;
            records.push(...page.messages);
        }
        return records;
    }

    async #agentCwd(ctx: Context, agentId: string): Promise<string | undefined> {
        if (this.#agents === undefined) return undefined;
        const config = await this.#agents.config(ctx, agentId);
        return computeCwdFromConfig(config);
    }

    async #resolveWorkspaceSnapshotId(ctx: Context, agentId: string, cwd: string): Promise<string> {
        if (this.#config.configuration.values.features.workspaces) {
            try {
                const workspaceId = await this.#workspaces.workspaceForAgent(ctx, agentId);
                if (workspaceId !== undefined && isWorkspaceSnapshotId(workspaceId)) {
                    return workspaceId;
                }
            } catch {
                // Fall back to deterministic cwd-derived snapshot ID when workspace lookup is unavailable.
            }
        }
        const digest = createHash("sha256").update(resolve(cwd)).digest("hex").slice(0, 24);
        return `cwd-${digest}`;
    }

    #resolveHarnessType(live: LiveForeignSession | undefined, harnessId: string): HarnessType {
        if (live !== undefined && Value.Check(harnessTypeSchema, live.harnessType)) {
            return live.harnessType;
        }
        if (harnessId === "happy") return "happy";
        const configured = this.#config.configuration.values.harnesses[harnessId]?.type;
        return Value.Check(harnessTypeSchema, configured) ? configured : "happy";
    }
}

function captureNativeCheckpointSnapshot(
    live: LiveForeignSession | undefined,
): NativeCheckpointSnapshot {
    const port = live?.session.ports?.checkpoints;
    if (port === undefined) return { count: 0, latestKey: null };
    const list = port.checkpoints();
    const latest = port.latestCheckpoint();
    return {
        count: list.length,
        latestKey: latest === undefined ? null : serializeNativeCheckpointKey(latest),
    };
}

function serializeNativeCheckpointKey(info: HarnessTurnCheckpointInfo): string {
    return JSON.stringify([
        info.nativeSessionId,
        info.nativeUserMessageId ?? null,
        info.nativeTurnEndId ?? null,
        info.consumed,
        info.fingerprint,
        info.forkedFromSessionId ?? null,
    ]);
}

/**
 * Native file rewind is anchored on `firstDropped` (`activeCheckpoints[firstDroppedIndex]`) and
 * requires continuous non-forked execution on `live`'s harness session across `firstDropped..tip`.
 */
function isNativeFileRewindEligible(
    live: LiveForeignSession | undefined,
    activeCheckpoints: readonly HarnessTurnCheckpointRecord[],
    firstDroppedIndex: number,
): boolean {
    if (live === undefined) return false;
    if (live.session.ports?.rewind?.supports.files !== true) return false;
    const firstDropped = activeCheckpoints[firstDroppedIndex];
    if (firstDropped === undefined) return false;
    if (
        firstDropped.harnessId === undefined ||
        firstDropped.harnessId !== live.harnessId ||
        firstDropped.nativeSessionId === undefined ||
        firstDropped.nativeUserMessageId === undefined ||
        firstDropped.forkedFromSessionId !== undefined
    ) {
        return false;
    }
    const liveLatest = live.session.ports?.checkpoints?.latestCheckpoint();
    if (
        liveLatest !== undefined &&
        (liveLatest.nativeSessionId !== firstDropped.nativeSessionId ||
            liveLatest.forkedFromSessionId !== undefined)
    ) {
        return false;
    }
    for (let index = firstDroppedIndex; index < activeCheckpoints.length; index += 1) {
        const checkpoint = activeCheckpoints[index]!;
        if (
            checkpoint.harnessId !== firstDropped.harnessId ||
            checkpoint.nativeSessionId !== firstDropped.nativeSessionId ||
            checkpoint.forkedFromSessionId !== undefined
        ) {
            return false;
        }
    }
    return true;
}

/**
 * Native conversation rewind requires `live` to support conversation rewind and every active
 * checkpoint from the kept anchor (`targetIndex`, or `0` when `targetIndex === -1`) through tip
 * to belong to `live`'s continuous harness session.
 */
function isNativeConversationRewindEligible(
    live: LiveForeignSession | undefined,
    activeCheckpoints: readonly HarnessTurnCheckpointRecord[],
    targetIndex: number,
): boolean {
    if (live === undefined) return false;
    if (live.session.ports?.rewind?.supports.conversation !== true) return false;
    const startIndex = targetIndex === -1 ? 0 : targetIndex;
    const anchor = activeCheckpoints[startIndex];
    if (anchor === undefined) return false;
    if (
        anchor.harnessId === undefined ||
        anchor.harnessId !== live.harnessId ||
        anchor.nativeSessionId === undefined
    ) {
        return false;
    }
    const liveLatest = live.session.ports?.checkpoints?.latestCheckpoint();
    if (liveLatest !== undefined && liveLatest.nativeSessionId !== anchor.nativeSessionId) {
        return false;
    }
    for (let index = startIndex; index < activeCheckpoints.length; index += 1) {
        const checkpoint = activeCheckpoints[index]!;
        if (
            checkpoint.harnessId !== anchor.harnessId ||
            checkpoint.nativeSessionId !== anchor.nativeSessionId
        ) {
            return false;
        }
    }
    return true;
}

function buildNativeFileRewindRequest(
    firstDropped: HarnessTurnCheckpointRecord,
): Omit<HarnessRewindRequest, "scope" | "dryRun"> {
    return {
        checkpointId: firstDropped.checkpointId,
        ...(firstDropped.nativeUserMessageId === undefined
            ? {}
            : { nativeUserMessageId: firstDropped.nativeUserMessageId }),
        ...(firstDropped.nativeTurnEndId === undefined
            ? {}
            : { nativeTurnEndId: firstDropped.nativeTurnEndId }),
    };
}

function buildNativeConversationRewindRequest(
    target: HarnessTurnCheckpointRecord | undefined,
    firstDropped: HarnessTurnCheckpointRecord,
): Omit<HarnessRewindRequest, "scope" | "dryRun"> {
    if (target === undefined) {
        return {
            ...(firstDropped.nativeUserMessageId === undefined
                ? {}
                : { firstDroppedUserMessageId: firstDropped.nativeUserMessageId }),
            ...(firstDropped.nativeTurnEndId === undefined
                ? {}
                : { firstDroppedTurnId: firstDropped.nativeTurnEndId }),
        };
    }
    const sameSessionDropped =
        target.nativeSessionId !== undefined &&
        firstDropped.nativeSessionId === target.nativeSessionId
            ? firstDropped
            : undefined;
    return {
        checkpointId: target.checkpointId,
        ...(target.nativeUserMessageId === undefined
            ? {}
            : { nativeUserMessageId: target.nativeUserMessageId }),
        ...(target.nativeTurnEndId === undefined
            ? {}
            : { nativeTurnEndId: target.nativeTurnEndId }),
        ...(sameSessionDropped?.nativeUserMessageId === undefined
            ? {}
            : { firstDroppedUserMessageId: sameSessionDropped.nativeUserMessageId }),
        ...(sameSessionDropped?.nativeTurnEndId === undefined
            ? {}
            : { firstDroppedTurnId: sameSessionDropped.nativeTurnEndId }),
    };
}

function findCheckpointIndex(
    checkpoints: readonly HarnessTurnCheckpointRecord[],
    checkpointId: string | undefined,
    turnIndex: number | undefined,
): number {
    if (checkpointId !== undefined) {
        const index = checkpoints.findIndex((cp) => cp.checkpointId === checkpointId);
        if (index === -1) return -1;
        if (turnIndex !== undefined && checkpoints[index]!.turnIndex !== turnIndex) return -1;
        return index;
    }
    if (turnIndex !== undefined) {
        return checkpoints.findIndex((cp) => cp.turnIndex === turnIndex);
    }
    return -1;
}

function hasForeignHarnessCheckpoint(
    live: LiveForeignSession | undefined,
    activeCheckpoints: readonly HarnessTurnCheckpointRecord[],
    firstDroppedIndex: number,
    target: HarnessTurnCheckpointRecord | undefined,
    importedHarnessId: string | undefined,
): boolean {
    if (live !== undefined) return true;
    const isForeignCheckpoint = (checkpoint: HarnessTurnCheckpointRecord | undefined): boolean =>
        checkpoint !== undefined &&
        ((checkpoint.harnessType !== undefined && checkpoint.harnessType !== "happy") ||
            (checkpoint.harnessId !== undefined && checkpoint.harnessId !== "happy") ||
            checkpoint.nativeSessionId !== undefined);
    if (isForeignCheckpoint(target)) return true;
    if (isForeignCheckpoint(activeCheckpoints.at(-1))) return true;
    for (let index = firstDroppedIndex; index < activeCheckpoints.length; index += 1) {
        if (isForeignCheckpoint(activeCheckpoints[index])) return true;
    }
    return importedHarnessId !== undefined && importedHarnessId !== "happy";
}

function importedHarnessIdFromConfig(config: AgentConfig | undefined): string | undefined {
    const metadata = config?.metadata;
    return Value.Check(importedHarnessMetadataSchema, metadata)
        ? metadata.importedHarnessId
        : undefined;
}

function sliceHistoryRecordsForLineage(
    records: readonly HistoryRecord[],
    lineageCheckpoints: readonly HarnessTurnCheckpointRecord[],
    nextCheckpoint: HarnessTurnCheckpointRecord | undefined,
): readonly HistoryRecord[] {
    const upToCheckpoint = lineageCheckpoints.at(-1);
    if (upToCheckpoint === undefined) return [];
    const hasExplicitInterval = lineageCheckpoints.some(
        (checkpoint) =>
            checkpoint.historyEmpty === true ||
            (checkpoint.historyStartPosition !== undefined &&
                checkpoint.historyEndPosition !== undefined &&
                checkpoint.historyStartPosition <= checkpoint.historyEndPosition),
    );
    if (hasExplicitInterval) {
        const intervals: Array<{ readonly start: number; readonly end: number }> = [];
        let allResolved = true;
        for (const checkpoint of lineageCheckpoints) {
            if (checkpoint.historyEmpty === true) {
                continue;
            }
            if (
                checkpoint.historyStartPosition !== undefined &&
                checkpoint.historyEndPosition !== undefined &&
                checkpoint.historyStartPosition <= checkpoint.historyEndPosition
            ) {
                intervals.push({
                    start: checkpoint.historyStartPosition,
                    end: checkpoint.historyEndPosition,
                });
                continue;
            }
            if (
                checkpoint.userMessageId === undefined &&
                checkpoint.assistantMessageId === undefined
            ) {
                // Zero-record checkpoint (e.g., aborted turn with no appended history messages).
                continue;
            }
            // Legacy 001 checkpoint mixed into a lineage with interval-tracked checkpoints:
            // resolve its span from its recorded message/run IDs.
            let minPos: number | undefined;
            let maxPos: number | undefined;
            for (const record of records) {
                const matches =
                    (checkpoint.userMessageId !== undefined &&
                        record.message.recordId === checkpoint.userMessageId) ||
                    (checkpoint.assistantMessageId !== undefined &&
                        record.message.recordId === checkpoint.assistantMessageId) ||
                    (checkpoint.runId !== undefined && record.message.runId === checkpoint.runId);
                if (!matches) continue;
                if (minPos === undefined || record.position < minPos) minPos = record.position;
                if (maxPos === undefined || record.position > maxPos) maxPos = record.position;
            }
            if (minPos !== undefined && maxPos !== undefined) {
                intervals.push({ start: minPos, end: maxPos });
            } else {
                allResolved = false;
                break;
            }
        }
        if (allResolved) {
            return intervals.length === 0
                ? []
                : records.filter((record) =>
                      intervals.some(
                          (interval) =>
                              record.position >= interval.start && record.position <= interval.end,
                      ),
                  );
        }
    }
    return sliceHistoryRecordsToCheckpoint(records, upToCheckpoint, nextCheckpoint);
}

function sliceHistoryRecordsToCheckpoint(
    records: readonly HistoryRecord[],
    upToCheckpoint: HarnessTurnCheckpointRecord,
    nextCheckpoint: HarnessTurnCheckpointRecord | undefined,
): readonly HistoryRecord[] {
    if (upToCheckpoint.assistantMessageId !== undefined) {
        const index = records.findIndex(
            (record) => record.message.recordId === upToCheckpoint.assistantMessageId,
        );
        if (index !== -1) return records.slice(0, index + 1);
    }
    if (upToCheckpoint.runId !== undefined) {
        let lastRunIndex = -1;
        for (let index = 0; index < records.length; index += 1) {
            if (records[index]!.message.runId === upToCheckpoint.runId) {
                lastRunIndex = index;
            }
        }
        if (lastRunIndex !== -1) return records.slice(0, lastRunIndex + 1);
    }
    if (upToCheckpoint.userMessageId !== undefined) {
        const index = records.findIndex(
            (record) => record.message.recordId === upToCheckpoint.userMessageId,
        );
        if (index !== -1) return records.slice(0, index + 1);
    }
    if (nextCheckpoint?.userMessageId !== undefined) {
        const nextIndex = records.findIndex(
            (record) => record.message.recordId === nextCheckpoint.userMessageId,
        );
        if (nextIndex !== -1) return records.slice(0, nextIndex);
    }
    return records.filter(
        (record) =>
            record.message.at === undefined || record.message.at <= upToCheckpoint.createdAt,
    );
}

function historyRecordsToSessionMessages(records: readonly HistoryRecord[]): SessionMessage[] {
    const messages: SessionMessage[] = [];
    const seenClientCallIds = new Set<string>();
    for (const record of records) {
        messages.push(...historyMessageToSessionMessages(record.message, seenClientCallIds));
    }
    return sanitizeSessionMessagesForContext(messages);
}

function historyMessageToSessionMessages(
    message: HistoryMessage,
    seenClientCallIds: Set<string>,
): readonly SessionMessage[] {
    if (message.role === "user") {
        const content = extractOutputBlocks(message);
        return content.length === 0 ? [] : [{ role: "user", content }];
    }
    if (message.role === "system") {
        const content = extractOutputBlocks(message);
        return content.length === 0 ? [] : [{ role: "system", content }];
    }
    if (message.role === "agent") {
        const content = extractOutputBlocks(message);
        if (content.length === 0) return [];
        if (message.senderAgentId !== undefined && message.senderAgentId.length > 0) {
            return [
                {
                    role: "agent",
                    author: {
                        id: message.senderAgentId,
                        description: message.senderAgentExplanation ?? "Collaborating agent",
                    },
                    content,
                },
            ];
        }
        return [{ role: "user", content }];
    }
    if (message.role === "assistant") {
        const toolResultsByCallId = new Map<
            string,
            Extract<HistoryMessage["blocks"][number], { type: "tool_result" }>
        >();
        for (const block of message.blocks) {
            if (block.type === "tool_result" && !toolResultsByCallId.has(block.callId)) {
                toolResultsByCallId.set(block.callId, block);
            }
        }

        const emitted: SessionMessage[] = [];
        let pendingAssistantBlocks: SessionAssistantBlock[] = [];
        const pendingCallIds = new Set<string>();
        const emittedResultIds = new Set<string>();

        const flushAssistant = (): void => {
            if (pendingAssistantBlocks.length === 0) return;
            emitted.push({ role: "assistant", content: pendingAssistantBlocks });
            pendingAssistantBlocks = [];
        };

        const drainPendingResults = (): void => {
            if (pendingCallIds.size === 0) return;
            flushAssistant();
            for (const callId of pendingCallIds) {
                const result = toolResultsByCallId.get(callId);
                if (result === undefined || emittedResultIds.has(callId)) continue;
                emitted.push({
                    role: "tool",
                    callId,
                    content: [{ type: "text", text: result.output ?? result.display ?? "" }],
                    ...(result.isError === true ? { isError: true } : {}),
                });
                emittedResultIds.add(callId);
            }
            pendingCallIds.clear();
        };

        for (const block of message.blocks) {
            if (block.type === "text") {
                if (pendingCallIds.size > 0) drainPendingResults();
                pendingAssistantBlocks.push({ type: "text", text: block.text });
            } else if (block.type === "thinking" && block.redacted !== true) {
                if (pendingCallIds.size > 0) drainPendingResults();
                pendingAssistantBlocks.push({ type: "reasoning", text: block.thinking });
            } else if (
                block.type === "tool_call" &&
                block.requested !== true &&
                block.callId.length > 0 &&
                block.name.length > 0 &&
                toolResultsByCallId.has(block.callId) &&
                !seenClientCallIds.has(block.callId)
            ) {
                seenClientCallIds.add(block.callId);
                pendingAssistantBlocks.push({
                    type: "tool_call",
                    callId: block.callId,
                    name: block.name,
                    arguments: serializeToolArguments(block.arguments),
                });
                pendingCallIds.add(block.callId);
            } else if (
                block.type === "tool_result" &&
                pendingCallIds.has(block.callId) &&
                !emittedResultIds.has(block.callId)
            ) {
                flushAssistant();
                emitted.push({
                    role: "tool",
                    callId: block.callId,
                    content: [{ type: "text", text: block.output ?? block.display ?? "" }],
                    ...(block.isError === true ? { isError: true } : {}),
                });
                emittedResultIds.add(block.callId);
                pendingCallIds.delete(block.callId);
            }
        }

        drainPendingResults();
        flushAssistant();
        return emitted;
    }
    return [];
}

/**
 * Sanitize a `SessionMessage[]` transcript so it strictly satisfies `AgentBase.replaceContext()`
 * validation rules: `user`/`system` carry only `text` and `image` blocks, every non-server client
 * `tool_call` is unique and paired with a subsequent `{ role: "tool", callId }` result, orphan or
 * duplicate tool results are removed, and `server: true` tool calls with inline `tool_result`
 * blocks remain intact.
 */
export function sanitizeSessionMessagesForContext(
    messages: readonly SessionMessage[],
): SessionMessage[] {
    // Pass 1: find every unique non-server client tool_call that has a matching later tool result.
    const seenClientCalls = new Set<string>();
    const pendingClientCalls = new Set<string>();
    const answeredClientCalls = new Set<string>();
    for (const message of messages) {
        if (message.role === "assistant") {
            for (const block of message.content) {
                if (block.type !== "tool_call" || block.server === true) continue;
                if (
                    block.callId.length === 0 ||
                    block.name.length === 0 ||
                    seenClientCalls.has(block.callId)
                ) {
                    continue;
                }
                seenClientCalls.add(block.callId);
                pendingClientCalls.add(block.callId);
            }
            continue;
        }
        if (message.role === "tool" && pendingClientCalls.has(message.callId)) {
            pendingClientCalls.delete(message.callId);
            answeredClientCalls.add(message.callId);
        }
    }

    // Pass 2: rebuild closed, schema-compliant messages with valid tool pairing.
    const sanitized: SessionMessage[] = [];
    const emittedClientCalls = new Set<string>();
    const emittedClientResults = new Set<string>();

    for (const message of messages) {
        if (message.role === "user" || message.role === "system") {
            const content = sanitizeOutputBlocks(message.content);
            if (content.length > 0) {
                sanitized.push({ role: message.role, content });
            }
            continue;
        }
        if (message.role === "agent") {
            if (message.author.id.length === 0) continue;
            const content: SessionAgentBlock[] = [];
            for (const block of message.content) {
                if (block.type === "text") {
                    content.push({ type: "text", text: block.text });
                } else if (block.type === "image") {
                    content.push({ type: "image", data: block.data, mimeType: block.mimeType });
                } else if (block.type === "reasoning") {
                    content.push({
                        type: "reasoning",
                        ...(block.text === undefined ? {} : { text: block.text }),
                        ...(block.reasoning === undefined ? {} : { reasoning: block.reasoning }),
                    });
                }
            }
            if (content.length > 0) {
                sanitized.push({
                    role: "agent",
                    author: {
                        id: message.author.id,
                        description: message.author.description,
                    },
                    content,
                });
            }
            continue;
        }
        if (message.role === "assistant") {
            const content: SessionAssistantBlock[] = [];
            for (const block of message.content) {
                if (block.type === "text") {
                    content.push({ type: "text", text: block.text });
                } else if (block.type === "reasoning") {
                    content.push({
                        type: "reasoning",
                        ...(block.text === undefined ? {} : { text: block.text }),
                        ...(block.reasoning === undefined ? {} : { reasoning: block.reasoning }),
                    });
                } else if (block.type === "tool_call") {
                    if (block.callId.length === 0 || block.name.length === 0) continue;
                    const vendor = sanitizeJsonVendor(block.vendor);
                    if (block.server === true) {
                        content.push({
                            type: "tool_call",
                            callId: block.callId,
                            name: block.name,
                            ...(block.namespace === undefined
                                ? {}
                                : { namespace: block.namespace }),
                            arguments: block.arguments,
                            ...(block.incomplete === undefined
                                ? {}
                                : { incomplete: block.incomplete }),
                            ...(vendor === undefined ? {} : { vendor }),
                            server: true,
                        });
                    } else if (
                        answeredClientCalls.has(block.callId) &&
                        !emittedClientCalls.has(block.callId)
                    ) {
                        emittedClientCalls.add(block.callId);
                        content.push({
                            type: "tool_call",
                            callId: block.callId,
                            name: block.name,
                            ...(block.namespace === undefined
                                ? {}
                                : { namespace: block.namespace }),
                            arguments: block.arguments,
                            ...(block.incomplete === undefined
                                ? {}
                                : { incomplete: block.incomplete }),
                            ...(vendor === undefined ? {} : { vendor }),
                        });
                    }
                } else if (block.type === "tool_result") {
                    if (block.callId.length === 0) continue;
                    const vendor = sanitizeJsonVendor(block.vendor);
                    content.push({
                        type: "tool_result",
                        callId: block.callId,
                        content: sanitizeOutputBlocks(block.content),
                        ...(block.isError === undefined ? {} : { isError: block.isError }),
                        ...(block.incomplete === undefined ? {} : { incomplete: block.incomplete }),
                        ...(vendor === undefined ? {} : { vendor }),
                    });
                }
            }
            if (content.length > 0) {
                sanitized.push({ role: "assistant", content });
            }
            continue;
        }
        if (message.role === "tool") {
            if (
                !emittedClientCalls.has(message.callId) ||
                emittedClientResults.has(message.callId)
            ) {
                continue;
            }
            emittedClientResults.add(message.callId);
            const vendor = sanitizeJsonVendor(message.vendor);
            sanitized.push({
                role: "tool",
                callId: message.callId,
                content: sanitizeOutputBlocks(message.content),
                ...(message.isError === undefined ? {} : { isError: message.isError }),
                ...(vendor === undefined ? {} : { vendor }),
            });
            continue;
        }
        if (message.role === "compaction") {
            const vendor = sanitizeJsonVendor(message.vendor);
            sanitized.push({
                role: "compaction",
                content: message.content,
                encryptedContent: message.encryptedContent,
                ...(vendor === undefined ? {} : { vendor }),
            });
        }
    }
    return sanitized;
}

function sanitizeOutputBlocks(blocks: readonly SessionInputBlock[]): SessionOutputBlock[] {
    const clean: SessionOutputBlock[] = [];
    for (const block of blocks) {
        if (block.type === "text") {
            clean.push({ type: "text", text: block.text });
        } else if (block.type === "image") {
            clean.push({ type: "image", data: block.data, mimeType: block.mimeType });
        }
    }
    return clean;
}

function sanitizeJsonVendor(value: unknown): unknown {
    if (value === undefined) return undefined;
    try {
        const serialized = JSON.stringify(value);
        return serialized === undefined ? undefined : (JSON.parse(serialized) as unknown);
    } catch {
        return undefined;
    }
}

function serializeToolArguments(args: unknown): string {
    try {
        return JSON.stringify(args ?? {}) ?? "{}";
    } catch {
        return "{}";
    }
}

function extractOutputBlocks(message: HistoryMessage): SessionOutputBlock[] {
    const blocks: SessionOutputBlock[] = [];
    for (const block of message.blocks) {
        if (block.type === "text") {
            blocks.push({ type: "text", text: block.text });
        } else if (block.type === "image" && block.data !== undefined) {
            blocks.push({ type: "image", data: block.data, mimeType: block.mediaType });
        }
    }
    return blocks;
}

const FORK_INHERITED_METADATA_KEYS = new Set<string>([
    "lastMode",
    "importedHarnessId",
    "importedModelId",
]);

function buildForkedAgentConfig(
    parentConfig: AgentConfig,
    sourceAgentId: string,
    upToCheckpointId: string | undefined,
    title: string | undefined,
): AgentConfig {
    const cloned = structuredClone(parentConfig);
    const now = Date.now();
    const inheritedMetadata: Record<string, unknown> = {};
    if (cloned.metadata !== undefined) {
        for (const key of FORK_INHERITED_METADATA_KEYS) {
            if (key in cloned.metadata && cloned.metadata[key] !== undefined) {
                inheritedMetadata[key] = cloned.metadata[key];
            }
        }
    }
    return {
        provenance: { createdAt: now },
        ...(cloned.environment === undefined ? {} : { environment: cloned.environment }),
        ...(cloned.modules === undefined ? {} : { modules: cloned.modules }),
        metadata: {
            ...inheritedMetadata,
            ...(title === undefined ? {} : { title }),
            updatedAt: now,
            version: 1,
            forkedFromAgentId: sourceAgentId,
            ...(upToCheckpointId === undefined ? {} : { forkedFromCheckpointId: upToCheckpointId }),
        },
    };
}

function sanitizeExternalSessionSummary(
    raw: ExternalSessionSummary,
    overrides?: {
        readonly fallbackId?: string;
        readonly cwdOverride?: string;
        readonly messageCountOverride?: number;
    },
): ExternalSessionSummary | undefined {
    const id =
        boundedString(
            typeof raw.id === "string" ? raw.id : undefined,
            MAX_HARNESS_NATIVE_ID_LENGTH,
        ) ?? overrides?.fallbackId;
    if (id === undefined || !Value.Check(harnessNativeIdSchema, id)) {
        return undefined;
    }
    const rawCwd = overrides?.cwdOverride !== undefined ? overrides.cwdOverride : raw.cwd;
    const cwd =
        typeof rawCwd === "string"
            ? rawCwd.replaceAll("\u0000", "").slice(0, MAX_HARNESS_PATH_LENGTH)
            : null;
    const title = typeof raw.title === "string" ? raw.title.slice(0, 4_096) : null;
    const updatedAt =
        typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt) ? raw.updatedAt : null;
    const createdAt =
        typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt) ? raw.createdAt : null;
    const rawMessageCount =
        overrides?.messageCountOverride !== undefined
            ? overrides.messageCountOverride
            : raw.messageCount;
    const messageCount = clampNonNegativeCount(
        typeof rawMessageCount === "number" ? rawMessageCount : undefined,
    );
    const summary: ExternalSessionSummary = {
        id,
        cwd,
        title,
        updatedAt,
        createdAt,
        ...(messageCount === undefined ? {} : { messageCount }),
    };
    return Value.Check(harnessExternalSessionSummarySchema, summary) ? summary : undefined;
}

function sanitizeExternalSessionCursor(cursor: string | null | undefined): string | undefined {
    if (typeof cursor !== "string") return undefined;
    const trimmed = cursor.trim();
    if (trimmed.length === 0 || trimmed.length > 1_024) return undefined;
    return trimmed;
}

function computeCwdFromConfig(config: AgentConfig | undefined): string | undefined {
    const compute = config?.modules?.["compute"];
    return Value.Check(computeCwdConfigSchema, compute) ? compute.cwd : undefined;
}

function inputMessages(messages: readonly SessionMessage[]): SessionMessage[] {
    return messages.filter((message) => message.role !== "assistant");
}

function foreignStateDirectory(agentHome: string, harnessId: string, providerId: string): string {
    const harness = join(agentHome, "foreign-agents", encodeURIComponent(harnessId));
    return harnessId === providerId ? harness : join(harness, encodeURIComponent(providerId));
}

async function validateExternalSessionCwd(
    cwd: string,
    allowedRoots: readonly string[] | undefined,
): Promise<string> {
    if (cwd.includes("\0") || !isAbsolute(cwd)) {
        throw new HarnessError(
            "invalid_input",
            "The external session working directory must be an absolute path.",
        );
    }
    let directoryStats;
    try {
        directoryStats = await stat(cwd);
    } catch {
        throw new HarnessError(
            "invalid_input",
            "The external session working directory does not exist.",
        );
    }
    if (!directoryStats.isDirectory()) {
        throw new HarnessError(
            "invalid_input",
            "The external session working directory must be a directory.",
        );
    }
    const canonicalCwd = await realpath(cwd);

    if (allowedRoots !== undefined) {
        let withinAllowed = false;
        for (const root of allowedRoots) {
            if (root.includes("\0")) {
                throw new HarnessError(
                    "invalid_input",
                    "An allowed workspace root path is invalid.",
                );
            }
            let canonicalRoot: string;
            try {
                canonicalRoot = await realpath(root);
            } catch {
                continue;
            }
            if (isWithinCanonicalRoot(canonicalRoot, canonicalCwd)) {
                withinAllowed = true;
                break;
            }
        }
        if (!withinAllowed) {
            throw new HarnessError(
                "forbidden",
                "The external session working directory is outside the allowed workspace roots.",
            );
        }
    }

    return canonicalCwd;
}

function isWithinCanonicalRoot(canonicalRoot: string, canonicalTarget: string): boolean {
    const rel = relative(canonicalRoot, canonicalTarget);
    if (rel === "") return true;
    return (
        rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("../") && !isAbsolute(rel)
    );
}

async function isExistingDirectory(path: string): Promise<boolean> {
    if (path.includes("\0")) return false;
    try {
        return (await stat(path)).isDirectory();
    } catch {
        return false;
    }
}

function setBoundedMapEntry<ValueType>(
    map: Map<string, ValueType>,
    key: string,
    value: ValueType,
): void {
    map.delete(key);
    map.set(key, value);
    if (map.size > MAX_CACHED_AGENTS) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
    }
}

function commandsEqual(
    left: readonly HarnessSlashCommand[],
    right: readonly HarnessSlashCommand[],
): boolean {
    if (left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
        const a = left[index]!;
        const b = right[index]!;
        if (
            a.name !== b.name ||
            a.description !== b.description ||
            a.hasArguments !== b.hasArguments ||
            a.argumentHint !== b.argumentHint ||
            a.source !== b.source
        ) {
            return false;
        }
    }
    return true;
}

function boundedString(value: string | undefined, maxLength: number): string | undefined {
    if (value === undefined) return undefined;
    const trimmed = value.trim();
    if (trimmed.length === 0) return undefined;
    return trimmed.slice(0, maxLength);
}

function nonEmptyTrimmed(value: string | null | undefined): string | undefined {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed.length === 0 ? undefined : trimmed.slice(0, MAX_HARNESS_TITLE_LENGTH);
}

function sanitizeDiffFiles(files: readonly string[] | undefined): readonly string[] | undefined {
    if (files === undefined) return undefined;
    const valid: string[] = [];
    for (const file of files) {
        if (valid.length >= MAX_HARNESS_DIFF_FILES) break;
        if (file.length >= 1 && file.length <= MAX_HARNESS_PATH_LENGTH) {
            valid.push(file);
        }
    }
    return valid;
}

function clampNonNegativeCount(value: number | undefined): number | undefined {
    if (value === undefined || !Number.isFinite(value)) return undefined;
    return Math.min(MAX_HARNESS_COUNT, Math.max(0, Math.trunc(value)));
}

function sanitizeErrorMessage(message: string): string {
    const trimmed = message.trim();
    return (trimmed.length === 0 ? "Operation failed." : trimmed).slice(
        0,
        MAX_HARNESS_ERROR_LENGTH,
    );
}

function validateRewindResult(result: HarnessModuleRewindResult): HarnessModuleRewindResult {
    if (!Value.Check(harnessModuleRewindResultSchema, result)) {
        throw new Error("HarnessesModule produced an invalid rewind result.");
    }
    return result;
}

function validateRedoResult(result: HarnessModuleRedoResult): HarnessModuleRedoResult {
    if (!Value.Check(harnessModuleRedoResultSchema, result)) {
        throw new Error("HarnessesModule produced an invalid redo result.");
    }
    return result;
}
