import { readFile } from "node:fs/promises";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
    RATE_LIMIT_RETRY_MS,
    extractHarnessErrorText,
    harnessLimitOf,
    isRateLimitedError,
    waitForRetryOrSignal,
} from "@/harness/RateLimitRetryPolicy.js";

async function readVendorFixture(name: string): Promise<Record<string, unknown>> {
    const url = new URL(`../vendors/fixtures/${name}`, import.meta.url);
    return JSON.parse(await readFile(url, "utf8")) as Record<string, unknown>;
}

afterEach(() => {
    vi.useRealTimers();
});

describe("RateLimitRetryPolicy", () => {
    it("exports the bounded pre-output retry backoff schedule", () => {
        expect(RATE_LIMIT_RETRY_MS).toEqual([3_000, 10_000, 30_000]);
    });

    it("extracts diagnostic text from Error, plain values, and JSON-RPC data.details", () => {
        expect(extractHarnessErrorText(new Error("Request failed"))).toBe("Request failed");
        expect(extractHarnessErrorText("plain failure")).toBe("plain failure");
        expect(extractHarnessErrorText(429)).toBe("429");
        expect(
            extractHarnessErrorText({
                message: "Internal error",
                data: { details: "HTTP 429 Too Many Requests" },
            }),
        ).toBe("Internal error: HTTP 429 Too Many Requests");
        expect(
            extractHarnessErrorText({
                message: "Internal error",
                data: { details: "" },
            }),
        ).toBe("Internal error");
        expect(
            extractHarnessErrorText({
                message: "Internal error",
                data: null,
            }),
        ).toBe("Internal error");
    });

    it("retries transient 429 and rate-limit identifiers including snake_case and camelCase variants", () => {
        expect(isRateLimitedError(new Error("HTTP 429 Too Many Requests"))).toBe(true);
        expect(isRateLimitedError(new Error("Too many requests, please slow down"))).toBe(true);
        expect(isRateLimitedError(new Error("API rate_limited on burst"))).toBe(true);
        expect(isRateLimitedError(new Error("rate-limit exceeded momentarily"))).toBe(true);
        expect(isRateLimitedError(new Error("rate_limit_error"))).toBe(true);
        expect(isRateLimitedError(new Error("rate_limit_exceeded"))).toBe(true);
        expect(isRateLimitedError(new Error("rateLimitExceeded"))).toBe(true);
        expect(isRateLimitedError(new Error("RateLimitError"))).toBe(true);
        expect(
            isRateLimitedError({
                message: "Internal error",
                data: { details: "status 429 from upstream" },
            }),
        ).toBe(true);
        expect(isRateLimitedError({ status: 429, message: "Upstream throttled" })).toBe(true);
    });

    it("does NOT retry quota, plan-exclusion, usage, 5-hour/weekly/session, budget, or reset-time errors", () => {
        const nonRetryable = [
            "HTTP 429: You exceeded your current quota",
            "429 Too Many Requests: usage limit reached",
            "429 usage_not_included",
            "429: Your plan does not include Codex.",
            "429 rate limit: weekly limit reached",
            "429 rate limit: monthly limit exceeded",
            "429 rate limit: daily cap reached",
            "429: 5-hour limit reached",
            "429: 5h limit reached",
            "429 Too Many Requests: session limit exhausted",
            "429 sessionBudgetExceeded",
            "429: usage balance exhausted",
            "429: out of tokens",
            "429: out of credits",
            "429: out_of_tokens",
            "429: out_of_credits",
            "429: out_of_usage",
            "429: out_of_extra_usage",
            "429: credit_balance_too_low",
            "429: You're out of extra usage",
            "429: subscription:free-usage-exhausted",
            "429: Codex is not included in this ChatGPT plan.",
            "429: billing issue on account",
            "429: insufficient credits remaining",
            "429: plan limit reached",
            "429 rate limited · resets 5pm",
            "429 rate limited · resets 11pm (America/Los_Angeles)",
            "429 rate limited · resets Oct 21 at 6pm (America/Los_Angeles)",
            "429 rate_limit: resets at 18:00 UTC",
            "429 rate_limit: resets in 4 hours",
            "429 rate_limit: resets on Monday",
            "429 Too Many Requests: try again in 2 hours",
            "429 Too Many Requests: try again in 3h",
            "429 Too Many Requests: try again in 1 day",
            "429 Too Many Requests: try again at 09:00",
            "Usage limit reached, try again in 7200 seconds",
            "insufficient_quota: 429 retry after 3600s",
            "You exceeded your token rate limit. Please retry after 86400 seconds.",
            "429 rate limit: 60 requests per minute, insufficient_quota",
            "429 weekly limit reached, try again in 30 seconds",
            "Usage limit reached, try again in 10 minutes",
            "HTTP 500 Internal Server Error",
            "ECONNRESET",
        ];

        for (const message of nonRetryable) {
            expect(isRateLimitedError(new Error(message)), `should not retry: ${message}`).toBe(
                false,
            );
        }

        expect(isRateLimitedError({ status: 429, message: "Account billing quota exceeded" })).toBe(
            false,
        );
        expect(isRateLimitedError({ status: 429, message: "You're out of extra usage" })).toBe(
            false,
        );
        expect(
            isRateLimitedError({ status: 429, message: "subscription:free-usage-exhausted" }),
        ).toBe(false);
        expect(
            isRateLimitedError({
                status: 429,
                message: "Codex is not included in this ChatGPT plan.",
            }),
        ).toBe(false);
    });

    it("retries a refusal that clears within moments, even when it speaks of a quota", () => {
        for (const message of [
            "429 quota exceeded for requests per minute",
            "Quota exceeded. Please retry in 20.5s.",
            "429 rate limit: retry after 60 seconds",
            "429 Too Many Requests: try again in 250ms",
            "429 Too Many Requests: try again in 5 minutes",
        ]) {
            expect(isRateLimitedError(new Error(message)), `should retry: ${message}`).toBe(true);
        }
    });

    it("does not take a missing quota project for a spent quota", () => {
        const message = "The API requires a quota project, which is not set by default.";
        expect(harnessLimitOf(new Error(message))).toBeUndefined();
    });

    it("inspects top-level and nested JSON-RPC fields (codexErrorInfo, additionalDetails, details, type, code)", () => {
        // Top-level Codex App Server TurnError shapes.
        expect(
            isRateLimitedError({
                status: 429,
                message: "Request failed",
                codexErrorInfo: "usageLimitExceeded",
            }),
        ).toBe(false);
        expect(
            isRateLimitedError({
                message: "HTTP 429",
                codexErrorInfo: { usageLimitExceeded: { resetsAt: 1700000000 } },
            }),
        ).toBe(false);
        expect(
            isRateLimitedError({
                status: 429,
                message: "Request failed",
                additionalDetails: "You're out of extra usage",
            }),
        ).toBe(false);

        // Nested error.data.details, codexErrorInfo, type, and code.
        expect(
            isRateLimitedError({
                status: 429,
                message: "Internal error",
                error: {
                    data: {
                        details: "You're out of extra usage",
                    },
                },
            }),
        ).toBe(false);
        expect(
            isRateLimitedError({
                status: 429,
                message: "Request failed",
                error: {
                    data: {
                        codexErrorInfo: "usageLimitExceeded",
                    },
                },
            }),
        ).toBe(false);
        expect(
            isRateLimitedError({
                message: "HTTP 429",
                data: {
                    type: "usage_not_included",
                },
            }),
        ).toBe(false);
        expect(
            isRateLimitedError({
                status: 429,
                message: "Turn failed",
                error: {
                    data: {
                        code: "sessionBudgetExceeded",
                    },
                },
            }),
        ).toBe(false);
        expect(
            isRateLimitedError({
                status: 429,
                message: "Turn failed",
                data: {
                    codexErrorInfo: { usageLimitExceeded: { resetsAt: 1700000000 } },
                },
            }),
        ).toBe(false);
        expect(
            isRateLimitedError({
                status: 429,
                message: "Request failed",
                error: {
                    type: "credit_balance_too_low",
                },
            }),
        ).toBe(false);

        // Retryable transient rate-limit hints under error.data.type / error.data.code.
        expect(
            isRateLimitedError({
                message: "Internal error",
                error: {
                    data: {
                        type: "rate_limit_error",
                    },
                },
            }),
        ).toBe(true);
        expect(
            isRateLimitedError({
                message: "Upstream error",
                error: {
                    data: {
                        code: "rateLimitExceeded",
                    },
                },
            }),
        ).toBe(true);
    });

    it("classifies real repo 429 vendor fixtures accurately", async () => {
        const codexNotIncluded = await readVendorFixture("codex-usage-not-included-429.json");
        const codexNotIncludedBody = codexNotIncluded["body"] as {
            error: { type: string; message: string };
        };
        expect(
            isRateLimitedError({
                status: codexNotIncluded["status"],
                message: codexNotIncludedBody.error.message,
                error: codexNotIncludedBody.error,
            }),
        ).toBe(false);
        expect(
            isRateLimitedError(
                new Error(
                    `HTTP ${String(codexNotIncluded["status"])} ${codexNotIncludedBody.error.type}: ${codexNotIncludedBody.error.message}`,
                ),
            ),
        ).toBe(false);

        const codexUsageLimit = await readVendorFixture("codex-usage-limit-reached-429.json");
        const codexUsageLimitBody = codexUsageLimit["body"] as {
            error: { type: string; message: string };
        };
        expect(
            isRateLimitedError({
                status: codexUsageLimit["status"],
                message: codexUsageLimitBody.error.message,
                error: codexUsageLimitBody.error,
            }),
        ).toBe(false);

        const claudeRateLimit = await readVendorFixture("claude-usage-rate-limit-429.json");
        const claudeRateLimitBody = claudeRateLimit["body"] as {
            error: { type: string; message: string };
        };
        expect(isRateLimitedError(new Error(claudeRateLimitBody.error.type))).toBe(true);
        expect(
            isRateLimitedError({
                status: claudeRateLimit["status"],
                message: claudeRateLimitBody.error.message,
                error: claudeRateLimitBody.error,
            }),
        ).toBe(true);

        const bedrockThrottle = await readVendorFixture("codex-bedrock-throttling-429.json");
        const bedrockBody = bedrockThrottle["body"] as { message: string };
        expect(
            isRateLimitedError({
                status: bedrockThrottle["status"],
                message: bedrockBody.message,
            }),
        ).toBe(true);
    });

    it("waits full backoff delay when neither abort nor steer fires and guards non-finite/non-positive ms", async () => {
        vi.useFakeTimers();

        for (const immediateMs of [
            0,
            -100,
            Number.NaN,
            Number.POSITIVE_INFINITY,
            Number.NEGATIVE_INFINITY,
        ]) {
            expect(await waitForRetryOrSignal(immediateMs)).toBe("elapsed");
        }

        const abortController = new AbortController();
        const steerController = new AbortController();
        let resolved: string | undefined;

        const promise = waitForRetryOrSignal(3_000, {
            abort: abortController.signal,
            steer: steerController.signal,
        }).then((outcome) => {
            resolved = outcome;
            return outcome;
        });

        await vi.advanceTimersByTimeAsync(2_999);
        expect(resolved).toBeUndefined();

        await vi.advanceTimersByTimeAsync(1);
        expect(await promise).toBe("elapsed");
    });

    it("wakes promptly on abort or steer and removes listeners from both signals on every outcome", async () => {
        vi.useFakeTimers();

        // Pre-aborted signals resolve immediately with abort taking priority.
        const preAbort = new AbortController();
        const preSteer = new AbortController();
        preAbort.abort();
        preSteer.abort();
        expect(
            await waitForRetryOrSignal(30_000, {
                abort: preAbort.signal,
                steer: preSteer.signal,
            }),
        ).toBe("aborted");

        const onlySteer = new AbortController();
        onlySteer.abort();
        expect(await waitForRetryOrSignal(30_000, { steer: onlySteer.signal })).toBe("steered");

        // Outcome 1: elapsed removes listeners from both abort and steer.
        const elapsedAbort = new AbortController();
        const elapsedSteer = new AbortController();
        const elapsedAbortRemove = vi.spyOn(elapsedAbort.signal, "removeEventListener");
        const elapsedSteerRemove = vi.spyOn(elapsedSteer.signal, "removeEventListener");
        const waitElapsed = waitForRetryOrSignal(1_000, {
            abort: elapsedAbort.signal,
            steer: elapsedSteer.signal,
        });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(await waitElapsed).toBe("elapsed");
        expect(elapsedAbortRemove).toHaveBeenCalledWith("abort", expect.any(Function));
        expect(elapsedSteerRemove).toHaveBeenCalledWith("abort", expect.any(Function));

        // Outcome 2: mid-wait abort wakes immediately and removes listeners from both signals.
        const midAbort = new AbortController();
        const midSteer = new AbortController();
        const midAbortRemove = vi.spyOn(midAbort.signal, "removeEventListener");
        const midSteerRemove = vi.spyOn(midSteer.signal, "removeEventListener");
        const waitAbort = waitForRetryOrSignal(30_000, {
            abort: midAbort.signal,
            steer: midSteer.signal,
        });
        await vi.advanceTimersByTimeAsync(100);
        midAbort.abort();
        expect(await waitAbort).toBe("aborted");
        expect(midAbortRemove).toHaveBeenCalledWith("abort", expect.any(Function));
        expect(midSteerRemove).toHaveBeenCalledWith("abort", expect.any(Function));

        // Outcome 3: mid-wait steer wakes immediately and removes listeners from both signals.
        const midAbort2 = new AbortController();
        const midSteer2 = new AbortController();
        const midAbort2Remove = vi.spyOn(midAbort2.signal, "removeEventListener");
        const midSteer2Remove = vi.spyOn(midSteer2.signal, "removeEventListener");
        const waitSteer = waitForRetryOrSignal(30_000, {
            abort: midAbort2.signal,
            steer: midSteer2.signal,
        });
        await vi.advanceTimersByTimeAsync(100);
        midSteer2.abort();
        expect(await waitSteer).toBe("steered");
        expect(midAbort2Remove).toHaveBeenCalledWith("abort", expect.any(Function));
        expect(midSteer2Remove).toHaveBeenCalledWith("abort", expect.any(Function));
    });

    it("unrefs its backoff timer so a pending retry wait does not keep the event loop alive", async () => {
        const realSetTimeout = globalThis.setTimeout;
        let capturedTimer: NodeJS.Timeout | undefined;
        const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
            callback: (...args: unknown[]) => void,
            delay?: number,
            ...args: unknown[]
        ) => {
            const timer = realSetTimeout(callback, delay, ...args);
            capturedTimer = timer;
            return timer;
        }) as typeof setTimeout);
        try {
            const controller = new AbortController();
            const wait = waitForRetryOrSignal(30_000, { abort: controller.signal });
            expect(capturedTimer).toBeDefined();
            expect(capturedTimer!.hasRef()).toBe(false);
            controller.abort();
            expect(await wait).toBe("aborted");
        } finally {
            spy.mockRestore();
        }
    });
});
