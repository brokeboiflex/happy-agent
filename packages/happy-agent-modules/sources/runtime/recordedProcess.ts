import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

import { execFileHidden } from "../utils/hiddenChildProcess.js";

/*
 * Kept free of the agent runtime: lifecycle commands and the crash supervisor judge the daemon's
 * PID file through the `@slopus/happy-agent-modules/recorded-process` export without loading
 * anything else.
 */

const execute = promisify(execFileHidden);

/**
 * Slack when comparing a process's start with the time its record was written: macOS reports the
 * start in whole seconds, and Linux counts it from a boot time given in whole seconds.
 */
const START_TIME_SLACK_MS = 2_000;

/** What became of the process a PID record names. */
export type RecordedProcessState =
    /** The process that wrote the record is still running. */
    | "running"
    /** No process has that ID any more. */
    | "exited"
    /** The system has given that ID to a process started after the record was written. */
    | "reused"
    /** A process has that ID, but when it started could not be read. */
    | "unknown";

/**
 * Whether the process a record names is still the process that wrote it. The system reuses
 * process IDs, so a live ID alone proves nothing: a stale record can name any program. A process
 * that started after the record was written cannot be the one that wrote it.
 */
export async function recordedProcessState(
    pid: number,
    recordedAtMs: number,
): Promise<RecordedProcessState> {
    if (!Number.isSafeInteger(pid) || pid <= 0 || !processIdInUse(pid)) return "exited";
    const startedAtMs = await processStartTime(pid).catch(() => undefined);
    if (startedAtMs === null) return "exited";
    if (startedAtMs === undefined) return processIdInUse(pid) ? "unknown" : "exited";
    return startedAtMs > recordedAtMs + START_TIME_SLACK_MS ? "reused" : "running";
}

/**
 * When the process that now has this ID started, in milliseconds since the epoch, or null when no
 * live process has it. Throws when the start time cannot be read.
 */
async function processStartTime(pid: number): Promise<number | null> {
    if (process.platform === "darwin") return await darwinStartTime(pid);
    if (process.platform === "linux") return await linuxStartTime(pid);
    if (process.platform === "win32") return await windowsStartTime(pid);
    throw new Error(`Reading process start times is not supported on ${process.platform}.`);
}

function processIdInUse(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        // Another user's process still holds the ID.
        return errorCode(error) === "EPERM";
    }
}

/** `ps` prints the kernel's `p_starttime` with `%c`, which the C locale fixes to this form. */
const LSTART = /^[A-Z][a-z]{2} ([A-Z][a-z]{2}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/u;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

async function darwinStartTime(pid: number): Promise<number | null> {
    let stdout: string;
    try {
        ({ stdout } = await execute("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
            encoding: "utf8",
            env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
            maxBuffer: 4_096,
            timeout: 5_000,
        }));
    } catch (error) {
        // `ps -p` exits 1 without output when no process has the ID.
        if (isExitWithoutOutput(error)) return null;
        throw error;
    }
    const text = stdout.trim();
    if (text === "") return null;
    const match = LSTART.exec(text);
    const month = match === null ? -1 : MONTHS.indexOf(match[1]!);
    if (match === null || month < 0) throw new Error(`Unrecognized process start time: ${text}`);
    return Date.UTC(
        Number(match[6]),
        month,
        Number(match[2]),
        Number(match[3]),
        Number(match[4]),
        Number(match[5]),
    );
}

async function linuxStartTime(pid: number): Promise<number | null> {
    let stat: string;
    try {
        stat = await readFile(`/proc/${String(pid)}/stat`, "utf8");
    } catch (error) {
        const code = errorCode(error);
        if (code === "ENOENT" || code === "ESRCH") return null;
        throw error;
    }
    // Fields after the command, which can contain spaces or ')': state is field 3, and field 22
    // is the start in clock ticks after boot.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (fields[0] === "Z") return null;
    const ticks = fields[19];
    const bootTime = /^btime (\d+)$/mu.exec(await readFile("/proc/stat", "utf8"))?.[1];
    if (ticks === undefined || !/^\d+$/u.test(ticks) || bootTime === undefined) {
        throw new Error("Could not read the process start time.");
    }
    return (Number(bootTime) + Number(ticks) / (await clockTicksPerSecond())) * 1_000;
}

/**
 * The unit of `/proc/<pid>/stat` times, `sysconf(_SC_CLK_TCK)`, which Node does not expose. The
 * kernel passes the same value to every process as `AT_CLKTCK` (17) in its auxiliary vector:
 * pairs of unsigned longs, 64-bit little-endian on every Linux the agent ships for, ending with
 * `AT_NULL` (0).
 */
async function clockTicksPerSecond(): Promise<number> {
    const auxv = await readFile("/proc/self/auxv");
    for (let at = 0; at + 16 <= auxv.length; at += 16) {
        const type = auxv.readBigUInt64LE(at);
        if (type === 0n) break;
        if (type === 17n) {
            const ticks = Number(auxv.readBigUInt64LE(at + 8));
            if (Number.isSafeInteger(ticks) && ticks > 0) return ticks;
        }
    }
    throw new Error("The clock tick rate is unavailable.");
}

async function windowsStartTime(pid: number): Promise<number | null> {
    const { stdout } = await execute(
        "powershell.exe",
        [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `$ErrorActionPreference = "Stop"; Get-CimInstance Win32_Process -Filter "ProcessId = ${String(pid)}" | ForEach-Object { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() }`,
        ],
        { encoding: "utf8", maxBuffer: 4_096, timeout: 15_000 },
    );
    const text = stdout.trim();
    if (text === "") return null;
    if (!/^\d+$/u.test(text)) throw new Error(`Unrecognized process start time: ${text}`);
    return Number(text);
}

function isExitWithoutOutput(error: unknown): boolean {
    if (typeof error !== "object" || error === null) return false;
    const { code, stdout } = error as { code?: unknown; stdout?: unknown };
    return code === 1 && (stdout === undefined || String(stdout).trim() === "");
}

function errorCode(error: unknown): string | undefined {
    return typeof error === "object" && error !== null && "code" in error
        ? String((error as { code?: unknown }).code)
        : undefined;
}
