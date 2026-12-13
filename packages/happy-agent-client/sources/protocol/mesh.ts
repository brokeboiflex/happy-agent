/** The mesh: this installation and its configured peer nodes, described under Mesh. */
import { Type, type Static } from "@sinclair/typebox";
import { cuid2Schema, Nullable, resourceVersionSchema, timestampSchema } from "./common.js";

/** A peer-messaging node ID, the one `send_peer_agent_message` addresses. */
export const meshNodeIdSchema = Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$" });
export type MeshNodeId = Static<typeof meshNodeIdSchema>;

/** One physical IPv4 interface a Wake-on-LAN magic packet can be aimed at. */
export const meshInterfaceSchema = Type.Object({
    name: Type.String(),
    address: Type.String(),
    netmask: Type.String(),
    /** The subnet broadcast address. */
    broadcast: Type.String(),
    /** Lower-case and colon-separated. */
    mac: Type.String(),
});
export type MeshInterface = Static<typeof meshInterfaceSchema>;

export const meshGpuSchema = Type.Object({
    name: Type.String(),
    /** `nvidia`, `amd`, `apple`, `intel`, or `other`; newer nodes may name more. */
    vendor: Type.String(),
    /** Dedicated memory in bytes, or `null` when the machine does not report it. */
    vramBytes: Nullable(Type.Integer()),
});
export type MeshGpu = Static<typeof meshGpuSchema>;

/** What a node offers beyond its hardware. Empty today; each service adds its own property. */
export const meshNodeServicesSchema = Type.Object({});
export type MeshNodeServices = Static<typeof meshNodeServicesSchema>;

/** Desired control state for one pair of computers `(a, b)`. */
export const linkWantSchema = Type.Union([
    Type.Literal("both"),
    Type.Literal("aControlsB"),
    Type.Literal("bControlsA"),
    Type.Literal("none"),
]);
export type LinkWant = Static<typeof linkWantSchema>;

/** One configured peer as reported in a node's `record.links.peers`. */
export const meshLinksPeerSchema = Type.Object({
    nodeId: meshNodeIdSchema,
    name: Type.String(),
    platform: Type.String(),
    peerControlsThis: Type.Boolean(),
});
export type MeshLinksPeer = Static<typeof meshLinksPeerSchema>;

/** One computer a paired phone reports being paired with. */
export const meshLinksPhoneComputerSchema = Type.Object({
    nodeId: meshNodeIdSchema,
    deviceId: Type.String({ minLength: 1, maxLength: 64 }),
    name: Type.String({ minLength: 1, maxLength: 128 }),
    platform: Type.String({ maxLength: 32 }),
});
export type MeshLinksPhoneComputer = Static<typeof meshLinksPhoneComputerSchema>;

/** One paired phone on a node, with its optional self-report. */
export const meshLinksPhoneSchema = Type.Object({
    deviceId: Type.String({ minLength: 1, maxLength: 64 }),
    phoneId: Nullable(Type.String({ minLength: 1, maxLength: 128 })),
    name: Type.String({ minLength: 1, maxLength: 128 }),
    platform: Type.String({ maxLength: 32 }),
    computers: Type.Array(meshLinksPhoneComputerSchema),
});
export type MeshLinksPhone = Static<typeof meshLinksPhoneSchema>;

/** One pending pair change waiting for offline peer(s) to come online. */
export const meshLinksPendingSchema = Type.Object({
    a: meshNodeIdSchema,
    b: meshNodeIdSchema,
    want: linkWantSchema,
    waitingFor: Type.Array(meshNodeIdSchema, { minItems: 1, maxItems: 2 }),
});
export type MeshLinksPending = Static<typeof meshLinksPendingSchema>;

/** Optional device-map facts carried in a node's mesh record. */
export const meshLinksSchema = Type.Object({
    peers: Type.Array(meshLinksPeerSchema),
    phones: Type.Array(meshLinksPhoneSchema),
    pending: Type.Array(meshLinksPendingSchema),
});
export type MeshLinks = Static<typeof meshLinksSchema>;

/** What one installation says about itself, as it last announced it. */
export const meshNodeRecordSchema = Type.Object({
    /** The installation's display name, the one `config.node.name` reports there. */
    name: Type.String(),
    /** Node's platform name: `darwin`, `win32`, `linux`, and so on. */
    platform: Type.String(),
    arch: Type.String(),
    hostname: Type.String(),
    /** That daemon's product version. */
    version: Type.String(),
    cpu: Type.Object({
        model: Type.String(),
        /** Logical cores. */
        cores: Type.Integer(),
    }),
    memoryBytes: Type.Integer(),
    gpus: Type.Array(meshGpuSchema),
    services: meshNodeServicesSchema,
    /** Interfaces usable for Wake-on-LAN. Empty means the node cannot be woken. */
    interfaces: Type.Array(meshInterfaceSchema),
    /** The node's addresses in `100.64.0.0/10`, which Tailscale assigns. */
    tailscale: Type.Array(Type.String()),
    /** Device-map links: peers and control flags, paired phones, and pending changes. */
    links: Type.Optional(meshLinksSchema),
});
export type MeshNodeRecord = Static<typeof meshNodeRecordSchema>;

