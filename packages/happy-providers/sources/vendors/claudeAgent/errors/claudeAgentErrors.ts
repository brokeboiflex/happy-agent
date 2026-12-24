import type { SDKAssistantMessageError, SDKRateLimitInfo } from "@anthropic-ai/claude-agent-sdk";

import { isNetworkFailure } from "@/core/isNetworkFailure.js";
import type { SessionErrorKind, SessionProviderError } from "@/core/SessionEvent.js";
import {
    harnessErrorKind,
    harnessLimitOf,
    harnessProviderError,
    providerErrorTypeOfStatus,
} from "@/harness/index.js";
import { classifyClaudeError, claudeErrorKind } from "@/vendors/claude/errors/claudeErrors.js";

/** A turn Claude Code reported as failed, already translated while its circumstances were known. */
export class ClaudeTurnError extends Error {
    constructor(
        message: string,
        readonly providerError: SessionProviderError,
    ) {
        super(message);
    }
}

/** Claude Code's code for a failure it left unnamed but gave an HTTP status. */
const CODE_OF_TYPE: Partial<Record<SessionProviderError["type"], SDKAssistantMessageError>> = {
    authentication: "authentication_failed",
    out_of_tokens: "billing_error",
    rate_limit: "rate_limit",
    server_overloaded: "overloaded",
    internal_server_error: "server_error",
};

/**
 * A failed Claude Code turn, translated by the classifier Happy's own Claude sessions use.
 *
 * The limiter's report belongs to the long-lived query, not the turn, so it is read only for a
 * failure marked as a limit, and only when it rejected the account for a window that has not
 * reset: neither an unrelated failure nor a momentary throttle may inherit a spent window.
 */
export function claudeTurnError(turn: {
    readonly message: string;
    readonly status: number | null | undefined;
    readonly assistantError: SDKAssistantMessageError | undefined;
    readonly rateLimitInfo: SDKRateLimitInfo | undefined;
    readonly now: number;
}): ClaudeTurnError {
    const named = turn.assistantError === "unknown" ? undefined : turn.assistantError;
    const byStatus = providerErrorTypeOfStatus(turn.status);
    const code = named ?? (byStatus === undefined ? undefined : CODE_OF_TYPE[byStatus]);
    const limited = code === "rate_limit" || code === "billing_error" || turn.status === 429;
    const resetsAt = turn.rateLimitInfo?.resetsAt;
    const current =
        limited &&
        turn.rateLimitInfo?.status === "rejected" &&
        resetsAt !== undefined &&
        resetsAt * 1_000 > turn.now;
    const translated = classifyClaudeError({
        ...(code === undefined ? {} : { assistantError: code }),
        ...(typeof turn.status === "number" ? { error: { status: turn.status } } : {}),
        message: turn.message,
        ...(current && turn.rateLimitInfo !== undefined
            ? { rateLimitInfo: turn.rateLimitInfo }
            : {}),
    });
    // Without a limiter report, only Claude Code's sentence tells a spent window from a throttle.
    const spent =
        translated.type === "rate_limit" &&
        harnessLimitOf({ message: turn.message, status: 429 }) === "spent";
    const unreachable =
        translated.type === "unclassified" &&
        named === undefined &&
        typeof turn.status !== "number" &&
        isNetworkFailure(undefined, turn.message);
    return new ClaudeTurnError(
        turn.message,
        spent
            ? { ...translated, type: "out_of_tokens" }
            : unreachable
              ? harnessProviderError("network", new Error(turn.message))
              : translated,
    );
}

/**
 * A model switch Claude Code refused. It asks the API about the model before the turn starts, so
 * an account the API turns away fails here, with nothing but a sentence to say why.
 */
export function claudeModelSwitchError(
    error: unknown,
    limiter: { readonly rateLimitInfo: SDKRateLimitInfo | undefined; readonly now: number },
): unknown {
    if (!(error instanceof Error)) return error;
    const message = error.message;
    const status = /^API error: (\d{3})\b/iu.exec(message)?.[1];
    if (/^Network error\b/iu.test(message)) {
        return new ClaudeTurnError(message, harnessProviderError("network", error));
    }
    const signedOut = /^Authentication failed\b/iu.test(message);
    if (status === undefined && !signedOut) return error;
    return claudeTurnError({
        message,
        status: status === undefined ? undefined : Number(status),
        assistantError: signedOut ? "authentication_failed" : undefined,
        ...limiter,
    });
}

/** Any failure of a Claude Code session; one that is not a turn's is this machine's process. */
export function claudeAgentProviderError(error: unknown): SessionProviderError {
    if (error instanceof ClaudeTurnError) return error.providerError;
    return harnessProviderError("unclassified", error);
}

/**
 * The terminal error kind of a Claude Code failure. Claude Code compacts its own context, so a
 * turn it still calls too long is one it could not shrink: only a fresh context can answer it.
 */
export function claudeAgentErrorKind(
    error: unknown,
    providerError: SessionProviderError,
): SessionErrorKind {
    return error instanceof ClaudeTurnError &&
        claudeErrorKind(error.message, providerError) === "context_overflow"
        ? "context_overflow"
        : harnessErrorKind(providerError);
}
