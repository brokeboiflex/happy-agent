import { createServer as createNetServer } from "node:net";
import os from "node:os";
import { Value } from "@sinclair/typebox/value";
import { createAgentGym, type AgentGym, type GymSseFrame } from "@slopus/happy-agent-gym";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
// The mesh contract is newer than the published client the gym is pinned to. These scenarios
// call the routes directly and hold every answer to this repository's client schemas.
import { healthResponseSchema } from "../../happy-agent-client/sources/protocol/daemon.js";
import {
    meshUpdatedPayloadSchema,
    type MeshUpdatedPayload,
} from "../../happy-agent-client/sources/protocol/events.js";
import {
    meshNodeListResponseSchema,
    meshWakeResponseSchema,
    type MeshNode,
    type MeshNodeListResponse,
    type MeshWakeResponse,
} from "../../happy-agent-client/sources/protocol/mesh.js";

const running: AgentGym[] = [];
const cleanups: Array<() => void> = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    await Promise.all(running.splice(0).map((gym) => gym.dispose()));
});

const TOKENS = {
    desktop: "d".repeat(43),
    sleeper: "s".repeat(43),
    relay: "r".repeat(43),
    legacy: "l".repeat(43),
};
type RawNode = keyof typeof TOKENS;
/** TEST-NET-3: a documentation range no machine has an interface on, so no daemon here sends. */
const SLEEPER_INTERFACE = {
    name: "Ethernet",
    address: "203.0.113.20",
    netmask: "255.255.255.0",
    broadcast: "203.0.113.255",
    mac: "d8:bb:c1:12:34:56",
};
const SLEEPER_TARGET = {
    mac: SLEEPER_INTERFACE.mac,
    address: SLEEPER_INTERFACE.address,
    netmask: SLEEPER_INTERFACE.netmask,
};
type Command = { name: string; arguments: Record<string, unknown> };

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
function serverConfig(port: number): string {
    return (
        `[peer_messaging]\nenabled=true\nnode_id="server"\nlisten=true\nport=${port}\n` +
        Object.entries(TOKENS)
            .map(([id, token]) => `[peer_messaging.peers.${id}]\nrole="accept"\ntoken="${token}"\n`)
            .join("")
    );
}
function desktopConfig(port: number): string {
    return `[peer_messaging]\nenabled=true\nnode_id="desktop"\nlisten=false\n[peer_messaging.peers.server]\nrole="connect"\nurl="ws://127.0.0.1:${port}"\ntoken="${TOKENS.desktop}"\n`;
}
async function fixture(config: string) {
    const commands: Command[] = [];
    const gym = await createAgentGym({
        config,
        permissionMode: "full_access",
        inference: (request) => {
            if (request.sessionId.startsWith("naming:"))
                return { content: [{ type: "text", text: "Mesh verification" }] };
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
/** `POST /v0/mesh/nodes/:nodeId/wake`, sent the way the client sends it. */
async function wake(gym: AgentGym, nodeId: string): Promise<MeshWakeResponse> {
    const result = await gym.raw.ok<MeshWakeResponse>("POST", `/v0/mesh/nodes/${nodeId}/wake`, {});
    expect(Value.Check(meshWakeResponseSchema, result)).toBe(true);
    return result;
}
async function tool(f: Fixture, name: string, args: Record<string, unknown>): Promise<any> {
    f.commands.push({ name, arguments: args });
    await f.gym.send(`Use ${name} for this authorized mesh verification.`, {
        permissionMode: "full_access",
    });
    return JSON.parse(f.gym.inference.toolResults().at(-1)!.text);
}
async function nodes(gym: AgentGym): Promise<MeshNodeListResponse> {
    const list = await gym.raw.ok<MeshNodeListResponse>("GET", "/v0/mesh/nodes");
    expect(Value.Check(meshNodeListResponseSchema, list)).toBe(true);
    return list;
}
async function node(gym: AgentGym, nodeId: string): Promise<MeshNode> {
    return (await nodes(gym)).nodes.find((entry) => entry.nodeId === nodeId)!;
}
async function waitForNode(
    gym: AgentGym,
    nodeId: string,
    ready: (entry: MeshNode) => boolean,
    description: string,
): Promise<MeshNode> {
    return await gym.waitUntil(
        async () => {
            const entry = await node(gym, nodeId);
            return entry !== undefined && ready(entry) ? entry : undefined;
        },
        description,
        20000,
    );
}
const described = (entry: MeshNode) => entry.online && entry.record !== null;

/** A hand-written peer: the frames on the wire are exactly the ones a scenario names. */
async function rawPeer(gym: AgentGym, port: number, nodeId: RawNode, mesh: boolean) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/p2p/v1/session`, {
        headers: {
            Authorization: `Bearer ${TOKENS[nodeId]}`,
            "X-Happy-Peer": nodeId,
            ...(mesh ? { "X-Happy-Peer-Features": "mesh" } : {}),
        },
        maxPayload: 128 * 1024,
        perMessageDeflate: false,
    });
    ws.on("error", () => undefined);
    cleanups.push(() => ws.terminate());
    const frames: Array<Record<string, any>> = [];
    ws.on("message", (data) => {
        const frame = JSON.parse(data.toString());
        frames.push(frame);
        if (frame.type === "hello")
            ws.send(
                JSON.stringify({ type: "ready", version: 1, nodeId, sessionId: frame.sessionId }),
            );
    });
    await gym.waitUntil(
        () => frames.find((frame) => frame.type === "ready"),
        `raw peer ${nodeId} authenticates`,
    );
    return { ws, frames };
}
function record(name: string, interfaces: unknown[]) {
    return {
        name,
        platform: "win32",
        arch: "x64",
        hostname: name.toUpperCase(),
        version: "raw",
        cpu: { model: "Test CPU", cores: 16 },
        memoryBytes: 64 * 1024 ** 3,
        gpus: [{ name: "NVIDIA GeForce RTX 4090", vendor: "nvidia", vramBytes: 24 * 1024 ** 3 }],
        services: {},
        interfaces,
        tailscale: [],
    };
}

describe("a mesh of two daemons joined by one peer session", () => {
    it("exchanges records when the session opens, publishes them live, and keeps a peer's record while it is down and across a restart", async () => {
        const port = await freePort();
        const server = await fixture(serverConfig(port));
        const health = await server.gym.raw.ok<Record<string, any>>("GET", "/v0/health");
        expect(Value.Check(healthResponseSchema, health)).toBe(true);
        expect(health.capabilities.mesh).toBe(true);
        const stream = server.gym.stream("/v0/events/stream");
        cleanups.push(() => stream.close());
        await stream.opened();
        // Before any peer connects the registry already lists every configured peer.
        expect(await node(server.gym, "desktop")).toEqual({
            nodeId: "desktop",
            self: false,
            online: false,
            since: null,
            record: null,
            recordedAt: null,
            wakeable: false,
            // It is in the person's happy.toml, so the daemon does not offer to remove it.
            source: "config",
            removable: false,
            peerControlsThis: true,
        });

        const desktop = await fixture(desktopConfig(port));
        const started = Date.now();
        const seenByServer = await waitForNode(
            server.gym,
            "desktop",
            described,
            "the server learns the desktop's record",
        );
        const seenByDesktop = await waitForNode(
            desktop.gym,
            "server",
            described,
            "the desktop learns the server's record",
        );
        // Each daemon describes itself with the name its own configuration reports.
        const desktopName = (await desktop.gym.client.getConfig()).config.node!.name;
        const serverName = (await server.gym.client.getConfig()).config.node!.name;
        for (const [entry, name] of [
            [seenByServer, desktopName],
            [seenByDesktop, serverName],
        ] as const) {
            expect(entry.record).toMatchObject({
                name,
                platform: process.platform,
                arch: process.arch,
                hostname: os.hostname(),
                version: "gym",
                cpu: { cores: os.cpus().length },
                memoryBytes: os.totalmem(),
                services: {},
            });
            expect(entry.recordedAt).toBeGreaterThanOrEqual(started - 5000);
            expect(entry.since).toBeGreaterThanOrEqual(started - 5000);
        }
        const own = (await nodes(desktop.gym)).nodes[0]!;
        expect(own).toMatchObject({ nodeId: "desktop", self: true, online: true });
        // What the server stores is exactly what the desktop says about itself.
        expect(seenByServer.record).toEqual(own.record);

        // The pinned client hands an event it does not know through untouched.
        const live = (frame: GymSseFrame, online: boolean): MeshUpdatedPayload | undefined => {
            if (frame.event !== "mesh.updated") return undefined;
            const payload = (frame.data as { payload: MeshUpdatedPayload }).payload;
            const entry = payload.nodes.find((candidate) => candidate.nodeId === "desktop");
            return entry?.online === online && entry.record !== null ? payload : undefined;
        };
        const up = await stream.waitFor(
            (frame) => live(frame, true) !== undefined,
            "the stream announces the desktop's record",
        );
        expect(Value.Check(meshUpdatedPayloadSchema, live(up, true))).toBe(true);
        expect(live(up, true)!.nodes.map((entry) => entry.nodeId)).toEqual([
            "server",
            "desktop",
            "legacy",
            "relay",
            "sleeper",
        ]);

        // The desktop goes away. Its record stays, and the stream says it is offline.
        const beforeDown = Date.now();
        running.splice(running.indexOf(desktop.gym), 1);
        await desktop.gym.dispose();
        const offline = await waitForNode(
            server.gym,
            "desktop",
            (entry) => !entry.online,
            "the server sees the desktop go offline",
        );
        expect(offline.record).toEqual(seenByServer.record);
        expect(offline.recordedAt).toBe(seenByServer.recordedAt);
        expect(offline.since).toBeGreaterThanOrEqual(beforeDown - 1000);
        expect(offline.wakeable).toBe(seenByServer.wakeable);
        const down = await stream.waitFor(
            (frame) => live(frame, false) !== undefined,
            "the stream announces the desktop going offline",
        );
        expect(live(down, false)!.version > live(up, true)!.version).toBe(true);
        const versionBeforeRestart = (await nodes(server.gym)).version;
        stream.close();

        // The server restarts while the desktop is still down. Nothing about it is forgotten.
        await server.gym.restart();
        const restored = await nodes(server.gym);
        expect(restored.nodes.find((entry) => entry.nodeId === "desktop")).toEqual(offline);
        expect(restored.version > versionBeforeRestart).toBe(true);
        expect(server.gym.errors).toEqual([]);
    }, 90000);

    it("carries a wake request over the peer session to every node that is awake, and reports who sent", async () => {
        const port = await freePort();
        const server = await fixture(serverConfig(port));
        const desktop = await fixture(desktopConfig(port));
        await waitForNode(server.gym, "desktop", described, "the desktop joins the mesh");
        await waitForNode(desktop.gym, "server", described, "the server joins the mesh");

        // A peer that never advertised the mesh keeps version 1 messaging and hears nothing new.
        const legacy = await rawPeer(server.gym, port, "legacy", false);
        await waitForNode(
            server.gym,
            "legacy",
            (entry) => entry.online,
            "the legacy peer connects",
        );
        expect(legacy.frames.map((frame) => frame.type)).toEqual(["hello", "ready"]);
        expect(await wake(server.gym, "legacy")).toMatchObject({
            sent: false,
            outcome: "no_record",
            attempts: [],
        });

        // The sleeper announces an interface on a subnet neither daemon has, then goes to sleep.
        const sleeper = await rawPeer(server.gym, port, "sleeper", true);
        await server.gym.waitUntil(
            () => sleeper.frames.find((frame) => frame.type === "node"),
            "the server announces itself to the sleeper",
        );
        sleeper.ws.send(
            JSON.stringify({ type: "node", node: record("Sleeper", [SLEEPER_INTERFACE]) }),
        );
        const awake = await waitForNode(server.gym, "sleeper", described, "the sleeper's record");
        expect(awake).toMatchObject({ wakeable: true, record: { hostname: "SLEEPER" } });
        sleeper.ws.terminate();
        await waitForNode(server.gym, "sleeper", (entry) => !entry.online, "the sleeper sleeps");

        // Nobody awake shares its subnet: both real daemons are asked, and both say so.
        const stranded = await wake(server.gym, "sleeper");
        expect(stranded).toMatchObject({
            nodeId: "sleeper",
            sent: false,
            outcome: "no_node_on_subnet",
        });
        expect(stranded.attempts).toEqual([
            { nodeId: "server", self: true, outcome: "no_interface_on_subnet", packets: [] },
            // The desktop daemon answered `wake.send` over the session: a request and its reply.
            { nodeId: "desktop", self: false, outcome: "no_interface_on_subnet", packets: [] },
        ]);

        // A relay on the sleeper's subnet comes online. It is a scripted peer, so the packet it
        // reports is never put on a network.
        const relay = await rawPeer(server.gym, port, "relay", true);
        const packet = {
            interface: "eth0",
            address: "203.0.113.5",
            mac: SLEEPER_INTERFACE.mac,
            destinations: ["203.0.113.255:9", "255.255.255.255:9"],
        };
        relay.ws.on("message", (data) => {
            const frame = JSON.parse(data.toString());
            if (frame.type !== "request") return;
            relay.ws.send(
                JSON.stringify({
                    type: "response",
                    requestId: frame.requestId,
                    ok: true,
                    result: { packets: [packet] },
                }),
            );
        });
        relay.ws.send(
            JSON.stringify({
                type: "node",
                node: record("Relay", [
                    { ...SLEEPER_INTERFACE, name: "eth0", address: "203.0.113.5", mac: packet.mac },
                ]),
            }),
        );
        await waitForNode(server.gym, "relay", described, "the relay joins the mesh");

        const relayed = await wake(server.gym, "sleeper");
        expect(relayed).toMatchObject({ nodeId: "sleeper", sent: true, outcome: "sent" });
        expect(relayed.message).toContain("node relay");
        expect([...relayed.attempts].sort((a, b) => a.nodeId.localeCompare(b.nodeId))).toEqual([
            { nodeId: "desktop", self: false, outcome: "no_interface_on_subnet", packets: [] },
            { nodeId: "relay", self: false, outcome: "sent", packets: [packet] },
            { nodeId: "server", self: true, outcome: "no_interface_on_subnet", packets: [] },
        ]);
        const requests = relay.frames.filter((frame) => frame.type === "request");
        expect(requests).toHaveLength(1);
        expect(requests[0]).toMatchObject({
            method: "wake.send",
            params: { targets: [SLEEPER_TARGET] },
            timeoutMs: 5000,
        });

        // Agents see the same registry and reach the same relay through their tools.
        const listed = await tool(server, "list_nodes", {});
        expect(listed.nodes.map((entry: { nodeId: string }) => entry.nodeId)).toEqual([
            "server",
            "desktop",
            "legacy",
            "relay",
            "sleeper",
        ]);
        expect(listed.nodes[4]).toMatchObject({
            nodeId: "sleeper",
            self: false,
            online: false,
            described: true,
            platform: "win32",
            cpu: "Test CPU (16 cores)",
            memoryGb: 64,
            gpus: [{ name: "NVIDIA GeForce RTX 4090", vendor: "nvidia", vramGb: 24 }],
            canWake: true,
        });
        expect(listed.nodes[0]).toMatchObject({ self: true, online: true, canWake: false });
        expect(listed.nodes[2]).toMatchObject({
            nodeId: "legacy",
            described: false,
            canWake: false,
        });
        expect(JSON.stringify(listed)).not.toContain(SLEEPER_INTERFACE.mac);
        expect(await tool(server, "wake_node", { node_id: "sleeper" })).toMatchObject({
            sent: true,
            outcome: "sent",
        });
        expect(relay.frames.filter((frame) => frame.type === "request")).toHaveLength(2);

        // A node ID nobody configured is not a node, with or without a body.
        const ghost = await server.gym.raw.request("POST", "/v0/mesh/nodes/ghost/wake");
        expect(ghost.status).toBe(404);
        expect(ghost.body).toMatchObject({ code: "not_found" });
        expect(
            (await server.gym.raw.request("POST", "/v0/mesh/nodes/sleeper/wake", { force: 1 }))
                .status,
        ).toBe(400);
        expect(await wake(server.gym, "server")).toMatchObject({ sent: false, outcome: "self" });
        expect(server.gym.errors).toEqual([]);
        expect(desktop.gym.errors).toEqual([]);
    }, 90000);
});
