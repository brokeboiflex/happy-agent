import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Value } from "@sinclair/typebox/value";
import { afterEach, describe, expect, it } from "vitest";
import { ComfyuiClient, type ComfyuiHistoryEntry } from "../../sources/comfyui/ComfyuiClient.js";
import {
    checkComfyuiInput,
    comfyuiLocalPath,
    publishComfyuiFile,
} from "../../sources/comfyui/impl/comfyuiFiles.js";
import { readComfyuiProgress } from "../../sources/comfyui/impl/comfyuiProgress.js";
import {
    comfyuiExtension,
    comfyuiFileNameSchema,
    comfyuiInputValue,
    comfyuiOutputFiles,
    comfyuiOutputName,
    comfyuiSetInput,
    comfyuiUploadName,
    comfyuiWorkflowSchema,
} from "../../sources/comfyui/impl/comfyuiWorkflow.js";
import { recorded, recordedFetch, recordedJson } from "./fixtures.js";

const folders: string[] = [];
afterEach(async () => {
    await Promise.all(folders.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
async function folder(): Promise<string> {
    const path = await mkdtemp(join(tmpdir(), "comfyui-files-"));
    folders.push(path);
    return path;
}
async function history(name: string): Promise<ComfyuiHistoryEntry> {
    const body = recorded(name).body as Record<string, unknown>;
    const id = Object.keys(body)[0]!;
    const { fetch } = recordedFetch({ [`GET /history/${id}`]: recorded(name) });
    return (await new ComfyuiClient("http://127.0.0.1:8188", fetch).history(id))!;
}
const sha256 = (bytes: string) => createHash("sha256").update(bytes).digest("hex");

describe("the files a finished prompt saved", () => {
    it("reads them from the recorded history of a real run, in order", async () => {
        expect(comfyuiOutputFiles(await history("history-success"))).toEqual([
            { nodeId: "2", filename: "empty_00001_.png", subfolder: "probe", type: "output" },
            { nodeId: "2", filename: "empty_00002_.png", subfolder: "probe", type: "output" },
        ]);
        // A run ComfyUI answered from its cache reports the files it saved the first time.
        expect(comfyuiOutputFiles(await history("history-cached"))).toHaveLength(2);
        expect(comfyuiOutputFiles(await history("history-scaled-upload"))).toEqual([
            { nodeId: "3", filename: "scaled_00001_.png", subfolder: "probe", type: "output" },
        ]);
    });

    it("finds none after an error or an interruption", async () => {
        expect(comfyuiOutputFiles(await history("history-execution-error"))).toEqual([]);
        expect(comfyuiOutputFiles(await history("history-interrupted"))).toEqual([]);
    });

    it("takes saved files under any key, in node order, and leaves previews out", () => {
        const entry: ComfyuiHistoryEntry = {
            status: "success",
            completed: true,
            messages: [],
            outputs: {
                "10": { gifs: [{ filename: "clip.mp4", subfolder: "", type: "output" }] },
                "9": {
                    images: [
                        { filename: "a.png", subfolder: "happy", type: "output" },
                        { filename: "preview.png", subfolder: "", type: "temp" },
                    ],
                    text: ["a caption"],
                    animated: [false],
                },
                "11": { images: [{ filename: "a.png", subfolder: "happy", type: "output" }] },
                broken: "not an object",
            },
        };
        expect(comfyuiOutputFiles(entry)).toEqual([
            { nodeId: "9", filename: "a.png", subfolder: "happy", type: "output" },
            { nodeId: "10", filename: "clip.mp4", subfolder: "", type: "output" },
        ]);
    });
});

describe("a file given to a workflow", () => {
    it("is named by its content, so the same picture takes one place in the input folder", () => {
        const hash = "ab".repeat(32);
        expect(comfyuiUploadName("/Users/steve/game/My Sprite (final).png", hash)).toBe(
            "abababababababab-My_Sprite_final_.png",
        );
        expect(comfyuiUploadName("C:\\art\\knight.png", hash)).toBe("abababababababab-knight.png");
        expect(comfyuiUploadName("/odd/..", hash)).toBe("abababababababab-input");
    });

    it("is referred to the way the recorded uploads of a real ComfyUI name it", () => {
        const top = recorded("upload").body as { name: string; subfolder: string };
        const nested = recorded("upload-subfolder").body as { name: string; subfolder: string };
        expect(comfyuiInputValue(top)).toBe("happy-probe.png");
        // The real server loaded exactly this value in history-scaled-upload.
        expect(comfyuiInputValue(nested)).toBe("happy/job1/in a folder.png");
        const ran = recorded("history-scaled-upload").body as Record<
            string,
            { prompt: [number, string, Record<string, { inputs: Record<string, unknown> }>] }
        >;
        expect(Object.values(ran)[0]!.prompt[2]["1"]!.inputs["image"]).toBe(
            comfyuiInputValue(nested),
        );
    });

    it("sets one input of one node and leaves the workflow it was given alone", () => {
        const workflow = {
            "1": { class_type: "LoadImage", inputs: { image: "" } },
            "2": { class_type: "SaveImage", inputs: { images: ["1", 0] } },
        };
        const next = comfyuiSetInput(workflow, "1", "image", "happy/a.png");
        expect(next["1"]!.inputs).toEqual({ image: "happy/a.png" });
        expect(workflow["1"].inputs.image).toBe("");
        expect(next["2"]).toBe(workflow["2"]);
        expect(() => comfyuiSetInput(workflow, "7", "image", "x")).toThrow('no node "7"');
    });

    it("must exist, be a file, and be given by a full path", async () => {
        const root = await folder();
        await writeFile(join(root, "a.png"), "x");
        await expect(checkComfyuiInput(join(root, "a.png"))).resolves.toBeUndefined();
        await expect(checkComfyuiInput(join(root, "missing.png"))).rejects.toThrow(
            "does not exist",
        );
        await expect(checkComfyuiInput(root)).rejects.toThrow("is not a file");
        expect(comfyuiLocalPath("~/art/a.png")).toBe(join(homedir(), "art", "a.png"));
        expect(comfyuiLocalPath("/art/../art/a.png")).toBe("/art/a.png");
        expect(() => comfyuiLocalPath("art/a.png")).toThrow("not an absolute path");
    });
});

describe("the API format a workflow is accepted in", () => {
    it("accepts the graphs recorded from a real ComfyUI, with what an export adds", () => {
        const ran = recorded("history-scaled-upload").body as Record<
            string,
            { prompt: [number, string, Record<string, object>] }
        >;
        const workflow = Object.values(ran)[0]!.prompt[2];
        expect(Value.Check(comfyuiWorkflowSchema, workflow)).toBe(true);
        expect(
            Value.Check(comfyuiWorkflowSchema, {
                "1": { class_type: "LoadImage", inputs: { image: "" }, _meta: { title: "Load" } },
            }),
        ).toBe(true);
    });

    it.each([
        ["an empty graph", {}],
        ["a node without a class", { "1": { inputs: {} } }],
        ["a node without inputs", { "1": { class_type: "SaveImage" } }],
        ["a list", [{ class_type: "SaveImage", inputs: {} }]],
        [
            "the graph editor's own format",
            { nodes: [{ id: 1, type: "SaveImage" }], links: [], version: 0.4 },
        ],
    ])("refuses %s", (_name, workflow) => {
        expect(Value.Check(comfyuiWorkflowSchema, workflow)).toBe(false);
    });
});

describe("the names delivered files get", () => {
    it("keeps the base name for one file and numbers several", () => {
        expect(comfyuiOutputName("knight", 0, 1, ".png")).toBe("knight.png");
        expect(comfyuiOutputName("knight", 0, 3, ".png")).toBe("knight-1.png");
        expect(comfyuiOutputName("knight", 2, 3, ".webp")).toBe("knight-3.webp");
        expect(comfyuiExtension("ComfyUI_00001_.PNG")).toBe(".png");
        expect(comfyuiExtension("clip.mp4")).toBe(".mp4");
        expect(comfyuiExtension("no extension")).toBe("");
        expect(comfyuiExtension("odd.not an extension")).toBe("");
    });

    it.each(["knight", "knight idle (2)", "héros_01", "a.b"])("accepts %j as a name", (name) => {
        expect(Value.Check(comfyuiFileNameSchema, name)).toBe(true);
    });

    it.each(["", "a/b", "a\\b", "..", ".hidden", "a:b", "what?", "x\ny"])(
        "refuses %j as a name",
        (name) => {
            expect(Value.Check(comfyuiFileNameSchema, name)).toBe(false);
        },
    );

    it("never replaces a file: the next free name is taken beside it", async () => {
        const root = await folder();
        const out = join(root, "new", "folder");
        const staged = join(root, "1.png");
        await writeFile(staged, "first");
        const file = { size: 5, sha256: sha256("first") };
        expect(await publishComfyuiFile(staged, file, out, "knight.png")).toBe(
            join(out, "knight.png"),
        );
        await writeFile(staged, "second");
        const second = { size: 6, sha256: sha256("second") };
        expect(await publishComfyuiFile(staged, second, out, "knight.png")).toBe(
            join(out, "knight (2).png"),
        );
        await writeFile(staged, "third!");
        const third = { size: 6, sha256: sha256("third!") };
        expect(await publishComfyuiFile(staged, third, out, "knight.png")).toBe(
            join(out, "knight (3).png"),
        );
        expect(await readFile(join(out, "knight.png"), "utf8")).toBe("first");
        expect(await readFile(join(out, "knight (2).png"), "utf8")).toBe("second");
        expect((await readdir(out)).sort()).toEqual([
            "knight (2).png",
            "knight (3).png",
            "knight.png",
        ]);
    });

    it("delivers the same bytes once, however often it is asked", async () => {
        const root = await folder();
        const staged = join(root, "1.png");
        await writeFile(staged, "pixels");
        const file = { size: 6, sha256: sha256("pixels") };
        const first = await publishComfyuiFile(staged, file, root, "out.png");
        // A restart between writing the file and recording it delivers again.
        expect(await publishComfyuiFile(staged, file, root, "out.png")).toBe(first);
        await mkdir(join(root, "taken.png"));
        expect(await publishComfyuiFile(staged, file, root, "taken.png")).toBe(
            join(root, "taken (2).png"),
        );
        expect((await readdir(root)).sort()).toEqual([
            "1.png",
            "out.png",
            "taken (2).png",
            "taken.png",
        ]);
    });
});

describe("the progress a real ComfyUI reported over its WebSocket", () => {
    const frames = recordedJson<unknown[]>("ws-frames");

    it("names the node that runs, and says nothing for the frames that are not progress", () => {
        const read = frames.map((frame) => readComfyuiProgress(frame));
        const prompt = "1faf88a9-dddd-4880-baa1-c933a6e5c361";
        expect(
            read.filter((entry) => entry !== undefined).map((entry) => entry.progress.nodeId),
        ).toEqual(["1", "1", "2", "2"]);
        for (const entry of read) if (entry !== undefined) expect(entry.promptId).toBe(prompt);
        // `executed`, `execution_cached`, `execution_success`, and a finished state say nothing.
        expect(read.filter((entry) => entry === undefined).length).toBeGreaterThan(0);
        // The real server reported progress as `progress_state`, not only as `executing`.
        expect(frames.map((frame) => (frame as { type?: unknown }).type)).toContain(
            "progress_state",
        );
    });

    it("counts a sampler's steps in both forms ComfyUI sends them", () => {
        expect(
            readComfyuiProgress({
                type: "progress",
                data: { value: 12, max: 30, prompt_id: "p", node: "3" },
            }),
        ).toEqual({ promptId: "p", progress: { nodeId: "3", value: 12, max: 30 } });
        expect(
            readComfyuiProgress({
                type: "progress_state",
                data: {
                    prompt_id: "p",
                    nodes: {
                        "4": { state: "finished", value: 1, max: 1 },
                        "3": { state: "running", value: 7, max: 20 },
                    },
                },
            }),
        ).toEqual({ promptId: "p", progress: { nodeId: "3", value: 7, max: 20 } });
        expect(
            readComfyuiProgress({ type: "executing", data: { prompt_id: "p", node: null } }),
        ).toBe(undefined);
        expect(readComfyuiProgress({ type: "status", data: { status: {} } })).toBeUndefined();
        expect(readComfyuiProgress("binary")).toBeUndefined();
    });
});
