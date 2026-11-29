import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

/**
 * Machine settings for the ComfyUI on this machine.
 *
 * `url` is where it listens. Omitted, the daemon asks `http://127.0.0.1:8188` and then
 * `http://127.0.0.1:8000`, the ports ComfyUI and its desktop app use by default.
 *
 * `enabled` decides whether the daemon looks at all. Omitted, it looks while `url` is set or
 * this installation has a peer; `true` looks on an installation with neither; `false` never
 * looks and offers no ComfyUI tools, even for a ComfyUI on another node.
 */
export const comfyuiConfigSchema = Type.Object(
    {
        enabled: Type.Optional(Type.Boolean()),
        url: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
    },
    { additionalProperties: false },
);
export type ComfyuiConfig = Static<typeof comfyuiConfigSchema>;

export function validateComfyuiConfig(value: unknown): asserts value is ComfyuiConfig {
    if (!Value.Check(comfyuiConfigSchema, value)) throw new Error("ComfyUI settings are invalid.");
    if (value.url === undefined) return;
    let url: URL;
    try {
        url = new URL(value.url);
    } catch {
        throw new Error(`The ComfyUI URL "${value.url}" is not a URL.`);
    }
    if (url.protocol !== "http:" && url.protocol !== "https:")
        throw new Error(`The ComfyUI URL "${value.url}" must begin with http:// or https://.`);
    if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "")
        throw new Error(
            `The ComfyUI URL "${value.url}" must name only a host, a port, and optionally a path.`,
        );
}
