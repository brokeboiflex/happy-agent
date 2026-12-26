/** The agent's own part of the hook format `@slopus/happy-agent-hooks` parses. */
import { hookTableParse, type HookTable, type HookVocabulary } from "@slopus/happy-agent-hooks";

/** Every event the hooks module fires, by its Claude Code and Codex name. */
export const HOOK_EVENT_NAMES = [
    "SessionStart",
    "SessionEnd",
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "PostToolUseFailure",
    "Notification",
    "Stop",
    "StopFailure",
    "SubagentStart",
    "SubagentStop",
    "PreCompact",
    "PostCompact",
    "Interrupt",
] as const;

export type HookEventName = (typeof HOOK_EVENT_NAMES)[number];

const VOCABULARY: HookVocabulary<HookEventName> = {
    events: HOOK_EVENT_NAMES,
    withoutMatcher: new Set<HookEventName>(["UserPromptSubmit", "Stop", "Interrupt"]),
    unknownEvent: "is not an event Happy Agent fires; ignored.",
    timeoutSeconds: {
        default: 600,
        max: 3_600,
        // The shorter defaults both vendors give events that must not hold anything up.
        events: { SessionEnd: 3, Interrupt: 3, UserPromptSubmit: 30 },
    },
};

/** The top level of a `hooks.json`: Codex's file plus the switches only the user file honors. */
export interface ParsedHookFile extends HookTable<HookEventName> {
    /** Claude's `disableAllHooks`: no hook from any source runs. */
    readonly disableAllHooks: boolean;
    /** Folders whose `happy.toml` hooks may run; a project cannot trust itself. */
    readonly trustedProjects: readonly string[];
}

/** Parses a whole `hooks.json` document. Throws only when it is not an object at all. */
export function parseHookFile(document: unknown, label: string): ParsedHookFile {
    if (!isRecord(document)) throw new Error("it must contain a JSON object.");
    const warnings: string[] = [];
    for (const key of Object.keys(document)) {
        if (!["description", "hooks", "disableAllHooks", "trustedProjects"].includes(key))
            warnings.push(`${label}: "${key}" is not a hooks setting and is ignored.`);
    }
    const table = parseHookTable(document.hooks, label);
    warnings.push(...table.warnings);
    let disableAllHooks = false;
    if (document.disableAllHooks !== undefined) {
        if (typeof document.disableAllHooks === "boolean")
            disableAllHooks = document.disableAllHooks;
        else warnings.push(`${label}: "disableAllHooks" must be true or false.`);
    }
    const trustedProjects: string[] = [];
    if (document.trustedProjects !== undefined) {
        if (
            Array.isArray(document.trustedProjects) &&
            document.trustedProjects.every((entry) => typeof entry === "string" && entry !== "")
        )
            trustedProjects.push(...(document.trustedProjects as string[]));
        else warnings.push(`${label}: "trustedProjects" must be a list of folder paths.`);
    }
    return { events: table.events, warnings, disableAllHooks, trustedProjects };
}

/** Parses the `hooks` object itself, as it appears in `hooks.json` or a `[hooks]` TOML table. */
export function parseHookTable(value: unknown, label: string): HookTable<HookEventName> {
    return hookTableParse(value, label, VOCABULARY);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
