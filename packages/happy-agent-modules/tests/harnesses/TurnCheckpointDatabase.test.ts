import { agentDatabaseRun } from "@slopus/happy-agent-base";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";

import {
    isHarnessAgentCapabilities,
    isHarnessModuleForkResult,
    isHarnessModuleRedoResult,
    isHarnessModuleRewindRequest,
    isHarnessModuleRewindResult,
    type HarnessBranchStateRecord,
    type HarnessTurnCheckpointRecord,
} from "../../sources/harnesses/HarnessTypes.js";
import {
    harnessCheckpointMigrations,
    TurnCheckpointDatabase,
} from "../../sources/harnesses/persistence/TurnCheckpointDatabase.js";
import { moduleDatabase } from "../support/moduleDatabase.js";

const SHA_0 = "0".repeat(40);
const SHA_1 = "1".repeat(40);
const SHA_2 = "2".repeat(40);
const SHA_3 = "3".repeat(40);
const SHA_PRE_REWIND = "a".repeat(40);
const SHA_OTHER_WS = "f".repeat(40);

function makeCheckpoint(
    overrides: Partial<HarnessTurnCheckpointRecord> & {
        readonly checkpointId: string;
        readonly agentId: string;
        readonly turnIndex: number;
    },
): HarnessTurnCheckpointRecord {
    return {
        createdAt: 1_700_000_000_000 + overrides.turnIndex * 1_000,
        isRewound: false,
        ...overrides,
    };
}

