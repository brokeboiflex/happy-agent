import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { Value } from "@sinclair/typebox/value";
import { createAgentGym, type AgentGym, type GymSseFrame } from "@slopus/happy-agent-gym";
import { afterEach, describe, expect, it } from "vitest";
// The transfer contract is newer than the published client the gym is pinned to. These
// scenarios call the routes directly and hold every answer to this repository's client schemas.
import { healthResponseSchema } from "../../happy-agent-client/sources/protocol/daemon.js";
import { meshTransferUpdatedPayloadSchema } from "../../happy-agent-client/sources/protocol/events.js";
import {
    meshTransferCancelResponseSchema,
    meshTransferFilesResponseSchema,
    meshTransferListResponseSchema,
    type MeshTransfer,
    type MeshTransferFile,
    type MeshTransferFilesResponse,
    type MeshTransferListResponse,
} from "../../happy-agent-client/sources/protocol/mesh.js";

const running: AgentGym[] = [];
const cleanups: Array<() => void> = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    await Promise.all(running.splice(0).map((gym) => gym.dispose()));
});

const TOKEN = "t".repeat(43);
/** The file bytes one read carries; a file longer than this takes several. */
const CHUNK = 90 * 1024;
type Command = { name: string; arguments: Record<string, unknown> };
interface Report {
    transfer: MeshTransfer;
    files: MeshTransferFile[];
    filesNotListed: number;
    message: string;
}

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
/** The Mac listens on loopback; the PC connects out to it. */
function macConfig(port: number): string {
    return `[peer_messaging]\nenabled=true\nnode_id="mac"\nlisten=true\nport=${port}\n[peer_messaging.peers.pc]\nrole="accept"\ntoken="${TOKEN}"\n`;
}
function pcConfig(port: number): string {
    return `[peer_messaging]\nenabled=true\nnode_id="pc"\nlisten=false\n[peer_messaging.peers.mac]\nrole="connect"\nurl="ws://127.0.0.1:${port}"\ntoken="${TOKEN}"\n`;
}
async function fixture(config: string) {
    const commands: Command[] = [];
    const gym = await createAgentGym({
        config,
        permissionMode: "full_access",
        inference: (request) => {
            if (request.sessionId.startsWith("naming:"))
                return { content: [{ type: "text", text: "Mesh transfer" }] };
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

/** Have the node's own agent call one transfer tool, and return what the model was told. */
async function tool(f: Fixture, name: string, args: Record<string, unknown>): Promise<Report> {
    f.commands.push({ name, arguments: args });
    await f.gym.send(`Use ${name} for this authorized mesh verification.`, {
        permissionMode: "full_access",
    });
    return JSON.parse(f.gym.inference.toolResults().at(-1)!.text) as Report;
}
/** A tool call the tool itself refuses: the model is told why, in plain text. */
async function refused(f: Fixture, name: string, args: Record<string, unknown>): Promise<string> {
    f.commands.push({ name, arguments: args });
    await f.gym.send(`Use ${name} for this authorized mesh verification.`, {
        permissionMode: "full_access",
    });
    return f.gym.inference.toolResults().at(-1)!.text;
}
async function online(gym: AgentGym, nodeId: string): Promise<void> {
    await gym.waitUntil(
        async () => {
            const list = await gym.raw.ok<{ nodes: Array<Record<string, any>> }>(
                "GET",
                "/v0/mesh/nodes",
            );
            return list.nodes.find((entry) => entry.nodeId === nodeId)?.online === true
                ? true
                : undefined;
        },
        `node ${nodeId} joins the mesh`,
        20000,
    );
}
async function pair() {
    const port = await freePort();
    const mac = await fixture(macConfig(port));
    const pc = await fixture(pcConfig(port));
    await online(mac.gym, "pc");
    await online(pc.gym, "mac");
    return { mac, pc };
}
async function transfers(gym: AgentGym): Promise<MeshTransfer[]> {
    const list = await gym.raw.ok<MeshTransferListResponse>("GET", "/v0/mesh/transfers");
    expect(Value.Check(meshTransferListResponseSchema, list)).toBe(true);
    return list.transfers;
}
async function transfer(gym: AgentGym, id: string): Promise<MeshTransfer | undefined> {
    return (await transfers(gym)).find((entry) => entry.id === id);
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
/** Every file and folder below `root`, folders ending in a slash. */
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
/** The transfer a `mesh.transfer.updated` frame carries, when it is one for `id`. */
function updated(frame: GymSseFrame, id: string): MeshTransfer | undefined {
    if (frame.event !== "mesh.transfer.updated") return undefined;
    const payload = (frame.data as { payload: { transfer: MeshTransfer } }).payload;
    expect(Value.Check(meshTransferUpdatedPayloadSchema, payload)).toBe(true);
    return payload.transfer.id === id ? payload.transfer : undefined;
}

describe("files and folders between two daemons joined by one peer session", () => {
    it("moves a file and a nested folder in both directions, with matching SHA-256, a registry on both nodes, and live events", async () => {
        const { mac, pc } = await pair();
        const health = await mac.gym.raw.ok<Record<string, any>>("GET", "/v0/health");
        expect(Value.Check(healthResponseSchema, health)).toBe(true);
        expect(health.capabilities.meshTransfers).toBe(true);
        expect(await transfers(mac.gym)).toEqual([]);
        const stream = mac.gym.stream("/v0/events/stream");
        cleanups.push(() => stream.close());
        await stream.opened();

        // The PC rendered something; the Mac's agent fetches it without naming a destination.
        const render = pattern(CHUNK * 3 + 1234);
        await mkdir(join(pc.gym.workspacePath, "out"), { recursive: true });
        await writeFile(join(pc.gym.workspacePath, "out", "render.bin"), render);
        const fetched = await tool(mac, "fetch_from_node", {
            node_id: "pc",
            path: join(pc.gym.workspacePath, "out", "render.bin"),
        });
        // It lands in the inbox under the public folder, in the sending node's own folder.
        const inbox = join(mac.gym.publicHomePath, "Inbox", "pc");
        expect(fetched.transfer).toMatchObject({
            direction: "incoming",
            nodeId: "pc",
            state: "completed",
            kind: "file",
            destination: join(inbox, "render.bin"),
            filesDone: 1,
            filesTotal: 1,
            bytesDone: render.byteLength,
            bytesTotal: render.byteLength,
            error: null,
        });
        expect(fetched.files).toEqual([
            {
                path: "render.bin",
                destination: join(inbox, "render.bin"),
                size: render.byteLength,
                sha256: sha256(render),
                status: "transferred",
                error: null,
            },
        ]);
        expect(fetched.message).toContain("each checked by SHA-256");
        expect(sha256(await readFile(join(inbox, "render.bin")))).toBe(sha256(render));
        expect(await readdir(inbox)).toEqual(["render.bin"]);

        // Clients read the same record, the stream announced it, and the PC shows it outgoing.
        const id = fetched.transfer.id;
        expect(await transfer(mac.gym, id)).toEqual(fetched.transfer);
        const ended = await stream.waitFor(
            (frame) => updated(frame, id)?.state === "completed",
            "the stream announces the completed transfer",
        );
        expect(updated(ended, id)).toEqual(fetched.transfer);
        const files = await mac.gym.raw.ok<MeshTransferFilesResponse>(
            "GET",
            `/v0/mesh/transfers/${id}/files`,
        );
        expect(Value.Check(meshTransferFilesResponseSchema, files)).toBe(true);
        expect(files).toEqual({ files: fetched.files, nextOffset: null });
        const served = await pc.gym.waitUntil(async () => {
            const record = await transfer(pc.gym, id);
            return record?.state === "completed" ? record : undefined;
        }, "the PC records the same transfer as outgoing");
        expect(served).toMatchObject({
            direction: "outgoing",
            nodeId: "mac",
            destination: join(inbox, "render.bin"),
            bytesDone: render.byteLength,
        });

        // The Mac's agent sends a project folder to a place it names on the PC.
        const game = join(mac.gym.workspacePath, "game");
        const sprite = pattern(CHUNK * 2 + 77, 5);
        await mkdir(join(game, "art", "sprites"), { recursive: true });
        await mkdir(join(game, "empty"), { recursive: true });
        await writeFile(join(game, "project.godot"), "config_version=5\n");
        await writeFile(join(game, "art", "hero.png"), sprite);
        await writeFile(join(game, "art", "sprites", "walk 01.png"), pattern(4096, 6));
        const destination = join(pc.gym.workspacePath, "incoming");
        const sent = await tool(mac, "send_to_node", { node_id: "pc", path: game, destination });
        expect(sent.transfer).toMatchObject({
            direction: "outgoing",
            nodeId: "pc",
            state: "completed",
            kind: "directory",
            destination: join(destination, "game"),
            filesDone: 3,
            filesTotal: 3,
            bytesDone: sprite.byteLength + 4096 + 17,
        });
        // The structure arrived whole, empty folder included, and every file matches.
        expect(await tree(join(destination, "game"))).toEqual([
            "art/",
            "art/hero.png",
            "art/sprites/",
            "art/sprites/walk 01.png",
            "empty/",
            "project.godot",
        ]);
        for (const file of sent.files) {
            expect(file.status).toBe("transferred");
            expect(file.destination).toBe(join(destination, ...file.path.split("/")));
            expect(sha256(await readFile(file.destination!))).toBe(file.sha256);
            expect(
                sha256(await readFile(join(mac.gym.workspacePath, ...file.path.split("/")))),
            ).toBe(file.sha256);
        }
        expect(sent.files.map((file) => file.path).sort()).toEqual([
            "game/art/hero.png",
            "game/art/sprites/walk 01.png",
            "game/project.godot",
        ]);
        expect(await transfer(pc.gym, sent.transfer.id)).toMatchObject({
            direction: "incoming",
            nodeId: "mac",
            state: "completed",
        });
        // Newest first on both nodes.
        expect((await transfers(mac.gym)).map((entry) => entry.id)).toEqual([sent.transfer.id, id]);
        expect((await transfers(pc.gym)).map((entry) => entry.id)).toEqual([sent.transfer.id, id]);

        // The other way round: the folder comes back from the PC, and the file goes to it.
        const returned = await tool(mac, "fetch_from_node", {
            node_id: "pc",
            path: join(destination, "game"),
        });
        expect(returned.transfer).toMatchObject({
            direction: "incoming",
            state: "completed",
            kind: "directory",
            destination: join(inbox, "game"),
            filesDone: 3,
        });
        expect(await tree(join(inbox, "game"))).toEqual(await tree(game));
        expect(Object.fromEntries(returned.files.map((file) => [file.path, file.sha256]))).toEqual(
            Object.fromEntries(sent.files.map((file) => [file.path, file.sha256])),
        );
        for (const file of returned.files)
            expect(sha256(await readFile(file.destination!))).toBe(file.sha256);
        const back = await tool(mac, "send_to_node", {
            node_id: "pc",
            path: join(inbox, "render.bin"),
            destination: join(pc.gym.workspacePath, "back"),
        });
        expect(back.transfer).toMatchObject({
            direction: "outgoing",
            state: "completed",
            kind: "file",
            destination: join(pc.gym.workspacePath, "back", "render.bin"),
        });
        expect(back.files[0]).toMatchObject({ sha256: sha256(render), size: render.byteLength });
        expect(sha256(await readFile(join(pc.gym.workspacePath, "back", "render.bin")))).toBe(
            sha256(render),
        );

        // A finished transfer can be read again and cancelling it changes nothing.
        expect((await tool(mac, "check_transfer", { transfer_id: id })).transfer).toEqual(
            fetched.transfer,
        );
        const cancelled = await mac.gym.raw.ok<{ transfer: MeshTransfer }>(
            "POST",
            `/v0/mesh/transfers/${id}/cancel`,
            {},
        );
        expect(Value.Check(meshTransferCancelResponseSchema, cancelled)).toBe(true);
        expect(cancelled.transfer).toEqual(fetched.transfer);
        expect(
            (await mac.gym.raw.request("POST", "/v0/mesh/transfers/nosuchtransfer/cancel")).status,
        ).toBe(404);
        expect(
            (await mac.gym.raw.request("GET", "/v0/mesh/transfers/nosuchtransfer/files")).status,
        ).toBe(404);
        expect(
            (await mac.gym.raw.request("GET", `/v0/mesh/transfers/${id}/files?offset=-1`)).status,
        ).toBe(400);
        expect(mac.gym.errors).toEqual([]);
        expect(pc.gym.errors).toEqual([]);
    }, 90000);

    it("refuses a denied path and an existing file that differs, and says why", async () => {
        const { mac, pc } = await pair();
        // The PC daemon's own token, its settings, a credential store, and a system file.
        for (const [path, reason] of [
            [join(pc.gym.happyHome, "agent", "token"), "the Happy daemon's private state"],
            [join(pc.gym.publicHomePath, "Config", "happy.toml"), "settings and tokens"],
            ["~/.ssh/id_ed25519", "SSH keys"],
            ["/etc/hosts", "outside the folders this node shares"],
        ] as const) {
            const denied = await tool(mac, "fetch_from_node", { node_id: "pc", path });
            expect(denied.transfer).toMatchObject({ state: "failed", filesTotal: 0, bytesDone: 0 });
            expect(denied.transfer.error).toContain(reason);
            expect(denied.files).toEqual([]);
        }
        // Nothing was written anywhere on the Mac.
        expect(await readdir(join(mac.gym.publicHomePath, "Inbox")).catch(() => [])).toEqual([]);
        // A whole folder leaves the denied part of it out and says how much.
        await mkdir(join(pc.gym.workspacePath, "share"), { recursive: true });
        await writeFile(join(pc.gym.workspacePath, "share", "ok.txt"), "ok\n");
        // The sending side checks its own policy before it offers anything.
        expect(
            await refused(mac, "send_to_node", {
                node_id: "pc",
                path: join(mac.gym.happyHome, "agent", "token"),
            }),
        ).toContain("the Happy daemon's private state");
        // And the receiving node refuses a destination inside its own private state.
        await writeFile(join(mac.gym.workspacePath, "note.txt"), "note\n");
        const misplaced = await tool(mac, "send_to_node", {
            node_id: "pc",
            path: join(mac.gym.workspacePath, "note.txt"),
            destination: join(pc.gym.happyHome, "agent"),
        });
        expect(misplaced.transfer.state).toBe("failed");
        expect(misplaced.transfer.error).toContain("the Happy daemon's private state");
        expect(await readdir(join(pc.gym.happyHome, "agent"))).not.toContain("note.txt");

        // An existing file that differs is never overwritten silently.
        const source = join(pc.gym.workspacePath, "share", "ok.txt");
        const first = await tool(mac, "fetch_from_node", { node_id: "pc", path: source });
        expect(first.transfer.state).toBe("completed");
        const landed = first.transfer.destination!;
        await writeFile(source, "changed on the PC\n");
        const clash = await tool(mac, "fetch_from_node", { node_id: "pc", path: source });
        expect(clash.transfer.state).toBe("failed");
        expect(clash.transfer.error).toContain(`${landed} already exists and differs`);
        expect(clash.transfer.error).toContain("Nothing was written");
        expect(await readFile(landed, "utf8")).toBe("ok\n");
        // Keeping both writes beside it; replacing has to be asked for.
        const beside = await tool(mac, "fetch_from_node", {
            node_id: "pc",
            path: source,
            if_exists: "rename",
        });
        expect(beside.transfer.destination).toBe(
            join(mac.gym.publicHomePath, "Inbox", "pc", "ok (2).txt"),
        );
        expect(await readFile(landed, "utf8")).toBe("ok\n");
        const replaced = await tool(mac, "fetch_from_node", {
            node_id: "pc",
            path: source,
            if_exists: "overwrite",
        });
        expect(replaced.transfer).toMatchObject({ state: "completed", destination: landed });
        expect(await readFile(landed, "utf8")).toBe("changed on the PC\n");
        expect(mac.gym.errors).toEqual([]);
        expect(pc.gym.errors).toEqual([]);
    }, 120000);

    it("takes an interrupted transfer up again when the other daemon returns, instead of starting over", async () => {
        const { mac, pc } = await pair();
        // Large enough that the PC can be stopped while the file is on its way: the stop lands
        // within the first few megabytes.
        const size = 32 * 1024 * 1024;
        const content = pattern(size, 11);
        await writeFile(join(pc.gym.workspacePath, "weights.bin"), content);
        const stream = mac.gym.stream("/v0/events/stream");
        cleanups.push(() => stream.close());
        await stream.opened();

        const started = await tool(mac, "fetch_from_node", {
            node_id: "pc",
            path: join(pc.gym.workspacePath, "weights.bin"),
            wait_seconds: 0,
        });
        const id = started.transfer.id;
        expect(started.message).toContain("goes on by itself");
        await mac.gym.waitUntil(
            async () =>
                ((await transfer(mac.gym, id))?.bytesDone ?? 0) > CHUNK ? true : undefined,
            "the first bytes arrive",
            20000,
        );

        const inbox = join(mac.gym.publicHomePath, "Inbox", "pc");
        const part = join(inbox, `weights.bin.${id}.part`);
        let kept = 0;
        let seenBefore = 0;
        // The PC daemon stops in the middle of the file, and comes back on the same home.
        await pc.gym.restart({
            whileStopped: async () => {
                const waiting = await mac.gym.waitUntil(
                    async () => {
                        const record = await transfer(mac.gym, id);
                        return record?.state === "waiting" ? record : undefined;
                    },
                    "the Mac sees the transfer wait for the PC",
                    20000,
                );
                expect(waiting.error).toContain("resumes by itself");
                expect(waiting.finishedAt).toBeNull();
                // Only the partial file exists, and it holds a real part of the file.
                expect(await readdir(inbox)).toEqual([`weights.bin.${id}.part`]);
                const partial = (await stat(part)).size;
                expect(partial).toBeGreaterThan(0);
                expect(partial).toBeLessThan(size);
                kept = Math.floor(partial / CHUNK) * CHUNK;
                expect(kept).toBeGreaterThan(0);
                console.info("Interrupted transfer", { partial, size, kept });
                seenBefore = stream.frames.length;
            },
        });

        const done = await mac.gym.waitUntil(
            async () => {
                const record = await transfer(mac.gym, id);
                return record?.finishedAt === null ? undefined : record;
            },
            "the transfer ends after the PC returned",
            60000,
        );
        expect(done).toMatchObject({
            state: "completed",
            error: null,
            bytesDone: size,
            filesDone: 1,
        });
        expect(await readdir(inbox)).toEqual(["weights.bin"]);
        const arrived = createHash("sha256");
        arrived.update(await readFile(join(inbox, "weights.bin")));
        expect(arrived.digest("hex")).toBe(sha256(content));
        // Every record published after the PC came back counts the bytes that were kept: the
        // transfer went on from them, it did not begin again from nothing.
        await stream.waitFor(
            (frame) => updated(frame, id)?.state === "completed",
            "the stream announces the completed transfer",
        );
        const after = stream.frames
            .slice(seenBefore)
            .map((frame) => updated(frame, id))
            .filter((record) => record !== undefined && record.state !== "waiting");
        expect(after.length).toBeGreaterThan(0);
        for (const record of after) expect(record!.bytesDone).toBeGreaterThanOrEqual(kept);
        expect((await tool(mac, "check_transfer", { transfer_id: id })).files).toEqual([
            {
                path: "weights.bin",
                destination: join(inbox, "weights.bin"),
                size,
                sha256: sha256(content),
                status: "transferred",
                error: null,
            },
        ]);
        expect(mac.gym.errors).toEqual([]);
    }, 180000);
});
