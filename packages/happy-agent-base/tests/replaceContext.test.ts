import { Type } from "@sinclair/typebox";
import type {
    SessionAssistantMessage,
    SessionEvent,
    SessionMessage,
} from "@slopus/happy-providers";
import { createRootContext, type Context } from "@steve.kite/stdlib";
import { describe, expect, it, vi } from "vitest";

import {
    agentStorageTransaction,
    withAgentStorageTransaction,
    type AgentStorageTransactionContext,
} from "../sources/AgentContexts.js";
import {
    AGENT_BASE_PENDING_KEY,
    AgentBase,
    AgentBusyError,
    AgentKV,
    AgentProviders,
    AgentStorage,
    AgentSystemLocal,
    AgentSystemRef,
    agentId,
    defineAgentTool,
    withAgentDatabase,
    type AgentDatabase,
    type AgentModule,
    type AgentRecord,
    type AgentStorageLock,
} from "../sources/index.js";
import { databaseBackends } from "./gym/databaseBackends.js";
import {
    InMemoryAgentStorage,
    inMemoryStorageLock,
    providersOf,
    queued,
    textTurn,
    user,
    userRecord,
} from "./gym/fixtures.js";
import { InMemoryPersistence } from "./gym/InMemoryPersistence.js";
import { ScriptedProvider } from "./gym/ScriptedProvider.js";

const ctx = createRootContext().named("happy-agent-base-replace-context");

vi.setConfig({ testTimeout: 30_000 });

function assistant(text: string): SessionAssistantMessage {
    return { role: "assistant", content: [{ type: "text", text }] };
}

function lock(): (ctx: Context) => Promise<AgentStorageLock> {
    return inMemoryStorageLock();
}

function toolCallTurn(callId: string, name: string): SessionEvent[] {
    return [
        { type: "toolcall_start", callId, name },
        { type: "toolcall_end", callId, arguments: "{}" },
        { type: "done", state: "tool_call", tokens: { input: 1, output: 1 } },
    ];
}

function messageTexts(messages: readonly SessionMessage[]): readonly string[] {
    return messages.map((message) => {
        if (message.role === "user" || message.role === "system") {
            const text = message.content
                .filter((block) => block.type === "text")
                .map((block) => block.text)
                .join("");
            return `${message.role}:${text}`;
        }
        if (message.role === "assistant") {
            const text = message.content
                .map((block) => (block.type === "text" ? block.text : `[${block.type}]`))
                .join("");
            return `assistant:${text}`;
        }
        if (message.role === "tool") {
            const text = message.content
                .filter((block) => block.type === "text")
                .map((block) => block.text)
                .join("");
            return `tool:${message.callId}:${text}`;
        }
        return message.role;
    });
}

