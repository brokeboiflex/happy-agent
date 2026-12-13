import type {
    AgentBasePersistedEvent,
    AgentBaseSettlement,
    AgentBaseTurn,
    AgentMetadata,
    AgentModel,
    AgentModule,
    AgentModuleHooks,
    AgentModuleScope,
    AgentPermissionMode,
    AgentSystemRef,
} from "@slopus/happy-agent-base";
import { withAgentDatabase } from "@slopus/happy-agent-base";
import type { MessageMode } from "@slopus/happy-agent-client";
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { afterCommit, detach, withLifetime, type Context } from "@steve.kite/stdlib";
import { AbortModule } from "../abort/index.js";
import { BotsModule } from "../bots/index.js";
import { CollaborationModule } from "../collaboration/index.js";
import { ConfigModule, peerNodeIdSchema } from "../config/index.js";
import { DurableFunctionsModule } from "../durableFunctions/index.js";
import {
    senderAgentExplanationFromTitle,
    senderAgentExplanationMetadata,
    senderAgentIdMetadata,
} from "../impl/messageOrigin.js";
import { MeshModule, type MeshRpcError } from "../mesh/index.js";
import { TasksModule } from "../tasks/index.js";
import {
    MAX_DELEGATION_ANSWER_CHARS,
    MAX_NODE_AGENTS,
    meshDelegateAgentsMethod,
    meshDelegateCancelMethod,
    meshDelegateFinishedMethod,
    meshDelegateStartMethod,
    meshDelegateStatusMethod,
    meshDelegationPromptSchema,
    meshDelegationTitleSchema,
    type MeshDelegation,
    type MeshDelegationRemoteTask,
    type MeshDelegationRequest,
    type MeshNodeAgent,
} from "./MeshDelegation.js";
import {
    meshDelegationMigrations,
    pruneDelegations,
    queryUnreportedDelegatedTasks,
    readDelegatedTask,
    readDelegation,
    readRunningDelegatedTask,
    saveDelegatedTask,
    saveDelegation,
    type StoredDelegatedTask,
    type StoredDelegation,
} from "./persistence/meshDelegations.js";
import { meshDelegationTools } from "./tools/meshDelegationTools.js";

const REPORT = "mesh-delegation-report";
const START_TIMEOUT_MS = 30000;
const CONTROL_TIMEOUT_MS = 15000;
const REPORT_TIMEOUT_MS = 20000;
/** Finished tasks this node handed over that are kept for check_node_task; older ones go. */
const MAX_FINISHED_DELEGATIONS = 200;
/** Marks the agent a node created for a task another node handed to it. */
const MARK = "meshDelegation";
/** Where a run keeps the last thing its model said, until the run ends. */
const LAST_TEXT_KEY = "lastText";
/** Marks a run that was stopped by hand and has said nothing since. */
const INTERRUPTED_KEY = "interrupted";

const markSchema = Type.Object({
    nodeId: peerNodeIdSchema,
    taskId: Type.String(),
    fromAgentId: Type.String(),
});
const reportArgumentsSchema = Type.Object(
    { nodeId: peerNodeIdSchema, taskId: Type.String() },
    { additionalProperties: false },
);

/** Static on purpose: live node state in the prompt would defeat prompt caching. */
const INSTRUCTIONS =
    "Work can be handed to another node of the mesh with delegate_to_node, the way create_agent hands it to a collaborator here: that node creates a fresh agent for the task in a folder of its own, visible there as an ordinary conversation, and its final message comes back to you. The agent there starts with no memory of your conversation and sees none of this machine's files, so the task must be self-contained, and files travel with send_to_node and fetch_from_node. Use it when the other node has what this one lacks, such as a GPU; list_nodes says what each offers. list_node_agents names the agents that already exist on a node, for send_peer_agent_message.";

/** How the outcome of a tool call that handed a task over is recorded with its result. */
export type MeshDelegationCommit = (
    ctx: Context,
    outcome: MeshDelegationOutcome,
) => Promise<unknown>;

/** A delegated task as the tool call that asked about it is told. */
export interface MeshDelegationOutcome {
    readonly delegation: MeshDelegation;
    /**
     * `answered`: this call is given the outcome. `message`: the outcome was already put in the
     * asking agent's conversation as a message, so it is not repeated. `pending`: the task has
     * not ended; its outcome will arrive as a message.
     */
    readonly delivery: "answered" | "message" | "pending";
}

/**
 * Hands a task to another node of the mesh and brings its answer back.
 *
 * The node that is asked creates a task of its own for the work: a fresh agent in a folder of
 * its own, which a person there can open, follow, and steer like any other. Nothing holds a
 * request open while it runs. When that agent stops, its node records how it ended and sends
 * that to the asking node until it is acknowledged, across closed sessions and restarts of
 * either daemon; the asking node acts on the first report only and gives the outcome to the
 * asking agent once, as the result of the tool call still waiting for it or else as a message.
 */
