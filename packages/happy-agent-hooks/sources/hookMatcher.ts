/**
 * What a hook's matcher is tested against. `aliases` are several names of one thing, such as a
 * tool's own name and Claude's: an expression that passes on any of them selects it. `facets` are
 * several things true at once, such as `failed` and `usage_limit`: an expression that starts by
 * excluding one (`^(?!failed)`) selects only what none of them is.
 */
export type HookSubject =
    | { readonly aliases: readonly string[] }
    | { readonly facets: readonly string[] };

const EVERYTHING = /^\*?$/;
const NAME_LIST = /^[A-Za-z0-9_\- |,]+$/;
const STARTS_BY_EXCLUDING = /^\^?\(\?!/;

/**
 * The matcher rules Claude Code and Codex share, for every hook of Happy Agent and its apps:
 * absent, `""` or `"*"` matches everything; a pattern of only letters, digits, `_`, `-`, spaces,
 * `|` and `,` is an exact list of names; any other pattern is an unanchored regular expression.
 * An invalid expression matches nothing.
 *
 * Only an exclusion the pattern starts with is read as one. An expression that excludes in
 * another place, such as `^((?!usage_limit).)*$`, is tested like any other, and passes when any
 * facet passes.
 */
export function hookMatcherMatches(matcher: string | undefined, subject: HookSubject): boolean {
    const pattern = matcher?.trim() ?? "";
    if (EVERYTHING.test(pattern)) return true;
    const names = "aliases" in subject ? subject.aliases : subject.facets;
    if (NAME_LIST.test(pattern)) {
        const listed = pattern.split(/[|,]/).map((name) => name.trim());
        return names.some((name) => name !== "" && listed.includes(name));
    }
    const expression = expressionOf(pattern);
    if (expression === undefined) return false;
    return "facets" in subject && STARTS_BY_EXCLUDING.test(pattern)
        ? names.length > 0 && names.every((name) => expression.test(name))
        : names.some((name) => expression.test(name));
}

/** Whether a matcher can ever match, for reporting a broken one once. */
export function hookMatcherIsValid(matcher: string | undefined): boolean {
    const pattern = matcher?.trim() ?? "";
    return (
        EVERYTHING.test(pattern) || NAME_LIST.test(pattern) || expressionOf(pattern) !== undefined
    );
}

function expressionOf(pattern: string): RegExp | undefined {
    try {
        return new RegExp(pattern);
    } catch {
        return undefined;
    }
}