describe.each(databaseBackends)("Agent.replaceContext durability ($label)", ({ open }) => {
    it("persists truncated messages across AgentSystemLocal close and reopen and clears stale history state", async () => {
        const { close, database } = await open();
        const provider1 = new ScriptedProvider([textTurn("reply 1"), textTurn("reply 2")]);
        const observedTokens: (number | undefined)[] = [];
        let retainedHistoryKV: AgentKV | undefined;
        let historyMarkerOnTurn3: unknown = "unset";

        const moduleFactory = (): AgentModule => ({
            name: "history-observer",
            beforeStart: () => ({
                beforeTurnTransact: async (hookCtx, scope, turn) => {
                    observedTokens.push(turn.contextTokens);
                    if (observedTokens.length === 1) {
                        retainedHistoryKV = scope.historyKV;
                        await scope.historyKV.write(hookCtx, "epoch", "turn-1");
                    } else if (observedTokens.length === 3) {
                        historyMarkerOnTurn3 = await scope.historyKV.read(hookCtx, "epoch");
                    }
                },
            }),
        });

        const system1 = await AgentSystemLocal.create(
            ctx,
            new AgentStorage({ acquireLock: lock(), database }),
            {
                providers: providersOf(provider1),
                provider: "scripted",
                models: [],
                modules: [moduleFactory()],
            },
        );

        let id!: string;
        try {
            const agent = await system1.create(ctx, {});
            id = agent.id;
            const turn2MessageId = "r12345678901234567890124";

            await agent.send(ctx, user("turn 1"));
            await agent.waitForIdle();
            await agent.send(ctx, user("turn 2"), { id: turn2MessageId });
            await agent.waitForIdle();

            expect(observedTokens).toEqual([undefined, 2]);

            const truncated: SessionMessage[] = [user("turn 1"), assistant("reply 1")];
            await agent.replaceContext(ctx, truncated);

            // Old historyKV handle is expired once the replacement commits.
            await expect(retainedHistoryKV!.write(ctx, "stale", "nope")).rejects.toThrow("ended");

            await system1.close(ctx);

            // Reopen a completely fresh system over the same database.
            const provider2 = new ScriptedProvider([textTurn("reply 2 revised")]);
            const system2 = await AgentSystemLocal.create(
                ctx,
                new AgentStorage({ acquireLock: lock(), database }),
                {
                    providers: providersOf(provider2),
                    provider: "scripted",
                    models: [],
                    modules: [moduleFactory()],
                },
            );
            try {
                const reloaded = await system2.resolve(ctx, id);
                // Reusing the deleted turn 2 message ID works because history replacement cleared
                // the superseded user-record deduplication key.
                const acceptance = await reloaded.send(ctx, user("turn 2 revised"), {
                    id: turn2MessageId,
                });
                expect(acceptance.accepted).toBe("created");
                await reloaded.waitForIdle();

                expect(messageTexts(provider2.sessions[0]!.requests[0]!.context.messages)).toEqual([
                    "user:turn 1",
                    "assistant:reply 1",
                    "user:turn 2 revised",
                ]);
                // Context token measurement and historyKV were cleared by replaceContext.
                expect(observedTokens).toEqual([undefined, 2, undefined]);
                expect(historyMarkerOnTurn3).toBeUndefined();
            } finally {
                await system2.close(ctx);
            }
        } finally {
            await close();
        }
    });

    it("rewinds cleanly to an empty context (messages: []) and survives reload", async () => {
        const { close, database } = await open();
        const provider1 = new ScriptedProvider([textTurn("old reply")]);
        const storage1 = new AgentStorage({ acquireLock: lock(), database });
        const system1 = await AgentSystemLocal.create(ctx, storage1, {
            providers: providersOf(provider1),
            provider: "scripted",
            models: [],
        });

        try {
            const agent = await system1.create(ctx, {});
            await agent.send(ctx, user("turn 0"));
            await agent.waitForIdle();

            await agent.replaceContext(ctx, []);
            expect(await storage1.persistence(agent.id).load(ctx)).toEqual([]);
            await system1.close(ctx);

            const provider2 = new ScriptedProvider([textTurn("fresh reply")]);
            const system2 = await AgentSystemLocal.create(
                ctx,
                new AgentStorage({ acquireLock: lock(), database }),
                {
                    providers: providersOf(provider2),
                    provider: "scripted",
                    models: [],
                },
            );
            try {
                const reloaded = await system2.resolve(ctx, agent.id);
                await reloaded.send(ctx, user("fresh start"));
                await reloaded.waitForIdle();

                expect(messageTexts(provider2.sessions[0]!.requests[0]!.context.messages)).toEqual([
                    "user:fresh start",
                ]);
            } finally {
                await system2.close(ctx);
            }
        } finally {
            await close();
        }
    });

    it("does not mutate in-memory messages or session when an outer transaction rolls back", async () => {
        const { close, database } = await open();
        const provider = new ScriptedProvider([textTurn("reply 1"), textTurn("reply 2")]);
        const system = await AgentSystemLocal.create(
            ctx,
            new AgentStorage({ acquireLock: lock(), database }),
            {
                providers: providersOf(provider),
                provider: "scripted",
                models: [],
            },
        );

        try {
            const agent = await system.create(ctx, {});
            await agent.send(ctx, user("turn 1"));
            await agent.waitForIdle();
            const originalSession = provider.sessions[0]!;

            const rootCtx = withAgentDatabase(ctx, database);
            await expect(
                rootCtx.inTx(async (txCtx) => {
                    await agent.replaceContext(txCtx, [], { resetSession: true });
                    throw new Error("rollback replaceContext");
                }),
            ).rejects.toThrow("rollback replaceContext");

            // Session was NOT destroyed and original history is intact.
            expect(originalSession.destroyed).toBe(false);
            expect(originalSession.destroyCalls).toBe(0);

            await agent.send(ctx, user("turn 2"));
            await agent.waitForIdle();

            expect(provider.sessions).toHaveLength(1);
            expect(provider.sessions[0]).toBe(originalSession);
            expect(messageTexts(originalSession.requests[1]!.context.messages)).toEqual([
                "user:turn 1",
                "assistant:reply 1",
                "user:turn 2",
            ]);
        } finally {
            await system.close(ctx);
            await close();
        }
    });

    it("commits replaceContext and send atomically inside one outer transaction", async () => {
        const { close, database } = await open();
        const provider = new ScriptedProvider([
            textTurn("reply 1"),
            textTurn("reply 2"),
            textTurn("reply 2b"),
        ]);
        const system = await AgentSystemLocal.create(
            ctx,
            new AgentStorage({ acquireLock: lock(), database }),
            {
                providers: providersOf(provider),
                provider: "scripted",
                models: [],
            },
        );

        try {
            const agent = await system.create(ctx, {});
            await agent.send(ctx, user("turn 1"));
            await agent.waitForIdle();
            await agent.send(ctx, user("turn 2"));
            await agent.waitForIdle();

            const rootCtx = withAgentDatabase(ctx, database);
            await rootCtx.inTx(async (txCtx) => {
                await system.replaceContext(
                    txCtx,
                    agent.id,
                    [user("turn 1"), assistant("reply 1")],
                    {
                        resetSession: true,
                    },
                );
                await system.send(txCtx, agent.id, user("turn 2b"));
            });
            await agent.waitForIdle();

            expect(provider.sessions).toHaveLength(2);
            expect(provider.sessions[0]!.destroyed).toBe(true);
            expect(messageTexts(provider.sessions[1]!.requests[0]!.context.messages)).toEqual([
                "user:turn 1",
                "assistant:reply 1",
                "user:turn 2b",
            ]);
        } finally {
            await system.close(ctx);
            await close();
        }
    });

    it("serializes concurrent replaceContext() and send() without interleaving or corruption", async () => {
        const { close, database } = await open();
        const provider = new ScriptedProvider([
            textTurn("reply 1"),
            textTurn("reply 2"),
            textTurn("after rewind"),
            textTurn("after send-first"),
        ]);
        const system = await AgentSystemLocal.create(
            ctx,
            new AgentStorage({ acquireLock: lock(), database }),
            {
                providers: providersOf(provider),
                provider: "scripted",
                models: [],
            },
        );

        try {
            const agent = await system.create(ctx, {});
            await agent.send(ctx, user("turn 1"));
            await agent.waitForIdle();
            await agent.send(ctx, user("turn 2"));
            await agent.waitForIdle();

            // Order 1: replaceContext starts first, send starts immediately after.
            const replaceFirst = agent.replaceContext(ctx, [user("turn 1"), assistant("reply 1")]);
            const sendSecond = agent.send(ctx, user("turn 2b"));
            const [r1, s1] = await Promise.allSettled([replaceFirst, sendSecond]);
            expect(r1.status).toBe("fulfilled");
            expect(s1.status).toBe("fulfilled");
            await agent.waitForIdle();

            expect(messageTexts(provider.sessions[0]!.requests[2]!.context.messages)).toEqual([
                "user:turn 1",
                "assistant:reply 1",
                "user:turn 2b",
            ]);

            // Order 2: send starts first, replaceContext starts immediately after.
            const sendFirst = agent.send(ctx, user("turn 3"));
            const replaceSecond = agent.replaceContext(ctx, []);
            const [s2, r2] = await Promise.allSettled([sendFirst, replaceSecond]);
            expect(s2.status).toBe("fulfilled");
            expect(r2.status).toBe("rejected");
            expect((r2 as PromiseRejectedResult).reason).toBeInstanceOf(AgentBusyError);
            await agent.waitForIdle();

            expect(messageTexts(provider.sessions[0]!.requests[3]!.context.messages)).toEqual([
                "user:turn 1",
                "assistant:reply 1",
                "user:turn 2b",
                "assistant:after rewind",
                "user:turn 3",
            ]);
        } finally {
            await system.close(ctx);
            await close();
        }
    });

    it("defers start(), compact(), and close() racing replaceContext(txCtx) until outer inTx commits or rolls back", async () => {
        // Subcase A: commit with start() + compact() racing inside open inTx.
        {
            const { close, database } = await open();
            const provider = new ScriptedProvider([textTurn("reply 1"), textTurn("reply 2")]);
            let loopStarts = 0;
            const settlementErrors: string[] = [];
            const observer: AgentModule = {
                name: "tx-race-observer",
                beforeStart: () => ({
                    beforeAgentLoop: () => {
                        loopStarts += 1;
                    },
                    afterAgentSettled: (_hookCtx, _scope, settlement) => {
                        if (settlement.error !== undefined) {
                            settlementErrors.push(settlement.error);
                        }
                    },
                }),
            };
            const system = await AgentSystemLocal.create(
                ctx,
                new AgentStorage({ acquireLock: lock(), database }),
                {
                    providers: providersOf(provider),
                    provider: "scripted",
                    models: [],
                    modules: [observer],
                },
            );
            try {
                const agent = await system.create(ctx, {});
                await agent.send(ctx, user("turn 1"));
                await agent.waitForIdle();
                await agent.send(ctx, user("turn 2"));
                await agent.waitForIdle();

                const session = provider.sessions[0]!;
                session.compactionResults = [
                    {
                        status: "completed",
                        preservedMessages: [],
                        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
                        context: { instructions: "", messages: [user("compacted")] },
                    },
                ];
                const loopsBeforeTx = loopStarts;
                let loopsInsideTx = -1;

                const rootCtx = withAgentDatabase(ctx, database);
                await rootCtx.inTx(async (txCtx) => {
                    await agent.replaceContext(txCtx, [user("turn 1"), assistant("reply 1")]);
                    agent.start();
                    await agent.compact(ctx);
                    await Promise.resolve();
                    await Promise.resolve();
                    loopsInsideTx = loopStarts - loopsBeforeTx;
                });
                await agent.waitForIdle();

                expect(loopsInsideTx).toBe(0);
                expect(settlementErrors).toEqual([]);
                expect(session.compactions).toHaveLength(1);
                expect(messageTexts(session.compactions[0]!.context.messages)).toEqual([
                    "user:turn 1",
                    "assistant:reply 1",
                ]);
            } finally {
                await system.close(ctx);
                await close();
            }
        }

        // Subcase B: rollback with start() + compact() racing inside open inTx.
        {
            const { close, database } = await open();
            const provider = new ScriptedProvider([textTurn("reply 1")]);
            let loopStarts = 0;
            const settlementErrors: string[] = [];
            const observer: AgentModule = {
                name: "tx-rollback-observer",
                beforeStart: () => ({
                    beforeAgentLoop: () => {
                        loopStarts += 1;
                    },
                    afterAgentSettled: (_hookCtx, _scope, settlement) => {
                        if (settlement.error !== undefined) {
                            settlementErrors.push(settlement.error);
                        }
                    },
                }),
            };
            const system = await AgentSystemLocal.create(
                ctx,
                new AgentStorage({ acquireLock: lock(), database }),
                {
                    providers: providersOf(provider),
                    provider: "scripted",
                    models: [],
                    modules: [observer],
                },
            );
            try {
                const agent = await system.create(ctx, {});
                await agent.send(ctx, user("turn 1"));
                await agent.waitForIdle();

                const session = provider.sessions[0]!;
                session.compactionResults = [
                    {
                        status: "completed",
                        preservedMessages: [],
                        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
                        context: { instructions: "", messages: [user("compacted")] },
                    },
                ];
                const loopsBeforeTx = loopStarts;
                let loopsInsideTx = -1;

                const rootCtx = withAgentDatabase(ctx, database);
                await expect(
                    rootCtx.inTx(async (txCtx) => {
                        await agent.replaceContext(txCtx, []);
                        agent.start();
                        await agent.compact(ctx);
                        await Promise.resolve();
                        await Promise.resolve();
                        loopsInsideTx = loopStarts - loopsBeforeTx;
                        throw new Error("rollback racing start/compact");
                    }),
                ).rejects.toThrow("rollback racing start/compact");
                await agent.waitForIdle();

                expect(loopsInsideTx).toBe(0);
                expect(settlementErrors).toEqual([]);
                expect(session.compactions).toHaveLength(1);
                // Compaction ran against the untouched pre-rollback history.
                expect(messageTexts(session.compactions[0]!.context.messages)).toEqual([
                    "user:turn 1",
                    "assistant:reply 1",
                ]);
                // Ownership was cleanly released on rollback, so subsequent replaceContext works.
                await agent.replaceContext(ctx, []);
            } finally {
                await system.close(ctx);
                await close();
            }
        }

        // Subcase C: close() racing replaceContext(txCtx) waits for commit and for rollback.
        for (const shouldRollback of [false, true]) {
            const { close, database } = await open();
            const provider = new ScriptedProvider([textTurn("reply 1")]);
            const storage = new AgentStorage({ acquireLock: lock(), database });
            const system = await AgentSystemLocal.create(ctx, storage, {
                providers: providersOf(provider),
                provider: "scripted",
                models: [],
            });
            try {
                const agent = await system.create(ctx, {});
                await agent.send(ctx, user("turn 1"));
                await agent.waitForIdle();
                const session = provider.sessions[0]!;

                let closeResolved = false;
                let closeResolvedDuringTx = false;
                let destroyedDuringTx = false;
                let closing!: Promise<void>;

                const rootCtx = withAgentDatabase(ctx, database);
                const txPromise = rootCtx.inTx(async (txCtx) => {
                    await agent.replaceContext(txCtx, [user("replaced")]);
                    closing = agent.close().then(() => {
                        closeResolved = true;
                    });
                    await Promise.resolve();
                    await Promise.resolve();
                    closeResolvedDuringTx = closeResolved;
                    destroyedDuringTx = session.destroyed;
                    if (shouldRollback) throw new Error("rollback before close");
                });
                if (shouldRollback) {
                    await expect(txPromise).rejects.toThrow("rollback before close");
                } else {
                    await txPromise;
                }
                expect(closeResolvedDuringTx).toBe(false);
                expect(destroyedDuringTx).toBe(false);

                await closing;
                expect(session.destroyed).toBe(true);
                const records = await storage.persistence(agent.id).load(ctx);
                expect(records.length).toBe(shouldRollback ? 2 : 1);
            } finally {
                await system.close(ctx);
                await close();
            }
        }
    });

    it("rejects concurrent or repeated replaceContext() calls inside one inTx without duplicate records", async () => {
        const { close, database } = await open();
        const provider = new ScriptedProvider([textTurn("reply 1")]);
        const storage = new AgentStorage({ acquireLock: lock(), database });
        const system = await AgentSystemLocal.create(ctx, storage, {
            providers: providersOf(provider),
            provider: "scripted",
            models: [],
        });

        try {
            const agent = await system.create(ctx, {});
            await agent.send(ctx, user("turn 1"));
            await agent.waitForIdle();

            const rootCtx = withAgentDatabase(ctx, database);
            let settled!: readonly PromiseSettledResult<void>[];
            let sequentialError: unknown;
            await rootCtx.inTx(async (txCtx) => {
                settled = await Promise.allSettled([
                    agent.replaceContext(txCtx, [user("winner")]),
                    agent.replaceContext(txCtx, [user("loser")]),
                ]);
                try {
                    await agent.replaceContext(txCtx, [user("second")]);
                } catch (error: unknown) {
                    sequentialError = error;
                }
            });

            expect(settled[0]!.status).toBe("fulfilled");
            expect(settled[1]!.status).toBe("rejected");
            expect((settled[1] as PromiseRejectedResult).reason).toBeInstanceOf(AgentBusyError);
            expect(sequentialError).toBeInstanceOf(AgentBusyError);

            const records = await storage.persistence(agent.id).load(ctx);
            expect(records).toHaveLength(1);
            expect(records[0]!.type).toBe("compaction");
            if (records[0]!.type === "compaction") {
                expect(messageTexts(records[0]!.messages)).toEqual(["user:winner"]);
            }
        } finally {
            await system.close(ctx);
            await close();
        }
    });

    it("clones synchronously in AgentSystemLocal.replaceContext() and rejects malformed input without restoring cold agents", async () => {
        const { close, database } = await open();
        const provider1 = new ScriptedProvider([textTurn("reply 1")]);
        const system1 = await AgentSystemLocal.create(
            ctx,
            new AgentStorage({ acquireLock: lock(), database }),
            {
                providers: providersOf(provider1),
                provider: "scripted",
                models: [],
            },
        );
        let coldId!: string;
        try {
            const created = await system1.create(ctx, {});
            coldId = created.id;
            await created.send(ctx, user("initial"));
            await created.waitForIdle();
        } finally {
            await system1.close(ctx);
        }

        const restoredAgents: string[] = [];
        const restoreSpy: AgentModule = {
            name: "restore-spy",
            beforeStart: () => ({
                agentRestoredTransact: (_hookCtx, _scope, agent) => {
                    restoredAgents.push(agent.id);
                },
            }),
        };
        const provider2 = new ScriptedProvider([textTurn("reply 2")]);
        const system2 = await AgentSystemLocal.create(
            ctx,
            new AgentStorage({ acquireLock: lock(), database }),
            {
                providers: providersOf(provider2),
                provider: "scripted",
                models: [],
                modules: [restoreSpy],
            },
        );

        try {
            // Malformed input rejects before resolving/restoring the cold agent.
            await expect(
                system2.replaceContext(ctx, coldId, [
                    { role: "bogus" } as unknown as SessionMessage,
                ]),
            ).rejects.toThrow();
            expect(restoredAgents).toEqual([]);

            // Synchronous caller mutation immediately after system.replaceContext() cannot corrupt history.
            const mutableBlock = { type: "text" as const, text: "captured" };
            const mutableMessages: SessionMessage[] = [{ role: "user", content: [mutableBlock] }];
            const replacing = system2.replaceContext(ctx, coldId, mutableMessages);
            mutableBlock.text = "mutated immediately";
            mutableMessages.push(user("extra"));
            await replacing;

            expect(restoredAgents).toEqual([coldId]);

            const reloaded = await system2.resolve(ctx, coldId);
            await reloaded.send(ctx, user("next"));
            await reloaded.waitForIdle();
            expect(messageTexts(provider2.sessions[0]!.requests[0]!.context.messages)).toEqual([
                "user:captured",
                "user:next",
            ]);
        } finally {
            await system2.close(ctx);
            await close();
        }
    });

    it("drains rollback cleanup inside the DB FIFO lock so a queued inTx replaceContext succeeds cleanly", async () => {
        for (const withAsyncPriorRollback of [false, true]) {
            const { close, database } = await open();
            const provider = new ScriptedProvider([textTurn("reply 1"), textTurn("reply 2")]);
            const storage = new AgentStorage({ acquireLock: lock(), database });
            const system = await AgentSystemLocal.create(ctx, storage, {
                providers: providersOf(provider),
                provider: "scripted",
                models: [],
            });
            try {
                const agent = await system.create(ctx, {});
                await agent.send(ctx, user("turn 1"));
                await agent.waitForIdle();

                const rootCtx = withAgentDatabase(ctx, database);
                let tx1Inside!: () => void;
                const tx1Entered = new Promise<void>((resolve) => {
                    tx1Inside = resolve;
                });
                let releaseTx1!: () => void;
                const tx1Gate = new Promise<void>((resolve) => {
                    releaseTx1 = resolve;
                });

                const tx1 = rootCtx.inTx(async (txCtx1) => {
                    if (withAsyncPriorRollback) {
                        agentStorageTransaction(txCtx1)!.afterRollback(async () => {
                            await new Promise((resolve) => setTimeout(resolve, 10));
                        });
                    }
                    await agent.replaceContext(txCtx1, [user("aborted replacement")]);
                    tx1Inside();
                    await tx1Gate;
                    throw new Error("tx1 rollback");
                });

                await tx1Entered;
                // Queue tx2 directly behind tx1 on the database FIFO before tx1 rolls back.
                const tx2 = rootCtx.inTx(async (txCtx2) => {
                    await agent.replaceContext(txCtx2, [user("queued replacement")]);
                });
                releaseTx1();

                await expect(tx1).rejects.toThrow("tx1 rollback");
                await expect(tx2).resolves.toBeUndefined();

                await agent.send(ctx, user("after queued replacement"));
                await agent.waitForIdle();
                expect(messageTexts(provider.sessions[0]!.requests[1]!.context.messages)).toEqual([
                    "user:queued replacement",
                    "user:after queued replacement",
                ]);
            } finally {
                await system.close(ctx);
                await close();
            }
        }
    });

    it("releases ownership inside the DB FIFO lock when a standalone replaceContext() rolls back ahead of a queued replacement", async () => {
        for (const queueSecondViaInTx of [false, true]) {
            const { close, database } = await open();
            const storage = new AgentStorage({ acquireLock: lock(), database });
            await storage.migrate(ctx, []);
            const rawPersistence = storage.persistence("standalone-rollback-fifo");
            let entered!: () => void;
            const firstEntered = new Promise<void>((resolve) => {
                entered = resolve;
            });
            let release!: () => void;
            const firstGate = new Promise<void>((resolve) => {
                release = resolve;
            });
            let failOnce = true;
            const clearRecords = rawPersistence.clearRecords.bind(rawPersistence);
            rawPersistence.clearRecords = async (txCtx) => {
                if (failOnce) {
                    failOnce = false;
                    entered();
                    await firstGate;
                    throw new Error("simulated standalone rollback");
                }
                await clearRecords(txCtx);
            };

            const provider = new ScriptedProvider([textTurn("reply 1"), textTurn("reply 2")]);
            const agent = await AgentBase.create(ctx, {
                id: "standalone-rollback-fifo",
                providers: providersOf(provider),
                provider: "scripted",
                persistence: rawPersistence,
            });
            try {
                await agent.send(ctx, user("turn 1"));
                await agent.waitForIdle();

                const rootCtx = withAgentDatabase(ctx, database);
                let first!: Promise<void>;
                let second!: Promise<void>;
                if (queueSecondViaInTx) {
                    first = agent.replaceContext(ctx, [user("first attempt")]);
                    await firstEntered;
                    second = rootCtx.inTx(async (txCtx2) => {
                        await agent.replaceContext(txCtx2, [user("second attempt")]);
                    });
                } else {
                    first = agent.replaceContext(ctx, [user("first attempt")]);
                    second = agent.replaceContext(ctx, [user("second attempt")]);
                    await firstEntered;
                }
                release();

                await expect(first).rejects.toThrow("simulated standalone rollback");
                await expect(second).resolves.toBeUndefined();

                await agent.send(ctx, user("after standalone retry"));
                await agent.waitForIdle();
                expect(messageTexts(provider.sessions[0]!.requests[1]!.context.messages)).toEqual([
                    "user:second attempt",
                    "user:after standalone retry",
                ]);
            } finally {
                await agent.close();
                await close();
            }
        }
    });

    it("queues deferred start()/compact() cleanly behind an active inTx when replaceContext(txCtx) fails inside the transaction", async () => {
        for (const catchFailureInsideTx of [true, false]) {
            const { close, database } = await open();
            const storage = new AgentStorage({ acquireLock: lock(), database });
            await storage.migrate(ctx, []);
            const rawPersistence = storage.persistence("tx-fail-deferred-start");
            let entered!: () => void;
            const stageEntered = new Promise<void>((resolve) => {
                entered = resolve;
            });
            let release!: () => void;
            const stageGate = new Promise<void>((resolve) => {
                release = resolve;
            });
            let failOnce = true;
            const clearRecords = rawPersistence.clearRecords.bind(rawPersistence);
            rawPersistence.clearRecords = async (txCtx) => {
                if (failOnce) {
                    failOnce = false;
                    entered();
                    await stageGate;
                    throw new Error("stage failure inside inTx");
                }
                await clearRecords(txCtx);
            };

            const provider = new ScriptedProvider([textTurn("reply 1")]);
            const settlementErrors: string[] = [];
            const agent = await AgentBase.create(ctx, {
                id: "tx-fail-deferred-start",
                providers: providersOf(provider),
                provider: "scripted",
                persistence: rawPersistence,
                hooks: {
                    afterAgentSettled: (_hookCtx, settlement) => {
                        if (settlement.error !== undefined) {
                            settlementErrors.push(settlement.error);
                        }
                    },
                },
            });
            try {
                await agent.send(ctx, user("turn 1"));
                await agent.waitForIdle();
                const session = provider.sessions[0]!;
                session.compactionResults = [
                    {
                        status: "completed",
                        preservedMessages: [],
                        usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
                        context: { instructions: "", messages: [user("compacted")] },
                    },
                ];

                const rootCtx = withAgentDatabase(ctx, database);
                const txPromise = rootCtx.inTx(async (txCtx) => {
                    const replacing = agent.replaceContext(txCtx, []);
                    await stageEntered;
                    // Queue deferred start/compact while replaceContext holds ownership inside inTx.
                    agent.start();
                    await agent.compact(ctx);
                    release();
                    if (catchFailureInsideTx) {
                        await expect(replacing).rejects.toThrow("stage failure inside inTx");
                    } else {
                        await replacing;
                    }
                });
                if (catchFailureInsideTx) {
                    await txPromise;
                } else {
                    await expect(txPromise).rejects.toThrow("stage failure inside inTx");
                }
                await agent.waitForIdle();

                expect(settlementErrors).toEqual([]);
                expect(session.compactions).toHaveLength(1);
                expect(messageTexts(session.compactions[0]!.context.messages)).toEqual([
                    "user:turn 1",
                    "assistant:reply 1",
                ]);
            } finally {
                await agent.close();
                await close();
            }
        }
    });

    it("does not hold the DB FIFO lock across slow session.destroy() in replaceContext(txCtx, ..., { resetSession: true }), while next turn and close() still await teardown", async () => {
        // Subcase A: unrelated concurrent inTx completes while slow destroy() is pending, and
        // the next turn on the SAME agent waits for old session destruction before opening a new one.
        {
            const { close, database } = await open();
            const provider = new ScriptedProvider([
                textTurn("agentA reply 1"),
                textTurn("agentA reply 2"),
            ]);
            const system = await AgentSystemLocal.create(
                ctx,
                new AgentStorage({ acquireLock: lock(), database }),
                {
                    providers: providersOf(provider),
                    provider: "scripted",
                    models: [],
                },
            );
            let releaseDestroy!: () => void;
            const destroyGate = new Promise<void>((resolve) => {
                releaseDestroy = resolve;
            });
            try {
                const agentA = await system.create(ctx, {});
                const agentB = await system.create(ctx, {});
                await agentA.send(ctx, user("turn 1"));
                await agentA.waitForIdle();
                expect(provider.sessions).toHaveLength(1);
                const oldSession = provider.sessions[0]!;

                let markDestroyEntered!: () => void;
                const destroyEntered = new Promise<void>((resolve) => {
                    markDestroyEntered = resolve;
                });
                const originalDestroy = oldSession.destroy.bind(oldSession);
                oldSession.destroy = async () => {
                    markDestroyEntered();
                    await destroyGate;
                    await originalDestroy();
                };

                // Outer inTx commits and releases the DB FIFO lock immediately without awaiting slow destroy().
                const rootCtx = withAgentDatabase(ctx, database);
                await rootCtx.inTx(async (txCtx) => {
                    await agentA.replaceContext(txCtx, [user("rewound")], { resetSession: true });
                });
                await destroyEntered;
                expect(oldSession.destroyed).toBe(false);

                // Unrelated DB transaction on agentB runs and commits immediately while destroy() is still pending!
                await rootCtx.inTx(async (txCtx) => {
                    await agentB.replaceContext(txCtx, [user("unrelated tx succeeded")]);
                });

                // Next turn on agentA MUST wait for oldSession.destroy() before creating a new session.
                await agentA.send(ctx, user("turn 2 after reset"));
                await new Promise((resolve) => setTimeout(resolve, 40));
                expect(provider.sessions).toHaveLength(1);
                expect(oldSession.destroyed).toBe(false);

                releaseDestroy();
                await agentA.waitForIdle();
                expect(oldSession.destroyed).toBe(true);
                expect(provider.sessions).toHaveLength(2);
                expect(messageTexts(provider.sessions[1]!.requests[0]!.context.messages)).toEqual([
                    "user:rewound",
                    "user:turn 2 after reset",
                ]);
            } finally {
                releaseDestroy();
                await system.close(ctx);
                await close();
            }
        }

        // Subcase B: agent.close() waits for an in-flight slow session.destroy() before resolving.
        {
            const { close, database } = await open();
            const provider = new ScriptedProvider([textTurn("reply 1")]);
            const system = await AgentSystemLocal.create(
                ctx,
                new AgentStorage({ acquireLock: lock(), database }),
                {
                    providers: providersOf(provider),
                    provider: "scripted",
                    models: [],
                },
            );
            let releaseDestroy!: () => void;
            const destroyGate = new Promise<void>((resolve) => {
                releaseDestroy = resolve;
            });
            try {
                const agent = await system.create(ctx, {});
                await agent.send(ctx, user("turn 1"));
                await agent.waitForIdle();
                const oldSession = provider.sessions[0]!;

                let markDestroyEntered!: () => void;
                const destroyEntered = new Promise<void>((resolve) => {
                    markDestroyEntered = resolve;
                });
                const originalDestroy = oldSession.destroy.bind(oldSession);
                oldSession.destroy = async () => {
                    markDestroyEntered();
                    await destroyGate;
                    await originalDestroy();
                };

                const rootCtx = withAgentDatabase(ctx, database);
                await rootCtx.inTx(async (txCtx) => {
                    await agent.replaceContext(txCtx, [], { resetSession: true });
                });
                await destroyEntered;

                let closeFinished = false;
                const closing = agent.close().then(() => {
                    closeFinished = true;
                });
                await new Promise((resolve) => setTimeout(resolve, 40));
                expect(closeFinished).toBe(false);
                expect(oldSession.destroyed).toBe(false);

                releaseDestroy();
                await closing;
                expect(closeFinished).toBe(true);
                expect(oldSession.destroyed).toBe(true);
            } finally {
                releaseDestroy();
                await system.close(ctx);
                await close();
            }
        }
    });
});

