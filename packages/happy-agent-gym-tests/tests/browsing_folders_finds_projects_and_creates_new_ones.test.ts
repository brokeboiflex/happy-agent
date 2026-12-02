import { mkdir, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { Value } from "@sinclair/typebox/value";
import { createAgentGym, type AgentGym } from "@slopus/happy-agent-gym";
import { afterEach, describe, expect, it } from "vitest";

// Folder browsing and `create` are newer than the published client the gym is pinned to. These
// scenarios call the routes directly and hold every answer to this repository's client schemas.
import {
    folderListResponseSchema,
    projectResponseSchema,
    type FolderListResponse,
    type ProjectResponse,
} from "../../happy-agent-client/sources/protocol/projects.js";

const running: AgentGym[] = [];
afterEach(async () => {
    await Promise.all(running.splice(0).map(async (gym) => await gym.dispose()));
});

/** A folder of folders beside the gym's workspace, named the way the daemon names it. */
async function fixture(gym: AgentGym): Promise<string> {
    const root = join(dirname(gym.workspacePath), "browse");
    const programming = join(root, "programming");
    for (const name of ["Alpha", "beta", "repo/.git", ".hidden"]) {
        await mkdir(join(programming, name), { recursive: true });
    }
    await mkdir(join(root, "elsewhere", "target"), { recursive: true });
    await writeFile(join(programming, "notes.txt"), "not a folder\n");
    await symlink(join(root, "elsewhere", "target"), join(programming, "linked"));
    await symlink(join(root, "nowhere"), join(programming, "dangling"));
    return await realpath(programming);
}

async function list(gym: AgentGym, path: string) {
    return await gym.raw.request<FolderListResponse>(
        "GET",
        `/v0/folders?path=${encodeURIComponent(path)}`,
    );
}

async function register(gym: AgentGym, body: Record<string, unknown>) {
    return await gym.raw.request<ProjectResponse>("POST", "/v0/projects", body);
}

describe("browsing folders to choose or create a project", () => {
    it("lists only folders, sorted, with the projects already in them", async () => {
        const gym = await createAgentGym();
        running.push(gym);
        const programming = await fixture(gym);
        const { project } = await gym.client.registerProject({
            path: join(programming, "repo"),
        });

        const listed = await list(gym, programming);
        expect(listed.status).toBe(200);
        expect(Value.Check(folderListResponseSchema, listed.body)).toBe(true);
        expect(listed.body.folder).toMatchObject({
            path: programming,
            name: "programming",
            parent: dirname(programming),
        });
        expect(listed.body.truncated).toBeUndefined();
        // Files, dot-folders, and links to nothing are left out; a link to a folder is one.
        expect(listed.body.entries).toEqual([
            { name: "Alpha", path: join(programming, "Alpha"), projectId: null, git: false },
            { name: "beta", path: join(programming, "beta"), projectId: null, git: false },
            { name: "linked", path: join(programming, "linked"), projectId: null, git: false },
            { name: "repo", path: join(programming, "repo"), projectId: project.id, git: true },
        ]);

        const missing = await list(gym, join(programming, "nope"));
        expect([missing.status, missing.body]).toMatchObject([404, { code: "not_found" }]);
        const relative = await list(gym, "programming");
        expect([relative.status, relative.body]).toMatchObject([400, { code: "invalid_request" }]);
        const file = await list(gym, join(programming, "notes.txt"));
        expect([file.status, file.body]).toMatchObject([400, { code: "invalid_request" }]);
    });

    it("creates one missing folder as a project, and answers the same project again", async () => {
        const gym = await createAgentGym();
        running.push(gym);
        const programming = await fixture(gym);
        const path = join(programming, "new-app");

        const created = await register(gym, { path, create: true });
        expect(created.status).toBe(200);
        expect(Value.Check(projectResponseSchema, created.body)).toBe(true);
        expect(created.body.project.compute).toEqual({ type: "host", path });
        expect((await stat(path)).isDirectory()).toBe(true);

        const again = await register(gym, { path, create: true });
        expect(again.status).toBe(200);
        expect(again.body.project.id).toBe(created.body.project.id);
        const listed = await list(gym, programming);
        expect(listed.body.entries.find((entry) => entry.name === "new-app")).toEqual({
            name: "new-app",
            path,
            projectId: created.body.project.id,
            git: false,
        });

        // Only the last segment is made, it must be a plain name, and without `create` nothing is.
        for (const refused of [
            { path: join(programming, "missing", "child"), create: true },
            { path: `${programming}/..`, create: true },
            { path: join(programming, "a".repeat(256)), create: true },
            { path: join(programming, "notes.txt", "child"), create: true },
            { path: join(programming, "not-created") },
        ]) {
            const answer = await register(gym, refused);
            expect([answer.status, answer.body]).toMatchObject([400, { code: "invalid_request" }]);
        }
        await expect(stat(join(programming, "missing"))).rejects.toMatchObject({
            code: "ENOENT",
        });
        await expect(stat(join(programming, "not-created"))).rejects.toMatchObject({
            code: "ENOENT",
        });
    });
});
