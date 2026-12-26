// Runs Happy Agent's hook command runner for real on this machine and checks what Windows makes
// different: the `%ComSpec%` shell, `commandWindows`, stdin, exit codes, a quoted executable under
// "Program Files" (the documented OpenRGB command's shape), and a timeout that must end the
// whole process tree. Runs from source with the workspace installed, through tsx, which resolves
// the modules' `.js` imports to their sources: `pnpm exec tsx scripts/verify-hooks-windows.mts`.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { interpretHookRun } from "../packages/happy-agent-modules/sources/hooks/impl/interpretHookRun.ts";
import type { HookCommand } from "../packages/happy-agent-hooks/sources/index.ts";
import { HookProcesses } from "../packages/happy-agent-hooks/sources/node/index.ts";

const windows = process.platform === "win32";
const dir = mkdtempSync(join(tmpdir(), "hooks-win-"));
const node = JSON.stringify(process.execPath);
const failures: string[] = [];
const check = (name: string, ok: boolean, detail: unknown): void => {
    console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok ? "" : ` -> ${JSON.stringify(detail)}`}`);
    if (!ok) failures.push(name);
};
const script = (name: string, body: string): string => {
    const path = join(dir, name);
    writeFileSync(path, body);
    return JSON.stringify(path);
};
const handler = (fields: Partial<HookCommand>): HookCommand => ({
    id: "check",
    command: "exit 1",
    timeoutSeconds: 30,
    async: false,
    onFailure: "continue",
    ...fields,
});
const run = (
    fields: Partial<HookCommand>,
    input: Record<string, unknown> = { hook_event_name: "PreToolUse" },
) =>
    new HookProcesses().run(handler(fields), {
        cwd: dir,
        environment: process.env,
        input,
        stdout: "read",
    });

// 1. stdin JSON in, JSON decision out, through the shell.
const echo = script(
    "echo.mjs",
    `let d = ""; process.stdin.on("data", (c) => (d += c)).on("end", () => {
        const input = JSON.parse(d);
        process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse",
            additionalContext: "saw " + input.tool_input.command } }));
    });`,
);
{
    // Quotes, a backslash, and cmd's & reach the hook as data, never as shell syntax.
    const command = String.raw`dir "C:\x y" & echo ok`;
    const result = await run(
        { command: `${node} ${echo}`, commandWindows: `${node} ${echo}` },
        { hook_event_name: "PreToolUse", tool_input: { command } },
    );
    const verdict = interpretHookRun("PreToolUse", result);
    check(
        "stdin JSON reaches the hook and its JSON decision is read",
        verdict.context === `saw ${command}`,
        { result, verdict },
    );
}

// 2. commandWindows replaces command on Windows (command alone elsewhere).
const ok = script("ok.mjs", `process.exit(0);`);
{
    const result = await run({
        command: windows ? "exit 7" : `${node} ${ok}`,
        commandWindows: `${node} ${ok}`,
    });
    check("commandWindows is what runs on Windows", result.exitCode === 0, result);
}

// 3. Exit code 2 blocks with stderr as the reason.
const deny = script("deny.mjs", `process.stderr.write("rm is not allowed"); process.exit(2);`);
{
    const result = await run({ command: `${node} ${deny}` });
    const verdict = interpretHookRun("PreToolUse", result);
    check(
        "exit 2 blocks with stderr as the reason",
        verdict.status === "blocked" && verdict.reason === "rm is not allowed",
        { result, verdict },
    );
}

// 4. A quoted executable under "Program Files", as in the documented OpenRGB command.
{
    const programDir = windows
        ? join(process.env.ProgramFiles ?? "C:\\Program Files", "Hook Test")
        : join(dir, "Program Files", "Hook Test");
    mkdirSync(programDir, { recursive: true });
    const out = join(dir, "openrgb-args.txt");
    const fake = join(programDir, windows ? "fake-openrgb.cmd" : "fake-openrgb");
    writeFileSync(
        fake,
        windows ? `@echo off\r\necho %*> "${out}"\r\n` : `#!/bin/sh\necho "$@" > '${out}'\n`,
        { mode: 0o755 },
    );
    const result = await run({ command: `"${fake}" --mode static --color FF2000` });
    const args = (() => {
        try {
            return readFileSync(out, "utf8").trim();
        } catch {
            return "";
        }
    })();
    check(
        "a quoted Program Files executable runs with its arguments",
        result.exitCode === 0 && args === "--mode static --color FF2000",
        { result, args },
    );
    if (windows) rmSync(programDir, { recursive: true, force: true });
}

// 5. A timeout ends the hook and every process it started.
const pidFile = join(dir, "grandchild.pid");
const spawner = script(
    "spawner.mjs",
    `import { spawn } from "node:child_process"; import { writeFileSync } from "node:fs";
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
    setInterval(() => {}, 1000);`,
);
{
    const started = Date.now();
    const result = await run({ command: `${node} ${spawner}`, timeoutSeconds: 3 });
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const pid = Number(readFileSync(pidFile, "utf8"));
    let alive = true;
    try {
        process.kill(pid, 0);
    } catch {
        alive = false;
    }
    if (alive)
        try {
            process.kill(pid);
        } catch {
            /* gone */
        }
    check(
        "a timed-out hook is killed with everything it started",
        result.broken === "timed out after 3 seconds" && Date.now() - started < 15_000 && !alive,
        { result, pid, alive },
    );
}

// 6. Windows only: the shell is cmd.exe, so cmd syntax works.
if (windows) {
    const result = await run({ command: "echo %ComSpec%" });
    check(
        "hooks run under cmd.exe",
        result.exitCode === 0 && /cmd\.exe/i.test(result.stdout),
        result,
    );
    const where = spawnSync("where", ["node"], { encoding: "utf8" });
    console.log(`node on PATH: ${where.stdout.split(/\r?\n/)[0]}`);
}

rmSync(dir, { recursive: true, force: true });
console.log(failures.length === 0 ? "ALL PASSED" : `FAILED: ${failures.join("; ")}`);
process.exit(failures.length === 0 ? 0 : 1);
