import { getEventListeners } from "node:events";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
    acpDiscoverModels,
    antigravityCliCandidates,
    checkForeignAgentAvailable,
    cliProgramNames,
    escapeWindowsBatchArg,
    escapeWindowsBatchCommand,
    isAgyVersionSupported,
    isAntigravityExecutableSupported,
    isWindowsBatchCommand,
    parseAgyVersion,
    prepareCliLaunch,
    resolveAntigravityCandidate,
    resolveAntigravityExecutable,
    resolveOpencodeExecutable,
    type CliMachine,
} from "@/index.js";

const tempDirs: string[] = [];
afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "cli-exec-test-"));
    tempDirs.push(dir);
    return dir;
}

function winMachine(env: Readonly<NodeJS.ProcessEnv>): CliMachine {
    return {
        platform: "win32",
        env,
        applications: [],
        programDirectories: [],
    };
}

function posixMachine(
    platform: "darwin" | "linux",
    env: Readonly<NodeJS.ProcessEnv>,
    programDirectories: readonly string[] = ["/opt/homebrew/bin", "/usr/local/bin"],
): CliMachine {
    return {
        platform,
        env,
        applications: [],
        programDirectories,
    };
}

describe("Windows batch escaping and PATHEXT", () => {
    it("escapes paths and args containing spaces, quotes, backslashes, and cmd metacharacters", () => {
        const command = "C:\\Program Files\\Antigravity & Co\\agy.cmd";
        const args = [
            "--add-dir",
            "C:\\Users\\My User\\AppData\\Local\\Temp\\happy-agy-1\\",
            'say "hi" & calc | ^ %PATH% !secret! <in >out (x)',
        ];

        const prepared = prepareCliLaunch(
            command,
            args,
            { ComSpec: "C:\\Windows\\System32\\cmd.exe" },
            "win32",
        );

        expect(prepared.command).toBe("C:\\Windows\\System32\\cmd.exe");
        expect(prepared.windowsVerbatimArguments).toBe(true);
        expect(prepared.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);

        const line = prepared.args[3]!;
        expect(line.startsWith('"') && line.endsWith('"')).toBe(true);
        const inner = line.slice(1, -1);

        // Command path has spaces and `&` caret-escaped.
        expect(escapeWindowsBatchCommand(command)).toBe(
            "C:\\Program^ Files\\Antigravity^ ^&^ Co\\agy.cmd",
        );
        expect(inner.startsWith(escapeWindowsBatchCommand(command))).toBe(true);

        // Trailing backslash before closing quote is doubled; spaces are escaped twice.
        const escapedDir = escapeWindowsBatchArg(args[1]!);
        expect(escapedDir).toContain('\\\\^^^"');
        expect(escapedDir).not.toMatch(/[^^] /u);

        // Every cmd metacharacter (& | ^ % ! < > ( ) ") is escaped twice (preceded by ^^^).
        const escapedEvil = escapeWindowsBatchArg(args[2]!);
        for (const meta of ["&", "|", "%", "!", "<", ">", "(", ")"]) {
            expect(escapedEvil).toContain(`^^^${meta}`);
        }
        // Embedded quotes are MSVC-escaped (`\"`) before double cmd-escaping.
        expect(escapedEvil).toContain('\\^^^"hi\\^^^"');
        // No unescaped `&`, `|`, `%`, or `!` remains anywhere in the command line.
        expect(inner).not.toMatch(/(?<!\^)[&|%!<>()]/u);

        // Rejects CR, LF, and NUL in command or args.
        expect(() => escapeWindowsBatchCommand("C:\\a\nb.cmd")).toThrow(/CR, LF, or NUL/);
        expect(() => escapeWindowsBatchArg("bad\r\n& calc")).toThrow(/CR, LF, or NUL/);
        expect(() => escapeWindowsBatchArg("bad\0arg")).toThrow(/CR, LF, or NUL/);
    });

    it("passes .exe and POSIX executables through without cmd.exe wrapping", () => {
        expect(prepareCliLaunch("C:\\bin\\agy.exe", ["--version"], {}, "win32")).toEqual({
            command: "C:\\bin\\agy.exe",
            args: ["--version"],
            windowsVerbatimArguments: false,
        });
        expect(prepareCliLaunch("/usr/local/bin/agy.cmd", ["--version"], {}, "darwin")).toEqual({
            command: "/usr/local/bin/agy.cmd",
            args: ["--version"],
            windowsVerbatimArguments: false,
        });
        expect(isWindowsBatchCommand("C:\\bin\\agy.BAT", "win32")).toBe(true);
        expect(isWindowsBatchCommand("C:\\bin\\agy.cmd", "win32")).toBe(true);
        expect(isWindowsBatchCommand("C:\\bin\\agy.exe", "win32")).toBe(false);
    });

    it("honors PATHEXT including .bat and case-insensitive Path on Windows", () => {
        expect(cliProgramNames("win32", "agy", {})).toEqual(["agy.exe", "agy.cmd", "agy.bat"]);
        expect(cliProgramNames("win32", "agy", { PATHEXT: ".BAT;.CMD;.EXE" })).toEqual([
            "agy.bat",
            "agy.cmd",
            "agy.exe",
        ]);
        expect(cliProgramNames("win32", "agy.cmd", { PATHEXT: ".EXE;.CMD;.BAT" })).toEqual([
            "agy.cmd",
        ]);

        const machine = winMachine({
            USERPROFILE: "C:\\Users\\alice",
            LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
            APPDATA: "C:\\Users\\alice\\AppData\\Roaming",
            ProgramFiles: "C:\\Program Files",
            PATHEXT: ".BAT;.CMD;.EXE",
            Path: '"C:\\Custom Tools";C:\\Other\\bin',
        });

        expect(
            resolveAntigravityExecutable(
                machine,
                (p) => p === "C:\\Custom Tools\\agy.bat" || p === "C:\\Custom Tools\\agy.exe",
            ),
        ).toBe("C:\\Custom Tools\\agy.bat");

        // Windows desktop install directory takes precedence over PATH.
        expect(
            resolveAntigravityExecutable(
                machine,
                (p) =>
                    p === "C:\\Users\\alice\\AppData\\Local\\Programs\\Antigravity\\bin\\agy.cmd" ||
                    p === "C:\\Other\\bin\\agy.exe",
            ),
        ).toBe("C:\\Users\\alice\\AppData\\Local\\Programs\\Antigravity\\bin\\agy.cmd");

        // All Windows candidate families are represented.
        const candidates = antigravityCliCandidates(machine).map((c) => c.path);
        expect(candidates).toContain("C:\\Users\\alice\\AppData\\Local\\agy\\bin\\agy.exe");
        expect(candidates).toContain("C:\\Program Files\\Antigravity\\bin\\agy.cmd");
        expect(candidates).toContain("C:\\Users\\alice\\.local\\bin\\agy.bat");
        expect(candidates).toContain("C:\\Users\\alice\\.antigravity\\bin\\agy.cmd");
        expect(candidates).toContain("C:\\Users\\alice\\AppData\\Roaming\\npm\\agy.cmd");
    });
});

