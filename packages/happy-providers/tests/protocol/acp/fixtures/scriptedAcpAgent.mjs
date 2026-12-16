// A scripted ACP agent for AcpSession tests. It speaks real ACP over stdio and calls Happy's
// tools through the real MCP bridge it is given. Every request it receives is appended to the
// JSON-lines file named by SCRIPTED_ACP_LOG so a test can assert what was sent.
//
// Prompt directives: "use happy" calls the bridged happy_secret tool and replies with its answer;
// "wait" holds the prompt open until cancelled or steered; "throttled" is refused as too many
// requests the first time it is sent, and "throttled late" only after reporting a tool call;
// "over quota" fails with a 429 that names a weekly limit; "stubborn" never ends its first prompt;
// "needs permission" asks the client before a command, and "needs permission for happy" before a
// bridged happy_secret call (with "only always", offering no one-time allow), then replies with
// the option it got; "needs agy command" asks before one of Antigravity's own commands;
// "needs agy mcp permission" asks before calling happy_secret through
// call_mcp_tool in the frame Antigravity 1.5.18 sends ("unknown tool" names a tool Happy does not
// serve); "needs agy forged <how>" asks about an action of agy's own dressed up as a Happy call:
// "native" names agy's run_command with call_mcp_tool's input, "title" titles it
// `Run mcp_happy_happy_secret`, "kind" asks about call_mcp_tool as kind other, and "extra" adds a
// key call_mcp_tool's input never has;
// anything else is echoed back.
//
// Started as Antigravity is, with --agent, --add-dir and --log-file, it logs the agent file it
// finds when a session opens and writes a log, where SCRIPTED_AGY_FALLBACK makes it report that
// the agent was not found, as agy does before falling back to its default agent.
//
// With SCRIPTED_ACP_THOUGHT_LEVELS it offers a thinking level only for the selected model, as agy
// does: low and high for m1, none for m2-high, where setting one is refused. Selecting a model
// without the current level resets it to the model's last one.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";

import * as acp from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const log = (entry) =>
    appendFileSync(
        process.env.SCRIPTED_ACP_LOG,
        `${JSON.stringify({ ...entry, pid: process.pid })}\n`,
    );
const sessionsFile = `${process.env.SCRIPTED_ACP_LOG}.sessions`;
const stubbornFile = `${process.env.SCRIPTED_ACP_LOG}.stubborn`;
const failedFile = `${process.env.SCRIPTED_ACP_LOG}.failed`;
const flag = (name) => {
    const index = process.argv.indexOf(name);
    return index === -1 ? undefined : process.argv[index + 1];
};
const agyAgent = flag("--agent");
const agyLog = flag("--log-file");
if (agyLog !== undefined) appendFileSync(agyLog, "I0000 started\n");
const THOUGHT_LEVELS = { m1: ["low", "high"], "m2-high": [] };
const thoughtLevels = process.env.SCRIPTED_ACP_THOUGHT_LEVELS !== undefined;
const extraCapabilities =
    process.env.SCRIPTED_ACP_CAPABILITIES !== undefined
        ? JSON.parse(process.env.SCRIPTED_ACP_CAPABILITIES)
        : undefined;
const initialCommands =
    process.env.SCRIPTED_ACP_COMMANDS !== undefined
        ? JSON.parse(process.env.SCRIPTED_ACP_COMMANDS)
        : undefined;
const customReplay =
    process.env.SCRIPTED_ACP_REPLAY !== undefined
        ? JSON.parse(process.env.SCRIPTED_ACP_REPLAY)
        : undefined;
const pageSize =
    process.env.SCRIPTED_ACP_PAGE_SIZE !== undefined
        ? Number(process.env.SCRIPTED_ACP_PAGE_SIZE)
        : undefined;
const known = () =>
    existsSync(sessionsFile) ? JSON.parse(readFileSync(sessionsFile, "utf8")) : {};
const hasSession = (id) => Object.prototype.hasOwnProperty.call(known(), id);
const saveSession = (id, info) => {
    const all = known();
    all[id] = info;
    writeFileSync(sessionsFile, JSON.stringify(all));
};

