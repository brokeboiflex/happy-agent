import {
    withAgentDatabase,
    type AgentBaseAcceptedMessage,
    type AgentBaseCompaction,
    type AgentBaseCompactionStart,
    type AgentBaseInference,
    type AgentBaseLoop,
    type AgentBasePersistedEvent,
    type AgentBaseSettlement,
    type AgentBaseSystemNotificationBoundary,
    type AgentBaseToolCall,
    type AgentBaseToolCallDecision,
    type AgentBaseToolOutcome,
    type AgentBaseTurn,
    type AgentModule,
    type AgentModuleAction,
    type AgentModuleAgentLifecycle,
    type AgentModuleHooks,
    type AgentModuleScope,
    type AgentModuleSystemScope,
    type AgentPermissionMode,
    type AgentSystemRef,
} from "@slopus/happy-agent-base";
import type { MessageFailure } from "@slopus/happy-agent-client";
import { hookFailureFields, type HookSubject } from "@slopus/happy-agent-hooks";
import type { SessionSystemMessage } from "@slopus/happy-providers";
import { detach, withLifetime, type Context } from "@steve.kite/stdlib";

import type { AbortModule } from "../abort/index.js";
import type { ComputeModule } from "../compute/index.js";
import type { ConfigModule } from "../config/index.js";
import type { HistoryModule } from "../history/index.js";
import type { UserInputEvent, UserInputModule } from "../userInput/index.js";
import type { HookEventName } from "./HookConfiguration.js";
import { HookCommands, type AgentHookCommand } from "./impl/HookCommands.js";
import { HookDispatcher, type HookOutcome } from "./impl/HookDispatcher.js";
import { HookFiles } from "./impl/HookFiles.js";
import { hookToolMatchNames } from "./impl/hookToolMatchNames.js";
import type { HookFolder } from "./impl/hookPorts.js";
import { hookToolArguments, hookToolView, type HookToolView } from "./impl/hookToolView.js";
import { stopFailureError } from "./impl/stopFailureError.js";

/** Context hooks returned, waiting for the next inference of the run that produced it. */
const PENDING_CONTEXT_KEY = "pendingContext";
/** How many times in a row, with no tool call between, a Stop hook has kept this run going. */
const STOP_CONTINUATIONS_KEY = "stopContinuations";
/** A Stop hook has kept this run going at least once: `stop_hook_active` for the rest of it. */
const STOP_HOOK_ACTIVE_KEY = "stopHookActive";
/** Claude Code ends the turn anyway after this many consecutive Stop-hook continuations. */
const MAX_STOP_CONTINUATIONS = 8;
/** A new agent whose first loop has not run yet, in the shared store, by agent ID. */
const FRESH_AGENT_PREFIX = "fresh:";
interface PendingContext {
    readonly event: string;
    readonly text: string;
}

/**
 * Runs the person's hook commands at points of the agent loop, in the configuration shape and
 * with the input and output contract Claude Code and Codex share, so a hook written for either
 * works here: a guard on `PreToolUse` that blocks with exit code 2, a formatter on `PostToolUse`,
 * a `Stop` hook that keeps the agent working, a status light on `Notification` and `Stop`.
 *
 * Hooks come from the user's `hooks.json` and `[hooks]` in the user's `happy.toml`, which
 * only the person (or a reviewed write) changes, and from `[hooks]` in a project's root
 * `happy.toml` once the user's `hooks.json` lists that project under `trustedProjects`: a
 * repository cannot make this machine run its commands by being opened. Files are reread when
 * they change, so an edit applies to the next event without a reload.
 *
 * Commands run on this machine with the person's own permissions, outside the agent sandbox,
 * as both vendors run them. They apply to Happy Agent's own loop on every provider; a Claude
 * Code or Codex CLI harness runs its own configured hooks itself.
 */
export class HooksModule implements AgentModule {
    readonly name = "hooks";

