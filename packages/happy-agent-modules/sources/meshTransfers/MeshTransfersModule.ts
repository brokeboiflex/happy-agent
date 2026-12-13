import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { chmod, lstat, open, realpath, rename, unlink, utimes } from "node:fs/promises";
import os from "node:os";
import nodePath from "node:path";
import { createId } from "@paralleldrive/cuid2";
import type { AgentModule, AgentModuleHooks } from "@slopus/happy-agent-base";
import { withAgentDatabase } from "@slopus/happy-agent-base";
import { Type, type Static, type TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { detach, withLifetime, type Context } from "@steve.kite/stdlib";
import { ConfigModule, peerNodeIdSchema } from "../config/index.js";
import { DurableFunctionsModule } from "../durableFunctions/index.js";
import { MeshModule, type MeshRpcErrorCode, type MeshRpcMethod } from "../mesh/index.js";
import {
    MAX_MANIFEST_PAGE_ENTRIES,
    MAX_RECENT_TRANSFERS,
    MAX_TRANSFER_FILE_PAGE,
    meshTransferCancelMethod,
    meshTransferFilesMethod,
    meshTransferHashMethod,
    meshTransferIfExistsSchema,
    meshTransferManifestMethod,
    meshTransferOfferMethod,
    meshTransferReadMethod,
    meshTransferSchema,
    meshTransferStatusMethod,
    type MeshTransfer,
    type MeshTransferFile,
    type MeshTransferFilePage,
    type MeshTransferList,
    type MeshTransferManifestEntry,
    type MeshTransferRefusalCode,
    type MeshTransferRequest,
    type MeshTransferState,
} from "./MeshTransfer.js";
import {
    hashLocalBytes,
    resolveTransferDestination,
    TransferFolders,
    transferPartPath,
} from "./impl/transferDestination.js";
import {
    planTransferTargets,
    renamedTransferRoot,
    sanitizeTransferPath,
    sanitizeWindowsName,
} from "./impl/transferPaths.js";
import {
    defaultTransferDeniedLocations,
    evaluateTransferPath,
    transferDeniedLocation,
    type TransferDeniedLocation,
    type TransferPolicy,
} from "./impl/transferPolicy.js";
import {
    expandTransferLocation,
    hashTransferFile,
    listTransferSource,
    readTransferChunk,
    resolveTransferFile,
    resolveTransferSource,
    TransferRefusal,
    type TransferListing,
    type TransferSource,
} from "./impl/transferSource.js";
import { TransferPermits, transferResumeOffset, TransferWindow } from "./impl/transferWindow.js";
import {
    deleteMeshTransfer,
    meshTransfersMigrations,
    queryMeshTransferFiles,
    queryMeshTransfers,
    saveMeshTransfer,
    saveMeshTransferFile,
} from "./persistence/meshTransfers.js";
import { meshTransferTools } from "./tools/meshTransferTools.js";

const RUN = "mesh-transfer-run";
/** Progress reaches listeners, the store, and a waiting peer at most this often per transfer. */
const PROGRESS_INTERVAL_MS = 1000;
/** Files of one transfer received at a time; their reads still share one window per peer. */
const FILE_WORKERS = 4;
const MANIFEST_TIMEOUT_MS = 120000;
const READ_TIMEOUT_MS = 30000;
/** How long one `transfer.hash` or `transfer.status` answer may be waited for on the other node. */
const LONG_POLL_MS = 25000;
const LONG_POLL_TIMEOUT_MS = 40000;
const CONTROL_TIMEOUT_MS = 15000;
/** A listing is kept this long for the pages after its first. */
const LISTING_TTL_MS = 5 * 60000;
/**
 * Hard time limit for the transfer-scoped access exception on the offering node, independent of
 * what the receiving peer reports. After one hour from `createdAt`, `transfer.manifest`,
 * `transfer.read`, and `transfer.hash` are no longer admitted without general control.
 */
export const MESH_TRANSFER_OFFER_ACCESS_TTL_MS = 60 * 60 * 1000;
const MAX_LISTINGS = 8;
const MAX_MANIFEST_PAGE_BYTES = 96 * 1024;
const MAX_HASHES = 64;
const POLICY_TTL_MS = 30000;
const FINISHED: readonly MeshTransferState[] = ["completed", "failed", "cancelled"];

/** Static on purpose: what a node shares is its owner's setting, not something to keep in the prompt. */
const INSTRUCTIONS =
    "Files and folders move between the nodes of the mesh with send_to_node and fetch_from_node. Paths are absolute on the node that holds them, or begin with ~/ for that node's home directory; a folder keeps its structure. Without a destination they arrive in the receiving node's inbox for the sending node, and the result says exactly where. Each node shares only the folders its owner allowed and never its credentials, so a refusal that names the policy is final: do not try another route to the same file.";

/** The peer session is down, or too busy to answer; the transfer takes up again later. */
class LinkDown extends Error {
    readonly code: MeshRpcErrorCode;
    constructor(code: MeshRpcErrorCode, message: string) {
        super(message);
        this.code = code;
    }
}
/** This transfer's own lifetime ended: it was cancelled, or the daemon is stopping. */
class TransferStopped extends Error {}
/** One file could not be transferred; the rest of the transfer goes on. */
class FileFailure extends Error {}

/** One transfer in memory: the record, what was last published of it, and who waits for it. */
interface Entry {
    transfer: MeshTransfer;
    readonly requestedDestination: string | null;
    /** True when this node initiated the outgoing transfer via `send`/`transfer.offer`. */
    readonly offeredByThisNode: boolean;
    published: MeshTransfer;
    readonly waiters: Set<() => void>;
    timer: NodeJS.Timeout | undefined;
    publishedAt: number;
    /** Partial files this process wrote for it and has not finished. */
    readonly parts: Set<string>;
    /** For an outgoing transfer, the `updatedAt` of the other node's record last seen. */
    remoteUpdatedAt: number | undefined;
    /** Bytes this process has written for it, which only ever grows. */
    received: number;
    saving: Promise<void>;
}
interface PlannedFile {
    readonly entry: Extract<MeshTransferManifestEntry, { kind: "file" }>;
    /** Names below the destination folder, the first being the transferred item itself. */
    readonly segments: readonly string[];
}
interface Manifest {
    readonly kind: "file" | "directory";
    readonly name: string;
    readonly totalBytes: number;
    readonly entries: MeshTransferManifestEntry[];
}
interface CachedListing {
    readonly nodeId: string;
    readonly transferId: string;
    readonly source: TransferSource;
    readonly listing: TransferListing;
    readonly expiresAt: number;
}
type Refusable = { ok: true } | { ok: false; code: string; message: string };
/** One read as its file's loop receives it: the bytes, or why there are none. */
interface ReadAnswer {
    readonly offset: number;
    readonly data?: Buffer;
    /** The SHA-256 of the whole file, when this one answer was all of it. */
    readonly sha256?: string;
    readonly error?: unknown;
}

/**
 * Moves files and folders between the nodes of a mesh, over the procedures of the Mesh module.
 *
 * The node that writes the files drives a transfer: it lists the source on the other node, asks
 * for byte ranges a few at a time, writes each file to a `.part` file, checks its SHA-256 against
 * the source's, and only then gives it its name. Sending is the same transfer started from the
 * other end, by asking the receiving node to fetch. Both nodes keep a record of every transfer,
 * and a transfer cut off by a closed session or a restart takes up again where it stopped.
 */
export class MeshTransfersModule implements AgentModule {
    readonly name = "meshTransfers";
    readonly migrations = meshTransfersMigrations;
    readonly #config: ConfigModule;
    readonly #mesh: MeshModule;
    readonly #durable: DurableFunctionsModule;
    readonly #entries = new Map<string, Entry>();
    readonly #listeners = new Set<(transfer: MeshTransfer) => void>();
    readonly #permits = new TransferPermits();
    readonly #listings = new Map<string, CachedListing>();
    readonly #hashes = new Map<string, Promise<string>>();
    readonly #lifetime = new AbortController();
    readonly #home = os.homedir();
    #policyCache: { policy: TransferPolicy; expiresAt: number } | undefined;
    #ctx: Context | undefined;
    #closed = false;

    constructor(config: ConfigModule, mesh: MeshModule, durable: DurableFunctionsModule) {
        this.#config = config;
        this.#mesh = mesh;
        this.#durable = durable;
        // Every handler is told the calling node. Under one-way control (`peerControlsThis: false`),
        // `manifest`, `read`, and `hash` are allowed only for a live outgoing transfer this node
        // itself offered to that exact session-proven caller via `transfer.offer`, and only for
        // that transfer's own source path.
        const allowOffered = (
            caller: { readonly nodeId: string },
            params: { readonly transferId: string; readonly path: string },
        ): boolean => this.#isLiveOffer(caller.nodeId, params.transferId, params.path);
        mesh.registerRpcHandler(
            meshTransferManifestMethod,
            async (ctx, params, caller) =>
                this.#answer(async () => await this.#serveManifest(ctx, params, caller.nodeId)),
            { allowWithoutControl: allowOffered },
        );
        mesh.registerRpcHandler(
            meshTransferReadMethod,
            async (_ctx, params, caller) =>
                this.#answer(async () => await this.#serveRead(params, caller.nodeId)),
            { allowWithoutControl: allowOffered },
        );
        mesh.registerRpcHandler(
            meshTransferHashMethod,
            async (ctx, params, caller) =>
                this.#answer(async () => await this.#serveHash(ctx, params, caller.nodeId)),
            { allowWithoutControl: allowOffered },
        );
        mesh.registerRpcHandler(meshTransferOfferMethod, async (ctx, params, caller) =>
            this.#answer(async () => await this.#serveOffer(ctx, params, caller.nodeId)),
        );
        mesh.registerRpcHandler(meshTransferStatusMethod, async (ctx, params, caller) =>
            this.#answer(async () => await this.#serveStatus(ctx, params, caller.nodeId)),
        );
        mesh.registerRpcHandler(meshTransferFilesMethod, async (_ctx, params, caller) =>
            this.#answer(async () => {
                this.#known(params.transferId, caller.nodeId);
                return {
                    ok: true as const,
                    ...(await this.files(params.transferId, params.offset)),
                };
            }),
        );
        mesh.registerRpcHandler(meshTransferCancelMethod, async (_ctx, params, caller) =>
            this.#answer(async () => {
                const entry = this.#known(params.transferId, caller.nodeId);
                await this.#stop(entry, `Node ${caller.nodeId} cancelled the transfer.`);
                return { ok: true as const, transfer: entry.transfer };
            }),
        );
        durable.register({
            name: RUN,
            argumentsSchema: Type.Object(
                { transferId: Type.String() },
                { additionalProperties: false },
            ),
            resultSchema: Type.Null(),
            executor: async (ctx, call) => {
                await this.#run(ctx, call.arguments.transferId);
                return null;
            },
        });
    }

    readonly beforeStart = async (ctx: Context): Promise<AgentModuleHooks> => {
        const root = withAgentDatabase(detach(ctx).named("mesh-transfers"), ctx.db);
        this.#ctx = withLifetime(
            root,
            ctx.lifetime === undefined
                ? this.#lifetime.signal
                : AbortSignal.any([this.#lifetime.signal, ctx.lifetime]),
        );
        for (const stored of await ctx.inTx(queryMeshTransfers))
            this.#entries.set(
                stored.transfer.id,
                entryOf(stored.transfer, stored.requestedDestination, stored.offeredByThisNode),
            );
        return {
            // A transfer that was moving when the daemon stopped takes up again. Asking for a
            // call that is still pending changes nothing.
            afterStart: async (startCtx) => {
                for (const entry of this.#entries.values())
                    if (!FINISHED.includes(entry.transfer.state))
                        await this.#schedule(startCtx, entry.transfer.id).catch(() => undefined);
            },
            tools: () => (this.#mesh.active ? meshTransferTools(this) : []),
            instructions: () => (this.#mesh.active ? INSTRUCTIONS : ""),
        };
    };

    /**
     * Send a file or folder on this node to `nodeId`. The record comes back at once, `queued`;
     * `wait` resolves when the other node has written and checked every file, and the record's
     * `destination` then says where it is. A path this node's own policy keeps from its peers is
     * refused here with a `TransferRefusal`.
     */
    async send(
        ctx: Context,
        request: MeshTransferRequest & { id?: string },
    ): Promise<MeshTransfer> {
        const existing = request.id === undefined ? undefined : this.#entries.get(request.id);
        if (existing !== undefined) return existing.transfer;
        if (this.#mesh.thisControlsPeer(request.nodeId) === false)
            throw new TransferRefusal("denied", this.#mesh.controlRefusalMessage(request.nodeId));
        await resolveTransferSource(request.path, this.#home, await this.#policy());
        return await this.#create(ctx, "outgoing", request);
    }

    /**
     * Fetch a file or folder on `nodeId` to this node. The record comes back at once, `queued`;
     * `wait` resolves when every file is written and checked.
     */
    async fetch(
        ctx: Context,
        request: MeshTransferRequest & { id?: string },
    ): Promise<MeshTransfer> {
        const existing = request.id === undefined ? undefined : this.#entries.get(request.id);
        if (existing !== undefined) return existing.transfer;
        if (this.#mesh.thisControlsPeer(request.nodeId) === false)
            throw new TransferRefusal("denied", this.#mesh.controlRefusalMessage(request.nodeId));
        return await this.#create(ctx, "incoming", request);
    }

    /**
     * The record of a transfer once it has completed, failed, or been cancelled. After
     * `timeoutMs`, or when the caller's own context ends, it resolves with the record as it
     * stands; the transfer itself goes on either way.
     */
    async wait(
        ctx: Context,
        transferId: string,
        options: { timeoutMs?: number } = {},
    ): Promise<MeshTransfer | undefined> {
        const entry = this.#entries.get(transferId);
        if (entry === undefined) return undefined;
        const deadline =
            options.timeoutMs === undefined ? undefined : Date.now() + options.timeoutMs;
        while (!FINISHED.includes(entry.transfer.state) && !this.#closed) {
            const left = deadline === undefined ? undefined : deadline - Date.now();
            if ((left !== undefined && left <= 0) || ctx.lifetime?.aborted === true) break;
            await this.#changed(entry, left, ctx.lifetime);
        }
        return entry.transfer;
    }

    /** One transfer by ID, as it stands now. */
    get(transferId: string): MeshTransfer | undefined {
        return this.#entries.get(transferId)?.transfer;
    }

    /** Every transfer that is still moving and the most recently finished ones, newest first. */
    list(): MeshTransferList {
        return {
            transfers: [...this.#entries.values()]
                .map((entry) => entry.transfer)
                .sort(
                    (left, right) =>
                        right.createdAt - left.createdAt || (left.id < right.id ? 1 : -1),
                ),
        };
    }

    /** What became of each file of a transfer, in the order they finished. */
    async files(transferId: string, offset = 0): Promise<MeshTransferFilePage> {
        const ctx = this.#requireCtx();
        const files = await ctx.inTx(
            async (txCtx) =>
                await queryMeshTransferFiles(txCtx, transferId, offset, MAX_TRANSFER_FILE_PAGE + 1),
        );
        return {
            files: files.slice(0, MAX_TRANSFER_FILE_PAGE),
            nextOffset:
                files.length > MAX_TRANSFER_FILE_PAGE ? offset + MAX_TRANSFER_FILE_PAGE : null,
        };
    }

    /**
     * Stop a transfer that is still moving, from either node. Files already written stay;
     * partial files are removed. Resolves with the record, or `undefined` for an unknown ID.
     */
    async cancel(ctx: Context, transferId: string): Promise<MeshTransfer | undefined> {
        const entry = this.#entries.get(transferId);
        if (entry === undefined) return undefined;
        if (FINISHED.includes(entry.transfer.state)) return entry.transfer;
        await this.#stop(entry, "The transfer was cancelled on this node.");
        // The other node stops as soon as it hears; if it cannot be told now, its next read or
        // status request is refused with the same answer.
        void this.#mesh
            .request(
                ctx,
                entry.transfer.nodeId,
                meshTransferCancelMethod,
                { transferId },
                {
                    timeoutMs: CONTROL_TIMEOUT_MS,
                },
            )
            .catch(() => undefined);
        return entry.transfer;
    }

    /** Called with a transfer's record whenever it changes; progress at most once a second. */
    onUpdated(listener: (transfer: MeshTransfer) => void): () => void {
        this.#listeners.add(listener);
        return () => {
            this.#listeners.delete(listener);
        };
    }

    /**
     * What this node lets its peers read and write. The roots are `[mesh] transfer_roots`, the
     * home directory when unset, and always the inbox; the denied locations are the fixed list
     * of credential stores and this installation's own private and settings folders.
     */
    async policy(): Promise<TransferPolicy> {
        return await this.#policy();
    }

    /** Stop serving and taking requests. Transfers that were moving resume at the next start. */
    async close(): Promise<void> {
        if (this.#closed) return;
        this.#closed = true;
        this.#lifetime.abort();
        for (const entry of this.#entries.values()) {
            clearTimeout(entry.timer);
            for (const waiter of entry.waiters) waiter();
        }
        await Promise.allSettled([...this.#entries.values()].map((entry) => entry.saving));
    }

    /** Whether the daemon is stopping or this run was told to stop. Read afresh on every call. */
    #stopping(ctx: Context): boolean {
        return this.#closed || ctx.lifetime?.aborted === true;
    }

    #requireCtx(): Context {
        if (this.#ctx === undefined) throw new Error("Mesh transfers have not started.");
        return this.#ctx;
    }

    async #policy(): Promise<TransferPolicy> {
        const cached = this.#policyCache;
        if (cached !== undefined && cached.expiresAt > Date.now()) return cached.policy;
        const platform = process.platform;
        const paths = this.#config.configuration.paths;
        // A link on the way to a folder gives it a second name; both are listed, so a path is
        // judged the same whether it was written with the link or resolved through it.
        const real = async (path: string): Promise<string[]> => {
            const resolved = await realpath(path).catch(() => undefined);
            return resolved === undefined || resolved === path ? [path] : [path, resolved];
        };
        const denied: TransferDeniedLocation[] = [];
        for (const location of [
            ...defaultTransferDeniedLocations(this.#home, platform),
            { path: paths.happyHome, why: "the Happy daemon's private state" },
            { path: paths.configHome, why: "this installation's settings and tokens" },
        ])
            for (const path of await real(location.path)) denied.push({ path, why: location.why });
        const roots: string[] = [];
        for (const root of [...this.#config.meshTransferRoots, this.#config.meshInboxHome])
            roots.push(...(await real(root)));
        const policy: TransferPolicy = { platform, roots: [...new Set(roots)], denied };
        this.#policyCache = { policy, expiresAt: Date.now() + POLICY_TTL_MS };
        return policy;
    }

    async #create(
        ctx: Context,
        direction: MeshTransfer["direction"],
        request: MeshTransferRequest & { id?: string },
    ): Promise<MeshTransfer> {
        if (this.#closed) throw new Error("The mesh is shutting down.");
        if (!Value.Check(peerNodeIdSchema, request.nodeId))
            throw new Error(`"${request.nodeId}" is not a node ID.`);
        if (request.nodeId === this.#mesh.nodeId)
            throw new Error(`Node ${request.nodeId} is this installation; copy the file directly.`);
        if ((await this.#mesh.node(ctx, request.nodeId)) === undefined)
            throw new Error(
                `No node with the ID ${request.nodeId} is configured here. Call list_nodes for the node IDs.`,
            );
        const ifExists = request.ifExists ?? "fail";
        if (!Value.Check(meshTransferIfExistsSchema, ifExists))
            throw new Error("if_exists must be fail, overwrite, or rename.");
        const now = Date.now();
        const transfer: MeshTransfer = {
            id: request.id ?? createId(),
            direction,
            nodeId: request.nodeId,
            source: request.path,
            destination: null,
            kind: null,
            ifExists,
            state: "queued",
            error: null,
            filesDone: 0,
            filesFailed: 0,
            filesTotal: 0,
            bytesDone: 0,
            bytesTotal: 0,
            createdAt: now,
            updatedAt: now,
            finishedAt: null,
        };
        return await this.#admit(
            ctx,
            transfer,
            request.destination ?? null,
            direction === "outgoing",
        );
    }

    /** Record a new transfer and its durable run in one transaction, then announce it. */
    async #admit(
        ctx: Context,
        transfer: MeshTransfer,
        requestedDestination: string | null,
        offeredByThisNode: boolean,
    ): Promise<MeshTransfer> {
        if (!Value.Check(meshTransferSchema, transfer))
            throw new Error("The transfer request is invalid.");
        const entry = entryOf(transfer, requestedDestination, offeredByThisNode);
        this.#entries.set(transfer.id, entry);
        try {
            await ctx.inTx(async (txCtx) => {
                await saveMeshTransfer(txCtx, {
                    transfer,
                    requestedDestination,
                    offeredByThisNode,
                });
                await this.#schedule(txCtx, transfer.id);
            });
        } catch (error) {
            this.#entries.delete(transfer.id);
            throw error;
        }
        this.#announce(entry);
        return transfer;
    }

    async #schedule(ctx: Context, transferId: string): Promise<void> {
        await this.#durable.invoke(ctx, {
            function: RUN,
            arguments: { transferId },
            operationId: operationId(transferId),
        });
    }

    /** Change a transfer's record. `now` publishes at once; otherwise within the progress interval. */
    #update(entry: Entry, patch: Partial<MeshTransfer>, now = false): void {
        // A transfer that has ended keeps its last record, whatever is still unwinding.
        if (FINISHED.includes(entry.transfer.state)) return;
        entry.transfer = {
            ...entry.transfer,
            ...patch,
            updatedAt: Math.max(Date.now(), entry.transfer.updatedAt + 1),
        };
        if (now || this.#closed) {
            this.#announce(entry);
            return;
        }
        if (entry.timer !== undefined) return;
        const wait = Math.max(0, entry.publishedAt + PROGRESS_INTERVAL_MS - Date.now());
        entry.timer = setTimeout(() => this.#announce(entry), wait);
        entry.timer.unref();
    }

    /** Store the record, then tell listeners and whoever waits for it. */
    #announce(entry: Entry): void {
        clearTimeout(entry.timer);
        entry.timer = undefined;
        const transfer = entry.transfer;
        entry.published = transfer;
        entry.publishedAt = Date.now();
        const ctx = this.#ctx;
        if (ctx !== undefined)
            entry.saving = entry.saving
                .then(async () => {
                    // A transfer that was forgotten meanwhile must not be written back.
                    if (this.#entries.get(transfer.id) !== entry) return;
                    await ctx.inTx(async (txCtx) => {
                        await saveMeshTransfer(txCtx, {
                            transfer,
                            requestedDestination: entry.requestedDestination,
                            offeredByThisNode: entry.offeredByThisNode,
                        });
                    });
                })
                .catch(() => undefined);
        for (const waiter of entry.waiters) waiter();
        if (this.#closed) return;
        for (const listener of this.#listeners) {
            try {
                listener(transfer);
            } catch {
                // A listener fault must not stop a transfer.
            }
        }
    }

    /** Resolve at the next published change of `entry`, after `ms`, or when `signal` aborts. */
    async #changed(
        entry: Entry,
        ms: number | undefined,
        signal: AbortSignal | undefined,
    ): Promise<void> {
        await new Promise<void>((resolve) => {
            const done = (): void => {
                clearTimeout(timer);
                entry.waiters.delete(done);
                signal?.removeEventListener("abort", done);
                resolve();
            };
            const timer = ms === undefined ? undefined : setTimeout(done, ms);
            timer?.unref();
            entry.waiters.add(done);
            signal?.addEventListener("abort", done, { once: true });
        });
    }

    /** End a transfer for good, and forget the oldest finished ones beyond the registry's bound. */
    async #finish(
        entry: Entry,
        state: "completed" | "failed" | "cancelled",
        error: string | null,
    ): Promise<void> {
        if (FINISHED.includes(entry.transfer.state)) return;
        this.#update(
            entry,
            { state, error: error === null ? null : error.slice(0, 1024), finishedAt: Date.now() },
            true,
        );
        await entry.saving;
        const finished = [...this.#entries.values()]
            .filter((candidate) => FINISHED.includes(candidate.transfer.state))
            .sort(
                (left, right) => (right.transfer.finishedAt ?? 0) - (left.transfer.finishedAt ?? 0),
            );
        const ctx = this.#ctx;
        for (const old of finished.slice(MAX_RECENT_TRANSFERS)) {
            this.#entries.delete(old.transfer.id);
            await ctx
                ?.inTx(async (txCtx) => await deleteMeshTransfer(txCtx, old.transfer.id))
                .catch(() => undefined);
        }
    }

    /** Cancel a transfer on this node: mark it, stop its run, and remove its partial files. */
    async #stop(entry: Entry, reason: string): Promise<void> {
        if (FINISHED.includes(entry.transfer.state)) return;
        await this.#finish(entry, "cancelled", reason);
        const ctx = this.#requireCtx();
        await this.#durable.cancel(ctx, operationId(entry.transfer.id)).catch(() => undefined);
        await this.#removeParts(entry);
    }

    async #removeParts(entry: Entry): Promise<void> {
        for (const part of entry.parts) {
            entry.parts.delete(part);
            await unlink(part).catch(() => undefined);
        }
    }

    /** The durable run of one transfer. It returns only when the transfer has ended or must wait for a restart. */
    async #run(ctx: Context, transferId: string): Promise<void> {
        const entry = this.#entries.get(transferId);
        if (entry === undefined || FINISHED.includes(entry.transfer.state)) return;
        const nodeId = entry.transfer.nodeId;
        let backoff = 500;
        for (;;) {
            const before = entry.received;
            try {
                if (entry.transfer.direction === "incoming") await this.#receive(ctx, entry);
                else await this.#follow(ctx, entry);
                return;
            } catch (error) {
                if (FINISHED.includes(entry.transfer.state)) {
                    await this.#removeParts(entry);
                    return;
                }
                // The daemon is stopping: the record stays as it is, and the next start resumes.
                if (this.#stopping(ctx)) return;
                if (!(error instanceof LinkDown)) {
                    const cancelled =
                        error instanceof TransferRefusal && error.code === "cancelled";
                    await this.#finish(
                        entry,
                        cancelled ? "cancelled" : "failed",
                        error instanceof Error ? error.message : "The transfer failed.",
                    );
                    if (cancelled) await this.#removeParts(entry);
                    return;
                }
                // A transfer that never reached the other node says so at once; one that was
                // under way waits for the session and takes up again.
                if (entry.transfer.state === "queued" && error.code === "peer_offline") {
                    await this.#finish(
                        entry,
                        "failed",
                        await this.#mesh.describeFailure(ctx, nodeId, {
                            code: error.code,
                            message: error.message,
                        }),
                    );
                    return;
                }
                if (entry.transfer.state !== "queued")
                    this.#update(
                        entry,
                        {
                            state: "waiting",
                            error: `Node ${nodeId} is not answering. The transfer resumes by itself when it does.`,
                        },
                        true,
                    );
            }
            // A pass that moved bytes earned a quick retry; one that moved none waits longer.
            backoff = entry.received > before ? 500 : Math.min(backoff * 2, 10000);
            try {
                await this.#linkUp(ctx, nodeId, backoff);
            } catch (error) {
                if (this.#stopping(ctx)) return;
                await this.#finish(
                    entry,
                    "failed",
                    error instanceof Error ? error.message : "The transfer failed.",
                );
                return;
            }
        }
    }

    /** Wait `pause` ms, then until the session to `nodeId` is ready. Throws when `ctx` ends. */
    async #linkUp(ctx: Context, nodeId: string, pause: number): Promise<void> {
        const signal = ctx.lifetime;
        for (let first = true; ; first = false) {
            await new Promise<void>((resolve) => {
                let unsubscribe = (): void => undefined;
                const done = (): void => {
                    clearTimeout(timer);
                    unsubscribe();
                    signal?.removeEventListener("abort", done);
                    resolve();
                };
                const timer = setTimeout(done, first ? pause : 5000);
                timer.unref();
                // The pause is always sat out; after it, a change of the registry ends the wait.
                if (!first) unsubscribe = this.#mesh.onUpdated(done);
                signal?.addEventListener("abort", done, { once: true });
            });
            if (signal?.aborted === true || this.#closed) throw new TransferStopped();
            const node = await this.#mesh.node(ctx, nodeId);
            if (node === undefined) throw new Error(`Node ${nodeId} is no longer configured here.`);
            if (node.online) return;
        }
    }

    /** Ask the other node, and turn every way of not getting an answer into the right error. */
    async #call<Params extends TSchema, Result extends TSchema>(
        ctx: Context,
        nodeId: string,
        method: MeshRpcMethod<Params, Result>,
        params: Static<Params>,
        timeoutMs: number,
    ): Promise<Static<Result>> {
        const answer = await this.#mesh.request(ctx, nodeId, method, params, { timeoutMs });
        if (answer.ok) return answer.result;
        if (ctx.lifetime?.aborted === true) throw new TransferStopped();
        const { code } = answer.error;
        if (
            code === "peer_offline" ||
            code === "timeout" ||
            code === "busy" ||
            code === "cancelled"
        )
            throw new LinkDown(code, answer.error.message);
        throw new Error(await this.#mesh.describeFailure(ctx, nodeId, answer.error));
    }

    /** Receive a transfer: list, settle the destination, then fetch every file not yet done. */
    async #receive(ctx: Context, entry: Entry): Promise<void> {
        const manifest = await this.#manifest(ctx, entry);
        const { id, nodeId, ifExists } = entry.transfer;
        const platform = process.platform;
        const policy = await this.#policy();
        let folder: string;
        let rootName: string;
        if (entry.transfer.destination === null) {
            const requested =
                entry.requestedDestination ??
                this.#config.meshInboxPath(
                    platform === "win32" ? sanitizeWindowsName(nodeId) : nodeId,
                );
            folder = await resolveTransferDestination(requested, this.#home, policy);
            const root = sanitizeTransferPath(manifest.name, platform);
            if (!root.ok || root.segments.length !== 1)
                throw new Error(
                    `Node ${nodeId} named the source "${manifest.name}", which cannot be written here.`,
                );
            rootName =
                ifExists === "rename"
                    ? renamedTransferRoot(root.path, (name) => exists(nodePath.join(folder, name)))
                    : root.path;
            this.#update(
                entry,
                {
                    destination: nodePath.join(folder, rootName),
                    kind: manifest.kind,
                    state: "running",
                    error: null,
                },
                true,
            );
            // The chosen name must outlive a crash before anything is written under it.
            await entry.saving;
        } else {
            folder = await resolveTransferDestination(
                nodePath.dirname(entry.transfer.destination),
                this.#home,
                policy,
            );
            rootName = nodePath.basename(entry.transfer.destination);
        }
        const folders = new TransferFolders(folder, platform);
        const plan = planTransferTargets(manifest.entries, platform);
        const files: PlannedFile[] = [];
        const refused: MeshTransferFile[] = [];
        const directories: string[][] = [];
        let filesTotal = 0;
        manifest.entries.forEach((listed, index) => {
            const target = plan[index]!;
            if (listed.kind === "file") filesTotal++;
            if (!target.ok) {
                if (listed.kind === "file")
                    refused.push(failed(listed.path, listed.size, target.reason));
                return;
            }
            const segments = [rootName, ...target.target.split("/").slice(1)];
            if (listed.kind === "file") files.push({ entry: listed, segments });
            else directories.push(segments);
        });
        // What an earlier run of this same transfer already finished is not fetched again.
        const done = new Map<string, MeshTransferFile>();
        const root = this.#requireCtx();
        for (let offset = 0; ; offset += MAX_TRANSFER_FILE_PAGE) {
            const page = await root.inTx(
                async (txCtx) =>
                    await queryMeshTransferFiles(txCtx, id, offset, MAX_TRANSFER_FILE_PAGE),
            );
            for (const file of page) if (file.status !== "failed") done.set(file.path, file);
            if (page.length < MAX_TRANSFER_FILE_PAGE) break;
        }
        const pending = files.filter((file) => !done.has(file.entry.path));
        // Bytes an interrupted run left in `.part` files count from the start, so progress
        // never goes backwards across an interruption; a part the source does not confirm is
        // taken off again when its file is reached.
        const kept = new Map<string, number>();
        for (const file of pending) {
            const part = transferPartPath(folders.path(file.segments), id);
            const stats = await lstat(part).catch(() => undefined);
            const resume =
                stats?.isFile() === true ? transferResumeOffset(stats.size, file.entry.size) : 0;
            if (resume > 0) kept.set(file.entry.path, resume);
        }
        this.#update(
            entry,
            {
                state: "running",
                error: null,
                kind: manifest.kind,
                filesTotal,
                bytesTotal: manifest.totalBytes,
                filesDone: files.length - pending.length,
                filesFailed: 0,
                bytesDone:
                    files.reduce(
                        (sum, file) => sum + (done.has(file.entry.path) ? file.entry.size : 0),
                        0,
                    ) + [...kept.values()].reduce((sum, bytes) => sum + bytes, 0),
            },
            true,
        );
        for (const file of refused) await this.#record(entry, file);
        // With `fail`, everything that is already there is compared before anything is written,
        // so a transfer that would clobber a file leaves the destination exactly as it was.
        const unchanged = new Map<string, string>();
        if (ifExists === "fail") {
            const conflicts: string[] = [];
            for (const file of pending) {
                const target = folders.path(file.segments);
                // A denied place is refused when its file is reached; nothing there is read.
                if (transferDeniedLocation(policy, target) !== undefined) continue;
                const same = await this.#sameAsTarget(ctx, entry, file, target);
                if (same === "differs") conflicts.push(target);
                else if (same !== "absent") unchanged.set(file.entry.path, same);
            }
            if (conflicts.length > 0)
                throw new Error(
                    `${conflicts.length === 1 ? `${conflicts[0]!} already exists and differs` : `${String(conflicts.length)} files already exist and differ, for example ${conflicts[0]!}`}. Nothing was written. Use if_exists "overwrite" to replace, "rename" to keep both, or another destination.`,
                );
        }
        for (const segments of directories)
            // A folder that cannot be made fails the files inside it, each with the reason.
            await folders.ensure(segments).catch(() => undefined);
        await this.#receiveFiles(ctx, entry, pending, folders, policy, unchanged, kept);
        await this.#finish(
            entry,
            entry.transfer.filesFailed === 0 ? "completed" : "failed",
            entry.transfer.filesFailed === 0
                ? null
                : `${String(entry.transfer.filesFailed)} of ${String(filesTotal)} files could not be transferred; the others are in place. The file list says why for each.`,
        );
    }

    /** The complete listing of the source, page by page. */
    async #manifest(ctx: Context, entry: Entry): Promise<Manifest> {
        const { id, nodeId, source, ifExists } = entry.transfer;
        for (let attempt = 0; attempt < 3; attempt++) {
            const first = accepted(
                await this.#call(
                    ctx,
                    nodeId,
                    meshTransferManifestMethod,
                    {
                        transferId: id,
                        path: source,
                        destination: entry.requestedDestination,
                        ifExists,
                    },
                    MANIFEST_TIMEOUT_MS,
                ),
            );
            const entries = [...first.entries];
            let expired = false;
            while (entries.length < first.total) {
                const page = await this.#call(
                    ctx,
                    nodeId,
                    meshTransferManifestMethod,
                    {
                        transferId: id,
                        path: source,
                        listingId: first.listingId,
                        offset: entries.length,
                    },
                    MANIFEST_TIMEOUT_MS,
                );
                if (!page.ok && page.code === "listing_expired") {
                    expired = true;
                    break;
                }
                const more = accepted(page).entries;
                if (more.length === 0) throw new Error(`Node ${nodeId} ended its listing early.`);
                entries.push(...more);
            }
            if (!expired)
                return {
                    kind: first.kind,
                    name: first.name,
                    totalBytes: first.totalBytes,
                    entries,
                };
        }
        throw new Error(
            `Node ${nodeId} could not keep a listing of ${source} long enough to send it.`,
        );
    }

    /** Whether the file already at `target` is the source file: its hash, or why not. */
    async #sameAsTarget(
        ctx: Context,
        entry: Entry,
        file: PlannedFile,
        target: string,
    ): Promise<string | "absent" | "differs"> {
        const stats = await lstat(target).catch(() => undefined);
        if (stats === undefined) return "absent";
        if (!stats.isFile() || stats.size !== file.entry.size) return "differs";
        const local = createHash("sha256");
        await hashLocalBytes(local, target, stats.size, ctx.lifetime);
        const remote = await this.#remoteHash(ctx, entry, file);
        return local.digest("hex") === remote ? remote : "differs";
    }

    /** The source's SHA-256 of a file, or of its first `length` bytes, however long it takes. */
    async #remoteHash(
        ctx: Context,
        entry: Entry,
        file: PlannedFile,
        length?: number,
    ): Promise<string> {
        for (;;) {
            const answer = accepted(
                await this.#call(
                    ctx,
                    entry.transfer.nodeId,
                    meshTransferHashMethod,
                    {
                        transferId: entry.transfer.id,
                        path: entry.transfer.source,
                        file: file.entry.path,
                        size: file.entry.size,
                        mtimeMs: file.entry.mtimeMs,
                        ...(length === undefined ? {} : { length }),
                        waitMs: LONG_POLL_MS,
                    },
                    LONG_POLL_TIMEOUT_MS,
                ),
            );
            if (answer.state === "ready") return answer.sha256;
        }
    }

    /** A few files at a time. One file's failure is recorded; anything else ends the pass. */
    async #receiveFiles(
        ctx: Context,
        entry: Entry,
        pending: readonly PlannedFile[],
        folders: TransferFolders,
        policy: TransferPolicy,
        unchanged: ReadonlyMap<string, string>,
        kept: ReadonlyMap<string, number>,
    ): Promise<void> {
        const stop = new AbortController();
        const lifetime =
            ctx.lifetime === undefined ? stop.signal : AbortSignal.any([stop.signal, ctx.lifetime]);
        const workCtx = withLifetime(ctx, lifetime);
        let next = 0;
        let fatal: unknown;
        const worker = async (): Promise<void> => {
            while (fatal === undefined && !lifetime.aborted) {
                const file = pending[next++];
                if (file === undefined) return;
                try {
                    await this.#record(
                        entry,
                        await this.#receiveFile(
                            workCtx,
                            entry,
                            file,
                            folders,
                            policy,
                            unchanged,
                            kept.get(file.entry.path) ?? 0,
                        ),
                    );
                } catch (error) {
                    if (isFileFailure(error)) {
                        // A file that failed is not taken up again, so its partial file goes.
                        await this.#dropPart(entry, file, folders);
                        await this.#record(
                            entry,
                            failed(file.entry.path, file.entry.size, fileFailureMessage(error)),
                        );
                        continue;
                    }
                    fatal ??= error;
                    stop.abort();
                }
            }
        };
        await Promise.all(Array.from({ length: FILE_WORKERS }, worker));
        if (fatal !== undefined) throw fatal;
        if (lifetime.aborted) throw new TransferStopped();
    }

    /**
     * Fetch one file into its `.part` file, check it, and give it its name. A `.part` file this
     * transfer left behind is kept as far as the source confirms its bytes, by hash, and the
     * rest is fetched after it. `kept` is how many of its bytes the pass already counted.
     */
    async #receiveFile(
        ctx: Context,
        entry: Entry,
        file: PlannedFile,
        folders: TransferFolders,
        policy: TransferPolicy,
        unchanged: ReadonlyMap<string, string>,
        kept: number,
    ): Promise<MeshTransferFile> {
        const { id, ifExists } = entry.transfer;
        const { path, size } = file.entry;
        // What this file has added to the transfer's bytes so far; taken back if it fails.
        let counted = kept;
        const count = (bytes: number): void => {
            counted += bytes;
            this.#update(entry, { bytesDone: Math.max(0, entry.transfer.bytesDone + bytes) });
        };
        try {
            const target = folders.path(file.segments);
            const denied = transferDeniedLocation(policy, target);
            if (denied !== undefined)
                throw new FileFailure(
                    `${target} is inside ${denied.path}, which holds ${denied.why}.`,
                );
            const known = unchanged.get(path);
            if (known !== undefined) {
                count(size - counted);
                return unchangedFile(file, target, known);
            }
            await folders.ensure(file.segments.slice(0, -1)).catch((error: unknown) => {
                // A link or a file where a folder belongs fails this file, not the transfer.
                throw isFileSystemError(error) || !(error instanceof Error)
                    ? error
                    : new FileFailure(error.message);
            });
            const same =
                ifExists === "fail" ? "absent" : await this.#sameAsTarget(ctx, entry, file, target);
            if (same !== "absent" && same !== "differs") {
                count(size - counted);
                return unchangedFile(file, target, same);
            }
            if (same === "differs") {
                if (ifExists !== "overwrite")
                    throw new FileFailure(`${target} already exists and differs.`);
                if (!(await lstat(target)).isFile())
                    throw new FileFailure(
                        `${target} exists and is not a regular file, so it was not replaced.`,
                    );
            }
            const part = transferPartPath(target, id);
            let hash = createHash("sha256");
            let offset = 0;
            const left = await lstat(part).catch(() => undefined);
            if (left !== undefined && !left.isFile()) await unlink(part);
            const resume = left?.isFile() === true ? transferResumeOffset(left.size, size) : 0;
            if (resume > 0) {
                const prefix = createHash("sha256");
                await hashLocalBytes(prefix, part, resume, ctx.lifetime);
                const confirmed = await this.#remoteHash(ctx, entry, file, resume);
                if (prefix.copy().digest("hex") === confirmed) {
                    hash = prefix;
                    offset = resume;
                }
            }
            // The pass counted what the partial file seemed to hold; settle it with what is kept.
            count(offset - counted);
            entry.parts.add(part);
            const handle = await open(part, offset > 0 ? "r+" : "w");
            let whole: string | undefined;
            try {
                if (offset > 0) await handle.truncate(offset);
                const window = new TransferWindow(size, offset);
                const asked = new Map<number, Promise<ReadAnswer>>();
                while (!window.done) {
                    for (let chunk = window.take(); chunk !== undefined; chunk = window.take())
                        asked.set(
                            chunk.offset,
                            this.#read(ctx, entry, file, chunk.offset, chunk.length),
                        );
                    const answer = await Promise.race(asked.values());
                    asked.delete(answer.offset);
                    if (answer.data === undefined) throw answer.error;
                    whole = answer.sha256;
                    let position = window.written;
                    for (const bytes of window.deliver(answer.offset, answer.data)) {
                        await handle.write(bytes, 0, bytes.byteLength, position);
                        hash.update(bytes);
                        position += bytes.byteLength;
                        entry.received += bytes.byteLength;
                        count(bytes.byteLength);
                    }
                }
            } finally {
                await handle.close().catch(() => undefined);
            }
            const sha256 = hash.digest("hex");
            if (sha256 !== (whole ?? (await this.#remoteHash(ctx, entry, file))))
                throw new FileFailure(
                    `What arrived does not match ${path} on the sending node: it changed while it was being transferred, or was damaged on the way.`,
                );
            if (ifExists !== "overwrite" && exists(target))
                throw new FileFailure(`${target} appeared while the file was being transferred.`);
            await rename(part, target);
            entry.parts.delete(part);
            // The source's modification time and permission bits are kept where the platform
            // has them.
            const modified = new Date(file.entry.mtimeMs);
            await utimes(target, modified, modified).catch(() => undefined);
            if (file.entry.mode !== undefined && process.platform !== "win32")
                await chmod(target, file.entry.mode).catch(() => undefined);
            return { path, destination: target, size, sha256, status: "transferred", error: null };
        } catch (error) {
            // A file that failed for good no longer counts. One cut off by a closed session
            // keeps its count: its `.part` file is still there for the pass that follows.
            if (isFileFailure(error)) count(-counted);
            throw error;
        }
    }

    async #dropPart(entry: Entry, file: PlannedFile, folders: TransferFolders): Promise<void> {
        try {
            const part = transferPartPath(folders.path(file.segments), entry.transfer.id);
            entry.parts.delete(part);
            await unlink(part);
        } catch {
            // There was none, or it cannot be reached; nothing is left to remove.
        }
    }

    /** One byte range, with a permit of the window this node shares across transfers with that peer. */
    async #read(
        ctx: Context,
        entry: Entry,
        file: PlannedFile,
        offset: number,
        length: number,
    ): Promise<ReadAnswer> {
        try {
            const release = await this.#permits.acquire(entry.transfer.nodeId, ctx.lifetime);
            try {
                const answer = accepted(
                    await this.#call(
                        ctx,
                        entry.transfer.nodeId,
                        meshTransferReadMethod,
                        {
                            transferId: entry.transfer.id,
                            path: entry.transfer.source,
                            file: file.entry.path,
                            offset,
                            length,
                            size: file.entry.size,
                            mtimeMs: file.entry.mtimeMs,
                        },
                        READ_TIMEOUT_MS,
                    ),
                );
                const data = Buffer.from(answer.data, "base64");
                if (data.byteLength !== length)
                    throw new FileFailure(
                        `Node ${entry.transfer.nodeId} answered a read with the wrong number of bytes.`,
                    );
                return {
                    offset,
                    data,
                    ...(answer.sha256 === undefined ? {} : { sha256: answer.sha256 }),
                };
            } finally {
                release();
            }
        } catch (error) {
            return {
                offset,
                error: ctx.lifetime?.aborted === true ? new TransferStopped() : error,
            };
        }
    }

    /** Store what became of one file and count it. */
    async #record(entry: Entry, file: MeshTransferFile): Promise<void> {
        const ctx = this.#requireCtx();
        await ctx.inTx(async (txCtx) => await saveMeshTransferFile(txCtx, entry.transfer.id, file));
        this.#update(entry, {
            filesDone: entry.transfer.filesDone + 1,
            filesFailed: entry.transfer.filesFailed + (file.status === "failed" ? 1 : 0),
        });
    }

    /**
     * Follow a transfer the other node writes. For one this node started by sending, the other
     * node is asked first to fetch it; that request is safe to repeat. Then its record is
     * mirrored here until it ends, and its file list is copied.
     */
    async #follow(ctx: Context, entry: Entry): Promise<void> {
        const { id, nodeId } = entry.transfer;
        if (entry.transfer.state === "queued") {
            const offered = accepted(
                await this.#call(
                    ctx,
                    nodeId,
                    meshTransferOfferMethod,
                    {
                        transferId: id,
                        path: entry.transfer.source,
                        destination: entry.requestedDestination,
                        ifExists: entry.transfer.ifExists,
                    },
                    CONTROL_TIMEOUT_MS,
                ),
            );
            await this.#mirror(entry, offered.transfer);
            if (entry.transfer.state === "queued") this.#update(entry, { state: "running" }, true);
        }
        // If this node no longer controls the peer, finish the outgoing transfer instead of
        // leaving it stuck in `running` or `waiting` (which would also leave an offer live).
        if (this.#mesh.thisControlsPeer(nodeId) === false) {
            await this.#finish(entry, "failed", this.#mesh.controlRefusalMessage(nodeId));
            return;
        }
        for (;;) {
            if (this.#mesh.thisControlsPeer(nodeId) === false) {
                await this.#finish(entry, "failed", this.#mesh.controlRefusalMessage(nodeId));
                return;
            }
            const answer = await this.#call(
                ctx,
                nodeId,
                meshTransferStatusMethod,
                {
                    transferId: id,
                    ...(entry.remoteUpdatedAt === undefined
                        ? {}
                        : { seenUpdatedAt: entry.remoteUpdatedAt }),
                    waitMs: LONG_POLL_MS,
                },
                LONG_POLL_TIMEOUT_MS,
            );
            if (FINISHED.includes(entry.transfer.state)) return;
            const remote = accepted(answer).transfer;
            if (!FINISHED.includes(remote.state)) {
                await this.#mirror(entry, remote);
                continue;
            }
            const root = this.#requireCtx();
            for (let offset = 0; ; ) {
                const page: MeshTransferFilePage = accepted(
                    await this.#call(
                        ctx,
                        nodeId,
                        meshTransferFilesMethod,
                        { transferId: id, offset },
                        CONTROL_TIMEOUT_MS,
                    ),
                );
                await root.inTx(async (txCtx) => {
                    for (const file of page.files) await saveMeshTransferFile(txCtx, id, file);
                });
                if (page.nextOffset === null) break;
                offset = page.nextOffset;
            }
            await this.#mirror(entry, remote);
            return;
        }
    }

    /** Take over what the writing node's record says. The ID, direction, and peer stay this node's. */
    async #mirror(entry: Entry, remote: MeshTransfer): Promise<void> {
        entry.remoteUpdatedAt = remote.updatedAt;
        const state =
            remote.state === "queued" || FINISHED.includes(remote.state)
                ? entry.transfer.state
                : remote.state;
        this.#update(
            entry,
            {
                destination: remote.destination,
                kind: remote.kind,
                state,
                error: FINISHED.includes(remote.state) ? entry.transfer.error : remote.error,
                filesDone: remote.filesDone,
                filesFailed: remote.filesFailed,
                filesTotal: remote.filesTotal,
                bytesDone: remote.bytesDone,
                bytesTotal: remote.bytesTotal,
            },
            state !== entry.transfer.state || remote.destination !== entry.transfer.destination,
        );
        if (
            remote.state === "completed" ||
            remote.state === "failed" ||
            remote.state === "cancelled"
        )
            await this.#finish(entry, remote.state, remote.error);
    }

    /** Run a handler and answer a refusal as the result its caller reads. */
    async #answer<Result extends { ok: true }>(
        work: () => Promise<Result>,
    ): Promise<Result | { ok: false; code: MeshTransferRefusalCode; message: string }> {
        if (this.#closed)
            return { ok: false, code: "io_error", message: "That node's daemon is shutting down." };
        try {
            return await work();
        } catch (error) {
            if (error instanceof TransferRefusal)
                return { ok: false, code: error.code, message: error.message.slice(0, 1024) };
            throw error;
        }
    }

    /**
     * Whether `callerNodeId` may run `transfer.manifest`/`read`/`hash` against `path` without
     * general control: only for a live outgoing transfer this node itself offered to that exact
     * session-proven caller via `transfer.offer`, within `MESH_TRANSFER_OFFER_ACCESS_TTL_MS` of
     * `createdAt`, and only for that transfer's source path.
     */
    #isLiveOffer(callerNodeId: string, transferId: string, path: string): boolean {
        const entry = this.#entries.get(transferId);
        if (entry === undefined) return false;
        if (!entry.offeredByThisNode) return false;
        if (entry.transfer.direction !== "outgoing") return false;
        if (entry.transfer.nodeId !== callerNodeId) return false;
        if (FINISHED.includes(entry.transfer.state)) return false;
        if (Date.now() - entry.transfer.createdAt >= MESH_TRANSFER_OFFER_ACCESS_TTL_MS)
            return false;
        return entry.transfer.source === path;
    }

    /** The transfer `nodeId` is the other end of, or a refusal. */
    #known(transferId: string, nodeId: string): Entry {
        const entry = this.#entries.get(transferId);
        if (entry === undefined || entry.transfer.nodeId !== nodeId)
            throw new TransferRefusal(
                "unknown_transfer",
                "This node knows no such transfer with that node.",
            );
        return entry;
    }

    /** Refuse the reads of a transfer this node cancelled. */
    #assertServing(transferId: string, nodeId: string): void {
        const entry = this.#entries.get(transferId);
        if (entry?.transfer.nodeId === nodeId && entry.transfer.state === "cancelled")
            throw new TransferRefusal(
                "cancelled",
                `The transfer was cancelled on node ${this.#mesh.nodeId ?? "the sending node"}.`,
            );
    }

    async #serveManifest(
        ctx: Context,
        params: Static<typeof meshTransferManifestMethod.params>,
        nodeId: string,
    ) {
        this.#assertServing(params.transferId, nodeId);
        const now = Date.now();
        for (const [listingId, cached] of this.#listings)
            if (cached.expiresAt <= now) this.#listings.delete(listingId);
        let listingId = params.listingId;
        let cached = listingId === undefined ? undefined : this.#listings.get(listingId);
        if (
            listingId !== undefined &&
            (cached?.nodeId !== nodeId || cached?.transferId !== params.transferId)
        )
            throw new TransferRefusal(
                "listing_expired",
                "That listing is no longer kept; list again.",
            );
        if (cached === undefined) {
            const policy = await this.#policy();
            const source = await resolveTransferSource(params.path, this.#home, policy);
            const listing = await listTransferSource(source, policy, ctx.lifetime);
            cached = {
                nodeId,
                transferId: params.transferId,
                source,
                listing,
                expiresAt: now + LISTING_TTL_MS,
            };
            listingId = createId();
            while (this.#listings.size >= MAX_LISTINGS)
                this.#listings.delete(this.#listings.keys().next().value!);
            this.#listings.set(listingId, cached);
            await this.#noteFetch(ctx, params, nodeId);
        }
        const offset = params.offset ?? 0;
        const entries: MeshTransferManifestEntry[] = [];
        let bytes = 0;
        for (const listed of cached.listing.entries.slice(
            offset,
            offset + MAX_MANIFEST_PAGE_ENTRIES,
        )) {
            bytes += Buffer.byteLength(JSON.stringify(listed)) + 1;
            if (entries.length > 0 && bytes > MAX_MANIFEST_PAGE_BYTES) break;
            entries.push(listed);
        }
        return {
            ok: true as const,
            listingId: listingId!,
            kind: cached.source.kind,
            name: cached.source.name,
            total: cached.listing.entries.length,
            totalBytes: cached.listing.totalBytes,
            offset,
            entries,
            skipped: cached.listing.skipped,
        };
    }

    /** A peer began fetching from this node: keep a record of it here too, and follow it. */
    async #noteFetch(
        ctx: Context,
        params: Static<typeof meshTransferManifestMethod.params>,
        nodeId: string,
    ): Promise<void> {
        if (this.#entries.has(params.transferId)) return;
        // When this node cannot poll the peer's `transfer.status`, do not create an un-pollable
        // noted entry or start a follow run that would remain `running` indefinitely.
        if (this.#mesh.thisControlsPeer(nodeId) === false) return;
        const now = Date.now();
        await this.#admit(
            ctx,
            {
                id: params.transferId,
                direction: "outgoing",
                nodeId,
                source: params.path,
                destination: null,
                kind: null,
                ifExists: params.ifExists ?? "fail",
                state: "running",
                error: null,
                filesDone: 0,
                filesFailed: 0,
                filesTotal: 0,
                bytesDone: 0,
                bytesTotal: 0,
                createdAt: now,
                updatedAt: now,
                finishedAt: null,
            },
            params.destination ?? null,
            false,
        ).catch(() => undefined);
    }

    async #servedFile(
        params: { transferId: string; path: string; file: string },
        nodeId: string,
    ): Promise<string> {
        this.#assertServing(params.transferId, nodeId);
        const policy = await this.#policy();
        const source = await resolveTransferSource(params.path, this.#home, policy);
        return await resolveTransferFile(source, params.file, policy);
    }

    async #serveRead(params: Static<typeof meshTransferReadMethod.params>, nodeId: string) {
        const file = await this.#servedFile(params, nodeId);
        const data = await readTransferChunk(file, params.offset, params.length, params);
        const whole = params.offset === 0 && params.length === params.size;
        return {
            ok: true as const,
            data: data.toString("base64"),
            ...(whole ? { sha256: createHash("sha256").update(data).digest("hex") } : {}),
        };
    }

    /** Hash in the module's own lifetime, so a caller that stops waiting does not stop the hash. */
    async #serveHash(
        ctx: Context,
        params: Static<typeof meshTransferHashMethod.params>,
        nodeId: string,
    ) {
        const file = await this.#servedFile(params, nodeId);
        if (params.length !== undefined && params.length > params.size)
            throw new TransferRefusal("invalid_path", "The range lies outside the file.");
        const key = [file, params.size, params.mtimeMs, params.length ?? ""].join("\u0000");
        let hashing = this.#hashes.get(key);
        if (hashing === undefined) {
            hashing = hashTransferFile(file, params.length, params, this.#lifetime.signal);
            // A failed hash is not kept: the next request reads the file again.
            hashing.catch(() => {
                if (this.#hashes.get(key) === hashing) this.#hashes.delete(key);
            });
            while (this.#hashes.size >= MAX_HASHES)
                this.#hashes.delete(this.#hashes.keys().next().value!);
            this.#hashes.set(key, hashing);
        }
        const sha256 = await Promise.race([
            hashing,
            new Promise<undefined>((resolve) => {
                const timer = setTimeout(() => resolve(undefined), params.waitMs);
                timer.unref();
                ctx.lifetime?.addEventListener("abort", () => resolve(undefined), { once: true });
            }),
        ]);
        return sha256 === undefined
            ? { ok: true as const, state: "pending" as const }
            : { ok: true as const, state: "ready" as const, sha256 };
    }

    /** A peer asks this node to fetch from it. Asking again for the same transfer changes nothing. */
    async #serveOffer(
        ctx: Context,
        params: Static<typeof meshTransferOfferMethod.params>,
        nodeId: string,
    ) {
        const existing = this.#entries.get(params.transferId);
        if (existing !== undefined) {
            if (existing.transfer.nodeId !== nodeId || existing.transfer.direction !== "incoming")
                throw new TransferRefusal(
                    "unknown_transfer",
                    "That transfer ID is already in use on this node.",
                );
            return { ok: true as const, transfer: existing.transfer };
        }
        const destination = params.destination ?? null;
        if (destination !== null) {
            // A destination this node would refuse is refused now, not after the listing.
            const decision = evaluateTransferPath(
                await this.#policy(),
                expandTransferLocation(destination, this.#home),
            );
            if (!decision.allowed && decision.code === "denied")
                throw new TransferRefusal("denied", decision.message);
        }
        const transfer = await this.#create(ctx, "incoming", {
            id: params.transferId,
            nodeId,
            path: params.path,
            ...(destination === null ? {} : { destination }),
            ...(params.ifExists === undefined ? {} : { ifExists: params.ifExists }),
        });
        return { ok: true as const, transfer };
    }

    async #serveStatus(
        ctx: Context,
        params: Static<typeof meshTransferStatusMethod.params>,
        nodeId: string,
    ) {
        const entry = this.#known(params.transferId, nodeId);
        const waitMs = params.waitMs ?? 0;
        if (
            waitMs > 0 &&
            entry.published.updatedAt === params.seenUpdatedAt &&
            !FINISHED.includes(entry.transfer.state)
        )
            await this.#changed(entry, waitMs, ctx.lifetime);
        return { ok: true as const, transfer: entry.published };
    }
}

