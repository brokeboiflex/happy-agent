import {
    agentDatabaseRows,
    agentDatabaseRun,
    type AgentModuleMigration,
} from "@slopus/happy-agent-base";
import { Value } from "@sinclair/typebox/value";
import type { SessionMessage } from "@slopus/happy-providers";
import type { Context } from "@steve.kite/stdlib";
import { sql } from "drizzle-orm";

import {
    assertHarnessBranchStateRecord,
    assertHarnessId,
    assertHarnessTurnCheckpointRecord,
    harnessActiveTurnIndexSchema,
    harnessBranchStateRecordSchema,
    harnessCountSchema,
    harnessInitialContextMessagesSchema,
    harnessTimestampSchema,
    harnessTurnCheckpointRecordSchema,
    isGitTreeSha,
    MAX_CHECKPOINTS_PER_AGENT,
    MAX_REFERENCED_TREE_SHAS,
    type HarnessBranchStateRecord,
    type HarnessTurnCheckpointRecord,
} from "../HarnessTypes.js";

interface TurnCheckpointRow {
    readonly sequence: number | string;
    readonly checkpoint_id: string;
    readonly agent_id: string;
    readonly turn_index: number | string;
    readonly workspace_id: string | null;
    readonly workspace_snapshot_tree_sha: string | null;
    readonly is_rewound: number | string;
    readonly created_at: number | string;
    readonly record_json: string;
}

interface BranchStateRow {
    readonly agent_id: string;
    readonly active_turn_index: number | string;
    readonly active_checkpoint_id: string | null;
    readonly redo_target_checkpoint_id: string | null;
    readonly pre_rewind_snapshot_tree_sha: string | null;
    readonly workspace_id: string | null;
    readonly updated_at: number | string;
    readonly record_json: string;
}

interface ReferencedShaRow {
    readonly tree_sha: string | null;
}

interface InitialContextRow {
    readonly agent_id: string;
    readonly messages_json: string;
    readonly created_at: number | string;
}

export interface ListCheckpointsOptions {
    /** Include soft-rewound checkpoints (defaults to `true`). */
    readonly includeRewound?: boolean;
}

export const harnessCheckpointMigrations: readonly AgentModuleMigration[] = [
    [
        "001-harness-turn-checkpoints",
        async (_ctx, database) => {
            await agentDatabaseRun(
                database,
                sql`CREATE TABLE IF NOT EXISTS happy_agent_harness_turn_checkpoints (
                    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
                    checkpoint_id TEXT NOT NULL,
                    agent_id TEXT NOT NULL,
                    turn_index INTEGER NOT NULL,
                    workspace_id TEXT,
                    workspace_snapshot_tree_sha TEXT,
                    is_rewound INTEGER NOT NULL DEFAULT 0,
                    created_at INTEGER NOT NULL,
                    record_json TEXT NOT NULL,
                    UNIQUE (agent_id, checkpoint_id)
                )`,
            );
            await agentDatabaseRun(
                database,
                sql`CREATE INDEX IF NOT EXISTS happy_agent_harness_turn_checkpoints_agent_turn
                    ON happy_agent_harness_turn_checkpoints (agent_id, turn_index ASC, sequence ASC)`,
            );
            await agentDatabaseRun(
                database,
                sql`CREATE INDEX IF NOT EXISTS happy_agent_harness_turn_checkpoints_workspace_sha
                    ON happy_agent_harness_turn_checkpoints (workspace_id, workspace_snapshot_tree_sha)`,
            );
            await agentDatabaseRun(
                database,
                sql`CREATE TABLE IF NOT EXISTS happy_agent_harness_branch_state (
                    agent_id TEXT PRIMARY KEY,
                    active_turn_index INTEGER NOT NULL,
                    active_checkpoint_id TEXT,
                    redo_target_checkpoint_id TEXT,
                    pre_rewind_snapshot_tree_sha TEXT,
                    workspace_id TEXT,
                    updated_at INTEGER NOT NULL,
                    record_json TEXT NOT NULL
                )`,
            );
            await agentDatabaseRun(
                database,
                sql`CREATE INDEX IF NOT EXISTS happy_agent_harness_branch_state_workspace_sha
                    ON happy_agent_harness_branch_state (workspace_id, pre_rewind_snapshot_tree_sha)`,
            );
        },
    ],
    [
        "002-harness-initial-context",
        async (_ctx, database) => {
            await agentDatabaseRun(
                database,
                sql`CREATE TABLE IF NOT EXISTS happy_agent_harness_initial_context (
                    agent_id TEXT PRIMARY KEY,
                    messages_json TEXT NOT NULL,
                    created_at INTEGER NOT NULL
                )`,
            );
        },
    ],
];

