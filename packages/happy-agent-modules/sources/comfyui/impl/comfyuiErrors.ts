import type { ComfyuiHistoryEntry, ComfyuiRejection } from "../ComfyuiClient.js";
import type { ComfyuiWorkflow } from "./comfyuiGraphs.js";

/** How many valid values a refusal lists before it only counts the rest. */
const LISTED_VALUES = 30;
/** How many node problems one refusal spells out. */
const LISTED_PROBLEMS = 12;
/** The longest sentence a job's error may be. */
export const MAX_COMFYUI_ERROR_LENGTH = 4000;

/** Why a job ended without its files. An open set: a newer node may name more. */
export type ComfyuiFailureCode =
    /** ComfyUI refused the workflow before running it. */
    | "rejected"
    /** A node raised an error while the workflow ran. */
    | "execution_error"
    /** The machine ran out of GPU memory while the workflow ran. */
    | "out_of_memory"
    /** Something else stopped the run in ComfyUI: its own Cancel button, or another client. */
    | "interrupted"
    /** The workflow ran to the end and saved no file. */
    | "no_output"
    /** ComfyUI stopped answering. */
    | "unreachable"
    /** ComfyUI no longer knows the prompt: it was restarted, or its queue was cleared. */
    | "lost"
    /** A file the workflow needs could not be read, moved, or uploaded. */
    | "input"
    | "failed";

export interface ComfyuiFailure {
    readonly code: ComfyuiFailureCode;
    readonly message: string;
}

function clip(text: string): string {
    return text.length <= MAX_COMFYUI_ERROR_LENGTH
        ? text
        : `${text.slice(0, MAX_COMFYUI_ERROR_LENGTH - 1)}…`;
}

function nodeLabel(nodeId: string, classType: string | undefined): string {
    return classType === undefined || classType === ""
        ? `Node ${nodeId}`
        : `Node ${nodeId} (${classType})`;
}

/**
 * The values ComfyUI would have accepted for an input, read from the `input_config` it sends
 * back with a refusal. Older nodes describe a choice as `[[...values], options]`, newer ones
 * as `["COMBO", { options: [...values] }]`.
 */
function acceptedValues(extra: Record<string, unknown> | undefined): string[] | undefined {
    const config = extra?.["input_config"];
    if (!Array.isArray(config)) return undefined;
    const [kind, options] = config as unknown[];
    const values = Array.isArray(kind)
        ? kind
        : typeof options === "object" && options !== null && "options" in options
          ? options.options
          : undefined;
    return Array.isArray(values)
        ? values.filter((value): value is string => typeof value === "string")
        : undefined;
}

function listValues(values: readonly string[]): string {
    if (values.length === 0) return "none are installed or defined";
    const shown = values.slice(0, LISTED_VALUES).join(", ");
    return values.length <= LISTED_VALUES
        ? shown
        : `${shown}, and ${String(values.length - LISTED_VALUES)} more`;
}

/**
 * A refused workflow in words an agent can act on: which node, which input, what was wrong,
 * and for a value that is not in a list, the values that are. `listTool` names the tool that
 * shows what a node has installed.
 */
