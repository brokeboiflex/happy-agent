import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";

import { HappyAgentClient } from "../sources/HappyAgentClient.js";
import {
    agentCapabilitiesResponseSchema,
    agentCheckpointsResponseSchema,
    agentCheckpointsUpdatedPayloadSchema,
    agentDiffUpdatedPayloadSchema,
    agentPlanUpdatedPayloadSchema,
    externalSessionIdParamSchema,
    forkAgentRequestSchema,
    forkAgentResponseSchema,
    harnessListResponseSchema,
    harnessRouteIdSchema,
    harnessSummarySchema,
    healthResponseSchema,
    importExternalHarnessSessionRequestSchema,
    importExternalHarnessSessionResponseSchema,
    listExternalHarnessSessionsQuerySchema,
    listExternalHarnessSessionsResponseSchema,
    redoAgentRequestSchema,
    redoAgentResponseSchema,
    rewindAgentRequestSchema,
    rewindAgentResponseSchema,
    type Agent,
    type AgentCapabilitiesResponse,
    type AgentCheckpointsResponse,
    type ForkAgentResponse,
    type HappyAgentEvent,
    type HarnessAgentCapabilities,
    type HarnessCheckpointSummary,
    type HarnessListResponse,
    type HarnessPlanUpdate,
    type HarnessTurnDiffUpdate,
    type ImportExternalHarnessSessionResponse,
    type ListExternalHarnessSessionsResponse,
    type RedoAgentResponse,
    type RewindAgentResponse,
} from "../sources/index.js";

const CURSOR = "01991f3a-5c1e-7000-8000-2f9a1b3c4d5e";
const VERSION = "01991f3a-5c1e-7000-8000-2f9a1b3c4d5f";
const TREE_SHA = "a".repeat(40);

const SAMPLE_CAPABILITIES: HarnessAgentCapabilities = {
    steering: "live",
    compaction: "native",
    rewind: {
        conversation: true,
        files: true,
        fileCoverage: "harness_tracked_tools",
        dryRun: true,
    },
    fork: true,
    redo: false,
    nativeCommands: true,
    externalSessions: true,
};

const SAMPLE_CHECKPOINTS: HarnessCheckpointSummary[] = [
    {
        id: "cp0001",
        turnIndex: 0,
        canRewindConversation: true,
        canRewindFiles: true,
        fileCoverage: "workspace_snapshot",
        canFork: true,
    },
    {
        id: "cp0002",
        turnIndex: 1,
        canRewindConversation: false,
        canRewindFiles: false,
        fileCoverage: "none",
        canFork: true,
    },
];

const SAMPLE_PLAN: HarnessPlanUpdate = {
    planId: "plan-1",
    turnId: "turn-2",
    explanation: "Implementing harness API",
    entries: [
        { id: "e1", content: "Specify API.md", status: "completed", priority: "high" },
        { content: "Wire routes", status: "in_progress" },
    ],
};

const SAMPLE_DIFF: HarnessTurnDiffUpdate = {
    turnId: "turn-2",
    diff: "diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new\n",
};

const SAMPLE_AGENT: Agent = {
    archivedAt: null,
    canSendMessages: true,
    createdAt: 1_755_400_000_000,
    id: "agforked1234567890abcdef",
    lastActivityAt: 1_755_400_000_000,
    lastCursor: CURSOR,
    managedByAnotherAgent: false,
    orderKey: "a0",
    parentAgentId: null,
    pendingQuestionId: null,
    processes: { running: 0 },
    status: "idle",
    subagents: { running: 0, total: 0 },
    title: "Forked session",
    titleStatus: "ready",
    unread: null,
    updatedAt: 1_755_400_000_000,
    userVisible: true,
    version: VERSION,
    workspaceId: "ws1234567890abcdef123456",
};

