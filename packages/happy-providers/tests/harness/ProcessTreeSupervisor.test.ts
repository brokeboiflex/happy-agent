import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";

import { spawnHidden } from "@/core/hiddenChildProcess.js";
import {
    DEFAULT_STOP_GRACE_MS,
    inspectProcessTree,
    isProcessGroupAlive,
    stopTurnGracefully,
    terminateProcessTree,
    type ProcessTreeSnapshot,
} from "@/harness/ProcessTreeSupervisor.js";

const spawnedChildren: ChildProcess[] = [];
const spawnedGroups: number[] = [];
const spawnedPids: number[] = [];

function killPidBestEffort(pid: number | undefined): void {
    if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return;
    try {
        process.kill(pid, "SIGKILL");
    } catch {
        // Already exited.
    }
}

function killGroupBestEffort(pgid: number): void {
    if (process.platform === "win32" || !Number.isInteger(pgid) || pgid <= 0) return;
    try {
        process.kill(-pgid, "SIGKILL");
    } catch {
        // Already exited.
    }
}

function isPidAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException | undefined)?.code === "EPERM";
    }
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 3_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) return true;
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return predicate();
}

function createLineReader(child: ChildProcess): {
    nextLine: (prefix: string, timeoutMs?: number) => Promise<string>;
} {
    let buffer = "";
    const lines: string[] = [];
    const waiters: Array<{
        prefix: string;
        resolve: (line: string) => void;
        reject: (error: Error) => void;
        timer: NodeJS.Timeout;
    }> = [];

    const flush = (): void => {
        for (let i = waiters.length - 1; i >= 0; i--) {
            const waiter = waiters[i]!;
            const matchIdx = lines.findIndex((line) => line.startsWith(waiter.prefix));
            if (matchIdx !== -1) {
                const [matched] = lines.splice(matchIdx, 1);
                waiters.splice(i, 1);
                clearTimeout(waiter.timer);
                waiter.resolve(matched!);
            }
        }
    };

    child.stdout?.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        const parts = buffer.split("\n");
        buffer = parts.pop() ?? "";
        for (const part of parts) {
            const line = part.trim();
            if (line.length > 0) lines.push(line);
        }
        flush();
    });

    return {
        nextLine(prefix: string, timeoutMs = 5_000): Promise<string> {
            const existingIdx = lines.findIndex((line) => line.startsWith(prefix));
            if (existingIdx !== -1) {
                return Promise.resolve(lines.splice(existingIdx, 1)[0]!);
            }
            return new Promise<string>((resolve, reject) => {
                const timer = setTimeout(() => {
                    const idx = waiters.findIndex((w) => w.resolve === resolve);
                    if (idx !== -1) waiters.splice(idx, 1);
                    reject(
                        new Error(`Timed out waiting for stdout line starting with "${prefix}"`),
                    );
                }, timeoutMs);
                timer.unref();
                waiters.push({ prefix, resolve, reject, timer });
            });
        },
    };
}

function spawnDetachedNode(script: string): ChildProcess {
    const child = spawnHidden(process.execPath, ["-e", script], {
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
    });
    spawnedChildren.push(child);
    if (child.pid !== undefined) spawnedGroups.push(child.pid);
    return child;
}

function cleanSnapshot(
    rootPgid: number,
    overrides: Partial<ProcessTreeSnapshot> = {},
): ProcessTreeSnapshot {
    return {
        inspected: true,
        rootAlive: true,
        rootPgid,
        descendantPids: [],
        groups: [rootPgid],
        ...overrides,
    };
}

afterEach(() => {
    vi.useRealTimers();
    while (spawnedPids.length > 0) {
        killPidBestEffort(spawnedPids.pop()!);
    }
    while (spawnedGroups.length > 0) {
        killGroupBestEffort(spawnedGroups.pop()!);
    }
    while (spawnedChildren.length > 0) {
        const child = spawnedChildren.pop()!;
        killPidBestEffort(child.pid);
    }
});

