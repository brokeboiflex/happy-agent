import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { CodexProvider, CodexSessionCredential } from "@slopus/happy-providers";
import { createRootContext } from "@steve.kite/stdlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigModule } from "../../sources/config/index.js";

/*
 * The Codex app, the Codex CLI and the daemon all read one ChatGPT sign-in from
 * `$CODEX_HOME/auth.json`. Its refresh token is single-use: an exchange whose answer never reaches
 * the file (the daemon stopped, the computer slept, the network dropped) leaves a spent token
 * there, and every holder is then refused with `refresh_token_reused`. These scenarios run in a
 * throwaway home with fake tokens and a local token endpoint that spends refresh tokens the way
 * OpenAI's does.
 */

const ctx = createRootContext().named("shared-codex-sign-in-test");
const MINUTE = 60 * 1_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const CODEX_APP = "codex-app";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("a Codex sign-in the daemon shares with the Codex app", () => {
    it("is left to the Codex app while valid, so an exchange that never returns cannot sign both out", async () => {
        const home = await throwawayHome();
        const endpoint = await tokenEndpoint({ loseDaemonAnswers: true });
        vi.useFakeTimers({ toFake: ["Date"] });
        const start = Date.now();
        // As before the reported failures: renewed nine days ago, three hours of access left.
        await writeLogin(home.authFile, {
            expiresAt: start + 3 * HOUR,
            renewedAt: start - 9 * DAY,
            refreshToken: "refresh-0",
        });
        const before = await readFile(home.authFile, "utf8");
        const config = await configuration(home, "[providers.codex]\nenabled = true");
        expect(config.providerCredentialSource("codex")).toBe("system");

        await config.refreshProviderCredentials(ctx);
        expect(endpoint.exchanges).toEqual([]);
        expect(await readFile(home.authFile, "utf8")).toBe(before);

        // The access token lapses, and the Codex app renews its sign-in the way it always does.
        vi.setSystemTime(start + 3 * HOUR + MINUTE);
        expect(await codexAppUse(home.authFile, endpoint.url)).toBe("renewed");
        const renewed = await readLogin(home.authFile);

        await config.refreshProviderCredentials(ctx);
        expect(endpoint.exchanges).toEqual([{ holder: CODEX_APP, outcome: "issued" }]);
        expect(await accessTokenOf(config)).toBe(renewed.tokens.access_token);
    });

    it("is renewed by the daemon once it has lapsed and no other holder renewed it", async () => {
        const home = await throwawayHome();
        const endpoint = await tokenEndpoint();
        await writeLogin(home.authFile, {
            expiresAt: Date.now() - MINUTE,
            renewedAt: Date.now() - 10 * DAY,
            refreshToken: "refresh-0",
        });
        const config = await configuration(home, "[providers.codex]\nenabled = true");
        const changes = loginChanges(config);

        await config.refreshProviderCredentials(ctx);

        expect(endpoint.exchanges).toEqual([{ holder: "daemon", outcome: "issued" }]);
        expect((await readLogin(home.authFile)).tokens.refresh_token).toBe("refresh-1");
        expect(changes).toEqual([{ kind: "refreshed" }]);
        // The Codex app finds the daemon's renewal on disk and uses it without an exchange.
        expect(await codexAppUse(home.authFile, endpoint.url)).toBe("current");
    });

    it("takes the Codex app's new sign-in after its own renewal was refused, without signing in here", async () => {
        const home = await throwawayHome();
        const endpoint = await tokenEndpoint();
        endpoint.spend("refresh-0");
        await writeLogin(home.authFile, {
            expiresAt: Date.now() - MINUTE,
            renewedAt: Date.now() - 10 * DAY,
            refreshToken: "refresh-0",
        });
        const config = await configuration(home, "[providers.codex]\nenabled = true");
        const changes = loginChanges(config);
        const stale = await credentialOf(config);

        await config.refreshProviderCredentials(ctx);
        await config.refreshProviderCredentials(ctx);
        expect(endpoint.exchanges).toEqual([{ holder: "daemon", outcome: "refresh_token_reused" }]);
        expect(changes).toEqual([
            { kind: "refresh_failed", status: 401, code: "refresh_token_reused", permanent: true },
            { kind: "refresh_failed", status: 401, code: "refresh_token_reused", permanent: true },
        ]);

        // The person signs in to the Codex app again, which writes the same file.
        await writeLogin(home.authFile, {
            expiresAt: Date.now() + 10 * DAY,
            renewedAt: Date.now(),
            refreshToken: "signed-in-again",
        });
        const signedIn = await readLogin(home.authFile);
        await config.refreshProviderCredentials(ctx);

        expect(endpoint.exchanges).toHaveLength(1);
        expect(await accessTokenOf(config)).toBe(signedIn.tokens.access_token);
        // A session still holding the refused login recovers from its next 401 by rereading.
        const recovered = await stale.reloadForUnauthorized();
        expect(recovered?.credential.accessToken).toBe(signedIn.tokens.access_token);
        expect(endpoint.exchanges).toHaveLength(1);
    });
});

