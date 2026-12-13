import {
    agentDatabaseRows,
    agentDatabaseRun,
    type AgentModuleMigration,
} from "@slopus/happy-agent-base";
import { Value } from "@sinclair/typebox/value";
import type { Context } from "@steve.kite/stdlib";
import { sql } from "drizzle-orm";
import {
    meshTransferFileSchema,
    meshTransferSchema,
    type MeshTransfer,
    type MeshTransferFile,
} from "../MeshTransfer.js";

export const meshTransfersMigrations: readonly AgentModuleMigration[] = [
    [
        "001-mesh-transfers",
        async (_ctx, database) => {
            await agentDatabaseRun(
                database,
                sql`CREATE TABLE happy_agent_mesh_transfers (
            id TEXT PRIMARY KEY,
            direction TEXT NOT NULL,
            node_id TEXT NOT NULL,
            source TEXT NOT NULL,
            requested_destination TEXT,
            destination TEXT,
            kind TEXT,
            if_exists TEXT NOT NULL,
            state TEXT NOT NULL,
            error TEXT,
            files_done INTEGER NOT NULL,
            files_failed INTEGER NOT NULL,
            files_total INTEGER NOT NULL,
            bytes_done INTEGER NOT NULL,
            bytes_total INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            finished_at INTEGER
        )`,
            );
            await agentDatabaseRun(
                database,
                sql`CREATE TABLE happy_agent_mesh_transfer_files (
            transfer_id TEXT NOT NULL,
            path TEXT NOT NULL,
            destination TEXT,
            size INTEGER NOT NULL,
            sha256 TEXT,
            status TEXT NOT NULL,
            error TEXT,
            PRIMARY KEY (transfer_id, path)
        )`,
            );
        },
    ],
    [
        "002-mesh-transfers-offered",
        async (_ctx, database) => {
            const columns = await agentDatabaseRows<{ name: string }>(
                database,
                sql`PRAGMA table_info(happy_agent_mesh_transfers)`,
            );
            if (!columns.some((column) => column.name === "offered_by_this_node")) {
                await agentDatabaseRun(
                    database,
                    sql`ALTER TABLE happy_agent_mesh_transfers ADD COLUMN offered_by_this_node INTEGER NOT NULL DEFAULT 0`,
                );
            }
        },
    ],
];

/** A transfer as it is stored: the public record and the destination folder that was asked for. */
export interface StoredMeshTransfer {
    readonly transfer: MeshTransfer;
    /** The folder asked for on the node that writes, or `null` for its inbox. */
    readonly requestedDestination: string | null;
    /** Whether this node itself started and offered the outgoing transfer via `transfer.offer`. */
    readonly offeredByThisNode: boolean;
}

interface TransferRow {
    id: string;
    direction: string;
    node_id: string;
    source: string;
    requested_destination: string | null;
    destination: string | null;
    kind: string | null;
    if_exists: string;
    state: string;
    error: string | null;
    files_done: number;
    files_failed: number;
    files_total: number;
    bytes_done: number;
    bytes_total: number;
    created_at: number;
    updated_at: number;
    finished_at: number | null;
    offered_by_this_node: number;
}

/** Every stored transfer, newest first. A row this build cannot read is left out. */
export async function queryMeshTransfers(ctx: Context): Promise<StoredMeshTransfer[]> {
    const rows = await agentDatabaseRows<TransferRow>(
        ctx.db,
        sql`SELECT * FROM happy_agent_mesh_transfers ORDER BY created_at DESC, id DESC`,
    );
    return rows.flatMap((row) => {
        const transfer = {
            id: row.id,
            direction: row.direction,
            nodeId: row.node_id,
            source: row.source,
            destination: row.destination,
            kind: row.kind,
            ifExists: row.if_exists,
            state: row.state,
            error: row.error,
            filesDone: row.files_done,
            filesFailed: row.files_failed,
            filesTotal: row.files_total,
            bytesDone: row.bytes_done,
            bytesTotal: row.bytes_total,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
            finishedAt: row.finished_at,
        };
        return Value.Check(meshTransferSchema, transfer)
            ? [
                  {
                      transfer,
                      requestedDestination: row.requested_destination,
                      offeredByThisNode: row.offered_by_this_node === 1,
                  },
              ]
            : [];
    });
}

