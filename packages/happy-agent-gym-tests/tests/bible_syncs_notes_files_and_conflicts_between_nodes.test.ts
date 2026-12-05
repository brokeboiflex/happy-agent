import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Value } from "@sinclair/typebox/value";
import { createAgentGym, type AgentGym } from "@slopus/happy-agent-gym";
import { afterEach, describe, expect, it } from "vitest";
// The Bible contract is newer than the published client the gym is pinned to. These scenarios
// call the routes directly and hold every answer to this repository's client schemas.
import {
    bibleResponseSchema,
    type BibleStatus,
} from "../../happy-agent-client/sources/protocol/bible.js";
import { healthResponseSchema } from "../../happy-agent-client/sources/protocol/daemon.js";

const running: AgentGym[] = [];
const folders: string[] = [];
afterEach(async () => {
    agentMerge = undefined;
    await Promise.all(running.splice(0).map((gym) => gym.dispose()));
    await Promise.all(folders.splice(0).map((path) => rm(path, { force: true, recursive: true })));
});

const TOKEN = "t".repeat(43);
const MERGE_PROMPT = "The Bible could not sync";

function git(cwd: string, ...args: string[]): string {
    return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}
/** A bare repository whose first commit is the person's `RULES.md`, as a new Bible starts. */
async function repository(): Promise<{ bare: string; remote: string }> {
    const root = await mkdtemp(join(tmpdir(), "bible-"));
    folders.push(root);
    const bare = join(root, "bible.git");
    execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", bare]);
    const seed = join(root, "seed");
    execFileSync("git", ["clone", "--quiet", bare, seed]);
    await writeFile(join(seed, "RULES.md"), "# Rules of the Bible\n");
    git(seed, "add", "RULES.md");
    git(seed, "-c", "user.name=Seed", "-c", "user.email=seed@localhost", "commit", "-qm", "Rules");
    git(seed, "push", "--quiet", "origin", "HEAD:main");
    return { bare, remote: `file://${bare}` };
}
async function freePort(): Promise<number> {
    const server = createNetServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("No port");
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return address.port;
}
/** What the merging agent writes for the conflicted note, set by the scenario that conflicts. */
let agentMerge: { readonly path: string; readonly text: string } | undefined;
const WHO = ["-c", "user.name=Merging agent", "-c", "user.email=merge@localhost"];
/**
 * The gym's agent works on an emulated machine, so the merging agent's run carries out the git
 * its prompt asks for here, in the node's real Bible folder, before it answers.
 */
function mergeAsAgent(path: string): void {
    if (agentMerge === undefined) return;
    try {
        git(path, ...WHO, "pull", "--quiet", "--rebase", "--autostash", "origin", "main");
    } catch {
        // The conflict stops the rebase, as it stopped the daemon's.
    }
    writeFileSync(join(path, agentMerge.path), agentMerge.text);
    git(path, "add", agentMerge.path);
    execFileSync("git", ["-C", path, ...WHO, "rebase", "--continue"], {
        env: { ...process.env, GIT_EDITOR: "true" },
    });
    git(path, "push", "--quiet", "origin", "HEAD:main");
}
async function node(config: string): Promise<AgentGym> {
    let gym!: AgentGym;
    gym = await createAgentGym({
        config,
        permissionMode: "full_access",
        inference: (request) => {
            if (request.sessionId.startsWith("naming:"))
                return { content: [{ type: "text", text: "Merge Bible changes" }] };
            if (JSON.stringify(request.messages).includes(MERGE_PROMPT)) mergeAsAgent(folder(gym));
            return { content: [{ type: "text", text: "Merged the conflict." }] };
        },
    });
    running.push(gym);
    return gym;
}
/** The Mac listens on loopback; the PC connects out to it. Both name the same Bible. */
async function pair(remote: string): Promise<{ mac: AgentGym; pc: AgentGym }> {
    const port = await freePort();
    const bible = `[bible]\nremote = "${remote}"\n`;
    const mac = await node(
        `[peer_messaging]\nenabled=true\nnode_id="mac"\nlisten=true\nhost="127.0.0.1"\nport=${port}\n[peer_messaging.peers.pc]\nrole="accept"\ntoken="${TOKEN}"\n${bible}`,
    );
    const pc = await node(
        `[peer_messaging]\nenabled=true\nnode_id="pc"\nlisten=false\n[peer_messaging.peers.mac]\nrole="connect"\nurl="ws://127.0.0.1:${port}"\ntoken="${TOKEN}"\n${bible}`,
    );
    for (const [gym, peer] of [
        [mac, "pc"],
        [pc, "mac"],
    ] as const)
        await gym.waitUntil(
            async () => {
                const list = await gym.raw.ok<{ nodes: Array<Record<string, any>> }>(
                    "GET",
                    "/v0/mesh/nodes",
                );
                return list.nodes.find((entry) => entry.nodeId === peer)?.online === true
                    ? true
                    : undefined;
            },
            `node ${peer} joins the mesh`,
            20_000,
        );
    return { mac, pc };
}
async function bible(gym: AgentGym): Promise<BibleStatus> {
    const body = await gym.raw.ok<unknown>("GET", "/v0/bible");
    expect(Value.Check(bibleResponseSchema, body)).toBe(true);
    return (body as { bible: BibleStatus }).bible;
}
async function settled(gym: AgentGym, head: () => string, ms = 20_000): Promise<BibleStatus> {
    return await gym.waitUntil(
        async () => {
            const status = await bible(gym);
            return status.state === "synced" && status.head === head() ? status : undefined;
        },
        "the Bible to settle on the repository's commit",
        ms,
    );
}
const base64 = (text: string) => Buffer.from(text).toString("base64");
const folder = (gym: AgentGym) => join(gym.publicHomePath, "Bible");

