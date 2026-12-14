import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { peerNodeIdSchema } from "../config/index.js";

const timestampSchema = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const octet = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";

/** Lower-case, colon-separated, as `os.networkInterfaces()` reports it. */
export const meshMacSchema = Type.String({ pattern: "^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$" });
export const meshIpv4Schema = Type.String({ pattern: `^${octet}(?:\\.${octet}){3}$` });

/** One physical IPv4 interface a magic packet can be aimed at. */
export const meshInterfaceSchema = Type.Object({
    name: Type.String({ minLength: 1, maxLength: 256 }),
    address: meshIpv4Schema,
    netmask: meshIpv4Schema,
    /** The subnet broadcast address, `address | ~netmask`. */
    broadcast: meshIpv4Schema,
    mac: meshMacSchema,
});
export type MeshInterface = Static<typeof meshInterfaceSchema>;

export const meshGpuSchema = Type.Object({
    name: Type.String({ minLength: 1, maxLength: 256 }),
    /** `nvidia`, `amd`, `apple`, `intel`, or `other`; newer nodes may name more. */
    vendor: Type.String({ minLength: 1, maxLength: 32 }),
    /** Dedicated memory, or `null` when the machine does not report it. */
    vramBytes: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
});
export type MeshGpu = Static<typeof meshGpuSchema>;

/** One kind of model file a ComfyUI has installed, named by ComfyUI's own folder. */
export const meshComfyuiModelsSchema = Type.Object({
    /** ComfyUI's folder name: `checkpoints`, `loras`, `upscale_models`, and so on. */
    kind: Type.String({ minLength: 1, maxLength: 64 }),
    /** File names exactly as ComfyUI lists them, sorted, to be passed back unchanged. */
    names: Type.Array(Type.String({ minLength: 1, maxLength: 512 }), { maxItems: 200 }),
    /** How many files of this kind are installed. */
    total: Type.Integer({ minimum: 0 }),
    /** True when `names` was cut to keep the record small; `total` still counts them all. */
    truncated: Type.Boolean(),
});
export type MeshComfyuiModels = Static<typeof meshComfyuiModelsSchema>;

/**
 * A ComfyUI that answers on the node's own machine. The property is present only while it
 * answers; a node whose ComfyUI stopped announces a record without it.
 */
export const meshComfyuiServiceSchema = Type.Object({
    /** ComfyUI's own version, such as `0.46.0`. */
    version: Type.String({ maxLength: 64 }),
    /** The devices ComfyUI computes on, as it names them. */
    devices: Type.Array(
        Type.Object({
            name: Type.String({ maxLength: 256 }),
            /** `cuda`, `mps`, `cpu`, or whatever else ComfyUI reports. */
            type: Type.String({ maxLength: 32 }),
            /** Total memory of the device in bytes, or `null` when ComfyUI does not say. */
            vramBytes: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
        }),
        { maxItems: 8 },
    ),
    /** Installed model files by kind. A kind with no files is left out. */
    models: Type.Array(meshComfyuiModelsSchema, { maxItems: 16 }),
});
export type MeshComfyuiService = Static<typeof meshComfyuiServiceSchema>;

/**
 * What a node offers beyond its hardware. A feature adds one optional property of its own
 * here; a node that does not know a property drops it from the records it stores.
 */
export const meshNodeServicesSchema = Type.Object({
    comfyui: Type.Optional(meshComfyuiServiceSchema),
});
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
    nodeId: peerNodeIdSchema,
    name: Type.String({ minLength: 1, maxLength: 128 }),
    platform: Type.String({ maxLength: 32 }),
    peerControlsThis: Type.Boolean(),
});
export type MeshLinksPeer = Static<typeof meshLinksPeerSchema>;

/** One computer a paired phone reports being paired with. */
export const meshLinksPhoneComputerSchema = Type.Object({
    nodeId: peerNodeIdSchema,
    deviceId: Type.String({ minLength: 1, maxLength: 64 }),
    name: Type.String({ minLength: 1, maxLength: 128 }),
    platform: Type.String({ maxLength: 32 }),
});
export type MeshLinksPhoneComputer = Static<typeof meshLinksPhoneComputerSchema>;

/** One paired phone on a node, with its optional self-report. */
export const meshLinksPhoneSchema = Type.Object({
    deviceId: Type.String({ minLength: 1, maxLength: 64 }),
    phoneId: Type.Union([Type.String({ minLength: 1, maxLength: 128 }), Type.Null()]),
    name: Type.String({ minLength: 1, maxLength: 128 }),
    platform: Type.String({ maxLength: 32 }),
    computers: Type.Array(meshLinksPhoneComputerSchema, { maxItems: 100 }),
});
export type MeshLinksPhone = Static<typeof meshLinksPhoneSchema>;

/** One pending pair change waiting for offline peer(s) to come online. */
export const meshLinksPendingSchema = Type.Object({
    a: peerNodeIdSchema,
    b: peerNodeIdSchema,
    want: linkWantSchema,
    waitingFor: Type.Array(peerNodeIdSchema, { minItems: 1, maxItems: 2 }),
});
export type MeshLinksPending = Static<typeof meshLinksPendingSchema>;

