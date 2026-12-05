import { execFileSync } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Value } from "@sinclair/typebox/value";
import { createAgentGym, type AgentGym, type GymInferenceRequest } from "@slopus/happy-agent-gym";
import { afterEach, describe, expect, it } from "vitest";
// The Bible contract is newer than the published client the gym is pinned to. These scenarios
// call the routes directly and hold every answer to this repository's client schemas.
import {
    bibleResponseSchema,
    type BibleStatus,
} from "../../happy-agent-client/sources/protocol/bible.js";

const running: AgentGym[] = [];
const folders: string[] = [];
afterEach(async () => {
    await Promise.all(running.splice(0).map((gym) => gym.dispose()));
    await Promise.all(folders.splice(0).map((path) => rm(path, { force: true, recursive: true })));
});

const MERGE_PROMPT = "The Bible could not sync";
const RETRY_PROMPT = "The merge stopped before it was pushed";
const NOTE = "# Home network\n\n- Wi-Fi name: Attic\n- Router: 192.168.1.1\n";
const OURS = NOTE.replace("Attic", "Attic-5G");
const THEIRS = NOTE.replace("Attic", "Loft");
const MERGED = NOTE.replace("Attic", "Loft (this computer: Attic-5G)");
const WHO = ["-c", "user.name=Merging agent", "-c", "user.email=merge@localhost"];

function git(cwd: string, ...args: string[]): string {
    return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}
async function exists(path: string): Promise<boolean> {
    return await access(path).then(
        () => true,
        () => false,
    );
}

/** A bare repository holding `RULES.md` and the note both computers are about to change. */
async function repository(): Promise<{ bare: string; remote: string; other: string }> {
    const root = await mkdtemp(join(tmpdir(), "bible-merge-"));
    folders.push(root);
    const bare = join(root, "bible.git");
    execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", bare]);
    const other = join(root, "other");
    execFileSync("git", ["clone", "--quiet", bare, other]);
    await writeFile(join(other, "RULES.md"), "# Rules of the Bible\n");
    execFileSync("mkdir", ["-p", join(other, "notes")]);
    await writeFile(join(other, "notes", "home-network.md"), NOTE);
    git(other, "add", "-A");
    git(other, ...WHO, "commit", "-qm", "Rules and the home network");
    git(other, "push", "--quiet", "origin", "HEAD:main");
    return { bare, remote: `file://${bare}`, other };
}

async function bible(gym: AgentGym): Promise<BibleStatus> {
    const body = await gym.raw.ok<unknown>("GET", "/v0/bible");
    expect(Value.Check(bibleResponseSchema, body)).toBe(true);
    return (body as { bible: BibleStatus }).bible;
}
async function until(
    gym: AgentGym,
    test: (status: BibleStatus) => boolean,
    description: string,
    ms = 30_000,
): Promise<BibleStatus> {
    return await gym.waitUntil(
        async () => {
            const status = await bible(gym);
            return test(status) ? status : undefined;
        },
        description,
        ms,
    );
}
const folder = (gym: AgentGym) => join(gym.publicHomePath, "Bible");
const isMerge = (request: GymInferenceRequest) =>
    !request.sessionId.startsWith("naming:") &&
    JSON.stringify(request.messages).includes(MERGE_PROMPT);

/** What the merging agent's first steps do: start the rebase, which stops on the conflict. */
function startRebase(path: string): void {
    try {
        git(path, ...WHO, "pull", "--quiet", "--rebase", "--autostash", "origin", "main");
    } catch {
        // The conflict stops the rebase, as it stopped the daemon's.
    }
}
/** What a merging agent that finishes does: merge the note, finish the rebase, and push. */
async function finishMerge(path: string): Promise<void> {
    await writeFile(join(path, "notes", "home-network.md"), MERGED);
    git(path, "add", "notes/home-network.md");
    execFileSync("git", ["-C", path, ...WHO, "rebase", "--continue"], {
        env: { ...process.env, GIT_EDITOR: "true" },
    });
    git(path, "push", "--quiet", "origin", "HEAD:main");
}

