import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

import type {
    SessionAssistantBlock,
    SessionInputBlock,
    SessionMessage,
    SessionOutputBlock,
} from "@/core/SessionContext.js";
import { HARNESS_MCP_BRIDGE_NAME } from "@/harness/McpToolBridge.js";
import {
    codexUserInputSchema,
    type CodexThreadItem,
    type CodexUserInput,
} from "@/vendors/codexAppServer/impl/codexProtocolSchemas.js";

const userInputListSchema = Type.Array(codexUserInputSchema);

const textContentPartSchema = Type.Object({
    type: Type.String(),
    text: Type.Optional(Type.String()),
});

const stringListSchema = Type.Array(Type.String());

const DATA_URL_REGEX = /^data:([^;,]+);base64,(.+)$/su;

/** Canonical descriptor for one Codex native tool item (used for both streaming and transcript import). */
export interface CodexToolDescriptor {
    readonly id: string;
    readonly kind: "execute" | "edit" | "fetch" | "think" | "other";
    readonly title: string;
    readonly input?: unknown;
    readonly paths?: readonly string[];
    readonly isBridgedHappyCall: boolean;
}

/** Everything a foreign Codex thread consumes; its own assistant responses are never re-sent. */
export function codexInputMessages(messages: readonly SessionMessage[]): SessionMessage[] {
    return messages.filter((message) => message.role !== "assistant");
}

/** Convert Happy input blocks directly to Codex v2 `UserInput[]` (text + data-URI images). */
export function codexUserInputFromBlocks(blocks: readonly SessionInputBlock[]): CodexUserInput[] {
    const out: CodexUserInput[] = [];
    for (const block of blocks) {
        if (block.type === "text") {
            out.push({ type: "text", text: block.text, text_elements: [] });
        } else if (block.type === "image") {
            out.push({ type: "image", url: `data:${block.mimeType};base64,${block.data}` });
        }
    }
    return mergeAdjacentText(out);
}

/** Convert new Happy messages into Codex `UserInput[]` for `turn/start` or `turn/steer`. */
export function codexUserInputFromMessages(messages: readonly SessionMessage[]): CodexUserInput[] {
    const out: CodexUserInput[] = [];
    for (const message of messages) {
        switch (message.role) {
            case "user":
                out.push(...codexUserInputFromBlocks(message.content));
                break;
            case "system":
                out.push({
                    type: "text",
                    text: `<system-reminder>\n${blocksText(message.content)}\n</system-reminder>`,
                    text_elements: [],
                });
                break;
            case "agent":
                out.push({
                    type: "text",
                    text: `<agent-message from="${message.author.id}" description="${message.author.description}">\n${blocksText(message.content)}\n</agent-message>`,
                    text_elements: [],
                });
                break;
            case "tool":
                out.push({
                    type: "text",
                    text: `<happy-tool-result call="${message.callId}"${message.isError === true ? ' error="true"' : ""}>\n${blocksText(message.content)}\n</happy-tool-result>`,
                    text_elements: [],
                });
                break;
            case "assistant":
            case "compaction":
                break;
        }
    }
    return mergeAdjacentText(out);
}

/** Return messages occurring after the `consumed`-th non-assistant input message and its assistant replies. */
export function codexUnconsumedTrailingMessages(
    messages: readonly SessionMessage[],
    consumed: number,
): SessionMessage[] {
    let start = 0;
    for (let seen = 0; start < messages.length && seen < consumed; start++) {
        if (messages[start]!.role !== "assistant") seen++;
    }
    while (start < messages.length && messages[start]!.role === "assistant") start++;
    return messages.slice(start);
}

