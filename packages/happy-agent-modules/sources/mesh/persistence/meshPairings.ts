import {
    agentDatabaseRows,
    agentDatabaseRun,
    type AgentModuleMigration,
} from "@slopus/happy-agent-base";
import type { Context } from "@steve.kite/stdlib";
import { sql } from "drizzle-orm";

export const meshPairingMigrations: readonly AgentModuleMigration[] = [
    [
        "002-mesh-pairings",
        async (_ctx, database) => {
            await agentDatabaseRun(
                database,
                sql`CREATE TABLE happy_agent_mesh_pairings (
            node_id TEXT PRIMARY KEY,
            role TEXT NOT NULL,
            paired_at INTEGER NOT NULL
        )`,
            );
        },
    ],
];

/**
 * One peer that was joined through an invitation. `accept` is the side that invited and is
 * dialed; `connect` is the side that joined and dials. The pair token and the address are not
 * here: they live in the daemon's own `[peer_messaging]` settings, where the link reads them.
 */
export interface StoredMeshPairing {
    readonly nodeId: string;
    readonly role: "accept" | "connect";
    readonly pairedAt: number;
}

export async function queryMeshPairings(ctx: Context): Promise<StoredMeshPairing[]> {
    const rows = await agentDatabaseRows<{ node_id: string; role: string; paired_at: number }>(
        ctx.db,
        sql`SELECT node_id, role, paired_at FROM happy_agent_mesh_pairings ORDER BY node_id`,
    );
    // A role a later build wrote is not this build's to interpret; the peer itself stays.
    return rows.flatMap((row) =>
        row.role === "accept" || row.role === "connect"
            ? [{ nodeId: row.node_id, role: row.role, pairedAt: row.paired_at }]
            : [],
    );
}

export async function saveMeshPairing(ctx: Context, pairing: StoredMeshPairing): Promise<void> {
    await agentDatabaseRun(
        ctx.db,
        sql`INSERT INTO happy_agent_mesh_pairings (node_id, role, paired_at)
        VALUES (${pairing.nodeId}, ${pairing.role}, ${pairing.pairedAt})
        ON CONFLICT(node_id) DO UPDATE SET
            role = excluded.role,
            paired_at = excluded.paired_at`,
    );
}

export async function deleteMeshPairing(ctx: Context, nodeId: string): Promise<void> {
    await agentDatabaseRun(
        ctx.db,
        sql`DELETE FROM happy_agent_mesh_pairings WHERE node_id = ${nodeId}`,
    );
}