export function describeComfyuiRejection(
    rejection: ComfyuiRejection,
    workflow: ComfyuiWorkflow | undefined,
    listTool: string,
): ComfyuiFailure {
    const problems: string[] = [];
    let missingModel = false;
    for (const [nodeId, node] of Object.entries(rejection.nodeErrors)) {
        const label = nodeLabel(nodeId, node.class_type ?? workflow?.[nodeId]?.class_type);
        for (const error of node.errors) {
            const extra = error.extra_info;
            const input = typeof extra?.["input_name"] === "string" ? extra["input_name"] : "";
            const where = input === "" ? label : `${label}, input ${input}`;
            if (error.type === "value_not_in_list") {
                const received = extra?.["received_value"];
                const accepted = acceptedValues(extra);
                if (accepted !== undefined && accepted.length === 0) missingModel = true;
                problems.push(
                    `${where}: ${JSON.stringify(received)} is not one of the values ComfyUI has there${accepted === undefined ? "" : `. It has: ${listValues(accepted)}`}.`,
                );
            } else if (error.type === "required_input_missing")
                problems.push(`${where}: this required input is missing.`);
            else {
                const details = error.details?.trim() ?? "";
                problems.push(
                    `${where}: ${error.message}${details === "" || details === input ? "" : ` (${details})`}.`,
                );
            }
        }
    }
    const general = `${rejection.message}${rejection.details.trim() === "" ? "" : ` ${rejection.details.trim()}`}`;
    const head =
        problems.length === 0
            ? `ComfyUI refused the workflow: ${general}.`
            : `ComfyUI refused the workflow before running it. ${problems
                  .slice(0, LISTED_PROBLEMS)
                  .join(" ")}${
                  problems.length > LISTED_PROBLEMS
                      ? ` ${String(problems.length - LISTED_PROBLEMS)} more problems were reported.`
                      : ""
              }`;
    const hint =
        rejection.type === "missing_node_type"
            ? " That node type is not installed in that ComfyUI; use the node types it has, or ask the person to install the custom node."
            : rejection.type === "prompt_no_outputs"
              ? " A workflow must end in a node that saves something, such as SaveImage."
              : missingModel
                ? ` Nothing of that kind is installed there; ${listTool} lists what is.`
                : problems.length > 0
                  ? ` ${listTool} lists the model files that node has. Fix the inputs and run it again.`
                  : "";
    return { code: "rejected", message: clip(`${head}${hint}`) };
}

function text(value: unknown): string {
    return typeof value === "string" ? value : "";
}

/** Whether an error ComfyUI raised is the machine running out of GPU memory. */
function outOfMemory(type: string, message: string): boolean {
    // ComfyUI appends this sentence itself when it recognises the condition; the exception
    // name and wording cover the versions and back ends that do not.
    return (
        type.endsWith("OutOfMemoryError") ||
        message.includes("ran out of memory on your GPU") ||
        /out of memory/iu.test(message)
    );
}

/**
 * Why a prompt that ComfyUI recorded as ended did not succeed, from the events of its run.
 * `undefined` when it succeeded.
 */
export function describeComfyuiRun(
    entry: ComfyuiHistoryEntry,
    workflow: ComfyuiWorkflow,
    statusTool: string,
): ComfyuiFailure | undefined {
    if (entry.status === "success" && entry.completed) return undefined;
    const failed = entry.messages.findLast(([event]) => event === "execution_error")?.[1];
    if (failed !== undefined) {
        const nodeId = text(failed["node_id"]);
        const label = nodeLabel(nodeId, text(failed["node_type"]) || workflow[nodeId]?.class_type);
        const type = text(failed["exception_type"]);
        const message = text(failed["exception_message"]).trim();
        if (outOfMemory(type, message))
            return {
                code: "out_of_memory",
                message: clip(
                    `ComfyUI ran out of GPU memory at ${label}. Nothing was saved. Ask for a smaller size or fewer images at once, or use a smaller model; ${statusTool} shows how much memory is free. ComfyUI said: ${firstLines(message, 2)}`,
                ),
            };
        return {
            code: "execution_error",
            message: clip(
                `ComfyUI failed while running ${label}${type === "" ? "" : ` with ${type}`}: ${firstLines(message, 6) || "no message was given"}`,
            ),
        };
    }
    const interrupted = entry.messages.findLast(
        ([event]) => event === "execution_interrupted",
    )?.[1];
    if (interrupted !== undefined) {
        const nodeId = text(interrupted["node_id"]);
        return {
            code: "interrupted",
            message: `The run was interrupted in ComfyUI at ${nodeLabel(nodeId, text(interrupted["node_type"]) || workflow[nodeId]?.class_type)} before it finished: someone stopped it there, or another program interrupted ComfyUI's queue. Nothing was saved. Run it again if it is still wanted.`,
        };
    }
    return {
        code: "failed",
        message: `ComfyUI recorded the run as ${entry.status || "not completed"} and gave no reason.`,
    };
}

function firstLines(message: string, lines: number): string {
    return message
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "")
        .slice(0, lines)
        .join(" ");
}
