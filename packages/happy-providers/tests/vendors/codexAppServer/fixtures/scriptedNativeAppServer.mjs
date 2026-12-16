// Scripted Codex 0.160.1 `app-server` fixture speaking JSON-RPC v2 over stdio.
// Persists thread state into CODEX_TEST_STATE_FILE (when provided) so tests can inspect
// recorded RPC calls and verify cross-process resume, external session listing/reading,
// fork, revert, compaction, skills refresh, MCP bridge calls, live steering, and warm stop.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const STATE_FILE = process.env.CODEX_TEST_STATE_FILE;

function loadState() {
    if (STATE_FILE && existsSync(STATE_FILE)) {
        return JSON.parse(readFileSync(STATE_FILE, "utf8"));
    }
    return {
        nextThread: 1,
        nextTurn: 1,
        threads: {},
        rpcLog: [],
        rateLimitAttempts: 0,
        skills: [
            {
                name: "review-code",
                description: "Perform a code review",
                shortDescription: "Review code changes",
                interface: {
                    displayName: "Review Code",
                    shortDescription: "Review code changes",
                    defaultPrompt: null,
                },
                path: "/skills/review-code/SKILL.md",
                scope: "user",
                enabled: true,
            },
            {
                name: "disabled-skill",
                description: "Should be filtered out",
                shortDescription: null,
                interface: null,
                path: "/skills/disabled/SKILL.md",
                scope: "user",
                enabled: false,
            },
        ],
    };
}

const state = loadState();
function saveState() {
    if (STATE_FILE) {
        writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
    }
}

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const pendingAsks = new Map();
const activeTurns = new Map();
const spawnedChildren = [];
let nextAskId = 1;

function ask(method, params) {
    return new Promise((resolve) => {
        const id = `server-${nextAskId++}`;
        pendingAsks.set(id, resolve);
        send({ id, method, params });
    });
}

function recordRpc(method, params) {
    state.rpcLog.push({ method, params, pid: process.pid });
    saveState();
}

function buildThreadPayload(thread, includeTurns = false) {
    return {
        id: thread.id,
        cwd: thread.cwd,
        name: thread.name ?? null,
        preview: thread.preview ?? "",
        createdAt: thread.createdAt ?? 1700000000,
        updatedAt: thread.updatedAt ?? 1700000100,
        parentThreadId: null,
        forkedFromId: thread.forkedFromId ?? null,
        model: thread.model ?? "gpt-6.2-sol",
        reasoningEffort: thread.reasoningEffort ?? null,
        turns: includeTurns ? thread.turns : [],
    };
}

async function callHappyMcpBridge(thread, toolName, args) {
    const happy = thread.config?.mcp_servers?.happy;
    if (!happy?.url) {
        throw new Error("Missing happy MCP bridge config on thread");
    }
    const response = await fetch(happy.url, {
        method: "POST",
        headers: {
            ...happy.http_headers,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: toolName, arguments: args },
        }),
    });
    return await response.json();
}

function extractPromptText(input) {
    return (input ?? [])
        .map((part) => (part.type === "text" ? part.text : part.type === "image" ? "[image]" : ""))
        .join("\n");
}

