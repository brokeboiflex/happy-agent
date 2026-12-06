import { createHash } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { access, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type { AgentModule, AgentModuleHooks, AgentSystemRef } from "@slopus/happy-agent-base";
import { withAgentDatabase } from "@slopus/happy-agent-base";
import type { MessageMode } from "@slopus/happy-agent-client";
import { Type } from "@sinclair/typebox";
import { afterCommit, delay, detach, withLifetime, type Context } from "@steve.kite/stdlib";
import { ConfigModule } from "../config/index.js";
import { DurableFunctionsModule } from "../durableFunctions/index.js";
import { GitModule } from "../git/index.js";
import { senderAgentExplanationMetadata } from "../impl/messageOrigin.js";
import { MeshModule } from "../mesh/index.js";
import { TasksModule } from "../tasks/index.js";
import {
    BIBLE_MAX_FILE_BYTES,
    BIBLE_MAX_SKIPPED,
    bibleChangedMethod,
    type BibleSkippedFile,
    type BibleStatus,
} from "./Bible.js";
import { DEFAULT_BIBLE_RULES } from "./impl/bibleRules.js";
import {
    bibleMigrations,
    deleteBibleMerges,
    readBibleMergeForAgent,
    readCurrentBibleMerge,
    saveBibleMerge,
    type BibleMerge,
} from "./persistence/bibleMerges.js";

const WATCH = "bible-sync-watch";
/** How often the repository is asked for what other computers pushed, besides their hints. */
const FETCH_INTERVAL_MS = 60_000;
/** A burst of file writes settles for this long before it is committed as one change. */
const SETTLE_MS = 2_000;
/** A push the repository refused because it moved on is tried again after this long. */
const RETRY_MS = 5_000;
const LOCAL_TIMEOUT_MS = 60_000;
const NETWORK_TIMEOUT_MS = 5 * 60_000;
const CLONE_TIMEOUT_MS = 15 * 60_000;
const HINT_TIMEOUT_MS = 5_000;
/** Git leaves these behind while a rebase or merge is unfinished. */
const OPERATION_MARKERS = ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD"];
/** What the operating systems write into folders on their own; see `#excludeSystemFiles`. */
const SYSTEM_FILES = [".DS_Store", "Thumbs.db", "desktop.ini"];
const MERGE_TASK_NAME = "Merge Bible changes";
const MERGE_AUTHOR = { id: "hermit/bible", description: "Hermit Agent, keeping the Bible in sync" };
/** Model runs the Bible asks one conflict's task for by itself: the first, and one more. */
const MAX_MERGE_RUNS = 2;

/** Static per machine setting on purpose: live state in the prompt would defeat prompt caching. */
function instructions(path: string): string {
    return `The person keeps a Bible: their knowledge base, shared by every agent on all of their computers. It is a plain folder on this computer, ${path}, a git repository that Hermit Agent keeps in sync between those computers. It is not a Surface or a vault, and the Surface and vault tools cannot see it: read and search it with your own file and shell tools, such as \`ls\`, \`cat\`, and \`rg\`. When the person mentions the Bible, or refers to something they saved, decided, or told an agent before, look in that folder before you answer. Before you add to it or change it, read ${join(path, "RULES.md")} and follow it. Write files there directly: every change is committed and synced within seconds, so do not run git in that folder unless you were asked to merge a conflict. Files over 50 MB are not synced; leave such a file where it is and save a note in the Bible saying where it is.`;
}

function mergePrompt(path: string, remote: string, branch: string): string {
    return [
        `The Bible could not sync. This computer's commits and the ones already on ${remote} (branch ${branch}) changed the same lines, and you are asked to merge them.`,
        `The Bible is the folder ${path}. Read ${join(path, "RULES.md")} first.`,
        [
            `1. In ${path}, run \`git pull --rebase --autostash origin ${branch}\`.`,
            "2. For every conflicted file, write one version that keeps every fact from both sides, each as its side wrote it. Never drop one side's information, and add nothing that neither side wrote: no guesses, explanations, or details of your own. When the two truly contradict, do what RULES.md says.",
            "3. `git add` each merged file and run `GIT_EDITOR=true git rebase --continue` until the rebase is done; no one is there to answer an editor.",
            `4. Run \`git push origin HEAD:${branch}\`. If the push is refused because the repository moved on, start again at step 1.`,
        ].join("\n"),
        "When you are done, say which files you merged and what you kept from each side.",
    ].join("\n\n");
}

/** The task's second and last run the Bible asks for by itself, after one stopped short. */
function mergeRetryPrompt(reason: string | null): string {
    return [
        `The merge stopped before it was pushed${reason === null ? "." : `: ${reason}`}`,
        "Hermit Agent undid what was left half done, so this computer's commits are back as they were. Merge the same changes again, following the steps above from step 1.",
    ].join("\n\n");
}

/** What the status says while a stopped merge waits for its retry, or after its last run. */
function mergeStoppedError(merge: BibleMerge): string {
    const reason = merge.error === null ? "." : `: ${merge.error}`;
    return (
        merge.state === "retry"
            ? `The agent merging the Bible's changes in the task "${MERGE_TASK_NAME}" stopped before it finished${reason} This computer's commits are kept, and the Bible asks that task once more at its next sync.`
            : `The agent in the task "${MERGE_TASK_NAME}" stopped twice before it finished merging the Bible's changes${reason} This computer's commits are kept. To try again, ask that task to merge the changes; the Bible syncs on its own once the merge is pushed.`
    ).slice(0, 1000);
}

type Pass = "local" | "full";

interface GitResult {
    readonly code: number;
    readonly stdout: string;
    readonly stderr: string;
}

/**
 * The Bible: the person's knowledge base, one git repository every node clones into
 * `<public Happy folder>/Bible` and keeps in sync. Local changes are committed and pushed within
 * seconds, the repository is fetched every minute and whenever a peer says it pushed, and a
 * conflict is handed to an agent to merge. Every agent is told where it is and to follow its
 * `RULES.md`; how the Bible is organized is that file's business, not this module's.
 */
export class BibleModule implements AgentModule {
    readonly name = "bible";
    readonly migrations = bibleMigrations;
    readonly #config: ConfigModule;
    readonly #git: GitModule;
    readonly #mesh: MeshModule;
    readonly #tasks: TasksModule;
    readonly #durable: DurableFunctionsModule;
    readonly #listeners = new Set<(status: BibleStatus) => void>();
    #agents: AgentSystemRef | undefined;
    #ctx: Context | undefined;
    #status: BibleStatus;
    #running: Promise<void> | undefined;
    #pending: Pass | undefined;
    #watcher: FSWatcher | undefined;
    #watchedPath: string | undefined;
    #settle: NodeJS.Timeout | undefined;
    #retry: NodeJS.Timeout | undefined;
    #started = false;
    #closed = false;

    constructor(
        config: ConfigModule,
        git: GitModule,
        mesh: MeshModule,
        tasks: TasksModule,
        durable: DurableFunctionsModule,
    ) {
        this.#config = config;
        this.#git = git;
        this.#mesh = mesh;
        this.#tasks = tasks;
        this.#durable = durable;
        const remote = config.bibleRemote;
        this.#status = {
            remote,
            path: config.bibleHome,
            state: remote === null ? "disconnected" : "syncing",
            head: null,
            syncedAt: null,
            error: null,
            mergeTaskId: null,
            skipped: [],
            updatedAt: Date.now(),
        };
        mesh.registerRpcHandler(bibleChangedMethod, async (_ctx, params) => {
            const accepted = !this.#closed && params.remote === this.#config.bibleRemote;
            if (accepted) this.#request("full");
            return { accepted };
        });
        durable.register({
            name: WATCH,
            argumentsSchema: Type.Object({}, { additionalProperties: false }),
            resultSchema: Type.Null(),
            executor: async (ctx) => {
                await this.#tick(ctx);
                return null;
            },
        });
    }

    readonly beforeStart = (ctx: Context, agents: AgentSystemRef): AgentModuleHooks => {
        this.#agents = agents;
        const root = withAgentDatabase(detach(ctx).named("bible"), ctx.db);
        this.#ctx = ctx.lifetime === undefined ? root : withLifetime(root, ctx.lifetime);
        return {
            afterStart: () => {
                this.#started = true;
                const workerCtx = this.#ctx;
                // One worker, whoever starts it. A row a crash left behind is the same operation.
                if (workerCtx !== undefined)
                    void this.#durable
                        .invoke(workerCtx, {
                            function: WATCH,
                            arguments: {},
                            operationId: WATCH,
                            lockKeys: [WATCH],
                        })
                        .catch(() => undefined);
                this.#request("full");
            },
            instructions: () => {
                const remote = this.#config.bibleRemote;
                return remote === null ? "" : instructions(this.#config.bibleHome);
            },
            afterAgentActivatedTransact: async (hookCtx, scope) =>
                await this.#mergeRunStarted(hookCtx, scope.agent.id),
            afterAgentSettledTransact: async (hookCtx, scope, settlement) =>
                await this.#mergeRunEnded(hookCtx, scope.agent.id, settlement.error),
        };
    };

    /** A merging task's agent owes work again: its own run, a retry, or a person asking it. */
    async #mergeRunStarted(ctx: Context, agentId: string): Promise<void> {
        const merge = await readBibleMergeForAgent(ctx, agentId);
        if (merge === undefined || merge.state === "working") return;
        await saveBibleMerge(ctx, { ...merge, state: "working", updatedAt: Date.now() });
    }

    /**
     * A merging task's run ended. Recorded in the transaction that settles it, so a restart
     * still knows; the pass that follows looks at what the run left behind.
     */
    async #mergeRunEnded(ctx: Context, agentId: string, error: string | undefined): Promise<void> {
        const merge = await readBibleMergeForAgent(ctx, agentId);
        if (merge === undefined || merge.state !== "working") return;
        const reason = error?.trim().slice(0, 500);
        await saveBibleMerge(ctx, {
            ...merge,
            state: "stopped",
            error: reason === undefined || reason === "" ? null : reason,
            updatedAt: Date.now(),
        });
        afterCommit(ctx, async () => this.#request("full"));
    }

    async close(): Promise<void> {
        this.#closed = true;
        this.#closeWatcher();
        if (this.#settle !== undefined) clearTimeout(this.#settle);
        if (this.#retry !== undefined) clearTimeout(this.#retry);
        this.#listeners.clear();
        await this.#running?.catch(() => undefined);
    }

    /** Where the Bible stands on this machine now. */
    get status(): BibleStatus {
        return structuredClone(this.#status);
    }

    /** The Bible folder on this machine, whether or not a repository is connected. */
    get path(): string {
        return this.#config.bibleHome;
    }

    /** Called with the whole status after it changed. */
    onUpdated(listener: (status: BibleStatus) => void): () => void {
        this.#listeners.add(listener);
        return () => {
            this.#listeners.delete(listener);
        };
    }

    /**
     * Connect this machine to the repository at `remote`, or disconnect it with `null`. The
     * setting is saved, and the first clone or sync starts at once. Throws an `Error` whose
     * message is one sentence a person can act on when the URL cannot be used.
     */
    async connect(ctx: Context, remote: string | null): Promise<BibleStatus> {
        const changed = await this.#config.updateRuntimeBibleRemote(ctx, remote);
        if (changed) {
            this.#closeWatcher();
            this.#set({
                remote,
                state: remote === null ? "disconnected" : "syncing",
                head: null,
                syncedAt: null,
                error: null,
                mergeTaskId: null,
                skipped: [],
            });
            this.#request("full");
        }
        return this.status;
    }

    /** Files under the Bible folder changed through the API: commit and push them now. */
    changed(): void {
        this.#request("local");
    }

    #request(pass: Pass): void {
        if (this.#closed || !this.#started) return;
        this.#pending = this.#pending === "full" || pass === "full" ? "full" : "local";
        if (this.#running !== undefined) return;
        this.#running = this.#drain().finally(() => {
            this.#running = undefined;
            const next = this.#pending;
            this.#pending = undefined;
            if (next !== undefined) this.#request(next);
        });
    }

    async #drain(): Promise<void> {
        while (this.#pending !== undefined && !this.#closed) {
            const pass = this.#pending;
            this.#pending = undefined;
            const ctx = this.#ctx;
            if (ctx === undefined) return;
            try {
                await this.#pass(ctx, pass);
            } catch (error) {
                this.#set({ state: "failed", error: sentence(error) });
            }
        }
    }

    async #tick(ctx: Context): Promise<void> {
        while (!this.#closed && ctx.lifetime?.aborted !== true) {
            try {
                await delay(ctx, FETCH_INTERVAL_MS);
            } catch {
                return;
            }
            if (this.#config.bibleRemote !== null) this.#request("full");
        }
    }

    /**
     * One pass: make sure the clone is there, commit what changed here, and when anything is
     * owed either way, fetch, bring this copy up to date, and push. A `local` pass that finds
     * nothing to commit or push asks the repository nothing.
     */
    async #pass(ctx: Context, pass: Pass): Promise<void> {
        const remote = this.#config.bibleRemote;
        const path = this.#config.bibleHome;
        if (remote === null) {
            this.#closeWatcher();
            this.#set({
                remote: null,
                state: "disconnected",
                error: null,
                mergeTaskId: null,
                skipped: [],
            });
            return;
        }
        if (!(await this.#ensureClone(path, remote))) return;
        await this.#excludeSystemFiles(path);
        this.#ensureWatcher(path);
        // The merging agent pushes with git itself, so no peer has been told yet.
        let announce = false;
        const merge = await this.#currentMerge(ctx, remote);
        if (merge !== undefined) {
            if (
                !(await this.#operationInProgress(path)) &&
                (await this.#contains(path, merge.upstream))
            ) {
                // The merge landed: this copy holds the repository's commit.
                await ctx.inTx((tx) => deleteBibleMerges(tx));
                announce = true;
            } else if (merge.state === "working") {
                // Its agent is at work, whether or not a rebase is under way: leave the folder be.
                this.#set({
                    state: "merging",
                    head: merge.local,
                    mergeTaskId: merge.taskId,
                    error: null,
                });
                return;
            } else if (
                merge.state === "stopped" &&
                !(await this.#settleStoppedMerge(ctx, path, merge))
            ) {
                return;
            }
        }
        if (await this.#operationInProgress(path)) {
            // Someone else, such as the person, is in the middle of a rebase: leave it alone.
            this.#set({ state: "merging", error: null });
            return;
        }

        const before = await this.#revParse(path, "HEAD");
        let skipped = before === null ? [] : await this.#commitLocal(path);
        let head = await this.#revParse(path, "HEAD");
        // Nothing new here and nothing owed: a settled copy asks the repository nothing.
        if (
            pass === "local" &&
            this.#status.state === "synced" &&
            before !== null &&
            head === before &&
            !(await this.#aheadOfUpstream(path))
        ) {
            this.#set({ head, skipped });
            return;
        }

        // A copy that keeps failing the same way, such as an offline computer, publishes nothing new.
        if (head !== before || (this.#status.state !== "synced" && this.#status.state !== "failed"))
            this.#set({ state: "syncing" });
        const fetched = await this.#run(path, ["fetch", "--prune", "origin"], NETWORK_TIMEOUT_MS);
        if (fetched.code !== 0) {
            this.#set({
                state: "failed",
                head,
                skipped,
                error: networkError(`Could not reach ${remote}`, remote, fetched),
            });
            return;
        }
        const branch = await this.#branch(path, head === null);
        const upstreamRef = `refs/remotes/origin/${branch}`;
        let upstream = await this.#revParse(path, upstreamRef);

        if (head === null) {
            if (upstream !== null) {
                // A clone of an empty repository that has since been filled from another computer.
                const checkout = await this.#run(
                    path,
                    ["checkout", "-B", branch, "--track", `origin/${branch}`],
                    LOCAL_TIMEOUT_MS,
                );
                if (checkout.code !== 0)
                    throw new Error(`Could not check out the Bible: ${gitError(checkout)}`);
            } else if (!(await exists(join(path, "RULES.md")))) {
                // An empty repository: it starts with the rules agents follow when they write.
                await writeFile(join(path, "RULES.md"), DEFAULT_BIBLE_RULES, { flag: "wx" });
            }
            skipped = await this.#commitLocal(path);
            head = await this.#revParse(path, "HEAD");
            if (head === null) {
                this.#set({
                    state: "synced",
                    head: null,
                    syncedAt: Date.now(),
                    error: null,
                    skipped,
                });
                return;
            }
        }

        if (upstream !== null && upstream !== head) {
            const behind = await this.#count(path, `HEAD..${upstreamRef}`);
            const ahead = await this.#count(path, `${upstreamRef}..HEAD`);
            if (behind > 0 && ahead === 0) {
                const merged = await this.#run(
                    path,
                    ["merge", "--ff-only", "--quiet", upstreamRef],
                    LOCAL_TIMEOUT_MS,
                );
                if (merged.code !== 0)
                    throw new Error(`Could not bring the Bible up to date: ${gitError(merged)}`);
            } else if (behind > 0) {
                // Rebasing writes commits, so it needs the same identity committing does.
                const rebased = await this.#run(
                    path,
                    [...(await this.#identity()), "rebase", "--autostash", "--quiet", upstreamRef],
                    LOCAL_TIMEOUT_MS,
                );
                if (rebased.code !== 0) {
                    const unmerged = await this.#run(
                        path,
                        ["diff", "--name-only", "--diff-filter=U"],
                        LOCAL_TIMEOUT_MS,
                    );
                    await this.#run(path, ["rebase", "--abort"], LOCAL_TIMEOUT_MS);
                    // Only a conflict is an agent's to merge; any other failure is reported.
                    if (unmerged.stdout.trim() === "")
                        throw new Error(
                            `Could not bring the Bible up to date: ${gitError(rebased)}`,
                        );
                    await this.#startMerge(ctx, pass, path, remote, branch, head, upstream);
                    return;
                }
            }
            head = await this.#revParse(path, "HEAD");
        }

        if (
            upstream === null ||
            (head !== null && !(await this.#contains(path, head, upstreamRef)))
        ) {
            const pushed = await this.#run(
                path,
                ["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`],
                NETWORK_TIMEOUT_MS,
            );
            if (pushed.code !== 0) {
                const refused = /\b(rejected|fetch first|non-fast-forward)\b/u.test(pushed.stderr);
                this.#set({
                    state: refused ? "syncing" : "failed",
                    head,
                    error: refused
                        ? null
                        : networkError(`Could not push to ${remote}`, remote, pushed),
                });
                // Another computer pushed in between: fetch and try again shortly.
                if (refused) this.#later();
                return;
            }
            upstream = head;
            await this.#run(
                path,
                ["branch", "--quiet", "--set-upstream-to", `origin/${branch}`],
                LOCAL_TIMEOUT_MS,
            );
            announce = true;
        }
        if (announce) this.#announce(ctx, remote);

        // A pass that changed nothing leaves the status alone, so a quiet Bible emits no events.
        const moved = head !== this.#status.head || this.#status.state !== "synced";
        this.#set({
            state: "synced",
            head,
            syncedAt: moved ? Date.now() : this.#status.syncedAt,
            error: null,
            mergeTaskId: null,
            skipped,
        });
    }

    /**
     * Clone the repository into an absent or empty folder. A folder that holds anything else, or
     * a clone of another repository, is never touched: the person decides what happens to it.
     */
    async #ensureClone(path: string, remote: string): Promise<boolean> {
        let entries: string[] | null;
        try {
            entries = await readdir(path);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            entries = null;
        }
        if (entries === null || entries.filter((name) => name !== ".DS_Store").length === 0) {
            this.#set({ state: "cloning", error: null });
            await mkdir(dirname(path), { recursive: true });
            const cloned = await this.#git.run(dirname(path), ["clone", "--quiet", remote, path], {
                timeoutMs: CLONE_TIMEOUT_MS,
            });
            if (cloned.code !== 0) {
                this.#set({
                    state: "failed",
                    error: networkError(`Could not clone ${remote}`, remote, cloned),
                });
                return false;
            }
            return true;
        }
        if (!entries.includes(".git")) {
            this.#set({
                state: "failed",
                error: `${path} already holds files that are not the Bible. Move them out of that folder, and the Bible is cloned there.`,
            });
            return false;
        }
        const origin = await this.#run(path, ["remote", "get-url", "origin"], LOCAL_TIMEOUT_MS);
        const current = origin.stdout.trim();
        if (origin.code !== 0 || current !== remote) {
            this.#set({
                state: "failed",
                error: `${path} is a clone of ${current === "" ? "another repository" : current}, not ${remote}. Move that folder away, and the Bible is cloned there.`,
            });
            return false;
        }
        return true;
    }

    /**
     * Stage and commit every change except files over 50 MB, which stay out of the repository
     * and are named in the status. Returns those files.
     */
    async #commitLocal(path: string): Promise<BibleSkippedFile[]> {
        const status = await this.#run(
            path,
            ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
            LOCAL_TIMEOUT_MS,
        );
        if (status.code !== 0)
            throw new Error(`Could not read the Bible's changes: ${gitError(status)}`);
        const changed = parsePorcelain(status.stdout);
        if (changed.length === 0) return [];
        const skipped: BibleSkippedFile[] = [];
        let noted = false;
        for (const entry of changed) {
            if (entry.deleted) continue;
            const information = await stat(join(path, entry.path)).catch(() => undefined);
            if (information?.isFile() === true && information.size > BIBLE_MAX_FILE_BYTES) {
                skipped.push({ path: entry.path, size: information.size });
                if (await this.#writeLinkNote(path, entry.path, information.size)) noted = true;
            }
        }
        if (noted || skipped.length < changed.length) {
            const added = await this.#run(
                path,
                [
                    "add",
                    "-A",
                    "--",
                    ".",
                    ...skipped.map((file) => `:(exclude,literal)${file.path}`),
                ],
                LOCAL_TIMEOUT_MS,
            );
            if (added.code !== 0)
                throw new Error(`Could not stage the Bible's changes: ${gitError(added)}`);
            const staged = await this.#run(
                path,
                ["diff", "--cached", "--name-only", "-z"],
                LOCAL_TIMEOUT_MS,
            );
            const names = staged.stdout.split("\0").filter((name) => name !== "");
            if (names.length > 0) {
                const committed = await this.#run(
                    path,
                    [
                        ...(await this.#identity()),
                        "commit",
                        "--quiet",
                        "--no-verify",
                        "-m",
                        await this.#message(names),
                    ],
                    LOCAL_TIMEOUT_MS,
                );
                if (committed.code !== 0)
                    throw new Error(`Could not commit the Bible's changes: ${gitError(committed)}`);
            }
        }
        return skipped.slice(0, BIBLE_MAX_SKIPPED);
    }

    /**
     * A file over 50 MB stays where it is, and the Bible gets a note beside it, `<file>.md`,
     * saying what it is, which computer has it, and its path. Written once: a note already there,
     * the person's or an earlier one, is left alone. Returns whether a note was written.
     */
    async #writeLinkNote(path: string, file: string, size: number): Promise<boolean> {
        const absolute = join(path, file);
        const megabytes = Math.round(size / (1024 * 1024));
        const text = [
            `# ${basename(file)}`,
            "",
            `A file too big for the Bible: ${megabytes} MB, over its 50 MB limit, so it is not synced. It stays on ${await this.#computer()} at [${absolute}](${pathToFileURL(absolute).href}).`,
            "",
            `Noted on ${new Date().toISOString().slice(0, 10)}.`,
            "",
        ].join("\n");
        try {
            await writeFile(`${absolute}.md`, text, { flag: "wx" });
            return true;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
            throw error;
        }
    }

    /**
     * Files the operating system leaves in every folder a person opens, such as Finder's
     * `.DS_Store`, differ on every computer: committed, they would conflict between computers on
     * their own. They are excluded in this clone only, so the repository itself stays the person's.
     */
    async #excludeSystemFiles(path: string): Promise<void> {
        const exclude = join(path, ".git", "info", "exclude");
        const current = await readFile(exclude, "utf8").catch(() => "");
        const lines = new Set(current.split("\n").map((line) => line.trim()));
        const missing = SYSTEM_FILES.filter((name) => !lines.has(name));
        if (missing.length === 0) return;
        await mkdir(dirname(exclude), { recursive: true });
        const separator = current === "" || current.endsWith("\n") ? "" : "\n";
        await writeFile(exclude, `${current}${separator}${missing.join("\n")}\n`);
    }

    /** The merge of the conflict found last, forgetting one that belongs to another repository. */
    async #currentMerge(ctx: Context, remote: string): Promise<BibleMerge | undefined> {
        return await ctx.inTx(async (tx) => {
            const merge = await readCurrentBibleMerge(tx);
            if (merge === undefined || merge.remote === remote) return merge;
            await deleteBibleMerges(tx);
            return undefined;
        });
    }

    /**
     * A merging task's run ended without the repository's commit in this copy: its model failed,
     * ran out of credit, or stopped short. What it left half done is undone, so this copy's own
     * commits stand as they were, and the Bible asks once more at its next sync or, after the
     * last run it asks for by itself, reports `failed`. Returns whether the pass should go on.
     */
    async #settleStoppedMerge(ctx: Context, path: string, merge: BibleMerge): Promise<boolean> {
        await this.#abortOperation(path);
        const head = await this.#revParse(path, "HEAD");
        if (head !== merge.local) {
            // The run changed this copy's commits some other way, so that conflict is over; one
            // found from here is a new conflict with a task of its own.
            await ctx.inTx((tx) => deleteBibleMerges(tx));
            return true;
        }
        const next: BibleMerge = {
            ...merge,
            state: merge.runs < MAX_MERGE_RUNS ? "retry" : "failed",
            updatedAt: Date.now(),
        };
        const recorded = await ctx.inTx(async (tx) => {
            // A person may have asked the task again meanwhile; that run is theirs to finish.
            const current = await readCurrentBibleMerge(tx);
            if (current?.taskId !== merge.taskId || current.state !== "stopped") return false;
            await saveBibleMerge(tx, next);
            return true;
        });
        if (recorded)
            this.#set({
                state: "failed",
                head,
                mergeTaskId: null,
                error: mergeStoppedError(next),
            });
        return false;
    }

    /** Undo a rebase, merge, or cherry-pick left unfinished, back to the commit it started from. */
    async #abortOperation(path: string): Promise<void> {
        const git = join(path, ".git");
        const command =
            (await exists(join(git, "rebase-merge"))) || (await exists(join(git, "rebase-apply")))
                ? "rebase"
                : (await exists(join(git, "MERGE_HEAD")))
                  ? "merge"
                  : (await exists(join(git, "CHERRY_PICK_HEAD")))
                    ? "cherry-pick"
                    : undefined;
        if (command === undefined) return;
        const aborted = await this.#run(path, [command, "--abort"], LOCAL_TIMEOUT_MS);
        if (aborted.code !== 0)
            throw new Error(
                `Could not undo the unfinished merge in the Bible: ${gitError(aborted)}`,
            );
    }

    /**
     * Hand a conflict to an agent in a task of its own, once per pair of commits. The same
     * conflict found again is the same task: after a run that stopped short it is asked once
     * more, at the next fetch rather than on the change undoing that run made, and never again
     * by the Bible after that.
     */
    async #startMerge(
        ctx: Context,
        pass: Pass,
        path: string,
        remote: string,
        branch: string,
        local: string,
        upstream: string,
    ): Promise<void> {
        const agents = this.#agents;
        const model = this.#config.models[0];
        if (agents === undefined || model === undefined) {
            this.#set({
                state: "failed",
                error: "This computer's changes to the Bible conflict with the repository's, and no model is set up here to merge them.",
            });
            return;
        }
        // The same conflict, found again after a restart, is the same task.
        const taskId = `b${createHash("sha256").update(`${local}:${upstream}`).digest("hex").slice(0, 23)}`;
        const mode: MessageMode = {
            providerId: model.providerId,
            modelId: model.id,
            effort: model.defaultEffort,
            serviceTier: null,
            // It runs git and edits the Bible, which is outside its own task folder.
            permissionMode: "full_access",
        };
        const options = {
            metadata: { mode, ...senderAgentExplanationMetadata(MERGE_TASK_NAME) },
            provider: model.providerId,
            model: model.id,
            effort: model.defaultEffort,
            serviceTier: null,
            permissionMode: "full_access" as const,
        };
        const unasked = await ctx.inTx(async (tx): Promise<BibleMerge | undefined> => {
            const existing = await readCurrentBibleMerge(tx);
            const same =
                existing?.taskId === taskId && existing.remote === remote ? existing : undefined;
            if (same?.state === "failed" || (same?.state === "retry" && pass !== "full"))
                return same;
            await deleteBibleMerges(tx, same?.taskId);
            const { task, created } = await this.#tasks.createWithResult(tx, {
                id: taskId,
                name: MERGE_TASK_NAME,
            });
            if (same !== undefined && same.state !== "retry") return undefined;
            const now = Date.now();
            // A task with no record of its runs was made before they were kept: its retry is next.
            const runs = created ? 1 : (same?.runs ?? 1) + 1;
            // Recorded before the message, so the run it schedules finds its merge.
            await saveBibleMerge(tx, {
                taskId,
                agentId: task.agentId,
                remote,
                local,
                upstream,
                state: "working",
                runs,
                error: same?.error ?? null,
                createdAt: same?.createdAt ?? now,
                updatedAt: now,
            });
            const version = (await agents.config(tx, task.agentId))?.metadata?.["version"];
            await agents.updateMetadata(tx, task.agentId, {
                lastMode: mode,
                updatedAt: now,
                version: typeof version === "number" ? version + 1 : 1,
            });
            await agents.send(
                tx,
                task.agentId,
                {
                    role: "agent",
                    author: MERGE_AUTHOR,
                    content: [
                        {
                            type: "text",
                            text: created
                                ? mergePrompt(path, remote, branch)
                                : mergeRetryPrompt(same?.error ?? null),
                        },
                    ],
                },
                // Each message has its own identity, so asking again after a crash sends nothing new.
                { id: created ? task.agentId : `${task.agentId}retry${runs}`, ...options },
            );
            return undefined;
        });
        if (unasked !== undefined) {
            this.#set({
                state: "failed",
                head: local,
                mergeTaskId: null,
                error: mergeStoppedError(unasked),
            });
            return;
        }
        this.#set({ state: "merging", head: local, mergeTaskId: taskId, error: null });
    }

    /** Tell every online peer that the Bible moved, so it fetches now. A missed hint costs a minute. */
    #announce(ctx: Context, remote: string): void {
        if (!this.#mesh.active) return;
        void (async () => {
            const snapshot = await this.#mesh.nodes(ctx);
            for (const node of snapshot.nodes) {
                if (node.self || !node.online || node.nodeId === null) continue;
                void this.#mesh
                    .request(
                        ctx,
                        node.nodeId,
                        bibleChangedMethod,
                        { remote },
                        { timeoutMs: HINT_TIMEOUT_MS },
                    )
                    .catch(() => undefined);
            }
        })().catch(() => undefined);
    }

    #later(): void {
        if (this.#retry !== undefined || this.#closed) return;
        this.#retry = setTimeout(() => {
            this.#retry = undefined;
            this.#request("full");
        }, RETRY_MS);
        this.#retry.unref?.();
    }

    #ensureWatcher(path: string): void {
        if (this.#watcher !== undefined && this.#watchedPath === path) return;
        this.#closeWatcher();
        try {
            const watcher = watch(path, { recursive: true }, (_event, filename) => {
                const name = typeof filename === "string" ? filename.replaceAll("\\", "/") : "";
                if (name === ".git" || name.startsWith(".git/")) return;
                if (this.#settle !== undefined) clearTimeout(this.#settle);
                this.#settle = setTimeout(() => {
                    this.#settle = undefined;
                    this.#request("local");
                }, SETTLE_MS);
                this.#settle.unref?.();
            });
            // A watcher that fails is dropped; the minute's fetch still commits what changed.
            watcher.on("error", () => this.#closeWatcher());
            this.#watcher = watcher;
            this.#watchedPath = path;
        } catch {
            this.#watcher = undefined;
        }
    }

    #closeWatcher(): void {
        this.#watcher?.close();
        this.#watcher = undefined;
        this.#watchedPath = undefined;
    }

    async #operationInProgress(path: string): Promise<boolean> {
        for (const marker of OPERATION_MARKERS)
            if (await exists(join(path, ".git", marker))) return true;
        return false;
    }

    async #revParse(path: string, ref: string): Promise<string | null> {
        const result = await this.#run(
            path,
            ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
            LOCAL_TIMEOUT_MS,
        );
        const value = result.stdout.trim();
        return result.code === 0 && value !== "" ? value : null;
    }

    /** Whether `commit` is already part of `ref`. */
    async #contains(path: string, commit: string, ref = "HEAD"): Promise<boolean> {
        const result = await this.#run(
            path,
            ["merge-base", "--is-ancestor", commit, ref],
            LOCAL_TIMEOUT_MS,
        );
        return result.code === 0;
    }

    async #count(path: string, range: string): Promise<number> {
        const result = await this.#run(path, ["rev-list", "--count", range], LOCAL_TIMEOUT_MS);
        const count = Number(result.stdout.trim());
        return result.code === 0 && Number.isSafeInteger(count) ? count : 0;
    }

    async #aheadOfUpstream(path: string): Promise<boolean> {
        const result = await this.#run(
            path,
            ["rev-list", "--count", "@{upstream}..HEAD"],
            LOCAL_TIMEOUT_MS,
        );
        // No upstream yet means nothing has been pushed: that is owed too.
        return result.code !== 0 || Number(result.stdout.trim()) > 0;
    }

    /**
     * The branch this copy follows. A clone of an empty repository is on the local default
     * branch; if the repository has since been filled on another single branch, that one.
     */
    async #branch(path: string, unborn: boolean): Promise<string> {
        const current = (
            await this.#run(path, ["symbolic-ref", "--quiet", "--short", "HEAD"], LOCAL_TIMEOUT_MS)
        ).stdout.trim();
        if (!unborn && current !== "") return current;
        const remote = await this.#run(
            path,
            ["for-each-ref", "--format=%(refname:lstrip=3)", "refs/remotes/origin"],
            LOCAL_TIMEOUT_MS,
        );
        const branches = remote.stdout.split("\n").filter((name) => name !== "" && name !== "HEAD");
        if (current !== "" && branches.includes(current)) return current;
        if (branches.length === 1) return branches[0]!;
        return current === "" ? "main" : current;
    }

    /** Commits carry the person's own git identity, or one naming this computer when there is none. */
    async #identity(): Promise<string[]> {
        if ((await this.#git.localIdentity()) !== undefined) return [];
        return [
            "-c",
            `user.name=Hermit Agent (${await this.#computer()})`,
            "-c",
            "user.email=hermit-agent@localhost",
        ];
    }

    async #message(names: readonly string[]): Promise<string> {
        const shown = names.slice(0, 3).join(", ");
        const more = names.length > 3 ? ` and ${names.length - 3} more` : "";
        return `${await this.#computer()}: ${shown}${more}`;
    }

    /** The computer's display name, the one Settings › Devices shows, so history says who wrote. */
    async #computer(): Promise<string> {
        return await this.#config.initialNodeName().catch(() => os.hostname());
    }

    async #run(path: string, args: readonly string[], timeoutMs: number): Promise<GitResult> {
        const signal = this.#ctx?.lifetime;
        return await this.#git.run(path, args, {
            timeoutMs,
            ...(signal === undefined ? {} : { signal }),
        });
    }

    #set(patch: Partial<Omit<BibleStatus, "path" | "updatedAt">>): void {
        const next: BibleStatus = {
            ...this.#status,
            ...patch,
            remote: patch.remote === undefined ? this.#config.bibleRemote : patch.remote,
            path: this.#config.bibleHome,
            updatedAt: this.#status.updatedAt,
        };
        if (isDeepStrictEqual(next, this.#status)) return;
        this.#status = { ...next, updatedAt: Date.now() };
        const status = this.status;
        for (const listener of this.#listeners) {
            try {
                listener(status);
            } catch {
                // A listener's failure is its own.
            }
        }
    }
}

