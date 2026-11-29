import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";
import {
    ComfyuiClient,
    comfyuiHistoryEntrySchema,
    type ComfyuiHistoryEntry,
    type ComfyuiRejection,
} from "../../sources/comfyui/ComfyuiClient.js";
import {
    describeComfyuiRejection,
    describeComfyuiRun,
    MAX_COMFYUI_ERROR_LENGTH,
} from "../../sources/comfyui/impl/comfyuiErrors.js";
import type { ComfyuiWorkflow } from "../../sources/comfyui/impl/comfyuiGraphs.js";
import { recorded, recordedFetch } from "./fixtures.js";

/** A refusal as the client reads the recorded answer of a real ComfyUI. */
async function rejection(name: string): Promise<ComfyuiRejection> {
    const { fetch } = recordedFetch({ "POST /prompt": recorded(name) });
    const submitted = await new ComfyuiClient("http://127.0.0.1:8188", fetch).submit(
        {},
        { promptId: "p" },
    );
    if (submitted.ok) throw new Error(`${name} is not a refusal`);
    return submitted.rejection;
}
/** A finished prompt as the client reads the recorded history of a real ComfyUI. */
async function history(name: string): Promise<ComfyuiHistoryEntry> {
    const body = recorded(name).body as Record<string, unknown>;
    const id = Object.keys(body)[0]!;
    const { fetch } = recordedFetch({ [`GET /history/${id}`]: recorded(name) });
    const entry = await new ComfyuiClient("http://127.0.0.1:8188", fetch).history(id);
    if (entry === undefined) throw new Error(`${name} holds no finished prompt`);
    return entry;
}
const workflow: ComfyuiWorkflow = {
    "2": { class_type: "SaveImage", inputs: {} },
    "13": { class_type: "ImageScale", inputs: {} },
    sampler: { class_type: "KSampler", inputs: {} },
};

describe("a workflow ComfyUI refused, in words an agent can act on", () => {
    it("names the node, the input, the value, and that no checkpoint is installed", async () => {
        const failure = describeComfyuiRejection(
            await rejection("rejection-missing-checkpoint"),
            undefined,
            "comfyui_status",
        );
        expect(failure.code).toBe("rejected");
        expect(failure.message).toBe(
            'ComfyUI refused the workflow before running it. Node 4 (CheckpointLoaderSimple), input ckpt_name: "sd_xl_base_1.0.safetensors" is not one of the values ComfyUI has there. It has: none are installed or defined. Nothing of that kind is installed there; comfyui_status lists what is.',
        );
    });

    it("names only the missing model files when a real ComfyUI checks the module's own graph", async () => {
        // The SDXL text-to-image graph with one LoRA, as comfyuiImageGraph builds it, refused by
        // a real ComfyUI with no model installed: every other node and input passed its checks.
        const refused = await rejection("rejection-templated-sdxl-lora");
        expect(Object.keys(refused.nodeErrors).sort()).toEqual(["checkpoint", "lora_1"]);
        const failure = describeComfyuiRejection(refused, undefined, "comfyui_status");
        expect(failure.message).toContain(
            'Node checkpoint (CheckpointLoaderSimple), input ckpt_name: "sd_xl_base_1.0.safetensors" is not one of the values ComfyUI has there.',
        );
        expect(failure.message).toContain(
            'Node lora_1 (LoraLoader), input lora_name: "pixel-art-xl.safetensors" is not one of the values ComfyUI has there.',
        );
        expect(failure.message).toContain("comfyui_status lists what is.");
    });

    it("lists the values that are valid, in both forms ComfyUI describes a choice", async () => {
        const base = await rejection("rejection-missing-checkpoint");
        const error = base.nodeErrors["4"]!.errors[0]!;
        const withList = (inputConfig: unknown): ComfyuiRejection => ({
            ...base,
            nodeErrors: {
                "4": {
                    ...base.nodeErrors["4"]!,
                    errors: [
                        {
                            ...error,
                            extra_info: { ...error.extra_info, input_config: inputConfig },
                        },
                    ],
                },
            },
        });
        const installed = ["dreamshaperXL.safetensors", "flux1-dev-fp8.safetensors"];
        for (const config of [
            [installed, { tooltip: "The name of the checkpoint (model) to load." }],
            ["COMBO", { multiselect: false, options: installed }],
        ]) {
            const failure = describeComfyuiRejection(withList(config), undefined, "comfyui_status");
            expect(failure.message).toContain(
                "It has: dreamshaperXL.safetensors, flux1-dev-fp8.safetensors.",
            );
            expect(failure.message).toContain("comfyui_status lists the model files");
        }
        // A long list is cut, and says how much was left out.
        const many = Array.from({ length: 45 }, (_, index) => `model-${String(index)}.safetensors`);
        const cut = describeComfyuiRejection(withList([many, {}]), undefined, "comfyui_status");
        expect(cut.message).toContain("model-29.safetensors, and 15 more.");
        expect(cut.message).not.toContain("model-30.safetensors");
    });

    it("says which node type is not installed", async () => {
        const failure = describeComfyuiRejection(
            await rejection("rejection-unknown-class"),
            undefined,
            "comfyui_status",
        );
        expect(failure.message).toBe(
            "ComfyUI refused the workflow: Node 'NoSuchNode' not found. The custom node may not be installed. Node ID '#1'. That node type is not installed in that ComfyUI; use the node types it has, or ask the person to install the custom node.",
        );
    });

    it("names each required input that is missing", async () => {
        const failure = describeComfyuiRejection(
            await rejection("rejection-missing-input"),
            undefined,
            "comfyui_status",
        );
        expect(failure.message).toContain(
            "Node 1 (EmptyImage), input color: this required input is missing.",
        );
        expect(failure.message).toContain(
            "Node 1 (EmptyImage), input batch_size: this required input is missing.",
        );
    });

    it("passes on what ComfyUI said about a value of the wrong type or size", async () => {
        const failure = describeComfyuiRejection(
            await rejection("rejection-wrong-type"),
            undefined,
            "comfyui_status",
        );
        expect(failure.message).toContain(
            "Node 2 (ImageScale), input width: Value 99999999 bigger than max of 16384.",
        );
        expect(failure.message).toContain(
            "Node 2 (ImageScale), input height: Failed to convert an input value to a INT value",
        );
        expect(failure.message).toContain('"nope" is not one of the values ComfyUI has there');
        expect(failure.message).toContain("nearest-exact, bilinear, area, bicubic, lanczos");
    });

    it("says an uploaded picture is not one, and that a graph must save something", async () => {
        const image = describeComfyuiRejection(
            await rejection("rejection-missing-image-file"),
            undefined,
            "comfyui_status",
        );
        expect(image.message).toContain(
            "Node 1 (LoadImage), input image: Custom validation failed for node (image - Invalid image file: not-there.png).",
        );
        const outputs = describeComfyuiRejection(
            await rejection("rejection-no-outputs"),
            undefined,
            "comfyui_status",
        );
        expect(outputs.message).toBe(
            "ComfyUI refused the workflow: Prompt has no outputs. A workflow must end in a node that saves something, such as SaveImage.",
        );
    });

    it("takes the class of a node from the workflow when ComfyUI does not name it", async () => {
        const base = await rejection("rejection-missing-input");
        const { class_type: _classType, ...unnamed } = base.nodeErrors["1"]!;
        const failure = describeComfyuiRejection(
            { ...base, nodeErrors: { "1": unnamed } },
            { "1": { class_type: "EmptyImage", inputs: {} } },
            "comfyui_status",
        );
        expect(failure.message).toContain("Node 1 (EmptyImage), input color");
    });

    it("stays within the length a job's error may have", async () => {
        const base = await rejection("rejection-missing-input");
        const errors = Array.from({ length: 400 }, () => base.nodeErrors["1"]!.errors[0]!);
        const failure = describeComfyuiRejection(
            { ...base, nodeErrors: { "1": { ...base.nodeErrors["1"]!, errors } } },
            undefined,
            "comfyui_status",
        );
        expect(failure.message.length).toBeLessThanOrEqual(MAX_COMFYUI_ERROR_LENGTH);
        expect(failure.message).toContain("388 more problems were reported.");
    });
});

