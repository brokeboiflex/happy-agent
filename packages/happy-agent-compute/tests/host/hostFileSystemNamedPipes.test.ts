import { constants } from "node:fs";
import { mkdir, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { createRootContext, type Context } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it } from "vitest";

import type { Compute } from "../../sources/Compute.js";
import { computePermissions } from "../../sources/ComputePermissions.js";
import { createHostCompute } from "../../sources/host/index.js";
import { execFileHidden } from "../../sources/processes/hiddenChildProcess.js";

const ctx: Context = createRootContext().named("host-file-system-named-pipes-test");
const computes: Compute[] = [];
const temporaryDirectories: string[] = [];
const pipes: string[] = [];
const permissions = computePermissions("full_access");
const execFileAsync = promisify(execFileHidden);

/** A read that is still waiting after this long is stuck on the pipe, not slow. */
const PIPE_DEADLINE_MS = 1_000;

afterEach(async () => {
    // A read or write stuck opening a pipe holds a libuv worker until the other end appears, so
    // open each end once without blocking to let anything still waiting go.
    for (const pipe of pipes.splice(0)) {
        for (const flags of [constants.O_RDONLY, constants.O_WRONLY]) {
            const end = await open(pipe, flags | constants.O_NONBLOCK).catch(() => undefined);
            await end?.close();
        }
    }
    await Promise.all(computes.splice(0).map((compute) => compute.dispose(ctx)));
    await Promise.all(
        temporaryDirectories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
    );
});

describe.skipIf(process.platform === "win32")("host filesystem on a named pipe", () => {
    it("refuses to read a named pipe instead of waiting for a writer", async () => {
        const { compute } = await hostCompute();
        await namedPipe(compute, "mcp.toml");

        await expect(settles(compute.fs.readFile(permissions, "mcp.toml"))).rejects.toThrow(
            /^Could not read '.+mcp\.toml' because it is not a regular file\.$/u,
        );
        await expect(settles(compute.fs.readFileBuffer(permissions, "mcp.toml"))).rejects.toThrow(
            "because it is not a regular file",
        );
        await expect(
            settles(compute.fs.readFileBuffer(permissions, "mcp.toml", { maxBytes: 1024 })),
        ).rejects.toThrow("because it is not a regular file");
        await expect(
            settles(
                compute.fs.readFileBuffer(permissions, "mcp.toml", {
                    maxBytes: 1024,
                    noFollow: true,
                }),
            ),
        ).rejects.toThrow("because it is not a regular file");
    });

    it("refuses to write a named pipe instead of waiting for a reader", async () => {
        const { compute } = await hostCompute();
        await namedPipe(compute, "happy.toml");

        await expect(
            settles(compute.fs.writeFile(permissions, "happy.toml", "[agent]\n")),
        ).rejects.toThrow("because it is not a regular file");
        await expect(compute.fs.lstat(permissions, "happy.toml")).resolves.toMatchObject({
            isFile: false,
        });
    });

    it("still reads and writes regular files, and reports a directory as one", async () => {
        const { compute } = await hostCompute();
        await compute.fs.mkdir(permissions, "folder");
        await compute.fs.writeFile(permissions, "notes.txt", "first");
        await compute.fs.writeFile(permissions, "notes.txt", "hi");

        await expect(compute.fs.readFile(permissions, "notes.txt")).resolves.toBe("hi");
        const bytes = await compute.fs.readFileBuffer(permissions, "notes.txt", {
            maxBytes: 2,
            noFollow: true,
        });
        expect(Buffer.from(bytes).toString("utf8")).toBe("hi");
        await expect(compute.fs.readFile(permissions, "folder")).rejects.toMatchObject({
            code: "EISDIR",
        });
        await expect(
            compute.fs.readFileBuffer(permissions, "folder", { maxBytes: 1024 }),
        ).rejects.toMatchObject({ code: "EISDIR" });
    });
});

/** Fails the test, rather than hanging it, when an operation is stuck on the pipe. */
async function settles<T>(operation: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(
            () => reject(new Error(`Still blocked after ${String(PIPE_DEADLINE_MS)} ms.`)),
            PIPE_DEADLINE_MS,
        );
    });
    try {
        return await Promise.race([operation, deadline]);
    } finally {
        clearTimeout(timer);
    }
}

async function namedPipe(compute: Compute, name: string): Promise<string> {
    const path = join(compute.cwd, name);
    await execFileAsync("mkfifo", [path]);
    pipes.push(path);
    return path;
}

async function hostCompute(): Promise<{ compute: Compute; cwd: string }> {
    const root = await mkdtemp(join(tmpdir(), "host-named-pipes-"));
    temporaryDirectories.push(root);
    const cwd = join(root, "workspace");
    await mkdir(cwd, { recursive: true });
    const compute = createHostCompute({ ctx, cwd });
    computes.push(compute);
    return { compute, cwd };
}
