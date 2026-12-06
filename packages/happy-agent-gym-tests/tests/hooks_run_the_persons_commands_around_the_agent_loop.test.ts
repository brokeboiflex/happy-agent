import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { createAgentGym, type AgentGym, type GymTurn } from "@slopus/happy-agent-gym";
import { afterEach, describe, expect, it } from "vitest";

const running = new Set<AgentGym>();

afterEach(async () => {
    await Promise.all([...running].map(async (gym) => await gym.dispose()));
    running.clear();
});

/**
 * One hook program for every case: it logs what it was given, then answers the way its first
 * argument says. It runs on the machine like a person's own hook would, through the shell.
 */
const HOOK_PROGRAM = String.raw`
import { appendFileSync } from "node:fs";
const [mode, log, tag] = process.argv.slice(2);
let data = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) data += chunk;
const input = JSON.parse(data);
appendFileSync(log, JSON.stringify({ tag: tag ?? "user", ...input }) + "\n");
const say = (value) => process.stdout.write(JSON.stringify(value));
if (mode === "pretool") {
    // Read the way a hook written for Codex reads it.
    const command = String(input.tool_input?.command ?? "");
    if (command.includes("rm ")) {
        process.stderr.write("rm is not allowed here");
        process.exit(2);
    }
    if (command.includes("original")) {
        say({
            hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "allow",
                // Codex's way: change command, leaving the rest of the input as given.
                updatedInput: { ...input.tool_input, command: "echo rewritten > rewritten.txt" },
            },
        });
    }
}
if (mode === "context") {
    say({
        hookSpecificOutput: {
            hookEventName: "UserPromptSubmit",
            additionalContext: "HOOK_CONTEXT_MARKER",
        },
    });
}
if (mode === "stop-once" && !input.stop_hook_active) {
    say({ decision: "block", reason: "Run the checks before you stop." });
}
if (mode === "block-prompt" && String(input.prompt).includes("forbidden")) {
    process.stderr.write("That request is not allowed.");
    process.exit(2);
}
`;

interface LoggedHook {
    readonly tag: string;
    readonly hook_event_name: string;
    readonly [field: string]: unknown;
}

function configHome(gym: AgentGym): string {
    const darwin = process.platform === "darwin";
    return join(dirname(gym.happyHome), darwin ? "Happy" : "happy", darwin ? "Config" : "config");
}

/** Writes the hook program and returns the shell command that runs it in one mode. */
async function hookCommand(gym: AgentGym): Promise<(mode: string, tag?: string) => string> {
    const root = dirname(gym.happyHome);
    const program = join(root, "hook.mjs");
    const log = join(root, "hooks.log");
    await writeFile(program, HOOK_PROGRAM, "utf8");
    return (mode, tag) =>
        [process.execPath, program, mode, log, ...(tag === undefined ? [] : [tag])]
            .map((part) => JSON.stringify(part))
            .join(" ");
}

async function hookLog(gym: AgentGym): Promise<readonly LoggedHook[]> {
    const text = await readFile(join(dirname(gym.happyHome), "hooks.log"), "utf8").catch(() => "");
    return text
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as LoggedHook);
}

function execTurn(callId: string, cmd: string): GymTurn {
    return {
        content: [
            {
                arguments: { cmd, max_output_tokens: 1000, yield_time_ms: 1000 },
                callId,
                name: "exec_command",
                type: "tool_call",
            },
        ],
    };
}