describe("a prompt that ended in ComfyUI, in words an agent can act on", () => {
    it("is no failure when it succeeded, cached or not", async () => {
        expect(describeComfyuiRun(await history("history-success"), workflow, "s")).toBeUndefined();
        expect(describeComfyuiRun(await history("history-cached"), workflow, "s")).toBeUndefined();
    });

    it("names the node that raised an error and passes on what it said", async () => {
        const failure = describeComfyuiRun(
            await history("history-execution-error"),
            workflow,
            "comfyui_status",
        );
        expect(failure?.code).toBe("execution_error");
        expect(failure?.message).toContain(
            "ComfyUI failed while running Node 2 (SaveImage) with Exception: **** ERROR: Saving image outside the output folder is not allowed.",
        );
        // The traceback stays on the machine it came from.
        expect(failure?.message).not.toContain("execution.py");
    });

    it("says the machine ran out of GPU memory, where, and what would help", async () => {
        const failure = describeComfyuiRun(
            await history("synthetic-history-out-of-memory"),
            workflow,
            "comfyui_status",
        );
        expect(failure?.code).toBe("out_of_memory");
        expect(failure?.message).toContain(
            "ComfyUI ran out of GPU memory at Node sampler (KSampler). Nothing was saved. Ask for a smaller size or fewer images at once, or use a smaller model; comfyui_status shows how much memory is free.",
        );
        expect(failure?.message).toContain("Allocation on device 0 would exceed allowed memory.");
    });

    it("recognises running out of memory by the exception alone", async () => {
        const entry = await history("synthetic-history-out-of-memory");
        const renamed: ComfyuiHistoryEntry = {
            ...entry,
            messages: entry.messages.map(([event, data]) =>
                event === "execution_error"
                    ? [event, { ...data, exception_message: "CUDA error" }]
                    : [event, data],
            ),
        };
        expect(describeComfyuiRun(renamed, workflow, "s")?.code).toBe("out_of_memory");
    });

    it("says a run was interrupted in ComfyUI, and at which node", async () => {
        const failure = describeComfyuiRun(await history("history-interrupted"), workflow, "s");
        expect(failure?.code).toBe("interrupted");
        expect(failure?.message).toContain(
            "The run was interrupted in ComfyUI at Node 13 (ImageScale) before it finished",
        );
    });

    it("says so when ComfyUI recorded a failure and gave no reason", () => {
        const entry = { status: "error", completed: false, messages: [], outputs: {} };
        expect(describeComfyuiRun(entry, workflow, "s")).toEqual({
            code: "failed",
            message: "ComfyUI recorded the run as error and gave no reason.",
        });
    });

    it("reads every recorded history with the schema the client checks", () => {
        for (const name of [
            "history-success",
            "history-cached",
            "history-execution-error",
            "history-interrupted",
            "history-scaled-upload",
            "synthetic-history-out-of-memory",
        ]) {
            const entries = Object.values(recorded(name).body as Record<string, unknown>);
            expect(entries).toHaveLength(1);
            expect(Value.Check(comfyuiHistoryEntrySchema, entries[0])).toBe(true);
        }
    });
});
