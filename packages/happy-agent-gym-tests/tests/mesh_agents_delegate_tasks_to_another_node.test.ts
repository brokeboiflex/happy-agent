import { createServer as createNetServer } from "node:net";
import {
    createAgentGym,
    type AgentGym,
    type GymInferenceRequest,
    type GymTurn,
} from "@slopus/happy-agent-gym";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";

const running: AgentGym[] = [];
const cleanups: Array<() => void> = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    await Promise.all(running.splice(0).map((gym) => gym.dispose()));
});

const TOKENS = { pc: "p".repeat(43), legacy: "l".repeat(43) };
type Command = { name: string; arguments: Record<string, unknown> };
/** What the agent a node creates for a handed-over task answers, per request. */
type Remote = (request: GymInferenceRequest) => GymTurn | Promise<GymTurn>;

async function freePort(): Promise<number> {
    const server = createNetServer();
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("No port");
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return address.port;
}
/** The Mac listens on loopback; the PC connects out to it, as a desktop behind NAT would. */
function macConfig(port: number): string {
    return (
        `[peer_messaging]\nenabled=true\nnode_id="mac"\nlisten=true\nport=${port}\n` +
        Object.entries(TOKENS)
            .map(([id, token]) => `[peer_messaging.peers.${id}]\nrole="accept"\ntoken="${token}"\n`)
            .join("")
    );
}
function pcConfig(port: number): string {
    return `[peer_messaging]\nenabled=true\nnode_id="pc"\nlisten=false\n[peer_messaging.peers.mac]\nrole="connect"\nurl="ws://127.0.0.1:${port}"\ntoken="${TOKENS.pc}"\n`;
}
/** The instructions a node gives the agent it creates for a task another node handed over. */
const handedOver = (request: GymInferenceRequest) =>
    request.instructions.includes("is a task handed to this node by agent");

