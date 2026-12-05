import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { createGymHome, type GymHome } from "@slopus/happy-agent-gym";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

/**
 * A daemon that stopped uncleanly leaves `daemon.pid`, `agent.lock` and `auto-agent.lock` naming
 * its process ID, and the system later gives that ID to an unrelated program. On a real Mac it
 * went to Metal's shader compiler service. `stop` then reported that unrelated program as a daemon
 * that was not responding and told the person to kill it, and `start` failed because the store
 * still looked owned. A process that started after a record was written cannot have written it:
 * `start`, `stop` and `kill` must clear such records and leave the program running, while a
 * daemon that really runs is still recognized.
 *
 * The real CLI, crash supervisor, and daemon run as separate processes in a throwaway Happy home.
 * The executable is `HAPPY_AGENT_RELOAD_GYM_BINARY` when set, else the locally compiled binary
 * (`pnpm --filter @slopus/happy-agent build:bun`) when present. Otherwise a private copy of Bun
 * named `happy-agent-gym` runs the built CLI.
 */
const PACKAGE = resolve(import.meta.dirname, "../../happy-agent");
const COMPILED = join(PACKAGE, "dist", "bin", `happy-agent-${process.platform}-${process.arch}`);
let COMMAND: readonly string[] =
    process.env.HAPPY_AGENT_RELOAD_GYM_BINARY !== undefined
        ? [resolve(process.env.HAPPY_AGENT_RELOAD_GYM_BINARY)]
        : existsSync(COMPILED)
          ? [COMPILED]
          : [];

let launcherDirectory: string | undefined;
beforeAll(async () => {
    if (process.platform === "win32" || COMMAND.length > 0) return;
    launcherDirectory = join(
        PACKAGE,
        "..",
        "..",
        ".local",
        `reused-pid-launcher-${String(process.pid)}`,
    );
    await mkdir(launcherDirectory, { recursive: true });
    const executable = join(launcherDirectory, "happy-agent-gym");
    await copyFile(process.execPath, executable);
    COMMAND = [executable, join(PACKAGE, "dist", "cli.js")];
}, 60_000);

afterAll(async () => {
    if (launcherDirectory) await rm(launcherDirectory, { recursive: true, force: true });
});

const DAY_MS = 24 * 60 * 60 * 1_000;
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
}, 60_000);

describe.skipIf(process.platform === "win32")("happy-agent after its process ID was reused", () => {
    it("starts, stops and kills without touching the program that now has the ID", async () => {
        const world = await installation();
        const unrelated = await startUnrelatedProgram();
        const pid = unrelated.pid!;
        const stale = `Removed a stale daemon PID file: process ${String(pid)} started after it was written, so it is not Happy Agent.`;

        await world.leaveRecordsOfAStoppedDaemon(pid);
        const stopped = await world.cli(["stop"]);
        expect(stopped.code, stopped.output).toBe(0);
        expect(stopped.output).toContain(stale);
        expect(stopped.output).toContain("Daemon is not running.");
        expect(stopped.output).not.toContain("is running but not responding");
        expect(isRunning(pid)).toBe(true);
        expect(existsSync(world.pidPath)).toBe(false);

        await world.leaveRecordsOfAStoppedDaemon(pid);
        const killed = await world.cli(["kill"]);
        expect(killed.code, killed.output).toBe(0);
        expect(killed.output).toContain(stale);
        expect(killed.output).toContain("Daemon is not running.");
        expect(isRunning(pid)).toBe(true);

        await world.leaveRecordsOfAStoppedDaemon(pid);
        const status = await world.cli(["status"]);
        expect(status.output).toContain("Daemon is not running.");

        const started = await world.cli(["start"]);
        expect(started.code, started.output).toBe(0);
        const daemon = await world.daemonPid();
        expect(daemon).not.toBe(pid);
        expect(isRunning(pid)).toBe(true);
        // The new daemon took the store over from the stale lock and says so in its log.
        expect(JSON.parse(await readFile(world.lockPath, "utf8"))).toMatchObject({ pid: daemon });
        await expect
            .poll(async () => await readFile(world.runtimeLogPath, "utf8").catch(() => ""))
            .toContain(
                `Removed the stale store lock ${world.lockPath}: process ${String(pid)} started after it was written, so it is not Happy Agent.`,
            );

        // A daemon that really runs is still recognized when it cannot be reached.
        await rename(world.tokenPath, `${world.tokenPath}.aside`);
        const unreachable = await world.cli(["stop"]);
        expect(unreachable.code, unreachable.output).not.toBe(0);
        expect(unreachable.output).toContain(
            `Daemon process ${String(daemon)} is running but not responding.`,
        );
        expect((await world.cli(["status"])).output).toContain(
            `Daemon process ${String(daemon)} is running but not responding.`,
        );
        expect(isRunning(daemon)).toBe(true);
        await rename(`${world.tokenPath}.aside`, world.tokenPath);

        const killedDaemon = await world.cli(["kill"]);
        expect(killedDaemon.code, killedDaemon.output).toBe(0);
        expect(killedDaemon.output).toContain(`Daemon process ${String(daemon)} was killed.`);
        expect(isRunning(daemon)).toBe(false);
        expect(isRunning(pid)).toBe(true);
    }, 180_000);
});

