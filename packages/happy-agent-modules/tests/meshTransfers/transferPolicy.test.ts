import { describe, expect, it } from "vitest";
import {
    defaultTransferDeniedLocations,
    evaluateTransferPath,
    type TransferPolicy,
} from "../../sources/meshTransfers/impl/transferPolicy.js";

function policyFor(
    platform: NodeJS.Platform,
    home: string,
    roots: string[] = [home],
): TransferPolicy {
    return { platform, roots, denied: defaultTransferDeniedLocations(home, platform) };
}
const code = (policy: TransferPolicy, path: string): string => {
    const decision = evaluateTransferPath(policy, path);
    return decision.allowed ? "allowed" : decision.code;
};

describe("what a paired node may read on a Mac", () => {
    const mac = policyFor("darwin", "/Users/steve");

    it.each([
        "/Users/steve/Happy/Generated/hero.png",
        "/Users/steve/Happy/Inbox/pc/render.png",
        "/Users/steve/programming/game/project.godot",
        "/Users/steve/Documents/notes.md",
        "/Users/steve",
        // Not a credential store, though its name begins like one.
        "/Users/steve/.sshnotes/readme.md",
        "/Users/steve/Library/Application Support/Godot/editor_settings.tres",
    ])("serves %s", (path) => {
        expect(code(mac, path)).toBe("allowed");
    });

    it.each([
        "/Users/steve/.happy/agent/token",
        "/Users/steve/.happy",
        "/Users/steve/.ssh/id_ed25519",
        "/Users/steve/.ssh",
        "/Users/steve/.gnupg/private-keys-v1.d/key",
        "/Users/steve/.aws/credentials",
        "/Users/steve/.config/gcloud/credentials.db",
        "/Users/steve/.netrc",
        "/Users/steve/.claude/.credentials.json",
        "/Users/steve/.codex/auth.json",
        "/Users/steve/Library/Keychains/login.keychain-db",
        "/Users/steve/Library/Application Support/Google/Chrome/Default/Login Data",
        "/Users/steve/Library/Application Support/Firefox/Profiles/x.default/logins.json",
        "/Users/steve/Library/Safari/History.db",
        "/Users/steve/Library/Cookies/Cookies.binarycookies",
        // The volume folds letter case, so another spelling is the same place.
        "/Users/steve/.SSH/id_ed25519",
        "/users/STEVE/library/keychains/login.keychain-db",
    ])("refuses %s as a denied location", (path) => {
        expect(code(mac, path)).toBe("denied");
    });

    it.each([
        "/etc/passwd",
        "/Users/other/Documents/a.txt",
        "/Volumes/Backup/a.txt",
        "/Users/stevenot/a",
    ])("refuses %s as outside the shared folders", (path) => {
        expect(code(mac, path)).toBe("outside_roots");
    });

    it("says which location and why, and how the owner changes what is shared", () => {
        const denied = evaluateTransferPath(mac, "/Users/steve/.ssh/id_ed25519");
        expect(denied).toMatchObject({ allowed: false, code: "denied" });
        expect(denied.allowed ? "" : denied.message).toContain(
            "/Users/steve/.ssh, which holds SSH keys",
        );
        const outside = evaluateTransferPath(mac, "/etc/passwd");
        expect(outside.allowed ? "" : outside.message).toContain("[mesh] transfer_roots");
    });

    it("keeps a denied location denied when a configured root contains or equals it", () => {
        const wide = policyFor("darwin", "/Users/steve", ["/", "/Users/steve/.ssh"]);
        expect(code(wide, "/etc/hosts")).toBe("allowed");
        expect(code(wide, "/Users/steve/.ssh/id_ed25519")).toBe("denied");
    });

    it("serves only the configured roots when the owner narrowed them", () => {
        const narrow = policyFor("darwin", "/Users/steve", ["/Users/steve/ComfyUI/output"]);
        expect(code(narrow, "/Users/steve/ComfyUI/output/a.png")).toBe("allowed");
        expect(code(narrow, "/Users/steve/ComfyUI/models/sd.safetensors")).toBe("outside_roots");
        expect(code(narrow, "/Users/steve/Documents/notes.md")).toBe("outside_roots");
    });
});