describe("ProcessTreeSupervisor.stopTurnGracefully (unit)", () => {
    it("returns kept_warm when cancel settles cleanly, root is alive, no descendants remain, and pre-cancel non-root group exited", async () => {
        const cancel = vi.fn();
        const terminate = vi.fn();
        const isGroupAlive = vi.fn((group: number) => group !== 4100 && false);
        const inspect = vi
            .fn<() => ProcessTreeSnapshot>()
            .mockReturnValueOnce({
                inspected: true,
                rootAlive: true,
                rootPgid: 4000,
                descendantPids: [4100],
                groups: [4000, 4100],
            })
            .mockReturnValueOnce(cleanSnapshot(4000));

        const outcome = await stopTurnGracefully({
            cancel,
            waitPrompt: Promise.resolve({ stopReason: "cancelled" }),
            inspectProcessTree: inspect,
            isGroupAlive,
            terminate,
            graceMs: 500,
        });

        expect(outcome).toBe("kept_warm");
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(inspect).toHaveBeenCalledTimes(2);
        expect(isGroupAlive).toHaveBeenCalledWith(4100);
        expect(terminate).not.toHaveBeenCalled();
    });

    it("compares against rootPgid rather than rootPid when root is not its own process group leader", async () => {
        const terminate = vi.fn();
        const outcome = await stopTurnGracefully({
            cancel: () => undefined,
            waitPrompt: Promise.resolve(),
            getRootPid: () => 4050,
            inspectProcessTree: () => cleanSnapshot(3900),
            isGroupAlive: () => true,
            terminate,
            graceMs: 500,
        });

        expect(outcome).toBe("kept_warm");
        expect(terminate).not.toHaveBeenCalled();
    });

    it("fails closed (terminated) when snapshot is uninspectable (e.g. Windows or ps failure)", async () => {
        const terminate = vi.fn();
        const uninspectable: ProcessTreeSnapshot = {
            inspected: false,
            rootAlive: false,
            descendantPids: [],
            groups: [],
        };

        const outcome = await stopTurnGracefully({
            cancel: () => undefined,
            waitPrompt: Promise.resolve(),
            inspectProcessTree: () => uninspectable,
            terminate,
            graceMs: 500,
        });

        expect(outcome).toBe("terminated");
        expect(terminate).toHaveBeenCalledTimes(1);
        expect(terminate).toHaveBeenCalledWith([]);

        // Missing/invalid root PID also fails closed via default inspectProcessTree.
        expect(inspectProcessTree(undefined)).toEqual(uninspectable);
        expect(inspectProcessTree(0)).toEqual(uninspectable);
        expect(inspectProcessTree(-5)).toEqual(uninspectable);
    });

    it("fails closed (terminated) when graceMs is NaN, Infinity, -Infinity, or negative", async () => {
        for (const badGraceMs of [
            Number.NaN,
            Number.POSITIVE_INFINITY,
            Number.NEGATIVE_INFINITY,
            -1,
        ]) {
            const terminate = vi.fn();
            const outcome = await stopTurnGracefully({
                cancel: () => undefined,
                waitPrompt: Promise.resolve(),
                inspectProcessTree: () => cleanSnapshot(4200),
                isGroupAlive: () => false,
                terminate,
                graceMs: badGraceMs,
            });
            expect(outcome, `graceMs=${String(badGraceMs)}`).toBe("terminated");
            expect(terminate).toHaveBeenCalledWith([4200]);
        }
    });

    it("returns terminated when prompt hangs past graceMs and passes union of captured groups to terminate", async () => {
        vi.useFakeTimers();

        const cancel = vi.fn();
        const terminate = vi.fn();
        const neverSettles = new Promise<void>(() => undefined);
        const inspect = vi
            .fn<() => ProcessTreeSnapshot>()
            .mockReturnValueOnce({
                inspected: true,
                rootAlive: true,
                rootPgid: 5000,
                descendantPids: [5100],
                groups: [5000, 5100],
            })
            .mockReturnValueOnce({
                inspected: true,
                rootAlive: true,
                rootPgid: 5000,
                descendantPids: [5200],
                groups: [5000, 5200],
            });

        const pending = stopTurnGracefully({
            cancel,
            waitPrompt: neverSettles,
            inspectProcessTree: inspect,
            terminate,
            graceMs: DEFAULT_STOP_GRACE_MS,
        });

        await vi.advanceTimersByTimeAsync(DEFAULT_STOP_GRACE_MS);
        const outcome = await pending;

        expect(outcome).toBe("terminated");
        expect(cancel).toHaveBeenCalledTimes(1);
        expect(terminate).toHaveBeenCalledWith([5000, 5100, 5200]);
    });

    it("returns terminated when a same-PGID child lingers even though groups contains only rootPgid", async () => {
        const terminate = vi.fn();
        const outcome = await stopTurnGracefully({
            cancel: () => undefined,
            waitPrompt: Promise.resolve(),
            inspectProcessTree: () => ({
                inspected: true,
                rootAlive: true,
                rootPgid: 6000,
                descendantPids: [6001],
                groups: [6000],
            }),
            isGroupAlive: () => false,
            terminate,
            graceMs: 500,
        });

        expect(outcome).toBe("terminated");
        expect(terminate).toHaveBeenCalledWith([6000]);
    });

    it("keeps orphan check active even when custom getProcessGroups is supplied", async () => {
        const terminate = vi.fn();
        const isGroupAlive = vi.fn((group: number) => group === 7100);
        let extraCall = 0;

        const outcome = await stopTurnGracefully({
            cancel: () => undefined,
            waitPrompt: Promise.resolve(),
            inspectProcessTree: () => cleanSnapshot(7000),
            getProcessGroups: () => {
                extraCall += 1;
                return extraCall === 1 ? [7000, 7100] : [7000];
            },
            isGroupAlive,
            terminate,
            graceMs: 500,
        });

        expect(outcome).toBe("terminated");
        expect(isGroupAlive).toHaveBeenCalledWith(7100);
        expect(terminate).toHaveBeenCalledWith([7000, 7100]);
    });

    it("guards all caller callbacks against synchronous throws and fails closed cleanly", async () => {
        vi.useFakeTimers();

        // Async cancel rejection + clean prompt settle + clean tree -> kept_warm without unhandled rejection.
        const terminateWarm = vi.fn();
        expect(
            await stopTurnGracefully({
                cancel: async () => {
                    throw new Error("no active turn");
                },
                waitPrompt: Promise.resolve(),
                inspectProcessTree: () => cleanSnapshot(8000),
                isGroupAlive: () => false,
                terminate: terminateWarm,
                graceMs: 250,
            }),
        ).toBe("kept_warm");
        expect(terminateWarm).not.toHaveBeenCalled();

        // Throwing inspectProcessTree fails closed.
        const terminateInspectThrow = vi.fn();
        expect(
            await stopTurnGracefully({
                cancel: () => {
                    throw new Error("stdin closed");
                },
                waitPrompt: Promise.resolve(),
                inspectProcessTree: () => {
                    throw new Error("inspector crashed");
                },
                terminate: terminateInspectThrow,
                graceMs: 250,
            }),
        ).toBe("terminated");
        expect(terminateInspectThrow).toHaveBeenCalledTimes(1);

        // Throwing getProcessGroups fails closed.
        const terminateGroupsThrow = vi.fn();
        expect(
            await stopTurnGracefully({
                cancel: () => undefined,
                waitPrompt: Promise.resolve(),
                inspectProcessTree: () => cleanSnapshot(8200),
                getProcessGroups: () => {
                    throw new Error("groups failed");
                },
                isGroupAlive: () => false,
                terminate: terminateGroupsThrow,
                graceMs: 250,
            }),
        ).toBe("terminated");
        expect(terminateGroupsThrow).toHaveBeenCalledWith([8200]);

        // Throwing isGroupAlive fails closed.
        const terminateAliveThrow = vi.fn();
        expect(
            await stopTurnGracefully({
                cancel: () => undefined,
                waitPrompt: Promise.resolve(),
                inspectProcessTree: vi
                    .fn<() => ProcessTreeSnapshot>()
                    .mockReturnValueOnce({
                        inspected: true,
                        rootAlive: true,
                        rootPgid: 8300,
                        descendantPids: [8301],
                        groups: [8300, 8301],
                    })
                    .mockReturnValueOnce(cleanSnapshot(8300)),
                isGroupAlive: () => {
                    throw new Error("probe error");
                },
                terminate: terminateAliveThrow,
                graceMs: 250,
            }),
        ).toBe("terminated");
        expect(terminateAliveThrow).toHaveBeenCalledWith([8300, 8301]);

        // Throwing terminate still returns "terminated" without crashing.
        expect(
            await stopTurnGracefully({
                cancel: () => undefined,
                waitPrompt: Promise.reject(new Error("prompt failed")),
                inspectProcessTree: () => cleanSnapshot(8400),
                terminate: () => {
                    throw new Error("terminate failed");
                },
                graceMs: 250,
            }),
        ).toBe("terminated");
    });

    it("returns terminated when root process died during cancel and bounds waitExit by graceMs", async () => {
        vi.useFakeTimers();

        const terminate = vi.fn();
        const inspect = vi
            .fn<() => ProcessTreeSnapshot>()
            .mockReturnValueOnce(cleanSnapshot(9500))
            .mockReturnValueOnce({
                inspected: true,
                rootAlive: false,
                descendantPids: [],
                groups: [],
            });

        const pending = stopTurnGracefully({
            cancel: () => undefined,
            waitPrompt: Promise.resolve(),
            inspectProcessTree: inspect,
            terminate,
            waitExit: new Promise<void>(() => undefined),
            graceMs: 300,
        });

        await vi.advanceTimersByTimeAsync(300);
        expect(await pending).toBe("terminated");
        expect(terminate).toHaveBeenCalledWith([9500]);
    });

    it("fails closed when pre-cancel inspectProcessTree returns inspected: false even if post-cancel succeeds", async () => {
        const terminate = vi.fn();
        const inspect = vi
            .fn<() => ProcessTreeSnapshot>()
            .mockReturnValueOnce({
                inspected: false,
                rootAlive: false,
                descendantPids: [],
                groups: [],
            })
            .mockReturnValueOnce(cleanSnapshot(9600));

        const outcome = await stopTurnGracefully({
            cancel: () => undefined,
            waitPrompt: Promise.resolve(),
            inspectProcessTree: inspect,
            isGroupAlive: () => false,
            terminate,
            graceMs: 300,
        });

        expect(outcome).toBe("terminated");
        expect(terminate).toHaveBeenCalledTimes(1);
        expect(terminate).toHaveBeenCalledWith([9600]);
    });

    it("does not emit unhandledRejection when waitExit rejects early on either kept_warm or terminated path", async () => {
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown): void => {
            unhandled.push(reason);
        };
        process.on("unhandledRejection", onUnhandled);
        try {
            // Path 1: kept_warm while waitExit rejects asynchronously before waitPrompt settles.
            let resolveWarmPrompt!: () => void;
            let rejectWarmExit!: (error: Error) => void;
            const warmPrompt = new Promise<void>((resolve) => {
                resolveWarmPrompt = resolve;
            });
            const warmExit = new Promise<void>((_resolve, reject) => {
                rejectWarmExit = reject;
            });

            const warmRun = stopTurnGracefully({
                cancel: () => undefined,
                waitPrompt: warmPrompt,
                inspectProcessTree: () => cleanSnapshot(9700),
                isGroupAlive: () => false,
                terminate: vi.fn(),
                waitExit: warmExit,
                graceMs: 1_000,
            });

            rejectWarmExit(new Error("early exit rejection on warm path"));
            await new Promise((resolve) => setTimeout(resolve, 10));
            resolveWarmPrompt();
            expect(await warmRun).toBe("kept_warm");

            // Path 2: terminated while waitExit rejects asynchronously while waitPrompt is still pending.
            let rejectTermPrompt!: (error: Error) => void;
            let rejectTermExit!: (error: Error) => void;
            const termPrompt = new Promise<void>((_resolve, reject) => {
                rejectTermPrompt = reject;
            });
            const termExit = new Promise<void>((_resolve, reject) => {
                rejectTermExit = reject;
            });

            const termRun = stopTurnGracefully({
                cancel: () => undefined,
                waitPrompt: termPrompt,
                inspectProcessTree: () => cleanSnapshot(9800),
                terminate: vi.fn(),
                waitExit: termExit,
                graceMs: 1_000,
            });

            rejectTermExit(new Error("early exit rejection on terminated path"));
            await new Promise((resolve) => setTimeout(resolve, 10));
            rejectTermPrompt(new Error("prompt failed"));
            expect(await termRun).toBe("terminated");

            await new Promise((resolve) => setTimeout(resolve, 10));
            expect(unhandled).toEqual([]);
        } finally {
            process.removeListener("unhandledRejection", onUnhandled);
        }
    });
});

