import { Type, type Static } from "@sinclair/typebox";

/** An API-format workflow: node ID to `{ class_type, inputs }`, links as `[nodeId, outputIndex]`. */
export type ComfyuiWorkflow = Record<
    string,
    { class_type: string; inputs: Record<string, unknown> }
>;

/** A file of the asking machine that one input of one node is to be given. */
export interface ComfyuiInputFile {
    readonly nodeId: string;
    readonly input: string;
    /** On the machine of the agent that asked. */
    readonly path: string;
}

/**
 * How a kind of checkpoint is best sampled. A family only chooses defaults: every value can be
 * set by the caller, and the graph is the same loader, sampler, and decoder for all of them.
 */
export interface ComfyuiFamily {
    /** `flux`, `flux_schnell`, `sd3`, `sdxl`, `sdxl_fast`, `sd15`, or `unknown`. */
    readonly id: string;
    /** How the family reads in a sentence. */
    readonly label: string;
    readonly width: number;
    readonly height: number;
    readonly steps: number;
    readonly cfg: number;
    readonly sampler: string;
    readonly scheduler: string;
    /** Distilled guidance for Flux, applied to the positive prompt; absent for other families. */
    readonly guidance?: number;
    /** Flux and SD3 start from a 16-channel latent; the older families from a 4-channel one. */
    readonly latent: "EmptyLatentImage" | "EmptySD3LatentImage";
}

const SDXL = {
    width: 1024,
    height: 1024,
    steps: 30,
    cfg: 6.5,
    sampler: "dpmpp_2m",
    scheduler: "karras",
    latent: "EmptyLatentImage",
} as const;

/**
 * The family a checkpoint file name suggests. A file name is all ComfyUI tells about a model
 * before loading it, so this is a guess, made in one place; the result says which family was
 * assumed, and a caller who knows better sets the values itself.
 */
export function comfyuiFamily(checkpoint: string): ComfyuiFamily {
    const name = checkpoint.toLowerCase().replaceAll("\\", "/").split("/").at(-1) ?? "";
    const has = (pattern: RegExp): boolean => pattern.test(name);
    if (has(/flux/u)) {
        const flux = {
            width: 1024,
            height: 1024,
            cfg: 1,
            sampler: "euler",
            scheduler: "simple",
            latent: "EmptySD3LatentImage",
        } as const;
        return has(/schnell/u)
            ? { id: "flux_schnell", label: "Flux schnell", steps: 4, ...flux }
            : { id: "flux", label: "Flux", steps: 20, guidance: 3.5, ...flux };
    }
    if (has(/sd[-_ ]?3|stable[-_ ]?diffusion[-_ ]?3/u))
        return {
            id: "sd3",
            label: "Stable Diffusion 3",
            width: 1024,
            height: 1024,
            steps: 28,
            cfg: 4.5,
            sampler: "dpmpp_2m",
            scheduler: "sgm_uniform",
            latent: "EmptySD3LatentImage",
        };
    if (has(/xl|pony|illustrious|noob|animagine/u)) {
        // Distilled SDXL checkpoints need a handful of steps and almost no guidance.
        if (has(/turbo|lightning|hyper|lcm|dmd/u))
            return {
                ...SDXL,
                id: "sdxl_fast",
                label: "few-step SDXL",
                steps: 6,
                cfg: 1.5,
                sampler: "euler",
                scheduler: "sgm_uniform",
            };
        return { ...SDXL, id: "sdxl", label: "SDXL" };
    }
    if (has(/sd[-_ ]?1|v1[-_.]?5|1[-_.]5|sd15/u))
        return {
            id: "sd15",
            label: "Stable Diffusion 1.5",
            width: 512,
            height: 512,
            steps: 25,
            cfg: 7,
            sampler: "dpmpp_2m",
            scheduler: "karras",
            latent: "EmptyLatentImage",
        };
    return { ...SDXL, id: "unknown", label: "unrecognised" };
}

export const comfyuiLoraSchema = Type.Object(
    {
        name: Type.String({
            minLength: 1,
            maxLength: 512,
            description: "A file name from the loras list, exactly as listed.",
        }),
        strength: Type.Optional(
            Type.Number({ minimum: -10, maximum: 10, description: "Default 1." }),
        ),
    },
    { additionalProperties: false },
);

/** What was actually sent to the sampler, so the same image can be made again. */
export const comfyuiImageParametersSchema = Type.Object(
    {
        checkpoint: Type.String(),
        /** The family whose defaults filled what the caller left out. */
        family: Type.String(),
        prompt: Type.String(),
        negative_prompt: Type.String(),
        /** `null` for image-to-image at the input image's own size. */
        width: Type.Union([Type.Integer(), Type.Null()]),
        height: Type.Union([Type.Integer(), Type.Null()]),
        count: Type.Integer(),
        steps: Type.Integer(),
        cfg: Type.Number(),
        sampler: Type.String(),
        scheduler: Type.String(),
        seed: Type.Integer(),
        denoise: Type.Number(),
        guidance: Type.Union([Type.Number(), Type.Null()]),
        loras: Type.Array(Type.Object({ name: Type.String(), strength: Type.Number() })),
        /** The image an image-to-image run started from, on the asking machine. */
        image: Type.Union([Type.String(), Type.Null()]),
    },
    { additionalProperties: false },
);
export type ComfyuiImageParameters = Static<typeof comfyuiImageParametersSchema>;

