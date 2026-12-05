import {
    agentDatabaseRows,
    agentDatabaseRun,
    type AgentModuleMigration,
} from "@slopus/happy-agent-base";
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { Context } from "@steve.kite/stdlib";
import { sql } from "drizzle-orm";

export const bibleMigrations: readonly AgentModuleMigration[] = [
    [
        "001-bible-merges",
        async (_ctx, database) => {
            await agentDatabaseRun(
                database,
                sql`CREATE TABLE happy_agent_bible_merges (
            task_id TEXT PRIMARY KEY,
            agent_id TEXT NOT NULL,
            remote TEXT NOT NULL,
            local_commit TEXT NOT NULL,
            upstream_commit TEXT NOT NULL,
            state TEXT NOT NULL,
            runs INTEGER NOT NULL,
            error TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL
        )`,
            );
            await agentDatabaseRun(
                database,
                sql`CREATE INDEX happy_agent_bible_merges_agent ON happy_agent_bible_merges (agent_id)`,
            );
        },
    ],
];

/**
 * Where a merge stands:
 *
 * - `working` — the merging task's agent owes work: a run is scheduled or going.
 * - `stopped` — its last run ended and the Bible has not yet looked at what it left.
 * - `retry` — that run stopped before the merge was pushed; the next sync asks once more.
 * - `failed` — it stopped twice; only a person asking the task again starts another run.
 */
export const bibleMergeStateSchema = Type.Union([
    Type.Literal("working"),
    Type.Literal("stopped"),
    Type.Literal("retry"),
    Type.Literal("failed"),
]);
export type BibleMergeState = Static<typeof bibleMergeStateSchema>;

export const bibleMergeSchema = Type.Object(
    {
        taskId: Type.String({ minLength: 1 }),
        agentId: Type.String({ minLength: 1 }),
        remote: Type.String({ minLength: 1 }),
        /** This copy's commit when the conflict was found. */
        local: Type.String({ minLength: 1 }),
        /** The repository's commit it conflicted with. */
        upstream: Type.String({ minLength: 1 }),
        state: bibleMergeStateSchema,
        /** Model runs the Bible itself asked the task for: one, and one more after a stop. */
        runs: Type.Integer({ minimum: 1 }),
        /** Why the last run ended, in the words it was surfaced with, when it failed. */
        error: Type.Union([Type.String(), Type.Null()]),
        createdAt: Type.Integer(),
        updatedAt: Type.Integer(),
    },
    { additionalProperties: false },
);
/** One conflict handed to a task, durable so a restart finds it again. */
export type BibleMerge = Static<typeof bibleMergeSchema>;

interface MergeRow {
    task_id: string;
    agent_id: string;
    remote: string;
    local_commit: string;
    upstream_commit: string;
    state: string;
    runs: number;
    error: string | null;
    created_at: number;
    updated_at: number;
}

function merge(row: MergeRow | undefined): BibleMerge | undefined {
    if (row === undefined) return undefined;
    const value = {
        taskId: row.task_id,
        agentId: row.agent_id,
        remote: row.remote,
        local: row.local_commit,
        upstream: row.upstream_commit,
        state: row.state,
        runs: row.runs,
        error: row.error,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
    return Value.Check(bibleMergeSchema, value) ? value : undefined;
}

/** The merge of the conflict found last; at most one is current at a time. */
export async function readCurrentBibleMerge(ctx: Context): Promise<BibleMerge | undefined> {
    const [row] = await agentDatabaseRows<MergeRow>(
        ctx.db,
        sql`SELECT * FROM happy_agent_bible_merges ORDER BY created_at DESC LIMIT 1`,
    );
    return merge(row);
}

/** The merge `agentId` is the agent of, if it is one. */
export async function readBibleMergeForAgent(
    ctx: Context,
    agentId: string,
): Promise<BibleMerge | undefined> {
    const [row] = await agentDatabaseRows<MergeRow>(
        ctx.db,
        sql`SELECT * FROM happy_agent_bible_merges WHERE agent_id = ${agentId} LIMIT 1`,
    );
    return merge(row);
}

export async function saveBibleMerge(ctx: Context, value: BibleMerge): Promise<void> {
    await agentDatabaseRun(
        ctx.db,
        sql`INSERT INTO happy_agent_bible_merges (
            task_id, agent_id, remote, local_commit, upstream_commit, state, runs, error,
            created_at, updated_at
        ) VALUES (
            ${value.taskId}, ${value.agentId}, ${value.remote}, ${value.local}, ${value.upstream},
            ${value.state}, ${value.runs}, ${value.error}, ${value.createdAt}, ${value.updatedAt}
        )
        ON CONFLICT(task_id) DO UPDATE SET
            state = excluded.state,
            runs = excluded.runs,
            error = excluded.error,
            updated_at = excluded.updated_at`,
    );
}

/** Forget every merge, or every merge but `keepTaskId`. */
export async function deleteBibleMerges(ctx: Context, keepTaskId?: string): Promise<void> {
    await agentDatabaseRun(
        ctx.db,
        keepTaskId === undefined
            ? sql`DELETE FROM happy_agent_bible_merges`
            : sql`DELETE FROM happy_agent_bible_merges WHERE task_id != ${keepTaskId}`,
    );
}
