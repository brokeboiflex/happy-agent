import { spawn, type ChildProcess } from "node:child_process";

import type { HookCommandHandler } from "../HookConfiguration.js";

/** Bytes of stdout and of stderr kept from one run; the rest is read and dropped. */
const MAX_OUTPUT_BYTES = 1024 * 1024;

export interface HookCommandRun {
    readonly exitCode: number | null;
    readonly stdout: string;
    readonly stderr: string;
    readonly timedOut: boolean;
    /** Why the command could not be started at all. */
    readonly spawnError?: string;
    readonly durationMs: number;
}

export interface HookCommandOptions {
    readonly cwd: string;
    readonly environment: NodeJS.ProcessEnv;
    /** The JSON written to the command's stdin, which is then closed. */
    readonly input: string;
    /** Children still running when the module closes, so shutdown can end them. */
    readonly running: Set<ChildProcess>;
}

/**
 * Runs one hook command the way Claude Code and Codex do: the shell form through `/bin/sh -c`
 * (`%COMSPEC% /d /s /c` on Windows, where Codex's `commandWindows` replaces `command`), or the
 * exec form with `args` and no shell. The event's JSON goes to stdin. On macOS and Linux the
 * command leads its own process group, so a timeout ends everything it started; Windows ends
 * the tree with `taskkill /T`.
 */
export function runHookCommand(
    handler: HookCommandHandler,
    options: HookCommandOptions,
): Promise<HookCommandRun> {
    const started = Date.now();
    const windows = process.platform === "win32";
    const command = windows ? (handler.commandWindows ?? handler.command) : handler.command;
    return new Promise((resolve) => {
        let child: ChildProcess;
        try {
            child = spawn(command, handler.args === undefined ? [] : [...handler.args], {
                cwd: options.cwd,
                env: options.environment,
                shell: handler.args === undefined,
                stdio: ["pipe", "pipe", "pipe"],
                detached: !windows,
                windowsHide: true,
            });
        } catch (error) {
            resolve({
                exitCode: null,
                stdout: "",
                stderr: "",
                timedOut: false,
                spawnError: error instanceof Error ? error.message : String(error),
                durationMs: Date.now() - started,
            });
            return;
        }
        options.running.add(child);
        const stdout = boundedCollector();
        const stderr = boundedCollector();
        child.stdout?.on("data", stdout.push);
        child.stderr?.on("data", stderr.push);
        // A hook that never reads its input closes the pipe early; that is not a failure.
        child.stdin?.on("error", () => undefined);
        child.stdin?.end(options.input);
        let timedOut = false;
        let settled = false;
        const timer = setTimeout(() => {
            timedOut = true;
            killHookTree(child);
        }, handler.timeoutSeconds * 1000);
        const finish = (exitCode: number | null, spawnError?: string): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            options.running.delete(child);
            resolve({
                exitCode,
                stdout: stdout.text(),
                stderr: stderr.text(),
                timedOut,
                ...(spawnError === undefined ? {} : { spawnError }),
                durationMs: Date.now() - started,
            });
        };
        child.once("error", (error) => {
            killHookTree(child);
            finish(null, error.message);
        });
        // `close` waits for stdio to drain, so output written just before exit is kept.
        child.once("close", (code) => finish(code));
    });
}

/** Ends a hook command and everything it started. */
export function killHookTree(child: ChildProcess): void {
    const pid = child.pid;
    if (pid === undefined) return;
    if (process.platform === "win32") {
        try {
            const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
                stdio: "ignore",
                windowsHide: true,
            });
            killer.on("error", () => undefined);
        } catch {
            // Already gone.
        }
        return;
    }
    try {
        process.kill(-pid, "SIGKILL");
    } catch {
        try {
            child.kill("SIGKILL");
        } catch {
            // Already gone.
        }
    }
}

function boundedCollector(): { push: (chunk: Buffer) => void; text: () => string } {
    const chunks: Buffer[] = [];
    let bytes = 0;
    return {
        push: (chunk: Buffer) => {
            if (bytes >= MAX_OUTPUT_BYTES) return;
            const kept = chunk.subarray(0, MAX_OUTPUT_BYTES - bytes);
            chunks.push(kept);
            bytes += kept.length;
        },
        text: () => Buffer.concat(chunks).toString("utf8"),
    };
}
