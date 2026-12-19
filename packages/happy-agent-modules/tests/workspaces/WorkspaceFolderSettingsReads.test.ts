import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { Compute } from "@slopus/happy-agent-compute";
import { createId } from "@paralleldrive/cuid2";
import { afterEach, describe, expect, it, vi } from "vitest";

import { durableFunctionsMigrations } from "../../sources/durableFunctions/index.js";
import { GitModule } from "../../sources/git/index.js";
import { projectMigrations } from "../../sources/projects/index.js";
import { workspaceMigrations, type Workspace } from "../../sources/workspaces/index.js";
import { cleanupRoots, createRoot, gitRunner } from "../git/helpers.js";
import { testConfigRootedAt } from "../support/configModule.js";
import { Fifos, fifosExist } from "../support/fifo.js";
import { moduleDatabase } from "../support/moduleDatabase.js";
import { workspacesCatalogFrom } from "../support/workspacesModule.js";

/** The largest project `happy.toml` the workspaces module reads. */
const MAX_PROJECT_CONFIG_BYTES = 1_048_576;

const fifos = new Fifos();

afterEach(async () => {
    await fifos.release();
    await cleanupRoots();
});

/**
 * A project's `happy.toml` says what a new workspace syncs and runs, and it is read through the
 * machine the project is on, which for a project on this computer is the daemon's own host
 * compute. Whatever is at that path, a workspace still gets made.
 */
describe("a project's happy.toml as workspaces read it", () => {
    it.runIf(fifosExist)(
        "provisions a workspace whose project has a FIFO for happy.toml",
        async () => {
            const world = await createWorld("workspace-settings-fifo");
            try {
                const repository = await world.project();
                await fifos.make(join(repository, "happy.toml"));

                const workspace = await world.createWorkspace();
                // The workspace is a copy of the folder, so it holds a FIFO there too.
                fifos.track(join(workspace.path, "happy.toml"));

                await expect(world.waitForReady(workspace.id)).resolves.toMatchObject({
                    status: "ready",
                });
            } finally {
                await world.close();
            }
        },
        20_000,
    );

    it("never reads more of a project's happy.toml than its bound", async () => {
        const world = await createWorld("workspace-settings-bound");
        try {
            const repository = await world.project();
            await writeFile(
                join(repository, "happy.toml"),
                `# ${"x".repeat(8 * MAX_PROJECT_CONFIG_BYTES)}\n`,
                "utf8",
            );

            const workspace = await world.createWorkspace();

            await expect(world.waitForReady(workspace.id)).resolves.toMatchObject({
                status: "ready",
            });
            const settingsReads = world.reads.filter((read) => read.path.endsWith("happy.toml"));
            expect(Math.max(0, ...settingsReads.map((read) => read.bytes))).toBeLessThanOrEqual(
                MAX_PROJECT_CONFIG_BYTES + 1,
            );
        } finally {
            await world.close();
        }
    }, 20_000);

    it("runs no setup command from a happy.toml that is not UTF-8 text", async () => {
        const world = await createWorld("workspace-settings-utf8");
        try {
            const repository = await world.project();
            await writeFile(
                join(repository, "happy.toml"),
                Buffer.concat([
                    Buffer.from(
                        `[workspace]\nsetup_commands = ['''node -e "require('node:fs').writeFileSync('setup-ran.txt','ran')"''']\n# caf`,
                    ),
                    Buffer.from([0xe9]),
                    Buffer.from("\n"),
                ]),
            );

            const workspace = await world.createWorkspace();

            const ready = await world.waitForReady(workspace.id);
            expect(existsSync(join(ready.path, "setup-ran.txt"))).toBe(false);
        } finally {
            await world.close();
        }
    }, 20_000);
});

async function createWorld(name: string) {
    const root = await createRoot(`happy-${name}-`);
    const config = await testConfigRootedAt(root);
    const git = GitModule.withRunner(gitRunner);
    const { durableFunctions, projects, runners, start, workspaces } = workspacesCatalogFrom(
        config,
        git,
    );
    // Every read the workspaces module makes through a machine, and how many bytes it got back.
    const reads: { readonly path: string; readonly bytes: number }[] = [];
    const machine = runners.machine.bind(runners);
    vi.spyOn(runners, "machine").mockImplementation(async (runnerId?: string) =>
        recordingReads(await machine(runnerId), reads),
    );
    const database = moduleDatabase(
        [...durableFunctionsMigrations, ...projectMigrations, ...workspaceMigrations],
        `${name}-database`,
    );
    await database.ready;
    await start(database.context);
    const projectId = "project-a";
    return {
        reads,
        /** A project made of a plain folder, which a workspace copies; answers the folder. */
        project: async (): Promise<string> => {
            const repository = join(root, "project");
            await mkdir(repository);
            await writeFile(join(repository, "project.txt"), "project\n", "utf8");
            await projects.create(database.context, {
                id: projectId,
                repositoryRef: git.normalizeProjectCwd(repository),
                name: "Project",
            });
            await projects.probe(database.context, projectId);
            await projects.markInitializationReady(database.context, projectId);
            return repository;
        },
        createWorkspace: async (): Promise<Workspace> => {
            const workspace = await workspaces.createWorkspace(database.context, projectId, {
                id: createId(),
                name: "Settings",
            });
            if (workspace === undefined) throw new Error("The workspace was not created.");
            return workspace;
        },
        waitForReady: async (workspaceId: string): Promise<Workspace> => {
            let workspace: Workspace | undefined;
            await vi.waitFor(
                async () => {
                    workspace = await workspaces.get(database.context, workspaceId);
                    expect(workspace?.status).toBe("ready");
                },
                { timeout: 15_000 },
            );
            return workspace!;
        },
        close: async () => {
            durableFunctions.stop();
            await workspaces.close(database.context);
            database.close();
            vi.restoreAllMocks();
        },
    };
}

/** `machine`, recording the size of what each read of a file returns into `reads`. */
function recordingReads(
    machine: Compute,
    reads: { readonly path: string; readonly bytes: number }[],
): Compute {
    const fs = new Proxy(machine.fs, {
        get(target, key) {
            const value: unknown = Reflect.get(target, key);
            if (typeof value !== "function") return value;
            if (key !== "readFile" && key !== "readFileBuffer") return value.bind(target);
            return async (...args: unknown[]) => {
                const result = (await value.apply(target, args)) as string | Uint8Array;
                reads.push({
                    path: String(args[1]),
                    bytes:
                        typeof result === "string" ? Buffer.byteLength(result) : result.byteLength,
                });
                return result;
            };
        },
    });
    return new Proxy(machine, {
        get(target, key) {
            if (key === "fs") return fs;
            const value: unknown = Reflect.get(target, key);
            return typeof value === "function" ? value.bind(target) : value;
        },
    });
}
