import {
    agentDatabaseRows,
    agentDatabaseRun,
    type AgentModuleMigration,
} from "@slopus/happy-agent-base";
import type { Context } from "@steve.kite/stdlib";
import { sql } from "drizzle-orm";
import { readMeshNodeRecord, type MeshNodeRecord } from "../MeshNode.js";

export const meshMigrations: readonly AgentModuleMigration[] = [
    [
        "001-mesh-nodes",
        async (_ctx, database) => {
            await agentDatabaseRun(
                database,
                sql`CREATE TABLE happy_agent_mesh_nodes (
            node_id TEXT PRIMARY KEY,
            record_json TEXT,
            recorded_at INTEGER,
            last_online_at INTEGER
        )`,
            );
        },
    ],
];

/** What survives a restart about one configured peer. Link state itself is never stored. */
export interface StoredMeshNode {
    readonly nodeId: string;
    /** The last record the peer announced. */
    readonly record: MeshNodeRecord | null;
    readonly recordedAt: number | null;
    /** The last moment this daemon knew the peer was online. */
    readonly lastOnlineAt: number | null;
    /** Whether this computer lets that peer control it. Defaults to true for existing peers. */
    readonly peerControlsThis: boolean;
}

export async function queryMeshNodes(ctx: Context): Promise<StoredMeshNode[]> {
    const rows = await agentDatabaseRows<{
        node_id: string;
        record_json: string | null;
        recorded_at: number | null;
        last_online_at: number | null;
        peer_controls_this: number | null;
    }>(
        ctx.db,
        sql`SELECT node_id, record_json, recorded_at, last_online_at, peer_controls_this
        FROM happy_agent_mesh_nodes ORDER BY node_id`,
    );
    return rows.map((row) => {
        // A stored record this build cannot read is dropped; it never blocks a start.
        let record: MeshNodeRecord | null = null;
        if (row.record_json !== null) {
            try {
                record = readMeshNodeRecord(JSON.parse(row.record_json));
            } catch {
                record = null;
            }
        }
        return {
            nodeId: row.node_id,
            record,
            recordedAt: record === null ? null : row.recorded_at,
            lastOnlineAt: row.last_online_at,
            peerControlsThis: row.peer_controls_this !== 0,
        };
    });
}

export async function saveMeshNode(ctx: Context, node: StoredMeshNode): Promise<void> {
    await agentDatabaseRun(
        ctx.db,
        sql`INSERT INTO happy_agent_mesh_nodes (node_id, record_json, recorded_at, last_online_at, peer_controls_this)
        VALUES (
            ${node.nodeId},
            ${node.record === null ? null : JSON.stringify(node.record)},
            ${node.recordedAt},
            ${node.lastOnlineAt},
            ${node.peerControlsThis ? 1 : 0}
        )
        ON CONFLICT(node_id) DO UPDATE SET
            record_json = excluded.record_json,
            recorded_at = excluded.recorded_at,
            last_online_at = excluded.last_online_at`,
    );
}

export async function saveMeshNodeControl(
    ctx: Context,
    nodeId: string,
    peerControlsThis: boolean,
): Promise<void> {
    await agentDatabaseRun(
        ctx.db,
        sql`INSERT INTO happy_agent_mesh_nodes (node_id, record_json, recorded_at, last_online_at, peer_controls_this)
        VALUES (${nodeId}, NULL, NULL, NULL, ${peerControlsThis ? 1 : 0})
        ON CONFLICT(node_id) DO UPDATE SET
            peer_controls_this = excluded.peer_controls_this`,
    );
}

export async function deleteMeshNode(ctx: Context, nodeId: string): Promise<void> {
    await agentDatabaseRun(
        ctx.db,
        sql`DELETE FROM happy_agent_mesh_nodes WHERE node_id = ${nodeId}`,
    );
}
