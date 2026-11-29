import {
    cuid2Schema,
    defineAgentTool,
    type AgentPermissionMode,
    type AgentToolCall,
} from "@slopus/happy-agent-base";
import { createId } from "@paralleldrive/cuid2";
import { Type, type Static, type TSchema } from "@sinclair/typebox";
import type { Context } from "@steve.kite/stdlib";
import { peerNodeIdSchema } from "../../config/index.js";
import {
    delegatedPermissionFlagSchemas,
    delegatedPermissionMode,
} from "../../impl/delegatedPermissionMode.js";
import {
    meshDelegationEffortSchema,
    meshDelegationPromptSchema,
    meshDelegationStateSchema,
    meshDelegationTitleSchema,
    meshNodeAgentSchema,
} from "../MeshDelegation.js";
import {
    delegationReport,
    type MeshDelegationModule,
    type MeshDelegationOutcome,
} from "../MeshDelegationModule.js";

const DEFAULT_WAIT_SECONDS = 600;
const waitSecondsSchema = Type.Optional(
    Type.Integer({
        minimum: 0,
        maximum: 3600,
        description: `How long to wait for the task's final answer before returning "still running" instead. Default ${String(DEFAULT_WAIT_SECONDS)} for delegate_to_node, 0 for check_node_task.`,
    }),
);
const taskResultSchema = Type.Object(
    {
        taskId: cuid2Schema,
        nodeId: peerNodeIdSchema,
        state: meshDelegationStateSchema,
        /** The agent the node created for the task; address it with send_peer_agent_message. */
        agentId: Type.Union([cuid2Schema, Type.Null()]),
        /** The folder that agent works in, on its node. */
        folder: Type.Union([Type.String(), Type.Null()]),
        /** The remote agent's final message, verbatim, when this result carries it. */
        answer: Type.Union([Type.String(), Type.Null()]),
        error: Type.Union([Type.String(), Type.Null()]),
        /** Where things stand and what to do next, in a sentence or two. */
        message: Type.String(),
    },
    { additionalProperties: false },
);
type TaskResult = Static<typeof taskResultSchema>;

/** What a model is told about a task, whichever tool asked. */
function taskResult({ delegation, delivery }: MeshDelegationOutcome): TaskResult {
    const { taskId, nodeId, state, agentId, folder } = delegation;
    const base = { taskId, nodeId, state, agentId, folder, answer: null, error: delegation.error };
    const where =
        agentId === null
            ? ""
            : ` It runs as agent ${agentId} on node ${nodeId}${folder === null ? "" : `, in ${folder}`}.`;
    if (delivery === "pending")
        return {
            ...base,
            message:
                state === "starting"
                    ? `Node ${nodeId} did not confirm the task, so it is unknown whether it began there. If it did, its final answer will arrive as a message. Call check_node_task with task_id ${taskId} to ask the node.`
                    : `The task is still running.${where} Its final answer will arrive as a message when it ends; nothing is waiting on it. Use check_node_task with task_id ${taskId} to look in or wait, and cancel_node_task to stop it.`,
        };
    if (delivery === "message")
        return {
            ...base,
            message: `The task ended (${state}) and its outcome was already delivered to you as a message, so it is not repeated here.`,
        };
    return {
        ...base,
        answer: state === "completed" ? delegation.answer : null,
        message:
            state === "completed"
                ? `${delegationReport({ ...delegation, answer: "" }).trimEnd()}${folder === null ? "" : ` Its folder on node ${nodeId} is ${folder}; fetch_from_node brings files from there.`}`
                : delegationReport(delegation),
    };
}

/** The task ID of one tool call, minted once however often the call runs. */
async function taskIdOf(ctx: Context, call: AgentToolCall<TSchema>): Promise<string> {
    return await call.kv.getOrCreate(ctx, "taskId", () => createId());
}

/**
 * Fixed common tools, offered to every agent while the mesh has a peer. `permissionMode` is the
 * agent's own persistent mode, which bounds what a task it hands over may run in.
 */
