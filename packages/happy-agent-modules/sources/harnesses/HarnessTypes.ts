import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

/** Maximum number of turn checkpoints retained or materialized for one agent. */
export const MAX_CHECKPOINTS_PER_AGENT = 2_000;

/** Maximum number of distinct snapshot tree SHAs returned in one workspace GC query. */
export const MAX_REFERENCED_TREE_SHAS = 50_000;

/** Maximum character length for Happy/module identifiers (agent, checkpoint, workspace, run, message). */
export const MAX_HARNESS_ID_LENGTH = 256;

/** Maximum character length for opaque harness-native session or message identifiers. */
export const MAX_HARNESS_NATIVE_ID_LENGTH = 512;

/** Maximum character length for relative workspace file paths reported in diff summaries. */
export const MAX_HARNESS_PATH_LENGTH = 4_096;

/** Maximum character length for human-readable fork titles. */
export const MAX_HARNESS_TITLE_LENGTH = 512;

/** Maximum character length for error descriptions returned from rewind or redo operations. */
export const MAX_HARNESS_ERROR_LENGTH = 8_192;

/** Maximum number of changed file paths carried in one bounded diff summary. */
export const MAX_HARNESS_DIFF_FILES = 10_000;

/** Upper bound for non-negative turn indexes, line counts, and skipped link counts. */
export const MAX_HARNESS_COUNT = 100_000_000;

/** Regular expression matching a full 40-character hexadecimal Git object/tree SHA-1. */
export const GIT_TREE_SHA_PATTERN = "^[0-9a-fA-F]{40}$";

/**
 * Pattern for workspace identifiers allowed to back isolated bare-repository snapshot paths:
 * non-empty, no whitespace or control characters, no path separators, no Windows-forbidden
 * characters, never `.`, never containing `..`, and never ending on `.`.
 */
const SAFE_WORKSPACE_SNAPSHOT_ID_PATTERN =
    '^(?!\\.$)(?!.*\\.\\.)[^\\u0000-\\u0020\\u007F-\\u009F/\\\\:*?"<>|]+(?<!\\.)$';

export const harnessIdSchema = Type.String({
    minLength: 1,
    maxLength: MAX_HARNESS_ID_LENGTH,
});
export type HarnessId = Static<typeof harnessIdSchema>;

export const harnessNativeIdSchema = Type.String({
    minLength: 1,
    maxLength: MAX_HARNESS_NATIVE_ID_LENGTH,
});
export type HarnessNativeId = Static<typeof harnessNativeIdSchema>;

export const workspaceSnapshotIdSchema = Type.String({
    minLength: 1,
    maxLength: MAX_HARNESS_ID_LENGTH,
    pattern: SAFE_WORKSPACE_SNAPSHOT_ID_PATTERN,
});
export type WorkspaceSnapshotId = Static<typeof workspaceSnapshotIdSchema>;

export const harnessTimestampSchema = Type.Integer({
    minimum: 0,
    maximum: Number.MAX_SAFE_INTEGER,
});

export const harnessCountSchema = Type.Integer({
    minimum: 0,
    maximum: MAX_HARNESS_COUNT,
});

export const harnessActiveTurnIndexSchema = Type.Integer({
    minimum: -1,
    maximum: MAX_HARNESS_COUNT,
});

export const harnessHistoryPositionSchema = Type.Integer({
    minimum: 0,
    maximum: Number.MAX_SAFE_INTEGER,
});

const initialContextTextBlockSchema = Type.Object(
    {
        type: Type.Literal("text"),
        text: Type.String(),
    },
    { additionalProperties: false },
);

const initialContextImageBlockSchema = Type.Object(
    {
        type: Type.Literal("image"),
        data: Type.String(),
        mimeType: Type.String(),
    },
    { additionalProperties: false },
);

const initialContextReasoningBlockSchema = Type.Object(
    {
        type: Type.Literal("reasoning"),
        text: Type.Optional(Type.String()),
        reasoning: Type.Optional(Type.String()),
    },
    { additionalProperties: false },
);

const initialContextOutputBlockSchema = Type.Union([
    initialContextTextBlockSchema,
    initialContextImageBlockSchema,
]);

const initialContextAgentBlockSchema = Type.Union([
    initialContextTextBlockSchema,
    initialContextImageBlockSchema,
    initialContextReasoningBlockSchema,
]);

