import { createHash, randomUUID } from "node:crypto";
import {
    access,
    lstat,
    mkdir,
    readdir,
    realpath,
    rm,
    rmdir,
    stat,
    unlink,
    writeFile,
} from "node:fs/promises";
import { devNull } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { Value } from "@sinclair/typebox/value";

import { spawnHidden } from "../../utils/hiddenChildProcess.js";
import {
    assertGitTreeSha,
    assertWorkspaceSnapshotId,
    harnessTurnDiffSummarySchema,
    MAX_HARNESS_COUNT,
    MAX_HARNESS_DIFF_FILES,
    workspaceSnapshotCaptureSchema,
    workspaceSnapshotRestoreResultSchema,
    type HarnessTurnDiffSummary,
    type WorkspaceSnapshotCapture,
    type WorkspaceSnapshotRestoreResult,
} from "../HarnessTypes.js";

const DEFAULT_GIT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
const KILL_ESCALATION_MS = 250;
const KILL_EXIT_FALLBACK_MS = 1_500;
const CHECKPOINT_REF_ROOT = "refs/checkpoints";
const CHECKPOINT_REF_PREFIX = `${CHECKPOINT_REF_ROOT}/`;
const GITLINK_MODE = "160000";
const RAW_RECORD_PATTERN = /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) ([ADMTUX])$/u;

const EXCLUDE_PATTERNS = ["/.git", "/.happy/"].join("\n") + "\n";

/**
 * Highest-precedence repo attributes disabling line-ending conversion, clean/smudge filters (such as
 * `filter=lfs`), `$Id$` ident expansion, and working-tree re-encoding so snapshots capture and
 * restore exact raw bytes without invoking external filter processes.
 */
const ISOLATED_ATTRIBUTES = "* -text -filter -ident -working-tree-encoding\n";

const BARE_REPO_CONFIG: readonly (readonly [key: string, value: string])[] = [
    ["gc.auto", "0"],
    ["core.autocrlf", "false"],
    ["core.safecrlf", "false"],
    ["core.quotepath", "false"],
    ["core.fsmonitor", "false"],
    ["core.hooksPath", devNull],
    ["diff.renames", "false"],
    ["advice.addEmbeddedRepo", "false"],
];

export interface WorkspaceCheckpointStoreOptions {
    readonly gitExecutable?: string;
    readonly timeoutMs?: number;
    readonly maxOutputBytes?: number;
}

export interface WorkspaceCheckpointOperationOptions {
    readonly signal?: AbortSignal | undefined;
}

interface ParsedDiffEntry {
    readonly oldMode: string;
    readonly newMode: string;
    readonly status: "A" | "D" | "M" | "T" | "U" | "X";
    readonly path: string;
    readonly insertions: number;
    readonly deletions: number;
}

interface IndexedDiffItem {
    readonly index: number;
    readonly entry: ParsedDiffEntry;
}

interface PlannedDeleteItem extends IndexedDiffItem {
    readonly fullPath: string;
    readonly exists: boolean;
}

interface PlannedCheckoutItem extends IndexedDiffItem {
    readonly fullPath: string;
}

interface GitRunOptions {
    readonly bareRepoPath: string;
    readonly cwd?: string;
    readonly workTree?: string;
    readonly indexFile?: string;
    readonly signal?: AbortSignal | undefined;
    readonly commitIdentity?: boolean;
}

interface SpawnGitOptions {
    readonly cwd?: string;
    readonly env: NodeJS.ProcessEnv;
    readonly stdinPayload?: Buffer;
    readonly signal?: AbortSignal | undefined;
}

/**
 * Isolated bare-Git filesystem snapshot engine for Happy workspaces.
 *
 * Each workspace gets its own private bare repository under `<snapshotsDir>/<safeWorkspaceId>.git`
 * and every index operation runs against a per-call temporary `GIT_INDEX_FILE`, so the user's own
 * `<cwd>/.git/` directory, index, HEAD, branches, and stashes are never read or modified.
 */
export class WorkspaceCheckpointStore {
    readonly #snapshotsDir: string;
    readonly #gitExecutable: string;
    readonly #timeoutMs: number;
    readonly #maxOutputBytes: number;
    readonly #locks = new Map<string, Promise<void>>();
    readonly #initializedRepos = new Set<string>();

    constructor(snapshotsDir: string, options: WorkspaceCheckpointStoreOptions = {}) {
        if (typeof snapshotsDir !== "string" || snapshotsDir.trim().length === 0) {
            throw new Error("WorkspaceCheckpointStore requires a non-empty snapshotsDir.");
        }
        this.#snapshotsDir = resolve(snapshotsDir);
        this.#gitExecutable = options.gitExecutable ?? "git";
        this.#timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
        this.#maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    }

    /** Resolved isolated bare repository directory path for a validated workspace ID. */
    repositoryPathFor(workspaceId: string): string {
        assertWorkspaceSnapshotId(workspaceId);
        const encoded = encodeURIComponent(workspaceId).slice(0, 64);
        const digest = createHash("sha256").update(workspaceId).digest("hex").slice(0, 16);
        const dirName = `${encoded}-${digest}.git`;
        const repoPath = resolve(this.#snapshotsDir, dirName);
        if (dirname(repoPath) !== this.#snapshotsDir) {
            throw new Error("Resolved snapshot repository path escaped snapshotsDir.");
        }
        return repoPath;
    }

    /**
     * Capture the current workspace working tree as an anchored Git tree SHA in the workspace's
     * isolated bare repository.
     */
    async capture(
        workspaceId: string,
        cwd: string,
        options: WorkspaceCheckpointOperationOptions = {},
    ): Promise<WorkspaceSnapshotCapture> {
        const bareRepoPath = this.repositoryPathFor(workspaceId);
        const workspaceCwd = await assertWorkspaceDirectory(cwd);
        return await this.#withWorkspaceLock(
            workspaceId,
            async () => {
                await this.#ensureBareRepository(bareRepoPath, options.signal);
                const treeSha = await this.#captureWorkingTree(
                    bareRepoPath,
                    workspaceCwd,
                    options.signal,
                );
                await this.#anchorTree(bareRepoPath, treeSha, options.signal);
                const result: WorkspaceSnapshotCapture = {
                    treeSha,
                    createdAt: Date.now(),
                };
                if (!Value.Check(workspaceSnapshotCaptureSchema, result)) {
                    throw new Error("Captured workspace snapshot failed schema validation.");
                }
                return result;
            },
            options.signal,
        );
    }

