import type {
    SessionAssistantBlock,
    SessionEvent,
    SessionMessage,
    SessionToolResultMessage,
} from "@slopus/happy-providers";
import { createId } from "@paralleldrive/cuid2";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

import type { AgentRecord } from "./AgentPersistence.js";
import { cuid2Schema } from "./AgentMetadata.js";

/** Replace one response-local provider ID before a stream event leaves the provider boundary. */
export function baseSessionEvent(
    event: SessionEvent,
    responseToolIds: Map<string, string>,
    contextToolIds: Map<string, string>,
    persistedToolIds: ReadonlySet<string>,
): SessionEvent {
    if (event.type === "block_reset") {
        // A reset discards only what the response has not durably persisted. A tool block
        // already appended to the store stays in the context, so its provider mapping must
        // survive for the next request to translate it.
        for (const id of responseToolIds.values()) {
            if (!persistedToolIds.has(id)) contextToolIds.delete(id);
        }
        responseToolIds.clear();
        return event;
    }
    if (event.type === "toolcall_start") {
        if (responseToolIds.has(event.callId)) {
            throw new Error("The provider emitted a duplicate tool-call identity.");
        }
        const id = createId();
        responseToolIds.set(event.callId, id);
        contextToolIds.set(id, event.callId);
        const { callId: _callId, vendor: _vendor, ...rest } = event;
        return { ...rest, callId: id };
    }
    if (event.type === "toolcall_end") {
        const { callId: _callId, ...rest } = event;
        const { vendor: _vendor, ...publicRest } = rest as typeof rest & { vendor?: unknown };
        return { ...publicRest, callId: requireBaseId(responseToolIds, event.callId) };
    }
    if (
        event.type === "toolcall_delta" ||
        event.type === "toolcall_result_delta" ||
        event.type === "toolcall_result_end"
    ) {
        return { ...event, callId: requireBaseId(responseToolIds, event.callId) };
    }
    if (event.type === "toolcall_result_start") {
        const { callId: _callId, vendor: _vendor, ...rest } = event;
        return { ...rest, callId: requireBaseId(responseToolIds, event.callId) };
    }
    return event;
}

/** Persist a canonical assistant block with its provider ID beside it in context storage. */
export function assistantContextRecord(
    block: SessionAssistantBlock,
    toolIds: ReadonlyMap<string, string>,
): AgentRecord {
    if (block.type !== "tool_call" && block.type !== "tool_result") {
        return { type: "block", block };
    }
    const id = block.callId;
    return {
        type: "block",
        id,
        block: { ...block, callId: requireProviderId(toolIds, id) },
    };
}

/** Persist a canonical client-tool result with its provider ID beside it in context storage. */
export function toolContextRecord(
    message: SessionToolResultMessage,
    toolIds: ReadonlyMap<string, string>,
): AgentRecord {
    const id = message.callId;
    return {
        type: "tool",
        id,
        message: { ...message, callId: requireProviderId(toolIds, id) },
    };
}

/** Translate Base's canonical context only at the point where a provider receives it. */
export function providerContextMessages(
    messages: readonly SessionMessage[],
    toolIds: ReadonlyMap<string, string>,
): SessionMessage[] {
    return remapMessages(messages, (id) => requireProviderId(toolIds, id));
}

/**
 * Accept provider-returned context into Base's canonical identity space.
 *
 * Existing IDs are reused by provider ID and occurrence. A provider-created value receives a new
 * CUID2. Imported portable context may opt into retaining IDs that are already valid CUID2s.
 */
export function baseContextMessages(
    messages: readonly SessionMessage[],
    previous: ReadonlyMap<string, string> = new Map(),
    preservePortableIds = false,
) {
    const callIds = idsByProvider(previous);
    const resultIds = idsByProvider(previous);
    const assignedCalls = new Map<string, string[]>();
    const toolIds = new Map<string, string>();
    const remember = (id: string, callId: string): string => {
        const current = toolIds.get(id);
        if (current !== undefined && current !== callId) {
            throw new Error(`Base tool identity "${id}" maps to two provider call IDs.`);
        }
        toolIds.set(id, callId);
        return id;
    };
    const freshId = (callId: string): string => {
        if (preservePortableIds && Value.Check(cuid2Schema, callId) && !toolIds.has(callId)) {
            return callId;
        }
        let id = createId();
        while (toolIds.has(id)) id = createId();
        return id;
    };
    const callIdentity = (callId: string): string => {
        const id = callIds.get(callId)?.shift() ?? freshId(callId);
        const assigned = assignedCalls.get(callId) ?? [];
        assigned.push(id);
        assignedCalls.set(callId, assigned);
        return remember(id, callId);
    };
    const resultIdentity = (callId: string): string =>
        remember(
            assignedCalls.get(callId)?.shift() ?? resultIds.get(callId)?.shift() ?? freshId(callId),
            callId,
        );

    const canonical = messages.map((message): SessionMessage => {
        if (message.role === "assistant") {
            return {
                ...message,
                content: message.content.map((block): SessionAssistantBlock => {
                    if (block.type === "tool_call") {
                        return { ...block, callId: callIdentity(block.callId) };
                    }
                    if (block.type === "tool_result") {
                        return { ...block, callId: resultIdentity(block.callId) };
                    }
                    return block;
                }),
            };
        }
        if (message.role === "tool") {
            return { ...message, callId: resultIdentity(message.callId) };
        }
        return message;
    });
    return { messages: canonical, toolIds };
}

