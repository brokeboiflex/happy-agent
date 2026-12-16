import { prepareCliLaunch } from "@/core/cliExecutables.js";
import { spawnHidden } from "@/core/hiddenChildProcess.js";
import { Readable, Writable } from "node:stream";

import * as acp from "@agentclientprotocol/sdk";

import type { AcpAgentLaunch } from "@/protocol/acp/AcpProvider.js";
import type { AcpConnection } from "@/protocol/acp/AcpConnection.js";
import {
    inspectProcessTree,
    processTreeGroups,
    terminateProcessTree,
} from "@/harness/ProcessTreeSupervisor.js";

const INITIALIZE_TIMEOUT_MS = 60_000;

/**
 * Start the agent and complete the ACP handshake. Happy advertises no filesystem or terminal
 * capability: the foreign agent works on the real machine with its own tools.
 */
export async function acpConnectionSpawn(
    launch: AcpAgentLaunch,
    cwd: string,
    client: acp.Client,
    signal?: AbortSignal,
): Promise<AcpConnection> {
    if (signal?.aborted) throw new Error("The agent connection was cancelled.");
    const env = { ...process.env, ...launch.env };
    const prepared = prepareCliLaunch(launch.command, launch.args ?? [], env);
    // The agent leads its own process group so it does not die with the daemon's terminal.
    const child = spawnHidden(prepared.command, [...prepared.args], {
        cwd,
        detached: process.platform !== "win32",
        env,
        ...(prepared.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        stdio: ["pipe", "pipe", "pipe"],
    });
    // Agents leave a running command alive when their turn is cancelled, and some start each
    // command in a process group of its own, so stopping ends every group in the agent's tree.
    const processGroups = (): number[] => processTreeGroups(child.pid);
    const terminate = (groups: readonly number[] = []): void => terminateProcessTree(child, groups);
    // A detached agent no longer dies with the daemon, so the daemon ends it itself.
    const terminateOnExit = (): void => terminate();
    process.once("exit", terminateOnExit);
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString("utf8")).slice(-4000);
    });
    const failed = new Promise<never>((_, reject) => {
        child.once("error", reject);
    });
    const exited = new Promise<Error>((resolve) => {
        child.once("exit", (code, signalName) => {
            process.removeListener("exit", terminateOnExit);
            resolve(
                new Error(
                    `The agent process exited (${signalName ?? `code ${code ?? "unknown"}`}).`,
                ),
            );
        });
    });
    const stream = acp.ndJsonStream(
        Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>,
    );
    const conn = new acp.ClientSideConnection(() => client, stream);
    let initTimer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
        const aborted =
            signal === undefined
                ? []
                : [
                      new Promise<never>((_, reject) => {
                          onAbort = () => {
                              terminate();
                              reject(new Error("The agent connection was cancelled."));
                          };
                          if (signal.aborted) {
                              onAbort();
                              return;
                          }
                          signal.addEventListener("abort", onAbort, { once: true });
                      }),
                  ];
        const init = await Promise.race([
            conn.initialize({
                protocolVersion: acp.PROTOCOL_VERSION,
                clientCapabilities: {
                    fs: { readTextFile: false, writeTextFile: false },
                    terminal: false,
                },
            }),
            failed,
            ...aborted,
            new Promise<never>((_, reject) => {
                initTimer = setTimeout(
                    () => reject(new Error("The agent did not answer initialize.")),
                    INITIALIZE_TIMEOUT_MS,
                );
                initTimer.unref();
            }),
        ]);
        const pid = child.pid;
        return {
            conn,
            init,
            exited,
            ...(pid === undefined ? {} : { pid }),
            inspectProcessTree: () => inspectProcessTree(child.pid),
            stderr: () => stderr,
            processGroups,
            terminate,
        };
    } catch (error) {
        terminate();
        const tail = stderr.trim();
        throw tail.length === 0 || !(error instanceof Error)
            ? error
            : new Error(`${error.message}\n${tail.split("\n").slice(-5).join("\n")}`);
    } finally {
        if (initTimer !== undefined) clearTimeout(initTimer);
        if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
    }
}
