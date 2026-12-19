import { mkdtemp, rm } from "node:fs/promises";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRootContext, type Context } from "@steve.kite/stdlib";
import { expect, it, vi } from "vitest";
import { ApiModule } from "../../sources/api/ApiModule.js";
import { TeamAuthenticationError, withTeamUser } from "../../sources/team/index.js";

it("lets only the team owner sync the configuration imported from Claude Code and Codex", async () => {
    const directory = await mkdtemp(join(tmpdir(), "config-imports-api-"));
    const ctx = createRootContext().named("config-imports-api-test");
    const subscribe = () => () => undefined;
    const passive = new Proxy({}, { get: () => subscribe }) as never;
    const version = "01991f3a-5c1e-7000-8000-2f9a1b3c4d5e";
    const status = {
        syncedAt: 1_797_542_495_412,
        sources: [
            {
                source: "claude_code",
                found: false,
                mcpServers: 0,
                instructions: false,
                skills: 0,
                skipped: [],
                error: null,
            },
            {
                source: "codex",
                found: false,
                mcpServers: 0,
                instructions: false,
                skills: 0,
                skipped: [],
                error: null,
            },
        ],
    };
    const syncImports = vi.fn(async () => ({ status, changed: false }));
    const team = {
        enabled: true,
        onProfileUpdated: subscribe,
        onDraftUpdated: subscribe,
        authenticationMethods: () => [],
        authenticate: async (context: Context, authorization: string) => {
            if (authorization !== "Bearer owner" && authorization !== "Bearer member")
                throw new TeamAuthenticationError();
            return withTeamUser(context, {
                id: "userone",
                authentication: "workos",
                subject: "user_fixture",
                firstName: "Test",
                lastName: null,
                email: "test@example.com",
                isOwner: authorization === "Bearer owner",
                photo: null,
                createdAt: 0,
                updatedAt: 0,
                version,
            });
        },
    };
    const api = new ApiModule(
        passive,
        {
            onDefaultModelChanged: subscribe,
            onMcpConfigurationStatusChanged: subscribe,
            onForeignAgentModelsChanged: subscribe,
            onProviderServiceTiersChanged: subscribe,
            configuration: {
                paths: { tokenPath: join(directory, "token") },
                values: { features: { workspaces: false } },
            },
            syncImports,
        } as never,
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
        passive,
        passive,
    );
    try {
        await api.beforeStart(ctx, {} as never);
        await api.markReady();
        const call = async (authorization: string, body?: string) => {
            const socket = new Socket();
            try {
                const request = new IncomingMessage(socket);
                request.method = "POST";
                request.url = "/v0/config/imports/sync";
                request.headers = {
                    authorization,
                    ...(body === undefined ? {} : { "content-type": "application/json" }),
                };
                if (body !== undefined) request.push(body);
                request.push(null);
                const response = new ServerResponse(request);
                const end = vi.spyOn(response, "end").mockImplementation(() => response);
                await api.handleRequest(ctx, request, response);
                return { status: response.statusCode, body: String(end.mock.calls[0]?.[0]) };
            } finally {
                socket.destroy();
            }
        };
        expect((await call("Bearer member")).status).toBe(403);
        expect(syncImports).not.toHaveBeenCalled();
        expect((await call("Bearer owner", '{"unexpected":true}')).status).toBe(400);
        expect(syncImports).not.toHaveBeenCalled();

        const answered = await call("Bearer owner");
        expect(answered.status).toBe(200);
        expect(JSON.parse(answered.body)).toEqual({ imports: status });
        expect((await call("Bearer owner", "{}")).status).toBe(200);
        expect(syncImports).toHaveBeenCalledTimes(2);
        expect((await call("Bearer stranger")).status).toBe(401);
    } finally {
        await api.close();
        await rm(directory, { recursive: true, force: true });
    }
});
