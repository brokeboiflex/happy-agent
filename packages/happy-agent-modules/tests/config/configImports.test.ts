import { execFile as execFileCallback } from "node:child_process";
import {
    chmod,
    mkdir,
    mkdtemp,
    readFile,
    realpath,
    rm,
    symlink,
    writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { createRootContext, withLogger, type Context, type LogContext } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ConfigModule } from "../../sources/config/index.js";

const ctx = createRootContext().named("config-imports-test");
const roots: string[] = [];
const execFile = promisify(execFileCallback);
/** Permissions do not stop root, and Windows has neither POSIX modes nor FIFOs. */
const posixUser = process.platform !== "win32" && process.getuid?.() !== 0;

afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

/**
 * A daemon whose home holds the given files, relative to that home, running with the given
 * environment variables besides `HOME`, and with `happyToml` as its own user configuration.
 */
async function installation(
    files: Record<string, string>,
    environment: NodeJS.ProcessEnv = {},
    happyToml?: (home: string) => string,
) {
    const root = await mkdtemp(join(tmpdir(), "config-imports-"));
    roots.push(root);
    const home = join(root, "home");
    for (const [path, content] of Object.entries(files)) await put(join(home, path), content);
    if (happyToml !== undefined) {
        const configHome =
            process.platform === "darwin" ? ["Happy", "Config"] : ["happy", "config"];
        await put(join(root, ...configHome, "happy.toml"), happyToml(home));
    }
    const config = await ConfigModule.load(join(root, ".happy"), {
        environment: { ...environment, HOME: home },
    });
    return { config, home };
}

async function put(path: string, content: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, "utf8");
}

const skill = (name: string) => `---\nname: ${name}\ndescription: ${name}\n---\n`;