const initialContextToolCallBlockSchema = Type.Object(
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

const initialContextToolResultBlockSchema = Type.Object(
    {
        type: Type.Literal("tool_result"),
        callId: Type.String({ minLength: 1 }),
        content: Type.Array(initialContextOutputBlockSchema),
        isError: Type.Optional(Type.Boolean()),
        incomplete: Type.Optional(Type.Boolean()),
        vendor: Type.Optional(Type.Unknown()),
    },
    { additionalProperties: false },
);

const initialContextAssistantBlockSchema = Type.Union([
    initialContextTextBlockSchema,
    initialContextReasoningBlockSchema,
    initialContextToolCallBlockSchema,
    initialContextToolResultBlockSchema,
]);

const initialContextMessageSchema = Type.Union([
    Type.Object(
        {
            role: Type.Literal("system"),
            content: Type.Array(initialContextOutputBlockSchema),
        },
        { additionalProperties: false },
    ),
    Type.Object(
        {
            role: Type.Literal("user"),
            content: Type.Array(initialContextOutputBlockSchema),
        },
        { additionalProperties: false },
    ),
    Type.Object(
        {
            role: Type.Literal("agent"),
            author: Type.Object(
                {
                    id: Type.String({ minLength: 1 }),
                    description: Type.String(),
                },
                { additionalProperties: false },
            ),
            content: Type.Array(initialContextAgentBlockSchema),
        },
        { additionalProperties: false },
    ),
    Type.Object(
        {
            role: Type.Literal("assistant"),
            content: Type.Array(initialContextAssistantBlockSchema),
        },
        { additionalProperties: false },
    ),
    Type.Object(
        {
            role: Type.Literal("tool"),
            callId: Type.String({ minLength: 1 }),
            content: Type.Array(initialContextOutputBlockSchema),
            isError: Type.Optional(Type.Boolean()),
            vendor: Type.Optional(Type.Unknown()),
        },
        { additionalProperties: false },
    ),
    Type.Object(
        {
            role: Type.Literal("compaction"),
            content: Type.Union([Type.String(), Type.Null()]),
            encryptedContent: Type.Union([Type.String(), Type.Null()]),
            vendor: Type.Optional(Type.Unknown()),
        },
        { additionalProperties: false },
    ),
]);

/** Closed TypeBox schema for durable `initialContext` seed messages stored per forked/imported agent. */
export const harnessInitialContextMessagesSchema = Type.Array(initialContextMessageSchema);

export const gitTreeShaSchema = Type.String({
    minLength: 40,
    maxLength: 40,
    pattern: GIT_TREE_SHA_PATTERN,
});
export type GitTreeSha = Static<typeof gitTreeShaSchema>;

/** Canonical harness loop types matching Happy's configured harness taxonomy. */
export const harnessTypeSchema = Type.Union([
    Type.Literal("happy"),
    Type.Literal("claude-code"),
    Type.Literal("codex-cli"),
    Type.Literal("antigravity"),
    Type.Literal("opencode"),
    Type.Literal("acp"),
]);
export type HarnessType = Static<typeof harnessTypeSchema>;

/** Summary of one enabled foreign harness configured on this daemon. */
export const harnessSummarySchema = Type.Object(
    {
        id: harnessIdSchema,
        name: Type.String({ minLength: 1, maxLength: MAX_HARNESS_TITLE_LENGTH }),
        type: harnessTypeSchema,
        providerId: harnessIdSchema,
        externalSessions: Type.Boolean(),
    },
    { additionalProperties: false },
);
export type HarnessSummary = Static<typeof harnessSummarySchema>;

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

/** Bounded summary of file changes computed between two workspace snapshots or during restore. */
export const harnessTurnDiffSummarySchema = Type.Object(
    {
        filesChanged: Type.Array(
            Type.String({ minLength: 1, maxLength: MAX_HARNESS_PATH_LENGTH }),
            { maxItems: MAX_HARNESS_DIFF_FILES },
        ),
        insertions: harnessCountSchema,
        deletions: harnessCountSchema,
        skippedLinks: harnessCountSchema,
    },
    { additionalProperties: false },
);
export type HarnessTurnDiffSummary = Static<typeof harnessTurnDiffSummarySchema>;

/** Result of capturing one isolated workspace filesystem snapshot. */
export const workspaceSnapshotCaptureSchema = Type.Object(
    {
        treeSha: gitTreeShaSchema,
        createdAt: harnessTimestampSchema,
    },
    { additionalProperties: false },
);
export type WorkspaceSnapshotCapture = Static<typeof workspaceSnapshotCaptureSchema>;

/** Result of selectively restoring a workspace snapshot, including the pre-restore redo SHA. */
export const workspaceSnapshotRestoreResultSchema = Type.Composite(
    [
        harnessTurnDiffSummarySchema,
        Type.Object({
            preRestoreTreeSha: gitTreeShaSchema,
        }),
    ],
    { additionalProperties: false },
);
export type WorkspaceSnapshotRestoreResult = Static<typeof workspaceSnapshotRestoreResultSchema>;

/** Durable per-turn checkpoint linking Happy conversation history, workspace snapshot, and native harness coordinates. */
export const harnessTurnCheckpointRecordSchema = Type.Object(
    {
        checkpointId: harnessIdSchema,
        agentId: harnessIdSchema,
        turnIndex: harnessCountSchema,
        createdAt: harnessTimestampSchema,
        isRewound: Type.Boolean(),
        parentCheckpointId: Type.Optional(harnessIdSchema),
        branchId: Type.Optional(harnessIdSchema),
        runId: Type.Optional(harnessIdSchema),
        userMessageId: Type.Optional(harnessIdSchema),
        assistantMessageId: Type.Optional(harnessIdSchema),
        historyStartPosition: Type.Optional(harnessHistoryPositionSchema),
        historyEndPosition: Type.Optional(harnessHistoryPositionSchema),
        historyEmpty: Type.Optional(Type.Boolean()),
        workspaceId: Type.Optional(harnessIdSchema),
        workspaceSnapshotTreeSha: Type.Optional(gitTreeShaSchema),
        harnessId: Type.Optional(harnessIdSchema),
        harnessType: Type.Optional(harnessTypeSchema),
        nativeSessionId: Type.Optional(harnessNativeIdSchema),
        nativeUserMessageId: Type.Optional(harnessNativeIdSchema),
        nativeTurnEndId: Type.Optional(harnessNativeIdSchema),
        forkedFromSessionId: Type.Optional(harnessNativeIdSchema),
    },
    { additionalProperties: false },
);
export type HarnessTurnCheckpointRecord = Static<typeof harnessTurnCheckpointRecordSchema>;

/** Durable per-agent active lineage head and soft-revert redo state. */
export const harnessBranchStateRecordSchema = Type.Object(
    {
        agentId: harnessIdSchema,
        activeTurnIndex: harnessActiveTurnIndexSchema,
        activeCheckpointId: Type.Optional(harnessIdSchema),
        redoTargetCheckpointId: Type.Optional(harnessIdSchema),
        preRewindSnapshotTreeSha: Type.Optional(gitTreeShaSchema),
        workspaceId: Type.Optional(harnessIdSchema),
        historyHighWaterPosition: Type.Optional(harnessHistoryPositionSchema),
        updatedAt: harnessTimestampSchema,
    },
    { additionalProperties: false },
);
export type HarnessBranchStateRecord = Static<typeof harnessBranchStateRecordSchema>;

/** Closed rewind capability descriptor derived from active harness ports and workspace snapshots. */
export const harnessRewindCapabilitiesSchema = Type.Object(
    {
        conversation: Type.Boolean(),
        files: Type.Boolean(),
        fileCoverage: harnessFileRewindCoverageSchema,
        dryRun: Type.Boolean(),
    },
    { additionalProperties: false },
);
export type HarnessRewindCapabilitiesRecord = Static<typeof harnessRewindCapabilitiesSchema>;

/** Closed per-agent capability summary exposed by `HarnessesModule`. */
export const harnessAgentCapabilitiesSchema = Type.Object(
    {
        steering: harnessSteeringModeSchema,
        compaction: harnessCompactionCapabilitySchema,
        rewind: harnessRewindCapabilitiesSchema,
        fork: Type.Boolean(),
        redo: Type.Boolean(),
        nativeCommands: Type.Boolean(),
        externalSessions: Type.Boolean(),
    },
    { additionalProperties: false },
);
export type HarnessAgentCapabilities = Static<typeof harnessAgentCapabilitiesSchema>;

/** Closed per-turn checkpoint summary suitable for attaching to history projections. */
export const harnessCheckpointSummarySchema = Type.Object(
    {
        id: harnessIdSchema,
        turnIndex: harnessCountSchema,
        canRewindConversation: Type.Boolean(),
        canRewindFiles: Type.Boolean(),
        fileCoverage: harnessFileRewindCoverageSchema,
        canFork: Type.Boolean(),
    },
    { additionalProperties: false },
);
export type HarnessCheckpointSummary = Static<typeof harnessCheckpointSummarySchema>;

/** Module-level rewind request targeting a checkpoint ID or turn index. */
export const harnessModuleRewindRequestSchema = Type.Object(
    {
        targetCheckpointId: Type.Optional(harnessIdSchema),
        targetTurnIndex: Type.Optional(harnessActiveTurnIndexSchema),
        scope: harnessRewindScopeSchema,
        dryRun: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
);
export type HarnessModuleRewindRequest = Static<typeof harnessModuleRewindRequestSchema>;

/** Module-level rewind or dry-run preview result. */
export const harnessModuleRewindResultSchema = Type.Object(
    {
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
        preRewindSnapshotTreeSha: Type.Optional(gitTreeShaSchema),
        requiresReplay: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
);
export type HarnessModuleRewindResult = Static<typeof harnessModuleRewindResultSchema>;

/** Module-level result of undoing the latest soft rewind (`/redo`). */
export const harnessModuleRedoResultSchema = Type.Object(
    {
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
    },
    { additionalProperties: false },
);
export type HarnessModuleRedoResult = Static<typeof harnessModuleRedoResultSchema>;

/** Module-level request to fork a conversation at its current head or an earlier checkpoint. */
export const harnessModuleForkRequestSchema = Type.Object(
    {
        upToCheckpointId: Type.Optional(harnessIdSchema),
        upToTurnIndex: Type.Optional(harnessCountSchema),
        title: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_HARNESS_TITLE_LENGTH })),
    },
    { additionalProperties: false },
);
export type HarnessModuleForkRequest = Static<typeof harnessModuleForkRequestSchema>;

