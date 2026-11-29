import { cuid2Schema } from "@slopus/happy-agent-base";
import { Type, type Static } from "@sinclair/typebox";
import {
    peerNodeIdSchema,
    peerConnectionSchema,
    peerMessagingConfigSchema,
} from "../config/index.js";

export const peerMutationSchema = Type.Union([
    Type.Object(
        {
            kind: Type.Literal("listener"),
            settings: Type.Omit(peerMessagingConfigSchema, ["peers"]),
        },
        { additionalProperties: false },
    ),
    Type.Object(
        { kind: Type.Literal("peer"), nodeId: peerNodeIdSchema, peer: peerConnectionSchema },
        { additionalProperties: false },
    ),
]);
export type PeerMutation = Static<typeof peerMutationSchema>;
export const peerMutationAcceptedSchema = Type.Object(
    { accepted: Type.Literal(true) },
    { additionalProperties: false },
);
export type PeerMutationAccepted = Static<typeof peerMutationAcceptedSchema>;

export const peerMessageSchema = Type.Object(
    {
        messageId: cuid2Schema,
        fromAgentId: cuid2Schema,
        toAgentId: cuid2Schema,
        text: Type.String({ minLength: 1, maxLength: 16384 }),
    },
    { additionalProperties: false },
);
export type PeerMessage = Static<typeof peerMessageSchema>;

/** Sent by both sides while upgrading; mesh frames flow only where both advertised `mesh`. */
export const PEER_FEATURES_HEADER = "X-Happy-Peer-Features";
export const PEER_MESH_FEATURE = "mesh";
export const PEER_MESH_MAX_TIMEOUT = 600000;

/** Whether an upgrade header value, a comma-separated token list, names the mesh feature. */
export function advertisesPeerMesh(header: string | string[] | undefined): boolean {
    return [header ?? []]
        .flat()
        .flatMap((value) => value.split(","))
        .some((token) => token.trim().toLowerCase() === PEER_MESH_FEATURE);
}

export const peerMeshMethodSchema = Type.String({
    minLength: 3,
    maxLength: 128,
    pattern: "^[a-z][a-z0-9_]*(\\.[a-z][a-z0-9_]*)+$",
});
export const peerMeshErrorSchema = Type.Object({
    code: Type.String({ minLength: 1, maxLength: 64, pattern: "^[a-z][a-z0-9_]*$" }),
    message: Type.String({ maxLength: 512 }),
});
/**
 * Mesh frames ignore unknown fields, so a newer installation may add optional ones. Their
 * `node`, `params`, and `result` bodies are checked by the mesh that consumes them.
 */
export const peerMeshFrameSchema = Type.Union([
    Type.Object({ type: Type.Literal("node"), node: Type.Unknown() }),
    Type.Object({
        type: Type.Literal("request"),
        requestId: cuid2Schema,
        method: peerMeshMethodSchema,
        params: Type.Unknown(),
        timeoutMs: Type.Integer({ minimum: 1, maximum: PEER_MESH_MAX_TIMEOUT }),
    }),
    Type.Object({
        type: Type.Literal("response"),
        requestId: cuid2Schema,
        ok: Type.Literal(true),
        result: Type.Unknown(),
    }),
    Type.Object({
        type: Type.Literal("response"),
        requestId: cuid2Schema,
        ok: Type.Literal(false),
        error: peerMeshErrorSchema,
    }),
]);
export type PeerMeshFrame = Static<typeof peerMeshFrameSchema>;
/**
 * What became of one mesh frame handed to a session; nothing is queued or replayed. `invalid`
 * is a frame JSON cannot carry, `too_large` one over the frame limit, and `saturated` a session
 * whose outgoing buffer is full.
 */
export type PeerMeshWrite =
    | "sent"
    | "offline"
    | "unsupported"
    | "invalid"
    | "too_large"
    | "saturated";
/** One enabled configured peer and the state of its session. */
export type PeerLink = {
    nodeId: string;
    connected: boolean;
    /** Both installations advertised mesh frames on this session. */
    mesh: boolean;
    sessionId: string | null;
};

export const peerFrameSchema = Type.Union([
    Type.Object(
        {
            type: Type.Literal("hello"),
            version: Type.Literal(1),
            nodeId: peerNodeIdSchema,
            sessionId: cuid2Schema,
        },
        { additionalProperties: false },
    ),
    Type.Object(
        {
            type: Type.Literal("ready"),
            version: Type.Literal(1),
            nodeId: peerNodeIdSchema,
            sessionId: cuid2Schema,
        },
        { additionalProperties: false },
    ),
    Type.Object(
        { type: Type.Literal("message"), requestId: cuid2Schema, message: peerMessageSchema },
        { additionalProperties: false },
    ),
    Type.Object(
        {
            type: Type.Literal("ack"),
            requestId: cuid2Schema,
            messageId: cuid2Schema,
            accepted: Type.Boolean(),
            error: Type.Optional(Type.String({ maxLength: 256 })),
        },
        { additionalProperties: false },
    ),
    peerMeshFrameSchema,
]);
export type PeerFrame = Static<typeof peerFrameSchema>;
export const peerAcceptedSchema = Type.Object(
    {
        messageId: cuid2Schema,
        accepted: Type.Literal(true),
    },
    { additionalProperties: false },
);
export type PeerAccepted = Static<typeof peerAcceptedSchema>;
export const peerCheckSchema = Type.Object(
    {
        nodeId: peerNodeIdSchema,
        reachable: Type.Boolean(),
        authenticated: Type.Boolean(),
        ready: Type.Boolean(),
        error: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
);
export type PeerCheck = Static<typeof peerCheckSchema>;
export const peerDebugSchema = Type.Object(
    {
        enabled: Type.Boolean(),
        nodeId: Type.Union([peerNodeIdSchema, Type.Null()]),
        listening: Type.Boolean(),
        listenEnabled: Type.Boolean(),
        host: Type.String(),
        port: Type.Integer(),
        listenerError: Type.Union([Type.String(), Type.Null()]),
        peers: Type.Array(
            Type.Object(
                {
                    nodeId: peerNodeIdSchema,
                    role: Type.Union([Type.Literal("connect"), Type.Literal("accept")]),
                    url: Type.Union([Type.String(), Type.Null()]),
                    connected: Type.Boolean(),
                    sessionId: Type.Union([cuid2Schema, Type.Null()]),
                    lastOperation: Type.Union([
                        Type.Literal("health"),
                        Type.Literal("send"),
                        Type.Null(),
                    ]),
                    lastSuccess: Type.Union([Type.Boolean(), Type.Null()]),
                    lastCheckedAt: Type.Union([Type.String(), Type.Null()]),
                    error: Type.Union([Type.String(), Type.Null()]),
                },
                { additionalProperties: false },
            ),
        ),
    },
    { additionalProperties: false },
);
export type PeerDebug = Static<typeof peerDebugSchema>;
