import { defineAgentTool } from "@slopus/happy-agent-base";
import { Type, type Static } from "@sinclair/typebox";
import { peerNodeIdSchema } from "../../config/index.js";
import { meshWakeResultSchema, type MeshNode } from "../MeshNode.js";
import type { MeshModule } from "../MeshModule.js";

const text = Type.Union([Type.String(), Type.Null()]);
const nodeSummarySchema = Type.Object(
    {
        nodeId: Type.Union([peerNodeIdSchema, Type.Null()]),
        /** The node this agent is running on. */
        self: Type.Boolean(),
        online: Type.Boolean(),
        /** When it came online or was last seen online, as an ISO 8601 time. */
        since: text,
        /** False until the node has announced itself here; the fields below are then empty. */
        described: Type.Boolean(),
        name: text,
        platform: text,
        arch: text,
        hostname: text,
        version: text,
        cpu: text,
        memoryGb: Type.Union([Type.Number(), Type.Null()]),
        gpus: Type.Array(
            Type.Object(
                {
                    name: Type.String(),
                    vendor: Type.String(),
                    vramGb: Type.Union([Type.Number(), Type.Null()]),
                },
                { additionalProperties: false },
            ),
        ),
        services: Type.Array(Type.String()),
        /** Whether wake_node can be tried: another node whose network interfaces are known. */
        canWake: Type.Boolean(),
        /** Whether this computer may control/use that peer; null for self or when unknown. */
        thisControlsPeer: Type.Union([Type.Boolean(), Type.Null()]),
        /** Whether that peer may control/use this computer; null for self. */
        peerControlsThis: Type.Union([Type.Boolean(), Type.Null()]),
    },
    { additionalProperties: false },
);
const nodeListSchema = Type.Object(
    { nodes: Type.Array(nodeSummarySchema) },
    { additionalProperties: false },
);

const gigabytes = (bytes: number): number => Math.round((bytes / 1024 ** 3) * 10) / 10;

/** What a model needs to choose a node: no addresses, MACs, or other network detail. */
function summarize(node: MeshNode, module: MeshModule): Static<typeof nodeSummarySchema> {
    const record = node.record;
    return {
        nodeId: node.nodeId,
        self: node.self,
        online: node.online,
        since: node.since === null ? null : new Date(node.since).toISOString(),
        described: record !== null,
        name: record?.name ?? null,
        platform: record?.platform ?? null,
        arch: record?.arch ?? null,
        hostname: record?.hostname ?? null,
        version: record?.version ?? null,
        cpu:
            record === null
                ? null
                : `${record.cpu.model || "Unknown processor"} (${String(record.cpu.cores)} cores)`,
        memoryGb: record === null ? null : gigabytes(record.memoryBytes),
        gpus: (record?.gpus ?? []).map((gpu) => ({
            name: gpu.name,
            vendor: gpu.vendor,
            vramGb: gpu.vramBytes === null ? null : gigabytes(gpu.vramBytes),
        })),
        services: Object.keys(record?.services ?? {}),
        canWake: !node.self && node.wakeable,
        thisControlsPeer:
            node.self || node.nodeId === null ? null : module.thisControlsPeer(node.nodeId),
        peerControlsThis: node.self ? null : (node.peerControlsThis ?? null),
    };
}

/** Fixed common tools, offered to every agent while peer messaging names at least one peer. */
export function meshTools(module: MeshModule) {
    const toLLM = (result: unknown) => [{ type: "text" as const, text: JSON.stringify(result) }];
    return [
        defineAgentTool({
            name: "list_nodes",
            defer: true,
            capabilities: [
                "See the person's other devices in the mesh, what each offers, and whether it is online.",
            ],
            searchKeywords: [
                "list nodes",
                "other devices",
                "mesh",
                "remote machine",
                "GPU machine",
                "which computer is online",
            ],
            description:
                "List every node in this installation's mesh: this node and each configured peer. Each entry gives the node ID, whether it is online, its platform, processor, memory, GPUs with their memory, the services it offers, whether it can be woken, and control in each direction (thisControlsPeer and peerControlsThis). An offline node keeps the description it last announced; described=false means it has never connected, so nothing is known about it yet. Reads local state only and contacts no node. Use the node ID with wake_node and send_peer_agent_message.",
            parameters: Type.Object({}, { additionalProperties: false }),
            returnType: nodeListSchema,
            durable: true,
            shouldReviewInAutoMode: () => false,
            autoReview: "never",
            execute: async (ctx) => ({
                nodes: (await module.nodes(ctx)).nodes.map((node) => summarize(node, module)),
            }),
            toLLM,
        }),
        defineAgentTool({
            name: "wake_node",
            defer: true,
            capabilities: ["Wake a sleeping device in the mesh over the local network."],
            searchKeywords: [
                "wake node",
                "Wake-on-LAN",
                "magic packet",
                "turn on computer",
                "sleeping machine",
            ],
            description:
                "Wake an offline node with a Wake-on-LAN magic packet aimed at the network interfaces it last announced. This node sends it on every local network it shares with the target, and each online peer is asked to send it on theirs, so a target on another network can be reached through a peer that shares its network. Returns which node sent what, or the exact reason nothing was sent: the target has never connected (no_record), reported no usable interface (no_interfaces), or no awake node shares its network (no_node_on_subnet). A sent packet does not prove the target woke: it must be powered, on wired or wake-capable networking, and have Wake-on-LAN enabled. Give it up to a minute, then call list_nodes to see whether it came online.",
            parameters: Type.Object({ node_id: peerNodeIdSchema }, { additionalProperties: false }),
            returnType: meshWakeResultSchema,
            durable: false,
            requiresAutoOrFullAccess: true,
            shouldReviewInAutoMode: () => true,
            describeAutoPermissionAction: (args) =>
                `broadcasting a Wake-on-LAN packet for node ${args.node_id} on this machine's local network, and asking connected peer nodes to do the same, outside the workspace sandbox`,
            execute: async (ctx, args) => await module.wake(ctx, args.node_id),
            isError: (result) => !result.sent,
            toLLM,
        }),
    ];
}
