import { createSocket, type Socket } from "node:dgram";
import { afterEach, describe, expect, it } from "vitest";
import type { MeshInterface } from "../../sources/mesh/index.js";
import {
    MESH_WAKE_PORT,
    meshMagicPacket,
    meshMagicPacketSend,
    meshWakePlan,
    meshWakeTransmit,
} from "../../sources/mesh/impl/meshMagicPacket.js";

const sockets: Socket[] = [];
afterEach(async () => {
    for (const socket of sockets.splice(0))
        await new Promise<void>((resolve) => socket.close(() => resolve()));
});

/** A UDP listener on loopback only; nothing in these tests leaves this machine. */
async function loopbackListener(): Promise<{ port: number; received: Buffer[] }> {
    const socket = createSocket("udp4");
    sockets.push(socket);
    const received: Buffer[] = [];
    socket.on("message", (data) => received.push(data));
    await new Promise<void>((resolve, reject) => {
        socket.once("error", reject);
        socket.bind(0, "127.0.0.1", resolve);
    });
    return { port: socket.address().port, received };
}
async function until(check: () => boolean): Promise<void> {
    const deadline = Date.now() + 5000;
    while (!check()) {
        if (Date.now() > deadline) throw new Error("The datagram never arrived.");
        await new Promise((resolve) => setImmediate(resolve));
    }
}

const en0: MeshInterface = {
    name: "en0",
    address: "192.168.1.20",
    netmask: "255.255.255.0",
    broadcast: "192.168.1.255",
    mac: "a4:83:e7:12:34:56",
};
const en7: MeshInterface = {
    name: "en7",
    address: "10.0.4.9",
    netmask: "255.255.252.0",
    broadcast: "10.0.7.255",
    mac: "a4:83:e7:12:34:99",
};

describe("the magic packet", () => {
    it("is six 0xFF bytes followed by the MAC address sixteen times, 102 bytes in all", () => {
        const packet = meshMagicPacket("d8:bb:c1:12:34:56");
        expect(packet).toHaveLength(102);
        expect([...packet.subarray(0, 6)]).toEqual([0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
        const address = [0xd8, 0xbb, 0xc1, 0x12, 0x34, 0x56];
        for (let copy = 0; copy < 16; copy++)
            expect([...packet.subarray(6 + copy * 6, 12 + copy * 6)]).toEqual(address);
        expect(meshMagicPacket("D8:BB:C1:12:34:56").equals(packet)).toBe(true);
    });

    it("refuses anything that is not a colon-separated MAC address", () => {
        for (const invalid of ["", "d8-bb-c1-12-34-56", "d8:bb:c1:12:34", "d8:bb:c1:12:34:5g"])
            expect(() => meshMagicPacket(invalid)).toThrow("MAC address is invalid");
    });
});

describe("planning who sends from where", () => {
    it("sends from the one interface on the target's subnet, to its broadcast and the limited broadcast, on port 9", () => {
        expect(
            meshWakePlan(
                [en0, en7],
                [{ mac: "d8:bb:c1:12:34:56", address: "192.168.1.50", netmask: "255.255.255.0" }],
            ),
        ).toEqual([
            {
                interface: "en0",
                address: "192.168.1.20",
                mac: "d8:bb:c1:12:34:56",
                destinations: [
                    { address: "192.168.1.255", port: MESH_WAKE_PORT },
                    { address: "255.255.255.255", port: MESH_WAKE_PORT },
                ],
            },
        ]);
        expect(MESH_WAKE_PORT).toBe(9);
    });

    it("plans nothing for a target on a subnet this node does not share", () => {
        expect(
            meshWakePlan(
                [en0, en7],
                [{ mac: "d8:bb:c1:12:34:56", address: "203.0.113.20", netmask: "255.255.255.0" }],
            ),
        ).toEqual([]);
    });

    it("aims at each of the target's interfaces and uses the sender's own netmask for the segment", () => {
        const plan = meshWakePlan(
            [en0, en7],
            [
                { mac: "d8:bb:c1:12:34:56", address: "192.168.1.50", netmask: "255.255.255.0" },
                { mac: "f0:9e:4a:11:22:33", address: "192.168.1.51", netmask: "255.255.255.0" },
                // The target believes it is on a /24; this node's /22 reaches it all the same.
                { mac: "f0:9e:4a:11:22:44", address: "10.0.6.2", netmask: "255.255.255.0" },
            ],
        );
        expect(
            plan.map((send) => [send.interface, send.mac, send.destinations[0]?.address]),
        ).toEqual([
            ["en0", "d8:bb:c1:12:34:56", "192.168.1.255"],
            ["en0", "f0:9e:4a:11:22:33", "192.168.1.255"],
            ["en7", "f0:9e:4a:11:22:44", "10.0.7.255"],
        ]);
    });
});

describe("sending", () => {
    it("delivers the 102 bytes from a socket bound to the chosen address", async () => {
        const listener = await loopbackListener();
        const sent = await meshMagicPacketSend({
            address: "127.0.0.1",
            mac: "d8:bb:c1:12:34:56",
            destinations: [{ address: "127.0.0.1", port: listener.port }],
        });
        expect(sent).toEqual([{ address: "127.0.0.1", port: listener.port }]);
        await until(() => listener.received.length === 1);
        expect(listener.received[0]!.equals(meshMagicPacket("d8:bb:c1:12:34:56"))).toBe(true);
    });

    it("carries out a plan and reports each packet with where it went", async () => {
        const first = await loopbackListener();
        const second = await loopbackListener();
        const packets = await meshWakeTransmit([
            {
                interface: "lo0",
                address: "127.0.0.1",
                mac: "d8:bb:c1:12:34:56",
                destinations: [
                    { address: "127.0.0.1", port: first.port },
                    { address: "127.0.0.1", port: second.port },
                ],
            },
        ]);
        expect(packets).toEqual([
            {
                interface: "lo0",
                address: "127.0.0.1",
                mac: "d8:bb:c1:12:34:56",
                destinations: [
                    `127.0.0.1:${String(first.port)}`,
                    `127.0.0.1:${String(second.port)}`,
                ],
            },
        ]);
        await until(() => first.received.length === 1 && second.received.length === 1);
        expect(second.received[0]).toHaveLength(102);
    });

    it("reports a transmission the operating system refuses instead of throwing", async () => {
        // 192.0.2.1 is a documentation address no interface here owns, so the bind fails.
        const packets = await meshWakeTransmit([
            {
                interface: "en9",
                address: "192.0.2.1",
                mac: "d8:bb:c1:12:34:56",
                destinations: [{ address: "192.0.2.255", port: MESH_WAKE_PORT }],
            },
        ]);
        expect(packets).toHaveLength(1);
        expect(packets[0]).toMatchObject({ interface: "en9", destinations: [] });
        expect(packets[0]!.error).toBeTypeOf("string");
    });
});
