import { hookRunFailure, hookTextCap, type HookRun } from "@slopus/happy-agent-hooks";

import type { HookEventName } from "../HookConfiguration.js";
import { hookAnswer } from "./hookAnswer.js";
import type { HookVerdict } from "./hookPorts.js";

/** Events whose plain stdout on exit 0 becomes context for the model, in both vendors. */
const PLAIN_TEXT_CONTEXT_EVENTS: ReadonlySet<HookEventName> = new Set([
    "SessionStart",
    "SubagentStart",
    "UserPromptSubmit",
]);

/**
 * Reads one finished run. Exit 0 with a JSON object applies its fields (`hookAnswer`); exit 0
 * with plain text is context on the events that take it and nothing elsewhere; exit 2 blocks with
 * stderr as the reason; any other ending is a failure. JSON is read only on exit 0, as Codex does: a crashed hook's half-written
 * output decides nothing.
 */
export function interpretHookRun(event: HookEventName, run: HookRun): HookVerdict {
    if (run.broken === undefined && run.exitCode === 2) {
        const reason = run.stderr.trim() || run.stdout.trim() || `Blocked by a ${event} hook.`;
        return { status: "blocked", reason: hookTextCap(reason) };
    }
    const failure = hookRunFailure(run);
    if (failure !== undefined) return { status: "failed", reason: failure };
    const stdout = run.stdout.trim();
    if (stdout === "") return { status: "ok" };
    if (!(stdout.startsWith("{") && stdout.endsWith("}"))) {
        return PLAIN_TEXT_CONTEXT_EVENTS.has(event)
            ? { status: "ok", context: hookTextCap(stdout) }
            : { status: "ok" };
    }
    let output: Record<string, unknown>;
    try {
        // Text between braces that parses is always an object.
        output = JSON.parse(stdout) as Record<string, unknown>;
    } catch {
        return {
            status: "failed",
            reason: "printed output that starts like JSON but does not parse",
        };
    }
    return hookAnswer(event, output);
}
