/**
 * Native harness capabilities, turn checkpoints, rewind, redo, fork, live plan/diff updates,
 * and external harness session discovery/import.
 *
 * Request schemas are closed (`additionalProperties: false`) so malformed fields are rejected
 * cleanly. Response and event schemas stay open to additive fields from newer daemons.
 */

import { type Static, Type } from "@sinclair/typebox";

import { agentProfileCatalogSchema, agentSchema } from "./agents.js";
import { cuid2Schema, eventCursorSchema, mutationIdSchema, Nullable } from "./common.js";
import { slashCommandCatalogSchema } from "./slashCommands.js";

/** Maximum number of turn checkpoints materialized for one agent. */
export const MAX_HARNESS_CHECKPOINTS_PER_AGENT = 2_000;

/** Maximum character length for Happy/harness identifiers. */
export const MAX_HARNESS_ID_LENGTH = 256;

/** Maximum character length for opaque harness-native session or message identifiers. */
export const MAX_HARNESS_NATIVE_ID_LENGTH = 512;

/** Maximum character length for filesystem paths in harness payloads. */
export const MAX_HARNESS_PATH_LENGTH = 4_096;

/** Maximum character length for human-readable fork or import titles. */
export const MAX_HARNESS_TITLE_LENGTH = 512;

/** Maximum character length for titles reported on external session summaries. */
export const MAX_EXTERNAL_SESSION_TITLE_LENGTH = 4_096;

/** Maximum character length for error descriptions returned from rewind or redo operations. */
export const MAX_HARNESS_ERROR_LENGTH = 8_192;

/** Maximum number of changed file paths carried in one bounded diff summary. */
export const MAX_HARNESS_DIFF_FILES = 10_000;

/** Upper bound for non-negative turn indexes, counts, and message totals. */
export const MAX_HARNESS_COUNT = 100_000_000;

/** Maximum number of entries in one harness execution plan snapshot. */
export const MAX_HARNESS_PLAN_ENTRIES = 1_000;

/** Maximum character length for execution plan item text or explanation. */
export const MAX_HARNESS_PLAN_TEXT_LENGTH = 16_384;

/** Maximum character length for one unified turn diff payload. */
export const MAX_HARNESS_DIFF_LENGTH = 2_000_000;

/** Maximum page size for external harness session discovery. */
export const MAX_EXTERNAL_SESSION_LIST_LIMIT = 1_000;

/** Maximum character length for opaque external session pagination cursors. */
export const MAX_EXTERNAL_SESSION_CURSOR_LENGTH = 1_024;

/** Regular expression matching a full 40-character hexadecimal Git tree SHA-1. */
export const HARNESS_GIT_TREE_SHA_PATTERN = "^[0-9a-fA-F]{40}$";

const harnessIdSchema = Type.String({
    minLength: 1,
    maxLength: MAX_HARNESS_ID_LENGTH,
});

const harnessNativeIdSchema = Type.String({
    minLength: 1,
    maxLength: MAX_HARNESS_NATIVE_ID_LENGTH,
});

/** URL path segment schema for `:harnessId`: no control chars, path separators, `.` or `..`. */
export const harnessRouteIdSchema = Type.String({
    minLength: 1,
    maxLength: MAX_HARNESS_ID_LENGTH,
    pattern: "^(?!\\.$)(?!.*\\.\\.)[^\\u0000-\\u001F\\u007F-\\u009F/\\\\]+$",
});

/** URL path segment schema for `:sessionId`: no control chars, path separators, `.` or `..`. */
export const externalSessionIdParamSchema = Type.String({
    minLength: 1,
    maxLength: MAX_HARNESS_NATIVE_ID_LENGTH,
    pattern: "^(?!\\.$)(?!.*\\.\\.)[^\\u0000-\\u001F\\u007F-\\u009F/\\\\]+$",
});

const harnessRequestMutationIdSchema = Type.String({
    minLength: 1,
    maxLength: 512,
});

const harnessCountSchema = Type.Integer({
    minimum: 0,
    maximum: MAX_HARNESS_COUNT,
});

const harnessActiveTurnIndexSchema = Type.Integer({
    minimum: -1,
    maximum: MAX_HARNESS_COUNT,
});

const harnessGitTreeShaSchema = Type.String({
    minLength: 40,
    maxLength: 40,
    pattern: HARNESS_GIT_TREE_SHA_PATTERN,
});

