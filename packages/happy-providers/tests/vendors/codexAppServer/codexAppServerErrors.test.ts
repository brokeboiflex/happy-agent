import { describe, expect, it } from "vitest";

import { codexAppServerProviderError } from "@/vendors/codexAppServer/errors/codexAppServerErrors.js";
import { CodexTurnError } from "@/vendors/codexAppServer/impl/CodexAppServerClient.js";

describe("codexAppServerProviderError", () => {
    const typeOf = (payload: ConstructorParameters<typeof CodexTurnError>[0]) =>
        codexAppServerProviderError(new CodexTurnError(payload)).type;

    it("reads a spent limit from Codex's own code, whatever the message says", () => {
        expect(typeOf({ message: "HTTP 429", codexErrorInfo: "usageLimitExceeded" })).toBe(
            "out_of_tokens",
        );
        expect(
            typeOf({
                message: "HTTP 429",
                codexErrorInfo: { usageLimitExceeded: { resetsAt: 1_700_000_000 } },
            }),
        ).toBe("out_of_tokens");
    });

    it("lets a rate limit say that it lasts", () => {
        expect(typeOf({ message: "Slow down.", codexErrorInfo: "rateLimitExceeded" })).toBe(
            "rate_limit",
        );
        expect(
            typeOf({
                message: "Request failed",
                codexErrorInfo: "rateLimitExceeded",
                additionalDetails: "You're out of extra usage",
            }),
        ).toBe("out_of_tokens");
    });

    it("reads a code it does not know with the shared wording", () => {
        expect(typeOf({ message: "Request failed", codexErrorInfo: "weekly_limit_hit" })).toBe(
            "out_of_tokens",
        );
    });
});
