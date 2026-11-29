import { createHash } from "node:crypto";
import {
    chmod,
    mkdir,
    mkdtemp,
    readdir,
    readFile,
    realpath,
    rm,
    stat,
    symlink,
    writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import os, { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentModuleHooks, AgentSystemRef } from "@slopus/happy-agent-base";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BotsModule } from "../../sources/bots/index.js";
import { ConfigModule } from "../../sources/config/index.js";
import { DurableFunctionsModule } from "../../sources/durableFunctions/index.js";
import { MeshModule } from "../../sources/mesh/index.js";
import {
    MeshTransfersModule,
    TransferRefusal,
    type MeshTransfer,
} from "../../sources/meshTransfers/index.js";
import { MESH_TRANSFER_CHUNK_BYTES } from "../../sources/meshTransfers/impl/transferWindow.js";
import type { NodeModule } from "../../sources/node/index.js";
import { PeerMessagingModule } from "../../sources/peerMessaging/index.js";
import type { SurfacesModule } from "../../sources/surfaces/index.js";
import {
    durableFunctionsHarness,
    waitForCondition,
} from "../durableFunctions/support/durableFunctionsHarness.js";
import { moduleDatabase, type ModuleDatabase } from "../support/moduleDatabase.js";

const agents = {} as AgentSystemRef;
const cleanup: Array<() => Promise<void> | void> = [];
const TOKEN = "t".repeat(43);

