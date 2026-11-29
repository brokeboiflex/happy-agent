import { cuid2Schema, defineAgentTool, type AgentToolCall } from "@slopus/happy-agent-base";
import { createId } from "@paralleldrive/cuid2";
import { Type, type Static, type TSchema } from "@sinclair/typebox";
import type { Context } from "@steve.kite/stdlib";
import { peerNodeIdSchema } from "../../config/index.js";
import {
    meshTransferFileSchema,
    meshTransferIfExistsSchema,
    meshTransferLocationSchema,
    meshTransferSchema,
    type MeshTransfer,
} from "../MeshTransfer.js";
import type { MeshTransfersModule } from "../MeshTransfersModule.js";

/** How many files a tool result lists; the count of the rest is given instead. */
const LISTED_FILES = 50;
const DEFAULT_WAIT_SECONDS = 300;

const waitSecondsSchema = Type.Optional(
    Type.Integer({
        minimum: 0,
        maximum: 3600,
        description: `How long to wait for the transfer to end before returning its progress instead. Default ${String(DEFAULT_WAIT_SECONDS)}.`,
    }),
);
const transferReportSchema = Type.Object(
    {
        transfer: meshTransferSchema,
        /** The first files with where each was written, its size, and its SHA-256. */
        files: Type.Array(meshTransferFileSchema, { maxItems: LISTED_FILES }),
        /** Files beyond the ones listed. */
        filesNotListed: Type.Integer({ minimum: 0 }),
        /** One sentence saying where things stand and what to do next, if anything. */
        message: Type.String(),
    },
    { additionalProperties: false },
);
type TransferReport = Static<typeof transferReportSchema>;
const startSchema = Type.Object(
    {
        node_id: peerNodeIdSchema,
        path: meshTransferLocationSchema,
        destination: Type.Optional(meshTransferLocationSchema),
        if_exists: Type.Optional(meshTransferIfExistsSchema),
        wait_seconds: waitSecondsSchema,
    },
    { additionalProperties: false },
);
type StartArguments = Static<typeof startSchema>;