describe("what a paired node may read on a Windows PC", () => {
    const home = "C:\\Users\\Steve";
    const pc = policyFor("win32", home, [home, "D:\\ComfyUI"]);

    it.each([
        "C:\\Users\\Steve\\happy\\Generated\\hero.png",
        "C:\\Users\\Steve\\Documents\\game\\export.zip",
        "D:\\ComfyUI\\output\\render_00001.png",
        "d:\\comfyui\\OUTPUT\\render_00001.png",
        "C:\\Users\\Steve\\AppData\\Roaming\\Godot\\editor_settings.tres",
    ])("serves %s", (path) => {
        expect(code(pc, path)).toBe("allowed");
    });

    it.each([
        "C:\\Users\\Steve\\.happy\\agent\\token",
        "C:\\Users\\Steve\\.ssh\\id_ed25519",
        "C:\\Users\\Steve\\.gnupg\\secring.gpg",
        "C:\\Users\\Steve\\.aws\\credentials",
        "C:\\Users\\Steve\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Login Data",
        "C:\\Users\\Steve\\AppData\\Local\\Microsoft\\Edge\\User Data\\Default\\Cookies",
        "C:\\Users\\Steve\\AppData\\Roaming\\Mozilla\\Firefox\\Profiles\\x\\logins.json",
        "C:\\Users\\Steve\\AppData\\Local\\Microsoft\\Credentials\\ABCDEF",
        "C:\\Users\\Steve\\AppData\\Roaming\\Microsoft\\Protect\\S-1-5-21\\key",
        "C:\\Users\\Steve\\AppData\\Local\\Microsoft\\Vault\\x",
        "C:\\Users\\Steve\\NTUSER.DAT",
        "c:\\users\\steve\\.SSH\\id_ed25519",
    ])("refuses %s as a denied location", (path) => {
        expect(code(pc, path)).toBe("denied");
    });

    it.each(["C:\\Windows\\System32\\config\\SAM", "C:\\Users\\Other\\a.txt", "E:\\a.txt"])(
        "refuses %s as outside the shared folders",
        (path) => {
            expect(code(pc, path)).toBe("outside_roots");
        },
    );
});

describe("the denied locations", () => {
    it("always include the daemon state, SSH, GnuPG and AWS, on every platform", () => {
        for (const [platform, home, join] of [
            ["darwin", "/Users/steve", "/"],
            ["linux", "/home/steve", "/"],
            ["win32", "C:\\Users\\Steve", "\\"],
        ] as const) {
            const paths = defaultTransferDeniedLocations(home, platform).map((entry) => entry.path);
            for (const name of [".happy", ".ssh", ".gnupg", ".aws"])
                expect(paths).toContain(`${home}${join}${name}`);
        }
    });

    it("name the platform's own keychain and browser profiles", () => {
        const of = (platform: NodeJS.Platform, home: string) =>
            defaultTransferDeniedLocations(home, platform).map((entry) => entry.path);
        expect(of("darwin", "/Users/steve")).toEqual(
            expect.arrayContaining([
                "/Users/steve/Library/Keychains",
                "/Users/steve/Library/Application Support/Google/Chrome",
            ]),
        );
        expect(of("win32", "C:\\Users\\Steve")).toEqual(
            expect.arrayContaining([
                "C:\\Users\\Steve\\AppData\\Roaming\\Microsoft\\Credentials",
                "C:\\Users\\Steve\\AppData\\Local\\Google\\Chrome\\User Data",
            ]),
        );
        expect(of("linux", "/home/steve")).toEqual(
            expect.arrayContaining(["/home/steve/.local/share/keyrings", "/home/steve/.mozilla"]),
        );
    });
});
