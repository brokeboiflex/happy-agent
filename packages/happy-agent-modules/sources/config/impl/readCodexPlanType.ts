import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";

import { readRegularFile } from "../../utils/readRegularFile.js";

const MAX_AUTH_FILE_BYTES = 256 * 1_024;

const authSchema = Type.Object({
    tokens: Type.Object({ id_token: Type.String({ maxLength: MAX_AUTH_FILE_BYTES }) }),
});
const claimsSchema = Type.Object({
    "https://api.openai.com/auth": Type.Object({
        chatgpt_plan_type: Type.String({ minLength: 1, maxLength: 64 }),
    }),
});

/**
 * The ChatGPT plan a stored Codex login's ID token names, or undefined when it cannot be read.
 *
 * Anything but a regular file, such as a FIFO, names no plan and is never waited on, and a file
 * over the byte bound is refused before it is read.
 */
export async function readCodexPlanType(authFile: string): Promise<string | undefined> {
    try {
        const read = await readRegularFile(authFile, MAX_AUTH_FILE_BYTES, "refuse");
        if (read.state !== "read") return undefined;
        const text = new TextDecoder("utf-8", { fatal: true }).decode(read.bytes);
        const auth: unknown = JSON.parse(text);
        if (!Value.Check(authSchema, auth)) return undefined;
        const payload = auth.tokens.id_token.split(".")[1];
        if (payload === undefined) return undefined;
        const claims: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
        return Value.Check(claimsSchema, claims)
            ? claims["https://api.openai.com/auth"].chatgpt_plan_type.trim().toLowerCase()
            : undefined;
    } catch {
        // An unreadable login names no plan; credential contents never reach diagnostics.
        return undefined;
    }
}
