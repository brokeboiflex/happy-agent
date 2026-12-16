import type * as acp from "@agentclientprotocol/sdk";

import type { AcpConnect } from "@/protocol/acp/AcpConnection.js";
import type { AcpAgentLaunch } from "@/protocol/acp/AcpProvider.js";
import { acpConnectionSpawn } from "@/protocol/acp/impl/acpConnectionSpawn.js";
import { acpSelectValues, type AcpSelectValue } from "@/protocol/acp/impl/acpConfigOptions.js";

const DISCOVERY_TIMEOUT_MS = 30_000;
const TERMINATE_GRACE_MS = 5_000;

export interface AcpDiscoverModelsOptions {
    /**
     * Select each model in turn and record the values of the thinking-level option the agent
     * then offers as the model's `efforts` in its `meta`, `[]` when it offers none. For an agent
     * that reports thinking levels only for the selected model, such as Antigravity.
     */
    readonly effortsPerModel?: boolean;
}

/**
 * Ask a foreign agent which models it serves right now: start it, open a throwaway session in
 * `cwd`, and read the values of its model selector. The session is never prompted, so nothing
 * runs and no conversation is created. An agent without a model selector reports none.
 */
export async function acpDiscoverModels(
    agent: AcpAgentLaunch | AcpConnect,
    cwd: string,
    signal?: AbortSignal,
    options: AcpDiscoverModelsOptions = {},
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
    // One deadline and one cancellation cover every step, so selecting each model in turn takes
    // no longer than opening the session alone could.
    const stopped = new Promise<never>((_, reject) => {
        timeout = setTimeout(
            () => reject(new Error("The agent did not answer in time.")),
            DISCOVERY_TIMEOUT_MS,
        );
        timeout.unref();
        if (signal === undefined) return;
        onAbort = () => {
            connection.terminate();
            reject(new Error("Model discovery cancelled."));
        };
        if (signal.aborted) {
            onAbort();
            return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
    });
    stopped.catch(() => undefined);
    try {
        const session = await Promise.race([
            connection.conn.newSession({ cwd, mcpServers: [] }),
            stopped,
        ]);
        const selector = optionOf(session.configOptions, "model");
        if (selector === undefined) return [];
        const values = acpSelectValues(selector);
        if (options.effortsPerModel !== true) return values;
        const withEfforts: AcpSelectValue[] = [];
        for (const value of values) {
            let changed: acp.SetSessionConfigOptionResponse;
            try {
                changed = await Promise.race([
                    connection.conn.setSessionConfigOption({
                        sessionId: session.sessionId,
                        configId: selector.id,
                        value: value.value,
                    }),
                    stopped,
                ]);
            } catch (error) {
                if (signal?.aborted === true) throw error;
                // A model the agent would not select, or no time left: its efforts stay unknown.
                withEfforts.push(value);
                continue;
            }
            const levels = optionOf(changed.configOptions, "thought_level");
            const efforts = levels === undefined ? [] : acpSelectValues(levels).map((v) => v.value);
            withEfforts.push({ ...value, meta: { ...value.meta, efforts } });
        }
        return withEfforts;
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

function optionOf(
    options: readonly acp.SessionConfigOption[] | null | undefined,
    category: string,
): acp.SessionConfigOption | undefined {
    return options?.find((option) => option.category === category || option.id === category);
}
