import { cuid2Schema } from "@slopus/happy-agent-base";
import { Type, type Static } from "@sinclair/typebox";
import { peerNodeIdSchema } from "../config/index.js";
import {
    defineMeshRpcMethod,
    meshComfyuiModelsSchema,
    meshComfyuiServiceSchema,
} from "../mesh/index.js";
import { comfyuiImageParametersSchema } from "./impl/comfyuiGraphs.js";
import {
    comfyuiFileNameSchema,
    comfyuiWorkflowSchema,
    MAX_COMFYUI_OUTPUTS,
} from "./impl/comfyuiWorkflow.js";

const timestampSchema = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const countSchema = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const sha256Schema = Type.String({ pattern: "^[0-9a-f]{64}$" });
const errorSchema = Type.String({ maxLength: 4096 });
const pathSchema = Type.String({ minLength: 1, maxLength: 4096 });
/** The most files a workflow may be given. */
export const MAX_COMFYUI_INPUT_FILES = 16;

/** A file of the asking machine that one input of one node is given. */
export const comfyuiInputFileSchema = Type.Object({
    nodeId: Type.String({ minLength: 1, maxLength: 128 }),
    input: Type.String({ minLength: 1, maxLength: 256 }),
    /** Absolute, on the node that asked. */
    path: pathSchema,
});

/**
 * Where a run stands on the node whose ComfyUI executes it. `preparing` covers bringing the
 * input files over and uploading them; `collecting` is downloading what ComfyUI saved.
 */
export const comfyuiRunStateSchema = Type.Union([
    Type.Literal("preparing"),
    Type.Literal("queued"),
    Type.Literal("running"),
    Type.Literal("collecting"),
    Type.Literal("completed"),
    Type.Literal("failed"),
    Type.Literal("cancelled"),
]);
export type ComfyuiRunState = Static<typeof comfyuiRunStateSchema>;

/** One file a run saved, staged on the node that ran it for the asking node to fetch. */
export const comfyuiStagedFileSchema = Type.Object({
    /** Its name inside the run's staging folder. */
    file: Type.String({ minLength: 1, maxLength: 256 }),
    /** The node of the workflow that saved it. */
    nodeId: Type.String({ maxLength: 128 }),
    /** The name ComfyUI gave it in its own output folder, where a copy stays. */
    source: Type.String({ maxLength: 1024 }),
    size: countSchema,
    sha256: sha256Schema,
});
export type ComfyuiStagedFile = Static<typeof comfyuiStagedFileSchema>;

/** A run as the node next to ComfyUI keeps it: one workflow of one asking node. */
export const comfyuiRunSchema = Type.Object({
    /** The node that asked; empty for a job of this node's own agents. */
    nodeId: Type.Union([peerNodeIdSchema, Type.Literal("")]),
    jobId: cuid2Schema,
    workflow: comfyuiWorkflowSchema,
    inputFiles: Type.Array(comfyuiInputFileSchema, { maxItems: MAX_COMFYUI_INPUT_FILES }),
    /** The ID the workflow is queued under in ComfyUI; `null` until it has been prepared. */
    promptId: Type.Union([Type.String({ maxLength: 128 }), Type.Null()]),
    state: comfyuiRunStateSchema,
    /** Absolute folder the saved files are staged in. */
    staging: pathSchema,
    files: Type.Array(comfyuiStagedFileSchema, { maxItems: MAX_COMFYUI_OUTPUTS }),
    /** Files the workflow saved beyond the ones staged. */
    filesNotStaged: countSchema,
    /** Why it failed or was cancelled, as a code and a sentence; `null` otherwise. */
    errorCode: Type.Union([Type.String({ maxLength: 64 }), Type.Null()]),
    error: Type.Union([errorSchema, Type.Null()]),
    createdAt: timestampSchema,
    finishedAt: Type.Union([timestampSchema, Type.Null()]),
});
export type ComfyuiRun = Static<typeof comfyuiRunSchema>;

/**
 * Where a job stands for the agent that asked. `starting` is a job the node has not confirmed;
 * `fetching` is the saved files travelling back to this node.
 */
