import os from "node:os";
import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";
import { meshInterfaceSchema } from "../../sources/mesh/index.js";
import {
    meshAdapterSignature,
    meshIsTailscaleAddress,
    meshOnSubnet,
    meshSubnetBroadcast,
    meshTailscaleAddresses,
    meshWakeInterfaces,
    type MeshOsInterfaces,
} from "../../sources/mesh/impl/meshInterfaces.js";
import { parsePhysicalAdapterMacs } from "../../sources/mesh/impl/meshPhysicalAdapters.js";

const ipv4 = (address: string, netmask: string, mac: string, internal = false) => ({
    address,
    netmask,
    family: "IPv4" as const,
    mac,
    internal,
    cidr: null,
});
const ipv6 = (address: string, mac: string, internal = false) => ({
    address,
    netmask: "ffff:ffff:ffff:ffff::",
    family: "IPv6" as const,
    mac,
    internal,
    cidr: null,
    scopeid: 1,
});
const ZERO = "00:00:00:00:00:00";

/**
 * A Windows desktop: one wired adapter on the LAN, a disconnected Wi-Fi adapter, and the
 * virtual adapters Hyper-V, WSL, and a VPN client add. Windows gives those real-looking MACs.
 */
const windows: MeshOsInterfaces = {
    Ethernet: [
        ipv6("fe80::1c2d:3e4f:5a6b:7c8d", "d8:bb:c1:12:34:56"),
        ipv4("192.168.1.50", "255.255.255.0", "d8:bb:c1:12:34:56"),
    ],
    "vEthernet (Default Switch)": [ipv4("172.28.112.1", "255.255.240.0", "00:15:5d:01:02:03")],
    "vEthernet (WSL (Hyper-V firewall))": [
        ipv4("172.20.48.1", "255.255.240.0", "00:15:5d:aa:bb:cc"),
    ],
    "OpenVPN TAP-Windows6": [ipv4("10.8.0.6", "255.255.255.252", "00:ff:5a:1b:2c:3d")],
    Tailscale: [ipv4("100.101.102.103", "255.255.255.255", ZERO)],
    "Loopback Pseudo-Interface 1": [ipv4("127.0.0.1", "255.0.0.0", ZERO, true)],
};
/** What `Get-NetAdapter -Physical | Select-Object Name,MacAddress` prints for that desktop. */
const windowsPhysical = JSON.stringify([
    { Name: "Ethernet", MacAddress: "D8-BB-C1-12-34-56" },
    { Name: "Wi-Fi", MacAddress: "F0-9E-4A-11-22-33" },
    { Name: "Bluetooth Network Connection", MacAddress: "F0-9E-4A-11-22-37" },
]);

/** A Mac on Wi-Fi with Tailscale and a second VPN: every `utun` has an all-zero MAC. */
const mac: MeshOsInterfaces = {
    lo0: [ipv4("127.0.0.1", "255.0.0.0", ZERO, true), ipv6("::1", ZERO, true)],
    en0: [
        ipv6("fe80::10a2:b3c4:d5e6:f708", "a4:83:e7:12:34:56"),
        ipv4("192.168.1.20", "255.255.255.0", "a4:83:e7:12:34:56"),
    ],
    awdl0: [ipv6("fe80::5c11:22ff:fe33:4455", "5e:11:22:33:44:55")],
    utun0: [ipv6("fe80::a1b2:c3d4:e5f6:0718", ZERO)],
    utun4: [ipv4("100.72.10.5", "255.255.255.255", ZERO)],
    utun6: [ipv4("10.7.0.2", "255.255.255.255", ZERO)],
};

