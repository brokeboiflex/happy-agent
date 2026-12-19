import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
    importHappyCredentials,
    readExternalHappyCredentialFingerprint,
} from "../../sources/happy/credentials/importHappyCredentials.js";
import { readHappyCliMachineId } from "../../sources/happy/credentials/readHappyCliMachineId.js";
import { resolveHappyConnectionTarget } from "../../sources/happy/index.js";
import { Fifos, fifosExist } from "../support/fifo.js";

const directories: string[] = [];
const fifos = new Fifos();

afterEach(async () => {
    await fifos.release();
    await Promise.all(
        directories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })),
    );
});

/** A home whose Happy CLI folder holds FIFOs where its login and settings belong. */
async function homeWithFifos(): Promise<{ dataDirectory: string; home: string; cli: string }> {
    const root = await mkdtemp(join(tmpdir(), "happy-cli-file-reads-"));
    directories.push(root);
    const home = join(root, "home");
    const cli = join(home, ".happy");
    await mkdir(cli, { recursive: true });
    await fifos.make(join(cli, "access.key"));
    await fifos.make(join(cli, "settings.json"));
    return { dataDirectory: join(home, ".happy-agent"), home, cli };
}

/**
 * Happy CLI's `access.key` and `settings.json` are read when the daemon starts, when a pairing
 * starts, and whenever the machine registers. Whatever stands at those paths, the reads answer
 * at once and never wait.
 */
describe("Happy CLI's login and settings", () => {
    it.runIf(fifosExist)(
        "adopt nothing from FIFOs, without waiting",
        async () => {
            const { dataDirectory, home } = await homeWithFifos();

            await expect(
                importHappyCredentials({ dataDirectory, environment: {}, homeDirectory: home }),
            ).resolves.toBeUndefined();
            await expect(
                readExternalHappyCredentialFingerprint({ environment: {}, homeDirectory: home }),
            ).resolves.toBeUndefined();
        },
        5_000,
    );

    it.runIf(fifosExist)(
        "name no Happy CLI machine from FIFOs, without waiting",
        async () => {
            const { cli } = await homeWithFifos();

            await expect(readHappyCliMachineId(cli)).resolves.toBeUndefined();
        },
        5_000,
    );

    it.runIf(fifosExist)(
        "choose the default server for a pairing when settings.json is a FIFO, without waiting",
        async () => {
            const { dataDirectory, home } = await homeWithFifos();

            await expect(
                resolveHappyConnectionTarget({
                    dataDirectory,
                    environment: {},
                    homeDirectory: home,
                }),
            ).resolves.toEqual({
                credentialsPath: join(dataDirectory, "happy", "access.key"),
                serverUrl: "https://api.cluster-fluster.com",
                settingsPath: join(dataDirectory, "happy", "settings.json"),
            });
        },
        5_000,
    );
});
