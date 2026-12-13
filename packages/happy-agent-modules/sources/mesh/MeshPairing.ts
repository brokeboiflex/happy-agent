import { randomBytes } from "node:crypto";
import { withAgentDatabase } from "@slopus/happy-agent-base";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { detach, withLifetime, type Context } from "@steve.kite/stdlib";
import type { ConfigModule } from "../config/index.js";
import type { NodeModule } from "../node/index.js";
import type {
    PeerLinkOperation,
    PeerListenerReach,
    PeerMessagingModule,
    PeerPairingAnswer,
    PeerPairingStep,
} from "../peerMessaging/index.js";
import type { MeshNodeRecord, MeshNodeSource } from "./MeshNode.js";
import {
    MeshPairingError,
    meshPairingFinishRequestSchema,
    meshPairingFinishResponseSchema,
    meshPairingRefusalSchema,
    meshPairingStartRequestSchema,
    meshPairingStartResponseSchema,
    type MeshInvitation,
    type MeshInvitationCreated,
    type MeshNodeRemoval,
    type MeshPairingAccepted,
    type MeshPairingFailure,
} from "./MeshPairingProtocol.js";
import { defineMeshRpcMethod, type MeshRpc } from "./MeshRpc.js";
import { meshDefaultNodeId } from "./impl/meshDefaultNodeId.js";
import { MESH_PAIRING_MAX_STARTS, MeshPairingAttempts } from "./impl/meshPairingAttempts.js";
import {
    meshPairingAddress,
    meshPairingCandidates,
    meshPairingDialOrder,
    meshPairingIsLoopbackHost,
} from "./impl/meshPairingCandidates.js";
import {
    decodeMeshPairingCode,
    encodeMeshPairingCode,
    meshPairingCodeExpired,
    meshPairingCodeName,
    meshPairingHostSchema,
    MESH_PAIRING_SECRET_BYTES,
} from "./impl/meshPairingCode.js";
import {
    createMeshPairingKey,
    deriveMeshPairingSecrets,
    meshPairingBytesEqual,
    meshPairingCommitment,
    meshPairingInvitationId,
    meshPairingMac,
    meshPairingSharedSecret,
    meshPairingTranscriptHash,
    type MeshPairingKey,
} from "./impl/meshPairingCrypto.js";
import { meshPairingPost } from "./impl/meshPairingRequest.js";
import {
    deleteMeshPairing,
    queryMeshPairings,
    saveMeshPairing,
    type StoredMeshPairing,
} from "./persistence/meshPairings.js";

/** An invitation can be used for this long after it is created. */
export const MESH_INVITATION_TTL_MS = 10 * 60 * 1000;
const MAX_INVITATIONS = 8;
/** How long one address may take to answer the first request before the next is tried. */
const DIAL_TIMEOUT_MS = 4000;
/** The inviter saves the peer before it answers the second request. */
const FINISH_TIMEOUT_MS = 20000;
const FORGET_TIMEOUT_MS = 5000;
/** How long an accepted pairing waits to report the link as already up. */
const ONLINE_WAIT_MS = 5000;

/**
 * Ask a node to forget the caller: delete the caller's entry from its own settings, so removing
 * a device on one installation removes the pair on both. `forgotten` is false when that node's
 * own `happy.toml` names the caller, which the daemon does not rewrite.
 */
export const meshPairingForgetMethod = defineMeshRpcMethod({
    name: "pairing.forget",
    access: "link",
    params: Type.Object({}),
    result: Type.Object({ forgotten: Type.Boolean() }),
});

/** The handshake an invitation is in the middle of: what `start` chose and was told. */
interface Handshake {
    readonly commitment: Buffer;
    readonly joinerNodeId: string;
    readonly key: MeshPairingKey;
    readonly nonce: Buffer;
}
interface Invitation {
    readonly id: string;
    readonly secret: Buffer;
    readonly nodeId: string;
    readonly name: string;
    readonly createdAt: number;
    readonly expiresAt: number;
    readonly hosts: readonly string[];
    readonly port: number;
    /** Initial `peerControlsThis` persisted atomically when this invitation admits a peer. */
    readonly peerControlsThis: boolean;
    /** Handshakes begun; bounded so an invitation cannot be probed without end. */
    starts: number;
    handshake: Handshake | undefined;
    /** The peer is being saved; nothing else may use the invitation meanwhile. */
    completing: boolean;
}

