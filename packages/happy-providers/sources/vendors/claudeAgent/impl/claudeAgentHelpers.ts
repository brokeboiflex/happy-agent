import { randomUUID, type UUID } from "node:crypto";

import type {
    ElicitationRequest,
    ElicitationResult,
    EffortLevel,
    PermissionMode,
    PermissionUpdate,
    SDKAssistantMessage,
    SDKMessage,
    SDKResultMessage,
    SDKSessionInfo,
    SDKUserMessage,
    SessionMessage as SdkSessionMessage,
    SlashCommand,
} from "@anthropic-ai/claude-agent-sdk";
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

import type {
    ExternalSessionSummary,
    HarnessPlanEntry,
    HarnessPlanUpdate,
    HarnessSlashCommand,
    HarnessUserInputOption,
    HarnessUserInputQuestion,
    HarnessUserInputRequest,
    HarnessUserInputResponse,
} from "@/core/HarnessPorts.js";
import type {
    SessionAssistantBlock,
    SessionInputBlock,
    SessionMessage,
    SessionOutputBlock,
} from "@/core/SessionContext.js";
import type { SessionEvent } from "@/core/SessionEvent.js";
import type { SessionReasoningEffort } from "@/core/SessionRunRequest.js";
import { HARNESS_MCP_BRIDGE_NAME, extractHarnessErrorText } from "@/harness/index.js";

/** Maximum characters of raw tool input included in a permission prompt description. */
const MAX_ACTION_INPUT = 50_000;

/** Prefix emitted by Claude Code when `--resume-drops-turn` rejects a truncating resume. */
export const RESUME_DROPS_TURN_REJECTION_PREFIX = "Resume rejected by --resume-drops-turn:";

const CLAUDE_EFFORTS: ReadonlySet<string> = new Set<EffortLevel>([
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
]);

const CLAUDE_IMAGE_MEDIA_TYPES = new Set([
    "image/jpeg",
    "image/png",
    "image/gif",
    "image/webp",
] as const);

type ClaudeImageMediaType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

export type ClaudeUserContentBlock = Extract<
    SDKUserMessage["message"]["content"],
    readonly unknown[]
>[number];

/** Happy permission modes supported by `ClaudeAgentSession`. */
export type ClaudeAgentPermissionMode = "read_only" | "workspace_write" | "auto" | "full_access";

// --- TypeBox runtime validation schemas ---

const todoItemSchema = Type.Object({
    id: Type.Optional(Type.String()),
    content: Type.String(),
    status: Type.Union([
        Type.Literal("pending"),
        Type.Literal("in_progress"),
        Type.Literal("completed"),
    ]),
    priority: Type.Optional(
        Type.Union([Type.Literal("low"), Type.Literal("medium"), Type.Literal("high")]),
    ),
    activeForm: Type.Optional(Type.String()),
});

const todoWriteInputSchema = Type.Object({
    todos: Type.Array(todoItemSchema),
});

const taskCreateInputSchema = Type.Object({
    subject: Type.String({ minLength: 1 }),
    description: Type.Optional(Type.String()),
    activeForm: Type.Optional(Type.String()),
});

const taskUpdateInputSchema = Type.Object({
    taskId: Type.String({ minLength: 1 }),
    subject: Type.Optional(Type.String()),
    status: Type.Optional(
        Type.Union([
            Type.Literal("pending"),
            Type.Literal("in_progress"),
            Type.Literal("completed"),
            Type.Literal("deleted"),
        ]),
    ),
});

const elicitationPropertySchema = Type.Object({
    type: Type.Optional(Type.String()),
    title: Type.Optional(Type.String()),
    description: Type.Optional(Type.String()),
    enum: Type.Optional(Type.Array(Type.String())),
    enumNames: Type.Optional(Type.Array(Type.String())),
    format: Type.Optional(Type.String()),
    items: Type.Optional(
        Type.Object({
            enum: Type.Optional(Type.Array(Type.String())),
            enumNames: Type.Optional(Type.Array(Type.String())),
        }),
    ),
});

type ElicitationProperty = Static<typeof elicitationPropertySchema>;

const elicitationFormSchema = Type.Object({
    properties: Type.Record(Type.String(), Type.Unknown()),
});

const claudeRawMessageSchema = Type.Object({
    id: Type.Optional(Type.String()),
    role: Type.Optional(Type.String()),
    content: Type.Union([Type.String(), Type.Array(Type.Unknown())]),
});

const claudeTextBlockSchema = Type.Object({
    type: Type.Literal("text"),
    text: Type.String(),
});

const claudeImageBlockSchema = Type.Object({
    type: Type.Literal("image"),
    source: Type.Object({
        type: Type.Literal("base64"),
        media_type: Type.String(),
        data: Type.String(),
    }),
});

const claudeThinkingBlockSchema = Type.Object({
    type: Type.Literal("thinking"),
    thinking: Type.String(),
    signature: Type.Optional(Type.String()),
});

const claudeRedactedThinkingBlockSchema = Type.Object({
    type: Type.Literal("redacted_thinking"),
    data: Type.String(),
});

const claudeToolUseBlockSchema = Type.Object({
    type: Type.Literal("tool_use"),
    id: Type.String(),
    name: Type.String(),
    input: Type.Optional(Type.Unknown()),
});

