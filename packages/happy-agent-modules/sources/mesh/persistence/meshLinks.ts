import {
    agentDatabaseRows,
    agentDatabaseRun,
    type AgentModuleMigration,
} from "@slopus/happy-agent-base";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { Context } from "@steve.kite/stdlib";
import { sql } from "drizzle-orm";
import { peerNodeIdSchema } from "../../config/index.js";
import { linkWantSchema, type LinkWant, type MeshLinksPending } from "../MeshNode.js";

const waitingForSchema = Type.Array(peerNodeIdSchema, { minItems: 1, maxItems: 2 });

export const meshLinksMigrations: readonly AgentModuleMigration[] = [
    [
        "003-mesh-links",
        async (_ctx, database) => {
            const columns = await agentDatabaseRows<{ name: string }>(
                database,
                sql`PRAGMA table_info(happy_agent_mesh_nodes)`,
            );
            if (!columns.some((column) => column.name === "peer_controls_this")) {
                await agentDatabaseRun(
                    database,
                    sql`ALTER TABLE happy_agent_mesh_nodes
                        ADD COLUMN peer_controls_this INTEGER NOT NULL DEFAULT 1`,
                );
            }
            await agentDatabaseRun(
                database,
                sql`CREATE TABLE IF NOT EXISTS happy_agent_mesh_pending_links (
                    pair_a TEXT NOT NULL,
                    pair_b TEXT NOT NULL,
                    want TEXT NOT NULL,
                    waiting_for_json TEXT NOT NULL,
                    updated_at INTEGER NOT NULL,
                    PRIMARY KEY (pair_a, pair_b)
                )`,
            );
        },
    ],
];

/** Canonical ordering for a pair of node IDs so `(a, b)` and `(b, a)` share one row. */
export function canonicalLinkPair(
    a: string,
    b: string,
    want: LinkWant,
): { readonly a: string; readonly b: string; readonly want: LinkWant; readonly swapped: boolean } {
    if (a <= b) return { a, b, want, swapped: false };
    const flipped: LinkWant =
        want === "aControlsB" ? "bControlsA" : want === "bControlsA" ? "aControlsB" : want;
    return { a: b, b: a, want: flipped, swapped: true };
}

export function pendingLinkKey(a: string, b: string): string {
    return a <= b ? `${a}\0${b}` : `${b}\0${a}`;
}

export interface StoredPendingMeshLink extends MeshLinksPending {
    readonly updatedAt: number;
}

export async function queryPendingMeshLinks(ctx: Context): Promise<StoredPendingMeshLink[]> {
    const rows = await agentDatabaseRows<{
        pair_a: string;
        pair_b: string;
        want: string;
        waiting_for_json: string;
        updated_at: number;
    }>(
        ctx.db,
        sql`SELECT pair_a, pair_b, want, waiting_for_json, updated_at
            FROM happy_agent_mesh_pending_links
            ORDER BY pair_a, pair_b`,
    );
    const out: StoredPendingMeshLink[] = [];
    for (const row of rows) {
        if (!Value.Check(linkWantSchema, row.want)) continue;
        let waitingFor: unknown;
        try {
            waitingFor = JSON.parse(row.waiting_for_json);
        } catch {
            continue;
        }
        if (!Value.Check(waitingForSchema, waitingFor)) continue;
        out.push({
            a: row.pair_a,
            b: row.pair_b,
            want: row.want,
            waitingFor,
            updatedAt: row.updated_at,
        });
    }
    return out;
}

export async function savePendingMeshLink(
    ctx: Context,
    pending: StoredPendingMeshLink,
): Promise<void> {
    const canonical = canonicalLinkPair(pending.a, pending.b, pending.want);
    await agentDatabaseRun(
        ctx.db,
        sql`INSERT INTO happy_agent_mesh_pending_links
            (pair_a, pair_b, want, waiting_for_json, updated_at)
            VALUES (
                ${canonical.a},
                ${canonical.b},
                ${canonical.want},
                ${JSON.stringify([...pending.waitingFor].sort())},
                ${pending.updatedAt}
            )
            ON CONFLICT(pair_a, pair_b) DO UPDATE SET
                want = excluded.want,
                waiting_for_json = excluded.waiting_for_json,
                updated_at = excluded.updated_at`,
    );
}

export async function deletePendingMeshLink(ctx: Context, a: string, b: string): Promise<void> {
    const [pairA, pairB] = a <= b ? [a, b] : [b, a];
    await agentDatabaseRun(
        ctx.db,
        sql`DELETE FROM happy_agent_mesh_pending_links
            WHERE pair_a = ${pairA} AND pair_b = ${pairB}`,
    );
}