    /** Compute a bounded diff summary between two snapshot tree SHAs for a workspace. */
    async diff(
        workspaceId: string,
        fromTreeSha: string,
        toTreeSha: string,
        options: WorkspaceCheckpointOperationOptions = {},
    ): Promise<HarnessTurnDiffSummary> {
        const bareRepoPath = this.repositoryPathFor(workspaceId);
        assertGitTreeSha(fromTreeSha, "fromTreeSha");
        assertGitTreeSha(toTreeSha, "toTreeSha");
        const fromSha = fromTreeSha.toLowerCase();
        const toSha = toTreeSha.toLowerCase();
        return await this.#withWorkspaceLock(
            workspaceId,
            async () => {
                await assertBareRepositoryExists(bareRepoPath);
                return await this.#diffTrees(bareRepoPath, fromSha, toSha, options.signal);
            },
            options.signal,
        );
    }

    /**
     * Compute a dry-run restore diff summary against `targetTreeSha` without modifying any file
     * in `cwd` or creating any permanent checkpoint ref.
     */
    async previewRestore(
        workspaceId: string,
        cwd: string,
        targetTreeSha: string,
        options: WorkspaceCheckpointOperationOptions = {},
    ): Promise<HarnessTurnDiffSummary> {
        const bareRepoPath = this.repositoryPathFor(workspaceId);
        assertGitTreeSha(targetTreeSha, "targetTreeSha");
        const targetSha = targetTreeSha.toLowerCase();
        const workspaceCwd = await assertWorkspaceDirectory(cwd);
        return await this.#withWorkspaceLock(
            workspaceId,
            async () => {
                await assertBareRepositoryExists(bareRepoPath);
                await this.#assertTreeExists(bareRepoPath, targetSha, options.signal);
                const currentTreeSha = await this.#captureWorkingTree(
                    bareRepoPath,
                    workspaceCwd,
                    options.signal,
                );
                return await this.#diffTrees(
                    bareRepoPath,
                    currentTreeSha,
                    targetSha,
                    options.signal,
                );
            },
            options.signal,
        );
    }

    /**
     * Selectively restore `cwd` to `targetTreeSha`, modifying only differing paths (preserving
     * mtimes of untouched files) and capturing an anchored `preRestoreTreeSha` for 1-step Redo.
     */
    async restore(
        workspaceId: string,
        cwd: string,
        targetTreeSha: string,
        options: WorkspaceCheckpointOperationOptions = {},
    ): Promise<WorkspaceSnapshotRestoreResult> {
        const bareRepoPath = this.repositoryPathFor(workspaceId);
        assertGitTreeSha(targetTreeSha, "targetTreeSha");
        const targetSha = targetTreeSha.toLowerCase();
        const workspaceCwd = await assertWorkspaceDirectory(cwd);
        return await this.#withWorkspaceLock(
            workspaceId,
            async () => {
                await assertBareRepositoryExists(bareRepoPath);
                await this.#assertTreeExists(bareRepoPath, targetSha, options.signal);
                const cwdReal = await realpath(workspaceCwd);

                const preRestoreTreeSha = await this.#captureWorkingTree(
                    bareRepoPath,
                    workspaceCwd,
                    options.signal,
                );
                await this.#anchorTree(bareRepoPath, preRestoreTreeSha, options.signal);

                if (preRestoreTreeSha === targetSha) {
                    return validateRestoreResult({
                        filesChanged: [],
                        insertions: 0,
                        deletions: 0,
                        skippedLinks: 0,
                        preRestoreTreeSha,
                    });
                }

                const entries = await this.#diffTreeEntries(
                    bareRepoPath,
                    preRestoreTreeSha,
                    targetSha,
                    options.signal,
                );

                const toDelete: IndexedDiffItem[] = [];
                const toCheckout: IndexedDiffItem[] = [];
                let skippedLinks = 0;

                for (const [index, entry] of entries.entries()) {
                    if (isProtectedGitPath(entry.path)) continue;
                    if (!isSafeRelativeGitPath(entry.path)) {
                        skippedLinks += 1;
                        continue;
                    }
                    if (isGitlinkEntry(entry)) {
                        skippedLinks += 1;
                        continue;
                    }
                    if (entry.status === "D") {
                        toDelete.push({ index, entry });
                    } else if (
                        entry.status === "A" ||
                        entry.status === "M" ||
                        entry.status === "T"
                    ) {
                        toCheckout.push({ index, entry });
                    } else {
                        throw new Error(
                            `Unsupported Git diff status "${entry.status}" for path "${entry.path}".`,
                        );
                    }
                }

                // Pre-flight Step 1: validate all deletions without mutating the workspace.
                const plannedDeletes: PlannedDeleteItem[] = [];
                const plannedDeletePaths = new Set<string>();
                for (const item of toDelete) {
                    const check = await inspectPathForMutation(
                        workspaceCwd,
                        cwdReal,
                        item.entry.path,
                    );
                    if (!check.safe) {
                        if (check.reason === "non_directory_ancestor") {
                            throw new Error(
                                `Cannot restore "${item.entry.path}" because an ancestor path is not a directory.`,
                            );
                        }
                        skippedLinks += 1;
                        continue;
                    }
                    const targetState = await inspectDeleteTarget(check.fullPath);
                    if (targetState === "directory") {
                        skippedLinks += 1;
                        continue;
                    }
                    if (targetState === "removable") {
                        plannedDeletePaths.add(check.fullPath);
                    }
                    plannedDeletes.push({
                        ...item,
                        fullPath: check.fullPath,
                        exists: targetState === "removable",
                    });
                }

                // Pre-flight Step 2: validate all checkouts (ancestors and blocking non-empty
                // directories) BEFORE mutating any file on disk.
                const plannedCheckouts: PlannedCheckoutItem[] = [];
                for (const item of toCheckout) {
                    const check = await inspectPathForMutation(
                        workspaceCwd,
                        cwdReal,
                        item.entry.path,
                        plannedDeletePaths,
                    );
                    if (!check.safe) {
                        if (check.reason === "non_directory_ancestor") {
                            throw new Error(
                                `Cannot restore "${item.entry.path}" because an ancestor path is not a directory.`,
                            );
                        }
                        skippedLinks += 1;
                        continue;
                    }
                    if (!check.ancestorWillNotExist) {
                        await assertCheckoutTargetUnblocked(
                            item.entry.path,
                            check.fullPath,
                            plannedDeletePaths,
                        );
                    }
                    plannedCheckouts.push({
                        ...item,
                        fullPath: check.fullPath,
                    });
                }

                const appliedIndices = new Set<number>();

                // Execute Step 1: delete paths removed between current state and target state
                // first so file <-> directory and tracked-symlink <-> directory transitions clear.
                for (const item of plannedDeletes) {
                    if (item.exists) {
                        await removeWorkspaceEntrySafely(workspaceCwd, cwdReal, item.fullPath);
                    }
                    appliedIndices.add(item.index);
                }

                // Execute Step 2: prepare targets and selectively check out only differing paths.
                for (const item of plannedCheckouts) {
                    await prepareCheckoutTarget(item.entry.path, item.fullPath);
                }

                if (plannedCheckouts.length > 0) {
                    await this.#checkoutPaths(
                        bareRepoPath,
                        workspaceCwd,
                        targetSha,
                        plannedCheckouts.map((item) => item.entry.path),
                        options.signal,
                    );
                    for (const item of plannedCheckouts) {
                        appliedIndices.add(item.index);
                    }
                }

                const appliedEntries = entries.filter((_entry, index) => appliedIndices.has(index));
                const summary = summarizeAppliedEntries(appliedEntries, skippedLinks);
                return validateRestoreResult({
                    ...summary,
                    preRestoreTreeSha,
                });
            },
            options.signal,
        );
    }

    /**
     * Remove checkpoint anchor refs whose trees are not in `keepTreeShas` and garbage-collect
     * unreferenced objects in the workspace's isolated bare repository.
     */
    async prune(
        workspaceId: string,
        keepTreeShas: ReadonlySet<string>,
        options: WorkspaceCheckpointOperationOptions = {},
    ): Promise<{ readonly removedRefs: number }> {
        const bareRepoPath = this.repositoryPathFor(workspaceId);
        const keepNormalized = new Set<string>();
        for (const sha of keepTreeShas) {
            assertGitTreeSha(sha, "keepTreeSha");
            keepNormalized.add(sha.toLowerCase());
        }
        return await this.#withWorkspaceLock(
            workspaceId,
            async () => {
                if (!(await bareRepositoryExists(bareRepoPath))) {
                    return { removedRefs: 0 };
                }
                const output = await this.#runGit(
                    ["for-each-ref", "--format=%(refname)\t%(tree)", CHECKPOINT_REF_ROOT],
                    { bareRepoPath, signal: options.signal },
                );
                let removedRefs = 0;
                for (const line of output.split("\n")) {
                    if (line.length === 0) continue;
                    const tab = line.indexOf("\t");
                    if (tab === -1) continue;
                    const refName = line.slice(0, tab);
                    const treeSha = line
                        .slice(tab + 1)
                        .trim()
                        .toLowerCase();
                    if (!refName.startsWith(CHECKPOINT_REF_PREFIX)) continue;
                    if (keepNormalized.has(treeSha)) continue;
                    await this.#runGit(["update-ref", "-d", refName], {
                        bareRepoPath,
                        signal: options.signal,
                    });
                    removedRefs += 1;
                }
                await this.#runGit(["gc", "--prune=now", "--quiet"], {
                    bareRepoPath,
                    signal: options.signal,
                });
                return { removedRefs };
            },
            options.signal,
        );
    }

    /** Remove the isolated bare snapshot repository for a workspace cleanly. */
    async deleteWorkspace(
        workspaceId: string,
        options: WorkspaceCheckpointOperationOptions = {},
    ): Promise<void> {
        const bareRepoPath = this.repositoryPathFor(workspaceId);
        await this.#withWorkspaceLock(
            workspaceId,
            async () => {
                this.#initializedRepos.delete(bareRepoPath);
                await rm(bareRepoPath, { recursive: true, force: true });
            },
            options.signal,
        );
    }

    async #withWorkspaceLock<T>(
        workspaceId: string,
        work: () => Promise<T>,
        signal?: AbortSignal,
    ): Promise<T> {
        const previous = this.#locks.get(workspaceId) ?? Promise.resolve();
        let release!: () => void;
        const current = new Promise<void>((resolveLock) => {
            release = resolveLock;
        });
        const tail = previous.then(() => current);
        this.#locks.set(workspaceId, tail);
        void tail.finally(() => {
            if (this.#locks.get(workspaceId) === tail) {
                this.#locks.delete(workspaceId);
            }
        });

        try {
            if (signal?.aborted) {
                throw toAbortError(signal);
            }
            await waitForPromiseOrAbort(previous, signal);
            if (signal?.aborted) {
                throw toAbortError(signal);
            }
            return await work();
        } finally {
            release();
        }
    }

    async #ensureBareRepository(bareRepoPath: string, signal?: AbortSignal): Promise<void> {
        const exists = await bareRepositoryExists(bareRepoPath);
        if (exists && this.#initializedRepos.has(bareRepoPath)) {
            return;
        }
        await mkdir(this.#snapshotsDir, { recursive: true, mode: 0o700 });
        if (!exists) {
            await this.#runGitUnscoped(
                ["init", "--bare", "--quiet", "--template=", "--object-format=sha1", bareRepoPath],
                signal,
            );
        }
        for (const [key, value] of BARE_REPO_CONFIG) {
            await this.#runGit(["config", key, value], { bareRepoPath, signal });
        }
        const infoDir = join(bareRepoPath, "info");
        await mkdir(infoDir, { recursive: true });
        await writeFile(join(infoDir, "exclude"), EXCLUDE_PATTERNS, "utf8");
        await writeFile(join(infoDir, "attributes"), ISOLATED_ATTRIBUTES, "utf8");
        this.#initializedRepos.add(bareRepoPath);
    }

    async #captureWorkingTree(
        bareRepoPath: string,
        workspaceCwd: string,
        signal?: AbortSignal,
    ): Promise<string> {
        const tempIndexPath = join(bareRepoPath, `tmp-index-${randomUUID()}`);
        try {
            const unbornNestedRepos = await this.#findUnbornNestedRepositories(
                bareRepoPath,
                workspaceCwd,
                tempIndexPath,
                signal,
            );
            const addArgs =
                unbornNestedRepos.length === 0
                    ? ["add", "-A"]
                    : [
                          "add",
                          "-A",
                          "--",
                          ".",
                          ...unbornNestedRepos.map((dir) => `:(top,exclude,literal)${dir}`),
                      ];
            await this.#runGit(addArgs, {
                bareRepoPath,
                cwd: workspaceCwd,
                workTree: workspaceCwd,
                indexFile: tempIndexPath,
                signal,
            });
            const treeSha = (
                await this.#runGit(["write-tree"], {
                    bareRepoPath,
                    cwd: workspaceCwd,
                    workTree: workspaceCwd,
                    indexFile: tempIndexPath,
                    signal,
                })
            )
                .trim()
                .toLowerCase();
            assertGitTreeSha(treeSha, "captured tree SHA");
            return treeSha;
        } finally {
            await cleanupTempIndex(tempIndexPath);
        }
    }

    /**
     * Detect embedded nested Git repositories whose `HEAD` is unborn (0 commits). Git's `add -A`
     * exits 128 on an unborn embedded repository, whereas committed embedded repositories stage
     * cleanly as `160000` gitlinks.
     */
    async #findUnbornNestedRepositories(
        bareRepoPath: string,
        workspaceCwd: string,
        tempIndexPath: string,
        signal?: AbortSignal,
    ): Promise<readonly string[]> {
        const output = await this.#runGit(["ls-files", "--others", "--exclude-standard", "-z"], {
            bareRepoPath,
            cwd: workspaceCwd,
            workTree: workspaceCwd,
            indexFile: tempIndexPath,
            signal,
        });
        if (output.length === 0) return [];
        const unborn: string[] = [];
        for (const entry of output.split("\0")) {
            if (!entry.endsWith("/")) continue;
            const relDir = entry.slice(0, -1);
            if (!isSafeRelativeGitPath(relDir)) continue;
            const absDir = join(workspaceCwd, ...relDir.split("/"));
            if (!(await this.#hasResolvedHead(absDir, signal))) {
                unborn.push(relDir);
            }
        }
        return unborn;
    }

    async #hasResolvedHead(repoDir: string, signal?: AbortSignal): Promise<boolean> {
        try {
            await this.#runGitUnscoped(
                ["-C", repoDir, "rev-parse", "--verify", "--quiet", "HEAD"],
                signal,
            );
            return true;
        } catch (error) {
            if (signal?.aborted || isAbortError(error)) throw error;
            return false;
        }
    }

    async #anchorTree(bareRepoPath: string, treeSha: string, signal?: AbortSignal): Promise<void> {
        const refName = `${CHECKPOINT_REF_PREFIX}${treeSha}`;
        if (await this.#refExists(bareRepoPath, refName, signal)) {
            return;
        }
        const commitSha = (
            await this.#runGit(["commit-tree", treeSha, "-m", "Happy workspace checkpoint"], {
                bareRepoPath,
                signal,
                commitIdentity: true,
            })
        ).trim();
        await this.#runGit(["update-ref", refName, commitSha], { bareRepoPath, signal });
    }

    async #refExists(
        bareRepoPath: string,
        refName: string,
        signal?: AbortSignal,
    ): Promise<boolean> {
        try {
            await this.#runGit(["show-ref", "--verify", "--quiet", refName], {
                bareRepoPath,
                signal,
            });
            return true;
        } catch (error) {
            if (signal?.aborted || isAbortError(error)) throw error;
            return false;
        }
    }

    async #assertTreeExists(
        bareRepoPath: string,
        treeSha: string,
        signal?: AbortSignal,
    ): Promise<void> {
        const objectType = (
            await this.#runGit(["cat-file", "-t", treeSha], {
                bareRepoPath,
                signal,
            })
        ).trim();
        if (objectType !== "tree") {
            throw new Error(`Snapshot object ${treeSha} is not a Git tree (got "${objectType}").`);
        }
    }

    async #diffTrees(
        bareRepoPath: string,
        fromSha: string,
        toSha: string,
        signal?: AbortSignal,
    ): Promise<HarnessTurnDiffSummary> {
        if (fromSha === toSha) {
            await this.#assertTreeExists(bareRepoPath, fromSha, signal);
            return validateDiffSummary({
                filesChanged: [],
                insertions: 0,
                deletions: 0,
                skippedLinks: 0,
            });
        }
        const entries = await this.#diffTreeEntries(bareRepoPath, fromSha, toSha, signal);
        const applied: ParsedDiffEntry[] = [];
        let skippedLinks = 0;
        for (const entry of entries) {
            if (isProtectedGitPath(entry.path)) continue;
            if (!isSafeRelativeGitPath(entry.path) || isGitlinkEntry(entry)) {
                skippedLinks += 1;
                continue;
            }
            applied.push(entry);
        }
        return validateDiffSummary(summarizeAppliedEntries(applied, skippedLinks));
    }

    async #diffTreeEntries(
        bareRepoPath: string,
        fromSha: string,
        toSha: string,
        signal?: AbortSignal,
    ): Promise<readonly ParsedDiffEntry[]> {
        const output = await this.#runGit(
            ["diff-tree", "-r", "--raw", "--numstat", "-z", "--no-renames", fromSha, toSha],
            { bareRepoPath, signal },
        );
        return parseDiffTreeRawNumstat(output);
    }

    async #checkoutPaths(
        bareRepoPath: string,
        workspaceCwd: string,
        targetSha: string,
        paths: readonly string[],
        signal?: AbortSignal,
    ): Promise<void> {
        const tempIndexPath = join(bareRepoPath, `tmp-index-${randomUUID()}`);
        try {
            await this.#runGit(["read-tree", targetSha], {
                bareRepoPath,
                cwd: workspaceCwd,
                workTree: workspaceCwd,
                indexFile: tempIndexPath,
                signal,
            });
            const stdinPayload = Buffer.from(`${paths.join("\0")}\0`, "utf8");
            await this.#runGitWithStdin(["checkout-index", "-f", "--stdin", "-z"], stdinPayload, {
                bareRepoPath,
                cwd: workspaceCwd,
                workTree: workspaceCwd,
                indexFile: tempIndexPath,
                signal,
            });
        } finally {
            await cleanupTempIndex(tempIndexPath);
        }
    }

    async #runGitUnscoped(args: readonly string[], signal?: AbortSignal): Promise<string> {
        return await this.#spawnGit(args, {
            env: buildBaseGitEnv(),
            signal,
        });
    }

    async #runGit(args: readonly string[], options: GitRunOptions): Promise<string> {
        return await this.#spawnGit(args, {
            ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
            env: buildGitEnv(options),
            signal: options.signal,
        });
    }

    async #runGitWithStdin(
        args: readonly string[],
        stdinPayload: Buffer,
        options: GitRunOptions,
    ): Promise<string> {
        return await this.#spawnGit(args, {
            ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
            env: buildGitEnv(options),
            stdinPayload,
            signal: options.signal,
        });
    }

    /**
     * Spawn a Git subprocess via `spawnHidden` with isolated config (`-c safe.directory=*`).
     * On abort, timeout, or output overflow, terminates the child (`SIGTERM` → `SIGKILL` fallback)
     * and waits for the child process to exit before rejecting so callers never release locks or
     * remove temporary index files while `git` is still running.
     */
    async #spawnGit(args: readonly string[], options: SpawnGitOptions): Promise<string> {
        if (options.signal?.aborted) {
            throw toAbortError(options.signal);
        }
        return await new Promise<string>((resolvePromise, rejectPromise) => {
            const child = spawnHidden(this.#gitExecutable, ["-c", "safe.directory=*", ...args], {
                ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
                env: options.env,
                stdio: [options.stdinPayload === undefined ? "ignore" : "pipe", "pipe", "pipe"],
            });

            const stdoutChunks: Buffer[] = [];
            const stderrChunks: Buffer[] = [];
            let stdoutBytes = 0;
            let stderrBytes = 0;
            let settled = false;
            let exited = false;
            let terminating = false;
            let pendingError: Error | undefined;
            let killEscalationTimer: ReturnType<typeof setTimeout> | undefined;
            let killExitFallbackTimer: ReturnType<typeof setTimeout> | undefined;

            const finish = (
                outcome: { ok: true; stdout: string } | { ok: false; error: Error },
            ) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeoutTimer);
                if (killEscalationTimer !== undefined) clearTimeout(killEscalationTimer);
                if (killExitFallbackTimer !== undefined) clearTimeout(killExitFallbackTimer);
                options.signal?.removeEventListener("abort", onAbort);
                if (outcome.ok) {
                    resolvePromise(outcome.stdout);
                } else {
                    rejectPromise(outcome.error);
                }
            };

            const terminateAndFail = (error: Error) => {
                pendingError ??= error;
                try {
                    child.stdin?.destroy();
                } catch {
                    // Stream already destroyed.
                }
                if (exited) {
                    finish({ ok: false, error: pendingError });
                    return;
                }
                if (terminating) return;
                terminating = true;
                try {
                    child.kill("SIGTERM");
                } catch {
                    // Process already exited.
                }
                killEscalationTimer = setTimeout(() => {
                    if (exited) return;
                    try {
                        child.kill("SIGKILL");
                    } catch {
                        // Process already exited.
                    }
                }, KILL_ESCALATION_MS);
                killExitFallbackTimer = setTimeout(() => {
                    if (settled) return;
                    try {
                        child.stdout?.destroy();
                        child.stderr?.destroy();
                    } catch {
                        // Ignore stream destroy errors.
                    }
                    finish({ ok: false, error: pendingError ?? error });
                }, KILL_EXIT_FALLBACK_MS);
            };

            const onAbort = () => {
                terminateAndFail(toAbortError(options.signal!));
            };

            options.signal?.addEventListener("abort", onAbort, { once: true });

            const timeoutTimer = setTimeout(() => {
                terminateAndFail(
                    new Error(
                        `Git command "${args[0] ?? "git"}" timed out after ${this.#timeoutMs}ms.`,
                    ),
                );
            }, this.#timeoutMs);

            child.stdout?.on("data", (chunk: Buffer) => {
                if (terminating) return;
                stdoutBytes += chunk.length;
                if (stdoutBytes > this.#maxOutputBytes) {
                    terminateAndFail(new Error("Git command stdout exceeded maxOutputBytes."));
                    return;
                }
                stdoutChunks.push(chunk);
            });

            child.stderr?.on("data", (chunk: Buffer) => {
                if (terminating) return;
                stderrBytes += chunk.length;
                if (stderrBytes > this.#maxOutputBytes) {
                    terminateAndFail(new Error("Git command stderr exceeded maxOutputBytes."));
                    return;
                }
                stderrChunks.push(chunk);
            });

            if (child.stdin !== null) {
                child.stdin.on("error", (error: NodeJS.ErrnoException) => {
                    if (
                        error.code === "EPIPE" ||
                        error.code === "ECONNRESET" ||
                        error.code === "ERR_STREAM_DESTROYED"
                    ) {
                        return;
                    }
                    terminateAndFail(error);
                });
                if (options.stdinPayload !== undefined) {
                    child.stdin.end(options.stdinPayload);
                }
            }

            child.on("error", (error: Error) => {
                exited = true;
                finish({ ok: false, error: pendingError ?? error });
            });

            child.on("exit", () => {
                exited = true;
                if (pendingError !== undefined) {
                    try {
                        child.stdout?.destroy();
                        child.stderr?.destroy();
                    } catch {
                        // Ignore stream destroy errors.
                    }
                    finish({ ok: false, error: pendingError });
                }
            });

            child.on("close", (code: number | null, signalName: NodeJS.Signals | null) => {
                exited = true;
                if (pendingError !== undefined) {
                    finish({ ok: false, error: pendingError });
                    return;
                }
                if (code === 0) {
                    finish({ ok: true, stdout: Buffer.concat(stdoutChunks).toString("utf8") });
                    return;
                }
                const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
                const detail =
                    stderr.length > 0
                        ? stderr
                        : `exited with code ${code ?? "null"} (signal ${signalName ?? "none"})`;
                finish({
                    ok: false,
                    error: new Error(`Git ${args[0] ?? "command"} failed: ${detail}`),
                });
            });
        });
    }
}

function buildBaseGitEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (value === undefined) continue;
        if (/^GIT_/iu.test(key) || /^(?:LC_ALL|LC_MESSAGES|LANGUAGE)$/iu.test(key)) {
            continue;
        }
        env[key] = value;
    }
    env["GIT_TERMINAL_PROMPT"] = "0";
    env["GIT_OPTIONAL_LOCKS"] = "0";
    env["GIT_CONFIG_NOSYSTEM"] = "1";
    env["GIT_CONFIG_GLOBAL"] = devNull;
    env["GIT_ATTR_NOSYSTEM"] = "1";
    env["LC_MESSAGES"] = "C";
    return env;
}

function buildGitEnv(options: GitRunOptions): NodeJS.ProcessEnv {
    const env = buildBaseGitEnv();
    env["GIT_DIR"] = options.bareRepoPath;
    if (options.workTree !== undefined) {
        env["GIT_WORK_TREE"] = options.workTree;
    }
    if (options.indexFile !== undefined) {
        env["GIT_INDEX_FILE"] = options.indexFile;
    }
    if (options.commitIdentity === true) {
        env["GIT_AUTHOR_NAME"] = "Happy Checkpoint";
        env["GIT_AUTHOR_EMAIL"] = "checkpoint@happy.local";
        env["GIT_COMMITTER_NAME"] = "Happy Checkpoint";
        env["GIT_COMMITTER_EMAIL"] = "checkpoint@happy.local";
    }
    return env;
}