    readonly #dispatcher: HookDispatcher<AgentHookCommand>;
    readonly #compute: ComputeModule;
    readonly #abort: AbortModule;
    readonly #history: HistoryModule;
    #agents: AgentSystemRef | undefined;
    #ctx: Context | undefined;
    readonly #parents = new Map<string, string | null>();
    /** The newest finished assistant text per agent, for Stop's `last_assistant_message`. */
    readonly #lastText = new Map<string, string>();
    /** Agents whose current run's last inference failed, so Stop yields to StopFailure. */
    readonly #failedRuns = new Set<string>();
    /** Why a run failed, from the transaction that settled it until StopFailure reports it. */
    readonly #settlingFailures = new Map<string, MessageFailure>();
    /** Agents whose current run was interrupted, so Stop does not claim it finished. */
    readonly #interrupted = new Set<string>();
    /** Calls a PreToolUse hook refused, which therefore fire no PostToolUse. */
    readonly #refusedCalls = new Set<string>();
    /** Agents a hook itself stopped, whose abort is not the person's interrupt. */
    readonly #hookStopped = new Set<string>();

    constructor(
        config: ConfigModule,
        compute: ComputeModule,
        userInput: UserInputModule,
        abort: AbortModule,
        history: HistoryModule,
    ) {
        this.#dispatcher = new HookDispatcher(new HookFiles(config), new HookCommands());
        this.#compute = compute;
        this.#abort = abort;
        this.#history = history;
        userInput.onEvent(async (ctx, event) => {
            await this.#userInputEvent(ctx, event);
        });
    }

    readonly beforeStart = (ctx: Context, agents: AgentSystemRef): AgentModuleHooks => {
        this.#agents = agents;
        const root = withAgentDatabase(detach(ctx).named("hooks"), ctx.db);
        this.#ctx = ctx.lifetime === undefined ? root : withLifetime(root, ctx.lifetime);
        return this.#hooks;
    };

    /** Ends every hook command still running, so shutdown leaves none behind. */
    async close(): Promise<void> {
        this.#dispatcher.close();
    }

    readonly #hooks: AgentModuleHooks = {
        agentCreatedTransact: async (
            ctx: Context,
            scope: AgentModuleSystemScope,
            agent: AgentModuleAgentLifecycle,
        ): Promise<void> => {
            await scope.sharedKV.write(ctx, `${FRESH_AGENT_PREFIX}${agent.id}`, true);
        },

        agentErasedTransact: async (
            ctx: Context,
            scope: AgentModuleSystemScope,
            agent: AgentModuleAgentLifecycle,
        ): Promise<void> => {
            await scope.sharedKV.delete(ctx, `${FRESH_AGENT_PREFIX}${agent.id}`);
        },

