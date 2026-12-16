import { execFileSyncHidden } from "@/core/hiddenChildProcess.js";
import { processTreeGroups, terminateProcessTree } from "@/protocol/acp/impl/processTree.js";

/** Default grace period for a cancelled turn to settle (and for a terminated tree to exit). */
export const DEFAULT_STOP_GRACE_MS = 2_000;

/** Outcome of `stopTurnGracefully()`. */
export type StopTurnOutcome = "kept_warm" | "terminated";

/** Point-in-time snapshot of a root process and its live descendants. */
export interface ProcessTreeSnapshot {
    /** Whether the OS process table could actually be inspected (`false` on Windows or `ps` failure). */
    readonly inspected: boolean;
    /** Whether the adapter root PID itself is still alive in the snapshot. */
    readonly rootAlive: boolean;
    /** Process group ID of the adapter root process when alive and known. */
    readonly rootPgid?: number;
    /** All live descendant PIDs below the adapter root, including same-PGID children. */
    readonly descendantPids: readonly number[];
    /** Process group IDs of the root and all descendants (excluding the daemon's own group). */
    readonly groups: readonly number[];
}

const UNINSPECTED_SNAPSHOT: ProcessTreeSnapshot = Object.freeze({
    inspected: false,
    rootAlive: false,
    descendantPids: Object.freeze([]),
    groups: Object.freeze([]),
});

export interface StopTurnGracefullyOptions {
    /** Sends the harness's native cancel/interrupt signal for the in-flight turn. */
    readonly cancel: () => void | Promise<unknown>;
    /** Resolves once the in-flight prompt/turn finishes cleanly; rejection or timeout terminates. */
    readonly waitPrompt: Promise<unknown>;
    /** Returns the adapter's root process PID, if process-backed. */
    readonly getRootPid?: () => number | undefined;
    /** Optional custom process-tree inspector. Defaults to `inspectProcessTree(getRootPid?.())`. */
    readonly inspectProcessTree?: () => ProcessTreeSnapshot;
    /**
     * Optional additional process groups captured by the adapter. Merged into termination targets
     * and checked for lingering non-root groups.
     */
    readonly getProcessGroups?: () => readonly number[];
    /**
     * Optional predicate checking whether a pre-cancel non-root process group is still alive even
     * if reparented/orphaned out of the adapter's descendant tree. Defaults to
     * `isProcessGroupAlive`.
     */
    readonly isGroupAlive?: (group: number) => boolean;
    /** Hard-terminates the adapter process and every captured/lingering process group. */
    readonly terminate: (groups: readonly number[]) => void | Promise<unknown>;
    /** Optional promise resolving once the terminated adapter process has exited. */
    readonly waitExit?: Promise<unknown>;
    /**
     * Grace timeout in milliseconds for cancellation and exit waiting. Defaults to `2_000`.
     * Non-finite or negative values fail closed and terminate the adapter.
     */
    readonly graceMs?: number;
}

/**
 * Inspect `root` and every live descendant below it from one POSIX process table snapshot.
 *
 * Returns `inspected: false` on Windows, for missing/invalid PIDs, or when `ps` fails so callers
 * always fail closed instead of assuming the process tree is clean.
 */