export const comfyuiJobStateSchema = Type.Union([
    Type.Literal("starting"),
    Type.Literal("preparing"),
    Type.Literal("queued"),
    Type.Literal("running"),
    Type.Literal("fetching"),
    Type.Literal("completed"),
    Type.Literal("failed"),
    Type.Literal("cancelled"),
]);
export type ComfyuiJobState = Static<typeof comfyuiJobStateSchema>;

/** One file a job delivered, on the machine of the agent that asked. */
export const comfyuiOutputSchema = Type.Object({
    path: pathSchema,
    bytes: countSchema,
    sha256: sha256Schema,
    /** The node of the workflow that saved it. */
    nodeId: Type.String({ maxLength: 128 }),
});
export type ComfyuiOutput = Static<typeof comfyuiOutputSchema>;

/** One job an agent on this node started: a workflow, the node that runs it, and its files. */
export const comfyuiJobSchema = Type.Object({
    id: cuid2Schema,
    /** The agent that started it. */
    agentId: cuid2Schema,
    /** The node whose ComfyUI runs it; `null` when that is this node. */
    nodeId: Type.Union([peerNodeIdSchema, Type.Null()]),
    kind: Type.Union([Type.Literal("image"), Type.Literal("workflow")]),
    workflow: comfyuiWorkflowSchema,
    inputFiles: Type.Array(comfyuiInputFileSchema, { maxItems: MAX_COMFYUI_INPUT_FILES }),
    /** Absolute folder on this node the files are delivered into. */
    outputDir: pathSchema,
    /** The base name of the delivered files. */
    outputName: comfyuiFileNameSchema,
    /** For a templated image: every value that was sent, so it can be made again. */
    parameters: Type.Union([comfyuiImageParametersSchema, Type.Null()]),
    state: comfyuiJobStateSchema,
    /** One phrase saying how far a job that has not ended has come; `null` when unknown. */
    progress: Type.Union([Type.String({ maxLength: 512 }), Type.Null()]),
    /** The transfer that brings the files back from another node, once it was started. */
    transferId: Type.Union([cuid2Schema, Type.Null()]),
    outputs: Type.Array(comfyuiOutputSchema, { maxItems: MAX_COMFYUI_OUTPUTS }),
    /** Files the workflow saved beyond the ones delivered. */
    outputsNotDelivered: countSchema,
    errorCode: Type.Union([Type.String({ maxLength: 64 }), Type.Null()]),
    error: Type.Union([errorSchema, Type.Null()]),
    createdAt: timestampSchema,
    finishedAt: Type.Union([timestampSchema, Type.Null()]),
});
export type ComfyuiJob = Static<typeof comfyuiJobSchema>;

/** A run as the node that asked for it is told. */
const remoteRunSchema = Type.Union([
    Type.Object({ known: Type.Literal(false) }),
    Type.Object({
        known: Type.Literal(true),
        state: comfyuiRunStateSchema,
        /** Changes whenever anything below does; an asking node waits for it to differ. */
        revision: countSchema,
        progress: Type.Union([Type.String({ maxLength: 512 }), Type.Null()]),
        /** Absolute folder on the answering node holding `files`, for the transfer back. */
        staging: pathSchema,
        files: Type.Array(comfyuiStagedFileSchema, { maxItems: MAX_COMFYUI_OUTPUTS }),
        filesNotStaged: countSchema,
        /** `rejected`, `execution_error`, `out_of_memory`, `interrupted`, `no_output`, and more. */
        errorCode: Type.Union([Type.String({ maxLength: 64 }), Type.Null()]),
        error: Type.Union([errorSchema, Type.Null()]),
    }),
]);
export type ComfyuiRemoteRun = Static<typeof remoteRunSchema>;

/**
 * Run a workflow on the answering node's ComfyUI. The job ID is the asking node's; asking again
 * with the same one answers for the run already begun. The answering node fetches each input
 * file from the asking node itself, through the file transfers of the mesh.
 */