/** Module-level result of forking an agent conversation. */
export const harnessModuleForkResultSchema = Type.Object(
    {
        agentId: harnessIdSchema,
        sourceAgentId: harnessIdSchema,
        upToCheckpointId: Type.Optional(harnessIdSchema),
        nativeSessionId: Type.Optional(harnessNativeIdSchema),
        inheritsFileHistory: Type.Boolean(),
    },
    { additionalProperties: false },
);
export type HarnessModuleForkResult = Static<typeof harnessModuleForkResultSchema>;

export function isHarnessId(value: unknown): value is HarnessId {
    return Value.Check(harnessIdSchema, value);
}

export function isWorkspaceSnapshotId(value: unknown): value is WorkspaceSnapshotId {
    return Value.Check(workspaceSnapshotIdSchema, value);
}

export function isGitTreeSha(value: unknown): value is GitTreeSha {
    return Value.Check(gitTreeShaSchema, value);
}

export function isHarnessTurnCheckpointRecord(
    value: unknown,
): value is HarnessTurnCheckpointRecord {
    return Value.Check(harnessTurnCheckpointRecordSchema, value);
}

export function isHarnessBranchStateRecord(value: unknown): value is HarnessBranchStateRecord {
    return Value.Check(harnessBranchStateRecordSchema, value);
}

