import { withAgentDatabase } from "@slopus/happy-agent-base";
import { Type, type Static } from "@sinclair/typebox";
import { asyncLock, detach, withLifetime, type Context } from "@steve.kite/stdlib";
import { peerNodeIdSchema } from "../config/index.js";
import {
    MAX_MESH_PENDING_LINKS,
    type LinkWant,
    type MeshLinkEndStatus,
    type MeshLinkFailure,
    type MeshLinksPending,
    type MeshLinksUpdateRequest,
    type MeshLinksUpdateResponse,
    type MeshNodeRecord,
} from "./MeshNode.js";
import {
    MeshPairingError,
    type MeshInvitationCreated,
    type MeshNodeRemoval,
    type MeshPairingAccepted,
} from "./MeshPairingProtocol.js";
import { defineMeshRpcMethod, type MeshRpc, type MeshRpcResult } from "./MeshRpc.js";
import {
    canonicalLinkPair,
    deletePendingMeshLink,
    pendingLinkKey,
    queryPendingMeshLinks,
    savePendingMeshLink,
    type StoredPendingMeshLink,
} from "./persistence/meshLinks.js";

const APPLY_TIMEOUT_MS = 15000;
const PAIR_STEP_TIMEOUT_MS = 35000;
const MAX_IDEMPOTENCY_CACHE = 64;
const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
/** Bounded retry backoff when a pending peer stays online (e.g. after `timeout` or `busy`). */
export const MESH_LINKS_RETRY_BACKOFF_MS: readonly number[] = [5_000, 30_000, 120_000];

/**
 * Execute one device-map step on the callee on behalf of a peer that controls it: update a peer's
 * control flag, open or accept a pairing invitation, or remove a peer.
 */
export const meshLinksApplyMethod = defineMeshRpcMethod({
    name: "links.apply",
    access: "control",
    params: Type.Union([
        Type.Object({
            action: Type.Literal("setControl"),
            peer: peerNodeIdSchema,
            peerControlsThis: Type.Boolean(),
        }),
        Type.Object({
            action: Type.Literal("createInvitation"),
            peerControlsThis: Type.Optional(Type.Boolean()),
        }),
        Type.Object({
            action: Type.Literal("acceptInvitation"),
            code: Type.String({ minLength: 1, maxLength: 1024 }),
            peerControlsThis: Type.Optional(Type.Boolean()),
        }),
        Type.Object({
            action: Type.Literal("removePeer"),
            peer: peerNodeIdSchema,
        }),
    ]),
    result: Type.Union([
        Type.Object({
            ok: Type.Literal(true),
            code: Type.Optional(Type.String({ maxLength: 1024 })),
        }),
        Type.Object({
            ok: Type.Literal(false),
            reason: Type.String({ minLength: 1, maxLength: 64 }),
            message: Type.String({ maxLength: 1024 }),
        }),
    ]),
});
type LinksApplyParams = Static<typeof meshLinksApplyMethod.params>;
type LinksApplyResult = Static<typeof meshLinksApplyMethod.result>;

export interface MeshLinksInput {
    readonly rpc: MeshRpc;
    readonly selfNodeId: () => string | undefined;
    readonly isPeer: (nodeId: string) => boolean;
    readonly isPeerMeshOnline: (nodeId: string) => boolean;
    readonly peerSource: (nodeId: string) => "config" | "pairing" | "runtime" | undefined;
    readonly peerControlsThis: (nodeId: string) => boolean;
    readonly thisControlsPeer: (nodeId: string) => boolean | null;
    readonly peerRecord: (nodeId: string) => MeshNodeRecord | null;
    readonly setLocalPeerControl: (
        ctx: Context,
        nodeId: string,
        peerControlsThis: boolean,
    ) => Promise<void>;
    readonly createInvitation: (
        ctx: Context,
        options?: { readonly peerControlsThis?: boolean },
    ) => Promise<MeshInvitationCreated>;
    readonly acceptInvitation: (
        ctx: Context,
        code: string,
        options?: { readonly peerControlsThis?: boolean },
    ) => Promise<MeshPairingAccepted>;
    readonly removeNode: (ctx: Context, nodeId: string) => Promise<MeshNodeRemoval>;
    readonly forgetCaller: (nodeId: string) => boolean;
    readonly changed: () => void;
    readonly syncNow: (ctx: Context) => Promise<void>;
    /** Override bounded retry backoff delays (defaults to 5s, 30s, 2min capped). */
    readonly retryBackoffMs?: readonly number[];
}

interface CachedOutcome {
    readonly key: string;
    readonly requestKey: string;
    readonly response: MeshLinksUpdateResponse;
    readonly storedAt: number;
}

/**
 * Coordinates device-map pair changes (`PUT /v0/mesh/links`), remote steps (`links.apply`), and
 * durable pending changes retried automatically when an offline peer's mesh session becomes ready.
 */
