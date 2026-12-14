import {
    checkAntigravitySignIn,
    checkOpencodeSignIn,
    defaultCliMachine,
    resolveAntigravityExecutable,
    resolveOpencodeExecutable,
    type CliMachine,
} from "@/core/cliExecutables.js";
import { resolveClaudeCodeExecutablePath } from "@/vendors/claude/resolveClaudeCodeExecutablePath.js";
import { resolveRealCodexLaunch } from "@/vendors/codexAppServer/resolveCodexExecutable.js";
import { acpGenericAgent } from "@/vendors/foreignAgents/acpGenericAgent.js";
import {
    AGY_VERSION_PROBE_TIMEOUT_MS,
    antigravityAgent,
    isAntigravityExecutableSupported,
} from "@/vendors/foreignAgents/antigravityAgent.js";
import { claudeCodeAgent } from "@/vendors/foreignAgents/claudeCodeAgent.js";
import { codexCliAgent } from "@/vendors/foreignAgents/codexCliAgent.js";
import { opencodeAgent } from "@/vendors/foreignAgents/opencodeAgent.js";
import type { ForeignAgent, ForeignAgentType } from "@/vendors/foreignAgents/ForeignAgent.js";

/** Every built-in foreign agent, by harness type. */
export const FOREIGN_AGENTS: Readonly<Record<Exclude<ForeignAgentType, "acp">, ForeignAgent>> =
    Object.freeze({
        "claude-code": claudeCodeAgent,
        "codex-cli": codexCliAgent,
        antigravity: antigravityAgent,
        opencode: opencodeAgent,
    });

/** The foreign agent behind harness `harness` of type `type`. */
export function foreignAgent(type: ForeignAgentType, harness: string): ForeignAgent {
    return type === "acp" ? acpGenericAgent(harness) : FOREIGN_AGENTS[type];
}

export interface ForeignAgentAvailabilityOptions {
    /** Optional disk cache path for Antigravity's version probe, keyed by `(path, mtimeMs, size)`. */
    readonly agyVersionCachePath?: string;
}

/**
 * Whether a built-in foreign harness can run on `machine` with no explicit configuration:
 * - `claude-code`: Happy's bundled Claude Code binary is present.
 * - `codex-cli`: a real Codex binary (pinned or installed `codex`) is present — never `npx` alone.
 * - `antigravity`: an installed `agy` meets the minimum version (1.5.15) AND is signed in; spawns
 *   nothing if absent.
 * - `opencode`: an installed `opencode` is present AND has saved credentials.
 * - `acp`: always false (opt-in).
 */
export async function checkForeignAgentAvailable(
    type: ForeignAgentType,
    machine: CliMachine = defaultCliMachine(),
    options: ForeignAgentAvailabilityOptions = {},
): Promise<boolean> {
    switch (type) {
        case "claude-code":
            try {
                resolveClaudeCodeExecutablePath();
                return true;
            } catch {
                return false;
            }
        case "codex-cli":
            return resolveRealCodexLaunch(machine.env, machine) !== undefined;
        case "antigravity": {
            const executable = resolveAntigravityExecutable(machine);
            if (executable === undefined) return false;
            const supported = await isAntigravityExecutableSupported(executable, machine.env, {
                timeoutMs: AGY_VERSION_PROBE_TIMEOUT_MS,
                ...(options.agyVersionCachePath === undefined
                    ? {}
                    : { cachePath: options.agyVersionCachePath }),
            });
            if (!supported) return false;
            return (
                (await checkAntigravitySignIn(
                    executable,
                    machine,
                    AGY_VERSION_PROBE_TIMEOUT_MS,
                )) === "signed_in"
            );
        }
        case "opencode": {
            const executable = resolveOpencodeExecutable(machine);
            if (executable === undefined) return false;
            return (await checkOpencodeSignIn(machine)) === "signed_in";
        }
        case "acp":
            return false;
    }
}
