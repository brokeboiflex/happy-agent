import { readProviderLogin } from "./readProviderLogin.js";

/**
 * How close to expiry the Codex CLI and app let an access token get before they renew it:
 * `CHATGPT_ACCESS_TOKEN_REFRESH_WINDOW_MINUTES` in openai/codex `codex-rs/login/src/auth/manager.rs`.
 */
const CODEX_RENEWAL_WINDOW_MS = 5 * 60 * 1_000;

/**
 * Whether the daemon may renew a Codex sign-in it shares with the Codex app and CLI now.
 *
 * That sign-in's refresh token is single-use, and an exchange whose answer never reaches the file
 * leaves a spent token behind for every holder. So the daemon renews it no earlier than Codex
 * itself would: once its access token is within Codex's renewal window or has lapsed. Until then
 * the Codex app and CLI renew it as they use it, and the daemon reads what they wrote. A login
 * whose expiry cannot be read is left to the provider's own rule.
 */
export async function isSharedCodexLoginDue(authFile: string, now: number): Promise<boolean> {
    const login = await readProviderLogin({ kind: "codex", authFile });
    if (login?.expiresAt === undefined || login.expiresAt === null) return true;
    return login.expiresAt - now <= CODEX_RENEWAL_WINDOW_MS;
}
