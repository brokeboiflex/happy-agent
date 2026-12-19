import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { countUntrackedFileLines } from "../../sources/git/countUntrackedFileLines.js";
import { localGitWorkingFiles } from "../../sources/git/gitWorkingFiles.js";
import { Fifos, fifosExist } from "../support/fifo.js";

const DISPLAY_LIMIT = 1024 * 1024;

const folders: string[] = [];
const fifos = new Fifos();

afterEach(async () => {
    await fifos.release();
    await Promise.all(folders.splice(0).map((path) => rm(path, { force: true, recursive: true })));
});

async function folder(): Promise<string> {
    const path = await mkdtemp(join(tmpdir(), "git-working-file-reads-"));
    folders.push(path);
    return path;
}

/**
 * A scan opens changed working files after Git has listed them, so the path can be something else
 * by then. Each read proves what it opened, and holds no more memory than the file it read.
 */
describe("working files a Git scan reads", () => {
    it.runIf(fifosExist)(
        "refuses a FIFO opened for display, without waiting",
        async () => {
            const path = await fifos.make(join(await folder(), "changed.bin"));

            await expect(localGitWorkingFiles.open(path, DISPLAY_LIMIT)).resolves.toEqual({
                kind: "not_file",
            });
        },
        5_000,
    );

    it.runIf(fifosExist)(
        "counts no lines in a FIFO, without waiting",
        async () => {
            const path = await fifos.make(join(await folder(), "untracked.txt"));

            await expect(countUntrackedFileLines(path, DISPLAY_LIMIT)).resolves.toEqual({
                binary: false,
                inexact: true,
            });
        },
        5_000,
    );

    it("keeps a small binary file's bytes in a buffer the size of the file", async () => {
        const path = join(await folder(), "small.bin");
        await writeFile(path, Buffer.from([0, 1, 2, 3, 0, 255]));

        const file = await localGitWorkingFiles.open(path, DISPLAY_LIMIT);
        if (file.kind !== "file") throw new Error(`Opened ${file.kind}.`);
        try {
            const bytes = await file.read();

            expect(bytes === null ? null : [...bytes]).toEqual([0, 1, 2, 3, 0, 255]);
            // The scan keeps these bytes for as long as the change is listed.
            expect(bytes?.buffer.byteLength).toBeLessThan(64 * 1024);
        } finally {
            await file.close();
        }
    });
});
