import type { Context } from "@steve.kite/stdlib";

import { HOOK_EVENTS_WITH_MATCHERS, type HookEventName } from "../HookConfiguration.js";
import { hookMatcherMatches } from "./hookMatcher.js";
import type {
    Hook,
    HookDelivery,
    HookFolder,
    HookRunner,
    HookSource,
    HookVerdict,
} from "./hookPorts.js";

/** What every hook of one event concluded together. */
export interface HookOutcome {
    /** Joined reasons when any hook blocked. */
    readonly blocked?: string;
    readonly contexts: readonly string[];
    /** Any hook asked the run to stop. */
    readonly stop?: { readonly reason?: string };
    readonly updatedInput?: unknown;
}

const NOTHING: HookOutcome = { contexts: [] };

/**
 * Decides which hooks an event runs and what their answers add up to. It touches no file and no
 * process: hooks come through `HookSource`, and `HookRunner` runs them.
 */
export class HookDispatcher<Runnable extends Hook> {
    readonly #source: HookSource<Runnable>;
    readonly #runner: HookRunner<Runnable>;
    #closed = false;

    constructor(source: HookSource<Runnable>, runner: HookRunner<Runnable>) {
        this.#source = source;
        this.#runner = runner;
    }

    /** Runs nothing from now on, and ends every hook still running. */
    close(): void {
        this.#closed = true;
        this.#runner.close();
    }

    /** Runs every hook of one event that matches, and combines what they said. */
    async dispatch(
        ctx: Context,
        event: HookEventName,
        matchValues: readonly string[] | undefined,
        folder: HookFolder | undefined,
        input: Record<string, unknown>,
    ): Promise<HookOutcome> {
        if (this.#closed) return NOTHING;
        const groups = await this.#source.groups(ctx, event, folder);
        // Closing may have come while the hooks were read; nothing would end a hook started now.
        if (this.#closed) return NOTHING;
        const usesMatcher = HOOK_EVENTS_WITH_MATCHERS.has(event);
        // The same hook written twice runs once, as Claude Code does.
        const hooks = new Map<string, Runnable>();
        for (const group of groups) {
            // Not for tools: a guard that excludes one alias must go on seeing the tool's own name.
            const excludes = event === "StopFailure";
            if (usesMatcher && !hookMatcherMatches(group.matcher, matchValues ?? [], excludes))
                continue;
            for (const hook of group.hooks) if (!hooks.has(hook.id)) hooks.set(hook.id, hook);
        }
        if (hooks.size === 0) return NOTHING;
        const delivery: HookDelivery = { event, folder, input };
        const runOne = async (hook: Runnable): Promise<HookVerdict> => {
            const verdict = await this.#runner.run(hook, delivery);
            const label = `${event} hook ${hook.label}`;
            if (verdict.status === "failed")
                ctx.log.warn(`${label} failed: ${verdict.reason ?? "unknown failure"}`);
            else if (verdict.status === "blocked")
                ctx.log.info(`${label} blocked: ${verdict.reason ?? ""}`);
            if (verdict.systemMessage !== undefined)
                ctx.log.info(`${label} says: ${verdict.systemMessage}`);
            return verdict;
        };
        const synchronous: Promise<HookVerdict>[] = [];
        for (const hook of hooks.values()) {
            if (hook.async) {
                // Background hooks decide nothing; they only must not take the run down.
                void runOne(hook).catch(() => undefined);
                continue;
            }
            synchronous.push(runOne(hook));
        }
        const verdicts = await Promise.all(synchronous);
        const reasons = verdicts.flatMap((verdict) =>
            verdict.status === "blocked" && verdict.reason !== undefined ? [verdict.reason] : [],
        );
        const anyBlocked = verdicts.some((verdict) => verdict.status === "blocked");
        const stopping = verdicts.find((verdict) => verdict.stop !== undefined)?.stop;
        let updatedInput: unknown;
        if (!anyBlocked)
            for (const verdict of verdicts)
                if (verdict.updatedInput !== undefined) updatedInput = verdict.updatedInput;
        return {
            ...(anyBlocked
                ? {
                      blocked:
                          reasons.length > 0 ? reasons.join("\n\n") : `Blocked by a ${event} hook.`,
                  }
                : {}),
            contexts: verdicts.flatMap((verdict) =>
                verdict.context === undefined ? [] : [verdict.context],
            ),
            ...(stopping === undefined ? {} : { stop: stopping }),
            ...(updatedInput === undefined ? {} : { updatedInput }),
        };
    }
}
