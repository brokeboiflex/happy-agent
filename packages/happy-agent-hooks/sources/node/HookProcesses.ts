import type { ChildProcess } from "node:child_process";

import type { HookRun } from "../hookRun.js";
import type { HookCommand } from "../hookTable.js";
import { spawnHidden } from "./hiddenChildProcess.js";

/** Bytes of stdout and of stderr kept from one run; the rest is read and dropped. */
const MAX_OUTPUT_BYTES = 1024 * 1024;

/** How long a killed command's output is waited for: a process that left its group may hold it. */
const KILLED_GRACE_MS = 1_000;

/** How long the last words of a command that exited are waited for when its output is ignored. */
const EXITED_GRACE_MS = 250;

export interface HookProcessOptions {
    readonly cwd: string;
    readonly environment: NodeJS.ProcessEnv;
    /** What the command reads on stdin, as JSON. */
    readonly input: Readonly<Record<string, unknown>>;
    /**
     * Whether anything reads what the command prints. When it is read, a run ends once all of it
     * is in, so a process left in the background holding it is waited for; when it is ignored, a
     * run ends when the command itself does, and what it left behind is neither waited for nor
     * ended.
     */
    readonly stdout: "read" | "ignored";
    /**
     * It may outlive this program: it is not ended by `close`, and does not keep it running.
     * Windows still ends it with this program, so wait a moment for it before exiting there.
     */
    readonly outlives?: boolean;
}

/**
 * Runs hook commands the way Claude Code and Codex do: the shell form through `/bin/sh -c`
 * (`%COMSPEC% /d /s /c` on Windows, where Codex's `commandWindows` replaces `command`), or the
 * exec form with `args` and no shell. The event's JSON goes to stdin. On macOS and Linux a
 * command leads its own process group, so a timeout ends everything it started; Windows ends the
 * tree with `taskkill /T`.
 */
export class HookProcesses {
    /** Commands `close` would end, and how. */
    readonly #running = new Map<ChildProcess, () => void>();

    /** Never rejects because of the command, and settles soon after its time is up. */
    run(hook: HookCommand, options: HookProcessOptions): Promise<HookRun> {
        const windows = process.platform === "win32";
        const outlives = options.outlives === true;
        const command = windows ? (hook.commandWindows ?? hook.command) : hook.command;
        return new Promise((resolve) => {
            const stdout = boundedCollector();
            const stderr = boundedCollector();
            let broken: string | undefined;
            let exited: number | null | undefined;
            let timer: NodeJS.Timeout | undefined;
            const settle = (exitCode: number | null): void => {
                clearTimeout(timer);
                resolve({
                    exitCode,
                    stdout: stdout.text(),
                    stderr: stderr.text(),
                    ...(broken === undefined ? {} : { broken }),
                });
            };
            let child: ChildProcess;
            try {
                child = spawnHidden(command, hook.args === undefined ? [] : [...hook.args], {
                    cwd: options.cwd,
                    env: options.environment,
                    shell: hook.args === undefined,
                    stdio: [
                        "pipe",
                        options.stdout === "read" ? "pipe" : "ignore",
                        // A pipe nobody is left to read would end a command that outlives this.
                        outlives ? "ignore" : "pipe",
                    ],
                    detached: !windows,
                });
            } catch (error) {
                broken = `could not start: ${messageOf(error)}`;
                settle(null);
                return;
            }
            const finish = (exitCode: number | null): void => {
                this.#running.delete(child);
                settle(exitCode);
            };
            /** Settles after a moment even when something still holds the output. */
            const finishWithin = (ms: number, exitCode: number | null): void => {
                clearTimeout(timer);
                timer = setTimeout(() => finish(exitCode), ms);
            };
            const kill = (): void => {
                killTree(child);
                finishWithin(KILLED_GRACE_MS, exited ?? null);
            };
            if (outlives) child.unref();
            else this.#running.set(child, kill);
            child.stdout?.on("data", stdout.push);
            child.stderr?.on("data", stderr.push);
            // A hook that never reads its input closes the pipe early; that is not a failure.
            child.stdin?.on("error", () => undefined);
            child.stdin?.end(JSON.stringify(options.input));
            timer = setTimeout(() => {
                // Once the command has exited only what it left behind is late; its answer stands.
                if (exited === undefined)
                    broken = `timed out after ${String(hook.timeoutSeconds)} seconds`;
                kill();
            }, hook.timeoutSeconds * 1000);
            if (outlives) timer.unref();
            child.once("error", (error) => {
                broken ??= `could not start: ${error.message}`;
                killTree(child);
                finish(null);
            });
            // `close` waits for stdio to drain, so output written just before exit is kept.
            child.once("close", finish);
            child.once("exit", (exitCode) => {
                exited = exitCode;
                if (options.stdout === "ignored") finishWithin(EXITED_GRACE_MS, exitCode);
            });
        });
    }

    /** Ends every command still running, and everything each one started. */
    close(): void {
        for (const kill of this.#running.values()) kill();
        this.#running.clear();
    }
}

function killTree(child: ChildProcess): void {
    const pid = child.pid;
    if (pid === undefined) return;
    if (process.platform === "win32") {
        try {
            const killer = spawnHidden("taskkill", ["/pid", String(pid), "/T", "/F"], {
                stdio: "ignore",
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

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
