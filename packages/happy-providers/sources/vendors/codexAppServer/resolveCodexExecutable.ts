import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, join } from "node:path";

import {
    defaultCliMachine,
    readCliEnv,
    resolveCodexCliExecutable,
    resolveNpxExecutable,
    type CliMachine,
} from "@/core/cliExecutables.js";
import type { AcpAgentLaunch } from "@/protocol/acp/AcpProvider.js";

const require = createRequire(import.meta.url);

/** The release Happy is tested against, fetched with `npx` only when nothing else is installed. */
export const CODEX_PINNED_VERSION = "0.160.1";

const TARGETS: Readonly<Record<string, readonly [triple: string, platformPackage: string]>> = {
    "darwin-arm64": ["aarch64-apple-darwin", "@openai/codex-darwin-arm64"],
    "darwin-x64": ["x86_64-apple-darwin", "@openai/codex-darwin-x64"],
    "linux-arm64": ["aarch64-unknown-linux-musl", "@openai/codex-linux-arm64"],
    "linux-x64": ["x86_64-unknown-linux-musl", "@openai/codex-linux-x64"],
    "win32-arm64": ["aarch64-pc-windows-msvc", "@openai/codex-win32-arm64"],
    "win32-x64": ["x86_64-pc-windows-msvc", "@openai/codex-win32-x64"],
};

/**
 * Find a real Codex binary on this machine (the pinned package binary or an installed `codex`),
 * never falling back to `npx`. Used to decide whether `codex_cli` should be on by default.
 */
export function resolveRealCodexLaunch(
    env: NodeJS.ProcessEnv = {},
    machine: CliMachine = defaultCliMachine(env),
): AcpAgentLaunch | undefined {
    const pinned = machine.platform === process.platform ? pinnedCodexExecutable() : undefined;
    if (pinned !== undefined) {
        const tools = join(dirname(dirname(pinned)), "codex-path");
        const path = readCliEnv(machine.env, "PATH", machine.platform) ?? "";
        return {
            command: pinned,
            args: ["app-server"],
            env: existsSync(tools) ? { ...env, PATH: `${tools}${delimiter}${path}` } : env,
        };
    }
    const codex = resolveCodexCliExecutable(machine);
    if (codex !== undefined) return { command: codex, args: ["app-server"], env };
    return undefined;
}

/**
 * How to start `codex app-server`: the pinned release installed with this package, then a `codex`
 * found through the shared CLI catalog/PATH, then the pinned release through `npx`. Returns
 * `undefined` when none of the three is present on this machine.
 */
export function resolveCodexAppServerLaunch(
    env: NodeJS.ProcessEnv = {},
    machine: CliMachine = defaultCliMachine(env),
): AcpAgentLaunch | undefined {
    const real = resolveRealCodexLaunch(env, machine);
    if (real !== undefined) return real;
    const npx = resolveNpxExecutable(machine);
    if (npx !== undefined) {
        return {
            command: npx,
            args: ["-y", `@openai/codex@${CODEX_PINNED_VERSION}`, "app-server"],
            env,
        };
    }
    return undefined;
}

/**
 * How to start `codex app-server`: the pinned release installed with this package, then an
 * installed `codex`, then the pinned release through `npx`. Falls back to bare `npx` when none
 * was found so an explicit launch reports a clear spawn error.
 */
export function codexAppServerLaunch(env: NodeJS.ProcessEnv = {}): AcpAgentLaunch {
    return (
        resolveCodexAppServerLaunch(env) ?? {
            command: "npx",
            args: ["-y", `@openai/codex@${CODEX_PINNED_VERSION}`, "app-server"],
            env,
        }
    );
}

function pinnedCodexExecutable(): string | undefined {
    const target = TARGETS[`${process.platform}-${process.arch}`];
    if (target === undefined) return undefined;
    const [triple, platformPackage] = target;
    try {
        const codex = createRequire(require.resolve("@openai/codex/package.json"));
        const root = dirname(codex.resolve(`${platformPackage}/package.json`));
        const executable = join(
            root,
            "vendor",
            triple,
            "bin",
            process.platform === "win32" ? "codex.exe" : "codex",
        );
        return existsSync(executable) ? executable : undefined;
    } catch {
        return undefined;
    }
}
