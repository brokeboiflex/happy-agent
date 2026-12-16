import { Type } from "@sinclair/typebox";
import { afterEach, describe, expect, it } from "vitest";

import type { SessionTool } from "@/core/SessionTool.js";
import {
    HARNESS_MCP_BRIDGE_NAME,
    HARNESS_MCP_CALL_TOOL,
    McpToolBridge,
    toMcpBridgeResult,
    type McpBridgeCall,
} from "@/harness/McpToolBridge.js";

const openBridges: McpToolBridge[] = [];

afterEach(() => {
    while (openBridges.length > 0) {
        openBridges.pop()!.close();
    }
});

async function rpc(
    url: string,
    headers: Readonly<Record<string, string>>,
    method: string,
    params: Record<string, unknown> = {},
): Promise<{ status: number; body: Record<string, unknown> | undefined }> {
    const response = await fetch(url, {
        method: "POST",
        headers: {
            ...headers,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method,
            params,
        }),
    });
    const text = await response.text();
    const body = text.length > 0 ? (JSON.parse(text) as Record<string, unknown>) : undefined;
    return { status: response.status, body };
}

describe("McpToolBridge", () => {
    it("enforces per-session bearer auth and path, lists tools, and dispatches tools/call", async () => {
        const calls: McpBridgeCall[] = [];
        const tools: SessionTool[] = [
            {
                name: "read_note",
                description: "Read a note by ID.",
                parameters: Type.Object({
                    id: Type.String({ pattern: "^[a-z0-9]+$" }),
                }),
            },
            {
                name: "create_item",
                namespace: "board",
                description: "Create a board item.",
                parameters: Type.Object({ title: Type.String() }),
            },
        ];

        const bridge = await McpToolBridge.start({
            tools,
            onCall: (call) => {
                calls.push(call);
                call.resolve(
                    toMcpBridgeResult({
                        role: "tool",
                        callId: call.callId,
                        content: [{ type: "text", text: `handled:${call.tool.name}` }],
                    }),
                );
            },
        });
        openBridges.push(bridge);

        expect(bridge.serverName).toBe(HARNESS_MCP_BRIDGE_NAME);
        expect(McpToolBridge.toolName(tools[0]!)).toBe("read_note");
        expect(McpToolBridge.toolName(tools[1]!)).toBe("board__create_item");
        expect(bridge.headerEntries()).toEqual([
            { name: "Authorization", value: bridge.headers["Authorization"]! },
        ]);

        // Unauthenticated, wrong token, and wrong path are rejected with 404.
        expect((await rpc(bridge.url, {}, "tools/list")).status).toBe(404);
        expect(
            (await rpc(bridge.url, { Authorization: "Bearer wrong-token" }, "tools/list")).status,
        ).toBe(404);
        const wrongPathUrl = new URL("/wrong/mcp", bridge.url).toString();
        expect((await rpc(wrongPathUrl, bridge.headers, "tools/list")).status).toBe(404);

        // Authorized tools/list returns both tools with regex `pattern` stripped.
        const listed = await rpc(bridge.url, bridge.headers, "tools/list");
        expect(listed.status).toBe(200);
        const listedResult = listed.body?.["result"] as {
            tools: Array<{ name: string; inputSchema: Record<string, unknown> }>;
        };
        expect(listedResult.tools.map((t) => t.name)).toEqual(["read_note", "board__create_item"]);
        expect(JSON.stringify(listedResult.tools[0]?.inputSchema)).not.toContain("pattern");

        // Authorized tools/call reaches onCall and returns the resolved result.
        const invoked = await rpc(bridge.url, bridge.headers, "tools/call", {
            name: "board__create_item",
            arguments: { title: "Ship 1A" },
        });
        expect(invoked.status).toBe(200);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.tool.name).toBe("create_item");
        expect(JSON.parse(calls[0]!.arguments)).toEqual({ title: "Ship 1A" });
        expect(invoked.body?.["result"]).toEqual({
            content: [{ type: "text", text: "handled:create_item" }],
        });
    });

    it("supports declarationBudget + call_tool describe/invoke and generates a matching tool guide", async () => {
        const invokedCalls: McpBridgeCall[] = [];
        const tools: SessionTool[] = [
            {
                name: "ping",
                description: "Quick health check.",
                parameters: Type.Object({}),
            },
            {
                name: "heavy_tool",
                defer: true,
                description: `Performs a heavyweight operation. ${"x".repeat(400)}`,
                parameters: Type.Object({
                    target: Type.String(),
                    optionalFlag: Type.Optional(Type.Boolean()),
                }),
            },
        ];

        const bridge = await McpToolBridge.start({
            tools,
            declarationBudget: 800,
            onCall: (call) => {
                invokedCalls.push(call);
                call.resolve({ content: [{ type: "text", text: `ran:${call.tool.name}` }] });
            },
        });
        openBridges.push(bridge);

        expect(bridge.listing.callTool).toBe(true);
        expect(bridge.listing.declared.map((declaration) => declaration.name)).toEqual([
            "ping",
            HARNESS_MCP_CALL_TOOL,
        ]);
        expect(bridge.listing.behindCallTool).toEqual(["heavy_tool"]);

        // `call_tool` with only `name` describes the tool without calling `onCall`.
        const described = await rpc(bridge.url, bridge.headers, "tools/call", {
            name: HARNESS_MCP_CALL_TOOL,
            arguments: { name: "heavy_tool" },
        });
        expect(described.status).toBe(200);
        expect(invokedCalls).toHaveLength(0);
        const describeContent = (
            described.body?.["result"] as { content?: Array<{ text: string }> } | undefined
        )?.content?.[0]?.text;
        expect(describeContent).toContain("heavy_tool:");
        expect(describeContent).toContain("Parameters (JSON Schema)");

        // `call_tool` with `name` and `arguments` dispatches to the real tool.
        const ran = await rpc(bridge.url, bridge.headers, "tools/call", {
            name: HARNESS_MCP_CALL_TOOL,
            arguments: { name: "heavy_tool", arguments: { target: "repo" } },
        });
        expect(ran.status).toBe(200);
        expect(invokedCalls).toHaveLength(1);
        expect(invokedCalls[0]?.tool.name).toBe("heavy_tool");
        expect(JSON.parse(invokedCalls[0]!.arguments)).toEqual({ target: "repo" });
        expect(ran.body?.["result"]).toEqual({
            content: [{ type: "text", text: "ran:heavy_tool" }],
        });

        const guide = bridge.formatToolGuide();
        expect(guide).toContain("<happy-tools>");
        expect(guide).toContain("## ping");
        expect(guide).toContain("heavy_tool(target, optionalFlag?) (through call_tool)");
    });

    it("defensively copies the caller's tools array so later mutations cannot desync formatToolGuide", async () => {
        const mutableTools: SessionTool[] = [
            {
                name: "search_docs",
                description: "Search documentation.",
                parameters: Type.Object({ query: Type.String() }),
            },
        ];

        const bridge = await McpToolBridge.start({
            tools: mutableTools,
            onCall: (call) => call.resolve({ content: [{ type: "text", text: "ok" }] }),
        });
        openBridges.push(bridge);

        // Mutate the caller's original array after starting the bridge.
        mutableTools.splice(0, mutableTools.length);

        const guide = bridge.formatToolGuide();
        expect(guide).toContain("## search_docs");
        expect(guide).toContain("Search documentation.");
        expect(bridge.listing.all.has("search_docs")).toBe(true);
    });

    it("converts text, image, and isError tool results cleanly via toMcpBridgeResult", () => {
        const result = toMcpBridgeResult({
            role: "tool",
            callId: "c-1",
            isError: true,
            content: [
                { type: "text", text: "Screenshot failed" },
                { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
            ],
        });

        expect(result).toEqual({
            content: [
                { type: "text", text: "Screenshot failed" },
                { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
            ],
            isError: true,
        });
    });

    it("settles in-flight bridged calls and closes the HTTP listener on close()", async () => {
        let pendingCall: McpBridgeCall | undefined;
        let onCallArrived!: () => void;
        const callArrived = new Promise<void>((resolve) => {
            onCallArrived = resolve;
        });

        const bridge = await McpToolBridge.start({
            tools: [
                {
                    name: "slow_tool",
                    description: "Waits until settled.",
                    parameters: Type.Object({}),
                },
            ],
            onCall: (call) => {
                pendingCall = call;
                onCallArrived();
            },
        });
        openBridges.push(bridge);

        const inFlight = rpc(bridge.url, bridge.headers, "tools/call", {
            name: "slow_tool",
            arguments: {},
        }).catch((error: unknown) => ({ error }));

        await callArrived;
        expect(pendingCall).toBeDefined();

        // Closing resolves the pending call (with closed error) and closes connections without hanging.
        bridge.close();
        const outcome = await inFlight;
        if ("body" in outcome) {
            expect(outcome.body?.["result"]).toMatchObject({ isError: true });
        } else {
            expect(outcome.error).toBeDefined();
        }

        // Subsequent requests fail because the listener is closed.
        await expect(rpc(bridge.url, bridge.headers, "tools/list")).rejects.toThrow();
    });
});