describe.skipIf(process.platform === "win32")(
    "ProcessTreeSupervisor.stopTurnGracefully (real POSIX processes)",
    () => {
        it("keeps a detached root process alive when its child exits cleanly on cancel", async () => {
            const root = spawnDetachedNode(`
                const { spawn } = require("node:child_process");
                const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
                    stdio: "ignore",
                });
                console.log("CHILD_READY " + child.pid);
                process.stdin.setEncoding("utf8");
                process.stdin.on("data", (chunk) => {
                    if (!chunk.includes("CANCEL")) return;
                    child.once("exit", () => console.log("CANCELLED"));
                    child.kill("SIGKILL");
                });
                setInterval(() => {}, 1000);
            `);
            const reader = createLineReader(root);
            const readyLine = await reader.nextLine("CHILD_READY ");
            const childPid = Number(readyLine.split(" ")[1]);
            expect(Number.isInteger(childPid) && childPid > 0).toBe(true);

            const before = inspectProcessTree(root.pid);
            expect(before.inspected).toBe(true);
            expect(before.rootAlive).toBe(true);
            expect(before.rootPgid).toBe(root.pid);
            expect(before.descendantPids).toContain(childPid);

            const terminate = vi.fn((groups: readonly number[]) =>
                terminateProcessTree(root, groups),
            );
            const waitPrompt = reader.nextLine("CANCELLED");

            const outcome = await stopTurnGracefully({
                cancel: () => {
                    root.stdin?.write("CANCEL\n");
                },
                waitPrompt,
                getRootPid: () => root.pid,
                terminate,
                graceMs: 3_000,
            });

            expect(outcome).toBe("kept_warm");
            expect(terminate).not.toHaveBeenCalled();

            const after = inspectProcessTree(root.pid);
            expect(after.inspected).toBe(true);
            expect(after.rootAlive).toBe(true);
            expect(after.descendantPids).toEqual([]);
        });

        it("terminates when a same-PGID child lingers after prompt settlement", async () => {
            const root = spawnDetachedNode(`
                const { spawn } = require("node:child_process");
                // Non-detached child shares root's exact PGID.
                const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
                    stdio: "ignore",
                });
                console.log("CHILD_READY " + child.pid);
                process.stdin.setEncoding("utf8");
                process.stdin.on("data", (chunk) => {
                    if (chunk.includes("CANCEL")) {
                        // Settle prompt without killing same-PGID child.
                        console.log("CANCELLED");
                    }
                });
                setInterval(() => {}, 1000);
            `);
            const reader = createLineReader(root);
            const readyLine = await reader.nextLine("CHILD_READY ");
            const childPid = Number(readyLine.split(" ")[1]);

            const before = inspectProcessTree(root.pid);
            expect(before.inspected).toBe(true);
            expect(before.rootAlive).toBe(true);
            expect(before.descendantPids).toContain(childPid);
            // Same-PGID child produces only the root PGID in `groups`.
            expect(before.groups).toEqual([root.pid]);

            const exited = new Promise<void>((resolve) => root.once("exit", () => resolve()));
            const terminate = vi.fn((groups: readonly number[]) =>
                terminateProcessTree(root, groups),
            );

            const outcome = await stopTurnGracefully({
                cancel: () => {
                    root.stdin?.write("CANCEL\n");
                },
                waitPrompt: reader.nextLine("CANCELLED"),
                getRootPid: () => root.pid,
                terminate,
                waitExit: exited,
                graceMs: 3_000,
            });

            expect(outcome).toBe("terminated");
            expect(terminate).toHaveBeenCalledTimes(1);
            expect(await waitForCondition(() => !isPidAlive(childPid))).toBe(true);
            expect(await waitForCondition(() => !isPidAlive(root.pid!))).toBe(true);
        });

        it("terminates both root and orphaned detached grandchild PGID when grandchild lingers", async () => {
            const root = spawnDetachedNode(`
                const { spawn } = require("node:child_process");
                const mid = spawn(
                    process.execPath,
                    [
                        "-e",
                        \`
                            const { spawn } = require("node:child_process");
                            const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
                                detached: true,
                                stdio: "ignore",
                            });
                            grand.unref();
                            console.log("ORPHAN_READY " + grand.pid);
                            process.stdin.resume();
                            process.stdin.on("data", () => process.exit(0));
                        \`,
                    ],
                    { stdio: ["pipe", "pipe", "pipe"] },
                );
                mid.stdout.setEncoding("utf8");
                mid.stdout.on("data", (d) => process.stdout.write(d));
                process.stdin.setEncoding("utf8");
                process.stdin.on("data", (chunk) => {
                    if (!chunk.includes("CANCEL")) return;
                    // Intermediate child exits, reparenting detached grandchild to PID 1.
                    mid.once("exit", () => console.log("CANCELLED"));
                    mid.stdin.write("EXIT\\n");
                });
                setInterval(() => {}, 1000);
            `);
            const reader = createLineReader(root);
            const orphanLine = await reader.nextLine("ORPHAN_READY ");
            const grandchildPid = Number(orphanLine.split(" ")[1]);
            expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
            spawnedGroups.push(grandchildPid);

            // Confirm grandchild is initially in root's captured process groups under its own PGID.
            const before = inspectProcessTree(root.pid);
            expect(before.inspected).toBe(true);
            expect(before.groups).toContain(root.pid);
            expect(before.groups).toContain(grandchildPid);

            const exited = new Promise<void>((resolve) => root.once("exit", () => resolve()));
            const terminate = vi.fn((groups: readonly number[]) =>
                terminateProcessTree(root, groups),
            );

            const outcome = await stopTurnGracefully({
                cancel: () => {
                    root.stdin?.write("CANCEL\n");
                },
                waitPrompt: reader.nextLine("CANCELLED"),
                getRootPid: () => root.pid,
                terminate,
                waitExit: exited,
                graceMs: 3_000,
            });

            expect(outcome).toBe("terminated");
            expect(terminate).toHaveBeenCalledTimes(1);
            expect(terminate.mock.calls[0]?.[0]).toEqual(
                expect.arrayContaining([root.pid, grandchildPid]),
            );
            expect(await waitForCondition(() => !isProcessGroupAlive(grandchildPid))).toBe(true);
            expect(await waitForCondition(() => !isPidAlive(root.pid!))).toBe(true);
        });

        it("terminates when a backgrounded subshell child is reparented to PID 1 while remaining in the detached root's PGID", async () => {
            const root = spawnDetachedNode(`
                const { spawn } = require("node:child_process");
                // Spawn /bin/sh which backgrounds a sleep in the root's PGID and exits immediately,
                // reparenting the background sleep to PID 1 while keeping pgid === root.pid.
                const sh = spawn("/bin/sh", ["-c", "sleep 30 >/dev/null 2>&1 & echo BG_READY $!"], {
                    stdio: ["ignore", "pipe", "ignore"],
                });
                sh.stdout.setEncoding("utf8");
                sh.stdout.on("data", (d) => process.stdout.write(d));
                sh.once("exit", () => console.log("SH_EXITED"));
                process.stdin.setEncoding("utf8");
                process.stdin.on("data", (chunk) => {
                    if (chunk.includes("CANCEL")) {
                        console.log("CANCELLED");
                    }
                });
                setInterval(() => {}, 1000);
            `);
            const reader = createLineReader(root);
            const readyLine = await reader.nextLine("BG_READY ");
            const bgPid = Number(readyLine.split(" ")[1]);
            expect(Number.isInteger(bgPid) && bgPid > 0).toBe(true);
            spawnedPids.push(bgPid);
            await reader.nextLine("SH_EXITED");

            // Even after /bin/sh exited and reparented sleep to PID 1, inspectProcessTree finds it
            // via membership in root's detached process group.
            const before = inspectProcessTree(root.pid);
            expect(before.inspected).toBe(true);
            expect(before.rootAlive).toBe(true);
            expect(before.rootPgid).toBe(root.pid);
            expect(before.descendantPids).toContain(bgPid);

            const exited = new Promise<void>((resolve) => root.once("exit", () => resolve()));
            const terminate = vi.fn((groups: readonly number[]) =>
                terminateProcessTree(root, groups),
            );

            const outcome = await stopTurnGracefully({
                cancel: () => {
                    root.stdin?.write("CANCEL\n");
                },
                waitPrompt: reader.nextLine("CANCELLED"),
                getRootPid: () => root.pid,
                terminate,
                waitExit: exited,
                graceMs: 3_000,
            });

            expect(outcome).toBe("terminated");
            expect(terminate).toHaveBeenCalledTimes(1);
            expect(await waitForCondition(() => !isPidAlive(bgPid))).toBe(true);
            expect(await waitForCondition(() => !isPidAlive(root.pid!))).toBe(true);
        });
    },
);
