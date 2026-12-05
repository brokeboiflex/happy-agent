import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { createRootContext, withLogger, type Context } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it } from "vitest";

import { acquireHappyAgentStorageLock } from "../../sources/runtime/HappyAgentStorageLock.js";

const createdDirectories = new Set<string>();
const children: ChildProcess[] = [];
const DAY_MS = 24 * 60 * 60 * 1_000;

afterEach(async () => {
    for (const child of children.splice(0)) {
        if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
            await once(child, "exit");
        }
    }
    await Promise.all(
        [...createdDirectories].map(async (directory) => {
            await rm(directory, { force: true, recursive: true });
        }),
    );
    createdDirectories.clear();
});

describe("acquireHappyAgentStorageLock", () => {
    it("enforces one live owner and permits the next owner after release", async () => {
        const directory = await createTestDirectory();
        const path = join(directory, "agent.lock");
        const first = await acquireHappyAgentStorageLock(createRootContext(), path);

        await expect(acquireHappyAgentStorageLock(createRootContext(), path)).rejects.toThrow(
            /already owned by process/u,
        );

        await first.release(createRootContext());
        const second = await acquireHappyAgentStorageLock(createRootContext(), path);
        await second.release(createRootContext());
    });

    it("refuses a lock whose owner in another process is still running", async () => {
        const directory = await createTestDirectory();
        const path = join(directory, "agent.lock");
        const owner = await startProcess();
        // The owner writes its lock after it starts, as the daemon does.
        await writeFile(path, JSON.stringify({ pid: owner.pid, token: "owner" }), { mode: 0o600 });

        await expect(acquireHappyAgentStorageLock(createRootContext(), path)).rejects.toThrow(
            `already owned by process ${String(owner.pid)}`,
        );
        expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
            pid: owner.pid,
            token: "owner",
        });
    });

    it("replaces a lock whose process ID the system gave to a later program", async () => {
        const directory = await createTestDirectory();
        const path = join(directory, "agent.lock");
        const unrelated = await startProcess();
        await writeFile(path, JSON.stringify({ pid: unrelated.pid, token: "stopped-daemon" }), {
            mode: 0o600,
        });
        // The daemon that wrote it stopped uncleanly days before its ID was reused.
        const writtenAt = new Date(Date.now() - 3 * DAY_MS);
        await utimes(path, writtenAt, writtenAt);
        const [ctx, warnings] = capturingWarnings();

        const lock = await acquireHappyAgentStorageLock(ctx, path);

        expect(JSON.parse(await readFile(path, "utf8"))).toMatchObject({ pid: process.pid });
        expect(warnings).toEqual([
            `Removed the stale store lock ${path}: process ${String(unrelated.pid)} started after it was written, so it is not Happy Agent.`,
        ]);
        expect(unrelated.exitCode).toBeNull();
        expect(unrelated.signalCode).toBeNull();
        await lock.release(createRootContext());
    });

    it("replaces a lock whose process has exited", async () => {
        const directory = await createTestDirectory();
        const path = join(directory, "agent.lock");
        const exited = await startProcess();
        exited.kill("SIGKILL");
        await once(exited, "exit");
        await writeFile(path, JSON.stringify({ pid: exited.pid, token: "stopped-daemon" }), {
            mode: 0o600,
        });
        const [ctx, warnings] = capturingWarnings();

        const lock = await acquireHappyAgentStorageLock(ctx, path);

        expect(warnings).toEqual([
            `Removed the stale store lock ${path}: process ${String(exited.pid)} is no longer running.`,
        ]);
        await lock.release(createRootContext());
    });
});

/** A running program that is not Happy Agent. */
async function startProcess(): Promise<ChildProcess> {
    const child = spawn(
        process.execPath,
        ["--eval", 'process.stdout.write("ready\\n"); setInterval(() => undefined, 1_000);'],
        { stdio: ["ignore", "pipe", "ignore"] },
    );
    children.push(child);
    await once(child.stdout!, "data");
    return child;
}

function capturingWarnings(): [Context, string[]] {
    const warnings: string[] = [];
    const ctx = withLogger(createRootContext(), {
        trace: () => {},
        debug: () => {},
        info: () => {},
        warn: (_context, ...args) => {
            warnings.push(args.map(String).join(" "));
        },
        error: () => {},
        fatal: () => {},
    });
    return [ctx, warnings];
}

async function createTestDirectory(): Promise<string> {
    const scratch = resolve(import.meta.dirname, "../../../.context");
    await mkdir(scratch, { recursive: true });
    const directory = await mkdtemp(join(scratch, "happy-agent-lock-"));
    createdDirectories.add(directory);
    return directory;
}
