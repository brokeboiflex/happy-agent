import {
    antigravityCliCandidates,
    claudeCliCandidates,
    cliHomeOf,
    codexCliCandidates,
    grokCliCandidates,
    type CliCandidate,
    type CliMachine,
} from "@slopus/happy-providers";

import type {
    ProviderCliId,
    ProviderCliInstaller,
    ProviderCliSignInMethod,
} from "../ProviderCli.js";

/** One place a program may live, and what finding it there says about how it was installed. */
export type ProviderCliCandidate = CliCandidate;

/** The machine facts discovery and installing depend on. */
export type ProviderCliMachine = CliMachine;

/** How one sign-in method is started and how its page appears in the program's output. */
export interface ProviderCliSignInFlow {
    readonly args: readonly string[];
    /** The page to open, found in everything the program printed so far. */
    readonly url: RegExp;
    readonly userCode?: RegExp;
    readonly openedByProgram: boolean;
    readonly acceptsCode: boolean;
    /** How long the program itself waits, when shorter than the daemon's ten minutes. */
    readonly waitsMs?: number;
}

/** Everything that differs between the assistants. */
export interface ProviderCliDefinition {
    readonly id: ProviderCliId;
    readonly name: string;
    readonly vendor: string;
    readonly website: string;
    readonly program: string;
    readonly commands: { readonly run: string; readonly signIn: string };
    installer(platform: NodeJS.Platform): ProviderCliInstaller | null;
    candidates(machine: ProviderCliMachine): readonly ProviderCliCandidate[];
    readonly signIn: Readonly<Partial<Record<ProviderCliSignInMethod, ProviderCliSignInFlow>>>;
    /** Sign-in methods in the order the daemon prefers them. */
    readonly methods: readonly ProviderCliSignInMethod[];
}

export function homeOf(machine: ProviderCliMachine): string {
    return cliHomeOf(machine);
}

/** Installers that read a script from the vendor and run it, as the vendors document them. */
function scriptInstaller(
    platform: NodeJS.Platform,
    posix: { readonly url: string; readonly shell: string },
    windows: { readonly url: string; readonly prefix?: string } | null,
    vendorSite: string,
): ProviderCliInstaller | null {
    if (platform === "win32") {
        if (windows === null) return null;
        return {
            command: `${windows.prefix ?? ""}irm ${windows.url} | iex`,
            sourceUrl: windows.url,
            sourceHost: new URL(windows.url).host,
            vendorSite,
        };
    }
    return {
        command: `curl -fsSL ${posix.url} | ${posix.shell}`,
        sourceUrl: posix.url,
        sourceHost: new URL(posix.url).host,
        vendorSite,
    };
}

const claude: ProviderCliDefinition = {
    id: "claude",
    name: "Claude Code",
    vendor: "Anthropic",
    website: "https://claude.com/product/claude-code",
    program: "claude",
    commands: { run: "claude", signIn: "claude auth login" },
    installer: (platform) =>
        scriptInstaller(
            platform,
            { url: "https://claude.ai/install.sh", shell: "bash" },
            { url: "https://claude.ai/install.ps1" },
            "https://claude.com",
        ),
    candidates: claudeCliCandidates,
    signIn: {
        // Claude opens the browser itself for a page served on this computer, and also prints
        // a page that shows a code to paste back, for when that browser cannot reach it.
        browser: {
            args: ["auth", "login", "--claudeai"],
            url: /(https:\/\/\S+\/oauth\/authorize\?\S+)/,
            openedByProgram: true,
            acceptsCode: true,
        },
    },
    methods: ["browser"],
};

const codex: ProviderCliDefinition = {
    id: "codex",
    name: "Codex",
    vendor: "OpenAI",
    website: "https://openai.com/codex",
    program: "codex",
    commands: { run: "codex", signIn: "codex login" },
    installer: (platform) =>
        scriptInstaller(
            platform,
            {
                url: "https://chatgpt.com/codex/install.sh",
                shell: "CODEX_NON_INTERACTIVE=1 sh",
            },
            {
                url: "https://chatgpt.com/codex/install.ps1",
                prefix: "$env:CODEX_NON_INTERACTIVE=1; ",
            },
            "https://openai.com",
        ),
    candidates: codexCliCandidates,
    signIn: {
        browser: {
            args: ["login"],
            url: /(https:\/\/auth\.openai\.com\/oauth\/authorize\?\S+)/,
            openedByProgram: true,
            acceptsCode: false,
        },
        device: {
            args: ["login", "--device-auth"],
            url: /(https:\/\/auth\.openai\.com\/codex\/device\S*)/,
            userCode: /\b([A-Z0-9]{4}-[A-Z0-9]{4,6})\b/,
            openedByProgram: false,
            acceptsCode: false,
        },
    },
    methods: ["browser", "device"],
};

const grok: ProviderCliDefinition = {
    id: "grok",
    name: "Grok",
    vendor: "xAI",
    website: "https://x.ai/cli",
    program: "grok",
    commands: { run: "grok", signIn: "grok login" },
    installer: (platform) =>
        scriptInstaller(
            platform,
            { url: "https://x.ai/cli/install.sh", shell: "bash" },
            { url: "https://x.ai/cli/install.ps1" },
            "https://x.ai",
        ),
    candidates: grokCliCandidates,
    signIn: {
        browser: {
            args: ["login", "--oauth"],
            url: /(https:\/\/auth\.x\.ai\/\S+)/,
            openedByProgram: true,
            acceptsCode: false,
        },
        device: {
            args: ["login", "--device-auth"],
            url: /(https:\/\/accounts\.x\.ai\/oauth2\/device\S*)/,
            userCode: /user_code=([A-Z0-9-]+)/,
            openedByProgram: false,
            acceptsCode: false,
        },
    },
    methods: ["browser", "device"],
};

const antigravity: ProviderCliDefinition = {
    id: "antigravity",
    name: "Antigravity",
    vendor: "Google",
    website: "https://antigravity.google",
    program: "agy",
    commands: { run: "agy", signIn: "agy" },
    installer: (platform) =>
        scriptInstaller(
            platform,
            { url: "https://antigravity.google/cli/install.sh", shell: "bash" },
            { url: "https://antigravity.google/cli/install.ps1" },
            "https://antigravity.google",
        ),
    candidates: antigravityCliCandidates,
    signIn: {
        // agy has no sign-in command: its first request while signed out signs in, opens the
        // browser itself, accepts a pasted code, and gives up after sixty seconds.
        browser: {
            args: ["-p", "Reply with OK."],
            url: /(https:\/\/accounts\.google\.com\/o\/oauth2\/\S+)/,
            openedByProgram: true,
            acceptsCode: true,
            waitsMs: 60_000,
        },
    },
    methods: ["browser"],
};

/** Every supported assistant, in display order. */
export const PROVIDER_CLI_DEFINITIONS: readonly ProviderCliDefinition[] = [
    claude,
    codex,
    grok,
    antigravity,
];
