import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { withAgentContext, type AgentSystemRef } from "@slopus/happy-agent-base";
import { CodexAppServerProvider } from "@slopus/happy-providers";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { HarnessUserInputAsk } from "../../sources/config/index.js";
import {
    MAX_USER_INPUT_BATCH_QUESTION_COUNT,
    MAX_USER_INPUT_HEADER_CHARACTERS,
    MAX_USER_INPUT_OPTION_COUNT,
    MAX_USER_INPUT_OPTION_DESCRIPTION_CHARACTERS,
    MAX_USER_INPUT_OPTION_LABEL_CHARACTERS,
    MAX_USER_INPUT_QUESTION_CHARACTERS,
    MAX_USER_INPUT_QUESTION_ID_LENGTH,
    UserInputModule,
} from "../../sources/userInput/index.js";
import { testConfigRootedAt } from "../support/configModule.js";
import {
    createPresenceModule,
    createUserInputDatabase,
    createUserInputModule,
} from "./userInputTestSupport.js";

const agentId = "agent-harness-ui";
const tempDirs: string[] = [];

afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function pendingRequestId(
    module: UserInputModule,
    ctx: Parameters<UserInputModule["list"]>[0],
): Promise<string> {
    let id: string | undefined;
    await vi.waitFor(async () => {
        id = (await module.list(ctx, agentId, { status: "pending" }))[0]?.id;
        expect(id).toBeDefined();
    });
    return id!;
}

