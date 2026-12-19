import type { ConfigImportSource } from "@slopus/happy-agent-client";

import { configImportPaths, type ConfigImportSourcePaths } from "./configImportPaths.js";
import type { ImportedMcpServer, ImportedMcpServers } from "./ImportedMcpServers.js";
import { readClaudeCodeMcpServers } from "./readClaudeCodeMcpServers.js";
import { readCodexMcpServers } from "./readCodexMcpServers.js";
import { readImportFile, type ImportFile } from "./readImportFile.js";
import { scanSkillFolder, type ScannedSkill, type SkillFolderScan } from "./scanSkillFolder.js";

/** The bound of the global instructions document, which each imported file shares. */
export const MAX_IMPORTED_INSTRUCTIONS_BYTES = 256 * 1_024;

/** One imported instructions file, which agents read after the global instructions document. */
export interface ImportedInstructions {
    readonly source: ConfigImportSource;
    readonly path: string;
    readonly text: string;
}

/** What was read from one source, before Happy Agent's own MCP servers take precedence. */
export interface ConfigImportRead {
    readonly source: ConfigImportSource;
    readonly found: boolean;
    /** The source's MCP servers Happy Agent can run, by name. */
    readonly mcpServers: Readonly<Record<string, ImportedMcpServer>>;
    /** Names of the source's MCP servers Happy Agent cannot run. */
    readonly unsupportedMcpServers: readonly string[];
    readonly instructions?: ImportedInstructions;
    /** The instructions file left out because Claude Code's was imported instead. */
    readonly skippedInstructions?: string;
    /** The skill folder agents scan, when it is a folder that could be read. */
    readonly skillDirectory?: string;
    /** Folders holding a `SKILL.md` in the skill folder, before precedence. */
    readonly skills: number;
    /**
     * The skills in the skill folder, in walk order, each with its `SKILL.md` by canonical path,
     * so a skill that is Happy Agent's own global skill linked into the folder is known as one.
     */
    readonly scannedSkills: readonly ScannedSkill[];
    readonly errors: readonly string[];
}

/** Everything one sync read, in memory only. */
export interface ConfigImports {
    readonly syncedAt: number;
    /** Claude Code first, then Codex. */
    readonly sources: readonly ConfigImportRead[];
    /**
     * The skills in Happy Agent's own machine skill folders when the folders were read, which
     * outrank imported ones of the same name while agents can use them. Read only when a source
     * has a skill to compare.
     */
    readonly hermitSkills: readonly ScannedSkill[];
}

/**
 * Read the Claude Code and Codex configuration under `home`. Nothing is copied: the result is
 * what the daemon keeps until the next sync. A file that fails to read or parse becomes that
 * source's error and keeps nothing else from being imported. Nothing is read from the daemon's
 * environment: what Codex reads from its environment is read where a server starts or is reached.
 *
 * `hermitSkillFolders` are Happy Agent's own machine skill folders, `~/.agents/skills` and those
 * `[skills] directories` names.
 */
export async function readConfigImports(
    home: string,
    hermitSkillFolders: readonly string[],
    now: number,
): Promise<ConfigImports> {
    const [claudePaths, codexPaths] = configImportPaths(home) as [
        ConfigImportSourcePaths,
        ConfigImportSourcePaths,
    ];
    const [claudeMcp, codexMcp, claudeFile, codexFile, claudeSkills, codexSkills] =
        await Promise.all([
            readClaudeCodeMcpServers(claudePaths.mcpServers),
            readCodexMcpServers(codexPaths.mcpServers),
            readImportFile(claudePaths.instructions.path, MAX_IMPORTED_INSTRUCTIONS_BYTES),
            readImportFile(codexPaths.instructions.path, MAX_IMPORTED_INSTRUCTIONS_BYTES),
            scanSkillFolder(claudePaths.skills.path),
            scanSkillFolder(codexPaths.skills.path),
        ]);
    // Happy Agent's own skills matter only once there is an imported skill to compare.
    const hermitSkills =
        claudeSkills.skills.length + codexSkills.skills.length === 0
            ? []
            : (await Promise.all(hermitSkillFolders.map(scanSkillFolder))).flatMap(
                  (scan) => scan.skills,
              );
    // One instructions file is imported: Claude Code's when it exists and is not empty, otherwise
    // Codex's.
    const claudeChosen = hasInstructions(claudeFile);
    return {
        syncedAt: now,
        sources: [
            sourceRead(claudePaths, claudeMcp, claudeFile, true, claudeSkills),
            sourceRead(codexPaths, codexMcp, codexFile, !claudeChosen, codexSkills),
        ],
        hermitSkills,
    };
}

function sourceRead(
    paths: ConfigImportSourcePaths,
    mcp: ImportedMcpServers,
    instructionsFile: ImportFile,
    instructionsChosen: boolean,
    skills: SkillFolderScan,
): ConfigImportRead {
    const errors: string[] = mcp.error === undefined ? [] : [mcp.error];
    let instructions: ImportedInstructions | undefined;
    let skippedInstructions: string | undefined;
    if (!instructionsChosen) {
        if (hasInstructions(instructionsFile)) skippedInstructions = paths.instructions.name;
    } else if (instructionsFile.state === "read" && instructionsFile.text.trim().length > 0) {
        instructions = {
            source: paths.source,
            path: paths.instructions.path,
            text: instructionsFile.text,
        };
    } else if (instructionsFile.state === "too_large") {
        errors.push(
            `${paths.label}'s instructions file ${paths.instructions.display} is larger than 256 KB, so it was not imported.`,
        );
    } else if (instructionsFile.state === "unreadable") {
        errors.push(
            `${paths.label}'s instructions file ${paths.instructions.display} could not be read, so it was not imported.`,
        );
    } else if (instructionsFile.state === "not_utf8") {
        errors.push(
            `${paths.label}'s instructions file ${paths.instructions.display} is not valid UTF-8 text, so it was not imported.`,
        );
    }
    if (skills.problem === "unreadable") {
        errors.push(`${paths.label}'s skill folder ${paths.skills.display} could not be read.`);
    } else if (skills.problem === "incomplete") {
        errors.push(
            `${paths.label}'s skill folder ${paths.skills.display} is too large to count completely, so its skill count is partial.`,
        );
    }
    return {
        source: paths.source,
        found: mcp.exists || instructionsFile.state !== "missing" || skills.exists,
        mcpServers: mcp.servers,
        unsupportedMcpServers: mcp.unsupported,
        ...(instructions === undefined ? {} : { instructions }),
        ...(skippedInstructions === undefined ? {} : { skippedInstructions }),
        // A folder that cannot be read offers agents nothing, so it is reported, not handed out.
        // One too large to count is handed out: discovery and the runner mirror walk it under
        // their own bounds, and the mirror keeps an imported folder's failure to itself.
        ...(skills.exists && skills.problem !== "unreadable"
            ? { skillDirectory: paths.skills.path }
            : {}),
        skills: skills.skills.length,
        scannedSkills: skills.skills,
        errors,
    };
}

/**
 * Whether an instructions file counts as present: there and not empty. A file too large,
 * unreadable, or not UTF-8 text is present, though it cannot be imported.
 */
function hasInstructions(file: ImportFile): boolean {
    return file.state !== "missing" && (file.state !== "read" || file.text.trim().length > 0);
}