describe("AGY_BIN and version parsing contracts", () => {
    it("resolves bare AGY_BIN on PATH and fails closed on missing or invalid AGY_BIN", () => {
        const systemAgy = "/Users/alice/.local/bin/agy";
        const pathAgy = "/custom/bin/agy-dev";
        const existing = new Set([systemAgy, pathAgy, "/opt/custom/agy"]);

        // Bare AGY_BIN resolves on PATH.
        const bareOk = posixMachine("darwin", {
            HOME: "/Users/alice",
            PATH: "/custom/bin:/usr/bin",
            AGY_BIN: "agy-dev",
        });
        expect(resolveAntigravityCandidate(bareOk, (p) => existing.has(p))).toEqual({
            path: pathAgy,
            source: "other",
        });

        // Missing bare AGY_BIN fails closed instead of falling back to system agy.
        const bareMissing = posixMachine("darwin", {
            HOME: "/Users/alice",
            PATH: "/custom/bin:/usr/bin",
            AGY_BIN: "nonexistent-agy",
        });
        expect(resolveAntigravityCandidate(bareMissing, (p) => existing.has(p))).toBeUndefined();

        // Explicit path AGY_BIN works when executable and fails closed when missing.
        const explicitOk = posixMachine("darwin", {
            HOME: "/Users/alice",
            PATH: "/custom/bin:/usr/bin",
            AGY_BIN: "/opt/custom/agy",
        });
        expect(resolveAntigravityCandidate(explicitOk, (p) => existing.has(p))?.path).toBe(
            "/opt/custom/agy",
        );

        const explicitBad = posixMachine("darwin", {
            HOME: "/Users/alice",
            PATH: "/custom/bin:/usr/bin",
            AGY_BIN: "/does/not/exist/agy",
        });
        expect(resolveAntigravityCandidate(explicitBad, (p) => existing.has(p))).toBeUndefined();

        // OpenCode resolves on PATH when no known directory matches.
        expect(resolveOpencodeExecutable(bareOk, (p) => p === "/custom/bin/opencode")).toBe(
            "/custom/bin/opencode",
        );
    });

    it("does not enable codex_cli by default when only npx is present", async () => {
        const dir = await tempDir();
        const npx = join(dir, "npx");
        const marker = join(dir, "npx-ran.log");
        await writeFile(npx, `#!/bin/sh\necho ran >> "${marker}"\n`);
        await chmod(npx, 0o755);

        // Use a non-host platform so the host's pinned @openai/codex package does not match.
        const otherPlatform = process.platform === "linux" ? "darwin" : "linux";
        const machine = posixMachine(
            otherPlatform,
            { HOME: dir, PATH: `${dir}:/usr/bin:/bin` },
            [],
        );
        expect(await checkForeignAgentAvailable("codex-cli", machine)).toBe(false);
        await expect(readFile(marker, "utf8")).rejects.toThrow();
    });

    it("parses stdout before stderr for agy version", () => {
        expect(parseAgyVersion("1.5.30\n", "Warning: Node 1.2.3 deprecated\n")).toEqual([1, 5, 30]);
        expect(parseAgyVersion("", "agy 1.5.15\n")).toEqual([1, 5, 15]);
        expect(parseAgyVersion("no version", "still none")).toBeUndefined();
        expect(isAgyVersionSupported([1, 5, 14])).toBe(false);
        expect(isAgyVersionSupported([1, 5, 15])).toBe(true);
    });

    it("caches version probe by binary path and mtime and bounds slow binaries", async () => {
        const dir = await tempDir();
        const bin = join(dir, "agy");
        const countFile = join(dir, "count.txt");
        const cachePath = join(dir, "agy-version-cache.json");

        await writeFile(bin, `#!/bin/sh\necho x >> "${countFile}"\necho "1.5.30"\n`);
        await chmod(bin, 0o755);

        expect(
            await isAntigravityExecutableSupported(bin, {}, { cachePath, timeoutMs: 2_000 }),
        ).toBe(true);
        expect(
            await isAntigravityExecutableSupported(bin, {}, { cachePath, timeoutMs: 2_000 }),
        ).toBe(true);
        // Only invoked once despite two checks.
        expect((await readFile(countFile, "utf8")).trim().split("\n")).toHaveLength(1);

        // Changing binary size/mtime invalidates cache and detects downgrade.
        await writeFile(bin, `#!/bin/sh\necho x >> "${countFile}"\necho "1.5.14 (downgraded)"\n`);
        await chmod(bin, 0o755);
        expect(
            await isAntigravityExecutableSupported(bin, {}, { cachePath, timeoutMs: 2_000 }),
        ).toBe(false);
        expect((await readFile(countFile, "utf8")).trim().split("\n")).toHaveLength(2);

        // A hung binary times out quickly without blocking.
        const slow = join(dir, "slow-agy");
        await writeFile(slow, "#!/bin/sh\nsleep 30\n");
        await chmod(slow, 0o755);
        const start = performance.now();
        expect(await isAntigravityExecutableSupported(slow, {}, { timeoutMs: 300 })).toBe(false);
        expect(performance.now() - start).toBeLessThan(2_000);
    });
});

