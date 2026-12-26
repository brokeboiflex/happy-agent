import { describe, expect, it } from "vitest";

import { hookMatcherIsValid, hookMatcherMatches } from "../sources/index.js";

describe("hookMatcherMatches", () => {
    const failure = { facets: ["failed", "usage_limit"] };
    const tool = { aliases: ["exec_command", "Bash"] };

    it.each([undefined, "", " * ", "usage_limit|no_account_available", "failed", "^usage_"])(
        "selects a failure by any one of its facets: %s",
        (matcher) => expect(hookMatcherMatches(matcher, failure)).toBe(true),
    );

    it.each(["^(?!failed)", "^(?!usage_limit)", "(?!failed)^", "completed", "usage", "|", "["])(
        "does not select it: %s",
        (matcher) => expect(hookMatcherMatches(matcher, failure)).toBe(false),
    );

    it("keeps a guard that excludes one alias running for the tool's other name", () => {
        expect(hookMatcherMatches("^(?!Bash)", tool)).toBe(true);
        expect(hookMatcherMatches("Bash", tool)).toBe(true);
        expect(hookMatcherMatches("Edit, Write", tool)).toBe(false);
    });

    it("selects nothing nameless except with a matcher for everything", () => {
        expect(hookMatcherMatches("*", { aliases: [] })).toBe(true);
        expect(hookMatcherMatches("^(?!x)", { facets: [] })).toBe(false);
        expect(hookMatcherMatches("a||b", { aliases: [""] })).toBe(false);
    });

    it("knows a matcher that can never match", () => {
        expect(hookMatcherIsValid("[")).toBe(false);
        expect(hookMatcherIsValid("^(?!failed)")).toBe(true);
        expect(hookMatcherIsValid(undefined)).toBe(true);
    });
});