const sessionTextBlockSchema = Type.Object(
    {
        type: Type.Literal("text"),
        text: Type.String(),
    },
    { additionalProperties: false },
);

const sessionImageBlockSchema = Type.Object(
    {
        type: Type.Literal("image"),
        data: Type.String(),
        mimeType: Type.String(),
    },
    { additionalProperties: false },
);

const sessionReasoningBlockSchema = Type.Object(
    {
        type: Type.Literal("reasoning"),
        text: Type.Optional(Type.String()),
        reasoning: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
);

const sessionOutputBlockSchema = Type.Union([sessionTextBlockSchema, sessionImageBlockSchema]);

const sessionAgentBlockSchema = Type.Union([
    sessionTextBlockSchema,
    sessionImageBlockSchema,
    sessionReasoningBlockSchema,
]);

const sessionToolCallBlockSchema = Type.Object(
    {
        type: Type.Literal("tool_call"),
        callId: Type.String({ minLength: 1 }),
        name: Type.String({ minLength: 1 }),
        namespace: Type.Optional(Type.String()),
        arguments: Type.String(),
        incomplete: Type.Optional(Type.Boolean()),
        vendor: Type.Optional(Type.Unknown()),
        server: Type.Optional(Type.Literal(true)),
    },
    { additionalProperties: false },
);

const sessionToolResultBlockSchema = Type.Object(
    {
        type: Type.Literal("tool_result"),
        callId: Type.String({ minLength: 1 }),
        content: Type.Array(sessionOutputBlockSchema),
        isError: Type.Optional(Type.Boolean()),
        incomplete: Type.Optional(Type.Boolean()),
        vendor: Type.Optional(Type.Unknown()),
    },
    { additionalProperties: false },
);

const sessionAssistantBlockSchema = Type.Union([
    sessionTextBlockSchema,
    sessionReasoningBlockSchema,
    sessionToolCallBlockSchema,
    sessionToolResultBlockSchema,
]);

const sessionUserMessageSchema = Type.Object(
    {
        role: Type.Literal("user"),
        content: Type.Array(sessionOutputBlockSchema),
    },
    { additionalProperties: false },
);

const sessionSystemMessageSchema = Type.Object(
    {
        role: Type.Literal("system"),
        content: Type.Array(sessionOutputBlockSchema),
    },
    { additionalProperties: false },
);

const sessionAgentMessageSchema = Type.Object(
    {
        role: Type.Literal("agent"),
        author: Type.Object(
            {
                id: Type.String({ minLength: 1 }),
                description: Type.String(),
            },
            { additionalProperties: false },
        ),
        content: Type.Array(sessionAgentBlockSchema),
    },
    { additionalProperties: false },
);

const sessionAssistantMessageSchema = Type.Object(
    {
        role: Type.Literal("assistant"),
        content: Type.Array(sessionAssistantBlockSchema),
    },
    { additionalProperties: false },
);

const sessionToolResultMessageSchema = Type.Object(
    {
        role: Type.Literal("tool"),
        callId: Type.String({ minLength: 1 }),
        content: Type.Array(sessionOutputBlockSchema),
        isError: Type.Optional(Type.Boolean()),
        vendor: Type.Optional(Type.Unknown()),
    },
    { additionalProperties: false },
);

const sessionCompactionMessageSchema = Type.Object(
    {
        role: Type.Literal("compaction"),
        content: Type.Union([Type.String(), Type.Null()]),
        encryptedContent: Type.Union([Type.String(), Type.Null()]),
        vendor: Type.Optional(Type.Unknown()),
    },
    { additionalProperties: false },
);

/** Runtime validation schema for one `SessionMessage` entering persistent context storage. */
export const sessionMessageSchema = Type.Union([
    sessionSystemMessageSchema,
    sessionUserMessageSchema,
    sessionAgentMessageSchema,
    sessionAssistantMessageSchema,
    sessionToolResultMessageSchema,
    sessionCompactionMessageSchema,
]);

/** Runtime validation schema for a replacement conversation message list. */
export const sessionMessagesSchema = Type.Array(sessionMessageSchema);

/**
 * Defensively clone, JSON-normalize, and validate caller-owned context messages before touching
 * storage. Rejects malformed payloads, non-JSON-serializable values, unanswered client tool
 * calls, and orphan or duplicate tool results synchronously.
 */
export function cloneValidatedContextMessages(
    messages: readonly SessionMessage[],
): SessionMessage[] {
    if (!Array.isArray(messages)) {
        throw new Error("The replacement context messages must be an array.");
    }
    let cloned: unknown;
    try {
        cloned = structuredClone(messages);
    } catch {
        throw new Error("The replacement context messages could not be cloned.");
    }
    if (!Value.Check(sessionMessagesSchema, cloned)) {
        throw new Error("The replacement context messages are not valid.");
    }
    let serialized: string;
    try {
        serialized = JSON.stringify(cloned);
    } catch {
        throw new Error("The replacement context messages must be JSON-serializable.");
    }
    const normalized = JSON.parse(serialized) as unknown;
    if (!Value.Check(sessionMessagesSchema, normalized)) {
        throw new Error("The replacement context messages are not valid.");
    }
    const validated = normalized as SessionMessage[];
    validateClientToolCallPairing(validated);
    return validated;
}

/**
 * Verify that every non-server client `tool_call` has a unique call ID and a matching `role: "tool"`
 * result later in the transcript, and that no orphan or duplicate `role: "tool"` result exists.
 */
function validateClientToolCallPairing(messages: readonly SessionMessage[]): void {
    const seenClientCallIds = new Set<string>();
    const pendingClientCallIds = new Set<string>();
    for (const message of messages) {
        if (message.role === "assistant") {
            for (const block of message.content) {
                if (block.type !== "tool_call" || block.server === true) continue;
                if (seenClientCallIds.has(block.callId)) {
                    throw new Error(
                        `The replacement context contains a duplicate client tool call "${block.callId}".`,
                    );
                }
                seenClientCallIds.add(block.callId);
                pendingClientCallIds.add(block.callId);
            }
            continue;
        }
        if (message.role === "tool") {
            if (!pendingClientCallIds.has(message.callId)) {
                if (seenClientCallIds.has(message.callId)) {
                    throw new Error(
                        `The replacement context contains a duplicate tool result for call "${message.callId}".`,
                    );
                }
                throw new Error(
                    `The replacement context contains an orphan tool result for unknown call "${message.callId}".`,
                );
            }
            pendingClientCallIds.delete(message.callId);
        }
    }
    if (pendingClientCallIds.size > 0) {
        throw new Error(
            `The replacement context contains unanswered client tool calls: ${[...pendingClientCallIds].join(", ")}.`,
        );
    }
}

/**
 * Accept caller-supplied replacement messages into Base's canonical identity space.
 *
 * Existing Base IDs keep their prior provider mapping, existing provider IDs reuse their prior
 * Base ID, new valid CUID2s remain portable, and any other new call ID receives a fresh CUID2.
 */
export function replaceContextMessages(
    messages: readonly SessionMessage[],
    previous: ReadonlyMap<string, string> = new Map(),
) {
    const callIds = idsByProvider(previous);
    const resultIds = idsByProvider(previous);
    // Keep client and server tool pairing completely disjoint so a server tool_call or inline
    // tool_result sharing a callId with a client tool_call can never pop the wrong identity.
    const assignedClientCalls = new Map<
        string,
        { readonly id: string; readonly providerId: string }[]
    >();
    const assignedServerCalls = new Map<
        string,
        { readonly id: string; readonly providerId: string }[]
    >();
    const toolIds = new Map<string, string>();
    const remember = (id: string, providerId: string): string => {
        const current = toolIds.get(id);
        if (current !== undefined && current !== providerId) {
            throw new Error(`Base tool identity "${id}" maps to two provider call IDs.`);
        }
        toolIds.set(id, providerId);
        return id;
    };
    const freshId = (callId: string): string => {
        if (Value.Check(cuid2Schema, callId) && !toolIds.has(callId)) {
            return callId;
        }
        let id = createId();
        while (toolIds.has(id)) id = createId();
        return id;
    };
    const nextReusableId = (pool: Map<string, string[]>, callId: string): string | undefined => {
        const candidates = pool.get(callId);
        if (candidates === undefined) return undefined;
        while (candidates.length > 0) {
            const candidate = candidates.shift()!;
            if (!toolIds.has(candidate)) return candidate;
        }
        return undefined;
    };
    const callIdentity = (callId: string, server: boolean): string => {
        const existingProviderId = previous.get(callId);
        let id: string;
        let providerId: string;
        if (existingProviderId !== undefined && !toolIds.has(callId)) {
            id = callId;
            providerId = existingProviderId;
        } else {
            id = nextReusableId(callIds, callId) ?? freshId(callId);
            providerId = callId;
        }
        const target = server ? assignedServerCalls : assignedClientCalls;
        const assigned = target.get(callId) ?? [];
        assigned.push({ id, providerId });
        target.set(callId, assigned);
        return remember(id, providerId);
    };
    const resultIdentity = (callId: string, server: boolean): string => {
        const target = server ? assignedServerCalls : assignedClientCalls;
        const paired = target.get(callId)?.shift();
        if (paired !== undefined) return remember(paired.id, paired.providerId);
        const existingProviderId = previous.get(callId);
        if (existingProviderId !== undefined && !toolIds.has(callId)) {
            return remember(callId, existingProviderId);
        }
        const id = nextReusableId(resultIds, callId) ?? freshId(callId);
        return remember(id, callId);
    };

    const canonical = messages.map((message): SessionMessage => {
        if (message.role === "assistant") {
            return {
                ...message,
                content: message.content.map((block): SessionAssistantBlock => {
                    if (block.type === "tool_call") {
                        return {
                            ...block,
                            callId: callIdentity(block.callId, block.server === true),
                        };
                    }
                    if (block.type === "tool_result") {
                        return { ...block, callId: resultIdentity(block.callId, true) };
                    }
                    return block;
                }),
            };
        }
        if (message.role === "tool") {
            return { ...message, callId: resultIdentity(message.callId, false) };
        }
        return message;
    });
    // Validate that every canonical tool value can cross the provider boundary.
    providerContextMessages(canonical, toolIds);
    return { messages: canonical, toolIds };
}

/** Durable mapping carried by a complete compaction context. */
export function storedContextToolIds(
    toolIds: ReadonlyMap<string, string>,
): readonly (readonly [id: string, callId: string])[] {
    return [...toolIds];
}

/** Rebuild Base's canonical context and its private provider mapping from append-only records. */
export function contextFromRecords(records: readonly AgentRecord[]) {
    let messages: SessionMessage[] = [];
    let toolIds = new Map<string, string>();
    const remember = (id: string, callId: string): void => {
        if (!Value.Check(cuid2Schema, id)) {
            throw new Error("A context tool value is missing its Base ID.");
        }
        const current = toolIds.get(id);
        if (current !== undefined && current !== callId) {
            throw new Error(`Base tool identity "${id}" maps to two provider call IDs.`);
        }
        toolIds.set(id, callId);
    };
    for (const record of records) {
        if (record.type === "compaction") {
            messages = [...record.messages];
            toolIds = new Map();
            for (const [id, callId] of record.contextToolIds) remember(id, callId);
            continue;
        }
        if (record.type === "tool") {
            remember(record.id, record.message.callId);
            messages.push({ ...record.message, callId: record.id });
            continue;
        }
        if (record.type === "user" || record.type === "system") {
            messages.push(record.message);
            continue;
        }
        let block: SessionAssistantBlock = record.block;
        if (record.block.type === "tool_call" || record.block.type === "tool_result") {
            if (!("id" in record)) {
                throw new Error("A context tool block is missing its Base ID.");
            }
            remember(record.id, record.block.callId);
            block = { ...record.block, callId: record.id };
        }
        const last = messages[messages.length - 1];
        if (last?.role === "assistant") {
            messages[messages.length - 1] = {
                role: "assistant",
                content: [...last.content, block],
            };
        } else {
            messages.push({ role: "assistant", content: [block] });
        }
    }
    // Validate that every canonical tool value can cross the provider boundary after reload.
    providerContextMessages(messages, toolIds);
    return { messages, toolIds };
}

function remapMessages(
    messages: readonly SessionMessage[],
    callId: (id: string) => string,
): SessionMessage[] {
    return messages.map((message): SessionMessage => {
        if (message.role === "assistant") {
            return {
                ...message,
                content: message.content.map((block): SessionAssistantBlock => {
                    if (block.type !== "tool_call" && block.type !== "tool_result") return block;
                    return { ...block, callId: callId(block.callId) };
                }),
            };
        }
        if (message.role === "tool") return { ...message, callId: callId(message.callId) };
        return message;
    });
}

function idsByProvider(toolIds: ReadonlyMap<string, string>): Map<string, string[]> {
    const byProvider = new Map<string, string[]>();
    for (const [id, callId] of toolIds) {
        const ids = byProvider.get(callId) ?? [];
        ids.push(id);
        byProvider.set(callId, ids);
    }
    return byProvider;
}

function requireBaseId(toolIds: ReadonlyMap<string, string>, providerId: string): string {
    const id = toolIds.get(providerId);
    if (id === undefined) {
        throw new Error("The provider emitted a tool event without a matching start.");
    }
    return id;
}

function requireProviderId(toolIds: ReadonlyMap<string, string>, id: string): string {
    const providerId = toolIds.get(id);
    if (providerId === undefined) {
        throw new Error(`Base tool identity "${id}" has no provider context ID.`);
    }
    return providerId;
}
