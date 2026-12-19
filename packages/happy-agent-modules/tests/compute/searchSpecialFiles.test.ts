import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { computePermissions, createHostCompute, type Compute } from "@slopus/happy-agent-compute";
import { createRootContext } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it } from "vitest";

import { searchComputeFileContents } from "../../sources/compute/impl/searchComputeFileContents.js";
import { walkComputeFiles } from "../../sources/compute/impl/walkComputeFiles.js";
import { Fifos, fifosExist } from "../support/fifo.js";

const ctx = createRootContext().named("search-special-files");
const fifos = new Fifos();
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
    await fifos.release();
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A workspace on this machine, read through the daemon's own host compute. */
async function workspace(): Promise<{ root: string; compute: Compute }> {
    const root = await realpath(await mkdtemp(join(tmpdir(), "search-special-files-")));
    const computeCtx = createRootContext().named("search-special-files-machine");
    const compute = createHostCompute({ ctx: computeCtx, cwd: root, home: root });
    cleanups.push(async () => {
        await rm(root, { force: true, recursive: true });
    });
    cleanups.push(async () => {
        await compute.dispose(computeCtx);
    });
    return { root, compute };
}

/**
 * A content search walks the workspace and reads what it finds without anyone naming those files,
 * so a FIFO a person or a program left there must never hold it: opening one waits for a writer
 * that never comes.
 */
describe("searching a workspace that holds special files", () => {
    it.runIf(fifosExist)(
        "walks a folder whose .gitignore is a FIFO, without waiting",
        async () => {
            const { root, compute } = await workspace();
            await writeFile(join(root, "notes.txt"), "needle\n");
            await fifos.make(join(root, ".gitignore"));

            const walked = await walkComputeFiles(compute.fs, computePermissions(), root, {
                respectGitIgnore: true,
            });

            expect(walked.files.map((file) => file.path)).toContain(join(root, "notes.txt"));
        },
        5_000,
    );

    it.runIf(fifosExist)(
        "finds matches in a folder that holds a FIFO, without waiting",
        async () => {
            const { root, compute } = await workspace();
            await writeFile(join(root, "notes.txt"), "needle\n");
            await fifos.make(join(root, "pipe"));

            const found = await searchComputeFileContents(compute, ctx, {
                pattern: "needle",
                outputMode: "files_with_matches",
                limit: 10,
            });

            expect(found.matches).toEqual([join(root, "notes.txt")]);
        },
        5_000,
    );
});