export const comfyuiStartMethod = defineMeshRpcMethod({
    name: "comfyui.start",
    access: "control",
    params: Type.Object({
        jobId: cuid2Schema,
        workflow: comfyuiWorkflowSchema,
        inputFiles: Type.Array(comfyuiInputFileSchema, { maxItems: MAX_COMFYUI_INPUT_FILES }),
    }),
    result: Type.Union([
        Type.Object({ accepted: Type.Literal(true) }),
        Type.Object({
            accepted: Type.Literal(false),
            /** `unavailable`, or a code a newer node adds. */
            code: Type.String({ minLength: 1, maxLength: 64 }),
            message: errorSchema,
        }),
    ]),
});

/**
 * Where a run the asking node started stands. With `waitMs`, the answer waits until the run's
 * `revision` differs from `seenRevision`.
 */
export const comfyuiStatusMethod = defineMeshRpcMethod({
    name: "comfyui.status",
    access: "control",
    params: Type.Object({
        jobId: cuid2Schema,
        seenRevision: Type.Optional(countSchema),
        waitMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 60000 })),
    }),
    result: remoteRunSchema,
});

/** Stop a run the asking node started. Answers with where it stands afterwards. */
export const comfyuiCancelMethod = defineMeshRpcMethod({
    name: "comfyui.cancel",
    access: "control",
    params: Type.Object({ jobId: cuid2Schema }),
    result: remoteRunSchema,
});

/** The asking node has its files: the answering node may delete the staged copies. */
export const comfyuiReleaseMethod = defineMeshRpcMethod({
    name: "comfyui.release",
    access: "control",
    params: Type.Object({ jobId: cuid2Schema }),
    result: Type.Object({ released: Type.Boolean() }),
});

/** A device ComfyUI computes on, with the memory it has free right now. */
export const comfyuiDeviceSchema = Type.Object({
    name: Type.String({ maxLength: 256 }),
    type: Type.String({ maxLength: 32 }),
    vramBytes: Type.Union([countSchema, Type.Null()]),
    vramFreeBytes: Type.Union([countSchema, Type.Null()]),
});

/** A ComfyUI as it answers right now, beyond what its node's record says. */
export const comfyuiDescriptionSchema = Type.Object({
    version: Type.String({ maxLength: 64 }),
    devices: Type.Array(comfyuiDeviceSchema, { maxItems: 8 }),
    /** Prompts ComfyUI is running and holding, from every client. */
    queue: Type.Object({ running: countSchema, pending: countSchema }),
    models: Type.Array(meshComfyuiModelsSchema, { maxItems: 16 }),
});
export type ComfyuiDescription = Static<typeof comfyuiDescriptionSchema>;

/**
 * Ask the answering node's ComfyUI what it has right now: free memory, its queue, and its model
 * files. `kind` asks for one model folder by ComfyUI's name, including ones a record leaves out.
 */
export const comfyuiDescribeMethod = defineMeshRpcMethod({
    name: "comfyui.describe",
    access: "control",
    params: Type.Object({ kind: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })) }),
    result: Type.Union([
        Type.Object({ available: Type.Literal(true), comfyui: comfyuiDescriptionSchema }),
        Type.Object({ available: Type.Literal(false), message: errorSchema }),
    ]),
});

/** One node that has, or last had, a ComfyUI, as an agent choosing where to run is told. */
export const comfyuiNodeSchema = Type.Object({
    /** `null` only for this node while it has no node ID. */
    nodeId: Type.Union([peerNodeIdSchema, Type.Null()]),
    /** The node the agent runs on. */
    self: Type.Boolean(),
    online: Type.Boolean(),
    /** Whether wake_node can be tried for an offline node. */
    canWake: Type.Boolean(),
    /** What it answered just now; `null` when it could not be asked. */
    live: Type.Union([comfyuiDescriptionSchema, Type.Null()]),
    /** What its record last said; `null` for this node, which is always asked. */
    record: Type.Union([meshComfyuiServiceSchema, Type.Null()]),
    /** One sentence when something about the node needs saying; `null` otherwise. */
    note: Type.Union([Type.String({ maxLength: 1024 }), Type.Null()]),
});
export type ComfyuiNode = Static<typeof comfyuiNodeSchema>;
