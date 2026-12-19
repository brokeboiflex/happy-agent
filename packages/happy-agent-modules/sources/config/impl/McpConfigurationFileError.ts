import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { TomlError } from "smol-toml";

import { ConfigurationFileError } from "./ConfigurationFileError.js";

/** A system error: Node names the call that failed and, usually, its code. */
const systemErrorSchema = Type.Object({
    syscall: Type.String(),
    code: Type.Optional(Type.String()),
});

/** An error that carries a code of its own, such as `EACCES` from another machine's files. */
const codedErrorSchema = Type.Object({ code: Type.String({ maxLength: 64 }) });

/**
 * Which `mcp.toml` failed: Happy Agent's own user-wide one, or the one at the root of a
 * workspace's, bot's, or task's folder.
 */
export type McpConfigurationFileScope = "user" | "folder";

/**
 * An `mcp.toml` could not be read or is invalid: Happy Agent's own user-wide one, which
 * `readMcpServers` throws it for, so when the MCP module cannot put imported servers into use
 * because of that file the import status can say so, or a folder's. Every read of either file
 * throws this, wherever its failure ends up: the log, an agent's tool result, or the daemon's
 * refusal to start.
 *
 * The TOML parser's message quotes the lines around its mistake, and the file can hold a token, so
 * this error keeps only facts about the file: its path, whether it could be read at all, the
 * system error's code, and the line and column of a syntax mistake. Neither its message nor
 * anything it holds repeats the file's text, and it keeps no cause, so it may be logged.
 */
export class McpConfigurationFileError extends Error {
    readonly scope: McpConfigurationFileScope;
    /** Whether the file could not be read at all, rather than read and found invalid. */
    readonly unreadable: boolean;
    /** The system error's code, such as `EACCES`, when the file could not be read. */
    readonly code: string | undefined;
    /** Where the TOML syntax mistake is, when that is why the file is invalid. */
    readonly line: number | undefined;
    readonly column: number | undefined;

    /**
     * @param unreadable Whether `failure` is known to be a failure to read the file, such as one
     * from another machine's files, whose errors are not Node's system errors.
     */
    constructor(
        path: string,
        failure: unknown,
        scope: McpConfigurationFileScope,
        unreadable = false,
    ) {
        const facts = failureFacts(failure, unreadable);
        super(describe(path, scope, facts));
        this.name = "McpConfigurationFileError";
        this.scope = scope;
        this.unreadable = facts.unreadable;
        this.code = facts.code;
        this.line = facts.line;
        this.column = facts.column;
    }
}

interface FailureFacts {
    readonly unreadable: boolean;
    readonly code: string | undefined;
    readonly line: number | undefined;
    readonly column: number | undefined;
}

/** What a failure to read the file says about it, from the failure and its causes. */
function failureFacts(failure: unknown, unreadable: boolean): FailureFacts {
    if (unreadable) {
        const fields: unknown = failure instanceof Error ? { ...failure } : undefined;
        return {
            unreadable: true,
            code: Value.Check(codedErrorSchema, fields) ? fields.code : undefined,
            line: undefined,
            column: undefined,
        };
    }
    let current = failure;
    for (let depth = 0; depth < 8 && current instanceof Error; depth += 1) {
        // Reading a file on this machine already reduced its failure to these facts.
        if (current instanceof ConfigurationFileError) {
            return {
                unreadable: current.unreadable,
                code: current.code,
                line: current.line,
                column: current.column,
            };
        }
        if (current instanceof TomlError) {
            return {
                unreadable: false,
                code: undefined,
                line: current.line,
                column: current.column,
            };
        }
        const fields: unknown = { ...current };
        if (Value.Check(systemErrorSchema, fields)) {
            return { unreadable: true, code: fields.code, line: undefined, column: undefined };
        }
        current = current.cause;
    }
    return { unreadable: false, code: undefined, line: undefined, column: undefined };
}

function describe(path: string, scope: McpConfigurationFileScope, facts: FailureFacts): string {
    const file =
        scope === "user"
            ? `Happy Agent's MCP settings file ${path}`
            : `The folder's MCP settings file ${path}`;
    if (facts.unreadable) {
        return `${file} could not be read${facts.code === undefined ? "" : ` (${facts.code})`}.`;
    }
    if (facts.line !== undefined) {
        return `${file} is not valid TOML at line ${String(facts.line)}, column ${String(facts.column)}.`;
    }
    return `${file} is invalid.`;
}