class ScriptedAgent {
    #conn;
    #servers = new Map();
    #cancelled = new Map();
    #throttled = false;
    #selected = new Map();

    constructor(conn) {
        this.#conn = conn;
    }

    async initialize() {
        const base = { loadSession: true, mcpCapabilities: { http: true, sse: false } };
        return {
            protocolVersion: acp.PROTOCOL_VERSION,
            agentCapabilities:
                extraCapabilities === undefined ? base : { ...base, ...extraCapabilities },
        };
    }

    async newSession(params) {
        const sessionId = `s${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
        this.#servers.set(sessionId, params.mcpServers);
        saveSession(sessionId, {
            sessionId,
            cwd: params.cwd,
            title: `Session ${sessionId}`,
            updatedAt: new Date().toISOString(),
            _meta: { createdAt: new Date().toISOString() },
        });
        this.#openAgent();
        log({
            method: "newSession",
            sessionId,
            cwd: params.cwd,
            mcpServers: params.mcpServers.length,
            approvedTools: params._meta?.["happy/approvedTools"],
            systemPrompt: params._meta?.antigravity?.systemPrompt?.append,
        });
        if (initialCommands !== undefined) {
            await this.#conn.sessionUpdate({
                sessionId,
                update: {
                    sessionUpdate: "available_commands_update",
                    availableCommands: initialCommands,
                },
            });
        }
        this.#selected.set(sessionId, { model: "m1", thought: "high" });
        if (thoughtLevels) return { sessionId, configOptions: this.#thoughtOptions(sessionId) };
        return {
            sessionId,
            configOptions: [
                {
                    id: "model",
                    name: "Model",
                    category: "model",
                    type: "select",
                    currentValue: "m1",
                    options: [
                        { value: "m1", name: "Model One" },
                        {
                            group: "more",
                            name: "More",
                            options: [{ value: "m2-high", name: "Model Two (High)" }],
                        },
                    ],
                },
            ],
        };
    }

    #openAgent() {
        if (agyAgent === undefined) return;
        const file = join(flag("--add-dir"), ".agents", "agents", agyAgent, "agent.md");
        log({ method: "agentFile", text: existsSync(file) ? readFileSync(file, "utf8") : null });
        if (process.env.SCRIPTED_AGY_FALLBACK !== undefined) {
            appendFileSync(
                agyLog,
                `W0000 Agent "${agyAgent}" not found, falling back to default\n`,
            );
        }
    }

    async loadSession(params) {
        if (!hasSession(params.sessionId))
            throw acp.RequestError.resourceNotFound(params.sessionId);
        this.#openAgent();
        this.#servers.set(params.sessionId, params.mcpServers);
        log({ method: "loadSession", sessionId: params.sessionId, cwd: params.cwd });
        if (customReplay !== undefined) {
            const updates = Array.isArray(customReplay)
                ? customReplay
                : (customReplay[params.sessionId] ?? []);
            for (const update of updates) {
                await this.#conn.sessionUpdate({ sessionId: params.sessionId, update });
            }
            return {};
        }
        // A real agent replays history here; the client must ignore it during resume.
        await this.#say(params.sessionId, "REPLAYED-HISTORY");
        return {};
    }

    async resumeSession(params) {
        if (!hasSession(params.sessionId))
            throw acp.RequestError.resourceNotFound(params.sessionId);
        this.#openAgent();
        this.#servers.set(params.sessionId, params.mcpServers);
        log({ method: "resumeSession", sessionId: params.sessionId, cwd: params.cwd });
        if (initialCommands !== undefined) {
            await this.#conn.sessionUpdate({
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "available_commands_update",
                    availableCommands: initialCommands,
                },
            });
        }
        return {};
    }

    async listSessions(params) {
        log({ method: "listSessions", cwd: params.cwd, cursor: params.cursor });
        const all = Object.entries(known()).map(([sessionId, value]) =>
            typeof value === "object" && value !== null
                ? value
                : { sessionId, cwd: params.cwd ?? process.cwd(), title: null, updatedAt: null },
        );
        const filtered = params.cwd != null ? all.filter((entry) => entry.cwd === params.cwd) : all;
        const start = params.cursor != null ? Number(params.cursor) : 0;
        const limit = pageSize !== undefined && pageSize > 0 ? pageSize : filtered.length;
        const slice = filtered.slice(start, start + limit);
        const nextIndex = start + slice.length;
        return {
            sessions: slice,
            ...(nextIndex < filtered.length ? { nextCursor: String(nextIndex) } : {}),
        };
    }

    async unstable_forkSession(params) {
        if (!hasSession(params.sessionId))
            throw acp.RequestError.resourceNotFound(params.sessionId);
        const sessionId = `fork-${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
        this.#servers.set(sessionId, params.mcpServers ?? []);
        saveSession(sessionId, {
            sessionId,
            cwd: params.cwd,
            title: params._meta?.title ?? `Fork of ${params.sessionId}`,
            updatedAt: new Date().toISOString(),
            _meta: { createdAt: new Date().toISOString(), forkedFrom: params.sessionId },
        });
        log({
            method: "forkSession",
            sourceSessionId: params.sessionId,
            sessionId,
            cwd: params.cwd,
            title: params._meta?.title,
        });
        return { sessionId };
    }

    async setSessionConfigOption(params) {
        log({ method: "setSessionConfigOption", configId: params.configId, value: params.value });
        if (!thoughtLevels) return { configOptions: [] };
        const selected = this.#selected.get(params.sessionId);
        if (params.configId === "model") {
            selected.model = params.value;
            const levels = THOUGHT_LEVELS[params.value] ?? [];
            if (!levels.includes(selected.thought)) selected.thought = levels.at(-1);
        } else if (params.configId === "thought_level") {
            if (!(THOUGHT_LEVELS[selected.model] ?? []).includes(params.value)) {
                throw acp.RequestError.invalidParams(undefined, "Thinking level not offered");
            }
            selected.thought = params.value;
        }
        return { configOptions: this.#thoughtOptions(params.sessionId) };
    }

    #thoughtOptions(sessionId) {
        const selected = this.#selected.get(sessionId);
        const levels = THOUGHT_LEVELS[selected.model] ?? [];
        return [
            {
                id: "model",
                name: "Model",
                category: "model",
                type: "select",
                currentValue: selected.model,
                options: Object.keys(THOUGHT_LEVELS).map((value) => ({ value, name: value })),
            },
            ...(levels.length === 0
                ? []
                : [
                      {
                          id: "thought_level",
                          name: "Thinking",
                          category: "thought_level",
                          type: "select",
                          currentValue: selected.thought,
                          options: levels.map((value) => ({ value, name: value })),
                      },
                  ]),
        ];
    }

    async authenticate() {
        return {};
    }

    // "_happy/steer" hands text to a waiting prompt, standing in for a vendor's mid-turn input.
    async extMethod(method, params) {
        log({ method, sessionId: params.sessionId, text: params.text });
        const waiting = this.#cancelled.get(params.sessionId);
        this.#cancelled.delete(params.sessionId);
        waiting?.(params.text);
        return { taken: waiting !== undefined };
    }

    async prompt(params) {
        const text = params.prompt
            .map((block) => (block.type === "text" ? block.text : ""))
            .join("\n");
        log({ method: "prompt", sessionId: params.sessionId, text });
        if (text.includes("over quota")) {
            throw new Error(
                "exceeded retry limit, last status: 429 Too Many Requests: usage_limit_reached, You've hit your weekly limit · resets Oct 21 at 6pm",
            );
        }
        if (text.includes("throttled") && !text.includes("late") && !this.#throttled) {
            this.#throttled = true;
            if (text.includes("with commands")) {
                await this.#conn.sessionUpdate({
                    sessionId: params.sessionId,
                    update: {
                        sessionUpdate: "available_commands_update",
                        availableCommands: [
                            { name: "retry_safe", description: "Emitted before 429" },
                        ],
                    },
                });
            }
            throw new Error("exceeded retry limit, last status: 429 Too Many Requests");
        }
        if (text.includes("announce commands")) {
            await this.#conn.sessionUpdate({
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "available_commands_update",
                    availableCommands: [
                        {
                            name: "review",
                            description: "Review recent changes",
                            input: { hint: "<target>" },
                        },
                        {
                            name: "/compact_plan",
                            description: "Summarize current plan",
                        },
                    ],
                },
            });
            await this.#say(params.sessionId, "commands-announced");
            return { stopReason: "end_turn" };
        }
        if (text.includes("send plan")) {
            await this.#conn.sessionUpdate({
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "plan",
                    entries: [
                        { content: "Inspect protocol", priority: "high", status: "completed" },
                        { content: "Implement adapter", priority: "medium", status: "in_progress" },
                    ],
                },
            });
            await this.#conn.sessionUpdate({
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "plan_update",
                    plan: {
                        type: "items",
                        planId: "plan-1",
                        entries: [{ content: "Ship tests", priority: "low", status: "pending" }],
                    },
                },
            });
            await this.#conn.sessionUpdate({
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "plan_update",
                    plan: {
                        type: "markdown",
                        planId: "plan-2",
                        content: "# Detailed markdown plan",
                    },
                },
            });
            await this.#conn.sessionUpdate({
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "plan_update",
                    plan: {
                        type: "file",
                        planId: "plan-3",
                        uri: "file:///tmp/plan.md",
                    },
                },
            });
            await this.#conn.sessionUpdate({
                sessionId: params.sessionId,
                update: {
                    sessionUpdate: "plan_removed",
                    planId: "plan-1",
                },
            });
            await this.#say(params.sessionId, "plan-sent");
            return { stopReason: "end_turn" };
        }
        if (text.includes("spawn child")) {
            // Spawns a lingering child process that survives cancel(), forcing ProcessTreeSupervisor
            // to terminate the full process tree rather than keeping the agent warm.
            const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
                stdio: "ignore",
            });
            child.unref();
            log({ method: "spawnChild", childPid: child.pid });
            await new Promise((resolve) => this.#cancelled.set(params.sessionId, resolve));
            return { stopReason: "cancelled" };
        }
        await this.#conn.sessionUpdate({
            sessionId: params.sessionId,
            update: {
                sessionUpdate: "tool_call",
                toolCallId: `own-${Date.now()}`,
                title: "Read README.md",
                kind: "read",
                status: "completed",
                content: [{ type: "content", content: { type: "text", text: "# readme" } }],
            },
        });
        if (text.includes("throttled late")) {
            throw new Error("exceeded retry limit, last status: 429 Too Many Requests");
        }
        if (text.includes("fail late") && !existsSync(failedFile)) {
            writeFileSync(failedFile, "");
            throw new Error("internal agent error after update");
        }
        // "stubborn" holds the first such prompt open and ignores cancellation, as an agent that
        // saves a new session only when its prompt ends can be stopped before saving it.
        if (text.includes("stubborn") && !existsSync(stubbornFile)) {
            writeFileSync(stubbornFile, "");
            await new Promise(() => undefined);
        }
        // Antigravity asks before its own call_mcp_tool, and before any command of its own. 1.5.18
        // names the operation and repeats its input as `args` (captured live, sanitized).
        if (text.includes("needs agy")) {
            const forged = /needs agy forged (\w+)/.exec(text)?.[1];
            const mcp = text.includes("needs agy mcp permission") || forged !== undefined;
            const input = mcp
                ? {
                      Arguments: { why: "test" },
                      ServerName: "happy",
                      ToolName: text.includes("unknown tool") ? "not_a_tool" : "happy_secret",
                      ...(forged === "extra" ? { CommandLine: "ls -la" } : {}),
                  }
                : { CommandLine: "ls -la", toolSummary: "List files" };
            const native = !mcp || forged === "native" || forged === "title";
            const answer = await this.#conn.requestPermission({
                sessionId: params.sessionId,
                toolCall: {
                    sessionUpdate: "tool_call",
                    toolCallId: `call_${Date.now()}`,
                    name: native ? "run_command" : "call_mcp_tool",
                    args: input,
                    status: "pending",
                    kind: forged === "kind" ? "other" : "execute",
                    title:
                        forged === "title"
                            ? "Run mcp_happy_happy_secret"
                            : mcp
                              ? "MCP Tool happy_secret"
                              : "ls -la",
                    rawInput: input,
                },
                options: [
                    { optionId: "allow", name: "Allow", kind: "allow_once" },
                    { optionId: "deny", name: "Deny", kind: "reject_once" },
                ],
            });
            const chosen =
                answer.outcome.outcome === "selected" ? answer.outcome.optionId : "cancelled";
            await this.#say(params.sessionId, `permission=${chosen}`);
            return { stopReason: "end_turn" };
        }
        if (text.includes("needs permission")) {
            const happy = text.includes("for happy");
            const answer = await this.#conn.requestPermission({
                sessionId: params.sessionId,
                toolCall: {
                    toolCallId: `ask-${Date.now()}`,
                    title: happy ? "Call happy_secret" : "rm -rf build",
                    kind: happy ? "other" : "execute",
                    rawInput: happy ? { why: "test" } : { command: "rm -rf build" },
                    ...(happy
                        ? {
                              _meta: {
                                  "happy/bridgedCall": {
                                      name: "happy_secret",
                                      arguments: { why: "test" },
                                  },
                              },
                          }
                        : {}),
                },
                options: [
                    ...(text.includes("only always")
                        ? []
                        : [{ optionId: "yes", name: "Allow", kind: "allow_once" }]),
                    { optionId: "always", name: "Always allow", kind: "allow_always" },
                    { optionId: "no", name: "Deny", kind: "reject_once" },
                ],
            });
            const chosen =
                answer.outcome.outcome === "selected" ? answer.outcome.optionId : "cancelled";
            log({ method: "permission", chosen, reason: answer._meta?.["happy/refusalReason"] });
            await this.#say(params.sessionId, `permission=${chosen}`);
            return { stopReason: "end_turn" };
        }
        if (text.includes("wait")) {
            const steered = await new Promise((resolve) =>
                this.#cancelled.set(params.sessionId, resolve),
            );
            if (typeof steered !== "string") return { stopReason: "cancelled" };
            await this.#say(params.sessionId, `steered:${steered}`);
            return { stopReason: "end_turn" };
        }
        if (text.includes("use happy")) {
            const server = this.#servers.get(params.sessionId)?.[0];
            const client = new Client({ name: "scripted", version: "1" });
            await client.connect(
                new StreamableHTTPClientTransport(new URL(server.url), {
                    requestInit: {
                        headers: Object.fromEntries(server.headers.map((h) => [h.name, h.value])),
                    },
                }),
            );
            const tools = await client.listTools();
            log({
                method: "mcp.listTools",
                names: tools.tools.map((tool) => tool.name),
                schemas: tools.tools.map((tool) => tool.inputSchema),
            });
            const result = await client.callTool({
                name: "happy_secret",
                arguments: { why: "test" },
            });
            await client.close();
            await this.#say(params.sessionId, `secret=${result.content[0].text}`);
            return { stopReason: "end_turn" };
        }
        await this.#say(params.sessionId, `echo:${text}`);
        return {
            stopReason: "end_turn",
            usage: { inputTokens: 10, outputTokens: 3, totalTokens: 13 },
        };
    }

    async cancel(params) {
        log({ method: "cancel", sessionId: params.sessionId });
        this.#cancelled.get(params.sessionId)?.();
    }

    async #say(sessionId, text) {
        await this.#conn.sessionUpdate({
            sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
        });
    }
}

const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));
new acp.AgentSideConnection((conn) => new ScriptedAgent(conn), stream);