describe("AgentBase.replaceContext guards, options, validation, and refs", () => {
    it("preserves the live BaseSession by default and destroys it when resetSession is true", async () => {
        const persistence = new InMemoryPersistence();
        const provider = new ScriptedProvider([
            textTurn("reply 1"),
            textTurn("reply 2"),
            textTurn("reply 3"),
        ]);
        const agent = await AgentBase.create(ctx, {
            id: "session-reset",
            providers: providersOf(provider),
            provider: "scripted",
            persistence,
        });

        await agent.send(ctx, user("turn 1"));
        await agent.waitForIdle();
        const firstSession = provider.sessions[0]!;
        expect(provider.sessions).toHaveLength(1);

        // Default (resetSession omitted / false) keeps the exact live BaseSession warm.
        await agent.replaceContext(ctx, [user("kept")]);
        expect(firstSession.destroyed).toBe(false);
        expect(firstSession.destroyCalls).toBe(0);

        await agent.send(ctx, user("turn 2"));
        await agent.waitForIdle();
        expect(provider.sessions).toHaveLength(1);
        expect(provider.sessions[0]).toBe(firstSession);
        expect(messageTexts(firstSession.requests[1]!.context.messages)).toEqual([
            "user:kept",
            "user:turn 2",
        ]);

        // resetSession: true destroys the live session immediately and opens a fresh one next turn.
        await agent.replaceContext(ctx, [user("kept again")], { resetSession: true });
        expect(firstSession.destroyed).toBe(true);
        expect(firstSession.destroyCalls).toBe(1);

        await agent.send(ctx, user("turn 3"));
        await agent.waitForIdle();
        expect(provider.sessions).toHaveLength(2);
        expect(provider.sessions[1]).not.toBe(firstSession);
        expect(messageTexts(provider.sessions[1]!.requests[0]!.context.messages)).toEqual([
            "user:kept again",
            "user:turn 3",
        ]);

        await agent.close();
    });

    it("clones caller-supplied messages defensively so later mutations cannot corrupt history", async () => {
        const persistence = new InMemoryPersistence();
        const provider = new ScriptedProvider([textTurn("ok")]);
        const agent = await AgentBase.create(ctx, {
            id: "clone-guard",
            providers: providersOf(provider),
            provider: "scripted",
            persistence,
        });

        const mutableBlock = { type: "text" as const, text: "original" };
        const mutableMessages: SessionMessage[] = [{ role: "user", content: [mutableBlock] }];

        const replacing = agent.replaceContext(ctx, mutableMessages);
        // Mutate BOTH synchronously before await and after await.
        mutableBlock.text = "mutated synchronously";
        mutableMessages.push(user("sneaky"));
        await replacing;
        mutableBlock.text = "mutated after resolve";

        await agent.send(ctx, user("next"));
        await agent.waitForIdle();

        expect(messageTexts(provider.sessions[0]!.requests[0]!.context.messages)).toEqual([
            "user:original",
            "user:next",
        ]);
        await agent.close();
    });

    it("rejects malformed messages before touching persistence", async () => {
        const persistence = new InMemoryPersistence([userRecord("existing")]);
        const provider = new ScriptedProvider([]);
        const agent = await AgentBase.load(ctx, {
            id: "validation",
            providers: providersOf(provider),
            provider: "scripted",
            persistence,
        });

        const malformedCases: unknown[] = [
            null,
            "not-an-array",
            [{ role: "bogus", content: [] }],
            [{ role: "user", content: "not-blocks" }],
            [{ role: "user", content: [{ type: "tool_call_request", name: "refresh" }] }],
            [{ role: "system", content: [{ type: "tool_call_request", name: "refresh" }] }],
            [{ role: "assistant", content: [{ type: "tool_call", name: "x" }] }],
            [{ role: "tool", callId: "", content: [] }],
            [
                {
                    role: "assistant",
                    content: [
                        {
                            type: "tool_call",
                            callId: "c1",
                            name: "x",
                            arguments: "{}",
                            vendor: BigInt(1),
                        },
                    ],
                },
            ],
        ];

        for (const bad of malformedCases) {
            await expect(
                agent.replaceContext(ctx, bad as readonly SessionMessage[]),
            ).rejects.toThrow();
        }
        // Durable records are 100% untouched.
        expect(persistence.records).toEqual([userRecord("existing")]);
        await agent.close();
    });

    it("rejects an outer storage transaction lacking afterRollback without leaking ownership or wedging close()", async () => {
        const persistence = new InMemoryPersistence([userRecord("existing")]);
        const agent = await AgentBase.load(ctx, {
            id: "missing-after-rollback",
            providers: providersOf(new ScriptedProvider([])),
            provider: "scripted",
            persistence,
        });

        const facade = Object.create(persistence.database) as AgentDatabase;
        const lifetime = new AbortController();
        const incompleteTx = {
            database: facade,
            root: persistence.database,
            lifetime: lifetime.signal,
        } as unknown as AgentStorageTransactionContext;
        const badTxCtx = withAgentStorageTransaction(
            withAgentDatabase(ctx, persistence.database),
            incompleteTx,
        );

        await expect(agent.replaceContext(badTxCtx, [])).rejects.toThrow(
            "does not support rollback cleanup",
        );
        // Durable records untouched, ownership not leaked (subsequent replaceContext works), close finishes.
        expect(persistence.records).toEqual([userRecord("existing")]);
        await agent.replaceContext(ctx, []);
        expect(persistence.records).toEqual([]);
        await agent.close();
    });

    it("refuses registering afterRollback on an ended inTx transaction", async () => {
        const { close, database } = await databaseBackends[0]!.open();
        try {
            const rootCtx = withAgentDatabase(ctx, database);
            let captured!: AgentStorageTransactionContext;
            await rootCtx.inTx(async (txCtx) => {
                captured = agentStorageTransaction(txCtx)!;
            });
            expect(() => captured.afterRollback(() => undefined)).toThrow("ended");
        } finally {
            await close();
        }
    });

    it("keeps client and server tool-call pairing strictly isolated when callIds collide", async () => {
        const cases: readonly { readonly label: string; readonly messages: SessionMessage[] }[] = [
            {
                label: "server tool_call sharing callId with client tool_call",
                messages: [
                    user("hi"),
                    {
                        role: "assistant",
                        content: [
                            {
                                type: "tool_call",
                                callId: "c1",
                                name: "web_search",
                                arguments: "{}",
                                server: true,
                            },
                            {
                                type: "tool_call",
                                callId: "c1",
                                name: "echo",
                                arguments: "{}",
                            },
                        ],
                    },
                    {
                        role: "tool",
                        callId: "c1",
                        content: [{ type: "text", text: "client result" }],
                    },
                ],
            },
            {
                label: "client tool_call followed by inline tool_result sharing callId",
                messages: [
                    user("hi"),
                    {
                        role: "assistant",
                        content: [
                            {
                                type: "tool_call",
                                callId: "c1",
                                name: "echo",
                                arguments: "{}",
                            },
                            {
                                type: "tool_result",
                                callId: "c1",
                                content: [{ type: "text", text: "inline result" }],
                            },
                        ],
                    },
                    {
                        role: "tool",
                        callId: "c1",
                        content: [{ type: "text", text: "client result" }],
                    },
                ],
            },
        ];

        for (const testCase of cases) {
            const persistence = new InMemoryPersistence();
            const provider = new ScriptedProvider([textTurn("ok")]);
            const agent = await AgentBase.create(ctx, {
                id: `pairing-${testCase.label}`,
                providers: providersOf(provider),
                provider: "scripted",
                persistence,
            });

            await agent.replaceContext(ctx, testCase.messages);

            // Inspect persisted canonical record: client tool_call and role: "tool" must share the
            // exact same Base ID, distinct from the server tool_call / inline tool_result Base ID.
            expect(persistence.records).toHaveLength(1);
            const record = persistence.records[0]!;
            expect(record.type).toBe("compaction");
            if (record.type === "compaction") {
                const asst = record.messages[1]!;
                const toolMsg = record.messages[2]!;
                expect(asst.role).toBe("assistant");
                expect(toolMsg.role).toBe("tool");
                if (asst.role === "assistant" && toolMsg.role === "tool") {
                    const clientCall = asst.content.find(
                        (block) => block.type === "tool_call" && block.server !== true,
                    );
                    const otherBlock = asst.content.find(
                        (block) =>
                            (block.type === "tool_call" && block.server === true) ||
                            block.type === "tool_result",
                    );
                    expect(clientCall?.type).toBe("tool_call");
                    expect(otherBlock).toBeDefined();
                    if (
                        clientCall?.type === "tool_call" &&
                        (otherBlock?.type === "tool_call" || otherBlock?.type === "tool_result")
                    ) {
                        expect(toolMsg.callId).toBe(clientCall.callId);
                        expect(otherBlock.callId).not.toBe(clientCall.callId);
                    }
                }
            }

            // A follow-up send() runs cleanly with zero phantom tool calls.
            await agent.send(ctx, user("follow up"));
            await agent.waitForIdle();
            expect(provider.sessions[0]!.requests).toHaveLength(1);

            // A subsequent replaceContext() succeeds (zero unanswered client tool calls in DB).
            await agent.replaceContext(ctx, [user("rewound")]);
            await agent.close();
        }
    });

    it("rejects unanswered client tool_call blocks and orphan/duplicate tool results while accepting paired client and server calls", async () => {
        const persistence = new InMemoryPersistence([userRecord("existing")]);
        const provider = new ScriptedProvider([textTurn("ok")]);
        const agent = await AgentBase.load(ctx, {
            id: "tool-pairing",
            providers: providersOf(provider),
            provider: "scripted",
            persistence,
        });

        const invalidToolTranscripts: readonly SessionMessage[][] = [
            // Unanswered client tool_call.
            [
                user("run"),
                {
                    role: "assistant",
                    content: [
                        {
                            type: "tool_call",
                            callId: "c1",
                            name: "bash",
                            arguments: "{}",
                        },
                    ],
                },
            ],
            // Orphan tool result with no preceding client tool_call.
            [
                user("run"),
                {
                    role: "tool",
                    callId: "unknown_call",
                    content: [{ type: "text", text: "output" }],
                },
            ],
            // Tool result appearing before its client tool_call.
            [
                {
                    role: "tool",
                    callId: "c1",
                    content: [{ type: "text", text: "early" }],
                },
                {
                    role: "assistant",
                    content: [{ type: "tool_call", callId: "c1", name: "bash", arguments: "{}" }],
                },
            ],
            // Duplicate tool result for the same callId.
            [
                {
                    role: "assistant",
                    content: [{ type: "tool_call", callId: "c1", name: "bash", arguments: "{}" }],
                },
                { role: "tool", callId: "c1", content: [{ type: "text", text: "first" }] },
                { role: "tool", callId: "c1", content: [{ type: "text", text: "second" }] },
            ],
            // Duplicate client tool_call with the same callId.
            [
                {
                    role: "assistant",
                    content: [{ type: "tool_call", callId: "c1", name: "bash", arguments: "{}" }],
                },
                { role: "tool", callId: "c1", content: [{ type: "text", text: "first" }] },
                {
                    role: "assistant",
                    content: [{ type: "tool_call", callId: "c1", name: "bash", arguments: "{}" }],
                },
                { role: "tool", callId: "c1", content: [{ type: "text", text: "second" }] },
            ],
        ];

        for (const invalid of invalidToolTranscripts) {
            await expect(agent.replaceContext(ctx, invalid)).rejects.toThrow();
        }
        expect(persistence.records).toEqual([userRecord("existing")]);

        // Valid paired client tool_call + role: "tool" AND server: true tool_call + JSON vendor normalization succeed.
        await agent.replaceContext(ctx, [
            user("do both"),
            {
                role: "assistant",
                content: [
                    {
                        type: "tool_call",
                        callId: "srv_1",
                        name: "web_search",
                        arguments: "{}",
                        server: true,
                    },
                    {
                        type: "tool_result",
                        callId: "srv_1",
                        content: [{ type: "text", text: "search result" }],
                    },
                    {
                        type: "tool_call",
                        callId: "cli_1",
                        name: "echo",
                        arguments: "{}",
                        vendor: {
                            at: new Date("2026-01-01T00:00:00.000Z"),
                            extra: new Map([["k", "v"]]),
                            nan: Number.NaN,
                        },
                    },
                ],
            },
            {
                role: "tool",
                callId: "cli_1",
                content: [{ type: "text", text: "echoed" }],
            },
            assistant("all done"),
        ]);

        await agent.send(ctx, user("follow up"));
        await agent.waitForIdle();

        const replayedAssistant = provider.sessions[0]!.requests[0]!.context.messages[1]!;
        expect(replayedAssistant.role).toBe("assistant");
        const cliBlock =
            replayedAssistant.role === "assistant" ? replayedAssistant.content[2] : undefined;
        expect(cliBlock?.type).toBe("tool_call");
        expect(cliBlock?.type === "tool_call" ? cliBlock.vendor : undefined).toEqual({
            at: "2026-01-01T00:00:00.000Z",
            extra: {},
            nan: null,
        });
        await agent.close();
    });

    it("preserves provider tool-call ID mappings when replacing history containing prior tool calls", async () => {
        const persistence = new InMemoryPersistence();
        const echoTool = defineAgentTool({
            name: "echo",
            parameters: Type.Object({}),
            returnType: Type.Object({ ok: Type.Boolean() }),
            shouldReviewInAutoMode: () => false,
            execute: async () => ({ ok: true }),
            toLLM: () => [{ type: "text", text: "echoed" }],
        });
        const provider = new ScriptedProvider([
            toolCallTurn("provider_call_42", "echo"),
            textTurn("turn 1 done"),
            textTurn("turn 2 done"),
            textTurn("turn 2 revised"),
        ]);
        let capturedBaseCallId: string | undefined;
        const agent = await AgentBase.create(ctx, {
            id: "tool-id-preserve",
            providers: providersOf(provider),
            provider: "scripted",
            persistence,
            initialState: { tools: [echoTool] },
            hooks: {
                onEvent: (_hookCtx, event) => {
                    if (event.type === "toolcall_start") capturedBaseCallId = event.callId;
                },
            },
        });

        await agent.send(ctx, user("run echo"));
        await agent.waitForIdle();
        await agent.send(ctx, user("turn 2"));
        await agent.waitForIdle();
        expect(capturedBaseCallId).toBeDefined();

        // Rewind to turn 1 using the Base CUID2 ID observed by modules/transcripts.
        await agent.replaceContext(ctx, [
            user("run echo"),
            {
                role: "assistant",
                content: [
                    {
                        type: "tool_call",
                        callId: capturedBaseCallId!,
                        name: "echo",
                        arguments: "{}",
                    },
                ],
            },
            {
                role: "tool",
                callId: capturedBaseCallId!,
                content: [{ type: "text", text: "echoed" }],
            },
            assistant("turn 1 done"),
        ]);

        await agent.send(ctx, user("turn 2 revised"));
        await agent.waitForIdle();

        // Provider receives its original native callId ("provider_call_42") on replay!
        const replay = provider.sessions[0]!.requests[3]!.context.messages;
        const assistantWithCall = replay[1]!;
        const toolResult = replay[2]!;
        expect(assistantWithCall.role).toBe("assistant");
        expect(
            assistantWithCall.role === "assistant" &&
                assistantWithCall.content[0]?.type === "tool_call"
                ? assistantWithCall.content[0].callId
                : undefined,
        ).toBe("provider_call_42");
        expect(toolResult.role === "tool" ? toolResult.callId : undefined).toBe("provider_call_42");
        await agent.close();
    });

    it("rejects while a turn is actively running or executing a tool, leaving history untouched", async () => {
        const persistence = new InMemoryPersistence();
        let started!: () => void;
        let release!: () => void;
        const toolStarted = new Promise<void>((resolve) => {
            started = resolve;
        });
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const blockingTool = defineAgentTool({
            name: "hold",
            parameters: Type.Object({}),
            returnType: Type.Object({}),
            shouldReviewInAutoMode: () => false,
            execute: async () => {
                started();
                await gate;
                return {};
            },
            toLLM: () => [{ type: "text", text: "released" }],
        });
        const provider = new ScriptedProvider([toolCallTurn("c1", "hold"), textTurn("finished")]);
        const agent = await AgentBase.create(ctx, {
            id: "active-turn",
            providers: providersOf(provider),
            provider: "scripted",
            persistence,
            initialState: { tools: [blockingTool] },
        });

        await agent.send(ctx, user("start"));
        await toolStarted;

        const before = structuredClone(persistence.records);
        await expect(agent.replaceContext(ctx, [])).rejects.toBeInstanceOf(AgentBusyError);
        expect(persistence.records).toEqual(before);

        release();
        await agent.waitForIdle();
        await agent.close();
    });

    it("rejects when queued messages, pending work, pending tools, or unanswered calls exist (including cold load)", async () => {
        // Case 1: Live agent with queued message left behind after abort (active === false).
        {
            const persistence = new InMemoryPersistence();
            let started!: () => void;
            const running = new Promise<void>((resolve) => {
                started = resolve;
            });
            const blocker = defineAgentTool({
                name: "block",
                returnType: Type.Object({}),
                shouldReviewInAutoMode: () => false,
                execute: (toolCtx) =>
                    new Promise((resolve) => {
                        started();
                        toolCtx.lifetime?.addEventListener("abort", () => resolve({}));
                    }),
                toLLM: () => [],
            });
            const provider = new ScriptedProvider([toolCallTurn("c1", "block")]);
            const agent = await AgentBase.create(ctx, {
                id: "queued-after-abort",
                providers: providersOf(provider),
                provider: "scripted",
                persistence,
                initialState: { tools: [blocker] },
            });

            await agent.send(ctx, user("first"));
            await running;
            await agent.send(ctx, user("queued"));
            await agent.abort(ctx);
            await agent.waitForIdle();

            expect(agent.active).toBe(false);
            const before = structuredClone(persistence.records);
            await expect(agent.replaceContext(ctx, [])).rejects.toBeInstanceOf(AgentBusyError);
            expect(persistence.records).toEqual(before);
            await agent.close();
        }

        // Case 2: Cold-loaded agent with durable pending work, queued send, or pending tool in DB.
        const durableBusyCases: readonly {
            readonly label: string;
            readonly seed: (persistence: InMemoryPersistence) => void;
        }[] = [
            {
                label: "durable owed work",
                seed: (p) => {
                    p.values.set(AGENT_BASE_PENDING_KEY, {
                        stage: "inference",
                        loopId: "l12345678901234567890123",
                    });
                },
            },
            {
                label: "durable queued send",
                seed: (p) => {
                    p.values.set("send.0001", queued(user("waiting")));
                },
            },
            {
                label: "durable queued steering",
                seed: (p) => {
                    p.values.set("steering.0001", queued(user("steer")));
                },
            },
            {
                label: "durable pending tool",
                seed: (p) => {
                    p.values.set("tool.0001", {
                        id: "c12345678901234567890123",
                        call: { type: "tool_call", name: "bash", arguments: "{}" },
                    });
                },
            },
            {
                label: "durable unanswered tool call in records",
                seed: (p) => {
                    const callRecord: AgentRecord = {
                        type: "block",
                        id: "c12345678901234567890123",
                        block: {
                            type: "tool_call",
                            callId: "native_1",
                            name: "bash",
                            arguments: "{}",
                        },
                    };
                    p.records.push(callRecord);
                },
            },
        ];

        for (const testCase of durableBusyCases) {
            const persistence = new InMemoryPersistence([userRecord("keep")]);
            testCase.seed(persistence);
            const before = structuredClone(persistence.records);
            const agent = await AgentBase.load(ctx, {
                id: `cold-${testCase.label}`,
                providers: providersOf(new ScriptedProvider([])),
                provider: "scripted",
                persistence,
            });
            await expect(agent.replaceContext(ctx, [])).rejects.toBeInstanceOf(AgentBusyError);
            expect(persistence.records).toEqual(before);
            await agent.close();
        }
    });

    it("rejects when the agent is closed or draining, leaving durable messages untouched", async () => {
        const persistence = new InMemoryPersistence([userRecord("keep")]);
        const agent = await AgentBase.load(ctx, {
            id: "draining-and-closed",
            providers: providersOf(new ScriptedProvider([])),
            provider: "scripted",
            persistence,
        });

        await agent.drain();
        await expect(agent.replaceContext(ctx, [])).rejects.toBeInstanceOf(AgentBusyError);
        expect(persistence.records).toEqual([userRecord("keep")]);

        await agent.close();
        await expect(agent.replaceContext(ctx, [])).rejects.toThrow("closed");
        expect(persistence.records).toEqual([userRecord("keep")]);
    });

    it("resumes deferred start()/compact() outside InMemoryPersistence transaction ALS on standalone rollback", async () => {
        const persistence = new InMemoryPersistence();
        let entered!: () => void;
        const stageEntered = new Promise<void>((resolve) => {
            entered = resolve;
        });
        let release!: () => void;
        const stageGate = new Promise<void>((resolve) => {
            release = resolve;
        });
        let failOnce = true;
        const clearRecords = persistence.clearRecords.bind(persistence);
        persistence.clearRecords = async (txCtx) => {
            if (failOnce) {
                failOnce = false;
                entered();
                await stageGate;
                throw new Error("in-memory standalone rollback");
            }
            await clearRecords(txCtx);
        };

        const provider = new ScriptedProvider([textTurn("reply 1")]);
        const settlementErrors: string[] = [];
        const agent = await AgentBase.create(ctx, {
            id: "in-memory-standalone-rollback",
            providers: providersOf(provider),
            provider: "scripted",
            persistence,
            hooks: {
                afterAgentSettled: (_hookCtx, settlement) => {
                    if (settlement.error !== undefined) {
                        settlementErrors.push(settlement.error);
                    }
                },
            },
        });
        try {
            await agent.send(ctx, user("turn 1"));
            await agent.waitForIdle();
            const session = provider.sessions[0]!;
            session.compactionResults = [
                {
                    status: "completed",
                    preservedMessages: [],
                    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
                    context: { instructions: "", messages: [user("compacted")] },
                },
            ];

            const replacing = agent.replaceContext(ctx, []);
            await stageEntered;
            agent.start();
            await agent.compact(ctx);
            release();

            await expect(replacing).rejects.toThrow("in-memory standalone rollback");
            await agent.waitForIdle();

            expect(settlementErrors).toEqual([]);
            expect(session.compactions).toHaveLength(1);
            expect(messageTexts(session.compactions[0]!.context.messages)).toEqual([
                "user:turn 1",
                "assistant:reply 1",
            ]);
        } finally {
            await agent.close();
        }
    });

    it("works through AgentSystemRef on another idle agent and rejects self and blocked lifecycle targets", async () => {
        const stores = new Map<string, InMemoryPersistence>();
        const managerDisk = new InMemoryPersistence();
        const provider = new ScriptedProvider([
            textTurn("target reply 1"),
            textTurn("target reply 2"),
            toolCallTurn("c_ref", "inspect_refs"),
            textTurn("caller done"),
            textTurn("target reply after ref rewind"),
        ]);

        let targetId!: string;
        let selfError: unknown;
        let lifecycleError: unknown;
        let otherSucceeded = false;

        const mod: AgentModule = {
            name: "ref-tester",
            beforeStart: (_startCtx, _agents) => ({
                agentCreatedTransact: async (hookCtx, scope, created) => {
                    if (created.metadata?.probeLifecycle === true) {
                        try {
                            await scope.agents.replaceContext(hookCtx, created.id, []);
                        } catch (error: unknown) {
                            lifecycleError = error;
                        }
                    }
                },
                tools: () => [
                    defineAgentTool({
                        name: "inspect_refs",
                        parameters: Type.Object({}),
                        returnType: Type.Object({}),
                        shouldReviewInAutoMode: () => false,
                        execute: async (callCtx) => {
                            const ownId = agentId(callCtx)!;
                            const ownRef = new AgentSystemRef(system, ownId);
                            try {
                                await ownRef.replaceContext(callCtx, ownId, []);
                            } catch (error: unknown) {
                                selfError = error;
                            }
                            // Replacing another idle agent through AgentSystemRef and AgentRef succeeds.
                            await ownRef.replaceContext(callCtx, targetId, [
                                user("target turn 1"),
                                assistant("target reply 1"),
                            ]);
                            const targetRef = await ownRef.resolve(callCtx, targetId);
                            await targetRef.replaceContext(callCtx, [
                                user("target turn 1"),
                                assistant("target reply 1"),
                            ]);
                            otherSucceeded = true;
                            return {};
                        },
                        toLLM: () => [{ type: "text", text: "checked" }],
                    }),
                ],
            }),
        };

        const system = await AgentSystemLocal.create(
            ctx,
            new InMemoryAgentStorage({
                acquireLock: inMemoryStorageLock(),
                kv: new AgentKV(managerDisk, "agents."),
                persistence: (id) => {
                    const existing = stores.get(id);
                    if (existing !== undefined) return existing;
                    const created = new InMemoryPersistence();
                    stores.set(id, created);
                    return created;
                },
            }),
            { modules: [mod], providers: providersOf(provider), provider: "scripted", models: [] },
        );

        try {
            const target = await system.create(ctx, { metadata: { probeLifecycle: true } });
            targetId = target.id;
            expect(lifecycleError).toBeInstanceOf(Error);
            expect((lifecycleError as Error).message).toContain("transactional lifecycle hook");

            await target.send(ctx, user("target turn 1"));
            await target.waitForIdle();
            await target.send(ctx, user("target turn 2"));
            await target.waitForIdle();

            const caller = await system.create(ctx, {});
            await caller.send(ctx, user("invoke tool"));
            await caller.waitForIdle();

            expect(selfError).toBeInstanceOf(AgentBusyError);
            expect(otherSucceeded).toBe(true);

            // Next turn on target sees the replaced context.
            await target.send(ctx, user("target turn 2 revised"));
            await target.waitForIdle();
            const targetSession = provider.sessions[0]!;
            expect(messageTexts(targetSession.requests[2]!.context.messages)).toEqual([
                "user:target turn 1",
                "assistant:target reply 1",
                "user:target turn 2 revised",
            ]);
        } finally {
            await system.close(ctx);
        }
    });
});