function megabytes(bytes: number): string {
    return bytes < 1024 * 1024
        ? `${String(Math.max(0, Math.round(bytes / 1024)))} KB`
        : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** What a model is told about a transfer, whichever tool asked. */
async function report(
    module: MeshTransfersModule,
    transfer: MeshTransfer,
): Promise<TransferReport> {
    const page = await module.files(transfer.id);
    const files = page.files.slice(0, LISTED_FILES);
    const where =
        transfer.destination === null
            ? ""
            : ` ${transfer.direction === "incoming" ? "It is" : `On node ${transfer.nodeId} it is`} at ${transfer.destination}.`;
    const progress = `${String(transfer.filesDone)} of ${String(transfer.filesTotal)} files, ${megabytes(transfer.bytesDone)} of ${megabytes(transfer.bytesTotal)}`;
    const message =
        transfer.state === "completed"
            ? `The transfer completed: ${progress}, each checked by SHA-256.${where}`
            : transfer.state === "failed"
              ? `The transfer failed: ${transfer.error ?? "no reason was recorded"}`
              : transfer.state === "cancelled"
                ? `The transfer was cancelled. ${transfer.error ?? ""}`.trim()
                : `The transfer is still ${transfer.state === "waiting" ? "waiting for the other node" : "running"} (${progress}) and goes on by itself. Call check_transfer with transfer_id ${transfer.id} to wait for it, or cancel_transfer to stop it.${transfer.error === null ? "" : ` ${transfer.error}`}`;
    return {
        transfer,
        files,
        filesNotListed: Math.max(0, transfer.filesDone - files.length),
        message,
    };
}

/** Start once per tool call, however often the call runs, then wait for the end or the deadline. */
async function startAndWait(
    module: MeshTransfersModule,
    direction: "send" | "fetch",
    ctx: Context,
    args: StartArguments,
    call: AgentToolCall<TSchema>,
): Promise<TransferReport> {
    const id = await call.kv.getOrCreate(ctx, "transferId", () => createId());
    const request = {
        id,
        nodeId: args.node_id,
        path: args.path,
        ...(args.destination === undefined ? {} : { destination: args.destination }),
        ...(args.if_exists === undefined ? {} : { ifExists: args.if_exists }),
    };
    const started =
        direction === "send" ? await module.send(ctx, request) : await module.fetch(ctx, request);
    const settled = await module.wait(ctx, started.id, {
        timeoutMs: (args.wait_seconds ?? DEFAULT_WAIT_SECONDS) * 1000,
    });
    return await report(module, settled ?? started);
}

/** Fixed common tools, offered to every agent while the mesh has a peer. */
export function meshTransferTools(module: MeshTransfersModule) {
    const toLLM = (result: unknown) => [{ type: "text" as const, text: JSON.stringify(result) }];
    const isError = (result: TransferReport) =>
        result.transfer.state === "failed" || result.transfer.state === "cancelled";
    const destination =
        'destination is the folder to put it in on the receiving node; the file or folder keeps its name. Without one it goes to the receiving node\'s inbox for the sending node. if_exists decides what happens when something is already there and differs: fail (the default) refuses the whole transfer before writing anything, overwrite replaces the files that differ, rename keeps both by writing beside it as "name (2)". An identical file is never rewritten.';
    return [
        defineAgentTool({
            name: "send_to_node",
            defer: true,
            capabilities: [
                "Send and fetch files and folders between the person's devices in the mesh.",
            ],
            searchKeywords: [
                "send file to node",
                "copy to other machine",
                "upload to remote computer",
                "transfer folder",
                "mesh file transfer",
            ],
            description: `Send a file or folder from this node to another node of the mesh. path is on this node: absolute, or beginning with ~/ for this node's home directory. A folder is sent with everything in it and keeps its structure; links inside it are left out. ${destination} Every file is checked by SHA-256 on the receiving node before it gets its name. Returns where each file ended up, its size, and its checksum. A transfer cut off by a closed session resumes by itself. This reads files outside your workspace and writes them on another machine.`,
            parameters: startSchema,
            returnType: transferReportSchema,
            durable: true,
            reloadable: true,
            steerable: true,
            requiresAutoOrFullAccess: true,
            shouldReviewInAutoMode: () => true,
            describeAutoPermissionAction: (args) =>
                `reading ${args.path} on this machine, outside the workspace sandbox, and sending it to node ${args.node_id}, which writes it ${args.destination === undefined ? "into its inbox" : `into ${args.destination}`}${args.if_exists === "overwrite" ? ", replacing files that are already there" : ""}`,
            execute: async (ctx, args, call) => await startAndWait(module, "send", ctx, args, call),
            isError,
            toLLM,
        }),
        defineAgentTool({
            name: "fetch_from_node",
            defer: true,
            capabilities: [
                "Send and fetch files and folders between the person's devices in the mesh.",
            ],
            searchKeywords: [
                "fetch file from node",
                "copy from other machine",
                "download from remote computer",
                "pull results",
                "mesh file transfer",
            ],
            description: `Fetch a file or folder from another node of the mesh to this node. path is on that node: absolute, or beginning with ~/ for that node's home directory. A folder arrives with everything in it and keeps its structure; links inside it are left out. ${destination} Every file is checked by SHA-256 before it gets its name. Returns where each file ended up, its size, and its checksum. That node serves only the folders its owner shares and never its credentials; a refusal that names its policy is final. A transfer cut off by a closed session resumes by itself. This writes files outside your workspace.`,
            parameters: startSchema,
            returnType: transferReportSchema,
            durable: true,
            reloadable: true,
            steerable: true,
            requiresAutoOrFullAccess: true,
            shouldReviewInAutoMode: () => true,
            describeAutoPermissionAction: (args) =>
                `fetching ${args.path} from node ${args.node_id} and writing it on this machine ${args.destination === undefined ? "into the mesh inbox" : `into ${args.destination}`}, outside the workspace sandbox${args.if_exists === "overwrite" ? ", replacing files that are already there" : ""}`,
            execute: async (ctx, args, call) =>
                await startAndWait(module, "fetch", ctx, args, call),
            isError,
            toLLM,
        }),
        defineAgentTool({
            name: "check_transfer",
            defer: true,
            capabilities: [
                "Send and fetch files and folders between the person's devices in the mesh.",
            ],
            searchKeywords: ["transfer status", "transfer progress", "wait for file transfer"],
            description:
                "Read a file transfer started with send_to_node or fetch_from_node, and optionally wait for it to end. Returns its state, progress, and for a finished one where each file ended up with its size and checksum. Reads local state only.",
            parameters: Type.Object(
                { transfer_id: cuid2Schema, wait_seconds: waitSecondsSchema },
                { additionalProperties: false },
            ),
            returnType: transferReportSchema,
            durable: true,
            reloadable: true,
            steerable: true,
            shouldReviewInAutoMode: () => false,
            autoReview: "never",
            execute: async (ctx, args) => {
                const transfer = await module.wait(ctx, args.transfer_id, {
                    timeoutMs: (args.wait_seconds ?? 0) * 1000,
                });
                if (transfer === undefined)
                    throw new Error(
                        `No transfer ${args.transfer_id} is known here. Only the most recent transfers are kept.`,
                    );
                return await report(module, transfer);
            },
            isError,
            toLLM,
        }),
        defineAgentTool({
            name: "cancel_transfer",
            defer: true,
            capabilities: [
                "Send and fetch files and folders between the person's devices in the mesh.",
            ],
            searchKeywords: ["cancel transfer", "stop file transfer"],
            description:
                "Stop a file transfer that is still running or waiting. Files it already wrote stay where they are; partial files are removed. Cancelling a transfer that has already ended changes nothing and returns it as it is.",
            parameters: Type.Object({ transfer_id: cuid2Schema }, { additionalProperties: false }),
            returnType: transferReportSchema,
            durable: true,
            shouldReviewInAutoMode: () => false,
            autoReview: "never",
            execute: async (ctx, args) => {
                const transfer = await module.cancel(ctx, args.transfer_id);
                if (transfer === undefined)
                    throw new Error(
                        `No transfer ${args.transfer_id} is known here. Only the most recent transfers are kept.`,
                    );
                return await report(module, transfer);
            },
            // Stopping is what was asked for, so a cancelled transfer is this tool's success.
            isError: (result) => result.transfer.state === "failed",
            toLLM,
        }),
    ];
}
