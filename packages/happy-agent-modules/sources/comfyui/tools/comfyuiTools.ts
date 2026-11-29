import { cuid2Schema, defineAgentTool, type AgentToolCall } from "@slopus/happy-agent-base";
import { createId } from "@paralleldrive/cuid2";
import { Type, type Static, type TSchema } from "@sinclair/typebox";
import type { Context } from "@steve.kite/stdlib";
import { ChatMediaModule } from "../../chatMedia/index.js";
import { peerNodeIdSchema } from "../../config/index.js";
import { quoteVisibleExact } from "../../impl/quoteVisibleExact.js";
import {
    comfyuiJobStateSchema,
    comfyuiNodeSchema,
    MAX_COMFYUI_INPUT_FILES,
    type ComfyuiJob,
    type ComfyuiNode,
} from "../Comfyui.js";
import type { ComfyuiModule } from "../ComfyuiModule.js";
import { comfyuiImageParametersSchema, comfyuiLoraSchema } from "../impl/comfyuiGraphs.js";
import { comfyuiFileNameSchema, comfyuiWorkflowSchema } from "../impl/comfyuiWorkflow.js";

const DEFAULT_WAIT_SECONDS = 300;
const CAPABILITY =
    "Generate and process images with the person's own ComfyUI, on this machine or another device in the mesh.";

const waitSecondsSchema = Type.Optional(
    Type.Integer({
        minimum: 0,
        maximum: 3600,
        description: `How long to wait for the files before returning "still running" with a job_id instead. Default ${String(DEFAULT_WAIT_SECONDS)}; 0 for comfyui_job.`,
    }),
);
const nodeIdSchema = Type.Optional(
    Type.String({
        ...peerNodeIdSchema,
        description:
            "The node whose ComfyUI runs it. Needed only when several nodes have one; comfyui_status lists them.",
    }),
);
const outputDirSchema = Type.Optional(
    Type.String({
        minLength: 1,
        maxLength: 4096,
        description:
            "Folder on this machine to save into: absolute, or beginning with ~/. Created if missing. Default: the shared generated-files folder.",
    }),
);
const fileNameSchema = Type.Optional(
    Type.String({
        ...comfyuiFileNameSchema,
        description:
            'File name without extension, such as "knight_idle". Several files become name-1, name-2. Default: the job ID. A name already taken there is never replaced; "name (2)" is written beside it.',
    }),
);

const jobReportSchema = Type.Object(
    {
        job_id: cuid2Schema,
        /** The node whose ComfyUI ran it; `null` for this machine. */
        node_id: Type.Union([peerNodeIdSchema, Type.Null()]),
        state: comfyuiJobStateSchema,
        progress: Type.Union([Type.String(), Type.Null()]),
        /** The files on this machine, each with its size and SHA-256. */
        files: Type.Array(
            Type.Object(
                { path: Type.String(), bytes: Type.Integer(), sha256: Type.String() },
                { additionalProperties: false },
            ),
        ),
        /** Files the workflow saved beyond the ones delivered. */
        files_not_delivered: Type.Integer(),
        /** For comfyui_imagegen: everything that was sent, so the image can be made again. */
        parameters: Type.Union([comfyuiImageParametersSchema, Type.Null()]),
        error: Type.Union([Type.String(), Type.Null()]),
        /** Where things stand and what to do next. */
        message: Type.String(),
        presentation: Type.Optional(ChatMediaModule.presentationSchema),
        /** The first picture, small enough to look at. */
        preview: Type.Optional(
            Type.Object(
                { media_type: Type.String(), image_base64: Type.String() },
                { additionalProperties: false },
            ),
        ),
    },
    { additionalProperties: false },
);
type JobReport = Static<typeof jobReportSchema>;

const megabytes = (bytes: number): string =>
    bytes < 1024 * 1024
        ? `${String(Math.max(1, Math.round(bytes / 1024)))} KB`
        : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const gigabytes = (bytes: number | null): number | null =>
    bytes === null ? null : Math.round((bytes / 1024 ** 3) * 10) / 10;

