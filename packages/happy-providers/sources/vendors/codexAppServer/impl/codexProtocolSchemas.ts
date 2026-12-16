import { Type, type Static, type TSchema } from "@sinclair/typebox";

const nullable = <T extends TSchema>(schema: T) => Type.Optional(Type.Union([schema, Type.Null()]));

/** JSON-RPC 2.0 request/response identifier. */
export const jsonRpcIdSchema = Type.Union([Type.String(), Type.Number()]);
export type JsonRpcId = Static<typeof jsonRpcIdSchema>;

/** JSON-RPC 2.0 error payload returned by `codex app-server`. */
export const jsonRpcErrorSchema = Type.Object({
    code: Type.Optional(Type.Number()),
    message: Type.Optional(Type.String()),
    data: Type.Optional(Type.Unknown()),
});
export type JsonRpcErrorPayload = Static<typeof jsonRpcErrorSchema>;

/** Envelope for any NDJSON line emitted by `codex app-server`. */
export const jsonRpcMessageSchema = Type.Object({
    id: Type.Optional(jsonRpcIdSchema),
    method: Type.Optional(Type.String()),
    params: Type.Optional(Type.Unknown()),
    result: Type.Optional(Type.Unknown()),
    error: Type.Optional(jsonRpcErrorSchema),
});
export type JsonRpcMessage = Static<typeof jsonRpcMessageSchema>;

/** Structured `CodexErrorInfo` carried inside `TurnError.codexErrorInfo`. */
export const codexErrorInfoSchema = Type.Union([
    Type.String(),
    Type.Record(Type.String(), Type.Unknown()),
]);
export type CodexErrorInfo = Static<typeof codexErrorInfoSchema>;

/** Structured failure payload attached to a failed or interrupted Codex turn. */
export const codexTurnErrorSchema = Type.Object({
    message: Type.String(),
    codexErrorInfo: nullable(codexErrorInfoSchema),
    additionalDetails: nullable(Type.String()),
});
export type CodexTurnErrorPayload = Static<typeof codexTurnErrorSchema>;

/** One user input block sent to `turn/start` or `turn/steer` and persisted in `userMessage` items. */
export const codexUserInputSchema = Type.Union([
    Type.Object({
        type: Type.Literal("text"),
        text: Type.String(),
        text_elements: Type.Optional(Type.Array(Type.Unknown())),
    }),
    Type.Object({
        type: Type.Literal("image"),
        url: Type.Optional(Type.String()),
        fileId: Type.Optional(Type.String()),
        detail: nullable(Type.String()),
    }),
    Type.Object({
        type: Type.Literal("localImage"),
        path: Type.String(),
        detail: nullable(Type.String()),
    }),
    Type.Object({
        type: Type.Literal("audio"),
        url: Type.String(),
    }),
    Type.Object({
        type: Type.Literal("localAudio"),
        path: Type.String(),
    }),
    Type.Object({
        type: Type.Literal("skill"),
        name: Type.String(),
        path: Type.String(),
    }),
    Type.Object({
        type: Type.Literal("mention"),
        name: Type.String(),
        path: Type.String(),
    }),
]);
export type CodexUserInput = Static<typeof codexUserInputSchema>;

/** One `FileUpdateChange` entry inside a `fileChange` thread item. */
export const codexFileUpdateChangeSchema = Type.Object({
    path: Type.String(),
    diff: Type.Optional(Type.String()),
    kind: Type.Optional(Type.Unknown()),
});
export type CodexFileUpdateChange = Static<typeof codexFileUpdateChangeSchema>;

/** MCP tool call result embedded inside an `mcpToolCall` item. */
export const codexMcpToolCallResultSchema = Type.Object({
    content: Type.Array(Type.Unknown()),
    structuredContent: Type.Optional(Type.Unknown()),
});

/** MCP tool call error embedded inside an `mcpToolCall` item. */
export const codexMcpToolCallErrorSchema = Type.Object({
    message: Type.String(),
});