export class MeshDelegationModule implements AgentModule {
    readonly name = "meshDelegation";
    readonly migrations = meshDelegationMigrations;
    readonly #config: ConfigModule;
    readonly #mesh: MeshModule;
    readonly #tasks: TasksModule;
    readonly #bots: BotsModule;
    readonly #abort: AbortModule;
    readonly #collaboration: CollaborationModule;
    readonly #durable: DurableFunctionsModule;
    readonly #waiters = new Map<string, Set<() => void>>();
    readonly #lifetime = new AbortController();
    #agents: AgentSystemRef | undefined;
    #ctx: Context | undefined;
    #closed = false;

    constructor(
        config: ConfigModule,
        mesh: MeshModule,
        tasks: TasksModule,
        bots: BotsModule,
        abort: AbortModule,
        collaboration: CollaborationModule,
        durable: DurableFunctionsModule,
    ) {
        this.#config = config;
        this.#mesh = mesh;
        this.#tasks = tasks;
        this.#bots = bots;
        this.#abort = abort;
        this.#collaboration = collaboration;
        this.#durable = durable;
        // Every handler is told the calling node. A rule about what one particular node may
        // ask, such as which nodes may start work here, belongs at the top of its handler.
        mesh.registerRpcHandler(
            meshDelegateStartMethod,
            async (ctx, params, caller) => await this.#serveStart(ctx, params, caller.nodeId),
        );
        mesh.registerRpcHandler(meshDelegateStatusMethod, async (ctx, params, caller) =>
            remoteTask(await ctx.inTx((tx) => readDelegatedTask(tx, caller.nodeId, params.taskId))),
        );
        mesh.registerRpcHandler(
            meshDelegateCancelMethod,
            async (ctx, params, caller) =>
                await this.#serveCancel(ctx, params.taskId, caller.nodeId),
        );
        mesh.registerRpcHandler(meshDelegateFinishedMethod, async (ctx, params, caller) => {
            await ctx.inTx(async (tx) => {
                const stored = await readDelegation(tx, params.taskId);
                // Only the node the task was handed to may say how it ended.
                if (stored === undefined || stored.delegation.nodeId !== caller.nodeId) return;
                await this.#conclude(tx, stored, params);
            });
            return { received: true as const };
        });
        mesh.registerRpcHandler(meshDelegateAgentsMethod, async (ctx) => ({
            agents: await this.#localAgents(ctx),
        }));
        durable.register({
            name: REPORT,
            argumentsSchema: reportArgumentsSchema,
            resultSchema: Type.Null(),
            executor: async (ctx, call) => {
                await this.#report(ctx, call.arguments.nodeId, call.arguments.taskId);
                return null;
            },
        });
    }