async function fixture(config: string, remote?: Remote) {
    const commands: Command[] = [];
    const gym = await createAgentGym({
        config,
        permissionMode: "full_access",
        inference: async (request) => {
            if (request.sessionId.startsWith("naming:"))
                return { content: [{ type: "text", text: "Mesh delegation" }] };
            if (handedOver(request) && remote !== undefined) return await remote(request);
            const command = commands.shift();
            return command === undefined
                ? { content: [{ type: "text", text: "Observed the mesh." }] }
                : { content: [{ type: "tool_call", ...command }] };
        },
    });
    running.push(gym);
    return { gym, commands };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** Have the node's own agent call one tool, and return what the model was told. */
async function tool(f: Fixture, name: string, args: Record<string, unknown>): Promise<string> {
    f.commands.push({ name, arguments: args });
    await f.gym.send(`Use ${name} for this authorized mesh verification.`, {
        permissionMode: "full_access",
    });
    return f.gym.inference.toolResults().at(-1)!.text;
}
async function online(gym: AgentGym, nodeId: string): Promise<{ wakeable: boolean }> {
    return await gym.waitUntil(
        async () => {
            const list = await gym.raw.ok<{ nodes: Array<Record<string, any>> }>(
                "GET",
                "/v0/mesh/nodes",
            );
            const node = list.nodes.find((entry) => entry.nodeId === nodeId);
            return node?.online === true && node.record !== null
                ? { wakeable: node.wakeable as boolean }
                : undefined;
        },
        `node ${nodeId} joins the mesh`,
        20000,
    );
}
async function pair(remote?: Remote) {
    const port = await freePort();
    const mac = await fixture(macConfig(port));
    const pc = await fixture(pcConfig(port), remote);
    await online(mac.gym, "pc");
    await online(pc.gym, "mac");
    return { port, mac, pc };
}
interface Task {
    name: string;
    agent: { id: string };
    compute: Record<string, unknown>;
}
async function tasks(gym: AgentGym): Promise<Task[]> {
    return (await gym.raw.ok<{ tasks: Task[] }>("GET", "/v0/tasks")).tasks;
}
/** Every message of an agent's conversation, as the API serves it. */
async function conversation(gym: AgentGym, agentId?: string) {
    return (await gym.history(agentId)).runs.flatMap((run) => run.messages);
}
/** The messages other agents sent into a conversation; the agent's own carry no sender. */
async function received(gym: AgentGym, agentId?: string) {
    return (await conversation(gym, agentId)).filter(
        (message) => message.role === "agent" && message.metadata.senderAgentId !== undefined,
    );
}
const mentions = (value: unknown, text: string) => JSON.stringify(value).includes(text);

describe("an agent on one node hands a task to another node", () => {
    it("runs it there as a visible conversation and returns the remote agent's final answer as the tool result", async () => {
        let turns = 0;
        const { mac, pc } = await pair(() => {
            // The remote agent says something, uses a tool, and only then gives its answer.
            turns++;
            return turns === 1
                ? {
                      content: [
                          { type: "text", text: "PROGRESS_NOTE_BEFORE_A_TOOL" },
                          { type: "tool_call", name: "list_nodes", arguments: {} },
                      ],
                  }
                : {
                      content: [
                          { type: "text", text: "PC_RENDER_DONE: three frames are in my folder." },
                      ],
                  };
        });
        const macAgent = mac.gym.defaultSessionId;

        const result = await tool(mac, "delegate_to_node", {
            node_id: "pc",
            title: "Render the title frames",
            text: "Render three frames of the title screen and say where they are.",
        });
        // The tool result is the remote agent's final message, and only that.
        expect(result).toContain("finished. Its answer follows, verbatim.");
        expect(result).toContain("PC_RENDER_DONE: three frames are in my folder.");
        expect(result).not.toContain("PROGRESS_NOTE_BEFORE_A_TOOL");

        // On the PC the work is an ordinary task with a folder and a conversation of its own.
        const created = (await tasks(pc.gym)).filter(
            (task) => task.name === "Render the title frames",
        );
        expect(created).toHaveLength(1);
        const remoteAgent = created[0]!.agent.id;
        expect(result).toContain(`Agent ${remoteAgent} on node pc`);
        const remoteMessages = await conversation(pc.gym, remoteAgent);
        expect(remoteMessages[0]).toMatchObject({
            role: "agent",
            metadata: {
                senderAgentId: macAgent,
                senderAgentExplanation: "Render the title frames",
            },
        });
        expect(mentions(remoteMessages[0], `Message from agent ${macAgent} on node mac`)).toBe(
            true,
        );
        expect(mentions(remoteMessages[0], "Render three frames of the title screen")).toBe(true);
        expect(mentions(remoteMessages, "PC_RENDER_DONE")).toBe(true);
        // Its model was told whose task this is and that its final message is what goes back.
        const asked = pc.gym.inference.requests.filter(
            (request) => request.sessionId === remoteAgent,
        );
        expect(asked).toHaveLength(2);
        expect(asked[0]!.instructions).toContain(
            `handed to this node by agent ${macAgent} on node mac`,
        );
        expect(asked[0]!.messages.at(-1)).toMatchObject({
            role: "agent",
            author: { id: `mac/${macAgent}` },
        });
        // It runs on that node's own default model, in the mode of the agent that asked.
        expect(asked[0]!.model).toBe(pc.gym.selection.modelId);

        // The answer reached the asking agent once: as the tool result, not also as a message.
        expect(await received(mac.gym)).toEqual([]);

        // The agents of the other node can be listed, so a known one can be messaged.
        const listed = JSON.parse(await tool(mac, "list_node_agents", { node_id: "pc" }));
        expect(listed.nodeId).toBe("pc");
        expect(listed.agents).toContainEqual({
            agentId: remoteAgent,
            name: "Render the title frames",
            kind: "task",
            description: expect.stringContaining("Task working in"),
        });
        expect(listed.agents.some((agent: { kind: string }) => agent.kind === "bot")).toBe(true);
        // A follow-up reaches that agent through ordinary peer messaging.
        expect(
            JSON.parse(
                await tool(mac, "send_peer_agent_message", {
                    node_id: "pc",
                    to_agent_id: remoteAgent,
                    text: "Thanks, keep the frames.",
                }),
            ),
        ).toMatchObject({ accepted: true });
        expect(mac.gym.errors).toEqual([]);
        expect(pc.gym.errors).toEqual([]);
    }, 90000);

    it("returns still running, then delivers the final answer once as a message across a dropped link and restarts of both daemons", async () => {
        let release!: () => void;
        const released = new Promise<void>((resolve) => {
            release = resolve;
        });
        const { mac, pc } = await pair(async () => {
            // The remote agent works for as long as the scenario needs.
            await released;
            return { content: [{ type: "text", text: "PC_LATE_ANSWER: the long job is done." }] };
        });

        const started = await tool(mac, "delegate_to_node", {
            node_id: "pc",
            title: "Train the long job",
            text: "Run the long job and report the result.",
            wait_seconds: 1,
        });
        // The bounded wait ended first: the caller is told plainly, with the task to ask about.
        expect(started).toContain("The task is still running.");
        expect(started).toContain("will arrive as a message");
        const taskId = /task_id ([a-z0-9]+)/.exec(started)![1]!;
        const remoteAgent = /agent ([a-z0-9]+) on node pc/.exec(started)![1]!;
        expect(await tool(mac, "check_node_task", { task_id: taskId })).toContain(
            "The task is still running.",
        );

        // The Mac goes down. While it is away the PC finishes the task, and then restarts too,
        // so the outcome has to survive in its store with nobody to tell.
        await mac.gym.restart({
            whileStopped: async () => {
                release();
                await pc.gym.waitUntil(
                    async () =>
                        mentions(await conversation(pc.gym, remoteAgent), "PC_LATE_ANSWER")
                            ? true
                            : undefined,
                    "the PC finishes the task while the Mac is down",
                    20000,
                );
                await pc.gym.restart();
            },
        });

        // Both are back. The outcome arrives in the asking agent's conversation as a message.
        const report = await mac.gym.waitUntil(
            async () =>
                (await received(mac.gym)).find((message) => mentions(message, "PC_LATE_ANSWER")),
            "the final answer reaches the asking agent after both restarts",
            30000,
        );
        expect(report.metadata).toMatchObject({
            senderAgentId: remoteAgent,
            senderAgentExplanation: "Finished: final answer",
        });
        expect(
            mentions(
                report,
                `Agent ${remoteAgent} on node pc, working on \\"Train the long job\\", finished`,
            ),
        ).toBe(true);
        // The model of the asking agent was shown it, from the remote agent.
        const shown = await mac.gym.waitUntil(
            () =>
                mac.gym.inference.requests
                    .flatMap((request) => request.messages)
                    .find((message) => mentions(message, "PC_LATE_ANSWER")),
            "the asking agent's model receives the report",
        );
        expect(shown).toMatchObject({ role: "agent", author: { id: `pc/${remoteAgent}` } });

        // Asking again returns the same outcome and changes nothing.
        const checked = await tool(mac, "check_node_task", { task_id: taskId });
        expect(checked).toContain("PC_LATE_ANSWER: the long job is done.");
        // The PC restarts once more and the link returns: it has nothing left to report.
        await pc.gym.restart();
        await online(mac.gym, "pc");
        expect(await tool(mac, "check_node_task", { task_id: taskId })).toContain("PC_LATE_ANSWER");
        expect(await received(mac.gym)).toHaveLength(1);
        expect(mac.gym.errors).toEqual([]);
        expect(pc.gym.errors).toEqual([]);
    }, 120000);

    it("tells the asking agent plainly why a task did not run, failed, or was cancelled", async () => {
        let hold!: () => void;
        const held = new Promise<void>((resolve) => {
            hold = resolve;
        });
        const { port, mac, pc } = await pair(async (request) => {
            if (mentions(request.messages, "FAIL_THIS_TASK"))
                return { error: { message: "PC_PROVIDER_EXPLODED: no credit left." } };
            await held;
            return { content: [{ type: "text", text: "never said" }] };
        });
        cleanups.push(() => hold());
        const delegate = async (args: Record<string, unknown>) =>
            await tool(mac, "delegate_to_node", { title: "Probe", text: "Do the probe.", ...args });

        // A node nobody configured.
        expect(await delegate({ node_id: "nas" })).toContain(
            "No node with the ID nas is configured here",
        );
        // A model the other node does not offer: the refusal lists what it does offer.
        const model = await delegate({ node_id: "pc", model: "no-such-model" });
        expect(model).toContain('Node pc does not offer the model "no-such-model"');
        expect(model).toContain(pc.gym.selection.modelId);
        expect((await tasks(pc.gym)).filter((task) => task.name === "Probe")).toEqual([]);
        // The remote run failed: the remote error text comes back.
        const failed = await delegate({ node_id: "pc", text: "FAIL_THIS_TASK now." });
        expect(failed).toContain("stopped without answering");
        expect(failed).toContain("PC_PROVIDER_EXPLODED: no credit left.");
        // A peer that connects without the mesh extension.
        const legacy = new WebSocket(`ws://127.0.0.1:${port}/p2p/v1/session`, {
            headers: { Authorization: `Bearer ${TOKENS.legacy}`, "X-Happy-Peer": "legacy" },
            perMessageDeflate: false,
        });
        legacy.on("error", () => undefined);
        cleanups.push(() => legacy.terminate());
        legacy.on("message", (data) => {
            const frame = JSON.parse(data.toString());
            if (frame.type === "hello")
                legacy.send(
                    JSON.stringify({
                        type: "ready",
                        version: 1,
                        nodeId: "legacy",
                        sessionId: frame.sessionId,
                    }),
                );
        });
        await mac.gym.waitUntil(async () => {
            const list = await mac.gym.raw.ok<{ nodes: Array<Record<string, any>> }>(
                "GET",
                "/v0/mesh/nodes",
            );
            return list.nodes.find((node) => node.nodeId === "legacy")?.online === true
                ? true
                : undefined;
        }, "the legacy peer connects");
        expect(await delegate({ node_id: "legacy" })).toContain(
            "its daemon does not support the mesh",
        );

        // Cancelled: the task runs, the caller stops waiting, then stops the task.
        const running_ = await delegate({ node_id: "pc", wait_seconds: 0 });
        expect(running_).toContain("The task is still running.");
        const taskId = /task_id ([a-z0-9]+)/.exec(running_)![1]!;
        const remoteAgent = /agent ([a-z0-9]+) on node pc/.exec(running_)![1]!;
        const cancelled = await tool(mac, "cancel_node_task", { task_id: taskId });
        expect(cancelled).toContain('The task "Probe" on node pc was cancelled.');
        await pc.gym.waitUntil(async () => {
            const history = await pc.gym.history(remoteAgent);
            return history.runs.some((run) => run.status === "aborted") ? true : undefined;
        }, "the PC aborts the cancelled task's run");
        expect(await tool(mac, "check_node_task", { task_id: taskId })).toContain("was cancelled");
        // The tool that cancelled it was told; the same news does not also arrive as a message.
        expect(
            (await received(mac.gym)).filter((message) => mentions(message, "cancelled")),
        ).toEqual([]);
        // Somebody else's task, or none at all, cannot be checked or cancelled.
        expect(
            await tool(mac, "check_node_task", { task_id: "nosuchtaskatall123456789" }),
        ).toContain("No task nosuchtaskatall123456789 handed over by this agent");

        // Offline: the PC is gone. The answer says so, and how to bring it back if it can be.
        const { wakeable } = await online(mac.gym, "pc");
        running.splice(running.indexOf(pc.gym), 1);
        await pc.gym.dispose();
        await mac.gym.waitUntil(async () => {
            const list = await mac.gym.raw.ok<{ nodes: Array<Record<string, any>> }>(
                "GET",
                "/v0/mesh/nodes",
            );
            return list.nodes.find((node) => node.nodeId === "pc")?.online === false
                ? true
                : undefined;
        }, "the Mac sees the PC go offline");
        const offline = await delegate({ node_id: "pc" });
        expect(offline).toContain("Node pc is offline");
        expect(offline).toContain(
            wakeable ? "call wake_node for it" : "has to be started on that machine",
        );
        expect(mac.gym.errors).toEqual([]);
    }, 120000);
});
