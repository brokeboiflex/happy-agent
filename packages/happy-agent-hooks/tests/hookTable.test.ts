import { describe, expect, it } from "vitest";

import {
    hookFailureFields,
    hookFailureFieldsRead,
    hooksSelect,
    hookTableParse,
    type HookVocabulary,
} from "../sources/index.js";

const vocabulary: HookVocabulary<"Failed" | "Closing"> = {
    events: ["Failed", "Closing"],
    withoutMatcher: new Set(["Closing"] as const),
    unknownEvent: "is not an event here.",
    timeoutSeconds: { default: 30, max: 60, events: { Closing: 3 } },
};
const command = (text: string, more: object = {}) => ({ type: "command", command: text, ...more });

describe("hookTableParse", () => {
    it("keeps what a program can run and says why it left out the rest", () => {
        const { events, warnings } = hookTableParse(
            {
                Failed: [
                    { matcher: "(", hooks: [command("a", { timeout: 900 })] },
                    { hooks: [command("b"), command("c", { if: "Bash(*)" }), { type: "http" }] },
                ],
                Closing: [{ matcher: "(", hooks: [command("d")] }],
                Unknown: [],
            },
            "hooks.json",
            vocabulary,
        );
        expect(events.get("Failed")?.flatMap(({ hooks }) => hooks)).toMatchObject([
            { command: "a", timeoutSeconds: 60 },
            { command: "b", timeoutSeconds: 30 },
        ]);
        // A matcher means nothing on this event, so a broken one is nothing to report.
        expect(events.get("Closing")).toMatchObject([
            { matcher: undefined, hooks: [{ command: "d", timeoutSeconds: 3 }] },
        ]);
        expect(warnings).toEqual([
            'hooks.json: hooks.Failed[0].matcher "(" is not a valid pattern and matches nothing.',
            'hooks.json: hooks.Failed[1].hooks[1]: the "if" filter is not supported here; the hook is skipped.',
            'hooks.json: hooks.Failed[1].hooks[2]: hooks of type "http" are not supported here; only "command" runs.',
            'hooks.json: "Unknown" is not an event here.',
        ]);
    });

    it("runs a hook once when two groups that match both name it", () => {
        const { events } = hookTableParse(
            {
                Failed: [
                    { matcher: "failed", hooks: [command("a")] },
                    { matcher: "usage_limit", hooks: [command("a"), command("b")] },
                    { matcher: "network", hooks: [command("c")] },
                ],
            },
            "hooks.json",
            vocabulary,
        );
        const selected = hooksSelect(events.get("Failed") ?? [], {
            facets: ["failed", "usage_limit"],
        });
        expect(selected.map((hook) => hook.command)).toEqual(["a", "b"]);
    });
});

describe("hookFailureFields", () => {
    it("names the account and the reset of a kind it has never heard of", () => {
        const fields = hookFailureFields({
            kind: "credits_frozen",
            message: "Credits are frozen.",
            provider: { id: "claude_work", label: "Claude work" },
            resetsAt: null,
        });
        expect(fields).toEqual({
            happy_failure_kind: "credits_frozen",
            happy_failure_message: "Credits are frozen.",
            happy_provider_id: "claude_work",
            happy_provider_name: "Claude work",
            happy_resets_at: null,
        });
        // What one program writes the other reads back whole.
        expect(hookFailureFieldsRead(JSON.parse(JSON.stringify(fields)))).toEqual(fields);
    });

    it("leaves out a field that is not what it should be, and reads nothing without a kind", () => {
        const failure = { happy_failure_kind: "network", happy_failure_message: "No answer." };
        expect(
            hookFailureFieldsRead({ ...failure, happy_provider_id: 7, happy_resets_at: -1, x: 1 }),
        ).toEqual(failure);
        expect(hookFailureFieldsRead({ happy_failure_message: "No answer." })).toBeUndefined();
    });
});
