import { readFileSync, statSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import {
    defaultCliMachine,
    resolveAntigravityExecutable,
    runCliProbe,
} from "@/core/cliExecutables.js";

import type { SessionReasoningEffort } from "@/core/SessionRunRequest.js";
import type { AcpConnect } from "@/protocol/acp/AcpConnection.js";
import type { AcpAgentLaunch } from "@/protocol/acp/AcpProvider.js";
import type { AcpSelectValue } from "@/protocol/acp/impl/acpConfigOptions.js";
import { antigravityHappyOnly } from "@/vendors/foreignAgents/antigravityHappyOnly.js";
import {
    acpSpawnConnect,
    createAcpForeignAgentProvider,
    foreignAgentLaunch,
    foreignAgentModelName,
    type ForeignAgent,
    type ForeignAgentModel,
} from "@/vendors/foreignAgents/ForeignAgent.js";

const THREE = ["low", "medium", "high"] as const;
/** Efforts Antigravity spells as a model-value suffix, in Happy's picker order. */
const EFFORT_SUFFIXES: readonly SessionReasoningEffort[] = [
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
];

/** The first `agy` known to run Happy's custom agent: no tools of its own, Happy's MCP allowed. */
export const MIN_AGY_VERSION = [1, 5, 15] as const;
/** Bound startup and launch version probes so a hung binary cannot stall startup. */
export const AGY_VERSION_PROBE_TIMEOUT_MS = 3_000;

interface CachedAgyVersion {
    readonly path: string;
    readonly mtimeMs: number;
    readonly size: number;
    readonly version: readonly [number, number, number];
}

const memoryVersionCache = new Map<string, CachedAgyVersion>();

const models: readonly ForeignAgentModel[] = [
    model("gemini-4-carbon", "Gemini 4 Carbon", THREE, "medium"),
    model("gemini-4-argon", "Gemini 4 Argon", THREE, "medium"),
    model("gemini-3.8-flash", "Gemini 3.8 Flash", THREE, "high"),
    model("gemini-4-hydrogen", "Gemini 4 Hydrogen", [...THREE, "xhigh"], "medium"),
    model("claude-opus-5-5", "Claude Opus 5.5 (Antigravity)", THREE, "medium"),
    model("claude-sonnet-5-5", "Claude Sonnet 5.5 (Antigravity)", THREE, "medium"),
    model("gpt-oss-120b", "GPT-OSS 120B (Antigravity)", ["medium"], "medium"),
];

/**
 * Google Antigravity through its own ACP server, `agy acp`, with the signed-in `agy` CLI.
 *
 * Happy starts agy as a custom agent with none of agy's own tools but web search (see
 * {@link antigravityHappyOnly}), so it reads, writes, runs commands and starts sub-agents only
 * through Happy's bridged tools, under Happy's one sandbox and reviewer. agy asks before every
 * MCP call; those asks are approved, because Happy decides each call when it runs. Happy's
 * instructions and a guide to its tools become the end of agy's system prompt.
 */
export const antigravityAgent: ForeignAgent = {
    type: "antigravity",
    modelPrefix: "antigravity",
    label: "Antigravity",
    createProvider: (options) => createAcpForeignAgentProvider(antigravityAgent, options),
    connect: (start) => {
        const launch = defaultAntigravityLaunch(start);
        // A configured command may be any adapter, run as it is; only Happy's own launch is known
        // to take a custom agent, and only it is version-checked, until it passes once.
        if (start.command !== undefined) return acpSpawnConnect(launch);
        return happyAgyConnect(launch, false);
    },
    connectReadOnly: (start) => {
        // A configured command runs as it is, with whatever tools it brings.
        if (start.command !== undefined) {
            throw new Error(
                "A configured Antigravity command cannot be started without its own tools.",
            );
        }
        return happyAgyConnect(defaultAntigravityLaunch(start), true);
    },
    models,
    effortsPerModel: true,
    modelsFromSelector,
    profile: {
        modelOptions: (selected, effort) => {
            const name = foreignAgentModelName("antigravity", selected);
            if (name === undefined) return [];
            const known = models.find((candidate) => candidate.id === selected);
            const level = effort ?? known?.defaultEffort ?? "medium";
            // agy names most models plainly and takes the effort as its thinking level; a model
            // it serves at one effort only carries that effort in its name. Only the value agy
            // offers is set, and a model with no thinking level (the Orchestrators), which agy
            // refuses one for, gets none.
            return [
                { configId: "model", value: name },
                { configId: "model", value: `${name}-${level}` },
                { configId: "thought_level", category: "thought_level", value: level },
            ];
        },
        // agy 1.5.10 declared about 60 KB of MCP tools to its model and dropped the rest without a
        // way to call them; the margin leaves room for its own schema additions. 1.5.15 shows its
        // model only the tools' names, and call_tool describes them.
        toolDeclarationBudget: 48_000,
        // One mode for every Happy mode: agy's `default` asks before each MCP call, and before any
        // edit or command of its own should it ever have tools again. Happy's own mode decides
        // what its tools may do.
        permissionOptions: () => [{ configId: "mode", value: "default" }],
        systemPromptMeta: (prompt) => ({ antigravity: { systemPrompt: { append: prompt } } }),
    },
    credentialEnvironment: (credentials) =>
        credentials.apiKey === undefined ? {} : { GEMINI_API_KEY: credentials.apiKey },
};

/** Happy's own agy launch, version-checked until it passes once, as Happy's custom agent. */
function happyAgyConnect(launch: AcpAgentLaunch, readOnly: boolean): AcpConnect {
    const connect = antigravityHappyOnly(launch, { readOnly });
    let checked: Promise<void> | undefined;
    return async (cwd, client, signal) => {
        if (signal?.aborted) throw new Error("Antigravity connection cancelled.");
        checked ??= requireAgyVersion(launch).catch((error: unknown) => {
            checked = undefined;
            throw error;
        });
        await checked;
        if (signal?.aborted) throw new Error("Antigravity connection cancelled.");
        const connection = await connect(cwd, client, signal);
        const capabilities = connection.init.agentCapabilities;
        return {
            ...connection,
            init: {
                ...connection.init,
                agentCapabilities: {
                    ...capabilities,
                    mcpCapabilities: { ...capabilities?.mcpCapabilities, http: true },
                },
            },
        };
    };
}

/**
 * agy lists most models by name and takes their effort as a separate thinking level, and names a
 * model it serves at one effort only with that effort (`gpt-oss-120b-medium`). Each base name
 * becomes one Happy model: a suffixed one at its suffixes, a plain one at the thinking levels agy
 * offered once it was selected (discovery records them as `meta.efforts`). A model agy offers no
 * thinking level for is listed at medium alone, which is never sent. Without a record, the
 * curated list or the three common levels stand in.
 */
function modelsFromSelector(values: readonly AcpSelectValue[]): readonly ForeignAgentModel[] {
    const grouped = new Map<
        string,
        {
            label: string;
            efforts: Set<SessionReasoningEffort>;
            offered: readonly SessionReasoningEffort[] | undefined;
        }
    >();
    for (const { value, name, meta } of values) {
        const effort = EFFORT_SUFFIXES.find((level) => value.endsWith(`-${level}`));
        const base = effort === undefined ? value : value.slice(0, -(effort.length + 1));
        const reported = meta?.["efforts"];
        const entry = grouped.get(base) ?? {
            label: modelLabel(base, name, effort),
            efforts: new Set(),
            offered: Array.isArray(reported)
                ? EFFORT_SUFFIXES.filter((level) => reported.includes(level))
                : undefined,
        };
        if (effort !== undefined) entry.efforts.add(effort);
        grouped.set(base, entry);
    }
    return [...grouped].map(([base, { label, efforts, offered }]) => {
        const levels = EFFORT_SUFFIXES.filter((level) => efforts.has(level));
        const curated = models.find((candidate) => candidate.id === `antigravity/${base}`);
        const effortLevels =
            levels.length > 0
                ? levels
                : offered !== undefined
                  ? offered.length > 0
                      ? offered
                      : (["medium"] as const)
                  : (curated?.effortLevels ?? THREE);
        const defaultEffort =
            curated !== undefined && effortLevels.includes(curated.defaultEffort)
                ? curated.defaultEffort
                : effortLevels.includes("medium")
                  ? "medium"
                  : effortLevels[0]!;
        return model(base, curated?.name ?? label, effortLevels, defaultEffort);
    });
}

/** The agent's label for a model, without the effort it appends to it. */
function modelLabel(
    base: string,
    name: string,
    effort: SessionReasoningEffort | undefined,
): string {
    if (effort === undefined) return name;
    const trimmed = name.replace(new RegExp(`[\\s(-]*${effort}\\)?$`, "i"), "").trim();
    return trimmed.length > 0 && trimmed !== name ? trimmed : base;
}

function model(
    name: string,
    label: string,
    effortLevels: ForeignAgentModel["effortLevels"],
    defaultEffort: ForeignAgentModel["defaultEffort"],
): ForeignAgentModel {
    return {
        id: `antigravity/${name}`,
        name: label,
        effortLevels,
        defaultEffort,
        contextWindow: 1_000_000,
    };
}

function defaultAntigravityLaunch(start: Parameters<ForeignAgent["connect"]>[0]): AcpAgentLaunch {
    const command =
        start.command === undefined
            ? (resolveAntigravityExecutable(defaultCliMachine(start.env)) ?? "agy")
            : undefined;
    return foreignAgentLaunch(start, { command: command ?? "agy", args: ["acp"] });
}

/** Whether `version` (`[major, minor, patch]`) is at least `MIN_AGY_VERSION`. */
export function isAgyVersionSupported(version: readonly [number, number, number]): boolean {
    for (const [index, part] of version.entries()) {
        const minimum = MIN_AGY_VERSION[index]!;
        if (part > minimum) return true;
        if (part < minimum) return false;
    }
    return true;
}

/**
 * Parse the `major.minor.patch` tuple printed by `agy --version`, checking `stdout` first so
 * warnings on `stderr` cannot shadow the version printed on `stdout`.
 */
export function parseAgyVersion(
    stdout: string,
    stderr?: string,
): readonly [number, number, number] | undefined {
    const fromStdout = parseSemverTuple(stdout);
    if (fromStdout !== undefined) return fromStdout;
    return stderr === undefined ? undefined : parseSemverTuple(stderr);
}

function parseSemverTuple(text: string): readonly [number, number, number] | undefined {
    const found = /(\d+)\.(\d+)\.(\d+)/u.exec(text);
    if (found === null) return undefined;
    return [Number(found[1]), Number(found[2]), Number(found[3])];
}

function statSignature(
    command: string,
): { readonly mtimeMs: number; readonly size: number } | undefined {
    try {
        const facts = statSync(command);
        return facts.isFile() ? { mtimeMs: facts.mtimeMs, size: facts.size } : undefined;
    } catch {
        return undefined;
    }
}

function readCachedVersion(
    command: string,
    signature: { readonly mtimeMs: number; readonly size: number },
    cachePath?: string,
): readonly [number, number, number] | undefined {
    const hit = memoryVersionCache.get(command);
    if (hit !== undefined && hit.mtimeMs === signature.mtimeMs && hit.size === signature.size) {
        return hit.version;
    }
    if (cachePath === undefined) return undefined;
    try {
        const raw = JSON.parse(readFileSync(cachePath, "utf8")) as Partial<CachedAgyVersion>;
        if (
            raw.path === command &&
            raw.mtimeMs === signature.mtimeMs &&
            raw.size === signature.size &&
            Array.isArray(raw.version) &&
            raw.version.length === 3 &&
            raw.version.every((n) => typeof n === "number" && Number.isInteger(n) && n >= 0)
        ) {
            const entry: CachedAgyVersion = {
                path: command,
                mtimeMs: signature.mtimeMs,
                size: signature.size,
                version: [raw.version[0]!, raw.version[1]!, raw.version[2]!],
            };
            memoryVersionCache.set(command, entry);
            return entry.version;
        }
    } catch {
        // Missing or unreadable cache file is ignored.
    }
    return undefined;
}

async function writeCachedVersion(entry: CachedAgyVersion, cachePath?: string): Promise<void> {
    memoryVersionCache.set(entry.path, entry);
    if (cachePath === undefined) return;
    try {
        await mkdir(dirname(cachePath), { recursive: true, mode: 0o700 });
        const temporary = `${cachePath}.${process.pid}.tmp`;
        await writeFile(temporary, JSON.stringify(entry), { mode: 0o600 });
        await rename(temporary, cachePath);
    } catch {
        // Cache persistence is best-effort and never blocks availability checks.
    }
}

export interface AntigravityVersionCheckOptions {
    readonly timeoutMs?: number;
    readonly cachePath?: string;
}

/**
 * Check whether an installed `agy` executable meets `MIN_AGY_VERSION`, caching parsed versions by
 * `(path, mtimeMs, size)` in memory and optionally on disk across reloads. Never throws.
 */
export async function isAntigravityExecutableSupported(
    command: string,
    env: Readonly<NodeJS.ProcessEnv>,
    options: AntigravityVersionCheckOptions | number = {},
): Promise<boolean> {
    const timeoutMs =
        typeof options === "number" ? options : (options.timeoutMs ?? AGY_VERSION_PROBE_TIMEOUT_MS);
    const cachePath = typeof options === "number" ? undefined : options.cachePath;
    const signature = statSignature(command);
    if (signature !== undefined) {
        const cached = readCachedVersion(command, signature, cachePath);
        if (cached !== undefined) return isAgyVersionSupported(cached);
    }
    const result = await runCliProbe(command, ["--version"], { ...process.env, ...env }, timeoutMs);
    if (result.timedOut || result.code !== 0) return false;
    const version = parseAgyVersion(result.stdout, result.stderr);
    if (version === undefined) return false;
    if (signature !== undefined) {
        await writeCachedVersion(
            { path: command, mtimeMs: signature.mtimeMs, size: signature.size, version },
            cachePath,
        );
    }
    return isAgyVersionSupported(version);
}

/** Fail with a clear message when the installed `agy` is missing or older than Happy needs. */
async function requireAgyVersion(launch: AcpAgentLaunch): Promise<void> {
    const required = MIN_AGY_VERSION.join(".");
    const signature = statSignature(launch.command);
    if (signature !== undefined) {
        const cached = readCachedVersion(launch.command, signature);
        if (cached !== undefined) {
            if (isAgyVersionSupported(cached)) return;
            throw new Error(
                `Happy needs Antigravity's agy ${required} or newer, but ${cached.join(".")} is installed. Update Antigravity and try again.`,
            );
        }
    }
    const result = await runCliProbe(
        launch.command,
        ["--version"],
        { ...process.env, ...launch.env },
        AGY_VERSION_PROBE_TIMEOUT_MS,
    );
    if (result.code === null) {
        throw new Error(
            result.timedOut
                ? `Antigravity's agy --version timed out after ${AGY_VERSION_PROBE_TIMEOUT_MS}ms.`
                : `Antigravity's agy command was not found. Install Antigravity ${required} or newer and sign in to agy.`,
        );
    }
    if (result.code !== 0) {
        const detail = (result.stderr || result.stdout).trim();
        throw new Error(
            `Could not read the version of Antigravity's agy (exit ${String(result.code)})${detail.length === 0 ? "." : `: ${detail}`}`,
        );
    }
    const version = parseAgyVersion(result.stdout, result.stderr);
    if (version === undefined) {
        const combined = (result.stdout || result.stderr).trim();
        throw new Error(`Could not read the version of Antigravity's agy from "${combined}".`);
    }
    if (signature !== undefined) {
        memoryVersionCache.set(launch.command, {
            path: launch.command,
            mtimeMs: signature.mtimeMs,
            size: signature.size,
            version,
        });
    }
    if (!isAgyVersionSupported(version)) {
        throw new Error(
            `Happy needs Antigravity's agy ${required} or newer, but ${version.join(".")} is installed. Update Antigravity and try again.`,
        );
    }
}
