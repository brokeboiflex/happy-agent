import { agentPermissionModeSchema, cuid2Schema } from "@slopus/happy-agent-base";
import { Type, type Static } from "@sinclair/typebox";
import { peerNodeIdSchema } from "../config/index.js";
import { defineMeshRpcMethod } from "../mesh/index.js";

const timestampSchema = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const messageSchema = Type.String({ maxLength: 1024 });
/** A display name on one line: what the task is called on the node that runs it. */
export const meshDelegationTitleSchema = Type.String({
    minLength: 1,
    maxLength: 256,
    pattern: "^(?=.*\\S)[^\\x00-\\x1f\\x7f]+$",
});
/** The work handed over. One request frame holds 128 KiB, so a longer brief travels as a file. */
export const meshDelegationPromptSchema = Type.String({ minLength: 1, maxLength: 50000 });
/** The longest answer sent back whole; a longer one is cut and says so. */
export const MAX_DELEGATION_ANSWER_CHARS = 40000;
const answerSchema = Type.String({ maxLength: MAX_DELEGATION_ANSWER_CHARS + 512 });
/** The same efforts Agent Base provider sessions accept. */
export const meshDelegationEffortSchema = Type.Union([
    Type.Literal("off"),
    Type.Literal("minimal"),
    Type.Literal("low"),
    Type.Literal("medium"),
    Type.Literal("high"),
    Type.Literal("xhigh"),
    Type.Literal("max"),
]);

/**
 * Where a delegated task stands, as the node that handed it over knows it. `starting` is a task
 * the other node has not confirmed: it may or may not have begun there.
 */
export const meshDelegationStateSchema = Type.Union([
    Type.Literal("starting"),
    Type.Literal("running"),
    Type.Literal("completed"),
    /** The remote run ended without an answer; `error` says why. */
    Type.Literal("failed"),
    Type.Literal("cancelled"),
]);
export type MeshDelegationState = Static<typeof meshDelegationStateSchema>;

/** One task this node handed to another, as its tools and callers see it. */
export const meshDelegationSchema = Type.Object({
    taskId: cuid2Schema,
    /** The node that runs it. */
    nodeId: peerNodeIdSchema,
    /** The agent on this node that handed it over and hears the answer. */
    fromAgentId: cuid2Schema,
    title: meshDelegationTitleSchema,
    state: meshDelegationStateSchema,
    /** The agent the other node created for it; `null` until that node confirmed the task. */
    agentId: Type.Union([cuid2Schema, Type.Null()]),
    /** The folder that agent works in on its node; `null` until confirmed. */
    folder: Type.Union([Type.String({ maxLength: 4096 }), Type.Null()]),
    /** The remote agent's final message, verbatim; `null` unless it completed. */
    answer: Type.Union([Type.String(), Type.Null()]),
    /** Why it failed or was cancelled; `null` otherwise. */
    error: Type.Union([Type.String(), Type.Null()]),
    createdAt: timestampSchema,
    finishedAt: Type.Union([timestampSchema, Type.Null()]),
});
export type MeshDelegation = Static<typeof meshDelegationSchema>;

/** What an agent, or a module on its behalf, asks another node to do. */
export interface MeshDelegationRequest {
    readonly nodeId: string;
    readonly title: string;
    readonly prompt: string;
    /** A model the other node offers; omitted, that node's default model. */
    readonly model?: string;
    readonly effort?: Static<typeof meshDelegationEffortSchema>;
    readonly provider?: string;
}

/** One agent on a node that another node's agents may address. */
export const meshNodeAgentSchema = Type.Object({
    agentId: cuid2Schema,
    name: Type.String({ maxLength: 256 }),
    /** `bot`: a persistent assistant. `task`: a conversation with a folder of its own. */
    kind: Type.Union([Type.Literal("bot"), Type.Literal("task")]),
    /** One sentence saying what it is. */
    description: Type.String({ maxLength: 512 }),
});
export type MeshNodeAgent = Static<typeof meshNodeAgentSchema>;
export const MAX_NODE_AGENTS = 200;

const outcomeSchema = Type.Union([
    Type.Literal("completed"),
    Type.Literal("failed"),
    Type.Literal("cancelled"),
]);
/** A delegated task as the node that runs it reports it. */
const remoteTaskSchema = Type.Union([
    Type.Object({ known: Type.Literal(false) }),
    Type.Object({
        known: Type.Literal(true),
        state: Type.Union([Type.Literal("running"), outcomeSchema]),
        agentId: cuid2Schema,
        folder: Type.Union([Type.String({ maxLength: 4096 }), Type.Null()]),
        answer: Type.Union([answerSchema, Type.Null()]),
        error: Type.Union([messageSchema, Type.Null()]),
    }),
]);
export type MeshDelegationRemoteTask = Static<typeof remoteTaskSchema>;

/**
 * Create a fresh agent on the answering node and hand it the prompt. The task ID is the asking
 * node's; asking again with the same one answers with the agent already created.
 */
export const meshDelegateStartMethod = defineMeshRpcMethod({
    name: "delegate.start",
    access: "control",
    params: Type.Object({
        taskId: cuid2Schema,
        fromAgentId: cuid2Schema,
        title: meshDelegationTitleSchema,
        prompt: meshDelegationPromptSchema,
        model: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
        effort: Type.Optional(meshDelegationEffortSchema),
        provider: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
        /** The mode of the agent that hands the work over; the new agent gets no wider one. */
        permissionMode: agentPermissionModeSchema,
    }),
    result: Type.Union([
        Type.Object({
            accepted: Type.Literal(true),
            agentId: cuid2Schema,
            folder: Type.Union([Type.String({ maxLength: 4096 }), Type.Null()]),
        }),
        Type.Object({
            accepted: Type.Literal(false),
            /** `invalid_model`, `unavailable`, or a code a newer node adds. */
            code: Type.String({ minLength: 1, maxLength: 64 }),
            message: messageSchema,
        }),
    ]),
});

/** Where a task the asking node handed over stands on the answering node. */
export const meshDelegateStatusMethod = defineMeshRpcMethod({
    name: "delegate.status",
    access: "control",
    params: Type.Object({ taskId: cuid2Schema }),
    result: remoteTaskSchema,
});

/** Stop a task the asking node handed over. Answers with where it stands afterwards. */
export const meshDelegateCancelMethod = defineMeshRpcMethod({
    name: "delegate.cancel",
    access: "control",
    params: Type.Object({ taskId: cuid2Schema }),
    result: remoteTaskSchema,
});

/**
 * The node that ran a task tells the node that handed it over how it ended. It is sent until
 * it is answered, across closed sessions and restarts of either daemon, and the receiving node
 * acts on the first one only.
 */
export const meshDelegateFinishedMethod = defineMeshRpcMethod({
    name: "delegate.finished",
    access: "link",
    params: Type.Object({
        taskId: cuid2Schema,
        agentId: cuid2Schema,
        state: outcomeSchema,
        answer: Type.Union([answerSchema, Type.Null()]),
        error: Type.Union([messageSchema, Type.Null()]),
    }),
    result: Type.Object({ received: Type.Literal(true) }),
});

/** The agents on the answering node that another node's agents may address. */
export const meshDelegateAgentsMethod = defineMeshRpcMethod({
    name: "delegate.agents",
    access: "control",
    params: Type.Object({}),
    result: Type.Object({ agents: Type.Array(meshNodeAgentSchema, { maxItems: MAX_NODE_AGENTS }) }),
});
