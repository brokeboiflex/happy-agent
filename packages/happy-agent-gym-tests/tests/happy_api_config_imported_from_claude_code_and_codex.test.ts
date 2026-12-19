import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createAgentGym, type AgentGym } from "@slopus/happy-agent-gym";
import { afterEach, describe, expect, it } from "vitest";

const running = new Set<AgentGym>();
const homes = new Set<string>();
afterEach(async () => {
    await Promise.all([...running].map((gym) => gym.dispose()));
    running.clear();
    await Promise.all([...homes].map((home) => rm(home, { force: true, recursive: true })));
    homes.clear();
}, 30_000);

const echoServer = fileURLToPath(new URL("./fixtures/echoMcpServer.mjs", import.meta.url));

/** A Claude Code stdio server that really starts: the echo fixture, answering as `label`. */
function echo(label: string) {
    return { command: process.execPath, args: [echoServer, label] };
}

async function put(path: string, content: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, "utf8");
}

/** The newest request of one conversation, leaving out background naming. */
function lastTurn(gym: AgentGym, sessionId = gym.defaultSessionId) {
    return gym.inference.requests.filter((request) => request.sessionId === sessionId).at(-1);
}

function offered(gym: AgentGym, tool: string, sessionId?: string): true | undefined {
    return lastTurn(gym, sessionId)?.tools.some((candidate) => candidate.name === tool) === true
        ? true
        : undefined;
}

/** The conversation's newest request's messages, as one searchable text. */
function messageTexts(gym: AgentGym, sessionId?: string): string {
    return JSON.stringify(lastTurn(gym, sessionId)?.messages ?? []);
}

async function configUpdates(gym: AgentGym, after: string) {
    return (await gym.client.getEvents({ after, limit: 1000 })).events.filter(
        (event) => event.type === "config.updated",
    );
}