export class MeshLinksController {
    readonly #in: MeshLinksInput;
    readonly #lock = asyncLock({ reentry: "block" });
    readonly #pending = new Map<string, StoredPendingMeshLink>();
    readonly #retryTimers = new Map<string, NodeJS.Timeout>();
    readonly #retryAttempts = new Map<string, number>();
    readonly #idempotency = new Map<string, CachedOutcome>();
    readonly #retryBackoffMs: readonly number[];
    #ctx: Context | undefined;
    #closed = false;

    constructor(input: MeshLinksInput) {
        this.#in = input;
        this.#retryBackoffMs =
            input.retryBackoffMs !== undefined && input.retryBackoffMs.length > 0
                ? input.retryBackoffMs
                : MESH_LINKS_RETRY_BACKOFF_MS;
        input.rpc.register(
            meshLinksApplyMethod,
            async (ctx, params, caller) => await this.#serveApply(ctx, params, caller.nodeId),
        );
    }

    async start(root: Context): Promise<void> {
        this.#ctx = root;
        const stored = await root.inTx(queryPendingMeshLinks);
        this.#pending.clear();
        if (stored.length > MAX_MESH_PENDING_LINKS) {
            // Keep the newest `MAX_MESH_PENDING_LINKS` entries and drop the oldest overflow rows.
            const byAge = [...stored].sort(comparePendingOldestFirst);
            const overflow = byAge.slice(0, stored.length - MAX_MESH_PENDING_LINKS);
            const kept = byAge.slice(stored.length - MAX_MESH_PENDING_LINKS);
            await root.inTx(async (txCtx) => {
                for (const entry of overflow) await deletePendingMeshLink(txCtx, entry.a, entry.b);
            });
            for (const entry of kept) this.#pending.set(pendingLinkKey(entry.a, entry.b), entry);
        } else {
            for (const entry of stored) this.#pending.set(pendingLinkKey(entry.a, entry.b), entry);
        }
    }