function entryOf(
    transfer: MeshTransfer,
    requestedDestination: string | null,
    offeredByThisNode: boolean,
): Entry {
    return {
        transfer,
        requestedDestination,
        offeredByThisNode,
        published: transfer,
        waiters: new Set(),
        timer: undefined,
        publishedAt: 0,
        parts: new Set(),
        remoteUpdatedAt: undefined,
        received: 0,
        saving: Promise.resolve(),
    };
}

function operationId(transferId: string): string {
    return `mesh-transfer:${transferId}`;
}

/** The accepted variant of a procedure's result; a refusal becomes the error its code names. */
function accepted<Result extends Refusable>(result: Result): Extract<Result, { ok: true }> {
    if (result.ok) return result as Extract<Result, { ok: true }>;
    throw new TransferRefusal(result.code as MeshTransferRefusalCode, result.message);
}

function failed(path: string, size: number, error: string): MeshTransferFile {
    return {
        path,
        destination: null,
        size,
        sha256: null,
        status: "failed",
        error: error.slice(0, 1024),
    };
}

/** An identical file was already in place. */
function unchangedFile(file: PlannedFile, target: string, sha256: string): MeshTransferFile {
    return {
        path: file.entry.path,
        destination: target,
        size: file.entry.size,
        sha256,
        status: "unchanged",
        error: null,
    };
}

function exists(path: string): boolean {
    try {
        lstatSync(path);
        return true;
    } catch {
        return false;
    }
}

/**
 * Whether an error concerns one file alone: this node could not write it, or the sending node
 * refused it. Anything else, a closed session above all, ends the pass for every file.
 */
function isFileFailure(error: unknown): boolean {
    return (
        error instanceof FileFailure ||
        (error instanceof TransferRefusal && error.code !== "cancelled") ||
        isFileSystemError(error)
    );
}

function isFileSystemError(error: unknown): error is NodeJS.ErrnoException {
    return (
        error instanceof Error &&
        typeof (error as NodeJS.ErrnoException).code === "string" &&
        typeof (error as NodeJS.ErrnoException).syscall === "string"
    );
}

function fileFailureMessage(error: unknown): string {
    if (isFileSystemError(error))
        return error.code === "ENOSPC"
            ? "This node's disk is full."
            : `This node could not write it (${error.code ?? "unknown"}${error.path === undefined ? "" : ` at ${error.path}`}).`;
    return error instanceof Error ? error.message : "The file could not be transferred.";
}
