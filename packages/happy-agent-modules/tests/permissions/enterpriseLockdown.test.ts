import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
    Agent,
    agentPermissionMode,
    defineAgentTool,
    type AgentPermissionMode,
} from "@slopus/happy-agent-base";
import type { SessionEvent } from "@slopus/happy-providers";
import { Type } from "@sinclair/typebox";
import { createRootContext, type Context } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it } from "vitest";

import type { AutoModule } from "../../sources/auto/index.js";
import { ConfigModule } from "../../sources/config/index.js";
import {
    PermissionsModule,
    type PermissionReviewRequest,
    type PermissionReviewer,
} from "../../sources/permissions/index.js";
import { agentWorld } from "../support/agentWorld.js";
import { ScriptedCommandsComputeModule } from "../support/computeModule.js";
import { providersOf, sharedKV, textTurn, toolCallTurn, user } from "../support/fixtures.js";
import { resolveModuleRuntime } from "../support/moduleHooks.js";
import { ScriptedProvider } from "../support/ScriptedProvider.js";

const ctx = createRootContext().named("happy-agent-modules-enterprise-lockdown");
const ran: { tool: string; mode: AgentPermissionMode }[] = [];
const temporaryDirectories: string[] = [];

afterEach(async () => {
    ran.length = 0;
    await Promise.all(
        temporaryDirectories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
    );
});

const routineTool = defineAgentTool({
    name: "look",
    returnType: Type.Object({}),
    shouldReviewInAutoMode: () => false,
    execute: (toolCtx: Context) => {
        ran.push({ tool: "look", mode: agentPermissionMode(toolCtx) });
        return Promise.resolve({});
    },
    toLLM: () => [{ type: "text", text: "looked" }],
});

const reviewedTool = defineAgentTool({
    name: "edit",
    returnType: Type.Object({}),
    shouldReviewInAutoMode: () => true,
    describeAutoPermissionAction: () => "Edit a file inside the workspace.",
    execute: (toolCtx: Context) => {
        ran.push({ tool: "edit", mode: agentPermissionMode(toolCtx) });
        return Promise.resolve({});
    },
    toLLM: () => [{ type: "text", text: "edited" }],
});

const escalatingTool = defineAgentTool({
    name: "publish",
    returnType: Type.Object({}),
    shouldReviewInAutoMode: () => true,
    shouldRunInFullAccessInAutoMode: () => true,
    describeAutoPermissionAction: () => "Publish to /etc/hosts, outside the workspace.",
    execute: (toolCtx: Context) => {
        ran.push({ tool: "publish", mode: agentPermissionMode(toolCtx) });
        return Promise.resolve({});
    },
    toLLM: () => [{ type: "text", text: "published" }],
});

async function config(lockdown: boolean): Promise<ConfigModule> {
    const root = await mkdtemp(join(tmpdir(), "happy-lockdown-permissions-"));
    temporaryDirectories.push(root);
    const globalPath = join(
        root,
        process.platform === "darwin" ? "Happy/Config" : "happy/config",
        "happy.toml",
    );
    await mkdir(join(globalPath, ".."), { recursive: true });
    await writeFile(globalPath, `[settings]\nenterprise_lockdown = ${lockdown}\n`);
    return await ConfigModule.load(join(root, ".happy"), {
        probeDefaultHarnesses: false,
    });
}

function allowingReviewer(): PermissionReviewer & {
    readonly seen: PermissionReviewRequest[];
} {
    const seen: PermissionReviewRequest[] = [];
    return {
        seen,
        review: (_reviewCtx, request) => {
            seen.push(request);
            return Promise.resolve({
                outcome: "allowed",
                risk: "low",
                userAuthorization: "high",
            });
        },
    };
}

async function run(
    lockdown: boolean,
    permissionMode: AgentPermissionMode,
    script: SessionEvent[][],
) {
    const world = await agentWorld();
    const provider = new ScriptedProvider(script);
    const reviewer = allowingReviewer();
    const permissions = new PermissionsModule(
        new ScriptedCommandsComputeModule(),
        { reviewer } as unknown as AutoModule,
        await config(lockdown),
    );
    const agent = await Agent.create(ctx, {
        id: `lockdown-${permissionMode}-${lockdown}`,
        providers: providersOf(provider),
        provider: "scripted",
        persistence: world.storage.persistence(`lockdown-${permissionMode}-${lockdown}`),
        sharedKV: sharedKV(),
        modules: [await resolveModuleRuntime(ctx, permissions)],
        initialState: { tools: [routineTool, reviewedTool, escalatingTool] },
        permissionMode,
    });
    await agent.send(ctx, user("go"));
    await agent.waitForIdle();
    await agent.close();
    const results = (provider.sessions[0]?.requests ?? []).flatMap((request) =>
        request.context.messages.flatMap((message) =>
            message.role === "tool"
                ? message.content.flatMap((block) => (block.type === "text" ? [block.text] : []))
                : [],
        ),
    );
    return { results, reviewer };
}

describe("enterprise lockdown permissions", () => {
    it("runs nothing in Full access", async () => {
        const { results } = await run(true, "full_access", [
            toolCallTurn("call-1", "look", "{}"),
            textTurn("done"),
        ]);
        expect(ran).toEqual([]);
        expect(results.join("\n")).toContain("enterprise policy turns off");
    });

    it("refuses an Auto elevation without asking the reviewer", async () => {
        const { results, reviewer } = await run(true, "auto", [
            toolCallTurn("call-1", "publish", "{}"),
            toolCallTurn("call-2", "edit", "{}"),
            toolCallTurn("call-3", "look", "{}"),
            textTurn("done"),
        ]);
        expect(ran).toEqual([
            { tool: "edit", mode: "auto" },
            { tool: "look", mode: "auto" },
        ]);
        expect(reviewer.seen.map((request) => request.action)).toEqual([
            "Edit a file inside the workspace.",
        ]);
        expect(results.join("\n")).toContain("enterprise policy does not allow");
    });

    it("leaves Full access and elevation alone without lockdown", async () => {
        await run(false, "full_access", [toolCallTurn("call-1", "look", "{}"), textTurn("done")]);
        await run(false, "auto", [toolCallTurn("call-1", "publish", "{}"), textTurn("done")]);
        expect(ran).toEqual([
            { tool: "look", mode: "full_access" },
            { tool: "publish", mode: "full_access" },
        ]);
    });
});
