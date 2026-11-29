import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { createAgentGym, type AgentGym } from "@slopus/happy-agent-gym";
import { afterEach, describe, expect, it } from "vitest";

const running: AgentGym[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup();
    await Promise.all(running.splice(0).map((gym) => gym.dispose()));
});

const TOKEN = "c".repeat(43);
type Command = { name: string; arguments: Record<string, unknown> };

/** Answers recorded from a real ComfyUI 0.46.0; see that folder's README. */
const FIXTURES = join(import.meta.dirname, "../../happy-agent-modules/tests/comfyui/fixtures");
function recorded(name: string): { status: number; body: any } {
    return JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), "utf8"));
}
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function freePort(): Promise<number> {
    const server = createNetServer();
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("No port");
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return address.port;
}

/** What the fake was asked, so a scenario can hold the daemon to ComfyUI's rules. */
interface FakeComfyui {
    readonly url: string;
    readonly requests: Array<{ method: string; path: string; headers: IncomingMessage["headers"] }>;
    /** Uploaded files by the name a loader is given: `subfolder/name`, or the name alone. */
    readonly inputs: Map<string, Buffer>;
    /** Every workflow that was queued, by prompt ID. */
    readonly prompts: Map<string, Record<string, { class_type: string; inputs: any }>>;
    close(): Promise<void>;
}

/**
 * A small ComfyUI that answers the way the recorded real one did. It runs the one model-free
 * graph a test needs, `LoadImage` → `SaveImage`, by saving the loaded file's bytes, and refuses
 * a checkpoint loader the way a ComfyUI with no model installed refused the module's own graph.
 */
