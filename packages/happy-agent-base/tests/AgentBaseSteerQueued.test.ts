import { createId } from "@paralleldrive/cuid2";
import { Type } from "@sinclair/typebox";
import type { SessionEvent, SessionRunRequest } from "@slopus/happy-providers";
import { createRootContext, type Context } from "@steve.kite/stdlib";
import { describe, expect, it } from "vitest";

import {
    AgentBase,
    agentBaseStoreOwesWork,
    defineAgentTool,
    type AgentBaseAcceptedMessage,
    type AnyAgentTool,
} from "../sources/index.js";
import { providersOf, textTurn, user } from "./gym/fixtures.js";
import { InMemoryPersistence } from "./gym/InMemoryPersistence.js";
import { ScriptedProvider } from "./gym/ScriptedProvider.js";

const ctx = createRootContext().named("happy-agent-base-steer-queued");

function queueKeys(persistence: InMemoryPersistence, prefix: string): string[] {
    return [...persistence.values.keys()].filter((key) => key.startsWith(prefix));
}

function toolCallTurn(callId: string, name: string): SessionEvent[] {
    return [
        { type: "toolcall_start", callId, name },
        { type: "toolcall_end", callId, arguments: "{}" },
        { type: "done", state: "tool_call", tokens: { input: 1, output: 1 } },
    ];
}

/** The text of the last person's message a provider request carried. */
function lastUserText(request: SessionRunRequest): string | undefined {
    const message = request.context.messages.findLast((entry) => entry.role === "user");
    return message?.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}

/** A tool that runs until the test releases it or its call is cancelled. */
function heldTool(): {
    readonly tool: AnyAgentTool;
    readonly started: Promise<void>;
    readonly release: () => void;
} {
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
        markStarted = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
        release = resolve;
    });
    const tool = defineAgentTool({
        name: "hold",
        returnType: Type.Object({}),
        shouldReviewInAutoMode: () => false,
        execute: (toolCtx) =>
            new Promise((resolve) => {
                markStarted();
                void released.then(() => resolve({}));
                toolCtx.lifetime?.addEventListener("abort", () => resolve({}));
            }),
        toLLM: () => [{ type: "text", text: "held" }],
    });
    return { tool, started, release };
}