const externalSessionPathSchema = Type.String({
    minLength: 1,
    maxLength: MAX_HARNESS_PATH_LENGTH,
    pattern: "^[^\\u0000]+$",
});

/** How a harness session handles mid-turn steering input. */
export const harnessSteeringModeSchema = Type.Union([
    Type.Literal("live"),
    Type.Literal("interrupt"),
]);
export type HarnessSteeringMode = Static<typeof harnessSteeringModeSchema>;

/** How a harness compacts conversation history. */
export const harnessCompactionCapabilitySchema = Type.Union([
    Type.Literal("native"),
    Type.Literal("handoff"),
    Type.Literal("none"),
]);
export type HarnessCompactionCapability = Static<typeof harnessCompactionCapabilitySchema>;

/** What file mutations a rewind operation can roll back. */
export const harnessFileRewindCoverageSchema = Type.Union([
    Type.Literal("harness_tracked_tools"),
    Type.Literal("workspace_snapshot"),
    Type.Literal("none"),
]);
export type HarnessFileRewindCoverage = Static<typeof harnessFileRewindCoverageSchema>;

/** Which layers a rewind operation targets. */
export const harnessRewindScopeSchema = Type.Union([
    Type.Literal("conversation"),
    Type.Literal("files"),
    Type.Literal("both"),
]);
export type HarnessRewindScope = Static<typeof harnessRewindScopeSchema>;

/** Closed rewind capability descriptor for one agent. */
export const harnessRewindCapabilitiesSchema = Type.Object({
    conversation: Type.Boolean(),
    files: Type.Boolean(),
    fileCoverage: harnessFileRewindCoverageSchema,
    dryRun: Type.Boolean(),
});
export type HarnessRewindCapabilities = Static<typeof harnessRewindCapabilitiesSchema>;

/** Derived capability summary for one agent, free of vendor/harness branching. */
export const harnessAgentCapabilitiesSchema = Type.Object({
    steering: harnessSteeringModeSchema,
    compaction: harnessCompactionCapabilitySchema,
    rewind: harnessRewindCapabilitiesSchema,
    fork: Type.Boolean(),
    redo: Type.Boolean(),
    nativeCommands: Type.Boolean(),
    externalSessions: Type.Boolean(),
});
export type HarnessAgentCapabilities = Static<typeof harnessAgentCapabilitiesSchema>;

/** Per-turn checkpoint summary returned by checkpoint reads, rewind/redo, and SSE updates. */
export const harnessCheckpointSummarySchema = Type.Object({
    id: harnessIdSchema,
    turnIndex: harnessCountSchema,
    canRewindConversation: Type.Boolean(),
    canRewindFiles: Type.Boolean(),
    fileCoverage: harnessFileRewindCoverageSchema,
    canFork: Type.Boolean(),
});
export type HarnessCheckpointSummary = Static<typeof harnessCheckpointSummarySchema>;

/** Completion state of one harness-reported plan step. */
export const harnessPlanEntryStatusSchema = Type.Union([
    Type.Literal("pending"),
    Type.Literal("in_progress"),
    Type.Literal("completed"),
]);
export type HarnessPlanEntryStatus = Static<typeof harnessPlanEntryStatusSchema>;

/** Optional priority hint on one harness-reported plan step. */
export const harnessPlanEntryPrioritySchema = Type.Union([
    Type.Literal("low"),
    Type.Literal("medium"),
    Type.Literal("high"),
]);
export type HarnessPlanEntryPriority = Static<typeof harnessPlanEntryPrioritySchema>;

/** One step inside a harness-reported execution plan. */
export const harnessPlanEntrySchema = Type.Object({
    id: Type.Optional(harnessNativeIdSchema),
    content: Type.String({ maxLength: MAX_HARNESS_PLAN_TEXT_LENGTH }),
    status: harnessPlanEntryStatusSchema,
    priority: Type.Optional(harnessPlanEntryPrioritySchema),
});
export type HarnessPlanEntry = Static<typeof harnessPlanEntrySchema>;

