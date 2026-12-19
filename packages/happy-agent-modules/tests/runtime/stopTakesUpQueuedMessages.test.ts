import { createId } from "@paralleldrive/cuid2";
import type { HappyAgentEvent } from "@slopus/happy-agent-client";
import {
    CodexProvider,
    type BaseProvider,
    type SessionEvent,
    type SessionRunRequest,
} from "@slopus/happy-providers";
import { afterEach, expect, it, vi } from "vitest";
import { ScriptedSession } from "../support/ScriptedProvider.js";
import { credentialWriterRuntime, writerMode } from "../support/credentialWriterRuntime.js";
import { timeLeft } from "../support/testTimeLeft.js";

/**
 * The person's queue around a stop, through the public API: Stop takes up what they queued, a
 * queued message can be moved to steering, and a queue no turn owes says so on the agent.
 */

const STOPPED = "Look into the failing login.";
const QUEUED = "Then fix it.";
const WARM_UP = "Hello.";

afterEach(() => {
    vi.restoreAllMocks();
});

/** What an inference answers after a tool result rather than after the person. */
const AFTER_TOOL = "(after the tool)";

/**
 * The model's side of every scenario. The stopped message waits for the model until the test
 * releases it, then calls a tool; the inference after that tool result waits for the model,
 * with no provider event at all, until the turn is stopped. That is the incident's shape: the
 * person's queued message reached the turn at the tool boundary, and the turn was stopped while
 * waiting for the model. Everything else answers at once.
 */
function scriptInference() {
    const asked: string[] = [];
    let releaseStopped: (() => void) | undefined;
    const provider: BaseProvider = CodexProvider.prototype;
    vi.spyOn(provider, "session").mockImplementation(async function (id, options) {
        const session = new ScriptedSession(id, [], options);
        vi.spyOn(session, "run").mockImplementation((ctx, request) =>
            (async function* (): AsyncGenerator<SessionEvent> {
                if (id.startsWith("naming:")) {
                    yield done("normal");
                    return;
                }
                const afterTool = request.context.messages.at(-1)?.role !== "user";
                const question = afterTool ? AFTER_TOOL : lastUserText(request);
                asked.push(question);
                const stopped = new Promise<void>((resolve) => {
                    ctx.lifetime?.addEventListener("abort", () => resolve(), { once: true });
                });
                if (afterTool) {
                    await stopped;
                    return;
                }
                if (question === STOPPED) {
                    await Promise.race([
                        stopped,
                        new Promise<void>((resolve) => {
                            releaseStopped = resolve;
                        }),
                    ]);
                    if (ctx.lifetime?.aborted === true) return;
                    const callId = createId();
                    yield { type: "block_start" };
                    yield { type: "toolcall_start", callId, name: "no_such_tool" };
                    yield { type: "toolcall_end", callId, arguments: "{}" };
                    yield { type: "block_stop" };
                    yield done("tool_call");
                    return;
                }
                yield { type: "block_start" };
                yield { type: "text_start" };
                yield { type: "text_delta", delta: `Answered: ${question}` };
                yield { type: "text_end" };
                yield { type: "block_stop" };
                yield done("normal");
            })(),
        );
        return session;
    });
    return {
        asked,
        releaseStopped(): void {
            if (releaseStopped === undefined) throw new Error("Nothing is waiting to be released.");
            releaseStopped();
        },
    };
}