async function cleanupTempIndex(tempIndexPath: string): Promise<void> {
    await rm(tempIndexPath, { force: true }).catch(() => undefined);
    await rm(`${tempIndexPath}.lock`, { force: true }).catch(() => undefined);
}

async function bareRepositoryExists(bareRepoPath: string): Promise<boolean> {
    try {
        await access(join(bareRepoPath, "HEAD"));
        return true;
    } catch {
        return false;
    }
}

async function assertBareRepositoryExists(bareRepoPath: string): Promise<void> {
    if (!(await bareRepositoryExists(bareRepoPath))) {
        throw new Error("No workspace snapshot repository exists for this workspace.");
    }
}

async function assertWorkspaceDirectory(cwd: string): Promise<string> {
    if (typeof cwd !== "string" || cwd.trim().length === 0) {
        throw new Error("Workspace directory path must be a non-empty string.");
    }
    const resolved = resolve(cwd);
    const info = await stat(resolved);
    if (!info.isDirectory()) {
        throw new Error(`Workspace path is not a directory: ${resolved}`);
    }
    return resolved;
}

export function parseDiffTreeRawNumstat(output: string): readonly ParsedDiffEntry[] {
    if (output.length === 0) return [];
    const tokens = output.split("\0");
    const rawEntries: {
        readonly oldMode: string;
        readonly newMode: string;
        readonly status: ParsedDiffEntry["status"];
        readonly path: string;
    }[] = [];

    let index = 0;
    while (index < tokens.length) {
        const token = tokens[index];
        if (token === undefined || token.length === 0) {
            index += 1;
            continue;
        }
        const match = RAW_RECORD_PATTERN.exec(token);
        if (match === null) break;
        const oldMode = match[1];
        const newMode = match[2];
        const status = match[5] as ParsedDiffEntry["status"] | undefined;
        const filePath = tokens[index + 1];
        if (
            oldMode === undefined ||
            newMode === undefined ||
            status === undefined ||
            filePath === undefined ||
            filePath.length === 0
        ) {
            throw new Error("Malformed raw diff-tree output.");
        }
        rawEntries.push({ oldMode, newMode, status, path: filePath });
        index += 2;
    }

    const numstatEntries: {
        readonly insertions: number;
        readonly deletions: number;
        readonly path: string;
    }[] = [];
    while (index < tokens.length) {
        const token = tokens[index];
        if (token === undefined || token.length === 0) {
            index += 1;
            continue;
        }
        const firstTab = token.indexOf("\t");
        const secondTab = firstTab === -1 ? -1 : token.indexOf("\t", firstTab + 1);
        if (firstTab === -1 || secondTab === -1) {
            throw new Error("Malformed numstat diff-tree output.");
        }
        const insText = token.slice(0, firstTab);
        const delText = token.slice(firstTab + 1, secondTab);
        const filePath = token.slice(secondTab + 1);
        const binary = insText === "-" || delText === "-";
        numstatEntries.push({
            insertions: binary ? 0 : parseNonNegativeInt(insText),
            deletions: binary ? 0 : parseNonNegativeInt(delText),
            path: filePath,
        });
        index += 1;
    }

    if (rawEntries.length !== numstatEntries.length) {
        throw new Error(
            `Git diff-tree raw (${rawEntries.length}) and numstat (${numstatEntries.length}) entry counts diverged.`,
        );
    }

    return rawEntries.map((raw, position) => {
        const stats = numstatEntries[position];
        if (stats === undefined || stats.path !== raw.path) {
            throw new Error("Git diff-tree raw and numstat paths diverged.");
        }
        return {
            oldMode: raw.oldMode,
            newMode: raw.newMode,
            status: raw.status,
            path: raw.path,
            insertions: stats.insertions,
            deletions: stats.deletions,
        };
    });
}

