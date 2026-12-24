import type { MessageFailure } from "@slopus/happy-agent-client";

/**
 * Claude Code's name for why a run failed, which its `StopFailure` hooks match and read as
 * `error`. Claude Code reports a spent usage window and a momentary throttle both as
 * `rate_limit`; `happy_failure_kind` tells them apart. A failure it has no name for is `unknown`.
 */
export function stopFailureError(failure: MessageFailure | undefined): string {
    switch (failure?.kind) {
        case "usage_limit":
        case "no_account_available":
        case "rate_limited":
            return "rate_limit";
        case "signin_missing":
            return "authentication_failed";
        case "provider_unavailable":
            return "server_error";
        default:
            return "unknown";
    }
}
