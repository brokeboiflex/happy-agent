import type { ChildProcess } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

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
import type { SessionSystemMessage } from "@slopus/happy-providers";
import { detach, withLifetime, type Context } from "@steve.kite/stdlib";
import { parse as parseToml, TomlError } from "smol-toml";

import type { AbortModule } from "../abort/index.js";
import type { ComputeModule } from "../compute/index.js";
import type { ConfigModule } from "../config/index.js";
import type { UserInputEvent, UserInputModule } from "../userInput/index.js";
import { readRegularFile } from "../utils/readRegularFile.js";
import {
    HOOK_EVENTS_WITH_MATCHERS,
    parseHookFile,
    parseHookTable,
    type HookCommandHandler,
    type HookEventName,
    type HookMatcherGroup,
    type ParsedHookFile,
    type ParsedHookTable,
} from "./HookConfiguration.js";
import { hookMatcherIsValid, hookMatcherMatches, hookToolMatchNames } from "./impl/hookMatcher.js";
import { interpretHookRun, type HookRunVerdict } from "./impl/interpretHookRun.js";
import { isTrustedProject } from "./impl/isTrustedProject.js";
import { killHookTree, runHookCommand } from "./impl/runHookCommand.js";
import { hookToolArguments, hookToolView, type HookToolView } from "./impl/hookToolView.js";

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
/** The largest hook file read, the bound of every Happy Agent configuration file. */
const MAX_HOOK_FILE_BYTES = 1_048_576;

interface PendingContext {
    readonly event: string;
    readonly text: string;
}

/** Where an agent works, as the hooks module needs it. */
interface HookFolder {
    readonly cwd: string;
    readonly onThisMachine: boolean;
}

/** One matcher group, remembered with the file it came from for diagnostics. */
interface SourcedGroup {
    readonly source: string;
    readonly group: HookMatcherGroup;
}

interface LoadedHooks {
    readonly groups: ReadonlyMap<HookEventName, readonly SourcedGroup[]>;
}

/** What every hook of one event concluded together. */
interface HookDispatch {
    /** Joined reasons when any hook blocked. */
    readonly blocked?: string;
    readonly contexts: readonly string[];
    /** `continue: false` from any hook: the run should stop. */
    readonly stop?: { readonly reason?: string };
    readonly updatedInput?: unknown;
}

const NOTHING: HookDispatch = { contexts: [] };

interface CachedFile<Parsed> {
    readonly stamp: string;
    readonly parsed: Parsed | undefined;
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