describe("initialContext first-model binding", () => {
    it("preserves initialContext when an unbound agent adopts its first concrete model and survives reload", async () => {
        const { close, database } = await databaseBackends[0]!.open();
        try {
            const claude1 = new ScriptedProvider([textTurn("reply 1")]);
            const providers1 = new AgentProviders();
            providers1.add("claude", claude1, "claude");
            const system1 = await AgentSystemLocal.create(
                ctx,
                new AgentStorage({ acquireLock: lock(), database }),
                { providers: providers1, provider: "claude", models: [] },
            );
            let agentId = "";
            try {
                const seeded = await system1.create(
                    ctx,
                    {},
                    {
                        initialContext: {
                            messages: [user("seeded question"), assistant("seeded answer")],
                        },
                    },
                );
                agentId = seeded.id;
            } finally {
                await system1.close(ctx);
            }

            // Reload before Turn 1 to verify unbound seeded state survives restart too.
            const claude2 = new ScriptedProvider([textTurn("reply after reload")]);
            const openai2 = new ScriptedProvider([textTurn("openai reply")]);
            const providers2 = new AgentProviders();
            providers2.add("claude", claude2, "claude");
            providers2.add("openai", openai2, "codex");
            const system2 = await AgentSystemLocal.create(
                ctx,
                new AgentStorage({ acquireLock: lock(), database }),
                { providers: providers2, provider: "claude", models: [] },
            );
            try {
                const reopened = await system2.resolve(ctx, agentId);
                await reopened.send(ctx, user("turn 1 on claude"), {
                    provider: "claude",
                    model: "claude-sonnet-4-6",
                });
                await reopened.waitForIdle();
                expect(messageTexts(claude2.sessions[0]!.requests[0]!.context.messages)).toEqual([
                    "user:seeded question",
                    "assistant:seeded answer",
                    "user:turn 1 on claude",
                ]);

                // Subsequent incompatible model switch on Turn 2 STILL triggers a reset.
                await reopened.send(ctx, user("turn 2 on openai"), {
                    provider: "openai",
                    model: "openai/gpt",
                });
                await reopened.waitForIdle();
                expect(messageTexts(openai2.sessions[0]!.requests[0]!.context.messages)).toEqual([
                    "user:turn 2 on openai",
                ]);
            } finally {
                await system2.close(ctx);
            }
        } finally {
            await close();
        }
    });

    it("still resets on Turn 2 when Turn 1 bound an undefined-model selection", async () => {
        const provider = new ScriptedProvider([textTurn("reply 1"), textTurn("reply 2")]);
        const persistence = new InMemoryPersistence();
        const agent = await AgentBase.create(ctx, {
            id: "unbound-then-bound",
            persistence,
            provider: "scripted",
            providers: providersOf(provider),
        });
        try {
            await agent.send(ctx, user("turn 1 without model"));
            await agent.waitForIdle();

            await agent.send(ctx, user("turn 2 with concrete model"), {
                model: "openai/gpt",
            });
            await agent.waitForIdle();
            const turn2Messages = provider.sessions.at(-1)!.requests.at(-1)!.context.messages;
            expect(messageTexts(turn2Messages)).toEqual(["user:turn 2 with concrete model"]);
        } finally {
            await agent.close();
        }

        // Also survives reload between Turn 1 (undefined model) and Turn 2 (concrete model).
        const providerReloaded = new ScriptedProvider([textTurn("reply 1"), textTurn("reply 2")]);
        const persistenceReloaded = new InMemoryPersistence();
        const first = await AgentBase.create(ctx, {
            id: "unbound-reload-then-bound",
            persistence: persistenceReloaded,
            provider: "scripted",
            providers: providersOf(providerReloaded),
        });
        await first.send(ctx, user("turn 1 before reload"));
        await first.waitForIdle();
        await first.close();

        const second = await AgentBase.load(ctx, {
            id: "unbound-reload-then-bound",
            persistence: persistenceReloaded,
            provider: "scripted",
            providers: providersOf(providerReloaded),
        });
        try {
            await second.send(ctx, user("turn 2 after reload with model"), {
                model: "openai/gpt",
            });
            await second.waitForIdle();
            const turn2Messages = providerReloaded.sessions.at(-1)!.requests.at(-1)!
                .context.messages;
            expect(messageTexts(turn2Messages)).toEqual(["user:turn 2 after reload with model"]);
        } finally {
            await second.close();
        }
    });

    it("still resets after Turn 1 (undefined model, changed: false) -> replaceContext() -> reload -> Turn 2 (concrete model)", async () => {
        const provider = new ScriptedProvider([textTurn("reply 1"), textTurn("reply 2")]);
        const persistence = new InMemoryPersistence();
        const first = await AgentBase.create(ctx, {
            id: "unbound-replace-reload",
            persistence,
            provider: "scripted",
            providers: providersOf(provider),
        });
        await first.send(ctx, user("turn 1 without model"));
        await first.waitForIdle();
        await first.replaceContext(ctx, [user("rewound seed"), assistant("rewound reply")]);
        await first.close();

        // Reloading after replaceContext() only has a compaction record; durable minimal settings
        // must still remember that Turn 1 bound `model: undefined`, while leaving permissionMode unset.
        expect(persistence.values.get("settings")).toEqual({
            provider: "scripted",
            profile: null,
        });

        const second = await AgentBase.load(ctx, {
            id: "unbound-replace-reload",
            persistence,
            provider: "scripted",
            providers: providersOf(provider),
        });
        try {
            await second.send(ctx, user("turn 2 with openai"), {
                model: "openai/gpt",
            });
            await second.waitForIdle();
            const turn2Messages = provider.sessions.at(-1)!.requests.at(-1)!.context.messages;
            expect(messageTexts(turn2Messages)).toEqual(["user:turn 2 with openai"]);
        } finally {
            await second.close();
        }
    });

    it("preserves constructor-default effort and serviceTier across Turn 1 (changed: false) -> replaceContext() -> reload -> Turn 2", async () => {
        const provider = new ScriptedProvider([
            textTurn("reply 1"),
            textTurn("reply 2"),
            textTurn("reply 3"),
        ]);
        const persistence = new InMemoryPersistence();
        const first = await AgentBase.create(ctx, {
            id: "unbound-defaults-reload",
            persistence,
            provider: "scripted",
            providers: providersOf(provider),
            effort: "high",
            serviceTier: "priority",
        });
        await first.send(ctx, user("turn 1 without overrides"));
        await first.waitForIdle();
        await first.replaceContext(ctx, [user("rewound seed"), assistant("rewound reply")]);
        await first.close();

        // Persisted minimal settings retain constructor-default effort & serviceTier while leaving
        // permissionMode unset so constructor permissionMode defaults remain un-overridden.
        expect(persistence.values.get("settings")).toEqual({
            provider: "scripted",
            effort: "high",
            serviceTier: "priority",
            profile: null,
        });

        const second = await AgentBase.load(ctx, {
            id: "unbound-defaults-reload",
            persistence,
            provider: "scripted",
            providers: providersOf(provider),
            permissionMode: "workspace_write",
        });
        try {
            // Turn 2 without overrides keeps effort: "high" and serviceTier: "priority" after reload.
            await second.send(ctx, user("turn 2 without overrides"));
            await second.waitForIdle();
            const turn2Request = provider.sessions.at(-1)!.requests.at(-1)!;
            expect(turn2Request.effort).toBe("high");
            expect(turn2Request.serviceTier).toBe("priority");
            expect(messageTexts(turn2Request.context.messages)).toEqual([
                "user:rewound seed",
                "assistant:rewound reply",
                "user:turn 2 without overrides",
            ]);

            // Explicit concrete model on Turn 3 still triggers modelReset = true because Turn 1
            // durably bound `model: undefined`.
            await second.send(ctx, user("turn 3 with concrete model"), {
                model: "openai/gpt",
            });
            await second.waitForIdle();
            const turn3Messages = provider.sessions.at(-1)!.requests.at(-1)!.context.messages;
            expect(messageTexts(turn3Messages)).toEqual(["user:turn 3 with concrete model"]);
        } finally {
            await second.close();
        }
    });
});
