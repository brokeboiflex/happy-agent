import { describe, expect, it } from "vitest";
import type { MeshNodeRecord } from "../../sources/mesh/index.js";
import { meshDefaultNodeId } from "../../sources/mesh/impl/meshDefaultNodeId.js";
import { meshNodeRecord } from "../../sources/mesh/impl/meshNodeRecord.js";
import type { MeshOsInterfaces } from "../../sources/mesh/impl/meshInterfaces.js";
import {
    meshPairingAddress,
    meshPairingBindsEveryInterface,
    meshPairingCandidates,
    meshPairingDialOrder,
    meshPairingIsLoopbackHost,
} from "../../sources/mesh/impl/meshPairingCandidates.js";

const ZERO = "00:00:00:00:00:00";
const ipv4 = (address: string, netmask: string, mac: string, internal = false) => ({
    address,
    netmask,
    family: "IPv4" as const,
    mac,
    internal,
    cidr: null,
});
/** A Mac on Wi-Fi with Tailscale up: `os.networkInterfaces()` as macOS reports it. */
const macInterfaces: MeshOsInterfaces = {
    lo0: [ipv4("127.0.0.1", "255.0.0.0", ZERO, true)],
    en0: [
        ipv4("192.168.1.20", "255.255.255.0", "a4:83:e7:12:34:56"),
        {
            address: "fe80::1c2d:3e4f:5a6b:7c8d",
            netmask: "ffff:ffff:ffff:ffff::",
            family: "IPv6",
            mac: "a4:83:e7:12:34:56",
            internal: false,
            cidr: null,
            scopeid: 14,
        },
    ],
    utun4: [ipv4("100.72.10.5", "255.255.255.255", ZERO)],
    bridge100: [ipv4("192.168.64.1", "255.255.255.0", ZERO)],
};
/**
 * A Windows desktop on Ethernet with Tailscale, WSL, and Hyper-V: virtual adapters carry
 * real-looking MAC addresses there, and only the adapter Windows calls physical is the LAN.
 */
const windowsInterfaces: MeshOsInterfaces = {
    "Loopback Pseudo-Interface 1": [ipv4("127.0.0.1", "255.0.0.0", ZERO, true)],
    Ethernet: [ipv4("192.168.1.50", "255.255.255.0", "d8:bb:c1:12:34:56")],
    Tailscale: [ipv4("100.101.102.103", "255.255.255.255", "00:ff:aa:bb:cc:dd")],
    "vEthernet (WSL (Hyper-V firewall))": [
        ipv4("172.28.96.1", "255.255.240.0", "00:15:5d:aa:bb:cc"),
    ],
    "vEthernet (Default Switch)": [ipv4("172.19.48.1", "255.255.240.0", "00:15:5d:dd:ee:ff")],
};
const record = (interfaces: MeshOsInterfaces, physicalMacs?: string[]): MeshNodeRecord =>
    meshNodeRecord({
        name: "A node",
        version: "2026.11.3",
        gpus: [],
        services: {},
        interfaces,
        physicalMacs: physicalMacs === undefined ? undefined : new Set(physicalMacs),
    });
const mac = record(macInterfaces);
const windows = record(windowsInterfaces, ["d8:bb:c1:12:34:56"]);
/** A laptop on the same LAN that has no Tailscale. */
const laptop = record({
    lo0: [ipv4("127.0.0.1", "255.0.0.0", ZERO, true)],
    en0: [ipv4("192.168.1.77", "255.255.255.0", "f0:18:98:aa:bb:cc")],
});
/** A machine somewhere else that shares only the tailnet. */
const remote = record({
    eth0: [ipv4("10.20.30.40", "255.255.0.0", "52:54:00:12:34:56")],
    tailscale0: [ipv4("100.90.80.70", "255.255.255.255", ZERO)],
});

