import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { AgentProviders, agentDatabaseRun, withAgentDatabase } from "@slopus/happy-agent-base";
import { HappyAgentClient, type HappyAgentEvent } from "@slopus/happy-agent-client";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
    startHappyAgentRuntime,
    type HappyAgentRuntime,
} from "../../sources/runtime/startHappyAgentRuntime.js";
import { ScriptedProvider } from "../support/ScriptedProvider.js";

const PNG = Uint8Array.from(
    Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
    ),
);

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    vi.unstubAllGlobals();
});

describe("the task API", () => {
    it("rolls task participation back with settings, tasks, and member enrollment, and excludes guests", async () => {
        const { runtime } = await start(true);
        const ctx = withAgentDatabase(
            runtime.ctx.named("test.autojoin-atomicity"),
            runtime.database,
        );
        const { team, tasks, userSettings } = runtime.modules;
        const alice = await team.createUser(ctx, {
            authentication: "workos",
            subject: "user_alice",
            firstName: "Alice",
        });
        const guest = await team.createGuest(ctx, { name: "Exported bot guest" });
        const aliceCtx = team.connectionContext(ctx, alice);
        const first = await tasks.create(ctx, { name: "Shared task" });
        expect(await tasks.membership(ctx, first.id, alice.id)).toBeDefined();
        expect(await tasks.membership(ctx, first.id, guest.id)).toBeUndefined();
        await userSettings.save(aliceCtx, "tasks.autoJoin", { value: false });
        const second = await tasks.create(ctx, { name: "While opted out" });
        const settingsEvents: unknown[] = [];
        const taskEvents: unknown[] = [];
        const stopSettings = userSettings.onEvent((_ctx, event) => {
            settingsEvents.push(event);
        });
        const stopTasks = tasks.onEvent((_ctx, event) => {
            taskEvents.push(event);
        });
        try {
            await expect(
                aliceCtx.inTx(async (txCtx) => {
                    await userSettings.save(txCtx, "tasks.autoJoin", { value: true });
                    expect(await tasks.membership(txCtx, second.id, alice.id)).toBeDefined();
                    throw new Error("Rollback preference");
                }),
            ).rejects.toThrow("Rollback preference");
            expect((await userSettings.get(aliceCtx, "tasks.autoJoin")).value).toBe(false);
            expect(await tasks.membership(ctx, second.id, alice.id)).toBeUndefined();
            expect(settingsEvents).toEqual([]);
            expect(taskEvents).toEqual([]);

            await userSettings.save(aliceCtx, "tasks.autoJoin", { value: true });
            settingsEvents.length = 0;
            taskEvents.length = 0;
            const rejectCreation = tasks.onEventTransactional((_ctx, event) => {
                if (event.type === "task_created") throw new Error("Rollback task");
            });
            try {
                await expect(
                    tasks.create(ctx, { id: "rolledbacktask", name: "Rolled back" }),
                ).rejects.toThrow("Rollback task");
            } finally {
                rejectCreation();
            }
            expect((await tasks.list(ctx)).map((task) => task.id)).toEqual([first.id, second.id]);
            expect(taskEvents).toEqual([]);

            let rolledBackUserId = "";
            await expect(
                ctx.inTx(async (txCtx) => {
                    const user = await team.createUser(txCtx, {
                        authentication: "workos",
                        subject: "user_rollback",
                        firstName: "Rolled back",
                    });
                    rolledBackUserId = user.id;
                    expect(await tasks.membership(txCtx, first.id, user.id)).toBeDefined();
                    throw new Error("Rollback enrollment");
                }),
            ).rejects.toThrow("Rollback enrollment");
            expect(await team.getUser(ctx, rolledBackUserId)).toBeUndefined();
            expect(await tasks.membership(ctx, first.id, rolledBackUserId)).toBeUndefined();
            expect(taskEvents).toEqual([]);
        } finally {
            stopSettings();
            stopTasks();
        }
    }, 60_000);

    it("catches up preexisting missing memberships on each startup while preserving explicit leaves", async () => {
        const { runtime } = await start(true);
        const ctx = withAgentDatabase(runtime.ctx.named("test.autojoin-upgrade"), runtime.database);
        const alice = await runtime.modules.team.createUser(ctx, {
            authentication: "workos",
            subject: "user_alice",
            firstName: "Alice",
        });
        const first = await runtime.modules.tasks.create(ctx, { name: "Preexisting task" });
        const second = await runtime.modules.tasks.create(ctx, { name: "Explicitly left" });
        await runtime.modules.tasks.leave(ctx, second.id, alice.id);
        // Represent a membership missing on an installation created by the previous daemon.
        await agentDatabaseRun(
            ctx.db,
            sql`DELETE FROM happy_agent_module_task_members
            WHERE member_id = ${alice.id} AND task_id = ${first.id}`,
        );
        const happyHome = runtime.configuration.paths.happyHome;
        await runtime.close();
        for (let restart = 0; restart < 2; restart++) {
            const providers = new AgentProviders();
            providers.add("gym", new ScriptedProvider([]), "codex");
            const recovered = await startHappyAgentRuntime({
                happyHome,
                inference: {
                    providers,
                    models: [
                        {
                            id: "gym/model",
                            providerId: "gym",
                            name: "Gym",
                            defaultEffort: "medium",
                            effortLevels: ["medium"],
                        },
                    ],
                },
            });
            try {
                const recoveredCtx = withAgentDatabase(
                    recovered.ctx.named("test.recovered"),
                    recovered.database,
                );
                await vi.waitFor(async () => {
                    expect(
                        await recovered.modules.tasks.membership(recoveredCtx, first.id, alice.id),
                    ).toBeDefined();
                });
                expect(
                    await recovered.modules.tasks.membership(recoveredCtx, second.id, alice.id),
                ).toBeUndefined();
                if (restart === 0) {
                    await agentDatabaseRun(
                        recoveredCtx.db,
                        sql`DELETE FROM happy_agent_module_task_members
                        WHERE member_id = ${alice.id} AND task_id = ${first.id}`,
                    );
                }
            } finally {
                await recovered.close();
            }
        }
    }, 60_000);

    it("lists, orders, and archives a standalone person's tasks without a user ID", async () => {
        const { runtime, endpoint } = await start(false);
        const token = (await readFile(runtime.configuration.paths.tokenPath, "utf8")).trim();
        const client = new HappyAgentClient({ endpoint, token });
        const ctx = withAgentDatabase(runtime.ctx.named("test.tasks"), runtime.database);
        const before = (await client.getEvents()).latestCursor;

        const first = await runtime.modules.tasks.create(ctx, { name: "Fix login" });
        const second = await runtime.modules.tasks.create(ctx, { name: "Write docs" });

        const all = await client.listTasks();
        expect(all.tasks.map((task) => task.id)).toEqual([first.id, second.id]);
        expect(all.tasks[0]).toMatchObject({
            name: "Fix login",
            ownerUserId: null,
            creatorAgentId: null,
            status: "active",
            canArchive: true,
            agent: { id: first.agentId, workspaceId: first.workspaceId, userVisible: true },
        });
        // The one person joins every task created on their installation, newest on top.
        expect(all.memberships.map((membership) => [membership.taskId, membership.userId])).toEqual(
            [
                [second.id, null],
                [first.id, null],
            ],
        );
        const joined = await client.listTasks({ scope: "joined" });
        expect(joined.tasks.map((task) => task.id)).toEqual([second.id, first.id]);

        const moved = await client.reorderTask(first.id, { afterId: null, mutationId: "move" });
        expect(moved.membership?.userId).toBeNull();
        const bootstrap = await client.getDesktopBootstrap();
        expect(bootstrap.tasks?.map((task) => task.id)).toEqual([first.id, second.id]);
        expect(bootstrap.tasks?.every((task) => task.canArchive === true)).toBe(true);
        expect(bootstrap.taskMemberships?.map((membership) => membership.taskId)).toEqual([
            first.id,
            second.id,
        ]);

        const archived = await client.archiveTask(first.id, {
            ifMatch: moved.task.version,
            mutationId: "archive",
        });
        expect(archived.task).toMatchObject({ status: "archived", canArchive: true });
        expect(archived.task.archivedAt).not.toBeNull();
        expect(archived.task.agent.canSendMessages).toBe(false);
        // Archival keeps the task in the person's list.
        expect(archived.membership?.taskId).toBe(first.id);
        const restored = await client.unarchiveTask(first.id, { ifMatch: archived.task.version });
        expect(restored.task).toMatchObject({ status: "active", archivedAt: null });

        const events = (await client.getEvents({ after: before })).events.filter((event) =>
            event.type.startsWith("task."),
        );
        expect(events.map((event) => event.type)).toEqual([
            "task.created",
            "task.joined",
            "task.created",
            "task.joined",
            "task.reordered",
            "task.updated",
            "task.updated",
        ]);
        // Events reach every member alike, so they never carry the caller-relative flag.
        expect(events[0]?.payload).not.toHaveProperty("task.canArchive");
        expect(events[4]?.payload).toMatchObject({ mutationId: "move" });
        expect(events[5]?.payload).toMatchObject({
            taskId: first.id,
            mutationId: "archive",
            changes: { status: "archived" },
        });
    }, 30_000);

    it("creates and renames a person's task and opens its workspace like a bot's", async () => {
        const { runtime, endpoint } = await start(false);
        const token = (await readFile(runtime.configuration.paths.tokenPath, "utf8")).trim();
        const client = new HappyAgentClient({ endpoint, token });
        const before = (await client.getEvents()).latestCursor;

        const created = await client.createTask({ id: "personaltask", mutationId: "create" });
        expect(created.task).toMatchObject({
            id: "personaltask",
            name: "New Task",
            folderName: "task",
            ownerUserId: null,
            creatorAgentId: null,
            status: "active",
            canArchive: true,
            agent: { title: "New Task", userVisible: true, canSendMessages: true },
        });
        expect(created.membership).toMatchObject({ taskId: "personaltask", userId: null });
        // Repeating the creation key answers with the same task and changes nothing.
        const repeated = await client.createTask({ id: "personaltask", name: "Ignored" });
        expect(repeated.task).toEqual(created.task);
        const types = (await client.getEvents({ after: before })).events
            .filter(
                (event) =>
                    event.type.startsWith("task.") ||
                    (event.type === "agent.created" &&
                        (event.payload as { agent: { id: string } }).agent.id ===
                            created.task.agent.id),
            )
            .map((event) => [event.type, (event.payload as { mutationId?: string }).mutationId]);
        expect(types).toEqual([
            ["task.created", "create"],
            ["task.joined", "create"],
            ["agent.created", "create"],
        ]);

        const renamed = await client.renameTask(
            created.task.id,
            { name: "Fix login", mutationId: "rename" },
            { ifMatch: created.task.version },
        );
        expect(renamed.task).toMatchObject({ name: "Fix login", folderName: "task" });
        expect(renamed.task.agent.title).toBe("Fix login");
        await expect(
            client.renameTask(
                created.task.id,
                { name: "Stale" },
                { ifMatch: created.task.version },
            ),
        ).rejects.toMatchObject({ status: 409, body: { task: { name: "Fix login" } } });
        await expect(
            client.renameTask(created.task.id, { name: "Moved", folderName: "moved" } as never, {
                ifMatch: renamed.task.version,
            }),
        ).rejects.toMatchObject({ status: 400 });

        const { task } = renamed;
        const { workspace } = await client.getWorkspace(task.workspaceId);
        expect(workspace).toMatchObject({
            id: task.workspaceId,
            kind: "task",
            taskId: task.id,
            botId: null,
            projectId: null,
            parentId: null,
            base: null,
            status: "active",
            compute: task.compute,
            agents: [expect.objectContaining({ id: task.agent.id })],
        });
        expect((await client.listWorkspaces()).workspaces).not.toContainEqual(
            expect.objectContaining({ id: task.workspaceId }),
        );
        expect((await client.getDesktopBootstrap()).workspaces).not.toContainEqual(
            expect.objectContaining({ id: task.workspaceId }),
        );

        const content = Buffer.from("task notes\n").toString("base64");
        await client.writeFile(task.workspaceId, {
            content,
            expectedHash: null,
            path: "notes.txt",
        });
        await expect(client.readFile(task.workspaceId, "notes.txt")).resolves.toMatchObject({
            content,
        });
        if (task.compute.type !== "host") throw new Error("The task folder must be local.");
        expect(await readFile(join(task.compute.path, "notes.txt"), "utf8")).toBe("task notes\n");
        const tree = await client.getFileTree(task.workspaceId);
        expect(JSON.stringify(tree)).toContain("notes.txt");

        // The workspace's lifecycle and its one conversation belong to the task.
        await expect(
            client.renameWorkspace(
                task.workspaceId,
                { name: "moved" },
                { ifMatch: workspace.version },
            ),
        ).rejects.toMatchObject({ status: 409 });
        await expect(
            client.archiveWorkspace(task.workspaceId, { ifMatch: workspace.version }),
        ).rejects.toMatchObject({ status: 409 });
        await expect(
            client.createWorkspace({ name: "child", parentId: task.workspaceId }),
        ).rejects.toMatchObject({ status: 409 });
        await expect(client.createAgent({ workspaceId: task.workspaceId })).rejects.toMatchObject({
            status: 409,
        });

        // Archival closes the folder routes until the task comes back.
        const archived = await client.archiveTask(task.id, { ifMatch: task.version });
        expect((await client.getWorkspace(task.workspaceId)).workspace.status).toBe("archived");
        await expect(client.readFile(task.workspaceId, "notes.txt")).rejects.toMatchObject({
            status: 409,
        });
        await client.unarchiveTask(task.id, { ifMatch: archived.task.version });
        await expect(client.readFile(task.workspaceId, "notes.txt")).resolves.toMatchObject({
            content,
        });
    }, 30_000);

    it("keeps each team member's list private and lets only owners archive", async () => {
        const { runtime, endpoint, token } = await start(true);
        const [alice, bob, carol] = await Promise.all(
            ["user_alice", "user_bob", "user_carol"].map(
                async (subject) => new HappyAgentClient({ endpoint, token: await token(subject) }),
            ),
        );
        const ids: string[] = [];
        for (const [client, name] of [
            [alice, "Alice"],
            [bob, "Bob"],
            [carol, "Carol"],
        ] as const) {
            const { profile } = await client!.getProfile();
            const saved = await client!.updateProfile({ name }, { ifMatch: profile.version });
            ids.push(saved.profile.userId!);
            // This scenario exercises manual membership and per-person order.
            await client!.saveUserSetting("tasks.autoJoin", { value: false });
        }
        const [, bobId, carolId] = ids as [string, string, string];
        const ctx = withAgentDatabase(runtime.ctx.named("test.tasks"), runtime.database);
        const before = (await alice!.getEvents()).latestCursor;

        const login = await runtime.modules.tasks.create(ctx, {
            name: "Fix login",
            ownerUserId: bobId,
        });
        const orphan = await runtime.modules.tasks.create(ctx, { name: "Nobody's task" });
        const docs = await runtime.modules.tasks.create(ctx, {
            name: "Write docs",
            ownerUserId: bobId,
        });

        // Everyone sees every task; who may archive depends on who is asking.
        const archivable = async (client: HappyAgentClient) =>
            (await client.listTasks()).tasks.map((task) => [task.id, task.canArchive]);
        expect(await archivable(bob!)).toEqual([
            [login.id, true],
            [orphan.id, false],
            [docs.id, true],
        ]);
        expect(await archivable(carol!)).toEqual([
            [login.id, false],
            [orphan.id, false],
            [docs.id, false],
        ]);
        // The team owner may archive every task.
        expect(await archivable(alice!)).toEqual([
            [login.id, true],
            [orphan.id, true],
            [docs.id, true],
        ]);
        expect((await bob!.listTasks()).tasks[0]?.ownerUserId).toBe(bobId);

        // The owner joined both of their tasks; nobody else joined anything.
        const order = async (client: HappyAgentClient) =>
            (await client.listTasks({ scope: "joined" })).tasks.map((task) => task.id);
        expect(await order(bob!)).toEqual([docs.id, login.id]);
        expect(await order(carol!)).toEqual([]);

        const carolJoined = await carol!.joinTask(login.id, { mutationId: "carol-join" });
        expect(carolJoined.membership).toMatchObject({ taskId: login.id, userId: carolId });
        expect((await carol!.joinTask(login.id)).membership).toEqual(carolJoined.membership);
        await bob!.reorderTask(login.id, { afterId: null });
        expect(await order(bob!)).toEqual([login.id, docs.id]);
        expect(await order(carol!)).toEqual([login.id]);
        expect((await carol!.getTask(docs.id)).membership).toBeNull();
        await expect(carol!.reorderTask(docs.id, { afterId: null })).rejects.toMatchObject({
            status: 409,
        });

        const bootstrap = await carol!.getDesktopBootstrap();
        expect(bootstrap.tasks?.map((task) => task.id)).toEqual([login.id, orphan.id, docs.id]);
        expect(bootstrap.taskMemberships).toEqual([carolJoined.membership]);

        // A member who does not own a task cannot archive it, whatever version they hold.
        const current = (await carol!.getTask(login.id)).task;
        await expect(
            carol!.archiveTask(login.id, { ifMatch: current.version }),
        ).rejects.toMatchObject({ status: 403, code: "forbidden" });
        await expect(
            bob!.archiveTask(orphan.id, { ifMatch: (await bob!.getTask(orphan.id)).task.version }),
        ).rejects.toMatchObject({ status: 403, code: "forbidden" });
        const archived = await bob!.archiveTask(login.id, { ifMatch: current.version });
        expect(archived.task.status).toBe("archived");
        await expect(
            bob!.unarchiveTask(login.id, { ifMatch: current.version }),
        ).rejects.toMatchObject({ status: 409 });
        await expect(
            carol!.unarchiveTask(login.id, { ifMatch: archived.task.version }),
        ).rejects.toMatchObject({ status: 403 });
        const restored = await alice!.unarchiveTask(login.id, { ifMatch: archived.task.version });
        expect(restored.task.status).toBe("active");
        const orphanArchived = await alice!.archiveTask(orphan.id, {
            ifMatch: (await alice!.getTask(orphan.id)).task.version,
        });
        expect(orphanArchived.task.status).toBe("archived");

        // Leaving never archives: not when the owner leaves, nor when the last member does.
        const ownerLeft = await bob!.leaveTask(login.id);
        expect(ownerLeft).toMatchObject({
            membership: null,
            task: { status: "active", ownerUserId: bobId },
        });
        expect(await order(carol!)).toEqual([login.id]);
        const lastLeft = await carol!.leaveTask(login.id, { mutationId: "carol-leave" });
        expect(lastLeft.task.status).toBe("active");
        expect((await carol!.leaveTask(login.id)).membership).toBeNull();
        expect((await alice!.getTask(login.id)).task.status).toBe("active");

        // Membership events reach only the member; task events reach everyone.
        const types = async (client: HappyAgentClient) =>
            (await client.getEvents({ after: before })).events
                .filter((event: HappyAgentEvent) => event.type.startsWith("task."))
                .map((event: HappyAgentEvent) => event.type);
        expect(await types(carol!)).toEqual([
            "task.created",
            "task.created",
            "task.created",
            "task.joined",
            "task.updated",
            "task.updated",
            "task.updated",
            "task.left",
        ]);
        expect(await types(bob!)).toEqual([
            "task.created",
            "task.joined",
            "task.created",
            "task.created",
            "task.joined",
            "task.reordered",
            "task.updated",
            "task.updated",
            "task.updated",
            "task.left",
        ]);
        const carolEvents = (await carol!.getEvents({ after: before })).events;
        expect(carolEvents.find((event) => event.type === "task.left")?.payload).toEqual({
            membership: { ...carolJoined.membership, userId: carolId },
            mutationId: "carol-leave",
        });

        // The task's agent is an ordinary agent whose lifecycle belongs to the task.
        const { agent } = await carol!.getAgent(login.agentId);
        expect(agent).toMatchObject({
            workspaceId: login.workspaceId,
            userVisible: true,
            managedByAnotherAgent: false,
            orderKey: null,
        });
        await expect(carol!.archiveAgent(login.agentId, {})).rejects.toMatchObject({
            status: 409,
        });
        // Every member reaches the task's workspace by its ID, though no listing names it.
        await expect(carol!.getWorkspace(login.workspaceId)).resolves.toMatchObject({
            workspace: { kind: "task", taskId: login.id },
        });

        // A person who creates a task owns it, and anyone may rename it.
        const carolTask = await carol!.createTask({ name: "Carol's task" });
        expect(carolTask.task).toMatchObject({ ownerUserId: carolId, canArchive: true });
        expect(carolTask.membership?.userId).toBe(carolId);
        // Its folder exists as soon as creation answers.
        await expect(carol!.getFileTree(carolTask.task.workspaceId)).resolves.toEqual({
            entries: [],
            nextCursor: null,
        });
        expect((await bob!.getTask(carolTask.task.id)).task.canArchive).toBe(false);
        expect((await bob!.getTask(carolTask.task.id)).membership).toBeNull();
        const bobRenamed = await bob!.renameTask(
            carolTask.task.id,
            { name: "Shared task" },
            { ifMatch: carolTask.task.version },
        );
        expect(bobRenamed.task).toMatchObject({ name: "Shared task", ownerUserId: carolId });

        // A client shows the owner's photo through the users routes.
        const { profile } = await bob!.getProfile();
        await bob!.setProfilePhoto(
            { contentType: "image/png", data: PNG },
            {
                ifMatch: profile.version,
            },
        );
        const [owner] = (await carol!.getUsers([bobId])).users;
        expect(owner?.photo?.thumbhash).toEqual(expect.any(String));
        const photo = await carol!.getUserPhoto(bobId);
        // The same normalized image the owner sees as their own profile photo.
        expect(photo).toEqual(await bob!.getProfilePhoto());
        expect(photo?.data.byteLength).toBeGreaterThan(0);
        await expect(carol!.getUserPhoto(carolId)).rejects.toMatchObject({ status: 404 });
    }, 60_000);
});

