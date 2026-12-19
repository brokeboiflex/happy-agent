import { stat } from "node:fs/promises";

import type { KnownConfigImportSource } from "@slopus/happy-agent-client";

import {
    DEFAULT_CONFIG_IMPORTS_PREFERENCES,
    type ConfigImportsInstructionsSource,
    type ConfigImportsPreferences,
} from "../ConfigImportsConfig.js";
import {
    configImportPaths,
    type ConfigImportInstructionsPath,
    type ConfigImportPath,
    type ConfigImportSourcePaths,
} from "./configImportPaths.js";
import {
    MISSING_MCP_SERVERS,
    type ImportedMcpServer,
    type ImportedMcpServers,
} from "./ImportedMcpServers.js";
import { readAntigravityMcpServers } from "./readAntigravityMcpServers.js";
import { readClaudeCodeMcpServers } from "./readClaudeCodeMcpServers.js";
import { readCodexMcpServers } from "./readCodexMcpServers.js";
import { readGrokMcpServers } from "./readGrokMcpServers.js";
import { readImportFile, type ImportFile } from "./readImportFile.js";
import { readOpenCodeMcpServers } from "./readOpenCodeMcpServers.js";
import { scanSkillFolder, type ScannedSkill, type SkillFolderScan } from "./scanSkillFolder.js";

/** The bound of the global instructions document, which each imported file shares. */
export const MAX_IMPORTED_INSTRUCTIONS_BYTES = 256 * 1_024;

/** One imported instructions file, which agents read after the global instructions document. */
export interface ImportedInstructions {
    readonly source: KnownConfigImportSource;
    readonly path: string;
    readonly text: string;
}

/** An instructions file present on disk that was skipped because another source was selected. */
export interface SkippedImportedInstructions {
    readonly name: string;
    readonly because: KnownConfigImportSource;
}

/** What was read from one source, before Happy Agent's own MCP servers take precedence. */
export interface ConfigImportRead {
    readonly source: KnownConfigImportSource;
    readonly label: string;
    readonly found: boolean;
    readonly enabled: boolean;
    /** Basename of the source's non-empty instructions file when present on disk, or null. */
    readonly instructionsFile: string | null;
    /** The source's MCP servers Happy Agent can run, by name. */
    readonly mcpServers: Readonly<Record<string, ImportedMcpServer>>;
    /** Names of the source's MCP servers Happy Agent cannot run. */
    readonly unsupportedMcpServers: readonly string[];
    readonly instructions?: ImportedInstructions;
    /** The instructions file left out because another source was chosen instead. */
    readonly skippedInstructions?: SkippedImportedInstructions;
    /** Readable skill folders agents scan for this source. */
    readonly skillDirectories: readonly string[];
    /** Folders holding a `SKILL.md` across the source's skill folders, before precedence. */
    readonly skills: number;
    /**
     * The skills in the source's skill folders, in walk order, each with its `SKILL.md` by
     * canonical path, so a skill that is Happy Agent's own global skill linked into the folder is
     * known as one.
     */
    readonly scannedSkills: readonly ScannedSkill[];
    readonly errors: readonly string[];
}

/** Everything one sync read, in memory only. */
export interface ConfigImports {
    readonly syncedAt: number;
    readonly instructionsSource: ConfigImportsInstructionsSource;
    /** Supported sources in precedence order. */
    readonly sources: readonly ConfigImportRead[];
    /**
     * The skills in Happy Agent's own machine skill folders when the folders were read, which
     * outrank imported ones of the same name while agents can use them. Read only when an enabled
     * source has a skill to compare.
     */
    readonly hermitSkills: readonly ScannedSkill[];
}

interface RawInstructionsProbe {
    readonly anyExists: boolean;
    readonly candidate?: {
        readonly path: ConfigImportInstructionsPath;
        readonly file: ImportFile;
    };
}

interface RawSkillFoldersRead {
    readonly anyExists: boolean;
    readonly directories: readonly string[];
    readonly skills: readonly ScannedSkill[];
    readonly errors: readonly string[];
}