async function fakeComfyui(): Promise<FakeComfyui> {
    const inputs = new Map<string, Buffer>();
    const outputs = new Map<string, Buffer>();
    const prompts = new Map<string, Record<string, { class_type: string; inputs: any }>>();
    const history = new Map<string, unknown>();
    const queued: string[] = [];
    const requests: FakeComfyui["requests"] = [];
    let number = 0;
    const json = (response: ServerResponse, status: number, body: unknown) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
    };
    const body = async (request: IncomingMessage): Promise<Buffer> => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk as Buffer);
        return Buffer.concat(chunks);
    };
    /** The recorded history of a real `LoadImage` → `ImageScale` → `SaveImage`, with this run's files. */
    const finished = (promptId: string, saveNode: string, file: Record<string, string>) => {
        const template = Object.values(recorded("history-scaled-upload").body)[0] as any;
        return {
            ...template,
            prompt: [number, promptId, prompts.get(promptId), {}, [saveNode]],
            outputs: { [saveNode]: { images: [{ ...file, type: "output" }] } },
            status: {
                ...template.status,
                messages: template.status.messages.map(([event, data]: [string, any]) => [
                    event,
                    { ...data, prompt_id: promptId },
                ]),
            },
        };
    };
    const run = (promptId: string) => {
        const workflow = prompts.get(promptId)!;
        const [saveNode, save] = Object.entries(workflow).find(
            ([, node]) => node.class_type === "SaveImage",
        )!;
        const loader = workflow[save.inputs.images[0]]!;
        const prefix = String(save.inputs.filename_prefix);
        const subfolder = prefix.includes("/") ? prefix.slice(0, prefix.lastIndexOf("/")) : "";
        const filename = `${prefix.slice(prefix.lastIndexOf("/") + 1)}_00001_.png`;
        outputs.set(`${subfolder}/${filename}`, inputs.get(loader.inputs.image)!);
        history.set(promptId, finished(promptId, saveNode, { filename, subfolder }));
        queued.splice(queued.indexOf(promptId), 1);
    };
    const handle = async (request: IncomingMessage, response: ServerResponse) => {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        requests.push({
            method: request.method ?? "",
            path: url.pathname,
            headers: request.headers,
        });
        const route = `${request.method} ${url.pathname}`;
        if (route === "GET /system_stats")
            return json(response, 200, recorded("system_stats").body);
        if (route === "GET /models") return json(response, 200, recorded("models").body);
        if (request.method === "GET" && url.pathname.startsWith("/models/"))
            return json(response, 200, recorded("models-checkpoints").body);
        if (route === "GET /queue")
            return json(response, 200, {
                queue_running: queued
                    .slice(0, 1)
                    .map((id) => [number, id, prompts.get(id), {}, []]),
                queue_pending: queued.slice(1).map((id) => [number, id, prompts.get(id), {}, []]),
            });
        if (route === "POST /prompt") {
            const asked = JSON.parse((await body(request)).toString("utf8"));
            const workflow = asked.prompt as Record<string, { class_type: string; inputs: any }>;
            if (
                Object.values(workflow).some((node) => node.class_type === "CheckpointLoaderSimple")
            )
                return json(response, 400, recorded("rejection-templated-sdxl-lora").body);
            const promptId = typeof asked.prompt_id === "string" ? asked.prompt_id : randomUUID();
            prompts.set(promptId, workflow);
            queued.push(promptId);
            number++;
            // It runs for a moment, so the daemon sees it in the queue before it ends.
            setTimeout(() => run(promptId), 300);
            return json(response, 200, {
                ...recorded("submit-accepted").body,
                prompt_id: promptId,
                number,
            });
        }
        if (request.method === "GET" && url.pathname.startsWith("/history/")) {
            const promptId = decodeURIComponent(url.pathname.slice("/history/".length));
            const entry = history.get(promptId);
            return json(response, 200, entry === undefined ? {} : { [promptId]: entry });
        }
        if (route === "POST /upload/image") {
            const form = await new Request("http://127.0.0.1/upload/image", {
                method: "POST",
                headers: { "content-type": request.headers["content-type"] ?? "" },
                body: new Uint8Array(await body(request)),
            }).formData();
            const image = form.get("image") as File;
            const subfolder = String(form.get("subfolder") ?? "");
            const key = subfolder === "" ? image.name : `${subfolder}/${image.name}`;
            inputs.set(key, Buffer.from(await image.arrayBuffer()));
            return json(response, 200, { ...recorded("upload").body, name: image.name, subfolder });
        }
        if (route === "GET /view") {
            const bytes = outputs.get(
                `${url.searchParams.get("subfolder") ?? ""}/${url.searchParams.get("filename") ?? ""}`,
            );
            if (bytes === undefined || url.searchParams.get("type") !== "output") {
                response.writeHead(404);
                return response.end();
            }
            response.writeHead(200, { "content-type": "image/png" });
            return response.end(bytes);
        }
        if (route === "POST /interrupt" || route === "POST /queue") {
            await body(request);
            response.writeHead(200);
            return response.end();
        }
        response.writeHead(404);
        response.end();
    };
    const server: Server = createServer((request, response) => {
        handle(request, response).catch(() => {
            response.writeHead(500);
            response.end();
        });
    });
    // No progress socket: the daemon must finish from history alone.
    server.on("upgrade", (_request, socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("No port");
    let closed = false;
    return {
        url: `http://127.0.0.1:${address.port}`,
        requests,
        inputs,
        prompts,
        close: async () => {
            if (closed) return;
            closed = true;
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        },
    };
}

/**
 * The Mac listens on loopback and the PC connects out to it. Only the PC has a ComfyUI; the
 * Mac's own address points at a port nothing listens on, so it never asks the default ones.
 */
function macConfig(port: number, comfyui: string): string {
    return `[peer_messaging]\nenabled=true\nnode_id="mac"\nlisten=true\nport=${port}\n[peer_messaging.peers.pc]\nrole="accept"\ntoken="${TOKEN}"\n[comfyui]\nurl="${comfyui}"\n`;
}
function pcConfig(port: number, comfyui: string): string {
    return `[peer_messaging]\nenabled=true\nnode_id="pc"\nlisten=false\n[peer_messaging.peers.mac]\nrole="connect"\nurl="ws://127.0.0.1:${port}"\ntoken="${TOKEN}"\n[comfyui]\nurl="${comfyui}"\n`;
}
async function fixture(config: string) {
    const commands: Command[] = [];
    const gym = await createAgentGym({
        config,
        permissionMode: "full_access",
        inference: (request) => {
            if (request.sessionId.startsWith("naming:"))
                return { content: [{ type: "text", text: "ComfyUI" }] };
            const command = commands.shift();
            return command === undefined
                ? { content: [{ type: "text", text: "Observed ComfyUI." }] }
                : { content: [{ type: "tool_call", ...command }] };
        },
    });
    running.push(gym);
    return { gym, commands };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/** Have the node's own agent call one tool, and return what the model was told. */
async function tool(f: Fixture, name: string, args: Record<string, unknown>): Promise<string> {
    f.commands.push({ name, arguments: args });
    await f.gym.send(`Use ${name} for this authorized ComfyUI verification.`, {
        permissionMode: "full_access",
    });
    return f.gym.inference.toolResults().at(-1)!.text;
}
async function meshNode(gym: AgentGym, nodeId: string): Promise<Record<string, any> | undefined> {
    const list = await gym.raw.ok<{ nodes: Array<Record<string, any>> }>("GET", "/v0/mesh/nodes");
    return list.nodes.find((entry) => entry.nodeId === nodeId);
}
/** The PC's ComfyUI as the Mac's registry knows it from the PC's record. */
async function announced(gym: AgentGym, nodeId: string): Promise<Record<string, any>> {
    return await gym.waitUntil(
        async () => {
            const node = await meshNode(gym, nodeId);
            return node?.online === true ? node.record?.services?.comfyui : undefined;
        },
        `node ${nodeId} announces its ComfyUI`,
        30000,
    );
}
async function pair(comfyui: FakeComfyui) {
    const port = await freePort();
    const nobody = `http://127.0.0.1:${await freePort()}`;
    const mac = await fixture(macConfig(port, nobody));
    const pc = await fixture(pcConfig(port, comfyui.url));
    return { mac, pc };
}
/** The facts a job report gives the model after its sentence, before any picture. */
function facts(text: string): Record<string, any> {
    const start = text.indexOf("\n\n") + 2;
    const end = text.endsWith("[image]") ? text.length - "[image]".length : text.length;
    return JSON.parse(text.slice(start, end));
}
/** The model-free graph: load the given picture and save it again. */
const copyGraph = {
    "1": { class_type: "LoadImage", inputs: { image: "" } },
    "2": { class_type: "SaveImage", inputs: { images: ["1", 0], filename_prefix: "happy/knight" } },
};

describe("an agent uses the ComfyUI of another node as if it were its own", () => {
    it("sends its picture over, runs the workflow there, and gets the saved file back on its own machine", async () => {
        const comfyui = await fakeComfyui();
        cleanups.push(async () => await comfyui.close());
        const { mac, pc } = await pair(comfyui);

        // The PC found its ComfyUI and says so in its record; the Mac has none of its own.
        expect(await announced(mac.gym, "pc")).toEqual({
            version: "0.46.0",
            devices: [{ name: "cpu", type: "cpu", vramBytes: 25769803776 }],
            models: [],
        });
        expect((await meshNode(pc.gym, "mac"))?.record?.services?.comfyui).toBeUndefined();

        // The Mac's agent asks what there is, and is told about the PC's ComfyUI.
        const status = JSON.parse(await tool(mac, "comfyui_status", {}));
        expect(status.nodes).toEqual([
            expect.objectContaining({
                node_id: "pc",
                self: false,
                online: true,
                live: true,
                version: "0.46.0",
                queue: { running: 0, pending: 0 },
                models: [],
            }),
        ]);

        // A picture in the Mac's project goes through a workflow on the PC and comes back.
        const picture = readFileSync(join(FIXTURES, "output-96x64.png"));
        const art = join(mac.gym.workspacePath, "art");
        await mkdir(art, { recursive: true });
        await writeFile(join(art, "knight.png"), picture);
        const result = await tool(mac, "comfyui_workflow", {
            workflow: copyGraph,
            input_files: [{ node_id: "1", input: "image", path: join(art, "knight.png") }],
            output_dir: join(art, "generated"),
            file_name: "knight_copy",
        });
        const landed = join(art, "generated", "knight_copy.png");
        expect(result).toContain("ComfyUI on node pc finished: 1 file(s)");
        const reported = facts(result);
        expect(reported).toMatchObject({
            node_id: "pc",
            state: "completed",
            files: [{ path: landed, bytes: picture.byteLength, sha256: sha256(picture) }],
            files_not_delivered: 0,
            error: null,
        });
        // The bytes on the Mac are the bytes ComfyUI saved, which are the picture it was sent.
        expect(sha256(await readFile(landed))).toBe(sha256(picture));

        // The picture reached ComfyUI as an upload under a name of its content, and the loader
        // of the queued workflow was given that name.
        const uploaded = [...comfyui.inputs.keys()];
        expect(uploaded).toEqual([`happy/${sha256(picture).slice(0, 16)}-knight.png`]);
        expect(comfyui.inputs.get(uploaded[0]!)!.equals(picture)).toBe(true);
        const [queued] = [...comfyui.prompts.values()];
        expect(queued!["1"]!.inputs.image).toBe(uploaded[0]);
        expect(queued!["2"]).toEqual(copyGraph["2"]);
        // ComfyUI refuses a loopback request whose origin is not its own; none was sent.
        for (const request of comfyui.requests) {
            expect(request.headers.origin).toBeUndefined();
            expect(request.headers["sec-fetch-site"]).toBeUndefined();
        }

        // The model was shown the picture as well as told where it is.
        expect(result.endsWith("[image]")).toBe(true);

        // The PC drops what it staged for the Mac once the Mac has the file.
        const staged = join(pc.gym.publicHomePath, "Inbox", "mac", "ComfyUI");
        await pc.gym.waitUntil(
            async () => ((await readdir(staged).catch(() => [])).length === 0 ? true : undefined),
            "the PC removes what it staged once the Mac has it",
        );
        expect(mac.gym.errors).toEqual([]);
        expect(pc.gym.errors).toEqual([]);
    }, 120000);

    it("tells the agent why a job did not run: a refused workflow, and a node that went offline", async () => {
        const comfyui = await fakeComfyui();
        cleanups.push(async () => await comfyui.close());
        const { mac, pc } = await pair(comfyui);
        await announced(mac.gym, "pc");

        // A checkpoint the PC does not have: ComfyUI's refusal comes back in readable words.
        const refused = await tool(mac, "comfyui_imagegen", {
            prompt: "a knight sprite, pixel art",
            checkpoint: "sd_xl_base_1.0.safetensors",
            loras: [{ name: "pixel-art-xl.safetensors", strength: 0.8 }],
            width: 1024,
            height: 1024,
        });
        expect(refused).toContain(
            "The job failed. ComfyUI refused the workflow before running it.",
        );
        expect(refused).toContain(
            'Node checkpoint (CheckpointLoaderSimple), input ckpt_name: "sd_xl_base_1.0.safetensors" is not one of the values ComfyUI has there. It has: none are installed or defined.',
        );
        expect(refused).toContain("comfyui_status lists what is.");
        const reported = facts(refused);
        // What was asked for is reported in full, the seed included, with SDXL's defaults.
        expect(reported.parameters).toMatchObject({
            checkpoint: "sd_xl_base_1.0.safetensors",
            family: "sdxl",
            width: 1024,
            height: 1024,
            steps: 30,
            sampler: "dpmpp_2m",
            scheduler: "karras",
            seed: expect.any(Number),
        });
        expect(comfyui.prompts.size).toBe(0);

        // The PC goes away. The Mac still knows it has ComfyUI, and says why it cannot be used.
        running.splice(running.indexOf(pc.gym), 1);
        await pc.gym.dispose();
        await mac.gym.waitUntil(
            async () => ((await meshNode(mac.gym, "pc"))?.online === false ? true : undefined),
            "the Mac sees the PC go offline",
        );
        const wakeable = (await meshNode(mac.gym, "pc"))?.wakeable === true;
        const offline = await tool(mac, "comfyui_workflow", { workflow: copyGraph });
        expect(offline).toContain("ComfyUI is on node pc.");
        expect(offline).toContain("Node pc is offline");
        expect(offline).toContain(
            wakeable ? "call wake_node for it" : "has to be started on that machine",
        );
        expect(mac.gym.errors).toEqual([]);
    }, 120000);
});
