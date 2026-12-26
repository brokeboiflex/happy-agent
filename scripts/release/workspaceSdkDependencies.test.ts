import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

/**
 * The SDK packages this fork builds from its own workspace rather than consuming from npm.
 *
 * pnpm gives a `workspace:*` link and a version pin two separate copies of the same package, and
 * two copies mean two copies of every class: `instanceof` fails across the seam, and an error
 * thrown by one copy is not recognized by the other. Every package therefore has to link the one
 * workspace copy, and pnpm's root override has to point there too, so that a published package
 * declaring one of these resolves the same copy.
 */
const WORKSPACE_SDK_PACKAGES = [
    "@slopus/happy-providers",
    "@slopus/happy-agent-base",
    "@slopus/happy-agent-client",
    "@slopus/happy-agent-compute",
    "@slopus/happy-agent-hooks",
] as const;

const DEPENDENCY_FIELDS = [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
] as const;

const PACKAGES_DIRECTORY = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "packages");

async function rootOverride(dependency: string): Promise<string | undefined> {
    const manifest = JSON.parse(
        await readFile(join(PACKAGES_DIRECTORY, "..", "package.json"), "utf8"),
    ) as { pnpm?: { overrides?: Record<string, string> } };
    return manifest.pnpm?.overrides?.[dependency];
}

async function declarations(dependency: string): Promise<readonly string[]> {
    const found: string[] = [];
    for (const entry of await readdir(PACKAGES_DIRECTORY, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const manifestPath = join(PACKAGES_DIRECTORY, entry.name, "package.json");
        const manifest = await readFile(manifestPath, "utf8").catch(() => undefined);
        if (manifest === undefined) continue;
        const parsed = JSON.parse(manifest) as Partial<
            Record<(typeof DEPENDENCY_FIELDS)[number], Record<string, string>>
        >;
        for (const field of DEPENDENCY_FIELDS) {
            const declared = parsed[field]?.[dependency];
            if (declared !== undefined) found.push(`${entry.name} ${field}: ${declared}`);
        }
    }
    return found;
}

describe("workspace SDK dependencies", () => {
    for (const dependency of WORKSPACE_SDK_PACKAGES) {
        it(`resolves ${dependency} to the one workspace copy everywhere`, async () => {
            const declared = await declarations(dependency);
            assert.ok(declared.length > 0, `No package declares ${dependency}.`);

            const pinned = declared.filter((line) => !line.endsWith(": workspace:*"));
            assert.deepEqual(
                pinned,
                [],
                `${dependency} must come from the workspace, but some packages pin another copy.`,
            );
            assert.equal(
                await rootOverride(dependency),
                "workspace:*",
                `The root pnpm override must point ${dependency} at the workspace.`,
            );
        });
    }
});