export interface MeshPairingInput {
    readonly config: ConfigModule;
    readonly node: NodeModule;
    readonly peers: PeerMessagingModule;
    readonly rpc: MeshRpc;
    /** This node's record as it is now: the addresses an invitation offers come from it. */
    readonly self: (ctx: Context) => Promise<MeshNodeRecord>;
    /** Persist the new peer's initial `peerControlsThis` inside the same transaction that admits it. */
    readonly savePeerControl?: (
        txCtx: Context,
        nodeId: string,
        peerControlsThis: boolean,
    ) => Promise<void>;
    /** Which peers were joined by invitation has changed; the registry shows it. */
    readonly changed: () => void;
}

/**
 * Joining two installations with one code. The inviting side keeps short-lived invitations in
 * memory and answers the peer listener's two pairing routes; the joining side dials the code's
 * addresses and runs the other half of the same key agreement. Both end with the same pair
 * token in their own `[peer_messaging]` settings and a row here saying the peer was joined by
 * invitation, which is what makes it removable and keeps the inviter's listener reachable.
 *
 * ```text
 * joiner                                              inviter
 * POST /p2p/v1/pairing/start  {invitationId, C, nodeId}
 *                                        ←  {publicKey: I, nonce: Ni}
 * POST /p2p/v1/pairing/finish {invitationId, J, Nj, MAC("joiner")}
 *                                             check C and the MAC, save the peer
 *                                        ←  {mac: MAC("inviter")}
 * check the MAC, save the peer, connect
 * ```
 */
export class MeshPairing {
    readonly #config: ConfigModule;
    readonly #node: NodeModule;
    readonly #peers: PeerMessagingModule;
    readonly #rpc: MeshRpc;
    readonly #self: (ctx: Context) => Promise<MeshNodeRecord>;
    readonly #savePeerControl:
        | ((txCtx: Context, nodeId: string, peerControlsThis: boolean) => Promise<void>)
        | undefined;
    readonly #changed: () => void;
    readonly #invitations = new Map<string, Invitation>();
    readonly #paired = new Map<string, StoredMeshPairing>();
    /** Peers currently inside `#save` before `operation.applied` finishes writing `runtime.toml`. */
    readonly #admitting = new Set<string>();
    readonly #attempts = new MeshPairingAttempts();
    #ctx: Context | undefined;
    #detachRoutes: (() => void) | undefined;
    #expiry: NodeJS.Timeout | undefined;
    #closed = false;