/** Known Codex v2 `ThreadItem` variants plus an open fallback for future item types. */
export const codexThreadItemSchema = Type.Object({
    type: Type.String(),
    id: Type.String(),
    text: Type.Optional(Type.String()),
    content: Type.Optional(Type.Unknown()),
    summary: Type.Optional(Type.Array(Type.String())),
    command: Type.Optional(Type.String()),
    cwd: Type.Optional(Type.String()),
    status: Type.Optional(Type.String()),
    aggregatedOutput: nullable(Type.String()),
    changes: Type.Optional(Type.Array(codexFileUpdateChangeSchema)),
    server: Type.Optional(Type.String()),
    tool: Type.Optional(Type.String()),
    arguments: Type.Optional(Type.Unknown()),
    prompt: nullable(Type.String()),
    query: Type.Optional(Type.String()),
    result: nullable(Type.Union([codexMcpToolCallResultSchema, Type.String()])),
    error: nullable(codexMcpToolCallErrorSchema),
    contentItems: nullable(Type.Array(Type.Unknown())),
    success: nullable(Type.Boolean()),
    output: Type.Optional(Type.Unknown()),
    name: Type.Optional(Type.String()),
    namespace: nullable(Type.String()),
    agentThreadId: Type.Optional(Type.String()),
    kind: Type.Optional(Type.String()),
    path: Type.Optional(Type.String()),
});
export type CodexThreadItem = Static<typeof codexThreadItemSchema>;

/** One Codex turn returned by `turn/start`, `turn/completed`, `thread/read`, or `thread/turns/list`. */
export const codexTurnSchema = Type.Object({
    id: Type.String(),
    status: Type.Optional(Type.String()),
    error: nullable(codexTurnErrorSchema),
    items: Type.Optional(Type.Array(codexThreadItemSchema)),
    itemsView: Type.Optional(
        Type.Union([Type.Literal("notLoaded"), Type.Literal("summary"), Type.Literal("full")]),
    ),
    startedAt: nullable(Type.Number()),
    completedAt: nullable(Type.Number()),
    durationMs: nullable(Type.Number()),
});
export type CodexTurn = Static<typeof codexTurnSchema>;

/** Thread metadata returned by `thread/start`, `thread/resume`, `thread/fork`, `thread/list`, `thread/read`, `thread/revert`. */
export const codexThreadSchema = Type.Object({
    id: Type.String(),
    cwd: Type.Optional(Type.String()),
    name: nullable(Type.String()),
    preview: Type.Optional(Type.String()),
    createdAt: nullable(Type.Number()),
    updatedAt: nullable(Type.Number()),
    parentThreadId: nullable(Type.String()),
    forkedFromId: nullable(Type.String()),
    model: nullable(Type.String()),
    reasoningEffort: nullable(Type.String()),
    turns: Type.Optional(Type.Array(codexTurnSchema)),
});
export type CodexThreadMetadata = Static<typeof codexThreadSchema>;

export const codexThreadStartResponseSchema = Type.Object({
    thread: codexThreadSchema,
    model: Type.Optional(Type.String()),
    reasoningEffort: nullable(Type.String()),
});
export type CodexThreadStartResponse = Static<typeof codexThreadStartResponseSchema>;

export const codexThreadResumeResponseSchema = Type.Object({
    thread: codexThreadSchema,
    model: Type.Optional(Type.String()),
    reasoningEffort: nullable(Type.String()),
});
export type CodexThreadResumeResponse = Static<typeof codexThreadResumeResponseSchema>;

export const codexThreadForkResponseSchema = Type.Object({
    thread: codexThreadSchema,
    model: Type.Optional(Type.String()),
    reasoningEffort: nullable(Type.String()),
});
export type CodexThreadForkResponse = Static<typeof codexThreadForkResponseSchema>;

export const codexThreadRevertResponseSchema = Type.Object({
    thread: codexThreadSchema,
    turnsBackwardsCursor: nullable(Type.String()),
    itemsBackwardsCursor: nullable(Type.String()),
});
export type CodexThreadRevertResponse = Static<typeof codexThreadRevertResponseSchema>;

export const codexThreadListResponseSchema = Type.Object({
    data: Type.Array(codexThreadSchema),
    nextCursor: nullable(Type.String()),
    backwardsCursor: nullable(Type.String()),
});
export type CodexThreadListResponse = Static<typeof codexThreadListResponseSchema>;

export const codexThreadReadResponseSchema = Type.Object({
    thread: codexThreadSchema,
});
export type CodexThreadReadResponse = Static<typeof codexThreadReadResponseSchema>;

export const codexThreadTurnsListResponseSchema = Type.Object({
    data: Type.Array(codexTurnSchema),
    nextCursor: nullable(Type.String()),
    backwardsCursor: nullable(Type.String()),
});
export type CodexThreadTurnsListResponse = Static<typeof codexThreadTurnsListResponseSchema>;

export const codexThreadItemEntrySchema = Type.Object({
    turnId: Type.String(),
    item: codexThreadItemSchema,
    startedAtMs: nullable(Type.Number()),
    completedAtMs: nullable(Type.Number()),
});
export type CodexThreadItemEntry = Static<typeof codexThreadItemEntrySchema>;

