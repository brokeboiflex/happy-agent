import type { SessionOutputBlock } from "@/core/SessionContext.js";
import type { SessionEvent } from "@/core/SessionEvent.js";
import type { CodexThreadItem } from "@/vendors/codexAppServer/impl/codexProtocolSchemas.js";
import {
    codexItemFailed,
    codexItemResultText,
    codexToolCallArgumentsJson,
    codexToolCallDescriptor,
    type CodexToolDescriptor,
} from "@/vendors/codexAppServer/impl/codexTranscript.js";

interface ActiveServerCall {
    descriptor: CodexToolDescriptor;
    settled: boolean;
}

/**
 * Native Codex app-server event stream assembler for one Happy response.
 *
 * Converts Codex's streaming deltas and `item/started` / `item/completed` notifications directly
 * into Happy `SessionEvent`s without any intermediate ACP translation layer. Codex's own tools
 * settle inside the response as provider-owned server tool calls (`server: true`), while bridged
 * Happy MCP calls (`server: "happy"`) are skipped here because `McpToolBridge` emits them as
 * ordinary client-owned tool calls.
 */
export class CodexResponseEvents {
    #open: "text" | "reasoning" | undefined;
    #outputCharacters = 0;
    readonly #calls = new Map<string, ActiveServerCall>();
    readonly #closed: Set<string>;
    readonly #streamedAgentItems = new Set<string>();

    constructor(closed: Set<string>) {
        this.#closed = closed;
    }

    get outputCharacters(): number {
        return this.#outputCharacters;
    }

    *textDelta(delta: string, itemId?: string): Generator<SessionEvent> {
        if (itemId !== undefined) this.#streamedAgentItems.add(itemId);
        if (delta.length === 0) return;
        yield* this.#openBlock("text");
        this.#outputCharacters += delta.length;
        yield { type: "text_delta", delta };
    }

    *reasoningDelta(delta: string): Generator<SessionEvent> {
        if (delta.length === 0) return;
        yield* this.#openBlock("reasoning");
        this.#outputCharacters += delta.length;
        yield { type: "reasoning_delta", delta };
    }

    *itemStarted(item: CodexThreadItem): Generator<SessionEvent> {
        const descriptor = codexToolCallDescriptor(item);
        if (descriptor === undefined) return;
        if (this.#closed.has(descriptor.id)) return;
        if (descriptor.isBridgedHappyCall) {
            this.#closed.add(descriptor.id);
            return;
        }
        if (this.#calls.has(descriptor.id)) {
            this.#calls.get(descriptor.id)!.descriptor = descriptor;
            return;
        }
        yield* this.close();
        this.#calls.set(descriptor.id, { descriptor, settled: false });
        yield {
            type: "toolcall_start",
            callId: descriptor.id,
            name: descriptor.kind,
            server: true,
        };
    }

    *itemCompleted(item: CodexThreadItem): Generator<SessionEvent> {
        if (item.type === "agentMessage") {
            if (
                !this.#streamedAgentItems.has(item.id) &&
                typeof item.text === "string" &&
                item.text.length > 0
            ) {
                yield* this.textDelta(item.text, item.id);
            }
            return;
        }
        const descriptor = codexToolCallDescriptor(item);
        if (descriptor === undefined) return;
        if (this.#closed.has(descriptor.id)) return;
        if (descriptor.isBridgedHappyCall) {
            this.#closed.add(descriptor.id);
            return;
        }
        let active = this.#calls.get(descriptor.id);
        if (active === undefined) {
            yield* this.close();
            active = { descriptor, settled: false };
            this.#calls.set(descriptor.id, active);
            yield {
                type: "toolcall_start",
                callId: descriptor.id,
                name: descriptor.kind,
                server: true,
            };
        } else {
            active.descriptor = descriptor;
        }
        const text = codexItemResultText(item) || "Done.";
        yield* this.#settle(descriptor.id, [{ type: "text", text }], codexItemFailed(item));
    }

    *close(): Generator<SessionEvent> {
        if (this.#open === "text") yield { type: "text_end" };
        if (this.#open === "reasoning") yield { type: "reasoning_end" };
        this.#open = undefined;
    }

    /** Ensure every opened server tool call settles before the response ends. */
    *settleAll(): Generator<SessionEvent> {
        for (const [id, active] of this.#calls) {
            if (active.settled) continue;
            yield* this.#settle(
                id,
                [
                    {
                        type: "text",
                        text: "The agent had not finished this step when the response ended.",
                    },
                ],
                false,
            );
        }
    }

    *#openBlock(kind: "text" | "reasoning"): Generator<SessionEvent> {
        if (this.#open === kind) return;
        yield* this.close();
        this.#open = kind;
        yield kind === "text" ? { type: "text_start" } : { type: "reasoning_start" };
    }

    *#settle(
        id: string,
        content: readonly SessionOutputBlock[],
        isError: boolean,
    ): Generator<SessionEvent> {
        const active = this.#calls.get(id);
        if (active === undefined || active.settled) return;
        active.settled = true;
        this.#closed.add(id);
        yield {
            type: "toolcall_end",
            callId: id,
            arguments: codexToolCallArgumentsJson(active.descriptor),
        };
        yield { type: "toolcall_result_start", callId: id };
        yield {
            type: "toolcall_result_end",
            callId: id,
            content,
            ...(isError ? { isError: true } : {}),
        };
    }
}