const claudeMcpToolUseBlockSchema = Type.Object({
    type: Type.Literal("mcp_tool_use"),
    id: Type.String(),
    name: Type.String(),
    server_name: Type.Optional(Type.String()),
    input: Type.Optional(Type.Unknown()),
});

const claudeServerToolUseBlockSchema = Type.Object({
    type: Type.Literal("server_tool_use"),
    id: Type.String(),
    name: Type.String(),
    input: Type.Optional(Type.Unknown()),
});

const claudeToolResultBlockSchema = Type.Object({
    type: Type.Literal("tool_result"),
    tool_use_id: Type.String(),
    content: Type.Optional(Type.Union([Type.String(), Type.Array(Type.Unknown())])),
    is_error: Type.Optional(Type.Boolean()),
});

const claudeToolInputLocationSchema = Type.Object({
    file_path: Type.String(),
});

const claudeToolInputDetailSchema = Type.Object({
    command: Type.Optional(Type.String()),
    file_path: Type.Optional(Type.String()),
    pattern: Type.Optional(Type.String()),
    url: Type.Optional(Type.String()),
    description: Type.Optional(Type.String()),
});

// --- Model, effort, permission mode & command helpers ---

/** Strip an optional `"claude-code/"` prefix from a Happy model ID. */
export function normalizeClaudeModel(model: string | undefined): string | undefined {
    if (model === undefined) return undefined;
    const trimmed = model.trim();
    if (trimmed.length === 0) return undefined;
    return trimmed.startsWith("claude-code/") ? trimmed.slice("claude-code/".length) : trimmed;
}

/** Narrow a Happy reasoning effort to a Claude Code `EffortLevel`. */
export function toClaudeEffort(
    effort: SessionReasoningEffort | undefined,
): EffortLevel | undefined {
    if (effort === undefined) return undefined;
    return CLAUDE_EFFORTS.has(effort) ? (effort as EffortLevel) : undefined;
}

/** Map Happy's four permission modes onto Claude Code's `PermissionMode`. */
export function mapPermissionMode(mode: ClaudeAgentPermissionMode): PermissionMode {
    switch (mode) {
        case "read_only":
            return "plan";
        case "workspace_write":
            return "acceptEdits";
        case "auto":
            return "auto";
        case "full_access":
            return "bypassPermissions";
    }
}

/** Convert an SDK `SlashCommand` into a closed Happy `HarnessSlashCommand`. */
export function toHarnessSlashCommand(command: SlashCommand): HarnessSlashCommand {
    const name = command.name.replace(/^\/+/, "");
    const hint = command.argumentHint.trim();
    return {
        name,
        description: command.description,
        ...(hint.length === 0 ? {} : { argumentHint: hint }),
        hasArguments: hint.length > 0,
        source: "harness",
    };
}

/** Extract a failure message from an `SDKResultMessage`, or `undefined` when the turn succeeded. */
export function claudeTurnFailure(message: SDKResultMessage): string | undefined {
    if (message.subtype === "success") {
        return message.is_error ? message.result || "The Claude turn failed." : undefined;
    }
    if (message.subtype === "error_max_turns") return undefined;
    return message.errors.join("\n") || `The Claude turn ended with ${message.subtype}.`;
}

/** Whether an error is Claude Code's deterministic `--resume-drops-turn` refusal. */
export function isResumeDropsTurnRefusal(error: unknown): boolean {
    const text = extractHarnessErrorText(error).trim();
    return text.startsWith(RESUME_DROPS_TURN_REJECTION_PREFIX);
}

/** Create an Error carrying an optional HTTP `status` for `RateLimitRetryPolicy`. */
export function createClaudeTurnError(message: string, status?: number | null): Error {
    const error = new Error(message) as Error & { status?: number };
    if (typeof status === "number" && Number.isFinite(status)) {
        error.status = status;
    }
    return error;
}

// --- Permission prompt formatting ---

/** Filter Claude permission suggestions to session-scoped allow rules and directories. */
export function selectSessionGrants(
    suggestions: readonly PermissionUpdate[] | undefined,
    suppressAlwaysAllowRule: boolean | undefined,
): PermissionUpdate[] {
    if (suppressAlwaysAllowRule === true || suggestions === undefined) return [];
    return suggestions.filter(
        (update) =>
            (update.type === "addRules" && update.behavior === "allow") ||
            update.type === "addDirectories",
    );
}

/** Render a human-readable permission action description for Happy's permission UI/reviewer. */
export function formatPermissionAction(
    toolName: string,
    toolInput: Record<string, unknown>,
    options: {
        readonly title?: string;
        readonly description?: string;
        readonly decisionReason?: string;
    },
    grants: readonly PermissionUpdate[],
): string {
    const parts: string[] = [];
    const header = options.title?.trim() || toolName;
    if (header.length > 0) parts.push(header);
    if (options.description !== undefined && options.description.trim().length > 0) {
        parts.push(options.description.trim());
    }
    if (options.decisionReason !== undefined && options.decisionReason.trim().length > 0) {
        parts.push(options.decisionReason.trim());
    }
    if (grants.length > 0) {
        parts.push(`Allow for this session would allow: ${grants.map(grantText).join("; ")}`);
    }
    if (Object.keys(toolInput).length > 0) {
        const raw = safeJsonStringify(toolInput);
        parts.push(
            raw.length > MAX_ACTION_INPUT
                ? `${raw.slice(0, MAX_ACTION_INPUT)}… (${raw.length - MAX_ACTION_INPUT} more characters not shown)`
                : raw,
        );
    }
    return parts.length > 0 ? parts.join("\n") : "An action the agent did not describe.";
}

