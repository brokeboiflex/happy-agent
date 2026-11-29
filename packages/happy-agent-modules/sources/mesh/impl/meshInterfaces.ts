import type { NetworkInterfaceInfo } from "node:os";
import { Value } from "@sinclair/typebox/value";
import { meshMacSchema, type MeshInterface } from "../MeshNode.js";

/** The shape `os.networkInterfaces()` returns. */
export type MeshOsInterfaces = NodeJS.Dict<NetworkInterfaceInfo[]>;

const ZERO_MAC = "00:00:00:00:00:00";
const MAX_INTERFACES = 32;
const MAX_TAILSCALE_ADDRESSES = 8;

/** Dotted IPv4 as an unsigned 32-bit number, or `undefined` when it is not one. */
export function meshIpv4ToNumber(address: string): number | undefined {
    const parts = address.split(".");
    if (parts.length !== 4) return undefined;
    let value = 0;
    for (const part of parts) {
        if (!/^\d{1,3}$/.test(part) || Number(part) > 255) return undefined;
        value = value * 256 + Number(part);
    }
    return value;
}

export function meshNumberToIpv4(value: number): string {
    return [24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join(".");
}

/** The subnet broadcast address, `address | ~netmask`. */
export function meshSubnetBroadcast(address: string, netmask: string): string | undefined {
    const ip = meshIpv4ToNumber(address);
    const mask = meshIpv4ToNumber(netmask);
    if (ip === undefined || mask === undefined) return undefined;
    return meshNumberToIpv4((ip | ~mask) >>> 0);
}

/** `100.64.0.0/10`, the range Tailscale assigns. No physical network segment uses it. */
export function meshIsTailscaleAddress(address: string): boolean {
    const ip = meshIpv4ToNumber(address);
    return ip !== undefined && (ip & 0xffc00000) >>> 0 === 0x64400000;
}

/**
 * Whether `address` is on the segment `local` broadcasts to. The sender's own netmask decides,
 * because that is the segment its broadcast reaches.
 */
export function meshOnSubnet(
    local: { address: string; netmask: string },
    address: string,
): boolean {
    const mine = meshIpv4ToNumber(local.address);
    const mask = meshIpv4ToNumber(local.netmask);
    const theirs = meshIpv4ToNumber(address);
    if (mine === undefined || mask === undefined || theirs === undefined) return false;
    return (mine & mask) >>> 0 === (theirs & mask) >>> 0;
}

function ipv4Entries(interfaces: MeshOsInterfaces): Array<[string, NetworkInterfaceInfo]> {
    return Object.entries(interfaces).flatMap(([name, entries]) =>
        (entries ?? [])
            // Node 18.0 to 18.3 reported the family as the number 4.
            .filter((entry) => entry.family === "IPv4" || (entry.family as unknown) === 4)
            .filter((entry) => !entry.internal)
            .map((entry): [string, NetworkInterfaceInfo] => [name, entry]),
    );
}

/**
 * The interfaces a magic packet can be aimed at: IPv4, not internal, a real MAC, and an address
 * outside Tailscale's range. macOS reports every `utun` with an all-zero MAC, which removes
 * tunnels there. Windows virtual adapters carry real-looking MACs, so on Windows the caller
 * also passes the MACs of the physical adapters and anything else is dropped; `undefined`
 * means that list is unknown and nothing more is filtered.
 */
export function meshWakeInterfaces(
    interfaces: MeshOsInterfaces,
    physicalMacs?: ReadonlySet<string>,
): MeshInterface[] {
    const result: MeshInterface[] = [];
    for (const [name, entry] of ipv4Entries(interfaces)) {
        const mac = entry.mac.toLowerCase();
        if (mac === ZERO_MAC || !Value.Check(meshMacSchema, mac)) continue;
        if (meshIsTailscaleAddress(entry.address)) continue;
        if (physicalMacs !== undefined && !physicalMacs.has(mac)) continue;
        const broadcast = meshSubnetBroadcast(entry.address, entry.netmask);
        if (broadcast === undefined || name.length === 0 || name.length > 256) continue;
        if (result.some((known) => known.name === name && known.address === entry.address))
            continue;
        result.push({ name, address: entry.address, netmask: entry.netmask, broadcast, mac });
        if (result.length === MAX_INTERFACES) break;
    }
    return result;
}

/** The node's own addresses in Tailscale's range, whatever interface carries them. */
export function meshTailscaleAddresses(interfaces: MeshOsInterfaces): string[] {
    const addresses = ipv4Entries(interfaces)
        .map(([, entry]) => entry.address)
        .filter(meshIsTailscaleAddress);
    return [...new Set(addresses)].slice(0, MAX_TAILSCALE_ADDRESSES);
}

/**
 * Names and MACs of the candidate adapters. When it changes, the adapters themselves changed
 * and the list of physical ones must be read again; an address change alone leaves it equal.
 */
export function meshAdapterSignature(interfaces: MeshOsInterfaces): string {
    return [...new Set(ipv4Entries(interfaces).map(([name, entry]) => `${name}|${entry.mac}`))]
        .sort()
        .join("\n");
}