/**
 * Bounded, transaction-composable SQLite store for per-turn harness checkpoints and branch/redo
 * lineage state.
 */
export class TurnCheckpointDatabase {
    async insertCheckpoint(ctx: Context, record: HarnessTurnCheckpointRecord): Promise<void> {
        assertHarnessTurnCheckpointRecord(record);
        await agentDatabaseRun(
            ctx.db,
            sql`INSERT INTO happy_agent_harness_turn_checkpoints (
                    checkpoint_id,
                    agent_id,
                    turn_index,
                    workspace_id,
                    workspace_snapshot_tree_sha,
                    is_rewound,
                    created_at,
                    record_json
                ) VALUES (
                    ${record.checkpointId},
                    ${record.agentId},
                    ${record.turnIndex},
                    ${record.workspaceId ?? null},
                    ${record.workspaceSnapshotTreeSha ?? null},
                    ${record.isRewound ? 1 : 0},
                    ${record.createdAt},
                    ${JSON.stringify(record)}
                )`,
        );
    }

    async getCheckpoint(
        ctx: Context,
        agentId: string,
        checkpointId: string,
    ): Promise<HarnessTurnCheckpointRecord | undefined> {
        assertHarnessId(agentId, "agentId");
        assertHarnessId(checkpointId, "checkpointId");
        const rows = await agentDatabaseRows<TurnCheckpointRow>(
            ctx.db,
            sql`SELECT sequence, checkpoint_id, agent_id, turn_index, workspace_id,
                       workspace_snapshot_tree_sha, is_rewound, created_at, record_json
                FROM happy_agent_harness_turn_checkpoints
                WHERE agent_id = ${agentId} AND checkpoint_id = ${checkpointId}
                LIMIT 1`,
        );
        const row = rows[0];
        return row === undefined ? undefined : this.#parseCheckpoint(row);
    }

    async getCheckpointByTurnIndex(
        ctx: Context,
        agentId: string,
        turnIndex: number,
    ): Promise<HarnessTurnCheckpointRecord | undefined> {
        assertHarnessId(agentId, "agentId");
        assertTurnIndex(turnIndex);
        const rows = await agentDatabaseRows<TurnCheckpointRow>(
            ctx.db,
            sql`SELECT sequence, checkpoint_id, agent_id, turn_index, workspace_id,
                       workspace_snapshot_tree_sha, is_rewound, created_at, record_json
                FROM happy_agent_harness_turn_checkpoints
                WHERE agent_id = ${agentId} AND turn_index = ${turnIndex}
                ORDER BY is_rewound ASC, sequence DESC
                LIMIT 1`,
        );
        const row = rows[0];
        return row === undefined ? undefined : this.#parseCheckpoint(row);
    }

