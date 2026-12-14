import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentModuleHooks, AgentSystemRef } from "@slopus/happy-agent-base";
import type { SystemMonitorGpu } from "@slopus/happy-agent-client";
import { Type } from "@sinclair/typebox";
import { withLifetime } from "@steve.kite/stdlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import type { BotsModule } from "../../sources/bots/index.js";
import { DurableFunctionsModule } from "../../sources/durableFunctions/index.js";
import { defineMeshRpcMethod, MeshModule, type MeshSnapshot } from "../../sources/mesh/index.js";
import type { MeshOsInterfaces } from "../../sources/mesh/impl/meshInterfaces.js";
import { queryMeshNodes } from "../../sources/mesh/persistence/meshNodes.js";
import type { NodeModule } from "../../sources/node/index.js";
import { PeerMessagingModule } from "../../sources/peerMessaging/index.js";
import type { SurfacesModule } from "../../sources/surfaces/index.js";
import {
    durableFunctionsHarness,
    waitForCondition,
} from "../durableFunctions/support/durableFunctionsHarness.js";
import { testConfigRootedAt } from "../support/configModule.js";
import { moduleDatabase, type ModuleDatabase } from "../support/moduleDatabase.js";

const agents = {} as AgentSystemRef;
const cleanup: Array<() => Promise<void> | void> = [];
const ZERO = "00:00:00:00:00:00";
const TOKENS = { desktop: "d".repeat(43), sleeper: "s".repeat(43), legacy: "l".repeat(43) };

/** No interface a magic packet could leave by: nothing in this file may reach a real network. */
const tunnelsOnly: MeshOsInterfaces = {
    lo0: [
        {
            address: "127.0.0.1",
            netmask: "255.0.0.0",
            family: "IPv4",
            mac: ZERO,
            internal: true,
            cidr: null,
        },
    ],
    utun4: [
        {
            address: "100.72.10.5",
            netmask: "255.255.255.255",
            family: "IPv4",
            mac: ZERO,
            internal: false,
            cidr: null,
        },
    ],
};
/** An interface in a documentation range no machine owns, so binding it always fails. */
const documentationLan: MeshOsInterfaces = {
    ...tunnelsOnly,
    en0: [
        {
            address: "203.0.113.5",
            netmask: "255.255.255.0",
            family: "IPv4",
            mac: "a4:83:e7:12:34:56",
            internal: false,
            cidr: null,
        },
    ],
};
let interfaces: MeshOsInterfaces;

beforeEach(() => {
    interfaces = tunnelsOnly;
    vi.spyOn(os, "networkInterfaces").mockImplementation(() => interfaces);
});
afterEach(async () => {
    for (const dispose of cleanup.splice(0).reverse()) await dispose();
    vi.restoreAllMocks();
});

async function freePort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("No port");
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return address.port;
}
const serverToml = (port: number) =>
    `[peer_messaging]\nenabled=true\nnode_id="server"\nlisten=true\nport=${String(port)}\n` +
    Object.entries(TOKENS)
        .map(([id, token]) => `[peer_messaging.peers.${id}]\nrole="accept"\ntoken="${token}"\n`)
        .join("");
const desktopToml = (port: number) =>
    `[peer_messaging]\nenabled=true\nnode_id="desktop"\n[peer_messaging.peers.server]\nrole="connect"\nurl="ws://127.0.0.1:${String(port)}"\ntoken="${TOKENS.desktop}"\n`;