function grantText(update: PermissionUpdate): string {
    if (update.type === "addDirectories") return `files in ${update.directories.join(", ")}`;
    if (update.type !== "addRules") return update.type;
    return update.rules
        .map((rule) =>
            rule.ruleContent === undefined
                ? rule.toolName
                : `${rule.toolName}(${rule.ruleContent})`,
        )
        .join(", ");
}

// --- Elicitation <-> HarnessUserInput mapping ---

export interface ParsedElicitationSchema {
    readonly mode: "url" | "form" | "freeform";
    readonly fields: ReadonlyMap<string, ElicitationProperty>;
}

/** Convert an SDK `ElicitationRequest` into Happy's structured `HarnessUserInputRequest`. */
export function elicitationToUserInputRequest(
    request: ElicitationRequest,
    requestId: string,
): { readonly userInput: HarnessUserInputRequest; readonly parsed: ParsedElicitationSchema } {
    const header = request.title ?? request.displayName ?? request.serverName;

    if (request.mode === "url") {
        const questionText =
            request.url !== undefined && request.url.length > 0
                ? `${request.message}\n${request.url}`
                : request.message;
        return {
            userInput: {
                requestId,
                questions: [
                    {
                        id: "confirm",
                        header,
                        question: questionText,
                        options: [
                            { label: "Accept", description: "Approve and continue" },
                            { label: "Decline", description: "Decline this request" },
                        ],
                    },
                ],
            },
            parsed: { mode: "url", fields: new Map() },
        };
    }

    if (
        request.requestedSchema !== undefined &&
        Value.Check(elicitationFormSchema, request.requestedSchema)
    ) {
        const entries = Object.entries(request.requestedSchema.properties);
        if (entries.length > 0) {
            const fields = new Map<string, ElicitationProperty>();
            const questions: HarnessUserInputQuestion[] = [];
            for (const [key, rawProp] of entries) {
                const prop: ElicitationProperty = Value.Check(elicitationPropertySchema, rawProp)
                    ? rawProp
                    : {};
                fields.set(key, prop);
                const fieldHeader = prop.title ?? key;
                const questionText =
                    prop.description ??
                    (entries.length === 1 ? request.message : `${request.message}: ${fieldHeader}`);
                const options = elicitationFieldOptions(prop);
                const multiSelect =
                    prop.type === "array" && prop.items?.enum !== undefined ? true : undefined;
                const isSecret = prop.format === "password" ? true : undefined;
                questions.push({
                    id: key,
                    header: fieldHeader,
                    question: questionText,
                    ...(options === undefined ? {} : { options }),
                    ...(multiSelect === undefined ? {} : { multiSelect }),
                    ...(isSecret === undefined ? {} : { isSecret }),
                    ...(options === undefined ? { isOther: true } : {}),
                });
            }
            return {
                userInput: { requestId, questions },
                parsed: { mode: "form", fields },
            };
        }
    }

    return {
        userInput: {
            requestId,
            questions: [
                {
                    id: "response",
                    header,
                    question: request.message,
                    isOther: true,
                },
            ],
        },
        parsed: { mode: "freeform", fields: new Map() },
    };
}

/** Convert Happy's `HarnessUserInputResponse` back into an MCP/SDK `ElicitationResult`. */
export function userInputResponseToElicitationResult(
    response: HarnessUserInputResponse,
    parsed: ParsedElicitationSchema,
): ElicitationResult {
    if (response.cancelled) return { action: "cancel" };

    if (parsed.mode === "url") {
        const choice = response.answers["confirm"]?.[0]?.trim().toLowerCase();
        if (choice === "decline" || choice === "no" || choice === "false") {
            return { action: "decline" };
        }
        return { action: "accept" };
    }

    if (parsed.mode === "form") {
        const content: Record<string, string | number | boolean | string[]> = {};
        for (const [key, prop] of parsed.fields) {
            const values = response.answers[key];
            if (values === undefined || values.length === 0) continue;
            if (prop.type === "array") {
                content[key] = [...values];
                continue;
            }
            const raw = values[0]!;
            if (prop.type === "boolean") {
                const lowered = raw.trim().toLowerCase();
                content[key] = lowered === "true" || lowered === "yes" || lowered === "1";
            } else if (prop.type === "number" || prop.type === "integer") {
                const trimmed = raw.trim();
                if (trimmed.length === 0) {
                    content[key] = raw;
                } else {
                    const num = Number(trimmed);
                    content[key] = Number.isFinite(num) ? num : raw;
                }
            } else {
                content[key] = raw;
            }
        }
        return { action: "accept", content };
    }

    const answer = response.answers["response"]?.[0];
    return answer === undefined
        ? { action: "accept" }
        : { action: "accept", content: { response: answer } };
}

