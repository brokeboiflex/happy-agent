import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentSystemRef } from "@slopus/happy-agent-base";
import { afterEach, describe, expect, it } from "vitest";
import type { BotsModule } from "../../sources/bots/index.js";
import { ConfigModule } from "../../sources/config/index.js";
import { PeerMessagingModule } from "../../sources/peerMessaging/index.js";
import {
    durableFunctionsHarness,
    pendingCallCount,
    waitForCondition,
} from "../durableFunctions/support/durableFunctionsHarness.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
    for (const dispose of cleanup.splice(0).reverse()) await dispose();
});
const TOKEN = "p".repeat(43);
/**
 * One installation whose `happy.toml` is `toml`. None of these settings turns `listen` on, so
 * no listener is ever bound here: the address it would bind is read, never used.
 */
async function fixture(toml = "") {
    const root = await mkdtemp(join(tmpdir(), "peer-link-"));
    cleanup.push(async () => await rm(root, { recursive: true, force: true }));
    const home = join(root, ".happy");
    const path = (await ConfigModule.load(home)).configuration.paths.globalConfigPath;
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, toml);
    const config = await ConfigModule.load(home);
    const durable = await durableFunctionsHarness("peer-link", { start: false });
    cleanup.push(async () => durable.close());
    const bots = {
        forAgent: async (_ctx: unknown, id: string) =>
            id === "chief" ? { isAdmin: true, status: "active" } : undefined,
    } as unknown as BotsModule;
    const module = new PeerMessagingModule(config, bots, durable.module);
    const ctx = durable.database.context;
    const hooks = module.beforeStart(ctx, {} as AgentSystemRef);
    await durable.start();
    await hooks.afterStart!(ctx, {} as AgentSystemRef);
    cleanup.push(async () => await module.close(ctx));
    const runtime = async () =>
        await readFile(config.configuration.paths.runtimeConfigPath, "utf8").catch(() => "");
    return { home, config, module, durable, ctx, runtime };
}

describe("the address the peer listener binds", () => {
    it("is loopback until something says another machine must reach it", async () => {
        const f = await fixture(`[peer_messaging]\nenabled=true\nnode_id="mac"\n`);
        expect(f.module.listener).toEqual({
            listening: false,
            host: "127.0.0.1",
            port: 24780,
            error: null,
        });
        await f.module.setListenerReach(f.ctx, "network");
        expect(f.module.listener).toMatchObject({ listening: false, host: "0.0.0.0" });
        await f.module.setListenerReach(f.ctx, "loopback");
        expect(f.module.listener.host).toBe("127.0.0.1");
    });

    it.each(["127.0.0.1", "100.72.10.5", "mac.tail1234.ts.net", "::1"])(
        "stays the person's own host %s whatever reach is asked for",
        async (host) => {
            const f = await fixture(
                `[peer_messaging]\nenabled=true\nnode_id="mac"\nhost="${host}"\nport=25001\n`,
            );
            await f.module.setListenerReach(f.ctx, "network");
            expect(f.module.listener).toMatchObject({ listening: false, host, port: 25001 });
        },
    );
});