        agentArchived: async (
            ctx: Context,
            scope: AgentModuleSystemScope,
            agent: AgentModuleAgentLifecycle,
        ): Promise<void> => {
            const config = await scope.agents.config(ctx, agent.id).catch(() => undefined);
            const folder = config === undefined ? undefined : this.#compute.folderOf(config);
            this.#background(ctx, "SessionEnd", { aliases: ["other"] }, folder, {
                session_id: agent.id,
                reason: "other",
            });
            this.#forget(agent.id);
            this.#parents.delete(agent.id);
        },

        onEventTransact: (
            _ctx: Context,
            scope: AgentModuleScope,
            event: AgentBasePersistedEvent,
        ): void => {
            if (event.type === "text_end" && event.block.text.trim() !== "")
                this.#lastText.set(scope.agent.id, event.block.text);
        },

        beforeAgentLoop: (_ctx: Context, scope: AgentModuleScope): void => {
            this.#forget(scope.agent.id);
        },

        messageAccepted: async (
            ctx: Context,
            scope: AgentModuleScope,
            accepted: AgentBaseAcceptedMessage,
        ): Promise<void> => {
            if (accepted.message.role === "system") return;
            // A new conversation starts with its first message, which is also what selects the
            // model `SessionStart` reports.
            await this.#sessionStart(ctx, scope);
            const prompt = accepted.message.content
                .flatMap((block) => (block.type === "text" ? [block.text] : []))
                .join("\n");
            const result = await this.#dispatcher.dispatch(
                ctx,
                "UserPromptSubmit",
                undefined,
                this.#compute.folder(ctx),
                { ...this.#common(scope), prompt },
            );
            await this.#remember(ctx, scope, "UserPromptSubmit", result);
            if (result.blocked !== undefined || result.stop !== undefined) {
                ctx.log.warn(
                    `A UserPromptSubmit hook stopped the run: ${result.blocked ?? result.stop?.reason ?? "continue is false"}`,
                );
                await this.#stopRun(scope.agent.id);
            }
        },

        beforeToolCall: async (
            ctx: Context,
            scope: AgentModuleScope,
            call: AgentBaseToolCall,
        ): Promise<AgentBaseToolCallDecision | undefined> => {
            const view = hookToolView(call.tool.name, call.arguments);
            const result = await this.#dispatcher.dispatch(
                ctx,
                "PreToolUse",
                { aliases: hookToolMatchNames(call.tool.name) },
                this.#compute.folder(ctx),
                {
                    ...this.#common(scope),
                    ...toolFields(view),
                    tool_use_id: call.callId,
                },
            );
            await this.#remember(ctx, scope, "PreToolUse", result);
            if (result.stop !== undefined) await this.#stopRun(scope.agent.id);
            const refusal = result.blocked ?? result.stop?.reason;
            if (refusal !== undefined || result.stop !== undefined) {
                // The vendors fire no PostToolUse for a call a PreToolUse hook refused.
                this.#refusedCalls.add(call.callId);
                return {
                    type: "answer",
                    content: [
                        {
                            type: "text",
                            text: `Tool call blocked by PreToolUse hook: ${refusal ?? "the hook stopped the run"}. Tool: ${call.tool.name}`,
                        },
                    ],
                    isError: true,
                };
            }
            if (result.updatedInput !== undefined)
                return {
                    type: "run",
                    arguments: hookToolArguments(
                        call.tool.name,
                        call.arguments,
                        result.updatedInput,
                    ),
                };
            return undefined;
        },

        afterToolCall: async (
            ctx: Context,
            scope: AgentModuleScope,
            outcome: AgentBaseToolOutcome,
        ): Promise<void> => {
            // A tool call ends a streak of Stop-hook continuations, as in Claude Code.
            await scope.runKV.delete(ctx, STOP_CONTINUATIONS_KEY);
            if (this.#refusedCalls.delete(outcome.callId)) return;
            const text = outcome.content
                .flatMap((block) => (block.type === "text" ? [block.text] : []))
                .join("\n");
            const event: HookEventName = outcome.isError ? "PostToolUseFailure" : "PostToolUse";
            const result = await this.#dispatcher.dispatch(
                ctx,
                event,
                { aliases: hookToolMatchNames(outcome.tool.name) },
                this.#compute.folder(ctx),
                {
                    ...this.#common(scope),
                    ...toolFields(hookToolView(outcome.tool.name, outcome.arguments)),
                    tool_use_id: outcome.callId,
                    ...(outcome.isError
                        ? { error: text }
                        : { tool_response: outcome.result ?? text }),
                },
            );
            // PostToolUse cannot undo the call; a block is feedback the model reads next.
            await this.#remember(
                ctx,
                scope,
                event,
                result.blocked === undefined
                    ? result
                    : { ...result, contexts: [...result.contexts, result.blocked] },
            );
            if (result.stop !== undefined) await this.#stopRun(scope.agent.id);
        },

        afterInference: (
            _ctx: Context,
            scope: AgentModuleScope,
            inference: AgentBaseInference,
        ): void => {
            if (inference.state === "error") this.#failedRuns.add(scope.agent.id);
            else this.#failedRuns.delete(scope.agent.id);
        },

        afterTurn: async (
            ctx: Context,
            scope: AgentModuleScope,
            turn: AgentBaseTurn,
        ): Promise<readonly AgentModuleAction[] | undefined> => {
            if (!turn.aborted) return undefined;
            this.#interrupted.add(scope.agent.id);
            if (this.#hookStopped.has(scope.agent.id)) return undefined;
            this.#background(ctx, "Interrupt", undefined, this.#compute.folder(ctx), {
                ...this.#common(scope),
                turn_id: turn.turnId,
                // Claude Code's Interrupt fields; the person's stop is the only interrupt here.
                source: "user",
                reason: "stop",
            });
            return undefined;
        },

        afterAgentLoop: async (
            ctx: Context,
            scope: AgentModuleScope,
            loop: AgentBaseLoop,
        ): Promise<readonly AgentModuleAction[] | undefined> => {
            const agentId = scope.agent.id;
            if (this.#interrupted.has(agentId) || this.#failedRuns.has(agentId)) return undefined;
            const parent = await this.#parentOf(ctx, agentId);
            const event: HookEventName = parent === null ? "Stop" : "SubagentStop";
            const continuations = await scope.runKV.read(ctx, STOP_CONTINUATIONS_KEY);
            const count = typeof continuations === "number" ? continuations : 0;
            const active = (await scope.runKV.read(ctx, STOP_HOOK_ACTIVE_KEY)) === true;
            const result = await this.#dispatcher.dispatch(
                ctx,
                event,
                parent === null ? undefined : { aliases: ["subagent"] },
                this.#compute.folder(ctx),
                {
                    ...this.#common(scope),
                    turn_id: loop.loopId,
                    stop_hook_active: active,
                    last_assistant_message: this.#lastText.get(agentId) ?? null,
                    ...(parent === null
                        ? {}
                        : {
                              agent_id: agentId,
                              agent_type: "subagent",
                              parent_session_id: parent,
                          }),
                },
            );
            if (result.stop !== undefined || result.blocked === undefined) return undefined;
            if (count >= MAX_STOP_CONTINUATIONS) {
                ctx.log.warn(
                    `A ${event} hook asked to continue ${String(count)} times in a row; the run stops here.`,
                );
                return undefined;
            }
            await scope.runKV.write(ctx, STOP_CONTINUATIONS_KEY, count + 1);
            await scope.runKV.write(ctx, STOP_HOOK_ACTIVE_KEY, true);
            return [
                {
                    type: "inject",
                    message: systemNotice(
                        `A ${event} hook kept you working instead of stopping. Its feedback:\n${result.blocked}`,
                    ),
                },
            ];
        },

        afterAgentSettledTransact: async (
            ctx: Context,
            scope: AgentModuleScope,
            settlement: AgentBaseSettlement,
        ): Promise<void> => {
            if (settlement.error === undefined) return;
            let failure: MessageFailure | undefined;
            try {
                failure = await this.#history.settlingFailure(ctx, scope.agent.id);
            } catch (error) {
                // A hook only observes: without its reason the run must still settle.
                ctx.log.warn(
                    `StopFailure could not read why the run failed: ${errorMessage(error)}`,
                );
            }
            if (failure !== undefined) this.#settlingFailures.set(scope.agent.id, failure);
        },

        afterAgentSettled: (
            ctx: Context,
            scope: AgentModuleScope,
            settlement: AgentBaseSettlement,
        ): void => {
            if (settlement.error !== undefined && !this.#interrupted.has(scope.agent.id)) {
                const failure = this.#settlingFailures.get(scope.agent.id);
                const error = stopFailureError(failure);
                // A hook copied from Claude Code matches its name, and one written for Happy
                // Agent the more precise kind.
                const facets = failure === undefined ? [error] : [error, failure.kind];
                this.#background(ctx, "StopFailure", { facets }, this.#compute.folder(ctx), {
                    ...this.#common(scope),
                    error,
                    error_details: settlement.error,
                    ...(failure === undefined ? {} : hookFailureFields(failure)),
                    last_assistant_message: this.#lastText.get(scope.agent.id) ?? null,
                });
            }
            this.#forget(scope.agent.id);
        },

        beforeCompaction: (
            ctx: Context,
            scope: AgentModuleScope,
            compaction: AgentBaseCompactionStart,
        ): void => {
            this.#background(ctx, "PreCompact", { aliases: ["auto"] }, this.#compute.folder(ctx), {
                ...this.#common(scope),
                turn_id: compaction.turnId,
                trigger: "auto",
                custom_instructions: null,
            });
        },

        afterCompaction: async (
            ctx: Context,
            scope: AgentModuleScope,
            compaction: AgentBaseCompaction,
        ): Promise<void> => {
            if (compaction.result.status !== "completed") return;
            const folder = this.#compute.folder(ctx);
            this.#background(ctx, "PostCompact", { aliases: ["auto"] }, folder, {
                ...this.#common(scope),
                turn_id: compaction.turnId,
                trigger: "auto",
            });
            if ((await this.#parentOf(ctx, scope.agent.id)) !== null) return;
            const result = await this.#dispatcher.dispatch(
                ctx,
                "SessionStart",
                { aliases: ["compact"] },
                folder,
                {
                    ...this.#common(scope),
                    source: "compact",
                },
            );
            await this.#remember(ctx, scope, "SessionStart", result);
        },

        systemNotificationsTransact: async (
            ctx: Context,
            scope: AgentModuleScope,
            boundary: AgentBaseSystemNotificationBoundary,
        ): Promise<readonly SessionSystemMessage[] | void> => {
            if (boundary.type !== "inference") return;
            const pending = await scope.runKV.read(ctx, PENDING_CONTEXT_KEY);
            if (!Array.isArray(pending) || pending.length === 0) return;
            await scope.runKV.delete(ctx, PENDING_CONTEXT_KEY);
            return (pending as PendingContext[]).map((entry) =>
                systemNotice(`${entry.event} hook additional context:\n${entry.text}`),
            );
        },
    };

    /** `SessionStart`, or `SubagentStart` for a delegated agent, once per new conversation. */
    async #sessionStart(ctx: Context, scope: AgentModuleScope): Promise<void> {
        const freshKey = `${FRESH_AGENT_PREFIX}${scope.agent.id}`;
        if ((await scope.sharedKV.read(ctx, freshKey)) !== true) return;
        await scope.sharedKV.delete(ctx, freshKey);
        const parent = await this.#parentOf(ctx, scope.agent.id);
        const event: HookEventName = parent === null ? "SessionStart" : "SubagentStart";
        const result = await this.#dispatcher.dispatch(
            ctx,
            event,
            { aliases: [parent === null ? "startup" : "subagent"] },
            this.#compute.folder(ctx),
            {
                ...this.#common(scope),
                ...(parent === null
                    ? { source: "startup" }
                    : {
                          agent_id: scope.agent.id,
                          agent_type: "subagent",
                          parent_session_id: parent,
                      }),
            },
        );
        await this.#remember(ctx, scope, event, result);
    }

    /** A question or permission request now waits for the person: `Notification`. */
    async #userInputEvent(ctx: Context, event: UserInputEvent): Promise<void> {
        if (event.type !== "user_input_requested") return;
        const request = event.request;
        const agents = this.#agents;
        const config =
            agents === undefined
                ? undefined
                : await agents.config(ctx, request.askingAgentId).catch(() => undefined);
        const permission = request.permissionRequest;
        const type =
            permission === undefined
                ? "agent_needs_input"
                : permission.source === "mcp_elicitation"
                  ? "elicitation_dialog"
                  : "permission_prompt";
        this.#background(
            ctx,
            "Notification",
            { aliases: [type] },
            config === undefined ? undefined : this.#compute.folderOf(config),
            {
                session_id: request.askingAgentId,
                notification_type: type,
                message: request.question,
                title:
                    permission === undefined
                        ? (request.header ?? "Question")
                        : `${permission.serverTitle} asks for permission`,
            },
        );
    }

    /** Runs an event whose hooks only observe, without making anything wait for them. */
    #background(
        ctx: Context,
        event: HookEventName,
        subject: HookSubject | undefined,
        folder: HookFolder | undefined,
        input: Record<string, unknown>,
    ): void {
        void this.#dispatcher
            .dispatch(ctx, event, subject, folder, input)
            .catch((error: unknown) => {
                ctx.log.warn(`${event} hooks failed: ${errorMessage(error)}`);
            });
    }

    /** Keeps hook context for the run's next inference. */
    async #remember(
        ctx: Context,
        scope: AgentModuleScope,
        event: HookEventName,
        result: HookOutcome,
    ): Promise<void> {
        if (result.contexts.length === 0) return;
        const existing = await scope.runKV.read(ctx, PENDING_CONTEXT_KEY);
        const pending: PendingContext[] = Array.isArray(existing)
            ? [...(existing as PendingContext[])]
            : [];
        for (const text of result.contexts) pending.push({ event, text });
        await scope.runKV.write(ctx, PENDING_CONTEXT_KEY, pending);
    }

    /**
     * Ends the agent's run the way the person's stop button does, before the hook that asked
     * returns, so the loop finds the run cancelled at its next step instead of asking the model.
     */
    async #stopRun(agentId: string): Promise<void> {
        const ctx = this.#ctx;
        if (ctx === undefined) return;
        this.#hookStopped.add(agentId);
        try {
            await this.#abort.abort(ctx, agentId);
        } catch (error) {
            ctx.log.warn(`A hook could not stop agent ${agentId}: ${errorMessage(error)}`);
        }
    }

    /** Forgets what one run taught the module about its agent. */
    #forget(agentId: string): void {
        this.#lastText.delete(agentId);
        this.#failedRuns.delete(agentId);
        this.#settlingFailures.delete(agentId);
        this.#interrupted.delete(agentId);
        this.#hookStopped.delete(agentId);
    }

    async #parentOf(ctx: Context, agentId: string): Promise<string | null> {
        const known = this.#parents.get(agentId);
        if (known !== undefined) return known;
        const parent = (await this.#agents?.parentOf(ctx, agentId)) ?? null;
        this.#parents.set(agentId, parent);
        return parent;
    }

    #common(scope: AgentModuleScope): Record<string, unknown> {
        return {
            session_id: scope.agent.id,
            permission_mode: claudePermissionMode(scope.agent.permissionMode),
            happy_permission_mode: scope.agent.permissionMode,
            model: scope.agent.model ?? null,
        };
    }
}

/**
 * Claude Code's name for the nearest permission mode, so a hook written for it can branch on
 * `permission_mode`; `happy_permission_mode` carries Happy Agent's own value.
 */
function claudePermissionMode(mode: AgentPermissionMode): string {
    switch (mode) {
        case "full_access":
            return "bypassPermissions";
        case "auto":
            return "auto";
        case "read_only":
            return "plan";
        default:
            return "default";
    }
}

/** A tool call's fields in hook input, under the names Claude Code and Codex use. */
function toolFields(view: HookToolView): Record<string, unknown> {
    return {
        tool_name: view.toolName,
        tool_input: view.toolInput,
        ...(view.nativeName === undefined ? {} : { happy_tool_name: view.nativeName }),
    };
}

function systemNotice(text: string): SessionSystemMessage {
    return { role: "system", content: [{ type: "text", text }] };
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