function parseNonNegativeInt(value: string): number {
    const parsed = Number.parseInt(value, 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

function isGitlinkEntry(entry: ParsedDiffEntry): boolean {
    return entry.oldMode === GITLINK_MODE || entry.newMode === GITLINK_MODE;
}

function isProtectedGitPath(gitPath: string): boolean {
    return gitPath.split("/").some((segment) => segment.toLowerCase() === ".git");
}

function isSafeRelativeGitPath(gitPath: string): boolean {
    if (gitPath.length === 0 || gitPath.includes("\0") || gitPath.includes("\\")) {
        return false;
    }
    if (gitPath.startsWith("/") || gitPath.endsWith("/")) {
        return false;
    }
    const segments = gitPath.split("/");
    for (const segment of segments) {
        if (
            segment.length === 0 ||
            segment === "." ||
            segment === ".." ||
            segment.toLowerCase() === ".git"
        ) {
            return false;
        }
    }
    return true;
}

function isRelativeEscape(rel: string): boolean {
    return rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("../") || isAbsolute(rel);
}

function isPathInsideRoot(root: string, candidate: string): boolean {
    const rel = relative(root, candidate);
    return rel === "" || !isRelativeEscape(rel);
}

function isStrictlyInsideRoot(root: string, candidate: string): boolean {
    const rel = relative(root, candidate);
    return rel.length > 0 && !isRelativeEscape(rel);
}

async function inspectPathForMutation(
    workspaceCwd: string,
    cwdReal: string,
    gitPath: string,
    plannedDeletePaths?: ReadonlySet<string>,
): Promise<
    | {
          readonly safe: true;
          readonly fullPath: string;
          readonly ancestorWillNotExist: boolean;
      }
    | { readonly safe: false; readonly reason: "symlink_or_escape" | "non_directory_ancestor" }
> {
    const segments = gitPath.split("/");
    let current = workspaceCwd;
    let ancestorWillNotExist = false;
    // Every existing ancestor directory component (unless already scheduled for deletion in
    // Step 1) must be a real directory inside `cwdReal`, never a symlink or blocking file.
    for (let i = 0; i < segments.length - 1; i += 1) {
        const segment = segments[i];
        if (segment === undefined) return { safe: false, reason: "symlink_or_escape" };
        current = join(current, segment);
        if (!isStrictlyInsideRoot(workspaceCwd, current)) {
            return { safe: false, reason: "symlink_or_escape" };
        }
        if (plannedDeletePaths?.has(current)) {
            ancestorWillNotExist = true;
            break;
        }
        try {
            const info = await lstat(current);
            if (info.isSymbolicLink()) {
                return { safe: false, reason: "symlink_or_escape" };
            }
            if (!info.isDirectory()) {
                return { safe: false, reason: "non_directory_ancestor" };
            }
            const realAncestor = await realpath(current);
            if (!isPathInsideRoot(cwdReal, realAncestor)) {
                return { safe: false, reason: "symlink_or_escape" };
            }
        } catch (error) {
            if (isErrnoCode(error, "ENOENT")) {
                ancestorWillNotExist = true;
                break;
            }
            throw error;
        }
    }

    const fullPath = join(workspaceCwd, ...segments);
    if (!isStrictlyInsideRoot(workspaceCwd, fullPath)) {
        return { safe: false, reason: "symlink_or_escape" };
    }
    if (fullPath === workspaceCwd || fullPath === `${workspaceCwd}${sep}`) {
        return { safe: false, reason: "symlink_or_escape" };
    }
    return { safe: true, fullPath, ancestorWillNotExist };
}

async function inspectDeleteTarget(
    fullPath: string,
): Promise<"missing" | "directory" | "removable"> {
    try {
        const info = await lstat(fullPath);
        if (info.isDirectory()) {
            return "directory";
        }
        return "removable";
    } catch (error) {
        if (isErrnoCode(error, "ENOENT")) {
            return "missing";
        }
        throw error;
    }
}

async function assertCheckoutTargetUnblocked(
    gitPath: string,
    fullPath: string,
    plannedDeletePaths: ReadonlySet<string>,
): Promise<void> {
    let info;
    try {
        info = await lstat(fullPath);
    } catch (error) {
        if (isErrnoCode(error, "ENOENT")) return;
        throw error;
    }
    if (!info.isDirectory()) return;
    const willBeEmpty = await willDirectoryBeEmptyAfterDeletes(fullPath, plannedDeletePaths);
    if (!willBeEmpty) {
        throw new Error(
            `Cannot restore "${gitPath}" because a non-empty directory exists at that path.`,
        );
    }
}

async function willDirectoryBeEmptyAfterDeletes(
    dirPath: string,
    plannedDeletePaths: ReadonlySet<string>,
): Promise<boolean> {
    let entries;
    try {
        entries = await readdir(dirPath, { withFileTypes: true });
    } catch (error) {
        if (isErrnoCode(error, "ENOENT")) return true;
        throw error;
    }
    for (const child of entries) {
        const childPath = join(dirPath, child.name);
        if (child.isSymbolicLink()) {
            if (!plannedDeletePaths.has(childPath)) return false;
            continue;
        }
        if (child.isDirectory()) {
            if (child.name.toLowerCase() === ".git") return false;
            const subEmpty = await willDirectoryBeEmptyAfterDeletes(childPath, plannedDeletePaths);
            if (!subEmpty) return false;
            continue;
        }
        if (!plannedDeletePaths.has(childPath)) return false;
    }
    return true;
}

async function removeWorkspaceEntrySafely(
    workspaceCwd: string,
    cwdReal: string,
    fullPath: string,
): Promise<void> {
    try {
        const info = await lstat(fullPath);
        if (info.isDirectory()) {
            return;
        }
        await unlink(fullPath);
    } catch (error) {
        if (!isErrnoCode(error, "ENOENT")) {
            throw error;
        }
    }
    await pruneEmptyParents(workspaceCwd, cwdReal, dirname(fullPath));
}

async function prepareCheckoutTarget(gitPath: string, fullPath: string): Promise<void> {
    try {
        const info = await lstat(fullPath);
        if (info.isSymbolicLink()) {
            // Unlink existing symlink first so checkout-index never follows or writes through it.
            await unlink(fullPath);
        } else if (info.isDirectory()) {
            // Only an empty directory (or tree of empty subdirectories) may be cleared via rmdir;
            // never let checkout-index forcibly remove a non-empty directory holding user files.
            const cleared = await removeEmptyDirectoryTree(fullPath);
            if (!cleared) {
                throw new Error(
                    `Cannot restore "${gitPath}" because a non-empty directory exists at that path.`,
                );
            }
        }
    } catch (error) {
        if (!isErrnoCode(error, "ENOENT")) {
            throw error;
        }
    }
}

async function removeEmptyDirectoryTree(dirPath: string): Promise<boolean> {
    let entries;
    try {
        entries = await readdir(dirPath, { withFileTypes: true });
    } catch (error) {
        if (isErrnoCode(error, "ENOENT")) return true;
        throw error;
    }
    for (const child of entries) {
        if (child.isSymbolicLink() || !child.isDirectory() || child.name.toLowerCase() === ".git") {
            return false;
        }
        const cleared = await removeEmptyDirectoryTree(join(dirPath, child.name));
        if (!cleared) return false;
    }
    try {
        await rmdir(dirPath);
        return true;
    } catch (error) {
        if (isErrnoCode(error, "ENOENT")) return true;
        if (isErrnoCode(error, "ENOTEMPTY") || isErrnoCode(error, "EEXIST")) return false;
        throw error;
    }
}

async function pruneEmptyParents(
    workspaceCwd: string,
    cwdReal: string,
    startDir: string,
): Promise<void> {
    let current = startDir;
    while (isStrictlyInsideRoot(workspaceCwd, current)) {
        const rel = relative(workspaceCwd, current);
        if (rel.split(/[\\/]/u).some((segment) => segment.toLowerCase() === ".git")) {
            break;
        }
        try {
            const info = await lstat(current);
            if (info.isSymbolicLink() || !info.isDirectory()) {
                break;
            }
            const realDir = await realpath(current);
            if (!isStrictlyInsideRoot(cwdReal, realDir)) {
                break;
            }
            await rmdir(current);
        } catch {
            break;
        }
        current = dirname(current);
    }
}

function summarizeAppliedEntries(
    entries: readonly ParsedDiffEntry[],
    skippedLinks: number,
): HarnessTurnDiffSummary {
    const filesChanged: string[] = [];
    let insertions = 0;
    let deletions = 0;
    for (const entry of entries) {
        if (filesChanged.length < MAX_HARNESS_DIFF_FILES) {
            filesChanged.push(entry.path);
        }
        insertions = Math.min(MAX_HARNESS_COUNT, insertions + entry.insertions);
        deletions = Math.min(MAX_HARNESS_COUNT, deletions + entry.deletions);
    }
    return {
        filesChanged,
        insertions,
        deletions,
        skippedLinks: Math.min(MAX_HARNESS_COUNT, skippedLinks),
    };
}

function validateDiffSummary(summary: HarnessTurnDiffSummary): HarnessTurnDiffSummary {
    if (!Value.Check(harnessTurnDiffSummarySchema, summary)) {
        throw new Error("Computed workspace diff summary failed schema validation.");
    }
    return summary;
}

function validateRestoreResult(
    result: WorkspaceSnapshotRestoreResult,
): WorkspaceSnapshotRestoreResult {
    if (!Value.Check(workspaceSnapshotRestoreResultSchema, result)) {
        throw new Error("Workspace snapshot restore result failed schema validation.");
    }
    return result;
}

function isErrnoCode(error: unknown, code: string): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as NodeJS.ErrnoException).code === code
    );
}

function isAbortError(error: unknown): boolean {
    return (
        error instanceof Error &&
        (error.name === "AbortError" || (error as NodeJS.ErrnoException).code === "ABORT_ERR")
    );
}

function toAbortError(signal: AbortSignal): Error {
    const reason: unknown = signal.reason;
    if (reason instanceof Error) return reason;
    const error = new Error(
        typeof reason === "string" && reason.length > 0 ? reason : "Operation aborted.",
    );
    error.name = "AbortError";
    return error;
}

async function waitForPromiseOrAbort(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
    if (signal === undefined) {
        await promise;
        return;
    }
    if (signal.aborted) {
        throw toAbortError(signal);
    }
    await new Promise<void>((resolveWait, rejectWait) => {
        const onAbort = () => {
            rejectWait(toAbortError(signal));
        };
        signal.addEventListener("abort", onAbort, { once: true });
        void promise.then(
            () => {
                signal.removeEventListener("abort", onAbort);
                resolveWait();
            },
            () => {
                signal.removeEventListener("abort", onAbort);
                resolveWait();
            },
        );
    });
}
