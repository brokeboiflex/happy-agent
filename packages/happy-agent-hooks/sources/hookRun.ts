/** Claude Code caps context and messages a hook returns at this many characters. */
const MAX_HOOK_TEXT_CHARACTERS = 10_000;

export interface HookRun {
    readonly exitCode: number | null;
    readonly stdout: string;
    readonly stderr: string;
    /** Why the command could not do its work: it did not start, or was killed for its time. */
    readonly broken?: string;
}

/** Why a run failed, in words that follow the hook's name, or undefined when it exited with 0. */
export function hookRunFailure(run: HookRun): string | undefined {
    if (run.broken !== undefined) return run.broken;
    if (run.exitCode === 0) return undefined;
    if (run.exitCode === null) return "was killed before it finished";
    const detail = run.stderr.trim();
    return `exited with code ${String(run.exitCode)}${detail === "" ? "" : `: ${hookTextCap(detail)}`}`;
}

/** A hook's own words, no longer than one may add to a conversation or a log. */
export function hookTextCap(text: string): string {
    return text.length <= MAX_HOOK_TEXT_CHARACTERS
        ? text
        : `${text.slice(0, MAX_HOOK_TEXT_CHARACTERS)}\n[hook output truncated]`;
}