/** What a caller chose; everything but the prompt and the checkpoint may be left out. */
export interface ComfyuiImageRequest {
    readonly checkpoint: string;
    readonly prompt: string;
    readonly negativePrompt?: string;
    readonly width?: number;
    readonly height?: number;
    readonly count?: number;
    readonly steps?: number;
    readonly cfg?: number;
    readonly sampler?: string;
    readonly scheduler?: string;
    readonly seed?: number;
    readonly denoise?: number;
    readonly guidance?: number;
    readonly loras?: ReadonlyArray<{ readonly name: string; readonly strength?: number }>;
    /** Present for image-to-image: the picture to start from, on the asking machine. */
    readonly image?: string;
}

/** A seed ComfyUI accepts and JSON carries exactly. */
export function comfyuiRandomSeed(): number {
    return Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);
}

/**
 * The text-to-image graph, or with `image` the image-to-image one, in ComfyUI's API format:
 * checkpoint loader, optional LoRAs, two prompts, a latent, the sampler, the decoder, and a
 * save node. `prefix` is the `filename_prefix` ComfyUI saves under in its own output folder.
 */
export function comfyuiImageGraph(
    request: ComfyuiImageRequest,
    seed: number,
    prefix: string,
): {
    readonly workflow: ComfyuiWorkflow;
    readonly inputFiles: ComfyuiInputFile[];
    readonly parameters: ComfyuiImageParameters;
} {
    const family = comfyuiFamily(request.checkpoint);
    const imageToImage = request.image !== undefined;
    const parameters: ComfyuiImageParameters = {
        checkpoint: request.checkpoint,
        family: family.id,
        prompt: request.prompt,
        negative_prompt: request.negativePrompt ?? "",
        // An image is sampled at its own size unless the caller asks for another.
        width: request.width ?? (imageToImage ? null : family.width),
        height: request.height ?? (imageToImage ? null : family.height),
        count: request.count ?? 1,
        steps: request.steps ?? family.steps,
        cfg: request.cfg ?? family.cfg,
        sampler: request.sampler ?? family.sampler,
        scheduler: request.scheduler ?? family.scheduler,
        seed,
        denoise: request.denoise ?? (imageToImage ? 0.6 : 1),
        guidance: request.guidance ?? family.guidance ?? null,
        loras: (request.loras ?? []).map((lora) => ({
            name: lora.name,
            strength: lora.strength ?? 1,
        })),
        image: request.image ?? null,
    };
    const workflow: ComfyuiWorkflow = {
        checkpoint: {
            class_type: "CheckpointLoaderSimple",
            inputs: { ckpt_name: parameters.checkpoint },
        },
    };
    let model: [string, number] = ["checkpoint", 0];
    let clip: [string, number] = ["checkpoint", 1];
    parameters.loras.forEach((lora, index) => {
        const id = `lora_${String(index + 1)}`;
        workflow[id] = {
            class_type: "LoraLoader",
            inputs: {
                model,
                clip,
                lora_name: lora.name,
                strength_model: lora.strength,
                strength_clip: lora.strength,
            },
        };
        model = [id, 0];
        clip = [id, 1];
    });
    workflow["positive"] = {
        class_type: "CLIPTextEncode",
        inputs: { text: parameters.prompt, clip },
    };
    workflow["negative"] = {
        class_type: "CLIPTextEncode",
        inputs: { text: parameters.negative_prompt, clip },
    };
    let positive: [string, number] = ["positive", 0];
    if (parameters.guidance !== null) {
        workflow["guidance"] = {
            class_type: "FluxGuidance",
            inputs: { conditioning: positive, guidance: parameters.guidance },
        };
        positive = ["guidance", 0];
    }
    const inputFiles: ComfyuiInputFile[] = [];
    let latent: [string, number];
    if (request.image === undefined) {
        workflow["latent"] = {
            class_type: family.latent,
            inputs: {
                width: parameters.width,
                height: parameters.height,
                batch_size: parameters.count,
            },
        };
        latent = ["latent", 0];
    } else {
        // The file name is filled in once the image is in ComfyUI's input folder.
        workflow["image"] = { class_type: "LoadImage", inputs: { image: "" } };
        inputFiles.push({ nodeId: "image", input: "image", path: request.image });
        let pixels: [string, number] = ["image", 0];
        if (parameters.width !== null && parameters.height !== null) {
            workflow["scale"] = {
                class_type: "ImageScale",
                inputs: {
                    image: pixels,
                    upscale_method: "lanczos",
                    width: parameters.width,
                    height: parameters.height,
                    crop: "center",
                },
            };
            pixels = ["scale", 0];
        }
        workflow["encode"] = {
            class_type: "VAEEncode",
            inputs: { pixels, vae: ["checkpoint", 2] },
        };
        latent = ["encode", 0];
        if (parameters.count > 1) {
            workflow["batch"] = {
                class_type: "RepeatLatentBatch",
                inputs: { samples: latent, amount: parameters.count },
            };
            latent = ["batch", 0];
        }
    }
    workflow["sampler"] = {
        class_type: "KSampler",
        inputs: {
            model,
            positive,
            negative: ["negative", 0],
            latent_image: latent,
            seed: parameters.seed,
            steps: parameters.steps,
            cfg: parameters.cfg,
            sampler_name: parameters.sampler,
            scheduler: parameters.scheduler,
            denoise: parameters.denoise,
        },
    };
    workflow["decode"] = {
        class_type: "VAEDecode",
        inputs: { samples: ["sampler", 0], vae: ["checkpoint", 2] },
    };
    workflow["save"] = {
        class_type: "SaveImage",
        inputs: { images: ["decode", 0], filename_prefix: prefix },
    };
    return { workflow, inputFiles, parameters };
}
