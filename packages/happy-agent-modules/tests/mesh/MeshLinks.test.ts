import { afterEach, describe, expect, it, vi } from "vitest";
import { MeshLinksController, type MeshLinksInput } from "../../sources/mesh/MeshLinks.js";
import {
    MAX_MESH_PENDING_LINKS,
    readMeshNodeRecord,
    type MeshLinksPeer,
    type MeshNodeRecord,
} from "../../sources/mesh/MeshNode.js";
import { meshNodeRecord } from "../../sources/mesh/impl/meshNodeRecord.js";
import type { MeshRpc, MeshRpcResult } from "../../sources/mesh/MeshRpc.js";
import {
    meshLinksMigrations,
    queryPendingMeshLinks,
    savePendingMeshLink,
} from "../../sources/mesh/persistence/meshLinks.js";
import { meshMigrations } from "../../sources/mesh/persistence/meshNodes.js";
import { waitForCondition } from "../durableFunctions/support/durableFunctionsHarness.js";
import { moduleDatabase } from "../support/moduleDatabase.js";

const cleanups: Array<() => void> = [];

afterEach(() => {
    for (const dispose of cleanups.splice(0).reverse()) dispose();
    vi.restoreAllMocks();
});

function makeRecord(name: string, peers: MeshLinksPeer[]): MeshNodeRecord {
    return meshNodeRecord({
        name,
        version: "test",
        gpus: [],
        services: {},
        interfaces: {},
        physicalMacs: undefined,
        links: { peers, phones: [], pending: [] },
    });
}

interface HarnessOptions {
    selfNodeId?: string;
    peers?: string[];
    onlinePeers?: string[];
    thisControlsPeer?: Record<string, boolean | null>;
    peerControlsThis?: Record<string, boolean>;
    peerRecords?: Record<string, MeshNodeRecord | null>;
    retryBackoffMs?: readonly number[];
    onRpc?: (nodeId: string, params: Record<string, unknown>) => MeshRpcResult<any>;
}

async function createHarness(options: HarnessOptions = {}) {
    const db = moduleDatabase([...meshMigrations, ...meshLinksMigrations], "mesh-links-unit");
    await db.ready;
    cleanups.push(() => db.close());

    const selfId = options.selfNodeId ?? "self";
    const peerSet = new Set(options.peers ?? []);
    const onlineSet = new Set(options.onlinePeers ?? []);
    const thisControls = new Map<string, boolean | null>(
        Object.entries(options.thisControlsPeer ?? {}),
    );
    const peerControls = new Map<string, boolean>(Object.entries(options.peerControlsThis ?? {}));
    const records = new Map<string, MeshNodeRecord | null>(
        Object.entries(options.peerRecords ?? {}),
    );
    const calls: Array<{ nodeId: string; params: Record<string, unknown> }> = [];
    let rpcHandler: (nodeId: string, params: Record<string, unknown>) => MeshRpcResult<any> =
        options.onRpc ?? (() => ({ ok: true, result: { ok: true } }));

    const rpc = {
        register: () => undefined,
        request: async (
            _ctx: unknown,
            nodeId: string,
            _method: unknown,
            params: Record<string, unknown>,
        ) => {
            calls.push({ nodeId, params });
            return rpcHandler(nodeId, params);
        },
    } as unknown as MeshRpc;

    const input: MeshLinksInput = {
        rpc,
        selfNodeId: () => selfId,
        isPeer: (nodeId) => peerSet.has(nodeId),
        isPeerMeshOnline: (nodeId) => onlineSet.has(nodeId),
        peerSource: (nodeId) => (peerSet.has(nodeId) ? "pairing" : undefined),
        peerControlsThis: (nodeId) => peerControls.get(nodeId) ?? true,
        thisControlsPeer: (nodeId) => (thisControls.has(nodeId) ? thisControls.get(nodeId)! : null),
        peerRecord: (nodeId) => records.get(nodeId) ?? null,
        setLocalPeerControl: async (_ctx, nodeId, value) => {
            peerControls.set(nodeId, value);
        },
        createInvitation: async () => {
            throw new Error("unused");
        },
        acceptInvitation: async () => {
            throw new Error("unused");
        },
        removeNode: async () => {
            throw new Error("unused");
        },
        forgetCaller: () => true,
        changed: () => undefined,
        syncNow: async () => undefined,
        ...(options.retryBackoffMs === undefined ? {} : { retryBackoffMs: options.retryBackoffMs }),
    };

    const controller = new MeshLinksController(input);
    await controller.start(db.context);
    cleanups.push(() => controller.close());

    return {
        ctx: db.context,
        controller,
        calls,
        peerSet,
        onlineSet,
        thisControls,
        peerControls,
        records,
        setRpcHandler: (
            fn: (nodeId: string, params: Record<string, unknown>) => MeshRpcResult<any>,
        ) => {
            rpcHandler = fn;
        },
    };
}