export const codexThreadItemsListResponseSchema = Type.Object({
    data: Type.Array(codexThreadItemEntrySchema),
    nextCursor: nullable(Type.String()),
    backwardsCursor: nullable(Type.String()),
});
export type CodexThreadItemsListResponse = Static<typeof codexThreadItemsListResponseSchema>;

export const codexTurnStartResponseSchema = Type.Object({
    turn: Type.Object({
        id: Type.String(),
    }),
});
export type CodexTurnStartResponse = Static<typeof codexTurnStartResponseSchema>;

export const codexTurnSteerResponseSchema = Type.Object({
    turnId: Type.String(),
});
export type CodexTurnSteerResponse = Static<typeof codexTurnSteerResponseSchema>;

/** `turn/started` notification payload. */
export const codexTurnStartedNotificationSchema = Type.Object({
    threadId: Type.String(),
    turn: Type.Object({
        id: Type.String(),
    }),
});
export type CodexTurnStartedNotification = Static<typeof codexTurnStartedNotificationSchema>;

/** `turn/completed` notification payload. */
export const codexTurnCompletedNotificationSchema = Type.Object({
    threadId: Type.String(),
    turn: codexTurnSchema,
});
export type CodexTurnCompletedNotification = Static<typeof codexTurnCompletedNotificationSchema>;

/** `thread/tokenUsage/updated` notification payload. */
export const codexTokenUsageBreakdownSchema = Type.Object({
    inputTokens: Type.Number(),
    cachedInputTokens: Type.Number(),
    cacheWriteInputTokens: Type.Optional(Type.Number()),
    outputTokens: Type.Number(),
    reasoningOutputTokens: Type.Optional(Type.Number()),
    totalTokens: Type.Number(),
});

export const codexThreadTokenUsageNotificationSchema = Type.Object({
    threadId: Type.String(),
    turnId: Type.Optional(Type.String()),
    tokenUsage: Type.Object({
        last: codexTokenUsageBreakdownSchema,
        total: codexTokenUsageBreakdownSchema,
        modelContextWindow: nullable(Type.Number()),
    }),
});
export type CodexThreadTokenUsageNotification = Static<
    typeof codexThreadTokenUsageNotificationSchema
>;

/** `turn/plan/updated` notification payload. */
export const codexTurnPlanStepSchema = Type.Object({
    step: Type.String(),
    status: Type.Union([
        Type.Literal("pending"),
        Type.Literal("inProgress"),
        Type.Literal("completed"),
    ]),
});

export const codexTurnPlanUpdatedNotificationSchema = Type.Object({
    threadId: Type.String(),
    turnId: Type.String(),
    explanation: nullable(Type.String()),
    plan: Type.Array(codexTurnPlanStepSchema),
});
export type CodexTurnPlanUpdatedNotification = Static<
    typeof codexTurnPlanUpdatedNotificationSchema
>;

/** `turn/diff/updated` notification payload. */
export const codexTurnDiffUpdatedNotificationSchema = Type.Object({
    threadId: Type.String(),
    turnId: Type.String(),
    diff: Type.String(),
});
export type CodexTurnDiffUpdatedNotification = Static<
    typeof codexTurnDiffUpdatedNotificationSchema
>;

/** `item/agentMessage/delta`, `item/reasoning/summaryTextDelta`, `item/reasoning/textDelta`. */
export const codexDeltaNotificationSchema = Type.Object({
    threadId: Type.String(),
    turnId: Type.Optional(Type.String()),
    itemId: Type.Optional(Type.String()),
    delta: Type.String(),
});
export type CodexDeltaNotification = Static<typeof codexDeltaNotificationSchema>;

/** `item/started` and `item/completed` notification payloads. */
export const codexItemNotificationSchema = Type.Object({
    threadId: Type.String(),
    turnId: Type.Optional(Type.String()),
    item: codexThreadItemSchema,
});
export type CodexItemNotification = Static<typeof codexItemNotificationSchema>;

/** `thread/compacted` notification payload (legacy companion to `contextCompaction` items). */
export const codexContextCompactedNotificationSchema = Type.Object({
    threadId: Type.String(),
    turnId: Type.String(),
});
export type CodexContextCompactedNotification = Static<
    typeof codexContextCompactedNotificationSchema
>;

/** `thread/started` notification payload (used to track subagent `parentThreadId`). */
export const codexThreadStartedNotificationSchema = Type.Object({
    thread: Type.Object({
        id: Type.String(),
        parentThreadId: nullable(Type.String()),
    }),
});