export function inspectProcessTree(root: number | undefined): ProcessTreeSnapshot {
    if (
        root === undefined ||
        !Number.isInteger(root) ||
        root <= 0 ||
        process.platform === "win32"
    ) {
        return UNINSPECTED_SNAPSHOT;
    }
    let table: string;
    try {
        table = execFileSyncHidden("ps", ["-A", "-o", "pid=,ppid=,pgid="], { encoding: "utf8" });
    } catch {
        return UNINSPECTED_SNAPSHOT;
    }
    const children = new Map<number, number[]>();
    const groupOf = new Map<number, number>();
    for (const line of table.split("\n")) {
        const trimmed = line.trim();
        if (trimmed.length === 0) continue;
        const parts = trimmed.split(/\s+/);
        const pid = Number(parts[0]);
        const ppid = Number(parts[1]);
        const pgid = Number(parts[2]);
        if (!Number.isInteger(pid) || !Number.isInteger(ppid) || !Number.isInteger(pgid)) continue;
        let list = children.get(ppid);
        if (list === undefined) {
            list = [];
            children.set(ppid, list);
        }
        list.push(pid);
        groupOf.set(pid, pgid);
    }

    const rootPgid = groupOf.get(root);
    const rootAlive = rootPgid !== undefined;
    const selfGroup = groupOf.get(process.pid);

    const descendantPids: number[] = [];
    const groups = new Set<number>();
    const visited = new Set<number>([root]);
    if (rootPgid !== undefined) groups.add(rootPgid);

    const pending = [...(children.get(root) ?? [])];
    // When `root` leads its own detached process group (distinct from the daemon's group), any
    // other process still in `rootPgid` was spawned by this tree even if its parent exited and
    // reparented it to PID 1 (e.g. `sh -c "sleep 30 &"`). Seed those members too so they and
    // any descendants below them are captured.
    if (rootAlive && rootPgid !== undefined && rootPgid === root && rootPgid !== selfGroup) {
        for (const [pid, pgid] of groupOf) {
            if (pid !== root && pgid === rootPgid) {
                pending.push(pid);
            }
        }
    }

    while (pending.length > 0) {
        const pid = pending.pop()!;
        if (visited.has(pid)) continue;
        visited.add(pid);
        descendantPids.push(pid);
        const pgid = groupOf.get(pid);
        if (pgid !== undefined) groups.add(pgid);
        for (const childPid of children.get(pid) ?? []) {
            if (!visited.has(childPid)) pending.push(childPid);
        }
    }

    // Never include the daemon's own process group in termination targets.
    if (selfGroup !== undefined) groups.delete(selfGroup);

    return {
        inspected: true,
        rootAlive,
        ...(rootPgid === undefined ? {} : { rootPgid }),
        descendantPids,
        groups: [...groups],
    };
}

/** Whether any process in POSIX process group `pgid` is currently alive. */
export function isProcessGroupAlive(pgid: number): boolean {
    if (process.platform === "win32" || !Number.isInteger(pgid) || pgid <= 0) return false;
    try {
        process.kill(-pgid, 0);
        return true;
    } catch (error) {
        return (error as NodeJS.ErrnoException | undefined)?.code === "EPERM";
    }
}

/**
 * Warm-stop supervisor for a foreign harness turn.
 *
 * Snapshots the process tree before cancelling, sends native cancel, and waits up to a finite
 * `graceMs` for the turn to settle cleanly. Returns `"kept_warm"` ONLY when:
 * - `graceMs` is finite and non-negative and `waitPrompt` resolved within `graceMs`,
 * - the post-cancel process tree was successfully inspected (`inspected === true`),
 * - the adapter root process is still alive (`rootAlive === true`),
 * - zero descendant PIDs (including same-PGID children) remain (`descendantPids.length === 0`),
 * - no live non-root process groups remain, and
 * - no pre-cancel non-root process group (`group !== rootPgid`) is still alive via `isGroupAlive`.
 *
 * Otherwise every captured and live process group is terminated and exit is awaited up to the
 * grace timeout, returning `"terminated"`. Fails closed on Windows, on uninspectable process
 * trees, and whenever any caller callback throws.
 */
