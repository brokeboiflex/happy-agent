import { createHash } from "node:crypto";
import {
    chmod,
    lstat,
    mkdir,
    mkdtemp,
    readdir,
    readFile,
    readlink,
    rm,
    stat,
    symlink,
    utimes,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import {
    parseDiffTreeRawNumstat,
    WorkspaceCheckpointStore,
} from "../../sources/harnesses/impl/WorkspaceCheckpointStore.js";
import { execFileHidden } from "../../sources/utils/hiddenChildProcess.js";

const execFile = promisify(execFileHidden);

async function runUserGit(cwd: string, args: readonly string[]): Promise<string> {
    const result = await execFile("git", [...args], {
        cwd,
        encoding: "utf8",
        env: {
            ...process.env,
            GIT_TERMINAL_PROMPT: "0",
            GIT_AUTHOR_NAME: "Test User",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test User",
            GIT_COMMITTER_EMAIL: "test@example.com",
        },
    });
    return result.stdout;
}

async function sha256File(path: string): Promise<string> {
    const bytes = await readFile(path);
    return createHash("sha256").update(bytes).digest("hex");
}

describe("WorkspaceCheckpointStore", () => {
    const tempDirs: string[] = [];

    async function makeTempDir(prefix: string): Promise<string> {
        const dir = await mkdtemp(join(tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    }

    afterEach(async () => {
        for (const dir of tempDirs.splice(0)) {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it("captures and restores empty workspaces, spaces, unicode, binary files, executable bits, symlinks, and type transitions", async () => {
        const root = await makeTempDir("happy-ws-fidelity-");
        const snapshotsDir = join(root, "snapshots");
        const cwd = join(root, "workspace");
        await mkdir(cwd);

        const store = new WorkspaceCheckpointStore(snapshotsDir);

        // 1. Empty workspace capture
        const emptySnap = await store.capture("ws-fidelity", cwd);
        expect(emptySnap.treeSha).toMatch(/^[0-9a-f]{40}$/u);

        // 2. Populate rich workspace state
        const spacedFile = join(cwd, "dir with spaces", "hello world.txt");
        const unicodeFile = join(cwd, "café", "привет-🚀.txt");
        const binaryFile = join(cwd, "assets", "blob.bin");
        const scriptFile = join(cwd, "bin", "run.sh");
        const targetFile = join(cwd, "target.txt");
        const linkFile = join(cwd, "link.txt");
        const morphPath = join(cwd, "morph");

        await mkdir(join(cwd, "dir with spaces"), { recursive: true });
        await mkdir(join(cwd, "café"), { recursive: true });
        await mkdir(join(cwd, "assets"), { recursive: true });
        await mkdir(join(cwd, "bin"), { recursive: true });

        const binaryPayload = Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff, 0x0a, 0x0d, 0x00]);
        await writeFile(spacedFile, "line 1\nline 2\n", "utf8");
        await writeFile(unicodeFile, "привет мир\n", "utf8");
        await writeFile(binaryFile, binaryPayload);
        await writeFile(scriptFile, "#!/bin/sh\necho ok\n", "utf8");
        await chmod(scriptFile, 0o755);
        await writeFile(targetFile, "target content\n", "utf8");
        await symlink("target.txt", linkFile);
        await writeFile(morphPath, "initially a regular file\n", "utf8");

        const snap1 = await store.capture("ws-fidelity", cwd);
        expect(snap1.treeSha).not.toBe(emptySnap.treeSha);

        // 3. Mutate everything: edit, delete, add, flip executable bit, replace symlink with file,
        //    replace file with directory containing files.
        await writeFile(spacedFile, "line 1\nline 2 modified\nline 3\n", "utf8");
        await rm(unicodeFile);
        await writeFile(binaryFile, Buffer.from([0xaa, 0xbb, 0xcc]));
        await chmod(scriptFile, 0o644);
        await rm(linkFile);
        await writeFile(linkFile, "now a regular file\n", "utf8");
        await rm(morphPath);
        await mkdir(morphPath);
        await writeFile(join(morphPath, "nested.txt"), "inside directory\n", "utf8");
        await writeFile(join(cwd, "extra.txt"), "delete me on restore\n", "utf8");

        const restoreTo1 = await store.restore("ws-fidelity", cwd, snap1.treeSha);
        expect(restoreTo1.skippedLinks).toBe(0);
        expect(restoreTo1.filesChanged).toEqual(
            expect.arrayContaining([
                "assets/blob.bin",
                "bin/run.sh",
                "café/привет-🚀.txt",
                "dir with spaces/hello world.txt",
                "extra.txt",
                "link.txt",
                "morph",
                "morph/nested.txt",
            ]),
        );

        expect(await readFile(spacedFile, "utf8")).toBe("line 1\nline 2\n");
        expect(await readFile(unicodeFile, "utf8")).toBe("привет мир\n");
        expect(await readFile(binaryFile)).toEqual(binaryPayload);
        expect((await stat(scriptFile)).mode & 0o111).toBe(0o111);
        expect((await lstat(linkFile)).isSymbolicLink()).toBe(true);
        expect(await readlink(linkFile)).toBe("target.txt");
        expect((await lstat(morphPath)).isFile()).toBe(true);
        expect(await readFile(morphPath, "utf8")).toBe("initially a regular file\n");
        await expect(lstat(join(cwd, "extra.txt"))).rejects.toThrow();

        // 4. Restore all the way back to empty snapshot
        await store.restore("ws-fidelity", cwd, emptySnap.treeSha);
        expect(await readdir(cwd)).toEqual([]);
    });

    it("never touches the user's own .git repository (HEAD, staged index, branch, stashes) or git worktree .git file", async () => {
        const root = await makeTempDir("happy-ws-git-isolation-");
        const snapshotsDir = join(root, "snapshots");
        const repoDir = join(root, "user-repo");
        await mkdir(repoDir);

        // Set up real user git repository with commit, branch, stash, staged edit, unstaged edit, untracked file
        await runUserGit(repoDir, ["init", "--quiet"]);
        await runUserGit(repoDir, ["checkout", "-b", "feature/isolate", "--quiet"]);
        await writeFile(join(repoDir, "tracked.txt"), "v1\n", "utf8");
        await writeFile(join(repoDir, "staged.txt"), "base\n", "utf8");
        await runUserGit(repoDir, ["add", "tracked.txt", "staged.txt"]);
        await runUserGit(repoDir, ["commit", "-m", "initial", "--quiet"]);

        // Create a stash
        await writeFile(join(repoDir, "tracked.txt"), "stashed change\n", "utf8");
        await runUserGit(repoDir, ["stash", "push", "-m", "my important stash", "--quiet"]);

        // Create a staged change in user's .git/index
        await writeFile(join(repoDir, "staged.txt"), "staged in index\n", "utf8");
        await runUserGit(repoDir, ["add", "staged.txt"]);

        // Plus an unstaged change and an untracked file
        await writeFile(join(repoDir, "tracked.txt"), "working edit 1\n", "utf8");
        await writeFile(join(repoDir, "untracked.txt"), "hello untracked\n", "utf8");

        const headBefore = await readFile(join(repoDir, ".git", "HEAD"), "utf8");
        const indexHashBefore = await sha256File(join(repoDir, ".git", "index"));
        const branchBefore = (await runUserGit(repoDir, ["branch", "--show-current"])).trim();
        const commitBefore = (await runUserGit(repoDir, ["rev-parse", "HEAD"])).trim();
        const stashBefore = await runUserGit(repoDir, ["stash", "list"]);
        const stagedDiffBefore = await runUserGit(repoDir, ["diff", "--cached"]);

        const store = new WorkspaceCheckpointStore(snapshotsDir);
        const snap1 = await store.capture("ws-user-repo", repoDir);

        // Mutate working files
        await writeFile(join(repoDir, "tracked.txt"), "working edit 2\n", "utf8");
        await writeFile(join(repoDir, "new-by-agent.txt"), "agent file\n", "utf8");

        const snap2 = await store.capture("ws-user-repo", repoDir);
        expect(snap2.treeSha).not.toBe(snap1.treeSha);

        // Restore snap1
        await store.restore("ws-user-repo", repoDir, snap1.treeSha);

        // Verify working tree restored
        expect(await readFile(join(repoDir, "tracked.txt"), "utf8")).toBe("working edit 1\n");
        expect(await readFile(join(repoDir, "untracked.txt"), "utf8")).toBe("hello untracked\n");
        await expect(lstat(join(repoDir, "new-by-agent.txt"))).rejects.toThrow();

        // Verify user's .git directory is 100% untouched
        expect(await readFile(join(repoDir, ".git", "HEAD"), "utf8")).toBe(headBefore);
        expect(await sha256File(join(repoDir, ".git", "index"))).toBe(indexHashBefore);
        expect((await runUserGit(repoDir, ["branch", "--show-current"])).trim()).toBe(branchBefore);
        expect((await runUserGit(repoDir, ["rev-parse", "HEAD"])).trim()).toBe(commitBefore);
        expect(await runUserGit(repoDir, ["stash", "list"])).toBe(stashBefore);
        expect(await runUserGit(repoDir, ["diff", "--cached"])).toBe(stagedDiffBefore);

        // Also test a real git worktree where `<cwd>/.git` is a regular file pointing to gitdir
        const worktreeDir = join(root, "user-worktree");
        await runUserGit(repoDir, ["worktree", "add", "-b", "wt/test", worktreeDir, "--quiet"]);
        const dotGitFileBefore = await readFile(join(worktreeDir, ".git"), "utf8");
        expect((await lstat(join(worktreeDir, ".git"))).isFile()).toBe(true);

        const wtSnap1 = await store.capture("ws-worktree", worktreeDir);
        await writeFile(join(worktreeDir, "tracked.txt"), "wt edit\n", "utf8");
        await store.restore("ws-worktree", worktreeDir, wtSnap1.treeSha);

        expect((await lstat(join(worktreeDir, ".git"))).isFile()).toBe(true);
        expect(await readFile(join(worktreeDir, ".git"), "utf8")).toBe(dotGitFileBefore);
        expect(await readFile(join(worktreeDir, "tracked.txt"), "utf8")).toBe("v1\n");
    });

    it("respects workspace .gitignore and leaves ignored files untouched on capture and restore", async () => {
        const root = await makeTempDir("happy-ws-gitignore-");
        const snapshotsDir = join(root, "snapshots");
        const cwd = join(root, "workspace");
        await mkdir(cwd);

        await writeFile(join(cwd, ".gitignore"), "node_modules/\n*.log\n", "utf8");
        await writeFile(join(cwd, "src.ts"), "export const v = 1;\n", "utf8");

        const store = new WorkspaceCheckpointStore(snapshotsDir);
        const snap1 = await store.capture("ws-ignore", cwd);

        // Add ignored artifacts and modify tracked source
        await mkdir(join(cwd, "node_modules", "pkg"), { recursive: true });
        await writeFile(join(cwd, "node_modules", "pkg", "index.js"), "module.exports = 42;\n");
        await writeFile(join(cwd, "debug.log"), "verbose log\n", "utf8");
        await writeFile(join(cwd, "src.ts"), "export const v = 2;\n", "utf8");

        const snap2 = await store.capture("ws-ignore", cwd);
        const diff = await store.diff("ws-ignore", snap1.treeSha, snap2.treeSha);
        expect(diff.filesChanged).toEqual(["src.ts"]);

        await store.restore("ws-ignore", cwd, snap1.treeSha);
        expect(await readFile(join(cwd, "src.ts"), "utf8")).toBe("export const v = 1;\n");
        expect(await readFile(join(cwd, "node_modules", "pkg", "index.js"), "utf8")).toBe(
            "module.exports = 42;\n",
        );
        expect(await readFile(join(cwd, "debug.log"), "utf8")).toBe("verbose log\n");
    });

    it("selectively restores only changed files while preserving untouched file mtimes and inodes", async () => {
        const root = await makeTempDir("happy-ws-mtime-");
        const snapshotsDir = join(root, "snapshots");
        const cwd = join(root, "workspace");
        await mkdir(cwd);

        const untouchedPath = join(cwd, "untouched.txt");
        const changedPath = join(cwd, "changed.txt");
        await writeFile(untouchedPath, "keep my mtime\n", "utf8");
        await writeFile(changedPath, "original\n", "utf8");

        // Pin an explicit older timestamp on untouched.txt so any rewrite would visibly change it.
        const fixedDate = new Date("2020-06-15T12:00:00.000Z");
        await utimes(untouchedPath, fixedDate, fixedDate);
        const untouchedBefore = await stat(untouchedPath);

        const store = new WorkspaceCheckpointStore(snapshotsDir);
        const snap1 = await store.capture("ws-mtime", cwd);

        await writeFile(changedPath, "mutated content\nline 2\n", "utf8");
        const result = await store.restore("ws-mtime", cwd, snap1.treeSha);

        expect(result.filesChanged).toEqual(["changed.txt"]);
        expect(await readFile(changedPath, "utf8")).toBe("original\n");

        const untouchedAfter = await stat(untouchedPath);
        expect(untouchedAfter.mtimeMs).toBe(untouchedBefore.mtimeMs);
        expect(untouchedAfter.ino).toBe(untouchedBefore.ino);
    });

    it("previewRestore matches restore stats without mutating workspace files or creating permanent refs", async () => {
        const root = await makeTempDir("happy-ws-preview-redo-");
        const snapshotsDir = join(root, "snapshots");
        const cwd = join(root, "workspace");
        await mkdir(cwd);

        await writeFile(join(cwd, "a.txt"), "one\ntwo\nthree\n", "utf8");
        await writeFile(join(cwd, "b.txt"), "keep\n", "utf8");

        const store = new WorkspaceCheckpointStore(snapshotsDir);
        const snapA = await store.capture("ws-preview", cwd);
        const repoPath = store.repositoryPathFor("ws-preview");
        const refsBeforePreview = await readdir(join(repoPath, "refs", "checkpoints"));

        // Move workspace to State B: modify a.txt, delete b.txt, add c.txt
        await writeFile(join(cwd, "a.txt"), "one\nTWO\nthree\nfour\n", "utf8");
        await rm(join(cwd, "b.txt"));
        await writeFile(join(cwd, "c.txt"), "brand new\n", "utf8");

        const preview = await store.previewRestore("ws-preview", cwd, snapA.treeSha);

        // Workspace is completely untouched by previewRestore
        expect(await readFile(join(cwd, "a.txt"), "utf8")).toBe("one\nTWO\nthree\nfour\n");
        await expect(lstat(join(cwd, "b.txt"))).rejects.toThrow();
        expect(await readFile(join(cwd, "c.txt"), "utf8")).toBe("brand new\n");

        // No permanent checkpoint ref was created by previewRestore
        expect(await readdir(join(repoPath, "refs", "checkpoints"))).toEqual(refsBeforePreview);

        // Now perform real restore and verify exact stats match
        const restored = await store.restore("ws-preview", cwd, snapA.treeSha);
        expect({
            filesChanged: restored.filesChanged,
            insertions: restored.insertions,
            deletions: restored.deletions,
            skippedLinks: restored.skippedLinks,
        }).toEqual(preview);
        expect(restored.filesChanged).toEqual(["a.txt", "b.txt", "c.txt"]);
        expect(restored.insertions).toBeGreaterThan(0);
        expect(restored.deletions).toBeGreaterThan(0);

        // Verify State A is restored
        expect(await readFile(join(cwd, "a.txt"), "utf8")).toBe("one\ntwo\nthree\n");
        expect(await readFile(join(cwd, "b.txt"), "utf8")).toBe("keep\n");
        await expect(lstat(join(cwd, "c.txt"))).rejects.toThrow();

        // 1-step Redo using preRestoreTreeSha brings back exact State B
        const redone = await store.restore("ws-preview", cwd, restored.preRestoreTreeSha);
        expect(redone.filesChanged).toEqual(["a.txt", "b.txt", "c.txt"]);
        expect(await readFile(join(cwd, "a.txt"), "utf8")).toBe("one\nTWO\nthree\nfour\n");
        await expect(lstat(join(cwd, "b.txt"))).rejects.toThrow();
        expect(await readFile(join(cwd, "c.txt"), "utf8")).toBe("brand new\n");
    });

    it("handles nested git repositories (160000 gitlinks) cleanly by incrementing skippedLinks without crashing", async () => {
        const root = await makeTempDir("happy-ws-gitlink-");
        const snapshotsDir = join(root, "snapshots");
        const cwd = join(root, "workspace");
        const nestedRepo = join(cwd, "vendor", "sublib");
        await mkdir(nestedRepo, { recursive: true });

        await runUserGit(nestedRepo, ["init", "--quiet"]);
        await writeFile(join(nestedRepo, "lib.txt"), "sub v1\n", "utf8");
        await runUserGit(nestedRepo, ["add", "lib.txt"]);
        await runUserGit(nestedRepo, ["commit", "-m", "sub v1", "--quiet"]);
        await writeFile(join(cwd, "app.txt"), "app v1\n", "utf8");

        const store = new WorkspaceCheckpointStore(snapshotsDir);
        const snap1 = await store.capture("ws-gitlink", cwd);

        // Advance nested repo commit AND edit outer app.txt
        await writeFile(join(nestedRepo, "lib.txt"), "sub v2\n", "utf8");
        await runUserGit(nestedRepo, ["add", "lib.txt"]);
        await runUserGit(nestedRepo, ["commit", "-m", "sub v2", "--quiet"]);
        await writeFile(join(cwd, "app.txt"), "app v2\n", "utf8");

        const preview = await store.previewRestore("ws-gitlink", cwd, snap1.treeSha);
        expect(preview.skippedLinks).toBe(1);
        expect(preview.filesChanged).toEqual(["app.txt"]);

        const restored = await store.restore("ws-gitlink", cwd, snap1.treeSha);
        expect(restored.skippedLinks).toBe(1);
        expect(restored.filesChanged).toEqual(["app.txt"]);
        expect(await readFile(join(cwd, "app.txt"), "utf8")).toBe("app v1\n");
        // Nested repo remains untouched at commit v2
        expect(await readFile(join(nestedRepo, "lib.txt"), "utf8")).toBe("sub v2\n");
    });

    it("handles unborn/empty nested git repositories (0 commits, empty or with draft files) alongside committed nested repos without crashing", async () => {
        const root = await makeTempDir("happy-ws-unborn-nested-");
        const snapshotsDir = join(root, "snapshots");
        const cwd = join(root, "workspace");
        const unbornEmpty = join(cwd, "unborn-empty");
        const unbornDirty = join(cwd, "deep", "unborn-dirty");
        const unbornSpecial = join(cwd, "weird [1] unborn");
        const committedRepo = join(cwd, "vendor", "committed");
        await mkdir(unbornEmpty, { recursive: true });
        await mkdir(unbornDirty, { recursive: true });
        await mkdir(unbornSpecial, { recursive: true });
        await mkdir(committedRepo, { recursive: true });

        await runUserGit(unbornEmpty, ["init", "--quiet"]);
        await runUserGit(unbornDirty, ["init", "--quiet"]);
        await writeFile(join(unbornDirty, "draft.txt"), "uncommitted draft\n", "utf8");
        await runUserGit(unbornSpecial, ["init", "--quiet"]);

        await runUserGit(committedRepo, ["init", "--quiet"]);
        await writeFile(join(committedRepo, "lib.txt"), "v1\n", "utf8");
        await runUserGit(committedRepo, ["add", "lib.txt"]);
        await runUserGit(committedRepo, ["commit", "-m", "v1", "--quiet"]);

        await writeFile(join(cwd, "app.txt"), "app v1\n", "utf8");

        const store = new WorkspaceCheckpointStore(snapshotsDir);
        const snap1 = await store.capture("ws-unborn", cwd);

        // Mutate app.txt and advance committed nested repo
        await writeFile(join(cwd, "app.txt"), "app v2\n", "utf8");
        await writeFile(join(committedRepo, "lib.txt"), "v2\n", "utf8");
        await runUserGit(committedRepo, ["add", "lib.txt"]);
        await runUserGit(committedRepo, ["commit", "-m", "v2", "--quiet"]);

        const preview = await store.previewRestore("ws-unborn", cwd, snap1.treeSha);
        expect(preview.filesChanged).toEqual(["app.txt"]);
        expect(preview.skippedLinks).toBe(1);

        const restored = await store.restore("ws-unborn", cwd, snap1.treeSha);
        expect(restored.filesChanged).toEqual(["app.txt"]);
        expect(restored.skippedLinks).toBe(1);
        expect(await readFile(join(cwd, "app.txt"), "utf8")).toBe("app v1\n");
        // Unborn nested repos and their draft files survive untouched
        expect(await readFile(join(unbornDirty, "draft.txt"), "utf8")).toBe("uncommitted draft\n");
        expect((await lstat(join(unbornEmpty, ".git"))).isDirectory()).toBe(true);
        expect((await lstat(join(unbornSpecial, ".git"))).isDirectory()).toBe(true);

        // Workspace containing ONLY an unborn nested git repo captures cleanly as empty tree
        const onlyUnbornCwd = join(root, "only-unborn-ws");
        await mkdir(join(onlyUnbornCwd, "init-only"), { recursive: true });
        await runUserGit(join(onlyUnbornCwd, "init-only"), ["init", "--quiet"]);
        const onlyUnbornSnap = await store.capture("ws-only-unborn", onlyUnbornCwd);
        expect(onlyUnbornSnap.treeSha).toBe("4b825dc642cb6eb9a060e54bf8d69288fbee4904");
    });

    it("refuses to overwrite a blocking non-empty directory containing gitignored files and leaves workspace untouched", async () => {
        const root = await makeTempDir("happy-ws-nonempty-dir-");
        const snapshotsDir = join(root, "snapshots");
        const cwd = join(root, "workspace");
        await mkdir(cwd);

        await writeFile(join(cwd, ".gitignore"), "*.log\n", "utf8");
        await writeFile(join(cwd, "target"), "original regular file\n", "utf8");

        const store = new WorkspaceCheckpointStore(snapshotsDir);
        const snap1 = await store.capture("ws-nonempty-dir", cwd);

        // Replace `target` file with a directory containing a gitignored user file + another new file
        await rm(join(cwd, "target"));
        await mkdir(join(cwd, "target"));
        await writeFile(join(cwd, "target", "keep.log"), "important gitignored log\n", "utf8");
        await writeFile(join(cwd, "other-new.txt"), "should remain untouched on failure\n", "utf8");

        await expect(store.restore("ws-nonempty-dir", cwd, snap1.treeSha)).rejects.toThrow(
            /non-empty directory/u,
        );

        // Neither the gitignored file nor other pending deletions were touched
        expect(await readFile(join(cwd, "target", "keep.log"), "utf8")).toBe(
            "important gitignored log\n",
        );
        expect(await readFile(join(cwd, "other-new.txt"), "utf8")).toBe(
            "should remain untouched on failure\n",
        );
    });

    it("pre-flight detects a non-directory ancestor conflict before mutating any workspace file", async () => {
        const root = await makeTempDir("happy-ws-preflight-conflict-");
        const snapshotsDir = join(root, "snapshots");
        const cwd = join(root, "workspace");
        await mkdir(join(cwd, "dir"), { recursive: true });

        await writeFile(join(cwd, "dir", "file.txt"), "inside dir\n", "utf8");

        const store = new WorkspaceCheckpointStore(snapshotsDir);
        const snap1 = await store.capture("ws-preflight", cwd);

        // Replace `dir/` with a gitignored regular file `dir` and add an unrelated tracked file
        await rm(join(cwd, "dir"), { recursive: true, force: true });
        await writeFile(join(cwd, ".gitignore"), "/dir\n", "utf8");
        await writeFile(join(cwd, "dir"), "blocking regular file\n", "utf8");
        await writeFile(join(cwd, "newfile.txt"), "must not be deleted\n", "utf8");

        await expect(store.restore("ws-preflight", cwd, snap1.treeSha)).rejects.toThrow(
            /ancestor path is not a directory/u,
        );

        // Pre-flight aborted before Step 1 deletions: all files remain untouched
        expect(await readFile(join(cwd, "newfile.txt"), "utf8")).toBe("must not be deleted\n");
        expect(await readFile(join(cwd, "dir"), "utf8")).toBe("blocking regular file\n");
        expect(await readFile(join(cwd, ".gitignore"), "utf8")).toBe("/dir\n");
    });

    it("isolates capture and restore from polluted ambient GIT_* env vars, failing global filters, sha256 default hash, and templates", async () => {
        const root = await makeTempDir("happy-ws-env-isolation-");
        const snapshotsDir = join(root, "snapshots");
        const cwd = join(root, "workspace");
        const evilGlobalConfig = join(root, "evil.gitconfig");
        const evilTemplateDir = join(root, "evil-template");
        await mkdir(cwd);
        await mkdir(join(evilTemplateDir, "hooks"), { recursive: true });

        await writeFile(
            evilGlobalConfig,
            [
                '[filter "evil"]',
                "\tclean = false",
                "\tsmudge = false",
                "\trequired = true",
                "[core]",
                "\tautocrlf = true",
            ].join("\n") + "\n",
            "utf8",
        );
        await writeFile(join(evilTemplateDir, "sentinel"), "should not be copied\n", "utf8");
        await writeFile(
            join(cwd, ".gitattributes"),
            "*.txt filter=evil\n* text=auto\n*.bin filter=lfs\n",
            "utf8",
        );
        await writeFile(join(cwd, "crlf.txt"), "line1\r\nline2\r\n", "utf8");
        await writeFile(join(cwd, "data.bin"), Buffer.from([0x00, 0x10, 0xff]));

        const envKeys = [
            "GIT_DIR",
            "GIT_WORK_TREE",
            "GIT_INDEX_FILE",
            "GIT_DEFAULT_HASH",
            "GIT_CONFIG_GLOBAL",
            "GIT_TEMPLATE_DIR",
            "GIT_CONFIG_COUNT",
            "GIT_CONFIG_KEY_0",
            "GIT_CONFIG_VALUE_0",
        ] as const;
        const savedEnv = new Map<string, string | undefined>();
        for (const key of envKeys) {
            savedEnv.set(key, process.env[key]);
        }

        try {
            process.env["GIT_DIR"] = join(root, "bogus.git");
            process.env["GIT_WORK_TREE"] = join(root, "bogus-worktree");
            process.env["GIT_INDEX_FILE"] = join(root, "bogus-index");
            process.env["GIT_DEFAULT_HASH"] = "sha256";
            process.env["GIT_CONFIG_GLOBAL"] = evilGlobalConfig;
            process.env["GIT_TEMPLATE_DIR"] = evilTemplateDir;
            process.env["GIT_CONFIG_COUNT"] = "1";
            process.env["GIT_CONFIG_KEY_0"] = "filter.evil.clean";
            process.env["GIT_CONFIG_VALUE_0"] = "false";

            const store = new WorkspaceCheckpointStore(snapshotsDir);
            const snap1 = await store.capture("ws-env", cwd);
            expect(snap1.treeSha).toMatch(/^[0-9a-f]{40}$/u);

            // Template sentinel must not have been copied into the bare repo
            const repoPath = store.repositoryPathFor("ws-env");
            await expect(lstat(join(repoPath, "sentinel"))).rejects.toThrow();

            await writeFile(join(cwd, "crlf.txt"), "changed\n", "utf8");
            await store.restore("ws-env", cwd, snap1.treeSha);
            expect(await readFile(join(cwd, "crlf.txt"), "utf8")).toBe("line1\r\nline2\r\n");
            expect(await readFile(join(cwd, "data.bin"))).toEqual(Buffer.from([0x00, 0x10, 0xff]));
        } finally {
            for (const [key, value] of savedEnv.entries()) {
                if (value === undefined) {
                    delete process.env[key];
                } else {
                    process.env[key] = value;
                }
            }
        }
    });

    it("captures, modifies, and restores legitimate files and directories whose names begin with '..' (e.g. '..foo')", async () => {
        const root = await makeTempDir("happy-ws-dotdot-prefix-");
        const snapshotsDir = join(root, "snapshots");
        const cwd = join(root, "workspace");
        await mkdir(join(cwd, "..dir"), { recursive: true });

        await writeFile(join(cwd, "..foo"), "dotdot root v1\n", "utf8");
        await writeFile(join(cwd, "..dir", "..bar.txt"), "dotdot nested v1\n", "utf8");

        const store = new WorkspaceCheckpointStore(snapshotsDir);
        const snap1 = await store.capture("ws-dotdot", cwd);

        await writeFile(join(cwd, "..foo"), "dotdot root v2\n", "utf8");
        await rm(join(cwd, "..dir", "..bar.txt"));
        await writeFile(join(cwd, "..extra"), "remove me\n", "utf8");

        const preview = await store.previewRestore("ws-dotdot", cwd, snap1.treeSha);
        expect(preview.skippedLinks).toBe(0);
        expect(preview.filesChanged).toEqual(["..dir/..bar.txt", "..extra", "..foo"]);

        const restored = await store.restore("ws-dotdot", cwd, snap1.treeSha);
        expect(restored.skippedLinks).toBe(0);
        expect(restored.filesChanged).toEqual(["..dir/..bar.txt", "..extra", "..foo"]);
        expect(await readFile(join(cwd, "..foo"), "utf8")).toBe("dotdot root v1\n");
        expect(await readFile(join(cwd, "..dir", "..bar.txt"), "utf8")).toBe("dotdot nested v1\n");
        await expect(lstat(join(cwd, "..extra"))).rejects.toThrow();
    });

    it("waits for aborted mid-flight git children to exit before releasing the lock, handles queued-caller abort, and leaves zero tmp-index-* files", async () => {
        const root = await makeTempDir("happy-ws-abort-lifecycle-");
        const snapshotsDir = join(root, "snapshots");
        const cwd = join(root, "workspace");
        await mkdir(cwd);
        await writeFile(join(cwd, "file.txt"), "v1\n", "utf8");

        // Pre-initialize bare repo cleanly with real git
        const realStore = new WorkspaceCheckpointStore(snapshotsDir);
        const baseline = await realStore.capture("ws-abort", cwd);
        const repoPath = realStore.repositoryPathFor("ws-abort");

        // 1. Mid-flight abort: wrapper traps SIGTERM on `add` so SIGKILL escalation is exercised,
        //    records its PID, and blocks until killed.
        const pidFile = join(root, "child.pid");
        const midflightWrapper = join(root, "git-midflight.sh");
        await writeFile(
            midflightWrapper,
            [
                "#!/bin/sh",
                'for arg in "$@"; do',
                '  if [ "$arg" = "add" ]; then',
                `    exec "${process.execPath}" -e 'const fs=require("node:fs"); process.on("SIGTERM",()=>{}); fs.writeFileSync(process.argv[1], String(process.pid)); setInterval(()=>{}, 1000);' "${pidFile}"`,
                "  fi",
                "done",
                'exec git "$@"',
            ].join("\n") + "\n",
            "utf8",
        );
        await chmod(midflightWrapper, 0o755);

        const midflightStore = new WorkspaceCheckpointStore(snapshotsDir, {
            gitExecutable: midflightWrapper,
        });
        const midflightController = new AbortController();
        const midflightPromise = midflightStore.capture("ws-abort", cwd, {
            signal: midflightController.signal,
        });

        // Wait deterministically for the wrapper to enter `add` and record its PID
        let childPid = 0;
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
            try {
                const raw = (await readFile(pidFile, "utf8")).trim();
                const parsed = Number.parseInt(raw, 10);
                if (Number.isInteger(parsed) && parsed > 0) {
                    childPid = parsed;
                    break;
                }
            } catch {
                // Not written yet.
            }
            await new Promise((r) => setTimeout(r, 15));
        }
        expect(childPid).toBeGreaterThan(0);

        midflightController.abort(new Error("midflight cancelled"));
        await expect(midflightPromise).rejects.toThrow("midflight cancelled");

        // The child must already be dead when capture() settles (lock not released early!)
        let stillAlive = false;
        try {
            process.kill(childPid, 0);
            stillAlive = true;
        } catch {
            stillAlive = false;
        }
        expect(stillAlive).toBe(false);

        // Zero leftover tmp-index-* files
        const repoEntriesAfterMidflight = await readdir(repoPath);
        expect(repoEntriesAfterMidflight.filter((name) => name.startsWith("tmp-index-"))).toEqual(
            [],
        );

        // 2. Queued-caller abort: Caller 1 pauses on a gate file inside `add`; Caller 2 queues and
        //    aborts while Caller 1 is active; Caller 3 queues after Caller 2 and completes cleanly.
        const readyGate = join(root, "ready.gate");
        const releaseGate = join(root, "release.gate");
        const gateWrapper = join(root, "git-gate.sh");
        await writeFile(
            gateWrapper,
            [
                "#!/bin/sh",
                'for arg in "$@"; do',
                `  if [ "$arg" = "add" ] && [ ! -f "${readyGate}" ]; then`,
                `    echo ready > "${readyGate}"`,
                `    while [ ! -f "${releaseGate}" ]; do sleep 0.02; done`,
                "    break",
                "  fi",
                "done",
                'exec git "$@"',
            ].join("\n") + "\n",
            "utf8",
        );
        await chmod(gateWrapper, 0o755);

        const queuedStore = new WorkspaceCheckpointStore(snapshotsDir, {
            gitExecutable: gateWrapper,
        });
        const caller1 = queuedStore.capture("ws-abort", cwd);

        // Wait until caller 1 is holding the workspace lock
        const gateDeadline = Date.now() + 5_000;
        while (Date.now() < gateDeadline) {
            try {
                await lstat(readyGate);
                break;
            } catch {
                await new Promise((r) => setTimeout(r, 15));
            }
        }

        const queuedController = new AbortController();
        const caller2 = queuedStore.capture("ws-abort", cwd, { signal: queuedController.signal });
        const caller3 = queuedStore.capture("ws-abort", cwd);

        queuedController.abort(new Error("queued cancelled"));
        await expect(caller2).rejects.toThrow("queued cancelled");

        // Release caller 1 so caller 1 and caller 3 finish cleanly
        await writeFile(releaseGate, "go\n", "utf8");
        const [res1, res3] = await Promise.all([caller1, caller3]);
        expect(res1.treeSha).toBe(baseline.treeSha);
        expect(res3.treeSha).toBe(baseline.treeSha);

        const repoEntriesFinal = await readdir(repoPath);
        expect(repoEntriesFinal.filter((name) => name.startsWith("tmp-index-"))).toEqual([]);
    });

    it("refuses to write through an escaping symlink ancestor directory and counts it in skippedLinks", async () => {
        const root = await makeTempDir("happy-ws-symlink-escape-");
        const snapshotsDir = join(root, "snapshots");
        const cwd = join(root, "workspace");
        const outsideDir = join(root, "outside");
        await mkdir(join(cwd, "safe"), { recursive: true });
        await mkdir(outsideDir, { recursive: true });

        await writeFile(join(cwd, "safe", "data.txt"), "original data\n", "utf8");
        await writeFile(join(cwd, "normal.txt"), "v1\n", "utf8");
        await writeFile(join(outsideDir, "victim.txt"), "do not touch\n", "utf8");

        const store = new WorkspaceCheckpointStore(snapshotsDir);
        const snap1 = await store.capture("ws-escape", cwd);

        // Replace `safe/` with a gitignored symlink pointing outside the workspace
        await rm(join(cwd, "safe"), { recursive: true, force: true });
        await writeFile(join(cwd, ".gitignore"), "/safe\n", "utf8");
        await symlink(outsideDir, join(cwd, "safe"));
        await writeFile(join(cwd, "normal.txt"), "v2\n", "utf8");

        const restored = await store.restore("ws-escape", cwd, snap1.treeSha);
        expect(restored.skippedLinks).toBeGreaterThanOrEqual(1);
        expect(restored.filesChanged).toContain("normal.txt");
        expect(restored.filesChanged).not.toContain("safe/data.txt");

        // Outside directory was never written to or modified
        await expect(lstat(join(outsideDir, "data.txt"))).rejects.toThrow();
        expect(await readFile(join(outsideDir, "victim.txt"), "utf8")).toBe("do not touch\n");
        expect(await readFile(join(cwd, "normal.txt"), "utf8")).toBe("v1\n");
    });

    it("unlinks a tracked directory-replacing symlink without touching its external target and restores real files inside cwd", async () => {
        const root = await makeTempDir("happy-ws-tracked-symlink-");
        const snapshotsDir = join(root, "snapshots");
        const cwd = join(root, "workspace");
        const outsideDir = join(root, "outside");
        await mkdir(join(cwd, "sub"), { recursive: true });
        await mkdir(outsideDir, { recursive: true });

        await writeFile(join(cwd, "sub", "item.txt"), "safe inside workspace\n", "utf8");
        await writeFile(join(outsideDir, "keep.txt"), "external file\n", "utf8");

        const store = new WorkspaceCheckpointStore(snapshotsDir);
        const snap1 = await store.capture("ws-tracked-symlink", cwd);

        // Replace `sub` with a tracked symlink pointing outside the workspace
        await rm(join(cwd, "sub"), { recursive: true, force: true });
        await symlink(outsideDir, join(cwd, "sub"));

        const restored = await store.restore("ws-tracked-symlink", cwd, snap1.treeSha);
        expect(restored.skippedLinks).toBe(0);
        expect((await lstat(join(cwd, "sub"))).isDirectory()).toBe(true);
        expect((await lstat(join(cwd, "sub"))).isSymbolicLink()).toBe(false);
        expect(await readFile(join(cwd, "sub", "item.txt"), "utf8")).toBe(
            "safe inside workspace\n",
        );
        // External target directory was completely untouched
        expect(await readFile(join(outsideDir, "keep.txt"), "utf8")).toBe("external file\n");
        await expect(lstat(join(outsideDir, "item.txt"))).rejects.toThrow();
    });

    it("round-trips directory -> regular file -> restore directory and 1-step redo of file -> directory -> restore file cleanly", async () => {
        const root = await makeTempDir("happy-ws-dir-file-roundtrip-");
        const snapshotsDir = join(root, "snapshots");
        const cwd = join(root, "workspace");
        await mkdir(join(cwd, "morph"), { recursive: true });

        await writeFile(join(cwd, "morph", "nested.txt"), "dir content v1\n", "utf8");
        await writeFile(join(cwd, "sibling"), "file content v1\n", "utf8");

        const store = new WorkspaceCheckpointStore(snapshotsDir);
        const snapDir = await store.capture("ws-roundtrip", cwd);

        // Transition 1: replace directory `morph/` with a regular file `morph`,
        // and replace regular file `sibling` with directory `sibling/child.txt`.
        await rm(join(cwd, "morph"), { recursive: true, force: true });
        await writeFile(join(cwd, "morph"), "regular file replacing dir\n", "utf8");
        await rm(join(cwd, "sibling"));
        await mkdir(join(cwd, "sibling"), { recursive: true });
        await writeFile(join(cwd, "sibling", "child.txt"), "nested inside sibling\n", "utf8");

        // Restore back to snapDir: exercises directory -> regular file -> restore directory
        // AND file -> directory -> restore file simultaneously.
        const restoredToDir = await store.restore("ws-roundtrip", cwd, snapDir.treeSha);
        expect(restoredToDir.skippedLinks).toBe(0);
        expect((await lstat(join(cwd, "morph"))).isDirectory()).toBe(true);
        expect(await readFile(join(cwd, "morph", "nested.txt"), "utf8")).toBe("dir content v1\n");
        expect((await lstat(join(cwd, "sibling"))).isFile()).toBe(true);
        expect(await readFile(join(cwd, "sibling"), "utf8")).toBe("file content v1\n");

        // 1-step Redo using preRestoreTreeSha transitions BOTH back cleanly
        const redone = await store.restore("ws-roundtrip", cwd, restoredToDir.preRestoreTreeSha);
        expect(redone.skippedLinks).toBe(0);
        expect((await lstat(join(cwd, "morph"))).isFile()).toBe(true);
        expect(await readFile(join(cwd, "morph"), "utf8")).toBe("regular file replacing dir\n");
        expect((await lstat(join(cwd, "sibling"))).isDirectory()).toBe(true);
        expect(await readFile(join(cwd, "sibling", "child.txt"), "utf8")).toBe(
            "nested inside sibling\n",
        );
    });

    it("does not traverse a tracked directory-replacing symlink into outsideDir even when outsideDir contains a colliding non-empty subdirectory", async () => {
        const root = await makeTempDir("happy-ws-tracked-symlink-collision-");
        const snapshotsDir = join(root, "snapshots");
        const cwd = join(root, "workspace");
        const outsideDir = join(root, "outside");
        await mkdir(join(cwd, "sub"), { recursive: true });
        await mkdir(join(outsideDir, "item.txt"), { recursive: true });

        await writeFile(join(cwd, "sub", "item.txt"), "real workspace file\n", "utf8");
        // Colliding non-empty directory inside outsideDir with the exact same child name `item.txt`
        await writeFile(join(outsideDir, "item.txt", "trap.txt"), "external trap\n", "utf8");

        const store = new WorkspaceCheckpointStore(snapshotsDir);
        const snap1 = await store.capture("ws-symlink-collision", cwd);

        // Replace `sub/` with a tracked symlink pointing to outsideDir
        await rm(join(cwd, "sub"), { recursive: true, force: true });
        await symlink(outsideDir, join(cwd, "sub"));

        // Must NOT traverse `sub` -> `outsideDir/item.txt` during pre-flight; must unlink symlink
        // `sub` and restore `sub/item.txt` cleanly inside `cwd` while leaving outsideDir untouched.
        const restored = await store.restore("ws-symlink-collision", cwd, snap1.treeSha);
        expect(restored.skippedLinks).toBe(0);
        expect((await lstat(join(cwd, "sub"))).isDirectory()).toBe(true);
        expect((await lstat(join(cwd, "sub"))).isSymbolicLink()).toBe(false);
        expect(await readFile(join(cwd, "sub", "item.txt"), "utf8")).toBe("real workspace file\n");
        expect(await readFile(join(outsideDir, "item.txt", "trap.txt"), "utf8")).toBe(
            "external trap\n",
        );
    });

    it("handles no-op restores and pre-aborted signals without poisoning the per-workspace lock", async () => {
        const root = await makeTempDir("happy-ws-abort-noop-");
        const snapshotsDir = join(root, "snapshots");
        const cwd = join(root, "workspace");
        await mkdir(cwd);
        await writeFile(join(cwd, "same.txt"), "unchanged\n", "utf8");

        const store = new WorkspaceCheckpointStore(snapshotsDir);
        const snap1 = await store.capture("ws-noop", cwd);

        // Identical diff and no-op restore
        expect(await store.diff("ws-noop", snap1.treeSha, snap1.treeSha)).toEqual({
            filesChanged: [],
            insertions: 0,
            deletions: 0,
            skippedLinks: 0,
        });
        const noopRestore = await store.restore("ws-noop", cwd, snap1.treeSha);
        expect(noopRestore).toEqual({
            filesChanged: [],
            insertions: 0,
            deletions: 0,
            skippedLinks: 0,
            preRestoreTreeSha: snap1.treeSha,
        });

        // Pre-aborted signal rejects cleanly and does not wedge subsequent calls on the same workspace
        const controller = new AbortController();
        controller.abort(new Error("cancelled by user"));
        await expect(store.capture("ws-noop", cwd, { signal: controller.signal })).rejects.toThrow(
            "cancelled by user",
        );

        const snapAfterAbort = await store.capture("ws-noop", cwd);
        expect(snapAfterAbort.treeSha).toBe(snap1.treeSha);
    });

    it("rejects invalid tree SHAs and path traversal workspaceIds, serializes concurrent operations, prunes unreferenced snapshots, and deletes workspaces", async () => {
        const root = await makeTempDir("happy-ws-safety-");
        const snapshotsDir = join(root, "snapshots");
        const cwd = join(root, "workspace");
        await mkdir(cwd);
        await writeFile(join(cwd, "file.txt"), "v1\n", "utf8");

        const store = new WorkspaceCheckpointStore(snapshotsDir);

        // Reject path traversal & invalid workspace IDs
        for (const badId of [
            "",
            ".",
            "..",
            "../escape",
            "..\\escape",
            "nested/id",
            "nested\\id",
            "bad..id",
            "bad\0id",
            "C:drive",
            "trailing.",
            "has space",
        ]) {
            expect(() => store.repositoryPathFor(badId)).toThrow();
            await expect(store.capture(badId, cwd)).rejects.toThrow();
        }

        // Capture three distinct snapshots
        const snap1 = await store.capture("ws-gc", cwd);
        await writeFile(join(cwd, "file.txt"), "v2\n", "utf8");
        const snap2 = await store.capture("ws-gc", cwd);
        await writeFile(join(cwd, "file.txt"), "v3\n", "utf8");
        const snap3 = await store.capture("ws-gc", cwd);

        // Reject invalid SHAs (preventing git option injection)
        for (const badSha of ["", "--exec=evil", "not-a-sha", "a".repeat(39), "g".repeat(40)]) {
            await expect(store.diff("ws-gc", badSha, snap1.treeSha)).rejects.toThrow();
            await expect(store.previewRestore("ws-gc", cwd, badSha)).rejects.toThrow();
            await expect(store.restore("ws-gc", cwd, badSha)).rejects.toThrow();
            await expect(store.prune("ws-gc", new Set([badSha]))).rejects.toThrow();
        }

        // Concurrent captures on the same workspace serialize cleanly without bare-repo races
        const concurrent = await Promise.all([
            store.capture("ws-gc", cwd),
            store.capture("ws-gc", cwd),
            store.capture("ws-gc", cwd),
        ]);
        expect(concurrent.every((item) => item.treeSha === snap3.treeSha)).toBe(true);

        // Prune keeping only snap3 (dropping snap1 and snap2)
        const pruned = await store.prune("ws-gc", new Set([snap3.treeSha]));
        expect(pruned.removedRefs).toBe(2);

        // snap3 remains restorable, while snap1 was garbage-collected
        await writeFile(join(cwd, "file.txt"), "temporary\n", "utf8");
        await store.restore("ws-gc", cwd, snap3.treeSha);
        expect(await readFile(join(cwd, "file.txt"), "utf8")).toBe("v3\n");
        await expect(store.restore("ws-gc", cwd, snap1.treeSha)).rejects.toThrow();

        // Prune on nonexistent workspace is a safe no-op
        await expect(store.prune("ws-never-created", new Set())).resolves.toEqual({
            removedRefs: 0,
        });

        // deleteWorkspace removes the isolated bare repo cleanly and is idempotent
        const repoPath = store.repositoryPathFor("ws-gc");
        await store.deleteWorkspace("ws-gc");
        await expect(lstat(repoPath)).rejects.toThrow();
        await expect(store.deleteWorkspace("ws-gc")).resolves.toBeUndefined();
        expect(snap2.treeSha).toMatch(/^[0-9a-f]{40}$/u);
    });

    it("parses NUL-delimited raw + numstat diff-tree output accurately including filenames with tabs, colons, spaces, and gitlinks", () => {
        const shaA = "a".repeat(40);
        const shaB = "b".repeat(40);
        const output = [
            `:100644 100644 ${shaA} ${shaB} M`,
            ":leading-colon/has\ttab and space.txt",
            `:000000 160000 ${"0".repeat(40)} ${shaB} A`,
            "vendor/sub",
            `:100644 000000 ${shaA} ${"0".repeat(40)} D`,
            "binary.png",
            "5\t2\t:leading-colon/has\ttab and space.txt",
            "1\t0\tvendor/sub",
            "-\t-\tbinary.png",
            "",
        ].join("\0");

        expect(parseDiffTreeRawNumstat(output)).toEqual([
            {
                oldMode: "100644",
                newMode: "100644",
                status: "M",
                path: ":leading-colon/has\ttab and space.txt",
                insertions: 5,
                deletions: 2,
            },
            {
                oldMode: "000000",
                newMode: "160000",
                status: "A",
                path: "vendor/sub",
                insertions: 1,
                deletions: 0,
            },
            {
                oldMode: "100644",
                newMode: "000000",
                status: "D",
                path: "binary.png",
                insertions: 0,
                deletions: 0,
            },
        ]);
    });
});