/** Live execution plan snapshot reported by a foreign harness. */
export const harnessPlanUpdateSchema = Type.Object({
    planId: Type.Optional(harnessNativeIdSchema),
    turnId: Type.Optional(harnessNativeIdSchema),
    explanation: Type.Optional(Type.String({ maxLength: MAX_HARNESS_PLAN_TEXT_LENGTH })),
    removed: Type.Optional(Type.Boolean()),
    entries: Type.Array(harnessPlanEntrySchema, { maxItems: MAX_HARNESS_PLAN_ENTRIES }),
});
export type HarnessPlanUpdate = Static<typeof harnessPlanUpdateSchema>;

/** Live unified diff snapshot emitted by a foreign harness for an in-flight or completed turn. */
export const harnessTurnDiffUpdateSchema = Type.Object({
    turnId: Type.Optional(harnessNativeIdSchema),
    diff: Type.String({ maxLength: MAX_HARNESS_DIFF_LENGTH }),
});
export type HarnessTurnDiffUpdate = Static<typeof harnessTurnDiffUpdateSchema>;

/** `GET /v0/agents/:agentId/capabilities` response. */
export const agentCapabilitiesResponseSchema = Type.Object({
    capabilities: harnessAgentCapabilitiesSchema,
    plan: Nullable(harnessPlanUpdateSchema),
    diff: Nullable(harnessTurnDiffUpdateSchema),
});
export type AgentCapabilitiesResponse = Static<typeof agentCapabilitiesResponseSchema>;

/** `GET /v0/agents/:agentId/checkpoints` response. */
export const agentCheckpointsResponseSchema = Type.Object({
    checkpoints: Type.Array(harnessCheckpointSummarySchema, {
        maxItems: MAX_HARNESS_CHECKPOINTS_PER_AGENT,
    }),
    activeTurnIndex: harnessActiveTurnIndexSchema,
    activeCheckpointId: Nullable(harnessIdSchema),
    canRedo: Type.Boolean(),
});
export type AgentCheckpointsResponse = Static<typeof agentCheckpointsResponseSchema>;

/** `POST /v0/agents/:agentId/rewind` request; requires `checkpointId` or `targetTurnIndex`. */
export const rewindAgentRequestSchema = Type.Union([
    Type.Object(
        {
            mutationId: Type.Optional(harnessRequestMutationIdSchema),
            checkpointId: harnessIdSchema,
            targetTurnIndex: Type.Optional(harnessActiveTurnIndexSchema),
            scope: harnessRewindScopeSchema,
            dryRun: Type.Optional(Type.Boolean()),
        },
        { additionalProperties: false },
    ),
    Type.Object(
        {
            mutationId: Type.Optional(harnessRequestMutationIdSchema),
            checkpointId: Type.Optional(harnessIdSchema),
            targetTurnIndex: harnessActiveTurnIndexSchema,
            scope: harnessRewindScopeSchema,
            dryRun: Type.Optional(Type.Boolean()),
        },
        { additionalProperties: false },
    ),
]);
export type RewindAgentRequest = Static<typeof rewindAgentRequestSchema>;

/** Result of executing or dry-run previewing a rewind operation. */
export const harnessRewindResultSchema = Type.Object({
    ok: Type.Boolean(),
    canRewind: Type.Boolean(),
    dryRun: Type.Boolean(),
    error: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_HARNESS_ERROR_LENGTH })),
    targetCheckpointId: Type.Optional(harnessIdSchema),
    activeTurnIndex: Type.Optional(harnessActiveTurnIndexSchema),
    filesChanged: Type.Optional(
        Type.Array(Type.String({ minLength: 1, maxLength: MAX_HARNESS_PATH_LENGTH }), {
            maxItems: MAX_HARNESS_DIFF_FILES,
        }),
    ),
    insertions: Type.Optional(harnessCountSchema),
    deletions: Type.Optional(harnessCountSchema),
    skippedLinks: Type.Optional(harnessCountSchema),
    fileCoverage: harnessFileRewindCoverageSchema,
    conversationRewound: Type.Boolean(),
    filesRewound: Type.Boolean(),
    canRedo: Type.Boolean(),
    preRewindSnapshotTreeSha: Type.Optional(harnessGitTreeShaSchema),
    requiresReplay: Type.Optional(Type.Boolean()),
});
export type HarnessRewindResult = Static<typeof harnessRewindResultSchema>;

