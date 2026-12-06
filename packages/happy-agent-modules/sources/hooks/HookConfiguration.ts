/**
 * The hook configuration Claude Code and Codex share: event name → matcher groups → handlers.
 *
 * ```json
 * { "hooks": { "PreToolUse": [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "…" }] }] } }
 * ```
 *
 * Parsing is lenient the way both vendors are: an event this product does not fire, a handler
 * type it cannot run, or a handler that filters with Claude's `if` is skipped with a warning
 * instead of failing the whole file, so a configuration written for Claude Code or Codex keeps
 * the parts that apply here.
 */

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

/** Events whose `matcher` selects anything; on the others a matcher is ignored, as upstream. */
export const HOOK_EVENTS_WITH_MATCHERS: ReadonlySet<HookEventName> = new Set([
    "SessionStart",
    "SessionEnd",
    "PreToolUse",
    "PostToolUse",
    "PostToolUseFailure",
    "Notification",
    "StopFailure",
    "SubagentStart",
    "SubagentStop",
    "PreCompact",
    "PostCompact",
]);

/** Seconds a handler may run before it is killed, when it names no `timeout` of its own. */
export const DEFAULT_HOOK_TIMEOUT_SECONDS = 600;
/** The shorter defaults both vendors give events that must not hold anything up. */
const SHORT_EVENT_TIMEOUT_SECONDS: Partial<Record<HookEventName, number>> = {
    SessionEnd: 3,
    Interrupt: 3,
    UserPromptSubmit: 30,
};
const MAX_HOOK_TIMEOUT_SECONDS = 3_600;
const MAX_HANDLERS = 256;
const MAX_COMMAND_LENGTH = 16_384;

/** One command to run for an event. */
export interface HookCommandHandler {
    /** Shell form: run through `/bin/sh -c` or `%COMSPEC% /C`. Exec form when `args` is set. */
    readonly command: string;
    /** Codex's Windows-only replacement for `command`. */
    readonly commandWindows?: string;
    /** Claude's exec form: spawn `command` directly with these arguments and no shell. */
    readonly args?: readonly string[];
    readonly timeoutSeconds: number;
    /** Run in the background: the event never waits for it and it decides nothing. */
    readonly async: boolean;
    readonly statusMessage?: string;
    /** `block` makes a failed run (crash, timeout, bad output) block like exit code 2. */
    readonly onFailure: "continue" | "block";
}

export interface HookMatcherGroup {
    /** Absent, `""` and `"*"` all match everything. */
    readonly matcher: string | undefined;
    readonly handlers: readonly HookCommandHandler[];
}

export type HookEventTable = ReadonlyMap<HookEventName, readonly HookMatcherGroup[]>;

export interface ParsedHookTable {
    readonly events: HookEventTable;
    readonly warnings: readonly string[];
}

/** The top level of a `hooks.json`: Codex's file plus the switches only the user file honors. */
export interface ParsedHookFile extends ParsedHookTable {
    /** Claude's `disableAllHooks`: no hook from any source runs. */
    readonly disableAllHooks: boolean;
    /** Folders whose `happy.toml` hooks may run; a project cannot trust itself. */
    readonly trustedProjects: readonly string[];
}

