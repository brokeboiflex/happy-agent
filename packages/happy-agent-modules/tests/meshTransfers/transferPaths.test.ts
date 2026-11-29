import { describe, expect, it } from "vitest";
import {
    isTransferPathInside,
    planTransferTargets,
    renamedTransferRoot,
    sanitizeTransferPath,
    type TransferPlanEntry,
} from "../../sources/meshTransfers/impl/transferPaths.js";

const file = (path: string): TransferPlanEntry => ({ kind: "file", path });
const folder = (path: string): TransferPlanEntry => ({ kind: "directory", path });
const written = (path: string, platform: NodeJS.Platform): string | null => {
    const result = sanitizeTransferPath(path, platform);
    return result.ok ? result.path : null;
};

describe("a relative path from the wire, written on Windows", () => {
    it.each([
        ["scene/level 1/map.png", "scene/level 1/map.png"],
        // Each of < > : " | ? * and a backslash becomes an underscore.
        ['art/what?<draft>|"final"*.png', "art/what__draft___final__.png"],
        ["logs/12:30:05.txt", "logs/12_30_05.txt"],
        ["notes/back\\slash.txt", "notes/back_slash.txt"],
        ["tab\there.txt", "tab_here.txt"],
        // A trailing space or period cannot be stored; the name stays distinct from its sibling.
        ["build/output.", "build/output_"],
        ["build/output ", "build/output_"],
        ["build/v1.. ./readme", "build/v1_/readme"],
        // Device names are reserved with or without an extension, in any letter case.
        ["CON", "_CON"],
        ["src/nul.txt", "src/_nul.txt"],
        ["src/Aux.tar.gz", "src/_Aux.tar.gz"],
        ["ports/COM1", "ports/_COM1"],
        ["ports/com9.log", "ports/_com9.log"],
        ["ports/LPT1", "ports/_LPT1"],
        ["ports/lpt9.cfg", "ports/_lpt9.cfg"],
        ["PRN", "_PRN"],
        // Only the reserved names themselves: longer names that begin the same way are ordinary.
        ["console.log", "console.log"],
        ["COM10", "COM10"],
        ["nullable.ts", "nullable.ts"],
        ["auxiliary", "auxiliary"],
    ])("%s is written as %s", (wire, expected) => {
        expect(written(wire, "win32")).toBe(expected);
    });

    it.each([
        ["", "empty"],
        ["/etc/passwd", "absolute"],
        ["../secrets.txt", '".."'],
        ["assets/../../secrets.txt", '".."'],
        ["assets/./a.txt", '"."'],
        ["assets//a.txt", "empty name"],
        ["assets/a.txt/", "empty name"],
        ["C:/Windows/system.ini", "drive"],
        ["assets/D:", "drive"],
        ["C:evil.txt", "drive letter"],
        ["assets/c:stream", "drive letter"],
        ["\\\\server\\share\\a.txt", "absolute Windows path"],
        ["\\Windows\\system.ini", "absolute Windows path"],
        ["nul\u0000.txt", "NUL"],
        [`${"a".repeat(300)}.txt`, "too long"],
    ])("%j is refused", (wire, reason) => {
        const result = sanitizeTransferPath(wire, "win32");
        expect(result.ok).toBe(false);
        expect(result.ok ? "" : result.reason).toContain(reason);
    });

    it("says whether any name had to change", () => {
        expect(sanitizeTransferPath("a/b.txt", "win32")).toMatchObject({
            ok: true,
            changed: false,
        });
        expect(sanitizeTransferPath("a/b?.txt", "win32")).toMatchObject({
            ok: true,
            changed: true,
        });
    });
});

describe("a relative path from the wire, written on macOS", () => {
    it.each([
        // Everything Windows forbids is an ordinary character of a name here.
        ['art/what?<draft>|"final"*.png'],
        ["logs/12:30:05.txt"],
        ["notes/back\\slash.txt"],
        ["build/output."],
        ["build/output "],
        ["CON"],
        ["src/nul.txt"],
        ["ports/COM1"],
        ["C:evil.txt"],
        ["\\\\server\\share\\a.txt"],
        ["..hidden/..also"],
    ])("%s keeps its name", (wire) => {
        expect(sanitizeTransferPath(wire, "darwin")).toEqual({
            ok: true,
            path: wire,
            segments: wire.split("/"),
            changed: false,
        });
    });

    it.each([
        [""],
        ["/etc/passwd"],
        ["../secrets.txt"],
        ["assets/../../secrets.txt"],
        ["assets/./a.txt"],
        ["assets//a.txt"],
        ["C:/Users/steve/.ssh/id_ed25519"],
        ["assets/D:"],
        ["nul\u0000.txt"],
        [`${"é".repeat(128)}.txt`],
    ])("%j is refused", (wire) => {
        expect(sanitizeTransferPath(wire, "darwin").ok).toBe(false);
        expect(sanitizeTransferPath(wire, "linux").ok).toBe(false);
    });
});

