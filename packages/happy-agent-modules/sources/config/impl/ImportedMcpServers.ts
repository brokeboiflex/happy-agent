import { Value } from "@sinclair/typebox/value";

import { happyAgentConfigValuesSchema, type HappyAgentConfigValues } from "../ConfigModule.js";

/** An MCP server in the shape Happy Agent runs, wherever it was configured. */
export type ImportedMcpServer = HappyAgentConfigValues["mcpServers"][string];

/** The longest server name Happy Agent accepts in its own catalog. */
const MAX_MCP_SERVER_NAME_LENGTH = 128;

/** The most servers one imported file may name, like the tables of Happy Agent's own files. */
export const MAX_IMPORTED_MCP_SERVERS = 512;

/** What one tool's MCP configuration file holds, as Happy Agent can use it. */
export interface ImportedMcpServers {
    /** Whether the file exists. */
    readonly exists: boolean;
    /** The servers Happy Agent can run, by name, in the file's order. */
    readonly servers: Readonly<Record<string, ImportedMcpServer>>;
    /** Names of the entries Happy Agent cannot run, such as Claude Code's `sse` servers. */
    readonly unsupported: readonly string[];
    /** Why the file could not be read or parsed, in readable English. */
    readonly error?: string;
}

/** Nothing imported from a file that is not there. */
export const MISSING_MCP_SERVERS: ImportedMcpServers = {
    exists: false,
    servers: {},
    unsupported: [],
};

/**
 * Whether `server` is one Happy Agent can run under `name`, by its own catalog's rules, with an
 * HTTP server's address an absolute http or https URL. Anything else would be imported only to
 * fail at every connection.
 */
export function isRunnableMcpServer(name: string, server: unknown): server is ImportedMcpServer {
    return (
        name.length > 0 &&
        name.length <= MAX_MCP_SERVER_NAME_LENGTH &&
        // Assigned as a plain key, this one would replace a record's prototype.
        name !== "__proto__" &&
        Value.Check(happyAgentConfigValuesSchema.properties.mcpServers, { [name]: server }) &&
        ((server as ImportedMcpServer).transport !== "http" ||
            isWebAddress((server as Extract<ImportedMcpServer, { transport: "http" }>).url))
    );
}

/** Whether `url` is an absolute http or https URL. */
function isWebAddress(url: string): boolean {
    try {
        const { protocol } = new URL(url);
        return protocol === "http:" || protocol === "https:";
    } catch {
        return false;
    }
}
