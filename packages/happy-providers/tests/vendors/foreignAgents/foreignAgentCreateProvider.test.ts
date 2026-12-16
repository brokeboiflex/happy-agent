import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type {
    Options as ClaudeSdkOptions,
    PermissionResult,
    Query,
    SDKMessage,
    SDKResultMessage,
    SDKUserMessage,
    SlashCommand,
} from "@anthropic-ai/claude-agent-sdk";
import { createRootContext } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it, vi } from "vitest";

const sdkMockState = vi.hoisted(() => ({
    queryOverride: undefined as
        | ((params: {
              prompt: string | AsyncIterable<SDKUserMessage>;
              options?: ClaudeSdkOptions;
          }) => Query)
        | undefined,
}));

vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@anthropic-ai/claude-agent-sdk")>();
    return {
        ...actual,
        query: (params: {
            prompt: string | AsyncIterable<SDKUserMessage>;
            options?: ClaudeSdkOptions;
        }) => {
            if (sdkMockState.queryOverride !== undefined) {
                return sdkMockState.queryOverride(params);
            }
            return actual.query(params);
        },
    };
});

import {
    AcpProvider,
    AcpSession,
    ClaudeAgentProvider,
    ClaudeAgentSession,
    CodexAppServerProvider,
    CodexAppServerSession,
    FOREIGN_AGENTS,
    defaultClaudeAgentSdkRuntime,
    deriveHarnessCapabilities,
    foreignAgent,
    resolveClaudeCodeExecutablePath,
    type AcpPermissionQuestion,
    type ClaudeAgentPermissionMode,
    type ClaudeAgentProviderOptions,
    type ClaudeAgentSdkRuntime,
    type ClaudeAgentSessionOptions,
    type ClaudeTurnEnvironment,
    type CodexAppServerProviderOptions,
    type CodexAppServerSessionOptions,
    type CodexPermissionMode,
    type CodexTurnEnvironment,
    type ForeignAgentProviderOptions,
    type ForeignAgentTurnEnvironment,
    type HarnessCallbacks,
    type HarnessPermissionQuestion,
    type HarnessPlanUpdate,
    type HarnessSlashCommand,
    type HarnessTurnDiffUpdate,
    type HarnessUserInputRequest,
} from "@/index.js";
import type { BaseSession } from "@/core/BaseSession.js";
import type { ProviderUsage } from "@/core/ProviderUsage.js";
import type { SessionEvent } from "@/core/SessionEvent.js";
import { AsyncInputQueue } from "@/vendors/claudeAgent/impl/AsyncInputQueue.js";
import { codexAppServerLaunch } from "@/vendors/codexAppServer/resolveCodexExecutable.js";
import {
    adaptForeignAgentTurnEnvironment,
    resolveForeignAgentCallbacks,
} from "@/vendors/foreignAgents/ForeignAgent.js";
import { acpGenericAgent } from "@/vendors/foreignAgents/acpGenericAgent.js";
import { antigravityAgent } from "@/vendors/foreignAgents/antigravityAgent.js";
import { claudeCodeAgent } from "@/vendors/foreignAgents/claudeCodeAgent.js";
import { codexCliAgent } from "@/vendors/foreignAgents/codexCliAgent.js";
import { opencodeAgent } from "@/vendors/foreignAgents/opencodeAgent.js";

const CODEX_FIXTURE = fileURLToPath(
    new URL("../codexAppServer/fixtures/scriptedNativeAppServer.mjs", import.meta.url),
);
const ACP_FIXTURE = fileURLToPath(
    new URL("../../protocol/acp/fixtures/scriptedAcpAgent.mjs", import.meta.url),
);

const tempDirs: string[] = [];
const sessionsToDestroy: BaseSession[] = [];

afterEach(async () => {
    sdkMockState.queryOverride = undefined;
    while (sessionsToDestroy.length > 0) {
        await sessionsToDestroy.pop()!.destroy();
    }
    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
});

function createTempDir(prefix = "foreign-agent-provider-"): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

function makeCtx() {
    return createRootContext().named("foreign-agent-create-provider-test");
}

function createScriptedClaudeQuery(
    params: {
        prompt: string | AsyncIterable<SDKUserMessage>;
        options?: ClaudeSdkOptions;
    },
    onTurn?: (
        options: ClaudeSdkOptions,
        emit: (message: SDKMessage) => void,
    ) => Promise<void> | void,
): Query {
    const options = params.options ?? {};
    const sessionId = options.resume ?? options.sessionId ?? randomUUID();
    const outQueue = new AsyncInputQueue<SDKMessage>();
    let closed = false;

    const emit = (message: SDKMessage): void => {
        if (!closed) outQueue.push(message);
    };

    const resultMessage = (): SDKResultMessage =>
        ({
            type: "result",
            subtype: "success",
            duration_ms: 5,
            duration_api_ms: 5,
            is_error: false,
            num_turns: 1,
            result: "ok",
            stop_reason: "end_turn",
            total_cost_usd: 0,
            usage: {
                input_tokens: 10,
                output_tokens: 4,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 0,
            },
            modelUsage: {},
            permission_denials: [],
            uuid: randomUUID(),
            session_id: sessionId,
        }) as unknown as SDKResultMessage;

    if (typeof params.prompt !== "string") {
        void (async () => {
            for await (const _input of params.prompt) {
                emit({
                    type: "system",
                    subtype: "init",
                    session_id: sessionId,
                    uuid: randomUUID(),
                    tools: [],
                    mcp_servers: [],
                    model: "claude-sonnet-4-6",
                    permissionMode: "default",
                    cwd: options.cwd ?? process.cwd(),
                    apiKeySource: "user",
                    claude_code_version: "2.1.0",
                    slash_commands: [],
                    output_style: "default",
                    skills: [],
                    plugins: [],
                } as unknown as SDKMessage);
                if (onTurn !== undefined) {
                    await onTurn(options, emit);
                }
                emit({
                    type: "stream_event",
                    event: {
                        type: "content_block_delta",
                        index: 0,
                        delta: { type: "text_delta", text: "done" },
                    },
                    parent_tool_use_id: null,
                    uuid: randomUUID(),
                    session_id: sessionId,
                } as unknown as SDKMessage);
                emit(resultMessage());
            }
            outQueue.close();
        })();
    }

    const iterator = outQueue[Symbol.asyncIterator]();
    const fakeQuery = {
        [Symbol.asyncIterator]() {
            return {
                next: () => iterator.next(),
                return: async () => {
                    closed = true;
                    outQueue.close();
                    return { value: undefined, done: true as const };
                },
            };
        },
        next: () => iterator.next(),
        return: async () => {
            closed = true;
            outQueue.close();
            return { value: undefined, done: true as const };
        },
        throw: async (error?: unknown) => {
            closed = true;
            outQueue.close();
            throw error;
        },
        interrupt: async () => undefined,
        setPermissionMode: async () => undefined,
        setModel: async () => undefined,
        applyFlagSettings: async () => undefined,
        supportedCommands: async (): Promise<SlashCommand[]> => [],
        rewindFiles: async () => ({ canRewind: true }),
        close: () => {
            closed = true;
            outQueue.close();
        },
    };
    return fakeQuery as unknown as Query;
}

