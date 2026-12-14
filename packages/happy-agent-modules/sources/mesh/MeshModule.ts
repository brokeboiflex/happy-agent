import os from "node:os";
import { isDeepStrictEqual } from "node:util";
import type { AgentModule, AgentModuleHooks } from "@slopus/happy-agent-base";
import { withAgentDatabase } from "@slopus/happy-agent-base";
import { Type, type Static, type TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { afterCommit, delay, detach, withLifetime, type Context } from "@steve.kite/stdlib";
import { ConfigModule } from "../config/index.js";
import { DurableFunctionsModule } from "../durableFunctions/index.js";
import type { MobileConnectorModule } from "../mobileConnector/index.js";
import { NodeModule } from "../node/index.js";
import { PeerMessagingModule, type PeerLink, type PeerMeshFrame } from "../peerMessaging/index.js";
import { SurfacesModule } from "../surfaces/index.js";
import { createUuidV7Factory } from "../utils/createUuidV7.js";
import { MeshLinksController } from "./MeshLinks.js";
import {
    meshNodeRecordSchema,
    meshWakePacketSchema,
    meshWakeTargetSchema,
    readMeshNodeRecord,
    type MeshGpu,
    type MeshLinks,
    type MeshLinksUpdateRequest,
    type MeshLinksUpdateResponse,
    type MeshNode,
    type MeshNodeRecord,
    type MeshNodeServices,
    type MeshSnapshot,
    type MeshWakeAttempt,
    type MeshWakePacket,
    type MeshWakeResult,
    type MeshWakeTarget,
} from "./MeshNode.js";
import { MeshPairing } from "./MeshPairing.js";
import type {
    MeshInvitation,
    MeshInvitationCreated,
    MeshNodeRemoval,
    MeshPairingAccepted,
} from "./MeshPairingProtocol.js";
import {
    defineMeshRpcMethod,
    MeshRpc,
    type MeshRpcError,
    type MeshRpcHandler,
    type MeshRpcHandlerOptions,
    type MeshRpcMethod,
    type MeshRpcRequestOptions,
    type MeshRpcResult,
} from "./MeshRpc.js";
import { meshAdapterSignature, meshWakeInterfaces } from "./impl/meshInterfaces.js";
import { meshWakePlan, meshWakeTransmit } from "./impl/meshMagicPacket.js";
import { meshGpus, meshNodeRecord } from "./impl/meshNodeRecord.js";
import { readPhysicalAdapterMacs } from "./impl/meshPhysicalAdapters.js";
import { meshLinksMigrations } from "./persistence/meshLinks.js";
import {
    deleteMeshNode,
    meshMigrations,
    queryMeshNodes,
    saveMeshNode,
    saveMeshNodeControl,
    type StoredMeshNode,
} from "./persistence/meshNodes.js";
import { meshPairingMigrations } from "./persistence/meshPairings.js";
import { meshPairingTools } from "./tools/meshPairingTools.js";
import { meshTools } from "./tools/meshTools.js";

const WATCH = "mesh-node-watch";
/** How often the local record is compared with what the operating system reports now. */
const REFRESH_INTERVAL_MS = 30000;
/** A record is announced without hardware that has not answered by then, and again once it has. */
const PROBE_WAIT_MS = 3000;
const MAX_PROBE_ATTEMPTS = 3;
const WAKE_RELAY_TIMEOUT_MS = 5000;

/** Static on purpose: live node state in the prompt would defeat prompt caching. */
const INSTRUCTIONS =
    "This installation is one node in a mesh of the person's own devices. Other nodes may be reachable and may offer hardware this one lacks, such as a GPU. Call list_nodes to see every node, whether it is online, and what it offers before assuming work has to run here. An offline node that can be woken is started with wake_node; it takes a while to come up, so read list_nodes again before relying on it. Nodes are addressed by the node IDs send_peer_agent_message uses.";

/** Ask a node to send magic packets from its own interfaces on the targets' subnets. */
export const meshWakeSendMethod = defineMeshRpcMethod({
    name: "wake.send",
    access: "link",
    params: Type.Object({
        targets: Type.Array(meshWakeTargetSchema, { minItems: 1, maxItems: 32 }),
    }),
    /** Empty when the node has no interface on any target's subnet. */
    result: Type.Object({ packets: Type.Array(meshWakePacketSchema, { maxItems: 64 }) }),
});

/** One configured peer: what is stored about it, and the session it has now. */
interface PeerState {
    readonly record: MeshNodeRecord | null;
    readonly recordedAt: number | null;
    readonly lastOnlineAt: number | null;
    /** Whether this computer lets that peer control it. */
    readonly peerControlsThis: boolean;
    /** The ready session, or `null` while the peer is offline. */
    readonly sessionId: string | null;
    readonly onlineSince: number | null;
}
const UNKNOWN_PEER: PeerState = {
    record: null,
    recordedAt: null,
    lastOnlineAt: null,
    peerControlsThis: true,
    sessionId: null,
    onlineSince: null,
};

/**
 * The mesh: what every node is, whether it is reachable, procedures between nodes, and waking
 * one that sleeps. It rides the peer-messaging sessions and adds no listener of its own.
 */
export class MeshModule implements AgentModule {
    readonly name = "mesh";
    readonly migrations = [...meshMigrations, ...meshPairingMigrations, ...meshLinksMigrations];
    readonly #config: ConfigModule;
    readonly #node: NodeModule;
    readonly #peers: PeerMessagingModule;
    readonly #surfaces: SurfacesModule;
    readonly #durable: DurableFunctionsModule;
    readonly #mobileConnector: MobileConnectorModule | undefined;
    readonly #rpc: MeshRpc;
    readonly #pairing: MeshPairing;
    readonly #links: MeshLinksController;
    readonly #listeners = new Set<(snapshot: MeshSnapshot) => void>();
    readonly #unsubscribe: Array<() => void> = [];
    readonly #nextVersion = createUuidV7Factory();
    readonly #states = new Map<string, PeerState>();
    /** Enabled peer IDs from the previous sync pass (excludes disabled configured peers). */
    readonly #activePeers = new Set<string>();
    /** Records received and not yet stored; a newer one replaces an older one. */
    readonly #incoming = new Map<string, MeshNodeRecord>();
    /** Per peer, the session and record of the last announcement that was written. */
    readonly #announced = new Map<string, string>();
    readonly #startedAt = Date.now();
    #liveSessions = new Map<string, string>();
    #readyMeshSessions = new Map<string, string>();
    #ctx: Context | undefined;
    #self: { record: MeshNodeRecord; recordedAt: number } | undefined;
    #services: MeshNodeServices = {};
    #gpus: MeshGpu[] = [];
    #gpuProbes = 0;
    #physicalMacs: Set<string> | undefined;
    #adapterSignature: string | undefined;
    #adapterProbes = 0;
    #probing: Promise<void> | undefined;
    #version = this.#nextVersion();
    #syncing: Promise<void> | undefined;
    #dirty = false;
    #engaged = false;
    #started = false;
    #closed = false;

    constructor(
        config: ConfigModule,
        node: NodeModule,
        peerMessaging: PeerMessagingModule,
        surfaces: SurfacesModule,
        durable: DurableFunctionsModule,
        mobileConnector?: MobileConnectorModule,
    ) {
        this.#config = config;
        this.#node = node;
        this.#peers = peerMessaging;
        this.#surfaces = surfaces;
        this.#durable = durable;
        this.#mobileConnector = mobileConnector;
        this.#rpc = new MeshRpc(
            (nodeId, frame) => peerMessaging.sendMeshFrame(nodeId, frame),
            (nodeId) => this.peerControlsThis(nodeId),
        );
        this.#rpc.register(meshWakeSendMethod, async (_ctx, params) => ({
            packets: await this.#wakeSend(params.targets),
        }));
        this.#pairing = new MeshPairing({
            config,
            node,
            peers: peerMessaging,
            rpc: this.#rpc,
            self: async (ctx) => await this.#currentRecord(ctx),
            savePeerControl: async (txCtx, nodeId, peerControlsThis) => {
                await saveMeshNodeControl(txCtx, nodeId, peerControlsThis);
                afterCommit(txCtx, () => {
                    const current = this.#states.get(nodeId) ?? UNKNOWN_PEER;
                    this.#states.set(nodeId, { ...current, peerControlsThis });
                });
            },
            changed: () => this.#requestSync(),
        });
        this.#links = new MeshLinksController({
            rpc: this.#rpc,
            selfNodeId: () => this.#peers.nodeId,
            isPeer: (nodeId) => this.#peers.links().some((link) => link.nodeId === nodeId),
            isPeerMeshOnline: (nodeId) =>
                this.#peers
                    .links()
                    .some((link) => link.nodeId === nodeId && link.connected && link.mesh),
            peerSource: (nodeId) => this.#pairing.source(nodeId),
            peerControlsThis: (nodeId) => this.peerControlsThis(nodeId),
            thisControlsPeer: (nodeId) => this.thisControlsPeer(nodeId),
            peerRecord: (nodeId) => this.#states.get(nodeId)?.record ?? null,
            setLocalPeerControl: async (ctx, nodeId, peerControlsThis) =>
                await this.setPeerControl(ctx, nodeId, peerControlsThis),
            createInvitation: async (ctx, options) => await this.createInvitation(ctx, options),
            acceptInvitation: async (ctx, code, options) =>
                await this.acceptInvitation(ctx, code, options),
            removeNode: async (ctx, nodeId) => await this.removeNode(ctx, nodeId),
            forgetCaller: (nodeId) => this.#pairing.forgetCaller(nodeId),
            changed: () => this.#requestSync(),
            syncNow: async (ctx) => await this.#syncNow(ctx),
        });
        this.#unsubscribe.push(
            peerMessaging.setMessageAuthorizer((nodeId) => this.peerControlsThis(nodeId)),
            peerMessaging.onLinksChanged(() => this.#linksChanged()),
            peerMessaging.onMeshFrame((nodeId, frame) => this.#frame(nodeId, frame)),
            node.onUpdated(() => this.#requestSync()),
        );
        if (mobileConnector !== undefined) {
            this.#unsubscribe.push(
                mobileConnector.onPhonesChanged(() => {
                    this.#engage();
                    this.#requestSync();
                }),
            );
        }
        durable.register({
            name: WATCH,
            argumentsSchema: Type.Object({}, { additionalProperties: false }),
            resultSchema: Type.Null(),
            executor: async (ctx) => {
                await this.#watch(ctx);
                return null;
            },
        });
    }

    readonly beforeStart = async (ctx: Context): Promise<AgentModuleHooks> => {
        const root = withAgentDatabase(detach(ctx).named("mesh"), ctx.db);
        this.#ctx = ctx.lifetime === undefined ? root : withLifetime(root, ctx.lifetime);
        for (const stored of await ctx.inTx(queryMeshNodes))
            this.#states.set(stored.nodeId, {
                record: stored.record,
                recordedAt: stored.recordedAt,
                lastOnlineAt: stored.lastOnlineAt,
                peerControlsThis: stored.peerControlsThis,
                sessionId: null,
                onlineSince: null,
            });
        // Before any module's afterStart, so the peer listener binds once, where it belongs.
        await this.#pairing.start(this.#ctx);
        await this.#links.start(this.#ctx);
        return {
            afterStart: () => {
                this.#started = true;
                this.#requestSync();
            },
            // Pairing is offered before any peer exists: it is how the first one is added.
            tools: async (toolCtx, scope) => [
                ...(this.active ? meshTools(this) : []),
                ...((await this.#peers.administrator(toolCtx, scope.agent.id))
                    ? meshPairingTools(this, scope.agent.id)
                    : []),
            ],
            instructions: () => (this.active ? INSTRUCTIONS : ""),
        };
    };

    /** Whether this agent may pair and remove devices: only an active admin bot. */
    async administrator(ctx: Context, agentId: string): Promise<boolean> {
        return await this.#peers.administrator(ctx, agentId);
    }

    /**
     * Open an invitation for one other installation and return its pairing code. This turns
     * peer messaging on and makes the peer listener reachable from other machines, unless the
     * person bound it to an address of their own. Throws `MeshPairingError`.
     */
    async createInvitation(
        ctx: Context,
        options?: { readonly peerControlsThis?: boolean },
    ): Promise<MeshInvitationCreated> {
        return await this.#pairing.createInvitation(ctx, options);
    }

    /** The invitations that can still be used. Their codes are not kept in a readable form. */
    invitations(): MeshInvitation[] {
        return this.#pairing.invitations();
    }

    /** Close an invitation before it is used. False when no open invitation has that ID. */
    async cancelInvitation(ctx: Context, invitationId: string): Promise<boolean> {
        return await this.#pairing.cancelInvitation(ctx, invitationId);
    }

    /**
     * Join the installation that created a pairing code. Resolves once the peer is saved and
     * its link has been started, with the node that was joined. Throws `MeshPairingError`.
     */
    async acceptInvitation(
        ctx: Context,
        code: string,
        options?: { readonly peerControlsThis?: boolean },
    ): Promise<MeshPairingAccepted> {
        return await this.#pairing.accept(ctx, code, options);
    }

    /**
     * Forget a peer on this installation and ask it to forget this one. A peer from the
     * person's `happy.toml` is not the daemon's to remove. Throws `MeshPairingError`.
     */
    async removeNode(ctx: Context, nodeId: string): Promise<MeshNodeRemoval> {
        return await this.#pairing.remove(ctx, nodeId);
    }

    /** Whether this computer lets `nodeId` control it. Fail closed for unknown nodes. */
    peerControlsThis(nodeId: string): boolean {
        const state = this.#states.get(nodeId);
        if (state !== undefined) return state.peerControlsThis;
        return this.#peers.peerSource(nodeId) !== undefined;
    }

    /**
     * Whether `nodeId` lets this computer control it, read from `nodeId`'s last announced
     * `record.links`. Returns `null` when unknown (older daemon or no record yet).
     */
    thisControlsPeer(nodeId: string): boolean | null {
        const selfId = this.#peers.nodeId;
        if (selfId === undefined) return null;
        const links = this.#states.get(nodeId)?.record?.links;
        if (links === undefined) return null;
        const entry = links.peers.find((peer) => peer.nodeId === selfId);
        return entry === undefined ? null : entry.peerControlsThis;
    }

    /** The one-sentence refusal shown to agents when a peer does not let this computer use it. */
    controlRefusalMessage(nodeId: string): string {
        const name = this.#states.get(nodeId)?.record?.name ?? nodeId;
        return `${name} does not let this computer use it. Change it in Settings › Devices.`;
    }

    /** Persist whether `nodeId` may control this installation and announce the updated record. */
    async setPeerControl(ctx: Context, nodeId: string, peerControlsThis: boolean): Promise<void> {
        await ctx.inTx(async (txCtx) => {
            await saveMeshNodeControl(txCtx, nodeId, peerControlsThis);
            afterCommit(txCtx, () => {
                const current = this.#states.get(nodeId) ?? UNKNOWN_PEER;
                this.#states.set(nodeId, { ...current, peerControlsThis });
                this.#requestSync();
            });
        });
    }

    /** Carry out a device-map link change (`PUT /v0/mesh/links`). */
    async updateLinks(
        ctx: Context,
        request: MeshLinksUpdateRequest,
    ): Promise<MeshLinksUpdateResponse> {
        return await this.#links.apply(ctx, request);
    }

    /**
     * Answer `method` when a peer asks. A feature registers its procedures from its own
     * constructor, the way it registers durable functions. One handler per method name.
     */
    registerRpcHandler<Params extends TSchema, Result extends TSchema>(
        method: MeshRpcMethod<Params, Result>,
        handler: MeshRpcHandler<Params, Result>,
        options?: MeshRpcHandlerOptions<Params>,
    ): void {
        this.#rpc.register(method, handler, options);
    }

    /**
     * Ask the node `nodeId` to run `method` and wait for its answer. Never throws and never
     * retries: an offline node, an unknown method, a deadline, and a failed handler are all
     * `{ ok: false, error }`.
     */
    async request<Params extends TSchema, Result extends TSchema>(
        ctx: Context,
        nodeId: string,
        method: MeshRpcMethod<Params, Result>,
        params: Static<Params>,
        options?: MeshRpcRequestOptions,
    ): Promise<MeshRpcResult<Static<Result>>> {
        return await this.#rpc.request(ctx, nodeId, method, params, options);
    }

    /** This node first, then every configured peer with its link state and last known record. */
    async nodes(ctx: Context): Promise<MeshSnapshot> {
        if (this.#self === undefined || this.#syncing !== undefined) {
            this.#engage();
            this.#requestSync();
            await this.#syncing;
        }
        // Before the daemon has started, or after a failed pass, the record is built here.
        if (this.#self === undefined) await this.#refreshSelf(ctx);
        return this.#snapshot();
    }

    /** One node of `nodes` by its node ID, or `undefined` when no such node is configured. */
    async node(ctx: Context, nodeId: string): Promise<MeshNode | undefined> {
        return (await this.nodes(ctx)).nodes.find((node) => node.nodeId === nodeId);
    }

    /** Called with the complete registry after it changed: a link, a record, or the peer set. */
    onUpdated(listener: (snapshot: MeshSnapshot) => void): () => void {
        this.#listeners.add(listener);
        return () => {
            this.#listeners.delete(listener);
        };
    }

    /**
     * Say that this node offers one service, or with `undefined` that it no longer does. Each
     * feature sets only its own property of the record's `services`, so features never overwrite
     * one another. Peers and clients learn of it as a new record.
     */
    setService<Key extends keyof MeshNodeServices>(
        key: Key,
        value: MeshNodeServices[Key] | undefined,
    ): void {
        const services = { ...this.#services };
        if (value === undefined) delete services[key];
        else services[key] = structuredClone(value);
        this.#services = services;
        this.#requestSync();
    }

    /**
     * Send Wake-on-LAN magic packets for a sleeping peer, aimed at the interfaces in its last
     * known record. This node sends from each of its interfaces on the peer's subnet, and every
     * online peer is asked to do the same from its own, so a node on another network segment
     * can still wake it through one that shares its segment. The result names who sent what, or
     * why nothing was sent. It never throws for an unreachable relay.
     */
    async wake(ctx: Context, nodeId: string): Promise<MeshWakeResult> {
        const answer = (
            outcome: MeshWakeResult["outcome"],
            message: string,
            attempts: MeshWakeAttempt[] = [],
        ): MeshWakeResult => ({ nodeId, sent: outcome === "sent", outcome, message, attempts });
        const localId = this.#peers.nodeId;
        if (nodeId === localId) return answer("self", "A node cannot wake itself.");
        await this.#syncing;
        const enabled = this.#peers.links().some((link) => link.nodeId === nodeId);
        const state = enabled ? this.#states.get(nodeId) : undefined;
        if (state === undefined || localId === undefined)
            return answer("unknown_node", `No peer with the node ID ${nodeId} is configured here.`);
        if (state.record === null)
            return answer(
                "no_record",
                `Node ${nodeId} has never announced itself to this node, so its network addresses are unknown. It has to connect once before it can be woken.`,
            );
        const targets = state.record.interfaces.map(({ mac, address, netmask }) => ({
            mac,
            address,
            netmask,
        }));
        if (targets.length === 0)
            return answer(
                "no_interfaces",
                `Node ${nodeId} reported no network interface that Wake-on-LAN can reach.`,
            );
        const relays = this.#peers
            .links()
            .filter((link) => link.connected && link.mesh && link.nodeId !== nodeId);
        const attempts = await Promise.all([
            this.#wakeSend(targets).then((packets) => wakeAttempt(localId, true, packets)),
            ...relays.map(async (relay): Promise<MeshWakeAttempt> => {
                const relayed = await this.#rpc.request(
                    ctx,
                    relay.nodeId,
                    meshWakeSendMethod,
                    { targets },
                    { timeoutMs: WAKE_RELAY_TIMEOUT_MS },
                );
                return relayed.ok
                    ? wakeAttempt(relay.nodeId, false, relayed.result.packets)
                    : {
                          nodeId: relay.nodeId,
                          self: false,
                          outcome: "unreachable",
                          packets: [],
                          error: relayed.error.message.slice(0, 512),
                      };
            }),
        ]);
        const senders = attempts.filter((attempt) => attempt.outcome === "sent");
        if (senders.length > 0)
            return answer(
                "sent",
                `A magic packet for node ${nodeId} was sent by ${senders
                    .map((attempt) => (attempt.self ? "this node" : `node ${attempt.nodeId}`))
                    .join(" and ")}. It can take a minute to come online.`,
                attempts,
            );
        if (attempts.some((attempt) => attempt.outcome === "send_failed"))
            return answer(
                "send_failed",
                `A node on the subnet of node ${nodeId} tried to send a magic packet, and its operating system refused.`,
                attempts,
            );
        return answer(
            "no_node_on_subnet",
            `Neither this node nor any online peer has a network interface on the subnet of node ${nodeId}, so no magic packet could be sent.`,
            attempts,
        );
    }

    /**
     * Stop following the peers. A peer whose session is still ready was last known online now,
     * which is recorded so the next start does not date it back to when its session opened.
     */
    async close(): Promise<void> {
        if (this.#closed) return;
        this.#closed = true;
        for (const unsubscribe of this.#unsubscribe.splice(0)) unsubscribe();
        this.#links.close();
        this.#pairing.close();
        this.#rpc.close();
        await this.#syncing;
        const ctx = this.#ctx;
        const lastOnlineAt = Date.now();
        const online = [...this.#states].filter(([, state]) => state.sessionId !== null);
        if (ctx === undefined || online.length === 0) return;
        try {
            await ctx.inTx(async (txCtx) => {
                for (const [nodeId, state] of online)
                    await saveMeshNode(txCtx, {
                        nodeId,
                        record: state.record,
                        recordedAt: state.recordedAt,
                        lastOnlineAt,
                        peerControlsThis: state.peerControlsThis,
                    });
            });
        } catch {
            // The store may already be closing. The earlier, older moment then stands.
        }
    }

    /**
     * Whether there is a mesh to use: peer messaging is on and names a peer. Tools and
     * instructions, here and in the features built on the mesh, exist only while this holds.
     */
    get active(): boolean {
        return this.#peers.enabled && this.#peers.links().length > 0;
    }

    /** This installation's node ID, the one its peers address it by. */
    get nodeId(): string | undefined {
        return this.#peers.nodeId;
    }

    /**
     * One sentence for an agent or a person saying why a request to `nodeId` failed and what
     * would help: the node is not configured, is offline and can or cannot be woken, or runs a
     * daemon without the mesh or without the procedure that was asked for.
     */
    async describeFailure(ctx: Context, nodeId: string, error: MeshRpcError): Promise<string> {
        if (nodeId === this.#peers.nodeId)
            return `Node ${nodeId} is this installation; use it directly instead of through the mesh.`;
        const node = await this.node(ctx, nodeId);
        if (node === undefined)
            return `No node with the ID ${nodeId} is configured here. Call list_nodes for the node IDs.`;
        if (error.code === "peer_offline")
            return node.wakeable
                ? `Node ${nodeId} is offline. It can be woken: call wake_node for it, wait until list_nodes shows it online, then try again.`
                : `Node ${nodeId} is offline, and it has announced no network interface it could be woken through, so it has to be started on that machine.`;
        if (error.code === "unsupported")
            return `Node ${nodeId} is connected, but its daemon does not support the mesh. It has to be updated before work or files can be sent to it.`;
        if (error.code === "unknown_method")
            return `Node ${nodeId} is online, but its daemon does not offer this feature yet. It has to be updated.`;
        if (error.code === "forbidden") return this.controlRefusalMessage(nodeId);
        return `Node ${nodeId} did not answer: ${error.message}`;
    }

    /** Send from every local interface on a target's subnet. Reads the interfaces afresh. */
    async #wakeSend(targets: readonly MeshWakeTarget[]): Promise<MeshWakePacket[]> {
        const local = meshWakeInterfaces(os.networkInterfaces(), this.#physicalMacs);
        return await meshWakeTransmit(meshWakePlan(local, targets));
    }

    #frame(nodeId: string, frame: PeerMeshFrame): void {
        if (this.#closed || this.#ctx === undefined) return;
        if (frame.type !== "node") {
            this.#rpc.receive(this.#ctx, nodeId, frame);
            return;
        }
        // A record this build cannot read leaves the last known one in place.
        const record = readMeshNodeRecord(frame.node);
        if (record === null) return;
        this.#incoming.set(nodeId, record);
        this.#requestSync();
    }

    /** Runs synchronously with the session event, so requests on a closed session fail at once. */
    #linksChanged(): void {
        const live = new Map<string, string>();
        for (const link of this.#peers.links())
            if (link.connected && link.sessionId !== null) live.set(link.nodeId, link.sessionId);
        for (const [nodeId, sessionId] of this.#liveSessions)
            if (live.get(nodeId) !== sessionId) this.#rpc.disconnect(nodeId);
        this.#liveSessions = live;
        this.#requestSync();
    }

    /**
     * Nothing about this machine is probed until the mesh is used: a peer is configured, or a
     * client or tool reads the registry. A daemon that never does either starts no program.
     */
    #engage(): void {
        if (this.#engaged || this.#ctx === undefined || this.#closed) return;
        this.#engaged = true;
        this.#startProbe();
        // One worker, whoever asks first. A row a crash left behind is the same operation.
        void this.#durable
            .invoke(this.#ctx, {
                function: WATCH,
                arguments: {},
                operationId: WATCH,
                lockKeys: [WATCH],
            })
            .catch(() => undefined);
    }

    async #watch(ctx: Context): Promise<void> {
        while (!this.#closed && ctx.lifetime?.aborted !== true) {
            try {
                await delay(ctx, REFRESH_INTERVAL_MS);
            } catch {
                return;
            }
            if (!this.#engaged) continue;
            // A Wi-Fi MAC can rotate and adapters come and go, so the record is never final.
            this.#startProbe();
            this.#requestSync();
        }
    }

    /**
     * Read what one spawn each can tell: the GPUs, and on Windows which adapters are physical.
     * An empty or failed answer is tried again on later ticks, a few times. The physical
     * adapters are read again whenever the adapters themselves change.
     */
    #startProbe(): void {
        if (this.#probing !== undefined || this.#ctx === undefined || this.#closed) return;
        const ctx = this.#ctx;
        const signature = meshAdapterSignature(os.networkInterfaces());
        if (signature !== this.#adapterSignature) {
            this.#adapterSignature = signature;
            this.#adapterProbes = 0;
        }
        const gpus = this.#gpus.length === 0 && this.#gpuProbes < MAX_PROBE_ATTEMPTS;
        const adapters = process.platform === "win32" && this.#adapterProbes < MAX_PROBE_ATTEMPTS;
        if (!gpus && !adapters) return;
        this.#probing = (async () => {
            const [foundGpus, foundMacs] = await Promise.all([
                gpus
                    ? this.#surfaces
                          .hostGpus(ctx)
                          .then(meshGpus)
                          .catch(() => [])
                    : this.#gpus,
                adapters ? readPhysicalAdapterMacs(ctx.lifetime).catch(() => undefined) : undefined,
            ]);
            if (gpus) {
                this.#gpuProbes++;
                this.#gpus = foundGpus;
            }
            if (adapters) {
                // A failed read keeps the last known set and is tried again; a good one settles.
                this.#adapterProbes = foundMacs === undefined ? this.#adapterProbes + 1 : Infinity;
                this.#physicalMacs = foundMacs ?? this.#physicalMacs;
            }
        })().finally(() => {
            this.#probing = undefined;
            this.#requestSync();
        });
    }

    /** This node's record as the operating system describes the machine right now. */
    async #currentRecord(ctx: Context): Promise<MeshNodeRecord> {
        // A pass rereads the interfaces, so an address that appeared a moment ago is offered.
        this.#engage();
        this.#requestSync();
        await this.#syncing;
        const record = (await this.nodes(ctx)).nodes.find((node) => node.self)?.record;
        if (record === undefined || record === null)
            throw new Error("This node's mesh record has not been built.");
        return record;
    }

    /** Rebuild this node's record; true when it differs from the last one. */
    async #refreshSelf(ctx: Context): Promise<boolean> {
        if (this.#probing !== undefined) {
            let timer: NodeJS.Timeout | undefined;
            await Promise.race([
                this.#probing,
                new Promise<void>((resolve) => {
                    timer = setTimeout(resolve, PROBE_WAIT_MS);
                    timer.unref();
                }),
            ]);
            clearTimeout(timer);
        }
        const phones =
            this.#mobileConnector === undefined
                ? []
                : await this.#mobileConnector.meshPhones(ctx).catch(() => []);
        const enabledPeers = new Set(this.#peers.links().map((link) => link.nodeId));
        const links: MeshLinks = {
            peers: [...this.#states]
                .filter(([nodeId]) => enabledPeers.has(nodeId))
                .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
                .map(([nodeId, state]) => ({
                    nodeId,
                    name: state.record?.name ?? nodeId,
                    platform: state.record?.platform ?? "",
                    peerControlsThis: state.peerControlsThis,
                })),
            phones,
            pending: this.#links.pending(),
        };
        const record = meshNodeRecord({
            name: (await this.#node.get(ctx)).name,
            version: this.#config.configuration.version,
            gpus: this.#gpus,
            services: this.#services,
            interfaces: os.networkInterfaces(),
            physicalMacs: this.#physicalMacs,
            links,
        });
        if (this.#self !== undefined && isDeepStrictEqual(this.#self.record, record)) return false;
        // A peer ignores a record it cannot read without saying so; say so here instead.
        if (!Value.Check(meshNodeRecordSchema, record))
            ctx.log.warn("mesh:record:invalid This node's own record does not fit its schema.");
        this.#self = { record, recordedAt: Date.now() };
        return true;
    }

    /** Coalesce every reason to look again into one pass at a time. */
    #requestSync(): void {
        this.#dirty = true;
        if (this.#syncing !== undefined || !this.#started || this.#closed) return;
        const ctx = this.#ctx;
        if (ctx === undefined) return;
        this.#syncing = (async () => {
            try {
                while (this.#dirty && !this.#closed) {
                    this.#dirty = false;
                    await this.#sync(ctx);
                }
            } catch (error) {
                ctx.log.warn(
                    `mesh:sync:failed error=${error instanceof Error ? error.message : "unknown"}`,
                );
            } finally {
                this.#syncing = undefined;
            }
        })();
    }

    /** Run one coalesced sync pass and wait until it has flushed records and announcements. */
    async #syncNow(ctx: Context): Promise<void> {
        if (this.#closed) return;
        this.#engage();
        if (this.#started) {
            this.#requestSync();
            await this.#syncing;
            return;
        }
        await this.#refreshSelf(ctx);
    }

    /**
     * Bring the registry in line with the peer sessions and the records received, store what
     * must survive a restart, tell each mesh peer about this node once per session and per
     * record, and publish the registry when anything a client can see has changed.
     */
    async #sync(ctx: Context): Promise<void> {
        if (this.#peers.links().length > 0 || this.#states.size > 0) this.#engage();
        const links = this.#peers.links();
        const incoming = new Map(this.#incoming);
        const now = Date.now();
        const next = new Map<string, PeerState>();
        const saves: StoredMeshNode[] = [];
        let changed = false;
        for (const link of links) {
            const known = this.#states.get(link.nodeId);
            const current = known ?? UNKNOWN_PEER;
            let state = current;
            const sessionId = link.connected ? link.sessionId : null;
            if (sessionId !== current.sessionId)
                // Both edges are moments this daemon knew the peer to be online.
                state = {
                    ...state,
                    sessionId,
                    onlineSince: sessionId === null ? null : now,
                    lastOnlineAt: now,
                };
            const record = incoming.get(link.nodeId);
            if (record !== undefined && !isDeepStrictEqual(record, current.record))
                state = { ...state, record, recordedAt: now };
            if (known === undefined || state !== current || !this.#activePeers.has(link.nodeId))
                changed = true;
            if (
                known === undefined ||
                state.record !== current.record ||
                state.lastOnlineAt !== current.lastOnlineAt
            )
                saves.push({
                    nodeId: link.nodeId,
                    record: state.record,
                    recordedAt: state.recordedAt,
                    lastOnlineAt: state.lastOnlineAt,
                    peerControlsThis: state.peerControlsThis,
                });
            next.set(link.nodeId, state);
        }
        // Only a peer that is no longer configured (unlinked or removed from config) is deleted.
        // A configured peer that is merely disabled (`enabled = false`) keeps its row and flag,
        // and a peer currently mid-admission in `MeshPairing.#save` is never swept prematurely.
        const removed = [...this.#states.keys()].filter(
            (nodeId) =>
                !next.has(nodeId) &&
                this.#peers.peerSource(nodeId) === undefined &&
                !this.#pairing.isAdmitting(nodeId),
        );
        const disabled = [...this.#states.keys()].filter(
            (nodeId) => !next.has(nodeId) && this.#peers.peerSource(nodeId) !== undefined,
        );
        for (const nodeId of disabled) {
            const current = this.#states.get(nodeId);
            if (current === undefined) continue;
            if (
                this.#activePeers.has(nodeId) ||
                current.sessionId !== null ||
                current.record !== null ||
                current.recordedAt !== null
            ) {
                changed = true;
            }
            if (
                current.sessionId !== null ||
                current.record !== null ||
                current.recordedAt !== null
            ) {
                // Disabling a peer clears its cached record (so it cannot be woken or read),
                // while preserving its `peer_controls_this` flag (`saveMeshNode` never overwrites it).
                saves.push({
                    nodeId,
                    record: null,
                    recordedAt: null,
                    lastOnlineAt: current.sessionId !== null ? now : current.lastOnlineAt,
                    peerControlsThis: current.peerControlsThis,
                });
            }
        }
        if (removed.length > 0) changed = true;
        if (saves.length > 0 || removed.length > 0)
            await ctx.inTx(async (txCtx) => {
                for (const node of saves) await saveMeshNode(txCtx, node);
                for (const nodeId of removed) await deleteMeshNode(txCtx, nodeId);
            });
        // Only now are the records taken above settled. One that arrived meanwhile, or a pass
        // that failed before this line, leaves its record waiting for the next pass.
        for (const [nodeId, record] of incoming)
            if (this.#incoming.get(nodeId) === record) this.#incoming.delete(nodeId);
        // Install `next` without overwriting live `peerControlsThis` updates committed while the
        // save transaction awaited, and keep disabled configured peers' rows in `#states`.
        for (const nodeId of removed) {
            if (
                this.#peers.peerSource(nodeId) === undefined &&
                !this.#pairing.isAdmitting(nodeId)
            ) {
                this.#states.delete(nodeId);
            }
            this.#announced.delete(nodeId);
        }
        for (const [nodeId, state] of next) {
            const live = this.#states.get(nodeId);
            this.#states.set(
                nodeId,
                live === undefined ? state : { ...state, peerControlsThis: live.peerControlsThis },
            );
        }
        for (const nodeId of disabled) {
            const live = this.#states.get(nodeId);
            if (
                live !== undefined &&
                (live.sessionId !== null || live.record !== null || live.recordedAt !== null)
            ) {
                this.#states.set(nodeId, {
                    ...live,
                    record: null,
                    recordedAt: null,
                    sessionId: null,
                    onlineSince: null,
                    lastOnlineAt: live.sessionId !== null ? now : live.lastOnlineAt,
                });
            }
            this.#announced.delete(nodeId);
        }
        this.#activePeers.clear();
        for (const nodeId of next.keys()) this.#activePeers.add(nodeId);
        if (removed.length > 0) {
            await this.#pairing.reconcile(ctx, removed);
            await this.#links.reconcileRemovedPeers(ctx, removed);
        }
        if (await this.#links.reconcileSatisfied(ctx)) changed = true;
        // Refresh self after `#states` reflects the current peers so `record.links` is up to date
        // in the same pass.
        if (this.#engaged && (await this.#refreshSelf(ctx))) changed = true;
        this.#announce(links);
        // Trigger retries for any pending pair changes waiting on peers whose mesh session just
        // became ready.
        const nextReadyMesh = new Map<string, string>();
        for (const link of links) {
            if (link.connected && link.mesh && link.sessionId !== null) {
                nextReadyMesh.set(link.nodeId, link.sessionId);
                if (this.#readyMeshSessions.get(link.nodeId) !== link.sessionId) {
                    this.#links.onPeerReady(link.nodeId);
                }
            }
        }
        this.#readyMeshSessions = nextReadyMesh;
        if (!changed || this.#self === undefined) return;
        this.#version = this.#nextVersion();
        const snapshot = this.#snapshot();
        for (const listener of this.#listeners) {
            try {
                listener(snapshot);
            } catch {
                // A listener fault must not stop the registry from following its peers.
            }
        }
    }

    /** Write this node's record to each mesh peer that has not had it on its current session. */
    #announce(links: readonly PeerLink[]): void {
        if (this.#self === undefined) return;
        const record = this.#self.record;
        const encoded = JSON.stringify(record);
        for (const link of links) {
            if (!link.connected || !link.mesh || link.sessionId === null) {
                this.#announced.delete(link.nodeId);
                continue;
            }
            const announcement = `${link.sessionId}\n${encoded}`;
            if (this.#announced.get(link.nodeId) === announcement) continue;
            // An announcement that could not be written is tried again on the next pass.
            if (this.#peers.sendMeshFrame(link.nodeId, { type: "node", node: record }) === "sent")
                this.#announced.set(link.nodeId, announcement);
        }
    }

    #snapshot(): MeshSnapshot {
        const self = this.#self;
        if (self === undefined) throw new Error("This node's mesh record has not been built.");
        const enabledPeers = new Set(this.#peers.links().map((link) => link.nodeId));
        const peers = [...this.#states]
            .filter(([nodeId]) => enabledPeers.has(nodeId))
            .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
            .map(([nodeId, state]): MeshNode => {
                const source = this.#pairing.source(nodeId);
                return {
                    nodeId,
                    self: false,
                    online: state.sessionId !== null,
                    since: state.sessionId !== null ? state.onlineSince : state.lastOnlineAt,
                    record: state.record,
                    recordedAt: state.recordedAt,
                    wakeable: (state.record?.interfaces.length ?? 0) > 0,
                    ...(source === undefined ? {} : { source }),
                    removable: source !== undefined && source !== "config",
                    peerControlsThis: state.peerControlsThis,
                };
            });
        return {
            version: this.#version,
            nodes: [
                {
                    nodeId: this.#peers.nodeId ?? null,
                    self: true,
                    online: true,
                    since: this.#startedAt,
                    record: self.record,
                    recordedAt: self.recordedAt,
                    wakeable: self.record.interfaces.length > 0,
                },
                ...peers,
            ],
        };
    }
}

function wakeAttempt(nodeId: string, self: boolean, packets: MeshWakePacket[]): MeshWakeAttempt {
    return {
        nodeId,
        self,
        outcome:
            packets.length === 0
                ? "no_interface_on_subnet"
                : packets.some((packet) => packet.error === undefined)
                  ? "sent"
                  : "send_failed",
        packets,
    };
}