interface Installation {
    readonly root: string;
    readonly database: ModuleDatabase;
}
/** The modules of one installation over a database and home that outlive them, like a daemon. */
async function start(
    installation: Installation | undefined,
    toml: string,
    name: string,
    gpus: SystemMonitorGpu[] = [],
) {
    const root = installation?.root ?? (await mkdtemp(join(tmpdir(), "mesh-module-")));
    const config = await testConfigRootedAt(root, toml);
    const durableModule = new DurableFunctionsModule();
    const bots = { forAgent: async () => undefined } as unknown as BotsModule;
    // The installation's display name, which a person can change while the daemon runs.
    let displayName = name;
    const renamed = new Set<() => void>();
    const node = {
        get: async () => ({ name: displayName, avatar: null }),
        onUpdated: (listener: () => void) => {
            renamed.add(listener);
            return () => renamed.delete(listener);
        },
    } as unknown as NodeModule;
    const rename = (next: string): void => {
        displayName = next;
        for (const listener of renamed) listener();
    };
    const surfaces = { hostGpus: async () => gpus } as unknown as SurfacesModule;
    const peers = new PeerMessagingModule(config, bots, durableModule);
    const mesh = new MeshModule(config, node, peers, surfaces, durableModule);
    const database =
        installation?.database ??
        moduleDatabase([...durableModule.migrations, ...mesh.migrations], `mesh-${name}`);
    const durable = await durableFunctionsHarness(`mesh-${name}`, {
        database,
        module: durableModule,
        start: false,
    });
    const ctx = database.context;
    const snapshots: MeshSnapshot[] = [];
    mesh.onUpdated((snapshot) => snapshots.push(snapshot));
    const peerHooks = peers.beforeStart(ctx, agents);
    const meshHooks: AgentModuleHooks = await mesh.beforeStart(ctx);
    await durable.start();
    await peerHooks.afterStart!(ctx, agents);
    await meshHooks.afterStart!(ctx, agents);
    let stopped = false;
    const stop = async (): Promise<void> => {
        if (stopped) return;
        stopped = true;
        await mesh.close();
        await peers.close(ctx);
        durable.close();
    };
    // Disposal runs newest first: the modules stop before their database and home go away.
    if (installation === undefined) {
        cleanup.push(async () => await rm(root, { recursive: true, force: true }));
        cleanup.push(() => database.close());
    }
    cleanup.push(stop);
    return {
        installation: { root, database },
        peers,
        mesh,
        meshHooks,
        ctx,
        snapshots,
        stop,
        rename,
    };
}
type Started = Awaited<ReturnType<typeof start>>;

async function peer(of: Started, nodeId: string) {
    return (await of.mesh.nodes(of.ctx)).nodes.find((node) => node.nodeId === nodeId);
}
async function online(of: Started, nodeId: string, described = true): Promise<void> {
    await waitForCondition(async () => {
        const node = await peer(of, nodeId);
        return node?.online === true && (!described || node.record !== null);
    });
}

