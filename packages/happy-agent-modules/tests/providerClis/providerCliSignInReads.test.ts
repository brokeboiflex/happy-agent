import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { checkProviderCliSignIn } from "../../sources/providerClis/impl/checkProviderCliSignIn.js";
import type { ProviderCliMachine } from "../../sources/providerClis/impl/providerCliCatalog.js";
import { Fifos, fifosExist } from "../support/fifo.js";

const roots: string[] = [];
const fifos = new Fifos();

afterEach(async () => {
    await fifos.release();
    await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

async function temporaryRoot(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "provider-cli-sign-in-reads-"));
    roots.push(root);
    return root;
}

/** A machine whose vendor homes are the test's own folders, never the person's. */
function machine(env: NodeJS.ProcessEnv): ProviderCliMachine {
    return { platform: process.platform, env, applications: [], programDirectories: [] };
}

/**
 * The sign-in a vendor program keeps on disk is read whenever the CLI list or an account's sign-in
 * is checked. Whatever stands at that path, the check answers and never waits.
 */
describe("a vendor program's stored sign-in", () => {
    it.runIf(fifosExist)(
        "is no Grok sign-in, without waiting, where a FIFO stands at auth.json",
        async () => {
            const root = await temporaryRoot();
            await fifos.make(join(root, "auth.json"));

            await expect(
                checkProviderCliSignIn("grok", null, machine({ GROK_HOME: root, HOME: root })),
            ).resolves.toEqual({ status: "signed_out", account: null });
        },
        5_000,
    );

    it.runIf(fifosExist)(
        "names no Codex account, without waiting, where a FIFO stands at auth.json",
        async () => {
            const root = await temporaryRoot();
            await fifos.make(join(root, "auth.json"));
            // A stand-in for `codex login status` that reports a sign-in.
            const codex = join(root, "codex");
            await writeFile(codex, '#!/bin/sh\necho "Logged in using ChatGPT"\n');
            await chmod(codex, 0o755);

            await expect(
                checkProviderCliSignIn("codex", codex, machine({ CODEX_HOME: root, HOME: root })),
            ).resolves.toEqual({ status: "signed_in", account: { email: null, plan: null } });
        },
        5_000,
    );
});
