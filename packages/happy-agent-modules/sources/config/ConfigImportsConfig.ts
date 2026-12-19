import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import {
    KNOWN_CONFIG_IMPORT_SOURCES,
    knownConfigImportSourceSchema,
    type ConfigImportsPatch,
    type KnownConfigImportSource,
} from "@slopus/happy-agent-client";

/** Display labels for the built-in imported configuration sources. */
export const CONFIG_IMPORT_SOURCE_LABELS: Readonly<Record<KnownConfigImportSource, string>> =
    Object.freeze({
        claude_code: "Claude Code",
        codex: "Codex",
        antigravity: "Antigravity",
        opencode: "OpenCode",
        grok: "Grok CLI",
    });

/** How the daemon selects which imported source supplies global instructions. */
export const configImportsInstructionsSourceSchema = Type.Union([
    Type.Literal("auto"),
    Type.Literal("none"),
    knownConfigImportSourceSchema,
]);
export type ConfigImportsInstructionsSource = Static<typeof configImportsInstructionsSourceSchema>;

/** Per-source TOML table under `[imports.sources.<id>]`. */
export const configImportsSourceTomlSchema = Type.Object(
    {
        enabled: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
);
export type ConfigImportsSourceToml = Static<typeof configImportsSourceTomlSchema>;

/** The `[imports]` table in machine `happy.toml` and generated `runtime.toml`. */
export const configImportsTomlSchema = Type.Object(
    {
        instructions_source: Type.Optional(configImportsInstructionsSourceSchema),
        sources: Type.Optional(
            Type.Object(
                {
                    claude_code: Type.Optional(configImportsSourceTomlSchema),
                    codex: Type.Optional(configImportsSourceTomlSchema),
                    antigravity: Type.Optional(configImportsSourceTomlSchema),
                    opencode: Type.Optional(configImportsSourceTomlSchema),
                    grok: Type.Optional(configImportsSourceTomlSchema),
                },
                { additionalProperties: false },
            ),
        ),
    },
    { additionalProperties: false },
);
export type ConfigImportsToml = Static<typeof configImportsTomlSchema>;

/** Resolved import preferences for the daemon. */
export const configImportsResolvedSchema = Type.Object(
    {
        instructionsSource: configImportsInstructionsSourceSchema,
        sources: Type.Record(
            knownConfigImportSourceSchema,
            Type.Object({ enabled: Type.Boolean() }, { additionalProperties: false }),
        ),
    },
    { additionalProperties: false },
);
export type ConfigImportsPreferences = Static<typeof configImportsResolvedSchema>;

export const DEFAULT_CONFIG_IMPORTS_PREFERENCES: ConfigImportsPreferences = Object.freeze({
    instructionsSource: "auto",
    sources: Object.freeze({
        claude_code: Object.freeze({ enabled: true }),
        codex: Object.freeze({ enabled: true }),
        antigravity: Object.freeze({ enabled: true }),
        opencode: Object.freeze({ enabled: true }),
        grok: Object.freeze({ enabled: true }),
    }),
});

/** Validated, normalized runtime mutation for `[imports]`. */
export interface NormalizedConfigImportsPatch {
    readonly instructionsSource?: ConfigImportsInstructionsSource;
    readonly sources?: Readonly<
        Partial<Record<KnownConfigImportSource, { readonly enabled: boolean }>>
    >;
}

/** A proven, human-readable reason an imports settings change was refused. */
export class ConfigImportsSettingsError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ConfigImportsSettingsError";
    }
}

export function isKnownConfigImportSource(value: string): value is KnownConfigImportSource {
    return (KNOWN_CONFIG_IMPORT_SOURCES as readonly string[]).includes(value);
}

/** Human-readable display name for any known source ID, falling back to the raw ID. */
export function configImportSourceLabel(source: string): string {
    return isKnownConfigImportSource(source) ? CONFIG_IMPORT_SOURCE_LABELS[source] : source;
}