async function runTurn(thread, turnId, params) {
    const text = extractPromptText(params.input);
    const turnRecord = {
        id: turnId,
        status: "inProgress",
        error: null,
        items: [
            {
                id: `user-${turnId}`,
                type: "userMessage",
                content: params.input,
            },
        ],
    };

    if (text.includes("image-gen-turn")) {
        const imageGenItem = {
            id: `img-${turnId}`,
            type: "imageGeneration",
            status: "completed",
            result: "iVBORw0KGgoAAAANSUhEUg==",
            revisedPrompt: "A crisp red circle",
        };
        send({
            method: "item/started",
            params: {
                threadId: thread.id,
                turnId,
                item: { ...imageGenItem, status: "inProgress" },
            },
        });
        send({
            method: "item/completed",
            params: { threadId: thread.id, turnId, item: imageGenItem },
        });
        send({
            method: "item/agentMessage/delta",
            params: {
                threadId: thread.id,
                turnId,
                itemId: `msg-${turnId}`,
                delta: "generated-image",
            },
        });
        turnRecord.status = "completed";
        turnRecord.items.push(imageGenItem, {
            id: `msg-${turnId}`,
            type: "agentMessage",
            text: "generated-image",
        });
        thread.turns.push(turnRecord);
        saveState();
        send({
            method: "turn/completed",
            params: {
                threadId: thread.id,
                turn: {
                    id: turnId,
                    status: "completed",
                    error: null,
                    items: [imageGenItem],
                },
            },
        });
        activeTurns.delete(thread.id);
        return;
    }

    if (text.includes("command-approval-v2")) {
        // Real Codex 0.160.1 CommandExecutionRequestApprovalParams has NO `availableDecisions`.
        const normalCmd = await ask("item/commandExecution/requestApproval", {
            threadId: thread.id,
            turnId,
            itemId: "cmd-v2-normal",
            command: "git status",
            reason: "Check repository state",
            networkApprovalContext: null,
            startedAtMs: Date.now(),
        });
        const networkCmd = await ask("item/commandExecution/requestApproval", {
            threadId: thread.id,
            turnId,
            itemId: "cmd-v2-net",
            command: "curl https://example.com",
            reason: "Fetch remote endpoint",
            networkApprovalContext: { host: "example.com", protocol: "https" },
            startedAtMs: Date.now(),
        });
        const payload = JSON.stringify({ normalCmd, networkCmd });
        send({
            method: "item/agentMessage/delta",
            params: { threadId: thread.id, turnId, itemId: `msg-${turnId}`, delta: payload },
        });
        turnRecord.status = "completed";
        turnRecord.items.push({ id: `msg-${turnId}`, type: "agentMessage", text: payload });
        thread.turns.push(turnRecord);
        saveState();
        send({
            method: "turn/completed",
            params: {
                threadId: thread.id,
                turn: { id: turnId, status: "completed", error: null, items: [] },
            },
        });
        activeTurns.delete(thread.id);
        return;
    }

    if (text.includes("rate-limit-once")) {
        state.rateLimitAttempts += 1;
        saveState();
        if (state.rateLimitAttempts === 1) {
            send({
                method: "turn/completed",
                params: {
                    threadId: thread.id,
                    turn: {
                        id: turnId,
                        status: "failed",
                        error: {
                            message: "Rate limit reached",
                            additionalDetails: "429 Too Many Requests",
                            codexErrorInfo: "rateLimitExceeded",
                        },
                        items: [],
                    },
                },
            });
            activeTurns.delete(thread.id);
            return;
        }
        send({
            method: "item/agentMessage/delta",
            params: {
                threadId: thread.id,
                turnId,
                itemId: `msg-${turnId}`,
                delta: "recovered-after-429",
            },
        });
        turnRecord.status = "completed";
        turnRecord.items.push({
            id: `msg-${turnId}`,
            type: "agentMessage",
            text: "recovered-after-429",
        });
        thread.turns.push(turnRecord);
        saveState();
        send({
            method: "turn/completed",
            params: {
                threadId: thread.id,
                turn: { id: turnId, status: "completed", error: null, items: [] },
            },
        });
        activeTurns.delete(thread.id);
        return;
    }

    if (text.includes("usage-not-included")) {
        send({
            method: "turn/completed",
            params: {
                threadId: thread.id,
                turn: {
                    id: turnId,
                    status: "failed",
                    error: {
                        message: "Too many requests (429)",
                        additionalDetails: "Plan does not cover this model",
                        codexErrorInfo: "usageNotIncluded",
                    },
                    items: [],
                },
            },
        });
        activeTurns.delete(thread.id);
        return;
    }

    if (text.includes("usage-limit")) {
        send({
            method: "turn/completed",
            params: {
                threadId: thread.id,
                turn: {
                    id: turnId,
                    status: "failed",
                    error: {
                        message: "Too many requests (429)",
                        additionalDetails: "Monthly cap reached",
                        codexErrorInfo: "usageLimitExceeded",
                    },
                    items: [],
                },
            },
        });
        activeTurns.delete(thread.id);
        return;
    }

    if (text.includes("warm-hang") || text.includes("busy-child-hang")) {
        if (text.includes("busy-child-hang")) {
            const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
                stdio: "ignore",
            });
            spawnedChildren.push(sleeper);
        }
        send({
            method: "item/agentMessage/delta",
            params: {
                threadId: thread.id,
                turnId,
                itemId: `msg-${turnId}`,
                delta: text.includes("busy-child-hang") ? "spawned-child" : "working",
            },
        });
        await new Promise((resolve) => {
            const entry = activeTurns.get(thread.id);
            if (entry) entry.onInterrupt = resolve;
        });
        turnRecord.status = "interrupted";
        thread.turns.push(turnRecord);
        saveState();
        send({
            method: "turn/completed",
            params: {
                threadId: thread.id,
                turn: { id: turnId, status: "interrupted", error: null, items: [] },
            },
        });
        activeTurns.delete(thread.id);
        return;
    }

    if (text.includes("steer-wait")) {
        send({
            method: "item/agentMessage/delta",
            params: {
                threadId: thread.id,
                turnId,
                itemId: `msg-${turnId}`,
                delta: "waiting-for-steer",
            },
        });
        const steeredText = await new Promise((resolve) => {
            const entry = activeTurns.get(thread.id);
            if (entry) {
                entry.onSteer = (input) => resolve(extractPromptText(input));
                entry.onInterrupt = () => resolve(null);
            }
        });
        if (steeredText === null) {
            send({
                method: "turn/completed",
                params: {
                    threadId: thread.id,
                    turn: { id: turnId, status: "interrupted", error: null, items: [] },
                },
            });
            activeTurns.delete(thread.id);
            return;
        }
        const suffix = `|steered:${steeredText}`;
        send({
            method: "item/agentMessage/delta",
            params: { threadId: thread.id, turnId, itemId: `msg-${turnId}`, delta: suffix },
        });
        turnRecord.status = "completed";
        turnRecord.items.push({
            id: `msg-${turnId}`,
            type: "agentMessage",
            text: `waiting-for-steer${suffix}`,
        });
        thread.turns.push(turnRecord);
        saveState();
        send({
            method: "turn/completed",
            params: {
                threadId: thread.id,
                turn: { id: turnId, status: "completed", error: null, items: [] },
            },
        });
        activeTurns.delete(thread.id);
        return;
    }

    if (text.includes("bridge-call")) {
        // Ask Codex elicitation for the bridged tool first; Happy must auto-accept it.
        const elicitation = await ask("mcpServer/elicitation/request", {
            threadId: thread.id,
            turnId,
            serverName: "happy",
            mode: "form",
            message: 'Allow the happy MCP server to run tool "lookup_ticket"?',
            requestedSchema: { type: "object", properties: {} },
            _meta: {
                codex_approval_kind: "mcp_tool_call",
                tool_params: { id: "T-42" },
            },
        });
        // Emit Codex's own mcpToolCall item for "happy" to verify zero duplicate emission.
        send({
            method: "item/started",
            params: {
                threadId: thread.id,
                turnId,
                item: {
                    id: `mcp-${turnId}`,
                    type: "mcpToolCall",
                    server: "happy",
                    tool: "lookup_ticket",
                    arguments: { id: "T-42" },
                    status: "inProgress",
                },
            },
        });
        const mcpReply = await callHappyMcpBridge(thread, "lookup_ticket", { id: "T-42" });
        const resultText = mcpReply?.result?.content?.map((c) => c.text ?? "").join("") ?? "";
        send({
            method: "item/completed",
            params: {
                threadId: thread.id,
                turnId,
                item: {
                    id: `mcp-${turnId}`,
                    type: "mcpToolCall",
                    server: "happy",
                    tool: "lookup_ticket",
                    arguments: { id: "T-42" },
                    status: "completed",
                    result: { content: [{ type: "text", text: resultText }] },
                },
            },
        });
        const replyText = JSON.stringify({ elicitation, toolOutput: resultText });
        send({
            method: "item/agentMessage/delta",
            params: { threadId: thread.id, turnId, itemId: `msg-${turnId}`, delta: replyText },
        });
        turnRecord.status = "completed";
        turnRecord.items.push({ id: `msg-${turnId}`, type: "agentMessage", text: replyText });
        thread.turns.push(turnRecord);
        saveState();
        send({
            method: "turn/completed",
            params: {
                threadId: thread.id,
                turn: { id: turnId, status: "completed", error: null, items: [] },
            },
        });
        activeTurns.delete(thread.id);
        return;
    }

    if (text.includes("callbacks-all")) {
        send({
            method: "turn/plan/updated",
            params: {
                threadId: thread.id,
                turnId,
                explanation: "Implement feature in two steps",
                plan: [
                    { step: "Inspect files", status: "completed" },
                    { step: "Write adapter", status: "inProgress" },
                    { step: "Verify tests", status: "pending" },
                ],
            },
        });
        send({
            method: "turn/diff/updated",
            params: {
                threadId: thread.id,
                turnId,
                diff: "--- a/demo.ts\n+++ b/demo.ts\n+export const ok = true;\n",
            },
        });
        send({
            method: "account/rateLimits/updated",
            params: {
                rateLimits: {
                    limitId: "codex",
                    primary: { usedPercent: 37, windowDurationMins: 300, resetsAt: 1793791365 },
                    secondary: null,
                    credits: null,
                    planType: "pro",
                },
            },
        });
        send({
            method: "item/completed",
            params: {
                threadId: thread.id,
                turnId,
                item: {
                    id: "sub-spawn-1",
                    type: "subAgentActivity",
                    kind: "started",
                    agentThreadId: "sub-thread-1",
                },
            },
        });

        const cmdDecision = await ask("item/commandExecution/requestApproval", {
            threadId: "sub-thread-1",
            turnId: "sub-turn-1",
            itemId: "cmd-1",
            command: "rm -rf /outside/tmp",
            reason: "Clean outside directory",
            availableDecisions: ["accept", "acceptForSession", "cancel"],
        });
        const fileDecision = await ask("item/fileChange/requestApproval", {
            threadId: thread.id,
            turnId,
            itemId: "fc-1",
            reason: "Modify config",
            grantRoot: "/work",
        });
        const permDecision = await ask("item/permissions/requestApproval", {
            threadId: thread.id,
            turnId,
            itemId: "perm-1",
            cwd: thread.cwd,
            reason: "Allow outbound network",
            permissions: { network: { enabled: true } },
            startedAtMs: Date.now(),
        });
        const mcpDecision = await ask("mcpServer/elicitation/request", {
            threadId: "sub-thread-1",
            turnId: "sub-turn-1",
            serverName: "github",
            mode: "form",
            message: 'Allow the github MCP server to run tool "create_issue"?',
            requestedSchema: { type: "object", properties: {} },
            _meta: {
                codex_approval_kind: "mcp_tool_call",
                tool_params: { repo: "hermit" },
            },
        });
        const userInput = await ask("item/tool/requestUserInput", {
            threadId: thread.id,
            turnId,
            itemId: "ui-1",
            isBlocking: true,
            questions: [
                {
                    id: "db",
                    header: "Database",
                    question: "Pick a database engine",
                    isOther: false,
                    isSecret: false,
                    options: [
                        { label: "SQLite", description: "Embedded" },
                        { label: "Postgres", description: "Server" },
                    ],
                },
            ],
        });

        const payload = JSON.stringify({
            cmdDecision,
            fileDecision,
            permDecision,
            mcpDecision,
            userInput,
        });
        send({
            method: "item/agentMessage/delta",
            params: { threadId: thread.id, turnId, itemId: `msg-${turnId}`, delta: payload },
        });
        turnRecord.status = "completed";
        turnRecord.items.push({ id: `msg-${turnId}`, type: "agentMessage", text: payload });
        thread.turns.push(turnRecord);
        saveState();
        send({
            method: "turn/completed",
            params: {
                threadId: thread.id,
                turn: { id: turnId, status: "completed", error: null, items: [] },
            },
        });
        activeTurns.delete(thread.id);
        return;
    }

    if (text.includes("trigger-skills-changed")) {
        state.skills = [
            ...state.skills,
            {
                name: "deploy-prod",
                description: "Deploy production build",
                shortDescription: "Deploy to prod",
                interface: null,
                path: "/skills/deploy-prod/SKILL.md",
                scope: "repo",
                enabled: true,
            },
        ];
        saveState();
        send({ method: "skills/changed", params: {} });
    }

    // Standard streaming turn with reasoning, native command tool, text delta, and token usage.
    send({
        method: "item/reasoning/summaryTextDelta",
        params: { threadId: thread.id, turnId, itemId: `r-${turnId}`, delta: "thinking..." },
    });
    send({
        method: "item/started",
        params: {
            threadId: thread.id,
            turnId,
            item: {
                id: `cmd-${turnId}`,
                type: "commandExecution",
                command: "echo hi",
                cwd: thread.cwd,
                status: "inProgress",
            },
        },
    });
    send({
        method: "item/completed",
        params: {
            threadId: thread.id,
            turnId,
            item: {
                id: `cmd-${turnId}`,
                type: "commandExecution",
                command: "echo hi",
                cwd: thread.cwd,
                status: "completed",
                aggregatedOutput: "hi\n",
            },
        },
    });

    const responseText = text.includes("echo-pid")
        ? `pid:${process.pid}:${text}`
        : `reply:${turnId}:${text}`;

    send({
        method: "item/agentMessage/delta",
        params: { threadId: thread.id, turnId, itemId: `msg-${turnId}`, delta: responseText },
    });
    send({
        method: "thread/tokenUsage/updated",
        params: {
            threadId: thread.id,
            turnId,
            tokenUsage: {
                last: {
                    inputTokens: 120,
                    cachedInputTokens: 40,
                    cacheWriteInputTokens: 10,
                    outputTokens: 30,
                    reasoningOutputTokens: 5,
                    totalTokens: 150,
                },
                total: {
                    inputTokens: 120,
                    cachedInputTokens: 40,
                    cacheWriteInputTokens: 10,
                    outputTokens: 30,
                    reasoningOutputTokens: 5,
                    totalTokens: 150,
                },
                modelContextWindow: 272000,
            },
        },
    });

    turnRecord.status = "completed";
    turnRecord.items.push({ id: `msg-${turnId}`, type: "agentMessage", text: responseText });
    thread.turns.push(turnRecord);
    saveState();
    send({
        method: "turn/completed",
        params: {
            threadId: thread.id,
            turn: { id: turnId, status: "completed", error: null, items: [] },
        },
    });
    activeTurns.delete(thread.id);
}

