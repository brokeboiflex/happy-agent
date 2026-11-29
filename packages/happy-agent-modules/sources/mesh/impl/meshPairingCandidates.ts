import type { MeshNodeRecord } from "../MeshNode.js";
import { meshIpv4ToNumber, meshIsTailscaleAddress, meshOnSubnet } from "./meshInterfaces.js";

/** The addresses of a node that matter for reaching it. */
export type MeshPairingAddresses = Pick<MeshNodeRecord, "tailscale" | "interfaces">;

const MAX_CANDIDATES = 8;

/** Whether a bind host serves every interface rather than one address. */
export function meshPairingBindsEveryInterface(host: string): boolean {
    return host === "0.0.0.0" || host === "::" || host === "::0";
}

/** Whether a host names this machine alone, so no other machine can dial it. */
export function meshPairingIsLoopbackHost(host: string): boolean {
    const ipv4 = meshIpv4ToNumber(host);
    return (
        host.toLowerCase() === "localhost" ||
        host === "::1" ||
        (ipv4 !== undefined && ipv4 >>> 24 === 127)
    );
}

/**
 * Where a joining installation should try to reach this node's peer listener, in order.
 *
 * A listener on every interface is offered at the node's Tailscale addresses first, because
 * they stay the same wherever the machine is, and then at its LAN addresses, in the order the
 * record lists them. The record already leaves out loopback, tunnels, and on Windows the
 * virtual adapters, none of which another machine can dial. A listener the person bound to one
 * address is offered at that address alone, as written: they chose it, and nothing else answers.
 */
export function meshPairingCandidates(bindHost: string, record: MeshPairingAddresses): string[] {
    if (!meshPairingBindsEveryInterface(bindHost)) return [bindHost];
    return [
        ...new Set([...record.tailscale, ...record.interfaces.map((entry) => entry.address)]),
    ].slice(0, MAX_CANDIDATES);
}

/**
 * The order in which a joining installation dials an invitation's hosts: those it has a route
 * to first, the rest after, each group in the inviter's order. A Tailscale address counts when
 * this machine has one of its own, and a LAN address when one of this machine's interfaces is
 * on the same subnet. Nothing is dropped. A host that only looks unreachable is tried last
 * instead of costing a timeout before the one that works.
 */
export function meshPairingDialOrder(
    hosts: readonly string[],
    local: MeshPairingAddresses,
): string[] {
    const near = (host: string): boolean => {
        if (meshIpv4ToNumber(host) === undefined) return true;
        if (meshPairingIsLoopbackHost(host)) return true;
        if (meshIsTailscaleAddress(host)) return local.tailscale.length > 0;
        return local.interfaces.some((entry) => meshOnSubnet(entry, host));
    };
    const unique = [...new Set(hosts)];
    return [...unique.filter(near), ...unique.filter((host) => !near(host))];
}

/** `host:port` for display and logs, with an IPv6 literal in brackets. */
export function meshPairingAddress(host: string, port: number): string {
    return `${host.includes(":") ? `[${host}]` : host}:${String(port)}`;
}
