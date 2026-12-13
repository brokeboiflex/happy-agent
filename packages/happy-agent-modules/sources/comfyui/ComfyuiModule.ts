import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rm } from "node:fs/promises";
import nodePath from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createId } from "@paralleldrive/cuid2";
import type { AgentModule, AgentModuleHooks } from "@slopus/happy-agent-base";
import { cuid2Schema, withAgentDatabase } from "@slopus/happy-agent-base";
import { Type, type Static, type TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { delay, detach, withLifetime, type Context } from "@steve.kite/stdlib";
import { ChatMediaModule } from "../chatMedia/index.js";
import { ConfigModule, peerNodeIdSchema } from "../config/index.js";
import { DurableFunctionsModule } from "../durableFunctions/index.js";
import { prepareImageForPrompt } from "../impl/images/prepareImageForPrompt.js";
import {
    MeshModule,
    type MeshComfyuiService,
    type MeshRpcMethod,
    type MeshRpcResult,
    type MeshSnapshot,
} from "../mesh/index.js";
import { MeshTransfersModule } from "../meshTransfers/index.js";
import {
    comfyuiCancelMethod,
    comfyuiDescribeMethod,
    comfyuiJobSchema,
    comfyuiReleaseMethod,
    comfyuiStartMethod,
    comfyuiStatusMethod,
    type ComfyuiDescription,
    type ComfyuiJob,
    type ComfyuiNode,
    type ComfyuiOutput,
    type ComfyuiRemoteRun,
    type ComfyuiRun,
    type ComfyuiStagedFile,
} from "./Comfyui.js";
import {
    ComfyuiClient,
    ComfyuiProtocolError,
    ComfyuiUnreachable,
    type ComfyuiHistoryEntry,
} from "./ComfyuiClient.js";
import {
    describeComfyuiRejection,
    describeComfyuiRun,
    MAX_COMFYUI_ERROR_LENGTH,
    type ComfyuiFailure,
    type ComfyuiFailureCode,
} from "./impl/comfyuiErrors.js";
import {
    checkComfyuiInput,
    comfyuiLocalPath,
    publishComfyuiFile,
    readComfyuiInput,
} from "./impl/comfyuiFiles.js";
import {
    comfyuiImageGraph,
    comfyuiRandomSeed,
    type ComfyuiImageParameters,
    type ComfyuiImageRequest,
    type ComfyuiInputFile,
    type ComfyuiWorkflow,
} from "./impl/comfyuiGraphs.js";
import { ComfyuiProgressFeed, type ComfyuiProgress } from "./impl/comfyuiProgress.js";
import {
    COMFYUI_DESCRIBE_BYTES,
    COMFYUI_DESCRIBE_NAMES,
    COMFYUI_MODEL_KINDS,
    comfyuiDevices,
    comfyuiModelLists,
    comfyuiServiceRecord,
    type ComfyuiModelListing,
} from "./impl/comfyuiService.js";
import {
    comfyuiExtension,
    comfyuiFileNameSchema,
    comfyuiInputValue,
    comfyuiOutputFiles,
    comfyuiOutputName,
    comfyuiSetInput,
    comfyuiUploadName,
    comfyuiWorkflowSchema,
    MAX_COMFYUI_OUTPUTS,
    MAX_COMFYUI_WORKFLOW_BYTES,
} from "./impl/comfyuiWorkflow.js";
import {
    comfyuiMigrations,
    deleteComfyuiJob,
    deleteComfyuiRun,
    queryComfyuiJobs,
    queryComfyuiRuns,
    saveComfyuiJob,
    saveComfyuiRun,
} from "./persistence/comfyuiJobs.js";
import { comfyuiTools } from "./tools/comfyuiTools.js";

const WATCH = "comfyui-watch";
const JOB = "comfyui-job";
const RUN = "comfyui-run";
/** Where ComfyUI and its desktop app listen when the owner changed nothing. */
const DEFAULT_URLS: readonly string[] = ["http://127.0.0.1:8188", "http://127.0.0.1:8000"];
/** How often a ComfyUI that answers is asked again, and how often one is looked for. */
const FOUND_INTERVAL_MS = 30000;
const SEARCH_INTERVAL_MS = 60000;
/** A port where something else answers is left alone for this long. */
const NOT_COMFYUI_PAUSE_MS = 10 * 60000;
const PROBE_TIMEOUT_MS = 3000;
/** A ComfyUI that misses one probe may be busy; one that misses two is gone. */
const PROBES_BEFORE_GONE = 2;
const START_TIMEOUT_MS = 30000;
const CONTROL_TIMEOUT_MS = 15000;
/** How long one `comfyui.status` answer may be waited for on the other node. */
const LONG_POLL_MS = 25000;
const LONG_POLL_TIMEOUT_MS = 40000;
/** How long a ComfyUI that stopped answering mid-run is waited for before the run fails. */
const UNREACHABLE_GRACE_MS = 60000;
/** Step counts reach whoever waits for a run at most this often. */
const PROGRESS_INTERVAL_MS = 1000;
/** Finished jobs and runs kept for looking up; older ones are forgotten with their files. */
const MAX_FINISHED = 100;
/** Staged files nobody fetched are removed after this long. */
const STAGING_TTL_MS = 24 * 3600000;
/** What the tools show a person and a model of a finished job. */
const MAX_PRESENTED_IMAGES = 4;
const MAX_PRESENTED_BYTES = 24 * 1024 * 1024;
const PREVIEW_MAX_DIMENSION = 1024;
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
/** The subfolder of ComfyUI's input and output folders this daemon's files go under. */
const COMFYUI_FOLDER = "happy";
/** The tool an agent is pointed at when a message says to look something up. */
const STATUS_TOOL = "comfyui_status";

const runArgumentsSchema = Type.Object(
    { nodeId: Type.Union([peerNodeIdSchema, Type.Literal("")]), jobId: cuid2Schema },
    { additionalProperties: false },
);
const jobArgumentsSchema = Type.Object({ jobId: cuid2Schema }, { additionalProperties: false });

/** A run that ended without its files, with the sentence its agent is told. */
class RunFailure extends Error {
    readonly code: ComfyuiFailureCode;
    constructor(failure: ComfyuiFailure) {
        super(failure.message);
        this.code = failure.code;
    }
}

/** One record in memory: who waits for it to change, and the write that is under way. */
interface Entry<Record> {
    value: Record;
    /** Changes whenever the record or its progress does. */
    revision: number;
    readonly waiters: Set<() => void>;
    saving: Promise<void>;
}
interface RunEntry extends Entry<ComfyuiRun> {
    /** How far ComfyUI says the run has come; kept in memory only. */
    progress: string | null;
    progressAt: number;
    timer: NodeJS.Timeout | undefined;
}

/** The ComfyUI on this machine while it answers. */
interface LocalComfyui {
    readonly url: string;
    readonly client: ComfyuiClient;
    readonly service: MeshComfyuiService;
    /** The ID this daemon queues prompts under, which ComfyUI addresses its progress to. */
    readonly clientId: string;
    readonly feed: ComfyuiProgressFeed;
}
/** A peer as the registry last described it. */
interface PeerComfyui {
    readonly online: boolean;
    readonly wakeable: boolean;
    readonly service: MeshComfyuiService;
}

/** What a templated image is asked with. */
export interface ComfyuiImageJobRequest extends Omit<ComfyuiImageRequest, "checkpoint"> {
    /** Omitted, the one checkpoint the node has installed. */
    readonly checkpoint?: string;
}

/** What every job is asked with, beside its workflow. */
export interface ComfyuiJobOptions {
    /** Names the job for good: asking again with the same ID starts nothing new. */
    readonly jobId: string;
    readonly agentId: string;
    /** The node whose ComfyUI runs it. Omitted, this node's when it has one, else the peer's. */
    readonly nodeId?: string;
    /** Where the files land on this machine. Omitted, the shared generated-files folder. */
    readonly outputDir?: string;
    /** The base name of the files. Omitted, the job ID. */
    readonly outputName?: string;
}

/**
 * ComfyUI for the agents of a mesh: an agent asks for an image or runs a workflow, and the
 * files appear on its own machine, whichever node has the GPU.
 *
 * A node finds the ComfyUI on its own machine and says so in its mesh record. A job runs on
 * this node's ComfyUI when it has one and otherwise on the peer that announced one. Both ends
 * are this module: next to ComfyUI it brings the input files over, queues the workflow, follows
 * it, and stages what was saved; next to the agent it follows that run, brings the staged files
 * back with the mesh's file transfers, and puts them where the agent asked. Each half is one
 * durable run, so a job outlives the tool call that began it and a restart of either daemon.
 */
export class ComfyuiModule implements AgentModule {
    readonly name = "comfyui";
    readonly migrations = comfyuiMigrations;
    readonly #config: ConfigModule;
    readonly #mesh: MeshModule;
    readonly #transfers: MeshTransfersModule;
    readonly #chatMedia: ChatMediaModule;
    readonly #durable: DurableFunctionsModule;
    readonly #jobs = new Map<string, Entry<ComfyuiJob>>();
    readonly #runs = new Map<string, RunEntry>();
    /** The run each prompt ID in ComfyUI belongs to, for the progress it reports. */
    readonly #prompts = new Map<string, RunEntry>();
    readonly #peers = new Map<string, PeerComfyui>();
    readonly #lifetime = new AbortController();
    /** Addresses that answered as something other than ComfyUI, and until when they rest. */
    readonly #resting = new Map<string, number>();
    readonly #unsubscribe: Array<() => void> = [];
    #local: LocalComfyui | undefined;
    #misses = 0;
    #probing: Promise<void> | undefined;
    #wake: (() => void) | undefined;
    #ctx: Context | undefined;
    #engaged = false;
    #started = false;
    #closed = false;

    constructor(
        config: ConfigModule,
        mesh: MeshModule,
        transfers: MeshTransfersModule,
        chatMedia: ChatMediaModule,
        durable: DurableFunctionsModule,
    ) {
        this.#config = config;
        this.#mesh = mesh;
        this.#transfers = transfers;
        this.#chatMedia = chatMedia;
        this.#durable = durable;
        // Every handler is told the calling node. Any configured peer may run a workflow here;
        // a rule about which nodes may belongs at the top of `#serveStart`.
        mesh.registerRpcHandler(
            comfyuiStartMethod,
            async (ctx, params, caller) => await this.#serveStart(ctx, params, caller.nodeId),
        );
        mesh.registerRpcHandler(
            comfyuiStatusMethod,
            async (ctx, params, caller) => await this.#serveStatus(ctx, params, caller.nodeId),
        );
        mesh.registerRpcHandler(
            comfyuiCancelMethod,
            async (_ctx, params, caller) => await this.#serveCancel(params.jobId, caller.nodeId),
        );
        mesh.registerRpcHandler(
            comfyuiReleaseMethod,
            async (_ctx, params, caller) => await this.#serveRelease(params.jobId, caller.nodeId),
        );
        mesh.registerRpcHandler(
            comfyuiDescribeMethod,
            async (ctx, params) => await this.#serveDescribe(ctx, params.kind),
        );
        durable.register({
            name: WATCH,
            argumentsSchema: Type.Object({}, { additionalProperties: false }),
            resultSchema: Type.Null(),
            executor: async (ctx) => {
                await this.#watch(ctx);
                return null;
            },
        });
        durable.register({
            name: JOB,
            argumentsSchema: jobArgumentsSchema,
            resultSchema: Type.Null(),
            executor: async (ctx, call) => {
                await this.#follow(ctx, call.arguments.jobId);
                return null;
            },
        });
        durable.register({
            name: RUN,
            argumentsSchema: runArgumentsSchema,
            resultSchema: Type.Null(),
            executor: async (ctx, call) => {
                await this.#execute(ctx, runKey(call.arguments.nodeId, call.arguments.jobId));
                return null;
            },
        });
    }

    readonly beforeStart = async (ctx: Context): Promise<AgentModuleHooks> => {
        const root = withAgentDatabase(detach(ctx).named("comfyui"), ctx.db);
        this.#ctx = withLifetime(
            root,
            ctx.lifetime === undefined
                ? this.#lifetime.signal
                : AbortSignal.any([this.#lifetime.signal, ctx.lifetime]),
        );
        for (const job of await ctx.inTx(queryComfyuiJobs)) this.#jobs.set(job.id, entryOf(job));
        for (const run of await ctx.inTx(queryComfyuiRuns))
            this.#runs.set(runKey(run.nodeId, run.jobId), runEntryOf(run));
        this.#unsubscribe.push(this.#mesh.onUpdated((snapshot) => this.#registry(snapshot)));
        return {
            afterStart: async (startCtx) => {
                this.#started = true;
                this.#engage();
                // A job or run that was moving when the daemon stopped takes up again. Asking
                // for a call that is still pending changes nothing.
                for (const entry of this.#jobs.values())
                    if (!jobEnded(entry.value))
                        await this.#scheduleJob(startCtx, entry.value.id).catch(() => undefined);
                for (const entry of this.#runs.values()) {
                    const run = entry.value;
                    if (!runEnded(run))
                        await this.#scheduleRun(startCtx, run).catch(() => undefined);
                    else if ((run.finishedAt ?? 0) < Date.now() - STAGING_TTL_MS)
                        await rm(run.staging, { recursive: true, force: true }).catch(
                            () => undefined,
                        );
                }
            },
            tools: (_toolCtx, scope) => {
                this.#engage();
                return this.available ? comfyuiTools(this, scope.agent.id) : [];
            },
        };
    };

    /**
     * Whether some node of the mesh has a ComfyUI: this one's answers, or a peer's last record
     * announces one. The tools exist only while this holds.
     */
    get available(): boolean {
        if (this.#config.comfyui.enabled === false) return false;
        return this.#local !== undefined || this.#peers.size > 0;
    }

    /** Where an image or workflow would run, in a few words, for an approval to disclose. */
    describeTarget(nodeId: string | undefined): string {
        if (nodeId !== undefined && nodeId !== this.#mesh.nodeId)
            return `the ComfyUI on node ${nodeId}`;
        if (nodeId !== undefined || this.#local !== undefined) return "the ComfyUI on this machine";
        const peers = [...this.#peers.keys()];
        return peers.length === 1
            ? `the ComfyUI on node ${peers[0]!}`
            : "the ComfyUI on another node of the mesh";
    }

    /** Where files land when a job names no folder: beside the other generated images. */
    get defaultOutputDir(): string {
        return this.#config.configuration.paths.generatedPath;
    }

    /**
     * Generate images from a prompt, or with `image` from a prompt and a picture, with the
     * graph the module builds for the checkpoint. The record comes back at once; `wait`
     * resolves when the files are on this machine. Throws with a sentence an agent can act on
     * when no node can take the job.
     */
    async image(
        ctx: Context,
        options: ComfyuiJobOptions,
        request: ComfyuiImageJobRequest,
    ): Promise<ComfyuiJob> {
        const existing = this.#jobs.get(options.jobId);
        if (existing !== undefined) return existing.value;
        const nodeId = await this.#route(ctx, options.nodeId);
        const checkpoint = request.checkpoint ?? this.#onlyCheckpoint(nodeId);
        const image = request.image === undefined ? undefined : comfyuiLocalPath(request.image);
        const built = comfyuiImageGraph(
            {
                ...request,
                checkpoint,
                ...(image === undefined ? {} : { image }),
            },
            request.seed ?? comfyuiRandomSeed(),
            `${COMFYUI_FOLDER}/${options.jobId}`,
        );
        return await this.#admit(ctx, options, nodeId, "image", built.workflow, built.inputFiles, {
            parameters: built.parameters,
        });
    }

    /**
     * Run a workflow in ComfyUI's API format. Each input file is a file of this machine that
     * one input of one node is given; whatever the workflow saves comes back to this machine.
     */
    async workflow(
        ctx: Context,
        options: ComfyuiJobOptions,
        request: {
            readonly workflow: ComfyuiWorkflow;
            readonly inputFiles?: readonly ComfyuiInputFile[];
        },
    ): Promise<ComfyuiJob> {
        const existing = this.#jobs.get(options.jobId);
        if (existing !== undefined) return existing.value;
        if (!Value.Check(comfyuiWorkflowSchema, request.workflow))
            throw new Error(
                'The workflow is not in ComfyUI\'s API format: an object of node ID to { "class_type": ..., "inputs": { ... } }.',
            );
        const inputFiles = (request.inputFiles ?? []).map((file) => ({
            ...file,
            path: comfyuiLocalPath(file.path),
        }));
        for (const file of inputFiles)
            if (request.workflow[file.nodeId] === undefined)
                throw new Error(
                    `An input file names node "${file.nodeId}", which the workflow does not have.`,
                );
        const nodeId = await this.#route(ctx, options.nodeId);
        return await this.#admit(ctx, options, nodeId, "workflow", request.workflow, inputFiles, {
            parameters: null,
        });
    }

    /**
     * A job once it has completed, failed, or been cancelled. After `timeoutMs`, or when the
     * caller's own context ends, it resolves with the job as it stands; the job goes on either
     * way. `undefined` for a job this node does not know.
     */
    async wait(
        ctx: Context,
        jobId: string,
        options: { timeoutMs?: number } = {},
    ): Promise<ComfyuiJob | undefined> {
        const entry = this.#jobs.get(jobId);
        if (entry === undefined) return undefined;
        const deadline =
            options.timeoutMs === undefined ? undefined : Date.now() + options.timeoutMs;
        while (!jobEnded(entry.value) && !this.#closed) {
            const left = deadline === undefined ? undefined : deadline - Date.now();
            if ((left !== undefined && left <= 0) || ctx.lifetime?.aborted === true) break;
            await changed(entry, left, ctx.lifetime);
        }
        return entry.value;
    }

    /** One job by ID, as it stands now. */
    get(jobId: string): ComfyuiJob | undefined {
        return this.#jobs.get(jobId)?.value;
    }

    /**
     * Stop a job that has not ended: ComfyUI drops it from its queue or interrupts it. Throws,
     * and stops nothing, when the node that runs it cannot be reached. A job that has ended is
     * returned as it is.
     */
    async cancel(ctx: Context, jobId: string): Promise<ComfyuiJob | undefined> {
        const entry = this.#jobs.get(jobId);
        if (entry === undefined) return undefined;
        if (jobEnded(entry.value)) return entry.value;
        const { nodeId } = entry.value;
        const answer = await this.#ask(
            ctx,
            nodeId,
            comfyuiCancelMethod,
            { jobId },
            CONTROL_TIMEOUT_MS,
            async () => await this.#serveCancel(jobId, ""),
        );
        if (!answer.ok)
            throw new Error(
                `${nodeId === null ? answer.error.message : await this.#mesh.describeFailure(ctx, nodeId, answer.error)} The job was not cancelled and keeps running there.`,
            );
        // A run that ended on its own a moment earlier is left for the job's own run to deliver.
        const run = answer.result;
        if (!run.known || run.state === "cancelled") {
            await this.#finishJob(entry, "cancelled", "cancelled", "The job was cancelled.");
            await this.#durable.cancel(this.#requireCtx(), jobOperation(jobId)).catch(() => false);
        }
        return entry.value;
    }

    /**
     * Every node that has a ComfyUI, asked right now where it can be: free memory, queue, and
     * model files. `nodeId` asks one node only; `kind` asks for one model folder by ComfyUI's
     * own name instead of the usual ones. This also looks at this machine again at once.
     */
    async nodes(
        ctx: Context,
        options: { readonly nodeId?: string; readonly kind?: string } = {},
    ): Promise<ComfyuiNode[]> {
        await this.#probeNow();
        const self = this.#mesh.nodeId ?? null;
        const nodes: ComfyuiNode[] = [];
        if (
            this.#local !== undefined &&
            (options.nodeId === undefined || options.nodeId === self)
        ) {
            const described = await this.#serveDescribe(ctx, options.kind);
            nodes.push({
                nodeId: self,
                self: true,
                online: true,
                canWake: false,
                live: described.available ? described.comfyui : null,
                record: null,
                note: described.available ? null : described.message,
            });
        }
        const peers = [...this.#peers].filter(
            ([nodeId]) => options.nodeId === undefined || options.nodeId === nodeId,
        );
        nodes.push(
            ...(await Promise.all(
                peers.map(async ([nodeId, peer]): Promise<ComfyuiNode> => {
                    const base = {
                        nodeId,
                        self: false,
                        online: peer.online,
                        canWake: peer.wakeable,
                        record: peer.service,
                    };
                    if (this.#mesh.thisControlsPeer(nodeId) === false)
                        return {
                            ...base,
                            live: null,
                            note: this.#mesh.controlRefusalMessage(nodeId),
                        };
                    const asked = await this.#mesh.request(
                        ctx,
                        nodeId,
                        comfyuiDescribeMethod,
                        options.kind === undefined ? {} : { kind: options.kind },
                        { timeoutMs: CONTROL_TIMEOUT_MS },
                    );
                    if (!asked.ok)
                        return {
                            ...base,
                            live: null,
                            note: `${await this.#mesh.describeFailure(ctx, nodeId, asked.error)} What follows is what it last announced.`,
                        };
                    return asked.result.available
                        ? { ...base, online: true, live: asked.result.comfyui, note: null }
                        : { ...base, live: null, note: asked.result.message };
                }),
            )),
        );
        return nodes;
    }

    /**
     * The first pictures of a finished job, for a tool result: how the chat shows them to the
     * person, and one small enough to hand the model. Both are best effort; a job whose files
     * cannot be shown is still a finished job.
     */
    async present(
        ctx: Context,
        job: ComfyuiJob,
    ): Promise<{
        readonly presentation?: Static<typeof ChatMediaModule.presentationSchema>;
        readonly preview?: { readonly media_type: string; readonly image_base64: string };
    }> {
        if (job.state !== "completed") return {};
        const pictures = job.outputs
            .filter(
                (output) =>
                    IMAGE_EXTENSIONS.has(comfyuiExtension(output.path)) &&
                    output.bytes <= MAX_PRESENTED_BYTES,
            )
            .slice(0, MAX_PRESENTED_IMAGES);
        if (pictures.length === 0) return {};
        try {
            const items = [];
            let preview: { media_type: string; image_base64: string } | undefined;
            for (const picture of pictures) {
                const bytes = await readFile(picture.path);
                items.push(
                    await this.#chatMedia.snapshot(bytes, nodePath.basename(picture.path), {
                        path: picture.path,
                        absolutePath: picture.path,
                    }),
                );
                if (preview !== undefined || items.length > 1) continue;
                const prepared = await prepareImageForPrompt(bytes, {
                    maxDimension: PREVIEW_MAX_DIMENSION,
                    maxPatches: Number.POSITIVE_INFINITY,
                }).catch(() => undefined);
                if (prepared !== undefined)
                    preview = {
                        media_type: prepared.mediaType,
                        image_base64: prepared.bytes.toString("base64"),
                    };
            }
            return {
                presentation: this.#chatMedia.presentation(items, {
                    type: "columns",
                    columns: items.length > 1 ? 2 : 1,
                }),
                ...(preview === undefined ? {} : { preview }),
            };
        } catch (error) {
            ctx.log.warn("A ComfyUI result could not be shown in the chat.", {}, error);
            return {};
        }
    }

    /** Stop looking, following, and serving. Jobs and runs that were moving resume at the next start. */
    async close(): Promise<void> {
        if (this.#closed) return;
        this.#closed = true;
        this.#lifetime.abort();
        for (const unsubscribe of this.#unsubscribe.splice(0)) unsubscribe();
        this.#wake?.();
        this.#local?.feed.close();
        for (const entry of this.#runs.values()) clearTimeout(entry.timer);
        for (const entry of [...this.#jobs.values(), ...this.#runs.values()])
            for (const waiter of entry.waiters) waiter();
        await Promise.allSettled(
            [...this.#jobs.values(), ...this.#runs.values()].map((entry) => entry.saving),
        );
    }

    #requireCtx(): Context {
        if (this.#ctx === undefined) throw new Error("ComfyUI has not started.");
        return this.#ctx;
    }

    /** Whether the daemon is stopping or this run was told to stop. Read afresh on every call. */
    #stopping(ctx: Context): boolean {
        return this.#closed || ctx.lifetime?.aborted === true;
    }

    // --- finding the ComfyUI on this machine --------------------------------------------

    /**
     * Whether this installation looks for a ComfyUI at all: never when the owner turned it off,
     * and otherwise once there is a reason to. An installation with no peer, no address, and no
     * `enabled = true` asks no port anything.
     */
    #wanted(): boolean {
        const { enabled, url } = this.#config.comfyui;
        if (enabled === false) return false;
        return enabled === true || url !== undefined || this.#mesh.active;
    }

    #engage(): void {
        if (this.#engaged || !this.#started || this.#closed || !this.#wanted()) return;
        const ctx = this.#requireCtx();
        this.#engaged = true;
        // The peers that announced a ComfyUI before this daemon started are in the registry.
        if (this.#mesh.active)
            void this.#mesh
                .nodes(ctx)
                .then((snapshot) => this.#registry(snapshot))
                .catch(() => undefined);
        // One worker, whoever asks first. A row a crash left behind is the same operation.
        void this.#durable
            .invoke(ctx, { function: WATCH, arguments: {}, operationId: WATCH, lockKeys: [WATCH] })
            .catch(() => undefined);
    }

    /** What the registry says about the peers: which of them last announced a ComfyUI. */
    #registry(snapshot: MeshSnapshot): void {
        this.#peers.clear();
        for (const node of snapshot.nodes) {
            const service = node.record?.services.comfyui;
            if (node.self || node.nodeId === null || service === undefined) continue;
            this.#peers.set(node.nodeId, { online: node.online, wakeable: node.wakeable, service });
        }
        // A first peer is a reason to look at this machine too.
        this.#engage();
    }

    async #watch(ctx: Context): Promise<void> {
        while (!this.#stopping(ctx)) {
            await this.#probeNow();
            const pause = this.#local === undefined ? SEARCH_INTERVAL_MS : FOUND_INTERVAL_MS;
            await new Promise<void>((resolve) => {
                const done = (): void => {
                    clearTimeout(timer);
                    ctx.lifetime?.removeEventListener("abort", done);
                    if (this.#wake === done) this.#wake = undefined;
                    resolve();
                };
                const timer = setTimeout(done, pause);
                timer.unref();
                this.#wake = done;
                ctx.lifetime?.addEventListener("abort", done, { once: true });
            });
        }
    }

    /** Look at this machine once, sharing a look that is already under way. */
    async #probeNow(): Promise<void> {
        if (this.#closed || !this.#wanted()) return;
        this.#probing ??= this.#probe().finally(() => {
            this.#probing = undefined;
        });
        await this.#probing;
    }

    /**
     * Ask the address the owner configured, or else the default loopback ports, whether a
     * ComfyUI answers there, and bring this node's mesh record in line with the answer. The
     * address that answered last is asked first, and alone while it keeps answering.
     */
    async #probe(): Promise<void> {
        const signal = this.#lifetime.signal;
        const configured = this.#config.comfyui.url?.replace(/\/+$/u, "");
        const known = this.#local?.url;
        const candidates = (configured === undefined ? DEFAULT_URLS : [configured]).filter(
            (url) => url === known || (this.#resting.get(url) ?? 0) <= Date.now(),
        );
        const ordered = known !== undefined && candidates.includes(known) ? [known] : candidates;
        for (const url of ordered) {
            const client = url === known ? this.#local!.client : new ComfyuiClient(url);
            try {
                const stats = await client.systemStats(signal, PROBE_TIMEOUT_MS);
                const folders = new Set(await client.modelFolders(signal).catch(() => []));
                const listings: ComfyuiModelListing[] = [];
                for (const kind of COMFYUI_MODEL_KINDS)
                    if (folders.has(kind))
                        listings.push({
                            kind,
                            names: await client.models(kind, signal).catch(() => []),
                        });
                this.#found(url, client, comfyuiServiceRecord(stats, listings));
                return;
            } catch (error) {
                // Something else listens there. Asking it every minute would only fill its log.
                if (
                    error instanceof ComfyuiProtocolError &&
                    configured === undefined &&
                    url !== known
                )
                    this.#resting.set(url, Date.now() + NOT_COMFYUI_PAUSE_MS);
                // A refused connection is certain; a slow answer may be a busy ComfyUI.
                if (url === known && error instanceof ComfyuiUnreachable && error.refused)
                    this.#misses = PROBES_BEFORE_GONE;
            }
        }
        if (this.#local === undefined) return;
        if (++this.#misses < PROBES_BEFORE_GONE) return;
        this.#local.feed.close();
        this.#local = undefined;
        this.#misses = 0;
        this.#mesh.setService("comfyui", undefined);
    }

    #found(url: string, client: ComfyuiClient, service: MeshComfyuiService): void {
        this.#misses = 0;
        const previous = this.#local;
        if (previous !== undefined && previous.url === url) {
            if (isDeepStrictEqual(previous.service, service)) return;
            this.#local = { ...previous, service };
        } else {
            previous?.feed.close();
            const clientId = randomUUID().replaceAll("-", "");
            this.#local = {
                url,
                client,
                service,
                clientId,
                feed: new ComfyuiProgressFeed(client.socketUrl(clientId), (promptId, progress) =>
                    this.#progressed(promptId, progress),
                ),
            };
        }
        this.#mesh.setService("comfyui", service);
    }

    /** The ComfyUI on this machine, looked for once more when none is known. */
    async #requireLocal(): Promise<LocalComfyui> {
        if (this.#local === undefined) await this.#probeNow();
        if (this.#local === undefined)
            throw new RunFailure({
                code: "unreachable",
                message: `ComfyUI is not running on ${this.#here()} right now. It has to be started on that machine.`,
            });
        return this.#local;
    }

    #here(): string {
        const nodeId = this.#mesh.nodeId;
        return nodeId === undefined ? "this machine" : `node ${nodeId}`;
    }

    // --- next to the agent: jobs ----------------------------------------------------------

    /**
     * The node whose ComfyUI takes a job: the one that was named, this node when it has one,
     * or else the peer that announced one. `null` is this node. Throws the sentence an agent
     * is told when there is no such node, when it is offline, or when the choice is the agent's.
     */
    async #route(ctx: Context, asked: string | undefined): Promise<string | null> {
        if (this.#config.comfyui.enabled === false)
            throw new Error("ComfyUI is turned off in this installation's settings.");
        if (this.#local === undefined) await this.#probeNow();
        const offering = [...this.#peers.keys()].sort();
        const listing =
            offering.length === 0 && this.#local === undefined
                ? "No node of the mesh has a ComfyUI running right now."
                : `ComfyUI is on ${[
                      ...(this.#local === undefined ? [] : ["this node"]),
                      ...offering.map((nodeId) => `node ${nodeId}`),
                  ].join(" and ")}.`;
        if (asked !== undefined && asked !== this.#mesh.nodeId) {
            if (this.#mesh.thisControlsPeer(asked) === false)
                throw new Error(this.#mesh.controlRefusalMessage(asked));
            if (!this.#peers.has(asked))
                throw new Error(
                    `Node ${asked} has not announced a ComfyUI. ${listing} ${STATUS_TOOL} shows each of them.`,
                );
            return await this.#reachable(ctx, asked);
        }
        if (this.#local !== undefined) return null;
        if (asked !== undefined)
            throw new Error(`ComfyUI is not running on this node right now. ${listing}`);
        if (offering.length === 0)
            throw new Error(
                `${listing} It has to be started on the machine that has it; ${STATUS_TOOL} shows when it answers again.`,
            );
        const online = offering.filter((nodeId) => this.#peers.get(nodeId)?.online === true);
        // Which of several machines does the work is the agent's decision, not this module's.
        if (online.length > 1)
            throw new Error(
                `${listing} Say which one with node_id; ${STATUS_TOOL} shows what each has.`,
            );
        return await this.#reachable(ctx, online[0] ?? offering[0]!);
    }

    /** `nodeId` when its session is ready and allows control; otherwise why not. */
    async #reachable(ctx: Context, nodeId: string): Promise<string> {
        if (this.#mesh.thisControlsPeer(nodeId) === false)
            throw new Error(this.#mesh.controlRefusalMessage(nodeId));
        const node = await this.#mesh.node(ctx, nodeId);
        if (node?.online === true) return nodeId;
        throw new Error(
            `ComfyUI is on node ${nodeId}. ${await this.#mesh.describeFailure(ctx, nodeId, {
                code: "peer_offline",
                message: `Node ${nodeId} is not connected.`,
            })}`,
        );
    }

    /** The checkpoint a node has when it has exactly one; otherwise the choice is the agent's. */
    #onlyCheckpoint(nodeId: string | null): string {
        const service = nodeId === null ? this.#local?.service : this.#peers.get(nodeId)?.service;
        const where = nodeId === null ? "this node" : `node ${nodeId}`;
        const checkpoints = service?.models.find((models) => models.kind === "checkpoints");
        if (checkpoints === undefined || checkpoints.total === 0)
            throw new Error(
                `The ComfyUI on ${where} has no checkpoint installed, so it cannot generate an image from a prompt. A checkpoint file has to be put into its models/checkpoints folder. A model stored another way, such as a diffusion model with separate text encoders, is run with comfyui_workflow.`,
            );
        if (checkpoints.total === 1 && checkpoints.names.length === 1) return checkpoints.names[0]!;
        throw new Error(
            `The ComfyUI on ${where} has ${String(checkpoints.total)} checkpoints. Name one with checkpoint: ${checkpoints.names.join(", ")}${checkpoints.truncated ? `, and more that ${STATUS_TOOL} lists` : ""}.`,
        );
    }

    /** Record a new job and its durable run in one transaction. */
    async #admit(
        ctx: Context,
        options: ComfyuiJobOptions,
        nodeId: string | null,
        kind: ComfyuiJob["kind"],
        workflow: ComfyuiWorkflow,
        inputFiles: readonly ComfyuiInputFile[],
        extra: { readonly parameters: ComfyuiImageParameters | null },
    ): Promise<ComfyuiJob> {
        if (this.#closed) throw new Error("The daemon is shutting down.");
        if (Buffer.byteLength(JSON.stringify(workflow), "utf8") > MAX_COMFYUI_WORKFLOW_BYTES)
            throw new Error(
                `The workflow is larger than the ${String(MAX_COMFYUI_WORKFLOW_BYTES / 1024)} KB one job may carry.`,
            );
        const outputName = options.outputName ?? options.jobId;
        if (!Value.Check(comfyuiFileNameSchema, outputName))
            throw new Error(
                `"${outputName}" cannot be a file name. Give a name without a folder and without any of \\ / : * ? " < > |.`,
            );
        // A file that is not there is said now, not after the job has travelled to another node.
        for (const file of inputFiles) await checkComfyuiInput(file.path);
        const job: ComfyuiJob = {
            id: options.jobId,
            agentId: options.agentId,
            nodeId,
            kind,
            workflow,
            inputFiles: [...inputFiles],
            outputDir:
                options.outputDir === undefined
                    ? this.defaultOutputDir
                    : comfyuiLocalPath(options.outputDir),
            outputName,
            parameters: extra.parameters,
            state: "starting",
            progress: null,
            transferId: null,
            outputs: [],
            outputsNotDelivered: 0,
            errorCode: null,
            error: null,
            createdAt: Date.now(),
            finishedAt: null,
        };
        if (!Value.Check(comfyuiJobSchema, job)) throw new Error("The ComfyUI job is invalid.");
        const entry = entryOf(job);
        this.#jobs.set(job.id, entry);
        try {
            await ctx.inTx(async (txCtx) => {
                await saveComfyuiJob(txCtx, job);
                await this.#scheduleJob(txCtx, job.id);
            });
        } catch (error) {
            this.#jobs.delete(job.id);
            throw error;
        }
        return job;
    }

    async #scheduleJob(ctx: Context, jobId: string): Promise<void> {
        await this.#durable.invoke(ctx, {
            function: JOB,
            arguments: { jobId },
            operationId: jobOperation(jobId),
        });
    }

    /** Change a job's record, store it, and wake whoever waits for it. */
    #updateJob(entry: Entry<ComfyuiJob>, patch: Partial<ComfyuiJob>): void {
        // A job that has ended keeps its last record, whatever is still unwinding.
        if (jobEnded(entry.value)) return;
        const next = { ...entry.value, ...patch };
        if (isDeepStrictEqual(next, entry.value)) return;
        entry.value = next;
        this.#store(entry, async (ctx) => {
            if (this.#jobs.get(next.id) === entry) await saveComfyuiJob(ctx, next);
        });
    }

    async #finishJob(
        entry: Entry<ComfyuiJob>,
        state: "completed" | "failed" | "cancelled",
        errorCode: string | null,
        error: string | null,
        outputs: readonly ComfyuiOutput[] = [],
        outputsNotDelivered = 0,
    ): Promise<void> {
        if (jobEnded(entry.value)) return;
        this.#updateJob(entry, {
            state,
            progress: null,
            errorCode,
            error: error === null ? null : error.slice(0, MAX_COMFYUI_ERROR_LENGTH),
            outputs: [...outputs],
            outputsNotDelivered,
            finishedAt: Date.now(),
        });
        await entry.saving;
        const ended = [...this.#jobs.values()]
            .filter((candidate) => jobEnded(candidate.value))
            .sort((left, right) => (right.value.finishedAt ?? 0) - (left.value.finishedAt ?? 0));
        for (const old of ended.slice(MAX_FINISHED)) {
            this.#jobs.delete(old.value.id);
            await this.#ctx
                ?.inTx(async (txCtx) => await deleteComfyuiJob(txCtx, old.value.id))
                .catch(() => undefined);
        }
    }

    /** Ask the node that runs a job: a procedure to a peer, or the same handler on this node. */
    async #ask<Params extends TSchema, Result extends TSchema>(
        ctx: Context,
        nodeId: string | null,
        method: MeshRpcMethod<Params, Result>,
        params: Static<Params>,
        timeoutMs: number,
        here: () => Promise<Static<Result>>,
    ): Promise<MeshRpcResult<Static<Result>>> {
        if (nodeId !== null)
            return await this.#mesh.request(ctx, nodeId, method, params, { timeoutMs });
        try {
            return { ok: true, result: await here() };
        } catch (error) {
            return {
                ok: false,
                error: {
                    code: "handler_error",
                    message: error instanceof Error ? error.message : "The request failed.",
                },
            };
        }
    }

    /**
     * The durable run of one job, on the node of the agent that asked. It hands the workflow to
     * the node that has ComfyUI, follows the run there, and brings its files here. It returns
     * only when the job has ended or the daemon is stopping.
     */
    async #follow(ctx: Context, jobId: string): Promise<void> {
        const entry = this.#jobs.get(jobId);
        if (entry === undefined || jobEnded(entry.value)) return;
        const { nodeId } = entry.value;
        const where = nodeId === null ? "this node" : `node ${nodeId}`;
        /** Why a request that did not go through ends the job, or `undefined` to try again. */
        const fatal = async (answer: MeshRpcResult<unknown>): Promise<string | undefined> => {
            if (answer.ok) return undefined;
            const { code, message } = answer.error;
            if (nodeId === null) return message;
            if ((await this.#mesh.node(ctx, nodeId)) === undefined || code === "unsupported")
                return await this.#mesh.describeFailure(ctx, nodeId, answer.error);
            if (code === "unknown_method")
                return `Node ${nodeId} is online, but its daemon does not offer ComfyUI yet. It has to be updated.`;
            if (code === "frame_too_large")
                return "The workflow does not fit one request to another node. Make it smaller.";
            // A node that was never reached says so at once; one that took the job is waited for.
            if (code === "peer_offline" && entry.value.state === "starting")
                return `ComfyUI is on node ${nodeId}. ${await this.#mesh.describeFailure(ctx, nodeId, answer.error)}`;
            if (code === "peer_offline" || code === "timeout" || code === "busy") return undefined;
            if (code === "cancelled") return undefined;
            return `Node ${nodeId} could not take the request: ${message}`;
        };
        let begun = false;
        let seen: number | undefined;
        let pause = 500;
        let run: Extract<ComfyuiRemoteRun, { known: true }>;
        let preparedInputFiles: ComfyuiJob["inputFiles"] | undefined;
        for (;;) {
            if (this.#stopping(ctx) || jobEnded(entry.value)) return;
            if (!begun) {
                const { workflow } = entry.value;
                let inputFiles = preparedInputFiles ?? entry.value.inputFiles;
                // Under one-way control (`A -> B`), B does not control A and cannot fetch input
                // files from A on its own. Push each input file to B's inbox with `transfer.offer`
                // first so B reads only the file A offered while that transfer is live.
                if (
                    preparedInputFiles === undefined &&
                    nodeId !== null &&
                    inputFiles.length > 0 &&
                    !this.#mesh.peerControlsThis(nodeId)
                ) {
                    const pushed: Array<ComfyuiJob["inputFiles"][number]> = [];
                    for (const input of inputFiles) {
                        const transfer = await this.#transfers
                            .send(ctx, {
                                nodeId,
                                path: input.path,
                                ifExists: "overwrite",
                            })
                            .then(async (started) => await this.#transfers.wait(ctx, started.id))
                            .catch((error: unknown) =>
                                error instanceof Error
                                    ? error
                                    : new Error("The input transfer failed."),
                            );
                        if (this.#stopping(ctx)) return;
                        if (
                            transfer === undefined ||
                            transfer instanceof Error ||
                            transfer.state !== "completed" ||
                            transfer.destination === null
                        ) {
                            await this.#finishJob(
                                entry,
                                "failed",
                                "input",
                                `The input file ${input.path} could not be sent to node ${nodeId}: ${
                                    (transfer instanceof Error
                                        ? transfer.message
                                        : transfer?.error) ?? "the transfer did not complete"
                                }`,
                            );
                            return;
                        }
                        pushed.push({ ...input, path: transfer.destination });
                    }
                    preparedInputFiles = pushed;
                    inputFiles = pushed;
                }
                const started = await this.#ask(
                    ctx,
                    nodeId,
                    comfyuiStartMethod,
                    { jobId, workflow, inputFiles },
                    START_TIMEOUT_MS,
                    async () => await this.#serveStart(ctx, { jobId, workflow, inputFiles }, ""),
                );
                if (this.#stopping(ctx)) return;
                if (started.ok && !started.result.accepted) {
                    await this.#finishJob(
                        entry,
                        "failed",
                        started.result.code,
                        started.result.message,
                    );
                    return;
                }
                const reason = await fatal(started);
                if (reason !== undefined) {
                    await this.#finishJob(entry, "failed", "unreachable", reason);
                    return;
                }
                if (!started.ok) {
                    await this.#pause(ctx, pause);
                    pause = Math.min(pause * 2, 30000);
                    continue;
                }
                begun = true;
            }
            const params = {
                jobId,
                ...(seen === undefined ? {} : { seenRevision: seen }),
                waitMs: LONG_POLL_MS,
            };
            const answer = await this.#ask(
                ctx,
                nodeId,
                comfyuiStatusMethod,
                params,
                LONG_POLL_TIMEOUT_MS,
                async () => await this.#serveStatus(ctx, params, ""),
            );
            if (this.#stopping(ctx) || jobEnded(entry.value)) return;
            if (!answer.ok) {
                const reason = await fatal(answer);
                if (reason !== undefined) {
                    await this.#finishJob(entry, "failed", "unreachable", reason);
                    return;
                }
                this.#updateJob(entry, {
                    progress: `Node ${nodeId ?? ""} is not answering. The job goes on there and is picked up again when it does.`,
                });
                await this.#pause(ctx, pause);
                pause = Math.min(pause * 2, 30000);
                continue;
            }
            pause = 500;
            const status = answer.result;
            if (!status.known) {
                await this.#finishJob(
                    entry,
                    "failed",
                    "lost",
                    `The daemon on ${where} has no record of this job any more, so it did not finish there.`,
                );
                return;
            }
            seen = status.revision;
            if (status.state === "failed" || status.state === "cancelled") {
                await this.#finishJob(
                    entry,
                    status.state,
                    status.errorCode ?? status.state,
                    status.error ?? "No reason was recorded.",
                );
                return;
            }
            if (status.state === "completed") {
                run = status;
                break;
            }
            this.#updateJob(entry, {
                state: status.state === "collecting" ? "running" : status.state,
                progress: status.progress,
            });
        }
        await this.#deliver(ctx, entry, run);
    }

    /**
     * Bring the files of a finished run to this machine and put them where the job asked. From
     * another node they travel as one transfer of the run's staging folder into this node's
     * inbox; either way each file then gets its name in the output folder, beside whatever is
     * already there.
     */
    async #deliver(
        ctx: Context,
        entry: Entry<ComfyuiJob>,
        run: Extract<ComfyuiRemoteRun, { known: true }>,
    ): Promise<void> {
        const job = entry.value;
        const { nodeId } = job;
        let folder = run.staging;
        if (nodeId !== null) {
            this.#updateJob(entry, {
                state: "fetching",
                progress: `Bringing ${String(run.files.length)} file(s) from node ${nodeId}.`,
            });
            let transferId = entry.value.transferId;
            let refused: string | undefined;
            if (transferId === null || this.#transfers.get(transferId) === undefined) {
                transferId = createId();
                // Stored before it starts, so a restart waits for this transfer, not a second one.
                this.#updateJob(entry, { transferId });
                await entry.saving;
                await this.#transfers
                    .fetch(ctx, {
                        id: transferId,
                        nodeId,
                        path: run.staging,
                        destination: nodePath.join(this.#config.meshInboxPath(nodeId), "ComfyUI"),
                        // The folder is this job's own; a file already there is this transfer's.
                        ifExists: "overwrite",
                    })
                    // A transfer that could not begin is found missing just below.
                    .catch((error: unknown) => {
                        refused = error instanceof Error ? error.message : "It could not begin.";
                    });
            }
            let transfer = this.#transfers.get(transferId);
            while (
                transfer !== undefined &&
                transfer.state !== "completed" &&
                transfer.state !== "failed" &&
                transfer.state !== "cancelled"
            ) {
                if (this.#stopping(ctx) || jobEnded(entry.value)) return;
                transfer = await this.#transfers.wait(ctx, transferId, { timeoutMs: 5000 });
            }
            if (this.#stopping(ctx) || jobEnded(entry.value)) return;
            if (transfer?.state !== "completed" || transfer.destination === null) {
                await this.#finishJob(
                    entry,
                    "failed",
                    "transfer",
                    `ComfyUI on node ${nodeId} finished the job, but its files could not be brought here: ${transfer?.error ?? refused ?? "The transfer is no longer known."} They are still in that ComfyUI's own output folder, under ${COMFYUI_FOLDER}/.`,
                );
                return;
            }
            folder = transfer.destination;
        }
        try {
            const outputs: ComfyuiOutput[] = [];
            for (const [index, file] of run.files.entries())
                outputs.push({
                    path: await publishComfyuiFile(
                        nodePath.join(folder, file.file),
                        file,
                        job.outputDir,
                        comfyuiOutputName(
                            job.outputName,
                            index,
                            run.files.length,
                            comfyuiExtension(file.file),
                        ),
                    ),
                    bytes: file.size,
                    sha256: file.sha256,
                    nodeId: file.nodeId,
                });
            await this.#finishJob(entry, "completed", null, null, outputs, run.filesNotStaged);
        } catch (error) {
            await this.#finishJob(
                entry,
                "failed",
                "output",
                `ComfyUI finished the job, but its files could not be written into ${job.outputDir}: ${error instanceof Error ? error.message : "unknown error"}`,
            );
            return;
        }
        // Both copies have done their work: the one that travelled here, and the one staged there.
        if (nodeId !== null)
            await rm(folder, { recursive: true, force: true }).catch(() => undefined);
        await this.#ask(
            ctx,
            nodeId,
            comfyuiReleaseMethod,
            { jobId: job.id },
            CONTROL_TIMEOUT_MS,
            async () => await this.#serveRelease(job.id, ""),
        );
    }

    /** Wait `ms`, or less when the registry changes or the context ends. */
    async #pause(ctx: Context, ms: number): Promise<void> {
        await new Promise<void>((resolve) => {
            const done = (): void => {
                clearTimeout(timer);
                unsubscribe();
                ctx.lifetime?.removeEventListener("abort", done);
                resolve();
            };
            const timer = setTimeout(done, ms);
            timer.unref();
            const unsubscribe = this.#mesh.onUpdated(done);
            ctx.lifetime?.addEventListener("abort", done, { once: true });
        });
    }

    // --- next to ComfyUI: runs ------------------------------------------------------------

    /** A node, or this node's own agent, asks this node's ComfyUI to run a workflow, once. */
    async #serveStart(
        ctx: Context,
        params: Static<typeof comfyuiStartMethod.params>,
        nodeId: string,
    ): Promise<Static<typeof comfyuiStartMethod.result>> {
        const refuse = (message: string) => ({
            accepted: false as const,
            code: "unavailable",
            message,
        });
        if (this.#closed) return refuse(`The daemon on ${this.#here()} is stopping.`);
        if (this.#config.comfyui.enabled === false)
            return refuse(`ComfyUI is turned off in the settings of ${this.#here()}.`);
        const key = runKey(nodeId, params.jobId);
        if (this.#runs.has(key)) return { accepted: true };
        try {
            await this.#requireLocal();
        } catch (error) {
            return refuse(error instanceof Error ? error.message : "ComfyUI is not running.");
        }
        const run: ComfyuiRun = {
            nodeId,
            jobId: params.jobId,
            workflow: params.workflow,
            inputFiles: params.inputFiles,
            promptId: null,
            state: "preparing",
            // A peer fetches the files from here, so they are staged where this node shares:
            // its inbox for that peer. A job of this node's own never leaves the machine.
            staging:
                nodeId === ""
                    ? nodePath.join(this.defaultOutputDir, ".comfyui", params.jobId)
                    : nodePath.join(this.#config.meshInboxPath(nodeId), "ComfyUI", params.jobId),
            files: [],
            filesNotStaged: 0,
            errorCode: null,
            error: null,
            createdAt: Date.now(),
            finishedAt: null,
        };
        const entry = runEntryOf(run);
        this.#runs.set(key, entry);
        try {
            await ctx.inTx(async (txCtx) => {
                await saveComfyuiRun(txCtx, run);
                await this.#scheduleRun(txCtx, run);
            });
        } catch (error) {
            this.#runs.delete(key);
            throw error;
        }
        return { accepted: true };
    }

    async #scheduleRun(ctx: Context, run: ComfyuiRun): Promise<void> {
        await this.#durable.invoke(ctx, {
            function: RUN,
            arguments: { nodeId: run.nodeId, jobId: run.jobId },
            operationId: runOperation(run.nodeId, run.jobId),
        });
    }

    async #serveStatus(
        ctx: Context,
        params: Static<typeof comfyuiStatusMethod.params>,
        nodeId: string,
    ): Promise<ComfyuiRemoteRun> {
        const entry = this.#runs.get(runKey(nodeId, params.jobId));
        if (entry === undefined) return { known: false };
        if (
            (params.waitMs ?? 0) > 0 &&
            params.seenRevision === entry.revision &&
            !runEnded(entry.value) &&
            !this.#closed
        )
            await changed(entry, params.waitMs, ctx.lifetime);
        return remoteRun(entry);
    }

    /** Stop a run: its record ends first, then its durable run, then the prompt in ComfyUI. */
    async #serveCancel(jobId: string, nodeId: string): Promise<ComfyuiRemoteRun> {
        const entry = this.#runs.get(runKey(nodeId, jobId));
        if (entry === undefined) return { known: false };
        if (runEnded(entry.value)) return remoteRun(entry);
        const { staging } = entry.value;
        await this.#finishRun(entry, "cancelled", {
            code: "failed",
            message: "The job was cancelled.",
        });
        await this.#durable
            .cancel(this.#requireCtx(), runOperation(nodeId, jobId))
            .catch(() => false);
        // Read again: the run may have chosen its prompt ID while it was being stopped. A
        // prompt ComfyUI took a moment ago is in its queue by the time this request arrives.
        const promptId = entry.value.promptId;
        if (promptId !== null && this.#local !== undefined)
            await this.#local.client.cancel(promptId, this.#lifetime.signal).catch(() => undefined);
        await rm(staging, { recursive: true, force: true }).catch(() => undefined);
        return remoteRun(entry);
    }

    async #serveRelease(jobId: string, nodeId: string): Promise<{ released: boolean }> {
        const entry = this.#runs.get(runKey(nodeId, jobId));
        if (entry === undefined || !runEnded(entry.value)) return { released: false };
        await rm(entry.value.staging, { recursive: true, force: true }).catch(() => undefined);
        return { released: true };
    }

    /** What this node's ComfyUI has right now: memory, queue, and model files. */
    async #serveDescribe(
        ctx: Context,
        kind: string | undefined,
    ): Promise<Static<typeof comfyuiDescribeMethod.result>> {
        const gone = {
            available: false as const,
            message: `ComfyUI is not running on ${this.#here()} right now. It has to be started on that machine.`,
        };
        if (this.#config.comfyui.enabled === false) return gone;
        if (this.#local === undefined) await this.#probeNow();
        const local = this.#local;
        if (local === undefined) return gone;
        const signal = ctx.lifetime;
        try {
            const [stats, queue] = await Promise.all([
                local.client.systemStats(signal),
                local.client.queue(signal),
            ]);
            const folders = new Set(await local.client.modelFolders(signal));
            const listings: ComfyuiModelListing[] = [];
            for (const folder of kind === undefined ? COMFYUI_MODEL_KINDS : [kind])
                if (folders.has(folder))
                    listings.push({
                        kind: folder,
                        names: await local.client.models(folder, signal),
                    });
            const comfyui: ComfyuiDescription = {
                version: stats.system.comfyui_version.slice(0, 64),
                devices: comfyuiDevices(stats).map((device, index) => {
                    const free = stats.devices[index]?.vram_free;
                    return {
                        ...device,
                        vramFreeBytes:
                            typeof free === "number" && Number.isFinite(free)
                                ? Math.max(0, Math.round(free))
                                : null,
                    };
                }),
                queue: { running: queue.running.length, pending: queue.pending.length },
                models: comfyuiModelLists(listings, COMFYUI_DESCRIBE_NAMES, COMFYUI_DESCRIBE_BYTES),
            };
            return { available: true, comfyui };
        } catch (error) {
            if (!(error instanceof ComfyuiUnreachable) && !(error instanceof ComfyuiProtocolError))
                throw error;
            // It answered a moment ago and does not now: look again, so the record follows.
            void this.#probeNow();
            return {
                available: false,
                message: `${error.message} It may be busy or have stopped.`,
            };
        }
    }

    /** Change a run's record, store it, and wake whoever waits for it. */
    #updateRun(entry: RunEntry, patch: Partial<ComfyuiRun>): void {
        if (runEnded(entry.value)) return;
        const next = { ...entry.value, ...patch };
        if (isDeepStrictEqual(next, entry.value)) return;
        entry.value = next;
        this.#store(entry, async (ctx) => {
            if (this.#runs.get(runKey(next.nodeId, next.jobId)) === entry)
                await saveComfyuiRun(ctx, next);
        });
    }

    async #finishRun(
        entry: RunEntry,
        state: "completed" | "failed" | "cancelled",
        failure: ComfyuiFailure | null,
        files: readonly ComfyuiStagedFile[] = [],
        filesNotStaged = 0,
    ): Promise<void> {
        if (runEnded(entry.value)) return;
        const { promptId } = entry.value;
        if (promptId !== null) this.#prompts.delete(promptId);
        clearTimeout(entry.timer);
        entry.progress = null;
        this.#updateRun(entry, {
            state,
            files: [...files],
            filesNotStaged,
            errorCode: failure === null ? null : state === "cancelled" ? "cancelled" : failure.code,
            error: failure === null ? null : failure.message.slice(0, MAX_COMFYUI_ERROR_LENGTH),
            finishedAt: Date.now(),
        });
        await entry.saving;
        const ended = [...this.#runs.values()]
            .filter((candidate) => runEnded(candidate.value))
            .sort((left, right) => (right.value.finishedAt ?? 0) - (left.value.finishedAt ?? 0));
        for (const old of ended.slice(MAX_FINISHED)) {
            const { nodeId, jobId, staging } = old.value;
            this.#runs.delete(runKey(nodeId, jobId));
            await rm(staging, { recursive: true, force: true }).catch(() => undefined);
            await this.#ctx
                ?.inTx(async (txCtx) => await deleteComfyuiRun(txCtx, nodeId, jobId))
                .catch(() => undefined);
        }
    }

    /** ComfyUI reported how far a prompt has come. Waiters hear of it at most once a second. */
    #progressed(promptId: string, progress: ComfyuiProgress): void {
        const entry = this.#prompts.get(promptId);
        if (entry === undefined || runEnded(entry.value)) return;
        const classType = entry.value.workflow[progress.nodeId]?.class_type;
        const node =
            progress.nodeId === ""
                ? "a node"
                : `node ${progress.nodeId}${classType === undefined ? "" : ` (${classType})`}`;
        entry.progress =
            progress.value === null || progress.max === null
                ? `Running ${node}.`
                : `Running ${node}: step ${String(progress.value)} of ${String(progress.max)}.`;
        if (entry.timer !== undefined) return;
        const wait = Math.max(0, entry.progressAt + PROGRESS_INTERVAL_MS - Date.now());
        entry.timer = setTimeout(() => {
            entry.timer = undefined;
            entry.progressAt = Date.now();
            touch(entry);
        }, wait);
        entry.timer.unref();
    }

    /**
     * The durable run of one workflow, on the node that has ComfyUI. It returns only when the
     * run has ended or the daemon is stopping; a run the daemon left unfinished takes up again
     * from what its record says was already done.
     */
    async #execute(ctx: Context, key: string): Promise<void> {
        const entry = this.#runs.get(key);
        if (entry === undefined || runEnded(entry.value)) return;
        const signal = ctx.lifetime;
        try {
            const local = await this.#requireLocal();
            if (entry.value.promptId === null) await this.#prepare(ctx, entry, local);
            const run = entry.value;
            const promptId = run.promptId;
            if (promptId === null) throw new Error("The run was not prepared.");
            this.#prompts.set(promptId, entry);
            local.feed.open();
            let ended = await local.client.history(promptId, signal);
            if (ended === undefined) {
                const queue = await local.client.queue(signal);
                const held = queue.running.includes(promptId) || queue.pending.includes(promptId);
                if (!held) {
                    // `queued` is recorded only after ComfyUI took the prompt. A prompt that
                    // was taken and is known nowhere now was lost, and is never queued twice.
                    if (run.state !== "preparing") throw new RunFailure(LOST);
                    const submitted = await local.client.submit(
                        run.workflow,
                        { promptId, clientId: local.clientId },
                        signal,
                    );
                    if (!submitted.ok)
                        throw new RunFailure(
                            describeComfyuiRejection(
                                submitted.rejection,
                                run.workflow,
                                STATUS_TOOL,
                            ),
                        );
                }
                if (entry.value.state === "preparing") {
                    this.#updateRun(entry, { state: "queued" });
                    await entry.saving;
                }
                ended = await this.#watchPrompt(ctx, entry, local.client, promptId);
            }
            const failure = describeComfyuiRun(ended, run.workflow, STATUS_TOOL);
            if (failure !== undefined) throw new RunFailure(failure);
            this.#updateRun(entry, { state: "collecting" });
            const saved = comfyuiOutputFiles(ended);
            if (saved.length === 0)
                throw new RunFailure({
                    code: "no_output",
                    message:
                        "The workflow ran to the end and saved no file. Only files written by a saving node such as SaveImage come back; a preview node's pictures do not. End the graph with a node that saves.",
                });
            const { staging } = entry.value;
            await rm(staging, { recursive: true, force: true });
            await mkdir(staging, { recursive: true });
            const files: ComfyuiStagedFile[] = [];
            for (const [index, file] of saved.slice(0, MAX_COMFYUI_OUTPUTS).entries()) {
                const name = `${String(index + 1)}${comfyuiExtension(file.filename)}`;
                const written = await local.client.download(
                    file,
                    nodePath.join(staging, name),
                    signal,
                );
                files.push({
                    file: name,
                    nodeId: file.nodeId,
                    source: [file.subfolder, file.filename]
                        .filter((part) => part !== "")
                        .join("/")
                        .slice(0, 1024),
                    ...written,
                });
            }
            await this.#finishRun(
                entry,
                "completed",
                null,
                files,
                Math.max(0, saved.length - files.length),
            );
        } catch (error) {
            // Cancelled meanwhile: its record has ended. Stopping: the next start takes it up.
            if (runEnded(entry.value) || this.#stopping(ctx)) return;
            const failure: ComfyuiFailure =
                error instanceof RunFailure
                    ? { code: error.code, message: error.message }
                    : error instanceof ComfyuiUnreachable
                      ? {
                            code: "unreachable",
                            message: `ComfyUI on ${this.#here()} stopped answering while the job ran, so its outcome is unknown. It may have crashed or been closed; ${STATUS_TOOL} shows whether it is back.`,
                        }
                      : {
                            code: "failed",
                            message: error instanceof Error ? error.message : "The run failed.",
                        };
            await this.#finishRun(entry, "failed", failure);
            await rm(entry.value.staging, { recursive: true, force: true }).catch(() => undefined);
        }
    }

    /**
     * Bring each input file next to ComfyUI and upload it, write the names ComfyUI gave them
     * into the workflow, and choose the prompt ID. All of it is stored before ComfyUI is asked
     * to run anything, so a restart continues with the same prompt instead of a second one.
     */
    async #prepare(ctx: Context, entry: RunEntry, local: LocalComfyui): Promise<void> {
        const run = entry.value;
        const signal = ctx.lifetime;
        let workflow: ComfyuiWorkflow = run.workflow;
        const inbox =
            run.nodeId === ""
                ? undefined
                : nodePath.join(nodePath.dirname(run.staging), `.inputs-${run.jobId}`);
        try {
            for (const [index, input] of run.inputFiles.entries()) {
                let path = input.path;
                if (inbox !== undefined) {
                    const alreadyPushed = await this.#pushedInputPath(run.nodeId, input.path);
                    if (alreadyPushed !== undefined) {
                        path = alreadyPushed;
                    } else {
                        // The file is on the node that asked, which serves it under its own rules.
                        const transfer = await this.#transfers
                            .fetch(ctx, {
                                nodeId: run.nodeId,
                                path: input.path,
                                destination: nodePath.join(inbox, String(index + 1)),
                                ifExists: "overwrite",
                            })
                            .then(async (started) => await this.#transfers.wait(ctx, started.id))
                            .catch((error: unknown) =>
                                error instanceof Error ? error : undefined,
                            );
                        if (this.#stopping(ctx)) throw new Error("The daemon is stopping.");
                        if (
                            transfer === undefined ||
                            transfer instanceof Error ||
                            transfer.state !== "completed" ||
                            transfer.destination === null
                        )
                            throw new RunFailure({
                                code: "input",
                                message: `The input file ${input.path} could not be brought from node ${run.nodeId}: ${(transfer instanceof Error ? transfer.message : transfer?.error) ?? "the transfer is no longer known"}`,
                            });
                        path = transfer.destination;
                    }
                }
                let bytes: Buffer;
                try {
                    bytes = await readComfyuiInput(path);
                } catch (error) {
                    throw new RunFailure({
                        code: "input",
                        message:
                            error instanceof Error ? error.message : "An input file is unreadable.",
                    });
                }
                const sha256 = createHash("sha256").update(bytes).digest("hex");
                const uploaded = await local.client.upload(
                    bytes,
                    comfyuiUploadName(input.path, sha256),
                    COMFYUI_FOLDER,
                    signal,
                );
                try {
                    workflow = comfyuiSetInput(
                        workflow,
                        input.nodeId,
                        input.input,
                        comfyuiInputValue(uploaded),
                    );
                } catch (error) {
                    throw new RunFailure({
                        code: "input",
                        message:
                            error instanceof Error ? error.message : "An input file names no node.",
                    });
                }
            }
        } finally {
            if (inbox !== undefined)
                await rm(inbox, { recursive: true, force: true }).catch(() => undefined);
        }
        this.#updateRun(entry, { workflow, inputFiles: [], promptId: randomUUID() });
        await entry.saving;
    }

    /**
     * When the asking node pushed an input file into this node's mesh inbox for that peer (used
     * under one-way control where this node cannot pull from the caller), return its resolved
     * path strictly inside that inbox; otherwise `undefined`.
     */
    async #pushedInputPath(peerNodeId: string, candidatePath: string): Promise<string | undefined> {
        const peerInbox = await realpath(this.#config.meshInboxPath(peerNodeId)).catch(
            () => undefined,
        );
        if (peerInbox === undefined) return undefined;
        const resolved = await realpath(candidatePath).catch(() => undefined);
        if (resolved === undefined) return undefined;
        const prefix = peerInbox.endsWith(nodePath.sep) ? peerInbox : `${peerInbox}${nodePath.sep}`;
        if (!resolved.startsWith(prefix)) return undefined;
        const stats = await lstat(resolved).catch(() => undefined);
        return stats?.isFile() === true ? resolved : undefined;
    }

    /**
     * Wait until ComfyUI has recorded a prompt as ended. Its history is asked, not its socket,
     * so nothing here depends on a connection staying open. A ComfyUI that stops answering is
     * given a minute to come back.
     */
    async #watchPrompt(
        ctx: Context,
        entry: RunEntry,
        client: ComfyuiClient,
        promptId: string,
    ): Promise<ComfyuiHistoryEntry> {
        const signal = ctx.lifetime;
        let pause = 250;
        let missing = 0;
        let silentSince: number | undefined;
        for (;;) {
            if (this.#stopping(ctx)) throw new Error("The daemon is stopping.");
            try {
                const ended = await client.history(promptId, signal);
                if (ended !== undefined) return ended;
                const queue = await client.queue(signal);
                silentSince = undefined;
                const ahead = queue.pending.indexOf(promptId);
                if (queue.running.includes(promptId)) {
                    missing = 0;
                    if (entry.value.state !== "running") {
                        entry.progress = null;
                        this.#updateRun(entry, { state: "running" });
                    }
                } else if (ahead >= 0) {
                    missing = 0;
                    const others = queue.running.length + ahead;
                    const waiting = `Waiting in ComfyUI's queue behind ${String(others)} other job(s).`;
                    if (entry.progress !== waiting) {
                        entry.progress = waiting;
                        touch(entry);
                    }
                }
                // Between leaving the queue and entering history a prompt is in neither for a
                // moment, so only a prompt that stays away is lost.
                else if (++missing >= 4) throw new RunFailure(LOST);
            } catch (error) {
                if (!(error instanceof ComfyuiUnreachable) || this.#stopping(ctx)) throw error;
                silentSince ??= Date.now();
                if (Date.now() - silentSince > UNREACHABLE_GRACE_MS) throw error;
            }
            try {
                await delay(ctx, pause);
            } catch {
                throw new Error("The daemon is stopping.");
            }
            pause = Math.min(pause * 2, 1000);
        }
    }

    /** Wake whoever waits for `entry` and write its record, one write after the other. */
    #store(entry: Entry<unknown>, save: (ctx: Context) => Promise<void>): void {
        const ctx = this.#ctx;
        if (ctx !== undefined)
            entry.saving = entry.saving
                .then(async () => await ctx.inTx(async (txCtx) => await save(txCtx)))
                .catch((error: unknown) => {
                    ctx.log.warn("A ComfyUI record could not be stored.", {}, error);
                });
        touch(entry);
    }
}