/** `git status --porcelain=v1 -z`: each entry is `XY path`, and a rename carries its old path next. */
function parsePorcelain(output: string): { readonly path: string; readonly deleted: boolean }[] {
    const tokens = output.split("\0");
    const entries: { path: string; deleted: boolean }[] = [];
    for (let index = 0; index < tokens.length; index++) {
        const token = tokens[index]!;
        if (token.length < 4) continue;
        const code = token.slice(0, 2);
        entries.push({ path: token.slice(3), deleted: code.includes("D") });
        if (code[0] === "R" || code[0] === "C") index++;
    }
    return entries;
}

async function exists(path: string): Promise<boolean> {
    try {
        await access(path);
        return true;
    } catch {
        return false;
    }
}

/** Git's own last meaningful line, which names what went wrong. */
function gitError(result: GitResult): string {
    const lines = `${result.stderr}\n${result.stdout}`
        .split("\n")
        .map((line) => line.replace(/^(fatal|error|remote): /u, "").trim())
        .filter((line) => line !== "" && !line.startsWith("hint:"));
    return (
        lines.find((line) =>
            /denied|not found|could not|unable|failed|rejected|authentication/iu.test(line),
        ) ??
        lines[0] ??
        `git exited with ${result.code}`
    ).slice(0, 500);
}

