import { accessSync, constants, readdirSync, realpathSync, statSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";

import { spawnHidden } from "@/core/hiddenChildProcess.js";

/** Where a detected CLI executable came from. */
export type CliInstallSource = "standalone" | "desktop_app" | "package_manager" | "other";

/** One place a program may live, and what finding it there says about how it was installed. */
export interface CliCandidate {
    readonly path: string;
    readonly source: CliInstallSource;
    readonly desktopApp?: string;
}

/** The machine facts CLI discovery and harness availability depend on. */
export interface CliMachine {
    readonly platform: NodeJS.Platform;
    readonly env: Readonly<NodeJS.ProcessEnv>;
    readonly applications: readonly string[];
    /** Package-manager folders searched whether or not they are on `PATH`. */
    readonly programDirectories: readonly string[];
}

/** Command, arguments, and verbatim-args flag ready for `spawnHidden` / `execFileHidden`. */
export interface PreparedCliLaunch {
    readonly command: string;
    readonly args: readonly string[];
    readonly windowsVerbatimArguments: boolean;
}

/** Bounded local command execution output. */
export interface CliProbeOutput {
    /** Exit code, or `null` when the program could not start, was killed, or timed out. */
    readonly code: number | null;
    readonly stdout: string;
    readonly stderr: string;
    readonly timedOut: boolean;
}

export type ExecutableChecker = (path: string, platform: NodeJS.Platform) => boolean;

/** Default Windows extensions when `PATHEXT` is absent or empty. */
const DEFAULT_WINDOWS_PATHEXT = [".exe", ".cmd", ".bat"] as const;
/** `cmd.exe` metacharacters escaped with `^` outside quotes (qntm.org/cmd + BatBadBut). */
const WINDOWS_CMD_META = /([()[\]%!^"`<>&|;, *?])/gu;
const MAX_PROBE_OUTPUT_BYTES = 64 * 1_024;
const MAX_AUTH_FILE_BYTES = 256 * 1_024;

function hasForbiddenCmdChar(value: string): boolean {
    return value.includes("\r") || value.includes("\n") || value.includes("\0");
}

function pathOpsFor(platform: NodeJS.Platform): typeof posix | typeof win32 {
    return platform === "win32" ? win32 : posix;
}

/**
 * Read one environment variable from `env`, honoring an explicit override key first and falling
 * back to case-insensitive lookup on Windows where copied `process.env` objects often carry `Path`
 * or `AppData` instead of `PATH` or `APPDATA`.
 */
export function readCliEnv(
    env: Readonly<NodeJS.ProcessEnv>,
    name: string,
    platform: NodeJS.Platform = process.platform,
): string | undefined {
    if (Object.prototype.hasOwnProperty.call(env, name)) return env[name];
    if (platform !== "win32") return undefined;
    const target = name.toLowerCase();
    for (const [key, value] of Object.entries(env)) {
        if (key.toLowerCase() === target) return value;
    }
    return undefined;
}

/** Home directory for `machine`: `HOME`, then `USERPROFILE`, then the OS default. */
export function cliHomeOf(machine: CliMachine): string {
    return (
        readCliEnv(machine.env, "HOME", machine.platform)?.trim() ||
        readCliEnv(machine.env, "USERPROFILE", machine.platform)?.trim() ||
        homedir()
    );
}

/**
 * Build the default machine description from `process.env` and optional overrides, honoring
 * `HAPPY_AGENT_APPLICATIONS_DIRECTORY` and `HAPPY_AGENT_PROGRAM_DIRECTORIES` so tests stay
 * isolated from the developer's own installations.
 */
export function defaultCliMachine(
    envOverride?: Readonly<NodeJS.ProcessEnv>,
    platform: NodeJS.Platform = process.platform,
): CliMachine {
    const env: Readonly<NodeJS.ProcessEnv> =
        envOverride === undefined ? process.env : { ...process.env, ...envOverride };
    const pathOps = pathOpsFor(platform);
    const home =
        readCliEnv(env, "HOME", platform)?.trim() ||
        readCliEnv(env, "USERPROFILE", platform)?.trim() ||
        homedir();

    const configuredApps = readCliEnv(env, "HAPPY_AGENT_APPLICATIONS_DIRECTORY", platform);
    const applications =
        configuredApps !== undefined
            ? configuredApps
                  .split(pathOps.delimiter)
                  .filter((directory) => pathOps.isAbsolute(directory))
            : platform === "darwin"
              ? ["/Applications", pathOps.join(home, "Applications")]
              : [];

    const configuredPrograms = readCliEnv(env, "HAPPY_AGENT_PROGRAM_DIRECTORIES", platform);
    const programDirectories =
        configuredPrograms !== undefined
            ? configuredPrograms
                  .split(pathOps.delimiter)
                  .filter((directory) => pathOps.isAbsolute(directory))
            : platform === "win32"
              ? []
              : ["/opt/homebrew/bin", "/usr/local/bin"];

    return { platform, env, applications, programDirectories };
}

/**
 * Executable file names for `program` on `platform`. On Windows, honors `PATHEXT` (including
 * `.bat`, `.cmd`, `.exe`) and falls back to `[.exe, .cmd, .bat]` when `PATHEXT` is unset. If
 * `program` already carries a known extension, it is returned as-is first.
 */
export function cliProgramNames(
    platform: NodeJS.Platform,
    program: string,
    env: Readonly<NodeJS.ProcessEnv> = {},
): readonly string[] {
    if (platform !== "win32") return [program];
    const extensions = windowsPathExtensions(env);
    const lower = program.toLowerCase();
    if (extensions.some((ext) => lower.endsWith(ext))) return [program];
    return extensions.map((ext) => `${program}${ext}`);
}

function windowsPathExtensions(env: Readonly<NodeJS.ProcessEnv>): readonly string[] {
    const raw = readCliEnv(env, "PATHEXT", "win32")?.trim();
    if (raw === undefined || raw.length === 0) return DEFAULT_WINDOWS_PATHEXT;
    const seen = new Set<string>();
    const extensions: string[] = [];
    for (const part of raw.split(";")) {
        const ext = part.trim().toLowerCase();
        if (!ext.startsWith(".") || ext.length < 2 || seen.has(ext)) continue;
        seen.add(ext);
        extensions.push(ext);
    }
    return extensions.length > 0 ? extensions : DEFAULT_WINDOWS_PATHEXT;
}

/** Whether `command` is a Windows batch launcher that Node/Bun must start via `cmd.exe`. */
export function isWindowsBatchCommand(
    command: string,
    platform: NodeJS.Platform = process.platform,
): boolean {
    return platform === "win32" && /\.(cmd|bat)$/i.test(command);
}

/**
 * Escape a Windows batch command path for `cmd.exe /d /s /c "..."` without relying on shell
 * quoting, preventing spaces and `cmd.exe` metacharacters (`& | ^ % !` etc.) from being
 * misinterpreted (BatBadBut / CVE-2024-24576).
 */
export function escapeWindowsBatchCommand(command: string): string {
    if (hasForbiddenCmdChar(command)) {
        throw new Error("Windows batch command cannot contain CR, LF, or NUL.");
    }
    return command.replace(WINDOWS_CMD_META, "^$1");
}

/**
 * Escape one argument passed to a Windows `.cmd`/`.bat` file under `cmd.exe /d /s /c "..."` with
 * `windowsVerbatimArguments: true`. First applies MSVC `CommandLineToArgvW` quoting, then escapes
 * `cmd.exe` metacharacters twice (once for `/c`, once for batch `%*` expansion).
 */
export function escapeWindowsBatchArg(arg: string): string {
    if (hasForbiddenCmdChar(arg)) {
        throw new Error("Windows batch argument cannot contain CR, LF, or NUL.");
    }
    // Double backslashes immediately preceding `"` (and escape the `"`), then double trailing
    // backslashes before the closing `"`.
    const msvc = `"${arg.replace(/(\\*)"/gu, '$1$1\\"').replace(/(\\+)$/gu, "$1$1")}"`;
    return msvc.replace(WINDOWS_CMD_META, "^$1").replace(WINDOWS_CMD_META, "^$1");
}

/**
 * Prepare a command and argument list for `spawnHidden` / `execFileHidden`. On Windows, `.cmd`
 * and `.bat` launchers are wrapped in an escaped `cmd.exe /d /s /c "<line>"` invocation with
 * `windowsVerbatimArguments: true` instead of `{ shell: true }`.
 */
export function prepareCliLaunch(
    command: string,
    args: readonly string[],
    env: Readonly<NodeJS.ProcessEnv> = process.env,
    platform: NodeJS.Platform = process.platform,
): PreparedCliLaunch {
    if (!isWindowsBatchCommand(command, platform)) {
        return { command, args: [...args], windowsVerbatimArguments: false };
    }
    const comspec = readCliEnv(env, "ComSpec", "win32")?.trim() || "cmd.exe";
    const line = [escapeWindowsBatchCommand(command), ...args.map(escapeWindowsBatchArg)].join(" ");
    return {
        command: comspec,
        args: ["/d", "/s", "/c", `"${line}"`],
        windowsVerbatimArguments: true,
    };
}

/**
 * Run a short non-interactive CLI probe with stdin closed, Windows batch escaping, capped output,
 * and a hard timeout that kills the child. Never throws.
 */
export async function runCliProbe(
    command: string,
    args: readonly string[],
    env: Readonly<NodeJS.ProcessEnv>,
    timeoutMs: number,
    platform: NodeJS.Platform = process.platform,
): Promise<CliProbeOutput> {
    let prepared: PreparedCliLaunch;
    try {
        prepared = prepareCliLaunch(command, args, env, platform);
    } catch {
        return { code: null, stdout: "", stderr: "", timedOut: false };
    }
    return await new Promise<CliProbeOutput>((resolve) => {
        let stdout = "";
        let stderr = "";
        let settled = false;
        let timedOut = false;
        let exitTimer: NodeJS.Timeout | undefined;
        const finish = (code: number | null): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (exitTimer !== undefined) clearTimeout(exitTimer);
            resolve({ code, stdout, stderr, timedOut });
        };
        let child: ReturnType<typeof spawnHidden>;
        try {
            child = spawnHidden(prepared.command, [...prepared.args], {
                // Separate process group on POSIX so a timed-out probe kills its whole subtree
                // (e.g. a wrapper script's child) instead of leaving orphaned descendants behind.
                detached: process.platform !== "win32",
                env: { ...env },
                stdio: ["ignore", "pipe", "pipe"],
                ...(prepared.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
            });
        } catch {
            resolve({ code: null, stdout: "", stderr: "", timedOut: false });
            return;
        }
        const timer = setTimeout(() => {
            timedOut = true;
            if (process.platform !== "win32" && child.pid !== undefined) {
                try {
                    process.kill(-child.pid, "SIGKILL");
                } catch {
                    child.kill("SIGKILL");
                }
            } else {
                child.kill("SIGKILL");
            }
            child.stdout?.destroy();
            child.stderr?.destroy();
            finish(null);
        }, timeoutMs);
        timer.unref();
        child.stdout?.on("data", (chunk: Buffer) => {
            if (stdout.length < MAX_PROBE_OUTPUT_BYTES) {
                stdout += chunk.toString("utf8").slice(0, MAX_PROBE_OUTPUT_BYTES - stdout.length);
            }
        });
        child.stderr?.on("data", (chunk: Buffer) => {
            if (stderr.length < MAX_PROBE_OUTPUT_BYTES) {
                stderr += chunk.toString("utf8").slice(0, MAX_PROBE_OUTPUT_BYTES - stderr.length);
            }
        });
        child.on("error", () => finish(null));
        let exitCode: number | null = null;
        child.on("exit", (code) => {
            exitCode = code;
            exitTimer = setTimeout(() => finish(code), 250);
            exitTimer.unref();
        });
        child.on("close", (code) => finish(code ?? exitCode));
    });
}

function exe(machine: CliMachine, name: string): string {
    return machine.platform === "win32" ? `${name}.exe` : name;
}

function listDirectories(path: string): readonly string[] {
    try {
        return readdirSync(path, { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name);
    } catch {
        return [];
    }
}

function compareVersions(left: string, right: string): number {
    const a = left.split(".").map(Number);
    const b = right.split(".").map(Number);
    for (let index = 0; index < Math.max(a.length, b.length); index++) {
        const difference = (a[index] ?? 0) - (b[index] ?? 0);
        if (difference !== 0) return difference;
    }
    return 0;
}

/** Package-manager and version-manager locations of a program installed through npm or Homebrew. */
export function packageCliCandidates(
    machine: CliMachine,
    program: string,
): readonly CliCandidate[] {
    const pathOps = pathOpsFor(machine.platform);
    if (machine.platform === "win32") {
        const names = cliProgramNames(machine.platform, program, machine.env);
        const candidates: CliCandidate[] = [];
        for (const directory of machine.programDirectories) {
            for (const name of names) {
                candidates.push({ path: pathOps.join(directory, name), source: "package_manager" });
            }
        }
        const appData = readCliEnv(machine.env, "APPDATA", machine.platform);
        if (appData !== undefined && appData.length > 0) {
            // npm shims on Windows are `.cmd` (or `.exe`/`.bat`); list `.cmd` first for npm.
            candidates.push(
                { path: pathOps.join(appData, "npm", `${program}.cmd`), source: "package_manager" },
                { path: pathOps.join(appData, "npm", `${program}.exe`), source: "package_manager" },
                { path: pathOps.join(appData, "npm", `${program}.bat`), source: "package_manager" },
            );
        }
        return candidates;
    }
    const home = cliHomeOf(machine);
    return [
        ...machine.programDirectories.map((directory) => pathOps.join(directory, program)),
        pathOps.join(home, ".npm-global", "bin", program),
        pathOps.join(home, ".local", "share", "mise", "shims", program),
    ].map((path) => ({ path, source: "package_manager" as const }));
}

/**
 * The Claude desktop app keeps its own Claude Code under
 * `~/Library/Application Support/Claude/claude-code/<version>/<build>/claude.app`; the newest
 * version is the one it runs.
 */
function claudeDesktopCandidates(machine: CliMachine): readonly CliCandidate[] {
    if (machine.platform !== "darwin") return [];
    const pathOps = pathOpsFor(machine.platform);
    const root = pathOps.join(
        cliHomeOf(machine),
        "Library",
        "Application Support",
        "Claude",
        "claude-code",
    );
    const versions = listDirectories(root)
        .filter((name) => /^\d+(\.\d+)+$/.test(name))
        .sort(compareVersions)
        .reverse();
    return versions.flatMap((version) =>
        listDirectories(pathOps.join(root, version)).map((build) => ({
            path: pathOps.join(root, version, build, "claude.app", "Contents", "MacOS", "claude"),
            source: "desktop_app" as const,
            desktopApp: "Claude",
        })),
    );
}

export function claudeCliCandidates(machine: CliMachine): readonly CliCandidate[] {
    const pathOps = pathOpsFor(machine.platform);
    const home = cliHomeOf(machine);
    return [
        { path: pathOps.join(home, ".local", "bin", exe(machine, "claude")), source: "standalone" },
        {
            path: pathOps.join(home, ".claude", "local", exe(machine, "claude")),
            source: "standalone",
        },
        ...claudeDesktopCandidates(machine),
        ...packageCliCandidates(machine, "claude"),
    ];
}

export function codexCliCandidates(machine: CliMachine): readonly CliCandidate[] {
    const pathOps = pathOpsFor(machine.platform);
    const home = cliHomeOf(machine);
    const standalone = pathOps.join(
        home,
        ".codex",
        "packages",
        "standalone",
        "current",
        "bin",
        exe(machine, "codex"),
    );
    const local = readCliEnv(machine.env, "LOCALAPPDATA", machine.platform);
    return [
        { path: standalone, source: "standalone" },
        ...(machine.platform === "win32"
            ? local === undefined || local.length === 0
                ? []
                : [
                      {
                          path: pathOps.join(
                              local,
                              "Programs",
                              "OpenAI",
                              "Codex",
                              "bin",
                              "codex.exe",
                          ),
                          source: "standalone" as const,
                      },
                  ]
            : [
                  {
                      path: pathOps.join(home, ".local", "bin", "codex"),
                      source: "standalone" as const,
                  },
              ]),
        ...machine.applications.flatMap((applications) => [
            {
                path: pathOps.join(applications, "Codex.app", "Contents", "Resources", "codex"),
                source: "desktop_app" as const,
                desktopApp: "Codex",
            },
            {
                path: pathOps.join(
                    applications,
                    "ChatGPT.app",
                    "Contents",
                    "Resources",
                    "codex-cli",
                    "bin",
                    "codex",
                ),
                source: "desktop_app" as const,
                desktopApp: "ChatGPT",
            },
        ]),
        ...packageCliCandidates(machine, "codex"),
    ];
}

export function grokCliCandidates(machine: CliMachine): readonly CliCandidate[] {
    const pathOps = pathOpsFor(machine.platform);
    const home = cliHomeOf(machine);
    return [
        { path: pathOps.join(home, ".grok", "bin", exe(machine, "grok")), source: "standalone" },
        ...(machine.platform === "win32"
            ? []
            : [
                  {
                      path: pathOps.join(home, ".local", "bin", "grok"),
                      source: "standalone" as const,
                  },
              ]),
        ...packageCliCandidates(machine, "grok"),
    ];
}

export function antigravityCliCandidates(machine: CliMachine): readonly CliCandidate[] {
    const pathOps = pathOpsFor(machine.platform);
    const home = cliHomeOf(machine);
    if (machine.platform === "win32") {
        const local = readCliEnv(machine.env, "LOCALAPPDATA", machine.platform);
        const programFiles = readCliEnv(machine.env, "ProgramFiles", machine.platform);
        const names = cliProgramNames(machine.platform, "agy", machine.env);
        const candidates: CliCandidate[] = [];
        const pushDir = (
            directory: string,
            source: CliInstallSource,
            desktopApp?: string,
        ): void => {
            for (const name of names) {
                candidates.push({
                    path: pathOps.join(directory, name),
                    source,
                    ...(desktopApp === undefined ? {} : { desktopApp }),
                });
            }
        };
        if (local !== undefined && local.length > 0) {
            pushDir(pathOps.join(local, "agy", "bin"), "standalone");
            pushDir(
                pathOps.join(local, "Programs", "Antigravity", "bin"),
                "desktop_app",
                "Antigravity",
            );
        }
        if (programFiles !== undefined && programFiles.length > 0) {
            pushDir(pathOps.join(programFiles, "Antigravity", "bin"), "desktop_app", "Antigravity");
        }
        pushDir(pathOps.join(home, ".local", "bin"), "standalone");
        pushDir(pathOps.join(home, ".antigravity", "bin"), "standalone");
        candidates.push(...packageCliCandidates(machine, "agy"));
        return candidates;
    }
    return [
        { path: pathOps.join(home, ".local", "bin", "agy"), source: "standalone" },
        { path: pathOps.join(home, ".antigravity", "bin", "agy"), source: "standalone" },
        ...packageCliCandidates(machine, "agy"),
    ];
}

export function opencodeCliCandidates(machine: CliMachine): readonly CliCandidate[] {
    const pathOps = pathOpsFor(machine.platform);
    const home = cliHomeOf(machine);
    if (machine.platform === "win32") {
        const local = readCliEnv(machine.env, "LOCALAPPDATA", machine.platform);
        const names = cliProgramNames(machine.platform, "opencode", machine.env);
        const candidates: CliCandidate[] = [];
        const pushDir = (directory: string): void => {
            for (const name of names) {
                candidates.push({ path: pathOps.join(directory, name), source: "standalone" });
            }
        };
        pushDir(pathOps.join(home, ".opencode", "bin"));
        if (local !== undefined && local.length > 0) {
            pushDir(pathOps.join(local, "opencode", "bin"));
        }
        pushDir(pathOps.join(home, ".local", "bin"));
        candidates.push(...packageCliCandidates(machine, "opencode"));
        return candidates;
    }
    return [
        { path: pathOps.join(home, ".opencode", "bin", "opencode"), source: "standalone" },
        { path: pathOps.join(home, ".local", "bin", "opencode"), source: "standalone" },
        ...packageCliCandidates(machine, "opencode"),
    ];
}

/**
 * Find the executable the daemon would use: the most specific known location first — the vendor's
 * own installer, then desktop application, then package manager — and anything else on `PATH`
 * last. Shared between provider CLI discovery and foreign-harness detection/launch.
 */
export function findCliExecutable(
    program: string,
    known: readonly CliCandidate[],
    machine: CliMachine,
    checkExecutable: ExecutableChecker = isExecutableFile,
): CliCandidate | undefined {
    const found = known.find((candidate) => checkExecutable(candidate.path, machine.platform));
    if (found !== undefined) return found;
    return findCliOnPath(program, machine, known, checkExecutable);
}

/**
 * Resolve the `agy` candidate, honoring `AGY_BIN` first and failing closed whenever `AGY_BIN` is
 * set to a missing path or unresolved bare name (never silently falling back to the system `agy`).
 */
export function resolveAntigravityCandidate(
    machine: CliMachine,
    checkExecutable: ExecutableChecker = isExecutableFile,
): CliCandidate | undefined {
    const known = antigravityCliCandidates(machine);
    const override = readCliEnv(machine.env, "AGY_BIN", machine.platform)?.trim();
    if (override !== undefined && override.length > 0) {
        if (hasPathSeparator(override, machine.platform)) {
            if (!checkExecutable(override, machine.platform)) return undefined;
            const real = realpath(override);
            const match =
                real === undefined
                    ? undefined
                    : known.find((candidate) => realpath(candidate.path) === real);
            return match === undefined
                ? { path: override, source: "other" }
                : { ...match, path: override };
        }
        return findCliOnPath(override, machine, known, checkExecutable);
    }
    return findCliExecutable("agy", known, machine, checkExecutable);
}

export function resolveAntigravityExecutable(
    machine: CliMachine,
    checkExecutable: ExecutableChecker = isExecutableFile,
): string | undefined {
    return resolveAntigravityCandidate(machine, checkExecutable)?.path;
}

export function resolveOpencodeExecutable(
    machine: CliMachine,
    checkExecutable: ExecutableChecker = isExecutableFile,
): string | undefined {
    return findCliExecutable("opencode", opencodeCliCandidates(machine), machine, checkExecutable)
        ?.path;
}

export function resolveCodexCliExecutable(
    machine: CliMachine,
    checkExecutable: ExecutableChecker = isExecutableFile,
): string | undefined {
    return findCliExecutable("codex", codexCliCandidates(machine), machine, checkExecutable)?.path;
}

export function resolveNpxExecutable(
    machine: CliMachine,
    checkExecutable: ExecutableChecker = isExecutableFile,
): string | undefined {
    return findCliExecutable("npx", packageCliCandidates(machine, "npx"), machine, checkExecutable)
        ?.path;
}

/**
 * Shared Antigravity sign-in check used by both `ProviderClisModule` and default-harness
 * availability. Checks the local OAuth token file first (zero spawns), then falls back to
 * `<executable> models` with a bounded timeout.
 */
export async function checkAntigravitySignIn(
    executable: string,
    machine: CliMachine,
    timeoutMs: number = 10_000,
): Promise<"signed_in" | "signed_out" | "unknown"> {
    const pathOps = pathOpsFor(machine.platform);
    const tokenFile = pathOps.join(
        cliHomeOf(machine),
        ".gemini",
        "antigravity-cli",
        "antigravity-oauth-token",
    );
    if (await isNonEmptyFile(tokenFile)) return "signed_in";
    const result = await runCliProbe(
        executable,
        ["models"],
        machine.env,
        timeoutMs,
        machine.platform,
    );
    if (result.timedOut) return "unknown";
    const text = `${result.stdout}\n${result.stderr}`;
    if (/please sign in|not logged in/i.test(text)) return "signed_out";
    if (result.code === 0) return "signed_in";
    return "unknown";
}

/**
 * OpenCode sign-in check for default-harness availability: checks OpenCode's `auth.json` store
 * (`$XDG_DATA_HOME/opencode/auth.json`, `~/.local/share/opencode/auth.json`, or
 * `%LOCALAPPDATA%\opencode\auth.json`) for at least one saved credential, with zero spawns.
 */
export async function checkOpencodeSignIn(
    machine: CliMachine,
): Promise<"signed_in" | "signed_out"> {
    const pathOps = pathOpsFor(machine.platform);
    const home = cliHomeOf(machine);
    const candidates: string[] = [];
    const xdgData = readCliEnv(machine.env, "XDG_DATA_HOME", machine.platform)?.trim();
    if (xdgData !== undefined && xdgData.length > 0) {
        candidates.push(pathOps.join(xdgData, "opencode", "auth.json"));
    }
    candidates.push(pathOps.join(home, ".local", "share", "opencode", "auth.json"));
    if (machine.platform === "win32") {
        const local = readCliEnv(machine.env, "LOCALAPPDATA", machine.platform)?.trim();
        if (local !== undefined && local.length > 0) {
            candidates.push(pathOps.join(local, "opencode", "auth.json"));
        }
    }
    for (const filePath of candidates) {
        try {
            const facts = await stat(filePath);
            if (!facts.isFile() || facts.size === 0 || facts.size > MAX_AUTH_FILE_BYTES) continue;
            const parsed: unknown = JSON.parse(await readFile(filePath, "utf8"));
            if (
                typeof parsed === "object" &&
                parsed !== null &&
                !Array.isArray(parsed) &&
                Object.keys(parsed).length > 0
            ) {
                return "signed_in";
            }
        } catch {
            // Missing or unreadable auth file means not signed in here.
        }
    }
    return "signed_out";
}

function hasPathSeparator(value: string, platform: NodeJS.Platform): boolean {
    if (value.includes("/")) return true;
    return platform === "win32" && (value.includes("\\") || /^[a-zA-Z]:/u.test(value));
}

function findCliOnPath(
    program: string,
    machine: CliMachine,
    known: readonly CliCandidate[],
    checkExecutable: ExecutableChecker,
): CliCandidate | undefined {
    const pathOps = pathOpsFor(machine.platform);
    const names = cliProgramNames(machine.platform, program, machine.env);
    const rawPath = readCliEnv(machine.env, "PATH", machine.platform) ?? "";
    for (const rawDirectory of rawPath.split(pathOps.delimiter)) {
        const directory =
            machine.platform === "win32" ? rawDirectory.replace(/^"+|"+$/gu, "") : rawDirectory;
        if (directory.length === 0) continue;
        for (const name of names) {
            const path = pathOps.join(directory, name);
            if (!checkExecutable(path, machine.platform)) continue;
            // A link such as `~/.local/bin/grok` names a known installation elsewhere.
            const real = realpath(path);
            const match =
                real === undefined
                    ? undefined
                    : known.find((candidate) => realpath(candidate.path) === real);
            return match === undefined ? { path, source: "other" } : { ...match, path };
        }
    }
    return undefined;
}

export function isExecutableFile(path: string, platform: NodeJS.Platform): boolean {
    try {
        if (!statSync(path).isFile()) return false;
        if (platform !== "win32") accessSync(path, constants.X_OK);
        return true;
    } catch {
        return false;
    }
}

function realpath(path: string): string | undefined {
    try {
        return realpathSync(path);
    } catch {
        return undefined;
    }
}

async function isNonEmptyFile(path: string): Promise<boolean> {
    try {
        const facts = await stat(path);
        return facts.isFile() && facts.size > 0;
    } catch {
        return false;
    }
}
