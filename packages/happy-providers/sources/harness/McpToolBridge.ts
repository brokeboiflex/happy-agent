import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import type { SessionToolResultMessage } from "@/core/SessionContext.js";
import type { SessionTool } from "@/core/SessionTool.js";
import { ACP_BRIDGE_NAME } from "@/protocol/acp/impl/acpResponseEvents.js";
import {
    ACP_BRIDGE_CALL_TOOL,
    AcpToolBridgeServer,
    acpBridgeResult,
    bridgeListing,
    type AcpBridgeCall,
    type BridgeDeclaration,
    type BridgeListing,
} from "@/protocol/acp/impl/AcpToolBridgeServer.js";
import { acpToolGuide } from "@/protocol/acp/impl/acpToolGuide.js";

/** Default MCP server name under which Happy serves caller-owned tools to foreign harnesses. */
export const HARNESS_MCP_BRIDGE_NAME = ACP_BRIDGE_NAME;

/** Meta-tool name used when a harness enforces a declaration budget over MCP tools. */
export const HARNESS_MCP_CALL_TOOL = ACP_BRIDGE_CALL_TOOL;

export type McpBridgeCall = AcpBridgeCall;
export type McpBridgeDeclaration = BridgeDeclaration;
export type McpBridgeListing = BridgeListing;
export type McpBridgeToolResult = CallToolResult;

export interface McpToolBridgeStartOptions {
    readonly tools: readonly SessionTool[];
    readonly onCall: (call: McpBridgeCall) => void;
    readonly declarationBudget?: number;
}

/**
 * Harness-level facade over Happy's authenticated loopback HTTP MCP server.
 *
 * First-party foreign harness adapters (Claude Code, Codex App Server, OpenCode, Antigravity,
 * generic ACP) use this facade to expose Happy's caller-owned tools while keeping execution,
 * sandboxing, and permission policy inside Happy's agent loop.
 */
export class McpToolBridge {
    readonly #server: AcpToolBridgeServer;
    readonly #tools: readonly SessionTool[];

    private constructor(server: AcpToolBridgeServer, tools: readonly SessionTool[]) {
        this.#server = server;
        this.#tools = tools;
    }

    /** Loopback URL (`http://127.0.0.1:<port>/<random>/mcp`) for this bridge session. */
    get url(): string {
        return this.#server.url;
    }

    /** Per-session Authorization header map required to access this bridge. */
    get headers(): Readonly<Record<string, string>> {
        return this.#server.headers;
    }

    /** Declared tools and any tools reached via `call_tool`. */
    get listing(): McpBridgeListing {
        return this.#server.listing;
    }

    /** MCP server name used when registering this bridge with a foreign harness. */
    get serverName(): string {
        return HARNESS_MCP_BRIDGE_NAME;
    }

    /** MCP-visible name of one caller-owned tool (`name` or `namespace__name`). */
    static toolName(tool: SessionTool): string {
        return AcpToolBridgeServer.toolName(tool);
    }

    /** Start an authenticated loopback MCP bridge for the supplied caller-owned tools. */
    static async start(options: McpToolBridgeStartOptions): Promise<McpToolBridge> {
        const tools = [...options.tools];
        const server = await AcpToolBridgeServer.start(
            tools,
            options.onCall,
            options.declarationBudget,
        );
        return new McpToolBridge(server, tools);
    }

    /** Format Happy's tools as a system-prompt guide for harnesses that lazy-load MCP schemas. */
    formatToolGuide(): string {
        return formatMcpToolGuide(this.#tools, this.#server.listing);
    }

    /** Header entries formatted as `{ name, value }` pairs for ACP/Codex MCP server descriptors. */
    headerEntries(): readonly { readonly name: string; readonly value: string }[] {
        return Object.entries(this.#server.headers).map(([name, value]) => ({ name, value }));
    }

    /** Settle every outstanding bridged call with a closed error and stop listening. */
    close(): void {
        this.#server.close();
    }
}

/** Convert a Happy tool-result message into an MCP `CallToolResult`. */
export function toMcpBridgeResult(message: SessionToolResultMessage): CallToolResult {
    return acpBridgeResult(message);
}

/** Build a `<happy-tools>` system-prompt guide from bridged tools and their listing. */
export function formatMcpToolGuide(
    tools: readonly SessionTool[],
    listing: McpBridgeListing,
): string {
    return acpToolGuide(
        tools
            .map((tool) => {
                const declaration = listing.all.get(AcpToolBridgeServer.toolName(tool));
                return declaration === undefined
                    ? undefined
                    : { declaration, defer: tool.defer === true };
            })
            .filter(
                (
                    entry,
                ): entry is { readonly declaration: BridgeDeclaration; readonly defer: boolean } =>
                    entry !== undefined,
            ),
        listing,
    );
}

export { bridgeListing };
