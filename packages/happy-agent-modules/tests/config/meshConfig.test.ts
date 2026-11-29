import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigModule } from "../../sources/config/index.js";

const roots: string[] = [];
afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture(source = "") {
    const root = await mkdtemp(join(tmpdir(), "mesh-config-"));
    roots.push(root);
    const publicHome = join(root, process.platform === "darwin" ? "Happy" : "happy");
    const folder = join(publicHome, process.platform === "darwin" ? "Config" : "config");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, "happy.toml"), source);
    const home = join(root, ".happy");
    return { root, home, publicHome, load: async () => await ConfigModule.load(home) };
}

describe("machine mesh settings", () => {
    it("shares the home directory alone until the owner lists folders", async () => {
        const f = await fixture();
        expect((await f.load()).meshTransferRoots).toEqual([homedir()]);
    });

    it("resolves listed folders, with ~ naming this machine's home directory", async () => {
        const shared = join(tmpdir(), "comfy", "output");
        const f = await fixture(`[mesh]\ntransfer_roots=["~/Projects", "~", "${shared}"]\n`);
        expect((await f.load()).meshTransferRoots).toEqual([
            join(homedir(), "Projects"),
            homedir(),
            shared,
        ]);
    });

    it("shares nothing but the inbox when the owner lists no folder", async () => {
        const f = await fixture("[mesh]\ntransfer_roots=[]\n");
        expect((await f.load()).meshTransferRoots).toEqual([]);
    });

    it.each(["relative/folder", "./here", "~user/files", ""])(
        "refuses the root %j, which names no absolute folder",
        async (root) => {
            const f = await fixture(`[mesh]\ntransfer_roots=["${root}"]\n`);
            await expect(f.load()).rejects.toThrow();
        },
    );

    it("refuses a setting it does not know rather than ignoring a misspelled one", async () => {
        const f = await fixture('[mesh]\ntransfer_root=["~"]\n');
        await expect(f.load()).rejects.toThrow();
    });

    it("ignores what a checked-in project file says a paired node may reach", async () => {
        const f = await fixture();
        await writeFile(join(f.root, "happy.toml"), '[mesh]\ntransfer_roots=["/"]\n');
        const previous = process.cwd();
        process.chdir(f.root);
        try {
            expect((await f.load()).meshTransferRoots).toEqual([homedir()]);
        } finally {
            process.chdir(previous);
        }
    });

    it("keeps received files in the public folder's inbox, one folder per sending node", async () => {
        const f = await fixture();
        const config = await f.load();
        expect(config.meshInboxHome).toBe(join(f.publicHome, "Inbox"));
        expect(config.meshInboxPath("pc")).toBe(join(f.publicHome, "Inbox", "pc"));
        for (const name of ["", ".", "..", "a/b", "a\\b"])
            expect(() => config.meshInboxPath(name)).toThrow();
    });
});