    constructor(input: MeshPairingInput) {
        this.#config = input.config;
        this.#node = input.node;
        this.#peers = input.peers;
        this.#rpc = input.rpc;
        this.#self = input.self;
        this.#savePeerControl = input.savePeerControl;
        this.#changed = input.changed;
        this.#rpc.register(meshPairingForgetMethod, async (_ctx, _params, caller) => ({
            forgotten: this.forgetCaller(caller.nodeId),
        }));
    }

    /**
     * Read which peers were joined by invitation, and tell the listener before its first bind
     * whether one of them dials in. `root` is the module's own context, which later owns the
     * work no caller waits for.
     */
    async start(root: Context): Promise<void> {
        this.#ctx = root;
        for (const pairing of await root.inTx(queryMeshPairings))
            this.#paired.set(pairing.nodeId, pairing);
        await this.#applyReach(root);
    }

    /** Where a configured peer comes from, or `undefined` for a node that is not configured. */
    source(nodeId: string): MeshNodeSource | undefined {
        const settings = this.#peers.peerSource(nodeId);
        if (settings !== "runtime") return settings;
        return this.#paired.has(nodeId) ? "pairing" : "runtime";
    }

    /** Whether `nodeId` is mid-admission inside `#save` before `runtime.toml` has been written. */
    isAdmitting(nodeId: string): boolean {
        return this.#admitting.has(nodeId);
    }

    /**
     * Open an invitation and return its code. The installation is first made dialable: peer
     * messaging on, a node ID, and a listener another machine can reach unless the person bound
     * it to an address of their own choosing.
     */
    async createInvitation(
        ctx: Context,
        options?: { readonly peerControlsThis?: boolean },
    ): Promise<MeshInvitationCreated> {
        this.#prune(Date.now());
        if (this.#invitations.size >= MAX_INVITATIONS)
            throw new MeshPairingError(
                "too_many_invitations",
                `${String(MAX_INVITATIONS)} invitations are already open. Cancel one, or wait for one to expire.`,
            );
        const name = (await this.#node.get(ctx)).name;
        const defaultNodeId = meshDefaultNodeId(name, await this.#config.instanceId());
        try {
            // The reach is set first, so a listener that starts now starts where it will stay.
            await this.#peers.setListenerReach(ctx, "network");
            if (
                !this.#peers.enabled ||
                this.#peers.nodeId === undefined ||
                !this.#peers.listener.listening
            )
                await (
                    await this.#peers.link(ctx, { kind: "link", defaultNodeId, listen: true })
                ).applied;
            const listener = this.#peers.listener;
            const nodeId = this.#peers.nodeId;
            if (!listener.listening || nodeId === undefined)
                throw new MeshPairingError(
                    "listener_unavailable",
                    listener.error ??
                        "The peer listener is not running, so no other device could reach this one.",
                );
            const hosts = meshPairingCandidates(listener.host, await this.#self(ctx)).filter(
                (host) => Value.Check(meshPairingHostSchema, host),
            );
            if (hosts.length === 0)
                throw new MeshPairingError(
                    "no_address",
                    "This computer has no network address another device could reach. Connect it to a network or to Tailscale and try again.",
                );
            const secret = randomBytes(MESH_PAIRING_SECRET_BYTES);
            const createdAt = Date.now();
            const invitation: Invitation = {
                id: meshPairingInvitationId(secret),
                secret,
                nodeId,
                name,
                createdAt,
                // The code carries whole seconds.
                expiresAt: Math.floor((createdAt + MESH_INVITATION_TTL_MS) / 1000) * 1000,
                hosts,
                port: listener.port,
                peerControlsThis: options?.peerControlsThis ?? true,
                starts: 0,
                handshake: undefined,
                completing: false,
            };
            const code = encodeMeshPairingCode({
                nodeId,
                name: meshPairingCodeName(name),
                hosts,
                port: listener.port,
                secret,
                expiresAt: invitation.expiresAt,
            });
            this.#invitations.set(invitation.id, invitation);
            this.#invitationsChanged();
            return { invitation: describe(invitation), code };
        } catch (error) {
            // Without an invitation there may be no reason left for the listener to be reachable.
            await this.#applyReach(ctx).catch(() => undefined);
            if (error instanceof MeshPairingError) throw error;
            throw new MeshPairingError(
                "failed",
                "This installation could not be prepared for pairing. Its peer settings may be invalid.",
            );
        }
    }

    /** Every invitation that can still be used, oldest first. */
    invitations(): MeshInvitation[] {
        this.#prune(Date.now());
        return [...this.#invitations.values()].map(describe);
    }

    /** Close one invitation. False when there is none with that ID, or it already ended. */
    async cancelInvitation(ctx: Context, invitationId: string): Promise<boolean> {
        this.#prune(Date.now());
        const invitation = this.#invitations.get(invitationId);
        if (invitation === undefined) return false;
        this.#end(invitation);
        await this.#applyReach(ctx);
        return true;
    }

    /**
     * Join the installation that created `text`. Its addresses are tried in turn until one
     * answers; both sides then prove they hold the code's secret without sending it, and derive
     * the pair token. The peer is saved and its link started before this returns.
     */
    async accept(
        ctx: Context,
        text: string,
        options?: { readonly peerControlsThis?: boolean },
    ): Promise<MeshPairingAccepted> {
        const reading = decodeMeshPairingCode(text);
        if (!reading.ok)
            throw reading.reason === "unsupported_version"
                ? new MeshPairingError(
                      "unsupported_code",
                      "This pairing code was made by a newer version of Happy Agent. Update this computer and try again.",
                  )
                : new MeshPairingError(
                      "invalid_code",
                      reading.reason === "corrupt"
                          ? "This pairing code is incomplete or was changed on the way. Copy it again."
                          : "That is not a pairing code.",
                  );
        const code = reading.code;
        if (meshPairingCodeExpired(code, Date.now()))
            throw new MeshPairingError(
                "expired",
                "This pairing code has expired. Create a new one on the other device.",
            );
        const localId =
            this.#peers.nodeId ??
            meshDefaultNodeId((await this.#node.get(ctx)).name, await this.#config.instanceId());
        if (code.nodeId === localId)
            throw new MeshPairingError(
                "same_node",
                "This pairing code was created by this installation, or by one with the same node ID.",
            );
        this.#requireJoinable(code.nodeId);
        const secret = Buffer.from(code.secret);
        const invitationId = meshPairingInvitationId(secret);
        const key = createMeshPairingKey();
        const nonce = randomBytes(32);
        const commitment = meshPairingCommitment(key.publicKey, nonce);
        const dialed = await this.#dial(ctx, code.hosts, code.port, {
            version: 1,
            invitationId,
            commitment: commitment.toString("base64url"),
            nodeId: localId,
        });
        const inviterPublicKey = Buffer.from(dialed.publicKey, "base64url");
        let shared: Buffer;
        try {
            shared = meshPairingSharedSecret(key.privateKey, inviterPublicKey);
        } catch {
            throw new MeshPairingError(
                "refused",
                "The other device answered with a key that cannot be used for pairing.",
            );
        }
        const secrets = deriveMeshPairingSecrets(
            shared,
            meshPairingTranscriptHash({
                secret,
                commitment,
                joinerPublicKey: key.publicKey,
                inviterPublicKey,
                joinerNonce: nonce,
                inviterNonce: Buffer.from(dialed.nonce, "base64url"),
                inviterNodeId: code.nodeId,
                joinerNodeId: localId,
            }),
        );
        shared.fill(0);
        secret.fill(0);
        const finished = await meshPairingPost({
            host: dialed.host,
            port: code.port,
            path: "/p2p/v1/pairing/finish",
            body: {
                version: 1,
                invitationId,
                publicKey: key.publicKey.toString("base64url"),
                nonce: nonce.toString("base64url"),
                mac: meshPairingMac(secrets.confirmKey, secrets.transcriptHash, "joiner").toString(
                    "base64url",
                ),
            },
            timeoutMs: FINISH_TIMEOUT_MS,
            ...(ctx.lifetime === undefined ? {} : { signal: ctx.lifetime }),
        });
        if (finished === undefined)
            throw new MeshPairingError(
                "unreachable",
                "The other device stopped answering before pairing finished. Create a new code there and try again.",
            );
        if (finished.status !== 200) throw refusal(finished.status, finished.body);
        if (
            !Value.Check(meshPairingFinishResponseSchema, finished.body) ||
            !meshPairingBytesEqual(
                Buffer.from(finished.body.mac, "base64url"),
                meshPairingMac(secrets.confirmKey, secrets.transcriptHash, "inviter"),
            )
        )
            throw new MeshPairingError(
                "refused",
                "The device that answered could not prove it created this pairing code. Nothing was paired.",
            );
        const address = meshPairingAddress(dialed.host, code.port);
        await this.#save(
            ctx,
            localId,
            false,
            {
                nodeId: code.nodeId,
                connection: {
                    role: "connect",
                    url: new URL(`ws://${address}`).origin,
                    token: secrets.pairToken,
                },
            },
            options?.peerControlsThis ?? true,
        );
        ctx.log.info(`mesh:pairing:joined node=${code.nodeId} address=${address}`);
        return {
            nodeId: code.nodeId,
            name: code.name,
            address,
            online: await this.#waitOnline(code.nodeId, ctx.lifetime),
        };
    }

    /**
     * Forget a peer: tell it to forget this node while it can still be asked, then delete it
     * from the daemon's own settings, which closes the link. A peer the person wrote in
     * `happy.toml` is refused. The answer says whether the other side forgot too.
     */
    async remove(ctx: Context, nodeId: string): Promise<MeshNodeRemoval> {
        const source = this.source(nodeId);
        if (source === undefined)
            throw new MeshPairingError("not_found", `No peer with the node ID ${nodeId} is here.`);
        if (source === "config")
            throw new MeshPairingError(
                "configured",
                `Node ${nodeId} is set up in happy.toml on this computer. Remove it from that file; the daemon does not rewrite it.`,
            );
        const asked = await this.#rpc.request(
            ctx,
            nodeId,
            meshPairingForgetMethod,
            {},
            { timeoutMs: FORGET_TIMEOUT_MS },
        );
        const peerOutcome = !asked.ok ? "unreachable" : asked.result.forgotten ? "forgot" : "kept";
        await this.#forget(ctx, nodeId);
        ctx.log.info(`mesh:pairing:removed node=${nodeId} peer=${peerOutcome}`);
        return {
            nodeId,
            removed: true,
            peerForgot: peerOutcome === "forgot",
            peerOutcome,
            message:
                peerOutcome === "forgot"
                    ? `Node ${nodeId} was removed here, and it has forgotten this device too.`
                    : peerOutcome === "kept"
                      ? `Node ${nodeId} was removed here. It still lists this device, because its own happy.toml names it; remove it from that file there.`
                      : `Node ${nodeId} was removed here. It could not be told, so it still lists this device until it is removed there as well.`,
        };
    }

    /**
     * Peers that are no longer configured, for example disabled through an administration tool,
     * stop counting as joined by invitation.
     */
    async reconcile(ctx: Context, removed: readonly string[]): Promise<void> {
        const gone = removed.filter((nodeId) => this.#paired.has(nodeId));
        if (gone.length === 0) return;
        await ctx.inTx(async (txCtx) => {
            for (const nodeId of gone) await deleteMeshPairing(txCtx, nodeId);
        });
        for (const nodeId of gone) this.#paired.delete(nodeId);
        await this.#applyReach(ctx);
    }

    close(): void {
        this.#closed = true;
        clearTimeout(this.#expiry);
        this.#detachRoutes?.();
        this.#detachRoutes = undefined;
        for (const invitation of this.#invitations.values()) invitation.secret.fill(0);
        this.#invitations.clear();
    }

    /** The listener must be dialable while a code is out, or a peer that joined by one dials in. */
    get #reach(): PeerListenerReach {
        return this.#invitations.size > 0 ||
            [...this.#paired.values()].some((pairing) => pairing.role === "accept")
            ? "network"
            : "loopback";
    }

    async #applyReach(ctx: Context): Promise<void> {
        if (this.#closed) return;
        await this.#peers.setListenerReach(ctx, this.#reach);
    }

    /** A new context of the module's own for work that outlives, or has, no caller. */
    #background(name: string): Context | undefined {
        const root = this.#ctx;
        if (root === undefined || this.#closed) return undefined;
        const ctx = withAgentDatabase(detach(root).named(name), root.db);
        return root.lifetime === undefined ? ctx : withLifetime(ctx, root.lifetime);
    }

    /**
     * Drop the invitations whose time has passed. Whoever happens to ask first notices, so the
     * listener's reach is brought in line from here, on the module's own context.
     */
    #prune(now: number): void {
        let ended = false;
        for (const invitation of this.#invitations.values()) {
            if (now < invitation.expiresAt) continue;
            this.#invitations.delete(invitation.id);
            invitation.secret.fill(0);
            ended = true;
        }
        if (!ended) return;
        this.#invitationsChanged();
        const ctx = this.#background("mesh-pairing-expiry");
        if (ctx !== undefined) void this.#applyReach(ctx).catch(() => undefined);
    }

    #end(invitation: Invitation): void {
        if (this.#invitations.get(invitation.id) !== invitation) return;
        this.#invitations.delete(invitation.id);
        invitation.secret.fill(0);
        this.#invitationsChanged();
    }

    /**
     * The pairing routes exist only while an invitation is open, and a timer closes them when
     * the last one runs out even if nobody asks again.
     */
    #invitationsChanged(): void {
        clearTimeout(this.#expiry);
        this.#expiry = undefined;
        if (this.#closed) return;
        if (this.#invitations.size === 0) {
            this.#detachRoutes?.();
            this.#detachRoutes = undefined;
            return;
        }
        this.#detachRoutes ??= this.#peers.onPairingRequest(
            async (step, body) => await this.#serve(step, body),
        );
        const next = Math.min(
            ...[...this.#invitations.values()].map((invitation) => invitation.expiresAt),
        );
        this.#expiry = setTimeout(
            () => this.#prune(Date.now()),
            Math.max(next - Date.now(), 0) + 50,
        );
        this.#expiry.unref();
    }

    /** One request to a pairing route. Never throws; every refusal is an answer. */
    async #serve(step: PeerPairingStep, body: unknown): Promise<PeerPairingAnswer> {
        const now = Date.now();
        this.#prune(now);
        const ctx = this.#background("mesh-pairing-request");
        // Without an invitation the routes do not exist, whatever was sent.
        if (this.#invitations.size === 0 || ctx === undefined) return { status: 404 };
        if (!this.#attempts.allowed(now))
            return refuse(
                429,
                "rate_limited",
                "Too many pairing requests were refused. Wait a minute and try again.",
            );
        const failed = (status: number, code: string, error: string): PeerPairingAnswer => {
            this.#attempts.failed(now);
            return refuse(status, code, error);
        };
        const start =
            step === "start" && Value.Check(meshPairingStartRequestSchema, body) ? body : undefined;
        const finish =
            step === "finish" && Value.Check(meshPairingFinishRequestSchema, body)
                ? body
                : undefined;
        const invitationId = (start ?? finish)?.invitationId;
        if (invitationId === undefined)
            return failed(400, "invalid_request", "The pairing request is invalid.");
        const invitation = this.#invitations.get(invitationId);
        if (invitation === undefined)
            return failed(
                401,
                "unknown_invitation",
                "No open invitation matches this pairing code. It may have expired, been cancelled, or already been used.",
            );
        if (invitation.completing)
            return refuse(409, "busy", "This invitation is being used right now.");
        if (start !== undefined)
            return this.#serveStart(invitation, start.commitment, start.nodeId, failed);
        if (finish !== undefined) return await this.#serveFinish(ctx, invitation, finish, failed);
        return failed(400, "invalid_request", "The pairing request is invalid.");
    }

    #serveStart(
        invitation: Invitation,
        commitment: string,
        joinerNodeId: string,
        failed: (status: number, code: string, error: string) => PeerPairingAnswer,
    ): PeerPairingAnswer {
        if (joinerNodeId === invitation.nodeId)
            return refuse(
                409,
                "same_node",
                "Both installations use the same node ID, so they cannot tell each other apart.",
            );
        const conflict = this.#joinConflict(joinerNodeId);
        if (conflict !== undefined) return refuse(409, conflict.reason, conflict.message);
        if (invitation.starts >= MESH_PAIRING_MAX_STARTS) {
            this.#end(invitation);
            return failed(
                401,
                "unknown_invitation",
                "This invitation was tried too many times and has been closed. Create a new one.",
            );
        }
        invitation.starts++;
        const handshake: Handshake = {
            commitment: Buffer.from(commitment, "base64url"),
            joinerNodeId,
            key: createMeshPairingKey(),
            nonce: randomBytes(32),
        };
        // A later start replaces an earlier one that never finished.
        invitation.handshake = handshake;
        return {
            status: 200,
            body: {
                publicKey: handshake.key.publicKey.toString("base64url"),
                nonce: handshake.nonce.toString("base64url"),
            },
        };
    }

    async #serveFinish(
        ctx: Context,
        invitation: Invitation,
        body: { publicKey: string; nonce: string; mac: string },
        failed: (status: number, code: string, error: string) => PeerPairingAnswer,
    ): Promise<PeerPairingAnswer> {
        const handshake = invitation.handshake;
        if (handshake === undefined)
            return failed(409, "not_started", "This pairing has not been started.");
        // One finish per start: a wrong proof cannot be tried again against the same keys.
        invitation.handshake = undefined;
        const joinerPublicKey = Buffer.from(body.publicKey, "base64url");
        const joinerNonce = Buffer.from(body.nonce, "base64url");
        const proofFailed = (): PeerPairingAnswer =>
            failed(
                401,
                "proof_failed",
                "The joining device could not prove it holds this pairing code.",
            );
        if (
            !meshPairingBytesEqual(
                meshPairingCommitment(joinerPublicKey, joinerNonce),
                handshake.commitment,
            )
        )
            return proofFailed();
        let shared: Buffer;
        try {
            shared = meshPairingSharedSecret(handshake.key.privateKey, joinerPublicKey);
        } catch {
            return proofFailed();
        }
        const secrets = deriveMeshPairingSecrets(
            shared,
            meshPairingTranscriptHash({
                secret: invitation.secret,
                commitment: handshake.commitment,
                joinerPublicKey,
                inviterPublicKey: handshake.key.publicKey,
                joinerNonce,
                inviterNonce: handshake.nonce,
                inviterNodeId: invitation.nodeId,
                joinerNodeId: handshake.joinerNodeId,
            }),
        );
        shared.fill(0);
        if (
            !meshPairingBytesEqual(
                Buffer.from(body.mac, "base64url"),
                meshPairingMac(secrets.confirmKey, secrets.transcriptHash, "joiner"),
            )
        )
            return proofFailed();
        // The settings may have changed since the handshake started.
        const conflict = this.#joinConflict(handshake.joinerNodeId);
        if (conflict !== undefined) return refuse(409, conflict.reason, conflict.message);
        invitation.completing = true;
        try {
            await this.#save(
                ctx,
                invitation.nodeId,
                true,
                {
                    nodeId: handshake.joinerNodeId,
                    connection: { role: "accept", token: secrets.pairToken },
                },
                invitation.peerControlsThis,
            );
        } catch {
            invitation.completing = false;
            return refuse(
                503,
                "unavailable",
                "The inviting device could not save the pairing. Try again.",
            );
        }
        // The invitation is spent before its proof leaves: one code joins one device.
        this.#end(invitation);
        await this.#applyReach(ctx).catch(() => undefined);
        ctx.log.info(`mesh:pairing:invited node=${handshake.joinerNodeId}`);
        return {
            status: 200,
            body: {
                mac: meshPairingMac(secrets.confirmKey, secrets.transcriptHash, "inviter").toString(
                    "base64url",
                ),
            },
        };
    }

    /** Why a node cannot be joined under `nodeId` right now, or `undefined` when it can. */
    #joinConflict(nodeId: string): { reason: MeshPairingFailure; message: string } | undefined {
        if (this.#peers.peerSource(nodeId) === "config")
            return {
                reason: "configured",
                message: `Node ${nodeId} is already set up in happy.toml on the other side of this pairing. Remove it from that file first.`,
            };
        if (this.#peers.links().some((link) => link.nodeId === nodeId && link.connected))
            return {
                reason: "connected",
                message: `A device with the node ID ${nodeId} is connected right now. Remove it before pairing it again.`,
            };
        return undefined;
    }

    #requireJoinable(nodeId: string): void {
        const conflict = this.#joinConflict(nodeId);
        if (conflict === undefined) return;
        throw new MeshPairingError(
            conflict.reason,
            conflict.reason === "configured"
                ? `Node ${nodeId} is already set up in happy.toml on this computer. Remove it from that file first.`
                : `This computer is already connected to node ${nodeId}. Remove it before pairing it again.`,
        );
    }

    /** Try the code's addresses until one answers `start`; say which, and what it answered. */
    async #dial(
        ctx: Context,
        hosts: readonly string[],
        port: number,
        body: unknown,
    ): Promise<{ host: string; publicKey: string; nonce: string }> {
        let closed = false;
        for (const host of meshPairingDialOrder(hosts, await this.#self(ctx))) {
            if (ctx.lifetime?.aborted === true) break;
            const answer = await meshPairingPost({
                host,
                port,
                path: "/p2p/v1/pairing/start",
                body,
                timeoutMs: DIAL_TIMEOUT_MS,
                ...(ctx.lifetime === undefined ? {} : { signal: ctx.lifetime }),
            });
            // Nothing there, or something that is not a peer listener: the next address.
            if (answer === undefined) continue;
            if (answer.status === 200 && Value.Check(meshPairingStartResponseSchema, answer.body))
                return { host, publicKey: answer.body.publicKey, nonce: answer.body.nonce };
            if (answer.status === 404) {
                closed = true;
                continue;
            }
            if (Value.Check(meshPairingRefusalSchema, answer.body))
                throw refusal(answer.status, answer.body);
        }
        throw closed
            ? new MeshPairingError(
                  "closed",
                  "The other device is not waiting for this pairing code. It may have expired, been cancelled, or already been used, or that device runs a version that cannot pair by code.",
              )
            : new MeshPairingError(
                  "unreachable",
                  `The other device could not be reached at ${hosts
                      .map((host) => meshPairingAddress(host, port))
                      .join(
                          ", ",
                      )}. Check that both devices are on the same network or on Tailscale, and that a firewall is not blocking it.`,
              );
    }

    /**
     * Record that `peer` was joined by invitation and put it into the daemon's own settings, in
     * one transaction, then wait until the link change is in effect. Nothing stays behind when
     * it could not be.
     */
    async #save(
        ctx: Context,
        defaultNodeId: string,
        listen: boolean,
        peer: {
            nodeId: string;
            connection:
                | { role: "accept"; token: string }
                | { role: "connect"; url: string; token: string };
        },
        peerControlsThis: boolean,
    ): Promise<void> {
        const pairing: StoredMeshPairing = {
            nodeId: peer.nodeId,
            role: peer.connection.role,
            pairedAt: Date.now(),
        };
        const previous = this.#paired.get(peer.nodeId);
        this.#admitting.add(peer.nodeId);
        try {
            const operation = await ctx.inTx(async (txCtx) => {
                await saveMeshPairing(txCtx, pairing);
                if (this.#savePeerControl !== undefined) {
                    await this.#savePeerControl(txCtx, peer.nodeId, peerControlsThis);
                }
                return await this.#peers.link(txCtx, { kind: "link", defaultNodeId, listen, peer });
            });
            // The registry names the source as soon as the link appears.
            this.#paired.set(peer.nodeId, pairing);
            await operation.applied;
        } catch {
            if (previous === undefined) this.#paired.delete(peer.nodeId);
            else this.#paired.set(peer.nodeId, previous);
            await ctx
                .inTx(async (txCtx) => {
                    if (previous === undefined) await deleteMeshPairing(txCtx, peer.nodeId);
                    else await saveMeshPairing(txCtx, previous);
                })
                .catch(() => undefined);
            throw new MeshPairingError("failed", "The pairing could not be saved.");
        } finally {
            this.#admitting.delete(peer.nodeId);
        }
        await this.#applyReach(ctx).catch(() => undefined);
        this.#changed();
    }

    /** Delete a peer the daemon owns from its settings and from the pairings. */
    async #forget(ctx: Context, nodeId: string): Promise<void> {
        let operation: PeerLinkOperation;
        try {
            operation = await ctx.inTx(async (txCtx) => {
                await deleteMeshPairing(txCtx, nodeId);
                return await this.#peers.link(txCtx, { kind: "unlink", nodeId });
            });
        } catch {
            throw new MeshPairingError("failed", `Node ${nodeId} could not be removed.`);
        }
        this.#paired.delete(nodeId);
        try {
            await operation.applied;
        } catch {
            throw new MeshPairingError(
                "failed",
                `Removing node ${nodeId} was saved but has not taken effect yet.`,
            );
        }
        await this.#applyReach(ctx).catch(() => undefined);
        this.#changed();
    }

    /**
     * A peer asked to be forgotten. It may only ask for itself, and only an entry the daemon
     * owns goes. The deletion starts after the answer is written, because it closes the session
     * the answer travels on.
     */
    forgetCaller(nodeId: string): boolean {
        const source = this.source(nodeId);
        if (source === undefined || source === "config") return false;
        setImmediate(() => {
            const ctx = this.#background("mesh-pairing-forget");
            if (ctx === undefined) return;
            void this.#forget(ctx, nodeId).catch((error: unknown) => {
                ctx.log.warn(
                    `mesh:pairing:forget-failed node=${nodeId} error=${
                        error instanceof Error ? error.message : "unknown"
                    }`,
                );
            });
        });
        return true;
    }

    /** Whether the link to `nodeId` is up, waiting a few seconds for it to come up. */
    async #waitOnline(nodeId: string, signal: AbortSignal | undefined): Promise<boolean> {
        const online = (): boolean =>
            this.#peers.links().some((link) => link.nodeId === nodeId && link.connected);
        if (online()) return true;
        return await new Promise((resolve) => {
            const settle = (): void => {
                clearTimeout(timer);
                unsubscribe();
                signal?.removeEventListener("abort", settle);
                resolve(online());
            };
            const unsubscribe = this.#peers.onLinksChanged(() => {
                if (online()) settle();
            });
            const timer = setTimeout(settle, ONLINE_WAIT_MS);
            timer.unref();
            signal?.addEventListener("abort", settle, { once: true });
        });
    }
}

