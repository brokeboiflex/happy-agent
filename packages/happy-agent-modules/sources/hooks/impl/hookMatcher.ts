/**
 * Matcher rules both Claude Code and Codex follow: absent, `""` or `"*"` matches everything; a
 * pattern of only letters, digits, `_`, `-`, spaces, `|` and `,` is an exact list of names; any
 * other pattern is an unanchored regular expression. An invalid expression matches nothing.
 *
 * `values` are the names of one thing, and matching any of them is enough. With `excludeByAnyName`, an
 * expression that starts by excluding a name (`^(?!usage_limit)`) must pass on all of them: a
 * failure that is `rate_limit` and `usage_limit` at once is not something other than the latter.
 */
export function hookMatcherMatches(
    matcher: string | undefined,
    values: readonly string[],
    excludeByAnyName = false,
): boolean {
    if (matcher === undefined) return true;
    const pattern = matcher.trim();
    if (pattern === "" || pattern === "*") return true;
    if (/^[A-Za-z0-9_\- |,]+$/.test(pattern)) {
        const names = pattern
            .split(/[|,]/)
            .map((name) => name.trim())
            .filter((name) => name !== "");
        return values.some((value) => names.includes(value));
    }
    let expression: RegExp;
    try {
        expression = new RegExp(pattern);
    } catch {
        return false;
    }
    return excludeByAnyName && /^\^?\(\?!/.test(pattern)
        ? values.every((value) => expression.test(value))
        : values.some((value) => expression.test(value));
}

/** Whether a matcher pattern can ever match, for reporting a broken one once. */
export function hookMatcherIsValid(matcher: string | undefined): boolean {
    if (matcher === undefined) return true;
    const pattern = matcher.trim();
    if (pattern === "" || pattern === "*" || /^[A-Za-z0-9_\- |,]+$/.test(pattern)) return true;
    try {
        new RegExp(pattern);
        return true;
    } catch {
        return false;
    }
}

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