/** `skills/list` response payload. */
export const codexSkillInterfaceSchema = Type.Object({
    displayName: nullable(Type.String()),
    shortDescription: nullable(Type.String()),
    defaultPrompt: nullable(Type.String()),
});

export const codexSkillMetadataSchema = Type.Object({
    name: Type.String(),
    description: Type.String(),
    shortDescription: nullable(Type.String()),
    interface: nullable(codexSkillInterfaceSchema),
    path: Type.Optional(Type.String()),
    scope: Type.Optional(Type.String()),
    enabled: Type.Boolean(),
});
export type CodexSkillMetadata = Static<typeof codexSkillMetadataSchema>;

export const codexSkillsListEntrySchema = Type.Object({
    cwd: Type.String(),
    skills: Type.Array(codexSkillMetadataSchema),
    errors: Type.Optional(Type.Array(Type.Unknown())),
});

export const codexSkillsListResponseSchema = Type.Object({
    data: Type.Array(codexSkillsListEntrySchema),
});
export type CodexSkillsListResponse = Static<typeof codexSkillsListResponseSchema>;

/** `item/commandExecution/requestApproval` server request params. */
export const codexCommandApprovalParamsSchema = Type.Object({
    threadId: Type.String(),
    turnId: Type.Optional(Type.String()),
    itemId: Type.Optional(Type.String()),
    command: nullable(Type.String()),
    reason: nullable(Type.String()),
    cwd: nullable(Type.String()),
    networkApprovalContext: nullable(Type.Unknown()),
    availableDecisions: nullable(Type.Array(Type.Unknown())),
});
export type CodexCommandApprovalParams = Static<typeof codexCommandApprovalParamsSchema>;

/** `item/fileChange/requestApproval` server request params. */
export const codexFileChangeApprovalParamsSchema = Type.Object({
    threadId: Type.String(),
    turnId: Type.Optional(Type.String()),
    itemId: Type.Optional(Type.String()),
    reason: nullable(Type.String()),
    grantRoot: nullable(Type.String()),
});
export type CodexFileChangeApprovalParams = Static<typeof codexFileChangeApprovalParamsSchema>;

/** `item/permissions/requestApproval` server request params. */
export const codexPermissionsApprovalParamsSchema = Type.Object({
    threadId: Type.String(),
    turnId: Type.Optional(Type.String()),
    itemId: Type.Optional(Type.String()),
    permissions: Type.Record(Type.String(), Type.Unknown()),
    reason: nullable(Type.String()),
    cwd: nullable(Type.String()),
});
export type CodexPermissionsApprovalParams = Static<typeof codexPermissionsApprovalParamsSchema>;

/** `mcpServer/elicitation/request` server request params. */
export const codexMcpElicitationParamsSchema = Type.Object({
    threadId: Type.String(),
    turnId: nullable(Type.String()),
    serverName: Type.String(),
    mode: Type.Optional(Type.String()),
    message: Type.Optional(Type.String()),
    _meta: nullable(
        Type.Object({
            codex_approval_kind: Type.Optional(Type.Unknown()),
            tool_params: Type.Optional(Type.Unknown()),
        }),
    ),
});
export type CodexMcpElicitationParams = Static<typeof codexMcpElicitationParamsSchema>;

/** `item/tool/requestUserInput` server request params. */
export const codexUserInputOptionSchema = Type.Object({
    label: Type.String(),
    description: Type.Optional(Type.String()),
});

export const codexUserInputQuestionSchema = Type.Object({
    id: Type.String(),
    header: Type.String(),
    question: Type.String(),
    isOther: Type.Optional(Type.Boolean()),
    isSecret: Type.Optional(Type.Boolean()),
    options: nullable(Type.Array(codexUserInputOptionSchema)),
});

export const codexToolRequestUserInputParamsSchema = Type.Object({
    threadId: Type.String(),
    turnId: Type.String(),
    itemId: Type.String(),
    isBlocking: Type.Optional(Type.Boolean()),
    questions: Type.Array(codexUserInputQuestionSchema),
});
export type CodexToolRequestUserInputParams = Static<typeof codexToolRequestUserInputParamsSchema>;

/** Structured notification params containing only `threadId`. */
export const codexThreadIdParamsSchema = Type.Object({
    threadId: Type.String(),
});

/** Structured `account/rateLimits/updated` notification payload. */
export const codexRateLimitsUpdatedSchema = Type.Object({
    rateLimits: Type.Unknown(),
});