    async listCheckpoints(
        ctx: Context,
        agentId: string,
        options: ListCheckpointsOptions = {},
    ): Promise<readonly HarnessTurnCheckpointRecord[]> {
        assertHarnessId(agentId, "agentId");
        const includeRewound = options.includeRewound ?? true;
        const rows = await agentDatabaseRows<TurnCheckpointRow>(
            ctx.db,
            includeRewound
                ? sql`SELECT sequence, checkpoint_id, agent_id, turn_index, workspace_id,
                             workspace_snapshot_tree_sha, is_rewound, created_at, record_json
                      FROM happy_agent_harness_turn_checkpoints
                      WHERE agent_id = ${agentId}
                      ORDER BY turn_index ASC, sequence ASC
                      LIMIT ${MAX_CHECKPOINTS_PER_AGENT + 1}`
                : sql`SELECT sequence, checkpoint_id, agent_id, turn_index, workspace_id,
                             workspace_snapshot_tree_sha, is_rewound, created_at, record_json
                      FROM happy_agent_harness_turn_checkpoints
                      WHERE agent_id = ${agentId} AND is_rewound = 0
                      ORDER BY turn_index ASC, sequence ASC
                      LIMIT ${MAX_CHECKPOINTS_PER_AGENT + 1}`,
        );
        if (rows.length > MAX_CHECKPOINTS_PER_AGENT) {
            throw new Error("The harness turn checkpoint set exceeds its safe bound.");
        }
        return rows.map((row) => this.#parseCheckpoint(row));
    }

    /**
     * Non-destructively set the soft-revert boundary for an agent: checkpoints with
     * `turnIndex > activeTurnIndex` are marked `isRewound: true`, and checkpoints with
     * `turnIndex <= activeTurnIndex` are marked `isRewound: false` (supporting both rewind and
     * `/redo` restoration).
     */
    async setRewoundRange(ctx: Context, agentId: string, activeTurnIndex: number): Promise<number> {
        assertHarnessId(agentId, "agentId");
        assertActiveTurnIndex(activeTurnIndex);
        return await ctx.inTx(async (txCtx) => {
            const rows = await agentDatabaseRows<TurnCheckpointRow>(
                txCtx.db,
                sql`SELECT sequence, checkpoint_id, agent_id, turn_index, workspace_id,
                           workspace_snapshot_tree_sha, is_rewound, created_at, record_json
                    FROM happy_agent_harness_turn_checkpoints
                    WHERE agent_id = ${agentId}
                      AND (
                          (turn_index > ${activeTurnIndex} AND is_rewound = 0)
                          OR (turn_index <= ${activeTurnIndex} AND is_rewound = 1)
                      )
                    ORDER BY turn_index ASC, sequence ASC
                    LIMIT ${MAX_CHECKPOINTS_PER_AGENT + 1}`,
            );
            if (rows.length > MAX_CHECKPOINTS_PER_AGENT) {
                throw new Error("The harness turn checkpoint update set exceeds its safe bound.");
            }
            for (const row of rows) {
                const current = this.#parseCheckpoint(row);
                const nextIsRewound = current.turnIndex > activeTurnIndex;
                const updated: HarnessTurnCheckpointRecord = {
                    ...current,
                    isRewound: nextIsRewound,
                };
                assertHarnessTurnCheckpointRecord(updated);
                await agentDatabaseRun(
                    txCtx.db,
                    sql`UPDATE happy_agent_harness_turn_checkpoints
                        SET is_rewound = ${nextIsRewound ? 1 : 0},
                            record_json = ${JSON.stringify(updated)}
                        WHERE agent_id = ${agentId} AND checkpoint_id = ${updated.checkpointId}`,
                );
            }
            return rows.length;
        });
    }

    /** Alias for `setRewoundRange(ctx, agentId, activeTurnIndex)` for readable rewind call sites. */
    async markRewoundAfter(
        ctx: Context,
        agentId: string,
        activeTurnIndex: number,
    ): Promise<number> {
        return await this.setRewoundRange(ctx, agentId, activeTurnIndex);
    }

    /**
     * Discard soft-rewound tail checkpoints for an agent when a new diverging turn supersedes the
     * previous redo branch.
     */
    async deleteRewoundCheckpoints(ctx: Context, agentId: string): Promise<void> {
        assertHarnessId(agentId, "agentId");
        await agentDatabaseRun(
            ctx.db,
            sql`DELETE FROM happy_agent_harness_turn_checkpoints
                WHERE agent_id = ${agentId} AND is_rewound = 1`,
        );
    }

    async getBranchState(
        ctx: Context,
        agentId: string,
    ): Promise<HarnessBranchStateRecord | undefined> {
        assertHarnessId(agentId, "agentId");
        const rows = await agentDatabaseRows<BranchStateRow>(
            ctx.db,
            sql`SELECT agent_id, active_turn_index, active_checkpoint_id,
                       redo_target_checkpoint_id, pre_rewind_snapshot_tree_sha,
                       workspace_id, updated_at, record_json
                FROM happy_agent_harness_branch_state
                WHERE agent_id = ${agentId}
                LIMIT 1`,
        );
        const row = rows[0];
        return row === undefined ? undefined : this.#parseBranchState(row);
    }

    async upsertBranchState(ctx: Context, state: HarnessBranchStateRecord): Promise<void> {
        assertHarnessBranchStateRecord(state);
        await agentDatabaseRun(
            ctx.db,
            sql`INSERT INTO happy_agent_harness_branch_state (
                    agent_id,
                    active_turn_index,
                    active_checkpoint_id,
                    redo_target_checkpoint_id,
                    pre_rewind_snapshot_tree_sha,
                    workspace_id,
                    updated_at,
                    record_json
                ) VALUES (
                    ${state.agentId},
                    ${state.activeTurnIndex},
                    ${state.activeCheckpointId ?? null},
                    ${state.redoTargetCheckpointId ?? null},
                    ${state.preRewindSnapshotTreeSha ?? null},
                    ${state.workspaceId ?? null},
                    ${state.updatedAt},
                    ${JSON.stringify(state)}
                )
                ON CONFLICT(agent_id) DO UPDATE SET
                    active_turn_index = excluded.active_turn_index,
                    active_checkpoint_id = excluded.active_checkpoint_id,
                    redo_target_checkpoint_id = excluded.redo_target_checkpoint_id,
                    pre_rewind_snapshot_tree_sha = excluded.pre_rewind_snapshot_tree_sha,
                    workspace_id = excluded.workspace_id,
                    updated_at = excluded.updated_at,
                    record_json = excluded.record_json`,
        );
    }

    /** Persist the sanitized `initialContext` seed messages for a forked or imported agent. */
    async setInitialContext(
        ctx: Context,
        agentId: string,
        messages: readonly SessionMessage[],
        createdAt = Date.now(),
    ): Promise<void> {
        assertHarnessId(agentId, "agentId");
        if (!Value.Check(harnessTimestampSchema, createdAt)) {
            throw new Error("Invalid initial context timestamp.");
        }
        if (!Value.Check(harnessInitialContextMessagesSchema, messages)) {
            throw new Error("Invalid initial context messages.");
        }
        let encoded: string;
        try {
            encoded = JSON.stringify(messages);
        } catch {
            throw new Error("Initial context messages must be JSON-serializable.");
        }
        const normalized = JSON.parse(encoded) as unknown;
        if (!Value.Check(harnessInitialContextMessagesSchema, normalized)) {
            throw new Error("Invalid initial context messages.");
        }
        await agentDatabaseRun(
            ctx.db,
            sql`INSERT INTO happy_agent_harness_initial_context (
                    agent_id,
                    messages_json,
                    created_at
                ) VALUES (
                    ${agentId},
                    ${encoded},
                    ${createdAt}
                )
                ON CONFLICT(agent_id) DO UPDATE SET
                    messages_json = excluded.messages_json,
                    created_at = excluded.created_at`,
        );
    }

    /** Retrieve the durable `initialContext` seed messages for `agentId`, or `undefined` if none. */
    async getInitialContext(
        ctx: Context,
        agentId: string,
    ): Promise<readonly SessionMessage[] | undefined> {
        assertHarnessId(agentId, "agentId");
        const rows = await agentDatabaseRows<InitialContextRow>(
            ctx.db,
            sql`SELECT agent_id, messages_json, created_at
                FROM happy_agent_harness_initial_context
                WHERE agent_id = ${agentId}
                LIMIT 1`,
        );
        const row = rows[0];
        if (row === undefined) return undefined;
        const createdAt = Number(row.created_at);
        if (!Number.isSafeInteger(createdAt) || createdAt < 0 || row.agent_id !== agentId) {
            throw new Error("The initial context database returned invalid indexed state.");
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(row.messages_json) as unknown;
        } catch {
            throw new Error("The initial context database returned invalid JSON.");
        }
        if (!Value.Check(harnessInitialContextMessagesSchema, parsed)) {
            throw new Error("The initial context database returned invalid messages.");
        }
        return structuredClone(parsed as SessionMessage[]);
    }

    /** Erase all checkpoint, branch-state, and initial-context rows for an agent inside the active transaction. */
    async deleteAgent(ctx: Context, agentId: string): Promise<void> {
        assertHarnessId(agentId, "agentId");
        await ctx.inTx(async (txCtx) => {
            await agentDatabaseRun(
                txCtx.db,
                sql`DELETE FROM happy_agent_harness_turn_checkpoints
                    WHERE agent_id = ${agentId}`,
            );
            await agentDatabaseRun(
                txCtx.db,
                sql`DELETE FROM happy_agent_harness_branch_state
                    WHERE agent_id = ${agentId}`,
            );
            await agentDatabaseRun(
                txCtx.db,
                sql`DELETE FROM happy_agent_harness_initial_context
                    WHERE agent_id = ${agentId}`,
            );
        });
    }

    /**
     * List all distinct workspace snapshot tree SHAs still referenced by checkpoints or active
     * pre-rewind redo state for `workspaceId`, suitable for `WorkspaceCheckpointStore.prune()`.
     */
    async listReferencedTreeShas(ctx: Context, workspaceId: string): Promise<ReadonlySet<string>> {
        assertHarnessId(workspaceId, "workspaceId");
        const checkpointRows = await agentDatabaseRows<ReferencedShaRow>(
            ctx.db,
            sql`SELECT DISTINCT workspace_snapshot_tree_sha AS tree_sha
                FROM happy_agent_harness_turn_checkpoints
                WHERE workspace_id = ${workspaceId}
                  AND workspace_snapshot_tree_sha IS NOT NULL
                LIMIT ${MAX_REFERENCED_TREE_SHAS + 1}`,
        );
        if (checkpointRows.length > MAX_REFERENCED_TREE_SHAS) {
            throw new Error("The referenced workspace snapshot set exceeds its safe bound.");
        }

        const branchRows = await agentDatabaseRows<ReferencedShaRow>(
            ctx.db,
            sql`SELECT DISTINCT pre_rewind_snapshot_tree_sha AS tree_sha
                FROM happy_agent_harness_branch_state
                WHERE pre_rewind_snapshot_tree_sha IS NOT NULL
                  AND (
                      workspace_id = ${workspaceId}
                      OR (
                          workspace_id IS NULL
                          AND agent_id IN (
                              SELECT DISTINCT agent_id
                              FROM happy_agent_harness_turn_checkpoints
                              WHERE workspace_id = ${workspaceId}
                          )
                      )
                  )
                LIMIT ${MAX_REFERENCED_TREE_SHAS + 1}`,
        );
        if (branchRows.length > MAX_REFERENCED_TREE_SHAS) {
            throw new Error("The referenced branch snapshot set exceeds its safe bound.");
        }

        const referenced = new Set<string>();
        for (const row of [...checkpointRows, ...branchRows]) {
            if (row.tree_sha === null) continue;
            if (!isGitTreeSha(row.tree_sha)) {
                throw new Error(
                    "The turn checkpoint database returned an invalid referenced tree SHA.",
                );
            }
            referenced.add(row.tree_sha);
            if (referenced.size > MAX_REFERENCED_TREE_SHAS) {
                throw new Error("The referenced workspace snapshot set exceeds its safe bound.");
            }
        }
        return referenced;
    }

    #parseCheckpoint(row: TurnCheckpointRow): HarnessTurnCheckpointRecord {
        const sequence = Number(row.sequence);
        const turnIndex = Number(row.turn_index);
        const createdAt = Number(row.created_at);
        const isRewoundFlag = Number(row.is_rewound);
        if (
            !Number.isSafeInteger(sequence) ||
            sequence < 1 ||
            !Number.isSafeInteger(turnIndex) ||
            turnIndex < 0 ||
            !Number.isSafeInteger(createdAt) ||
            createdAt < 0 ||
            (isRewoundFlag !== 0 && isRewoundFlag !== 1)
        ) {
            throw new Error("The turn checkpoint database returned invalid indexed state.");
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(row.record_json) as unknown;
        } catch {
            throw new Error("The turn checkpoint database returned invalid JSON.");
        }
        if (!Value.Check(harnessTurnCheckpointRecordSchema, parsed)) {
            throw new Error("The turn checkpoint database returned an invalid checkpoint record.");
        }
        const record = parsed as HarnessTurnCheckpointRecord;
        if (
            record.checkpointId !== row.checkpoint_id ||
            record.agentId !== row.agent_id ||
            record.turnIndex !== turnIndex ||
            (record.workspaceId ?? null) !== row.workspace_id ||
            (record.workspaceSnapshotTreeSha ?? null) !== row.workspace_snapshot_tree_sha ||
            (record.isRewound ? 1 : 0) !== isRewoundFlag ||
            record.createdAt !== createdAt
        ) {
            throw new Error(
                "The turn checkpoint database indexes disagree with their checkpoint record.",
            );
        }
        return structuredClone(record);
    }

