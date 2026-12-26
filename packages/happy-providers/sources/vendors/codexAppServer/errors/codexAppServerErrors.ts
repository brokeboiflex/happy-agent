import { isNetworkFailure } from "@/core/isNetworkFailure.js";
import type { SessionErrorKind, SessionProviderError } from "@/core/SessionEvent.js";
import {
    extractHarnessErrorText,
    harnessErrorKind,
    harnessLimitOf,
    harnessProviderError,
    providerErrorTypeOfStatus,
} from "@/harness/index.js";
import {
    CodexRpcError,
    CodexTurnError,
} from "@/vendors/codexAppServer/impl/CodexAppServerClient.js";

/**
 * What Codex's own error codes mean (`CodexErrorInfo` in `codex app-server generate-ts`). A code
 * listed here decides alone, except that a rate limit can say it lasts. A session budget is the person's own
 * setting rather than the account's allowance, so it is not a spent account.
 */
const CODEX_ERROR_TYPES: ReadonlyMap<string, SessionProviderError["type"]> = new Map([
    ["usageLimitExceeded", "out_of_tokens"],
    ["usageNotIncluded", "out_of_tokens"],
    ["rateLimitExceeded", "rate_limit"],
    ["serverOverloaded", "server_overloaded"],
    ["flexUnavailable", "server_overloaded"],
    ["internalServerError", "internal_server_error"],
    ["unauthorized", "authentication"],
    ["contextWindowExceeded", "unclassified"],
    ["sessionBudgetExceeded", "unclassified"],
    ["cyberPolicy", "unclassified"],
    ["misalignmentPolicyViolation", "unclassified"],
    ["tooManyDenials", "unclassified"],
    ["badRequest", "unclassified"],
    ["sandboxError", "unclassified"],
    ["threadRollbackFailed", "unclassified"],
]);

/** Codes for a connection to the vendor that failed; without an HTTP status it never answered. */
const CODEX_CONNECTION_CODES = [
    "httpConnectionFailed",
    "responseStreamConnectionFailed",
    "responseStreamDisconnected",
];

/** A Codex CLI failure in the shared vocabulary. */
export function codexAppServerProviderError(error: unknown): SessionProviderError {
    const code = codeOf(error);
    return harnessProviderError(typeOf(error, code), error, code);
}

/** The terminal error kind of a Codex CLI failure, which Codex names more precisely itself. */
export function codexAppServerErrorKind(
    error: unknown,
    providerError: SessionProviderError,
): SessionErrorKind {
    const code = codeOf(error);
    if (code === "contextWindowExceeded") return "context_overflow";
    if (code === "sessionBudgetExceeded") return "billing_error";
    return harnessErrorKind(providerError);
}

function typeOf(error: unknown, code: string | undefined): SessionProviderError["type"] {
    const named = code === undefined ? undefined : CODEX_ERROR_TYPES.get(code);
    if (named === "rate_limit")
        return harnessLimitOf(error, code) === "spent" ? "out_of_tokens" : "rate_limit";
    if (named !== undefined) return named;
    // An error Codex did not answer with is this machine's process, not the vendor.
    if (!(error instanceof CodexTurnError || error instanceof CodexRpcError)) return "unclassified";
    const limit = harnessLimitOf(error, code);
    if (limit !== undefined) return limit === "spent" ? "out_of_tokens" : "rate_limit";
    if (!(error instanceof CodexTurnError)) return "unclassified";
    if (error.status !== undefined)
        return error.status === 403
            ? "authentication"
            : (providerErrorTypeOfStatus(error.status) ?? "unclassified");
    return (code !== undefined && CODEX_CONNECTION_CODES.includes(code)) ||
        isNetworkFailure(undefined, extractHarnessErrorText(error))
        ? "network"
        : "unclassified";
}

/** `codexErrorInfo` is the code itself, or an object whose one key is the code. */
function codeOf(error: unknown): string | undefined {
    if (!(error instanceof CodexTurnError)) return undefined;
    const info = error.codexErrorInfo;
    if (typeof info === "string") return info;
    return info === null || info === undefined ? undefined : Object.keys(info)[0];
}
