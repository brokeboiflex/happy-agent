import { hookMatcherMatches, type HookSubject } from "./hookMatcher.js";

/** One hook, as whoever decides which hooks an event runs knows it. */
export interface Hook {
    /** The same hook written twice has the same ID, and runs once. */
    readonly id: string;
}

export interface HookGroup<Runnable extends Hook> {
    /** Absent, `""` and `"*"` all match everything. */
    readonly matcher: string | undefined;
    readonly hooks: readonly Runnable[];
}

/** An event with nothing to test; only a matcher for everything selects it. */
const NAMELESS: HookSubject = { aliases: [] };

/** The hooks whose matcher selects the subject, in order, each once, as Claude Code does. */
export function hooksSelect<Runnable extends Hook>(
    groups: readonly HookGroup<Runnable>[],
    subject: HookSubject = NAMELESS,
): readonly Runnable[] {
    const hooks = new Map<string, Runnable>();
    for (const group of groups) {
        if (!hookMatcherMatches(group.matcher, subject)) continue;
        for (const hook of group.hooks) if (!hooks.has(hook.id)) hooks.set(hook.id, hook);
    }
    return [...hooks.values()];
}