describe("where the entries of one transfer are written", () => {
    const targets = (entries: TransferPlanEntry[], platform: NodeJS.Platform) =>
        planTransferTargets(entries, platform).map((target) =>
            target.ok ? target.target : `refused: ${target.reason}`,
        );

    it("keeps a folder's structure", () => {
        expect(
            targets(
                [
                    folder("game"),
                    file("game/main.gd"),
                    folder("game/art"),
                    file("game/art/hero.png"),
                    folder("game/art/empty"),
                ],
                "darwin",
            ),
        ).toEqual(["game", "game/main.gd", "game/art", "game/art/hero.png", "game/art/empty"]);
    });

    it.each(["darwin", "win32"] as const)(
        "refuses the later of two files that differ only by letter case on %s",
        (platform) => {
            const planned = planTransferTargets(
                [
                    folder("docs"),
                    file("docs/README.md"),
                    file("docs/Readme.md"),
                    file("docs/other.md"),
                ],
                platform,
            );
            expect(planned.map((target) => target.ok)).toEqual([true, true, false, true]);
            expect(planned[2]).toMatchObject({
                source: "docs/Readme.md",
                reason: expect.stringContaining('"docs/README.md" already has it'),
            });
        },
    );

    it("keeps both on a volume that tells letter case apart", () => {
        expect(targets([file("docs/README.md"), file("docs/Readme.md")], "linux")).toEqual([
            "docs/README.md",
            "docs/Readme.md",
        ]);
    });

    it("refuses everything below a folder whose name differs only by case from an earlier one", () => {
        const planned = planTransferTargets(
            [
                folder("pkg"),
                folder("pkg/Build"),
                file("pkg/Build/a.o"),
                folder("pkg/build"),
                file("pkg/build/b.o"),
            ],
            "darwin",
        );
        expect(planned.map((target) => target.ok)).toEqual([true, true, true, false, false]);
    });

    it("refuses a file that would take a folder's place, and the other way round", () => {
        expect(
            planTransferTargets([file("pkg/out"), file("pkg/OUT/log.txt")], "win32").map(
                (target) => target.ok,
            ),
        ).toEqual([true, false]);
        expect(
            planTransferTargets([file("pkg/out/log.txt"), file("pkg/OUT")], "win32").map(
                (target) => target.ok,
            ),
        ).toEqual([true, false]);
    });

    it("treats names that become equal once made legal for Windows as a collision", () => {
        const planned = planTransferTargets([file("a/x_y.txt"), file("a/x:y.txt")], "win32");
        expect(planned[0]).toMatchObject({ ok: true, target: "a/x_y.txt", renamed: false });
        expect(planned[1]).toMatchObject({ ok: false, source: "a/x:y.txt" });
        // On macOS both names are legal and distinct.
        expect(targets([file("a/x_y.txt"), file("a/x:y.txt")], "darwin")).toEqual([
            "a/x_y.txt",
            "a/x:y.txt",
        ]);
    });

    it("treats composed and decomposed spellings of one name as the same on macOS", () => {
        const planned = planTransferTargets(
            [file("menu/caf\u00e9.txt"), file("menu/cafe\u0301.txt")],
            "darwin",
        );
        expect(planned.map((target) => target.ok)).toEqual([true, false]);
    });

    it("refuses an entry listed twice and one that leaves the destination", () => {
        const planned = planTransferTargets(
            [file("a/one.txt"), file("a/one.txt"), file("a/../../two.txt")],
            "linux",
        );
        expect(planned.map((target) => target.ok)).toEqual([true, false, false]);
        expect(planned[1]).toMatchObject({ reason: "It is listed twice." });
    });

    it("reports a name that changed as renamed", () => {
        expect(planTransferTargets([file("a/what?.txt")], "win32")[0]).toMatchObject({
            ok: true,
            target: "a/what_.txt",
            renamed: true,
        });
    });
});

describe("the next free name beside an existing one", () => {
    it("keeps the extension and counts up", () => {
        const taken = new Set(["render.png", "render (2).png", "scene", "scene (2)", "scene (3)"]);
        const has = (name: string) => taken.has(name);
        expect(renamedTransferRoot("free.png", has)).toBe("free.png");
        expect(renamedTransferRoot("render.png", has)).toBe("render (3).png");
        expect(renamedTransferRoot("scene", has)).toBe("scene (4)");
        expect(renamedTransferRoot(".env", (name) => name === ".env")).toBe(".env (2)");
    });
});

describe("whether one resolved path is inside another", () => {
    it("follows the platform's separators and letter case", () => {
        expect(
            isTransferPathInside("/Users/steve/Happy/Inbox/pc", "/Users/steve/Happy", "darwin"),
        ).toBe(true);
        expect(isTransferPathInside("/users/STEVE/happy/x", "/Users/steve/Happy", "darwin")).toBe(
            true,
        );
        expect(isTransferPathInside("/users/STEVE/happy/x", "/Users/steve/Happy", "linux")).toBe(
            false,
        );
        expect(isTransferPathInside("/Users/steve/Happy", "/Users/steve/Happy", "darwin")).toBe(
            true,
        );
        expect(isTransferPathInside("/Users/steve/HappyNot", "/Users/steve/Happy", "darwin")).toBe(
            false,
        );
        expect(isTransferPathInside("/Users/steve", "/Users/steve/Happy", "darwin")).toBe(false);
        // A name may begin with two periods without leaving its folder.
        expect(isTransferPathInside("/srv/data/..cache/x", "/srv/data", "linux")).toBe(true);
        expect(
            isTransferPathInside("C:\\Users\\Steve\\happy\\Inbox", "c:\\users\\steve", "win32"),
        ).toBe(true);
        expect(isTransferPathInside("D:\\Users\\Steve", "C:\\Users\\Steve", "win32")).toBe(false);
        expect(
            isTransferPathInside("C:\\Users\\Steve\\..\\Other", "C:\\Users\\Steve", "win32"),
        ).toBe(false);
    });
});
