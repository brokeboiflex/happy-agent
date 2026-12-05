import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";

import { afterEach, describe, expect, it } from "vitest";

import { recordedProcessState } from "../../sources/runtime/recordedProcess.js";

const children: ChildProcess[] = [];

afterEach(async () => {
    for (const child of children.splice(0)) {
        if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
            await once(child, "exit");
        }
    }
});

/*
 * Process IDs identify a process only while it runs; once it ends, the system may give the same
 * ID to a new process, and that process's creation time tells the two apart
 * (https://learn.microsoft.com/en-us/windows/win32/cimwin32prov/win32-process).
 */
describe("recordedProcessState", () => {
    it("recognizes the process that wrote a record after it started", async () => {
        const writer = await startProcess();
        const writtenAt = Date.now();

        expect(await recordedProcessState(writer.pid!, writtenAt)).toBe("running");
        expect(await recordedProcessState(process.pid, Date.now())).toBe("running");
    });

    it("recognizes a record written long after its process started", async () => {
        // A daemon writes its PID once, then runs for days. This worker started before the test.
        expect(await recordedProcessState(process.pid, Date.now() + 30 * 24 * 3_600_000)).toBe(
            "running",
        );
    });

    it("rejects a process that started after the record was written", async () => {
        const before = Date.now();
        const later = await startProcess();

        // A record from a minute before this process started cannot be its own.
        expect(await recordedProcessState(later.pid!, before - 60_000)).toBe("reused");
        // Nor can one from days before, the way a recycled ID meets a stale file.
        expect(await recordedProcessState(later.pid!, before - 3 * 24 * 3_600_000)).toBe("reused");
    });

    it("reports a process that has exited", async () => {
        const ended = await startProcess();
        const writtenAt = Date.now();
        ended.kill("SIGKILL");
        await once(ended, "exit");

        expect(await recordedProcessState(ended.pid!, writtenAt)).toBe("exited");
    });
});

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