it("takes up the messages queued behind a turn the person stops", async () => {
    const inference = scriptInference();
    const fixture = await credentialWriterRuntime("owner");
    const agentId = fixture.agent.id;
    try {
        await warmUp(fixture, inference);
        const before = (await fixture.owner.getEvents()).latestCursor;
        const stopped = await fixture.owner.sendMessage(agentId, {
            text: STOPPED,
            mode: writerMode,
        });
        await vi.waitFor(() => expect(inference.asked).toEqual([WARM_UP, STOPPED]), timeLeft());
        const queued = await fixture.owner.sendMessage(agentId, { text: QUEUED, mode: writerMode });
        expect(queued.message).toMatchObject({ status: "pending", delivery: "queue" });
        inference.releaseStopped();
        await vi.waitFor(
            () => expect(inference.asked).toEqual([WARM_UP, STOPPED, AFTER_TOOL]),
            timeLeft(),
        );

        // Stopped while waiting for the model, with the queued message already taken into the
        // turn at its tool boundary: the incident's exact shape.
        await fixture.owner.abortAgent(agentId);

        await vi.waitFor(
            () => expect(inference.asked).toEqual([WARM_UP, STOPPED, AFTER_TOOL, QUEUED]),
            timeLeft(),
        );
        await vi.waitFor(
            async () => {
                const { agent } = await fixture.owner.getAgent(agentId);
                expect(agent).toMatchObject({ status: "idle", queueHeld: false });
            },
            { ...timeLeft(), interval: 25 },
        );
        expect((await fixture.owner.getAgentBootstrap(agentId)).pending).toEqual([]);

        // The stopped run is announced finished as stopped, then the queued message opens a run
        // of its own.
        const lifecycle = (await fixture.owner.getEvents({ after: before })).events.flatMap(
            (event: HappyAgentEvent) => {
                if (event.type === "run.finished") {
                    const { run } = event.payload as { run: { id: string; reason: string } };
                    return [`finished ${run.id} ${run.reason}`];
                }
                if (event.type === "run.started") {
                    const payload = event.payload as {
                        run: { id: string };
                        acceptedMessageIds: string[];
                    };
                    return [`started ${payload.run.id} [${payload.acceptedMessageIds.join(",")}]`];
                }
                return event.type === "run.boundary" ? ["boundary"] : [];
            },
        );
        expect(lifecycle).toEqual([
            `started ${stopped.message.id} [${stopped.message.id}]`,
            `finished ${stopped.message.id} abort`,
            `started ${queued.message.id} [${queued.message.id}]`,
            `finished ${queued.message.id} completed`,
        ]);
    } finally {
        await fixture.close();
    }
}, 60_000);

it("moves a queued message to steering so the running turn takes it up next", async () => {
    const inference = scriptInference();
    const fixture = await credentialWriterRuntime("owner");
    const agentId = fixture.agent.id;
    try {
        await warmUp(fixture, inference);
        const before = (await fixture.owner.getEvents()).latestCursor;
        const running = await fixture.owner.sendMessage(agentId, {
            text: STOPPED,
            mode: writerMode,
        });
        await vi.waitFor(() => expect(inference.asked).toEqual([WARM_UP, STOPPED]), timeLeft());
        const queued = await fixture.owner.sendMessage(agentId, { text: QUEUED, mode: writerMode });

        const steered = await fixture.owner.steerQueuedMessage(agentId, queued.message.id, {
            mutationId: "steer-queued",
        });
        expect(steered.message).toMatchObject({
            id: queued.message.id,
            status: "pending",
            delivery: "steer",
            runId: null,
        });
        expect(steered.agent.queueHeld).toBe(false);
        // Already steering: answered as it stands, nothing announced again.
        expect(
            (await fixture.owner.steerQueuedMessage(agentId, queued.message.id)).message,
        ).toMatchObject({ delivery: "steer" });
        expect((await fixture.owner.getAgentBootstrap(agentId)).pending).toEqual([
            expect.objectContaining({ id: queued.message.id, delivery: "steer" }),
        ]);
        await expect(fixture.owner.steerQueuedMessage(agentId, createId())).rejects.toMatchObject({
            status: 404,
        });

        // The tool batch ends the response, and the steering joins the turn before it asks the
        // model again.
        inference.releaseStopped();
        await vi.waitFor(
            () => expect(inference.asked).toEqual([WARM_UP, STOPPED, QUEUED]),
            timeLeft(),
        );
        await vi.waitFor(
            async () => expect((await fixture.owner.getAgent(agentId)).agent.status).toBe("idle"),
            { ...timeLeft(), interval: 25 },
        );

        const events = (await fixture.owner.getEvents({ after: before })).events;
        const updates = events.filter(
            (event: HappyAgentEvent) =>
                event.type === "message.updated" &&
                (event.payload as { message: { id: string } }).message.id === queued.message.id,
        );
        expect(updates.map((event) => event.payload)).toEqual([
            expect.objectContaining({
                agentId,
                runId: null,
                mutationId: "steer-queued",
                message: expect.objectContaining({ status: "pending", delivery: "steer" }),
            }),
        ]);
        // A person's steering ends the running turn's run with a boundary.
        const boundary = events.find((event: HappyAgentEvent) => event.type === "run.boundary");
        expect(boundary?.payload).toMatchObject({
            finishedRun: { id: running.message.id, status: "aborted", reason: "steering" },
            startedRun: { id: queued.message.id },
            acceptedMessageIds: [queued.message.id],
        });
        // Taken up: there is nothing left to steer.
        await expect(
            fixture.owner.steerQueuedMessage(agentId, queued.message.id),
        ).rejects.toMatchObject({ status: 409 });
    } finally {
        await fixture.close();
    }
}, 60_000);