/** One node: this installation, or a configured peer. */
export const meshNodeSchema = Type.Object({
    /** `null` only for this node while it has no peer-messaging node ID. */
    nodeId: Nullable(meshNodeIdSchema),
    self: Type.Boolean(),
    /** Whether the peer session is ready. Always true for this node. */
    online: Type.Boolean(),
    /**
     * For an online node, when its session became ready. For an offline one, the last moment
     * the daemon knows it was online, or `null` when it never connected.
     */
    since: Nullable(timestampSchema),
    /** The last record the node announced, kept while it is offline; `null` before the first. */
    record: Nullable(meshNodeRecordSchema),
    /** When `record` last changed on this daemon. */
    recordedAt: Nullable(timestampSchema),
    /** Whether `record` lists an interface a magic packet can be aimed at. */
    wakeable: Type.Boolean(),
    /**
     * Where a peer's settings come from: `config` for the person's own `happy.toml`, `pairing`
     * for a device joined through an invitation, `runtime` for one an administration tool added.
     * Absent for this node and on daemons without pairing; newer daemons may name more.
     */
    source: Type.Optional(Type.String()),
    /**
     * Whether `removeMeshNode` can remove this peer: false for `config` peers. Absent for this
     * node, and on daemons without pairing, which cannot remove any.
     */
    removable: Type.Optional(Type.Boolean()),
    /**
     * Whether this computer lets that peer control it (delegation, transfers, ComfyUI, peer
     * messaging, and `links.apply`). Absent for this node and on older daemons.
     */
    peerControlsThis: Type.Optional(Type.Boolean()),
});
export type MeshNode = Static<typeof meshNodeSchema>;

/** `GET /v0/mesh/nodes` — this node first, then every configured peer by node ID. */
export const meshNodeListResponseSchema = Type.Object({
    /** Greater means newer; keep the greater across reads and `mesh.updated` events. */
    version: resourceVersionSchema,
    nodes: Type.Array(meshNodeSchema),
});
export type MeshNodeListResponse = Static<typeof meshNodeListResponseSchema>;

/** One magic packet transmission from one interface of the sending node. */
export const meshWakePacketSchema = Type.Object({
    interface: Type.String(),
    /** The local address the packet left from. */
    address: Type.String(),
    /** The MAC address the packet names. */
    mac: Type.String(),
    /** Every `address:port` the packet was sent to. */
    destinations: Type.Array(Type.String()),
    /** Present when the operating system refused to send it. */
    error: Type.Optional(Type.String()),
});
export type MeshWakePacket = Static<typeof meshWakePacketSchema>;

/** What one node did when asked to send: the daemon itself, or an online peer asked to relay. */
export const meshWakeAttemptSchema = Type.Object({
    nodeId: meshNodeIdSchema,
    /** True for the daemon that received the wake request. */
    self: Type.Boolean(),
    /**
     * `sent`, `no_interface_on_subnet`, `send_failed`, or `unreachable` when a relay did not
     * answer. Newer daemons may report more; treat an unknown value as not sent.
     */
    outcome: Type.String(),
    packets: Type.Array(meshWakePacketSchema),
    error: Type.Optional(Type.String()),
});
export type MeshWakeAttempt = Static<typeof meshWakeAttemptSchema>;

/** `POST /v0/mesh/nodes/:nodeId/wake` */
export const meshWakeResponseSchema = Type.Object({
    nodeId: meshNodeIdSchema,
    /** True when at least one magic packet left some node. It does not prove the node woke. */
    sent: Type.Boolean(),
    /**
     * `sent`, or why nothing was: `self`, `no_record`, `no_interfaces`, `no_node_on_subnet`,
     * or `send_failed`. Newer daemons may report more; `sent` alone decides success.
     */
    outcome: Type.String(),
    /** One human-readable sentence saying what happened. */
    message: Type.String(),
    attempts: Type.Array(meshWakeAttemptSchema),
});
export type MeshWakeResponse = Static<typeof meshWakeResponseSchema>;

