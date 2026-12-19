import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

import { McpConfigurationFileError } from "./McpConfigurationFileError.js";

/** An error that carries a code of its own, such as a system error's `EACCES`. */
const codedErrorSchema = Type.Object({ code: Type.String({ maxLength: 64 }) });

/** What a sync tells its listeners about: the imported MCP servers, or the imported skills. */
export type ConfigImportsListenerKind = "mcpServers" | "skills";

/** A listener that could not put a sync's change into use, and what it threw. */
export interface ConfigImportsApplyFailure {
    readonly kind: ConfigImportsListenerKind;
    readonly error: unknown;
}

/**
 * Why a sync's change could not be put into use, as the import status names it: the imported
 * MCP servers because Happy Agent's own MCP settings file is invalid or cannot be read, or for
 * another reason, or the imported skills.
 */
export type ConfigImportsApplyCause =
    | "mcp_settings_invalid"
    | "mcp_settings_unreadable"
    | "mcp_servers"
    | "skills";

/**
 * The causes of one sync's failed listeners, each once, in the order they failed. A listener's
 * own message can quote a file, an environment value, a header, or a token, so only its kind and
 * whether Happy Agent's own `mcp.toml` was why are kept.
 */
export function configImportsApplyCauses(
    failures: readonly ConfigImportsApplyFailure[],
): readonly ConfigImportsApplyCause[] {
    return [...new Set(failures.map(cause))];
}

/**
 * The import status's `applyError` for `causes`, or `null` when there are none. The owner is told
 * where Happy Agent's own MCP settings file is, at `mcpConfigLocation`. Another team member, for
 * whom `mcpConfigLocation` is undefined, is told no path of the daemon's machine, only that the
 * owner has to fix those settings.
 *
 * Every later sync tries again. `mcpRetriesAtNextTurn` says that MCP also does by itself: it has
 * no user-wide servers because its first load failed, and it loads them again when an agent next
 * takes a turn. Once it has servers, it keeps them when a load fails and waits for a sync, and the
 * skills are only ever tried again by a sync.
 */
export function configImportsApplyError(
    causes: readonly ConfigImportsApplyCause[],
    mcpConfigLocation: string | undefined,
    mcpRetriesAtNextTurn: boolean,
): string | null {
    if (causes.length === 0) return null;
    return [
        ...causes.map((item) => describe(item, mcpConfigLocation)),
        retry(causes, mcpRetriesAtNextTurn),
    ].join(" ");
}

/** When the causes are tried again. */
function retry(causes: readonly ConfigImportsApplyCause[], mcpRetriesAtNextTurn: boolean): string {
    if (!mcpRetriesAtNextTurn || causes.every((item) => item === "skills")) {
        return "It will try again at the next sync.";
    }
    return causes.includes("skills")
        ? "It will try the MCP servers again when an agent next takes a turn, and everything at the next sync."
        : "It will try again when an agent next takes a turn, and at the next sync.";
}

/**
 * What may be logged of a listener's failure: which listener, the error's name and code, and, when
 * Happy Agent's own `mcp.toml` was why, what its {@link McpConfigurationFileError} says, which is
 * only facts about the file. Never another error's message, for the reason above.
 */
export function loggableApplyFailure(
    failure: ConfigImportsApplyFailure,
): Readonly<Record<string, string>> {
    const error = failure.error;
    const fields: unknown = error instanceof Error ? { ...error } : undefined;
    const file = mcpConfigurationFileError(error);
    return {
        listener: failure.kind,
        error: error instanceof Error ? error.name : typeof error,
        ...(Value.Check(codedErrorSchema, fields) ? { code: fields.code } : {}),
        ...(file === undefined ? {} : { file: file.message }),
    };
}

function cause(failure: ConfigImportsApplyFailure): ConfigImportsApplyCause {
    if (failure.kind === "skills") return "skills";
    const file = mcpConfigurationFileError(failure.error);
    if (file === undefined) return "mcp_servers";
    return file.unreadable ? "mcp_settings_unreadable" : "mcp_settings_invalid";
}

function describe(item: ConfigImportsApplyCause, mcpConfigLocation: string | undefined): string {
    switch (item) {
        case "skills":
            return "Hermit couldn't put the imported skills into use.";
        case "mcp_servers":
            return "Hermit couldn't load the imported MCP servers.";
        case "mcp_settings_unreadable":
            return mcpConfigLocation === undefined
                ? "Hermit couldn't load the imported MCP servers because it couldn't read its own MCP settings, which the owner of this Hermit has to fix."
                : `Hermit couldn't load the imported MCP servers because it couldn't read its own MCP settings file ${mcpConfigLocation}.`;
        case "mcp_settings_invalid":
            return mcpConfigLocation === undefined
                ? "Hermit couldn't load the imported MCP servers because its own MCP settings are invalid, which the owner of this Hermit has to fix."
                : `Hermit couldn't load the imported MCP servers because its own MCP settings file ${mcpConfigLocation} is invalid.`;
    }
}

/**
 * The error saying Happy Agent's own `mcp.toml` failed, wherever a listener wrapped it; a
 * folder's `mcp.toml` is never why imported servers could not be loaded.
 */
function mcpConfigurationFileError(error: unknown): McpConfigurationFileError | undefined {
    let current = error;
    for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
        if (current instanceof McpConfigurationFileError) {
            return current.scope === "user" ? current : undefined;
        }
        current = current.cause;
    }
    return undefined;
}
