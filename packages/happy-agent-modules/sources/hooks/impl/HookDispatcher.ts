import { hooksSelect, type HookSubject } from "@slopus/happy-agent-hooks";
import type { Context } from "@steve.kite/stdlib";

import type { HookEventName } from "../HookConfiguration.js";
import type {
    AgentHook,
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
export class HookDispatcher<Runnable extends AgentHook> {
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
        subject: HookSubject | undefined,
        folder: HookFolder | undefined,
        input: Record<string, unknown>,
    ): Promise<HookOutcome> {
        if (this.#closed) return NOTHING;
        const groups = await this.#source.groups(ctx, event, folder);
        // Closing may have come while the hooks were read; nothing would end a hook started now.
        if (this.#closed) return NOTHING;
        const hooks = hooksSelect(groups, subject);
        if (hooks.length === 0) return NOTHING;
        const delivery: HookDelivery = { event, folder, input };
        const runOne = async (hook: Runnable): Promise<HookVerdict> => {
            const answer = await this.#runner.run(hook, delivery);
            const verdict: HookVerdict =
                answer.status === "failed" && hook.onFailure === "block"
                    ? {
                          status: "blocked",
                          reason: `${event} hook failed and is configured to block: ${answer.reason ?? "unknown failure"}`,
                      }
                    : answer;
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
        for (const hook of hooks) {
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