const LOST: ComfyuiFailure = {
    code: "lost",
    message:
        "ComfyUI no longer knows this job: it was restarted, or its queue was cleared, while the job waited or ran. Nothing was saved. Run it again if it is still wanted.",
};

function entryOf<Record>(value: Record): Entry<Record> {
    return { value, revision: Date.now(), waiters: new Set(), saving: Promise.resolve() };
}

function runEntryOf(run: ComfyuiRun): RunEntry {
    return { ...entryOf(run), progress: null, progressAt: 0, timer: undefined };
}

/** Mark `entry` as changed and wake whoever waits for that. */
function touch(entry: Entry<unknown>): void {
    entry.revision = Math.max(Date.now(), entry.revision + 1);
    // A waiter removes itself as it runs, which a Set allows while it is iterated.
    for (const waiter of entry.waiters) waiter();
}

/** Resolve at the next change of `entry`, after `ms`, or when `signal` aborts. */
async function changed(
    entry: Entry<unknown>,
    ms: number | undefined,
    signal: AbortSignal | undefined,
): Promise<void> {
    await new Promise<void>((resolve) => {
        const done = (): void => {
            clearTimeout(timer);
            entry.waiters.delete(done);
            signal?.removeEventListener("abort", done);
            resolve();
        };
        const timer = ms === undefined ? undefined : setTimeout(done, ms);
        timer?.unref();
        entry.waiters.add(done);
        signal?.addEventListener("abort", done, { once: true });
    });
}

function jobEnded(job: ComfyuiJob): boolean {
    return job.state === "completed" || job.state === "failed" || job.state === "cancelled";
}

function runEnded(run: ComfyuiRun): boolean {
    return run.state === "completed" || run.state === "failed" || run.state === "cancelled";
}

/** A run is one job of one asking node; this node's own jobs have no node. */
function runKey(nodeId: string, jobId: string): string {
    return `${nodeId}\n${jobId}`;
}

function jobOperation(jobId: string): string {
    return `${JOB}:${jobId}`;
}

function runOperation(nodeId: string, jobId: string): string {
    return `${RUN}:${nodeId}:${jobId}`;
}

function remoteRun(entry: RunEntry): ComfyuiRemoteRun {
    const run = entry.value;
    return {
        known: true,
        state: run.state,
        revision: entry.revision,
        progress: runEnded(run) ? null : entry.progress,
        staging: run.staging,
        files: run.files,
        filesNotStaged: run.filesNotStaged,
        errorCode: run.errorCode,
        error: run.error,
    };
}
