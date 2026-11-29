import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
    ComfyuiClient,
    ComfyuiProtocolError,
    ComfyuiUnreachable,
} from "../../sources/comfyui/ComfyuiClient.js";
import { recorded, recordedBytes, recordedFetch } from "./fixtures.js";

const folders: string[] = [];
afterEach(async () => {
    await Promise.all(folders.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
const BASE = "http://127.0.0.1:8188";
const client = (routes: Parameters<typeof recordedFetch>[0]) => {
    const { fetch, requests } = recordedFetch(routes);
    return { client: new ComfyuiClient(`${BASE}/`, fetch), requests };
};

describe("the ComfyUI client reads what a real ComfyUI 0.46 answered", () => {
    it("reads the version and the devices from system_stats", async () => {
        const { client: comfyui } = client({ "GET /system_stats": recorded("system_stats") });
        const stats = await comfyui.systemStats();
        expect(stats.system.comfyui_version).toBe("0.46.0");
        expect(stats.devices).toHaveLength(1);
        expect(stats.devices[0]).toMatchObject({ name: "cpu", type: "cpu" });
        expect(stats.devices[0]!.vram_total).toBeGreaterThan(0);
    });

    it("lists model folders and their files, and treats an unknown folder as empty", async () => {
        const { client: comfyui } = client({
            "GET /models": recorded("models"),
            "GET /models/checkpoints": recorded("models-checkpoints"),
        });
        const folders = await comfyui.modelFolders();
        for (const kind of ["checkpoints", "loras", "upscale_models", "background_removal"])
            expect(folders).toContain(kind);
        expect(await comfyui.models("checkpoints")).toEqual([]);
        // The real server answers 404 with no body for a folder it does not have.
        expect(await comfyui.models("no_such_folder")).toEqual([]);
    });

    it("reads the prompt IDs of the queue, running and waiting, in ComfyUI's order", async () => {
        const { client: comfyui } = client({ "GET /queue": recorded("queue-running-and-pending") });
        const queue = await comfyui.queue();
        expect(queue.running).toEqual(["836cf099-8035-4b72-9eea-fdf6e3a9f51f"]);
        expect(queue.pending).toEqual([
            "9ffd05a5-0cbc-4157-8d0c-b2eeadcfdf55",
            "b3435e28-058f-41c4-be41-a49dfd0e9bd1",
        ]);
        const idle = client({ "GET /queue": recorded("queue-empty") });
        expect(await idle.client.queue()).toEqual({ running: [], pending: [] });
    });

    it("queues a workflow under the caller's prompt ID and sends no Origin header", async () => {
        const { client: comfyui, requests } = client({
            "POST /prompt": recorded("submit-accepted"),
        });
        const workflow = { "1": { class_type: "EmptyImage", inputs: {} } };
        const submitted = await comfyui.submit(workflow, { promptId: "p-1", clientId: "c-1" });
        expect(submitted).toEqual({ ok: true, promptId: "1faf88a9-dddd-4880-baa1-c933a6e5c361" });
        const request = requests[0]!;
        expect(JSON.parse(request.init!.body as string)).toEqual({
            prompt: workflow,
            prompt_id: "p-1",
            client_id: "c-1",
        });
        // A loopback ComfyUI answers 403 to a request whose Origin is not its own host.
        const headers = new Headers(request.init!.headers);
        expect(headers.has("origin")).toBe(false);
        expect(headers.has("sec-fetch-site")).toBe(false);
    });

    it("returns a refusal with its node errors instead of throwing", async () => {
        const { client: comfyui } = client({
            "POST /prompt": recorded("rejection-missing-checkpoint"),
        });
        const submitted = await comfyui.submit({}, { promptId: "p-1" });
        if (submitted.ok) throw new Error("expected a refusal");
        expect(submitted.rejection.type).toBe("prompt_outputs_failed_validation");
        expect(submitted.rejection.nodeErrors["4"]).toMatchObject({
            class_type: "CheckpointLoaderSimple",
            errors: [{ type: "value_not_in_list", extra_info: { input_name: "ckpt_name" } }],
        });
        // A refusal that names no node still reads.
        const missing = client({ "POST /prompt": recorded("rejection-unknown-class") });
        const refused = await missing.client.submit({}, { promptId: "p-2" });
        if (refused.ok) throw new Error("expected a refusal");
        expect(refused.rejection).toMatchObject({ type: "missing_node_type", nodeErrors: {} });
        expect(refused.rejection.message).toContain("NoSuchNode");
    });

    it("reads a finished prompt, and reports one ComfyUI does not have as not ended", async () => {
        const id = "1faf88a9-dddd-4880-baa1-c933a6e5c361";
        const { client: comfyui } = client({
            [`GET /history/${id}`]: recorded("history-success"),
            "GET /history/unknown": recorded("history-unknown"),
        });
        const entry = await comfyui.history(id);
        expect(entry).toMatchObject({ status: "success", completed: true });
        expect(entry!.messages.map(([event]) => event)).toEqual([
            "execution_start",
            "execution_cached",
            "execution_success",
        ]);
        expect(Object.keys(entry!.outputs)).toEqual(["2"]);
        expect(await comfyui.history("unknown")).toBeUndefined();
    });

    it("downloads an output into a file and reports its size and SHA-256", async () => {
        const png = recordedBytes("output-96x64.png");
        const { client: comfyui, requests } = client({
            "GET /view": () => new Response(png, { status: 200 }),
        });
        const folder = await mkdtemp(join(tmpdir(), "comfyui-client-"));
        folders.push(folder);
        const path = join(folder, "1.png");
        const written = await comfyui.download(
            { filename: "empty_00001_.png", subfolder: "probe", type: "output" },
            path,
        );
        expect(requests[0]!.path).toBe(
            "/view?filename=empty_00001_.png&subfolder=probe&type=output",
        );
        expect(written).toEqual({
            size: png.byteLength,
            sha256: createHash("sha256").update(png).digest("hex"),
        });
        expect((await readFile(path)).equals(png)).toBe(true);
        // A file already there is never written over, and a missing output leaves no file.
        await expect(
            comfyui.download({ filename: "a.png", subfolder: "", type: "output" }, path),
        ).rejects.toThrow();
        const gone = client({});
        const missing = join(folder, "2.png");
        await expect(
            gone.client.download({ filename: "a.png", subfolder: "", type: "output" }, missing),
        ).rejects.toBeInstanceOf(ComfyuiProtocolError);
        await expect(stat(missing)).rejects.toThrow();
    });

    it("uploads into the input folder and reads the name ComfyUI stored it under", async () => {
        const { client: comfyui, requests } = client({
            "POST /upload/image": recorded("upload-subfolder"),
        });
        const uploaded = await comfyui.upload(Buffer.from("bytes"), "sprite.png", "happy");
        expect(uploaded).toEqual({ name: "in a folder.png", subfolder: "happy/job1" });
        const form = requests[0]!.init!.body as FormData;
        expect(form.get("type")).toBe("input");
        expect(form.get("subfolder")).toBe("happy");
        expect(form.get("overwrite")).toBe("true");
        expect((form.get("image") as File).name).toBe("sprite.png");
    });

    it("cancels one prompt by taking it out of the queue and interrupting only it", async () => {
        const { client: comfyui, requests } = client({
            "POST /queue": () => new Response("", { status: 200 }),
            "POST /interrupt": () => new Response("", { status: 200 }),
        });
        await comfyui.cancel("p-9");
        expect(requests.map((request) => [request.path, request.init!.body])).toEqual([
            ["/queue", JSON.stringify({ delete: ["p-9"] })],
            ["/interrupt", JSON.stringify({ prompt_id: "p-9" })],
        ]);
    });

    it("tells something that is not ComfyUI from nothing listening at all", async () => {
        const other = client({
            "GET /system_stats": { status: 200, body: { hello: "world" } },
        });
        await expect(other.client.systemStats()).rejects.toBeInstanceOf(ComfyuiProtocolError);
        const html = client({
            "GET /system_stats": () => new Response("<html></html>", { status: 200 }),
        });
        await expect(html.client.systemStats()).rejects.toBeInstanceOf(ComfyuiProtocolError);
        // A loopback port that was bound and released: nothing listens there.
        const server = createServer();
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const { port } = server.address() as AddressInfo;
        await new Promise<void>((resolve) => server.close(() => resolve()));
        const refused = new ComfyuiClient(`http://127.0.0.1:${String(port)}`);
        const failure = await refused.systemStats(undefined, 2000).catch((error: unknown) => error);
        expect(failure).toBeInstanceOf(ComfyuiUnreachable);
        expect((failure as ComfyuiUnreachable).refused).toBe(true);
    });

    it("builds the WebSocket address from the server's own address", () => {
        expect(new ComfyuiClient("http://127.0.0.1:8188").socketUrl("abc")).toBe(
            "ws://127.0.0.1:8188/ws?clientId=abc",
        );
        expect(new ComfyuiClient("https://comfy.example/base/").socketUrl("abc")).toBe(
            "wss://comfy.example/base/ws?clientId=abc",
        );
    });
});