/** Parses a whole `hooks.json` document. Throws only when it is not an object at all. */
export function parseHookFile(document: unknown, label: string): ParsedHookFile {
    if (!isRecord(document)) throw new Error(`${label} must contain a JSON object.`);
    const warnings: string[] = [];
    for (const key of Object.keys(document)) {
        if (!["description", "hooks", "disableAllHooks", "trustedProjects"].includes(key))
            warnings.push(`${label}: "${key}" is not a hooks setting and is ignored.`);
    }
    const table =
        document.hooks === undefined
            ? { events: new Map(), warnings: [] }
            : parseHookTable(document.hooks, label);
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
export function parseHookTable(value: unknown, label: string): ParsedHookTable {
    const warnings: string[] = [];
    const events = new Map<HookEventName, HookMatcherGroup[]>();
    if (!isRecord(value)) {
        warnings.push(`${label}: "hooks" must map event names to lists of matcher groups.`);
        return { events, warnings };
    }
    let handlerCount = 0;
    for (const [eventName, groups] of Object.entries(value)) {
        if (!isHookEventName(eventName)) {
            warnings.push(`${label}: "${eventName}" is not an event Happy Agent fires; ignored.`);
            continue;
        }
        if (!Array.isArray(groups)) {
            warnings.push(`${label}: hooks.${eventName} must be a list of matcher groups.`);
            continue;
        }
        const parsedGroups: HookMatcherGroup[] = [];
        groups.forEach((group: unknown, groupIndex) => {
            const where = `${label}: hooks.${eventName}[${groupIndex}]`;
            if (!isRecord(group) || !Array.isArray(group.hooks)) {
                warnings.push(`${where} must be an object with a "hooks" list.`);
                return;
            }
            if (group.matcher !== undefined && typeof group.matcher !== "string") {
                warnings.push(`${where}.matcher must be a string.`);
                return;
            }
            const handlers: HookCommandHandler[] = [];
            group.hooks.forEach((handler: unknown, handlerIndex) => {
                const handlerWhere = `${where}.hooks[${handlerIndex}]`;
                if (handlerCount >= MAX_HANDLERS) {
                    warnings.push(`${handlerWhere}: more than ${MAX_HANDLERS} hooks; ignored.`);
                    return;
                }
                const parsed = parseHandler(handler, eventName, handlerWhere, warnings);
                if (parsed === undefined) return;
                handlerCount += 1;
                handlers.push(parsed);
            });
            if (handlers.length > 0)
                parsedGroups.push({
                    matcher: typeof group.matcher === "string" ? group.matcher : undefined,
                    handlers,
                });
        });
        if (parsedGroups.length > 0)
            events.set(eventName, [...(events.get(eventName) ?? []), ...parsedGroups]);
    }
    return { events, warnings };
}

function parseHandler(
    value: unknown,
    event: HookEventName,
    where: string,
    warnings: string[],
): HookCommandHandler | undefined {
    if (!isRecord(value)) {
        warnings.push(`${where} must be an object.`);
        return undefined;
    }
    if (value.type !== "command") {
        warnings.push(
            `${where}: hooks of type ${JSON.stringify(value.type)} are not supported here; only "command" runs.`,
        );
        return undefined;
    }
    if (value.if !== undefined) {
        // Claude's permission-rule filter. Running the hook without it would apply a policy to
        // calls it was never meant for, so a filtered hook is left out rather than widened.
        warnings.push(`${where}: the "if" filter is not supported here; the hook is skipped.`);
        return undefined;
    }
    if (!isCommand(value.command)) {
        warnings.push(`${where}.command must be a nonempty string.`);
        return undefined;
    }
    if (value.commandWindows !== undefined && !isCommand(value.commandWindows)) {
        warnings.push(`${where}.commandWindows must be a nonempty string.`);
        return undefined;
    }
    if (
        value.args !== undefined &&
        (!Array.isArray(value.args) || !value.args.every((arg) => typeof arg === "string"))
    ) {
        warnings.push(`${where}.args must be a list of strings.`);
        return undefined;
    }
    let timeoutSeconds = SHORT_EVENT_TIMEOUT_SECONDS[event] ?? DEFAULT_HOOK_TIMEOUT_SECONDS;
    if (value.timeout !== undefined) {
        if (
            typeof value.timeout !== "number" ||
            !Number.isFinite(value.timeout) ||
            value.timeout <= 0
        ) {
            warnings.push(`${where}.timeout must be a positive number of seconds.`);
            return undefined;
        }
        timeoutSeconds = Math.min(value.timeout, MAX_HOOK_TIMEOUT_SECONDS);
    }
    if (value.async !== undefined && typeof value.async !== "boolean") {
        warnings.push(`${where}.async must be true or false.`);
        return undefined;
    }
    if (
        value.onFailure !== undefined &&
        value.onFailure !== "continue" &&
        value.onFailure !== "block"
    ) {
        warnings.push(`${where}.onFailure must be "continue" or "block".`);
        return undefined;
    }
    return {
        command: value.command,
        ...(typeof value.commandWindows === "string"
            ? { commandWindows: value.commandWindows }
            : {}),
        ...(Array.isArray(value.args) ? { args: value.args as string[] } : {}),
        timeoutSeconds,
        async: value.async === true,
        ...(typeof value.statusMessage === "string" ? { statusMessage: value.statusMessage } : {}),
        onFailure: value.onFailure === "block" ? "block" : "continue",
    };
}

function isCommand(value: unknown): value is string {
    return typeof value === "string" && value.trim() !== "" && value.length <= MAX_COMMAND_LENGTH;
}

export function isHookEventName(value: string): value is HookEventName {
    return (HOOK_EVENT_NAMES as readonly string[]).includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