/** The public name of an invitation: 22 base64url characters. It is not the pairing code. */
export const meshInvitationIdSchema = Type.String({ pattern: "^[A-Za-z0-9_-]{22}$" });
export type MeshInvitationId = Static<typeof meshInvitationIdSchema>;

/** One open invitation to join this node, described under Mesh pairing. */
export const meshInvitationSchema = Type.Object({
    invitationId: meshInvitationIdSchema,
    /** The inviting node: the daemon that answered. */
    nodeId: meshNodeIdSchema,
    name: Type.String(),
    createdAt: timestampSchema,
    expiresAt: timestampSchema,
    /** `host:port` of every address the code offers, in the order a joiner tries them. */
    addresses: Type.Array(Type.String()),
    /** True when every address names this machine alone, so no other machine can use the code. */
    loopbackOnly: Type.Boolean(),
});
export type MeshInvitation = Static<typeof meshInvitationSchema>;

/** `POST /v0/mesh/pairing/invitations` */
export const meshInvitationCreateResponseSchema = Type.Object({
    invitation: meshInvitationSchema,
    /**
     * The pairing code to paste or scan on the other device. It is a one-time secret, returned
     * only here: never log it, and show it only to the person who asked for it.
     */
    code: Type.String(),
});
export type MeshInvitationCreateResponse = Static<typeof meshInvitationCreateResponseSchema>;

/** `GET /v0/mesh/pairing/invitations` — the invitations that can still be used, oldest first. */
export const meshInvitationListResponseSchema = Type.Object({
    invitations: Type.Array(meshInvitationSchema),
});
export type MeshInvitationListResponse = Static<typeof meshInvitationListResponseSchema>;

/** `DELETE /v0/mesh/pairing/invitations/:invitationId` */
export const meshInvitationCancelResponseSchema = Type.Object({
    invitationId: meshInvitationIdSchema,
    cancelled: Type.Literal(true),
});
export type MeshInvitationCancelResponse = Static<typeof meshInvitationCancelResponseSchema>;

/** `POST /v0/mesh/pairing/accept` */
export const meshPairingAcceptRequestSchema = Type.Object({
    /** The pairing code exactly as it was copied; case, spaces, and line breaks do not matter. */
    code: Type.String({ minLength: 1, maxLength: 1024 }),
});
export type MeshPairingAcceptRequest = Static<typeof meshPairingAcceptRequestSchema>;

export const meshPairingAcceptResponseSchema = Type.Object({
    /** The node this daemon is now paired with. */
    nodeId: meshNodeIdSchema,
    name: Type.String(),
    /** The `host:port` that answered, which this daemon dials from now on. */
    address: Type.String(),
    /** Whether the link was already up when the daemon answered; `mesh.updated` follows it. */
    online: Type.Boolean(),
});
export type MeshPairingAcceptResponse = Static<typeof meshPairingAcceptResponseSchema>;

/** `DELETE /v0/mesh/nodes/:nodeId` */
export const meshNodeRemoveResponseSchema = Type.Object({
    nodeId: meshNodeIdSchema,
    removed: Type.Literal(true),
    /** Whether the other installation forgot this one too. */
    peerForgot: Type.Boolean(),
    /**
     * `forgot`; `unreachable` when it could not be asked; or `kept` when its own `happy.toml`
     * names this node. Newer daemons may report more; `peerForgot` alone decides.
     */
    peerOutcome: Type.String(),
    /** One human-readable sentence saying what happened. */
    message: Type.String(),
});
export type MeshNodeRemoveResponse = Static<typeof meshNodeRemoveResponseSchema>;

/** Per-end outcome of `PUT /v0/mesh/links`. */
export const meshLinkEndStatusSchema = Type.Union([
    Type.Literal("done"),
    Type.Literal("pending"),
    Type.Literal("outOfReach"),
]);
export type MeshLinkEndStatus = Static<typeof meshLinkEndStatusSchema>;

/** Failure details returned by `PUT /v0/mesh/links` when an attempted step failed. */
export const meshLinkFailureSchema = Type.Object({
    /** A mesh pairing failure reason; newer daemons may add reasons. */
    reason: Type.String({ minLength: 1, maxLength: 64 }),
    message: Type.String(),
});
export type MeshLinkFailure = Static<typeof meshLinkFailureSchema>;

/** `PUT /v0/mesh/links` */
export const meshLinksUpdateRequestSchema = Type.Object({
    a: meshNodeIdSchema,
    b: meshNodeIdSchema,
    want: linkWantSchema,
    idempotencyKey: Type.String({ minLength: 1, maxLength: 128 }),
});
export type MeshLinksUpdateRequest = Static<typeof meshLinksUpdateRequestSchema>;