export function isHarnessTurnDiffSummary(value: unknown): value is HarnessTurnDiffSummary {
    return Value.Check(harnessTurnDiffSummarySchema, value);
}

export function isHarnessAgentCapabilities(value: unknown): value is HarnessAgentCapabilities {
    return Value.Check(harnessAgentCapabilitiesSchema, value);
}

export function isHarnessModuleRewindRequest(value: unknown): value is HarnessModuleRewindRequest {
    return Value.Check(harnessModuleRewindRequestSchema, value);
}

export function isHarnessModuleRewindResult(value: unknown): value is HarnessModuleRewindResult {
    return Value.Check(harnessModuleRewindResultSchema, value);
}

export function isHarnessModuleRedoResult(value: unknown): value is HarnessModuleRedoResult {
    return Value.Check(harnessModuleRedoResultSchema, value);
}

export function isHarnessModuleForkRequest(value: unknown): value is HarnessModuleForkRequest {
    return Value.Check(harnessModuleForkRequestSchema, value);
}

export function isHarnessModuleForkResult(value: unknown): value is HarnessModuleForkResult {
    return Value.Check(harnessModuleForkResultSchema, value);
}

export function assertHarnessId(value: unknown, label = "identifier"): asserts value is HarnessId {
    if (!Value.Check(harnessIdSchema, value)) {
        throw new Error(`Invalid harness ${label}.`);
    }
}

export function assertWorkspaceSnapshotId(value: unknown): asserts value is WorkspaceSnapshotId {
    if (!Value.Check(workspaceSnapshotIdSchema, value)) {
        throw new Error("Invalid workspace snapshot identifier.");
    }
}

export function assertGitTreeSha(value: unknown, label = "tree SHA"): asserts value is GitTreeSha {
    if (!Value.Check(gitTreeShaSchema, value)) {
        throw new Error(`Invalid Git ${label}.`);
    }
}

export function assertHarnessTurnCheckpointRecord(
    value: unknown,
): asserts value is HarnessTurnCheckpointRecord {
    if (!Value.Check(harnessTurnCheckpointRecordSchema, value)) {
        throw new Error("Invalid harness turn checkpoint record.");
    }
}

export function assertHarnessBranchStateRecord(
    value: unknown,
): asserts value is HarnessBranchStateRecord {
    if (!Value.Check(harnessBranchStateRecordSchema, value)) {
        throw new Error("Invalid harness branch state record.");
    }
}