function describe(invitation: Invitation): MeshInvitation {
    return {
        invitationId: invitation.id,
        nodeId: invitation.nodeId,
        name: invitation.name,
        createdAt: invitation.createdAt,
        expiresAt: invitation.expiresAt,
        addresses: invitation.hosts.map((host) => meshPairingAddress(host, invitation.port)),
        loopbackOnly: invitation.hosts.every(meshPairingIsLoopbackHost),
    };
}

function refuse(status: number, code: string, error: string): PeerPairingAnswer {
    return { status, body: { error, code } };
}

/**
 * What a joiner tells its caller when the inviter refused. The sentences are this daemon's own:
 * text from whatever answered at an address is never shown to a person or handed to a model.
 */
function refusal(status: number, body: unknown): MeshPairingError {
    const code = Value.Check(meshPairingRefusalSchema, body) ? body.code : "";
    if (code === "unknown_invitation")
        return new MeshPairingError(
            "closed",
            "The other device is not waiting for this pairing code. It may have expired, been cancelled, or already been used.",
        );
    if (code === "same_node")
        return new MeshPairingError(
            "same_node",
            "Both devices use the same node ID, so they cannot tell each other apart.",
        );
    if (code === "configured")
        return new MeshPairingError(
            "configured",
            "The other device already has this one set up in its happy.toml. Remove it from that file there first.",
        );
    if (code === "connected")
        return new MeshPairingError(
            "connected",
            "The other device is connected to a device with this one's node ID right now. Remove it there before pairing again.",
        );
    if (code === "rate_limited" || status === 429)
        return new MeshPairingError(
            "rate_limited",
            "The other device refused too many pairing requests in the last minute. Wait a minute and try again.",
        );
    if (code === "proof_failed")
        return new MeshPairingError(
            "refused",
            "The other device did not accept this pairing code. Create a new one there and try again.",
        );
    return new MeshPairingError(
        "refused",
        "The other device could not complete the pairing. Create a new code there and try again.",
    );
}