/** `POST /v0/agents/:agentId/rewind` response. */
export const rewindAgentResponseSchema = Type.Object({
    result: harnessRewindResultSchema,
    checkpoints: Type.Array(harnessCheckpointSummarySchema, {
        maxItems: MAX_HARNESS_CHECKPOINTS_PER_AGENT,
    }),
    activeTurnIndex: harnessActiveTurnIndexSchema,
    activeCheckpointId: Nullable(harnessIdSchema),
    canRedo: Type.Boolean(),
    capabilities: harnessAgentCapabilitiesSchema,
    cursor: eventCursorSchema,
});
export type RewindAgentResponse = Static<typeof rewindAgentResponseSchema>;

/** `POST /v0/agents/:agentId/redo` request. */
export const redoAgentRequestSchema = Type.Object(
    {
        mutationId: Type.Optional(harnessRequestMutationIdSchema),
    },
    { additionalProperties: false },
);
export type RedoAgentRequest = Static<typeof redoAgentRequestSchema>;

/** Result of undoing the latest soft rewind. */
export const harnessRedoResultSchema = Type.Object({
    ok: Type.Boolean(),
    error: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_HARNESS_ERROR_LENGTH })),
    restoredCheckpointId: Type.Optional(harnessIdSchema),
    activeTurnIndex: Type.Optional(harnessActiveTurnIndexSchema),
    filesChanged: Type.Optional(
        Type.Array(Type.String({ minLength: 1, maxLength: MAX_HARNESS_PATH_LENGTH }), {
            maxItems: MAX_HARNESS_DIFF_FILES,
        }),
    ),
    insertions: Type.Optional(harnessCountSchema),
    deletions: Type.Optional(harnessCountSchema),
    skippedLinks: Type.Optional(harnessCountSchema),
    conversationRestored: Type.Boolean(),
    filesRestored: Type.Boolean(),
});
export type HarnessRedoResult = Static<typeof harnessRedoResultSchema>;

/** `POST /v0/agents/:agentId/redo` response. */
export const redoAgentResponseSchema = Type.Object({
    result: harnessRedoResultSchema,
    checkpoints: Type.Array(harnessCheckpointSummarySchema, {
        maxItems: MAX_HARNESS_CHECKPOINTS_PER_AGENT,
    }),
    activeTurnIndex: harnessActiveTurnIndexSchema,
    activeCheckpointId: Nullable(harnessIdSchema),
    canRedo: Type.Boolean(),
    capabilities: harnessAgentCapabilitiesSchema,
    cursor: eventCursorSchema,
});
export type RedoAgentResponse = Static<typeof redoAgentResponseSchema>;

/** `POST /v0/agents/:agentId/fork` request. */
export const forkAgentRequestSchema = Type.Object(
    {
        mutationId: Type.Optional(harnessRequestMutationIdSchema),
        upToCheckpointId: Type.Optional(harnessIdSchema),
        upToTurnIndex: Type.Optional(harnessCountSchema),
        title: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_HARNESS_TITLE_LENGTH })),
    },
    { additionalProperties: false },
);
export type ForkAgentRequest = Static<typeof forkAgentRequestSchema>;

/** `POST /v0/agents/:agentId/fork` response (`201`). */
export const forkAgentResponseSchema = Type.Object({
    agent: agentSchema,
    profiles: agentProfileCatalogSchema,
    slashCommands: slashCommandCatalogSchema,
    nativeSessionId: Nullable(harnessNativeIdSchema),
    inheritsFileHistory: Type.Boolean(),
    upToCheckpointId: Nullable(harnessIdSchema),
    cursor: eventCursorSchema,
});
export type ForkAgentResponse = Static<typeof forkAgentResponseSchema>;

/** Summary metadata for one enabled foreign harness configured on the daemon. */
export const harnessSummarySchema = Type.Object({
    id: harnessIdSchema,
    name: Type.String({ minLength: 1, maxLength: MAX_HARNESS_TITLE_LENGTH }),
    type: harnessIdSchema,
    providerId: harnessIdSchema,
    externalSessions: Type.Boolean(),
});
export type HarnessSummary = Static<typeof harnessSummarySchema>;

/** `GET /v0/harnesses` response. */
export const harnessListResponseSchema = Type.Object({
    harnesses: Type.Array(harnessSummarySchema),
});
export type HarnessListResponse = Static<typeof harnessListResponseSchema>;