describe("interfaces a magic packet can be aimed at", () => {
    it("keeps only the wired adapter of a Windows desktop once the physical adapters are known", () => {
        const physical = parsePhysicalAdapterMacs(windowsPhysical);
        expect(physical).toEqual(
            new Set(["d8:bb:c1:12:34:56", "f0:9e:4a:11:22:33", "f0:9e:4a:11:22:37"]),
        );
        expect(meshWakeInterfaces(windows, physical)).toEqual([
            {
                name: "Ethernet",
                address: "192.168.1.50",
                netmask: "255.255.255.0",
                broadcast: "192.168.1.255",
                mac: "d8:bb:c1:12:34:56",
            },
        ]);
        expect(meshTailscaleAddresses(windows)).toEqual(["100.101.102.103"]);
    });

    it("cannot tell Windows virtual adapters apart without the physical list, and says so by keeping them", () => {
        // This is the degraded answer when PowerShell fails: still no loopback or Tailscale.
        expect(meshWakeInterfaces(windows, undefined).map((entry) => entry.name)).toEqual([
            "Ethernet",
            "vEthernet (Default Switch)",
            "vEthernet (WSL (Hyper-V firewall))",
            "OpenVPN TAP-Windows6",
        ]);
        for (const unusable of ["", "not json", "{}", "[]", '[{"Name":"x","MacAddress":null}]'])
            expect(parsePhysicalAdapterMacs(unusable)).toBeUndefined();
    });

    it("keeps a Hyper-V external switch, which carries the LAN address under the physical adapter's MAC", () => {
        const bridged: MeshOsInterfaces = {
            Ethernet: [ipv6("fe80::1c2d:3e4f:5a6b:7c8d", "d8:bb:c1:12:34:56")],
            "vEthernet (External)": [ipv4("192.168.1.50", "255.255.255.0", "d8:bb:c1:12:34:56")],
            "vEthernet (Default Switch)": [
                ipv4("172.28.112.1", "255.255.240.0", "00:15:5d:01:02:03"),
            ],
        };
        expect(
            meshWakeInterfaces(bridged, parsePhysicalAdapterMacs(windowsPhysical)).map(
                (entry) => entry.name,
            ),
        ).toEqual(["vEthernet (External)"]);
    });

    it("drops an address in Tailscale's range even when its adapter has a real, physical MAC", () => {
        const routed: MeshOsInterfaces = {
            Ethernet: [ipv4("100.90.1.2", "255.192.0.0", "d8:bb:c1:12:34:56")],
        };
        expect(meshWakeInterfaces(routed, new Set(["d8:bb:c1:12:34:56"]))).toEqual([]);
        expect(meshTailscaleAddresses(routed)).toEqual(["100.90.1.2"]);
    });

    it("keeps only Wi-Fi on a Mac, where every tunnel reports an all-zero MAC", () => {
        expect(meshWakeInterfaces(mac)).toEqual([
            {
                name: "en0",
                address: "192.168.1.20",
                netmask: "255.255.255.0",
                broadcast: "192.168.1.255",
                mac: "a4:83:e7:12:34:56",
            },
        ]);
        expect(meshTailscaleAddresses(mac)).toEqual(["100.72.10.5"]);
    });

    it("reports the MAC the system reports now, so a rotated private Wi-Fi MAC replaces the old one", () => {
        const rotated: MeshOsInterfaces = {
            ...mac,
            en0: [ipv4("192.168.1.20", "255.255.255.0", "A6:83:E7:9A:BC:DE")],
        };
        expect(meshWakeInterfaces(rotated)[0]?.mac).toBe("a6:83:e7:9a:bc:de");
        // The adapters changed, which is what makes Windows read its physical list again.
        expect(meshAdapterSignature(rotated)).not.toBe(meshAdapterSignature(mac));
        expect(
            meshAdapterSignature({
                ...mac,
                en0: [ipv4("192.168.7.9", "255.255.255.0", "a4:83:e7:12:34:56")],
            }),
        ).toBe(meshAdapterSignature(mac));
    });

    it("holds the same rules for the interfaces of the machine running this test", () => {
        const real = os.networkInterfaces();
        const interfaces = meshWakeInterfaces(real);
        for (const entry of interfaces) {
            expect(Value.Check(meshInterfaceSchema, entry)).toBe(true);
            expect(entry.mac).not.toBe(ZERO);
            expect(meshIsTailscaleAddress(entry.address)).toBe(false);
            expect(entry.broadcast).toBe(meshSubnetBroadcast(entry.address, entry.netmask));
            expect(real[entry.name]?.some((raw) => raw.address === entry.address)).toBe(true);
            expect(real[entry.name]?.every((raw) => raw.internal)).toBe(false);
        }
        expect(meshTailscaleAddresses(real).every(meshIsTailscaleAddress)).toBe(true);
    });
});

describe("subnet arithmetic", () => {
    it("computes the subnet broadcast address as address | ~netmask", () => {
        expect(meshSubnetBroadcast("192.168.1.20", "255.255.255.0")).toBe("192.168.1.255");
        expect(meshSubnetBroadcast("172.28.112.1", "255.255.240.0")).toBe("172.28.127.255");
        expect(meshSubnetBroadcast("10.8.0.6", "255.255.255.252")).toBe("10.8.0.7");
        expect(meshSubnetBroadcast("10.1.2.3", "255.0.0.0")).toBe("10.255.255.255");
        expect(meshSubnetBroadcast("203.0.113.200", "255.255.255.128")).toBe("203.0.113.255");
        expect(meshSubnetBroadcast("192.168.1.256", "255.255.255.0")).toBeUndefined();
        expect(meshSubnetBroadcast("192.168.1.2", "ffff:ff00::")).toBeUndefined();
    });

    it("recognizes exactly 100.64.0.0/10 as Tailscale's range", () => {
        expect(meshIsTailscaleAddress("100.63.255.255")).toBe(false);
        expect(meshIsTailscaleAddress("100.64.0.0")).toBe(true);
        expect(meshIsTailscaleAddress("100.101.102.103")).toBe(true);
        expect(meshIsTailscaleAddress("100.127.255.255")).toBe(true);
        expect(meshIsTailscaleAddress("100.128.0.0")).toBe(false);
        expect(meshIsTailscaleAddress("10.64.0.1")).toBe(false);
    });

    it("places an address on a segment by the sending interface's own netmask", () => {
        const lan = { address: "192.168.1.20", netmask: "255.255.255.0" };
        expect(meshOnSubnet(lan, "192.168.1.77")).toBe(true);
        expect(meshOnSubnet(lan, "192.168.2.77")).toBe(false);
        expect(
            meshOnSubnet({ address: "172.28.112.1", netmask: "255.255.240.0" }, "172.28.127.9"),
        ).toBe(true);
        expect(
            meshOnSubnet({ address: "172.28.112.1", netmask: "255.255.240.0" }, "172.28.128.9"),
        ).toBe(false);
        // High addresses exercise the sign bit of 32-bit arithmetic.
        expect(
            meshOnSubnet({ address: "203.0.113.5", netmask: "255.255.255.0" }, "203.0.113.20"),
        ).toBe(true);
        expect(meshOnSubnet(lan, "not-an-address")).toBe(false);
    });
});