createInterface({ input: process.stdin }).on("line", async (line) => {
    const message = JSON.parse(line);
    if (message.method === undefined) {
        const resolver = pendingAsks.get(message.id);
        pendingAsks.delete(message.id);
        resolver?.(message.result ?? message.error);
        return;
    }
    if (message.id === undefined) return;

    const reply = (result) => send({ id: message.id, result });
    const fail = (code, msg) => send({ id: message.id, error: { code, message: msg } });
    const params = message.params ?? {};
    recordRpc(message.method, params);

    switch (message.method) {
        case "initialize":
            if (process.env.CODEX_TEST_HANG_INIT === "1") return;
            return reply({ userAgent: "codex-test/0.160.1" });

        case "thread/start": {
            const id = `thread-${state.nextThread++}`;
            const thread = {
                id,
                cwd: params.cwd ?? process.cwd(),
                config: params.config ?? {},
                model: params.model ?? "gpt-6.2-sol",
                reasoningEffort: null,
                createdAt: 1700000000,
                updatedAt: 1700000100,
                name: null,
                preview: "",
                turns: [],
            };
            state.threads[id] = thread;
            saveState();
            return reply({
                thread: buildThreadPayload(thread, false),
                model: thread.model,
                reasoningEffort: thread.reasoningEffort,
            });
        }

        case "thread/resume": {
            const thread = state.threads[params.threadId];
            if (!thread) return fail(-32600, `no rollout found for thread id ${params.threadId}`);
            if (params.config) thread.config = params.config;
            if (params.cwd) thread.cwd = params.cwd;
            saveState();
            return reply({
                thread: buildThreadPayload(thread, params.excludeTurns === false),
                model: thread.model ?? "gpt-6.2-sol",
                reasoningEffort: thread.reasoningEffort ?? null,
            });
        }

        case "thread/revert": {
            const thread = state.threads[params.threadId];
            if (!thread) return fail(-32600, `thread not found: ${params.threadId}`);
            const idx = thread.turns.findIndex((t) => t.id === params.beforeTurnId);
            if (idx === -1) return fail(-32600, `turn not found: ${params.beforeTurnId}`);
            thread.turns = thread.turns.slice(0, idx);
            saveState();
            send({ method: "thread/reverted", params: { threadId: thread.id } });
            return reply({
                thread: buildThreadPayload(thread, false),
                turnsBackwardsCursor: null,
                itemsBackwardsCursor: null,
            });
        }

        case "thread/fork": {
            const source = state.threads[params.threadId];
            if (!source) return fail(-32600, `no rollout found for thread id ${params.threadId}`);
            let copiedTurns = [...source.turns];
            if (params.lastTurnId) {
                const idx = copiedTurns.findIndex((t) => t.id === params.lastTurnId);
                if (idx === -1) return fail(-32600, `turn not found: ${params.lastTurnId}`);
                copiedTurns = copiedTurns.slice(0, idx + 1);
            }
            const forkId = `fork-${state.nextThread++}`;
            const forked = {
                ...source,
                id: forkId,
                cwd: params.cwd ?? source.cwd,
                forkedFromId: source.id,
                turns: copiedTurns,
            };
            state.threads[forkId] = forked;
            saveState();
            return reply({
                thread: buildThreadPayload(forked, false),
                model: forked.model ?? "gpt-6.2-sol",
                reasoningEffort: forked.reasoningEffort ?? null,
            });
        }

        case "thread/compact/start": {
            const thread = state.threads[params.threadId];
            if (!thread) return fail(-32600, `thread not found: ${params.threadId}`);
            reply({});
            const compactTurnId = `compact-turn-${state.nextTurn++}`;
            send({
                method: "turn/started",
                params: { threadId: thread.id, turn: { id: compactTurnId } },
            });
            if (process.env.CODEX_TEST_COMPACT_FAIL === "1") {
                send({
                    method: "turn/completed",
                    params: {
                        threadId: thread.id,
                        turn: {
                            id: compactTurnId,
                            status: "failed",
                            error: { message: "Compaction failed upstream" },
                            items: [],
                        },
                    },
                });
                return;
            }
            send({
                method: "item/started",
                params: {
                    threadId: thread.id,
                    turnId: compactTurnId,
                    item: { id: `cc-${compactTurnId}`, type: "contextCompaction" },
                },
            });
            send({
                method: "item/completed",
                params: {
                    threadId: thread.id,
                    turnId: compactTurnId,
                    item: { id: `cc-${compactTurnId}`, type: "contextCompaction" },
                },
            });
            send({
                method: "thread/compacted",
                params: { threadId: thread.id, turnId: compactTurnId },
            });
            send({
                method: "thread/tokenUsage/updated",
                params: {
                    threadId: thread.id,
                    turnId: compactTurnId,
                    tokenUsage: {
                        last: {
                            inputTokens: 50,
                            cachedInputTokens: 20,
                            cacheWriteInputTokens: 0,
                            outputTokens: 15,
                            reasoningOutputTokens: 0,
                            totalTokens: 65,
                        },
                        total: {
                            inputTokens: 50,
                            cachedInputTokens: 20,
                            cacheWriteInputTokens: 0,
                            outputTokens: 15,
                            reasoningOutputTokens: 0,
                            totalTokens: 65,
                        },
                        modelContextWindow: 272000,
                    },
                },
            });
            send({
                method: "turn/completed",
                params: {
                    threadId: thread.id,
                    turn: { id: compactTurnId, status: "completed", error: null, items: [] },
                },
            });
            return;
        }

        case "thread/list": {
            if (process.env.CODEX_TEST_HANG_THREAD_LIST === "1") return;
            let list = Object.values(state.threads);
            if (typeof params.cwd === "string") {
                list = list.filter((t) => t.cwd === params.cwd);
            }
            const start = params.cursor ? Number(params.cursor) : 0;
            const limit = params.limit ?? list.length;
            const slice = list.slice(start, start + limit);
            const nextCursor = start + limit < list.length ? String(start + limit) : null;
            return reply({
                data: slice.map((t) => buildThreadPayload(t, false)),
                nextCursor,
                backwardsCursor: null,
            });
        }

        case "thread/read": {
            if (process.env.CODEX_TEST_HANG_THREAD_READ === "1") return;
            const thread = state.threads[params.threadId];
            if (!thread) return fail(-32600, `thread not found: ${params.threadId}`);
            return reply({ thread: buildThreadPayload(thread, params.includeTurns === true) });
        }

        case "thread/turns/list": {
            if (process.env.CODEX_TEST_UNSUPPORTED_TURNS_LIST === "1") {
                return fail(-32601, "list_turns is not supported yet");
            }
            const thread = state.threads[params.threadId];
            if (!thread) return fail(-32600, `thread not found: ${params.threadId}`);
            // Return summary/notLoaded turns so the adapter exercises `thread/items/list` hydration!
            return reply({
                data: thread.turns.map((turn) => ({
                    id: turn.id,
                    status: turn.status,
                    error: turn.error ?? null,
                    items: [],
                    itemsView: "notLoaded",
                })),
                nextCursor: null,
                backwardsCursor: null,
            });
        }

        case "thread/items/list": {
            const thread = state.threads[params.threadId];
            if (!thread) return fail(-32600, `thread not found: ${params.threadId}`);
            const turns = params.turnId
                ? thread.turns.filter((t) => t.id === params.turnId)
                : thread.turns;
            const entries = turns.flatMap((turn) =>
                (turn.items ?? []).map((item) => ({ turnId: turn.id, item })),
            );
            return reply({ data: entries, nextCursor: null, backwardsCursor: null });
        }

        case "skills/list":
            return reply({
                data: [
                    {
                        cwd: params.cwds?.[0] ?? process.cwd(),
                        skills: state.skills,
                        errors: [],
                    },
                ],
            });

        case "turn/start": {
            const thread = state.threads[params.threadId];
            if (!thread) return fail(-32600, `thread not found: ${params.threadId}`);
            const turnId = `turn-${state.nextTurn++}`;
            activeTurns.set(thread.id, { turnId, onSteer: null, onInterrupt: null });
            reply({ turn: { id: turnId } });
            void runTurn(thread, turnId, params);
            return;
        }

        case "turn/steer": {
            const active = activeTurns.get(params.threadId);
            if (!active || active.turnId !== params.expectedTurnId) {
                return fail(-32600, "No matching active turn to steer.");
            }
            reply({ turnId: active.turnId });
            active.onSteer?.(params.input);
            return;
        }

        case "turn/interrupt": {
            const active = activeTurns.get(params.threadId);
            reply({});
            if (active && active.turnId === params.turnId) {
                active.onInterrupt?.();
            }
            return;
        }

        default:
            return reply({});
    }
});
