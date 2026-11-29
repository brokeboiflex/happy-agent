import { isTransferPathInside, transferPathModule } from "./transferPaths.js";

/** One place a peer is never given, with the reason a refusal names. */
export interface TransferDeniedLocation {
    /** Absolute path of the file or folder; everything inside a folder is refused with it. */
    readonly path: string;
    readonly why: string;
}

/**
 * What a paired node may read from this machine and where it may write on it. The session proves
 * which installation is asking, and that installation is the same person's other machine, but a
 * handler that serves files answers outside every agent's own permission checks. So it is
 * bounded here: only below a root, and never inside a denied location.
 */
export interface TransferPolicy {
    readonly platform: NodeJS.Platform;
    /** Absolute folders transfers may read from and write into. */
    readonly roots: readonly string[];
    readonly denied: readonly TransferDeniedLocation[];
}

export type TransferPolicyDecision =
    | { readonly allowed: true }
    | {
          readonly allowed: false;
          readonly code: "outside_roots" | "denied";
          readonly message: string;
      };

/**
 * The credential stores and private state no transfer reads or writes, for a home directory on
 * `platform`. This is the whole list: a location is refused because it is named here, or because
 * the module adds this installation's own private folders, and for no other reason.
 */
export function defaultTransferDeniedLocations(
    home: string,
    platform: NodeJS.Platform,
): TransferDeniedLocation[] {
    const paths = transferPathModule(platform);
    const at = (why: string, ...folders: string[][]): TransferDeniedLocation[] =>
        folders.map((segments) => ({ path: paths.join(home, ...segments), why }));
    const everywhere = [
        ...at("the Happy daemon's private state", [".happy"]),
        ...at("SSH keys", [".ssh"]),
        ...at("GnuPG keys", [".gnupg"]),
        ...at("cloud credentials", [".aws"], [".azure"], [".config", "gcloud"], [".kube"]),
        ...at(
            "saved sign-ins",
            [".docker"],
            [".netrc"],
            ["_netrc"],
            [".npmrc"],
            [".pypirc"],
            [".git-credentials"],
            [".config", "gh"],
            [".config", "git", "credentials"],
            [".password-store"],
        ),
        ...at("coding assistant sign-ins", [".claude"], [".claude.json"], [".codex"], [".gemini"]),
    ];
    if (platform === "darwin")
        return [
            ...everywhere,
            ...at("the macOS keychains", ["Library", "Keychains"]),
            ...at(
                "a browser profile",
                ["Library", "Application Support", "Google", "Chrome"],
                ["Library", "Application Support", "Chromium"],
                ["Library", "Application Support", "BraveSoftware"],
                ["Library", "Application Support", "Microsoft Edge"],
                ["Library", "Application Support", "Arc"],
                ["Library", "Application Support", "Firefox"],
                ["Library", "Safari"],
                ["Library", "Cookies"],
            ),
            ...at(
                "private application data",
                ["Library", "Application Support", "com.apple.TCC"],
                ["Library", "Application Support", "1Password"],
                ["Library", "Group Containers"],
                ["Library", "Mail"],
                ["Library", "Messages"],
            ),
        ];
    if (platform === "win32")
        return [
            ...everywhere,
            ...at(
                "the Windows credential stores",
                ["AppData", "Local", "Microsoft", "Credentials"],
                ["AppData", "Roaming", "Microsoft", "Credentials"],
                ["AppData", "Local", "Microsoft", "Vault"],
                ["AppData", "Roaming", "Microsoft", "Vault"],
                ["AppData", "Roaming", "Microsoft", "Protect"],
                ["AppData", "Roaming", "Microsoft", "Crypto"],
                ["NTUSER.DAT"],
            ),
            ...at(
                "a browser profile",
                ["AppData", "Local", "Google", "Chrome", "User Data"],
                ["AppData", "Local", "Chromium", "User Data"],
                ["AppData", "Local", "BraveSoftware"],
                ["AppData", "Local", "Microsoft", "Edge", "User Data"],
                ["AppData", "Roaming", "Mozilla", "Firefox"],
            ),
            ...at(
                "saved sign-ins",
                ["AppData", "Roaming", "gcloud"],
                ["AppData", "Roaming", "GitHub CLI"],
                ["AppData", "Local", "1Password"],
            ),
        ];
    return [
        ...everywhere,
        ...at("the desktop keyrings", [".local", "share", "keyrings"]),
        ...at(
            "a browser profile",
            [".config", "google-chrome"],
            [".config", "chromium"],
            [".config", "BraveSoftware"],
            [".config", "microsoft-edge"],
            [".mozilla"],
        ),
    ];
}

/** The denied location `absolutePath` is, or is inside, if any. */
export function transferDeniedLocation(
    policy: TransferPolicy,
    absolutePath: string,
): TransferDeniedLocation | undefined {
    return policy.denied.find((location) =>
        isTransferPathInside(absolutePath, location.path, policy.platform),
    );
}

/**
 * Whether a transfer may read or write `absolutePath`, which must already be resolved through
 * every link. A denied location wins over a root that contains it.
 */
export function evaluateTransferPath(
    policy: TransferPolicy,
    absolutePath: string,
): TransferPolicyDecision {
    const denied = transferDeniedLocation(policy, absolutePath);
    if (denied !== undefined)
        return {
            allowed: false,
            code: "denied",
            message: `${absolutePath} is inside ${denied.path}, which holds ${denied.why} and is never transferred.`,
        };
    if (!policy.roots.some((root) => isTransferPathInside(absolutePath, root, policy.platform)))
        return {
            allowed: false,
            code: "outside_roots",
            message: `${absolutePath} is outside the folders this node shares with its peers (${policy.roots.join(", ")}). The owner can add folders under [mesh] transfer_roots in that node's happy.toml.`,
        };
    return { allowed: true };
}
