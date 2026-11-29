import {
    agentDatabaseRows,
    agentDatabaseRun,
    type AgentModuleMigration,
} from "@slopus/happy-agent-base";
import { Value } from "@sinclair/typebox/value";
import type { Context } from "@steve.kite/stdlib";
import { sql } from "drizzle-orm";
import { meshDelegationSchema, type MeshDelegation } from "../MeshDelegation.js";

export const meshDelegationMigrations: readonly AgentModuleMigration[] = [
    [
        "001-mesh-delegations",
        async (_ctx, database) => {
            // Tasks this node handed to another node.
            await agentDatabaseRun(
                database,
                sql`CREATE TABLE happy_agent_mesh_delegations (
            task_id TEXT PRIMARY KEY,
            node_id TEXT NOT NULL,
            from_agent_id TEXT NOT NULL,
            title TEXT NOT NULL,
            state TEXT NOT NULL,
            agent_id TEXT,
            folder TEXT,
            answer TEXT,
            error TEXT,
            detached INTEGER NOT NULL,
            delivered INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            finished_at INTEGER
        )`,
            );
            // Tasks another node handed to this one.
            await agentDatabaseRun(
                database,
                sql`CREATE TABLE happy_agent_mesh_delegated_tasks (
            node_id TEXT NOT NULL,
            task_id TEXT NOT NULL,
            from_agent_id TEXT NOT NULL,
            agent_id TEXT NOT NULL,
            folder TEXT,
            state TEXT NOT NULL,
            answer TEXT,
            error TEXT,
            reported INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            finished_at INTEGER,
            PRIMARY KEY (node_id, task_id)
        )`,
            );
            await agentDatabaseRun(
                database,
                sql`CREATE INDEX happy_agent_mesh_delegated_tasks_agent
                ON happy_agent_mesh_delegated_tasks (agent_id)`,
            );
        },
    ],
];

/** A task this node handed over, with how its answer reaches the agent that asked. */
export interface StoredDelegation {
    readonly delegation: MeshDelegation;
    /**
     * No tool call is waiting for the answer any more: when the task ends, the answer is put in
     * the asking agent's conversation as a message instead.
     */
    readonly detached: boolean;
    /** The asking agent has been given the outcome, as a tool result or as a message. */
    readonly delivered: boolean;
}

interface DelegationRow {
    task_id: string;
    node_id: string;
    from_agent_id: string;
    title: string;
    state: string;
    agent_id: string | null;
    folder: string | null;
    answer: string | null;
    error: string | null;
    detached: number;
    delivered: number;
    created_at: number;
    finished_at: number | null;
}

export async function readDelegation(
    ctx: Context,
    taskId: string,
): Promise<StoredDelegation | undefined> {
    const [row] = await agentDatabaseRows<DelegationRow>(
        ctx.db,
        sql`SELECT * FROM happy_agent_mesh_delegations WHERE task_id = ${taskId}`,
    );
    if (row === undefined) return undefined;
    const delegation = {
        taskId: row.task_id,
        nodeId: row.node_id,
        fromAgentId: row.from_agent_id,
        title: row.title,
        state: row.state,
        agentId: row.agent_id,
        folder: row.folder,
        answer: row.answer,
        error: row.error,
        createdAt: row.created_at,
        finishedAt: row.finished_at,
    };
    return Value.Check(meshDelegationSchema, delegation)
        ? { delegation, detached: row.detached !== 0, delivered: row.delivered !== 0 }
        : undefined;
}

export async function saveDelegation(ctx: Context, stored: StoredDelegation): Promise<void> {
    const { delegation } = stored;
    await agentDatabaseRun(
        ctx.db,
        sql`INSERT INTO happy_agent_mesh_delegations (
            task_id, node_id, from_agent_id, title, state, agent_id, folder, answer, error,
            detached, delivered, created_at, finished_at
        ) VALUES (
            ${delegation.taskId}, ${delegation.nodeId}, ${delegation.fromAgentId},
            ${delegation.title}, ${delegation.state}, ${delegation.agentId}, ${delegation.folder},
            ${delegation.answer}, ${delegation.error}, ${stored.detached ? 1 : 0},
            ${stored.delivered ? 1 : 0}, ${delegation.createdAt}, ${delegation.finishedAt}
        )
        ON CONFLICT(task_id) DO UPDATE SET
            state = excluded.state,
            agent_id = excluded.agent_id,
            folder = excluded.folder,
            answer = excluded.answer,
            error = excluded.error,
            detached = excluded.detached,
            delivered = excluded.delivered,
            finished_at = excluded.finished_at`,
    );
}