export const meshLinksUpdateResponseSchema = Type.Object({
    a: meshLinkEndStatusSchema,
    b: meshLinkEndStatusSchema,
    failed: Nullable(meshLinkFailureSchema),
});
export type MeshLinksUpdateResponse = Static<typeof meshLinksUpdateResponseSchema>;

/** `PUT /v0/mesh/phone` — phone credentials only. */
export const meshPhoneReportRequestSchema = Type.Object({
    phoneId: Type.String({ minLength: 1, maxLength: 128 }),
    name: Type.String({ minLength: 1, maxLength: 128 }),
    platform: Type.String({ minLength: 1, maxLength: 32 }),
    computers: Type.Array(meshLinksPhoneComputerSchema, { maxItems: 100 }),
});
export type MeshPhoneReportRequest = Static<typeof meshPhoneReportRequestSchema>;

export const meshPhoneReportResponseSchema = meshLinksPhoneSchema;
export type MeshPhoneReportResponse = Static<typeof meshPhoneReportResponseSchema>;

// --- mesh file transfers: begin ---

/**
 * One file transfer between this node and a peer, as this node knows it. The node that writes
 * the files drives the transfer; both nodes keep a record of it under the same `id`.
 */
export const meshTransferSchema = Type.Object({
    id: cuid2Schema,
    /** `incoming` on the node that writes the files, `outgoing` on the node they come from. */
    direction: Type.Union([Type.Literal("incoming"), Type.Literal("outgoing")]),
    /** The other node. */
    nodeId: meshNodeIdSchema,
    /** The file or folder on the node it comes from, as it was asked for. */
    source: Type.String(),
    /**
     * The file or folder on the node that writes it, absolute, once that node has settled it;
     * `null` before. It already carries the name a `rename` chose.
     */
    destination: Nullable(Type.String()),
    /** `file` or `directory`; `null` until the source has been listed. */
    kind: Nullable(Type.String()),
    /** `fail`, `overwrite`, or `rename`: what happens when something that differs is there. */
    ifExists: Type.String(),
    /**
     * `queued`, `running`, `waiting` while the peer session is down, or the final `completed`,
     * `failed`, or `cancelled`. Newer daemons may report more; a transfer has ended exactly when
     * `finishedAt` is not `null`.
     */
    state: Type.String(),
    /** One sentence saying why it failed, was cancelled, or is waiting; `null` otherwise. */
    error: Nullable(Type.String()),
    filesDone: Type.Integer(),
    /** Files that ended in an error, counted in `filesDone` too. */
    filesFailed: Type.Integer(),
    filesTotal: Type.Integer(),
    bytesDone: Type.Integer(),
    bytesTotal: Type.Integer(),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
    /** When it completed, failed, or was cancelled; `null` while it can still move. */
    finishedAt: Nullable(timestampSchema),
});
export type MeshTransfer = Static<typeof meshTransferSchema>;

/** `GET /v0/mesh/transfers` — transfers still moving and the most recent finished ones. */
export const meshTransferListResponseSchema = Type.Object({
    /** Newest first. */
    transfers: Type.Array(meshTransferSchema),
});
export type MeshTransferListResponse = Static<typeof meshTransferListResponseSchema>;

/** What became of one file of a transfer. */
export const meshTransferFileSchema = Type.Object({
    /** Its path below the parent of the transferred file or folder, `/`-separated, as sent. */
    path: Type.String(),
    /** Where it was written, absolute; `null` when it was not written. */
    destination: Nullable(Type.String()),
    size: Type.Integer(),
    /** Lower-case hexadecimal; `null` when the file never got far enough to be checked. */
    sha256: Nullable(Type.String()),
    /** `transferred`, `unchanged` when an identical file was already there, or `failed`. */
    status: Type.String(),
    /** Why it failed; `null` otherwise. */
    error: Nullable(Type.String()),
});
export type MeshTransferFile = Static<typeof meshTransferFileSchema>;

/** `GET /v0/mesh/transfers/:transferId/files` — one page, in the order the files finished. */
export const meshTransferFilesResponseSchema = Type.Object({
    files: Type.Array(meshTransferFileSchema),
    /** The `offset` of the next page, or `null` after the last. */
    nextOffset: Nullable(Type.Integer()),
});
export type MeshTransferFilesResponse = Static<typeof meshTransferFilesResponseSchema>;

/** `POST /v0/mesh/transfers/:transferId/cancel` */
export const meshTransferCancelResponseSchema = Type.Object({ transfer: meshTransferSchema });
export type MeshTransferCancelResponse = Static<typeof meshTransferCancelResponseSchema>;

// --- mesh file transfers: end ---