describe("the Bible", () => {
    it("serves status, connection, and files, and refuses what it cannot use", async () => {
        const { remote, bare } = await repository();
        const gym = await node("");

        const health = await gym.raw.ok<unknown>("GET", "/v0/health");
        expect(Value.Check(healthResponseSchema, health)).toBe(true);
        expect((health as { capabilities: { bible?: boolean } }).capabilities.bible).toBe(true);
        expect(await bible(gym)).toMatchObject({ remote: null, state: "disconnected", head: null });
        expect((await gym.raw.request("GET", "/v0/bible/file-tree")).status).toBe(409);
        const token = await gym.raw.request("PUT", "/v0/bible", {
            remote: "https://user:secret@github.com/steve/bible.git",
        });
        expect(token.status).toBe(400);
        expect(await bible(gym)).toMatchObject({ remote: null });

        const connected = await gym.raw.ok<unknown>("PUT", "/v0/bible", { remote });
        expect(Value.Check(bibleResponseSchema, connected)).toBe(true);
        await settled(gym, () => git(bare, "rev-parse", "main"));

        // Saving a note and saving a file are the same write; the daemon commits and pushes both.
        await gym.raw.ok("PUT", "/v0/bible/file", {
            path: "inbox/wifi.md",
            content: base64("# Wi-Fi\n\nThe router is in the attic.\n"),
            expectedHash: null,
        });
        await gym.raw.ok("PUT", "/v0/bible/file", {
            path: "inbox/receipt.pdf",
            content: base64("%PDF-1.4\n"),
            expectedHash: null,
        });
        const again = await gym.raw.request("PUT", "/v0/bible/file", {
            path: "inbox/wifi.md",
            content: base64("other"),
            expectedHash: null,
        });
        expect(again.status).toBe(409);
        await gym.waitUntil(
            async () =>
                git(bare, "ls-tree", "-r", "--name-only", "main").includes("inbox/receipt.pdf")
                    ? true
                    : undefined,
            "both saves pushed",
            20_000,
        );
        expect(git(bare, "show", "main:inbox/wifi.md")).toContain("The router is in the attic.");

        const tree = await gym.raw.ok<{ entries: Array<{ path: string }> }>(
            "GET",
            "/v0/bible/file-tree",
        );
        expect(tree.entries.map((entry) => entry.path)).toEqual(["inbox", "RULES.md"]);
        const found = await gym.raw.ok<{ files: Array<{ path: string }> }>(
            "GET",
            "/v0/bible/files?query=wifi",
        );
        expect(found.files.map((file) => file.path)).toContain("inbox/wifi.md");
        expect((await gym.raw.request("GET", "/v0/bible/file?path=.git/config")).status).toBe(404);
        const intoGit = await gym.raw.request("PUT", "/v0/bible/file", {
            path: ".git/hooks/pre-commit",
            content: base64("exit 1"),
            expectedHash: null,
        });
        expect(intoGit.status).toBe(403);

        // Disconnecting leaves the folder where it is.
        expect(await gym.raw.ok("PUT", "/v0/bible", { remote: null })).toMatchObject({
            bible: { remote: null, state: "disconnected" },
        });
        await expect(stat(join(folder(gym), "inbox", "wifi.md"))).resolves.toBeDefined();
    });

    it("carries a note to the other node, leaves a big file behind a note, and hands a conflict to one agent", async () => {
        const { remote, bare } = await repository();
        const { mac, pc } = await pair(remote);
        const head = () => git(bare, "rev-parse", "main");
        await settled(mac, head);
        await settled(pc, head);

        // A note saved on the Mac reaches the PC on the Mac's hint, long before the minute's fetch.
        const note = "# Home network\n\n- Wi-Fi name: Attic\n- Router: 192.168.1.1\n";
        const started = Date.now();
        const { hash } = await mac.raw.ok<{ hash: string }>("PUT", "/v0/bible/file", {
            path: "notes/home-network.md",
            content: base64(note),
            expectedHash: null,
        });
        await pc.waitUntil(
            async () =>
                await readFile(join(folder(pc), "notes", "home-network.md"), "utf8").catch(
                    () => undefined,
                ),
            "the note on the PC",
            20_000,
        );
        expect(Date.now() - started).toBeLessThan(30_000);
        await settled(pc, head);

        // A file over 50 MB stays where it is; a note beside it reaches every node instead.
        await mkdir(join(folder(mac), "files"), { recursive: true });
        const big = join(folder(mac), "files", "take.mov");
        await writeFile(big, "");
        await truncate(big, 51 * 1024 * 1024);
        const skipped = await mac.waitUntil(
            async () => {
                const status = await bible(mac);
                return status.state === "synced" && status.skipped.length === 1
                    ? status
                    : undefined;
            },
            "the big file skipped",
            20_000,
        );
        expect(skipped.skipped).toEqual([{ path: "files/take.mov", size: 51 * 1024 * 1024 }]);
        const linkNote = await pc.waitUntil(
            async () =>
                await readFile(join(folder(pc), "files", "take.mov.md"), "utf8").catch(
                    () => undefined,
                ),
            "the link note on the PC",
            20_000,
        );
        expect(linkNote).toContain("51 MB");
        expect(linkNote).toContain(`(file://${big})`);
        expect(git(bare, "ls-tree", "-r", "--name-only", "main").split("\n")).not.toContain(
            "files/take.mov",
        );
        await expect(stat(join(folder(pc), "files", "take.mov"))).rejects.toThrow();
        const tooBig = await mac.raw.request("PUT", "/v0/bible/file", {
            path: "inbox/huge.bin",
            content: Buffer.alloc(50 * 1024 * 1024 + 1).toString("base64"),
            expectedHash: null,
        });
        expect(tooBig.status).toBe(413);

        // Both nodes change the same line at once: one of them hands the conflict to an agent.
        await settled(mac, head);
        await settled(pc, head);
        const merged = note.replace("Attic", "Attic-5G (was Loft on the other computer)");
        agentMerge = { path: "notes/home-network.md", text: merged };
        await Promise.all([
            mac.raw.ok("PUT", "/v0/bible/file", {
                path: "notes/home-network.md",
                content: base64(note.replace("Attic", "Attic-5G")),
                expectedHash: hash,
            }),
            pc.raw.ok("PUT", "/v0/bible/file", {
                path: "notes/home-network.md",
                content: base64(note.replace("Attic", "Loft")),
                expectedHash: hash,
            }),
        ]);
        const merging = await mac.waitUntil(
            async () => {
                for (const gym of [mac, pc]) {
                    const status = await bible(gym);
                    if (status.state === "merging") return { gym, status };
                }
                return undefined;
            },
            "a merging Bible",
            20_000,
        );
        const merger = merging.gym;
        const other = merger === mac ? pc : mac;
        await merger.waitUntil(
            async () =>
                merger.inference.requests.some((request) =>
                    JSON.stringify(request.messages).includes(MERGE_PROMPT),
                )
                    ? true
                    : undefined,
            "the merging agent asked",
        );
        const tasks = await merger.raw.ok<{ tasks: Array<{ id: string; name: string }> }>(
            "GET",
            "/v0/tasks",
        );
        expect(tasks.tasks.filter((task) => task.name === "Merge Bible changes")).toEqual([
            expect.objectContaining({ id: merging.status.mergeTaskId }),
        ]);

        // The merging agent's run did the git its prompt asks for; the daemon must see the merge
        // land, settle, and pass it on. The minute's fetch notices the merge at the latest.
        await settled(merger, head, 90_000);
        await other.waitUntil(
            async () =>
                (await readFile(join(folder(other), "notes", "home-network.md"), "utf8")) === merged
                    ? true
                    : undefined,
            "the merge on the other node",
            90_000,
        );
        await settled(other, head, 90_000);
        // One model run per conflict: the task's agent was asked once.
        expect(
            merger.inference.requests.filter(
                (request) =>
                    !request.sessionId.startsWith("naming:") &&
                    JSON.stringify(request.messages).includes(MERGE_PROMPT),
            ).length,
        ).toBe(1);
        expect(
            other.inference.requests.some((r) => JSON.stringify(r.messages).includes(MERGE_PROMPT)),
        ).toBe(false);
    }, 180_000);
});