describe("configuration imported from Claude Code and Codex", () => {
    it("is read at start, reread by a sync, and outranked by Happy Agent's own", async () => {
        // The daemon's own home, where a person's Claude Code and Codex keep their files.
        const home = await mkdtemp(join(tmpdir(), "gym-config-imports-"));
        homes.add(home);
        await put(
            join(home, ".claude.json"),
            JSON.stringify({
                numStartups: 12,
                mcpServers: {
                    tracker: { type: "stdio", ...echo("tracker") },
                    shared: echo("claude-shared"),
                    events: { type: "sse", url: "http://127.0.0.1:9/sse" },
                },
            }),
        );
        await put(join(home, ".claude", "CLAUDE.md"), "Imported rule one from Claude Code.\n");
        await put(
            join(home, ".claude", "skills", "alpha", "SKILL.md"),
            "---\nname: alpha\ndescription: Alpha.\n---\n",
        );
        await put(
            join(home, ".codex", "config.toml"),
            [
                'model = "gpt-6.1-sol"',
                "[mcp_servers.shared]",
                'command = "codex-shared"',
                "[mcp_servers.paused]",
                'command = "codex-paused"',
                "enabled = false",
            ].join("\n"),
        );
        await put(join(home, ".codex", "AGENTS.md"), "Codex rule that Claude Code's replaces.\n");
        await put(
            join(home, ".codex", "skills", "alpha", "SKILL.md"),
            "---\nname: alpha\ndescription: Alpha again.\n---\n",
        );
        await put(
            join(home, ".codex", "skills", "beta", "SKILL.md"),
            "---\nname: beta\ndescription: Beta.\n---\n",
        );
        // Happy Agent's own global skill of the same name as an imported one.
        await put(
            join(home, ".agents", "skills", "alpha", "SKILL.md"),
            "---\nname: alpha\ndescription: Happy Agent's alpha.\n---\n",
        );

        const gym = await createAgentGym({
            environment: { HOME: home },
            timeoutMs: 30_000,
            inference: () => ({ content: [{ type: "text", text: "Noted." }] }),
        });
        running.add(gym);

        // Read when the daemon started.
        const started = (await gym.client.getConfig()).config;
        expect(started.imports?.instructionsSource).toBe("auto");
        expect(started.imports?.sources.slice(0, 2)).toEqual([
            {
                source: "claude_code",
                label: "Claude Code",
                found: true,
                enabled: true,
                instructionsFile: "CLAUDE.md",
                mcpServers: 2,
                instructions: true,
                skills: 1,
                // Happy Agent's own alpha outranks the one skill Claude Code has.
                skillsImported: 0,
                skipped: [
                    { kind: "mcpServer", name: "events", because: "unsupported" },
                    { kind: "skill", name: "alpha", because: "hermit" },
                ],
                error: null,
            },
            {
                source: "codex",
                label: "Codex",
                found: true,
                enabled: true,
                instructionsFile: "AGENTS.md",
                mcpServers: 1,
                instructions: false,
                skills: 2,
                // Only beta is offered.
                skillsImported: 1,
                skipped: [
                    { kind: "mcpServer", name: "shared", because: "claude_code" },
                    { kind: "instructions", name: "AGENTS.md", because: "claude_code" },
                    { kind: "skill", name: "alpha", because: "hermit" },
                ],
                error: null,
            },
        ]);
        expect(started.imports?.sources.slice(2).every((s) => !s.found && s.error === null)).toBe(
            true,
        );
        expect(started.imports?.applyError).toBeNull();

        // Once the person disables Happy Agent's alpha, agents use Claude Code's, so it is no
        // longer reported skipped.
        const ownAlpha = (await gym.client.listGlobalSkills()).skills.find(
            (skill) => skill.name === "alpha",
        );
        expect(ownAlpha).toBeDefined();
        await gym.client.updateGlobalSkill(
            ownAlpha!.id,
            { enabled: false },
            { ifMatch: ownAlpha!.version },
        );
        const disabled = (await gym.client.getConfig()).config.imports?.sources;
        expect(disabled?.[0]?.skipped).toEqual([
            { kind: "mcpServer", name: "events", because: "unsupported" },
        ]);
        expect(disabled?.[1]?.skipped).toContainEqual({
            kind: "skill",
            name: "alpha",
            because: "claude_code",
        });
        // Claude Code's alpha is offered now; Codex's still only beta.
        expect(disabled?.map((source) => source.skillsImported)).toEqual([1, 1, 0, 0, 0]);
        expect(started.mcpServers).toEqual({
            tracker: { enabled: true, origin: "claude_code", transport: "stdio" },
            shared: { enabled: true, origin: "claude_code", transport: "stdio" },
            paused: { enabled: false, origin: "codex", transport: "stdio" },
        });
        // The global instructions document stays Happy Agent's own.
        expect((await gym.client.getInstructions()).instructions).toBe("");

        // An imported server is a user-wide server, and imported instructions follow the global
        // document in what the model is told.
        await gym.waitUntil(async () => {
            await gym.send("Which tools do you have?");
            return offered(gym, "mcp__tracker__echo");
        }, "the imported tracker server's tool to be offered");
        expect(lastTurn(gym)?.instructions).toContain(
            "# Global instructions imported from Claude Code",
        );
        expect(lastTurn(gym)?.instructions).toContain("Imported rule one from Claude Code.");
        expect(lastTurn(gym)?.instructions).not.toContain("Codex rule");

        // Editing happens in Claude Code; a sync rereads the files.
        await put(join(home, ".claude", "CLAUDE.md"), "Imported rule two from Claude Code.\n");
        await put(
            join(home, ".claude.json"),
            JSON.stringify({
                mcpServers: {
                    tracker: echo("tracker"),
                    shared: echo("claude-shared"),
                    fresh: echo("fresh"),
                },
            }),
        );
        const cursor = (await gym.client.getEvents({ limit: 1 })).latestCursor;
        const synced = await gym.client.syncConfigImports();
        expect(synced.imports.syncedAt).toBeGreaterThanOrEqual(started.imports!.syncedAt);
        expect(synced.imports.sources[0]).toMatchObject({
            source: "claude_code",
            mcpServers: 3,
            instructions: true,
            skipped: [],
        });
        await gym.waitUntil(
            async () => ((await configUpdates(gym, cursor)).length > 0 ? true : undefined),
            "the sync to announce the changed configuration",
        );
        expect((await gym.client.getConfig()).config.mcpServers["fresh"]).toEqual({
            enabled: true,
            origin: "claude_code",
            transport: "stdio",
        });
        // A new agent starts with the new configuration.
        const later = await gym.createSession();
        await gym.waitUntil(async () => {
            await gym.send("Anything new?", { sessionId: later.id });
            return offered(gym, "mcp__fresh__echo", later.id);
        }, "the newly imported server's tool to be offered");
        expect(lastTurn(gym, later.id)?.instructions).toContain(
            "Imported rule two from Claude Code.",
        );
        expect(lastTurn(gym, later.id)?.instructions).not.toContain("Imported rule one");
        // The conversation already under way keeps its prompt and is told what replaced it.
        await gym.send("And here?");
        expect(lastTurn(gym)?.instructions).toContain("Imported rule one from Claude Code.");
        expect(messageTexts(gym)).toContain("Imported rule two from Claude Code.");

        // Syncing unchanged files changes nothing that agents receive.
        const again = await gym.client.syncConfigImports();
        expect(again.imports.sources).toEqual(synced.imports.sources);

        // Happy Agent's own server of the same name wins: a sync reads mcp.toml again, and so
        // does the daemon when it restarts.
        const ownMcpToml = join(
            gym.publicHomePath,
            process.platform === "darwin" ? "Config" : "config",
            "mcp.toml",
        );
        const ownServers = '[mcp_servers.shared]\ncommand = "hermit-shared"\nenabled = false\n';
        await writeFile(ownMcpToml, ownServers, "utf8");
        const shadowed = await gym.client.syncConfigImports();
        expect(shadowed.imports.sources[0]).toMatchObject({
            mcpServers: 2,
            skipped: [{ kind: "mcpServer", name: "shared", because: "hermit" }],
        });
        expect((await gym.client.getConfig()).config.mcpServers["shared"]).toEqual({
            enabled: false,
            origin: "hermit",
            transport: "stdio",
        });
        await gym.restart();
        const restarted = (await gym.client.getConfig()).config;
        expect(restarted.mcpServers["shared"]).toEqual({
            enabled: false,
            origin: "hermit",
            transport: "stdio",
        });
        expect(restarted.imports?.sources[0]).toMatchObject({
            source: "claude_code",
            mcpServers: 2,
            skipped: [{ kind: "mcpServer", name: "shared", because: "hermit" }],
        });
        expect(restarted.imports?.sources[1]?.skipped).toContainEqual({
            kind: "mcpServer",
            name: "shared",
            because: "hermit",
        });
        expect(restarted.imports?.applyError).toBeNull();

        // Happy Agent's own mcp.toml is mid-edit when a sync adds an imported server. The files
        // were read, so the sync still answers, and it says the servers could not be loaded.
        await writeFile(ownMcpToml, '[mcp_servers.shared\ncommand = "hermit-shared"\n', "utf8");
        await put(
            join(home, ".claude.json"),
            JSON.stringify({
                mcpServers: {
                    tracker: echo("tracker"),
                    shared: echo("claude-shared"),
                    fresh: echo("fresh"),
                    later: echo("later"),
                },
            }),
        );
        const invalid = `Hermit couldn't load the imported MCP servers because its own MCP settings file ${ownMcpToml} is invalid. It will try again at the next sync.`;
        const beforeBroken = (await gym.client.getEvents({ limit: 1 })).latestCursor;
        const broken = await gym.client.syncConfigImports();
        expect(broken.imports.applyError).toBe(invalid);
        expect(broken.imports.sources[0]).toMatchObject({ source: "claude_code", mcpServers: 3 });
        await gym.waitUntil(
            async () => ((await configUpdates(gym, beforeBroken)).length > 0 ? true : undefined),
            "the sync to announce that the change could not be put into use",
        );
        expect((await gym.client.getConfig()).config.imports?.applyError).toBe(invalid);

        // Fixing the file and syncing again puts the change into use and clears the error, which
        // is announced too, though the imported files did not change.
        await writeFile(ownMcpToml, ownServers, "utf8");
        const beforeFixed = (await gym.client.getEvents({ limit: 1 })).latestCursor;
        const fixed = await gym.client.syncConfigImports();
        expect(fixed.imports.applyError).toBeNull();
        await gym.waitUntil(
            async () => ((await configUpdates(gym, beforeFixed)).length > 0 ? true : undefined),
            "the sync to announce that the change is in use",
        );
        expect((await gym.client.getConfig()).config.imports?.applyError).toBeNull();
        const afterFix = await gym.createSession();
        await gym.waitUntil(async () => {
            await gym.send("Anything new now?", { sessionId: afterFix.id });
            return offered(gym, "mcp__later__echo", afterFix.id);
        }, "the server added while mcp.toml was invalid to be offered");
        expect(gym.errors).toEqual([]);
    }, 120_000);

    it("shows the MCP servers agents have, whichever route puts them into use", async () => {
        const home = await mkdtemp(join(tmpdir(), "gym-config-imports-"));
        homes.add(home);
        await put(
            join(home, ".claude.json"),
            JSON.stringify({ mcpServers: { tracker: echo("tracker") } }),
        );
        // A conversation told to run a tool, by the request's call ID, calls it once.
        const commands = new Map<string, { callId: string; name: string }>();
        const gym = await createAgentGym({
            environment: { HOME: home },
            timeoutMs: 30_000,
            inference: (request) => {
                const command = commands.get(request.sessionId);
                const asked = JSON.stringify(request.messages.at(-1) ?? {});
                if (command !== undefined && asked.includes(command.callId)) {
                    commands.delete(request.sessionId);
                    return {
                        content: [
                            {
                                type: "tool_call",
                                name: command.name,
                                arguments: { global: true },
                                callId: command.callId,
                            },
                        ],
                    };
                }
                return { content: [{ type: "text", text: "Noted." }] };
            },
        });
        running.add(gym);
        const ownMcpToml = join(
            gym.publicHomePath,
            process.platform === "darwin" ? "Config" : "config",
            "mcp.toml",
        );
        const ownServers = `[mcp_servers.own]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify([echoServer, "own"])}\n`;

        // Only Happy Agent's own mcp.toml changes; a sync reads it, and agents get it too.
        await writeFile(ownMcpToml, ownServers, "utf8");
        const beforeOwn = (await gym.client.getEvents({ limit: 1 })).latestCursor;
        await gym.client.syncConfigImports();
        await gym.waitUntil(
            async () => ((await configUpdates(gym, beforeOwn)).length > 0 ? true : undefined),
            "the sync to announce the changed MCP servers",
        );
        expect((await gym.client.getConfig()).config.mcpServers["own"]).toEqual({
            enabled: true,
            origin: "hermit",
            transport: "stdio",
        });
        const ownSession = await gym.createSession();
        await gym.waitUntil(async () => {
            await gym.send("Which tools do you have?", { sessionId: ownSession.id });
            return offered(gym, "mcp__own__echo", ownSession.id);
        }, "Happy Agent's own new server's tool to be offered");

        // mcp.toml is mid-edit while a sync adds an imported server. The status reports what was
        // read, and the servers shown are the ones agents kept.
        await writeFile(ownMcpToml, "[mcp_servers.own\n", "utf8");
        await put(
            join(home, ".claude.json"),
            JSON.stringify({ mcpServers: { tracker: echo("tracker"), later: echo("later") } }),
        );
        const broken = await gym.client.syncConfigImports();
        expect(broken.imports.applyError).toBe(
            `Hermit couldn't load the imported MCP servers because its own MCP settings file ${ownMcpToml} is invalid. It will try again at the next sync.`,
        );
        expect(broken.imports.sources[0]).toMatchObject({ source: "claude_code", mcpServers: 2 });
        expect((await gym.client.getConfig()).config.mcpServers).toEqual({
            own: { enabled: true, origin: "hermit", transport: "stdio" },
            tracker: { enabled: true, origin: "claude_code", transport: "stdio" },
        });

        // The file is fixed and an agent reloads MCP, without a sync: the change is in use, the
        // error is gone, and clients are told.
        await writeFile(ownMcpToml, ownServers, "utf8");
        const beforeReload = (await gym.client.getEvents({ limit: 1 })).latestCursor;
        const callId = "reload_user_wide_mcp";
        commands.set(gym.defaultSessionId, { callId, name: "reload_mcp_servers" });
        await gym.send(`Please reload the MCP servers, request ${callId}.`, {
            permissionMode: "full_access",
        });
        await gym.waitUntil(
            () => gym.inference.toolResults().find((result) => result.callId === callId),
            "the reload to finish",
        );
        await gym.waitUntil(
            async () => ((await configUpdates(gym, beforeReload)).length > 0 ? true : undefined),
            "the reload to announce that the imported servers are in use",
        );
        const reloaded = (await gym.client.getConfig()).config;
        expect(reloaded.imports?.applyError).toBeNull();
        expect(reloaded.mcpServers["later"]).toEqual({
            enabled: true,
            origin: "claude_code",
            transport: "stdio",
        });
        expect(gym.errors).toEqual([]);
    }, 120_000);

    it("imports everything else when a Codex server names an object property as its variable", async () => {
        // `toString` and `constructor` are properties of every object, not variables. One server
        // naming them used to fail the whole read, at start and at every sync.
        const home = await mkdtemp(join(tmpdir(), "gym-config-imports-"));
        homes.add(home);
        await put(
            join(home, ".claude.json"),
            JSON.stringify({ mcpServers: { tracker: echo("tracker") } }),
        );
        await put(
            join(home, ".codex", "config.toml"),
            [
                "[mcp_servers.inherited]",
                'url = "https://inherited.example/mcp"',
                'env_http_headers = { "X-Foo" = "toString" }',
                "[mcp_servers.named]",
                'command = "codex-named"',
                'env_vars = ["constructor"]',
            ].join("\n"),
        );

        const gym = await createAgentGym({
            environment: { HOME: home },
            timeoutMs: 30_000,
            inference: () => ({ content: [{ type: "text", text: "Noted." }] }),
        });
        running.add(gym);

        const started = (await gym.client.getConfig()).config;
        expect(
            started.imports?.sources.map(({ source, mcpServers, error }) => ({
                source,
                mcpServers,
                error,
            })),
        ).toEqual([
            { source: "claude_code", mcpServers: 1, error: null },
            { source: "codex", mcpServers: 2, error: null },
            { source: "antigravity", mcpServers: 0, error: null },
            { source: "opencode", mcpServers: 0, error: null },
            { source: "grok", mcpServers: 0, error: null },
        ]);
        expect(Object.keys(started.mcpServers).sort()).toEqual(["inherited", "named", "tracker"]);

        const synced = await gym.client.syncConfigImports();
        expect(synced.imports.sources.map((source) => source.mcpServers)).toEqual([1, 2, 0, 0, 0]);
        expect(gym.errors).toEqual([]);
    }, 60_000);
});
