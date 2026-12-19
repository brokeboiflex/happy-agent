import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createRootContext } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it } from "vitest";

import { ConfigModule } from "../../sources/config/index.js";
import { McpClientConnection } from "../../sources/mcp/McpClientConnection.js";

const fixture = fileURLToPath(new URL("./fixtures/stdioServer.mjs", import.meta.url));
const ctx = createRootContext().named("mcp-server-environment-test");
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Set variables in the daemon's own environment for one test. */
function daemonEnvironment(values: Record<string, string>): void {
    for (const [name, value] of Object.entries(values)) {
        const before = process.env[name];
        process.env[name] = value;
        cleanups.push(() => {
            if (before === undefined) delete process.env[name];
            else process.env[name] = before;
        });
    }
}

/** A daemon whose home holds the given files, with `mcpToml` as its own user-wide catalog. */
async function daemon(files: Record<string, string>, mcpToml = "") {
    const root = await mkdtemp(join(tmpdir(), "mcp-server-environment-"));
    cleanups.push(async () => await rm(root, { force: true, recursive: true }));
    const home = join(root, "home");
    for (const [path, content] of Object.entries(files)) await put(join(home, path), content);
    await put(
        join(root, process.platform === "darwin" ? "Happy/Config" : "happy/config", "mcp.toml"),
        mcpToml,
    );
    const config = await ConfigModule.load(join(root, ".happy"), { environment: { HOME: home } });
    await config.readMcpServers();
    await config.syncImports(ctx);
    return config;
}

/** The environment the named user-wide server's process was started with. */
async function environmentOf(config: ConfigModule, name: string): Promise<NodeJS.ProcessEnv> {
    const server = config.mcpServers[name];
    if (server === undefined) throw new Error(`No server named ${name}.`);
    const connection = await McpClientConnection.connect(name, server);
    try {
        const result = (await connection.callTool(
            ctx,
            { name: "echo", arguments: { text: "__environment__" } },
            async () => ({ action: "decline" }),
        )) as { content: { type: string; text: string }[] };
        return JSON.parse(result.content[0]!.text) as NodeJS.ProcessEnv;
    } finally {
        await connection.close();
    }
}

async function put(path: string, content: string): Promise<void> {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, "utf8");
}

const command = `command = ${JSON.stringify(process.execPath)}`;
const args = (label: string) => `args = ${JSON.stringify([fixture, label])}`;

describe.skipIf(process.platform === "win32")(
    "the environment an MCP server on this machine starts with",
    () => {
        it("gives Happy Agent's own server its env over the default environment, never the daemon's", async () => {
            daemonEnvironment({ HAPPY_TEST_UNRELATED: "unrelated-daemon-value" });
            const config = await daemon(
                {},
                [
                    "[mcp_servers.plain]",
                    command,
                    args("plain"),
                    "[mcp_servers.own]",
                    command,
                    args("own"),
                    'env = { OWN = "from-mcp-toml" }',
                ].join("\n"),
            );

            const own = await environmentOf(config, "own");
            const plain = await environmentOf(config, "plain");

            expect(own["OWN"]).toBe("from-mcp-toml");
            for (const environment of [own, plain]) {
                expect(environment["PATH"]).toBe(process.env["PATH"]);
                expect(environment["HOME"]).toBe(process.env["HOME"]);
                expect(environment["HAPPY_TEST_UNRELATED"]).toBeUndefined();
            }
        });

        it("gives an imported Codex server the variables Codex gives it", async () => {
            daemonEnvironment({
                HAPPY_TEST_NAMED: "named",
                HAPPY_TEST_LOCAL: "local",
                HAPPY_TEST_OVERRIDDEN: "daemon",
                HAPPY_TEST_UNRELATED: "unrelated-daemon-value",
                TZ: "UTC",
                NODE_EXTRA_CA_CERTS: "relative/ca.pem",
                OPENAI_IDENTITY_TOKEN_FILE: "/run/identity-token",
            });
            const config = await daemon({
                ".codex/config.toml": [
                    "[mcp_servers.codex]",
                    command,
                    args("codex"),
                    'env = { LITERAL = "from-the-file", HAPPY_TEST_OVERRIDDEN = "from-the-file" }',
                    'env_vars = ["HAPPY_TEST_NAMED", { name = "HAPPY_TEST_LOCAL", source = "local" }, "HAPPY_TEST_UNSET", "OPENAI_IDENTITY_TOKEN_FILE"]',
                ].join("\n"),
            });

            // What a sync keeps holds no value read from the daemon's environment.
            expect(JSON.stringify(config.mcpServers["codex"])).not.toContain("named");
            expect(JSON.stringify(config.mcpServers["codex"])).not.toContain("daemon");

            const environment = await environmentOf(config, "codex");

            expect(environment).toMatchObject({
                LITERAL: "from-the-file",
                HAPPY_TEST_OVERRIDDEN: "from-the-file",
                HAPPY_TEST_NAMED: "named",
                HAPPY_TEST_LOCAL: "local",
                TZ: "UTC",
                NODE_EXTRA_CA_CERTS: resolve("relative/ca.pem"),
                PATH: process.env["PATH"],
                HOME: process.env["HOME"],
            });
            expect(environment["HAPPY_TEST_UNSET"]).toBeUndefined();
            expect(environment["HAPPY_TEST_UNRELATED"]).toBeUndefined();
            // Codex never hands its own workload identity to a server.
            expect(environment["OPENAI_IDENTITY_TOKEN_FILE"]).toBeUndefined();
        });

        it("gives an imported Claude Code server the daemon's environment and its env, as Claude Code does", async () => {
            daemonEnvironment({ HAPPY_TEST_UNRELATED: "unrelated-daemon-value" });
            const config = await daemon({
                ".claude.json": JSON.stringify({
                    mcpServers: {
                        plain: { command: process.execPath, args: [fixture, "plain"] },
                        keyed: {
                            command: process.execPath,
                            args: [fixture, "keyed"],
                            env: { OWN: "from-claude-json" },
                        },
                    },
                }),
            });

            const plain = await environmentOf(config, "plain");
            const keyed = await environmentOf(config, "keyed");

            expect(plain["HAPPY_TEST_UNRELATED"]).toBe("unrelated-daemon-value");
            expect(keyed["HAPPY_TEST_UNRELATED"]).toBe("unrelated-daemon-value");
            expect(keyed["OWN"]).toBe("from-claude-json");
        });
    },
);