it("says when a queue is held, and takes it up when the person steers it", async () => {
    const inference = scriptInference();
    const fixture = await credentialWriterRuntime("owner");
    const agentId = fixture.agent.id;
    try {
        await warmUp(fixture, inference);
        const before = (await fixture.owner.getEvents()).latestCursor;
        await fixture.owner.sendMessage(agentId, { text: STOPPED, mode: writerMode });
        await vi.waitFor(() => expect(inference.asked).toEqual([WARM_UP, STOPPED]), timeLeft());
        const queued = await fixture.owner.sendMessage(agentId, { text: QUEUED, mode: writerMode });
        inference.releaseStopped();
        await vi.waitFor(
            () => expect(inference.asked).toEqual([WARM_UP, STOPPED, AFTER_TOOL]),
            timeLeft(),
        );

        // A stop that is not the person's, such as an archive or another agent's, leaves the
        // queue where it is.
        await fixture.runtime.modules.abort.abort(fixture.ctx, agentId);
        await vi.waitFor(
            async () => {
                const { agent } = await fixture.owner.getAgent(agentId);
                expect(agent).toMatchObject({ status: "idle", queueHeld: true });
            },
            { ...timeLeft(), interval: 25 },
        );
        expect(inference.asked).toEqual([WARM_UP, STOPPED, AFTER_TOOL]);
        const held = (await fixture.owner.getEvents({ after: before })).events.filter(
            (event: HappyAgentEvent) =>
                event.type === "agent.updated" &&
                (event.payload as { changes: { queueHeld?: boolean } }).changes.queueHeld === true,
        );
        expect(held).toHaveLength(1);

        const heldCursor = (await fixture.owner.getEvents()).latestCursor;
        await fixture.owner.steerQueuedMessage(agentId, queued.message.id);
        await vi.waitFor(
            () => expect(inference.asked).toEqual([WARM_UP, STOPPED, AFTER_TOOL, QUEUED]),
            timeLeft(),
        );
        await vi.waitFor(
            async () => {
                const { agent } = await fixture.owner.getAgent(agentId);
                expect(agent).toMatchObject({ status: "idle", queueHeld: false });
            },
            { ...timeLeft(), interval: 25 },
        );
        const resumed = (await fixture.owner.getEvents({ after: heldCursor })).events.filter(
            (event: HappyAgentEvent) =>
                event.type === "agent.updated" &&
                (event.payload as { changes: { queueHeld?: boolean } }).changes.queueHeld === false,
        );
        expect(resumed.length).toBeGreaterThan(0);
        expect((await fixture.owner.getAgentBootstrap(agentId)).pending).toEqual([]);
    } finally {
        await fixture.close();
    }
}, 60_000);

/**
 * Answer a first message before the scenario, so the notices an agent's first turn carries are
 * answered already and nothing but the person's queue can ask for another turn.
 */
async function warmUp(
    fixture: Awaited<ReturnType<typeof credentialWriterRuntime>>,
    inference: ReturnType<typeof scriptInference>,
): Promise<void> {
    await fixture.owner.sendMessage(fixture.agent.id, { text: WARM_UP, mode: writerMode });
    await vi.waitFor(() => expect(inference.asked).toEqual([WARM_UP]), timeLeft());
    await vi.waitFor(
        async () =>
            expect((await fixture.owner.getAgent(fixture.agent.id)).agent.status).toBe("idle"),
        { ...timeLeft(), interval: 25 },
    );
}

function lastUserText(request: SessionRunRequest): string {
    const message = request.context.messages.findLast((entry) => entry.role === "user");
    return (
        message?.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("") ?? ""
    );
}

function done(state: "normal" | "tool_call"): SessionEvent {
    return { type: "done", state, tokens: { input: 0, output: 0 } };
}