    readonly #config: ConfigModule;
    readonly #compute: ComputeModule;
    readonly #abort: AbortModule;
    #agents: AgentSystemRef | undefined;
    #ctx: Context | undefined;
    #closed = false;
    readonly #running = new Set<ChildProcess>();
    readonly #fileCache = new Map<string, CachedFile<unknown>>();
    readonly #reported = new Set<string>();
    readonly #parents = new Map<string, string | null>();
    /** The newest finished assistant text per agent, for Stop's `last_assistant_message`. */
    readonly #lastText = new Map<string, string>();
    /** Agents whose current run's last inference failed, so Stop yields to StopFailure. */
    readonly #failedRuns = new Set<string>();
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
    ) {
        this.#config = config;
        this.#compute = compute;
        this.#abort = abort;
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
        this.#closed = true;
        for (const child of this.#running) killHookTree(child);
        this.#running.clear();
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
            this.#background(ctx, "SessionEnd", ["other"], folder, {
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
            const result = await this.#dispatch(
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
            const result = await this.#dispatch(
                ctx,
                "PreToolUse",
                hookToolMatchNames(call.tool.name),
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
            const result = await this.#dispatch(
                ctx,
                event,
                hookToolMatchNames(outcome.tool.name),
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
            const result = await this.#dispatch(
                ctx,
                event,
                parent === null ? undefined : ["subagent"],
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

        afterAgentSettled: (
            ctx: Context,
            scope: AgentModuleScope,
            settlement: AgentBaseSettlement,
        ): void => {
            if (settlement.error !== undefined && !this.#interrupted.has(scope.agent.id)) {
                this.#background(ctx, "StopFailure", ["unknown"], this.#compute.folder(ctx), {
                    ...this.#common(scope),
                    error: "unknown",
                    error_details: settlement.error,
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
            this.#background(ctx, "PreCompact", ["auto"], this.#compute.folder(ctx), {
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
            this.#background(ctx, "PostCompact", ["auto"], folder, {
                ...this.#common(scope),
                turn_id: compaction.turnId,
                trigger: "auto",
            });
            if ((await this.#parentOf(ctx, scope.agent.id)) !== null) return;
            const result = await this.#dispatch(ctx, "SessionStart", ["compact"], folder, {
                ...this.#common(scope),
                source: "compact",
            });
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
        const result = await this.#dispatch(
            ctx,
            event,
            parent === null ? ["startup"] : ["subagent"],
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
            [type],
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
        matchValues: readonly string[] | undefined,
        folder: HookFolder | undefined,
        input: Record<string, unknown>,
    ): void {
        void this.#dispatch(ctx, event, matchValues, folder, input).catch((error: unknown) => {
            ctx.log.warn(`${event} hooks failed: ${errorMessage(error)}`);
        });
    }

    /** Runs every hook of one event that matches, and combines what they said. */
    async #dispatch(
        ctx: Context,
        event: HookEventName,
        matchValues: readonly string[] | undefined,
        folder: HookFolder | undefined,
        input: Record<string, unknown>,
    ): Promise<HookDispatch> {
        if (this.#closed) return NOTHING;
        const loaded = await this.#load(ctx, folder);
        const groups = loaded.groups.get(event);
        if (groups === undefined || groups.length === 0) return NOTHING;
        const usesMatcher = HOOK_EVENTS_WITH_MATCHERS.has(event);
        // The same handler defined twice runs once, as Claude Code does.
        const handlers = new Map<string, { source: string; handler: HookCommandHandler }>();
        for (const { source, group } of groups) {
            if (usesMatcher && !hookMatcherMatches(group.matcher, matchValues ?? [])) continue;
            for (const handler of group.handlers) {
                const key = JSON.stringify([
                    handler.command,
                    handler.commandWindows,
                    handler.args,
                    handler.async,
                ]);
                if (!handlers.has(key)) handlers.set(key, { source, handler });
            }
        }
        if (handlers.size === 0) return NOTHING;
        const cwd = folder?.cwd ?? homedir();
        const processCwd = folder !== undefined && folder.onThisMachine ? folder.cwd : homedir();
        const payload = JSON.stringify({
            transcript_path: null,
            cwd,
            hook_event_name: event,
            ...input,
        });
        const environment: NodeJS.ProcessEnv = {
            ...process.env,
            HAPPY_PROJECT_DIR: cwd,
            // Hooks written for Claude Code find the project the way they expect.
            CLAUDE_PROJECT_DIR: cwd,
            HAPPY_HOOK_EVENT: event,
        };
        const runOne = async (entry: {
            source: string;
            handler: HookCommandHandler;
        }): Promise<HookRunVerdict> => {
            const run = await runHookCommand(entry.handler, {
                cwd: processCwd,
                environment,
                input: payload,
                running: this.#running,
            });
            const verdict = interpretHookRun(event, entry.handler, run);
            const label = `${event} hook \`${entry.handler.command}\` from ${entry.source}`;
            if (verdict.status === "failed")
                ctx.log.warn(`${label} failed: ${verdict.reason ?? "unknown failure"}`);
            else if (verdict.status === "blocked")
                ctx.log.info(`${label} blocked: ${verdict.reason ?? ""}`);
            if (verdict.systemMessage !== undefined)
                ctx.log.info(`${label} says: ${verdict.systemMessage}`);
            return verdict;
        };
        const synchronous: Promise<HookRunVerdict>[] = [];
        for (const entry of handlers.values()) {
            if (entry.handler.async) {
                // Background hooks decide nothing; they only must not take the run down.
                void runOne(entry).catch(() => undefined);
                continue;
            }
            synchronous.push(runOne(entry));
        }
        const verdicts = await Promise.all(synchronous);
        const reasons = verdicts.flatMap((verdict) =>
            verdict.status === "blocked" && verdict.reason !== undefined ? [verdict.reason] : [],
        );
        const anyBlocked = verdicts.some((verdict) => verdict.status === "blocked");
        const stopping = verdicts.find((verdict) => verdict.stop !== undefined)?.stop;
        let updatedInput: unknown;
        if (!anyBlocked)
            for (const verdict of verdicts)
                if (verdict.updatedInput !== undefined) updatedInput = verdict.updatedInput;
        return {
            ...(anyBlocked
                ? {
                      blocked:
                          reasons.length > 0 ? reasons.join("\n\n") : `Blocked by a ${event} hook.`,
                  }
                : {}),
            contexts: verdicts.flatMap((verdict) =>
                verdict.context === undefined ? [] : [verdict.context],
            ),
            ...(stopping === undefined ? {} : { stop: stopping }),
            ...(updatedInput === undefined ? {} : { updatedInput }),
        };
    }

    /** Keeps hook context for the run's next inference. */
    async #remember(
        ctx: Context,
        scope: AgentModuleScope,
        event: HookEventName,
        result: HookDispatch,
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

    /** Every hook that applies to an agent working in this folder, from every source. */
    async #load(ctx: Context, folder: HookFolder | undefined): Promise<LoadedHooks> {
        const paths = this.#config.configuration.paths;
        const userFile = await this.#cachedFile<ParsedHookFile>(
            ctx,
            paths.hooksConfigPath,
            (text, label) => parseHookFile(JSON.parse(text) as unknown, label),
        );
        if (userFile?.disableAllHooks === true) return { groups: new Map() };
        const sources: { label: string; table: ParsedHookTable }[] = [];
        if (userFile !== undefined) sources.push({ label: paths.hooksConfigPath, table: userFile });
        const userToml = await this.#cachedFile<ParsedHookTable>(
            ctx,
            paths.globalConfigPath,
            tomlHooks,
        );
        if (userToml !== undefined)
            sources.push({ label: paths.globalConfigPath, table: userToml });
        if (
            folder !== undefined &&
            folder.onThisMachine &&
            (await isTrustedProject(folder.cwd, userFile?.trustedProjects ?? []))
        ) {
            const projectPath = join(folder.cwd, "happy.toml");
            const project = await this.#cachedFile<ParsedHookTable>(ctx, projectPath, tomlHooks);
            if (project !== undefined) sources.push({ label: projectPath, table: project });
        }
        const groups = new Map<HookEventName, SourcedGroup[]>();
        for (const { label, table } of sources) {
            for (const [event, eventGroups] of table.events) {
                const list = groups.get(event) ?? [];
                for (const group of eventGroups) list.push({ source: label, group });
                groups.set(event, list);
            }
        }
        return { groups };
    }

    /**
     * Reads and parses one file, again only when its size or modification time changed. A
     * missing file has no hooks; a broken one is reported once per version and contributes
     * nothing, so one bad edit never stops the hooks in the other files. So does anything but a
     * regular file, such as a FIFO, which is never waited on, and a file over the bound.
     */
    async #cachedFile<Parsed extends ParsedHookTable>(
        ctx: Context,
        path: string,
        parse: (text: string, label: string) => Parsed | undefined,
    ): Promise<Parsed | undefined> {
        let stamp: string;
        try {
            const info = await stat(path);
            stamp = `${String(info.mtimeMs)}:${String(info.size)}`;
        } catch {
            this.#fileCache.delete(path);
            return undefined;
        }
        const cached = this.#fileCache.get(path);
        if (cached?.stamp === stamp) return cached.parsed as Parsed | undefined;
        let parsed: Parsed | undefined;
        try {
            const text = await readHookFile(path);
            if (text === undefined) {
                this.#fileCache.delete(path);
                return undefined;
            }
            parsed = parse(text, path);
        } catch (error) {
            this.#reportOnce(
                ctx,
                `${path}@${stamp}`,
                `Hooks in ${path} were skipped: ${parseFailure(error)}`,
            );
            parsed = undefined;
        }
        if (parsed !== undefined) {
            for (const warning of parsed.warnings)
                this.#reportOnce(ctx, `${stamp}:${warning}`, warning);
            for (const [event, groups] of parsed.events)
                for (const group of groups)
                    if (!hookMatcherIsValid(group.matcher))
                        this.#reportOnce(
                            ctx,
                            `${stamp}:${event}:${String(group.matcher)}`,
                            `${path}: the ${event} matcher ${JSON.stringify(group.matcher)} is not a valid pattern and matches nothing.`,
                        );
        }
        this.#fileCache.set(path, { stamp, parsed });
        return parsed;
    }

    #reportOnce(ctx: Context, key: string, message: string): void {
        if (this.#reported.has(key)) return;
        this.#reported.add(key);
        ctx.log.warn(message);
    }
}