describe("a Codex sign-in this installation owns", () => {
    it("is still renewed before it lapses", async () => {
        const home = await throwawayHome();
        const endpoint = await tokenEndpoint();
        const config = await configuration(home, "[providers.codex]\nenabled = true");
        const directory = config.providerSignInDirectory("codex", "attempt");
        await mkdir(directory, { recursive: true });
        await writeLogin(join(directory, "auth.json"), {
            expiresAt: Date.now() + 3 * HOUR,
            renewedAt: Date.now() - DAY,
            refreshToken: "refresh-0",
        });
        await config.adoptProviderSignIn(ctx, "codex", directory);
        expect(config.providerCredentialSource("codex")).toBe("internal");

        await config.refreshProviderCredentials(ctx);

        expect(endpoint.exchanges).toEqual([{ holder: "daemon", outcome: "issued" }]);
        expect((await readLogin(join(directory, "auth.json"))).tokens.refresh_token).toBe(
            "refresh-1",
        );
    });
});

interface ThrowawayHome {
    readonly root: string;
    readonly authFile: string;
}

/** A home of the test's own, so neither the daemon nor the app can reach a real sign-in. */
async function throwawayHome(): Promise<ThrowawayHome> {
    const root = await mkdtemp(join(tmpdir(), "happy-shared-codex-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const codexHome = join(root, ".codex");
    await mkdir(codexHome, { recursive: true });
    vi.stubEnv("HOME", root);
    vi.stubEnv("CODEX_HOME", codexHome);
    vi.stubEnv("OPENAI_API_KEY", "");
    expect(homedir()).toBe(root);
    return { root, authFile: join(codexHome, "auth.json") };
}

async function configuration(home: ThrowawayHome, extra: string): Promise<ConfigModule> {
    const directory = join(
        home.root,
        process.platform === "darwin" ? "Happy/Config" : "happy/config",
    );
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, "happy.toml"), `[providers]\ndefault_enable = false\n${extra}`);
    const config = await ConfigModule.load(join(home.root, ".happy"));
    cleanups.push(async () => config.closeProviders());
    return config;
}

async function credentialOf(config: ConfigModule): Promise<CodexSessionCredential> {
    const provider = await config.resolveProviderUnchecked("codex", undefined);
    if (
        !(provider instanceof CodexProvider) ||
        !(provider.credential instanceof CodexSessionCredential)
    ) {
        throw new Error("The scenario's Codex account has no ChatGPT sign-in.");
    }
    // Never let a scenario reach a sign-in outside its own home.
    expect(provider.credential.authFile.startsWith(homedir())).toBe(true);
    return provider.credential;
}

async function accessTokenOf(config: ConfigModule): Promise<string> {
    return (await credentialOf(config)).credential.accessToken;
}

function loginChanges(config: ConfigModule): unknown[] {
    const changes: unknown[] = [];
    config.onProviderLoginChanged((_providerId, change) => changes.push(change));
    return changes;
}

type Exchange = { readonly holder: string; readonly outcome: string };

/**
 * A token endpoint that spends each refresh token once, as OpenAI's does, and refuses a spent one
 * with `refresh_token_reused`. With `loseDaemonAnswers`, every exchange the daemon makes is
 * carried out but its answer never arrives.
 */