describe("harnesses protocol", () => {
    it("advertises capabilities.harnesses additively on health", () => {
        const capabilities = healthResponseSchema.properties.capabilities;
        expect(Value.Check(capabilities, { harnesses: true })).toBe(true);
        expect(Value.Check(capabilities, { harnesses: false })).toBe(true);
        expect(Value.Check(capabilities, {})).toBe(true);
        expect(Value.Check(capabilities, { harnesses: "yes" })).toBe(false);
    });

    it("validates closed harness route and request schemas strictly", () => {
        expect(Value.Check(harnessRouteIdSchema, "claude-code")).toBe(true);
        expect(Value.Check(harnessRouteIdSchema, "codex_cli:v2")).toBe(true);
        expect(Value.Check(harnessRouteIdSchema, "")).toBe(false);
        expect(Value.Check(harnessRouteIdSchema, ".")).toBe(false);
        expect(Value.Check(harnessRouteIdSchema, "..")).toBe(false);
        expect(Value.Check(harnessRouteIdSchema, "a/b")).toBe(false);
        expect(Value.Check(harnessRouteIdSchema, "a\\b")).toBe(false);
        expect(Value.Check(harnessRouteIdSchema, "bad\u0000id")).toBe(false);

        expect(
            Value.Check(externalSessionIdParamSchema, "550e8400-e29b-41d4-a716-446655440000"),
        ).toBe(true);
        expect(Value.Check(externalSessionIdParamSchema, "ses_123:abc")).toBe(true);
        expect(Value.Check(externalSessionIdParamSchema, "../etc/passwd")).toBe(false);
        expect(Value.Check(externalSessionIdParamSchema, "a/b")).toBe(false);
        expect(Value.Check(externalSessionIdParamSchema, "bad\nid")).toBe(false);

        // Rewind requests require checkpointId or targetTurnIndex and forbid extra properties.
        expect(
            Value.Check(rewindAgentRequestSchema, {
                checkpointId: "cp0001",
                scope: "both",
                dryRun: true,
                mutationId: "m-1",
            }),
        ).toBe(true);
        expect(
            Value.Check(rewindAgentRequestSchema, {
                targetTurnIndex: -1,
                scope: "conversation",
            }),
        ).toBe(true);
        expect(Value.Check(rewindAgentRequestSchema, { scope: "both" })).toBe(false);
        expect(
            Value.Check(rewindAgentRequestSchema, {
                checkpointId: "cp0001",
                scope: "both",
                unexpected: true,
            }),
        ).toBe(false);
        expect(
            Value.Check(rewindAgentRequestSchema, {
                targetTurnIndex: -2,
                scope: "files",
            }),
        ).toBe(false);

        // Redo requests allow empty or mutationId only.
        expect(Value.Check(redoAgentRequestSchema, {})).toBe(true);
        expect(Value.Check(redoAgentRequestSchema, { mutationId: "redo-1" })).toBe(true);
        expect(Value.Check(redoAgentRequestSchema, { mutationId: "" })).toBe(false);
        expect(Value.Check(redoAgentRequestSchema, { extra: 1 })).toBe(false);

        // Fork requests validate optional cutoffs and title cleanly.
        expect(Value.Check(forkAgentRequestSchema, {})).toBe(true);
        expect(
            Value.Check(forkAgentRequestSchema, {
                upToCheckpointId: "cp0001",
                upToTurnIndex: 0,
                title: "Branch A",
                mutationId: "fork-1",
            }),
        ).toBe(true);
        expect(Value.Check(forkAgentRequestSchema, { upToTurnIndex: -1 })).toBe(false);
        expect(Value.Check(forkAgentRequestSchema, { title: "" })).toBe(false);
        expect(Value.Check(forkAgentRequestSchema, { unknown: true })).toBe(false);

        // External sessions list query & import request schemas.
        expect(Value.Check(listExternalHarnessSessionsQuerySchema, {})).toBe(true);
        expect(
            Value.Check(listExternalHarnessSessionsQuerySchema, {
                cwd: "/Users/ada/work",
                cursor: "next-1",
                limit: 50,
                providerId: "claude",
            }),
        ).toBe(true);
        expect(Value.Check(listExternalHarnessSessionsQuerySchema, { limit: 0 })).toBe(false);
        expect(Value.Check(listExternalHarnessSessionsQuerySchema, { limit: 1001 })).toBe(false);
        expect(Value.Check(listExternalHarnessSessionsQuerySchema, { extra: "x" })).toBe(false);

        expect(Value.Check(importExternalHarnessSessionRequestSchema, {})).toBe(true);
        expect(
            Value.Check(importExternalHarnessSessionRequestSchema, {
                cwd: "/Users/ada/work",
                workspaceId: "ws1234567890abcdef123456",
                providerId: "claude",
                model: "claude-sonnet-4-6",
                title: "Imported chat",
                mutationId: "imp-1",
            }),
        ).toBe(true);
        expect(
            Value.Check(importExternalHarnessSessionRequestSchema, { cwd: "/tmp/\u0000bad" }),
        ).toBe(false);
        expect(Value.Check(importExternalHarnessSessionRequestSchema, { unexpected: true })).toBe(
            false,
        );
    });

    it("validates all response schemas and SSE event envelopes", () => {
        const harnessesListResponse: HarnessListResponse = {
            harnesses: [
                {
                    id: "claude_code",
                    name: "Claude Code",
                    type: "claude-code",
                    providerId: "claude",
                    externalSessions: true,
                },
            ],
        };
        expect(Value.Check(harnessSummarySchema, harnessesListResponse.harnesses[0])).toBe(true);
        expect(Value.Check(harnessListResponseSchema, harnessesListResponse)).toBe(true);
        expect(Value.Check(harnessListResponseSchema, { harnesses: [] })).toBe(true);
        // Additive fields from newer daemons are accepted on response schemas.
        expect(
            Value.Check(harnessSummarySchema, {
                ...harnessesListResponse.harnesses[0],
                futureField: "v37",
            }),
        ).toBe(true);
        expect(
            Value.Check(harnessListResponseSchema, {
                ...harnessesListResponse,
                futureField: true,
            }),
        ).toBe(true);
        // Invalid harness summary fields are rejected.
        expect(
            Value.Check(harnessSummarySchema, {
                ...harnessesListResponse.harnesses[0],
                id: "",
            }),
        ).toBe(false);
        expect(
            Value.Check(harnessSummarySchema, {
                ...harnessesListResponse.harnesses[0],
                name: "",
            }),
        ).toBe(false);
        expect(
            Value.Check(harnessSummarySchema, {
                id: "claude_code",
                name: "Claude Code",
                type: "claude-code",
                providerId: "claude",
            }),
        ).toBe(false);
        expect(
            Value.Check(harnessSummarySchema, {
                ...harnessesListResponse.harnesses[0],
                externalSessions: "yes",
            }),
        ).toBe(false);

        const capabilitiesResponse: AgentCapabilitiesResponse = {
            capabilities: SAMPLE_CAPABILITIES,
            plan: SAMPLE_PLAN,
            diff: SAMPLE_DIFF,
        };
        expect(Value.Check(agentCapabilitiesResponseSchema, capabilitiesResponse)).toBe(true);
        expect(
            Value.Check(agentCapabilitiesResponseSchema, {
                capabilities: SAMPLE_CAPABILITIES,
                plan: null,
                diff: null,
            }),
        ).toBe(true);

        const checkpointsResponse: AgentCheckpointsResponse = {
            checkpoints: SAMPLE_CHECKPOINTS,
            activeTurnIndex: 1,
            activeCheckpointId: "cp0002",
            canRedo: false,
        };
        expect(Value.Check(agentCheckpointsResponseSchema, checkpointsResponse)).toBe(true);
        expect(
            Value.Check(agentCheckpointsResponseSchema, {
                checkpoints: [],
                activeTurnIndex: -1,
                activeCheckpointId: null,
                canRedo: true,
            }),
        ).toBe(true);

        const rewindResponse: RewindAgentResponse = {
            result: {
                ok: true,
                canRewind: true,
                dryRun: false,
                targetCheckpointId: "cp0001",
                activeTurnIndex: 0,
                filesChanged: ["src/app.ts"],
                insertions: 2,
                deletions: 1,
                skippedLinks: 0,
                fileCoverage: "workspace_snapshot",
                conversationRewound: true,
                filesRewound: true,
                canRedo: true,
                preRewindSnapshotTreeSha: TREE_SHA,
                requiresReplay: false,
            },
            checkpoints: [SAMPLE_CHECKPOINTS[0]!],
            activeTurnIndex: 0,
            activeCheckpointId: "cp0001",
            canRedo: true,
            capabilities: { ...SAMPLE_CAPABILITIES, redo: true },
            cursor: CURSOR,
        };
        expect(Value.Check(rewindAgentResponseSchema, rewindResponse)).toBe(true);

        const redoResponse: RedoAgentResponse = {
            result: {
                ok: true,
                restoredCheckpointId: "cp0002",
                activeTurnIndex: 1,
                filesChanged: ["src/app.ts"],
                insertions: 1,
                deletions: 2,
                skippedLinks: 0,
                conversationRestored: true,
                filesRestored: true,
            },
            checkpoints: SAMPLE_CHECKPOINTS,
            activeTurnIndex: 1,
            activeCheckpointId: "cp0002",
            canRedo: false,
            capabilities: SAMPLE_CAPABILITIES,
            cursor: CURSOR,
        };
        expect(Value.Check(redoAgentResponseSchema, redoResponse)).toBe(true);

        const forkResponse: ForkAgentResponse = {
            agent: SAMPLE_AGENT,
            profiles: [],
            slashCommands: [],
            nativeSessionId: "native-fork-1",
            inheritsFileHistory: false,
            upToCheckpointId: "cp0001",
            cursor: CURSOR,
        };
        expect(Value.Check(forkAgentResponseSchema, forkResponse)).toBe(true);
        expect(
            Value.Check(forkAgentResponseSchema, {
                ...forkResponse,
                nativeSessionId: null,
                upToCheckpointId: null,
            }),
        ).toBe(true);

        const listResponse: ListExternalHarnessSessionsResponse = {
            sessions: [
                {
                    id: "ext-session-1",
                    cwd: "/Users/ada/work",
                    title: "Fix flaky test",
                    updatedAt: 1_755_400_000_000,
                    createdAt: 1_755_399_000_000,
                    messageCount: 6,
                },
            ],
            nextCursor: "page-2",
        };
        expect(Value.Check(listExternalHarnessSessionsResponseSchema, listResponse)).toBe(true);
        expect(
            Value.Check(listExternalHarnessSessionsResponseSchema, {
                sessions: [],
                nextCursor: null,
            }),
        ).toBe(true);

        const importResponse: ImportExternalHarnessSessionResponse = {
            agent: SAMPLE_AGENT,
            profiles: [],
            slashCommands: [],
            summary: listResponse.sessions[0]!,
            messageCount: 6,
            cursor: CURSOR,
        };
        expect(Value.Check(importExternalHarnessSessionResponseSchema, importResponse)).toBe(true);

        // SSE event envelopes type-check against HappyAgentEvent and validate payloads.
        const events: HappyAgentEvent[] = [
            {
                cursor: CURSOR,
                occurredAt: 1_755_400_000_000,
                type: "agent.checkpoints.updated",
                payload: {
                    agentId: SAMPLE_AGENT.id,
                    checkpoints: SAMPLE_CHECKPOINTS,
                    activeTurnIndex: 1,
                    activeCheckpointId: "cp0002",
                    canRedo: false,
                    capabilities: SAMPLE_CAPABILITIES,
                    mutationId: "m-cp",
                },
            },
            {
                cursor: CURSOR,
                occurredAt: 1_755_400_000_001,
                type: "agent.plan.updated",
                payload: {
                    agentId: SAMPLE_AGENT.id,
                    plan: SAMPLE_PLAN,
                },
            },
            {
                cursor: CURSOR,
                occurredAt: 1_755_400_000_002,
                type: "agent.diff.updated",
                payload: {
                    agentId: SAMPLE_AGENT.id,
                    diff: SAMPLE_DIFF,
                },
            },
        ];
        expect(Value.Check(agentCheckpointsUpdatedPayloadSchema, events[0]!.payload)).toBe(true);
        expect(Value.Check(agentPlanUpdatedPayloadSchema, events[1]!.payload)).toBe(true);
        expect(Value.Check(agentDiffUpdatedPayloadSchema, events[2]!.payload)).toBe(true);
    });

    it("serializes paths, query strings, bodies, and responses for all 8 client methods", async () => {
        const requests: Array<{ url: string; method: string; body: unknown }> = [];
        const harnessesListResponse: HarnessListResponse = {
            harnesses: [
                {
                    id: "claude_code",
                    name: "Claude Code",
                    type: "claude-code",
                    providerId: "claude",
                    externalSessions: true,
                },
            ],
        };

        const capabilitiesResponse: AgentCapabilitiesResponse = {
            capabilities: SAMPLE_CAPABILITIES,
            plan: SAMPLE_PLAN,
            diff: null,
        };
        const checkpointsResponse: AgentCheckpointsResponse = {
            checkpoints: SAMPLE_CHECKPOINTS,
            activeTurnIndex: 1,
            activeCheckpointId: "cp0002",
            canRedo: false,
        };
        const rewindResponse: RewindAgentResponse = {
            result: {
                ok: true,
                canRewind: true,
                dryRun: true,
                targetCheckpointId: "cp0001",
                activeTurnIndex: 0,
                filesChanged: ["a.txt"],
                insertions: 1,
                deletions: 0,
                skippedLinks: 0,
                fileCoverage: "workspace_snapshot",
                conversationRewound: false,
                filesRewound: false,
                canRedo: false,
            },
            checkpoints: SAMPLE_CHECKPOINTS,
            activeTurnIndex: 1,
            activeCheckpointId: "cp0002",
            canRedo: false,
            capabilities: SAMPLE_CAPABILITIES,
            cursor: CURSOR,
        };
        const redoResponse: RedoAgentResponse = {
            result: {
                ok: true,
                restoredCheckpointId: "cp0002",
                activeTurnIndex: 1,
                conversationRestored: true,
                filesRestored: false,
            },
            checkpoints: SAMPLE_CHECKPOINTS,
            activeTurnIndex: 1,
            activeCheckpointId: "cp0002",
            canRedo: false,
            capabilities: SAMPLE_CAPABILITIES,
            cursor: CURSOR,
        };
        const forkResponse: ForkAgentResponse = {
            agent: SAMPLE_AGENT,
            profiles: [],
            slashCommands: [],
            nativeSessionId: null,
            inheritsFileHistory: false,
            upToCheckpointId: "cp0001",
            cursor: CURSOR,
        };
        const listResponse: ListExternalHarnessSessionsResponse = {
            sessions: [
                {
                    id: "sess/1",
                    cwd: "/Users/ada/work",
                    title: "Session 1",
                    updatedAt: 100,
                    createdAt: 90,
                    messageCount: 2,
                },
            ],
            nextCursor: null,
        };
        const importResponse: ImportExternalHarnessSessionResponse = {
            agent: SAMPLE_AGENT,
            profiles: [],
            slashCommands: [],
            summary: listResponse.sessions[0]!,
            messageCount: 2,
            cursor: CURSOR,
        };

        const responses = [
            harnessesListResponse,
            capabilitiesResponse,
            checkpointsResponse,
            rewindResponse,
            redoResponse,
            forkResponse,
            listResponse,
            importResponse,
        ];

        const client = new HappyAgentClient({
            endpoint: "http://agent.local",
            token: "tok",
            fetch: async (input, init) => {
                requests.push({
                    url: input.toString(),
                    method: init?.method ?? "GET",
                    body: init?.body == null ? undefined : JSON.parse(String(init.body)),
                });
                const payload = responses.shift();
                return new Response(JSON.stringify(payload), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                });
            },
        });

        await expect(client.listHarnesses()).resolves.toEqual(harnessesListResponse);
        await expect(client.getAgentCapabilities("ag/1")).resolves.toEqual(capabilitiesResponse);
        await expect(client.getAgentCheckpoints("ag/1")).resolves.toEqual(checkpointsResponse);
        await expect(
            client.rewindAgent("ag/1", {
                checkpointId: "cp0001",
                scope: "both",
                dryRun: true,
                mutationId: "m-rewind",
            }),
        ).resolves.toEqual(rewindResponse);
        await expect(client.redoAgent("ag/1", { mutationId: "m-redo" })).resolves.toEqual(
            redoResponse,
        );
        await expect(
            client.forkAgent("ag/1", {
                upToCheckpointId: "cp0001",
                title: "Alt branch",
                mutationId: "m-fork",
            }),
        ).resolves.toEqual(forkResponse);
        await expect(
            client.listExternalHarnessSessions("claude code", {
                cwd: "/Users/ada/work",
                cursor: "cur/1",
                limit: 25,
                providerId: "claude",
            }),
        ).resolves.toEqual(listResponse);
        await expect(
            client.importExternalHarnessSession("claude code", "sess:1+2", {
                workspaceId: "ws1234567890abcdef123456",
                cwd: "/Users/ada/work",
                providerId: "claude",
                model: "claude-sonnet-4-6",
                title: "Imported",
                mutationId: "m-imp",
            }),
        ).resolves.toEqual(importResponse);

        expect(requests).toEqual([
            {
                url: "http://agent.local/v0/harnesses",
                method: "GET",
                body: undefined,
            },
            {
                url: "http://agent.local/v0/agents/ag%2F1/capabilities",
                method: "GET",
                body: undefined,
            },
            {
                url: "http://agent.local/v0/agents/ag%2F1/checkpoints",
                method: "GET",
                body: undefined,
            },
            {
                url: "http://agent.local/v0/agents/ag%2F1/rewind",
                method: "POST",
                body: {
                    checkpointId: "cp0001",
                    scope: "both",
                    dryRun: true,
                    mutationId: "m-rewind",
                },
            },
            {
                url: "http://agent.local/v0/agents/ag%2F1/redo",
                method: "POST",
                body: { mutationId: "m-redo" },
            },
            {
                url: "http://agent.local/v0/agents/ag%2F1/fork",
                method: "POST",
                body: {
                    upToCheckpointId: "cp0001",
                    title: "Alt branch",
                    mutationId: "m-fork",
                },
            },
            {
                url: "http://agent.local/v0/harnesses/claude%20code/external-sessions?cwd=%2FUsers%2Fada%2Fwork&cursor=cur%2F1&limit=25&providerId=claude",
                method: "GET",
                body: undefined,
            },
            {
                url: "http://agent.local/v0/harnesses/claude%20code/external-sessions/sess%3A1%2B2/import",
                method: "POST",
                body: {
                    workspaceId: "ws1234567890abcdef123456",
                    cwd: "/Users/ada/work",
                    providerId: "claude",
                    model: "claude-sonnet-4-6",
                    title: "Imported",
                    mutationId: "m-imp",
                },
            },
        ]);
    });
});