export async function stopTurnGracefully(
    options: StopTurnGracefullyOptions,
): Promise<StopTurnOutcome> {
    // Attach a rejection handler synchronously so an early waitExit rejection never becomes an
    // unhandled promise rejection on either the kept_warm or terminated path.
    const waitExitSafe = options.waitExit?.then(
        () => undefined,
        () => undefined,
    );

    const rawGraceMs = options.graceMs ?? DEFAULT_STOP_GRACE_MS;
    const hasFiniteGraceMs = Number.isFinite(rawGraceMs) && rawGraceMs >= 0;
    const effectiveGraceMs = hasFiniteGraceMs ? rawGraceMs : DEFAULT_STOP_GRACE_MS;

    const readSnapshot = (): ProcessTreeSnapshot => {
        try {
            if (options.inspectProcessTree !== undefined) {
                return options.inspectProcessTree();
            }
            const rootPid = options.getRootPid?.();
            return inspectProcessTree(rootPid);
        } catch {
            return UNINSPECTED_SNAPSHOT;
        }
    };

    let extraGroupsFailed = false;
    const readExtraGroups = (): readonly number[] => {
        if (options.getProcessGroups === undefined) return [];
        try {
            return options.getProcessGroups();
        } catch {
            extraGroupsFailed = true;
            return [];
        }
    };

    const initialSnapshot = readSnapshot();
    const initialExtraGroups = readExtraGroups();
    const initialGroups = [...new Set([...initialSnapshot.groups, ...initialExtraGroups])];

    try {
        void Promise.resolve(options.cancel()).catch(() => undefined);
    } catch {
        // Ignore synchronous cancel failures; prompt settlement and process checks decide outcome.
    }

    let settledCleanly = false;
    if (hasFiniteGraceMs) {
        settledCleanly = await waitPromptWithin(options.waitPrompt, effectiveGraceMs);
    } else {
        void options.waitPrompt.then(
            () => undefined,
            () => undefined,
        );
    }

    const liveSnapshot = readSnapshot();
    const liveExtraGroups = readExtraGroups();
    const liveGroups = [...new Set([...liveSnapshot.groups, ...liveExtraGroups])];

    const checkGroupAlive = options.isGroupAlive ?? isProcessGroupAlive;
    const rootPgid = liveSnapshot.rootPgid ?? initialSnapshot.rootPgid;
    const preCancelNonRootGroups = initialGroups.filter(
        (group) => rootPgid === undefined || group !== rootPgid,
    );
    const liveNonRootGroups = liveGroups.filter(
        (group) => rootPgid === undefined || group !== rootPgid,
    );

    const canKeepWarm =
        hasFiniteGraceMs &&
        settledCleanly &&
        !extraGroupsFailed &&
        initialSnapshot.inspected &&
        liveSnapshot.inspected &&
        liveSnapshot.rootAlive &&
        liveSnapshot.descendantPids.length === 0 &&
        liveNonRootGroups.length === 0 &&
        !preCancelNonRootGroups.some((group) => safeIsGroupAlive(checkGroupAlive, group));

    if (canKeepWarm) {
        return "kept_warm";
    }

    const allGroups = [...new Set([...initialGroups, ...liveGroups])];
    let terminateResult: void | Promise<unknown>;
    try {
        terminateResult = options.terminate(allGroups);
    } catch {
        terminateResult = undefined;
    }
    if (terminateResult !== undefined) {
        await settleWithin(Promise.resolve(terminateResult), effectiveGraceMs);
    }
    if (waitExitSafe !== undefined) {
        await settleWithin(waitExitSafe, effectiveGraceMs);
    }
    return "terminated";
}

function safeIsGroupAlive(predicate: (group: number) => boolean, group: number): boolean {
    try {
        return predicate(group);
    } catch {
        // Fail closed when liveness cannot be proven.
        return true;
    }
}

async function waitPromptWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined;
    try {
        return await Promise.race([
            promise.then(
                () => true,
                () => false,
            ),
            new Promise<boolean>((resolve) => {
                timer = setTimeout(() => resolve(false), Math.max(0, ms));
                timer.unref();
            }),
        ]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}

async function settleWithin(promise: Promise<unknown>, ms: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
        await Promise.race([
            promise.then(
                () => undefined,
                () => undefined,
            ),
            new Promise<void>((resolve) => {
                timer = setTimeout(() => resolve(), Math.max(0, ms));
                timer.unref();
            }),
        ]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}

export { processTreeGroups, terminateProcessTree };
