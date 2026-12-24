import { isNetworkFailure } from "@/core/isNetworkFailure.js";
import type { SessionProviderError } from "@/core/SessionProviderError.js";
import { extractHarnessErrorText, harnessLimitOf, harnessProviderError } from "@/harness/index.js";

/** ACP's code for a missing sign-in, which JSON-RPC also leaves free for any server error. */
const ACP_AUTH_REQUIRED = -32_000;
const SIGN_IN_MATCH =
    /\bauth(?!or)|\bunauthori[sz]ed\b|\b(?:sign|log)(?:ged)?[ -]?in\b|credential|api key/iu;

/**
 * An ACP agent's failure in the shared vocabulary. ACP has a code for a missing sign-in and none
 * for limits, outages, or the network, so those are read from the agent's own words. An
 * error the agent did not answer with, such as a broken pipe to its process or a full disk, says
 * nothing about the vendor or the account; only a throttle is read from one, to try again.
 */
export function acpProviderError(error: unknown): SessionProviderError {
    return harnessProviderError(typeOf(error), error);
}

function typeOf(error: unknown): SessionProviderError["type"] {
    // JSON-RPC answers carry a numeric code; Node's own errors carry a string one or none.
    const code = (error as { code?: unknown } | null | undefined)?.code;
    const limit = harnessLimitOf(error);
    if (typeof code !== "number") return limit === "throttled" ? "rate_limit" : "unclassified";
    if (limit !== undefined) return limit === "spent" ? "out_of_tokens" : "rate_limit";
    const text = extractHarnessErrorText(error);
    // A wrong sign-in failure marks the account signed out, so the shared code is not enough.
    if (code === ACP_AUTH_REQUIRED && SIGN_IN_MATCH.test(text)) return "authentication";
    if (/\boverloaded\b|service unavailable/iu.test(text)) return "server_overloaded";
    if (/internal server error|bad gateway|gateway time-?out/iu.test(text))
        return "internal_server_error";
    return isNetworkFailure(undefined, text) ? "network" : "unclassified";
}
