import { join } from "node:path";

import type { ConfigImportSource } from "@slopus/happy-agent-client";

/** One user-level file or folder of an imported source, with the name a person knows it by. */
export interface ConfigImportPath {
    readonly path: string;
    /** The home-relative spelling, such as `~/.claude.json`, for readable errors. */
    readonly display: string;
}

/** Where one tool keeps the configuration Happy Agent imports from it. */
export interface ConfigImportSourcePaths {
    readonly source: ConfigImportSource;
    /** The tool's own name, for readable errors. */
    readonly label: string;
    readonly mcpServers: ConfigImportPath;
    readonly instructions: ConfigImportPath & { readonly name: string };
    readonly skills: ConfigImportPath;
}

/**
 * The user-level files Claude Code and Codex keep under `home`, Claude Code first: the order in
 * which their items take precedence after Happy Agent's own configuration.
 */
export function configImportPaths(home: string): readonly ConfigImportSourcePaths[] {
    const at = (...segments: string[]): ConfigImportPath => ({
        path: join(home, ...segments),
        display: `~/${segments.join("/")}`,
    });
    return [
        {
            source: "claude_code",
            label: "Claude Code",
            mcpServers: at(".claude.json"),
            instructions: { ...at(".claude", "CLAUDE.md"), name: "CLAUDE.md" },
            skills: at(".claude", "skills"),
        },
        {
            source: "codex",
            label: "Codex",
            mcpServers: at(".codex", "config.toml"),
            instructions: { ...at(".codex", "AGENTS.md"), name: "AGENTS.md" },
            skills: at(".codex", "skills"),
        },
    ];
}
