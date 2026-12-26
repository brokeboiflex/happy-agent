import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { hookRunFailure, type HookCommand } from "../sources/index.js";
import { HookFileReader, HookProcesses } from "../sources/node/index.js";

const posix = process.platform !== "win32";
let folder: string;
beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "happy-hooks-"));
});
afterEach(() => rm(folder, { force: true, recursive: true }));

const hook = (command: string, timeoutSeconds = 10): HookCommand => ({
    id: command,
    command,
    timeoutSeconds,
    async: false,
    onFailure: "continue",
});
const options = () => ({
    cwd: folder,
    environment: process.env,
    input: { hook_event_name: "Failed" },
    stdout: "read" as const,
});

describe.runIf(posix)("HookProcesses", () => {
    it("gives the event on stdin and returns what the command printed", async () => {
        const run = await new HookProcesses().run(hook("cat"), options());
        expect(run).toEqual({ exitCode: 0, stdout: '{"hook_event_name":"Failed"}', stderr: "" });
        expect(hookRunFailure(run)).toBeUndefined();
    });

    it("says why a command failed", async () => {
        const processes = new HookProcesses();
        const failure = async (command: HookCommand) =>
            hookRunFailure(await processes.run(command, options()));
        expect(await failure(hook("echo no >&2; exit 3"))).toBe("exited with code 3: no");
        expect(await failure(hook("sleep 30 & wait", 0.2))).toBe("timed out after 0.2 seconds");
        expect(await failure({ ...hook("/no/such/program"), args: [] })).toContain(
            "could not start: ",
        );
    });

    it("ends what still runs on close, except a command that may outlive the program", async () => {
        const processes = new HookProcesses();
        const ended = processes.run(hook("sleep 30"), options());
        const outlived = processes.run(hook("sleep 0.5; echo done > outlived"), {
            ...options(),
            outlives: true,
        });
        processes.close();
        expect(hookRunFailure(await ended)).toBe("was killed before it finished");
        await outlived;
        expect(await readFile(join(folder, "outlived"), "utf8")).toBe("done\n");
    });
});

describe.runIf(posix)("a process a hook leaves behind", () => {
    // A process in its own group is out of reach of the kill, and keeps the output open.
    const escaped = `${JSON.stringify(process.execPath)} -e 'require("child_process").spawn("sleep", ["6"], { detached: true, stdio: "inherit" }).unref()'`;

    it("cannot hold a run past its time, or undo what the hook answered", async () => {
        const started = Date.now();
        const run = await new HookProcesses().run(
            hook(`echo no; ${escaped}; exit 2`, 1),
            options(),
        );
        expect(run).toEqual({ exitCode: 2, stdout: "no\n", stderr: "" });
        expect(Date.now() - started).toBeLessThan(4_000);
    });

    it("is not waited for when nothing reads the output", async () => {
        const started = Date.now();
        const run = await new HookProcesses().run(hook("sleep 6 & exit 0"), {
            ...options(),
            stdout: "ignored",
        });
        expect(hookRunFailure(run)).toBeUndefined();
        expect(Date.now() - started).toBeLessThan(4_000);
    });
});

describe("HookFileReader", () => {
    const read = async (reader: HookFileReader, path: string) => {
        const reports: string[] = [];
        const parsed = await reader.read(
            path,
            (text) => ({ warnings: ["w"], value: JSON.parse(text) as unknown }),
            (message) => reports.push(message),
        );
        return { value: parsed?.value, reports };
    };

    it("reports a file once per version, without quoting it", async () => {
        const path = join(folder, "hooks.json");
        const reader = new HookFileReader();
        expect(await read(reader, path)).toEqual({ value: undefined, reports: [] });
        await writeFile(path, "1");
        expect(await read(reader, path)).toEqual({ value: 1, reports: ["w"] });
        expect(await read(reader, path)).toEqual({ value: 1, reports: [] });
        await writeFile(path, '{"token": secret}');
        const skipped = `Hooks in ${path} were skipped: it is not valid JSON.`;
        expect(await read(reader, path)).toEqual({ value: undefined, reports: [skipped] });
        expect(await read(reader, path)).toEqual({ value: undefined, reports: [] });
    });

    it.runIf(posix)("refuses a FIFO without waiting for a writer", async () => {
        const path = join(folder, "hooks.json");
        execFileSync("mkfifo", [path]);
        expect((await read(new HookFileReader(), path)).reports).toEqual([
            `Hooks in ${path} were skipped: it is not a regular file.`,
        ]);
    });
});
