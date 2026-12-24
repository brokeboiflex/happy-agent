import { extractProviderErrorDiagnostics } from "@/core/extractProviderErrorDiagnostics.js";
import type { SessionErrorKind, SessionProviderError } from "@/core/SessionEvent.js";
import { extractHarnessErrorText } from "@/harness/RateLimitRetryPolicy.js";

/** A harness failure in the shared vocabulary, with the bounded details worth keeping. */
export function harnessProviderError(
    type: SessionProviderError["type"],
    error: unknown,
    code?: string,
): SessionProviderError {
    const diagnostics = extractProviderErrorDiagnostics(error, {
        ...(code === undefined ? {} : { code }),
        upstreamMessage: extractHarnessErrorText(error),
    });
    return { type, ...(diagnostics === undefined ? {} : { diagnostics }) };
}

/** The terminal error kind that goes with a translated harness failure. */
export function harnessErrorKind(error: SessionProviderError): SessionErrorKind {
    return error.type === "out_of_tokens" ? "billing_error" : "internal_error";
}

/** What an HTTP status from the vendor says when nothing more precise does. */
export function providerErrorTypeOfStatus(
    status: number | null | undefined,
): SessionProviderError["type"] | undefined {
    if (status === undefined || status === null) return undefined;
    if (status === 401) return "authentication";
    if (status === 402) return "out_of_tokens";
    if (status === 429) return "rate_limit";
    if (status === 503 || status === 529) return "server_overloaded";
    return status >= 500 && status <= 599 ? "internal_server_error" : undefined;
}