beforeEach(() => {
    // Nothing in this file may describe or reach a real network interface.
    vi.spyOn(os, "networkInterfaces").mockImplementation(() => ({}));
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
const macToml = (port: number) =>
    `[peer_messaging]\nenabled=true\nnode_id="mac"\nlisten=true\nport=${String(port)}\n[peer_messaging.peers.pc]\nrole="accept"\ntoken="${TOKEN}"\n`;
const pcToml = (port: number) =>
    `[peer_messaging]\nenabled=true\nnode_id="pc"\n[peer_messaging.peers.mac]\nrole="connect"\nurl="ws://127.0.0.1:${String(port)}"\ntoken="${TOKEN}"\n`;

interface Installation {
    readonly root: string;
    readonly database: ModuleDatabase;
    readonly toml: string;
}
/**
 * The modules of one installation over a home and database that outlive them, like a daemon.
 * Its shared folder is `<root>/files`; the home directory itself is never a root here, so no
 * test can read or write a real file of the person running it.
 */
async function start(installation: Installation | undefined, toml: string, name: string) {
    const root =
        installation?.root ?? (await realpath(await mkdtemp(join(tmpdir(), "mesh-transfers-"))));
    const shared = join(root, "files");
    const source = installation?.toml ?? `${toml}[mesh]\ntransfer_roots=["${shared}"]\n`;
    const configFolder = join(
        root,
        process.platform === "darwin" ? "Happy/Config" : "happy/config",
    );
    await mkdir(configFolder, { recursive: true });
    await mkdir(shared, { recursive: true });
    await writeFile(join(configFolder, "happy.toml"), source);
    const config = await ConfigModule.load(join(root, ".happy"));
    const durableModule = new DurableFunctionsModule();
    const bots = { forAgent: async () => undefined } as unknown as BotsModule;
    const node = {
        get: async () => ({ name, avatar: null }),
        onUpdated: () => () => undefined,
    } as unknown as NodeModule;
    const surfaces = { hostGpus: async () => [] } as unknown as SurfacesModule;
    const peers = new PeerMessagingModule(config, bots, durableModule);
    const mesh = new MeshModule(config, node, peers, surfaces, durableModule);
    const transfers = new MeshTransfersModule(config, mesh, durableModule);
    const database =
        installation?.database ??
        moduleDatabase(
            [...durableModule.migrations, ...mesh.migrations, ...transfers.migrations],
            `transfers-${name}`,
        );
    const durable = await durableFunctionsHarness(`transfers-${name}`, {
        database,
        module: durableModule,
        start: false,
    });
    const ctx = database.context;
    const seen: MeshTransfer[] = [];
    transfers.onUpdated((transfer) => seen.push(transfer));
    const peerHooks = peers.beforeStart(ctx, agents);
    const meshHooks: AgentModuleHooks = await mesh.beforeStart(ctx);
    const transferHooks = await transfers.beforeStart(ctx);
    await durable.start();
    await peerHooks.afterStart!(ctx, agents);
    await meshHooks.afterStart!(ctx, agents);
    await transferHooks.afterStart!(ctx, agents);
    let stopped = false;
    const stop = async (): Promise<void> => {
        if (stopped) return;
        stopped = true;
        await transfers.close();
        await mesh.close();
        await peers.close(ctx);
        durable.close();
    };
    if (installation === undefined) {
        cleanup.push(async () => await rm(root, { recursive: true, force: true }));
        cleanup.push(() => database.close());
    }
    cleanup.push(stop);
    return {
        installation: { root, database, toml: source },
        config,
        mesh,
        transfers,
        ctx,
        seen,
        shared,
        inbox: (from: string) => join(config.meshInboxHome, from),
        stop,
    };
}
type Started = Awaited<ReturnType<typeof start>>;

async function pair() {
    const port = await freePort();
    const mac = await start(undefined, macToml(port), "Mac");
    const pc = await start(undefined, pcToml(port), "PC");
    await online(mac, "pc");
    await online(pc, "mac");
    return { port, mac, pc };
}
async function online(of: Started, nodeId: string): Promise<void> {
    await waitForCondition(async () => (await of.mesh.node(of.ctx, nodeId))?.online === true);
}
async function finished(of: Started, transferId: string): Promise<MeshTransfer> {
    const transfer = await of.transfers.wait(of.ctx, transferId, { timeoutMs: 20000 });
    if (transfer === undefined) throw new Error("The transfer is unknown.");
    return transfer;
}
const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
/** Bytes that differ at every offset, so a misplaced range can never go unnoticed. */
function pattern(length: number, seed = 1): Buffer {
    const bytes = Buffer.allocUnsafe(length);
    let state = seed;
    for (let index = 0; index < length; index++) {
        state = (state * 1103515245 + 12345) & 0x7fffffff;
        bytes[index] = state >>> 16;
    }
    return bytes;
}
async function tree(root: string): Promise<string[]> {
    const names: string[] = [];
    const walk = async (folder: string, prefix: string): Promise<void> => {
        for (const entry of await readdir(folder, { withFileTypes: true })) {
            const path = `${prefix}${entry.name}`;
            if (entry.isDirectory()) {
                names.push(`${path}/`);
                await walk(join(folder, entry.name), `${path}/`);
            } else names.push(path);
        }
    };
    await walk(root, "");
    return names.sort();
}

describe("files between two installations joined by one peer session", () => {
    it("fetches one file into the inbox for its node, checked by SHA-256, and both nodes record it", async () => {
        const { mac, pc } = await pair();
        const content = pattern(MESH_TRANSFER_CHUNK_BYTES * 2 + 4321);
        await writeFile(join(pc.shared, "render.bin"), content);

        const started = await mac.transfers.fetch(mac.ctx, {
            nodeId: "pc",
            path: join(pc.shared, "render.bin"),
        });
        expect(started).toMatchObject({ direction: "incoming", nodeId: "pc", state: "queued" });
        const done = await finished(mac, started.id);
        const destination = join(mac.inbox("pc"), "render.bin");
        expect(done).toMatchObject({
            state: "completed",
            error: null,
            kind: "file",
            destination,
            filesDone: 1,
            filesFailed: 0,
            filesTotal: 1,
            bytesDone: content.byteLength,
            bytesTotal: content.byteLength,
        });
        expect(sha256(await readFile(destination))).toBe(sha256(content));
        expect((await mac.transfers.files(started.id)).files).toEqual([
            {
                path: "render.bin",
                destination,
                size: content.byteLength,
                sha256: sha256(content),
                status: "transferred",
                error: null,
            },
        ]);
        // No partial file is left beside it.
        expect(await readdir(mac.inbox("pc"))).toEqual(["render.bin"]);

        // The node it came from shows the same transfer as outgoing, with the same result.
        await waitForCondition(() => pc.transfers.get(started.id)?.state === "completed");
        expect(pc.transfers.get(started.id)).toMatchObject({
            id: started.id,
            direction: "outgoing",
            nodeId: "mac",
            state: "completed",
            destination,
            bytesDone: content.byteLength,
        });
        expect((await pc.transfers.files(started.id)).files).toHaveLength(1);
        expect(mac.transfers.list().transfers.map((transfer) => transfer.id)).toEqual([started.id]);
        // Listeners heard it start and end, and never a record older than the last.
        expect(mac.seen[0]).toMatchObject({ state: "queued" });
        expect(mac.seen.at(-1)).toMatchObject({ state: "completed" });
        const stamps = mac.seen.map((transfer) => transfer.updatedAt);
        expect(stamps).toEqual([...stamps].sort((left, right) => left - right));
    });

    it("sends a nested folder to a chosen destination and keeps its structure, modes and empty folders", async () => {
        const { mac, pc } = await pair();
        const project = join(mac.shared, "game");
        await mkdir(join(project, "art", "sprites"), { recursive: true });
        await mkdir(join(project, "empty"), { recursive: true });
        const big = pattern(MESH_TRANSFER_CHUNK_BYTES * 5 + 17, 7);
        const script = "extends Node\n";
        const build = "#!/bin/sh\necho built\n";
        await writeFile(join(project, "main.gd"), script);
        await writeFile(join(project, "art", "hero.png"), big);
        await writeFile(join(project, "art", "sprites", "empty.txt"), "");
        await writeFile(join(project, "build.sh"), build);
        await chmod(join(project, "build.sh"), 0o755);
        // A link could lead anywhere, so it is left out rather than followed.
        await symlink(os.homedir(), join(project, "home-link"));

        const started = await mac.transfers.send(mac.ctx, {
            nodeId: "pc",
            path: project,
            destination: join(pc.shared, "incoming"),
        });
        expect(started).toMatchObject({ direction: "outgoing", nodeId: "pc" });
        const done = await finished(mac, started.id);
        const arrived = join(pc.shared, "incoming", "game");
        expect(done).toMatchObject({
            state: "completed",
            kind: "directory",
            destination: arrived,
            filesDone: 4,
            filesTotal: 4,
            bytesDone: big.byteLength + script.length + build.length,
        });
        expect(await tree(arrived)).toEqual([
            "art/",
            "art/hero.png",
            "art/sprites/",
            "art/sprites/empty.txt",
            "build.sh",
            "empty/",
            "main.gd",
        ]);
        expect(sha256(await readFile(join(arrived, "art", "hero.png")))).toBe(sha256(big));
        if (process.platform !== "win32")
            expect((await stat(join(arrived, "build.sh"))).mode & 0o777).toBe(0o755);
        // The sending node learns where every file landed, with size and checksum.
        const files = (await mac.transfers.files(started.id)).files;
        expect(files.map((file) => file.path).sort()).toEqual([
            "game/art/hero.png",
            "game/art/sprites/empty.txt",
            "game/build.sh",
            "game/main.gd",
        ]);
        expect(files.find((file) => file.path === "game/art/hero.png")).toEqual({
            path: "game/art/hero.png",
            destination: join(arrived, "art", "hero.png"),
            size: big.byteLength,
            sha256: sha256(big),
            status: "transferred",
            error: null,
        });
        expect(files.find((file) => file.path.endsWith("empty.txt"))?.sha256).toBe(sha256(""));
        // The receiving node recorded it as incoming from the sender.
        expect(pc.transfers.get(started.id)).toMatchObject({
            direction: "incoming",
            nodeId: "mac",
            state: "completed",
        });
    });

    it("never overwrites silently: fail writes nothing, identical files are left alone, overwrite replaces, rename keeps both", async () => {
        const { mac, pc } = await pair();
        const folder = join(pc.shared, "out");
        await mkdir(folder, { recursive: true });
        await writeFile(join(folder, "a.txt"), "new a\n");
        await writeFile(join(folder, "b.txt"), "new b\n");
        const destination = join(mac.shared, "dest");
        await mkdir(join(destination, "out"), { recursive: true });
        await writeFile(join(destination, "out", "a.txt"), "old a\n");
        const request = { nodeId: "pc", path: folder, destination };

        // The default refuses the whole transfer before writing anything.
        const refused = await finished(mac, (await mac.transfers.fetch(mac.ctx, request)).id);
        expect(refused).toMatchObject({ state: "failed", filesDone: 0 });
        expect(refused.error).toContain(join(destination, "out", "a.txt"));
        expect(refused.error).toContain("Nothing was written");
        expect(await tree(destination)).toEqual(["out/", "out/a.txt"]);
        expect(await readFile(join(destination, "out", "a.txt"), "utf8")).toBe("old a\n");

        // Overwrite replaces what differs.
        const replaced = await finished(
            mac,
            (await mac.transfers.fetch(mac.ctx, { ...request, ifExists: "overwrite" })).id,
        );
        expect(replaced).toMatchObject({ state: "completed", filesDone: 2 });
        expect(await readFile(join(destination, "out", "a.txt"), "utf8")).toBe("new a\n");

        // Now every file is identical, so even the default has nothing to refuse or rewrite.
        const again = await mac.transfers.fetch(mac.ctx, request);
        expect(await finished(mac, again.id)).toMatchObject({ state: "completed", filesDone: 2 });
        expect((await mac.transfers.files(again.id)).files.map((file) => file.status)).toEqual([
            "unchanged",
            "unchanged",
        ]);

        // Rename keeps what is there and writes beside it.
        const beside = await finished(
            mac,
            (await mac.transfers.fetch(mac.ctx, { ...request, ifExists: "rename" })).id,
        );
        expect(beside).toMatchObject({
            state: "completed",
            destination: join(destination, "out (2)"),
        });
        expect(await tree(destination)).toEqual([
            "out (2)/",
            "out (2)/a.txt",
            "out (2)/b.txt",
            "out/",
            "out/a.txt",
            "out/b.txt",
        ]);
    });

    it("refuses what the serving node's policy keeps from its peers, and says why", async () => {
        const { mac, pc } = await pair();
        // The daemon's own private state, though the test shares the folder that holds it.
        const wide = await pc.transfers.policy();
        expect(wide.denied.map((location) => location.path)).toEqual(
            expect.arrayContaining([
                pc.config.configuration.paths.happyHome,
                pc.config.configuration.paths.configHome,
                join(os.homedir(), ".ssh"),
            ]),
        );
        await mkdir(pc.config.configuration.paths.happyHome, { recursive: true });
        await writeFile(join(pc.config.configuration.paths.happyHome, "token"), "secret");
        for (const [path, reason] of [
            // Outside the folders that node shares.
            [join(pc.installation.root, "outside.txt"), "outside the folders this node shares"],
            [join(pc.config.configuration.paths.configHome, "happy.toml"), "settings and tokens"],
            ["~/.ssh/id_ed25519", "SSH keys"],
            ["relative/path.txt", "not an absolute path"],
            [join(pc.shared, "missing.txt"), "does not exist"],
        ] as const) {
            const transfer = await finished(
                mac,
                (await mac.transfers.fetch(mac.ctx, { nodeId: "pc", path })).id,
            );
            expect(transfer.state).toBe("failed");
            expect(transfer.error).toContain(reason);
            expect(transfer.filesTotal).toBe(0);
        }
        // A link out of the shared folder is resolved before the policy is asked.
        await symlink(pc.config.configuration.paths.happyHome, join(pc.shared, "state"));
        const linked = await finished(
            mac,
            (
                await mac.transfers.fetch(mac.ctx, {
                    nodeId: "pc",
                    path: join(pc.shared, "state", "token"),
                })
            ).id,
        );
        expect(linked).toMatchObject({ state: "failed" });
        expect(linked.error).toContain("private state");
        // Nothing arrived.
        expect(await tree(mac.installation.root)).not.toContain("token");

        // The sending node checks its own policy before it offers anything.
        await expect(
            mac.transfers.send(mac.ctx, { nodeId: "pc", path: join(mac.installation.root, "x") }),
        ).rejects.toBeInstanceOf(TransferRefusal);
        // And the receiving node refuses a destination outside what it shares.
        await writeFile(join(mac.shared, "ok.txt"), "ok");
        const misplaced = await finished(
            mac,
            (
                await mac.transfers.send(mac.ctx, {
                    nodeId: "pc",
                    path: join(mac.shared, "ok.txt"),
                    destination: join(pc.installation.root, "elsewhere"),
                })
            ).id,
        );
        expect(misplaced).toMatchObject({ state: "failed" });
        expect(misplaced.error).toContain("outside the folders this node shares");
        expect(await tree(pc.installation.root)).not.toContain("elsewhere/");
    });

    it("never writes through a link below the destination, and fails only the files it would carry off", async () => {
        const { mac, pc } = await pair();
        const folder = join(pc.shared, "game");
        await mkdir(join(folder, "art"), { recursive: true });
        await writeFile(join(folder, "main.gd"), "extends Node\n");
        await writeFile(join(folder, "art", "hero.png"), pattern(2048));
        // Where `game/art` would be written there is already a link to a folder elsewhere.
        const elsewhere = join(mac.installation.root, "elsewhere");
        const destination = join(mac.shared, "dest");
        await mkdir(elsewhere, { recursive: true });
        await mkdir(join(destination, "game"), { recursive: true });
        await symlink(elsewhere, join(destination, "game", "art"));

        const done = await finished(
            mac,
            (
                await mac.transfers.fetch(mac.ctx, {
                    nodeId: "pc",
                    path: folder,
                    destination,
                    ifExists: "overwrite",
                })
            ).id,
        );
        expect(done).toMatchObject({ state: "failed", filesDone: 2, filesFailed: 1 });
        const files = (await mac.transfers.files(done.id)).files;
        expect(files.find((file) => file.path === "game/art/hero.png")).toMatchObject({
            status: "failed",
            destination: null,
            error: expect.stringContaining("is a link, and a transfer never writes through one"),
        });
        expect(files.find((file) => file.path === "game/main.gd")).toMatchObject({
            status: "transferred",
        });
        // Nothing reached the folder the link points to.
        expect(await readdir(elsewhere)).toEqual([]);
        expect(await readFile(join(destination, "game", "main.gd"), "utf8")).toBe("extends Node\n");
    });

    it("says at once that a node is offline or unknown, and how to wake it", async () => {
        const port = await freePort();
        const pc = await start(undefined, pcToml(port), "PC");
        const offline = await finished(
            pc,
            (await pc.transfers.fetch(pc.ctx, { nodeId: "mac", path: "/tmp/x" })).id,
        );
        expect(offline).toMatchObject({ state: "failed" });
        expect(offline.error).toContain("Node mac is offline");
        await expect(pc.transfers.fetch(pc.ctx, { nodeId: "nas", path: "/tmp/x" })).rejects.toThrow(
            "No node with the ID nas",
        );
        await expect(pc.transfers.fetch(pc.ctx, { nodeId: "pc", path: "/tmp/x" })).rejects.toThrow(
            "this installation",
        );
    });

    it("fails one file whose source changed, and leaves the rest of the folder in place", async () => {
        const { mac, pc } = await pair();
        const folder = join(pc.shared, "logs");
        await mkdir(folder, { recursive: true });
        await writeFile(join(folder, "steady.log"), "steady\n");
        await writeFile(join(folder, "growing.log"), pattern(MESH_TRANSFER_CHUNK_BYTES * 3));
        // The file is replaced the moment its first range has been read.
        const request = mac.mesh.request.bind(mac.mesh);
        let changed = false;
        vi.spyOn(mac.mesh, "request").mockImplementation(
            async (ctx, nodeId, method, params, options) => {
                const answer = await request(ctx, nodeId, method, params, options);
                if (method.name === "transfer.read" && !changed) {
                    changed = true;
                    await writeFile(
                        join(folder, "growing.log"),
                        pattern(MESH_TRANSFER_CHUNK_BYTES * 3 + 1),
                    );
                }
                return answer;
            },
        );
        const done = await finished(
            mac,
            (await mac.transfers.fetch(mac.ctx, { nodeId: "pc", path: folder })).id,
        );
        expect(done).toMatchObject({
            state: "failed",
            filesDone: 2,
            filesFailed: 1,
            filesTotal: 2,
        });
        const files = (await mac.transfers.files(done.id)).files;
        expect(files.find((file) => file.path === "logs/growing.log")).toMatchObject({
            status: "failed",
            destination: null,
            error: expect.stringContaining("changed on the sending node"),
        });
        expect(files.find((file) => file.path === "logs/steady.log")).toMatchObject({
            status: "transferred",
        });
        // The good file is in place; the changed one left neither a file nor a partial file.
        expect(await tree(join(mac.inbox("pc"), "logs"))).toEqual(["steady.log"]);
    });

    it("takes an interrupted file up again from the bytes the source confirms, instead of from the start", async () => {
        const { port, mac, pc } = await pair();
        const size = MESH_TRANSFER_CHUNK_BYTES * 24 + 999;
        const content = pattern(size, 3);
        await writeFile(join(pc.shared, "model.bin"), content);
        // Every read the receiving node asks for, and the session cut after the twelfth.
        const reads: number[] = [];
        const hashes: Array<number | undefined> = [];
        const request = mac.mesh.request.bind(mac.mesh);
        let cut = false;
        vi.spyOn(mac.mesh, "request").mockImplementation(
            async (ctx, nodeId, method, params, options) => {
                if (method.name === "transfer.read") {
                    reads.push((params as { offset: number }).offset);
                    if (reads.length === 12 && !cut) {
                        cut = true;
                        void pc.stop();
                    }
                }
                if (method.name === "transfer.hash")
                    hashes.push((params as { length?: number }).length);
                return await request(ctx, nodeId, method, params, options);
            },
        );

        const started = await mac.transfers.fetch(mac.ctx, {
            nodeId: "pc",
            path: join(pc.shared, "model.bin"),
        });
        await waitForCondition(() => mac.transfers.get(started.id)?.state === "waiting");
        const waiting = mac.transfers.get(started.id)!;
        expect(waiting.error).toContain("resumes by itself");
        // The partial file is there under the transfer's own name, and nothing has its final name.
        const partName = `model.bin.${started.id}.part`;
        expect(await readdir(mac.inbox("pc"))).toEqual([partName]);
        const partial = (await stat(join(mac.inbox("pc"), partName))).size;
        expect(partial).toBeGreaterThan(0);
        expect(partial).toBeLessThan(size);
        const kept = Math.floor(partial / MESH_TRANSFER_CHUNK_BYTES) * MESH_TRANSFER_CHUNK_BYTES;
        expect(kept).toBeGreaterThan(0);
        const before = reads.length;
        const seenBefore = mac.seen.length;

        // The other node comes back on the same home and database.
        const restarted = await start(pc.installation, pcToml(port), "PC");
        const done = await finished(mac, started.id);
        expect(done).toMatchObject({
            state: "completed",
            error: null,
            bytesDone: size,
            filesDone: 1,
        });
        expect(sha256(await readFile(join(mac.inbox("pc"), "model.bin")))).toBe(sha256(content));
        expect(await readdir(mac.inbox("pc"))).toEqual(["model.bin"]);
        // What was kept was confirmed by the source's hash of exactly that much of the file,
        const resumed = reads.slice(before);
        expect(hashes).toContain(kept);
        // and nothing before it was asked for again.
        expect(Math.min(...resumed)).toBe(kept);
        expect(resumed.length).toBe(Math.ceil((size - kept) / MESH_TRANSFER_CHUNK_BYTES));
        // Progress never went back below what was kept.
        for (const record of mac.seen.slice(seenBefore).filter((seen) => seen.state !== "waiting"))
            expect(record.bytesDone).toBeGreaterThanOrEqual(kept);
        await waitForCondition(() => restarted.transfers.get(started.id)?.state === "completed");
    });

    it("resumes after the receiving daemon restarts, and discards a partial file the source does not confirm", async () => {
        const { port, mac, pc } = await pair();
        const size = MESH_TRANSFER_CHUNK_BYTES * 16 + 5;
        const content = pattern(size, 9);
        await writeFile(join(pc.shared, "weights.bin"), content);
        let reads = 0;
        const request = mac.mesh.request.bind(mac.mesh);
        vi.spyOn(mac.mesh, "request").mockImplementation(
            async (ctx, nodeId, method, params, options) => {
                if (method.name === "transfer.read" && ++reads === 8) void mac.stop();
                return await request(ctx, nodeId, method, params, options);
            },
        );
        const started = await mac.transfers.fetch(mac.ctx, {
            nodeId: "pc",
            path: join(pc.shared, "weights.bin"),
        });
        // The receiving daemon stops in the middle of the file.
        await waitForCondition(
            async () => (await readdir(mac.inbox("pc")).catch(() => [])).length === 1,
        );
        await mac.stop();
        const partPath = join(mac.inbox("pc"), `weights.bin.${started.id}.part`);
        const partial = (await stat(partPath)).size;
        expect(partial).toBeGreaterThan(0);
        expect(partial).toBeLessThan(size);
        // Its partial file is damaged while it is down: the source will not confirm it.
        const damaged = await readFile(partPath);
        damaged[10] = damaged[10]! ^ 0xff;
        await writeFile(partPath, damaged);

        const again = await start(mac.installation, macToml(port), "Mac");
        // The stored transfer is taken up without anyone asking.
        expect(again.transfers.get(started.id)).toMatchObject({ direction: "incoming" });
        const done = await finished(again, started.id);
        expect(done).toMatchObject({ state: "completed", bytesDone: size });
        expect(sha256(await readFile(join(again.inbox("pc"), "weights.bin")))).toBe(
            sha256(content),
        );
        expect(await readdir(again.inbox("pc"))).toEqual(["weights.bin"]);
    });

    it("cancels from either node, removes partial files, and keeps what was already written", async () => {
        const { mac, pc } = await pair();
        const folder = join(pc.shared, "batch");
        await mkdir(folder, { recursive: true });
        await writeFile(join(folder, "a-small.txt"), "small\n");
        await writeFile(join(folder, "b-large.bin"), pattern(MESH_TRANSFER_CHUNK_BYTES * 40));
        let reads = 0;
        const request = mac.mesh.request.bind(mac.mesh);
        let transferId = "";
        vi.spyOn(mac.mesh, "request").mockImplementation(
            async (ctx, nodeId, method, params, options) => {
                // The serving node cancels once the large file is well under way.
                if (method.name === "transfer.read" && ++reads === 10)
                    void pc.transfers.cancel(pc.ctx, transferId);
                return await request(ctx, nodeId, method, params, options);
            },
        );
        const started = await mac.transfers.fetch(mac.ctx, { nodeId: "pc", path: folder });
        transferId = started.id;
        const done = await finished(mac, started.id);
        expect(done).toMatchObject({ state: "cancelled" });
        expect(done.error).toContain("Node pc cancelled the transfer");
        expect(pc.transfers.get(started.id)).toMatchObject({ state: "cancelled" });
        await waitForCondition(
            async () => (await tree(join(mac.inbox("pc"), "batch"))).join() === "a-small.txt",
        );
        // Cancelling again, or something unknown, changes nothing.
        expect(await mac.transfers.cancel(mac.ctx, started.id)).toMatchObject({
            state: "cancelled",
        });
        expect(await mac.transfers.cancel(mac.ctx, "nosuchtransfer")).toBeUndefined();
    });
});
