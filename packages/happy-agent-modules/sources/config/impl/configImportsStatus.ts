import type {
    ConfigImportSkipped,
    ConfigImports as ConfigImportsStatus,
} from "@slopus/happy-agent-client";

import type { MergedMcpServers } from "./mergeImportedMcpServers.js";
import type { ConfigImports } from "./readConfigImports.js";
import type { ScannedSkill } from "./scanSkillFolder.js";

/** The most skipped items one source reports. */
const MAX_SKIPPED = 200;
/** A skipped item's name is shown, so an absurdly long one is cut. */
const MAX_SKIPPED_NAME_LENGTH = 256;

/**
 * What was imported, as `GET /v0/config` reports it: one entry per source, Claude Code first.
 * Skipped servers come first, then a skipped instructions file, then skipped skills.
 * `applyError` is why the last sync's change could not be put into use, or `null`.
 *
 * Skills are decided as agent discovery decides them. A skill whose `SKILL.md` is among
 * `unavailableGlobalSkills`, the installed global skills the person disabled or that are broken,
 * is passed by wherever it is found, also when another tool's folder links to it. A source offers
 * a name when one of its skills of that name is not passed by. A name is skipped because of
 * Happy Agent when one of its own skills of that name is not passed by, or when every skill of
 * that name in the source is a global skill passed by, which is Happy Agent's own to decide; a
 * Codex name is skipped because of Claude Code when Claude Code's folder offers it. Every other
 * name in the folder, counted once, is one agents are offered: `skillsImported`, counted from the
 * whole folder as read rather than from the bounded `skipped` list.
 */
export function configImportsStatus(
    imports: ConfigImports,
    merged: MergedMcpServers,
    unavailableGlobalSkills: ReadonlySet<string>,
    applyError: string | null,
): ConfigImportsStatus {
    const available = (skill: ScannedSkill) => !unavailableGlobalSkills.has(skill.document);
    const hermitSkills = new Set(imports.hermitSkills.filter(available).map((skill) => skill.name));
    const providedFirst = new Map<string, "hermit" | "claude_code">(
        [...hermitSkills].map((name) => [name, "hermit"]),
    );
    const sources = imports.sources.map((read) => {
        const names = [...new Set(read.scannedSkills.map((skill) => skill.name))].sort(byText);
        const offeredHere = new Set(
            read.scannedSkills.filter(available).map((skill) => skill.name),
        );
        const skippedSkills: ConfigImportSkipped[] = [];
        const offered: string[] = [];
        for (const name of names) {
            const because = offeredHere.has(name) ? providedFirst.get(name) : "hermit";
            if (because === undefined) offered.push(name);
            else skippedSkills.push({ kind: "skill", name, because });
        }
        // What Claude Code offers outranks Codex's skills of the same name.
        if (read.source === "claude_code") {
            for (const name of offered) providedFirst.set(name, "claude_code");
        }
        const skipped: ConfigImportSkipped[] = [
            ...(merged.skipped.get(read.source) ?? []),
            ...(read.skippedInstructions === undefined
                ? []
                : [
                      {
                          kind: "instructions" as const,
                          name: read.skippedInstructions,
                          because: "claude_code" as const,
                      },
                  ]),
            ...skippedSkills,
        ];
        return {
            source: read.source,
            found: read.found,
            mcpServers: merged.imported.get(read.source) ?? 0,
            instructions: read.instructions !== undefined,
            skills: read.skills,
            skillsImported: offered.length,
            skipped: skipped.slice(0, MAX_SKIPPED).map((item) => ({
                ...item,
                name: item.name.slice(0, MAX_SKIPPED_NAME_LENGTH),
            })),
            error: read.errors.length === 0 ? null : read.errors.join(" "),
        };
    });
    return { syncedAt: imports.syncedAt, applyError, sources };
}

function byText(left: string, right: string): number {
    return left < right ? -1 : left > right ? 1 : 0;
}