    #parseBranchState(row: BranchStateRow): HarnessBranchStateRecord {
        const activeTurnIndex = Number(row.active_turn_index);
        const updatedAt = Number(row.updated_at);
        if (
            !Number.isSafeInteger(activeTurnIndex) ||
            activeTurnIndex < -1 ||
            !Number.isSafeInteger(updatedAt) ||
            updatedAt < 0
        ) {
            throw new Error("The branch state database returned invalid indexed state.");
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(row.record_json) as unknown;
        } catch {
            throw new Error("The branch state database returned invalid JSON.");
        }
        if (!Value.Check(harnessBranchStateRecordSchema, parsed)) {
            throw new Error("The branch state database returned an invalid branch state record.");
        }
        const state = parsed as HarnessBranchStateRecord;
        if (
            state.agentId !== row.agent_id ||
            state.activeTurnIndex !== activeTurnIndex ||
            (state.activeCheckpointId ?? null) !== row.active_checkpoint_id ||
            (state.redoTargetCheckpointId ?? null) !== row.redo_target_checkpoint_id ||
            (state.preRewindSnapshotTreeSha ?? null) !== row.pre_rewind_snapshot_tree_sha ||
            (state.workspaceId ?? null) !== row.workspace_id ||
            state.updatedAt !== updatedAt
        ) {
            throw new Error(
                "The branch state database indexes disagree with their branch state record.",
            );
        }
        return structuredClone(state);
    }
}

function assertTurnIndex(value: unknown): asserts value is number {
    if (!Value.Check(harnessCountSchema, value)) {
        throw new Error("Invalid turn index.");
    }
}

function assertActiveTurnIndex(value: unknown): asserts value is number {
    if (!Value.Check(harnessActiveTurnIndexSchema, value)) {
        throw new Error("Invalid active turn index.");
    }
}