/** What a model is told about a job, whichever tool asked. */
async function report(module: ComfyuiModule, ctx: Context, job: ComfyuiJob): Promise<JobReport> {
    const where = job.nodeId === null ? "this machine" : `node ${job.nodeId}`;
    const shown = await module.present(ctx, job);
    const guessed =
        job.parameters?.family === "unknown"
            ? ` The checkpoint's kind was not recognised from its file name, so the defaults of an SDXL checkpoint were used; if it is another kind, set width, height, steps, cfg, sampler, and scheduler yourself.`
            : "";
    let message: string;
    if (job.state === "completed") {
        const total = job.outputs.reduce((sum, output) => sum + output.bytes, 0);
        message = `ComfyUI on ${where} finished: ${String(job.outputs.length)} file(s), ${megabytes(total)}, saved in ${job.outputDir}.${
            job.outputsNotDelivered === 0
                ? ""
                : ` ${String(job.outputsNotDelivered)} more file(s) it saved were not brought here; they are in that ComfyUI's own output folder.`
        }${
            shown.presentation === undefined
                ? " Open a file to look at it; use present_files if the user should see it."
                : ` ${shown.presentation.items.length === job.outputs.length ? "They are" : `The first ${String(shown.presentation.items.length)} are`} now shown to the user in this chat${shown.preview === undefined ? "" : ", and the first follows for you to look at"}.`
        }${guessed}`;
    } else if (job.state === "failed")
        message = `The job failed. ${job.error ?? "No reason was recorded."}`;
    else if (job.state === "cancelled") message = job.error ?? "The job was cancelled.";
    else
        message = `The job is still ${job.state === "starting" ? "being handed to" : job.state === "fetching" ? "bringing its files from" : `${job.state} on`} ${where}${job.progress === null ? "" : ` (${job.progress})`} and goes on by itself. Call comfyui_job with job_id ${job.id} to wait for it, or with cancel to stop it.${guessed}`;
    return {
        job_id: job.id,
        node_id: job.nodeId,
        state: job.state,
        progress: job.progress,
        files: job.outputs.map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 })),
        files_not_delivered: job.outputsNotDelivered,
        parameters: job.parameters,
        error: job.error,
        message,
        ...shown,
    };
}

function toLLM(result: JobReport) {
    const { message, presentation: _presentation, preview, ...facts } = result;
    return [
        { type: "text" as const, text: `${message}\n\n${JSON.stringify(facts)}` },
        ...(preview === undefined
            ? []
            : [
                  {
                      type: "image" as const,
                      mimeType: preview.media_type,
                      data: preview.image_base64,
                  },
              ]),
    ];
}

/** The job ID of one tool call, minted once however often the call runs. */
async function jobIdOf(ctx: Context, call: AgentToolCall<TSchema>): Promise<string> {
    return await call.kv.getOrCreate(ctx, "jobId", () => createId());
}

function statusText(nodes: readonly ComfyuiNode[]): string {
    if (nodes.length === 0)
        return "No node of the mesh has a ComfyUI running right now. It has to be started on the machine that has it; ask again when it is.";
    const summary = nodes.map((node) => {
        const described = node.live ?? node.record;
        return {
            node_id: node.nodeId,
            self: node.self,
            online: node.online,
            can_wake: node.canWake,
            /** False when the node could not be asked: what follows is what it last announced. */
            live: node.live !== null,
            version: described?.version ?? null,
            devices:
                node.live !== null
                    ? node.live.devices.map((device) => ({
                          name: device.name,
                          type: device.type,
                          vram_gb: gigabytes(device.vramBytes),
                          vram_free_gb: gigabytes(device.vramFreeBytes),
                      }))
                    : (node.record?.devices ?? []).map((device) => ({
                          name: device.name,
                          type: device.type,
                          vram_gb: gigabytes(device.vramBytes),
                          vram_free_gb: null,
                      })),
            queue: node.live?.queue ?? null,
            models: described?.models ?? [],
            ...(node.note === null ? {} : { note: node.note }),
        };
    });
    return JSON.stringify({ nodes: summary });
}

/** Fixed common tools, offered to every agent while some node of the mesh has a ComfyUI. */
export function comfyuiTools(module: ComfyuiModule, agentId: string) {
    const isError = (result: JobReport) =>
        result.state === "failed" || result.state === "cancelled";
    const startAndWait = async (
        ctx: Context,
        started: ComfyuiJob,
        waitSeconds: number | undefined,
    ): Promise<JobReport> => {
        const settled = await module.wait(ctx, started.id, {
            timeoutMs: (waitSeconds ?? DEFAULT_WAIT_SECONDS) * 1000,
        });
        return await report(module, ctx, settled ?? started);
    };
    return [
        defineAgentTool({
            name: "comfyui_imagegen",
            defer: true,
            capabilities: [CAPABILITY],
            searchKeywords: [
                "ComfyUI",
                "generate image locally",
                "Stable Diffusion",
                "SDXL Flux",
                "sprite texture concept art",
                "image to image",
                "GPU image generation",
            ],
            description: [
                "Generate images with the person's own ComfyUI from a prompt, or with `image` from a prompt and a picture (image-to-image). It runs on whichever node of the mesh has ComfyUI, this machine or another, and the finished files are written on this machine; you never move files yourself.",
                "",
                "- `checkpoint` is a file name from the checkpoints list of comfyui_status, exactly as listed. Call comfyui_status first unless you already know it. It may be omitted when the node has exactly one.",
                "- Everything else is optional. Size, steps, cfg, sampler, and scheduler default to what suits the checkpoint's kind (Flux, SD3, SDXL, few-step SDXL, SD 1.5), recognised from its file name; the result says which kind was assumed and every value that was used, including the seed, so an image can be made again or varied.",
                "- Write the prompt the way that kind of model expects: plain sentences for Flux and SD3, comma-separated tags work for SDXL and SD 1.5. `negative_prompt` has no effect on Flux.",
                "- `image` is a path on this machine. `denoise` says how far the result may move from it: near 0 keeps it, 1 ignores it. Without width and height the picture keeps its own size.",
                "- `loras` are applied in order to the model and its text encoder.",
                "- A checkpoint is the only kind of model this tool loads. Upscaling, background removal, ControlNet, and models stored as separate diffusion model and text encoder files are run with comfyui_workflow.",
                `- The first run after ComfyUI starts loads the model and takes longer. If the files are not there after wait_seconds, the result says "still running" with a job_id; the job goes on by itself and comfyui_job waits for it.`,
                "- A refusal names the node of the graph, the input, and the values ComfyUI has there. The finished pictures are shown to the user in this chat and the first is returned to you.",
            ].join("\n"),
            parameters: Type.Object(
                {
                    prompt: Type.String({
                        minLength: 1,
                        maxLength: 8000,
                        description: "What the image shows.",
                    }),
                    negative_prompt: Type.Optional(
                        Type.String({ maxLength: 8000, description: "What it must not show." }),
                    ),
                    checkpoint: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
                    image: Type.Optional(
                        Type.String({
                            minLength: 1,
                            maxLength: 4096,
                            description:
                                "Image-to-image: path of the picture to start from, absolute or beginning with ~/.",
                        }),
                    ),
                    denoise: Type.Optional(
                        Type.Number({
                            minimum: 0,
                            maximum: 1,
                            description: "Default 0.6 with image, 1 without.",
                        }),
                    ),
                    width: Type.Optional(Type.Integer({ minimum: 64, maximum: 8192 })),
                    height: Type.Optional(Type.Integer({ minimum: 64, maximum: 8192 })),
                    count: Type.Optional(
                        Type.Integer({
                            minimum: 1,
                            maximum: 16,
                            description:
                                "Images made in one batch, default 1. A batch needs memory for all of them at once.",
                        }),
                    ),
                    steps: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
                    cfg: Type.Optional(Type.Number({ minimum: 0, maximum: 100 })),
                    seed: Type.Optional(
                        Type.Integer({
                            minimum: 0,
                            maximum: Number.MAX_SAFE_INTEGER,
                            description: "Default: a random one, reported in the result.",
                        }),
                    ),
                    sampler: Type.Optional(
                        Type.String({
                            minLength: 1,
                            maxLength: 64,
                            description: "A ComfyUI sampler name, such as euler or dpmpp_2m.",
                        }),
                    ),
                    scheduler: Type.Optional(
                        Type.String({
                            minLength: 1,
                            maxLength: 64,
                            description:
                                "A ComfyUI scheduler name, such as normal, karras, or simple.",
                        }),
                    ),
                    guidance: Type.Optional(
                        Type.Number({
                            minimum: 0,
                            maximum: 100,
                            description:
                                "Flux's distilled guidance, default 3.5 for Flux. Setting it adds it for any checkpoint.",
                        }),
                    ),
                    loras: Type.Optional(Type.Array(comfyuiLoraSchema, { maxItems: 6 })),
                    node_id: nodeIdSchema,
                    output_dir: outputDirSchema,
                    file_name: fileNameSchema,
                    wait_seconds: waitSecondsSchema,
                },
                { additionalProperties: false },
            ),
            returnType: jobReportSchema,
            // The job is named by the tool call, so running the call again waits for the same job.
            durable: true,
            reloadable: true,
            steerable: true,
            requiresAutoOrFullAccess: true,
            shouldReviewInAutoMode: () => true,
            describeAutoPermissionAction: (args) =>
                `generating ${String(args.count ?? 1)} image(s) from ${quoteVisibleExact(args.prompt)} with ${module.describeTarget(args.node_id)}${
                    args.image === undefined
                        ? ""
                        : `, reading ${args.image} on this machine and uploading it there`
                }, and writing the result into ${args.output_dir ?? "the generated-files folder"} on this machine, outside the workspace sandbox`,
            execute: async (ctx, args, call) =>
                await startAndWait(
                    ctx,
                    await module.image(
                        ctx,
                        {
                            jobId: await jobIdOf(ctx, call),
                            agentId,
                            ...(args.node_id === undefined ? {} : { nodeId: args.node_id }),
                            ...(args.output_dir === undefined
                                ? {}
                                : { outputDir: args.output_dir }),
                            ...(args.file_name === undefined ? {} : { outputName: args.file_name }),
                        },
                        {
                            prompt: args.prompt,
                            ...(args.negative_prompt === undefined
                                ? {}
                                : { negativePrompt: args.negative_prompt }),
                            ...(args.checkpoint === undefined
                                ? {}
                                : { checkpoint: args.checkpoint }),
                            ...(args.image === undefined ? {} : { image: args.image }),
                            ...(args.denoise === undefined ? {} : { denoise: args.denoise }),
                            ...(args.width === undefined ? {} : { width: args.width }),
                            ...(args.height === undefined ? {} : { height: args.height }),
                            ...(args.count === undefined ? {} : { count: args.count }),
                            ...(args.steps === undefined ? {} : { steps: args.steps }),
                            ...(args.cfg === undefined ? {} : { cfg: args.cfg }),
                            ...(args.seed === undefined ? {} : { seed: args.seed }),
                            ...(args.sampler === undefined ? {} : { sampler: args.sampler }),
                            ...(args.scheduler === undefined ? {} : { scheduler: args.scheduler }),
                            ...(args.guidance === undefined ? {} : { guidance: args.guidance }),
                            ...(args.loras === undefined ? {} : { loras: args.loras }),
                        },
                    ),
                    args.wait_seconds,
                ),
            isError,
            toLLM,
        }),
        defineAgentTool({
            name: "comfyui_workflow",
            defer: true,
            capabilities: [CAPABILITY],
            searchKeywords: [
                "ComfyUI workflow",
                "upscale image",
                "remove background",
                "ControlNet",
                "custom ComfyUI graph",
                "API format workflow",
            ],
            description: [
                "Run any ComfyUI workflow on the node of the mesh that has ComfyUI, and get what it saves as files on this machine. Use it for what comfyui_imagegen does not do: upscaling, background removal, ControlNet, inpainting, and models loaded from separate files.",
                "",
                'The workflow is in ComfyUI\'s API format, the one its "Export (API)" menu writes: an object of node ID to `{ "class_type": ..., "inputs": { ... } }`. An input is a value, or a link to another node\'s output written `["node ID", output index]`. This resizes a picture:',
                "",
                '`{"1":{"class_type":"LoadImage","inputs":{"image":""}},"2":{"class_type":"ImageScale","inputs":{"image":["1",0],"upscale_method":"lanczos","width":512,"height":512,"crop":"disabled"}},"3":{"class_type":"SaveImage","inputs":{"images":["2",0],"filename_prefix":"happy/resized"}}}`',
                "",
                '- A file of this machine is given to the workflow with `input_files`: `{ "node_id": "1", "input": "image", "path": "/abs/sprite.png" }` uploads the file and sets that input of that node to it. Leave the input empty in the workflow.',
                "- Only files written by a saving node such as SaveImage come back; a PreviewImage node's pictures do not.",
                "- Model inputs take file names from comfyui_status, exactly as listed. Common loaders: UpscaleModelLoader with ImageUpscaleWithModel for upscaling; LoadBackgroundRemovalModel with RemoveBackground, which gives a mask, for cutting a subject out.",
                "- Node types and their inputs depend on what that ComfyUI has installed. A refusal names the node, the input, and the values it has there, so correct the workflow from it rather than guessing again.",
                `- If the files are not there after wait_seconds, the result says "still running" with a job_id; the job goes on by itself and comfyui_job waits for it.`,
            ].join("\n"),
            parameters: Type.Object(
                {
                    workflow: comfyuiWorkflowSchema,
                    input_files: Type.Optional(
                        Type.Array(
                            Type.Object(
                                {
                                    node_id: Type.String({ minLength: 1, maxLength: 128 }),
                                    input: Type.String({ minLength: 1, maxLength: 256 }),
                                    path: Type.String({
                                        minLength: 1,
                                        maxLength: 4096,
                                        description:
                                            "On this machine: absolute, or beginning with ~/.",
                                    }),
                                },
                                { additionalProperties: false },
                            ),
                            { maxItems: MAX_COMFYUI_INPUT_FILES },
                        ),
                    ),
                    node_id: nodeIdSchema,
                    output_dir: outputDirSchema,
                    file_name: fileNameSchema,
                    wait_seconds: waitSecondsSchema,
                },
                { additionalProperties: false },
            ),
            returnType: jobReportSchema,
            durable: true,
            reloadable: true,
            steerable: true,
            requiresAutoOrFullAccess: true,
            shouldReviewInAutoMode: () => true,
            describeAutoPermissionAction: (args) => {
                const kinds = [
                    ...new Set(Object.values(args.workflow).map((node) => node.class_type)),
                ];
                const files = (args.input_files ?? []).map((file) => file.path);
                return `running a ComfyUI workflow of ${String(Object.keys(args.workflow).length)} node(s) (${kinds.slice(0, 12).join(", ")}${kinds.length > 12 ? ", and more" : ""}) with ${module.describeTarget(args.node_id)}, which executes it on that machine${
                    files.length === 0
                        ? ""
                        : `, reading ${files.join(", ")} on this machine and uploading ${files.length === 1 ? "it" : "them"} there`
                }, and writing what it saves into ${args.output_dir ?? "the generated-files folder"} on this machine, outside the workspace sandbox`;
            },
            execute: async (ctx, args, call) =>
                await startAndWait(
                    ctx,
                    await module.workflow(
                        ctx,
                        {
                            jobId: await jobIdOf(ctx, call),
                            agentId,
                            ...(args.node_id === undefined ? {} : { nodeId: args.node_id }),
                            ...(args.output_dir === undefined
                                ? {}
                                : { outputDir: args.output_dir }),
                            ...(args.file_name === undefined ? {} : { outputName: args.file_name }),
                        },
                        {
                            workflow: args.workflow,
                            inputFiles: (args.input_files ?? []).map((file) => ({
                                nodeId: file.node_id,
                                input: file.input,
                                path: file.path,
                            })),
                        },
                    ),
                    args.wait_seconds,
                ),
            isError,
            toLLM,
        }),
        defineAgentTool({
            name: "comfyui_status",
            defer: true,
            capabilities: [CAPABILITY],
            searchKeywords: [
                "ComfyUI models",
                "list checkpoints",
                "installed loras",
                "GPU memory",
                "ComfyUI queue",
                "which node has ComfyUI",
            ],
            description:
                "See where ComfyUI is and what it has right now: each node of the mesh with one, whether it is online, its devices with total and free memory, how many jobs it is running and holding, and its installed model files by kind (checkpoints, diffusion_models, loras, vae, text_encoders, controlnet, upscale_models, background_removal). Use the file names exactly as listed. A list that says truncated was cut; pass `kind` with a folder name to get that one folder, including folders not listed by default such as embeddings or clip_vision. A node that is offline shows what it last announced; wake_node may bring it back when can_wake is true. This asks each node and changes nothing.",
            parameters: Type.Object(
                {
                    node_id: Type.Optional(peerNodeIdSchema),
                    kind: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
                },
                { additionalProperties: false },
            ),
            returnType: Type.Object(
                { nodes: Type.Array(comfyuiNodeSchema) },
                { additionalProperties: false },
            ),
            durable: true,
            requiresAutoOrFullAccess: true,
            shouldReviewInAutoMode: () => false,
            autoReview: "never",
            execute: async (ctx, args) => ({
                nodes: await module.nodes(ctx, {
                    ...(args.node_id === undefined ? {} : { nodeId: args.node_id }),
                    ...(args.kind === undefined ? {} : { kind: args.kind }),
                }),
            }),
            toLLM: (result) => [{ type: "text" as const, text: statusText(result.nodes) }],
        }),
        defineAgentTool({
            name: "comfyui_job",
            defer: true,
            capabilities: [CAPABILITY],
            searchKeywords: ["ComfyUI job status", "wait for image", "cancel image generation"],
            description:
                "Look in on a job started with comfyui_imagegen or comfyui_workflow, wait for it with wait_seconds, or stop it with cancel. A finished job returns its files on this machine, however often it is asked. Cancelling takes the job out of ComfyUI's queue or interrupts it, and leaves other jobs alone; a job that has already ended is returned as it is.",
            parameters: Type.Object(
                {
                    job_id: cuid2Schema,
                    wait_seconds: waitSecondsSchema,
                    cancel: Type.Optional(Type.Boolean()),
                },
                { additionalProperties: false },
            ),
            returnType: jobReportSchema,
            durable: true,
            reloadable: true,
            steerable: true,
            shouldReviewInAutoMode: () => false,
            autoReview: "never",
            execute: async (ctx, args) => {
                const job =
                    args.cancel === true
                        ? await module.cancel(ctx, args.job_id)
                        : await module.wait(ctx, args.job_id, {
                              timeoutMs: (args.wait_seconds ?? 0) * 1000,
                          });
                if (job === undefined)
                    throw new Error(
                        `No job ${args.job_id} is known here. Only the most recent jobs started on this node are kept.`,
                    );
                return await report(module, ctx, job);
            },
            // A job that was stopped because it was asked to be is this tool's success.
            isError: (result) => result.state === "failed",
            toLLM,
        }),
    ];
}