async function tokenEndpoint(options: { loseDaemonAnswers?: boolean } = {}) {
    const spent = new Set<string>();
    const exchanges: Exchange[] = [];
    let issued = 0;
    const server = createServer(async (request, reply) => {
        let body = "";
        for await (const chunk of request) body += String(chunk);
        const refreshToken = (JSON.parse(body) as { refresh_token?: unknown }).refresh_token;
        const holder = request.headers["x-test-holder"] === CODEX_APP ? CODEX_APP : "daemon";
        if (typeof refreshToken !== "string" || spent.has(refreshToken)) {
            exchanges.push({ holder, outcome: "refresh_token_reused" });
            reply.writeHead(401, { "content-type": "application/json" });
            reply.end(JSON.stringify({ error: { code: "refresh_token_reused" } }));
            return;
        }
        spent.add(refreshToken);
        issued += 1;
        exchanges.push({ holder, outcome: "issued" });
        if (options.loseDaemonAnswers === true && holder === "daemon") {
            request.socket.destroy();
            return;
        }
        reply.writeHead(200, { "content-type": "application/json" });
        reply.end(
            JSON.stringify({
                access_token: jwt({ exp: Math.floor((Date.now() + 10 * DAY) / 1_000), n: issued }),
                id_token: jwt({ n: issued }),
                refresh_token: `refresh-${issued}`,
            }),
        );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Missing test port.");
    const url = `http://127.0.0.1:${address.port}/oauth/token`;
    vi.stubEnv("CODEX_REFRESH_TOKEN_URL_OVERRIDE", url);
    return { url, exchanges, spend: (token: string) => spent.add(token) };
}

/**
 * The Codex app using its sign-in, as the Codex CLI's auth manager does: it reads the stored login,
 * renews only when the access token is within five minutes of expiring, and saves the new tokens
 * only while the stored login is still the one it renewed.
 */
async function codexAppUse(authFile: string, tokenUrl: string): Promise<string> {
    const before = await readFile(authFile, "utf8");
    const login = JSON.parse(before) as StoredLogin;
    if (jwtExpiry(login.tokens.access_token) > Date.now() + 5 * MINUTE) return "current";
    const response = await fetch(tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-holder": CODEX_APP },
        body: JSON.stringify({
            client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
            grant_type: "refresh_token",
            refresh_token: login.tokens.refresh_token,
        }),
    });
    const body = (await response.json()) as {
        access_token?: string;
        id_token?: string;
        refresh_token?: string;
        error?: { code?: string };
    };
    if (!response.ok) return body.error?.code ?? `HTTP ${response.status}`;
    if ((await readFile(authFile, "utf8")) !== before) return "changed";
    await writeFile(
        authFile,
        JSON.stringify(
            {
                ...login,
                tokens: {
                    ...login.tokens,
                    access_token: body.access_token,
                    id_token: body.id_token,
                    refresh_token: body.refresh_token,
                },
                last_refresh: new Date().toISOString(),
            },
            null,
            2,
        ),
    );
    return "renewed";
}

interface StoredLogin {
    readonly auth_mode: "chatgpt";
    readonly OPENAI_API_KEY: null;
    readonly tokens: {
        readonly id_token: string;
        readonly access_token: string;
        readonly refresh_token: string;
        readonly account_id: string;
    };
    readonly last_refresh: string;
}

async function writeLogin(
    authFile: string,
    login: { expiresAt: number; renewedAt: number; refreshToken: string },
): Promise<void> {
    const stored: StoredLogin = {
        auth_mode: "chatgpt",
        OPENAI_API_KEY: null,
        tokens: {
            id_token: jwt({ login: login.refreshToken }),
            access_token: jwt({
                exp: Math.floor(login.expiresAt / 1_000),
                login: login.refreshToken,
            }),
            refresh_token: login.refreshToken,
            account_id: "account",
        },
        last_refresh: new Date(login.renewedAt).toISOString(),
    };
    await writeFile(authFile, JSON.stringify(stored, null, 2));
}

async function readLogin(authFile: string): Promise<StoredLogin> {
    return JSON.parse(await readFile(authFile, "utf8")) as StoredLogin;
}

function jwt(claims: Record<string, unknown>): string {
    return [{ alg: "none" }, claims, "signature"]
        .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
        .join(".");
}

function jwtExpiry(token: string): number {
    const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()) as {
        exp?: number;
    };
    return (claims.exp ?? 0) * 1_000;
}
