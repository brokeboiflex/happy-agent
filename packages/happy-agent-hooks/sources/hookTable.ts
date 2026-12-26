/**
 * The hook configuration Claude Code and Codex share: event name → matcher groups → handlers.
 *
 * ```json
 * { "hooks": { "PreToolUse": [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "…" }] }] } }
 * ```
 *
 * Parsing is lenient the way both vendors are: an event the program does not fire, a handler
 * type it cannot run, or a handler that filters with Claude's `if` is skipped with a warning
 * instead of failing the whole file, so a configuration written for Claude Code or Codex keeps
 * the parts that apply.
 */
import { hookMatcherIsValid } from "./hookMatcher.js";
import type { Hook, HookGroup } from "./hookSelection.js";

const MAX_HANDLERS = 256;
const MAX_COMMAND_LENGTH = 16_384;

/** What a program that runs hooks adds to the shared format: its events and its time limits. */
export interface HookVocabulary<Event extends string> {
    readonly events: readonly Event[];
    /** Events a matcher means nothing on; one written there is ignored, as upstream. */
    readonly withoutMatcher?: ReadonlySet<Event>;
    /** The end of the warning about an event that is not one of these. */
    readonly unknownEvent: string;
    /** Seconds a handler may run before it is killed, when it names no `timeout` of its own. */
    readonly timeoutSeconds: {
        readonly default: number;
        readonly max: number;
        readonly events?: Partial<Record<Event, number>>;
    };
}

/** One command to run for an event. */
export interface HookCommand extends Hook {
    /** Shell form: run through `/bin/sh -c` or `%COMSPEC% /C`. Exec form when `args` is set. */
    readonly command: string;
    /** Codex's Windows-only replacement for `command`. */
    readonly commandWindows?: string;
    /** Claude's exec form: spawn `command` directly with these arguments and no shell. */
    readonly args?: readonly string[];
    readonly timeoutSeconds: number;
    /** Run in the background: the event never waits for it and it decides nothing. */
    readonly async: boolean;
    /** `block` makes a failed run (crash, timeout, bad output) block like exit code 2. */
    readonly onFailure: "continue" | "block";
}

export interface HookTable<Event extends string> {
    readonly events: ReadonlyMap<Event, readonly HookGroup<HookCommand>[]>;
    readonly warnings: readonly string[];
}

/** Parses the `hooks` object itself, as it appears in `hooks.json` or a `[hooks]` TOML table. */
export function hookTableParse<Event extends string>(
    value: unknown,
    label: string,
    vocabulary: HookVocabulary<Event>,
): HookTable<Event> {
    const warnings: string[] = [];
    const events = new Map<Event, HookGroup<HookCommand>[]>();
    if (value === undefined) return { events, warnings };
    if (!isRecord(value)) {
        warnings.push(`${label}: "hooks" must map event names to lists of matcher groups.`);
        return { events, warnings };
    }
    let handlerCount = 0;
    for (const [eventName, groups] of Object.entries(value)) {
        const event = vocabulary.events.find((known) => known === eventName);
        if (event === undefined) {
            warnings.push(`${label}: "${eventName}" ${vocabulary.unknownEvent}`);
            continue;
        }
        if (!Array.isArray(groups)) {
            warnings.push(`${label}: hooks.${event} must be a list of matcher groups.`);
            continue;
        }
        const parsedGroups: HookGroup<HookCommand>[] = [];
        groups.forEach((group: unknown, groupIndex) => {
            const where = `${label}: hooks.${event}[${String(groupIndex)}]`;
            if (!isRecord(group) || !Array.isArray(group.hooks)) {
                warnings.push(`${where} must be an object with a "hooks" list.`);
                return;
            }
            if (group.matcher !== undefined && typeof group.matcher !== "string") {
                warnings.push(`${where}.matcher must be a string.`);
                return;
            }
            const matcher =
                vocabulary.withoutMatcher?.has(event) === true ? undefined : group.matcher;
            if (!hookMatcherIsValid(matcher))
                warnings.push(
                    `${where}.matcher ${JSON.stringify(matcher)} is not a valid pattern and matches nothing.`,
                );
            const hooks: HookCommand[] = [];
            group.hooks.forEach((handler: unknown, handlerIndex) => {
                const handlerWhere = `${where}.hooks[${String(handlerIndex)}]`;
                if (handlerCount >= MAX_HANDLERS) {
                    warnings.push(
                        `${handlerWhere}: more than ${String(MAX_HANDLERS)} hooks; ignored.`,
                    );
                    return;
                }
                const { timeoutSeconds: limits } = vocabulary;
                const parsed = parseHandler(handler, handlerWhere, warnings, {
                    default: limits.events?.[event] ?? limits.default,
                    max: limits.max,
                });
                if (parsed === undefined) return;
                handlerCount += 1;
                hooks.push(parsed);
            });
            if (hooks.length > 0) parsedGroups.push({ matcher, hooks });
        });
        if (parsedGroups.length > 0) events.set(event, parsedGroups);
    }
    return { events, warnings };
}

function parseHandler(
    value: unknown,
    where: string,
    warnings: string[],
    timeouts: { readonly default: number; readonly max: number },
): HookCommand | undefined {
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
    const { command, commandWindows, args, timeout, async: background, onFailure } = value;
    if (!isCommand(command)) {
        warnings.push(`${where}.command must be a nonempty string.`);
        return undefined;
    }
    if (commandWindows !== undefined && !isCommand(commandWindows)) {
        warnings.push(`${where}.commandWindows must be a nonempty string.`);
        return undefined;
    }
    if (args !== undefined && !isStringList(args)) {
        warnings.push(`${where}.args must be a list of strings.`);
        return undefined;
    }
    if (
        timeout !== undefined &&
        (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0)
    ) {
        warnings.push(`${where}.timeout must be a positive number of seconds.`);
        return undefined;
    }
    if (background !== undefined && typeof background !== "boolean") {
        warnings.push(`${where}.async must be true or false.`);
        return undefined;
    }
    if (onFailure !== undefined && onFailure !== "continue" && onFailure !== "block") {
        warnings.push(`${where}.onFailure must be "continue" or "block".`);
        return undefined;
    }
    return {
        id: JSON.stringify([command, commandWindows, args, background === true]),
        command,
        ...(commandWindows === undefined ? {} : { commandWindows }),
        ...(args === undefined ? {} : { args }),
        timeoutSeconds: timeout === undefined ? timeouts.default : Math.min(timeout, timeouts.max),
        async: background === true,
        onFailure: onFailure ?? "continue",
    };
}

function isCommand(value: unknown): value is string {
    return typeof value === "string" && value.trim() !== "" && value.length <= MAX_COMMAND_LENGTH;
}

function isStringList(value: unknown): value is readonly string[] {
    return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
