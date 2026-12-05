import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
    isDaemonSupervisorRunning,
    standDownDaemonSupervisor,
} from "../sources/lifecycle/daemonSupervisorControl.js";
import {
    daemonSupervisorStatePath,
    writeDaemonSupervisorState,
    type DaemonSupervisorState,
} from "../sources/lifecycle/daemonSupervisorState.js";

const DAY_MS = 24 * 60 * 60 * 1_000;
const directories: string[] = [];
const children: ChildProcess[] = [];

afterEach(async () => {
    for (const child of children.splice(0)) {
        if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
            await once(child, "exit");
        }
    }
    await Promise.all(
        directories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
    );
});

describe("a supervisor state without the supervisor's identity", () => {
    it("names the supervisor only when its process started before it published the state", async () => {
        const supervisor = await startProcess();
        const published = state(supervisor.pid!, new Date());

        expect(await isDaemonSupervisorRunning(published)).toBe(true);
    });

    it("leaves a program that later received the supervisor's process ID alone", async () => {
        const directory = await mkdtemp(join(tmpdir(), "happy-agent-supervisor-control-"));
        directories.push(directory);
        const unrelated = await startProcess();
        const stale = state(unrelated.pid!, new Date(Date.now() - 3 * DAY_MS));
        await writeDaemonSupervisorState(daemonSupervisorStatePath(directory), stale);

        expect(await isDaemonSupervisorRunning(stale)).toBe(false);
        await expect(standDownDaemonSupervisor(directory)).resolves.toBeUndefined();
        expect(unrelated.exitCode).toBeNull();
        expect(unrelated.signalCode).toBeNull();
    });
});

function state(supervisorPid: number, updatedAt: Date): DaemonSupervisorState {
    return {
        version: 1,
        instance: "supervisor-without-identity",
        supervisorPid,
        phase: "running",
        restarts: 0,
        quickFailures: 0,
        updatedAt: updatedAt.toISOString(),
    };
}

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
