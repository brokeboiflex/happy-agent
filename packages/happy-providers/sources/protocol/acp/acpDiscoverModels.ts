import type * as acp from "@agentclientprotocol/sdk";

import type { AcpConnect } from "@/protocol/acp/AcpConnection.js";
import type { AcpAgentLaunch } from "@/protocol/acp/AcpProvider.js";
import { acpConnectionSpawn } from "@/protocol/acp/impl/acpConnectionSpawn.js";
import { acpSelectValues, type AcpSelectValue } from "@/protocol/acp/impl/acpConfigOptions.js";

const DISCOVERY_TIMEOUT_MS = 30_000;
const TERMINATE_GRACE_MS = 5_000;

/**
 * Ask a foreign agent which models it serves right now: start it, open a throwaway session in
 * `cwd`, and read the values of its model selector. The session is never prompted, so nothing
 * runs and no conversation is created. An agent without a model selector reports none.
 */
export async function acpDiscoverModels(
    agent: AcpAgentLaunch | AcpConnect,
    cwd: string,
    signal?: AbortSignal,
): Promise<readonly AcpSelectValue[]> {
    if (signal?.aborted) return [];
    const client: acp.Client = {
        requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
        sessionUpdate: async () => undefined,
    };
    const connection =
        typeof agent === "function"
            ? await agent(cwd, client, signal)
            : await acpConnectionSpawn(agent, cwd, client, signal);
    if (signal?.aborted) {
        connection.terminate();
        await settleWithin(connection.exited, TERMINATE_GRACE_MS);
        return [];
    }
    let timeout: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
        const aborted =
            signal === undefined
                ? []
                : [
                      new Promise<never>((_, reject) => {
                          onAbort = () => {
                              connection.terminate();
                              reject(new Error("Model discovery cancelled."));
                          };
                          if (signal.aborted) {
                              onAbort();
                              return;
                          }
                          signal.addEventListener("abort", onAbort, { once: true });
                      }),
                  ];
        const session = await Promise.race([
            connection.conn.newSession({ cwd, mcpServers: [] }),
            new Promise<never>((_, reject) => {
                timeout = setTimeout(
                    () => reject(new Error("The agent did not open a session.")),
                    DISCOVERY_TIMEOUT_MS,
                );
                timeout.unref();
            }),
            ...aborted,
        ]);
        return selectorModels(session.configOptions);
    } finally {
        if (timeout !== undefined) clearTimeout(timeout);
        if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
        connection.terminate();
        await settleWithin(connection.exited, TERMINATE_GRACE_MS);
    }
}

async function settleWithin(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    try {
        await Promise.race([
            promise.catch(() => undefined),
            new Promise<void>((resolve) => {
                timer = setTimeout(resolve, timeoutMs);
                timer.unref();
            }),
        ]);
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}

function selectorModels(
    options: readonly acp.SessionConfigOption[] | null | undefined,
): readonly AcpSelectValue[] {
    const selector = options?.find(
        (option) => option.category === "model" || option.id === "model",
    );
    return selector === undefined ? [] : acpSelectValues(selector);
}
