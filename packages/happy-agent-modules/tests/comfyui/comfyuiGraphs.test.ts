import { describe, expect, it } from "vitest";
import {
    comfyuiFamily,
    comfyuiImageGraph,
    comfyuiRandomSeed,
    type ComfyuiWorkflow,
} from "../../sources/comfyui/impl/comfyuiGraphs.js";
import { recordedJson } from "./fixtures.js";

interface NodeClass {
    readonly input: {
        readonly required?: Record<string, unknown[]>;
        readonly optional?: Record<string, unknown[]>;
    };
    readonly output: readonly string[];
}
/** The node classes of a real ComfyUI 0.46, as its `/object_info` describes them. */
const objectInfo = recordedJson<Record<string, NodeClass>>("object_info");

/** The values a choice input accepts: `[[...], options]` in old nodes, `["COMBO", { options }]` in new. */
function choices(spec: unknown[]): unknown[] | undefined {
    if (Array.isArray(spec[0])) return spec[0];
    if (spec[0] === "COMBO") return (spec[1] as { options?: unknown[] } | undefined)?.options;
    return undefined;
}

/**
 * Everything a real ComfyUI would refuse about a workflow that can be told without its model
 * files: unknown classes, missing and unknown inputs, links to outputs of the wrong type,
 * numbers outside their range, and choices outside their list. An empty list of choices is a
 * model folder with nothing installed, which this machine's ComfyUI had.
 */
function problems(workflow: ComfyuiWorkflow): string[] {
    const found: string[] = [];
    for (const [id, node] of Object.entries(workflow)) {
        const known = objectInfo[node.class_type];
        if (known === undefined) {
            found.push(`${id}: unknown class ${node.class_type}`);
            continue;
        }
        const specs = { ...known.input.optional, ...known.input.required };
        for (const name of Object.keys(known.input.required ?? {}))
            if (!(name in node.inputs)) found.push(`${id}: missing ${name}`);
        for (const [name, value] of Object.entries(node.inputs)) {
            const spec = specs[name];
            if (spec === undefined) {
                found.push(`${id}: unknown input ${name}`);
                continue;
            }
            const type = spec[0];
            const options = (spec[1] ?? {}) as { min?: number; max?: number };
            const listed = choices(spec);
            if (listed !== undefined) {
                if (listed.length > 0 && !listed.includes(value))
                    found.push(`${id}: ${name} is not one of its choices`);
            } else if (type === "INT" || type === "FLOAT") {
                if (typeof value !== "number" || (type === "INT" && !Number.isInteger(value)))
                    found.push(`${id}: ${name} is not ${String(type)}`);
                else if (
                    (options.min !== undefined && value < options.min) ||
                    (options.max !== undefined && value > options.max)
                )
                    found.push(`${id}: ${name} is out of range`);
            } else if (type === "STRING") {
                if (typeof value !== "string") found.push(`${id}: ${name} is not a string`);
            } else {
                // Everything else is a link to an output of exactly that type.
                const [source, index] = Array.isArray(value) ? (value as [string, number]) : [];
                const from = source === undefined ? undefined : workflow[source];
                const output =
                    from === undefined || index === undefined
                        ? undefined
                        : objectInfo[from.class_type]?.output[index];
                if (output !== type)
                    found.push(`${id}: ${name} wants ${String(type)}, got ${String(output)}`);
            }
        }
    }
    return found;
}

