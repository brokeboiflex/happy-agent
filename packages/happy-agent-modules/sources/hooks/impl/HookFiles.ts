import { stat } from "node:fs/promises";
import { join } from "node:path";

import type { Context } from "@steve.kite/stdlib";
import { parse as parseToml, TomlError } from "smol-toml";

import type { ConfigModule } from "../../config/index.js";
import { readRegularFile } from "../../utils/readRegularFile.js";
import {
    parseHookFile,
    parseHookTable,
    type HookEventName,
    type ParsedHookFile,
    type ParsedHookTable,
} from "../HookConfiguration.js";
import { hookMatcherIsValid } from "./hookMatcher.js";
import type { HookCommand } from "./HookCommands.js";
import type { HookFolder, HookGroup, HookSource } from "./hookPorts.js";
import { isTrustedProject } from "./isTrustedProject.js";

/** The largest hook file read, the bound of every Happy Agent configuration file. */
const MAX_HOOK_FILE_BYTES = 1_048_576;

interface CachedFile<Parsed> {
    readonly stamp: string;
    readonly parsed: Parsed | undefined;
}

/**
 * Hooks written in files: the user's `hooks.json`, `[hooks]` in the user's `happy.toml`, and
 * `[hooks]` in a trusted project's. Files are reread when they change.
 */
export class HookFiles implements HookSource<HookCommand> {
    readonly #config: ConfigModule;
    readonly #fileCache = new Map<string, CachedFile<unknown>>();
    readonly #reported = new Set<string>();

    constructor(config: ConfigModule) {
        this.#config = config;
    }

    /** Every group one event has for an agent working in this folder, from every file. */
    async groups(
        ctx: Context,
        event: HookEventName,
        folder: HookFolder | undefined,
    ): Promise<readonly HookGroup<HookCommand>[]> {
        const paths = this.#config.configuration.paths;
        const userFile = await this.#cachedFile<ParsedHookFile>(
            ctx,
            paths.hooksConfigPath,
            (text, label) => parseHookFile(JSON.parse(text) as unknown, label),
        );
        if (userFile?.disableAllHooks === true) return [];
        const sources: { label: string; table: ParsedHookTable }[] = [];
        if (userFile !== undefined) sources.push({ label: paths.hooksConfigPath, table: userFile });
        const userToml = await this.#cachedFile<ParsedHookTable>(
            ctx,
            paths.globalConfigPath,
            tomlHooks,
        );
        if (userToml !== undefined)
            sources.push({ label: paths.globalConfigPath, table: userToml });
        if (
            folder !== undefined &&
            folder.onThisMachine &&
            (await isTrustedProject(folder.cwd, userFile?.trustedProjects ?? []))
        ) {
            const projectPath = join(folder.cwd, "happy.toml");
            const project = await this.#cachedFile<ParsedHookTable>(ctx, projectPath, tomlHooks);
            if (project !== undefined) sources.push({ label: projectPath, table: project });
        }
        return sources.flatMap(({ label, table }) =>
            (table.events.get(event) ?? []).map(({ matcher, handlers }) => ({
                matcher,
                hooks: handlers.map((handler) => ({
                    id: JSON.stringify([
                        handler.command,
                        handler.commandWindows,
                        handler.args,
                        handler.async,
                    ]),
                    label: `\`${handler.command}\` from ${label}`,
                    async: handler.async,
                    handler,
                })),
            })),
        );
    }

    /**
     * Reads and parses one file, again only when its size or modification time changed. A
     * missing file has no hooks; a broken one is reported once per version and contributes
     * nothing, so one bad edit never stops the hooks in the other files. So does anything but a
     * regular file, such as a FIFO, which is never waited on, and a file over the bound.
     */
    async #cachedFile<Parsed extends ParsedHookTable>(
        ctx: Context,
        path: string,
        parse: (text: string, label: string) => Parsed | undefined,
    ): Promise<Parsed | undefined> {
        let stamp: string;
        try {
            const info = await stat(path);
            stamp = `${String(info.mtimeMs)}:${String(info.size)}`;
        } catch {
            this.#fileCache.delete(path);
            return undefined;
        }
        const cached = this.#fileCache.get(path);
        if (cached?.stamp === stamp) return cached.parsed as Parsed | undefined;
        let parsed: Parsed | undefined;
        try {
            const text = await readHookFile(path);
            if (text === undefined) {
                this.#fileCache.delete(path);
                return undefined;
            }
            parsed = parse(text, path);
        } catch (error) {
            this.#reportOnce(
                ctx,
                `${path}@${stamp}`,
                `Hooks in ${path} were skipped: ${parseFailure(error)}`,
            );
            parsed = undefined;
        }
        if (parsed !== undefined) {
            for (const warning of parsed.warnings)
                this.#reportOnce(ctx, `${stamp}:${warning}`, warning);
            for (const [event, groups] of parsed.events)
                for (const group of groups)
                    if (!hookMatcherIsValid(group.matcher))
                        this.#reportOnce(
                            ctx,
                            `${stamp}:${event}:${String(group.matcher)}`,
                            `${path}: the ${event} matcher ${JSON.stringify(group.matcher)} is not a valid pattern and matches nothing.`,
                        );
        }
        this.#fileCache.set(path, { stamp, parsed });
        return parsed;
    }

    #reportOnce(ctx: Context, key: string, message: string): void {
        if (this.#reported.has(key)) return;
        this.#reported.add(key);
        ctx.log.warn(message);
    }
}

/**
 * The text of one hook file, or undefined when it is not there. Only a regular file within the
 * bound is read, and the open never waits, so a FIFO there cannot hold every event's hooks.
 */
async function readHookFile(path: string): Promise<string | undefined> {
    const read = await readRegularFile(path, MAX_HOOK_FILE_BYTES, "refuse");
    switch (read.state) {
        case "missing":
            return undefined;
        case "not_a_file":
            throw new Error("it is not a regular file.");
        case "too_large":
            throw new Error(`it is larger than the ${String(MAX_HOOK_FILE_BYTES)}-byte limit.`);
        case "read":
            try {
                return new TextDecoder("utf-8", { fatal: true }).decode(read.bytes);
            } catch {
                throw new Error("it is not valid UTF-8 text.");
            }
    }
}

/** The `[hooks]` table of a `happy.toml`, or nothing when it has none. */
function tomlHooks(text: string, label: string): ParsedHookTable | undefined {
    const table = parseToml(text);
    if (table.hooks === undefined) return undefined;
    return parseHookTable(table.hooks, `${label} [hooks]`);
}

/**
 * Why a hook file was not used, without repeating it: the TOML parser's message quotes the lines
 * around its mistake, and `happy.toml` holds provider keys, so a syntax mistake is told by where
 * it is. A JSON parser may quote the text too, so `hooks.json` is only said to be invalid.
 */
function parseFailure(error: unknown): string {
    if (error instanceof TomlError) {
        return `it is not valid TOML at line ${String(error.line)}, column ${String(error.column)}.`;
    }
    if (error instanceof SyntaxError) return "it is not valid JSON.";
    return error instanceof Error ? error.message : String(error);
}
