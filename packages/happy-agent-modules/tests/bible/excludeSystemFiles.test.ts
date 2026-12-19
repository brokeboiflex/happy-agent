import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { excludeSystemFiles } from "../../sources/bible/impl/excludeSystemFiles.js";
import { Fifos, fifosExist } from "../support/fifo.js";

const folders: string[] = [];
const fifos = new Fifos();

afterEach(async () => {
    await fifos.release();
    await Promise.all(folders.splice(0).map((path) => rm(path, { force: true, recursive: true })));
});

/** A Bible clone's Git folder, as far as excluding system files needs one. */
async function clone(): Promise<string> {
    const path = await mkdtemp(join(tmpdir(), "bible-exclude-"));
    folders.push(path);
    await mkdir(join(path, ".git", "info"), { recursive: true });
    return path;
}

/** Every Bible pass first excludes the operating systems' folder files in its own clone. */
describe("excluding system files from a Bible clone", () => {
    it("adds what is missing and keeps the person's own lines", async () => {
        const path = await clone();
        const exclude = join(path, ".git", "info", "exclude");
        await writeFile(exclude, "# mine\n.DS_Store\nbuild/");

        await excludeSystemFiles(path);

        expect(await readFile(exclude, "utf8")).toBe(
            "# mine\n.DS_Store\nbuild/\nThumbs.db\ndesktop.ini\n",
        );
    });

    it.runIf(fifosExist)(
        "leaves a FIFO at the exclude file alone, without waiting",
        async () => {
            const path = await clone();
            await fifos.make(join(path, ".git", "info", "exclude"));

            await expect(excludeSystemFiles(path)).resolves.toBeUndefined();
        },
        5_000,
    );
});
