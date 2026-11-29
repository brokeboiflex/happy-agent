/** The mesh: this installation and its configured peer nodes, described under Mesh. */
import { Type, type Static } from "@sinclair/typebox";
import { Nullable, resourceVersionSchema, timestampSchema } from "./common.js";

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