describe("TurnCheckpointDatabase", () => {
    const databases: ReturnType<typeof moduleDatabase>[] = [];

    async function createDb(name: string) {
        const db = moduleDatabase(harnessCheckpointMigrations, name);
        databases.push(db);
        await db.ready;
        return { db, store: new TurnCheckpointDatabase() };
    }

    afterEach(() => {
        for (const db of databases.splice(0)) {
            db.close();
        }
    });

    it("applies migrations idempotently without losing stored rows", async () => {
        const { db, store } = await createDb("turn-checkpoint-idempotent");
        const cp = makeCheckpoint({
            checkpointId: "cp-0",
            agentId: "agent-1",
            turnIndex: 0,
            workspaceId: "ws-1",
            workspaceSnapshotTreeSha: SHA_0,
            harnessId: "claude_code",
            harnessType: "claude-code",
            nativeSessionId: "sess-1",
            nativeUserMessageId: "msg-u-0",
            nativeTurnEndId: "msg-a-0",
        });
        await store.insertCheckpoint(db.context, cp);

        // Re-running every migration must succeed idempotently
        for (const [, migrate] of harnessCheckpointMigrations) {
            await migrate(db.context, db.database);
        }

        expect(await store.getCheckpoint(db.context, "agent-1", "cp-0")).toEqual(cp);
    });

    it("inserts, retrieves by ID or turnIndex, lists in turnIndex ASC order, isolates agents, and clones returned objects", async () => {
        const { db, store } = await createDb("turn-checkpoint-crud");

        const cp2 = makeCheckpoint({
            checkpointId: "cp-2",
            agentId: "agent-1",
            turnIndex: 2,
            parentCheckpointId: "cp-1",
            branchId: "branch-main",
            runId: "run-2",
            userMessageId: "user-2",
            assistantMessageId: "asst-2",
            workspaceId: "ws-1",
            workspaceSnapshotTreeSha: SHA_2,
            harnessId: "codex_cli",
            harnessType: "codex-cli",
            nativeSessionId: "thread-1",
            nativeTurnEndId: "turn-2",
        });
        const cp0 = makeCheckpoint({
            checkpointId: "cp-0",
            agentId: "agent-1",
            turnIndex: 0,
            branchId: "branch-main",
            workspaceId: "ws-1",
            workspaceSnapshotTreeSha: SHA_0,
        });
        const cp1 = makeCheckpoint({
            checkpointId: "cp-1",
            agentId: "agent-1",
            turnIndex: 1,
            parentCheckpointId: "cp-0",
            branchId: "branch-main",
            workspaceId: "ws-1",
            workspaceSnapshotTreeSha: SHA_1,
            forkedFromSessionId: "parent-sess-0",
        });
        const otherAgentCp = makeCheckpoint({
            checkpointId: "cp-0",
            agentId: "agent-2",
            turnIndex: 0,
            workspaceId: "ws-2",
            workspaceSnapshotTreeSha: SHA_OTHER_WS,
        });

        // Insert out of turn order
        await store.insertCheckpoint(db.context, cp2);
        await store.insertCheckpoint(db.context, cp0);
        await store.insertCheckpoint(db.context, cp1);
        await store.insertCheckpoint(db.context, otherAgentCp);

        expect(await store.listCheckpoints(db.context, "agent-1")).toEqual([cp0, cp1, cp2]);
        expect(await store.getCheckpoint(db.context, "agent-1", "cp-1")).toEqual(cp1);
        expect(await store.getCheckpointByTurnIndex(db.context, "agent-1", 2)).toEqual(cp2);
        expect(await store.getCheckpoint(db.context, "agent-1", "missing")).toBeUndefined();
        expect(await store.getCheckpointByTurnIndex(db.context, "agent-1", 99)).toBeUndefined();
        expect(await store.getCheckpoint(db.context, "agent-2", "cp-0")).toEqual(otherAgentCp);
        expect(await store.getCheckpoint(db.context, "agent-2", "cp-1")).toBeUndefined();

        // Duplicate (agentId, checkpointId) is rejected
        await expect(store.insertCheckpoint(db.context, cp0)).rejects.toThrow();

        // Returned objects are cloned so caller mutations cannot leak
        const readOnce = await store.getCheckpoint(db.context, "agent-1", "cp-0");
        expect(readOnce).toBeDefined();
        (readOnce as { isRewound: boolean }).isRewound = true;
        expect((await store.getCheckpoint(db.context, "agent-1", "cp-0"))?.isRewound).toBe(false);
    });

    it("supports non-destructive soft-revert (markRewoundAfter / setRewoundRange), redo restoration, and diverging tail discard", async () => {
        const { db, store } = await createDb("turn-checkpoint-rewind-redo");

        for (let i = 0; i < 4; i += 1) {
            await store.insertCheckpoint(
                db.context,
                makeCheckpoint({
                    checkpointId: `cp-${i}`,
                    agentId: "agent-1",
                    turnIndex: i,
                    workspaceId: "ws-1",
                    workspaceSnapshotTreeSha: String(i).repeat(40),
                }),
            );
        }
        await store.insertCheckpoint(
            db.context,
            makeCheckpoint({
                checkpointId: "other-cp-2",
                agentId: "agent-2",
                turnIndex: 2,
                workspaceId: "ws-1",
                workspaceSnapshotTreeSha: SHA_OTHER_WS,
            }),
        );

        // Soft-rewind agent-1 to turn 1 -> turns 2 and 3 become isRewound: true
        expect(await store.markRewoundAfter(db.context, "agent-1", 1)).toBe(2);
        const afterRewind = await store.listCheckpoints(db.context, "agent-1");
        expect(afterRewind.map((c) => [c.turnIndex, c.isRewound])).toEqual([
            [0, false],
            [1, false],
            [2, true],
            [3, true],
        ]);

        // Filtered active-only listing hides soft-rewound tail
        const activeOnly = await store.listCheckpoints(db.context, "agent-1", {
            includeRewound: false,
        });
        expect(activeOnly.map((c) => c.turnIndex)).toEqual([0, 1]);

        // Idempotent second call changes 0 rows
        expect(await store.setRewoundRange(db.context, "agent-1", 1)).toBe(0);

        // Redo back to turn 3 restores turns 2 and 3 to isRewound: false
        expect(await store.setRewoundRange(db.context, "agent-1", 3)).toBe(2);
        expect(
            (await store.listCheckpoints(db.context, "agent-1")).map((c) => [
                c.turnIndex,
                c.isRewound,
            ]),
        ).toEqual([
            [0, false],
            [1, false],
            [2, false],
            [3, false],
        ]);

        // Rewind before turn 0 (-1) marks all 4 turns rewound
        expect(await store.setRewoundRange(db.context, "agent-1", -1)).toBe(4);
        expect(
            (await store.listCheckpoints(db.context, "agent-1", { includeRewound: false })).length,
        ).toBe(0);

        // Rewind to turn 1, then discard rewound tail when a new turn diverges
        expect(await store.setRewoundRange(db.context, "agent-1", 1)).toBe(2);
        await store.deleteRewoundCheckpoints(db.context, "agent-1");
        expect(
            (await store.listCheckpoints(db.context, "agent-1")).map((c) => c.turnIndex),
        ).toEqual([0, 1]);

        // Other agent's checkpoints were completely unaffected
        expect(await store.getCheckpoint(db.context, "agent-2", "other-cp-2")).toMatchObject({
            isRewound: false,
        });
    });

    it("upserts and reads branch state, lists referenced workspace tree SHAs including redo snapshots, and cleans up on deleteAgent", async () => {
        const { db, store } = await createDb("turn-checkpoint-branch-gc");

        expect(await store.getBranchState(db.context, "agent-1")).toBeUndefined();

        await store.insertCheckpoint(
            db.context,
            makeCheckpoint({
                checkpointId: "cp-0",
                agentId: "agent-1",
                turnIndex: 0,
                workspaceId: "ws-1",
                workspaceSnapshotTreeSha: SHA_0,
            }),
        );
        await store.insertCheckpoint(
            db.context,
            makeCheckpoint({
                checkpointId: "cp-1",
                agentId: "agent-1",
                turnIndex: 1,
                workspaceId: "ws-1",
                workspaceSnapshotTreeSha: SHA_1,
            }),
        );
        await store.insertCheckpoint(
            db.context,
            makeCheckpoint({
                checkpointId: "cp-other",
                agentId: "agent-2",
                turnIndex: 0,
                workspaceId: "ws-2",
                workspaceSnapshotTreeSha: SHA_OTHER_WS,
            }),
        );

        // Initial branch state with redo pointer, monotonic historyHighWaterPosition, and pre-rewind snapshot (no explicit workspaceId on branch state -> resolved via agent checkpoints)
        const state1: HarnessBranchStateRecord = {
            agentId: "agent-1",
            activeTurnIndex: 0,
            activeCheckpointId: "cp-0",
            redoTargetCheckpointId: "cp-1",
            preRewindSnapshotTreeSha: SHA_PRE_REWIND,
            historyHighWaterPosition: 3,
            updatedAt: 1_700_000_010_000,
        };
        await store.upsertBranchState(db.context, state1);
        expect(await store.getBranchState(db.context, "agent-1")).toEqual(state1);

        // listReferencedTreeShas includes BOTH checkpoint SHAs and the active preRewindSnapshotTreeSha for ws-1
        const referenced = await store.listReferencedTreeShas(db.context, "ws-1");
        expect([...referenced].sort()).toEqual([SHA_0, SHA_1, SHA_PRE_REWIND].sort());

        // Agent 3 with branch state explicitly referencing ws-1 (even with 0 checkpoints) also contributes its preRewindSnapshotTreeSha
        const state3: HarnessBranchStateRecord = {
            agentId: "agent-3",
            activeTurnIndex: -1,
            preRewindSnapshotTreeSha: SHA_3,
            workspaceId: "ws-1",
            updatedAt: 1_700_000_011_000,
        };
        await store.upsertBranchState(db.context, state3);
        expect([...(await store.listReferencedTreeShas(db.context, "ws-1"))].sort()).toEqual(
            [SHA_0, SHA_1, SHA_3, SHA_PRE_REWIND].sort(),
        );

        // If an agent with old ws-1 checkpoints now has branch state explicitly scoped to ws-2,
        // its ws-2 preRewindSnapshotTreeSha must NOT leak into ws-1's referenced SHAs
        const movedBranchState: HarnessBranchStateRecord = {
            agentId: "agent-1",
            activeTurnIndex: 0,
            activeCheckpointId: "cp-0",
            preRewindSnapshotTreeSha: SHA_2,
            workspaceId: "ws-2",
            updatedAt: 1_700_000_015_000,
        };
        await store.upsertBranchState(db.context, movedBranchState);
        expect([...(await store.listReferencedTreeShas(db.context, "ws-1"))].sort()).toEqual(
            [SHA_0, SHA_1, SHA_3].sort(),
        );
        expect([...(await store.listReferencedTreeShas(db.context, "ws-2"))].sort()).toEqual(
            [SHA_2, SHA_OTHER_WS].sort(),
        );

        // Upsert clears optional redo fields cleanly
        const state1Cleared: HarnessBranchStateRecord = {
            agentId: "agent-1",
            activeTurnIndex: 1,
            activeCheckpointId: "cp-1",
            workspaceId: "ws-1",
            updatedAt: 1_700_000_020_000,
        };
        await store.upsertBranchState(db.context, state1Cleared);
        expect(await store.getBranchState(db.context, "agent-1")).toEqual(state1Cleared);
        expect([...(await store.listReferencedTreeShas(db.context, "ws-1"))].sort()).toEqual(
            [SHA_0, SHA_1, SHA_3].sort(),
        );

        // deleteAgent removes both checkpoints and branch state for agent-1, keeping agent-2 and agent-3 intact
        await store.deleteAgent(db.context, "agent-1");
        expect(await store.listCheckpoints(db.context, "agent-1")).toEqual([]);
        expect(await store.getBranchState(db.context, "agent-1")).toBeUndefined();
        expect([...(await store.listReferencedTreeShas(db.context, "ws-1"))]).toEqual([SHA_3]);
        expect([...(await store.listReferencedTreeShas(db.context, "ws-2"))]).toEqual([
            SHA_OTHER_WS,
        ]);
    });

    it("rejects invalid TypeBox writes and detects corrupted JSON or index-column disagreement on read", async () => {
        const { db, store } = await createDb("turn-checkpoint-validation");

        // Invalid checkpoint writes
        await expect(
            store.insertCheckpoint(db.context, {
                checkpointId: "cp-bad-sha",
                agentId: "agent-1",
                turnIndex: 0,
                createdAt: 1_000,
                isRewound: false,
                workspaceSnapshotTreeSha: "not-a-valid-sha",
            }),
        ).rejects.toThrow();

        await expect(
            store.insertCheckpoint(db.context, {
                checkpointId: "cp-extra-field",
                agentId: "agent-1",
                turnIndex: 0,
                createdAt: 1_000,
                isRewound: false,
                unexpected: true,
            } as unknown as HarnessTurnCheckpointRecord),
        ).rejects.toThrow();

        // Invalid branch state writes
        await expect(
            store.upsertBranchState(db.context, {
                agentId: "agent-1",
                activeTurnIndex: -2,
                updatedAt: 1_000,
            }),
        ).rejects.toThrow();

        // Insert valid checkpoint & branch state, then corrupt indexed column to disagree with record_json
        await store.insertCheckpoint(
            db.context,
            makeCheckpoint({
                checkpointId: "cp-mismatch",
                agentId: "agent-1",
                turnIndex: 0,
                workspaceId: "ws-1",
                workspaceSnapshotTreeSha: SHA_0,
            }),
        );
        await agentDatabaseRun(
            db.database,
            sql`UPDATE happy_agent_harness_turn_checkpoints
                SET is_rewound = 1
                WHERE agent_id = 'agent-1' AND checkpoint_id = 'cp-mismatch'`,
        );
        await expect(store.getCheckpoint(db.context, "agent-1", "cp-mismatch")).rejects.toThrow(
            /disagree/u,
        );

        // Corrupt record_json to invalid JSON
        await agentDatabaseRun(
            db.database,
            sql`UPDATE happy_agent_harness_turn_checkpoints
                SET record_json = '{not valid json'
                WHERE agent_id = 'agent-1' AND checkpoint_id = 'cp-mismatch'`,
        );
        await expect(store.listCheckpoints(db.context, "agent-1")).rejects.toThrow(/invalid JSON/u);

        // Corrupt branch state indexed column to disagree with record_json
        await store.upsertBranchState(db.context, {
            agentId: "agent-2",
            activeTurnIndex: 2,
            activeCheckpointId: "cp-2",
            updatedAt: 1_000,
        });
        await agentDatabaseRun(
            db.database,
            sql`UPDATE happy_agent_harness_branch_state
                SET active_turn_index = 99
                WHERE agent_id = 'agent-2'`,
        );
        await expect(store.getBranchState(db.context, "agent-2")).rejects.toThrow(/disagree/u);

        // Corrupt referenced SHA column directly in SQLite
        await agentDatabaseRun(
            db.database,
            sql`UPDATE happy_agent_harness_turn_checkpoints
                SET workspace_snapshot_tree_sha = 'corrupt-sha'
                WHERE agent_id = 'agent-1' AND checkpoint_id = 'cp-mismatch'`,
        );
        await expect(store.listReferencedTreeShas(db.context, "ws-1")).rejects.toThrow(
            /invalid referenced tree SHA/u,
        );
    });

    it("composes inside caller transactions and validates closed HarnessTypes schemas", async () => {
        const { db, store } = await createDb("turn-checkpoint-tx-and-schemas");

        const cp0 = makeCheckpoint({
            checkpointId: "cp-tx-0",
            agentId: "agent-tx",
            turnIndex: 0,
            workspaceId: "ws-tx",
            workspaceSnapshotTreeSha: SHA_0,
        });
        const cp1 = makeCheckpoint({
            checkpointId: "cp-tx-1",
            agentId: "agent-tx",
            turnIndex: 1,
            workspaceId: "ws-tx",
            workspaceSnapshotTreeSha: SHA_1,
        });

        await db.context.inTx(async (txCtx) => {
            await store.insertCheckpoint(txCtx, cp0);
            await store.insertCheckpoint(txCtx, cp1);
            await store.markRewoundAfter(txCtx, "agent-tx", 0);
            await store.upsertBranchState(txCtx, {
                agentId: "agent-tx",
                activeTurnIndex: 0,
                activeCheckpointId: "cp-tx-0",
                redoTargetCheckpointId: "cp-tx-1",
                preRewindSnapshotTreeSha: SHA_PRE_REWIND,
                workspaceId: "ws-tx",
                updatedAt: 1_700_000_050_000,
            });
        });

        expect(await store.getCheckpointByTurnIndex(db.context, "agent-tx", 1)).toMatchObject({
            checkpointId: "cp-tx-1",
            isRewound: true,
        });
        expect(await store.getBranchState(db.context, "agent-tx")).toMatchObject({
            activeTurnIndex: 0,
            redoTargetCheckpointId: "cp-tx-1",
        });

        // If a new active turn at turnIndex 1 coexists with a rewound turn 1, getCheckpointByTurnIndex prefers active
        const cp1Active = makeCheckpoint({
            checkpointId: "cp-tx-1-branch-b",
            agentId: "agent-tx",
            turnIndex: 1,
            branchId: "branch-b",
            workspaceId: "ws-tx",
            workspaceSnapshotTreeSha: SHA_2,
        });
        await store.insertCheckpoint(db.context, cp1Active);
        expect(await store.getCheckpointByTurnIndex(db.context, "agent-tx", 1)).toEqual(cp1Active);

        // Closed TypeBox schema validation checks
        expect(
            isHarnessAgentCapabilities({
                steering: "live",
                compaction: "native",
                rewind: {
                    conversation: true,
                    files: true,
                    fileCoverage: "harness_tracked_tools",
                    dryRun: true,
                },
                fork: true,
                redo: true,
                nativeCommands: true,
                externalSessions: true,
            }),
        ).toBe(true);
        expect(
            isHarnessAgentCapabilities({
                steering: "live",
                compaction: "native",
                rewind: {
                    conversation: true,
                    files: true,
                    fileCoverage: "harness_tracked_tools",
                    dryRun: true,
                },
                fork: true,
                redo: true,
                nativeCommands: true,
                externalSessions: true,
                extra: "rejected",
            }),
        ).toBe(false);
        expect(
            isHarnessModuleRewindRequest({
                targetCheckpointId: "cp-tx-0",
                scope: "both",
                dryRun: true,
            }),
        ).toBe(true);
        expect(
            isHarnessModuleRewindResult({
                ok: true,
                canRewind: true,
                dryRun: false,
                targetCheckpointId: "cp-tx-0",
                activeTurnIndex: 0,
                filesChanged: ["src/index.ts"],
                insertions: 4,
                deletions: 2,
                skippedLinks: 0,
                fileCoverage: "workspace_snapshot",
                conversationRewound: true,
                filesRewound: true,
                canRedo: true,
                preRewindSnapshotTreeSha: SHA_PRE_REWIND,
            }),
        ).toBe(true);
        expect(
            isHarnessModuleRedoResult({
                ok: true,
                restoredCheckpointId: "cp-tx-1",
                activeTurnIndex: 1,
                filesChanged: ["src/index.ts"],
                insertions: 2,
                deletions: 4,
                skippedLinks: 0,
                conversationRestored: true,
                filesRestored: true,
            }),
        ).toBe(true);
        expect(
            isHarnessModuleForkResult({
                agentId: "agent-forked",
                sourceAgentId: "agent-tx",
                upToCheckpointId: "cp-tx-0",
                nativeSessionId: "sess-forked",
                inheritsFileHistory: false,
            }),
        ).toBe(true);
    });

    it("persists, clones, validates, and deletes durable initialContext seeds via migration 002", async () => {
        const { db, store } = await createDb("turn-checkpoint-initial-context");

        expect(await store.getInitialContext(db.context, "agent-seed")).toBeUndefined();

        const seed = [
            { role: "user" as const, content: [{ type: "text" as const, text: "seed prompt" }] },
            {
                role: "assistant" as const,
                content: [{ type: "text" as const, text: "seed reply" }],
            },
        ];
        await store.setInitialContext(db.context, "agent-seed", seed, 1_700_000_000_000);
        const loaded = await store.getInitialContext(db.context, "agent-seed");
        expect(loaded).toEqual(seed);

        // Mutating returned array/objects must not leak into stored state.
        (loaded as unknown as Array<{ role: string }>)[0]!.role = "mutated";
        expect(await store.getInitialContext(db.context, "agent-seed")).toEqual(seed);

        // Rejects invalid TypeBox message shapes on write.
        await expect(
            store.setInitialContext(db.context, "agent-seed", [
                { role: "user", content: [{ type: "tool_call_request", name: "Bash" }] },
            ]),
        ).rejects.toThrow(/Invalid initial context/u);

        // Detects corrupted stored JSON on read.
        await agentDatabaseRun(
            db.database,
            sql`UPDATE happy_agent_harness_initial_context
                SET messages_json = '{bad json'
                WHERE agent_id = 'agent-seed'`,
        );
        await expect(store.getInitialContext(db.context, "agent-seed")).rejects.toThrow(
            /invalid JSON/u,
        );

        // Overwriting repairs valid state, and deleteAgent erases initial context cleanly.
        await store.setInitialContext(db.context, "agent-seed", seed, 1_700_000_001_000);
        await store.deleteAgent(db.context, "agent-seed");
        expect(await store.getInitialContext(db.context, "agent-seed")).toBeUndefined();
    });
});
