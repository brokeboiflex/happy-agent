/**
 * The names a tool call can be matched by: its own, plus the aliases Codex documents so a
 * matcher written for Claude's tool names also selects Codex's — `exec_command` and `shell` as
 * `Bash`, `apply_patch` as `Edit` and `Write`, `spawn_agent` as `Agent`. Hook input always
 * reports the tool's own name.
 */
export function hookToolMatchNames(toolName: string): readonly string[] {
    switch (toolName) {
        case "exec_command":
        case "shell":
            return [toolName, "Bash"];
        case "apply_patch":
            return [toolName, "Edit", "Write"];
        case "spawn_agent":
            return [toolName, "Agent"];
        default:
            return [toolName];
    }
}
