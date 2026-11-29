import {
    agentDatabaseRows,
    agentDatabaseRun,
    type AgentModuleMigration,
} from "@slopus/happy-agent-base";
import { Value } from "@sinclair/typebox/value";
import type { Context } from "@steve.kite/stdlib";
import { sql } from "drizzle-orm";
import {
    comfyuiJobSchema,
    comfyuiRunSchema,
    type ComfyuiJob,
    type ComfyuiRun,
} from "../Comfyui.js";

export const comfyuiMigrations: readonly AgentModuleMigration[] = [
    [
        "001-comfyui-jobs",
        async (_ctx, database) => {
            // Jobs the agents of this node started, wherever they run.
            await agentDatabaseRun(
                database,
                sql`CREATE TABLE happy_agent_comfyui_jobs (
            job_id TEXT PRIMARY KEY,
            record TEXT NOT NULL,
            finished_at INTEGER
        )`,
            );
            // Workflows this node's ComfyUI runs, for this node or for the node that asked.
            await agentDatabaseRun(
                database,
                sql`CREATE TABLE happy_agent_comfyui_runs (
            node_id TEXT NOT NULL,
            job_id TEXT NOT NULL,
            record TEXT NOT NULL,
            finished_at INTEGER,
            PRIMARY KEY (node_id, job_id)
        )`,
            );
        },
    ],
];

interface Row {
    record: string;
}

function parse(record: string): unknown {
    try {
        return JSON.parse(record) as unknown;
    } catch {
        return undefined;
    }
}

/** Every job this node still remembers, oldest first. A row this build cannot read is skipped. */
export async function queryComfyuiJobs(ctx: Context): Promise<ComfyuiJob[]> {
    const rows = await agentDatabaseRows<Row>(
        ctx.db,
        sql`SELECT record FROM happy_agent_comfyui_jobs ORDER BY rowid`,
    );
    return rows.flatMap((row) => {
        const job = parse(row.record);
        return Value.Check(comfyuiJobSchema, job) ? [job] : [];
    });
}

export async function saveComfyuiJob(ctx: Context, job: ComfyuiJob): Promise<void> {
    await agentDatabaseRun(
        ctx.db,
        sql`INSERT INTO happy_agent_comfyui_jobs (job_id, record, finished_at)
        VALUES (${job.id}, ${JSON.stringify(job)}, ${job.finishedAt})
        ON CONFLICT(job_id) DO UPDATE SET
            record = excluded.record,
            finished_at = excluded.finished_at`,
    );
}

export async function deleteComfyuiJob(ctx: Context, jobId: string): Promise<void> {
    await agentDatabaseRun(
        ctx.db,
        sql`DELETE FROM happy_agent_comfyui_jobs WHERE job_id = ${jobId}`,
    );
}

/** Every run this node still remembers, oldest first. A row this build cannot read is skipped. */
export async function queryComfyuiRuns(ctx: Context): Promise<ComfyuiRun[]> {
    const rows = await agentDatabaseRows<Row>(
        ctx.db,
        sql`SELECT record FROM happy_agent_comfyui_runs ORDER BY rowid`,
    );
    return rows.flatMap((row) => {
        const run = parse(row.record);
        return Value.Check(comfyuiRunSchema, run) ? [run] : [];
    });
}

export async function saveComfyuiRun(ctx: Context, run: ComfyuiRun): Promise<void> {
    await agentDatabaseRun(
        ctx.db,
        sql`INSERT INTO happy_agent_comfyui_runs (node_id, job_id, record, finished_at)
        VALUES (${run.nodeId}, ${run.jobId}, ${JSON.stringify(run)}, ${run.finishedAt})
        ON CONFLICT(node_id, job_id) DO UPDATE SET
            record = excluded.record,
            finished_at = excluded.finished_at`,
    );
}

export async function deleteComfyuiRun(ctx: Context, nodeId: string, jobId: string): Promise<void> {
    await agentDatabaseRun(
        ctx.db,
        sql`DELETE FROM happy_agent_comfyui_runs
        WHERE node_id = ${nodeId} AND job_id = ${jobId}`,
    );
}