    readonly beforeStart = (ctx: Context, agents: AgentSystemRef): AgentModuleHooks => {
        this.#agents = agents;
        const root = withAgentDatabase(detach(ctx).named("mesh-delegation"), ctx.db);
        this.#ctx = withLifetime(
            root,
            ctx.lifetime === undefined
                ? this.#lifetime.signal
                : AbortSignal.any([this.#lifetime.signal, ctx.lifetime]),
        );
        return {
            // An outcome that was never acknowledged is sent again. Asking for a report that is
            // still pending changes nothing.
            afterStart: async (startCtx) => {
                for (const task of await startCtx.inTx(queryUnreportedDelegatedTasks))
                    await this.#scheduleReport(startCtx, task).catch(() => undefined);
            },
            instructions: (_ctx, scope) => {
                const mark = markOf(scope.agent.metadata);
                return [
                    this.#mesh.active ? INSTRUCTIONS : "",
                    mark === undefined
                        ? ""
                        : `This conversation is a task handed to this node by agent ${mark.fromAgentId} on node ${mark.nodeId}, another installation of the same person. When you stop working, only your final message is sent back to that agent automatically; nothing you wrote earlier reaches it. Make that final message complete: the whole result, what you verified, the full paths of files you produced, and anything still open. That agent's own files are on its node, not here.`,
                ]
                    .filter((text) => text !== "")
                    .join("\n\n");
            },
            tools: (_ctx, scope) =>
                this.#mesh.active
                    ? meshDelegationTools(this, scope.agent.id, scope.agent.permissionMode)
                    : [],
            onEventTransact: async (hookCtx, scope, event) =>
                await this.#remember(hookCtx, scope, event),
            afterTurnTransact: async (hookCtx, scope, turn) =>
                await this.#interrupted(hookCtx, scope, turn),
            afterAgentSettledTransact: async (hookCtx, scope, settlement) =>
                await this.#settled(hookCtx, scope, settlement),
        };
    };

    /**
     * Hand a task to `request.nodeId` for the agent `fromAgentId`, then wait up to `waitMs` for
     * its outcome. `taskId` is chosen by the caller and names the task for good: calling again
     * with the same one starts nothing new and waits for the same task.
     *
     * `commit` is called in the transaction that decides how the asking agent hears the outcome,
     * with that decision, so a tool call records its result together with it. A caller whose own
     * context has ended is never given the outcome: it goes to the agent as a message instead.
     */
    async delegate(
        ctx: Context,
        input: {
            readonly taskId: string;
            readonly fromAgentId: string;
            readonly request: MeshDelegationRequest;
            readonly permissionMode: AgentPermissionMode;
            readonly waitMs: number;
        },
        commit?: MeshDelegationCommit,
    ): Promise<MeshDelegationOutcome> {
        const { taskId, fromAgentId, request } = input;
        if (
            !Value.Check(peerNodeIdSchema, request.nodeId) ||
            !Value.Check(meshDelegationTitleSchema, request.title) ||
            !Value.Check(meshDelegationPromptSchema, request.prompt)
        )
            throw new Error("The task to hand over is invalid.");
        let stored = await ctx.inTx(async (tx) => {
            const existing = await readDelegation(tx, taskId);
            if (existing !== undefined && existing.delegation.fromAgentId !== fromAgentId)
                throw new Error(`Task ${taskId} belongs to another agent.`);
            // A call that waits takes the answer itself, as long as it was not given already.
            const next: StoredDelegation = existing ?? {
                delegation: {
                    taskId,
                    nodeId: request.nodeId,
                    fromAgentId,
                    title: request.title,
                    state: "starting",
                    agentId: null,
                    folder: null,
                    answer: null,
                    error: null,
                    createdAt: Date.now(),
                    finishedAt: null,
                },
                detached: false,
                delivered: false,
            };
            const attached = next.delivered ? next : { ...next, detached: false };
            await saveDelegation(tx, attached);
            return attached;
        });
        if (stored.delegation.state === "starting")
            stored = await this.#start(ctx, stored, request, input.permissionMode);
        if (!finished(stored.delegation)) await this.#wait(ctx, taskId, input.waitMs);
        return await this.#deliver(ctx, taskId, commit);
    }

    /**
     * Where a task this node handed over stands. It asks the other node first when the task has
     * not ended here, waits up to `waitMs` for it to end, and gives the outcome like `delegate`.
     */
    async check(
        ctx: Context,
        input: { readonly taskId: string; readonly fromAgentId: string; readonly waitMs: number },
        commit?: MeshDelegationCommit,
    ): Promise<MeshDelegationOutcome> {
        const stored = await this.#attach(ctx, input.taskId, input.fromAgentId);
        if (!finished(stored.delegation)) {
            await this.#refresh(ctx, stored);
            await this.#wait(ctx, input.taskId, input.waitMs);
        }
        return await this.#deliver(ctx, input.taskId, commit, true);
    }

    /**
     * Stop a task this node handed over. The other node stops its agent's run; the conversation
     * stays there. Throws, and stops nothing, when that node cannot be reached.
     */
    async cancel(
        ctx: Context,
        input: { readonly taskId: string; readonly fromAgentId: string },
        commit?: MeshDelegationCommit,
    ): Promise<MeshDelegationOutcome> {
        const stored = await this.#attach(ctx, input.taskId, input.fromAgentId);
        if (!finished(stored.delegation)) {
            const { nodeId } = stored.delegation;
            if (this.#mesh.thisControlsPeer(nodeId) === false)
                throw new Error(
                    `${this.#mesh.controlRefusalMessage(nodeId)} The task was not cancelled and keeps running there.`,
                );
            const answer = await this.#mesh.request(
                ctx,
                nodeId,
                meshDelegateCancelMethod,
                { taskId: input.taskId },
                { timeoutMs: CONTROL_TIMEOUT_MS },
            );
            if (!answer.ok)
                throw new Error(
                    `${await this.#mesh.describeFailure(ctx, nodeId, answer.error)} The task was not cancelled and keeps running there.`,
                );
            await ctx.inTx(async (tx) => {
                const current = await readDelegation(tx, input.taskId);
                if (current !== undefined) await this.#applyRemote(tx, current, answer.result);
            });
        }
        return await this.#deliver(ctx, input.taskId, commit, true);
    }

    /** One task this node handed over, by its ID. */
    async get(ctx: Context, taskId: string): Promise<MeshDelegation | undefined> {
        return (await ctx.inTx((tx) => readDelegation(tx, taskId)))?.delegation;
    }

    /**
     * The agents on `nodeId` that an agent here may address with send_peer_agent_message: its
     * bots and its tasks. Throws with the reason when the node cannot be asked.
     */
    async listAgents(ctx: Context, nodeId: string): Promise<MeshNodeAgent[]> {
        if (this.#mesh.thisControlsPeer(nodeId) === false)
            throw new Error(this.#mesh.controlRefusalMessage(nodeId));
        const answer = await this.#mesh.request(
            ctx,
            nodeId,
            meshDelegateAgentsMethod,
            {},
            {
                timeoutMs: CONTROL_TIMEOUT_MS,
            },
        );
        if (!answer.ok)
            throw new Error(await this.#mesh.describeFailure(ctx, nodeId, answer.error));
        return answer.result.agents;
    }

    /** Stop waiting and reporting. What is owed is reported again at the next start. */
    async close(): Promise<void> {
        if (this.#closed) return;
        this.#closed = true;
        this.#lifetime.abort();
        for (const waiters of this.#waiters.values()) for (const waiter of waiters) waiter();
    }

    #requireCtx(): Context {
        if (this.#ctx === undefined) throw new Error("Mesh delegation has not started.");
        return this.#ctx;
    }

    #requireAgents(): AgentSystemRef {
        if (this.#agents === undefined) throw new Error("Mesh delegation has not started.");
        return this.#agents;
    }

    /**
     * The task `fromAgentId` handed over, with the calling tool marked as the one that hears its
     * outcome. Whatever ends the task while the call runs then leaves the outcome to it, instead
     * of also putting it in the conversation.
     */
    async #attach(ctx: Context, taskId: string, fromAgentId: string): Promise<StoredDelegation> {
        return await ctx.inTx(async (tx) => {
            const stored = await readDelegation(tx, taskId);
            if (stored === undefined || stored.delegation.fromAgentId !== fromAgentId)
                throw new Error(
                    `No task ${taskId} handed over by this agent is known here. Only tasks you started with delegate_to_node can be checked or cancelled.`,
                );
            if (stored.delivered || !stored.detached) return stored;
            const attached = { ...stored, detached: false };
            await saveDelegation(tx, attached);
            return attached;
        });
    }

    /** Ask the other node to begin. Only an answer settles whether it did. */
    async #start(
        ctx: Context,
        stored: StoredDelegation,
        request: MeshDelegationRequest,
        permissionMode: AgentPermissionMode,
    ): Promise<StoredDelegation> {
        const { taskId, nodeId, fromAgentId } = stored.delegation;
        const fail = async (error: string): Promise<StoredDelegation> =>
            await ctx.inTx(async (tx) => {
                const current = (await readDelegation(tx, taskId)) ?? stored;
                return await this.#conclude(tx, current, {
                    state: "failed",
                    agentId: null,
                    answer: null,
                    error,
                });
            });
        const refuse = async (error: MeshRpcError): Promise<StoredDelegation> =>
            await fail(await this.#mesh.describeFailure(ctx, nodeId, error));
        // A node that does not let this computer use it is refused before sending anything.
        if (this.#mesh.thisControlsPeer(nodeId) === false)
            return await fail(this.#mesh.controlRefusalMessage(nodeId));
        // A node that is plainly not connected was not asked, so nothing can have started.
        const node = await this.#mesh.node(ctx, nodeId);
        if (node === undefined || !node.online)
            return await refuse({
                code: "peer_offline",
                message: `Node ${nodeId} is not connected.`,
            });
        const answer = await this.#mesh.request(
            ctx,
            nodeId,
            meshDelegateStartMethod,
            {
                taskId,
                fromAgentId,
                title: request.title,
                prompt: request.prompt,
                ...(request.model === undefined ? {} : { model: request.model }),
                ...(request.effort === undefined ? {} : { effort: request.effort }),
                ...(request.provider === undefined ? {} : { provider: request.provider }),
                permissionMode,
            },
            { timeoutMs: START_TIMEOUT_MS },
        );
        if (answer.ok) {
            const result = answer.result;
            if (!result.accepted) return await fail(result.message);
            return await ctx.inTx(async (tx) => {
                const current = (await readDelegation(tx, taskId)) ?? stored;
                if (current.delegation.state !== "starting") return current;
                const next: StoredDelegation = {
                    ...current,
                    delegation: {
                        ...current.delegation,
                        state: "running",
                        agentId: result.agentId,
                        folder: result.folder,
                    },
                };
                await saveDelegation(tx, next);
                return next;
            });
        }
        const { code } = answer.error;
        if (code === "frame_too_large")
            return await fail(
                "The task text does not fit one request to another node. Shorten it, or send the brief as a file with send_to_node and refer to it.",
            );
        // A session that closed or a deadline that passed after the request left says nothing
        // about whether the task began; it stays unconfirmed until that node is asked.
        if (code === "timeout" || code === "peer_offline" || code === "cancelled") return stored;
        return await refuse(answer.error);
    }

    /** Ask the other node where an unfinished task stands, and take over what it says. */
    async #refresh(ctx: Context, stored: StoredDelegation): Promise<void> {
        const { taskId, nodeId } = stored.delegation;
        const answer = await this.#mesh.request(
            ctx,
            nodeId,
            meshDelegateStatusMethod,
            { taskId },
            { timeoutMs: CONTROL_TIMEOUT_MS },
        );
        // A node that cannot be asked now reports by itself when it can.
        if (!answer.ok) return;
        await ctx.inTx(async (tx) => {
            const current = await readDelegation(tx, taskId);
            if (current !== undefined) await this.#applyRemote(tx, current, answer.result);
        });
    }

    /** Take over what the node that runs a task says about it. */
    async #applyRemote(
        ctx: Context,
        stored: StoredDelegation,
        remote: MeshDelegationRemoteTask,
    ): Promise<void> {
        if (finished(stored.delegation)) return;
        const { nodeId } = stored.delegation;
        if (!remote.known) {
            await this.#conclude(ctx, stored, {
                state: "failed",
                agentId: null,
                answer: null,
                error: `Node ${nodeId} has no record of this task, so it did not start there.`,
            });
            return;
        }
        if (remote.state !== "running") {
            await this.#conclude(ctx, stored, { ...remote, state: remote.state });
            return;
        }
        if (stored.delegation.state === "running") return;
        await saveDelegation(ctx, {
            ...stored,
            delegation: {
                ...stored.delegation,
                state: "running",
                agentId: remote.agentId,
                folder: remote.folder,
            },
        });
    }

    /**
     * Record how a task ended, once. If no tool call is waiting for it, the outcome goes into
     * the asking agent's conversation in this same transaction; otherwise whoever waits is woken
     * after the commit.
     */
    async #conclude(
        ctx: Context,
        stored: StoredDelegation,
        outcome: {
            readonly state: "completed" | "failed" | "cancelled";
            readonly agentId: string | null;
            readonly answer: string | null;
            readonly error: string | null;
        },
    ): Promise<StoredDelegation> {
        if (finished(stored.delegation)) return stored;
        let next: StoredDelegation = {
            ...stored,
            delegation: {
                ...stored.delegation,
                state: outcome.state,
                agentId: outcome.agentId ?? stored.delegation.agentId,
                answer: outcome.state === "completed" ? (outcome.answer ?? "") : null,
                error: outcome.state === "completed" ? null : outcome.error,
                finishedAt: Date.now(),
            },
        };
        if (next.detached && !next.delivered) {
            await this.#notify(ctx, next.delegation);
            next = { ...next, delivered: true };
        }
        await saveDelegation(ctx, next);
        await pruneDelegations(ctx, MAX_FINISHED_DELEGATIONS);
        const { taskId } = next.delegation;
        afterCommit(ctx, () => {
            for (const waiter of this.#waiters.get(taskId) ?? []) waiter();
        });
        return next;
    }

    /** Put a task's outcome in the asking agent's conversation, as a collaborator's report is. */
    async #notify(ctx: Context, delegation: MeshDelegation): Promise<void> {
        const agents = this.#requireAgents();
        const target = await agents.config(ctx, delegation.fromAgentId);
        // An agent that is gone or archived is owed nothing.
        if (target === undefined || typeof target.metadata?.["archivedAt"] === "number") return;
        const sender = `${delegation.nodeId}/${delegation.agentId ?? "unknown"}`;
        await agents.steer(
            ctx,
            delegation.fromAgentId,
            {
                role: "agent",
                author: { id: sender, description: describeRemoteAgent(delegation) },
                content: [{ type: "text", text: delegationReport(delegation) }],
            },
            {
                // The task has one identity, so a repeated report is the same message.
                id: delegation.taskId,
                metadata: {
                    [MARK]: {
                        kind: "report",
                        taskId: delegation.taskId,
                        nodeId: delegation.nodeId,
                        agentId: delegation.agentId,
                        state: delegation.state,
                    },
                    // Named as its sender so the row reads as a message from an agent with a
                    // line saying what it is, the way a collaborator's report does. The ID is
                    // that of an agent on the other node; no agent here has it.
                    ...(delegation.agentId === null
                        ? {}
                        : {
                              ...senderAgentIdMetadata(delegation.agentId),
                              ...senderAgentExplanationMetadata(
                                  delegation.state === "completed"
                                      ? "Finished: final answer"
                                      : delegation.state === "cancelled"
                                        ? "Cancelled"
                                        : "Stopped without answering",
                              ),
                          }),
                },
            },
        );
    }

    /** Resolve when the task ends, after `ms`, or when the caller's context ends. */
    async #wait(ctx: Context, taskId: string, ms: number): Promise<void> {
        if (ms <= 0 || ctx.lifetime?.aborted === true || this.#closed) return;
        const waiters = this.#waiters.get(taskId) ?? new Set<() => void>();
        this.#waiters.set(taskId, waiters);
        await new Promise<void>((resolve) => {
            const done = (): void => {
                clearTimeout(timer);
                waiters.delete(done);
                if (waiters.size === 0 && this.#waiters.get(taskId) === waiters)
                    this.#waiters.delete(taskId);
                ctx.lifetime?.removeEventListener("abort", done);
                resolve();
            };
            const timer = setTimeout(done, ms);
            timer.unref();
            waiters.add(done);
            ctx.lifetime?.addEventListener("abort", done, { once: true });
            // The task may have ended between the caller's read and this subscription.
            void this.#requireCtx()
                .inTx((tx) => readDelegation(tx, taskId))
                .then(
                    (stored) => {
                        if (stored === undefined || finished(stored.delegation)) done();
                    },
                    () => undefined,
                );
        });
    }

    /**
     * Decide, in one transaction, how the asking agent hears about the task now. A finished task
     * is given to this caller unless it was already delivered as a message; an unfinished one is
     * marked to arrive as a message when it ends. A caller whose context has ended can record no
     * result, so whatever is owed goes to the conversation instead.
     */
    async #deliver(
        ctx: Context,
        taskId: string,
        commit: MeshDelegationCommit | undefined,
        repeat = false,
    ): Promise<MeshDelegationOutcome> {
        const abandoned = ctx.lifetime?.aborted === true;
        return await (abandoned ? this.#requireCtx() : ctx).inTx(async (tx) => {
            const stored = await readDelegation(tx, taskId);
            if (stored === undefined) throw new Error(`Task ${taskId} is no longer known here.`);
            let outcome: MeshDelegationOutcome;
            if (!finished(stored.delegation)) {
                await saveDelegation(tx, { ...stored, detached: true });
                outcome = { delegation: stored.delegation, delivery: "pending" };
            } else if (stored.delivered && !repeat) {
                outcome = { delegation: stored.delegation, delivery: "message" };
            } else if (abandoned) {
                if (!stored.delivered) {
                    await this.#notify(tx, stored.delegation);
                    await saveDelegation(tx, { ...stored, detached: true, delivered: true });
                }
                outcome = { delegation: stored.delegation, delivery: "message" };
            } else {
                await saveDelegation(tx, { ...stored, delivered: true });
                outcome = { delegation: stored.delegation, delivery: "answered" };
            }
            if (!abandoned) await commit?.(tx, outcome);
            return outcome;
        });
    }

    /** A node asks this one to run a task: create its agent and hand it the prompt, once. */
    async #serveStart(
        ctx: Context,
        params: Static<typeof meshDelegateStartMethod.params>,
        nodeId: string,
    ): Promise<Static<typeof meshDelegateStartMethod.result>> {
        if (this.#closed)
            return {
                accepted: false,
                code: "unavailable",
                message: "That node's daemon is stopping.",
            };
        const agents = this.#requireAgents();
        const selection = this.#select(params);
        if (typeof selection === "string")
            return { accepted: false, code: "invalid_model", message: selection.slice(0, 1024) };
        return await ctx.inTx(async (tx) => {
            const existing = await readDelegatedTask(tx, nodeId, params.taskId);
            if (existing !== undefined)
                return {
                    accepted: true as const,
                    agentId: existing.agentId,
                    folder: existing.folder,
                };
            // A task of its own: one agent in one folder, listed with this node's other tasks.
            const { task } = await this.#tasks.createWithResult(tx, { name: params.title });
            const mode: MessageMode = {
                providerId: selection.providerId,
                modelId: selection.id,
                effort: selection.effort,
                serviceTier: null,
                permissionMode: params.permissionMode,
            };
            const mark = { nodeId, taskId: params.taskId, fromAgentId: params.fromAgentId };
            const explanation = senderAgentExplanationFromTitle(params.title);
            // The mode is recorded as the agent's last one, as a person's first message would
            // record it, so whoever joins the conversation composes on top of this choice.
            const version = (await agents.config(tx, task.agentId))?.metadata?.["version"];
            await agents.updateMetadata(tx, task.agentId, {
                [MARK]: mark,
                lastMode: mode,
                updatedAt: Date.now(),
                version: typeof version === "number" ? version + 1 : 1,
            });
            await agents.send(
                tx,
                task.agentId,
                {
                    role: "agent",
                    author: {
                        id: `${nodeId}/${params.fromAgentId}`,
                        description: `Agent ${params.fromAgentId} on node ${nodeId}`,
                    },
                    content: [
                        {
                            type: "text",
                            text: `Message from agent ${params.fromAgentId} on node ${nodeId}:\n\n${params.prompt}`,
                        },
                    ],
                },
                {
                    // The agent is new and its ID is never reused, so the opening is sent once.
                    id: task.agentId,
                    metadata: {
                        [MARK]: { kind: "task", ...mark },
                        mode,
                        // The sender is an agent of the asking node; the title says what the
                        // message is, as a created collaborator's opening task does.
                        ...senderAgentIdMetadata(params.fromAgentId),
                        ...(explanation === undefined
                            ? {}
                            : senderAgentExplanationMetadata(explanation)),
                    },
                    provider: selection.providerId,
                    model: selection.id,
                    effort: selection.effort,
                    serviceTier: null,
                    permissionMode: params.permissionMode,
                },
            );
            await saveDelegatedTask(tx, {
                nodeId,
                taskId: params.taskId,
                fromAgentId: params.fromAgentId,
                agentId: task.agentId,
                folder: task.path,
                state: "running",
                answer: null,
                error: null,
                reported: false,
                createdAt: Date.now(),
                finishedAt: null,
            });
            return { accepted: true as const, agentId: task.agentId, folder: task.path };
        });
    }

    /**
     * What a handed-over task runs on here: the model that was asked for, when this node offers
     * it to delegated work, or else this node's default. A refusal is the sentence to send back,
     * naming what this node does offer, since the asking node cannot know.
     */
    #select(choice: {
        readonly model?: string;
        readonly effort?: AgentModel["defaultEffort"];
        readonly provider?: string;
    }): (AgentModel & { readonly effort: AgentModel["defaultEffort"] }) | string {
        const offered = this.#collaboration.availableModels();
        const local = this.#mesh.nodeId ?? "that node";
        const listing = `Node ${local} offers: ${
            offered
                .slice(0, 40)
                .map(
                    (model) =>
                        `${model.id} (${model.providerId}; ${model.effortLevels.join(", ")})`,
                )
                .join("; ") || "no models"
        }.`;
        const candidates =
            choice.model === undefined
                ? [this.#config.models[0] ?? offered[0]].filter((model) => model !== undefined)
                : offered.filter(
                      (model) =>
                          model.id === choice.model &&
                          (choice.provider === undefined || model.providerId === choice.provider),
                  );
        const model = candidates[0];
        if (model === undefined)
            return choice.model === undefined
                ? `Node ${local} has no model to run a task on.`
                : `Node ${local} does not offer the model "${choice.model}"${choice.provider === undefined ? "" : ` from provider "${choice.provider}"`}. ${listing} Omit model to use its default.`;
        const effort = choice.effort ?? model.defaultEffort;
        if (!model.effortLevels.includes(effort))
            return `The model ${model.id} on node ${local} does not accept the effort "${effort}". ${listing}`;
        return { ...model, effort };
    }

    /** The asking node stops its task: this node's record ends, then its agent's run is aborted. */
    async #serveCancel(
        ctx: Context,
        taskId: string,
        nodeId: string,
    ): Promise<MeshDelegationRemoteTask> {
        const task = await ctx.inTx(async (tx) => {
            const current = await readDelegatedTask(tx, nodeId, taskId);
            if (current === undefined || current.state !== "running") return current;
            const cancelled: StoredDelegatedTask = {
                ...current,
                state: "cancelled",
                error: `Agent ${current.fromAgentId} on node ${nodeId} cancelled the task.`,
                // The asking node hears it in this very answer.
                reported: true,
                finishedAt: Date.now(),
            };
            await saveDelegatedTask(tx, cancelled);
            await this.#abort.abort(tx, current.agentId);
            return cancelled;
        });
        return remoteTask(task);
    }

    /** Keep the last thing a delegated run said; a tool call after it makes it progress. */
    async #remember(
        ctx: Context,
        scope: AgentModuleScope,
        event: AgentBasePersistedEvent,
    ): Promise<void> {
        if (markOf(scope.agent.metadata) === undefined) return;
        if (event.type === "toolcall_end") {
            await scope.runKV.delete(ctx, LAST_TEXT_KEY);
            return;
        }
        if (event.type !== "text_end") return;
        const text = event.block.text.trim();
        if (text === "") return;
        await scope.runKV.write(ctx, LAST_TEXT_KEY, text);
        // A run that speaks again after being stopped has an answer after all.
        await scope.runKV.delete(ctx, INTERRUPTED_KEY);
    }

    /** A turn stopped by hand leaves no answer: what was said before it was progress. */
    async #interrupted(ctx: Context, scope: AgentModuleScope, turn: AgentBaseTurn): Promise<void> {
        if (!turn.aborted || markOf(scope.agent.metadata) === undefined) return;
        await scope.runKV.write(ctx, INTERRUPTED_KEY, true);
        await scope.runKV.delete(ctx, LAST_TEXT_KEY);
    }

    /**
     * The agent of a handed-over task stopped. In the transaction that settles it, record how
     * the task ended and owe the asking node a report, so the two are durable together. Only
     * the first settlement ends the task; the conversation itself stays and may go on.
     */
    async #settled(
        ctx: Context,
        scope: AgentModuleScope,
        settlement: AgentBaseSettlement,
    ): Promise<void> {
        if (markOf(scope.agent.metadata) === undefined) return;
        const task = await readRunningDelegatedTask(ctx, scope.agent.id);
        if (task === undefined) return;
        const said = await scope.runKV.read(ctx, LAST_TEXT_KEY);
        const answer = typeof said === "string" ? said.trim() : "";
        const local = this.#mesh.nodeId ?? "that node";
        const reason = settlement.error?.trim();
        const ended: StoredDelegatedTask =
            answer !== ""
                ? { ...task, state: "completed", answer, finishedAt: Date.now() }
                : {
                      ...task,
                      state: "failed",
                      error: ((await scope.runKV.read(ctx, INTERRUPTED_KEY)) === true
                          ? `It was stopped on node ${local} before it answered. The conversation is still there and can be continued.`
                          : reason === undefined || reason === ""
                            ? "It stopped without answering."
                            : `It failed with, verbatim: ${reason}`
                      ).slice(0, 1024),
                      finishedAt: Date.now(),
                  };
        await saveDelegatedTask(ctx, ended);
        await this.#scheduleReport(ctx, ended);
    }

    async #scheduleReport(ctx: Context, task: StoredDelegatedTask): Promise<void> {
        await this.#durable.invoke(ctx, {
            function: REPORT,
            arguments: { nodeId: task.nodeId, taskId: task.taskId },
            operationId: `${REPORT}:${task.nodeId}:${task.taskId}`,
        });
    }

    /**
     * Tell the node that handed a task over how it ended, until it acknowledges. It gives up
     * only when that node is no longer configured here.
     */
    async #report(ctx: Context, nodeId: string, taskId: string): Promise<void> {
        let limit = MAX_DELEGATION_ANSWER_CHARS;
        let pause = 1000;
        // Only the run's own lifetime ends it early: returning for any other reason would count
        // as having reported.
        while (ctx.lifetime?.aborted !== true) {
            const task = await ctx.inTx((tx) => readDelegatedTask(tx, nodeId, taskId));
            if (task === undefined || task.reported || task.state === "running") return;
            const node = await this.#mesh.node(ctx, nodeId);
            if (node === undefined) return;
            if (node.online) {
                const answer = await this.#mesh.request(
                    ctx,
                    nodeId,
                    meshDelegateFinishedMethod,
                    {
                        taskId,
                        agentId: task.agentId,
                        state: task.state,
                        answer:
                            task.answer === null
                                ? null
                                : cutAnswer(task.answer, limit, this.#mesh.nodeId),
                        error: task.error,
                    },
                    { timeoutMs: REPORT_TIMEOUT_MS },
                );
                if (answer.ok) {
                    await ctx.inTx((tx) => saveDelegatedTask(tx, { ...task, reported: true }));
                    return;
                }
                // Text that escapes badly in JSON can outgrow one frame; send less of it.
                if (answer.error.code === "frame_too_large" && limit > 1000) {
                    limit = Math.floor(limit / 2);
                    continue;
                }
            }
            await this.#pause(ctx, pause);
            pause = Math.min(pause * 2, 30000);
        }
    }

    /** Wait `ms`, or less when the registry changes or the context ends. */
    async #pause(ctx: Context, ms: number): Promise<void> {
        await new Promise<void>((resolve) => {
            const done = (): void => {
                clearTimeout(timer);
                unsubscribe();
                ctx.lifetime?.removeEventListener("abort", done);
                resolve();
            };
            const timer = setTimeout(done, ms);
            timer.unref();
            const unsubscribe = this.#mesh.onUpdated(done);
            ctx.lifetime?.addEventListener("abort", done, { once: true });
        });
    }

    /** This node's bots and tasks, as another node's agents may address them. */
    async #localAgents(ctx: Context): Promise<MeshNodeAgent[]> {
        const bots = (await this.#bots.list(ctx))
            .filter((bot) => bot.status === "active")
            .map(
                (bot): MeshNodeAgent => ({
                    agentId: bot.agentId,
                    name: bot.name.slice(0, 256),
                    kind: "bot",
                    description: bot.isAdmin
                        ? `Bot @${bot.username}, an administrator of that installation.`
                        : `Bot @${bot.username}.`,
                }),
            );
        const tasks = [...(await this.#tasks.list(ctx))]
            .filter((task) => task.status === "active")
            .sort((left, right) => right.updatedAt - left.updatedAt)
            .map(
                (task): MeshNodeAgent => ({
                    agentId: task.agentId,
                    name: task.name.slice(0, 256),
                    kind: "task",
                    description: `Task working in ${task.path}.`.slice(0, 512),
                }),
            );
        return [...bots, ...tasks].slice(0, MAX_NODE_AGENTS);
    }
}

function finished(delegation: MeshDelegation): boolean {
    return (
        delegation.state === "completed" ||
        delegation.state === "failed" ||
        delegation.state === "cancelled"
    );
}

function markOf(metadata: AgentMetadata | undefined): Static<typeof markSchema> | undefined {
    const mark: unknown = metadata?.[MARK];
    return Value.Check(markSchema, mark) ? mark : undefined;
}

function remoteTask(task: StoredDelegatedTask | undefined): MeshDelegationRemoteTask {
    if (task === undefined) return { known: false };
    return {
        known: true,
        state: task.state,
        agentId: task.agentId,
        folder: task.folder,
        answer:
            task.answer === null
                ? null
                : cutAnswer(task.answer, MAX_DELEGATION_ANSWER_CHARS, undefined),
        error: task.error,
    };
}

/** An answer short enough to send, saying where the rest is when some was left out. */
function cutAnswer(answer: string, limit: number, nodeId: string | undefined): string {
    if (answer.length <= limit) return answer;
    return `${answer.slice(0, limit)}\n\n[The answer was cut after ${String(limit)} of ${String(answer.length)} characters. The whole answer is in the task's conversation on ${nodeId === undefined ? "its node" : `node ${nodeId}`}.]`;
}

function describeRemoteAgent(delegation: MeshDelegation): string {
    return `Agent ${delegation.agentId ?? "(not confirmed)"} on node ${delegation.nodeId}`;
}

/** How a task's outcome reads in the asking agent's conversation, as a collaborator's does. */
export function delegationReport(delegation: MeshDelegation): string {
    const who = `${describeRemoteAgent(delegation)}, working on "${delegation.title}"`;
    if (delegation.state === "completed")
        return `${who}, finished. Its answer follows, verbatim.\n\n${delegation.answer ?? ""}`;
    if (delegation.state === "cancelled")
        return `The task "${delegation.title}" on node ${delegation.nodeId} was cancelled.${delegation.error === null ? "" : ` ${delegation.error}`}`;
    return `${who}, stopped without answering. ${delegation.error ?? "No reason was recorded."}`;
}