/** Maximum number of pending link entries stored and advertised in `record.links.pending`. */
export const MAX_MESH_PENDING_LINKS = 200;

/** Optional device-map facts carried in a node's mesh record. */
export const meshLinksSchema = Type.Object({
    peers: Type.Array(meshLinksPeerSchema, { maxItems: 100 }),
    phones: Type.Array(meshLinksPhoneSchema, { maxItems: 64 }),
    pending: Type.Array(meshLinksPendingSchema, { maxItems: MAX_MESH_PENDING_LINKS }),
});
export type MeshLinks = Static<typeof meshLinksSchema>;

/** Per-end outcome of `PUT /v0/mesh/links`. */
export const meshLinkEndStatusSchema = Type.Union([
    Type.Literal("done"),
    Type.Literal("pending"),
    Type.Literal("outOfReach"),
]);
export type MeshLinkEndStatus = Static<typeof meshLinkEndStatusSchema>;

export const meshLinkFailureSchema = Type.Object({
    reason: Type.String({ minLength: 1, maxLength: 64 }),
    message: Type.String({ maxLength: 1024 }),
});
export type MeshLinkFailure = Static<typeof meshLinkFailureSchema>;

export const meshLinksUpdateRequestSchema = Type.Object(
    {
        a: peerNodeIdSchema,
        b: peerNodeIdSchema,
        want: linkWantSchema,
        idempotencyKey: Type.String({ minLength: 1, maxLength: 128 }),
    },
    { additionalProperties: false },
);
export type MeshLinksUpdateRequest = Static<typeof meshLinksUpdateRequestSchema>;

export const meshLinksUpdateResponseSchema = Type.Object({
    a: meshLinkEndStatusSchema,
    b: meshLinkEndStatusSchema,
    failed: Type.Union([meshLinkFailureSchema, Type.Null()]),
});
export type MeshLinksUpdateResponse = Static<typeof meshLinksUpdateResponseSchema>;

/**
 * What one installation says about itself. The session that carries it names the node, so the
 * record holds no node ID. Unknown properties are dropped on receipt rather than refused.
 */
export const meshNodeRecordSchema = Type.Object({
    /** The installation's display name, the one `config.node.name` reports. */
    name: Type.String({ minLength: 1, maxLength: 128 }),
    /** Node's `process.platform`: `darwin`, `win32`, `linux`, and so on. */
    platform: Type.String({ minLength: 1, maxLength: 32 }),
    arch: Type.String({ minLength: 1, maxLength: 32 }),
    hostname: Type.String({ maxLength: 256 }),
    /** The daemon's product version. */
    version: Type.String({ maxLength: 128 }),
    cpu: Type.Object({
        model: Type.String({ maxLength: 256 }),
        /** Logical cores. */
        cores: Type.Integer({ minimum: 0, maximum: 65536 }),
    }),
    memoryBytes: Type.Integer({ minimum: 0 }),
    gpus: Type.Array(meshGpuSchema, { maxItems: 16 }),
    services: meshNodeServicesSchema,
    /** Interfaces usable for Wake-on-LAN. Empty means the node cannot be woken. */
    interfaces: Type.Array(meshInterfaceSchema, { maxItems: 32 }),
    /** The node's addresses in `100.64.0.0/10`, which Tailscale assigns. */
    tailscale: Type.Array(meshIpv4Schema, { maxItems: 8 }),
    /** Device-map links: peers and control flags, paired phones, and pending changes. */
    links: Type.Optional(meshLinksSchema),
});
export type MeshNodeRecord = Static<typeof meshNodeRecordSchema>;

/**
 * Read a record a peer announced or this daemon stored. Properties this build does not know
 * are dropped, and so is a service whose description this build cannot read: a node that
 * describes a service in a newer shape is still a node. A value that still does not fit is
 * `null`, never an error.
 */
export function readMeshNodeRecord(value: unknown): MeshNodeRecord | null {
    const record: unknown = Value.Clean(meshNodeRecordSchema, Value.Clone(value));
    if (typeof record === "object" && record !== null && "services" in record) {
        const services: unknown = record.services;
        if (typeof services === "object" && services !== null && !Array.isArray(services)) {
            const offered = services as Record<string, unknown>;
            for (const [key, schema] of Object.entries(meshNodeServicesSchema.properties))
                if (key in offered && !Value.Check(schema, offered[key])) delete offered[key];
        }
    }
    if (typeof record === "object" && record !== null && "links" in record) {
        const rec = record as Record<string, unknown>;
        if (rec.links !== undefined && !Value.Check(meshLinksSchema, rec.links)) delete rec.links;
    }
    return Value.Check(meshNodeRecordSchema, record) ? record : null;
}