async function runTextTurn(
    session: BaseSession,
    text: string,
    model?: string,
): Promise<{ events: SessionEvent[]; text: string }> {
    const events: SessionEvent[] = [];
    let output = "";
    for await (const event of session.run(makeCtx(), {
        context: {
            instructions: "Be concise.",
            messages: [{ role: "user", content: [{ type: "text", text }] }],
        },
        ...(model === undefined ? {} : { model }),
    })) {
        events.push(event);
        if (event.type === "text_delta") output += event.delta;
    }
    return { events, text: output };
}

describe("ForeignAgent.createProvider and public exports", () => {
    it("exports first-class providers, sessions, and option types from the package root", () => {
        expect(ClaudeAgentProvider).toBeDefined();
        expect(ClaudeAgentSession).toBeDefined();
        expect(defaultClaudeAgentSdkRuntime).toBeDefined();
        expect(CodexAppServerProvider).toBeDefined();
        expect(CodexAppServerSession).toBeDefined();
        expect(AcpProvider).toBeDefined();
        expect(AcpSession).toBeDefined();

        // Compile-time type checks for all newly exported public types.
        const modeClaude: ClaudeAgentPermissionMode = "workspace_write";
        const modeCodex: CodexPermissionMode = "auto";
        const claudeTurn: ClaudeTurnEnvironment = { cwd: "/tmp", permissionMode: modeClaude };
        const codexTurn: CodexTurnEnvironment = { cwd: "/tmp", permissionMode: modeCodex };
        const foreignTurn: ForeignAgentTurnEnvironment = {
            cwd: "/tmp",
            permissionMode: "workspace_write",
        };
        const sdkRuntime: ClaudeAgentSdkRuntime = defaultClaudeAgentSdkRuntime;
        const claudeProviderOpts: ClaudeAgentProviderOptions = {
            stateDirectory: "/tmp/state",
            environment: () => claudeTurn,
            sdk: sdkRuntime,
        };
        const claudeSessionOpts: ClaudeAgentSessionOptions = {
            instructions: "Hi",
            tools: [],
            env: {},
            stateDirectory: "/tmp/state",
            environment: () => claudeTurn,
            sdk: sdkRuntime,
        };
        const codexProviderOpts: CodexAppServerProviderOptions = {
            launch: { command: "codex", args: ["app-server"] },
            stateDirectory: "/tmp/state",
            environment: () => codexTurn,
        };
        const codexSessionOpts: CodexAppServerSessionOptions = {
            ...codexProviderOpts,
            instructions: "Hi",
            tools: [],
        };
        const foreignProviderOpts: ForeignAgentProviderOptions = {
            start: { env: {} },
            stateDirectory: "/tmp/state",
            environment: () => foreignTurn,
        };

        expect(claudeProviderOpts.stateDirectory).toBe("/tmp/state");
        expect(claudeSessionOpts.instructions).toBe("Hi");
        expect(codexSessionOpts.instructions).toBe("Hi");
        expect(foreignProviderOpts.stateDirectory).toBe("/tmp/state");
    });

    it("wires claudeCodeAgent.createProvider to ClaudeAgentProvider with all 6 ports, pathToClaudeCodeExecutable, and onAccountUsage", async () => {
        const dir = createTempDir("claude-create-provider-");
        const stateDirectory = join(dir, "state");
        const capturedOptions: ClaudeSdkOptions[] = [];
        const usageUpdates: ProviderUsage[] = [];

        sdkMockState.queryOverride = (params) =>
            createScriptedClaudeQuery(params, (options, emit) => {
                capturedOptions.push(options);
                emit({
                    type: "rate_limit_event",
                    rate_limit_info: {
                        status: "allowed",
                        rateLimitType: "five_hour",
                        utilization: 0.25,
                        resetsAt: 1_800_000_000,
                    },
                    uuid: randomUUID(),
                    session_id: options.sessionId ?? "s-1",
                } as unknown as SDKMessage);
            });

        const customBinary = "/custom/path/to/claude";
        const provider = claudeCodeAgent.createProvider({
            start: {
                command: customBinary,
                env: { CUSTOM_CLAUDE_FLAG: "enabled" },
                onAccountUsage: (usage) => usageUpdates.push(usage),
            },
            stateDirectory,
            environment: () => ({ cwd: dir, permissionMode: "workspace_write" }),
        });

        expect(provider).toBeInstanceOf(ClaudeAgentProvider);
        expect(provider.externalSessions).toBeDefined();

        const session = await provider.session("claude-1", { instructions: "Be helpful." });
        sessionsToDestroy.push(session);
        expect(session).toBeInstanceOf(ClaudeAgentSession);

        expect(session.ports?.steering).toBeDefined();
        expect(session.ports?.rewind).toBeDefined();
        expect(session.ports?.fork).toBeDefined();
        expect(session.ports?.compaction).toBeDefined();
        expect(session.ports?.commands).toBeDefined();
        expect(session.ports?.checkpoints).toBeDefined();

        const { text } = await runTextTurn(session, "hello", "claude-code/sonnet");
        expect(text).toBe("done");
        expect(capturedOptions).toHaveLength(1);
        expect(capturedOptions[0]?.pathToClaudeCodeExecutable).toBe(customBinary);
        expect(capturedOptions[0]?.env?.["CUSTOM_CLAUDE_FLAG"]).toBe("enabled");
        expect(usageUpdates.length).toBeGreaterThanOrEqual(1);
        expect(usageUpdates[0]?.providerId).toBe("claude");

        // When start.command is omitted, ClaudeAgentSession falls back to the bundled executable.
        const defaultProvider = claudeCodeAgent.createProvider({
            start: { env: {} },
            stateDirectory: join(dir, "state-default"),
            environment: () => ({ cwd: dir, permissionMode: "workspace_write" }),
        });
        const defaultSession = await defaultProvider.session("claude-default", {
            instructions: "Be helpful.",
        });
        sessionsToDestroy.push(defaultSession);
        await runTextTurn(defaultSession, "hello default");
        expect(capturedOptions).toHaveLength(2);
        expect(capturedOptions[1]?.pathToClaudeCodeExecutable).toBe(
            resolveClaudeCodeExecutablePath(),
        );

        // Empty start.args ([]) is accepted; non-empty start.args throws cleanly.
        const emptyArgsProvider = claudeCodeAgent.createProvider({
            start: { command: customBinary, args: [], env: {} },
            stateDirectory: join(dir, "state-empty-args"),
            environment: () => ({ cwd: dir, permissionMode: "workspace_write" }),
        });
        expect(emptyArgsProvider).toBeInstanceOf(ClaudeAgentProvider);

        const emptyArgsDefaultCmdProvider = claudeCodeAgent.createProvider({
            start: { args: [], env: {} },
            stateDirectory: join(dir, "state-empty-args-default"),
            environment: () => ({ cwd: dir, permissionMode: "workspace_write" }),
        });
        expect(emptyArgsDefaultCmdProvider).toBeInstanceOf(ClaudeAgentProvider);

        expect(() =>
            claudeCodeAgent.createProvider({
                start: { command: customBinary, args: ["--verbose"], env: {} },
                stateDirectory: join(dir, "state-custom-args"),
                environment: () => ({ cwd: dir, permissionMode: "workspace_write" }),
            }),
        ).toThrow("does not accept custom start.args");

        expect(() =>
            claudeCodeAgent.createProvider({
                start: { args: ["--model", "opus"], env: {} },
                stateDirectory: join(dir, "state-only-args"),
                environment: () => ({ cwd: dir, permissionMode: "workspace_write" }),
            }),
        ).toThrow("Claude Agent SDK");

        // Legacy connect() remains intact for model discovery.
        expect(typeof claudeCodeAgent.connect({ env: {} })).toBe("function");
    });

    it("merges all 5 HarnessCallbacks fields without dropping provider defaults and honors per-turn overrides + 3-tier permission precedence", () => {
        const providerPerm = vi.fn(async () => "allow_once" as const);
        const providerInput = vi.fn(async () => ({ cancelled: false, answers: {} }));
        const providerPlan = vi.fn();
        const providerDiff = vi.fn();
        const providerCommands = vi.fn();
        const providerDefaults: HarnessCallbacks = {
            requestPermission: providerPerm,
            requestUserInput: providerInput,
            reportPlan: providerPlan,
            onDiffUpdated: providerDiff,
            onCommandsChanged: providerCommands,
        };

        const turnPerm = vi.fn(async () => "deny" as const);
        const turnInput = vi.fn(async () => ({ cancelled: true, answers: {} }));
        const turnPlan = vi.fn();
        const turnDiff = vi.fn();
        const turnCommands = vi.fn();
        const legacyAsk = vi.fn(async () => "allow_for_session" as const);

        // No callbacks or askPermission anywhere -> undefined (omitted from adapted turn env).
        expect(resolveForeignAgentCallbacks({ cwd: "/repo" }, undefined)).toBeUndefined();
        const emptyAdapted = adaptForeignAgentTurnEnvironment(
            { environment: () => ({ cwd: "/repo" }) },
            makeCtx(),
        );
        expect(emptyAdapted).toEqual({ cwd: "/repo" });
        expect("callbacks" in emptyAdapted).toBe(false);

        // Provider defaults alone preserve all 5 callbacks.
        expect(resolveForeignAgentCallbacks({ cwd: "/repo" }, providerDefaults)).toEqual({
            requestPermission: providerPerm,
            requestUserInput: providerInput,
            reportPlan: providerPlan,
            onDiffUpdated: providerDiff,
            onCommandsChanged: providerCommands,
        });

        // Per-turn subset override replaces only overridden fields and preserves remaining defaults.
        expect(
            resolveForeignAgentCallbacks(
                {
                    cwd: "/repo",
                    callbacks: { reportPlan: turnPlan, onDiffUpdated: turnDiff },
                    askPermission: legacyAsk,
                },
                providerDefaults,
            ),
        ).toEqual({
            requestPermission: providerPerm,
            requestUserInput: providerInput,
            reportPlan: turnPlan,
            onDiffUpdated: turnDiff,
            onCommandsChanged: providerCommands,
        });

        // Per-turn overrides for requestUserInput and onCommandsChanged preserve reportPlan/onDiffUpdated.
        expect(
            resolveForeignAgentCallbacks(
                {
                    cwd: "/repo",
                    callbacks: {
                        requestPermission: turnPerm,
                        requestUserInput: turnInput,
                        onCommandsChanged: turnCommands,
                    },
                    askPermission: legacyAsk,
                },
                providerDefaults,
            ),
        ).toEqual({
            requestPermission: turnPerm,
            requestUserInput: turnInput,
            reportPlan: providerPlan,
            onDiffUpdated: providerDiff,
            onCommandsChanged: turnCommands,
        });

        // Legacy askPermission is bridged when neither turn nor provider supplies requestPermission,
        // while all 4 non-permission callbacks (from both provider and turn) are merged cleanly.
        const adaptedWithLegacy = adaptForeignAgentTurnEnvironment(
            {
                callbacks: {
                    requestUserInput: providerInput,
                    reportPlan: providerPlan,
                    onDiffUpdated: providerDiff,
                    onCommandsChanged: providerCommands,
                },
                environment: () => ({
                    cwd: "/repo",
                    permissionMode: "auto",
                    callbacks: { onDiffUpdated: turnDiff },
                    askPermission: legacyAsk,
                }),
            },
            makeCtx(),
        );
        expect(adaptedWithLegacy).toEqual({
            cwd: "/repo",
            permissionMode: "auto",
            callbacks: {
                requestPermission: legacyAsk,
                requestUserInput: providerInput,
                reportPlan: providerPlan,
                onDiffUpdated: turnDiff,
                onCommandsChanged: providerCommands,
            },
        });
    });

    it("bridges legacy askPermission and enforces callbacks.requestPermission precedence in claudeCodeAgent.createProvider", async () => {
        const dir = createTempDir("claude-perm-bridge-");
        let lastPermissionResult: PermissionResult | null | undefined;

        const runPermissionCheck = async (
            providerOptions: Omit<ForeignAgentProviderOptions, "start" | "stateDirectory">,
            sessionId: string,
        ): Promise<PermissionResult | null | undefined> => {
            lastPermissionResult = undefined;
            sdkMockState.queryOverride = (params) =>
                createScriptedClaudeQuery(params, async (options, emit) => {
                    emit({
                        type: "assistant",
                        uuid: randomUUID(),
                        session_id: options.sessionId ?? "s-1",
                        parent_tool_use_id: null,
                        message: {
                            role: "assistant",
                            content: [
                                {
                                    type: "tool_use",
                                    id: "todo-1",
                                    name: "TodoWrite",
                                    input: {
                                        todos: [
                                            { content: "Run git status", status: "in_progress" },
                                        ],
                                    },
                                },
                            ],
                        },
                    } as unknown as SDKMessage);
                    const controller = new AbortController();
                    lastPermissionResult = await options.canUseTool?.(
                        "Bash",
                        { command: "git status" },
                        {
                            signal: controller.signal,
                            toolUseID: "tu-1",
                        } as Parameters<NonNullable<ClaudeSdkOptions["canUseTool"]>>[2],
                    );
                });

            const provider = claudeCodeAgent.createProvider({
                start: { command: "/fake/claude", env: {} },
                stateDirectory: join(dir, sessionId),
                ...providerOptions,
            });
            const session = await provider.session(sessionId, { instructions: "Be helpful." });
            sessionsToDestroy.push(session);
            await runTextTurn(session, "run git status");
            return lastPermissionResult;
        };

        // 1. Legacy askPermission is adapted when callbacks.requestPermission is absent,
        //    while provider-level non-permission callbacks (reportPlan) remain merged.
        const legacyQuestions: AcpPermissionQuestion[] = [];
        const plans: HarnessPlanUpdate[] = [];
        const legacyAsk = vi.fn(async (question: AcpPermissionQuestion) => {
            legacyQuestions.push(question);
            return "allow_once" as const;
        });

        const legacyResult = await runPermissionCheck(
            {
                callbacks: { reportPlan: (plan) => plans.push(plan) },
                environment: () => ({
                    cwd: dir,
                    permissionMode: "workspace_write",
                    askPermission: legacyAsk,
                }),
            },
            "claude-legacy-perm",
        );

        expect(legacyAsk).toHaveBeenCalledTimes(1);
        expect(legacyQuestions[0]?.action).toContain("git status");
        expect(legacyResult?.behavior).toBe("allow");
        expect(plans).toHaveLength(1);
        expect(plans[0]?.entries[0]?.content).toBe("Run git status");

        // 2. Turn callbacks.requestPermission takes precedence over both provider callbacks
        //    and legacy askPermission.
        const turnCallbackAsk = vi.fn(async () => ({
            answer: "deny" as const,
            reason: "blocked by turn callback",
        }));
        const providerCallbackAsk = vi.fn(async () => "allow_once" as const);
        const ignoredLegacyAsk = vi.fn(async () => "allow_once" as const);

        const turnPrecedenceResult = await runPermissionCheck(
            {
                callbacks: { requestPermission: providerCallbackAsk },
                environment: () => ({
                    cwd: dir,
                    permissionMode: "workspace_write",
                    callbacks: { requestPermission: turnCallbackAsk },
                    askPermission: ignoredLegacyAsk,
                }),
            },
            "claude-turn-precedence",
        );

        expect(turnCallbackAsk).toHaveBeenCalledTimes(1);
        expect(providerCallbackAsk).not.toHaveBeenCalled();
        expect(ignoredLegacyAsk).not.toHaveBeenCalled();
        expect(turnPrecedenceResult).toMatchObject({
            behavior: "deny",
            message: "blocked by turn callback",
        });

        // 3. Provider-level callbacks.requestPermission takes precedence over legacy askPermission
        //    when turn callbacks omits requestPermission (matching AcpSession semantics).
        const providerOnlyAsk = vi.fn(async () => "allow_once" as const);
        const fallbackLegacyAsk = vi.fn(async () => "deny" as const);

        const providerPrecedenceResult = await runPermissionCheck(
            {
                callbacks: { requestPermission: providerOnlyAsk },
                environment: () => ({
                    cwd: dir,
                    permissionMode: "workspace_write",
                    askPermission: fallbackLegacyAsk,
                }),
            },
            "claude-provider-precedence",
        );

        expect(providerOnlyAsk).toHaveBeenCalledTimes(1);
        expect(fallbackLegacyAsk).not.toHaveBeenCalled();
        expect(providerPrecedenceResult?.behavior).toBe("allow");
    });

    it("wires codexCliAgent.createProvider to CodexAppServerProvider with all 6 ports, launch resolution, and permission bridging", async () => {
        const dir = createTempDir("codex-create-provider-");

        // Default launch when start.command is omitted matches codexAppServerLaunch and forwards onAccountUsage.
        const defaultEnv = { CODEX_HOME: join(dir, "codex-home") };
        const onUsage = vi.fn();
        const defaultProvider = codexCliAgent.createProvider({
            start: { env: defaultEnv, onAccountUsage: onUsage },
            stateDirectory: join(dir, "default-state"),
            environment: () => ({ cwd: dir, permissionMode: "workspace_write" }),
        });
        expect(defaultProvider).toBeInstanceOf(CodexAppServerProvider);
        expect(defaultProvider.externalSessions).toBeDefined();
        expect((defaultProvider as CodexAppServerProvider).options.launch).toEqual(
            codexAppServerLaunch(defaultEnv),
        );
        expect((defaultProvider as CodexAppServerProvider).options.onAccountUsage).toBe(onUsage);

        // Tier 3: Legacy askPermission fallback when neither turn nor provider sets requestPermission,
        // while preserving provider-level non-permission callbacks (onDiffUpdated, requestUserInput).
        const legacyAsk = vi.fn(async (_question: AcpPermissionQuestion) => "allow_once" as const);
        const legacyDiffs: HarnessTurnDiffUpdate[] = [];
        const legacyProvider = codexCliAgent.createProvider({
            start: {
                command: process.execPath,
                args: [CODEX_FIXTURE],
                env: { CODEX_TEST_STATE_FILE: join(dir, "state-legacy.json") },
            },
            stateDirectory: join(dir, "legacy-state"),
            callbacks: {
                onDiffUpdated: (diff) => legacyDiffs.push(diff),
            },
            environment: () => ({
                cwd: dir,
                permissionMode: "workspace_write",
                askPermission: legacyAsk,
            }),
        });
        expect(legacyProvider).toBeInstanceOf(CodexAppServerProvider);

        const legacySession = await legacyProvider.session("codex-legacy", {
            instructions: "Be concise.",
        });
        sessionsToDestroy.push(legacySession);
        expect(legacySession).toBeInstanceOf(CodexAppServerSession);

        expect(legacySession.ports?.steering).toBeDefined();
        expect(legacySession.ports?.rewind).toBeDefined();
        expect(legacySession.ports?.fork).toBeDefined();
        expect(legacySession.ports?.compaction).toBeDefined();
        expect(legacySession.ports?.commands).toBeDefined();
        expect(legacySession.ports?.checkpoints).toBeDefined();

        const legacyTurn = await runTextTurn(legacySession, "callbacks-all");
        expect(legacyAsk).toHaveBeenCalledTimes(4);
        expect(legacyDiffs).toHaveLength(1);
        expect(legacyDiffs[0]?.diff).toContain("export const ok = true;");
        const legacyDecisions = JSON.parse(legacyTurn.text) as {
            cmdDecision: { decision: string };
            fileDecision: { decision: string };
        };
        expect(legacyDecisions.cmdDecision.decision).toBe("accept");
        expect(legacyDecisions.fileDecision.decision).toBe("accept");

        // Tier 1 (all 3 permission tiers present simultaneously) + non-permission callback merging:
        // turn.callbacks.requestPermission beats provider callbacks.requestPermission and legacy askPermission;
        // turn.callbacks.reportPlan overrides provider reportPlan;
        // provider onDiffUpdated and requestUserInput remain preserved and fire live.
        const turnAsk = vi.fn(async (_q: HarnessPermissionQuestion) => "deny" as const);
        const shadowedProviderAsk = vi.fn(async () => "allow_once" as const);
        const shadowedLegacyAsk = vi.fn(async () => "allow_once" as const);
        const turnPlans: HarnessPlanUpdate[] = [];
        const shadowedProviderPlans: HarnessPlanUpdate[] = [];
        const providerDiffs: HarnessTurnDiffUpdate[] = [];
        const userInputRequests: HarnessUserInputRequest[] = [];
        const codexUsage: ProviderUsage[] = [];

        const tier1Provider = codexCliAgent.createProvider({
            start: {
                command: process.execPath,
                args: [CODEX_FIXTURE],
                env: { CODEX_TEST_STATE_FILE: join(dir, "state-tier1.json") },
                onAccountUsage: (usage) => codexUsage.push(usage),
            },
            stateDirectory: join(dir, "tier1-state"),
            callbacks: {
                requestPermission: shadowedProviderAsk,
                reportPlan: (plan) => shadowedProviderPlans.push(plan),
                onDiffUpdated: (diff) => providerDiffs.push(diff),
                requestUserInput: async (req) => {
                    userInputRequests.push(req);
                    return { cancelled: false, answers: { db: ["Postgres"] } };
                },
            },
            environment: () => ({
                cwd: dir,
                permissionMode: "workspace_write",
                callbacks: {
                    requestPermission: turnAsk,
                    reportPlan: (plan) => turnPlans.push(plan),
                },
                askPermission: shadowedLegacyAsk,
            }),
        });
        const tier1Session = await tier1Provider.session("codex-tier1", {
            instructions: "Be concise.",
        });
        sessionsToDestroy.push(tier1Session);

        const tier1Turn = await runTextTurn(tier1Session, "callbacks-all");
        expect(turnAsk).toHaveBeenCalledTimes(4);
        expect(shadowedProviderAsk).not.toHaveBeenCalled();
        expect(shadowedLegacyAsk).not.toHaveBeenCalled();
        expect(turnPlans).toHaveLength(1);
        expect(turnPlans[0]?.explanation).toBe("Implement feature in two steps");
        expect(shadowedProviderPlans).toHaveLength(0);
        expect(providerDiffs).toHaveLength(1);
        expect(providerDiffs[0]?.diff).toContain("export const ok = true;");
        expect(userInputRequests).toHaveLength(1);
        expect(codexUsage.length).toBeGreaterThanOrEqual(1);
        const tier1Payload = JSON.parse(tier1Turn.text) as {
            cmdDecision: { decision: string };
            userInput: { answers: Record<string, { answers: string[] }> };
        };
        expect(tier1Payload.cmdDecision.decision).toBe("decline");
        expect(tier1Payload.userInput.answers["db"]?.answers).toEqual(["Postgres"]);

        // Tier 2: Provider-level callbacks.requestPermission beats legacy askPermission
        // when turn callbacks omits requestPermission, while turn non-permission callbacks still apply.
        const providerAsk = vi.fn(async () => "allow_once" as const);
        const tier2LegacyAsk = vi.fn(async () => "deny" as const);
        const tier2TurnPlans: HarnessPlanUpdate[] = [];
        const tier2ProviderDiffs: HarnessTurnDiffUpdate[] = [];
        const providerCbProvider = codexCliAgent.createProvider({
            start: {
                command: process.execPath,
                args: [CODEX_FIXTURE],
                env: { CODEX_TEST_STATE_FILE: join(dir, "state-tier2.json") },
            },
            stateDirectory: join(dir, "tier2-state"),
            callbacks: {
                requestPermission: providerAsk,
                onDiffUpdated: (diff) => tier2ProviderDiffs.push(diff),
            },
            environment: () => ({
                cwd: dir,
                permissionMode: "workspace_write",
                callbacks: {
                    reportPlan: (plan) => tier2TurnPlans.push(plan),
                },
                askPermission: tier2LegacyAsk,
            }),
        });
        const providerCbSession = await providerCbProvider.session("codex-tier2", {
            instructions: "Be concise.",
        });
        sessionsToDestroy.push(providerCbSession);

        const providerCbTurn = await runTextTurn(providerCbSession, "callbacks-all");
        expect(providerAsk).toHaveBeenCalledTimes(4);
        expect(tier2LegacyAsk).not.toHaveBeenCalled();
        expect(tier2TurnPlans).toHaveLength(1);
        expect(tier2ProviderDiffs).toHaveLength(1);
        const providerCbDecisions = JSON.parse(providerCbTurn.text) as {
            cmdDecision: { decision: string };
        };
        expect(providerCbDecisions.cmdDecision.decision).toBe("accept");

        // Legacy connect() remains intact for model discovery.
        expect(typeof codexCliAgent.connect({ env: {} })).toBe("function");
    }, 30_000);

    it("wires antigravityAgent, opencodeAgent, and acpGenericAgent to AcpProvider with profile preserved and antigravity connectReadOnly intact", async () => {
        const dir = createTempDir("acp-agents-create-provider-");
        const sharedCallbacks: HarnessCallbacks = {
            reportPlan: () => undefined,
        };
        const envFn = () => ({ cwd: dir, permissionMode: "workspace_write" as const });

        const agyProvider = antigravityAgent.createProvider({
            start: { env: {} },
            stateDirectory: join(dir, "agy"),
            environment: envFn,
            callbacks: sharedCallbacks,
        });
        expect(agyProvider).toBeInstanceOf(AcpProvider);
        expect((agyProvider as AcpProvider).options.profile).toBe(antigravityAgent.profile);
        expect((agyProvider as AcpProvider).options.callbacks).toBe(sharedCallbacks);
        expect((agyProvider as AcpProvider).options.stateDirectory).toBe(join(dir, "agy"));
        expect(typeof (agyProvider as AcpProvider).options.connect).toBe("function");

        // Antigravity createProvider without start.command routes through happyAgyConnect
        // (requireAgyVersion + antigravityHappyOnly), rejecting an outdated AGY_BIN cleanly
        // and reporting missing agy cleanly when PATH is empty.
        const fakeOldAgy = join(
            dir,
            process.platform === "win32" ? "fake-old-agy.cmd" : "fake-old-agy",
        );
        writeFileSync(
            fakeOldAgy,
            process.platform === "win32"
                ? "@echo off\r\necho agy 1.0.0\r\n"
                : "#!/bin/sh\necho 'agy 1.0.0'\n",
            "utf8",
        );
        if (process.platform !== "win32") chmodSync(fakeOldAgy, 0o755);

        const agyOutdatedProvider = antigravityAgent.createProvider({
            start: { env: { AGY_BIN: fakeOldAgy } },
            stateDirectory: join(dir, "agy-outdated"),
            environment: envFn,
        });
        const agyOutdatedSession = await agyOutdatedProvider.session("agy-outdated-1", {
            instructions: "Be helpful.",
        });
        sessionsToDestroy.push(agyOutdatedSession);
        const agyOutdatedTurn = await runTextTurn(agyOutdatedSession, "hello");
        const agyOutdatedDone = agyOutdatedTurn.events.find((event) => event.type === "done");
        expect(agyOutdatedDone).toMatchObject({
            type: "done",
            state: "error",
        });
        if (agyOutdatedDone?.type === "done" && agyOutdatedDone.state === "error") {
            expect(agyOutdatedDone.message).toContain("1.5.15 or newer, but 1.0.0 is installed");
        }

        const agyMissingProvider = antigravityAgent.createProvider({
            start: { env: { AGY_BIN: join(dir, "missing-agy"), PATH: "" } },
            stateDirectory: join(dir, "agy-missing"),
            environment: envFn,
        });
        const agyMissingSession = await agyMissingProvider.session("agy-missing-1", {
            instructions: "Be helpful.",
        });
        sessionsToDestroy.push(agyMissingSession);
        const agyMissingTurn = await runTextTurn(agyMissingSession, "hello");
        const agyMissingDone = agyMissingTurn.events.find((event) => event.type === "done");
        expect(agyMissingDone).toMatchObject({
            type: "done",
            state: "error",
        });
        if (agyMissingDone?.type === "done" && agyMissingDone.state === "error") {
            expect(agyMissingDone.message).toContain("agy command was not found");
        }

        // Antigravity connectReadOnly stays intact and rejects a custom command.
        expect(antigravityAgent.connectReadOnly).toBeDefined();
        expect(typeof antigravityAgent.connectReadOnly!({ env: {} })).toBe("function");
        expect(() => antigravityAgent.connectReadOnly!({ command: "custom-agy", env: {} })).toThrow(
            "without its own tools",
        );

        const opencodeProvider = opencodeAgent.createProvider({
            start: { env: {} },
            stateDirectory: join(dir, "opencode"),
            environment: envFn,
            callbacks: sharedCallbacks,
        });
        expect(opencodeProvider).toBeInstanceOf(AcpProvider);
        expect((opencodeProvider as AcpProvider).options.profile).toBe(opencodeAgent.profile);
        expect((opencodeProvider as AcpProvider).options.callbacks).toBe(sharedCallbacks);

        const customAgent = acpGenericAgent("custom");
        expect(() =>
            customAgent.createProvider({
                start: { env: {} },
                stateDirectory: join(dir, "missing-cmd"),
                environment: envFn,
            }),
        ).toThrow("no command");

        // ACP Tier 3 (legacy askPermission fallback) + non-permission callback preservation & override:
        // provider onCommandsChanged fires alongside per-turn reportPlan override and legacy askPermission.
        const acpCommandsSeen: (readonly HarnessSlashCommand[])[] = [];
        const acpProviderPlans: HarnessPlanUpdate[] = [];
        const acpTurnPlans: HarnessPlanUpdate[] = [];
        const askPermission = vi.fn(async () => "allow_once" as const);
        const customProvider = customAgent.createProvider({
            start: {
                command: process.execPath,
                args: [ACP_FIXTURE],
                env: {
                    SCRIPTED_ACP_LOG: join(dir, "acp-log.jsonl"),
                    SCRIPTED_ACP_COMMANDS: JSON.stringify([
                        { name: "review", description: "Review code" },
                    ]),
                },
            },
            stateDirectory: join(dir, "custom"),
            environment: () => ({
                cwd: dir,
                permissionMode: "workspace_write",
                callbacks: {
                    reportPlan: (plan) => acpTurnPlans.push(plan),
                },
                askPermission,
            }),
            callbacks: {
                reportPlan: (plan) => acpProviderPlans.push(plan),
                onCommandsChanged: (commands) => acpCommandsSeen.push(commands),
            },
        });
        expect(customProvider).toBeInstanceOf(AcpProvider);
        expect((customProvider as AcpProvider).options.profile).toBe(customAgent.profile);

        const customSession = await customProvider.session("acp-custom-1", {
            instructions: "Be helpful.",
        });
        sessionsToDestroy.push(customSession);
        expect(customSession).toBeInstanceOf(AcpSession);

        const { text } = await runTextTurn(customSession, "needs permission");
        expect(text).toBe("permission=yes");
        expect(askPermission).toHaveBeenCalledTimes(1);
        expect(acpCommandsSeen.some((list) => list.some((cmd) => cmd.name === "review"))).toBe(
            true,
        );

        await runTextTurn(customSession, "send plan");
        expect(acpTurnPlans.length).toBeGreaterThanOrEqual(1);
        expect(acpProviderPlans).toHaveLength(0);

        // ACP Tier 1: turn.callbacks.requestPermission beats both provider callbacks.requestPermission
        // and legacy askPermission when all three are present.
        const acpTier1TurnAsk = vi.fn(async () => "deny" as const);
        const acpTier1ProviderAsk = vi.fn(async () => "allow_once" as const);
        const acpTier1LegacyAsk = vi.fn(async () => "allow_once" as const);
        const acpTier1Provider = customAgent.createProvider({
            start: {
                command: process.execPath,
                args: [ACP_FIXTURE],
                env: { SCRIPTED_ACP_LOG: join(dir, "acp-tier1-log.jsonl") },
            },
            stateDirectory: join(dir, "custom-tier1"),
            callbacks: { requestPermission: acpTier1ProviderAsk },
            environment: () => ({
                cwd: dir,
                permissionMode: "workspace_write",
                callbacks: { requestPermission: acpTier1TurnAsk },
                askPermission: acpTier1LegacyAsk,
            }),
        });
        const acpTier1Session = await acpTier1Provider.session("acp-tier1", {
            instructions: "Be helpful.",
        });
        sessionsToDestroy.push(acpTier1Session);
        const acpTier1Turn = await runTextTurn(acpTier1Session, "needs permission");
        expect(acpTier1Turn.text).toBe("permission=no");
        expect(acpTier1TurnAsk).toHaveBeenCalledTimes(1);
        expect(acpTier1ProviderAsk).not.toHaveBeenCalled();
        expect(acpTier1LegacyAsk).not.toHaveBeenCalled();

        // ACP Tier 2: provider callbacks.requestPermission beats legacy askPermission
        // when turn callbacks omits requestPermission.
        const acpTier2ProviderAsk = vi.fn(async () => "allow_for_session" as const);
        const acpTier2LegacyAsk = vi.fn(async () => "deny" as const);
        const acpTier2Provider = customAgent.createProvider({
            start: {
                command: process.execPath,
                args: [ACP_FIXTURE],
                env: { SCRIPTED_ACP_LOG: join(dir, "acp-tier2-log.jsonl") },
            },
            stateDirectory: join(dir, "custom-tier2"),
            callbacks: { requestPermission: acpTier2ProviderAsk },
            environment: () => ({
                cwd: dir,
                permissionMode: "workspace_write",
                askPermission: acpTier2LegacyAsk,
            }),
        });
        const acpTier2Session = await acpTier2Provider.session("acp-tier2", {
            instructions: "Be helpful.",
        });
        sessionsToDestroy.push(acpTier2Session);
        const acpTier2Turn = await runTextTurn(acpTier2Session, "needs permission");
        expect(acpTier2Turn.text).toBe("permission=always");
        expect(acpTier2ProviderAsk).toHaveBeenCalledTimes(1);
        expect(acpTier2LegacyAsk).not.toHaveBeenCalled();

        // opencodeAgent.createProvider also enforces the same 3-tier precedence through AcpProvider
        // when started with a scripted ACP command.
        const opencodeTurnAsk = vi.fn(async () => "allow_once" as const);
        const opencodeProviderAsk = vi.fn(async () => "deny" as const);
        const opencodeLegacyAsk = vi.fn(async () => "deny" as const);
        const opencodeLiveProvider = opencodeAgent.createProvider({
            start: {
                command: process.execPath,
                args: [ACP_FIXTURE],
                env: { SCRIPTED_ACP_LOG: join(dir, "opencode-live-log.jsonl") },
            },
            stateDirectory: join(dir, "opencode-live"),
            callbacks: { requestPermission: opencodeProviderAsk },
            environment: () => ({
                cwd: dir,
                permissionMode: "workspace_write",
                callbacks: { requestPermission: opencodeTurnAsk },
                askPermission: opencodeLegacyAsk,
            }),
        });
        const opencodeLiveSession = await opencodeLiveProvider.session("opencode-live-1", {
            instructions: "Be helpful.",
        });
        sessionsToDestroy.push(opencodeLiveSession);
        const opencodeTurn = await runTextTurn(opencodeLiveSession, "needs permission");
        expect(opencodeTurn.text).toBe("permission=yes");
        expect(opencodeTurnAsk).toHaveBeenCalledTimes(1);
        expect(opencodeProviderAsk).not.toHaveBeenCalled();
        expect(opencodeLegacyAsk).not.toHaveBeenCalled();

        // Built-in FOREIGN_AGENTS registry and foreignAgent() dispatch consistently.
        expect(
            foreignAgent("claude-code", "claude-code").createProvider({
                start: { env: {} },
                stateDirectory: join(dir, "dispatch-claude"),
                environment: envFn,
            }),
        ).toBeInstanceOf(ClaudeAgentProvider);
        expect(
            foreignAgent("codex-cli", "codex-cli").createProvider({
                start: { env: {} },
                stateDirectory: join(dir, "dispatch-codex"),
                environment: envFn,
            }),
        ).toBeInstanceOf(CodexAppServerProvider);
        expect(
            FOREIGN_AGENTS.antigravity.createProvider({
                start: { env: {} },
                stateDirectory: join(dir, "dispatch-agy"),
                environment: envFn,
            }),
        ).toBeInstanceOf(AcpProvider);
        expect(
            FOREIGN_AGENTS.opencode.createProvider({
                start: { env: {} },
                stateDirectory: join(dir, "dispatch-opencode"),
                environment: envFn,
            }),
        ).toBeInstanceOf(AcpProvider);
    }, 30_000);

    it("derives the exact honest HarnessCapabilities matrix for claude-code, codex-cli, and acp sessions", async () => {
        const dir = createTempDir("harness-capabilities-matrix-");
        const envFn = () => ({ cwd: dir, permissionMode: "workspace_write" as const });

        const claudeProvider = claudeCodeAgent.createProvider({
            start: { env: {} },
            stateDirectory: join(dir, "claude"),
            environment: envFn,
        });
        const claudeSession = await claudeProvider.session("cap-claude", {
            instructions: "Be helpful.",
        });
        sessionsToDestroy.push(claudeSession);

        expect(deriveHarnessCapabilities(claudeSession, claudeProvider)).toEqual({
            steering: "live",
            compaction: "handoff",
            rewind: {
                conversation: true,
                files: true,
                fileCoverage: "harness_tracked_tools",
                dryRun: true,
            },
            fork: true,
            nativeCommands: true,
            externalSessions: true,
        });

        const codexProvider = codexCliAgent.createProvider({
            start: { env: {} },
            stateDirectory: join(dir, "codex"),
            environment: envFn,
        });
        const codexSession = await codexProvider.session("cap-codex", {
            instructions: "Be helpful.",
        });
        sessionsToDestroy.push(codexSession);

        expect(deriveHarnessCapabilities(codexSession, codexProvider)).toEqual({
            steering: "live",
            compaction: "native",
            rewind: {
                conversation: true,
                files: false,
                fileCoverage: "none",
                dryRun: false,
            },
            fork: true,
            nativeCommands: true,
            externalSessions: true,
        });

        // Baseline ACP capabilities (antigravity, opencode, generic acp).
        const agyProvider = antigravityAgent.createProvider({
            start: { env: {} },
            stateDirectory: join(dir, "agy"),
            environment: envFn,
        });
        const agySession = await agyProvider.session("cap-agy", { instructions: "Be helpful." });
        sessionsToDestroy.push(agySession);

        const expectedBaseAcpCaps = {
            steering: "interrupt",
            compaction: "handoff",
            rewind: {
                conversation: false,
                files: false,
                fileCoverage: "none",
                dryRun: false,
            },
            fork: false,
            nativeCommands: true,
            externalSessions: true,
        };
        expect(deriveHarnessCapabilities(agySession, agyProvider)).toEqual(expectedBaseAcpCaps);

        const opencodeProvider = opencodeAgent.createProvider({
            start: { env: {} },
            stateDirectory: join(dir, "opencode"),
            environment: envFn,
        });
        const opencodeSession = await opencodeProvider.session("cap-opencode", {
            instructions: "Be helpful.",
        });
        sessionsToDestroy.push(opencodeSession);
        expect(deriveHarnessCapabilities(opencodeSession, opencodeProvider)).toEqual(
            expectedBaseAcpCaps,
        );

        // Generic ACP dynamically advertises fork: true once connected to a fork-capable server.
        const forkableAcpProvider = acpGenericAgent("forkable").createProvider({
            start: {
                command: process.execPath,
                args: [ACP_FIXTURE],
                env: {
                    SCRIPTED_ACP_LOG: join(dir, "acp-fork-log.jsonl"),
                    SCRIPTED_ACP_CAPABILITIES: JSON.stringify({
                        sessionCapabilities: { fork: {} },
                    }),
                },
            },
            stateDirectory: join(dir, "forkable"),
            environment: envFn,
        });
        const forkableAcpSession = await forkableAcpProvider.session("cap-acp-fork", {
            instructions: "Be helpful.",
        });
        sessionsToDestroy.push(forkableAcpSession);

        expect(deriveHarnessCapabilities(forkableAcpSession, forkableAcpProvider)).toEqual(
            expectedBaseAcpCaps,
        );
        await runTextTurn(forkableAcpSession, "hello");
        expect(deriveHarnessCapabilities(forkableAcpSession, forkableAcpProvider)).toEqual({
            ...expectedBaseAcpCaps,
            fork: true,
        });
    }, 30_000);
});
