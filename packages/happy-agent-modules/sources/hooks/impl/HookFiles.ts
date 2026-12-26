import { join } from "node:path";

import type { HookGroup, HookTable } from "@slopus/happy-agent-hooks";
import { HookFileReader } from "@slopus/happy-agent-hooks/node";
import type { Context } from "@steve.kite/stdlib";
import { parse as parseToml, TomlError } from "smol-toml";

import type { ConfigModule } from "../../config/index.js";
import { parseHookFile, parseHookTable, type HookEventName } from "../HookConfiguration.js";
import type { AgentHookCommand } from "./HookCommands.js";
import type { HookFolder, HookSource } from "./hookPorts.js";
import { isTrustedProject } from "./isTrustedProject.js";

/**
 * Hooks written in files: the user's `hooks.json`, `[hooks]` in the user's `happy.toml`, and
 * `[hooks]` in a trusted project's. Files are reread when they change.
 */
export class HookFiles implements HookSource<AgentHookCommand> {
    readonly #config: ConfigModule;
    readonly #files = new HookFileReader();

    constructor(config: ConfigModule) {
        this.#config = config;
    }

    /** Every group one event has for an agent working in this folder, from every file. */
    async groups(
        ctx: Context,
        event: HookEventName,
        folder: HookFolder | undefined,
    ): Promise<readonly HookGroup<AgentHookCommand>[]> {
        const report = (message: string): void => ctx.log.warn(message);
        const { hooksConfigPath, globalConfigPath } = this.#config.configuration.paths;
        const userFile = await this.#files.read(hooksConfigPath, jsonHooks, report);
        if (userFile?.disableAllHooks === true) return [];
        const sources: { path: string; table: HookTable<HookEventName> | undefined }[] = [
            { path: hooksConfigPath, table: userFile },
            {
                path: globalConfigPath,
                table: await this.#files.read(globalConfigPath, tomlHooks, report),
            },
        ];
        if (
            folder !== undefined &&
            folder.onThisMachine &&
            (await isTrustedProject(folder.cwd, userFile?.trustedProjects ?? []))
        ) {
            const path = join(folder.cwd, "happy.toml");
            sources.push({ path, table: await this.#files.read(path, tomlHooks, report) });
        }
        return sources.flatMap(({ path, table }) =>
            (table?.events.get(event) ?? []).map(({ matcher, hooks }) => ({
                matcher,
                hooks: hooks.map((hook) => ({
                    ...hook,
                    label: `\`${hook.command}\` from ${path}`,
                })),
            })),
        );
    }
}

function jsonHooks(text: string, label: string) {
    return parseHookFile(JSON.parse(text) as unknown, label);
}

/**
 * The `[hooks]` table of a `happy.toml`, or nothing when it has none. The TOML parser's message
 * quotes the lines around its mistake, and `happy.toml` holds provider keys, so a mistake is told
 * by where it is.
 */
function tomlHooks(text: string, label: string): HookTable<HookEventName> | undefined {
    try {
        const { hooks } = parseToml(text);
        return hooks === undefined ? undefined : parseHookTable(hooks, `${label} [hooks]`);
    } catch (error) {
        if (!(error instanceof TomlError)) throw error;
        throw new Error(
            `it is not valid TOML at line ${String(error.line)}, column ${String(error.column)}.`,
        );
    }
}