/**
 * One node with a Bible, synced, then a conflict: the other computer pushes one name for the
 * Wi-Fi while this one saves another. Returns the merge's status and this copy's own commit.
 */
async function conflicted(
    gym: AgentGym,
    repo: Awaited<ReturnType<typeof repository>>,
): Promise<{ status: BibleStatus; local: string }> {
    await until(
        gym,
        (status) =>
            status.state === "synced" && status.head === git(repo.bare, "rev-parse", "main"),
        "the Bible to settle",
    );
    const { hash } = await gym.raw.ok<{ hash: string }>(
        "GET",
        "/v0/bible/file?path=notes%2Fhome-network.md",
    );
    await writeFile(join(repo.other, "notes", "home-network.md"), THEIRS);
    git(repo.other, ...WHO, "commit", "-qam", "Wi-Fi is now Loft");
    git(repo.other, "push", "--quiet", "origin", "HEAD:main");
    await gym.raw.ok("PUT", "/v0/bible/file", {
        path: "notes/home-network.md",
        content: Buffer.from(OURS).toString("base64"),
        expectedHash: hash,
    });
    const status = await until(gym, (s) => s.state === "merging", "a merging Bible");
    expect(status.mergeTaskId).not.toBeNull();
    return { status, local: git(folder(gym), "rev-parse", "HEAD") };
}

async function mergeTasks(gym: AgentGym): Promise<Array<{ id: string; agent: { id: string } }>> {
    const { tasks } = await gym.raw.ok<{
        tasks: Array<{ id: string; name: string; agent: { id: string } }>;
    }>("GET", "/v0/tasks");
    return tasks.filter((task) => task.name === "Merge Bible changes");
}

