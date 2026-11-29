import { isAbsolute } from "node:path";
import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

/**
 * Machine settings of the mesh. `transfer_roots` lists the folders file transfers with paired
 * nodes may read from and write into; each is absolute, `~`, or begins with `~/`. Omitted, it is
 * the home directory alone.
 */
export const meshConfigSchema = Type.Object(
    {
        transfer_roots: Type.Optional(
            Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), { maxItems: 64 }),
        ),
    },
    { additionalProperties: false },
);
export type MeshConfig = Static<typeof meshConfigSchema>;

export function validateMeshConfig(value: unknown): asserts value is MeshConfig {
    if (!Value.Check(meshConfigSchema, value)) throw new Error("Mesh settings are invalid.");
    for (const root of value.transfer_roots ?? []) {
        if (root !== "~" && !root.startsWith("~/") && !isAbsolute(root))
            throw new Error(
                `The mesh transfer root "${root}" must be an absolute path, "~", or begin with "~/".`,
            );
    }
}
