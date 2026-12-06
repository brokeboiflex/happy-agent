import type { HookCommandHandler, HookEventName } from "../HookConfiguration.js";
import type { HookCommandRun } from "./runHookCommand.js";

/** Claude Code caps context and messages a hook returns at this many characters. */
export const MAX_HOOK_TEXT_CHARACTERS = 10_000;

/** Events whose plain stdout on exit 0 becomes context for the model, in both vendors. */
const PLAIN_TEXT_CONTEXT_EVENTS: ReadonlySet<HookEventName> = new Set([
    "SessionStart",
    "SubagentStart",
    "UserPromptSubmit",
]);

/** What one hook run said, in the terms every event understands. */
export interface HookRunVerdict {
    readonly status: "ok" | "blocked" | "failed";
    /** Why the action was blocked, or why the run failed. */
    readonly reason?: string;
    /** `additionalContext`, or plain stdout where that counts as context. */
    readonly context?: string;
    /** `continue: false`: stop the agent, with `stopReason` when given. */
    readonly stop?: { readonly reason?: string };
    readonly systemMessage?: string;
    readonly permissionDecision?: "allow" | "deny" | "ask" | "defer";
    /** PreToolUse's replacement arguments. */
    readonly updatedInput?: unknown;
}

/**
 * Reads one finished run. Exit 0 with a JSON object applies its fields; exit 0 with plain text
 * is context on the events that take it and nothing elsewhere; exit 2 blocks with stderr as the
 * reason; any other ending is a failure that blocks only when the handler says
 * `onFailure: "block"`. JSON is read only on exit 0, as Codex does: a crashed hook's half-written
 * output decides nothing.
 */
export function interpretHookRun(
    event: HookEventName,
    handler: HookCommandHandler,
    run: HookCommandRun,
): HookRunVerdict {
    const failure = (reason: string): HookRunVerdict =>
        handler.onFailure === "block"
            ? {
                  status: "blocked",
                  reason: `${event} hook failed and is configured to block: ${reason}`,
              }
            : { status: "failed", reason };
    if (run.spawnError !== undefined) return failure(`could not start: ${run.spawnError}`);
    if (run.timedOut) return failure(`timed out after ${String(handler.timeoutSeconds)} seconds`);
    if (run.exitCode === 2) {
        const reason = run.stderr.trim() || run.stdout.trim() || `Blocked by a ${event} hook.`;
        return { status: "blocked", reason: cap(reason) };
    }
    if (run.exitCode !== 0) {
        const detail = run.stderr.trim();
        return failure(
            `exited with code ${String(run.exitCode)}${detail === "" ? "" : `: ${cap(detail)}`}`,
        );
    }
    const stdout = run.stdout.trim();
    if (stdout === "") return { status: "ok" };
    if (!(stdout.startsWith("{") && stdout.endsWith("}"))) {
        return PLAIN_TEXT_CONTEXT_EVENTS.has(event)
            ? { status: "ok", context: cap(stdout) }
            : { status: "ok" };
    }
    let output: unknown;
    try {
        output = JSON.parse(stdout);
    } catch {
        return failure("printed output that starts like JSON but does not parse");
    }
    if (!isRecord(output)) return failure("printed JSON that is not an object");
    return verdictFromJson(event, output);
}

function verdictFromJson(event: HookEventName, output: Record<string, unknown>): HookRunVerdict {
    const specific = isRecord(output.hookSpecificOutput) ? output.hookSpecificOutput : {};
    const text = (value: unknown): string | undefined =>
        typeof value === "string" && value.trim() !== "" ? cap(value) : undefined;
    const reason = text(output.reason);
    const context = text(specific.additionalContext);
    const systemMessage = text(output.systemMessage);
    const stop = output.continue === false ? { reason: text(output.stopReason) } : undefined;
    const decision = specific.permissionDecision;
    const permissionDecision: HookRunVerdict["permissionDecision"] =
        decision === "allow" || decision === "deny" || decision === "ask" || decision === "defer"
            ? decision
            : // The deprecated top-level spelling Claude still maps.
              output.decision === "approve"
              ? "allow"
              : undefined;
    const base = {
        ...(context === undefined ? {} : { context }),
        ...(systemMessage === undefined ? {} : { systemMessage }),
        ...(stop === undefined
            ? {}
            : { stop: stop.reason === undefined ? {} : { reason: stop.reason } }),
        ...(permissionDecision === undefined ? {} : { permissionDecision }),
    };
    if (event === "PreToolUse" && permissionDecision === "deny") {
        return {
            ...base,
            status: "blocked",
            reason:
                text(specific.permissionDecisionReason) ?? reason ?? "Denied by a PreToolUse hook.",
        };
    }
    if (output.decision === "block") {
        return {
            ...base,
            status: "blocked",
            reason:
                reason ?? text(specific.permissionDecisionReason) ?? `Blocked by a ${event} hook.`,
        };
    }
    if (event === "PreToolUse" && specific.updatedInput !== undefined) {
        return { ...base, status: "ok", updatedInput: specific.updatedInput };
    }
    return { ...base, status: "ok" };
}

function cap(text: string): string {
    return text.length <= MAX_HOOK_TEXT_CHARACTERS
        ? text
        : `${text.slice(0, MAX_HOOK_TEXT_CHARACTERS)}\n[hook output truncated]`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