describe("MeshLinksController invariants", () => {
    it("enables before disabling on a remote direction flip and never leaves a linked pair with zero arrows", async () => {
        // Pair (a, b) starts B -> A only (a lets b control it, b does NOT let a control it).
        const h = await createHarness({
            peers: ["a", "b"],
            onlinePeers: ["a", "b"],
            thisControlsPeer: { a: true, b: true },
            peerRecords: {
                a: makeRecord("A", [
                    { nodeId: "b", name: "B", platform: "darwin", peerControlsThis: true },
                ]),
                b: makeRecord("B", [
                    { nodeId: "a", name: "A", platform: "darwin", peerControlsThis: false },
                ]),
            },
            onRpc: (nodeId) =>
                nodeId === "b"
                    ? { ok: false, error: { code: "forbidden", message: "Refused by B." } }
                    : { ok: true, result: { ok: true } },
        });

        // Flip to aControlsB while enabling end `b` returns `forbidden` (stale reach).
        const res = await h.controller.apply(h.ctx, {
            a: "a",
            b: "b",
            want: "aControlsB",
            idempotencyKey: "k-flip-forbid",
        });
        expect(res).toEqual({ a: "outOfReach", b: "outOfReach", failed: null });
        // Only enabling end `b` was called; `a` was NEVER disabled!
        expect(h.calls).toEqual([
            { nodeId: "b", params: { action: "setControl", peer: "a", peerControlsThis: true } },
        ]);

        // If enabling end `b` times out, store the whole want as pending and disable nothing yet.
        h.calls.length = 0;
        h.setRpcHandler((nodeId) =>
            nodeId === "b"
                ? { ok: false, error: { code: "timeout", message: "Timed out." } }
                : { ok: true, result: { ok: true } },
        );
        const pendingRes = await h.controller.apply(h.ctx, {
            a: "a",
            b: "b",
            want: "aControlsB",
            idempotencyKey: "k-flip-timeout",
        });
        expect(pendingRes).toEqual({ a: "pending", b: "pending", failed: null });
        expect(h.calls).toEqual([
            { nodeId: "b", params: { action: "setControl", peer: "a", peerControlsThis: true } },
        ]);
        expect(h.controller.pending()).toEqual([
            { a: "a", b: "b", want: "aControlsB", waitingFor: ["b"] },
        ]);

        // Once `b` succeeds, `b` is enabled first and THEN `a` is disabled.
        h.calls.length = 0;
        h.setRpcHandler(() => ({ ok: true, result: { ok: true } }));
        const doneRes = await h.controller.apply(h.ctx, {
            a: "a",
            b: "b",
            want: "aControlsB",
            idempotencyKey: "k-flip-ok",
        });
        expect(doneRes).toEqual({ a: "done", b: "done", failed: null });
        expect(h.calls).toEqual([
            { nodeId: "b", params: { action: "setControl", peer: "a", peerControlsThis: true } },
            { nodeId: "a", params: { action: "setControl", peer: "b", peerControlsThis: false } },
        ]);
    });

    it("returns outOfReach for both ends when #pairRemote hits forbidden and never caches incomplete outcomes", async () => {
        const h = await createHarness({
            peers: ["a", "b"],
            onlinePeers: ["a", "b"],
            thisControlsPeer: { a: true, b: true },
            peerRecords: {
                a: makeRecord("A", []),
                b: makeRecord("B", []),
            },
            onRpc: (nodeId, params) => {
                if (nodeId === "a" && params.action === "createInvitation") {
                    return { ok: true, result: { ok: true, code: "HPAIR1testcode" } };
                }
                return { ok: false, error: { code: "forbidden", message: "B refused." } };
            },
        });

        // Pairing fails with `forbidden` on B: neither end was linked, so BOTH must be outOfReach.
        const first = await h.controller.apply(h.ctx, {
            a: "a",
            b: "b",
            want: "both",
            idempotencyKey: "k-pair-reuse",
        });
        expect(first).toEqual({ a: "outOfReach", b: "outOfReach", failed: null });

        // Also check the fallback direction: A returns unreachable on accept, B returns forbidden.
        h.setRpcHandler((nodeId, params) => {
            if (nodeId === "a" && params.action === "createInvitation") {
                return { ok: true, result: { ok: true, code: "HPAIR1testcode" } };
            }
            if (nodeId === "b" && params.action === "acceptInvitation") {
                return {
                    ok: true,
                    result: { ok: false, reason: "unreachable", message: "No route." },
                };
            }
            return { ok: false, error: { code: "forbidden", message: "B refused invite." } };
        });
        const fallback = await h.controller.apply(h.ctx, {
            a: "a",
            b: "b",
            want: "both",
            idempotencyKey: "k-pair-fallback",
        });
        expect(fallback).toEqual({ a: "outOfReach", b: "outOfReach", failed: null });

        // Retrying the FIRST idempotencyKey once B accepts MUST NOT replay the stale outOfReach!
        h.calls.length = 0;
        h.setRpcHandler((nodeId, params) =>
            params.action === "createInvitation"
                ? { ok: true, result: { ok: true, code: "HPAIR1ok" } }
                : { ok: true, result: { ok: true } },
        );
        const retried = await h.controller.apply(h.ctx, {
            a: "a",
            b: "b",
            want: "both",
            idempotencyKey: "k-pair-reuse",
        });
        expect(retried).toEqual({ a: "done", b: "done", failed: null });
        expect(h.calls).toHaveLength(2);

        // Now that both ends are `done`, replaying the same idempotencyKey IS served from cache.
        h.calls.length = 0;
        const cached = await h.controller.apply(h.ctx, {
            a: "a",
            b: "b",
            want: "both",
            idempotencyKey: "k-pair-reuse",
        });
        expect(cached).toEqual({ a: "done", b: "done", failed: null });
        expect(h.calls).toHaveLength(0);
    });

    it("retries pending changes on bounded backoff while a peer stays online and clears entries satisfied by incoming records", async () => {
        let attempts = 0;
        const h = await createHarness({
            peers: ["peer", "a", "b"],
            onlinePeers: ["peer"],
            thisControlsPeer: { peer: true, a: true, b: true },
            peerControlsThis: { peer: true },
            peerRecords: {
                peer: makeRecord("Peer", [
                    { nodeId: "self", name: "Self", platform: "darwin", peerControlsThis: true },
                ]),
                a: makeRecord("A", [
                    { nodeId: "b", name: "B", platform: "darwin", peerControlsThis: true },
                ]),
                b: makeRecord("B", [
                    { nodeId: "a", name: "A", platform: "darwin", peerControlsThis: true },
                ]),
            },
            retryBackoffMs: [15, 25, 40],
            onRpc: () => {
                attempts++;
                if (attempts === 1) {
                    return { ok: false, error: { code: "timeout", message: "Timeout 1" } };
                }
                if (attempts === 2) {
                    return { ok: false, error: { code: "busy", message: "Busy 2" } };
                }
                return { ok: true, result: { ok: true } };
            },
        });

        // Initial apply hits `timeout` while `peer` stays online on the same session.
        const initial = await h.controller.apply(h.ctx, {
            a: "self",
            b: "peer",
            want: "bControlsA",
            idempotencyKey: "k-backoff",
        });
        expect(initial).toEqual({ a: "done", b: "pending", failed: null });
        expect(h.controller.pending()).toHaveLength(1);

        // Backoff retries fire automatically without any session change until attempt 3 succeeds.
        await waitForCondition(() => h.controller.pending().length === 0 && attempts === 3);
        expect(await h.ctx.inTx(queryPendingMeshLinks)).toEqual([]);

        // Now queue an offline pending change for `(a, b)` -> `aControlsB`, then deliver incoming
        // records that already satisfy `aControlsB`, and verify `reconcileSatisfied` clears it.
        const remotePending = await h.controller.apply(h.ctx, {
            a: "a",
            b: "b",
            want: "aControlsB",
            idempotencyKey: "k-sat-remote",
        });
        expect(remotePending).toEqual({ a: "pending", b: "done", failed: null });
        expect(h.controller.pending()).toEqual([
            { a: "a", b: "b", want: "aControlsB", waitingFor: ["a"] },
        ]);

        // Incoming record from `a` now already has `b: peerControlsThis: false`.
        h.records.set(
            "a",
            makeRecord("A", [
                { nodeId: "b", name: "B", platform: "darwin", peerControlsThis: false },
            ]),
        );
        expect(await h.controller.reconcileSatisfied(h.ctx)).toBe(true);
        expect(h.controller.pending()).toEqual([]);
        expect(await h.ctx.inTx(queryPendingMeshLinks)).toEqual([]);
    });

    it("caps stored and emitted pending rows at MAX_MESH_PENDING_LINKS (200), dropping the oldest", async () => {
        const peerNames = Array.from({ length: 206 }, (_, i) => `p${String(i).padStart(3, "0")}`);
        const thisControlsPeer: Record<string, boolean> = {};
        const peerRecords: Record<string, MeshNodeRecord> = {};
        for (const id of peerNames) {
            thisControlsPeer[id] = true;
            peerRecords[id] = makeRecord(id, []);
        }
        const h = await createHarness({
            peers: peerNames,
            onlinePeers: [],
            thisControlsPeer,
            peerRecords,
        });

        // Queue 205 distinct offline remote pairs with strictly increasing timestamps.
        let now = 1_700_000_000_000;
        vi.spyOn(Date, "now").mockImplementation(() => ++now);
        for (let i = 0; i < MAX_MESH_PENDING_LINKS + 5; i++) {
            await h.controller.apply(h.ctx, {
                a: peerNames[0]!,
                b: peerNames[i + 1]!,
                want: "both",
                idempotencyKey: `k-cap-${String(i)}`,
            });
        }

        const emitted = h.controller.pending();
        const stored = await h.ctx.inTx(queryPendingMeshLinks);
        expect(emitted).toHaveLength(MAX_MESH_PENDING_LINKS);
        expect(stored).toHaveLength(MAX_MESH_PENDING_LINKS);
        // The 5 oldest (`p001`..`p005`) were dropped; the newest (`p006`..`p205`) remain.
        const bs = new Set(emitted.map((entry) => entry.b));
        for (let i = 1; i <= 5; i++) expect(bs.has(peerNames[i]!)).toBe(false);
        for (let i = 6; i <= MAX_MESH_PENDING_LINKS + 5; i++)
            expect(bs.has(peerNames[i]!)).toBe(true);

        // A node record carrying the capped `pending` array validates cleanly (never drops `links`).
        const record = meshNodeRecord({
            name: "Self",
            version: "test",
            gpus: [],
            services: {},
            interfaces: {},
            physicalMacs: undefined,
            links: { peers: [], phones: [], pending: emitted },
        });
        const parsed = readMeshNodeRecord(record);
        expect(parsed?.links?.pending).toHaveLength(MAX_MESH_PENDING_LINKS);

        // Also verify `start()` trims pre-existing overflow rows from SQLite on startup.
        for (let i = 1; i <= 3; i++) {
            await h.ctx.inTx(
                async (txCtx) =>
                    await savePendingMeshLink(txCtx, {
                        a: "p000",
                        b: peerNames[i]!,
                        want: "both",
                        waitingFor: ["p000", peerNames[i]!],
                        updatedAt: 100 + i,
                    }),
            );
        }
        expect((await h.ctx.inTx(queryPendingMeshLinks)).length).toBe(MAX_MESH_PENDING_LINKS + 3);
        await h.controller.start(h.ctx);
        expect(h.controller.pending()).toHaveLength(MAX_MESH_PENDING_LINKS);
        expect((await h.ctx.inTx(queryPendingMeshLinks)).length).toBe(MAX_MESH_PENDING_LINKS);
    });
});
