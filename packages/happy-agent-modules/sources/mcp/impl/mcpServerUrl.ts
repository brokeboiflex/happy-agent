/** Why an HTTP MCP server cannot be reached, without repeating an address that may hold a token. */
export const INVALID_MCP_SERVER_URL = "The MCP server's address is not an http or https URL.";

/**
 * An HTTP MCP server's address as a URL, or undefined when it is not an absolute http or https
 * URL. `mcp.toml` only requires the address to be text, so every use parses it through here
 * instead of letting a malformed one throw where nothing expects it.
 */
export function mcpServerUrl(url: string): URL | undefined {
    try {
        const parsed = new URL(url);
        return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : undefined;
    } catch {
        return undefined;
    }
}