describe("a foreign harness's structured user-input ask", () => {
    it("auto-registers onHarnessUserInput with ConfigModule on beforeStart and round-trips through a foreign provider callback", async () => {
        const dir = await mkdtemp(join(tmpdir(), "user-input-harness-config-"));
        tempDirs.push(dir);
        const config = await testConfigRootedAt(
            dir,
            ["[providers.codex]", "enabled = true", "[harnesses.codex_cli]"].join("\n"),
        );
        const presence = createPresenceModule();
        const module = new UserInputModule(presence, config);
        const database = createUserInputDatabase(module, "user-input-harness-autoreg");
        await database.ready;

        try {
            const agents = { parentOf: async () => null } as unknown as AgentSystemRef;
            module.beforeStart(database.context, agents);

            const provider = await config.resolveProviderUnchecked(
                "codex",
                "codex-cli/gpt-6.1-sol",
            );
            expect(provider).toBeInstanceOf(CodexAppServerProvider);

            const agentCtx = withAgentContext(database.context, {
                id: agentId,
                provider: "codex",
                permissionMode: "workspace_write",
            });
            const turnEnv = (provider as CodexAppServerProvider).options.environment(agentCtx);
            const requestUserInput = turnEnv.callbacks?.requestUserInput;
            expect(requestUserInput).toBeDefined();

            const running = requestUserInput!(
                {
                    requestId: "codex-item-1",
                    questions: [
                        {
                            id: "db",
                            header: "Database",
                            question: "Which database should we target?",
                            options: [
                                { label: "PostgreSQL", description: "Primary relational store" },
                                { label: "SQLite", description: "Embedded local store" },
                            ],
                        },
                    ],
                },
                new AbortController().signal,
            );

            const requestId = await pendingRequestId(module, database.context);
            const pending = await module.get(database.context, agentId, requestId);
            // Ordinary user question, NOT a permission request.
            expect(pending?.permissionRequest).toBeUndefined();
            expect(pending?.context).toContain("Codex CLI");
            expect(pending?.questions).toEqual([
                {
                    id: "db",
                    header: "Database",
                    question: "Which database should we target?",
                    options: {
                        choices: [
                            { label: "PostgreSQL", description: "Primary relational store" },
                            { label: "SQLite", description: "Embedded local store" },
                        ],
                        multiSelect: false,
                    },
                },
            ]);

            await module.answer(database.context, agentId, {
                requestId,
                answers: { db: { selectedOptions: ["PostgreSQL"] } },
            });

            expect(await running).toEqual({
                cancelled: false,
                answers: { db: ["PostgreSQL"] },
            });
        } finally {
            database.close();
        }
    });

    it("round-trips single-select, multi-select, free-text, and multi-question answers cleanly", async () => {
        const module = createUserInputModule();
        const database = createUserInputDatabase(module, "user-input-harness-roundtrip");
        await database.ready;

        try {
            // 1. Single-question plain string & singular answer payload.
            const singleAsk: HarnessUserInputAsk = {
                agentId,
                harnessId: "codex_cli",
                harnessName: "Codex CLI",
                request: {
                    requestId: "r-single",
                    questions: [
                        {
                            id: "env",
                            header: "Environment",
                            question: "Where should this deploy?",
                            options: [{ label: "Staging" }, { label: "Production" }],
                        },
                    ],
                },
            };
            const singleRun = module.askHarnessUserInput(
                database.context,
                singleAsk,
                new AbortController().signal,
            );
            const singleId = await pendingRequestId(module, database.context);
            await module.answer(database.context, agentId, {
                requestId: singleId,
                answer: "Staging",
            });
            expect(await singleRun).toEqual({
                cancelled: false,
                answers: { env: ["Staging"] },
            });

            // 2. Multi-question batch: single-select + multi-select (with text) + free-text.
            const multiAsk: HarnessUserInputAsk = {
                agentId,
                harnessId: "claude_code",
                harnessName: "Claude Code",
                request: {
                    requestId: "r-multi",
                    questions: [
                        {
                            id: "runtime",
                            header: "Runtime",
                            question: "Choose a runtime",
                            options: [{ label: "Node" }, { label: "Bun" }],
                        },
                        {
                            id: "checks",
                            header: "Checks",
                            question: "Which checks should run?",
                            multiSelect: true,
                            options: [
                                { label: "Lint", description: "Run oxlint" },
                                { label: "Typecheck", description: "Run tsc" },
                                { label: "Tests", description: "Run vitest" },
                            ],
                        },
                        {
                            id: "notes",
                            header: "Notes",
                            question: "Any release notes?",
                            options: [],
                        },
                    ],
                },
            };
            const multiRun = module.askHarnessUserInput(
                database.context,
                multiAsk,
                new AbortController().signal,
            );
            const multiId = await pendingRequestId(module, database.context);
            const multiPending = await module.get(database.context, agentId, multiId);
            expect(multiPending?.questions?.[2]?.options).toBeUndefined();

            await module.answer(database.context, agentId, {
                requestId: multiId,
                answers: {
                    runtime: { selectedOptions: ["Bun"] },
                    checks: { selectedOptions: ["Lint", "Typecheck"], text: "Skip slow suite" },
                    notes: { text: "Ship before Friday" },
                },
            });
            expect(await multiRun).toEqual({
                cancelled: false,
                answers: {
                    runtime: ["Bun"],
                    checks: ["Lint", "Typecheck", "Skip slow suite"],
                    notes: ["Ship before Friday"],
                },
            });
        } finally {
            database.close();
        }
    });

    it("cancels cleanly when the person replies in chat via cancelForMessage", async () => {
        const module = createUserInputModule();
        const database = createUserInputDatabase(module, "user-input-harness-chat-reply");
        await database.ready;

        try {
            const running = module.askHarnessUserInput(
                database.context,
                {
                    agentId,
                    harnessId: "codex_cli",
                    harnessName: "Codex CLI",
                    request: {
                        requestId: "r-chat",
                        questions: [
                            {
                                id: "branch",
                                header: "Branch",
                                question: "Which branch name?",
                            },
                        ],
                    },
                },
                new AbortController().signal,
            );
            const requestId = await pendingRequestId(module, database.context);
            await module.cancelForMessage(database.context, agentId);
            expect(await running).toEqual({ cancelled: true, answers: {} });
            expect(await module.get(database.context, agentId, requestId)).toMatchObject({
                status: "cancelled",
            });
        } finally {
            database.close();
        }
    });

    it("withdraws pending requests on abort and short-circuits pre-aborted or empty prompts", async () => {
        const module = createUserInputModule();
        const database = createUserInputDatabase(module, "user-input-harness-abort");
        await database.ready;

        try {
            // Pre-aborted signal creates no DB row.
            const alreadyAborted = new AbortController();
            alreadyAborted.abort();
            expect(
                await module.askHarnessUserInput(
                    database.context,
                    {
                        agentId,
                        harnessId: "codex_cli",
                        harnessName: "Codex CLI",
                        request: {
                            requestId: "r-preabort",
                            questions: [{ id: "q1", header: "H", question: "Q?" }],
                        },
                    },
                    alreadyAborted.signal,
                ),
            ).toEqual({ cancelled: true, answers: {} });
            expect(await module.list(database.context, agentId)).toHaveLength(0);

            // Empty questions array creates no DB row.
            expect(
                await module.askHarnessUserInput(
                    database.context,
                    {
                        agentId,
                        harnessId: "codex_cli",
                        harnessName: "Codex CLI",
                        request: { requestId: "r-empty", questions: [] },
                    },
                    new AbortController().signal,
                ),
            ).toEqual({ cancelled: true, answers: {} });
            expect(await module.list(database.context, agentId)).toHaveLength(0);

            // Mid-wait abort withdraws the pending request.
            const stop = new AbortController();
            const running = module.askHarnessUserInput(
                database.context,
                {
                    agentId,
                    harnessId: "claude_code",
                    harnessName: "Claude Code",
                    request: {
                        requestId: "r-abort",
                        questions: [{ id: "q1", header: "Choice", question: "Continue?" }],
                    },
                },
                stop.signal,
            );
            const requestId = await pendingRequestId(module, database.context);
            stop.abort();
            expect(await running).toEqual({ cancelled: true, answers: {} });
            expect(await module.get(database.context, agentId, requestId)).toMatchObject({
                status: "cancelled",
            });
        } finally {
            database.close();
        }
    });

    it("returns cancelled when the user is away, times out, or explicitly cancels", async () => {
        const presence = createPresenceModule();
        const module = createUserInputModule(presence);
        const database = createUserInputDatabase(module, "user-input-harness-non-answered");
        await database.ready;

        const baseAsk: HarnessUserInputAsk = {
            agentId,
            harnessId: "codex_cli",
            harnessName: "Codex CLI",
            request: {
                requestId: "r-away",
                questions: [{ id: "q1", header: "Proceed", question: "Run migration?" }],
            },
        };

        try {
            // Away immediately settles as away -> cancelled response.
            await presence.setPresence(database.context, { status: "away" });
            expect(
                await module.askHarnessUserInput(
                    database.context,
                    baseAsk,
                    new AbortController().signal,
                ),
            ).toEqual({ cancelled: true, answers: {} });

            // Back online: explicit cancel -> cancelled response.
            await presence.setPresence(database.context, { status: "online" });
            const cancelRun = module.askHarnessUserInput(
                database.context,
                baseAsk,
                new AbortController().signal,
            );
            const cancelId = await pendingRequestId(module, database.context);
            await module.cancel(database.context, agentId, {
                requestId: cancelId,
                reason: "User dismissed.",
            });
            expect(await cancelRun).toEqual({ cancelled: true, answers: {} });

            // Timed-out settlement -> cancelled response.
            const timeoutRun = module.askHarnessUserInput(
                database.context,
                baseAsk,
                new AbortController().signal,
            );
            const timeoutId = await pendingRequestId(module, database.context);
            const timeoutReq = await module.get(database.context, agentId, timeoutId);
            await module.complete(database.context, agentId, {
                requestId: timeoutId,
                outcome: "timed_out",
                deadlineAt: timeoutReq!.createdAt,
            });
            expect(await timeoutRun).toEqual({ cancelled: true, answers: {} });
        } finally {
            database.close();
        }
    });

    it("safely bounds overlong fields, duplicate or hostile IDs, and excessive or malformed options without crashing", async () => {
        const module = createUserInputModule();
        const database = createUserInputDatabase(module, "user-input-harness-bounds");
        await database.ready;

        try {
            const longId = `id_${"x".repeat(MAX_USER_INPUT_QUESTION_ID_LENGTH + 50)}`;
            const longHeader = "H".repeat(MAX_USER_INPUT_HEADER_CHARACTERS + 40);
            const longQuestion = "Q".repeat(MAX_USER_INPUT_QUESTION_CHARACTERS + 500);
            const longOptionLabel = "L".repeat(MAX_USER_INPUT_OPTION_LABEL_CHARACTERS + 60);
            const longOptionDescription = "D".repeat(
                MAX_USER_INPUT_OPTION_DESCRIPTION_CHARACTERS + 200,
            );

            // 6 questions (exceeds MAX_USER_INPUT_BATCH_QUESTION_COUNT = 4), hostile/duplicate IDs,
            // blank header/question, >32 options with duplicate and whitespace-only labels.
            const ask: HarnessUserInputAsk = {
                agentId,
                harnessId: "codex_cli",
                harnessName: "   ",
                request: {
                    requestId: "r-hostile",
                    questions: [
                        {
                            id: longId,
                            header: longHeader,
                            question: longQuestion,
                            options: [
                                { label: "   " },
                                { label: longOptionLabel, description: longOptionDescription },
                                { label: longOptionLabel, description: "duplicate label" },
                                ...Array.from(
                                    { length: MAX_USER_INPUT_OPTION_COUNT + 10 },
                                    (_, i) => ({
                                        label: `Option ${String(i + 1)}`,
                                    }),
                                ),
                            ],
                        },
                        {
                            id: "dup",
                            header: "   ",
                            question: "   ",
                            options: [{ label: "   " }, { label: "" }],
                        },
                        {
                            id: "dup",
                            header: "Second duplicate",
                            question: "Pick one",
                            options: [{ label: "Only choice", description: "   " }],
                        },
                        {
                            id: "__proto__",
                            header: "Proto key",
                            question: "Safe key handling?",
                        },
                        {
                            id: "dropped-5",
                            header: "Extra 5",
                            question: "Should be clamped out",
                        },
                        {
                            id: "dropped-6",
                            header: "Extra 6",
                            question: "Should be clamped out",
                        },
                    ],
                },
            };

            const running = module.askHarnessUserInput(
                database.context,
                ask,
                new AbortController().signal,
            );
            const requestId = await pendingRequestId(module, database.context);
            const stored = await module.get(database.context, agentId, requestId);
            expect(stored).toBeDefined();
            expect(stored!.questions).toHaveLength(MAX_USER_INPUT_BATCH_QUESTION_COUNT);

            const [q0, q1, q2, q3] = stored!.questions!;
            expect(q0!.id.length).toBe(MAX_USER_INPUT_QUESTION_ID_LENGTH);
            expect(q0!.header!.length).toBe(MAX_USER_INPUT_HEADER_CHARACTERS);
            expect(q0!.question.length).toBe(MAX_USER_INPUT_QUESTION_CHARACTERS);
            expect(q0!.options!.choices).toHaveLength(MAX_USER_INPUT_OPTION_COUNT);
            expect(q0!.options!.choices[0]!.label.length).toBe(
                MAX_USER_INPUT_OPTION_LABEL_CHARACTERS,
            );
            expect(q0!.options!.choices[0]!.description.length).toBe(
                MAX_USER_INPUT_OPTION_DESCRIPTION_CHARACTERS,
            );

            // Blank header/question defaulted to non-empty strings; all-blank options dropped to free-text.
            expect(q1!.id).toBe("dup");
            expect(q1!.header).toBe("Question 2");
            expect(q1!.question).toBe("Question 2");
            expect(q1!.options).toBeUndefined();

            // Duplicate ID received a unique suffix; blank description fell back to label.
            expect(q2!.id).toBe("dup_2");
            expect(q2!.options!.choices).toEqual([
                { label: "Only choice", description: "Only choice" },
            ]);

            // Unsafe prototype keys are replaced with safe question_* IDs in storage.
            expect(q3!.id).toBe("question_4");

            const batchAnswers: Record<string, string | { selectedOptions: string[] }> = {};
            batchAnswers[q0!.id] = { selectedOptions: [q0!.options!.choices[0]!.label] };
            batchAnswers[q1!.id] = "first dup answer";
            batchAnswers[q2!.id] = { selectedOptions: ["Only choice"] };
            batchAnswers[q3!.id] = "safe value";

            await module.answer(database.context, agentId, {
                requestId,
                answers: batchAnswers,
            });

            const result = await running;
            expect(result.cancelled).toBe(false);
            // Mapped back to the original (unclamped) harness question ID.
            expect(result.answers[longId]).toEqual([q0!.options!.choices[0]!.label]);
            // Duplicate original IDs preserve both answers.
            expect(result.answers["dup"]).toEqual(["first dup answer", "Only choice"]);
            // __proto__ stored as own property without mutating Object.prototype.
            expect(Object.hasOwn(result.answers, "__proto__")).toBe(true);
            expect(Object.getOwnPropertyDescriptor(result.answers, "__proto__")?.value).toEqual([
                "safe value",
            ]);
            expect(Object.getPrototypeOf(result.answers)).toBe(Object.prototype);
        } finally {
            database.close();
        }
    });

    it("replaces Object.prototype keys like constructor on stored requests while preserving original keys in answers", async () => {
        const module = createUserInputModule();
        const database = createUserInputDatabase(module, "user-input-harness-proto-keys");
        await database.ready;

        try {
            const running = module.askHarnessUserInput(
                database.context,
                {
                    agentId,
                    harnessId: "codex_cli",
                    harnessName: "Codex CLI",
                    request: {
                        requestId: "r-proto",
                        questions: [
                            { id: "constructor", header: "Ctor", question: "Constructor value?" },
                            { id: "toString", header: "Str", question: "String value?" },
                            { id: "prototype", header: "Proto", question: "Prototype value?" },
                        ],
                    },
                },
                new AbortController().signal,
            );
            const requestId = await pendingRequestId(module, database.context);
            const stored = await module.get(database.context, agentId, requestId);
            expect(stored!.questions!.map((q) => q.id)).toEqual([
                "question_1",
                "question_2",
                "question_3",
            ]);

            const batchAnswers: Record<string, string> = {};
            batchAnswers[stored!.questions![0]!.id] = "ctor-ans";
            batchAnswers[stored!.questions![1]!.id] = "str-ans";
            batchAnswers[stored!.questions![2]!.id] = "proto-ans";
            await module.answer(database.context, agentId, {
                requestId,
                answers: batchAnswers,
            });

            const result = await running;
            expect(result.cancelled).toBe(false);
            expect(Object.hasOwn(result.answers, "constructor")).toBe(true);
            expect(Object.hasOwn(result.answers, "toString")).toBe(true);
            expect(Object.hasOwn(result.answers, "prototype")).toBe(true);
            expect(result.answers["constructor"]).toEqual(["ctor-ans"]);
            expect(result.answers["toString"]).toEqual(["str-ans"]);
            expect(result.answers["prototype"]).toEqual(["proto-ans"]);
            expect(Object.getPrototypeOf(result.answers)).toBe(Object.prototype);
        } finally {
            database.close();
        }
    });

    it("fails closed without writing to storage when any question sets isSecret: true", async () => {
        const module = createUserInputModule();
        const database = createUserInputDatabase(module, "user-input-harness-secret");
        await database.ready;

        try {
            const result = await module.askHarnessUserInput(
                database.context,
                {
                    agentId,
                    harnessId: "codex_cli",
                    harnessName: "Codex CLI",
                    request: {
                        requestId: "r-secret",
                        questions: [
                            { id: "user", header: "Username", question: "Enter username" },
                            {
                                id: "token",
                                header: "API Token",
                                question: "Enter secret token",
                                isSecret: true,
                            },
                        ],
                    },
                },
                new AbortController().signal,
            );
            expect(result).toEqual({ cancelled: true, answers: {} });
            expect(await module.list(database.context, agentId)).toHaveLength(0);
        } finally {
            database.close();
        }
    });

    it("withdraws without entering wait when aborted during ask() and resolves promptly even if cancel() rejects", async () => {
        const module = createUserInputModule();
        const database = createUserInputDatabase(module, "user-input-harness-abort-races");
        await database.ready;

        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown): void => {
            unhandled.push(reason);
        };
        process.on("unhandledRejection", onUnhandled);

        try {
            // 1. Signal aborts while `this.ask(...)` is in flight: cancels row and skips `wait()`.
            const stopDuringAsk = new AbortController();
            const originalAsk = module.ask.bind(module);
            const waitSpy = vi.spyOn(module, "wait");
            const askSpy = vi.spyOn(module, "ask").mockImplementationOnce(async (...args) => {
                const created = await originalAsk(...args);
                stopDuringAsk.abort();
                return created;
            });

            const askRaceResult = await module.askHarnessUserInput(
                database.context,
                {
                    agentId,
                    harnessId: "codex_cli",
                    harnessName: "Codex CLI",
                    request: {
                        requestId: "r-abort-in-ask",
                        questions: [{ id: "q1", header: "Confirm", question: "Continue?" }],
                    },
                },
                stopDuringAsk.signal,
            );
            expect(askRaceResult).toEqual({ cancelled: true, answers: {} });
            expect(waitSpy).not.toHaveBeenCalled();
            expect(await module.list(database.context, agentId, { status: "pending" })).toEqual([]);
            const rows = await module.list(database.context, agentId, { status: "terminal" });
            expect(rows).toHaveLength(1);
            expect(rows[0]).toMatchObject({ status: "cancelled" });
            askSpy.mockRestore();
            waitSpy.mockRestore();

            // 2. Signal aborts during `this.wait(...)` while `this.cancel(...)` rejects:
            //    must resolve promptly to cancelled with zero hang and zero unhandled rejection.
            const stopWithFailingCancel = new AbortController();
            const cancelSpy = vi
                .spyOn(module, "cancel")
                .mockRejectedValueOnce(new Error("sqlite busy"));

            const running = module.askHarnessUserInput(
                database.context,
                {
                    agentId,
                    harnessId: "claude_code",
                    harnessName: "Claude Code",
                    request: {
                        requestId: "r-cancel-rejects",
                        questions: [{ id: "q1", header: "Retry", question: "Proceed?" }],
                    },
                },
                stopWithFailingCancel.signal,
            );
            const stuckId = await pendingRequestId(module, database.context);
            stopWithFailingCancel.abort();

            await expect(running).resolves.toEqual({ cancelled: true, answers: {} });
            expect(cancelSpy).toHaveBeenCalledTimes(1);
            cancelSpy.mockRestore();

            // Clean up the still-pending row so the abandoned waiter settles cleanly before DB close.
            await module.cancel(database.context, agentId, {
                requestId: stuckId,
                reason: "Test cleanup.",
            });
            await new Promise((resolve) => setTimeout(resolve, 10));
            expect(unhandled).toEqual([]);
        } finally {
            process.off("unhandledRejection", onUnhandled);
            database.close();
        }
    });
});
