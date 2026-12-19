import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { TomlError } from "smol-toml";

/** A system error's code, such as `EACCES`, as Node attaches it to the error. */
const codedErrorSchema = Type.Object({ code: Type.String({ maxLength: 64 }) });

/**
 * Why one of Happy Agent's configuration files was not read, as far as it can be said without
 * repeating the file: it could not be read (with the system error's code), it is not a regular
 * file, it is too large, it is not UTF-8 text, it is not valid TOML at a line and column, or a
 * setting in it is invalid, which the configuration module's own validation names.
 */
export type ConfigurationFileFailure =
    | { readonly kind: "unreadable"; readonly code: string | undefined }
    | { readonly kind: "not_a_file" }
    | { readonly kind: "too_large"; readonly maxBytes: number }
    | { readonly kind: "not_utf8" }
    | { readonly kind: "syntax"; readonly line: number; readonly column: number }
    | { readonly kind: "invalid"; readonly reason: string };

/**
 * A `happy.toml`, `runtime.toml`, or `mcp.toml` could not be read or is invalid.
 *
 * The TOML parser's message quotes the lines around its mistake, and these files hold provider
 * keys and tokens, so this error names the file and keeps only facts about it: whether it could be
 * read, the system error's code, the line and column of a syntax mistake, or the configuration
 * module's own sentence about an invalid setting, which names the setting rather than its value.
 * It keeps no cause, so it may be logged, shown by the CLI, and given to an agent.
 */
export class ConfigurationFileError extends Error {
    readonly path: string;
    /** Whether the file could not be read at all, rather than read and found invalid. */
    readonly unreadable: boolean;
    /** The system error's code, such as `EACCES`, when the file could not be read. */
    readonly code: string | undefined;
    /** Where the TOML syntax mistake is, when that is why the file is invalid. */
    readonly line: number | undefined;
    readonly column: number | undefined;

    constructor(path: string, failure: ConfigurationFileFailure) {
        super(`Could not read Happy Agent configuration '${path}'. ${describe(failure)}`);
        this.name = "ConfigurationFileError";
        this.path = path;
        this.unreadable = failure.kind === "unreadable" || failure.kind === "not_a_file";
        this.code = failure.kind === "unreadable" ? failure.code : undefined;
        this.line = failure.kind === "syntax" ? failure.line : undefined;
        this.column = failure.kind === "syntax" ? failure.column : undefined;
    }
}

/** A failure to open or read the file, by the system error's code. */
export function unreadableConfigurationFile(error: unknown): ConfigurationFileFailure {
    const fields: unknown = error instanceof Error ? { ...error } : undefined;
    return {
        kind: "unreadable",
        code: Value.Check(codedErrorSchema, fields) ? fields.code : undefined,
    };
}

/**
 * A failure to parse text that was read: a TOML syntax mistake, by where it is, or the
 * configuration module's own validation, whose sentence names the setting.
 */
export function invalidConfigurationFile(error: unknown): ConfigurationFileFailure {
    if (error instanceof TomlError) {
        return { kind: "syntax", line: error.line, column: error.column };
    }
    return {
        kind: "invalid",
        reason: error instanceof Error ? error.message : "The configuration is invalid.",
    };
}

function describe(failure: ConfigurationFileFailure): string {
    switch (failure.kind) {
        case "unreadable":
            return failure.code === undefined
                ? "The file could not be read."
                : `The file could not be read (${failure.code}).`;
        case "not_a_file":
            return "It is not a regular file.";
        case "too_large":
            return `Configuration exceeds the ${String(failure.maxBytes)}-byte limit.`;
        case "not_utf8":
            return "It is not valid UTF-8 text.";
        case "syntax":
            return `It is not valid TOML at line ${String(failure.line)}, column ${String(failure.column)}.`;
        case "invalid":
            return failure.reason;
    }
}