/**
 * The text of one hook file, or undefined when it is not there. Only a regular file within the
 * bound is read, and the open never waits, so a FIFO there cannot hold every event's hooks.
 */
async function readHookFile(path: string): Promise<string | undefined> {
    const read = await readRegularFile(path, MAX_HOOK_FILE_BYTES, "refuse");
    switch (read.state) {
        case "missing":
            return undefined;
        case "not_a_file":
            throw new Error("it is not a regular file.");
        case "too_large":
            throw new Error(`it is larger than the ${String(MAX_HOOK_FILE_BYTES)}-byte limit.`);
        case "read":
            try {
                return new TextDecoder("utf-8", { fatal: true }).decode(read.bytes);
            } catch {
                throw new Error("it is not valid UTF-8 text.");
            }
    }
}

/** The `[hooks]` table of a `happy.toml`, or nothing when it has none. */
function tomlHooks(text: string, label: string): ParsedHookTable | undefined {
    const table = parseToml(text);
    if (table.hooks === undefined) return undefined;
    return parseHookTable(table.hooks, `${label} [hooks]`);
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

/**
 * Why a hook file was not used, without repeating it: the TOML parser's message quotes the lines
 * around its mistake, and `happy.toml` holds provider keys, so a syntax mistake is told by where
 * it is. A JSON parser may quote the text too, so `hooks.json` is only said to be invalid.
 */
function parseFailure(error: unknown): string {
    if (error instanceof TomlError) {
        return `it is not valid TOML at line ${String(error.line)}, column ${String(error.column)}.`;
    }
    if (error instanceof SyntaxError) return "it is not valid JSON.";
    return errorMessage(error);
}