    /** Current pending pair changes, sorted deterministically by `(a, b)` and capped at schema max. */
    pending(): MeshLinksPending[] {
        return [...this.#pending.values()]
            .sort((left, right) =>
                left.a !== right.a
                    ? left.a < right.a
                        ? -1
                        : 1
                    : left.b < right.b
                      ? -1
                      : left.b > right.b
                        ? 1
                        : 0,
            )
            .slice(0, MAX_MESH_PENDING_LINKS)
            .map(({ a, b, want, waitingFor }) => ({ a, b, want, waitingFor: [...waitingFor] }));
    }

    /** Carry out a desired state for pair `(a, b)`, storing pending work for offline in-reach ends. */
    async apply(ctx: Context, request: MeshLinksUpdateRequest): Promise<MeshLinksUpdateResponse> {
        return await this.#lock.runInLock(ctx, async () => {
            this.#pruneIdempotency(Date.now());
            const reqKey = `${request.a}\0${request.b}\0${request.want}`;
            const cached = this.#idempotency.get(request.idempotencyKey);
            if (cached !== undefined && cached.requestKey === reqKey) return cached.response;
            const response = await this.#applyLocked(ctx, request.a, request.b, request.want);
            // Cache only fully completed outcomes where both ends are `done`; any `pending`,
            // `outOfReach`, or `failed` outcome is re-attempted if retried.
            if (response.failed === null && response.a === "done" && response.b === "done") {
                this.#cacheIdempotency(request.idempotencyKey, reqKey, response);
            }
            return response;
        });
    }

    /**
     * A peer's mesh session just became ready. Retry any pending pair changes that were waiting
     * for it, on the module's own context.
     */
    onPeerReady(nodeId: string): void {
        if (this.#closed) return;
        const waiting = [...this.#pending.values()].filter((entry) =>
            entry.waitingFor.includes(nodeId),
        );
        if (waiting.length === 0) return;
        for (const entry of waiting) {
            const key = pendingLinkKey(entry.a, entry.b);
            this.#cancelRetry(key);
            this.#retryAttempts.delete(key);
        }
        const ctx = this.#background("mesh-links-retry");
        if (ctx === undefined) return;
        void this.#retryWaiting(ctx, nodeId).catch((error: unknown) => {
            ctx.log.warn(
                `mesh:links:retry-failed node=${nodeId} error=${
                    error instanceof Error ? error.message : "unknown"
                }`,
            );
        });
    }

    /** Remove pending entries that were waiting exclusively on peers no longer configured here. */
    async reconcileRemovedPeers(ctx: Context, removed: readonly string[]): Promise<void> {
        if (removed.length === 0 || this.#pending.size === 0) return;
        const gone = new Set(removed);
        const drop: StoredPendingMeshLink[] = [];
        for (const entry of this.#pending.values()) {
            if (entry.waitingFor.some((id) => gone.has(id))) drop.push(entry);
        }
        if (drop.length === 0) return;
        await ctx.inTx(async (txCtx) => {
            for (const entry of drop) await deletePendingMeshLink(txCtx, entry.a, entry.b);
        });
        for (const entry of drop) {
            const key = pendingLinkKey(entry.a, entry.b);
            if (this.#pending.get(key) === entry) {
                this.#pending.delete(key);
                this.#cancelRetry(key);
                this.#retryAttempts.delete(key);
            }
        }
        this.#in.changed();
    }

    /**
     * Clear any pending entries whose desired state is already satisfied by local state and
     * incoming peer records. Returns `true` if at least one pending entry was removed.
     */
    async reconcileSatisfied(ctx: Context): Promise<boolean> {
        if (this.#pending.size === 0) return false;
        const satisfied: StoredPendingMeshLink[] = [];
        for (const entry of this.#pending.values()) {
            if (this.#isSatisfied(entry)) satisfied.push(entry);
        }
        if (satisfied.length === 0) return false;
        await ctx.inTx(async (txCtx) => {
            for (const entry of satisfied) await deletePendingMeshLink(txCtx, entry.a, entry.b);
        });
        let removedAny = false;
        for (const entry of satisfied) {
            const key = pendingLinkKey(entry.a, entry.b);
            if (this.#pending.get(key) === entry) {
                this.#pending.delete(key);
                this.#cancelRetry(key);
                this.#retryAttempts.delete(key);
                removedAny = true;
            }
        }
        return removedAny;
    }

    close(): void {
        this.#closed = true;
        for (const timer of this.#retryTimers.values()) clearTimeout(timer);
        this.#retryTimers.clear();
        this.#retryAttempts.clear();
    }

    async #retryWaiting(ctx: Context, nodeId: string): Promise<void> {
        await this.#lock.runInLock(ctx, async () => {
            if (this.#closed) return;
            const candidates = [...this.#pending.values()].filter((entry) =>
                entry.waitingFor.includes(nodeId),
            );
            for (const entry of candidates) {
                if (this.#closed) return;
                // Only attempt when every node we were waiting for is online with mesh, or when
                // one of a pair for `want: "none"` or control update came back online.
                const anyOnline = entry.waitingFor.some((id) => this.#in.isPeerMeshOnline(id));
                if (!anyOnline) continue;
                await this.#applyLocked(ctx, entry.a, entry.b, entry.want);
            }
        });
    }

    async #serveApply(
        ctx: Context,
        params: LinksApplyParams,
        callerNodeId: string,
    ): Promise<LinksApplyResult> {
        try {
            if (params.action === "setControl") {
                if (!this.#in.isPeer(params.peer)) {
                    return {
                        ok: false,
                        reason: "not_found",
                        message: `No peer with the node ID ${params.peer} is here.`,
                    };
                }
                await this.#in.setLocalPeerControl(ctx, params.peer, params.peerControlsThis);
                // Flush the updated record onto the session before writing the RPC response so
                // the caller receives the updated `record.links` in FIFO order ahead of the reply.
                await this.#in.syncNow(ctx);
                return { ok: true };
            }
            if (params.action === "createInvitation") {
                const created = await this.#in.createInvitation(
                    ctx,
                    params.peerControlsThis === undefined
                        ? undefined
                        : { peerControlsThis: params.peerControlsThis },
                );
                return { ok: true, code: created.code };
            }
            if (params.action === "acceptInvitation") {
                await this.#in.acceptInvitation(
                    ctx,
                    params.code,
                    params.peerControlsThis === undefined
                        ? undefined
                        : { peerControlsThis: params.peerControlsThis },
                );
                await this.#in.syncNow(ctx);
                return { ok: true };
            }
            // removePeer
            const source = this.#in.peerSource(params.peer);
            if (source === undefined) return { ok: true };
            if (source === "config") {
                return {
                    ok: false,
                    reason: "configured",
                    message: `Node ${params.peer} is set up in happy.toml on this computer. Remove it from that file; the daemon does not rewrite it.`,
                };
            }
            if (params.peer === callerNodeId) {
                if (!this.#in.forgetCaller(callerNodeId)) {
                    return {
                        ok: false,
                        reason: "configured",
                        message: `Node ${params.peer} is set up in happy.toml on this computer.`,
                    };
                }
                return { ok: true };
            }
            await this.#in.removeNode(ctx, params.peer);
            return { ok: true };
        } catch (error) {
            if (error instanceof MeshPairingError) {
                return { ok: false, reason: error.reason, message: error.message.slice(0, 1024) };
            }
            return {
                ok: false,
                reason: "failed",
                message: "The requested link change could not be completed on this node.",
            };
        }
    }

    async #applyLocked(
        ctx: Context,
        a: string,
        b: string,
        want: LinkWant,
    ): Promise<MeshLinksUpdateResponse> {
        const selfId = this.#in.selfNodeId();
        if (selfId !== undefined && (a === selfId || b === selfId)) {
            return await this.#applyDirect(ctx, selfId, a, b, want);
        }
        return await this.#applyRemotePair(ctx, a, b, want);
    }

    async #applyDirect(
        ctx: Context,
        selfId: string,
        a: string,
        b: string,
        want: LinkWant,
    ): Promise<MeshLinksUpdateResponse> {
        const selfFirst = a === selfId;
        const peer = selfFirst ? b : a;
        const pack = (
            selfStatus: MeshLinkEndStatus,
            peerStatus: MeshLinkEndStatus,
            failed: MeshLinkFailure | null,
        ): MeshLinksUpdateResponse => ({
            a: selfFirst ? selfStatus : peerStatus,
            b: selfFirst ? peerStatus : selfStatus,
            failed,
        });

        if (want === "none") {
            await this.#clearPending(ctx, selfId, peer);
            if (!this.#in.isPeer(peer)) return pack("done", "done", null);
            try {
                const removed = await this.#in.removeNode(ctx, peer);
                if (removed.peerOutcome === "forgot") return pack("done", "done", null);
                if (removed.peerOutcome === "kept")
                    return pack("done", "outOfReach", {
                        reason: "configured",
                        message: removed.message,
                    });
                return pack("done", "outOfReach", null);
            } catch (error) {
                if (error instanceof MeshPairingError) {
                    if (error.reason === "not_found") return pack("done", "done", null);
                    return pack("outOfReach", "outOfReach", {
                        reason: error.reason,
                        message: error.message,
                    });
                }
                return pack("outOfReach", "outOfReach", {
                    reason: "failed",
                    message: `Node ${peer} could not be removed.`,
                });
            }
        }

        if (!this.#in.isPeer(peer)) {
            await this.#clearPending(ctx, selfId, peer);
            return pack("outOfReach", "outOfReach", null);
        }

        const wantPeerControlsSelf =
            want === "both" || (selfFirst ? want === "bControlsA" : want === "aControlsB");
        const wantSelfControlsPeer =
            want === "both" || (selfFirst ? want === "aControlsB" : want === "bControlsA");
        const currentPeerControlsSelf = this.#in.peerControlsThis(peer);
        const currentSelfControlsPeer = this.#in.thisControlsPeer(peer);
        const peerNeedsChange = currentSelfControlsPeer !== wantSelfControlsPeer;

        if (peerNeedsChange && currentSelfControlsPeer !== true) {
            // Peer does not let this computer control it (or has not announced reach), so we
            // cannot change the peer's side or queue a pending change for it.
            await this.#clearPending(ctx, selfId, peer);
            if (!wantPeerControlsSelf) {
                // Dropping the only remaining arrow while the other end is out of reach would
                // leave a zero-arrow link; keep both ends unchanged.
                return pack("outOfReach", "outOfReach", null);
            }
            if (currentPeerControlsSelf !== wantPeerControlsSelf) {
                await this.#in.setLocalPeerControl(ctx, peer, wantPeerControlsSelf);
                await this.#in.syncNow(ctx);
            }
            return pack("done", "outOfReach", null);
        }

        if (currentPeerControlsSelf !== wantPeerControlsSelf) {
            await this.#in.setLocalPeerControl(ctx, peer, wantPeerControlsSelf);
        }

        if (!peerNeedsChange) {
            await this.#clearPending(ctx, selfId, peer);
            await this.#in.syncNow(ctx);
            return pack("done", "done", null);
        }

        if (!this.#in.isPeerMeshOnline(peer)) {
            await this.#storePending(ctx, a, b, want, [peer]);
            await this.#in.syncNow(ctx);
            return pack("done", "pending", null);
        }

        const answer = await this.#in.rpc.request(
            ctx,
            peer,
            meshLinksApplyMethod,
            { action: "setControl", peer: selfId, peerControlsThis: wantSelfControlsPeer },
            { timeoutMs: APPLY_TIMEOUT_MS },
        );
        if (answer.ok && answer.result.ok) {
            await this.#clearPending(ctx, selfId, peer);
            await this.#in.syncNow(ctx);
            return pack("done", "done", null);
        }
        if (!answer.ok && answer.error.code === "forbidden") {
            await this.#clearPending(ctx, selfId, peer);
            if (!wantPeerControlsSelf && currentPeerControlsSelf) {
                // Restore so we never leave a zero-arrow link when peer refused control.
                await this.#in.setLocalPeerControl(ctx, peer, currentPeerControlsSelf);
                await this.#in.syncNow(ctx);
                return pack("outOfReach", "outOfReach", null);
            }
            await this.#in.syncNow(ctx);
            return pack("done", "outOfReach", null);
        }
        if (
            !answer.ok &&
            (answer.error.code === "peer_offline" ||
                answer.error.code === "timeout" ||
                answer.error.code === "busy")
        ) {
            await this.#storePending(ctx, a, b, want, [peer]);
            await this.#in.syncNow(ctx);
            return pack("done", "pending", null);
        }
        await this.#clearPending(ctx, selfId, peer);
        await this.#in.syncNow(ctx);
        const failure: MeshLinkFailure = !answer.ok
            ? { reason: "failed", message: answer.error.message }
            : !answer.result.ok
              ? { reason: answer.result.reason, message: answer.result.message }
              : { reason: "failed", message: "The link change failed." };
        return pack("done", "outOfReach", failure);
    }

    async #applyRemotePair(
        ctx: Context,
        a: string,
        b: string,
        want: LinkWant,
    ): Promise<MeshLinksUpdateResponse> {
        const reachA = this.#in.isPeer(a) && this.#in.thisControlsPeer(a) === true;
        const reachB = this.#in.isPeer(b) && this.#in.thisControlsPeer(b) === true;
        const onlineA = this.#in.isPeerMeshOnline(a);
        const onlineB = this.#in.isPeerMeshOnline(b);
        const aLinks = this.#in.peerRecord(a)?.links;
        const bLinks = this.#in.peerRecord(b)?.links;
        const aPeerB = aLinks?.peers.find((entry) => entry.nodeId === b);
        const bPeerA = bLinks?.peers.find((entry) => entry.nodeId === a);

        if (want === "none") {
            const waitingFor: string[] = [];
            let failed: MeshLinkFailure | null = null;
            const removeOn = async (
                target: string,
                other: string,
                reach: boolean,
                online: boolean,
                knownHasOther: boolean | undefined,
            ): Promise<MeshLinkEndStatus> => {
                if (knownHasOther === false) return "done";
                if (!reach) return "outOfReach";
                if (!online) {
                    waitingFor.push(target);
                    return "pending";
                }
                const res = await this.#in.rpc.request(
                    ctx,
                    target,
                    meshLinksApplyMethod,
                    { action: "removePeer", peer: other },
                    { timeoutMs: APPLY_TIMEOUT_MS },
                );
                if (res.ok && res.result.ok) return "done";
                if (!res.ok && res.error.code === "forbidden") return "outOfReach";
                if (
                    !res.ok &&
                    (res.error.code === "peer_offline" ||
                        res.error.code === "timeout" ||
                        res.error.code === "busy")
                ) {
                    waitingFor.push(target);
                    return "pending";
                }
                failed ??= !res.ok
                    ? { reason: "failed", message: res.error.message }
                    : !res.result.ok
                      ? { reason: res.result.reason, message: res.result.message }
                      : { reason: "failed", message: "The link change failed." };
                return "outOfReach";
            };
            const statusA = await removeOn(
                a,
                b,
                reachA,
                onlineA,
                aLinks === undefined ? undefined : aPeerB !== undefined,
            );
            const statusB = await removeOn(
                b,
                a,
                reachB,
                onlineB,
                bLinks === undefined ? undefined : bPeerA !== undefined,
            );
            if (waitingFor.length > 0) await this.#storePending(ctx, a, b, want, waitingFor);
            else await this.#clearPending(ctx, a, b);
            await this.#in.syncNow(ctx);
            return { a: statusA, b: statusB, failed };
        }

        const wantBControlsA = want === "both" || want === "bControlsA";
        const wantAControlsB = want === "both" || want === "aControlsB";
        const alreadyLinked = aPeerB !== undefined && bPeerA !== undefined;

        if (!alreadyLinked) {
            if (!reachA || !reachB) {
                await this.#clearPending(ctx, a, b);
                return { a: "outOfReach", b: "outOfReach", failed: null };
            }
            if (!onlineA || !onlineB) {
                const waitingFor = [...(!onlineA ? [a] : []), ...(!onlineB ? [b] : [])];
                await this.#storePending(ctx, a, b, want, waitingFor);
                await this.#in.syncNow(ctx);
                return { a: "pending", b: "pending", failed: null };
            }
            const paired = await this.#pairRemote(ctx, a, b, wantBControlsA, wantAControlsB);
            if (paired.kind === "pending") {
                await this.#storePending(ctx, a, b, want, paired.waitingFor);
                await this.#in.syncNow(ctx);
                return { a: "pending", b: "pending", failed: null };
            }
            if (paired.kind === "outOfReach") {
                await this.#clearPending(ctx, a, b);
                await this.#in.syncNow(ctx);
                return { a: "outOfReach", b: "outOfReach", failed: null };
            }
            if (paired.kind === "failed") {
                await this.#clearPending(ctx, a, b);
                await this.#in.syncNow(ctx);
                return { a: "outOfReach", b: "outOfReach", failed: paired.failure };
            }
            if (!paired.alreadyConnected) {
                // Both ends persisted their initial `peerControlsThis` atomically when admitting
                // the new peer, so both ends are already in the requested state.
                await this.#clearPending(ctx, a, b);
                await this.#in.syncNow(ctx);
                return { a: "done", b: "done", failed: null };
            }
        }

        // Already linked (or lost a pairing race with `connected`). Set control on each end that needs it.
        const aCurrent = aPeerB?.peerControlsThis;
        const bCurrent = bPeerA?.peerControlsThis;
        const aNeeds = aCurrent !== wantBControlsA;
        const bNeeds = bCurrent !== wantAControlsB;

        // Enforce zero-arrow invariant if one end is out of reach.
        if (aNeeds && !reachA && !wantAControlsB) {
            await this.#clearPending(ctx, a, b);
            return { a: "outOfReach", b: "outOfReach", failed: null };
        }
        if (bNeeds && !reachB && !wantBControlsA) {
            await this.#clearPending(ctx, a, b);
            return { a: "outOfReach", b: "outOfReach", failed: null };
        }

        const waitingFor: string[] = [];
        let failed: MeshLinkFailure | null = null;
        const setOn = async (
            target: string,
            other: string,
            needs: boolean,
            reach: boolean,
            online: boolean,
            desired: boolean,
        ): Promise<MeshLinkEndStatus> => {
            if (!needs) return "done";
            if (!reach) return "outOfReach";
            if (!online) {
                waitingFor.push(target);
                return "pending";
            }
            const res = await this.#in.rpc.request(
                ctx,
                target,
                meshLinksApplyMethod,
                { action: "setControl", peer: other, peerControlsThis: desired },
                { timeoutMs: APPLY_TIMEOUT_MS },
            );
            if (res.ok && res.result.ok) return "done";
            if (!res.ok && res.error.code === "forbidden") return "outOfReach";
            if (
                !res.ok &&
                (res.error.code === "peer_offline" ||
                    res.error.code === "timeout" ||
                    res.error.code === "busy")
            ) {
                waitingFor.push(target);
                return "pending";
            }
            failed ??= !res.ok
                ? { reason: "failed", message: res.error.message }
                : !res.result.ok
                  ? { reason: res.result.reason, message: res.result.message }
                  : { reason: "failed", message: "The link change failed." };
            return "outOfReach";
        };
        let statusA: MeshLinkEndStatus;
        let statusB: MeshLinkEndStatus;
        if (want === "aControlsB" && bNeeds) {
            // Flip/enable direction B first; only disable A after B is confirmed enabled so a
            // linked pair is never left with zero arrows.
            statusB = await setOn(b, a, true, reachB, onlineB, true);
            if (statusB === "done") {
                statusA = await setOn(a, b, aNeeds, reachA, onlineA, false);
            } else if (statusB === "pending") {
                statusA = "pending";
            } else {
                statusA = "outOfReach";
            }
        } else if (want === "bControlsA" && aNeeds) {
            // Flip/enable direction A first; only disable B after A is confirmed enabled so a
            // linked pair is never left with zero arrows.
            statusA = await setOn(a, b, true, reachA, onlineA, true);
            if (statusA === "done") {
                statusB = await setOn(b, a, bNeeds, reachB, onlineB, false);
            } else if (statusA === "pending") {
                statusB = "pending";
            } else {
                statusB = "outOfReach";
            }
        } else {
            statusA = await setOn(a, b, aNeeds, reachA, onlineA, wantBControlsA);
            statusB = await setOn(b, a, bNeeds, reachB, onlineB, wantAControlsB);
        }
        if (waitingFor.length > 0) await this.#storePending(ctx, a, b, want, waitingFor);
        else await this.#clearPending(ctx, a, b);
        await this.#in.syncNow(ctx);
        return { a: statusA, b: statusB, failed };
    }

    async #pairRemote(
        ctx: Context,
        a: string,
        b: string,
        wantBControlsA: boolean,
        wantAControlsB: boolean,
    ): Promise<
        | { readonly kind: "ok"; readonly alreadyConnected: boolean }
        | { readonly kind: "pending"; readonly waitingFor: string[] }
        | { readonly kind: "outOfReach" }
        | { readonly kind: "failed"; readonly failure: MeshLinkFailure }
    > {
        const attempt = async (
            inviter: string,
            joiner: string,
            inviterPeerControlsThis: boolean,
            joinerPeerControlsThis: boolean,
        ) => {
            const invited = await this.#in.rpc.request(
                ctx,
                inviter,
                meshLinksApplyMethod,
                { action: "createInvitation", peerControlsThis: inviterPeerControlsThis },
                { timeoutMs: APPLY_TIMEOUT_MS },
            );
            const inviteCheck = classifyRpc(invited, inviter);
            if (inviteCheck !== undefined) return inviteCheck;
            const code = (invited as { ok: true; result: { ok: true; code?: string } }).result.code;
            if (code === undefined) {
                return {
                    kind: "failed" as const,
                    failure: {
                        reason: "failed",
                        message: `Node ${inviter} did not return a pairing code.`,
                    },
                };
            }
            const accepted = await this.#in.rpc.request(
                ctx,
                joiner,
                meshLinksApplyMethod,
                { action: "acceptInvitation", code, peerControlsThis: joinerPeerControlsThis },
                { timeoutMs: PAIR_STEP_TIMEOUT_MS },
            );
            // A lost race ending in `connected` means the two are already linked: adjust control next.
            if (accepted.ok && !accepted.result.ok && accepted.result.reason === "connected") {
                return { kind: "ok" as const, alreadyConnected: true };
            }
            const acceptCheck = classifyRpc(accepted, joiner);
            if (acceptCheck !== undefined) return acceptCheck;
            return { kind: "ok" as const, alreadyConnected: false };
        };

        const first = await attempt(a, b, wantBControlsA, wantAControlsB);
        if (first.kind === "ok") return first;
        if (first.kind === "pending") return first;
        if (first.kind === "forbidden") return { kind: "outOfReach" };
        // Retry once the other way round when the joiner could not reach the inviter (or inviter
        // had no dialable address / listener).
        if (
            first.failure.reason === "unreachable" ||
            first.failure.reason === "no_address" ||
            first.failure.reason === "listener_unavailable"
        ) {
            const second = await attempt(b, a, wantAControlsB, wantBControlsA);
            if (second.kind === "ok" || second.kind === "pending") return second;
            if (second.kind === "forbidden") return { kind: "outOfReach" };
            return second;
        }
        return first;
    }

    async #storePending(
        ctx: Context,
        a: string,
        b: string,
        want: LinkWant,
        waitingFor: readonly string[],
    ): Promise<void> {
        const canonical = canonicalLinkPair(a, b, want);
        const key = pendingLinkKey(canonical.a, canonical.b);
        const existing = this.#pending.get(key);
        const entry: StoredPendingMeshLink = {
            a: canonical.a,
            b: canonical.b,
            want: canonical.want,
            waitingFor: [...new Set(waitingFor)].sort(),
            updatedAt: Date.now(),
        };
        const overflow: StoredPendingMeshLink[] = [];
        if (existing === undefined && this.#pending.size >= MAX_MESH_PENDING_LINKS) {
            const dropCount = this.#pending.size - MAX_MESH_PENDING_LINKS + 1;
            const oldest = [...this.#pending.values()].sort(comparePendingOldestFirst);
            overflow.push(...oldest.slice(0, dropCount));
        }
        await ctx.inTx(async (txCtx) => {
            for (const old of overflow) await deletePendingMeshLink(txCtx, old.a, old.b);
            await savePendingMeshLink(txCtx, entry);
        });
        for (const old of overflow) {
            const oldKey = pendingLinkKey(old.a, old.b);
            this.#pending.delete(oldKey);
            this.#cancelRetry(oldKey);
            this.#retryAttempts.delete(oldKey);
        }
        if (existing !== undefined && existing.want !== entry.want) {
            this.#cancelRetry(key);
            this.#retryAttempts.delete(key);
        }
        this.#pending.set(key, entry);
        this.#scheduleRetry(entry);
        this.#in.changed();
    }

    async #clearPending(ctx: Context, a: string, b: string): Promise<void> {
        const key = pendingLinkKey(a, b);
        this.#cancelRetry(key);
        this.#retryAttempts.delete(key);
        if (!this.#pending.has(key)) return;
        await ctx.inTx(async (txCtx) => await deletePendingMeshLink(txCtx, a, b));
        this.#pending.delete(key);
        this.#in.changed();
    }

    #scheduleRetry(entry: StoredPendingMeshLink): void {
        if (this.#closed || this.#ctx === undefined) return;
        const key = pendingLinkKey(entry.a, entry.b);
        if (!entry.waitingFor.some((id) => this.#in.isPeerMeshOnline(id))) {
            this.#cancelRetry(key);
            return;
        }
        if (this.#retryTimers.has(key)) return;
        const attempt = this.#retryAttempts.get(key) ?? 0;
        const delayMs = this.#retryBackoffMs[Math.min(attempt, this.#retryBackoffMs.length - 1)]!;
        this.#retryAttempts.set(key, attempt + 1);
        const timer = setTimeout(() => {
            this.#retryTimers.delete(key);
            const ctx = this.#background("mesh-links-backoff-retry");
            if (ctx === undefined) return;
            void this.#retryEntry(ctx, key).catch((error: unknown) => {
                ctx.log.warn(
                    `mesh:links:backoff-retry-failed key=${key} error=${
                        error instanceof Error ? error.message : "unknown"
                    }`,
                );
            });
        }, delayMs);
        timer.unref();
        this.#retryTimers.set(key, timer);
    }

    #cancelRetry(key: string): void {
        const timer = this.#retryTimers.get(key);
        if (timer !== undefined) {
            clearTimeout(timer);
            this.#retryTimers.delete(key);
        }
    }

    async #retryEntry(ctx: Context, key: string): Promise<void> {
        await this.#lock.runInLock(ctx, async () => {
            if (this.#closed) return;
            const entry = this.#pending.get(key);
            if (entry === undefined) return;
            if (!entry.waitingFor.some((id) => this.#in.isPeerMeshOnline(id))) return;
            await this.#applyLocked(ctx, entry.a, entry.b, entry.want);
        });
    }

    #isSatisfied(entry: StoredPendingMeshLink): boolean {
        const selfId = this.#in.selfNodeId();
        if (selfId !== undefined && (entry.a === selfId || entry.b === selfId)) {
            const selfFirst = entry.a === selfId;
            const peer = selfFirst ? entry.b : entry.a;
            if (entry.want === "none") return !this.#in.isPeer(peer);
            if (!this.#in.isPeer(peer)) return false;
            const wantPeerControlsSelf =
                entry.want === "both" ||
                (selfFirst ? entry.want === "bControlsA" : entry.want === "aControlsB");
            const wantSelfControlsPeer =
                entry.want === "both" ||
                (selfFirst ? entry.want === "aControlsB" : entry.want === "bControlsA");
            return (
                this.#in.peerControlsThis(peer) === wantPeerControlsSelf &&
                this.#in.thisControlsPeer(peer) === wantSelfControlsPeer
            );
        }
        const aLinks = this.#in.peerRecord(entry.a)?.links;
        const bLinks = this.#in.peerRecord(entry.b)?.links;
        if (aLinks === undefined || bLinks === undefined) return false;
        const aPeerB = aLinks.peers.find((peer) => peer.nodeId === entry.b);
        const bPeerA = bLinks.peers.find((peer) => peer.nodeId === entry.a);
        if (entry.want === "none") return aPeerB === undefined && bPeerA === undefined;
        const wantBControlsA = entry.want === "both" || entry.want === "bControlsA";
        const wantAControlsB = entry.want === "both" || entry.want === "aControlsB";
        return (
            aPeerB !== undefined &&
            bPeerA !== undefined &&
            aPeerB.peerControlsThis === wantBControlsA &&
            bPeerA.peerControlsThis === wantAControlsB
        );
    }

    #cacheIdempotency(key: string, requestKey: string, response: MeshLinksUpdateResponse): void {
        if (this.#idempotency.has(key)) this.#idempotency.delete(key);
        while (this.#idempotency.size >= MAX_IDEMPOTENCY_CACHE) {
            this.#idempotency.delete(this.#idempotency.keys().next().value!);
        }
        this.#idempotency.set(key, { key, requestKey, response, storedAt: Date.now() });
    }

    #pruneIdempotency(now: number): void {
        for (const [key, value] of this.#idempotency) {
            if (now - value.storedAt > IDEMPOTENCY_TTL_MS) this.#idempotency.delete(key);
        }
    }

    #background(name: string): Context | undefined {
        const root = this.#ctx;
        if (root === undefined || this.#closed) return undefined;
        const ctx = withAgentDatabase(detach(root).named(name), root.db);
        return root.lifetime === undefined ? ctx : withLifetime(ctx, root.lifetime);
    }
}

function comparePendingOldestFirst(
    left: StoredPendingMeshLink,
    right: StoredPendingMeshLink,
): number {
    if (left.updatedAt !== right.updatedAt) return left.updatedAt - right.updatedAt;
    if (left.a !== right.a) return left.a < right.a ? -1 : 1;
    if (left.b !== right.b) return left.b < right.b ? -1 : 1;
    return 0;
}

function classifyRpc(
    res: MeshRpcResult<LinksApplyResult>,
    nodeId: string,
):
    | { readonly kind: "pending"; readonly waitingFor: string[] }
    | { readonly kind: "forbidden"; readonly nodeId: string }
    | { readonly kind: "failed"; readonly failure: MeshLinkFailure }
    | undefined {
    if (!res.ok) {
        if (res.error.code === "forbidden") return { kind: "forbidden", nodeId };
        if (
            res.error.code === "peer_offline" ||
            res.error.code === "timeout" ||
            res.error.code === "busy"
        ) {
            return { kind: "pending", waitingFor: [nodeId] };
        }
        return { kind: "failed", failure: { reason: "failed", message: res.error.message } };
    }
    if (res.result.ok) return undefined;
    return {
        kind: "failed",
        failure: { reason: res.result.reason, message: res.result.message },
    };
}
