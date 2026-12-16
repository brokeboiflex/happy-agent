/**
 * Bounded backoff delays before resending a prompt refused as too many requests prior to any
 * reported output. Short bursts (restarted agents or concurrent sessions on one account) clear
 * within seconds.
 */
export const RATE_LIMIT_RETRY_MS: readonly number[] = [3_000, 10_000, 30_000];

const RATE_LIMIT_MATCH = /\b429\b|too many requests|\brate[ _-]?limit/iu;
const NON_RETRYABLE_LIMIT_MATCH =
    /quota|usage[ _-]?limit|usage[ _-]?not[ _-]?included|usage[ _-]?exhausted|plan does not include|not included in (?:this|your)(?: [\w-]+)? plan|usage[ _-]?balance(?:[ _-]?exhausted)?|weekly|monthly|daily|5[ -]?hour(?:s)?(?:[ _-]?limit)?|\b5h[ _-]?limit\b|session[ _-]?limit|session[ _-]?budget(?:[ _-]?exceeded)?|billing|(?:\b|_)credits?(?:\b|_)|out[ _-]of[ _-](?:tokens?|credits?|(?:extra[ _-])?usage)(?:\b|_)|plan[ _-]?limit|resets?\s+(?:(?:at|in|on)\b|\d{1,2}(?::\d{2})?\s*(?:am|pm)?\b|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b|(?:mon|tue|wed|thu|fri|sat|sun)\w*\b)|try again (?:at|in \d+ ?(?:h|hours?|d|days?)\b)/iu;

/** Signals that can interrupt a rate-limit retry wait immediately. */
export interface RetryWaitSignals {
    readonly abort?: AbortSignal | undefined;
    readonly steer?: AbortSignal | undefined;
}

/** Why `waitForRetryOrSignal()` resolved. */
export type RetryWaitOutcome = "elapsed" | "aborted" | "steered";

/**
 * Extract human-readable diagnostic text from a foreign harness error, appending JSON-RPC
 * `data.details` when present.
 */
export function extractHarnessErrorText(error: unknown): string {
    if (typeof error !== "object" || error === null || !("message" in error)) {
        return String(error);
    }
    const message = String((error as { message: unknown }).message);
    const data = (error as { data?: unknown }).data;
    if (typeof data === "object" && data !== null && "details" in data) {
        const details = (data as { details?: unknown }).details;
        if (typeof details === "string" && details.length > 0) {
            return `${message}: ${details}`;
        }
    }
    return message;
}

function collectStructuredFields(value: unknown, parts: string[]): void {
    if (typeof value !== "object" || value === null) return;
    const record = value as Record<string, unknown>;
    if (typeof record["code"] === "string") parts.push(record["code"]);
    if (typeof record["type"] === "string") parts.push(record["type"]);
    if (typeof record["message"] === "string") parts.push(record["message"]);
    if (typeof record["details"] === "string") parts.push(record["details"]);
    if (typeof record["additionalDetails"] === "string") parts.push(record["additionalDetails"]);
    const codexErrorInfo = record["codexErrorInfo"];
    if (typeof codexErrorInfo === "string") {
        parts.push(codexErrorInfo);
    } else if (typeof codexErrorInfo === "object" && codexErrorInfo !== null) {
        for (const [key, nestedValue] of Object.entries(
            codexErrorInfo as Record<string, unknown>,
        )) {
            parts.push(key);
            if (typeof nestedValue === "string") parts.push(nestedValue);
        }
    }
}

/** Collect additional structured error identifiers from top-level, `data`, `error`, and `error.data`. */
function extractStructuredErrorHints(error: unknown): string {
    if (typeof error !== "object" || error === null) return "";
    const parts: string[] = [];
    const record = error as Record<string, unknown>;
    collectStructuredFields(record, parts);
    collectStructuredFields(record["data"], parts);
    const nested = record["error"];
    if (typeof nested === "object" && nested !== null) {
        const nestedRecord = nested as Record<string, unknown>;
        collectStructuredFields(nestedRecord, parts);
        collectStructuredFields(nestedRecord["data"], parts);
    }
    return parts.join(" ");
}

/**
 * Whether a harness error represents a transient rate-limit burst safe to retry before any output
 * has been emitted. Quota, usage, billing, plan-exclusion, 5-hour/weekly/monthly/daily/session
 * limits, budget exhaustion, and resets hours away are never retried.
 */
export function isRateLimitedError(error: unknown): boolean {
    const text = extractHarnessErrorText(error);
    const hints = extractStructuredErrorHints(error);
    const combined = hints.length > 0 ? `${text} ${hints}` : text;
    const status429 =
        typeof error === "object" &&
        error !== null &&
        "status" in error &&
        (error as { status?: unknown }).status === 429;
    return (
        (status429 || RATE_LIMIT_MATCH.test(combined)) && !NON_RETRYABLE_LIMIT_MATCH.test(combined)
    );
}

/**
 * Wait `ms` milliseconds before retrying a transient rate-limited request, waking promptly when an
 * abort or steer signal fires. Guards non-finite/non-positive delays, unrefs its timer, and
 * removes all listeners on every exit path.
 */
export function waitForRetryOrSignal(
    ms: number,
    signals: RetryWaitSignals = {},
): Promise<RetryWaitOutcome> {
    if (signals.abort?.aborted) return Promise.resolve("aborted");
    if (signals.steer?.aborted) return Promise.resolve("steered");
    if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve("elapsed");

    return new Promise<RetryWaitOutcome>((resolve) => {
        let settled = false;
        let timer: NodeJS.Timeout | undefined;

        const finish = (outcome: RetryWaitOutcome): void => {
            if (settled) return;
            settled = true;
            if (timer !== undefined) clearTimeout(timer);
            signals.abort?.removeEventListener("abort", onAbort);
            signals.steer?.removeEventListener("abort", onSteer);
            resolve(outcome);
        };

        const onAbort = (): void => finish("aborted");
        const onSteer = (): void => finish("steered");

        signals.abort?.addEventListener("abort", onAbort, { once: true });
        signals.steer?.addEventListener("abort", onSteer, { once: true });
        timer = setTimeout(() => finish("elapsed"), ms);
        timer.unref();
    });
}
