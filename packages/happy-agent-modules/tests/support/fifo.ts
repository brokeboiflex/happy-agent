import { execFile as execFileCallback } from "node:child_process";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { promisify } from "node:util";

const execFile = promisify(execFileCallback);

/** Windows has no FIFOs. */
export const fifosExist = process.platform !== "win32";

/**
 * FIFOs at the paths of files the code under test reads. Opening one for reading waits for a
 * writer that never comes, so a reader that does not refuse it is stuck there for good.
 */
export class Fifos {
    readonly #paths: string[] = [];

    async make(path: string): Promise<string> {
        await execFile("mkfifo", [path]);
        this.#paths.push(path);
        return path;
    }

    /** A FIFO the code under test makes itself, such as a copy of one of these. */
    track(path: string): void {
        this.#paths.push(path);
    }

    /**
     * Lets any reader still waiting on one of the FIFOs go on, so a regression fails its test
     * instead of holding a thread of the test process forever. Opening one for writing without
     * blocking fails when nothing is reading it, which is the case once readers never wait.
     */
    async release(): Promise<void> {
        await Promise.all(
            this.#paths.splice(0).map(async (path) => {
                try {
                    const writer = await open(path, constants.O_WRONLY | constants.O_NONBLOCK);
                    await writer.close();
                } catch {
                    // Nothing was waiting on it.
                }
            }),
        );
    }
}