interface RawSourceRead {
    readonly paths: ConfigImportSourcePaths;
    readonly enabled: boolean;
    readonly found: boolean;
    readonly mcp: ImportedMcpServers;
    readonly instructions: RawInstructionsProbe;
    readonly skills: RawSkillFoldersRead;
}

/**
 * Read the supported coding agents' user-level configuration under `home` according to
 * `preferences`. Nothing is copied: the result is what the daemon keeps until the next sync. A
 * file that fails to read or parse becomes that source's error and keeps nothing else from being
 * imported. A disabled source still probes whether its files exist (`found` and
 * `instructionsFile`) so UIs can display and re-enable it, while importing nothing.
 */
export async function readConfigImports(
    home: string,
    hermitSkillFolders: readonly string[],
    now: number,
    preferences: ConfigImportsPreferences = DEFAULT_CONFIG_IMPORTS_PREFERENCES,
): Promise<ConfigImports> {
    const allPaths = configImportPaths(home);
    const rawSources = await Promise.all(
        allPaths.map(
            async (paths) => await readOneSource(paths, preferences.sources[paths.source].enabled),
        ),
    );

    const anyEnabledSkills = rawSources.some((raw) => raw.enabled && raw.skills.skills.length > 0);
    // Happy Agent's own skills matter only once an enabled source has an imported skill to compare.
    const hermitSkills = !anyEnabledSkills
        ? []
        : (await Promise.all(hermitSkillFolders.map(scanSkillFolder))).flatMap(
              (scan) => scan.skills,
          );

    const instructionsSource = preferences.instructionsSource;
    const chosenInstructionsSource: KnownConfigImportSource | undefined =
        instructionsSource === "none"
            ? undefined
            : instructionsSource === "auto"
              ? rawSources.find((raw) => raw.enabled && raw.instructions.candidate !== undefined)
                    ?.paths.source
              : instructionsSource;

    const sources = rawSources.map((raw) => buildSourceRead(raw, chosenInstructionsSource));
    return {
        syncedAt: now,
        instructionsSource,
        sources,
        hermitSkills,
    };
}

async function readOneSource(
    paths: ConfigImportSourcePaths,
    enabled: boolean,
): Promise<RawSourceRead> {
    if (!enabled) {
        const [mcpExists, instructions, skillsExists] = await Promise.all([
            anyRegularFileExists(paths.mcpServers),
            probeInstructions(paths.instructions),
            anyDirectoryExists(paths.skills),
        ]);
        return {
            paths,
            enabled: false,
            found: mcpExists || instructions.anyExists || skillsExists,
            mcp: MISSING_MCP_SERVERS,
            instructions,
            skills: { anyExists: skillsExists, directories: [], skills: [], errors: [] },
        };
    }

    const [mcp, instructions, skills] = await Promise.all([
        readSourceMcpServers(paths),
        probeInstructions(paths.instructions),
        readSourceSkills(paths),
    ]);
    return {
        paths,
        enabled: true,
        found: mcp.exists || instructions.anyExists || skills.anyExists,
        mcp,
        instructions,
        skills,
    };
}

async function readSourceMcpServers(paths: ConfigImportSourcePaths): Promise<ImportedMcpServers> {
    switch (paths.source) {
        case "claude_code":
            return await readClaudeCodeMcpServers(paths.mcpServers[0]!);
        case "codex":
            return await readCodexMcpServers(paths.mcpServers[0]!);
        case "antigravity":
            return await readAntigravityMcpServers(paths.mcpServers);
        case "opencode":
            return await readOpenCodeMcpServers(paths.mcpServers);
        case "grok":
            return await readGrokMcpServers(paths.mcpServers[0]!);
    }
}

async function probeInstructions(
    candidates: readonly ConfigImportInstructionsPath[],
): Promise<RawInstructionsProbe> {
    let anyExists = false;
    for (const candidatePath of candidates) {
        const file = await readImportFile(candidatePath.path, MAX_IMPORTED_INSTRUCTIONS_BYTES);
        if (file.state !== "missing") anyExists = true;
        if (hasInstructions(file)) {
            return { anyExists: true, candidate: { path: candidatePath, file } };
        }
    }
    return { anyExists };
}