/** What git says when the host wanted a sign-in it did not get or did not accept. */
const SIGN_IN_FAILURE =
    /could not read (Username|Password)|terminal prompts disabled|Authentication failed|Invalid username or password|Permission denied \(publickey|Repository not found|returned error: 40[13]/iu;

/** Git's own words when it reached no one or was turned away, and how to fix a missing sign-in. */
function networkError(action: string, remote: string, result: GitResult): string {
    const reason = gitError(result);
    if (!SIGN_IN_FAILURE.test(`${result.stderr}\n${result.stdout}`)) return `${action}: ${reason}`;
    return `${action}: ${reason}. Git on this computer is not signed in to ${remoteHost(remote)}, or its account cannot open this repository; sign git in (for GitHub, run "gh auth login" and then "gh auth setup-git"), and the Bible syncs on its own.`.slice(
        0,
        1000,
    );
}

/** The host of an `https://`, `ssh://`, or `user@host:path` repository URL. */
function remoteHost(remote: string): string {
    const scp = /^[^@/]+@([^:/]+):/u.exec(remote);
    if (scp !== null) return scp[1]!;
    try {
        return new URL(remote).host || "its host";
    } catch {
        return "its host";
    }
}

function sentence(error: unknown): string {
    return (error instanceof Error ? error.message : String(error)).slice(0, 1000);
}