describe("the Bible's merge", () => {
    it("keeps its task through a restart in the middle of the merge, then lands", async () => {
        const repo = await repository();
        let merges = 0;
        // The resumed run waits here until the scenario has looked at the restarted daemon.
        let resume!: () => void;
        const resumed = new Promise<void>((done) => {
            resume = done;
        });
        let gym!: AgentGym;
        gym = await createAgentGym({
            config: `[bible]\nremote = "${repo.remote}"\n`,
            permissionMode: "full_access",
            inference: async (request) => {
                if (request.sessionId.startsWith("naming:"))
                    return { content: [{ type: "text", text: "Merge Bible changes" }] };
                if (!isMerge(request)) return { content: [{ type: "text", text: "Done." }] };
                merges += 1;
                if (merges === 1) {
                    // The agent is half way: the rebase stopped on the conflict, and its next
                    // command is still running when the daemon goes down. Graceful shutdown lets
                    // the command finish; the next daemon resumes the run.
                    startRebase(folder(gym));
                    return {
                        content: [
                            {
                                type: "tool_call",
                                callId: "mergecommand",
                                name: "exec_command",
                                arguments: {
                                    cmd: "sleep 2",
                                    max_output_tokens: 1_000,
                                    yield_time_ms: 30_000,
                                },
                            },
                        ],
                    };
                }
                await resumed;
                await finishMerge(folder(gym));
                return { content: [{ type: "text", text: "Merged notes/home-network.md." }] };
            },
        });
        running.push(gym);
        const disposeGate = () => resume();
        const { status } = await conflicted(gym, repo);
        await gym.waitUntil(
            async () =>
                (await exists(join(folder(gym), ".git", "rebase-merge"))) ? true : undefined,
            "the agent's rebase under way",
        );

        try {
            await gym.restart();

            // The merge, its task, and the rebase in progress are all still there once the
            // restarted daemon has synced and the resumed run is asking its model again.
            await gym.waitUntil(() => (merges === 2 ? true : undefined), "the run to resume");
            const restarted = await until(
                gym,
                (s) => s.state !== "syncing" && s.state !== "cloning",
                "the first sync after the restart",
            );
            expect(restarted).toMatchObject({ state: "merging", mergeTaskId: status.mergeTaskId });
            expect(await exists(join(folder(gym), ".git", "rebase-merge"))).toBe(true);
        } finally {
            disposeGate();
        }

        // The restored run carries on and lands the merge; the Bible settles on it.
        const head = () => git(repo.bare, "rev-parse", "main");
        await until(
            gym,
            (s) => s.state === "synced" && s.head === head() && s.mergeTaskId === null,
            "the merge to land",
            90_000,
        );
        expect(git(repo.bare, "show", "main:notes/home-network.md")).toBe(MERGED.trim());
        expect((await mergeTasks(gym)).map((task) => task.id)).toEqual([status.mergeTaskId]);
    }, 180_000);

    it("undoes a merge whose runs failed, asks once more, and waits for the person after that", async () => {
        const repo = await repository();
        let merges = 0;
        const asked: string[] = [];
        let gym!: AgentGym;
        gym = await createAgentGym({
            config: `[bible]\nremote = "${repo.remote}"\n`,
            permissionMode: "full_access",
            inference: async (request) => {
                if (request.sessionId.startsWith("naming:"))
                    return { content: [{ type: "text", text: "Merge Bible changes" }] };
                if (!isMerge(request)) return { content: [{ type: "text", text: "Done." }] };
                merges += 1;
                asked.push(JSON.stringify(request.messages.at(-1)));
                startRebase(folder(gym));
                if (merges <= 2) {
                    // The model's account runs dry with the rebase stopped on the conflict.
                    return {
                        error: {
                            message: "This request would exceed your available credits.",
                            kind: "billing_error",
                        },
                    };
                }
                await finishMerge(folder(gym));
                return { content: [{ type: "text", text: "Merged notes/home-network.md." }] };
            },
        });
        running.push(gym);
        const { status, local } = await conflicted(gym, repo);
        const taskId = status.mergeTaskId;

        // The run failed half way: the rebase is undone, this copy's commit stands, and the Bible
        // says it asks once more.
        const stopped = await until(gym, (s) => s.state === "failed", "the first run to fail");
        expect(stopped.error).toContain("available credits");
        expect(stopped.error).toContain("asks that task once more");
        expect(stopped.mergeTaskId).toBeNull();
        expect(await exists(join(folder(gym), ".git", "rebase-merge"))).toBe(false);
        expect(git(folder(gym), "rev-parse", "HEAD")).toBe(local);
        expect(await readFile(join(folder(gym), "notes", "home-network.md"), "utf8")).toBe(OURS);

        // The next sync asks the same task once more, and that run fails too.
        const failed = await until(
            gym,
            (s) => s.state === "failed" && (s.error ?? "").includes("stopped twice"),
            "the retry to fail",
            120_000,
        );
        expect(merges).toBe(2);
        expect(asked[1]).toContain(RETRY_PROMPT);
        expect(asked[1]).toContain("available credits");
        expect(failed.error).toContain("ask that task to merge the changes");
        expect(await exists(join(folder(gym), ".git", "rebase-merge"))).toBe(false);
        expect(git(folder(gym), "rev-parse", "HEAD")).toBe(local);

        // Nothing starts a third run by itself: a restart and its first sync leave it failed.
        await gym.restart();
        await until(
            gym,
            (s) => s.state === "failed" && (s.error ?? "").includes("stopped twice"),
            "the failure to stand after a restart",
        );
        expect(merges).toBe(2);

        // The person asks the task again, and that run lands the merge.
        const [task] = await mergeTasks(gym);
        expect(task?.id).toBe(taskId);
        await gym.send("Please try the merge again.", { sessionId: task!.agent.id });
        const head = () => git(repo.bare, "rev-parse", "main");
        await until(
            gym,
            (s) => s.state === "synced" && s.head === head() && s.error === null,
            "the merge to land",
            90_000,
        );
        expect(merges).toBe(3);
        expect(git(repo.bare, "show", "main:notes/home-network.md")).toBe(MERGED.trim());
        expect((await mergeTasks(gym)).map((entry) => entry.id)).toEqual([taskId]);
    }, 300_000);
});