export function meshDelegationTools(
    module: MeshDelegationModule,
    agentId: string,
    permissionMode: AgentPermissionMode,
) {
    const toLLM = (result: TaskResult) => [
        {
            type: "text" as const,
            text: result.answer === null ? result.message : `${result.message}\n\n${result.answer}`,
        },
    ];
    const isError = (result: TaskResult) =>
        result.state === "failed" || result.state === "cancelled";
    return [
        defineAgentTool({
            name: "delegate_to_node",
            defer: true,
            capabilities: ["Hand work to agents on the person's other devices in the mesh."],
            searchKeywords: [
                "delegate to node",
                "run on other machine",
                "remote subagent",
                "use the GPU machine",
                "hand off task",
            ],
            description: [
                "Hand a task to another node of the mesh, the way create_agent hands one to a collaborator here. That node creates a fresh agent for it, in a folder of its own, where a person can open and steer it like any conversation. The agent has no memory of your conversation and sees none of this machine's files, so the task must be self-contained: say what to do, what to produce, and where. Move files with send_to_node before and fetch_from_node after; the result names the agent's folder on its node.",
                "",
                "This call waits for the agent's final message and returns it as the result. If the task is still running after wait_seconds, it returns \"still running\" with a task_id and the final answer arrives later as a message, as a collaborator's report does; nothing is lost when a session drops or a daemon restarts in between. Only the final message comes back, never the agent's intermediate ones.",
                "Use list_nodes first to choose a node that is online and has what the work needs. model, effort, and provider name what that node offers, which may differ from here; omit them for its default model, and a refusal lists what it offers.",
                "The agent runs in your current permission mode on that node. Set read_only to run it in Read only. Set full_mode to run it in Full access, which is allowed only while you are in Full access yourself.",
            ].join("\n"),
            parameters: Type.Object(
                {
                    node_id: peerNodeIdSchema,
                    title: meshDelegationTitleSchema,
                    text: meshDelegationPromptSchema,
                    model: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
                    effort: Type.Optional(meshDelegationEffortSchema),
                    provider: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
                    ...delegatedPermissionFlagSchemas,
                    wait_seconds: waitSecondsSchema,
                },
                { additionalProperties: false },
            ),
            returnType: taskResultSchema,
            durable: true,
            reloadable: true,
            steerable: true,
            requiresAutoOrFullAccess: true,
            shouldReviewInAutoMode: () => true,
            describeAutoPermissionAction: (args) =>
                `starting an agent on node ${args.node_id} for the task "${args.title}", which works on that machine outside this workspace sandbox${args.full_mode === true ? " in Full access" : args.read_only === true ? " in Read only" : ""}`,
            execute: async (ctx, args, call) => {
                const mode = delegatedPermissionMode(permissionMode, args);
                const outcome = await module.delegate(
                    ctx,
                    {
                        taskId: await taskIdOf(ctx, call),
                        fromAgentId: agentId,
                        request: {
                            nodeId: args.node_id,
                            title: args.title,
                            prompt: args.text,
                            ...(args.model === undefined ? {} : { model: args.model }),
                            ...(args.effort === undefined ? {} : { effort: args.effort }),
                            ...(args.provider === undefined ? {} : { provider: args.provider }),
                        },
                        permissionMode: mode,
                        waitMs: (args.wait_seconds ?? DEFAULT_WAIT_SECONDS) * 1000,
                    },
                    // The result is recorded in the transaction that decides who is told.
                    async (txCtx, decided) => await call.commit(txCtx, taskResult(decided)),
                );
                return taskResult(outcome);
            },
            isError,
            toLLM,
        }),
        defineAgentTool({
            name: "check_node_task",
            defer: true,
            capabilities: ["Hand work to agents on the person's other devices in the mesh."],
            searchKeywords: [
                "delegated task status",
                "wait for remote agent",
                "remote task result",
            ],
            description:
                "Look in on a task you handed over with delegate_to_node, and optionally wait for it to end. It asks the node where the task stands, so it also settles a task that was never confirmed. Returns the final answer when the task has ended, however it was delivered before; otherwise says it is still running.",
            parameters: Type.Object(
                { task_id: cuid2Schema, wait_seconds: waitSecondsSchema },
                { additionalProperties: false },
            ),
            returnType: taskResultSchema,
            durable: true,
            reloadable: true,
            steerable: true,
            shouldReviewInAutoMode: () => false,
            autoReview: "never",
            execute: async (ctx, args, call) =>
                taskResult(
                    await module.check(
                        ctx,
                        {
                            taskId: args.task_id,
                            fromAgentId: agentId,
                            waitMs: (args.wait_seconds ?? 0) * 1000,
                        },
                        async (txCtx, decided) => await call.commit(txCtx, taskResult(decided)),
                    ),
                ),
            isError,
            toLLM,
        }),
        defineAgentTool({
            name: "cancel_node_task",
            defer: true,
            capabilities: ["Hand work to agents on the person's other devices in the mesh."],
            searchKeywords: ["cancel delegated task", "stop remote agent", "abort node task"],
            description:
                "Stop a task you handed over with delegate_to_node. The node aborts its agent's current run at once; the conversation stays there and can be continued. A task that has already ended is returned as it is. If the node cannot be reached, nothing is cancelled and the task keeps running there.",
            parameters: Type.Object({ task_id: cuid2Schema }, { additionalProperties: false }),
            returnType: taskResultSchema,
            durable: false,
            requiresAutoOrFullAccess: true,
            shouldReviewInAutoMode: () => true,
            describeAutoPermissionAction: (args) =>
                `immediately aborting the agent that runs task ${args.task_id} on another node of the mesh`,
            execute: async (ctx, args, call) =>
                taskResult(
                    await module.cancel(
                        ctx,
                        { taskId: args.task_id, fromAgentId: agentId },
                        async (txCtx, decided) => await call.commit(txCtx, taskResult(decided)),
                    ),
                ),
            // Stopping is what was asked for, so a cancelled task is this tool's success.
            isError: (result) => result.state === "failed",
            toLLM,
        }),
        defineAgentTool({
            name: "list_node_agents",
            defer: true,
            capabilities: ["Hand work to agents on the person's other devices in the mesh."],
            searchKeywords: [
                "agents on other node",
                "remote agent id",
                "who can I message on peer",
                "list remote bots and tasks",
            ],
            description:
                "List the agents on another node of the mesh that you can address: its bots and its tasks, each with its Agent ID, name, and what it is. Use an Agent ID with send_peer_agent_message. This asks that node, which must be online; it changes nothing there.",
            parameters: Type.Object({ node_id: peerNodeIdSchema }, { additionalProperties: false }),
            returnType: Type.Object(
                { nodeId: peerNodeIdSchema, agents: Type.Array(meshNodeAgentSchema) },
                { additionalProperties: false },
            ),
            durable: true,
            requiresAutoOrFullAccess: true,
            shouldReviewInAutoMode: () => false,
            autoReview: "never",
            execute: async (ctx, args) => ({
                nodeId: args.node_id,
                agents: await module.listAgents(ctx, args.node_id),
            }),
            toLLM: (result) => [{ type: "text" as const, text: JSON.stringify(result) }],
        }),
    ];
}
