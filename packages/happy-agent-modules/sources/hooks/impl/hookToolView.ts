/**
 * How a hook sees a tool call, and how its rewrite becomes the tool's arguments again.
 *
 * Codex reports its shell tool to hooks as `Bash` with the command line in `tool_input.command`,
 * and `apply_patch` with the patch text in `tool_input.command`. Happy Agent's Codex tools take
 * `cmd` and `patch`, so a hook written for Codex — a guard reading `.tool_input.command` above
 * all — would see nothing to check. The hook input therefore carries Codex's names beside the
 * native fields, and `happy_tool_name` keeps the tool's own name.
 */
export interface HookToolView {
    readonly toolName: string;
    readonly toolInput: unknown;
    /** The tool's own name, when hooks see it under another. */
    readonly nativeName?: string;
}

export function hookToolView(toolName: string, args: unknown): HookToolView {
    if (toolName === "exec_command" && isRecord(args) && typeof args.cmd === "string") {
        return {
            toolName: "Bash",
            toolInput: { ...args, command: args.cmd },
            nativeName: toolName,
        };
    }
    if (toolName === "apply_patch" && isRecord(args) && typeof args.patch === "string") {
        return { toolName, toolInput: { ...args, command: args.patch } };
    }
    return { toolName, toolInput: args };
}

/**
 * The arguments a `PreToolUse` rewrite asks the tool to run with. For the Codex-shaped views the
 * hook usually returns the view it was given with `command` changed, still carrying the old
 * `cmd` or `patch`; whichever of the two the hook changed is what runs, and `command`, which the
 * view added, never reaches the tool. Any other tool's rewrite is used as it is. Agent Base
 * validates the result against the tool.
 */
export function hookToolArguments(toolName: string, original: unknown, updated: unknown): unknown {
    const field =
        toolName === "exec_command" ? "cmd" : toolName === "apply_patch" ? "patch" : undefined;
    if (field === undefined || !isRecord(updated)) return updated;
    const before = isRecord(original) ? original[field] : undefined;
    const { command, ...rest } = updated;
    const value =
        typeof command === "string" && command !== before
            ? command
            : typeof updated[field] === "string"
              ? updated[field]
              : before;
    return { ...rest, [field]: value };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}