async function readSourceSkills(paths: ConfigImportSourcePaths): Promise<RawSkillFoldersRead> {
    const scans: readonly (readonly [ConfigImportPath, SkillFolderScan])[] = await Promise.all(
        paths.skills.map(async (folder) => [folder, await scanSkillFolder(folder.path)] as const),
    );
    let anyExists = false;
    const directories: string[] = [];
    const skills: ScannedSkill[] = [];
    const seenDocuments = new Set<string>();
    const errors: string[] = [];
    for (const [folder, scan] of scans) {
        if (!scan.exists) continue;
        anyExists = true;
        if (scan.problem === "unreadable") {
            errors.push(`${paths.label}'s skill folder ${folder.display} could not be read.`);
            continue;
        }
        if (scan.problem === "incomplete") {
            errors.push(
                `${paths.label}'s skill folder ${folder.display} is too large to count completely, so its skill count is partial.`,
            );
        }
        directories.push(folder.path);
        for (const skill of scan.skills) {
            if (seenDocuments.has(skill.document)) continue;
            seenDocuments.add(skill.document);
            skills.push(skill);
        }
    }
    return { anyExists, directories, skills, errors };
}

function buildSourceRead(
    raw: RawSourceRead,
    chosenInstructionsSource: KnownConfigImportSource | undefined,
): ConfigImportRead {
    const { paths } = raw;
    const instructionsCandidate = raw.instructions.candidate;
    const instructionsFile = instructionsCandidate?.path.name ?? null;

    if (!raw.enabled) {
        return {
            source: paths.source,
            label: paths.label,
            found: raw.found,
            enabled: false,
            instructionsFile,
            mcpServers: {},
            unsupportedMcpServers: [],
            skillDirectories: [],
            skills: 0,
            scannedSkills: [],
            errors: [],
        };
    }

    const errors: string[] = [
        ...(raw.mcp.error === undefined ? [] : [raw.mcp.error]),
        ...raw.skills.errors,
    ];
    let instructions: ImportedInstructions | undefined;
    let skippedInstructions: SkippedImportedInstructions | undefined;

    if (instructionsCandidate !== undefined) {
        if (chosenInstructionsSource === paths.source) {
            const { path: filePath, file } = instructionsCandidate;
            if (file.state === "read" && file.text.trim().length > 0) {
                instructions = {
                    source: paths.source,
                    path: filePath.path,
                    text: file.text,
                };
            } else if (file.state === "too_large") {
                errors.push(
                    `${paths.label}'s instructions file ${filePath.display} is larger than 256 KB, so it was not imported.`,
                );
            } else if (file.state === "unreadable") {
                errors.push(
                    `${paths.label}'s instructions file ${filePath.display} could not be read, so it was not imported.`,
                );
            } else if (file.state === "not_utf8") {
                errors.push(
                    `${paths.label}'s instructions file ${filePath.display} is not valid UTF-8 text, so it was not imported.`,
                );
            }
        } else if (chosenInstructionsSource !== undefined) {
            skippedInstructions = {
                name: instructionsCandidate.path.name,
                because: chosenInstructionsSource,
            };
        }
    }

    return {
        source: paths.source,
        label: paths.label,
        found: raw.found,
        enabled: true,
        instructionsFile,
        mcpServers: raw.mcp.servers,
        unsupportedMcpServers: raw.mcp.unsupported,
        ...(instructions === undefined ? {} : { instructions }),
        ...(skippedInstructions === undefined ? {} : { skippedInstructions }),
        skillDirectories: raw.skills.directories,
        skills: raw.skills.skills.length,
        scannedSkills: raw.skills.skills,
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

async function anyRegularFileExists(paths: readonly ConfigImportPath[]): Promise<boolean> {
    for (const candidate of paths) {
        try {
            const info = await stat(candidate.path);
            if (!info.isDirectory() && info.size > 0) return true;
        } catch {
            // Missing or unreadable candidate does not stop later candidates.
        }
    }
    return false;
}

async function anyDirectoryExists(paths: readonly ConfigImportPath[]): Promise<boolean> {
    for (const candidate of paths) {
        try {
            if ((await stat(candidate.path)).isDirectory()) return true;
        } catch {
            // Missing or unreadable candidate does not stop later candidates.
        }
    }
    return false;
}
