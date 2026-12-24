import type { ChildProcess } from "node:child_process";
import { homedir } from "node:os";

import type { HookCommandHandler } from "../HookConfiguration.js";
import type { Hook, HookDelivery, HookRunner, HookVerdict } from "./hookPorts.js";
import { interpretHookRun } from "./interpretHookRun.js";
import { killHookTree, runHookCommand } from "./runHookCommand.js";

/** A hook that is a command, as `HookFiles` reads it and `HookCommands` runs it. */
export interface HookCommand extends Hook {
    readonly handler: HookCommandHandler;
}

/**
 * Hooks as commands on this machine, with the stdin and exit-code contract Claude Code and Codex
 * share. A command starts in the agent's folder, or in the home folder when that folder is on
 * another machine.
 */
export class HookCommands implements HookRunner<HookCommand> {
    /** Commands still running, so shutdown can end them. */
    readonly #running = new Set<ChildProcess>();

    async run({ handler }: HookCommand, delivery: HookDelivery): Promise<HookVerdict> {
        const { event, folder, input } = delivery;
        const cwd = folder?.cwd ?? homedir();
        const run = await runHookCommand(handler, {
            cwd: folder?.onThisMachine === true ? folder.cwd : homedir(),
            environment: {
                ...process.env,
                HAPPY_PROJECT_DIR: cwd,
                // Hooks written for Claude Code find the project the way they expect.
                CLAUDE_PROJECT_DIR: cwd,
                HAPPY_HOOK_EVENT: event,
            },
            input: JSON.stringify({
                transcript_path: null,
                cwd,
                hook_event_name: event,
                ...input,
            }),
            running: this.#running,
        });
        return interpretHookRun(event, handler, run);
    }

    close(): void {
        for (const child of this.#running) killHookTree(child);
        this.#running.clear();
    }
}