describe("steering a queued message", () => {
    it("moves it into the running turn at its next boundary", async () => {
        const persistence = new InMemoryPersistence();
        const hold = heldTool();
        const accepted: Pick<AgentBaseAcceptedMessage, "id" | "kind">[] = [];
        const provider = new ScriptedProvider([
            toolCallTurn("c1", "hold"),
            textTurn("after"),
            textTurn("unused"),
        ]);
        const agent = await AgentBase.create(ctx, {
            id: "steer-queued-running",
            providers: providersOf(provider),
            provider: "scripted",
            persistence,
            initialState: { tools: [hold.tool] },
            hooks: { messageAccepted: (_c, message) => void accepted.push(message) },
        });
        const firstId = createId();
        const secondId = createId();

        await agent.send(ctx, user("first"), { id: firstId });
        await hold.started;
        await agent.send(ctx, user("second"), { id: secondId });
        expect(await agent.steerQueued(ctx, secondId)).toBe("moved");
        expect(await agent.steerQueued(ctx, secondId)).toBe("steering");
        expect(queueKeys(persistence, "send.")).toHaveLength(0);
        expect(queueKeys(persistence, "steering.")).toHaveLength(1);
        hold.release();
        await agent.waitForIdle();

        // Steered, it joins the turn right after the tool batch instead of waiting behind the
        // answer: one request answers the tool result and the message together.
        expect(accepted.map(({ id, kind }) => ({ id, kind }))).toEqual([
            { id: firstId, kind: "send" },
            { id: secondId, kind: "steering" },
        ]);
        const requests = provider.sessions[0]?.requests ?? [];
        expect(requests).toHaveLength(2);
        expect(lastUserText(requests[1]!)).toBe("second");
        expect(queueKeys(persistence, "steering.")).toHaveLength(0);
        expect(agent.active).toBe(false);
        await agent.close();
    });

    it("takes up a queue an abort left without a turn", async () => {
        const persistence = new InMemoryPersistence();
        const hold = heldTool();
        const accepted: Pick<AgentBaseAcceptedMessage, "id" | "kind">[] = [];
        const provider = new ScriptedProvider([toolCallTurn("c1", "hold"), textTurn("answer")]);
        const agent = await AgentBase.create(ctx, {
            id: "steer-queued-held",
            providers: providersOf(provider),
            provider: "scripted",
            persistence,
            initialState: { tools: [hold.tool] },
            hooks: { messageAccepted: (_c, message) => void accepted.push(message) },
        });
        const secondId = createId();

        await agent.send(ctx, user("first"));
        await hold.started;
        await agent.send(ctx, user("second"), { id: secondId });
        await agent.abort(ctx);
        await agent.waitForIdle();
        // The abort left the message queued and nothing owing it a turn.
        expect(queueKeys(persistence, "send.")).toHaveLength(1);
        expect(await agentBaseStoreOwesWork(ctx, persistence)).toBe(false);

        expect(await agent.steerQueued(ctx, secondId)).toBe("moved");
        await agent.waitForIdle();

        expect(accepted.at(-1)).toMatchObject({ id: secondId, kind: "steering" });
        const requests = provider.sessions[0]?.requests ?? [];
        expect(requests).toHaveLength(2);
        expect(lastUserText(requests[1]!)).toBe("second");
        expect(queueKeys(persistence, "send.")).toHaveLength(0);
        expect(queueKeys(persistence, "steering.")).toHaveLength(0);
        expect(agent.active).toBe(false);
        expect(await agentBaseStoreOwesWork(ctx, persistence)).toBe(false);
        await agent.close();
    });

    it("finds nothing to move for an accepted or unknown message", async () => {
        const persistence = new InMemoryPersistence();
        const provider = new ScriptedProvider([textTurn("answer")]);
        const agent = await AgentBase.create(ctx, {
            id: "steer-queued-absent",
            providers: providersOf(provider),
            provider: "scripted",
            persistence,
        });
        const firstId = createId();

        await agent.send(ctx, user("first"), { id: firstId });
        await agent.waitForIdle();

        expect(await agent.steerQueued(ctx, firstId)).toBe("not_queued");
        expect(await agent.steerQueued(ctx, createId())).toBe("not_queued");
        expect(agent.active).toBe(false);
        expect(provider.sessions[0]?.requests).toHaveLength(1);
        await agent.close();
    });

    it("never lets a consumption already reading the send queue take a moved message too", async () => {
        let agent!: AgentBase;
        const secondId = createId();
        let armed = false;
        let moveBeforeNextTransaction = false;
        let moved: string | undefined;
        class MovingPersistence extends InMemoryPersistence {
            override async readValues(
                c: Context,
                prefix: string,
            ): Promise<readonly { readonly key: string; readonly value: unknown }[]> {
                const entries = await super.readValues(c, prefix);
                const holdsSecond = entries.some(
                    ({ value }) => (value as { id?: unknown }).id === secondId,
                );
                // The consumption has read the send queue, message included.
                if (armed && prefix === "send." && holdsSecond) {
                    armed = false;
                    moveBeforeNextTransaction = true;
                }
                return entries;
            }

            override async transaction<Result>(
                c: Context,
                work: (c: Context) => Promise<Result>,
            ): Promise<Result> {
                if (moveBeforeNextTransaction) {
                    // Between that read and the transaction that would take the message, the
                    // person moves it to the steering queue.
                    moveBeforeNextTransaction = false;
                    moved = await this.outsideTransaction(() => agent.steerQueued(ctx, secondId));
                }
                return await super.transaction(c, work);
            }
        }
        const persistence = new MovingPersistence();
        const accepted: Pick<AgentBaseAcceptedMessage, "id" | "kind">[] = [];
        const provider = new ScriptedProvider([textTurn("one"), textTurn("two"), textTurn("x")]);
        let inferences = 0;
        agent = await AgentBase.create(ctx, {
            id: "steer-queued-consumption-race",
            providers: providersOf(provider),
            provider: "scripted",
            persistence,
            hooks: {
                messageAccepted: (_c, message) => void accepted.push(message),
                afterInference: async () => {
                    inferences += 1;
                    if (inferences !== 1) return;
                    await persistence.outsideTransaction(() =>
                        agent.send(ctx, user("second"), { id: secondId }),
                    );
                    armed = true;
                },
            },
        });

        await agent.send(ctx, user("first"));
        await agent.waitForIdle();

        expect(moved).toBe("moved");
        // Taken exactly once, from the queue it was moved to.
        expect(accepted.filter(({ id }) => id === secondId)).toEqual([
            expect.objectContaining({ id: secondId, kind: "steering" }),
        ]);
        expect(
            persistence.records.filter(
                (record) => record.type === "user" && record.id === secondId,
            ),
        ).toHaveLength(1);
        expect(provider.sessions[0]?.requests).toHaveLength(2);
        expect(queueKeys(persistence, "send.")).toHaveLength(0);
        expect(queueKeys(persistence, "steering.")).toHaveLength(0);
        expect(agent.active).toBe(false);
        await agent.close();
    });
});
