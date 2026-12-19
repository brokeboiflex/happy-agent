import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createRootContext, type Context } from "@steve.kite/stdlib";
import { expect, it, vi } from "vitest";
import { ApiModule } from "../../sources/api/ApiModule.js";
import { ConfigModule } from "../../sources/config/index.js";
import { withTeamUser } from "../../sources/team/index.js";

it("reports one sync's imports and servers together when a sync lands mid-request", async () => {
    const directory = await mkdtemp(join(tmpdir(), "config-imports-snapshot-"));
    const ctx = createRootContext().named("config-imports-snapshot-test");
    const subscribe = () => () => undefined;
    const passive = new Proxy({}, { get: () => subscribe }) as never;
    try {
        const config = await ConfigModule.load(join(directory, ".happy"), {
            environment: { HOME: directory },
        });
        await config.syncImports(ctx);
        // The node lookup is the request's one wait; a sync finishes while it is held.
        let entered!: () => void;
        const waiting = new Promise<void>((resolve) => (entered = resolve));
        let release!: () => void;
        const released = new Promise<void>((resolve) => (release = resolve));
        const node = new Proxy(
            {
                get: async () => {
                    entered();
                    await released;
                    return { name: "Node", avatar: null };
                },
            },
            {
                get: (target, property) =>
                    property === "get" ? target.get : (subscribe as unknown),
            },
        );
        const team = {
            enabled: true,
            onProfileUpdated: subscribe,
            onDraftUpdated: subscribe,
            authenticationMethods: () => [],
            authenticate: async (context: Context) =>
                withTeamUser(context, {
                    id: "userone",
                    authentication: "workos",
                    subject: "user_fixture",
                    firstName: "Test",
                    lastName: null,
                    email: "test@example.com",
                    isOwner: true,
                    photo: null,
                    createdAt: 0,
                    updatedAt: 0,
                    version: "01991f3a-5c1e-7000-8000-2f9a1b3c4d5e",
                }),
        };
        const api = new ApiModule(
            passive,
            config,
            { subscribe } as never,
            passive,
            passive,
            passive,
            passive,
            passive,
            passive,
            passive,
            passive,
            { onPending: subscribe, onAppend: subscribe, onToolSpawn: subscribe } as never,
            passive,
            passive,
            passive,
            passive,
            passive,
            passive,
            passive,
            passive,
            passive,
            passive,
            team as never,
            passive,
            node as never,
        );
        try {
            await api.beforeStart(ctx, {} as never);
            await api.markReady();
            const socket = new Socket();
            const request = new IncomingMessage(socket);
            request.method = "GET";
            request.url = "/v0/config";
            request.headers = { authorization: "Bearer owner" };
            request.push(null);
            const response = new ServerResponse(request);
            const end = vi.spyOn(response, "end").mockImplementation(() => response);
            const answered = api.handleRequest(ctx, request, response);

            await waiting;
            await writeFile(
                join(directory, ".claude.json"),
                JSON.stringify({ mcpServers: { imported: { command: "imported" } } }),
            );
            await config.syncImports(ctx);
            release();
            await answered;
            socket.destroy();

            expect(response.statusCode).toBe(200);
            const body = JSON.parse(String(end.mock.calls[0]?.[0])) as {
                config: {
                    imports: { sources: { mcpServers: number }[] };
                    mcpServers: Record<string, { origin: string }>;
                };
            };
            expect(body.config.mcpServers["imported"]).toMatchObject({ origin: "claude_code" });
            expect(body.config.imports.sources[0]?.mcpServers).toBe(1);
        } finally {
            await api.close();
        }
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

/**
 * An API over `config` in team mode, where `Bearer owner` is the team's owner and `Bearer member`
 * another member, and a way to read `GET /v0/config` as either.
 */
async function teamApi(config: ConfigModule, ctx: Context) {
    const subscribe = () => () => undefined;
    const passive = new Proxy({}, { get: () => subscribe }) as never;
    const node = new Proxy(
        { get: async () => ({ name: "Node", avatar: null }) },
        {
            get: (target, property) => (property === "get" ? target.get : (subscribe as unknown)),
        },
    );
    const team = {
        enabled: true,
        onProfileUpdated: subscribe,
        onDraftUpdated: subscribe,
        authenticationMethods: () => [],
        authenticate: async (context: Context, authorization: string) =>
            withTeamUser(context, {
                id: authorization === "Bearer owner" ? "userone" : "usertwo",
                authentication: "workos",
                subject: "user_fixture",
                firstName: "Test",
                lastName: null,
                email: "test@example.com",
                isOwner: authorization === "Bearer owner",
                photo: null,
                createdAt: 0,
                updatedAt: 0,
                version: "01991f3a-5c1e-7000-8000-2f9a1b3c4d5e",
            }),
    };
    const api = new ApiModule(
        passive,
        config,
        { subscribe } as never,
        passive,
        passive,
        passive,
        passive,
        passive,
        passive,
        passive,
        passive,
        { onPending: subscribe, onAppend: subscribe, onToolSpawn: subscribe } as never,
        passive,
        passive,
        passive,
        passive,
        passive,
        passive,
        passive,
        passive,
        passive,
        passive,
        team as never,
        passive,
        node as never,
    );
    await api.beforeStart(ctx, {} as never);
    await api.markReady();
    const getConfig = async (authorization: "Bearer owner" | "Bearer member") => {
        const socket = new Socket();
        try {
            const request = new IncomingMessage(socket);
            request.method = "GET";
            request.url = "/v0/config";
            request.headers = { authorization };
            request.push(null);
            const response = new ServerResponse(request);
            const end = vi.spyOn(response, "end").mockImplementation(() => response);
            await api.handleRequest(ctx, request, response);
            expect(response.statusCode).toBe(200);
            return (
                JSON.parse(String(end.mock.calls[0]?.[0])) as {
                    config: {
                        imports: { syncedAt: number; applyError: string | null };
                        mcpServers: Record<string, { origin: string }>;
                    };
                }
            ).config;
        } finally {
            socket.destroy();
        }
    };
    return { api, getConfig };
}

it("answers the last finished sync's status while a sync is putting its change into use", async () => {
    const directory = await mkdtemp(join(tmpdir(), "config-imports-during-"));
    const ctx = createRootContext().named("config-imports-during-test");
    try {
        await writeFile(
            join(directory, ".claude.json"),
            JSON.stringify({ mcpServers: { one: { command: "one" } } }),
        );
        const config = await ConfigModule.load(join(directory, ".happy"), {
            environment: { HOME: directory },
        });
        // MCP could not take the first sync's servers, so its status carries an error.
        let entered!: () => void;
        let release: (() => void) | undefined;
        config.onImportedMcpServersChanged(async () => {
            if (release === undefined) throw new Error("Not now.");
            entered();
            await new Promise<void>((resolve) => (release = resolve));
        });
        const first = await config.syncImports(ctx);
        expect(first.status.applyError).not.toBeNull();
        const { api, getConfig } = await teamApi(config, ctx);
        try {
            const before = await getConfig("Bearer owner");

            await writeFile(
                join(directory, ".claude.json"),
                JSON.stringify({
                    mcpServers: { one: { command: "one" }, two: { command: "two" } },
                }),
            );
            const waiting = new Promise<void>((resolve) => (entered = resolve));
            release = () => undefined;
            const syncing = config.syncImports(ctx);
            await waiting;
            const during = await getConfig("Bearer owner");
            release();
            const second = await syncing;

            expect(during.imports).toEqual(before.imports);
            expect(during.mcpServers).toEqual(before.mcpServers);
            expect(second.status.applyError).toBeNull();
            const after = await getConfig("Bearer owner");
            expect(after.imports).toEqual(second.status);
            expect(after.mcpServers["two"]).toMatchObject({ origin: "claude_code" });
        } finally {
            await api.close();
        }
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});

it("tells a team member why imported servers were not loaded without the host path", async () => {
    const directory = await mkdtemp(join(tmpdir(), "config-imports-member-"));
    const ctx = createRootContext().named("config-imports-member-test");
    try {
        // The configuration home is outside the daemon's HOME, so the owner sees an absolute path.
        const home = join(directory, "home");
        await mkdir(home);
        await writeFile(
            join(home, ".claude.json"),
            JSON.stringify({ mcpServers: { one: { command: "one" } } }),
        );
        const config = await ConfigModule.load(join(directory, ".happy"), {
            environment: { HOME: home },
        });
        config.onImportedMcpServersChanged(async () => {
            await config.readMcpServers();
        });
        await config.syncImports(ctx);
        const ownMcpToml = config.configuration.paths.mcpConfigPath;
        await mkdir(dirname(ownMcpToml), { recursive: true });
        await writeFile(ownMcpToml, "[mcp_servers.half\n", "utf8");
        await writeFile(join(home, ".claude.json"), JSON.stringify({ mcpServers: {} }));
        await config.syncImports(ctx);
        const { api, getConfig } = await teamApi(config, ctx);
        try {
            const owner = (await getConfig("Bearer owner")).imports.applyError;
            const member = (await getConfig("Bearer member")).imports.applyError;

            expect(owner).toContain(ownMcpToml);
            expect(member).not.toContain(directory);
            expect(member).toContain("the owner of this Hermit has to fix");
        } finally {
            await api.close();
        }
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});
