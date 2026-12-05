import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
    killDaemonFromPidFile,
    readDaemonPid,
    readRunningDaemon,
    removeDaemonPid,
    writeDaemonPid,
} from "../sources/lifecycle/daemonPid.js";

const temporaryDirectories: string[] = [];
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
        temporaryDirectories
            .splice(0)
            .map(async (path) => await rm(path, { force: true, recursive: true })),
    );
});

describe("daemon PID persistence", () => {
    it("atomically records one private PID and removes only its owner", async () => {
        const pidPath = await temporaryPidPath();

        await writeDaemonPid(pidPath, process.pid);

        expect(await readDaemonPid(pidPath)).toBe(process.pid);
        if (process.platform !== "win32") {
            expect((await stat(pidPath)).mode & 0o777).toBe(0o600);
        }
        await expect(removeDaemonPid(pidPath, process.pid + 1)).resolves.toBe(false);
        await expect(readDaemonPid(pidPath)).resolves.toBe(process.pid);
        await expect(removeDaemonPid(pidPath, process.pid)).resolves.toBe(true);
        await expect(readDaemonPid(pidPath)).resolves.toBeUndefined();
    });

    it("kills the persisted process and clears its PID file", async () => {
        const pidPath = await temporaryPidPath();
        const child = spawn(
            process.execPath,
            ["--eval", 'process.stdout.write("ready\\n"); setInterval(() => undefined, 1_000);'],
            { stdio: ["ignore", "pipe", "ignore"] },
        );
        let exited = false;
        child.once("exit", () => {
            exited = true;
        });

        try {
            await once(child.stdout!, "data");
            await writeDaemonPid(pidPath, child.pid!);

            await expect(killDaemonFromPidFile(pidPath)).resolves.toEqual({
                found: true,
                killed: true,
                pid: child.pid,
            });

            if (!exited) await once(child, "exit");
            if (process.platform === "win32") expect(child.exitCode).not.toBeNull();
            else expect(child.signalCode).toBe("SIGKILL");
            await expect(readDaemonPid(pidPath)).resolves.toBeUndefined();
        } finally {
            if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
            if (!exited) await once(child, "exit");
        }
    });

    it("never signals a program that the system later gave the daemon's process ID", async () => {
        const pidPath = await temporaryPidPath();
        const unrelated = await startProcess();
        await writeDaemonPid(pidPath, unrelated.pid!);
        // The daemon that wrote it stopped uncleanly days before its ID was reused.
        const writtenAt = new Date(Date.now() - 3 * DAY_MS);
        await utimes(pidPath, writtenAt, writtenAt);
        const lines: string[] = [];

        await expect(killDaemonFromPidFile(pidPath, (line) => lines.push(line))).resolves.toEqual({
            found: true,
            killed: false,
            pid: unrelated.pid,
        });

        expect(lines).toEqual([
            `Removed a stale daemon PID file: process ${String(unrelated.pid)} started after it was written, so it is not Happy Agent.`,
        ]);
        expect(unrelated.exitCode).toBeNull();
        expect(unrelated.signalCode).toBeNull();
        await expect(readDaemonPid(pidPath)).resolves.toBeUndefined();
    });

    it("reports the daemon that wrote the PID file as running, and nothing else", async () => {
        const pidPath = await temporaryPidPath();
        const daemon = await startProcess();
        await writeDaemonPid(pidPath, daemon.pid!);

        await expect(readRunningDaemon(pidPath)).resolves.toEqual({
            pid: daemon.pid,
            verified: true,
        });

        const writtenAt = new Date(Date.now() - 3 * DAY_MS);
        await utimes(pidPath, writtenAt, writtenAt);
        // Without a stale-file report the record is only judged, never removed.
        await expect(readRunningDaemon(pidPath)).resolves.toBeUndefined();
        await expect(readDaemonPid(pidPath)).resolves.toBe(daemon.pid);

        daemon.kill("SIGKILL");
        await once(daemon, "exit");
        await writeDaemonPid(pidPath, daemon.pid!);
        const lines: string[] = [];
        await expect(readRunningDaemon(pidPath, (line) => lines.push(line))).resolves.toBe(
            undefined,
        );
        // A file naming no process misleads nothing, so only kill removes it, as before.
        expect(lines).toEqual([]);
        await expect(killDaemonFromPidFile(pidPath)).resolves.toEqual({
            found: true,
            killed: false,
            pid: daemon.pid,
        });
        await expect(readDaemonPid(pidPath)).resolves.toBeUndefined();
    });

    it("rejects a malformed PID file instead of signaling an arbitrary process", async () => {
        const pidPath = await temporaryPidPath();
        await writeFile(pidPath, "not-a-pid\n");

        await expect(killDaemonFromPidFile(pidPath)).rejects.toThrow("PID file is invalid");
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

async function temporaryPidPath(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "happy-agent-daemon-pid-"));
    temporaryDirectories.push(root);
    return join(root, "daemon.pid");
}