describe("the family a checkpoint's file name suggests", () => {
    it.each([
        ["flux1-dev-fp8.safetensors", "flux"],
        ["FLUX\\flux1-schnell-fp8.safetensors", "flux_schnell"],
        ["sd3.5_large.safetensors", "sd3"],
        ["sd_xl_base_1.0.safetensors", "sdxl"],
        ["SDXL/juggernautXL_v9Rundiffusion.safetensors", "sdxl"],
        ["ponyDiffusionV6XL.safetensors", "sdxl"],
        ["illustriousXL_v01.safetensors", "sdxl"],
        ["realvisxlV50_lightning.safetensors", "sdxl_fast"],
        ["sd_xl_turbo_1.0_fp16.safetensors", "sdxl_fast"],
        ["v1-5-pruned-emaonly.safetensors", "sd15"],
        ["sd15/dreamshaper_8.safetensors", "unknown"],
        ["pixel-art-model.ckpt", "unknown"],
    ])("reads %s as %s", (name, family) => {
        expect(comfyuiFamily(name).id).toBe(family);
    });

    it("judges the file, not the folder it is in", () => {
        expect(comfyuiFamily("flux/v1-5-pruned.safetensors").id).toBe("sd15");
    });

    it("gives Flux no classifier-free guidance and a guidance value of its own", () => {
        expect(comfyuiFamily("flux1-dev-fp8.safetensors")).toMatchObject({
            cfg: 1,
            guidance: 3.5,
            sampler: "euler",
            scheduler: "simple",
            latent: "EmptySD3LatentImage",
        });
        expect(comfyuiFamily("flux1-schnell-fp8.safetensors")).toMatchObject({ steps: 4 });
        expect(comfyuiFamily("flux1-schnell-fp8.safetensors").guidance).toBeUndefined();
    });

    it("starts SDXL at 1024 and Stable Diffusion 1.5 at 512", () => {
        expect(comfyuiFamily("sd_xl_base_1.0.safetensors")).toMatchObject({
            width: 1024,
            height: 1024,
            latent: "EmptyLatentImage",
        });
        expect(comfyuiFamily("v1-5-pruned-emaonly.safetensors")).toMatchObject({
            width: 512,
            height: 512,
        });
    });

    it("treats a name it cannot place as SDXL and says that it guessed", () => {
        const guessed = comfyuiFamily("mystery.safetensors");
        const { id: _id, label: _label, ...defaults } = comfyuiFamily("sd_xl_base_1.0.safetensors");
        expect(guessed).toMatchObject({ id: "unknown", ...defaults });
    });
});

describe("the text-to-image graph, checked against a real ComfyUI's node classes", () => {
    it.each([
        "sd_xl_base_1.0.safetensors",
        "realvisxlV50_lightning.safetensors",
        "v1-5-pruned-emaonly.safetensors",
        "sd3.5_large.safetensors",
        "flux1-dev-fp8.safetensors",
        "flux1-schnell-fp8.safetensors",
        "mystery.safetensors",
    ])("is a graph ComfyUI accepts for %s", (checkpoint) => {
        const { workflow, inputFiles, parameters } = comfyuiImageGraph(
            { checkpoint, prompt: "a knight, pixel art", negativePrompt: "blurry" },
            42,
            "happy/job",
        );
        expect(problems(workflow)).toEqual([]);
        expect(inputFiles).toEqual([]);
        const family = comfyuiFamily(checkpoint);
        expect(parameters).toMatchObject({
            checkpoint,
            family: family.id,
            width: family.width,
            height: family.height,
            steps: family.steps,
            cfg: family.cfg,
            sampler: family.sampler,
            scheduler: family.scheduler,
            seed: 42,
            count: 1,
            denoise: 1,
            image: null,
        });
        expect(workflow["latent"]!.class_type).toBe(family.latent);
        expect(workflow["checkpoint"]!.inputs).toEqual({ ckpt_name: checkpoint });
        expect(workflow["save"]!.inputs["filename_prefix"]).toBe("happy/job");
    });

    it("puts Flux's guidance between the positive prompt and the sampler, and nowhere else", () => {
        const flux = comfyuiImageGraph(
            { checkpoint: "flux1-dev-fp8.safetensors", prompt: "x" },
            1,
            "p",
        );
        expect(flux.workflow["guidance"]).toEqual({
            class_type: "FluxGuidance",
            inputs: { conditioning: ["positive", 0], guidance: 3.5 },
        });
        expect(flux.workflow["sampler"]!.inputs).toMatchObject({
            positive: ["guidance", 0],
            negative: ["negative", 0],
            cfg: 1,
        });
        const sdxl = comfyuiImageGraph(
            { checkpoint: "sd_xl_base_1.0.safetensors", prompt: "x" },
            1,
            "p",
        );
        expect(sdxl.workflow["guidance"]).toBeUndefined();
        expect(sdxl.workflow["sampler"]!.inputs["positive"]).toEqual(["positive", 0]);
        expect(sdxl.parameters.guidance).toBeNull();
        // A caller who knows the checkpoint is Flux despite its name adds the guidance itself.
        const named = comfyuiImageGraph(
            { checkpoint: "mystery.safetensors", prompt: "x", guidance: 2.5, cfg: 1 },
            1,
            "p",
        );
        expect(named.workflow["guidance"]!.inputs["guidance"]).toBe(2.5);
        expect(problems(named.workflow)).toEqual([]);
    });

    it("lets the caller set every value the family would have chosen", () => {
        const { workflow, parameters } = comfyuiImageGraph(
            {
                checkpoint: "sd_xl_base_1.0.safetensors",
                prompt: "a castle",
                width: 768,
                height: 1344,
                count: 4,
                steps: 12,
                cfg: 3,
                sampler: "euler_ancestral",
                scheduler: "normal",
            },
            7,
            "p",
        );
        expect(problems(workflow)).toEqual([]);
        expect(workflow["latent"]!.inputs).toEqual({ width: 768, height: 1344, batch_size: 4 });
        expect(workflow["sampler"]!.inputs).toMatchObject({
            seed: 7,
            steps: 12,
            cfg: 3,
            sampler_name: "euler_ancestral",
            scheduler: "normal",
            denoise: 1,
        });
        expect(parameters).toMatchObject({ width: 768, height: 1344, count: 4, steps: 12 });
    });

    it("chains LoRAs through the model and the text encoder in the order given", () => {
        const { workflow, parameters } = comfyuiImageGraph(
            {
                checkpoint: "sd_xl_base_1.0.safetensors",
                prompt: "x",
                loras: [
                    { name: "pixel.safetensors" },
                    { name: "style.safetensors", strength: 0.6 },
                ],
            },
            1,
            "p",
        );
        expect(problems(workflow)).toEqual([]);
        expect(workflow["lora_1"]!.inputs).toEqual({
            model: ["checkpoint", 0],
            clip: ["checkpoint", 1],
            lora_name: "pixel.safetensors",
            strength_model: 1,
            strength_clip: 1,
        });
        expect(workflow["lora_2"]!.inputs).toMatchObject({
            model: ["lora_1", 0],
            clip: ["lora_1", 1],
            strength_model: 0.6,
        });
        expect(workflow["sampler"]!.inputs["model"]).toEqual(["lora_2", 0]);
        expect(workflow["positive"]!.inputs["clip"]).toEqual(["lora_2", 1]);
        expect(workflow["negative"]!.inputs["clip"]).toEqual(["lora_2", 1]);
        expect(parameters.loras).toEqual([
            { name: "pixel.safetensors", strength: 1 },
            { name: "style.safetensors", strength: 0.6 },
        ]);
    });
});