describe("acpDiscoverModels cancellation", () => {
    it("forwards AbortSignal into connect, terminates on abort, and removes abort listeners", async () => {
        const dir = await tempDir();
        const controller = new AbortController();
        let resolveExit!: (error: Error) => void;
        const exited = new Promise<Error>((resolve) => {
            resolveExit = resolve;
        });
        const terminate = vi.fn(() => resolveExit(new Error("stopped")));
        let receivedSignal: AbortSignal | undefined;

        const connect = vi.fn(async (_cwd: string, _client: unknown, signal?: AbortSignal) => {
            receivedSignal = signal;
            return {
                conn: {
                    newSession: () => new Promise<never>(() => undefined),
                    loadSession: () => Promise.reject(new Error("unused")),
                    resumeSession: () => Promise.reject(new Error("unused")),
                    setSessionConfigOption: () => Promise.reject(new Error("unused")),
                    prompt: () => Promise.reject(new Error("unused")),
                    cancel: () => Promise.resolve(),
                },
                init: { protocolVersion: 1 },
                exited,
                stderr: () => "",
                processGroups: () => [],
                terminate,
            };
        });

        const promise = acpDiscoverModels(connect, dir, controller.signal);
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(receivedSignal).toBe(controller.signal);
        controller.abort();

        await expect(promise).rejects.toThrow("Model discovery cancelled.");
        expect(terminate).toHaveBeenCalled();
        expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    });
});