export async function saveMeshTransfer(ctx: Context, stored: StoredMeshTransfer): Promise<void> {
    const { transfer } = stored;
    const offered = stored.offeredByThisNode ? 1 : 0;
    await agentDatabaseRun(
        ctx.db,
        sql`INSERT INTO happy_agent_mesh_transfers (
            id, direction, node_id, source, requested_destination, destination, kind, if_exists,
            state, error, files_done, files_failed, files_total, bytes_done, bytes_total,
            created_at, updated_at, finished_at, offered_by_this_node
        ) VALUES (
            ${transfer.id}, ${transfer.direction}, ${transfer.nodeId}, ${transfer.source},
            ${stored.requestedDestination}, ${transfer.destination}, ${transfer.kind},
            ${transfer.ifExists}, ${transfer.state}, ${transfer.error}, ${transfer.filesDone},
            ${transfer.filesFailed}, ${transfer.filesTotal}, ${transfer.bytesDone},
            ${transfer.bytesTotal}, ${transfer.createdAt}, ${transfer.updatedAt},
            ${transfer.finishedAt}, ${offered}
        )
        ON CONFLICT(id) DO UPDATE SET
            destination = excluded.destination,
            kind = excluded.kind,
            state = excluded.state,
            error = excluded.error,
            files_done = excluded.files_done,
            files_failed = excluded.files_failed,
            files_total = excluded.files_total,
            bytes_done = excluded.bytes_done,
            bytes_total = excluded.bytes_total,
            updated_at = excluded.updated_at,
            finished_at = excluded.finished_at`,
    );
}

/** Forget a transfer and what became of its files. */
export async function deleteMeshTransfer(ctx: Context, transferId: string): Promise<void> {
    await agentDatabaseRun(
        ctx.db,
        sql`DELETE FROM happy_agent_mesh_transfer_files WHERE transfer_id = ${transferId}`,
    );
    await agentDatabaseRun(
        ctx.db,
        sql`DELETE FROM happy_agent_mesh_transfers WHERE id = ${transferId}`,
    );
}

/** Record what became of one file; a later record for the same file replaces the earlier one. */
export async function saveMeshTransferFile(
    ctx: Context,
    transferId: string,
    file: MeshTransferFile,
): Promise<void> {
    await agentDatabaseRun(
        ctx.db,
        sql`INSERT INTO happy_agent_mesh_transfer_files (
            transfer_id, path, destination, size, sha256, status, error
        ) VALUES (
            ${transferId}, ${file.path}, ${file.destination}, ${file.size}, ${file.sha256},
            ${file.status}, ${file.error}
        )
        ON CONFLICT(transfer_id, path) DO UPDATE SET
            destination = excluded.destination,
            size = excluded.size,
            sha256 = excluded.sha256,
            status = excluded.status,
            error = excluded.error`,
    );
}

/** The files of a transfer in the order they finished, `limit` of them from `offset`. */
export async function queryMeshTransferFiles(
    ctx: Context,
    transferId: string,
    offset: number,
    limit: number,
): Promise<MeshTransferFile[]> {
    const rows = await agentDatabaseRows<{
        path: string;
        destination: string | null;
        size: number;
        sha256: string | null;
        status: string;
        error: string | null;
    }>(
        ctx.db,
        sql`SELECT path, destination, size, sha256, status, error
        FROM happy_agent_mesh_transfer_files
        WHERE transfer_id = ${transferId}
        ORDER BY rowid LIMIT ${limit} OFFSET ${offset}`,
    );
    return rows.flatMap((row) => {
        const file = { ...row };
        return Value.Check(meshTransferFileSchema, file) ? [file] : [];
    });
}

/** How many files of a transfer have a record. */
export async function countMeshTransferFiles(ctx: Context, transferId: string): Promise<number> {
    const rows = await agentDatabaseRows<{ count: number }>(
        ctx.db,
        sql`SELECT COUNT(*) AS count FROM happy_agent_mesh_transfer_files
        WHERE transfer_id = ${transferId}`,
    );
    return rows[0]?.count ?? 0;
}
