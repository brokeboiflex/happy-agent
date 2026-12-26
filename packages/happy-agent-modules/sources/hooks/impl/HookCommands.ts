import { homedir } from "node:os";

import type { HookCommand } from "@slopus/happy-agent-hooks";
import { HookProcesses } from "@slopus/happy-agent-hooks/node";

import type { AgentHook, HookDelivery, HookRunner, HookVerdict } from "./hookPorts.js";
import { interpretHookRun } from "./interpretHookRun.js";

/** A hook that is a command, as `HookFiles` reads it and `HookCommands` runs it. */
export interface AgentHookCommand extends AgentHook, HookCommand {}

/**
 * Hooks as commands on this machine, with the stdin and exit-code contract Claude Code and Codex
 * share. A command starts in the agent's folder, or in the home folder when that folder is on
 * another machine.
 */
export class HookCommands implements HookRunner<AgentHookCommand> {
    readonly #processes = new HookProcesses();

    async run(hook: AgentHookCommand, delivery: HookDelivery): Promise<HookVerdict> {
        const { event, folder, input } = delivery;
        const cwd = folder?.cwd ?? homedir();
        const run = await this.#processes.run(hook, {
            cwd: folder?.onThisMachine === true ? folder.cwd : homedir(),
            environment: {
                ...process.env,
                HAPPY_PROJECT_DIR: cwd,
                // Hooks written for Claude Code find the project the way they expect.
                CLAUDE_PROJECT_DIR: cwd,
                HAPPY_HOOK_EVENT: event,
            },
            input: { transcript_path: null, cwd, hook_event_name: event, ...input },
            stdout: "read",
        });
        return interpretHookRun(event, run);
    }

    close(): void {
        this.#processes.close();
    }
}
