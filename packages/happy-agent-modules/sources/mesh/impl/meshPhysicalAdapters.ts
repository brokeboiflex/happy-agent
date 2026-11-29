import { promisify } from "node:util";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { execFileHidden } from "../../utils/hiddenChildProcess.js";
import { meshMacSchema } from "../MeshNode.js";

const runFile = promisify(execFileHidden);
const adapterRows = Type.Array(
    Type.Object({
        Name: Type.String(),
        MacAddress: Type.Union([Type.String(), Type.Null()]),
    }),
    { maxItems: 256 },
);

/**
 * The MACs in `Get-NetAdapter -Physical | Select-Object Name,MacAddress` JSON, written the way
 * `os.networkInterfaces()` writes them. `undefined` when the output is unusable or names no
 * adapter, which a caller treats as "unknown" rather than "this machine has none".
 */
export function parsePhysicalAdapterMacs(text: string): Set<string> | undefined {
    let rows: unknown;
    try {
        rows = JSON.parse(text);
    } catch {
        return undefined;
    }
    if (!Value.Check(adapterRows, rows)) return undefined;
    const macs = new Set<string>();
    for (const row of rows) {
        const mac = (row.MacAddress ?? "").trim().toLowerCase().replaceAll("-", ":");
        if (Value.Check(meshMacSchema, mac)) macs.add(mac);
    }
    return macs.size === 0 ? undefined : macs;
}

/**
 * Windows only: the MACs of the adapters Windows itself calls physical. Hyper-V, WSL, VPN, and
 * Docker adapters are left out, while a Hyper-V external switch keeps its place because it
 * carries the MAC of the physical adapter it bridges. Rejects when PowerShell fails.
 */
export async function readPhysicalAdapterMacs(
    signal: AbortSignal | undefined,
): Promise<Set<string> | undefined> {
    const result = await runFile(
        "powershell.exe",
        [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "$ErrorActionPreference = 'Stop'; ConvertTo-Json -Compress -InputObject @(Get-NetAdapter -Physical | Select-Object Name,MacAddress)",
        ],
        {
            encoding: "utf8",
            timeout: 10000,
            maxBuffer: 1024 ** 2,
            killSignal: "SIGKILL",
            ...(signal === undefined ? {} : { signal }),
        },
    );
    return parsePhysicalAdapterMacs(result.stdout);
}