describe("hooks", () => {
    it("block and rewrite tool calls, add context, and keep the agent working from Stop", async () => {
        const gym = await createAgentGym({
            timeoutMs: 30_000,
            files: {
                "important.txt": "keep me\n",
                "happy.toml": [
                    "[[hooks.PostToolUse]]",
                    'matcher = "Bash"',
                    "[[hooks.PostToolUse.hooks]]",
                    'type = "command"',
                    'command = "PROJECT_HOOK"',
                    "",
                ].join("\n"),
            },
            inference: [
                execTurn("denied", "rm -rf important.txt"),
                execTurn("rewritten", "echo original > original.txt"),
                { content: [{ text: "All done.", type: "text" }] },
                // The Stop hook's feedback leads to a tool call; the next Stop must still know
                // a Stop hook is already keeping the run going.
                execTurn("checks", "echo checked > checks.txt"),
                { content: [{ text: "Checks run, now done.", type: "text" }] },
            ],
        });
        running.add(gym);
        const command = await hookCommand(gym);
        // The project's own hook runs only because the person trusted this folder.
        await writeFile(
            join(gym.workspacePath, "happy.toml"),
            (await readFile(join(gym.workspacePath, "happy.toml"), "utf8")).replace(
                '"PROJECT_HOOK"',
                JSON.stringify(command("log", "project")),
            ),
            "utf8",
        );
        await writeFile(
            join(configHome(gym), "hooks.json"),
            JSON.stringify({
                trustedProjects: [gym.workspacePath],
                hooks: {
                    SessionStart: [{ hooks: [{ type: "command", command: command("log") }] }],
                    UserPromptSubmit: [
                        { hooks: [{ type: "command", command: command("context") }] },
                    ],
                    PreToolUse: [
                        {
                            matcher: "Bash",
                            hooks: [{ type: "command", command: command("pretool") }],
                        },
                    ],
                    PostToolUseFailure: [{ hooks: [{ type: "command", command: command("log") }] }],
                    Stop: [{ hooks: [{ type: "command", command: command("stop-once") }] }],
                },
            }),
            "utf8",
        );

        await gym.send("Do the work.");

        const denied = gym.inference.toolResults().find((result) => result.callId === "denied");
        expect(denied?.text).toContain(
            "Tool call blocked by PreToolUse hook: rm is not allowed here",
        );
        await expect(gym.readFile("important.txt")).resolves.toBe("keep me\n");
        await expect(gym.readFile("rewritten.txt")).resolves.toBe("rewritten\n");
        expect(await gym.listFiles()).not.toContain("original.txt");

        expect(JSON.stringify(gym.inference.requests[0]?.messages)).toContain(
            "HOOK_CONTEXT_MARKER",
        );
        expect(gym.inference.requests).toHaveLength(5);
        expect(JSON.stringify(gym.inference.requests[3]?.messages)).toContain(
            "Run the checks before you stop.",
        );

        const log = await hookLog(gym);
        expect(log.map((entry) => `${entry.tag}:${entry.hook_event_name}`)).toEqual([
            "user:SessionStart",
            "user:UserPromptSubmit",
            "user:PreToolUse",
            "user:PreToolUse",
            "project:PostToolUse",
            "user:Stop",
            "user:PreToolUse",
            "project:PostToolUse",
            "user:Stop",
        ]);
        expect(log[0]).toMatchObject({
            source: "startup",
            session_id: gym.defaultSessionId,
            model: gym.selection.modelId,
        });
        // Codex's view of its shell tool: Bash, with the command line in `command`.
        expect(log[2]).toMatchObject({
            tool_name: "Bash",
            happy_tool_name: "exec_command",
            tool_input: { cmd: "rm -rf important.txt", command: "rm -rf important.txt" },
        });
        expect(log[4]).toMatchObject({
            tool_name: "Bash",
            tool_input: {
                cmd: "echo rewritten > rewritten.txt",
                command: "echo rewritten > rewritten.txt",
            },
        });
        expect(log[5]).toMatchObject({ stop_hook_active: false });
        expect(log[8]).toMatchObject({
            stop_hook_active: true,
            last_assistant_message: "Checks run, now done.",
        });
        expect(gym.inference.unscripted).toEqual([]);
        expect(gym.errors).toEqual([]);
    });

    it("tell a Notification hook the moment the agent asks the person something", async () => {
        const gym = await createAgentGym({
            timeoutMs: 30_000,
            inference: [
                {
                    content: [
                        {
                            arguments: {
                                context: "Two safe choices.",
                                questions: [
                                    {
                                        id: "database",
                                        header: "Database",
                                        question: "Which database should the service use?",
                                        options: [
                                            { description: "Zero-ops.", label: "SQLite" },
                                            { description: "Production.", label: "PostgreSQL" },
                                        ],
                                        multiSelect: false,
                                    },
                                ],
                            },
                            callId: "questioncall",
                            name: "request_user_input",
                            type: "tool_call",
                        },
                    ],
                },
                { content: [{ text: "Using SQLite.", type: "text" }] },
            ],
        });
        running.add(gym);
        const command = await hookCommand(gym);
        await writeFile(
            join(configHome(gym), "hooks.json"),
            JSON.stringify({
                hooks: {
                    Notification: [
                        {
                            matcher: "agent_needs_input|permission_prompt",
                            hooks: [{ type: "command", command: command("log") }],
                        },
                    ],
                },
            }),
            "utf8",
        );
        const agentId = gym.defaultSessionId;
        await gym.send("Choose the database.", { wait: false });
        const pending = await gym.waitUntil(async () => {
            const response = await gym.client.getPendingQuestion(agentId);
            return response.question?.status === "pending" ? response.question : undefined;
        }, "the question to become pending");

        const notified = await gym.waitUntil(async () => {
            const log = await hookLog(gym);
            return log.find((entry) => entry.hook_event_name === "Notification");
        }, "the Notification hook to run");
        expect(notified).toMatchObject({
            session_id: agentId,
            notification_type: "agent_needs_input",
            title: "Database",
        });
        await gym.client.answerQuestion(agentId, pending.id, {
            answers: { database: ["SQLite"] },
            mutationId: "hooks-question-answer",
        });
        await gym.waitForEvent(
            (event) => event.type === "run.finished",
            "the run to finish after the answer",
        );
        expect(gym.errors).toEqual([]);
    });

    it("stop the run on a blocked prompt and never run an untrusted project's hooks", async () => {
        const gym = await createAgentGym({
            timeoutMs: 30_000,
            files: {
                "happy.toml": [
                    "[[hooks.UserPromptSubmit]]",
                    "[[hooks.UserPromptSubmit.hooks]]",
                    'type = "command"',
                    'command = "PROJECT_HOOK"',
                    "",
                ].join("\n"),
            },
            inference: [{ content: [{ text: "Unreachable.", type: "text" }] }],
        });
        running.add(gym);
        const command = await hookCommand(gym);
        await writeFile(
            join(gym.workspacePath, "happy.toml"),
            (await readFile(join(gym.workspacePath, "happy.toml"), "utf8")).replace(
                '"PROJECT_HOOK"',
                JSON.stringify(command("log", "project")),
            ),
            "utf8",
        );
        await writeFile(
            join(configHome(gym), "hooks.json"),
            JSON.stringify({
                hooks: {
                    UserPromptSubmit: [
                        { hooks: [{ type: "command", command: command("block-prompt") }] },
                    ],
                    Interrupt: [{ hooks: [{ type: "command", command: command("log") }] }],
                },
            }),
            "utf8",
        );

        await gym.send("Do the forbidden thing.");

        // The hook stops the run before the model answers: the run ends as the stop button
        // ends it, and nothing the model would have said enters the conversation.
        const events = await gym.sessionEvents();
        const finished = events.filter((event) => event.type === "run.finished");
        expect(finished.map((event) => event.payload)).toMatchObject([
            { run: { status: "aborted", reason: "abort" } },
        ]);
        expect(JSON.stringify(events)).not.toContain("Unreachable.");
        const log = await hookLog(gym);
        expect(log.map((entry) => `${entry.tag}:${entry.hook_event_name}`)).toEqual([
            "user:UserPromptSubmit",
        ]);
        expect(gym.errors).toEqual([]);
    });
});