describe("the image-to-image graph, checked against a real ComfyUI's node classes", () => {
    it("encodes the picture at its own size and leaves most of it in place by default", () => {
        const { workflow, inputFiles, parameters } = comfyuiImageGraph(
            { checkpoint: "sd_xl_base_1.0.safetensors", prompt: "x", image: "/art/knight.png" },
            3,
            "p",
        );
        // LoadImage's choices are the files of ComfyUI's input folder; its name is set later.
        expect(inputFiles).toEqual([{ nodeId: "image", input: "image", path: "/art/knight.png" }]);
        expect(problems(workflow).filter((problem) => !problem.startsWith("image:"))).toEqual([]);
        expect(workflow["scale"]).toBeUndefined();
        expect(workflow["latent"]).toBeUndefined();
        expect(workflow["encode"]!.inputs).toEqual({
            pixels: ["image", 0],
            vae: ["checkpoint", 2],
        });
        expect(workflow["sampler"]!.inputs).toMatchObject({
            latent_image: ["encode", 0],
            denoise: 0.6,
        });
        expect(parameters).toMatchObject({
            width: null,
            height: null,
            denoise: 0.6,
            image: "/art/knight.png",
        });
    });

    it("resizes first when a size is asked for, and repeats the latent for several images", () => {
        const { workflow } = comfyuiImageGraph(
            {
                checkpoint: "v1-5-pruned-emaonly.safetensors",
                prompt: "x",
                image: "/art/knight.png",
                width: 512,
                height: 768,
                count: 3,
                denoise: 0.35,
            },
            3,
            "p",
        );
        expect(problems(workflow).filter((problem) => !problem.startsWith("image:"))).toEqual([]);
        expect(workflow["scale"]!.inputs).toMatchObject({
            image: ["image", 0],
            width: 512,
            height: 768,
        });
        expect(workflow["encode"]!.inputs["pixels"]).toEqual(["scale", 0]);
        expect(workflow["batch"]!.inputs).toEqual({ samples: ["encode", 0], amount: 3 });
        expect(workflow["sampler"]!.inputs).toMatchObject({
            latent_image: ["batch", 0],
            denoise: 0.35,
        });
    });
});

describe("a random seed", () => {
    it("is a whole number JSON carries exactly and ComfyUI accepts", () => {
        const max = (objectInfo["KSampler"]!.input.required!["seed"]![1] as { max: number }).max;
        for (let index = 0; index < 100; index++) {
            const seed = comfyuiRandomSeed();
            expect(Number.isSafeInteger(seed)).toBe(true);
            expect(seed).toBeGreaterThanOrEqual(0);
            expect(seed).toBeLessThanOrEqual(max);
        }
    });
});