/** A program that is not Happy Agent, started after the records it will be named in. */
async function startUnrelatedProgram(): Promise<ChildProcess> {
    const child = spawn("/bin/sleep", ["300"], { stdio: "ignore" });
    cleanups.push(async () => {
        child.kill("SIGKILL");
    });
    await new Promise<void>((done, fail) => {
        child.once("spawn", () => done());
        child.once("error", fail);
    });
    return child;
}

function isRunning(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

/** One isolated installation with the CLI pointed at it. */
async function installation() {
    const home = await createGymHome();
    cleanups.push(async () => await home.remove());
    await mkdir(join(home.root, "home"));
    await mkdir(join(home.root, "claude"));
    await writeFile(
        join(
            home.publicHomePath,
            process.platform === "darwin" ? "Config" : "config",
            "happy.toml",
        ),
        [
            "[providers]",
            "default_enable = false",
            "",
            "[providers.claude]",
            "enabled = true",
            `config_dir = ${JSON.stringify(join(home.root, "claude"))}`,
            'include_models = ["anthropic/opus-5"]',
            "",
        ].join("\n"),
    );
    const environment = isolatedEnvironment(home);
    const cli = (args: readonly string[]) => runCli(args, environment);
    // Stop exactly this home's daemon, whatever state a failed scenario left it in.
    cleanups.push(async () => {
        await cli(["kill"]);
    });
    const agentDirectory = join(home.happyHome, "agent");
    const pidPath = join(agentDirectory, "daemon.pid");
    const lockPath = join(agentDirectory, "agent.lock");
    const autoLockPath = join(agentDirectory, "auto-agent.lock");
    return {
        cli,
        daemonPid: async () => Number((await readFile(pidPath, "utf8")).trim()),
        /** What a daemon that stopped uncleanly days ago leaves behind, naming `pid`. */
        leaveRecordsOfAStoppedDaemon: async (pid: number) => {
            await mkdir(agentDirectory, { recursive: true, mode: 0o700 });
            await writeFile(pidPath, `${String(pid)}\n`, { mode: 0o600 });
            const lock = JSON.stringify({ pid, token: randomUUID() });
            await writeFile(lockPath, lock, { mode: 0o600 });
            await writeFile(autoLockPath, lock, { mode: 0o600 });
            const writtenAt = new Date(Date.now() - 5 * DAY_MS);
            for (const path of [pidPath, lockPath, autoLockPath]) {
                await utimes(path, writtenAt, writtenAt);
            }
        },
        lockPath,
        pidPath,
        /** The structured runtime log. */
        runtimeLogPath: join(agentDirectory, "observation", "agent.log"),
        tokenPath: join(agentDirectory, "token"),
    };
}

function isolatedEnvironment(home: GymHome): NodeJS.ProcessEnv {
    const environment: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
        // Nothing that names another installation or a real account reaches the CLI.
        if (/^(HAPPY_|ANTHROPIC_|CLAUDE_|CODEX_|OPENAI_|XAI_|GROK_)/u.test(key)) continue;
        environment[key] = value;
    }
    return {
        ...environment,
        GIT_CEILING_DIRECTORIES: resolve(home.root, "..", ".."),
        HAPPY_AGENT_PROJECTS_DIRECTORY: join(home.root, "projects"),
        HAPPY_AGENT_WORKSPACES_DIRECTORY: join(home.root, "workspaces"),
        // Nothing here runs inference; the seam only keeps real accounts out of reach.
        HAPPY_GYM_INFERENCE_URL: "http://127.0.0.1:9/unused",
        HAPPY_GYM_TOKEN: "unused",
        HAPPY_HOME_DIR: home.happyHome,
        HOME: join(home.root, "home"),
    };
}

function runCli(
    args: readonly string[],
    environment: NodeJS.ProcessEnv,
): Promise<{ readonly code: number | null; readonly output: string }> {
    const home = environment.HAPPY_HOME_DIR;
    if (home === undefined || home === resolve(process.env.HOME ?? "", ".happy")) {
        throw new Error("This gym only runs the CLI against its own throwaway home.");
    }
    return new Promise((done, fail) => {
        const [executable, ...prefix] = COMMAND;
        const child = spawn(executable!, [...prefix, ...args], {
            cwd: environment.HOME,
            env: environment,
            stdio: ["ignore", "pipe", "pipe"],
        });
        let output = "";
        child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
        child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
        child.once("error", fail);
        child.once("exit", (code) => done({ code, output }));
    });
}