function elicitationFieldOptions(
    prop: ElicitationProperty,
): readonly HarnessUserInputOption[] | undefined {
    if (prop.enum !== undefined && prop.enum.length > 0) {
        return prop.enum.map((label, index) => {
            const description = prop.enumNames?.[index];
            return description === undefined ? { label } : { label, description };
        });
    }
    if (prop.type === "array" && prop.items?.enum !== undefined && prop.items.enum.length > 0) {
        return prop.items.enum.map((label, index) => {
            const description = prop.items?.enumNames?.[index];
            return description === undefined ? { label } : { label, description };
        });
    }
    if (prop.type === "boolean") {
        return [{ label: "true" }, { label: "false" }];
    }
    return undefined;
}

// --- Plan / TodoWrite tracker ---

/** Tracks Claude Code's `TodoWrite`, `TaskCreate`, and `TaskUpdate` tool calls into plan updates. */
export class ClaudePlanTracker {
    readonly #tasks = new Map<string, HarnessPlanEntry>();
    #nextTaskId = 1;

    observeAssistantMessage(message: SDKAssistantMessage): HarnessPlanUpdate | undefined {
        if (message.parent_tool_use_id !== null) return undefined;
        let latest: HarnessPlanUpdate | undefined;
        for (const block of message.message.content) {
            if (block.type !== "tool_use") continue;
            if (block.name === "TodoWrite" && Value.Check(todoWriteInputSchema, block.input)) {
                this.#tasks.clear();
                const entries: HarnessPlanEntry[] = block.input.todos.map((todo, index) => {
                    const id = todo.id ?? String(index + 1);
                    const entry: HarnessPlanEntry = {
                        id,
                        content: todo.content,
                        status: todo.status,
                        ...(todo.priority === undefined ? {} : { priority: todo.priority }),
                    };
                    this.#tasks.set(id, entry);
                    return entry;
                });
                latest = { planId: block.id, entries };
                continue;
            }
            if (block.name === "TaskCreate" && Value.Check(taskCreateInputSchema, block.input)) {
                const id = String(this.#nextTaskId++);
                const entry: HarnessPlanEntry = {
                    id,
                    content: block.input.subject,
                    status: "pending",
                };
                this.#tasks.set(id, entry);
                latest = { planId: block.id, entries: [...this.#tasks.values()] };
                continue;
            }
            if (block.name === "TaskUpdate" && Value.Check(taskUpdateInputSchema, block.input)) {
                const { taskId, status, subject } = block.input;
                if (status === "deleted") {
                    this.#tasks.delete(taskId);
                } else {
                    const existing = this.#tasks.get(taskId);
                    const entry: HarnessPlanEntry = {
                        id: taskId,
                        content: subject ?? existing?.content ?? taskId,
                        status: status ?? existing?.status ?? "pending",
                        ...(existing?.priority === undefined
                            ? {}
                            : { priority: existing.priority }),
                    };
                    this.#tasks.set(taskId, entry);
                }
                latest = { planId: block.id, entries: [...this.#tasks.values()] };
            }
        }
        return latest;
    }

    reset(): void {
        this.#tasks.clear();
        this.#nextTaskId = 1;
    }
}

// --- Prompt construction from Happy SessionMessage[] ---

/** Everything Claude Code consumes; its own assistant responses are never re-sent on continuation. */
export function inputMessages(messages: readonly SessionMessage[]): SessionMessage[] {
    return messages.filter((message) => message.role !== "assistant");
}

/** Convert `SessionInputBlock[]` (e.g. steering input) into Anthropic user content blocks. */
export function toClaudeInputBlocks(
    blocks: readonly SessionInputBlock[],
): ClaudeUserContentBlock[] {
    const output: ClaudeUserContentBlock[] = [];
    for (const block of blocks) {
        if (block.type === "text") {
            output.push({ type: "text", text: block.text });
        } else if (block.type === "image") {
            output.push(toClaudeImageBlock(block.mimeType, block.data));
        }
    }
    return ensureNonEmptyContent(mergeAdjacentTextBlocks(output));
}

/** Build Anthropic user content blocks from a sequence of new Happy messages. */
export function buildPromptFromMessages(
    messages: readonly SessionMessage[],
): ClaudeUserContentBlock[] {
    const blocks: ClaudeUserContentBlock[] = [];
    for (const message of messages) {
        switch (message.role) {
            case "user":
                for (const block of message.content) {
                    if (block.type === "text") blocks.push({ type: "text", text: block.text });
                    else if (block.type === "image") {
                        blocks.push(toClaudeImageBlock(block.mimeType, block.data));
                    }
                }
                break;
            case "system":
                blocks.push({
                    type: "text",
                    text: `<system-reminder>\n${blocksToText(message.content)}\n</system-reminder>`,
                });
                break;
            case "agent":
                blocks.push({
                    type: "text",
                    text: `<agent-message from="${message.author.id}" description="${message.author.description}">\n${blocksToText(message.content)}\n</agent-message>`,
                });
                break;
            case "tool":
                blocks.push({
                    type: "text",
                    text: `<happy-tool-result call="${message.callId}"${message.isError === true ? ' error="true"' : ""}>\n${blocksToText(message.content)}\n</happy-tool-result>`,
                });
                break;
            case "assistant":
            case "compaction":
                break;
        }
    }
    return ensureNonEmptyContent(mergeAdjacentTextBlocks(blocks));
}

/**
 * Build a delta prompt containing only input after `consumed` inputs already seen by the session.
 * If another assistant replied in between, include the missed exchange as catch-up context.
 */
export function buildDeltaPrompt(
    messages: readonly SessionMessage[],
    consumed: number,
): ClaudeUserContentBlock[] {
    let start = 0;
    for (let seen = 0; start < messages.length && seen < consumed; start++) {
        if (messages[start]!.role !== "assistant") seen++;
    }
    while (start < messages.length && messages[start]!.role === "assistant") start++;
    const rest = messages.slice(start);
    const lastAssistant = rest.findLastIndex((message) => message.role === "assistant");
    if (lastAssistant === -1) return buildPromptFromMessages(rest);

    const missed = rest.slice(0, lastAssistant + 1);
    const pending = rest.slice(lastAssistant + 1);
    const transcript = missed.map(transcriptLine).filter((line) => line.length > 0);
    const promptBlocks = buildPromptFromMessagesRaw(pending);
    if (transcript.length === 0) return ensureNonEmptyContent(promptBlocks);
    return ensureNonEmptyContent(
        mergeAdjacentTextBlocks([
            {
                type: "text",
                text: `<conversation-elsewhere>\nSince your last turn this conversation continued with another assistant. Continue from where it is now.\n\n${transcript.join("\n\n")}\n</conversation-elsewhere>`,
            },
            ...promptBlocks,
        ]),
    );
}

/** Build a fresh-session replay prompt with optional Happy instructions and prior transcript. */
export function buildReplayPrompt(
    instructions: string,
    messages: readonly SessionMessage[],
): ClaudeUserContentBlock[] {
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
    const transcript = history.map(transcriptLine).filter((line) => line.length > 0);
    if (transcript.length > 0) {
        preamble.push(
            `<conversation-so-far>\nThis conversation began before this session. Continue it.\n\n${transcript.join("\n\n")}\n</conversation-so-far>`,
        );
    }
    const promptBlocks = buildPromptFromMessagesRaw(pending);
    if (preamble.length === 0) return ensureNonEmptyContent(promptBlocks);
    return ensureNonEmptyContent(
        mergeAdjacentTextBlocks([{ type: "text", text: preamble.join("\n\n") }, ...promptBlocks]),
    );
}

/** Wrap Anthropic content blocks into a streamed `SDKUserMessage` with an explicit UUID. */
export function buildClaudeUserMessage(
    content: ClaudeUserContentBlock[],
    options?: {
        readonly uuid?: UUID;
        readonly priority?: SDKUserMessage["priority"];
    },
): { readonly uuid: UUID; readonly message: SDKUserMessage } {
    const uuid = options?.uuid ?? randomUUID();
    return {
        uuid,
        message: {
            type: "user",
            uuid,
            message: { role: "user", content },
            parent_tool_use_id: null,
            origin: { kind: "human" },
            ...(options?.priority === undefined ? {} : { priority: options.priority }),
        },
    };
}

function buildPromptFromMessagesRaw(messages: readonly SessionMessage[]): ClaudeUserContentBlock[] {
    const blocks: ClaudeUserContentBlock[] = [];
    for (const message of messages) {
        switch (message.role) {
            case "user":
                for (const block of message.content) {
                    if (block.type === "text") blocks.push({ type: "text", text: block.text });
                    else if (block.type === "image") {
                        blocks.push(toClaudeImageBlock(block.mimeType, block.data));
                    }
                }
                break;
            case "system":
                blocks.push({
                    type: "text",
                    text: `<system-reminder>\n${blocksToText(message.content)}\n</system-reminder>`,
                });
                break;
            case "agent":
                blocks.push({
                    type: "text",
                    text: `<agent-message from="${message.author.id}" description="${message.author.description}">\n${blocksToText(message.content)}\n</agent-message>`,
                });
                break;
            case "tool":
                blocks.push({
                    type: "text",
                    text: `<happy-tool-result call="${message.callId}"${message.isError === true ? ' error="true"' : ""}>\n${blocksToText(message.content)}\n</happy-tool-result>`,
                });
                break;
            case "assistant":
            case "compaction":
                break;
        }
    }
    return mergeAdjacentTextBlocks(blocks);
}

function toClaudeImageBlock(mimeType: string, data: string): ClaudeUserContentBlock {
    if (CLAUDE_IMAGE_MEDIA_TYPES.has(mimeType as ClaudeImageMediaType)) {
        return {
            type: "image",
            source: {
                type: "base64",
                media_type: mimeType as ClaudeImageMediaType,
                data,
            },
        };
    }
    return { type: "text", text: `[Image attachment (${mimeType})]` };
}

function ensureNonEmptyContent(blocks: ClaudeUserContentBlock[]): ClaudeUserContentBlock[] {
    return blocks.length > 0 ? blocks : [{ type: "text", text: "" }];
}

function mergeAdjacentTextBlocks(blocks: ClaudeUserContentBlock[]): ClaudeUserContentBlock[] {
    const merged: ClaudeUserContentBlock[] = [];
    for (const block of blocks) {
        const last = merged[merged.length - 1];
        if (block.type === "text" && last?.type === "text") {
            merged[merged.length - 1] = { type: "text", text: `${last.text}\n\n${block.text}` };
        } else {
            merged.push(block);
        }
    }
    return merged;
}

function transcriptLine(message: SessionMessage): string {
    switch (message.role) {
        case "user":
            return `User: ${blocksToText(message.content)}`;
        case "system":
            return `System: ${blocksToText(message.content)}`;
        case "agent":
            return `Agent ${message.author.id}: ${blocksToText(message.content)}`;
        case "tool":
            return `Tool result (${message.callId}): ${blocksToText(message.content)}`;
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
                        return `[result ${blocksToText(block.content)}]`;
                    }
                    return "";
                })
                .filter((part) => part.length > 0)
                .join("\n")}`;
    }
}

function blocksToText(
    blocks: readonly { readonly type: string; readonly text?: string }[],
): string {
    return blocks
        .map((block) =>
            block.type === "text" ? (block.text ?? "") : block.type === "image" ? "[image]" : "",
        )
        .filter((part) => part.length > 0)
        .join("\n");
}

// --- Streaming SDKMessage -> SessionEvent translator ---

interface PendingForeignCall {
    settled: boolean;
    title: string;
    input: unknown;
    paths?: readonly string[];
}

const BRIDGE_PREFIX = `mcp__${HARNESS_MCP_BRIDGE_NAME}__`;

/**
 * Translates main-thread Claude Agent SDK messages into ordered Happy `SessionEvent`s
 * compatible with `SessionAssistantMessageAccumulator`.
 */
export class ClaudeResponseStream {
    #open: "text" | "reasoning" | undefined;
    #outputCharacters = 0;
    #streamedTextSinceAssistant = false;
    #streamedThinkingSinceAssistant = false;
    readonly #pendingCalls = new Map<string, PendingForeignCall>();
    readonly #closedCalls: Set<string>;

    constructor(closedCalls: Set<string>) {
        this.#closedCalls = closedCalls;
    }

    get outputCharacters(): number {
        return this.#outputCharacters;
    }

    *translate(message: SDKMessage): Generator<SessionEvent> {
        if ("parent_tool_use_id" in message && message.parent_tool_use_id !== null) return;

        if (message.type === "stream_event") {
            const event = message.event;
            if (event.type !== "content_block_delta") return;
            if (event.delta.type === "text_delta" && event.delta.text.length > 0) {
                yield* this.#openBlock("text");
                this.#streamedTextSinceAssistant = true;
                this.#outputCharacters += event.delta.text.length;
                yield { type: "text_delta", delta: event.delta.text };
            } else if (event.delta.type === "thinking_delta" && event.delta.thinking.length > 0) {
                yield* this.#openBlock("reasoning");
                this.#streamedThinkingSinceAssistant = true;
                this.#outputCharacters += event.delta.thinking.length;
                yield { type: "reasoning_delta", delta: event.delta.thinking };
            }
            return;
        }

        if (message.type === "assistant") {
            // Synthetic API-error assistant messages precede an error result; never stream their
            // raw error text as model output or mark the turn as having reported output.
            if (message.error !== undefined) return;
            let sawText = false;
            let sawThinking = false;
            for (const block of message.message.content) {
                if (block.type === "text") {
                    sawText = true;
                    if (!this.#streamedTextSinceAssistant && block.text.length > 0) {
                        yield* this.#openBlock("text");
                        this.#outputCharacters += block.text.length;
                        yield { type: "text_delta", delta: block.text };
                    }
                    continue;
                }
                if (block.type === "thinking") {
                    sawThinking = true;
                    if (!this.#streamedThinkingSinceAssistant && block.thinking.length > 0) {
                        yield* this.#openBlock("reasoning");
                        this.#outputCharacters += block.thinking.length;
                        yield { type: "reasoning_delta", delta: block.thinking };
                    }
                    continue;
                }
                if (block.type === "tool_use" || block.type === "mcp_tool_use") {
                    const name =
                        "server_name" in block
                            ? `mcp__${block.server_name}__${block.name}`
                            : block.name;
                    if (name.startsWith(BRIDGE_PREFIX)) {
                        // Bridged Happy tools are emitted when `McpToolBridge` receives the call.
                        this.#closedCalls.add(block.id);
                        continue;
                    }
                    if (this.#closedCalls.has(block.id) || this.#pendingCalls.has(block.id)) {
                        continue;
                    }
                    yield* this.close();
                    const paths = claudeToolLocations(block.input);
                    this.#pendingCalls.set(block.id, {
                        settled: false,
                        title: claudeToolTitle(name, block.input),
                        input: block.input,
                        ...(paths.length > 0 ? { paths } : {}),
                    });
                    yield {
                        type: "toolcall_start",
                        callId: block.id,
                        name: claudeToolKind(name),
                        server: true,
                    };
                }
            }
            if (sawText) this.#streamedTextSinceAssistant = false;
            if (sawThinking) this.#streamedThinkingSinceAssistant = false;
            return;
        }

        if (message.type === "user" && Array.isArray(message.message.content)) {
            for (const block of message.message.content) {
                if (!Value.Check(claudeToolResultBlockSchema, block)) continue;
                if (!this.#pendingCalls.has(block.tool_use_id)) continue;
                yield* this.close();
                yield* this.#settle(
                    block.tool_use_id,
                    extractToolResultOutputBlocks(block.content),
                    block.is_error === true,
                );
            }
            return;
        }

        if (
            message.type === "system" &&
            message.subtype === "local_command_output" &&
            message.content.length > 0
        ) {
            yield* this.#openBlock("text");
            this.#outputCharacters += message.content.length;
            yield { type: "text_delta", delta: message.content };
        }
    }

    *close(): Generator<SessionEvent> {
        if (this.#open === "text") yield { type: "text_end" };
        if (this.#open === "reasoning") yield { type: "reasoning_end" };
        this.#open = undefined;
    }

    /** Ensure every started foreign tool call settles before `block_stop`. */
    *settleAll(): Generator<SessionEvent> {
        for (const [id, call] of this.#pendingCalls) {
            if (call.settled) continue;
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
        callId: string,
        content: readonly SessionOutputBlock[],
        isError: boolean,
    ): Generator<SessionEvent> {
        const call = this.#pendingCalls.get(callId);
        if (call === undefined || call.settled) return;
        call.settled = true;
        this.#closedCalls.add(callId);
        yield {
            type: "toolcall_end",
            callId,
            arguments: safeJsonStringify({
                title: call.title,
                description: call.title,
                ...(call.input === undefined || isEmptyPlainObject(call.input)
                    ? {}
                    : { input: call.input }),
                ...(call.paths === undefined ? {} : { paths: call.paths }),
            }),
        };
        yield { type: "toolcall_result_start", callId };
        yield {
            type: "toolcall_result_end",
            callId,
            content,
            ...(isError ? { isError: true } : {}),
        };
    }
}

/** Whether an SDK message represents a persisted chain entry whose UUID is valid for `resumeSessionAt`. */
export function extractChainMessageUuid(message: SDKMessage): string | undefined {
    if ("parent_tool_use_id" in message && message.parent_tool_use_id !== null) return undefined;
    if (message.type === "assistant") {
        return message.error === undefined ? message.uuid : undefined;
    }
    if (message.type === "user") {
        if ("isReplay" in message && message.isReplay === true) return undefined;
        return typeof message.uuid === "string" && message.uuid.length > 0
            ? message.uuid
            : undefined;
    }
    if (
        message.type === "system" &&
        (message.subtype === "compact_boundary" || message.subtype === "local_command_output")
    ) {
        return message.uuid;
    }
    return undefined;
}

// --- External session metadata & transcript conversion ---

/** Convert Claude SDK `SDKSessionInfo` into a closed `ExternalSessionSummary`. */
export function toExternalSessionSummary(
    info: SDKSessionInfo,
    messageCount?: number,
): ExternalSessionSummary {
    const title =
        nonEmptyString(info.customTitle) ??
        nonEmptyString(info.summary) ??
        nonEmptyString(info.firstPrompt) ??
        null;
    return {
        id: info.sessionId,
        cwd: info.cwd ?? null,
        title,
        updatedAt: Number.isFinite(info.lastModified) ? info.lastModified : null,
        createdAt:
            info.createdAt !== undefined && Number.isFinite(info.createdAt) ? info.createdAt : null,
        ...(messageCount === undefined ? {} : { messageCount }),
    };
}

/** Convert historical Claude SDK `SessionMessage[]` into canonical Happy `SessionMessage[]`. */
export function convertClaudeSessionMessages(
    entries: readonly SdkSessionMessage[],
): SessionMessage[] {
    const result: SessionMessage[] = [];
    let lastAssistantMessageId: string | undefined;

    for (const entry of entries) {
        if (entry.parent_tool_use_id !== null) continue;

        if (entry.type === "user") {
            lastAssistantMessageId = undefined;
            if (typeof entry.message === "string") {
                if (entry.message.length > 0) {
                    result.push({ role: "user", content: [{ type: "text", text: entry.message }] });
                }
                continue;
            }
            if (!Value.Check(claudeRawMessageSchema, entry.message)) continue;
            const { content } = entry.message;
            if (typeof content === "string") {
                if (content.length > 0) {
                    result.push({ role: "user", content: [{ type: "text", text: content }] });
                }
                continue;
            }
            let pendingUserBlocks: SessionInputBlock[] = [];
            const flushUserBlocks = (): void => {
                if (pendingUserBlocks.length === 0) return;
                result.push({ role: "user", content: pendingUserBlocks });
                pendingUserBlocks = [];
            };
            for (const block of content) {
                if (Value.Check(claudeToolResultBlockSchema, block)) {
                    flushUserBlocks();
                    result.push({
                        role: "tool",
                        callId: block.tool_use_id,
                        content: extractToolResultOutputBlocks(block.content),
                        ...(block.is_error === true ? { isError: true } : {}),
                    });
                } else if (Value.Check(claudeTextBlockSchema, block)) {
                    pendingUserBlocks.push({ type: "text", text: block.text });
                } else if (Value.Check(claudeImageBlockSchema, block)) {
                    pendingUserBlocks.push({
                        type: "image",
                        mimeType: block.source.media_type,
                        data: block.source.data,
                    });
                }
            }
            flushUserBlocks();
            continue;
        }

        if (entry.type === "assistant") {
            if (!Value.Check(claudeRawMessageSchema, entry.message)) continue;
            const { content, id: messageId } = entry.message;
            const blocks: SessionAssistantBlock[] = [];
            if (typeof content === "string") {
                if (content.length > 0) blocks.push({ type: "text", text: content });
            } else {
                for (const block of content) {
                    if (Value.Check(claudeTextBlockSchema, block)) {
                        blocks.push({ type: "text", text: block.text });
                    } else if (Value.Check(claudeThinkingBlockSchema, block)) {
                        blocks.push({
                            type: "reasoning",
                            text: block.thinking,
                            ...(block.signature === undefined
                                ? {}
                                : { reasoning: block.signature }),
                        });
                    } else if (Value.Check(claudeRedactedThinkingBlockSchema, block)) {
                        blocks.push({ type: "reasoning", reasoning: block.data });
                    } else if (Value.Check(claudeToolUseBlockSchema, block)) {
                        blocks.push({
                            type: "tool_call",
                            callId: block.id,
                            name: block.name,
                            arguments: safeJsonStringify(block.input ?? {}),
                        });
                    } else if (Value.Check(claudeMcpToolUseBlockSchema, block)) {
                        blocks.push({
                            type: "tool_call",
                            callId: block.id,
                            name:
                                block.server_name !== undefined && block.server_name.length > 0
                                    ? `mcp__${block.server_name}__${block.name}`
                                    : block.name,
                            arguments: safeJsonStringify(block.input ?? {}),
                        });
                    } else if (Value.Check(claudeServerToolUseBlockSchema, block)) {
                        blocks.push({
                            type: "tool_call",
                            callId: block.id,
                            name: block.name,
                            arguments: safeJsonStringify(block.input ?? {}),
                            server: true,
                        });
                    }
                }
            }
            if (blocks.length === 0) continue;

            const previous = result[result.length - 1];
            if (
                messageId !== undefined &&
                messageId.length > 0 &&
                lastAssistantMessageId === messageId &&
                previous?.role === "assistant"
            ) {
                result[result.length - 1] = {
                    role: "assistant",
                    content: [...previous.content, ...blocks],
                };
            } else {
                result.push({ role: "assistant", content: blocks });
                lastAssistantMessageId = messageId;
            }
            continue;
        }

        if (entry.type === "system") {
            lastAssistantMessageId = undefined;
            if (typeof entry.message === "string" && entry.message.length > 0) {
                result.push({ role: "system", content: [{ type: "text", text: entry.message }] });
            } else if (Value.Check(claudeRawMessageSchema, entry.message)) {
                const text =
                    typeof entry.message.content === "string"
                        ? entry.message.content
                        : entry.message.content
                              .filter((block) => Value.Check(claudeTextBlockSchema, block))
                              .map((block) => block.text)
                              .join("\n");
                if (text.length > 0) {
                    result.push({ role: "system", content: [{ type: "text", text }] });
                }
            }
        }
    }

    return result;
}

// --- Small private utilities ---

function extractToolResultOutputBlocks(content: unknown): SessionOutputBlock[] {
    if (typeof content === "string") {
        return [{ type: "text", text: content }];
    }
    if (!Array.isArray(content)) {
        return [{ type: "text", text: "" }];
    }
    const blocks: SessionOutputBlock[] = [];
    for (const part of content) {
        if (Value.Check(claudeTextBlockSchema, part)) {
            blocks.push({ type: "text", text: part.text });
        } else if (Value.Check(claudeImageBlockSchema, part)) {
            blocks.push({
                type: "image",
                mimeType: part.source.media_type,
                data: part.source.data,
            });
        }
    }
    return blocks.length > 0 ? blocks : [{ type: "text", text: "" }];
}

function claudeToolTitle(name: string, input: unknown): string {
    if (name.startsWith("mcp__")) return name;
    if (Value.Check(claudeToolInputDetailSchema, input)) {
        const detail =
            input.command ?? input.file_path ?? input.pattern ?? input.url ?? input.description;
        if (detail !== undefined && detail.length > 0) return `${name}: ${detail}`;
    }
    return name;
}

function claudeToolKind(name: string): string {
    if (name === "Bash" || name === "PowerShell") return "execute";
    if (name === "Read" || name === "NotebookRead") return "read";
    if (name === "Edit" || name === "Write" || name === "MultiEdit" || name === "NotebookEdit") {
        return "edit";
    }
    if (name === "Grep" || name === "Glob") return "search";
    if (name === "WebFetch" || name === "WebSearch") return "fetch";
    if (
        name === "Task" ||
        name === "Agent" ||
        name === "TodoWrite" ||
        name === "TaskCreate" ||
        name === "TaskUpdate"
    ) {
        return "think";
    }
    return "other";
}

function claudeToolLocations(input: unknown): string[] {
    return Value.Check(claudeToolInputLocationSchema, input) ? [input.file_path] : [];
}

function isEmptyPlainObject(value: unknown): boolean {
    return (
        typeof value === "object" &&
        value !== null &&
        !Array.isArray(value) &&
        Object.keys(value).length === 0
    );
}

function nonEmptyString(value: string | undefined): string | undefined {
    if (value === undefined) return undefined;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function safeJsonStringify(value: unknown): string {
    try {
        return JSON.stringify(value) ?? "{}";
    } catch {
        return "{}";
    }
}
