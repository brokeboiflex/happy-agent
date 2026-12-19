import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { isTrustedProject } from "../../sources/hooks/impl/isTrustedProject.js";

const roots: string[] = [];
afterEach(async () => {
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/** A trusted project, an untrusted folder beside it, and links to each. */
async function folders() {
    const root = await realpath(await mkdtemp(join(tmpdir(), "hook-trust-")));
    roots.push(root);
    const project = join(root, "project");
    const other = join(root, "other");
    await mkdir(join(project, "packages", "app"), { recursive: true });
    await mkdir(other);
    // Junctions need no privilege on Windows and are ordinary directory links elsewhere.
    const projectLink = join(root, "project-link");
    await symlink(project, projectLink, "junction");
    const escape = join(project, "escape");
    await symlink(other, escape, "junction");
    return { project, other, projectLink, escape };
}

describe("project hook trust", () => {
    it("trusts a project listed through a link when the agent works in its real folder", async () => {
        const { project, projectLink } = await folders();
        await expect(isTrustedProject(project, [projectLink])).resolves.toBe(true);
        await expect(
            isTrustedProject(join(project, "packages", "app"), [projectLink]),
        ).resolves.toBe(true);
    });

    it("trusts a project reached through a link when its real folder is listed", async () => {
        const { project, projectLink } = await folders();
        await expect(isTrustedProject(projectLink, [project])).resolves.toBe(true);
    });

    it("trusts a folder opened through a link inside the trusted project, but not at its own place", async () => {
        const { project, escape, other } = await folders();
        await expect(isTrustedProject(escape, [project])).resolves.toBe(true);
        await expect(isTrustedProject(other, [project])).resolves.toBe(false);
    });

    it("trusts nothing through a listed folder that does not exist or a relative entry", async () => {
        const { project } = await folders();
        await expect(isTrustedProject(project, [join(project, "..", "missing")])).resolves.toBe(
            false,
        );
        await expect(isTrustedProject(join(project, "missing"), [project])).resolves.toBe(false);
        await expect(isTrustedProject(project, ["project"])).resolves.toBe(false);
    });
});