/** Forget the oldest finished tasks this node handed over beyond `keep`. */
export async function pruneDelegations(ctx: Context, keep: number): Promise<void> {
    await agentDatabaseRun(
        ctx.db,
        sql`DELETE FROM happy_agent_mesh_delegations
        WHERE finished_at IS NOT NULL AND delivered = 1 AND task_id NOT IN (
            SELECT task_id FROM happy_agent_mesh_delegations
            WHERE finished_at IS NOT NULL AND delivered = 1
            ORDER BY finished_at DESC LIMIT ${keep}
        )`,
    );
}

/** A task another node handed to this one, and whether that node has been told how it ended. */
export interface StoredDelegatedTask {
    /** The node that handed it over. */
    readonly nodeId: string;
    readonly taskId: string;
    readonly fromAgentId: string;
    /** The agent this node created for it. */
    readonly agentId: string;
    readonly folder: string | null;
    readonly state: "running" | "completed" | "failed" | "cancelled";
    readonly answer: string | null;
    readonly error: string | null;
    readonly reported: boolean;
    readonly createdAt: number;
    readonly finishedAt: number | null;
}

interface DelegatedRow {
    node_id: string;
    task_id: string;
    from_agent_id: string;
    agent_id: string;
    folder: string | null;
    state: string;
    answer: string | null;
    error: string | null;
    reported: number;
    created_at: number;
    finished_at: number | null;
}

function delegatedTask(row: DelegatedRow | undefined): StoredDelegatedTask | undefined {
    if (row === undefined) return undefined;
    if (!["running", "completed", "failed", "cancelled"].includes(row.state)) return undefined;
    return {
        nodeId: row.node_id,
        taskId: row.task_id,
        fromAgentId: row.from_agent_id,
        agentId: row.agent_id,
        folder: row.folder,
        state: row.state as StoredDelegatedTask["state"],
        answer: row.answer,
        error: row.error,
        reported: row.reported !== 0,
        createdAt: row.created_at,
        finishedAt: row.finished_at,
    };
}

export async function readDelegatedTask(
    ctx: Context,
    nodeId: string,
    taskId: string,
): Promise<StoredDelegatedTask | undefined> {
    const [row] = await agentDatabaseRows<DelegatedRow>(
        ctx.db,
        sql`SELECT * FROM happy_agent_mesh_delegated_tasks
        WHERE node_id = ${nodeId} AND task_id = ${taskId}`,
    );
    return delegatedTask(row);
}

/** The task that is still running for `agentId`, if another node handed it one. */
export async function readRunningDelegatedTask(
    ctx: Context,
    agentId: string,
): Promise<StoredDelegatedTask | undefined> {
    const [row] = await agentDatabaseRows<DelegatedRow>(
        ctx.db,
        sql`SELECT * FROM happy_agent_mesh_delegated_tasks
        WHERE agent_id = ${agentId} AND state = 'running' LIMIT 1`,
    );
    return delegatedTask(row);
}

/** Ended tasks whose outcome the node that handed them over has not acknowledged yet. */
export async function queryUnreportedDelegatedTasks(ctx: Context): Promise<StoredDelegatedTask[]> {
    const rows = await agentDatabaseRows<DelegatedRow>(
        ctx.db,
        sql`SELECT * FROM happy_agent_mesh_delegated_tasks
        WHERE state != 'running' AND reported = 0 ORDER BY finished_at`,
    );
    return rows.flatMap((row) => delegatedTask(row) ?? []);
}

export async function saveDelegatedTask(ctx: Context, task: StoredDelegatedTask): Promise<void> {
    await agentDatabaseRun(
        ctx.db,
        sql`INSERT INTO happy_agent_mesh_delegated_tasks (
            node_id, task_id, from_agent_id, agent_id, folder, state, answer, error, reported,
            created_at, finished_at
        ) VALUES (
            ${task.nodeId}, ${task.taskId}, ${task.fromAgentId}, ${task.agentId}, ${task.folder},
            ${task.state}, ${task.answer}, ${task.error}, ${task.reported ? 1 : 0},
            ${task.createdAt}, ${task.finishedAt}
        )
        ON CONFLICT(node_id, task_id) DO UPDATE SET
            state = excluded.state,
            answer = excluded.answer,
            error = excluded.error,
            reported = excluded.reported,
            finished_at = excluded.finished_at`,
    );
}
