/**
 * Bounded backoff delays before resending a prompt refused as too many requests prior to any
 * reported output. Short bursts (restarted agents or concurrent sessions on one account) clear
 * within seconds.
 */
export const RATE_LIMIT_RETRY_MS: readonly number[] = [3_000, 10_000, 30_000];

/** A refusal for asking too much, whether a moment or a month has to pass. */
const REFUSED_MATCH = /\b429\b|too many requests|\brate[ _-]?limit/iu;

/** Wording that says by itself that the account's allowance is spent. */
const SPENT_MATCH =
    /(?<!(?:memory|disk|disc|storage|cpu|token) )\busage[ _-]?(?:limit|exhausted|not[ _-]?included|balance[ _-]?exhausted)|\b(?:weekly|monthly|daily|5[ -]?hour)[ _-]limit|(?<!(?:memory|disk|disc|storage|file) )\bquota\b(?! projects?\b)|\binsufficient[ _-](?:quota|credits?|balance)|\bout[ _-]of[ _-](?:credits?|(?:extra[ _-])?usage)\b|\bcredit balance is too low/iu;

/** Spent wording no short wait takes back: the money or a window of days is gone. */
const SPENT_FOR_LONG_MATCH =
    /\b(?:weekly|monthly|daily)[ _-]limit|\binsufficient[ _-](?:quota|credits?|balance)|\bout[ _-]of[ _-](?:credits?|(?:extra[ _-])?usage)\b|\bcredit balance is too low/iu;

/** The wait a refusal asks for, such as "try again in 20s" or "retry after 7200 seconds". */
const STATED_WAIT_MATCH =
    /\b(?:retry|try again)[ -](?:in|after):? ?(\d+(?:\.\d+)?) ?(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)\b/giu;

/** A wait up to this long clears by itself, even when the refusal speaks of a quota. */
const MOMENTARY_WAIT_MS = 120_000;

/** A wait from this long on is a spent window rather than a throttle. */
const LASTING_WAIT_MS = 3_600_000;

/**
 * Wording that makes a refusal last longer than a moment. Too common to mean anything alone
 * ("daily", "billing", "resets at"), so it is read only beside `REFUSED_MATCH`.
 */
const LASTING_REFUSAL_MATCH =
    /quota|usage[ _-]?(?:limit|exhausted|not[ _-]?included|balance)|plan does not include|not included in (?:this|your)(?: [\w-]+)? plan|weekly|monthly|daily|5[ -]?hour|\b5h[ _-]?limit\b|session[ _-]?(?:limit|budget)|billing|(?:\b|_)credits?(?:\b|_)|out[ _-]of[ _-](?:tokens?|credits?|(?:extra[ _-])?usage)(?:\b|_)|plan[ _-]?limit|resets?\s+(?:(?:at|in|on)\b|\d{1,2}(?::\d{2})?\s*(?:am|pm)?\b|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b|(?:mon|tue|wed|thu|fri|sat|sun)\w*\b)|try again at\b/iu;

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
 * The limit a harness's error names: `spent` until a reset or a payment, `throttled` for a
 * moment, or none. The one reading of a harness's own words about limits: whether to retry and
 * what to report both come from it, so they cannot disagree.
 */
export function harnessLimitOf(error: unknown): "spent" | "throttled" | undefined {
    // A link to a billing page is where to read more, not what happened.
    const text = `${extractHarnessErrorText(error)} ${extractStructuredErrorHints(error)}`.replace(
        /https?:\/\/\S+/giu,
        "",
    );
    const spent = SPENT_MATCH.test(text);
    const refused =
        REFUSED_MATCH.test(text) ||
        (typeof error === "object" &&
            error !== null &&
            (error as { status?: unknown }).status === 429);
    if (!spent && !refused) return undefined;
    if (SPENT_FOR_LONG_MATCH.test(text)) return "spent";
    const wait = statedWaitMs(text);
    if (wait !== undefined && wait >= LASTING_WAIT_MS) return "spent";
    if (wait === undefined ? /\bper[ _-]?minute\b/iu.test(text) : wait <= MOMENTARY_WAIT_MS) {
        return "throttled";
    }
    return spent || LASTING_REFUSAL_MATCH.test(text) ? "spent" : "throttled";
}

/** The longest wait the text asks for, in milliseconds. */
function statedWaitMs(text: string): number | undefined {
    const waits = [...text.matchAll(STATED_WAIT_MATCH)].map(([, amount, unit]) => {
        const name = unit!.toLowerCase();
        const scale = /^(?:ms|milli)/u.test(name)
            ? 1
            : name.startsWith("s")
              ? 1_000
              : name.startsWith("m")
                ? 60_000
                : name.startsWith("h")
                  ? 3_600_000
                  : 86_400_000;
        return Number(amount) * scale;
    });
    return waits.length === 0 ? undefined : Math.max(...waits);
}

/** Whether a harness error is a momentary rate limit, safe to retry before any output. */
export function isRateLimitedError(error: unknown): boolean {
    return harnessLimitOf(error) === "throttled";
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
