import { join } from "node:path";

import type { KnownConfigImportSource } from "@slopus/happy-agent-client";

import { CONFIG_IMPORT_SOURCE_LABELS } from "../ConfigImportsConfig.js";

/** One user-level file or folder of an imported source, with the name a person knows it by. */
export interface ConfigImportPath {
    readonly path: string;
    /** The home-relative spelling, such as `~/.claude.json`, for readable errors. */
    readonly display: string;
}

/** One instructions file candidate, carrying its basename for status reporting. */
export interface ConfigImportInstructionsPath extends ConfigImportPath {
    readonly name: string;
}

/** Where one tool keeps the configuration Happy Agent imports from it. */
export interface ConfigImportSourcePaths {
    readonly source: KnownConfigImportSource;
    /** The tool's own name, for readable errors and UI labels. */
    readonly label: string;
    /** Candidate MCP server files in priority order; the first existing file is read. */
    readonly mcpServers: readonly ConfigImportPath[];
    /** Candidate global instructions files in priority order; empty when the tool has none. */
    readonly instructions: readonly ConfigImportInstructionsPath[];
    /** Skill container folders scanned for this source. */
    readonly skills: readonly ConfigImportPath[];
}

/**
 * The user-level files supported coding agents keep under `home`, in precedence order after Happy
 * Agent's own configuration: Claude Code, Codex, Antigravity, OpenCode, Grok CLI.
 */
export function configImportPaths(home: string): readonly ConfigImportSourcePaths[] {
    const at = (...segments: string[]): ConfigImportPath => ({
        path: join(home, ...segments),
        display: `~/${segments.join("/")}`,
    });
    return [
        {
            source: "claude_code",
            label: CONFIG_IMPORT_SOURCE_LABELS.claude_code,
            mcpServers: [at(".claude.json")],
            instructions: [{ ...at(".claude", "CLAUDE.md"), name: "CLAUDE.md" }],
            skills: [at(".claude", "skills")],
        },
        {
            source: "codex",
            label: CONFIG_IMPORT_SOURCE_LABELS.codex,
            mcpServers: [at(".codex", "config.toml")],
            instructions: [{ ...at(".codex", "AGENTS.md"), name: "AGENTS.md" }],
            skills: [at(".codex", "skills")],
        },
        {
            source: "antigravity",
            label: CONFIG_IMPORT_SOURCE_LABELS.antigravity,
            mcpServers: [
                at(".gemini", "config", "mcp_config.json"),
                at(".gemini", "settings.json"),
            ],
            instructions: [
                { ...at(".gemini", "GEMINI.md"), name: "GEMINI.md" },
                { ...at(".gemini", "AGENTS.md"), name: "AGENTS.md" },
            ],
            skills: [at(".gemini", "config", "skills"), at(".gemini", "antigravity-cli", "skills")],
        },
        {
            source: "opencode",
            label: CONFIG_IMPORT_SOURCE_LABELS.opencode,
            mcpServers: [
                at(".config", "opencode", "opencode.jsonc"),
                at(".config", "opencode", "opencode.json"),
            ],
            instructions: [{ ...at(".config", "opencode", "AGENTS.md"), name: "AGENTS.md" }],
            skills: [at(".config", "opencode", "skills")],
        },
        {
            source: "grok",
            label: CONFIG_IMPORT_SOURCE_LABELS.grok,
            mcpServers: [at(".grok", "config.toml")],
            instructions: [],
            skills: [at(".grok", "skills")],
        },
    ];
}