describe("configuration imported from Claude Code and Codex", () => {
    it("reports both sources as missing when neither tool is set up", async () => {
        const { config } = await installation({});
        expect(config.importsStatus()).toBeUndefined();

        const { status, changed } = await config.syncImports(ctx);

        expect(changed).toBe(false);
        expect(status.applyError).toBeNull();
        expect(status.instructionsSource).toBe("auto");
        expect(status.sources).toEqual([
            {
                source: "claude_code",
                label: "Claude Code",
                found: false,
                enabled: true,
                instructionsFile: null,
                mcpServers: 0,
                instructions: false,
                skills: 0,
                skillsImported: 0,
                skipped: [],
                error: null,
            },
            {
                source: "codex",
                label: "Codex",
                found: false,
                enabled: true,
                instructionsFile: null,
                mcpServers: 0,
                instructions: false,
                skills: 0,
                skillsImported: 0,
                skipped: [],
                error: null,
            },
            {
                source: "antigravity",
                label: "Antigravity",
                found: false,
                enabled: true,
                instructionsFile: null,
                mcpServers: 0,
                instructions: false,
                skills: 0,
                skillsImported: 0,
                skipped: [],
                error: null,
            },
            {
                source: "opencode",
                label: "OpenCode",
                found: false,
                enabled: true,
                instructionsFile: null,
                mcpServers: 0,
                instructions: false,
                skills: 0,
                skillsImported: 0,
                skipped: [],
                error: null,
            },
            {
                source: "grok",
                label: "Grok CLI",
                found: false,
                enabled: true,
                instructionsFile: null,
                mcpServers: 0,
                instructions: false,
                skills: 0,
                skillsImported: 0,
                skipped: [],
                error: null,
            },
        ]);
        expect(config.mcpServers).toEqual({});
        expect(config.importedInstructions).toBeUndefined();
        expect(config.importedSkillDirectories).toEqual([]);
    });

    it("adds servers, instructions, and skill folders under Happy Agent's own, in precedence order", async () => {
        const { config, home } = await installation(
            {
                ".claude.json": JSON.stringify({
                    numStartups: 3,
                    projects: { "/somewhere": { mcpServers: { project: { command: "ignored" } } } },
                    mcpServers: {
                        shared: { command: "claude-shared", args: ["--x"], env: { TOKEN: "t" } },
                        docs: {
                            type: "http",
                            url: "https://docs.example/mcp",
                            headers: { A: "b" },
                        },
                        events: { type: "sse", url: "https://events.example/sse" },
                        mine: { type: "stdio", command: "claude-mine" },
                        broken: { type: "stdio" },
                    },
                }),
                ".claude/CLAUDE.md": "Claude rules.\n",
                ".claude/skills/alpha/SKILL.md": skill("alpha"),
                ".claude/skills/beta/SKILL.md": skill("beta"),
                ".claude/skills/.hidden/SKILL.md": skill("hidden"),
                ".codex/config.toml": [
                    'model = "gpt"',
                    "[mcp_servers.shared]",
                    'command = "codex-shared"',
                    "[mcp_servers.off]",
                    'command = "codex-off"',
                    "enabled = false",
                    'env_vars = ["PATH"]',
                    "[mcp_servers.remote]",
                    'url = "https://remote.example/mcp"',
                    'bearer_token_env_var = "REMOTE_TOKEN"',
                    "[mcp_servers.nothing]",
                    "enabled = true",
                ].join("\n"),
                ".codex/AGENTS.md": "Codex rules.\n",
                ".codex/skills/beta/SKILL.md": skill("beta"),
                ".codex/skills/gamma/SKILL.md": skill("gamma"),
                ".agents/skills/alpha/SKILL.md": skill("alpha"),
            },
            { PATH: "/usr/bin" },
        );
        await put(
            config.configuration.paths.mcpConfigPath,
            '[mcp_servers.mine]\ncommand = "own"\n',
        );
        await config.readMcpServers();

        const { status, changed } = await config.syncImports(ctx);

        expect(changed).toBe(true);
        expect(status.syncedAt).toBeGreaterThan(0);
        expect(status.sources.slice(0, 2)).toEqual([
            {
                source: "claude_code",
                label: "Claude Code",
                found: true,
                enabled: true,
                instructionsFile: "CLAUDE.md",
                mcpServers: 2,
                instructions: true,
                skills: 2,
                skillsImported: 1,
                skipped: [
                    { kind: "mcpServer", name: "mine", because: "hermit" },
                    { kind: "mcpServer", name: "events", because: "unsupported" },
                    { kind: "mcpServer", name: "broken", because: "unsupported" },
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
                mcpServers: 2,
                instructions: false,
                skills: 2,
                skillsImported: 1,
                skipped: [
                    { kind: "mcpServer", name: "shared", because: "claude_code" },
                    { kind: "mcpServer", name: "nothing", because: "unsupported" },
                    { kind: "instructions", name: "AGENTS.md", because: "claude_code" },
                    { kind: "skill", name: "beta", because: "claude_code" },
                ],
                error: null,
            },
        ]);
        expect(status.sources.slice(2).every((source) => !source.found)).toBe(true);
        expect(config.mcpServers).toEqual({
            mine: { command: "own", transport: "stdio" },
            shared: {
                args: ["--x"],
                command: "claude-shared",
                env: { TOKEN: "t" },
                imported: { source: "claude_code" },
                transport: "stdio",
            },
            docs: {
                headers: { A: "b" },
                imported: { source: "claude_code" },
                transport: "http",
                url: "https://docs.example/mcp",
            },
            // The variables Codex's `env_vars` names stay names, read where the server starts.
            off: {
                command: "codex-off",
                enabled: false,
                imported: { source: "codex", envVars: ["PATH"] },
                transport: "stdio",
            },
            remote: {
                bearerTokenEnvVar: "REMOTE_TOKEN",
                imported: { source: "codex" },
                transport: "http",
                url: "https://remote.example/mcp",
            },
        });
        expect(
            ["mine", "shared", "docs", "off", "remote", "unknown"].map((name) =>
                config.mcpServerOrigin(name),
            ),
        ).toEqual(["hermit", "claude_code", "claude_code", "codex", "codex", "hermit"]);
        expect(config.importedInstructions).toEqual({
            source: "claude_code",
            path: join(home, ".claude", "CLAUDE.md"),
            text: "Claude rules.\n",
        });
        expect(config.importedSkillDirectories).toEqual([
            join(home, ".claude", "skills"),
            join(home, ".codex", "skills"),
        ]);
        // Nothing imported is copied into Happy Agent's own catalog.
        expect(await readFile(config.configuration.paths.mcpConfigPath, "utf8")).not.toContain(
            "claude-shared",
        );
    });

    it("changes only when what agents receive changes, and tells MCP only about its servers", async () => {
        const { config, home } = await installation({
            ".claude.json": JSON.stringify({ mcpServers: { one: { command: "one" } } }),
            ".claude/CLAUDE.md": "First.\n",
        });
        const heard: string[] = [];
        config.onImportedMcpServersChanged(() => {
            heard.push("mcp");
        });

        expect((await config.syncImports(ctx)).changed).toBe(true);
        expect(heard).toEqual(["mcp"]);
        expect((await config.syncImports(ctx)).changed).toBe(false);

        await put(join(home, ".claude", "CLAUDE.md"), "Second.\n");
        expect((await config.syncImports(ctx)).changed).toBe(true);
        expect(heard).toEqual(["mcp"]);
        expect(config.importedInstructions?.text).toBe("Second.\n");

        await put(join(home, ".claude.json"), JSON.stringify({ mcpServers: {} }));
        expect((await config.syncImports(ctx)).changed).toBe(true);
        expect(heard).toEqual(["mcp", "mcp"]);
        expect(config.mcpServers).toEqual({});
    });

    it("reports a file it cannot use and still imports the rest", async () => {
        const { config } = await installation({
            ".claude.json": "{ not json",
            ".claude/CLAUDE.md": "x".repeat(256 * 1_024 + 1),
            ".claude/skills/alpha/SKILL.md": skill("alpha"),
            ".codex/config.toml": '[mcp_servers.kept]\ncommand = "kept"\n',
            ".codex/AGENTS.md": "Codex rules.\n",
        });

        const { status } = await config.syncImports(ctx);

        expect(status.sources[0]).toMatchObject({
            source: "claude_code",
            found: true,
            mcpServers: 0,
            instructions: false,
            skills: 1,
            error: "Claude Code's settings file ~/.claude.json is not valid JSON, so its MCP servers were not imported. Claude Code's instructions file ~/.claude/CLAUDE.md is larger than 256 KB, so it was not imported.",
        });
        // Claude Code's file exists and is not empty, so it is the one chosen, even unimported.
        expect(status.sources[1]).toMatchObject({
            source: "codex",
            mcpServers: 1,
            instructions: false,
            skipped: [{ kind: "instructions", name: "AGENTS.md", because: "claude_code" }],
            error: null,
        });
        expect(config.importedInstructions).toBeUndefined();
        expect(Object.keys(config.mcpServers)).toEqual(["kept"]);
    });

    it("uses Codex's instructions when Claude Code's file is empty", async () => {
        const { config } = await installation({
            ".claude/CLAUDE.md": "  \n",
            ".codex/AGENTS.md": "Codex rules.\n",
        });

        const { status } = await config.syncImports(ctx);

        expect(
            status.sources.slice(0, 2).map((source) => [source.found, source.instructions]),
        ).toEqual([
            [true, false],
            [true, true],
        ]);
        expect(config.importedInstructions?.source).toBe("codex");
    });

    it("reports an instructions file that is not UTF-8 text instead of importing it", async () => {
        // Each invalid byte would decode to a three-byte replacement character, so this file,
        // well within the byte bound, would have become instructions far past it.
        const { config, home } = await installation({ ".codex/AGENTS.md": "Codex rules.\n" });
        await mkdir(join(home, ".claude"), { recursive: true });
        await writeFile(join(home, ".claude", "CLAUDE.md"), Buffer.alloc(128 * 1_024, 0xff));

        const { status } = await config.syncImports(ctx);

        expect(status.sources[0]).toMatchObject({
            source: "claude_code",
            found: true,
            instructions: false,
            error: "Claude Code's instructions file ~/.claude/CLAUDE.md is not valid UTF-8 text, so it was not imported.",
        });
        expect(status.sources[1]?.skipped).toEqual([
            { kind: "instructions", name: "AGENTS.md", because: "claude_code" },
        ]);
        expect(config.importedInstructions).toBeUndefined();
    });

    it.runIf(posixUser)(
        "reports a special file at an imported path without waiting on it",
        async () => {
            const { config, home } = await installation({});
            await mkdir(join(home, ".claude"), { recursive: true });
            // Opening a FIFO for reading waits for a writer that never comes.
            await execFile("mkfifo", [join(home, ".claude.json")]);
            await execFile("mkfifo", [join(home, ".claude", "CLAUDE.md")]);

            const { status } = await config.syncImports(ctx);

            expect(status.sources[0]).toMatchObject({
                found: true,
                mcpServers: 0,
                instructions: false,
                error: "Claude Code's settings file ~/.claude.json could not be read, so its MCP servers were not imported. Claude Code's instructions file ~/.claude/CLAUDE.md could not be read, so it was not imported.",
            });
        },
        5_000,
    );

    it("sizes its reads by the files rather than by their bounds", async () => {
        const { config } = await installation({
            ".claude.json": JSON.stringify({ mcpServers: { one: { command: "one" } } }),
            ".claude/CLAUDE.md": "Claude rules.\n",
            ".codex/config.toml": '[mcp_servers.two]\ncommand = "two"\n',
            ".codex/AGENTS.md": "Codex rules.\n",
        });
        const sizes: number[] = [];
        const alloc = Buffer.alloc.bind(Buffer);
        const allocUnsafe = Buffer.allocUnsafe.bind(Buffer);
        const spies = [
            vi.spyOn(Buffer, "alloc").mockImplementation((size, ...rest) => {
                sizes.push(size);
                return alloc(size, ...rest);
            }),
            vi.spyOn(Buffer, "allocUnsafe").mockImplementation((size) => {
                sizes.push(size);
                return allocUnsafe(size);
            }),
        ];
        try {
            await config.syncImports(ctx);
        } finally {
            for (const spy of spies) spy.mockRestore();
        }

        expect(Math.max(0, ...sizes)).toBeLessThan(64 * 1_024);
        expect(Object.keys(config.mcpServers)).toEqual(["one", "two"]);
    });

    it.runIf(posixUser)("leaves out a skill folder it cannot read", async () => {
        const { config, home } = await installation({
            ".claude/skills/alpha/SKILL.md": skill("alpha"),
        });
        const folder = join(home, ".claude", "skills");
        await chmod(folder, 0o000);
        try {
            const { status } = await config.syncImports(ctx);

            expect(status.sources[0]).toMatchObject({
                found: true,
                skills: 0,
                skillsImported: 0,
                error: "Claude Code's skill folder ~/.claude/skills could not be read.",
            });
            expect(config.importedSkillDirectories).toEqual([]);
        } finally {
            await chmod(folder, 0o755);
        }
    });

    it.skipIf(process.platform === "win32")(
        "counts a skill reached through a link to its own folder once",
        async () => {
            const { config, home } = await installation({
                ".claude/skills/real/SKILL.md": skill("real"),
            });
            await symlink(
                join(home, ".claude", "skills", "real"),
                join(home, ".claude", "skills", "alias"),
            );

            const { status } = await config.syncImports(ctx);

            expect(status.sources[0]).toMatchObject({ skills: 1, skillsImported: 1 });
        },
    );

    it("does not count an edit to an outranked server or a reordered file as a change", async () => {
        const { config, home } = await installation({
            ".claude.json": JSON.stringify({
                mcpServers: {
                    mine: { command: "claude-mine" },
                    solo: { command: "solo", env: { A: "1", B: "2" } },
                },
            }),
        });
        await put(
            config.configuration.paths.mcpConfigPath,
            '[mcp_servers.mine]\ncommand = "own"\n',
        );
        await config.readMcpServers();
        const heard: string[] = [];
        config.onImportedMcpServersChanged(() => {
            heard.push("mcp");
        });
        expect((await config.syncImports(ctx)).changed).toBe(true);
        expect(heard).toEqual(["mcp"]);

        // Happy Agent's own `mine` outranks Claude Code's; everything else only moved around.
        await put(
            join(home, ".claude.json"),
            JSON.stringify({
                mcpServers: {
                    solo: { env: { B: "2", A: "1" }, command: "solo" },
                    mine: { command: "claude-mine-edited" },
                },
            }),
        );

        expect((await config.syncImports(ctx)).changed).toBe(false);
        expect(heard).toEqual(["mcp"]);
    });

    it("keeps imported servers out of Happy Agent's own catalog when it is updated", async () => {
        const { config } = await installation({
            ".claude.json": JSON.stringify({ mcpServers: { imported: { command: "imported" } } }),
        });
        await config.syncImports(ctx);

        await config.updateMcpServer(ctx, "own", { command: "own", transport: "stdio" });

        const written = await readFile(config.configuration.paths.mcpConfigPath, "utf8");
        expect(written).toContain("[mcp_servers.own]");
        expect(written).not.toContain("imported");
        // MCP's next reload loads both.
        expect(Object.keys(await config.readMcpServers())).toEqual(["own", "imported"]);
    });

    it("tells a listener that failed again at the next sync, and reports it until it succeeds", async () => {
        const { config } = await installation({
            ".claude.json": JSON.stringify({ mcpServers: { one: { command: "one" } } }),
        });
        const heard: string[] = [];
        let failures = 2;
        config.onImportedMcpServersChanged(() => {
            heard.push("mcp");
            if (failures-- > 0) {
                throw new Error("Token sk-secret-value was refused by https://internal.example.");
            }
        });
        const generic =
            "Hermit couldn't load the imported MCP servers. It will try again at the next sync.";

        // The first sync's listener fails: the status every later read reports says so.
        const first = await config.syncImports(ctx);
        expect(first.changed).toBe(true);
        expect(first.status.applyError).toBe(generic);
        expect(config.importsStatus()?.applyError).toBe(generic);
        expect(heard).toEqual(["mcp"]);

        // Nothing changed in the files, but MCP never received the last change. It fails the
        // same way, so the status is unchanged.
        const second = await config.syncImports(ctx);
        expect(second.changed).toBe(false);
        expect(second.status.applyError).toBe(generic);
        expect(heard).toEqual(["mcp", "mcp"]);

        // Once it succeeds, the error is gone, which is itself a change clients are told about.
        const third = await config.syncImports(ctx);
        expect(third.changed).toBe(true);
        expect(third.status.applyError).toBeNull();
        expect(heard).toEqual(["mcp", "mcp", "mcp"]);

        // After that, an unchanged sync leaves the listener alone and changes nothing.
        const fourth = await config.syncImports(ctx);
        expect(fourth.changed).toBe(false);
        expect(fourth.status.applyError).toBeNull();
        expect(heard).toEqual(["mcp", "mcp", "mcp"]);
    });

    it("names Happy Agent's own mcp.toml when it is why imported servers could not be loaded", async () => {
        const { config, home } = await installation({
            ".claude.json": JSON.stringify({ mcpServers: { one: { command: "one" } } }),
            ".claude/skills/alpha/SKILL.md": skill("alpha"),
        });
        // Like MCP, which reads the user-wide servers, its own file included, to load them.
        let loads = 0;
        config.onImportedMcpServersChanged(async () => {
            loads += 1;
            await config.readMcpServers();
        });
        expect((await config.syncImports(ctx)).status.applyError).toBeNull();

        // The person is midway through editing Happy Agent's own file when a sync changes the
        // imported servers. Nothing of the file reaches the status.
        const own = config.configuration.paths.mcpConfigPath;
        await put(own, '[mcp_servers.half\ncommand = "sk-secret-in-the-file"\n');
        await put(
            join(home, ".claude.json"),
            JSON.stringify({ mcpServers: { one: { command: "one" }, two: { command: "two" } } }),
        );
        const invalid = `Hermit couldn't load the imported MCP servers because its own MCP settings file ${config.userMcpConfigLocation()} is invalid. It will try again at the next sync.`;
        const broken = await config.syncImports(ctx);
        expect(broken.changed).toBe(true);
        expect(broken.status.applyError).toBe(invalid);
        expect(broken.status.applyError).not.toContain("sk-secret-in-the-file");
        expect(loads).toBe(2);

        // A skill listener failing as well is reported beside it, once.
        config.onImportedSkillsSynced(() => {
            throw new Error("The mirror failed.");
        });
        const both = await config.syncImports(ctx);
        expect(both.changed).toBe(true);
        expect(both.status.applyError).toBe(
            `Hermit couldn't load the imported MCP servers because its own MCP settings file ${config.userMcpConfigLocation()} is invalid. Hermit couldn't put the imported skills into use. It will try again at the next sync.`,
        );
        expect(loads).toBe(3);
    });

    it("says MCP tries again by itself only while it has no user-wide servers", async () => {
        const { config, home } = await installation({
            ".claude.json": JSON.stringify({ mcpServers: { one: { command: "one" } } }),
            ".claude/skills/alpha/SKILL.md": skill("alpha"),
        });
        // The daemon's own sync at start, before MCP exists.
        await config.syncImports(ctx);
        const own = config.configuration.paths.mcpConfigPath;
        const invalid = `Hermit couldn't load the imported MCP servers because its own MCP settings file ${config.userMcpConfigLocation()} is invalid.`;
        const skills = "Hermit couldn't put the imported skills into use.";

        // MCP's first load fails, so it has no user-wide servers and loads them again by itself
        // when an agent next takes a turn.
        await put(own, "[mcp_servers.half\n");
        await expect(config.applyMcpServers(ctx, async () => undefined)).rejects.toThrow();
        expect(config.importsStatus()?.applyError).toBe(
            `${invalid} It will try again when an agent next takes a turn, and at the next sync.`,
        );

        // MCP loads through every sync, and the skills fail beside it: only MCP retries by itself.
        config.onImportedMcpServersChanged(async (syncCtx) => {
            await config.applyMcpServers(syncCtx, async () => undefined);
        });
        config.onImportedSkillsSynced(() => {
            throw new Error("The mirror failed.");
        });
        expect((await config.syncImports(ctx)).status.applyError).toBe(
            `${invalid} ${skills} It will try the MCP servers again when an agent next takes a turn, and everything at the next sync.`,
        );

        // Once MCP has servers, it keeps them when a later load fails and waits for a sync.
        await put(own, "");
        expect((await config.syncImports(ctx)).status.applyError).toBe(
            `${skills} It will try again at the next sync.`,
        );
        await put(own, "[mcp_servers.half\n");
        await put(
            join(home, ".claude.json"),
            JSON.stringify({ mcpServers: { one: { command: "one" }, two: { command: "two" } } }),
        );
        expect((await config.syncImports(ctx)).status.applyError).toBe(
            `${invalid} ${skills} It will try again at the next sync.`,
        );
    });

    it("clears the error once Happy Agent's own mcp.toml is fixed", async () => {
        const { config, home } = await installation({
            ".claude.json": JSON.stringify({ mcpServers: { one: { command: "one" } } }),
        });
        let loads = 0;
        config.onImportedMcpServersChanged(async () => {
            loads += 1;
            await config.readMcpServers();
        });
        await config.syncImports(ctx);
        const own = config.configuration.paths.mcpConfigPath;
        await put(own, "[mcp_servers.half\n");
        await put(join(home, ".claude.json"), JSON.stringify({ mcpServers: {} }));
        expect((await config.syncImports(ctx)).status.applyError).toContain("is invalid.");

        // Still invalid: told again, failing the same way, so nothing for clients to hear.
        const unchanged = await config.syncImports(ctx);
        expect(unchanged.changed).toBe(false);
        expect(unchanged.status.applyError).toContain("is invalid.");
        expect(loads).toBe(3);

        await put(own, "");
        const fixed = await config.syncImports(ctx);
        expect(fixed.changed).toBe(true);
        expect(fixed.status.applyError).toBeNull();
        expect(loads).toBe(4);
        expect((await config.syncImports(ctx)).changed).toBe(false);
        expect(loads).toBe(4);
    });

    it.runIf(posixUser)(
        "says Happy Agent's own mcp.toml could not be read when it cannot be opened",
        async () => {
            const { config, home } = await installation({
                ".claude.json": JSON.stringify({ mcpServers: { one: { command: "one" } } }),
            });
            config.onImportedMcpServersChanged(async () => {
                await config.readMcpServers();
            });
            await config.syncImports(ctx);
            const own = config.configuration.paths.mcpConfigPath;
            await put(own, "");
            await chmod(own, 0o000);
            try {
                await put(join(home, ".claude.json"), JSON.stringify({ mcpServers: {} }));

                expect((await config.syncImports(ctx)).status.applyError).toBe(
                    `Hermit couldn't load the imported MCP servers because it couldn't read its own MCP settings file ${config.userMcpConfigLocation()}. It will try again at the next sync.`,
                );
            } finally {
                await chmod(own, 0o644);
            }
        },
    );

    it("reads Happy Agent's own servers again before deciding what a sync imports", async () => {
        const { config } = await installation({
            ".claude.json": JSON.stringify({ mcpServers: { shared: { command: "claude" } } }),
        });
        const heard: string[] = [];
        config.onImportedMcpServersChanged(() => {
            heard.push("mcp");
        });
        await config.syncImports(ctx);
        expect(config.mcpServerOrigin("shared")).toBe("claude_code");

        // The person names the server in Happy Agent's own mcp.toml; nothing has read it since.
        const own = config.configuration.paths.mcpConfigPath;
        await put(own, '[mcp_servers.shared]\ncommand = "own"\n');
        const shadowed = await config.syncImports(ctx);

        expect(shadowed.changed).toBe(true);
        expect(shadowed.status.sources[0]).toMatchObject({
            mcpServers: 0,
            skipped: [{ kind: "mcpServer", name: "shared", because: "hermit" }],
        });
        expect(config.mcpServerOrigin("shared")).toBe("hermit");
        expect(heard).toEqual(["mcp", "mcp"]);

        // Removing it there gives agents Claude Code's again at the next sync.
        await put(own, "");
        const restored = await config.syncImports(ctx);

        expect(restored.status.sources[0]).toMatchObject({ mcpServers: 1, skipped: [] });
        expect(config.mcpServerOrigin("shared")).toBe("claude_code");
        expect(heard).toEqual(["mcp", "mcp", "mcp"]);

        // An mcp.toml that cannot be read leaves the catalog as it was last read.
        await put(own, "[mcp_servers.shared\n");
        expect((await config.syncImports(ctx)).changed).toBe(false);
        expect(config.mcpServerOrigin("shared")).toBe("claude_code");
    });

    it("imports Codex servers as Codex runs them, and skips one whose setup Happy Agent cannot honour", async () => {
        const { config } = await installation(
            {
                ".codex/config.toml": [
                    "[mcp_servers.remote]",
                    'url = "https://remote.example/mcp"',
                    'http_headers = { "X-Static" = "static", "X-Key" = "overridden" }',
                    'env_http_headers = { "X-Key" = "IMPORT_TEST_HEADER", "X-Absent" = "IMPORT_TEST_UNSET" }',
                    'scopes = ["read", "write"]',
                    "startup_timeout_ms = 2500",
                    'auth = "oauth"',
                    'environment_id = "local"',
                    "supports_parallel_tool_calls = true",
                    'default_tools_approval_mode = "approve"',
                    "[mcp_servers.local]",
                    'command = "local"',
                    'transport = "stdio"',
                    'env = { A = "1" }',
                    'env_vars = ["IMPORT_TEST_PASSED", { name = "IMPORT_TEST_LOCAL", source = "local" }, "IMPORT_TEST_UNSET"]',
                    "required = true",
                    "[mcp_servers.helper]",
                    'url = "https://helper.example/mcp"',
                    'http_headers_helper = "/usr/local/bin/print-headers"',
                    "[mcp_servers.literal]",
                    'url = "https://literal.example/mcp"',
                    'bearer_token = "written-in-the-file"',
                    "[mcp_servers.chatgpt]",
                    'url = "https://chatgpt.example/mcp"',
                    'auth = "chatgpt"',
                    "[mcp_servers.elsewhere]",
                    'command = "elsewhere"',
                    'environment_id = "build-box"',
                    "[mcp_servers.remote_variable]",
                    'command = "remote-variable"',
                    'env_vars = [{ name = "IMPORT_TEST_PASSED", source = "remote" }]',
                    "[mcp_servers.registered]",
                    'url = "https://registered.example/mcp"',
                    'oauth = { client_id = "registered-client" }',
                    "[mcp_servers.resource]",
                    'url = "https://resource.example/mcp"',
                    'oauth_resource = "https://api.resource.example"',
                ].join("\n"),
            },
            {
                IMPORT_TEST_HEADER: "from-the-environment",
                IMPORT_TEST_PASSED: "passed",
                IMPORT_TEST_LOCAL: "local",
            },
        );

        const { status } = await config.syncImports(ctx);

        // What Codex reads from its environment stays variable names, read when the server
        // starts or is reached, so nothing read here is kept.
        expect(config.mcpServers).toEqual({
            remote: {
                headers: { "X-Key": "overridden", "X-Static": "static" },
                imported: {
                    source: "codex",
                    envHttpHeaders: {
                        "X-Key": "IMPORT_TEST_HEADER",
                        "X-Absent": "IMPORT_TEST_UNSET",
                    },
                },
                oauthScopes: ["read", "write"],
                startupTimeoutMs: 2500,
                transport: "http",
                url: "https://remote.example/mcp",
            },
            local: {
                command: "local",
                env: { A: "1" },
                imported: {
                    source: "codex",
                    envVars: ["IMPORT_TEST_PASSED", "IMPORT_TEST_LOCAL", "IMPORT_TEST_UNSET"],
                },
                transport: "stdio",
            },
        });
        expect(status.sources[1]).toMatchObject({
            mcpServers: 2,
            skipped: [
                "helper",
                "literal",
                "chatgpt",
                "elsewhere",
                "remote_variable",
                "registered",
                "resource",
            ].map((name) => ({ kind: "mcpServer", name, because: "unsupported" })),
        });
    });

    it("skips a Claude Code server whose setup Happy Agent cannot honour", async () => {
        const { config } = await installation({
            ".claude.json": JSON.stringify({
                mcpServers: {
                    streamable: { type: "streamable-http", url: "https://streamable.example/mcp" },
                    scoped: {
                        type: "http",
                        url: "https://scoped.example/mcp",
                        oauth: { scopes: "read write", callbackPort: 8_123 },
                    },
                    helper: {
                        type: "http",
                        url: "https://helper.example/mcp",
                        headersHelper: "/usr/local/bin/print-headers",
                    },
                    registered: {
                        type: "http",
                        url: "https://registered.example/mcp",
                        oauth: { clientId: "registered-client" },
                    },
                    // Claude Code fills these in from its environment; Happy Agent would send
                    // them as written.
                    token: {
                        type: "http",
                        url: "https://token.example/mcp",
                        headers: { Authorization: "Bearer ${API_TOKEN}" },
                    },
                    keyed: { command: "keyed", env: { API_KEY: "${API_KEY}" } },
                },
            }),
        });

        const { status } = await config.syncImports(ctx);

        expect(config.mcpServers).toEqual({
            streamable: {
                imported: { source: "claude_code" },
                transport: "http",
                url: "https://streamable.example/mcp",
            },
            scoped: {
                imported: { source: "claude_code" },
                oauthScopes: ["read", "write"],
                transport: "http",
                url: "https://scoped.example/mcp",
            },
        });
        expect(status.sources[0]?.skipped).toEqual(
            ["helper", "registered", "token", "keyed"].map((name) => ({
                kind: "mcpServer",
                name,
                because: "unsupported",
            })),
        );
    });

    it("skips an imported HTTP server whose address is not an http or https URL", async () => {
        const { config } = await installation({
            ".claude.json": JSON.stringify({
                mcpServers: {
                    good: { type: "http", url: "https://good.example/mcp" },
                    template: { type: "http", url: "${API_BASE_URL}/mcp" },
                    templateHost: { type: "http", url: "https://${API_HOST}/mcp" },
                    bare: { type: "http", url: "docs.example/mcp" },
                    files: { type: "http", url: "ftp://files.example/mcp" },
                },
            }),
            ".codex/config.toml": '[mcp_servers.local]\nurl = "localhost:3000/mcp"\n',
        });

        const { status } = await config.syncImports(ctx);

        expect(Object.keys(config.mcpServers)).toEqual(["good"]);
        expect(status.sources.slice(0, 2).map((source) => source.skipped)).toEqual([
            ["template", "templateHost", "bare", "files"].map((name) => ({
                kind: "mcpServer",
                name,
                because: "unsupported",
            })),
            [{ kind: "mcpServer", name: "local", because: "unsupported" }],
        ]);
    });

    it("counts the skills agents are offered from each source, each name once", async () => {
        const { config, home } = await installation(
            {
                // Happy Agent's own: a global skill and one in a configured folder.
                ".agents/skills/alpha/SKILL.md": skill("alpha"),
                "extra/delta/SKILL.md": skill("delta"),
                // Claude Code's beta is there twice, the second time nested in a group.
                ".claude/skills/alpha/SKILL.md": skill("alpha"),
                ".claude/skills/beta/SKILL.md": skill("beta"),
                ".claude/skills/group/beta/SKILL.md": skill("beta"),
                ".claude/skills/delta/SKILL.md": skill("delta"),
                ".claude/skills/epsilon/SKILL.md": skill("epsilon"),
                // Codex's gamma is there twice as well.
                ".codex/skills/alpha/SKILL.md": skill("alpha"),
                ".codex/skills/beta/SKILL.md": skill("beta"),
                ".codex/skills/gamma/SKILL.md": skill("gamma"),
                ".codex/skills/more/gamma/SKILL.md": skill("gamma"),
                ".codex/skills/zeta/SKILL.md": skill("zeta"),
            },
            {},
            (home) => `[skills]\ndirectories = [${JSON.stringify(join(home, "extra"))}]\n`,
        );

        const { status } = await config.syncImports(ctx);

        // Claude Code offers beta and epsilon; Codex offers gamma and zeta.
        expect(
            status.sources
                .slice(0, 2)
                .map(({ skills, skillsImported }) => ({ skills, skillsImported })),
        ).toEqual([
            { skills: 5, skillsImported: 2 },
            { skills: 5, skillsImported: 2 },
        ]);
        expect(status.sources.slice(0, 2).map((source) => source.skipped)).toEqual([
            [
                { kind: "skill", name: "alpha", because: "hermit" },
                { kind: "skill", name: "delta", because: "hermit" },
            ],
            [
                { kind: "skill", name: "alpha", because: "hermit" },
                { kind: "skill", name: "beta", because: "claude_code" },
            ],
        ]);

        // With Happy Agent's alpha disabled, Claude Code's is offered, and still outranks Codex's.
        const disabled = new Set([
            join(await realpath(join(home, ".agents", "skills", "alpha")), "SKILL.md"),
        ]);
        expect(
            config
                .importsStatus(disabled)
                ?.sources.slice(0, 2)
                .map((source) => source.skillsImported),
        ).toEqual([3, 2]);
    });

    it("never lets one server's variable names fail the sync", async () => {
        // `toString` and `constructor` are properties of every object, not variables, and
        // `__proto__` would replace an object's prototype if it were assigned as a key.
        const { config } = await installation({
            ".claude.json": JSON.stringify({ mcpServers: { claude: { command: "claude" } } }),
            ".codex/config.toml": [
                "[mcp_servers.inherited]",
                'url = "https://inherited.example/mcp"',
                'env_http_headers = { "X-Foo" = "toString", "__proto__" = "valueOf" }',
                "[mcp_servers.named]",
                'command = "named"',
                'env_vars = ["constructor", "__proto__"]',
                'env = { "__proto__" = "kept" }',
                "[mcp_servers.plain]",
                'command = "plain"',
            ].join("\n"),
        });

        const { status } = await config.syncImports(ctx);

        expect(status.sources.map((source) => source.error)).toEqual([
            null,
            null,
            null,
            null,
            null,
        ]);
        expect(status.sources.slice(0, 2).map((source) => source.mcpServers)).toEqual([1, 3]);
        expect(Object.keys(config.mcpServers)).toEqual(["claude", "inherited", "named", "plain"]);
    });

    it("reports the last finished sync's status whole while a sync is putting its change into use", async () => {
        const { config, home } = await installation({
            ".claude.json": JSON.stringify({ mcpServers: { one: { command: "one" } } }),
        });
        let failing = true;
        let statusDuring: unknown;
        let serversDuring: string[] = [];
        config.onImportedMcpServersChanged(async () => {
            statusDuring = config.importsStatus();
            serversDuring = Object.keys(await config.readMcpServers());
            if (failing) throw new Error("Not now.");
        });
        const first = await config.syncImports(ctx);
        expect(first.status.applyError).not.toBeNull();

        failing = false;
        await put(
            join(home, ".claude.json"),
            JSON.stringify({ mcpServers: { one: { command: "one" }, two: { command: "two" } } }),
        );
        const second = await config.syncImports(ctx);

        // The listener puts the new servers into use, while a reader of the status still sees the
        // first sync's, its error included, never the new time beside the old error.
        expect(serversDuring).toEqual(["one", "two"]);
        expect(statusDuring).toEqual(first.status);
        expect(second.status.applyError).toBeNull();
        expect(second.status.sources[0]?.mcpServers).toBe(2);
        expect(config.importsStatus()).toEqual(second.status);
    });

    it.skipIf(process.platform === "win32")(
        "does not count an imported skill that is a global skill the person disabled",
        async () => {
            const { config, home } = await installation({
                ".agents/skills/foo/SKILL.md": skill("foo"),
                ".codex/skills/foo/SKILL.md": skill("foo"),
            });
            // Claude Code's foo is Happy Agent's own global skill, linked into its folder.
            await mkdir(join(home, ".claude", "skills"), { recursive: true });
            await symlink(
                join(home, ".agents", "skills", "foo"),
                join(home, ".claude", "skills", "foo"),
            );
            const disabled = new Set([
                join(await realpath(join(home, ".agents", "skills", "foo")), "SKILL.md"),
            ]);

            const { status } = await config.syncImports(ctx, disabled);

            // Agents pass the disabled skill by wherever it is linked, and use Codex's foo.
            expect(
                status.sources.slice(0, 2).map(({ skills, skillsImported, skipped }) => ({
                    skills,
                    skillsImported,
                    skipped,
                })),
            ).toEqual([
                {
                    skills: 1,
                    skillsImported: 0,
                    skipped: [{ kind: "skill", name: "foo", because: "hermit" }],
                },
                { skills: 1, skillsImported: 1, skipped: [] },
            ]);
        },
    );

    it("tells a team member why imported servers were not loaded without naming a path", async () => {
        const { config, home } = await installation({
            ".claude.json": JSON.stringify({ mcpServers: { one: { command: "one" } } }),
        });
        config.onImportedMcpServersChanged(async () => {
            await config.readMcpServers();
        });
        await config.syncImports(ctx);
        await put(config.configuration.paths.mcpConfigPath, "[mcp_servers.half\n");
        await put(join(home, ".claude.json"), JSON.stringify({ mcpServers: {} }));

        const { status } = await config.syncImports(ctx);

        const location = config.userMcpConfigLocation();
        expect(status.applyError).toContain(location);
        const member = config.importsStatus(new Set(), "member")?.applyError;
        expect(member).toBe(
            "Hermit couldn't load the imported MCP servers because its own MCP settings are invalid, which the owner of this Hermit has to fix. It will try again at the next sync.",
        );
        expect(member).not.toContain(location);
        expect(config.importsStatus(new Set(), "owner")).toEqual(status);
    });

    it("does not count a global skill the person disabled as Happy Agent's", async () => {
        const { config, home } = await installation({
            ".agents/skills/alpha/SKILL.md": skill("alpha"),
            ".claude/skills/alpha/SKILL.md": skill("alpha"),
            ".codex/skills/alpha/SKILL.md": skill("alpha"),
        });
        const { status } = await config.syncImports(ctx);
        expect(status.sources.slice(0, 2).map((source) => source.skipped)).toEqual([
            [{ kind: "skill", name: "alpha", because: "hermit" }],
            [{ kind: "skill", name: "alpha", because: "hermit" }],
        ]);

        // Agents then use Claude Code's alpha, so that is the one imported.
        const disabled = new Set([
            join(await realpath(join(home, ".agents", "skills", "alpha")), "SKILL.md"),
        ]);
        expect(
            config
                .importsStatus(disabled)
                ?.sources.slice(0, 2)
                .map((source) => source.skipped),
        ).toEqual([[], [{ kind: "skill", name: "alpha", because: "claude_code" }]]);
        expect(
            config
                .importsStatus(disabled)
                ?.sources.slice(0, 2)
                .map((source) => source.skillsImported),
        ).toEqual([1, 0]);
    });

    it("puts a change to Happy Agent's own servers into use when a sync reads it", async () => {
        const { config } = await installation({
            ".claude.json": JSON.stringify({ mcpServers: { imported: { command: "imported" } } }),
        });
        const heard: string[] = [];
        config.onImportedMcpServersChanged(() => {
            heard.push("mcp");
        });
        await config.syncImports(ctx);

        // Only Happy Agent's own file changes, by hand, and nothing has reloaded MCP since.
        await put(config.configuration.paths.mcpConfigPath, '[mcp_servers.own]\ncommand = "own"\n');
        const synced = await config.syncImports(ctx);

        // MCP hears of it, so the servers the status shows are the ones agents have.
        expect(heard).toEqual(["mcp", "mcp"]);
        expect(synced.changed).toBe(true);
        expect(Object.keys(config.mcpConfigurationStatus().mcpServers)).toEqual([
            "own",
            "imported",
        ]);
        expect((await config.syncImports(ctx)).changed).toBe(false);
        expect(heard).toEqual(["mcp", "mcp"]);
    });

    it("never shows a running sync's own servers beside the previous sync's imports", async () => {
        const { config, home } = await installation({
            ".claude.json": JSON.stringify({ mcpServers: { shared: { command: "claude" } } }),
        });
        let during: unknown;
        config.onImportedMcpServersChanged(() => {
            during = config.mcpConfigurationStatus();
        });
        await config.syncImports(ctx);
        const before = config.mcpConfigurationStatus();
        expect(before.mcpServers["shared"]?.origin).toBe("claude_code");

        // Happy Agent's own file names the server too, and Claude Code adds another.
        await put(
            config.configuration.paths.mcpConfigPath,
            '[mcp_servers.shared]\ncommand = "own"\n',
        );
        await put(
            join(home, ".claude.json"),
            JSON.stringify({
                mcpServers: { shared: { command: "claude" }, added: { command: "added" } },
            }),
        );
        await config.syncImports(ctx);

        expect(during).toEqual(before);
        expect(config.mcpConfigurationStatus().mcpServers["shared"]?.origin).toBe("hermit");
    });

    it("shows the servers agents have, not the ones MCP could not load", async () => {
        const { config, home } = await installation({
            ".claude.json": JSON.stringify({ mcpServers: { one: { command: "one" } } }),
        });
        config.onImportedMcpServersChanged(async () => {
            await config.readMcpServers();
        });
        await config.syncImports(ctx);
        await put(config.configuration.paths.mcpConfigPath, "[mcp_servers.half\n");
        await put(
            join(home, ".claude.json"),
            JSON.stringify({ mcpServers: { one: { command: "one" }, two: { command: "two" } } }),
        );

        const broken = await config.syncImports(ctx);

        // The status reports what was read and why it is not in use; agents keep what they had.
        expect(broken.status.applyError).toContain("is invalid.");
        expect(broken.status.sources[0]?.mcpServers).toBe(2);
        expect(Object.keys(config.mcpServers)).toEqual(["one"]);
        expect(Object.keys(config.mcpConfigurationStatus().mcpServers)).toEqual(["one"]);
    });

    it("keeps the text of Happy Agent's own mcp.toml out of the log and of the error MCP sees", async () => {
        const { config, home } = await installation({
            ".claude.json": JSON.stringify({ mcpServers: { one: { command: "one" } } }),
        });
        const [logCtx, lines] = capturingLog();
        let thrown: unknown;
        config.onImportedMcpServersChanged(async () => {
            try {
                await config.readMcpServers();
            } catch (error: unknown) {
                thrown = error;
                throw error;
            }
        });
        await config.syncImports(logCtx);

        // A typo right below a token: the TOML parser quotes the lines around its mistake.
        const own = config.configuration.paths.mcpConfigPath;
        await put(
            own,
            [
                "[mcp_servers.remote]",
                'url = "https://remote.example/mcp"',
                'bearer_token = "sk-secret-in-the-file"',
                "[mcp_servers.half",
                "",
            ].join("\n"),
        );
        await put(
            join(home, ".claude.json"),
            JSON.stringify({ mcpServers: { one: { command: "one" }, two: { command: "two" } } }),
        );
        const broken = await config.syncImports(logCtx);

        expect(broken.status.applyError).toContain("is invalid.");
        const log = lines.join("\n");
        expect(log).toContain(own);
        expect(log).not.toContain("sk-secret-in-the-file");
        expect(written(thrown)).not.toContain("sk-secret-in-the-file");
        expect((thrown as Error).message).toContain("is not valid TOML at line 4");
    });

    it("keeps the text of Happy Agent's own mcp.toml out of the error that stops the daemon starting", async () => {
        const root = await mkdtemp(join(tmpdir(), "config-imports-"));
        roots.push(root);
        const own = join(
            root,
            ...(process.platform === "darwin" ? ["Happy", "Config"] : ["happy", "config"]),
            "mcp.toml",
        );
        await put(
            own,
            [
                "[mcp_servers.remote]",
                'url = "https://remote.example/mcp"',
                'bearer_token = "sk-secret-in-the-file"',
                "[mcp_servers.half",
                "",
            ].join("\n"),
        );

        const failure = await ConfigModule.load(join(root, ".happy"), {
            environment: { HOME: join(root, "home") },
        }).catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).message).toBe(
            `Happy Agent's MCP settings file ${own} is not valid TOML at line 4, column 2.`,
        );
        expect(written(failure)).not.toContain("sk-secret-in-the-file");
    });

    it("tells its listeners when MCP puts in place, outside a sync, what changes the status", async () => {
        const { config, home } = await installation({
            ".claude.json": JSON.stringify({ mcpServers: { one: { command: "one" } } }),
        });
        config.onImportedMcpServersChanged(async () => {
            await config.readMcpServers();
        });
        await config.syncImports(ctx);
        const own = config.configuration.paths.mcpConfigPath;
        await put(own, "[mcp_servers.half\n");
        await put(
            join(home, ".claude.json"),
            JSON.stringify({ mcpServers: { one: { command: "one" }, two: { command: "two" } } }),
        );
        expect((await config.syncImports(ctx)).status.applyError).not.toBeNull();
        let heard = 0;
        config.onMcpConfigurationStatusChanged(() => {
            heard += 1;
        });

        // Like a reload of MCP that loads what the sync could not.
        await put(own, "");
        await config.applyMcpServers(ctx, async () => undefined);

        expect(heard).toBe(1);
        expect(config.importsStatus()?.applyError).toBeNull();
        expect(Object.keys(config.mcpServers)).toEqual(["one", "two"]);
        // Loading the same servers again changes nothing clients see.
        await config.applyMcpServers(ctx, async () => undefined);
        expect(heard).toBe(1);
    });

    it("never writes an imported server into a folder's own catalog", async () => {
        const { config, home } = await installation({});
        const folder = join(home, "project");
        await mkdir(folder, { recursive: true });

        await expect(
            config.updateWorkspaceMcpServer(ctx, folder, "imported", {
                transport: "stdio",
                command: "imported",
                imported: { source: "claude_code" },
            }),
        ).rejects.toThrow("An imported MCP server cannot be written");
        await expect(readFile(join(folder, "mcp.toml"), "utf8")).rejects.toThrow();
    });
});

/** A context whose log records are kept, each as everything a logger could write from it. */
function capturingLog(): [Context, string[]] {
    const lines: string[] = [];
    const record = (context: LogContext, ...args: unknown[]) => {
        lines.push([written(context), ...args.map((arg) => written(arg))].join(" "));
    };
    return [
        withLogger(ctx, {
            trace: record,
            debug: record,
            info: record,
            warn: record,
            error: record,
            fatal: record,
        }),
        lines,
    ];
}

/** A value as a logger could write it: an error with its stack, own fields, and causes. */
function written(value: unknown, depth = 0): string {
    if (value instanceof Error) {
        return [
            value.stack ?? "",
            value.message,
            JSON.stringify({ ...value }),
            depth < 8 ? written(value.cause, depth + 1) : "",
        ].join("\n");
    }
    if (typeof value === "string") return value;
    try {
        return JSON.stringify(value) ?? String(value);
    } catch {
        return String(value);
    }
}
