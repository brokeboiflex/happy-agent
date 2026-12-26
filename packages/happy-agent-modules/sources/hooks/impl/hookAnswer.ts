import { hookTextCap } from "@slopus/happy-agent-hooks";

import type { HookEventName } from "../HookConfiguration.js";
import type { HookVerdict } from "./hookPorts.js";

/**
 * What the JSON a hook answered with means, in the fields Claude Code and Codex share. An
 * `allow` changes nothing: a hook can refuse or rewrite a call, never skip its review.
 */
export function hookAnswer(event: HookEventName, output: Record<string, unknown>): HookVerdict {
    const specific = isRecord(output.hookSpecificOutput) ? output.hookSpecificOutput : {};
    const reason = text(output.reason);
    const permissionReason = text(specific.permissionDecisionReason);
    const context = text(specific.additionalContext);
    const systemMessage = text(output.systemMessage);
    const stopReason = text(output.stopReason);
    const base = {
        ...(context === undefined ? {} : { context }),
        ...(systemMessage === undefined ? {} : { systemMessage }),
        ...(output.continue === false
            ? { stop: stopReason === undefined ? {} : { reason: stopReason } }
            : {}),
    };
    if (event === "PreToolUse" && specific.permissionDecision === "deny") {
        return {
            ...base,
            status: "blocked",
            reason: permissionReason ?? reason ?? "Denied by a PreToolUse hook.",
        };
    }
    if (output.decision === "block") {
        return {
            ...base,
            status: "blocked",
            reason: reason ?? permissionReason ?? `Blocked by a ${event} hook.`,
        };
    }
    if (event === "PreToolUse" && specific.updatedInput !== undefined) {
        return { ...base, status: "ok", updatedInput: specific.updatedInput };
    }
    return { ...base, status: "ok" };
}

function text(value: unknown): string | undefined {
    return typeof value === "string" && value.trim() !== "" ? hookTextCap(value) : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