describe("a link change made for pairing", () => {
    it("turns peer messaging on with the default node ID and adds the peer, in the daemon's own file", async () => {
        const f = await fixture();
        expect(f.module.enabled).toBe(false);
        const operation = await f.module.link(f.ctx, {
            kind: "link",
            defaultNodeId: "mac-k3f9x2",
            listen: false,
            peer: {
                nodeId: "pc",
                connection: { role: "connect", url: "ws://127.0.0.1:25002", token: TOKEN },
            },
        });
        await operation.applied;
        expect(f.config.peerMessaging).toEqual({
            enabled: true,
            node_id: "mac-k3f9x2",
            peers: { pc: { role: "connect", url: "ws://127.0.0.1:25002", token: TOKEN } },
        });
        expect(f.module.peerSource("pc")).toBe("runtime");
        expect(f.module.links()).toEqual([
            { nodeId: "pc", connected: false, mesh: false, sessionId: null },
        ]);
        // A restart reads the same settings back.
        expect((await ConfigModule.load(f.home)).peerMessaging).toEqual(f.config.peerMessaging);
        await waitForCondition(async () => (await pendingCallCount(f.ctx)) === 1);
    });

    it("leaves what the person's happy.toml decides out of the daemon's file", async () => {
        const f = await fixture(
            `[peer_messaging]\nenabled=true\nnode_id="mac"\nhost="100.72.10.5"\nport=25001\n[peer_messaging.peers.nas]\nrole="connect"\nurl="ws://127.0.0.1:25003"\ntoken="${"n".repeat(43)}"\n`,
        );
        await (
            await f.module.link(f.ctx, {
                kind: "link",
                defaultNodeId: "ignored-default",
                listen: false,
                peer: { nodeId: "pc", connection: { role: "accept", token: TOKEN } },
            })
        ).applied;
        // The node ID, host, port, and the hand-written peer are still only the person's.
        expect(f.config.runtimePeerMessaging).toEqual({
            peers: { pc: { role: "accept", token: TOKEN } },
        });
        const runtime = await f.runtime();
        expect(runtime).not.toContain("nas");
        expect(runtime).not.toContain("100.72.10.5");
        expect(runtime).not.toContain("node_id");
        expect(f.config.peerMessaging).toMatchObject({
            node_id: "mac",
            host: "100.72.10.5",
            port: 25001,
        });
        expect(Object.keys(f.config.peerMessaging.peers ?? {}).sort()).toEqual(["nas", "pc"]);
        expect(f.module.peerSource("nas")).toBe("config");
        expect(f.module.peerSource("pc")).toBe("runtime");
        expect(f.module.peerSource("nobody")).toBeUndefined();
    });

    it("deletes a peer the daemon holds and leaves no trace of it", async () => {
        const f = await fixture();
        await (
            await f.module.link(f.ctx, {
                kind: "link",
                defaultNodeId: "mac",
                listen: false,
                peer: { nodeId: "pc", connection: { role: "accept", token: TOKEN } },
            })
        ).applied;
        await (
            await f.module.link(f.ctx, { kind: "unlink", nodeId: "pc" })
        ).applied;
        expect(f.config.peerMessaging.peers).toEqual({});
        expect(f.module.links()).toEqual([]);
        expect(await f.runtime()).not.toContain("peers");
        // Peer messaging itself stays on: removing a device does not unconfigure the node.
        expect(f.config.peerMessaging).toMatchObject({ enabled: true, node_id: "mac" });
    });

    it("refuses to replace or delete a peer the person wrote, and to delete one it does not hold", async () => {
        const f = await fixture(
            `[peer_messaging]\nenabled=true\nnode_id="mac"\n[peer_messaging.peers.nas]\nrole="accept"\ntoken="${"n".repeat(43)}"\n`,
        );
        const refusal = "not one the daemon holds";
        await expect(f.module.link(f.ctx, { kind: "unlink", nodeId: "nas" })).rejects.toThrow(
            refusal,
        );
        await expect(f.module.link(f.ctx, { kind: "unlink", nodeId: "nobody" })).rejects.toThrow(
            refusal,
        );
        await expect(
            f.module.link(f.ctx, {
                kind: "link",
                defaultNodeId: "mac",
                listen: false,
                peer: { nodeId: "nas", connection: { role: "accept", token: TOKEN } },
            }),
        ).rejects.toThrow(refusal);
        // A peer under this installation's own node ID is invalid settings, refused up front.
        await expect(
            f.module.link(f.ctx, {
                kind: "link",
                defaultNodeId: "mac",
                listen: false,
                peer: { nodeId: "mac", connection: { role: "accept", token: TOKEN } },
            }),
        ).rejects.toThrow("node ID");
        expect(await f.runtime()).toBe("");
        expect(await pendingCallCount(f.ctx)).toBe(0);
    });

    it("admits nothing when the caller's transaction rolls back", async () => {
        const f = await fixture();
        await expect(
            f.ctx.inTx(async (txCtx) => {
                await f.module.link(txCtx, {
                    kind: "link",
                    defaultNodeId: "mac",
                    listen: false,
                    peer: { nodeId: "pc", connection: { role: "accept", token: TOKEN } },
                });
                throw new Error("rollback");
            }),
        ).rejects.toThrow("rollback");
        expect(await pendingCallCount(f.ctx)).toBe(0);
        expect(f.config.peerMessaging).toEqual({});
        expect(await f.runtime()).toBe("");
    });

    it("says whether an agent may administer peers", async () => {
        const f = await fixture();
        expect(await f.module.administrator(f.ctx, "chief")).toBe(true);
        expect(await f.module.administrator(f.ctx, "worker")).toBe(false);
    });
});