/** Summary metadata for one external session discovered from a foreign harness. */
export const externalSessionSummarySchema = Type.Object({
    id: harnessNativeIdSchema,
    cwd: Nullable(Type.String({ maxLength: MAX_HARNESS_PATH_LENGTH })),
    title: Nullable(Type.String({ maxLength: MAX_EXTERNAL_SESSION_TITLE_LENGTH })),
    updatedAt: Nullable(Type.Number()),
    createdAt: Nullable(Type.Number()),
    messageCount: Type.Optional(harnessCountSchema),
});
export type ExternalSessionSummary = Static<typeof externalSessionSummarySchema>;

/** `GET /v0/harnesses/:harnessId/external-sessions` query parameters. */
export const listExternalHarnessSessionsQuerySchema = Type.Object(
    {
        cwd: Type.Optional(externalSessionPathSchema),
        cursor: Type.Optional(
            Type.String({ minLength: 1, maxLength: MAX_EXTERNAL_SESSION_CURSOR_LENGTH }),
        ),
        limit: Type.Optional(
            Type.Integer({ minimum: 1, maximum: MAX_EXTERNAL_SESSION_LIST_LIMIT }),
        ),
        providerId: Type.Optional(harnessIdSchema),
    },
    { additionalProperties: false },
);
export type ListExternalHarnessSessionsQuery = Static<
    typeof listExternalHarnessSessionsQuerySchema
>;

/** `GET /v0/harnesses/:harnessId/external-sessions` response. */
export const listExternalHarnessSessionsResponseSchema = Type.Object({
    sessions: Type.Array(externalSessionSummarySchema),
    nextCursor: Nullable(
        Type.String({ minLength: 1, maxLength: MAX_EXTERNAL_SESSION_CURSOR_LENGTH }),
    ),
});
export type ListExternalHarnessSessionsResponse = Static<
    typeof listExternalHarnessSessionsResponseSchema
>;

/** `POST /v0/harnesses/:harnessId/external-sessions/:sessionId/import` request. */
export const importExternalHarnessSessionRequestSchema = Type.Object(
    {
        mutationId: Type.Optional(harnessRequestMutationIdSchema),
        cwd: Type.Optional(externalSessionPathSchema),
        workspaceId: Type.Optional(cuid2Schema),
        providerId: Type.Optional(harnessIdSchema),
        model: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
        title: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_HARNESS_TITLE_LENGTH })),
    },
    { additionalProperties: false },
);
export type ImportExternalHarnessSessionRequest = Static<
    typeof importExternalHarnessSessionRequestSchema
>;

/** `POST /v0/harnesses/:harnessId/external-sessions/:sessionId/import` response (`201`). */
export const importExternalHarnessSessionResponseSchema = Type.Object({
    agent: agentSchema,
    profiles: agentProfileCatalogSchema,
    slashCommands: slashCommandCatalogSchema,
    summary: externalSessionSummarySchema,
    messageCount: harnessCountSchema,
    cursor: eventCursorSchema,
});
export type ImportExternalHarnessSessionResponse = Static<
    typeof importExternalHarnessSessionResponseSchema
>;

/** `agent.checkpoints.updated`: complete current checkpoint lineage and derived capabilities. */
export const agentCheckpointsUpdatedPayloadSchema = Type.Object({
    agentId: cuid2Schema,
    checkpoints: Type.Array(harnessCheckpointSummarySchema, {
        maxItems: MAX_HARNESS_CHECKPOINTS_PER_AGENT,
    }),
    activeTurnIndex: harnessActiveTurnIndexSchema,
    activeCheckpointId: Nullable(harnessIdSchema),
    canRedo: Type.Boolean(),
    capabilities: harnessAgentCapabilitiesSchema,
    mutationId: Type.Optional(mutationIdSchema),
});
export type AgentCheckpointsUpdatedPayload = Static<typeof agentCheckpointsUpdatedPayloadSchema>;

/** `agent.plan.updated`: live harness execution plan replacement (or removal when `plan.removed`). */
export const agentPlanUpdatedPayloadSchema = Type.Object({
    agentId: cuid2Schema,
    plan: harnessPlanUpdateSchema,
});
export type AgentPlanUpdatedPayload = Static<typeof agentPlanUpdatedPayloadSchema>;

/** `agent.diff.updated`: live harness unified turn diff replacement. */
export const agentDiffUpdatedPayloadSchema = Type.Object({
    agentId: cuid2Schema,
    diff: harnessTurnDiffUpdateSchema,
});
export type AgentDiffUpdatedPayload = Static<typeof agentDiffUpdatedPayloadSchema>;