/** A hand-written peer, so the frames on the wire are exactly the ones a test names. */
async function rawPeer(port: number, nodeId: keyof typeof TOKENS, mesh: boolean) {
    const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/p2p/v1/session`, {
        headers: {
            Authorization: `Bearer ${TOKENS[nodeId]}`,
            "X-Happy-Peer": nodeId,
            ...(mesh ? { "X-Happy-Peer-Features": "mesh" } : {}),
        },
        perMessageDeflate: false,
    });
    ws.on("error", () => undefined);
    cleanup.push(() => ws.terminate());
    const frames: Array<Record<string, unknown>> = [];
    let features: string | undefined;
    ws.on("upgrade", (response) => {
        features = response.headers["x-happy-peer-features"] as string | undefined;
    });
    ws.on("message", (data) => {
        const frame = JSON.parse(data.toString()) as Record<string, unknown>;
        frames.push(frame);
        if (frame.type === "hello")
            ws.send(
                JSON.stringify({ type: "ready", version: 1, nodeId, sessionId: frame.sessionId }),
            );
    });
    await waitForCondition(() => frames.some((frame) => frame.type === "ready"));
    return { ws, frames, features: () => features };
}

const echo = defineMeshRpcMethod({
    name: "test.echo",
    params: Type.Object({ text: Type.String() }),
    result: Type.Object({ text: Type.String(), from: Type.String() }),
});

describe("two installations joined by one peer session", () => {
    it("exchange their records when the session opens and announce a changed record again", async () => {
        const port = await freePort();
        const server = await start(undefined, serverToml(port), "Server node", [
            {
                name: "NVIDIA GeForce RTX 4090",
                vendor: "nvidia",
                usagePercent: 3,
                memoryTotalBytes: 24 * 1024 ** 3,
                memoryUsedBytes: 1024 ** 3,
                temperatureCelsius: 40,
                powerWatts: 30,
            },
        ]);
        const desktop = await start(undefined, desktopToml(port), "Desktop node");
        await online(server, "desktop");
        await online(desktop, "server");

        const seenByDesktop = await desktop.mesh.nodes(desktop.ctx);
        expect(seenByDesktop.nodes.map((node) => [node.nodeId, node.self, node.online])).toEqual([
            ["desktop", true, true],
            ["server", false, true],
        ]);
        expect(seenByDesktop.nodes[1]!.record).toMatchObject({
            name: "Server node",
            platform: process.platform,
            arch: process.arch,
            cpu: { cores: os.cpus().length },
            memoryBytes: os.totalmem(),
            gpus: [
                { name: "NVIDIA GeForce RTX 4090", vendor: "nvidia", vramBytes: 24 * 1024 ** 3 },
            ],
            services: {},
            interfaces: [],
            tailscale: ["100.72.10.5"],
        });
        expect(seenByDesktop.nodes[1]!.wakeable).toBe(false);
        expect((await peer(server, "desktop"))!.record).toMatchObject({ name: "Desktop node" });
        // Each published snapshot is the whole registry under a newer version.
        const versions = desktop.snapshots.map((snapshot) => snapshot.version);
        expect(versions).toEqual([...versions].sort());
        expect(desktop.snapshots.at(-1)).toEqual(seenByDesktop);

        // The system now reports another adapter and the person renames the installation; the
        // next record says both to the peer.
        interfaces = documentationLan;
        desktop.rename("Renamed desktop");
        await waitForCondition(
            async () => (await peer(server, "desktop"))!.record?.interfaces.length === 1,
        );
        expect((await peer(server, "desktop"))!).toMatchObject({
            wakeable: true,
            record: {
                name: "Renamed desktop",
                interfaces: [
                    {
                        name: "en0",
                        address: "203.0.113.5",
                        netmask: "255.255.255.0",
                        broadcast: "203.0.113.255",
                        mac: "a4:83:e7:12:34:56",
                    },
                ],
            },
        });
    });

    it("carry a typed request to the other node's handler and bring back its result or a typed error", async () => {
        const port = await freePort();
        const server = await start(undefined, serverToml(port), "Server node");
        const desktop = await start(undefined, desktopToml(port), "Desktop node");
        const seen: unknown[] = [];
        const aborted: boolean[] = [];
        server.mesh.registerRpcHandler(echo, async (_ctx, params, caller) => {
            seen.push(params);
            if (params.text === "throw") throw new Error("/private/path leaked in a local error");
            // A newer node may answer with more than an older caller's schema names.
            const answer = { text: params.text.toUpperCase(), from: caller.nodeId, extra: true };
            return answer;
        });
        const stall = defineMeshRpcMethod({
            name: "test.stall",
            params: Type.Object({}),
            result: Type.Object({}),
        });
        server.mesh.registerRpcHandler(stall, async (ctx) => {
            await new Promise<void>((resolve) =>
                ctx.lifetime!.addEventListener("abort", () => resolve(), { once: true }),
            );
            aborted.push(true);
            return {};
        });
        expect(() =>
            server.mesh.registerRpcHandler(echo, async () => ({ text: "", from: "" })),
        ).toThrow("already has a handler");
        await online(server, "desktop");
        await online(desktop, "server");

        expect(await desktop.mesh.request(desktop.ctx, "server", echo, { text: "hello" })).toEqual({
            ok: true,
            result: { text: "HELLO", from: "desktop" },
        });
        // A newer caller's extra parameter is dropped before the handler sees it.
        const newer = defineMeshRpcMethod({
            name: "test.echo",
            params: Type.Object({ text: Type.String(), added: Type.Optional(Type.Number()) }),
            result: Type.Object({ text: Type.String() }),
        });
        expect(
            await desktop.mesh.request(desktop.ctx, "server", newer, { text: "more", added: 1 }),
        ).toEqual({ ok: true, result: { text: "MORE" } });
        expect(seen).toEqual([{ text: "hello" }, { text: "more" }]);

        const errors = async (
            nodeId: string,
            method: Parameters<MeshModule["request"]>[2],
            params: unknown,
            timeoutMs?: number,
        ) => {
            const answer = await desktop.mesh.request(
                desktop.ctx,
                nodeId,
                method,
                params,
                timeoutMs === undefined ? {} : { timeoutMs },
            );
            return answer.ok ? "ok" : answer.error.code;
        };
        const unknown = defineMeshRpcMethod({
            name: "test.missing",
            params: Type.Object({}),
            result: Type.Object({}),
        });
        const wrongShape = defineMeshRpcMethod({
            name: "test.echo",
            params: Type.Object({ text: Type.Number() }),
            result: Type.Object({}),
        });
        const wrongResult = defineMeshRpcMethod({
            name: "test.echo",
            params: Type.Object({ text: Type.String() }),
            result: Type.Object({ count: Type.Number() }),
        });
        expect(await errors("server", unknown, {})).toBe("unknown_method");
        expect(await errors("server", echo, { text: 1 })).toBe("invalid_params");
        expect(await errors("server", wrongShape, { text: 1 })).toBe("invalid_params");
        expect(await errors("server", wrongResult, { text: "x" })).toBe("invalid_result");
        expect(await errors("ghost", echo, { text: "x" })).toBe("peer_offline");
        expect(await errors("server", echo, { text: "x".repeat(200_000) })).toBe("frame_too_large");
        expect(await errors("server", stall, {}, 100)).toBe("timeout");
        await waitForCondition(() => aborted.length === 1);

        const thrown = await desktop.mesh.request(desktop.ctx, "server", echo, { text: "throw" });
        expect(thrown).toMatchObject({ ok: false, error: { code: "handler_error" } });
        expect(JSON.stringify(thrown)).not.toContain("private");

        const cancelled = new AbortController();
        const waiting = desktop.mesh.request(
            withLifetime(desktop.ctx, cancelled.signal),
            "server",
            stall,
            {},
        );
        cancelled.abort();
        expect(await waiting).toMatchObject({ ok: false, error: { code: "cancelled" } });

        // None of that closed the session, and the link itself answers both ways.
        expect((await peer(desktop, "server"))!.online).toBe(true);
        desktop.mesh.registerRpcHandler(echo, async (_ctx, params, caller) => ({
            text: params.text,
            from: caller.nodeId,
        }));
        expect(await server.mesh.request(server.ctx, "desktop", echo, { text: "back" })).toEqual({
            ok: true,
            result: { text: "back", from: "server" },
        });

        // A request still waiting when the peer goes away ends as offline, not as a hang.
        const orphan = desktop.mesh.request(desktop.ctx, "server", stall, {}, { timeoutMs: 60000 });
        await server.stop();
        expect(await orphan).toMatchObject({ ok: false, error: { code: "peer_offline" } });
    });

    it("keep the last record of a peer that went away, across a restart of their own", async () => {
        const port = await freePort();
        const server = await start(undefined, serverToml(port), "Server node");
        const desktop = await start(undefined, desktopToml(port), "Desktop node");
        await online(server, "desktop");
        const before = Date.now();
        await desktop.stop();
        await waitForCondition(async () => (await peer(server, "desktop"))!.online === false);
        const offline = (await peer(server, "desktop"))!;
        expect(offline.record).toMatchObject({ name: "Desktop node" });
        expect(offline.since).toBeGreaterThanOrEqual(before);
        expect(server.snapshots.at(-1)!.nodes[1]).toEqual(offline);

        await server.stop();
        const restarted = await start(server.installation, serverToml(port), "Server node");
        const restored = (await peer(restarted, "desktop"))!;
        expect(restored).toEqual(offline);
        // A peer that never connected is listed too, with nothing known about it.
        expect(await peer(restarted, "sleeper")).toEqual({
            nodeId: "sleeper",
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
    });

    it("say nothing new to a peer that did not advertise the mesh, and refuse to ask it anything", async () => {
        const port = await freePort();
        const server = await start(undefined, serverToml(port), "Server node");
        const legacy = await rawPeer(port, "legacy", false);
        await online(server, "legacy", false);
        const modern = await rawPeer(port, "sleeper", true);
        await waitForCondition(() => modern.frames.some((frame) => frame.type === "node"));
        expect(modern.features()).toBe("mesh");
        expect(legacy.frames.map((frame) => frame.type)).toEqual(["hello", "ready"]);
        expect(await server.mesh.request(server.ctx, "legacy", echo, { text: "x" })).toMatchObject({
            ok: false,
            error: { code: "unsupported" },
        });
        expect((await peer(server, "legacy"))!).toMatchObject({ online: true, record: null });
        // A mesh frame on a session that never advertised it is a protocol violation.
        legacy.ws.send(JSON.stringify({ type: "node", node: {} }));
        await waitForCondition(() => legacy.ws.readyState === WebSocket.CLOSED);
        // On a mesh session an unreadable record is ignored and the session stays open.
        modern.ws.send(JSON.stringify({ type: "node", node: { name: 7 }, later: true }));
        modern.ws.send(
            JSON.stringify({
                type: "request",
                requestId: "q123456789012345678901234",
                method: "test.missing",
                params: {},
                timeoutMs: 1000,
            }),
        );
        await waitForCondition(() => modern.frames.some((frame) => frame.type === "response"));
        expect(modern.frames.find((frame) => frame.type === "response")).toMatchObject({
            type: "response",
            requestId: "q123456789012345678901234",
            ok: false,
            error: { code: "unknown_method" },
        });
        expect((await peer(server, "sleeper"))!).toMatchObject({ online: true, record: null });
    });
});

describe("waking a node that sleeps", () => {
    it("explains why nothing can be sent before any packet is attempted", async () => {
        const port = await freePort();
        const server = await start(undefined, serverToml(port), "Server node");
        const desktop = await start(undefined, desktopToml(port), "Desktop node");
        await online(server, "desktop");
        expect(await server.mesh.wake(server.ctx, "server")).toMatchObject({
            sent: false,
            outcome: "self",
        });
        expect(await server.mesh.wake(server.ctx, "ghost")).toMatchObject({
            sent: false,
            outcome: "unknown_node",
            attempts: [],
        });
        expect(await server.mesh.wake(server.ctx, "sleeper")).toMatchObject({
            sent: false,
            outcome: "no_record",
        });
        // The desktop announced a record without any interface a magic packet can reach.
        expect(await server.mesh.wake(server.ctx, "desktop")).toMatchObject({
            sent: false,
            outcome: "no_interfaces",
        });
        await desktop.stop();
    });

    it("aims at the sleeper's last known interface, from this node and through its online peer", async () => {
        const port = await freePort();
        // Every installation here reports one adapter in a documentation range no machine owns.
        // Binding it fails, so the whole path runs and not one packet leaves.
        interfaces = documentationLan;
        const server = await start(undefined, serverToml(port), "Server node");
        const desktop = await start(undefined, desktopToml(port), "Desktop node");
        await online(server, "desktop");
        await online(desktop, "server");
        const sleeper = await rawPeer(port, "sleeper", true);
        sleeper.ws.send(
            JSON.stringify({
                type: "node",
                node: {
                    name: "Sleeper",
                    platform: "win32",
                    arch: "x64",
                    hostname: "SLEEPER",
                    version: "test",
                    cpu: { model: "Test CPU", cores: 16 },
                    memoryBytes: 64 * 1024 ** 3,
                    gpus: [],
                    services: { comfyui: { port: 8188 } },
                    interfaces: [
                        {
                            name: "Ethernet",
                            address: "203.0.113.20",
                            netmask: "255.255.255.0",
                            broadcast: "203.0.113.255",
                            mac: "d8:bb:c1:12:34:56",
                        },
                    ],
                    tailscale: [],
                    futureField: true,
                },
            }),
        );
        await online(server, "sleeper");
        // A service and a field this build does not know were dropped, not refused.
        expect((await peer(server, "sleeper"))!.record).toMatchObject({ services: {} });
        expect((await peer(server, "sleeper"))!.record).not.toHaveProperty("futureField");
        sleeper.ws.terminate();
        await waitForCondition(async () => (await peer(server, "sleeper"))!.online === false);

        const result = await server.mesh.wake(server.ctx, "sleeper");
        expect(result).toMatchObject({ nodeId: "sleeper", sent: false, outcome: "send_failed" });
        expect(
            result.attempts.map((attempt) => [attempt.nodeId, attempt.self, attempt.outcome]),
        ).toEqual([
            ["server", true, "send_failed"],
            ["desktop", false, "send_failed"],
        ]);
        for (const attempt of result.attempts) {
            expect(attempt.packets).toHaveLength(1);
            expect(attempt.packets[0]).toMatchObject({
                interface: "en0",
                address: "203.0.113.5",
                mac: "d8:bb:c1:12:34:56",
                destinations: [],
            });
            expect(attempt.packets[0]!.error).toBeTypeOf("string");
        }
    });

    it("offers its tools and instructions only while a peer is configured", async () => {
        const port = await freePort();
        const alone = await start(undefined, "", "Lonely node");
        const scope = { agent: { id: "agent" } } as never;
        expect(await alone.meshHooks.tools!(alone.ctx, scope)).toEqual([]);
        expect(await alone.meshHooks.instructions!(alone.ctx, scope)).toBe("");
        expect((await alone.mesh.nodes(alone.ctx)).nodes).toMatchObject([
            { nodeId: null, self: true, online: true, record: { name: "Lonely node" } },
        ]);

        const server = await start(undefined, serverToml(port), "Server node");
        const tools = await server.meshHooks.tools!(server.ctx, scope);
        expect(tools.map((tool) => tool.name)).toEqual(["list_nodes", "wake_node"]);
        const instructions = await server.meshHooks.instructions!(server.ctx, scope);
        expect(instructions).toContain("list_nodes");
        expect(instructions).toBe(await server.meshHooks.instructions!(server.ctx, scope));
        const [list, wake] = tools;
        expect(list!.shouldReviewInAutoMode({}, server.ctx)).toBe(false);
        expect(list!.autoReview).toBe("never");
        expect(wake!.requiresAutoOrFullAccess).toBe(true);
        expect(wake!.shouldReviewInAutoMode({ node_id: "desktop" }, server.ctx)).toBe(true);
        expect(wake!.describeAutoPermissionAction!({ node_id: "desktop" }, server.ctx)).toContain(
            "Wake-on-LAN packet for node desktop",
        );
        const listed = await list!.execute(server.ctx, {}, { id: "call" } as never);
        expect(listed.nodes.map((node: { nodeId: string }) => node.nodeId)).toEqual([
            "server",
            "desktop",
            "legacy",
            "sleeper",
        ]);
        expect(listed.nodes[0]).toMatchObject({ self: true, described: true, canWake: false });
        expect(JSON.stringify(listed)).not.toContain("100.72.10.5");
        const woken = await wake!.execute(server.ctx, { node_id: "sleeper" }, {
            id: "call",
        } as never);
        expect(woken).toMatchObject({ sent: false, outcome: "no_record" });
        expect(wake!.isError!(woken)).toBe(true);
    });

    it("refuses undeclared and control procedures with forbidden while allowing link procedures", async () => {
        const port = await freePort();
        const server = await start(undefined, serverToml(port), "Server node");
        const desktop = await start(undefined, desktopToml(port), "Desktop node");
        const undeclared = defineMeshRpcMethod({
            name: "test.undeclared",
            params: Type.Object({}),
            result: Type.Object({ ok: Type.Literal(true) }),
        });
        const linkOnly = defineMeshRpcMethod({
            name: "test.link_ping",
            access: "link",
            params: Type.Object({}),
            result: Type.Object({ ok: Type.Literal(true) }),
        });
        server.mesh.registerRpcHandler(undeclared, async () => ({ ok: true as const }));
        server.mesh.registerRpcHandler(linkOnly, async () => ({ ok: true as const }));
        await online(desktop, "server", true);
        await online(server, "desktop", true);

        // Default is peerControlsThis: true.
        expect(await desktop.mesh.request(desktop.ctx, "server", undeclared, {})).toEqual({
            ok: true,
            result: { ok: true },
        });
        // Turn off desktop's control over server.
        await server.mesh.setPeerControl(server.ctx, "desktop", false);
        expect(await desktop.mesh.request(desktop.ctx, "server", undeclared, {})).toMatchObject({
            ok: false,
            error: { code: "forbidden" },
        });
        expect(await desktop.mesh.request(desktop.ctx, "server", linkOnly, {})).toEqual({
            ok: true,
            result: { ok: true },
        });
    });

    it("keeps a concurrent setPeerControl revocation when #sync awaits its save pass", async () => {
        const port = await freePort();
        const server = await start(undefined, serverToml(port), "Server node");
        const desktop = await start(undefined, desktopToml(port), "Desktop node");
        await online(server, "desktop", true);

        // Hold `setPeerControl(false)` inside its SQLite transaction right after writing `0`,
        // trigger `#sync` so it snapshots stale `peerControlsThis: true` into `next` and `saves`
        // and queues behind the transaction lock, then let `setPeerControl` commit followed
        // immediately by `#sync`'s stale `saveMeshNode` and `#states` install.
        let enteredRevokeTx!: () => void;
        const revokeTxEntered = new Promise<void>((resolve) => {
            enteredRevokeTx = resolve;
        });
        let releaseRevokeTx!: () => void;
        const revokeTxReleased = new Promise<void>((resolve) => {
            releaseRevokeTx = resolve;
        });
        let intercepted = false;
        const db = server.installation.database.database;
        const originalTransaction = db.transaction.bind(db);
        vi.spyOn(db, "transaction").mockImplementation(async (callback, config) => {
            return await originalTransaction(async (tx) => {
                const result = await callback(tx);
                if (!intercepted) {
                    intercepted = true;
                    enteredRevokeTx();
                    await revokeTxReleased;
                }
                return result;
            }, config);
        });

        const revoke = server.mesh.setPeerControl(server.ctx, "desktop", false);
        await revokeTxEntered;

        // While `setPeerControl` holds the transaction lock (so `afterCommit` has not yet updated
        // `#states` to `false`), trigger a `#sync` pass on `server` that snapshots `peerControlsThis: true`.
        let syncSnapshotted!: () => void;
        const syncSnapped = new Promise<void>((resolve) => {
            syncSnapshotted = resolve;
        });
        const originalLinks = server.peers.links.bind(server.peers);
        let sawSyncLinks = false;
        const linksSpy = vi.spyOn(server.peers, "links").mockImplementation(() => {
            if (!sawSyncLinks) {
                sawSyncLinks = true;
                syncSnapshotted();
            }
            return originalLinks();
        });
        desktop.rename("Desktop Renamed");
        await syncSnapped;
        linksSpy.mockRestore();
        // Let `#sync` run synchronously past `links()` into `await ctx.inTx(...)`.
        await Promise.resolve();

        // Now let `setPeerControl` commit (`peer_controls_this = 0`, `#states` = `false`),
        // immediately followed by `#sync`'s stale `saveMeshNode` and `#states` installation.
        releaseRevokeTx();
        await revoke;
        await waitForCondition(
            async () => (await peer(server, "desktop"))?.record?.name === "Desktop Renamed",
        );

        // Neither `#states` nor SQLite may have reverted `peerControlsThis` back to `true`.
        expect(server.mesh.peerControlsThis("desktop")).toBe(false);
        expect((await peer(server, "desktop"))?.peerControlsThis).toBe(false);
        const stored = await server.ctx.inTx(queryMeshNodes);
        expect(stored.find((row) => row.nodeId === "desktop")?.peerControlsThis).toBe(false);

        // And the revocation survives a daemon restart.
        await server.stop();
        const restarted = await start(server.installation, serverToml(port), "Server node");
        await online(restarted, "desktop", true);
        expect(restarted.mesh.peerControlsThis("desktop")).toBe(false);
        expect((await peer(restarted, "desktop"))?.peerControlsThis).toBe(false);
    });

    it("preserves peerControlsThis across disabling and re-enabling a peer, deleting it only when removed", async () => {
        const port = await freePort();
        const server = await start(undefined, serverToml(port), "Server node");
        const desktop = await start(undefined, desktopToml(port), "Desktop node");
        await online(server, "desktop", true);

        await server.mesh.setPeerControl(server.ctx, "desktop", false);
        expect(server.mesh.peerControlsThis("desktop")).toBe(false);
        expect((await peer(server, "desktop"))?.record).not.toBeNull();

        // Disable `desktop` in config (`enabled = false`) and restart.
        await server.stop();
        const disabledToml =
            `[peer_messaging]\nenabled=true\nnode_id="server"\nlisten=true\nport=${String(port)}\n` +
            `[peer_messaging.peers.desktop]\nenabled=false\n` +
            `[peer_messaging.peers.sleeper]\nrole="accept"\ntoken="${TOKENS.sleeper}"\n`;
        const disabled = await start(server.installation, disabledToml, "Server node");
        expect(await peer(disabled, "desktop")).toBeUndefined();
        // A disabled peer cannot be woken and its cached record is cleared, while its control flag stays.
        expect(await disabled.mesh.wake(disabled.ctx, "desktop")).toMatchObject({
            outcome: "unknown_node",
            sent: false,
        });
        const disabledRow = (await disabled.ctx.inTx(queryMeshNodes)).find(
            (row) => row.nodeId === "desktop",
        );
        expect(disabledRow).toMatchObject({
            nodeId: "desktop",
            record: null,
            recordedAt: null,
            peerControlsThis: false,
        });

        // Re-enable `desktop` and verify `peerControlsThis` is still `false`.
        await disabled.stop();
        const reenabled = await start(server.installation, serverToml(port), "Server node");
        await online(reenabled, "desktop", true);
        expect(reenabled.mesh.peerControlsThis("desktop")).toBe(false);
        expect((await peer(reenabled, "desktop"))?.peerControlsThis).toBe(false);

        // Completely remove `desktop` from config and verify its row is deleted.
        await reenabled.stop();
        const removedToml =
            `[peer_messaging]\nenabled=true\nnode_id="server"\nlisten=true\nport=${String(port)}\n` +
            `[peer_messaging.peers.sleeper]\nrole="accept"\ntoken="${TOKENS.sleeper}"\n`;
        const removed = await start(server.installation, removedToml, "Server node");
        await waitForCondition(
            async () =>
                (await removed.ctx.inTx(queryMeshNodes)).find((row) => row.nodeId === "desktop") ===
                undefined,
        );
    });

    it("treats unknown reach (thisControlsPeer === null) as outOfReach rather than in reach", async () => {
        const port = await freePort();
        const server = await start(undefined, serverToml(port), "Server node");
        // Neither `desktop` nor `sleeper` has connected or announced `record.links`.
        expect(server.mesh.thisControlsPeer("desktop")).toBeNull();
        expect(server.mesh.thisControlsPeer("sleeper")).toBeNull();

        expect(
            await server.mesh.updateLinks(server.ctx, {
                a: "server",
                b: "desktop",
                want: "bControlsA",
                idempotencyKey: "k-unknown-direct",
            }),
        ).toEqual({ a: "done", b: "outOfReach", failed: null });
        expect(
            await server.mesh.updateLinks(server.ctx, {
                a: "desktop",
                b: "sleeper",
                want: "both",
                idempotencyKey: "k-unknown-remote",
            }),
        ).toEqual({ a: "outOfReach", b: "outOfReach", failed: null });
        // No pending change was queued for peers whose reach was never proven.
        const self = (await server.mesh.nodes(server.ctx)).nodes.find((node) => node.self)!;
        expect(self.record?.links?.pending).toEqual([]);
    });
});
