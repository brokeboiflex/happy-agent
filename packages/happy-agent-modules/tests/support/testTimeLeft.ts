import { beforeEach } from "vitest";

/*
 * Waits for state a real runtime reaches through HTTP, durable SQLite commits, child processes,
 * and agent turns. Those steps took a fraction of a second on an idle machine and many seconds
 * beside other suites, so a wait's own deadline (Vitest's one-second default or a fixed few
 * seconds) asserted a latency the runtime does not promise and failed tests under load. A wait
 * may instead use whatever is left of its test's timeout, which stays the one hang guard. One
 * second is kept back, so a wait that never succeeds still fails with what it last saw.
 *
 * Importing this module registers the hook that records each test's deadline in the importing
 * test file.
 */
let deadline = 0;
beforeEach(({ task }) => {
    deadline = Date.now() + task.timeout - 1_000;
});

/** Options for `vi.waitFor` or `expect.poll`, or to spread beside an `interval`. */
export function timeLeft(): { readonly timeout: number } {
    return { timeout: Math.max(deadline - Date.now(), 0) };
}
