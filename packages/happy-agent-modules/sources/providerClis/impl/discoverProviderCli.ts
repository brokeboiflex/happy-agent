import { findCliExecutable, resolveAntigravityCandidate } from "@slopus/happy-providers";

import type { ProviderCliInstallation } from "../ProviderCli.js";
import type { ProviderCliDefinition, ProviderCliMachine } from "./providerCliCatalog.js";
import { runProviderCliCommand } from "./runProviderCliCommand.js";

const CHECK_TIMEOUT_MS = 10_000;
const MISSING: ProviderCliInstallation = {
    status: "missing",
    path: null,
    version: null,
    source: null,
    desktopApp: null,
};

/**
 * Find the program the daemon would use: the most specific known location first — the vendor's
 * own installer, then the vendor's desktop application, then a package manager — and anything
 * else on `PATH` last. The program reports its own version.
 */
export async function discoverProviderCli(
    definition: ProviderCliDefinition,
    machine: ProviderCliMachine,
): Promise<ProviderCliInstallation> {
    const candidate =
        definition.id === "antigravity"
            ? resolveAntigravityCandidate(machine)
            : findCliExecutable(definition.program, definition.candidates(machine), machine);
    if (candidate === undefined) return MISSING;
    const result = await runProviderCliCommand(
        candidate.path,
        ["--version"],
        machine.env,
        CHECK_TIMEOUT_MS,
    );
    const version = /\d+\.\d+\.\d+[\w.+-]*/.exec(`${result.stdout}\n${result.stderr}`)?.[0];
    return {
        status: "installed",
        path: candidate.path,
        version: result.code === 0 && version !== undefined ? version : null,
        source: candidate.source,
        desktopApp: candidate.desktopApp ?? null,
    };
}
