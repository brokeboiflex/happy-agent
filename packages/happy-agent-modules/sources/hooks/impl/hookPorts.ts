import type { Context } from "@steve.kite/stdlib";

import type { HookEventName } from "../HookConfiguration.js";

/**
 * The two sides `HookDispatcher` works between. It decides which hooks an event runs and what
 * their answers add up to; where hooks are written down and how one is run are not its business.
 * `HooksModule` owns both adapters and joins them, so nothing outside the module supplies them.
 */

/** Where an agent works, as hooks need it. */
export interface HookFolder {
    readonly cwd: string;
    readonly onThisMachine: boolean;
}

/** One hook as the dispatcher knows it. How it runs is between the source and the runner. */
export interface Hook {
    /** The same hook written twice has the same ID, and runs once. */
    readonly id: string;
    /** What the log calls it, with where it was written. */
    readonly label: string;
    /** The event never waits for it and it decides nothing. */
    readonly async: boolean;
}

export interface HookGroup<Runnable extends Hook> {
    /** Absent, `""` and `"*"` all match everything. */
    readonly matcher: string | undefined;
    readonly hooks: readonly Runnable[];
}

/** Port: the hooks that apply right now. Adapter: `HookFiles`. */
export interface HookSource<Runnable extends Hook> {
    groups(
        ctx: Context,
        event: HookEventName,
        folder: HookFolder | undefined,
    ): Promise<readonly HookGroup<Runnable>[]>;
}

/** One event, as a hook receives it. */
export interface HookDelivery {
    readonly event: HookEventName;
    /** The agent's folder, or none for an event about no folder. */
    readonly folder: HookFolder | undefined;
    readonly input: Readonly<Record<string, unknown>>;
}

/** What one hook answered, in the terms every event understands. */
export interface HookVerdict {
    readonly status: "ok" | "blocked" | "failed";
    /** Why the action was blocked, or why the hook failed. */
    readonly reason?: string;
    /** Text for the model to read. */
    readonly context?: string;
    /** Stop the agent, with the reason when given. */
    readonly stop?: { readonly reason?: string };
    readonly systemMessage?: string;
    readonly permissionDecision?: "allow" | "deny" | "ask" | "defer";
    /** PreToolUse's replacement arguments. */
    readonly updatedInput?: unknown;
}

/** Port: gives one hook an event and returns its answer. Adapter: `HookCommands`. */
export interface HookRunner<Runnable extends Hook> {
    /** Never rejects because of the hook: one that could not run answers `failed`. */
    run(hook: Runnable, delivery: HookDelivery): Promise<HookVerdict>;
    /** Ends every hook still running. */
    close(): void;
}