/** Build the incremental input for a continuing Codex thread after `consumed` non-assistant messages. */
export function codexDeltaInput(
    messages: readonly SessionMessage[],
    consumed: number,
): CodexUserInput[] {
    const rest = codexUnconsumedTrailingMessages(messages, consumed);
    const lastAssistant = rest.findLastIndex((message) => message.role === "assistant");
    if (lastAssistant === -1) return codexUserInputFromMessages(rest);

    const missed = rest
        .slice(0, lastAssistant + 1)
        .map(formatTranscriptLine)
        .filter((line) => line.length > 0);
    const pending = codexUserInputFromMessages(rest.slice(lastAssistant + 1));
    if (missed.length === 0) return pending;
    return mergeAdjacentText([
        {
            type: "text",
            text: `<conversation-elsewhere>\nSince your last turn this conversation continued with another assistant. Continue from where it is now.\n\n${missed.join("\n\n")}\n</conversation-elsewhere>`,
            text_elements: [],
        },
        ...pending,
    ]);
}

/** Build a cold-start replay input carrying Happy instructions, prior transcript, and pending input. */
export function codexReplayInput(
    instructions: string,
    messages: readonly SessionMessage[],
): CodexUserInput[] {
    let lastAssistant = -1;
    messages.forEach((message, index) => {
        if (message.role === "assistant") lastAssistant = index;
    });
    const history = messages.slice(0, lastAssistant + 1);
    const pending = messages.slice(lastAssistant + 1);

    const preamble: string[] = [];
    if (instructions.trim().length > 0) {
        preamble.push(`<happy-instructions>\n${instructions.trim()}\n</happy-instructions>`);
    }
    const lines = history.map(formatTranscriptLine).filter((line) => line.length > 0);
    if (lines.length > 0) {
        preamble.push(
            `<conversation-so-far>\nThis conversation began before this session. Continue it.\n\n${lines.join("\n\n")}\n</conversation-so-far>`,
        );
    }
    const prompt = codexUserInputFromMessages(pending);
    if (preamble.length === 0) return prompt;
    return mergeAdjacentText([
        { type: "text", text: preamble.join("\n\n"), text_elements: [] },
        ...prompt,
    ]);
}

/** Describe a Codex `ThreadItem` as a canonical tool call when it represents a tool invocation. */
export function codexToolCallDescriptor(item: CodexThreadItem): CodexToolDescriptor | undefined {
    switch (item.type) {
        case "commandExecution":
            return {
                id: item.id,
                kind: "execute",
                title: item.command ?? "command",
                input: { command: item.command, cwd: item.cwd },
                isBridgedHappyCall: false,
            };
        case "fileChange": {
            const changes = item.changes ?? [];
            const paths = changes.map((change) => change.path);
            return {
                id: item.id,
                kind: "edit",
                title: paths.length > 0 ? `Edit ${paths.join(", ")}` : "Edit files",
                input: { changes },
                ...(paths.length > 0 ? { paths } : {}),
                isBridgedHappyCall: false,
            };
        }
        case "mcpToolCall": {
            const server = item.server ?? "mcp";
            const tool = item.tool ?? "tool";
            return {
                id: item.id,
                kind: "other",
                title: `mcp__${server}__${tool}`,
                input: { server, tool, arguments: item.arguments },
                isBridgedHappyCall: server === HARNESS_MCP_BRIDGE_NAME,
            };
        }
        case "webSearch":
            return {
                id: item.id,
                kind: "fetch",
                title: `Search ${item.query ?? "the web"}`,
                input: { query: item.query },
                isBridgedHappyCall: false,
            };
        case "dynamicToolCall":
        case "collabAgentToolCall":
            return {
                id: item.id,
                kind: "think",
                title: item.tool ?? item.type,
                input: { arguments: item.arguments ?? item.prompt },
                isBridgedHappyCall: false,
            };
        default:
            return undefined;
    }
}

/** Extract displayable result text from a completed Codex tool item. */
export function codexItemResultText(item: CodexThreadItem): string {
    if (typeof item.aggregatedOutput === "string") return item.aggregatedOutput;
    if (typeof item.result === "string") return item.result;
    if (typeof item.result === "object" && item.result !== null) {
        if (Array.isArray(item.result.content)) {
            const parts = item.result.content
                .filter((part) => Value.Check(textContentPartSchema, part) && part.type === "text")
                .map((part) => (Value.Check(textContentPartSchema, part) ? (part.text ?? "") : ""));
            if (parts.length > 0) return parts.join("");
        }
        if (item.result.structuredContent !== undefined) {
            return JSON.stringify(item.result.structuredContent);
        }
    }
    if (Array.isArray(item.contentItems)) {
        const parts = item.contentItems
            .filter((part) => Value.Check(textContentPartSchema, part) && part.type === "inputText")
            .map((part) => (Value.Check(textContentPartSchema, part) ? (part.text ?? "") : ""));
        if (parts.length > 0) return parts.join("");
    }
    if (item.error != null) return item.error.message;
    return "";
}