describe("where an invitation says a node can be reached", () => {
    it("offers a Mac's Tailscale address first and its LAN address after", () => {
        expect(meshPairingCandidates("0.0.0.0", mac)).toEqual(["100.72.10.5", "192.168.1.20"]);
    });

    it("offers a Windows machine's Tailscale and physical LAN addresses, never its virtual ones", () => {
        expect(meshPairingCandidates("0.0.0.0", windows)).toEqual([
            "100.101.102.103",
            "192.168.1.50",
        ]);
        // Until Windows has said which adapters are physical, the virtual ones cannot be told
        // apart and are offered last; they cost a joiner a timeout each, not a wrong pairing.
        expect(meshPairingCandidates("0.0.0.0", record(windowsInterfaces))).toEqual([
            "100.101.102.103",
            "192.168.1.50",
            "172.28.96.1",
            "172.19.48.1",
        ]);
    });

    it("offers only the LAN when there is no Tailscale, and nothing when there is no network", () => {
        expect(meshPairingCandidates("0.0.0.0", laptop)).toEqual(["192.168.1.77"]);
        expect(
            meshPairingCandidates(
                "0.0.0.0",
                record({ lo0: [ipv4("127.0.0.1", "255.0.0.0", ZERO, true)] }),
            ),
        ).toEqual([]);
    });

    it("offers exactly the address the person bound the listener to", () => {
        expect(meshPairingCandidates("127.0.0.1", mac)).toEqual(["127.0.0.1"]);
        expect(meshPairingCandidates("100.72.10.5", mac)).toEqual(["100.72.10.5"]);
        expect(meshPairingCandidates("192.168.1.20", mac)).toEqual(["192.168.1.20"]);
        expect(meshPairingCandidates("mac.tail1234.ts.net", mac)).toEqual(["mac.tail1234.ts.net"]);
        // An IPv6 wildcard serves IPv4 too on every system the daemon runs on.
        expect(meshPairingCandidates("::", mac)).toEqual(["100.72.10.5", "192.168.1.20"]);
    });

    it("never offers more addresses than a code carries, or the same one twice", () => {
        const many: MeshNodeRecord = {
            ...mac,
            tailscale: ["100.72.10.5", "100.72.10.5"],
            interfaces: Array.from({ length: 12 }, (_, index) => ({
                name: `en${String(index)}`,
                address: `192.168.${String(index)}.20`,
                netmask: "255.255.255.0",
                broadcast: `192.168.${String(index)}.255`,
                mac: "a4:83:e7:12:34:56",
            })),
        };
        const candidates = meshPairingCandidates("0.0.0.0", many);
        expect(candidates).toHaveLength(8);
        expect(candidates.slice(0, 2)).toEqual(["100.72.10.5", "192.168.0.20"]);
        expect(new Set(candidates).size).toBe(8);
    });

    it("knows a bind host that serves every interface from one that serves this machine alone", () => {
        expect(["0.0.0.0", "::"].map(meshPairingBindsEveryInterface)).toEqual([true, true]);
        expect(
            ["127.0.0.1", "100.72.10.5", "localhost", "::1"].map(meshPairingBindsEveryInterface),
        ).toEqual([false, false, false, false]);
        expect(
            ["127.0.0.1", "127.8.9.10", "localhost", "::1"].map(meshPairingIsLoopbackHost),
        ).toEqual([true, true, true, true]);
        expect(
            ["0.0.0.0", "100.72.10.5", "192.168.1.20", "mac.local"].map(meshPairingIsLoopbackHost),
        ).toEqual([false, false, false, false]);
    });
});

describe("the order in which a joining node dials an invitation", () => {
    const macCode = meshPairingCandidates("0.0.0.0", mac);

    it("keeps the inviter's order when the joiner shares both the tailnet and the LAN", () => {
        expect(meshPairingDialOrder(macCode, windows)).toEqual(["100.72.10.5", "192.168.1.20"]);
        expect(meshPairingDialOrder(meshPairingCandidates("0.0.0.0", windows), mac)).toEqual([
            "100.101.102.103",
            "192.168.1.50",
        ]);
    });

    it("dials the LAN first when the joiner has no Tailscale, and still tries the rest", () => {
        expect(meshPairingDialOrder(macCode, laptop)).toEqual(["192.168.1.20", "100.72.10.5"]);
    });

    it("dials Tailscale first when the joiner is on another network", () => {
        expect(meshPairingDialOrder(macCode, remote)).toEqual(["100.72.10.5", "192.168.1.20"]);
        // Sharing nothing it can see, the joiner tries everything in the inviter's order.
        const nowhere = record({ eth0: [ipv4("10.9.9.9", "255.255.255.0", "52:54:00:aa:bb:cc")] });
        expect(meshPairingDialOrder(macCode, nowhere)).toEqual(["100.72.10.5", "192.168.1.20"]);
    });

    it("tries names and loopback as they come and dials no address twice", () => {
        expect(
            meshPairingDialOrder(
                ["100.72.10.5", "mac.tail1234.ts.net", "127.0.0.1", "192.168.1.20", "127.0.0.1"],
                laptop,
            ),
        ).toEqual(["mac.tail1234.ts.net", "127.0.0.1", "192.168.1.20", "100.72.10.5"]);
    });

    it("writes an address with its port, bracketing an IPv6 literal", () => {
        expect(meshPairingAddress("192.168.1.20", 24780)).toBe("192.168.1.20:24780");
        expect(meshPairingAddress("mac.local", 80)).toBe("mac.local:80");
        expect(meshPairingAddress("fd7a:115c:a1e0::1", 24780)).toBe("[fd7a:115c:a1e0::1]:24780");
    });
});

describe("the node ID an installation takes when it pairs without one", () => {
    it("is the display name as a label, kept apart by the installation identity", () => {
        expect(meshDefaultNodeId("Steve's Mac mini", "abcdefghijklmnopqrstuvwx")).toBe(
            "steve-s-mac-mini-stuvwx",
        );
        expect(meshDefaultNodeId("GAMING-PC", "a23456789012345678901234")).toBe("gaming-pc-901234");
        expect(meshDefaultNodeId("Café Zürich", "abcdefghijklmnopqrstuvwx")).toBe(
            "cafe-zurich-stuvwx",
        );
    });

    it("is always a valid node ID, whatever the name", () => {
        const valid = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
        for (const name of [
            "書斎",
            "🖥️",
            "",
            "---",
            "x".repeat(128),
            "a b".repeat(60),
            "Ünïcödé",
        ]) {
            const nodeId = meshDefaultNodeId(name, "abcdefghijklmnopqrstuvwx");
            expect(nodeId, name).toMatch(valid);
            expect(nodeId.endsWith("-stuvwx"), name).toBe(true);
        }
        expect(meshDefaultNodeId("書斎", "abcdefghijklmnopqrstuvwx")).toBe("node-stuvwx");
    });

    it("differs between two machines with the same name", () => {
        expect(meshDefaultNodeId("MacBook Pro", "a".repeat(18) + "111111")).not.toBe(
            meshDefaultNodeId("MacBook Pro", "a".repeat(18) + "222222"),
        );
    });
});