/** Validate a `PATCH /v0/config` `imports` object before mutating any state. */
export function validateConfigImportsPatch(
    patch: ConfigImportsPatch,
): NormalizedConfigImportsPatch {
    let instructionsSource: ConfigImportsInstructionsSource | undefined;
    if (patch.instructionsSource !== undefined) {
        if (patch.instructionsSource === null) {
            instructionsSource = "auto";
        } else if (
            patch.instructionsSource === "auto" ||
            patch.instructionsSource === "none" ||
            isKnownConfigImportSource(patch.instructionsSource)
        ) {
            instructionsSource = patch.instructionsSource;
        } else {
            throw new ConfigImportsSettingsError(
                `Unknown instructions source "${patch.instructionsSource}".`,
            );
        }
    }
    let sources:
        | Partial<Record<KnownConfigImportSource, { readonly enabled: boolean }>>
        | undefined;
    if (patch.sources !== undefined) {
        sources = {};
        for (const [id, value] of Object.entries(patch.sources)) {
            if (!isKnownConfigImportSource(id)) {
                throw new ConfigImportsSettingsError(`Unknown import source "${id}".`);
            }
            sources[id] = { enabled: value.enabled };
        }
    }
    if (
        instructionsSource === undefined &&
        (sources === undefined || Object.keys(sources).length === 0)
    ) {
        throw new ConfigImportsSettingsError("An imports update must change at least one setting.");
    }
    return {
        ...(instructionsSource === undefined ? {} : { instructionsSource }),
        ...(sources === undefined || Object.keys(sources).length === 0 ? {} : { sources }),
    };
}

/** Merge a TOML `[imports]` layer over existing resolved preferences. */
export function mergeConfigImportsPreferences(
    base: ConfigImportsPreferences,
    layer: ConfigImportsToml | undefined,
): ConfigImportsPreferences {
    if (layer === undefined) return base;
    const sources: Record<KnownConfigImportSource, { readonly enabled: boolean }> = {
        claude_code: { ...base.sources.claude_code },
        codex: { ...base.sources.codex },
        antigravity: { ...base.sources.antigravity },
        opencode: { ...base.sources.opencode },
        grok: { ...base.sources.grok },
    };
    if (layer.sources !== undefined) {
        for (const id of KNOWN_CONFIG_IMPORT_SOURCES) {
            const override = layer.sources[id];
            if (override?.enabled !== undefined) {
                sources[id] = { enabled: override.enabled };
            }
        }
    }
    return {
        instructionsSource: layer.instructions_source ?? base.instructionsSource,
        sources,
    };
}

/** Parse and validate an `[imports]` TOML table, reporting unknown keys through `recordUnknown`. */
export function readConfigImportsToml(
    value: unknown,
    recordUnknown: (path: string) => void,
): ConfigImportsToml | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new Error("imports must be a TOML table.");
    }
    const table = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(table)) {
        if (key === "instructions_source") {
            result[key] = entry;
        } else if (key === "sources") {
            if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
                throw new Error("imports.sources must be a TOML table.");
            }
            const parsedSources: Record<string, unknown> = {};
            for (const [sourceId, sourceTable] of Object.entries(
                entry as Record<string, unknown>,
            )) {
                if (!isKnownConfigImportSource(sourceId)) {
                    recordUnknown(`imports.sources.${sourceId}`);
                    continue;
                }
                if (
                    typeof sourceTable !== "object" ||
                    sourceTable === null ||
                    Array.isArray(sourceTable)
                ) {
                    throw new Error(`imports.sources.${sourceId} must be a TOML table.`);
                }
                const cleaned: Record<string, unknown> = {};
                for (const [field, fieldValue] of Object.entries(
                    sourceTable as Record<string, unknown>,
                )) {
                    if (field === "enabled") cleaned[field] = fieldValue;
                    else recordUnknown(`imports.sources.${sourceId}.${field}`);
                }
                parsedSources[sourceId] = cleaned;
            }
            result[key] = parsedSources;
        } else {
            recordUnknown(`imports.${key}`);
        }
    }
    if (!Value.Check(configImportsTomlSchema, result)) {
        throw new Error("imports has an invalid setting.");
    }
    return result;
}