/** Whether a completed Codex tool item failed or was declined. */
export function codexItemFailed(item: CodexThreadItem): boolean {
    return (
        item.status === "failed" ||
        item.status === "declined" ||
        item.success === false ||
        item.error != null
    );
}

/** Format tool-call metadata into the canonical JSON arguments string expected by Happy history. */
export function codexToolCallArgumentsJson(descriptor: CodexToolDescriptor): string {
    return JSON.stringify({
        title: descriptor.title,
        description: descriptor.title,
        ...(descriptor.input === undefined ? {} : { input: descriptor.input }),
        ...(descriptor.paths === undefined ? {} : { paths: descriptor.paths }),
    });
}

/**
 * Convert persisted Codex turns and their items into canonical Happy `SessionMessage[]`
 * (`user`, `assistant`, and `tool` messages) for `ExternalSessionsPort.read()`.
 */
export function codexTurnsToSessionMessages(
    turns: readonly { readonly items: readonly CodexThreadItem[] }[],
): SessionMessage[] {
    const messages: SessionMessage[] = [];
    let assistantBlocks: SessionAssistantBlock[] = [];

    const flushAssistant = (): void => {
        if (assistantBlocks.length === 0) return;
        messages.push({ role: "assistant", content: assistantBlocks });
        assistantBlocks = [];
    };

    for (const turn of turns) {
        for (const item of turn.items) {
            if (item.type === "userMessage") {
                flushAssistant();
                const content = userBlocksFromCodexItem(item);
                if (content.length > 0) {
                    messages.push({ role: "user", content });
                }
                continue;
            }
            if (item.type === "agentMessage" || item.type === "plan") {
                if (typeof item.text === "string" && item.text.length > 0) {
                    assistantBlocks.push({ type: "text", text: item.text });
                }
                continue;
            }
            if (item.type === "reasoning") {
                const reasoningText = reasoningTextFromItem(item);
                if (reasoningText.length > 0) {
                    assistantBlocks.push({ type: "reasoning", text: reasoningText });
                }
                continue;
            }
            if (item.type === "functionCallOutput") {
                const name =
                    item.namespace != null && item.namespace.length > 0
                        ? `${item.namespace}__${item.name ?? "function"}`
                        : (item.name ?? "function");
                const text = formatFunctionOutput(item.output) || "Done.";
                assistantBlocks.push({
                    type: "tool_call",
                    callId: item.id,
                    name,
                    arguments: JSON.stringify({ title: name, description: name }),
                    server: true,
                });
                assistantBlocks.push({
                    type: "tool_result",
                    callId: item.id,
                    content: [{ type: "text", text }],
                });
                continue;
            }

            const descriptor = codexToolCallDescriptor(item);
            if (descriptor === undefined) continue;
            const resultText = codexItemResultText(item) || "Done.";
            const failed = codexItemFailed(item);
            const resultContent: SessionOutputBlock[] = [{ type: "text", text: resultText }];

            if (descriptor.isBridgedHappyCall) {
                assistantBlocks.push({
                    type: "tool_call",
                    callId: item.id,
                    name: item.tool ?? descriptor.title,
                    arguments: JSON.stringify(item.arguments ?? {}),
                });
                flushAssistant();
                messages.push({
                    role: "tool",
                    callId: item.id,
                    content: resultContent,
                    ...(failed ? { isError: true } : {}),
                });
                continue;
            }

            assistantBlocks.push({
                type: "tool_call",
                callId: descriptor.id,
                name: descriptor.kind,
                arguments: codexToolCallArgumentsJson(descriptor),
                server: true,
            });
            assistantBlocks.push({
                type: "tool_result",
                callId: descriptor.id,
                content: resultContent,
                ...(failed ? { isError: true } : {}),
            });
        }
        flushAssistant();
    }

    return messages;
}