async function start(team: boolean): Promise<{
    runtime: HappyAgentRuntime;
    endpoint: string;
    token: (subject: string) => Promise<string>;
}> {
    // Task folders are recorded canonically; macOS reaches the temporary directory through a link.
    const root = await realpath(await mkdtemp(join(tmpdir(), "task-api-")));
    cleanups.push(async () => await rm(root, { recursive: true, force: true }));
    const happyHome = join(root, ".happy");
    const configPath = join(
        root,
        process.platform === "darwin" ? "Happy/Config" : "happy/config",
        "happy.toml",
    );
    await mkdir(dirname(configPath), { recursive: true });
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const clientId = "client_01KZD3XE9YAFAMT0P8TD4HP73E";
    if (team) {
        await writeFile(
            configPath,
            [
                "[feature.team]",
                "enabled = true",
                'host = "127.0.0.1"',
                "port = 0",
                'workos_organization_id = "org_tasks"',
                'owner_workos_user_id = "user_alice"',
            ].join("\n"),
        );
        const jwk = { ...(await exportJWK(publicKey)), alg: "RS256", kid: "tasks", use: "sig" };
        const nativeFetch = globalThis.fetch;
        vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) =>
            String(input).includes("api.workos.com/sso/jwks/")
                ? Promise.resolve(Response.json({ keys: [jwk] }))
                : nativeFetch(input, init),
        );
    }
    const providers = new AgentProviders();
    providers.add("gym", new ScriptedProvider([]), "codex");
    let server: Server | undefined;
    let endpoint = "";
    const runtime = await startHappyAgentRuntime({
        happyHome,
        inference: {
            providers,
            models: [
                {
                    id: "gym/model",
                    providerId: "gym",
                    name: "Gym",
                    defaultEffort: "medium",
                    effortLevels: ["medium"],
                },
            ],
        },
        onPrepared: async (prepared) => {
            server = createServer((request, response) => {
                void prepared.api.handleRequest(prepared.context("test.http"), request, response);
            });
            await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
            const address = server.address();
            if (!address || typeof address === "string") throw new Error("Missing address.");
            endpoint = `http://127.0.0.1:${address.port}`;
        },
    });
    cleanups.push(async () => {
        server?.closeAllConnections();
        if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
        await runtime.close();
    });
    return {
        runtime,
        endpoint,
        token: async (subject) =>
            await new SignJWT({ client_id: clientId, org_id: "org_tasks", sid: "session_tasks" })
                .setProtectedHeader({ alg: "RS256", kid: "tasks" })
                .setIssuer(`https://api.workos.com/user_management/${clientId}`)
                .setSubject(subject)
                .setIssuedAt()
                .setExpirationTime("5m")
                .sign(privateKey),
    };
}