/** Where a peer in the registry comes from. Only `config` is not the daemon's to remove. */
export const meshNodeSourceSchema = Type.Union([
    /** The person's own `happy.toml`. */
    Type.Literal("config"),
    /** Joined through an invitation. */
    Type.Literal("pairing"),
    /** Added to the daemon's own settings while it ran, by an administration tool. */
    Type.Literal("runtime"),
]);
export type MeshNodeSource = Static<typeof meshNodeSourceSchema>;

/** One node as clients and tools see it: this installation, or a configured peer. */
export const meshNodeSchema = Type.Object({
    /** The peer-messaging node ID. `null` only for this node before it has one. */
    nodeId: Type.Union([peerNodeIdSchema, Type.Null()]),
    self: Type.Boolean(),
    /** Whether the peer session is ready. Always true for this node. */
    online: Type.Boolean(),
    /**
     * For an online node, when its session became ready. For an offline one, the last moment
     * this daemon knows it was online, or `null` when it never connected.
     */
    since: Type.Union([timestampSchema, Type.Null()]),
    /** The last record the node announced; `null` until it has announced one. */
    record: Type.Union([meshNodeRecordSchema, Type.Null()]),
    /** When `record` last changed here. */
    recordedAt: Type.Union([timestampSchema, Type.Null()]),
    /** Whether `record` lists an interface a magic packet can be aimed at. */
    wakeable: Type.Boolean(),
    /** Where a peer's settings come from. Absent for this node. */
    source: Type.Optional(meshNodeSourceSchema),
    /** Whether the daemon can remove this peer: false for `config` peers. Absent for this node. */
    removable: Type.Optional(Type.Boolean()),
    /** Whether this computer lets that peer control it. Absent for this node. */
    peerControlsThis: Type.Optional(Type.Boolean()),
});
export type MeshNode = Static<typeof meshNodeSchema>;

/** The complete registry: this node first, then every configured peer by node ID. */
export const meshSnapshotSchema = Type.Object({
    /** A UUIDv7; greater means newer. A daemon start mints a new one. */
    version: Type.String(),
    nodes: Type.Array(meshNodeSchema, { maxItems: 101 }),
});
export type MeshSnapshot = Static<typeof meshSnapshotSchema>;

/** The interface of a sleeping node that a relay aims its magic packet at. */
export const meshWakeTargetSchema = Type.Object({
    mac: meshMacSchema,
    address: meshIpv4Schema,
    netmask: meshIpv4Schema,
});
export type MeshWakeTarget = Static<typeof meshWakeTargetSchema>;

/** One magic packet transmission from one local interface. */
export const meshWakePacketSchema = Type.Object({
    /** The sending node's interface. */
    interface: Type.String({ minLength: 1, maxLength: 256 }),
    /** The local address the packet left from. */
    address: meshIpv4Schema,
    /** The MAC address the packet names. */
    mac: meshMacSchema,
    /** Every `address:port` the packet was sent to. */
    destinations: Type.Array(Type.String({ maxLength: 64 }), { maxItems: 8 }),
    /** Present when the operating system refused to send it. */
    error: Type.Optional(Type.String({ maxLength: 256 })),
});
export type MeshWakePacket = Static<typeof meshWakePacketSchema>;

/** What one node did when asked to send: this node, or an online peer asked to relay. */
export const meshWakeAttemptSchema = Type.Object({
    nodeId: peerNodeIdSchema,
    /** True for the node that received the wake request. */
    self: Type.Boolean(),
    outcome: Type.Union([
        Type.Literal("sent"),
        /** The node has no interface on any of the target's subnets. */
        Type.Literal("no_interface_on_subnet"),
        /** An interface was on the subnet but the operating system refused every packet. */
        Type.Literal("send_failed"),
        /** The relay did not answer; `error` says why. */
        Type.Literal("unreachable"),
    ]),
    packets: Type.Array(meshWakePacketSchema, { maxItems: 64 }),
    error: Type.Optional(Type.String({ maxLength: 512 })),
});
export type MeshWakeAttempt = Static<typeof meshWakeAttemptSchema>;

export const meshWakeResultSchema = Type.Object({
    nodeId: peerNodeIdSchema,
    /** True when at least one magic packet left some node. It does not prove the target woke. */
    sent: Type.Boolean(),
    outcome: Type.Union([
        Type.Literal("sent"),
        /** No peer has this node ID. */
        Type.Literal("unknown_node"),
        /** The node ID names this installation. */
        Type.Literal("self"),
        /** The peer has never announced a record here. */
        Type.Literal("no_record"),
        /** Its record lists no interface a magic packet can be aimed at. */
        Type.Literal("no_interfaces"),
        /** Neither this node nor any online peer has an interface on the target's subnet. */
        Type.Literal("no_node_on_subnet"),
        /** A node on the subnet tried, and its operating system refused every packet. */
        Type.Literal("send_failed"),
    ]),
    /** One human-readable sentence saying what happened. */
    message: Type.String({ maxLength: 1024 }),
    attempts: Type.Array(meshWakeAttemptSchema, { maxItems: 101 }),
});
export type MeshWakeResult = Static<typeof meshWakeResultSchema>;