function userBlocksFromCodexItem(item: CodexThreadItem): SessionInputBlock[] {
    if (!Value.Check(userInputListSchema, item.content)) {
        return typeof item.text === "string" && item.text.length > 0
            ? [{ type: "text", text: item.text }]
            : [];
    }
    const blocks: SessionInputBlock[] = [];
    for (const part of item.content) {
        switch (part.type) {
            case "text":
                if (part.text.length > 0) blocks.push({ type: "text", text: part.text });
                break;
            case "image": {
                const match = part.url === undefined ? null : DATA_URL_REGEX.exec(part.url);
                if (match !== null) {
                    blocks.push({ type: "image", mimeType: match[1]!, data: match[2]! });
                } else {
                    blocks.push({ type: "text", text: "[image]" });
                }
                break;
            }
            case "localImage":
                blocks.push({ type: "text", text: `[image: ${part.path}]` });
                break;
            case "skill":
                blocks.push({ type: "text", text: `$${part.name}` });
                break;
            case "mention":
                blocks.push({ type: "text", text: `@${part.name}` });
                break;
            case "audio":
            case "localAudio":
                blocks.push({ type: "text", text: "[audio]" });
                break;
        }
    }
    return blocks;
}

function reasoningTextFromItem(item: CodexThreadItem): string {
    if (Value.Check(stringListSchema, item.content)) {
        const joined = item.content.filter((s) => s.length > 0).join("\n");
        if (joined.length > 0) return joined;
    }
    if (Array.isArray(item.summary)) {
        return item.summary.filter((s) => s.length > 0).join("\n");
    }
    return "";
}

function formatFunctionOutput(output: unknown): string {
    if (typeof output === "string") return output;
    if (Array.isArray(output)) {
        return output
            .map((entry) =>
                Value.Check(textContentPartSchema, entry)
                    ? (entry.text ?? "")
                    : JSON.stringify(entry),
            )
            .filter((part) => part.length > 0)
            .join("\n");
    }
    return output == null ? "" : JSON.stringify(output);
}

function formatTranscriptLine(message: SessionMessage): string {
    switch (message.role) {
        case "user":
            return `User: ${blocksText(message.content)}`;
        case "system":
            return `System: ${blocksText(message.content)}`;
        case "agent":
            return `Agent ${message.author.id}: ${blocksText(message.content)}`;
        case "tool":
            return `Tool result (${message.callId}): ${blocksText(message.content)}`;
        case "compaction":
            return message.content === null ? "" : `Summary of earlier work: ${message.content}`;
        case "assistant":
            return `Assistant: ${message.content
                .map((block) => {
                    if (block.type === "text") return block.text;
                    if (block.type === "tool_call") {
                        return `[called ${block.name} ${block.arguments}]`;
                    }
                    if (block.type === "tool_result") {
                        return `[result ${blocksText(block.content)}]`;
                    }
                    return "";
                })
                .filter((part) => part.length > 0)
                .join("\n")}`;
    }
}

function blocksText(blocks: readonly { readonly type: string; readonly text?: string }[]): string {
    return blocks
        .map((block) =>
            block.type === "text" ? (block.text ?? "") : block.type === "image" ? "[image]" : "",
        )
        .filter((part) => part.length > 0)
        .join("\n");
}

function mergeAdjacentText(blocks: CodexUserInput[]): CodexUserInput[] {
    const merged: CodexUserInput[] = [];
    for (const block of blocks) {
        const last = merged[merged.length - 1];
        if (block.type === "text" && last?.type === "text") {
            merged[merged.length - 1] = {
                type: "text",
                text: `${last.text}\n\n${block.text}`,
                text_elements: [],
            };
        } else {
            merged.push(block);
        }
    }
    return merged;
}
