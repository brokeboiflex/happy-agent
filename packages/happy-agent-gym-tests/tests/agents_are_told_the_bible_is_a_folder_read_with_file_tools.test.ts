import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentGym, type AgentGym } from "@slopus/happy-agent-gym";
import { afterEach, describe, expect, it } from "vitest";

const running: AgentGym[] = [];
const folders: string[] = [];
afterEach(async () => {
    await Promise.all(running.splice(0).map((gym) => gym.dispose()));
    await Promise.all(folders.splice(0).map((path) => rm(path, { force: true, recursive: true })));
});

/** A bare repository whose first commit is the person's `RULES.md`, as a new Bible starts. */
async function repository(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "bible-told-"));
    folders.push(root);
    const bare = join(root, "bible.git");
    execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", bare]);
    const seed = join(root, "seed");
    execFileSync("git", ["clone", "--quiet", bare, seed]);
    await writeFile(join(seed, "RULES.md"), "# Rules of the Bible\n");
    const git = (...args: string[]) => execFileSync("git", ["-C", seed, ...args]);
    git("add", "RULES.md");
    git("-c", "user.name=Seed", "-c", "user.email=seed@localhost", "commit", "-qm", "Rules");
    git("push", "--quiet", "origin", "HEAD:main");
    return `file://${bare}`;
}

/** The instructions the model is given when the person asks an ordinary chat about the Bible. */
async function toldOnAsking(config: string): Promise<{ gym: AgentGym; instructions: string }> {
    const gym = await createAgentGym({
        config,
        inference: () => ({ content: [{ type: "text", text: "Only its rules so far." }] }),
    });
    running.push(gym);
    await gym.send("whats in my bible?");
    const request = gym.inference.requests.find(
        (candidate) => !candidate.sessionId.startsWith("naming:"),
    );
    if (request === undefined) throw new Error("The agent never asked the model.");
    return { gym, instructions: request.instructions };
}

describe("what agents are told about the Bible", () => {
    // An agent told only where the Bible is took "whats in my bible?" to the Surface and vault
    // tools, found no Surfaces, and answered that no Bible was connected.
    it("says it is a plain folder read with file and shell tools, not a Surface or vault", async () => {
        const remote = await repository();
        const { gym, instructions } = await toldOnAsking(`[bible]\nremote = "${remote}"\n`);
        const folder = join(gym.publicHomePath, "Bible");

        expect(instructions).toContain(folder);
        expect(instructions).toContain(join(folder, "RULES.md"));
        expect(instructions).toContain("not a Surface or a vault");
        expect(instructions).toMatch(/file and shell tools, such as `ls`, `cat`, and `rg`/);
        expect(instructions).toContain("When the person mentions the Bible");
    });

    it("says nothing of a Bible on a computer that has none", async () => {
        const { instructions } = await toldOnAsking("");

        expect(instructions).not.toContain("Bible");
    });
});
