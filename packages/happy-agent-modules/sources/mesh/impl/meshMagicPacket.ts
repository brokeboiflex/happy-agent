import { createSocket } from "node:dgram";
import { Value } from "@sinclair/typebox/value";
import {
    meshMacSchema,
    type MeshInterface,
    type MeshWakePacket,
    type MeshWakeTarget,
} from "../MeshNode.js";
import { meshOnSubnet } from "./meshInterfaces.js";

/** The discard port. Network cards match the packet's payload, never its port. */
export const MESH_WAKE_PORT = 9;
const LIMITED_BROADCAST = "255.255.255.255";

export interface MeshMagicPacketDestination {
    readonly address: string;
    readonly port: number;
}

/** One transmission: which local interface sends a packet for which MAC, and where to. */
export interface MeshWakeTransmission {
    readonly interface: string;
    /** The local address the socket binds, which selects the interface the packet leaves by. */
    readonly address: string;
    readonly mac: string;
    readonly destinations: readonly MeshMagicPacketDestination[];
}

/** Six `0xFF` bytes, then the MAC address sixteen times: 102 bytes. */
export function meshMagicPacket(mac: string): Buffer {
    const normalized = mac.toLowerCase();
    if (!Value.Check(meshMacSchema, normalized)) throw new Error("The MAC address is invalid.");
    const address = normalized.split(":").map((byte) => Number.parseInt(byte, 16));
    const packet = Buffer.alloc(6 + 16 * 6, 0xff);
    for (let copy = 0; copy < 16; copy++) packet.set(address, 6 + copy * 6);
    return packet;
}

/**
 * Send one magic packet to each destination from a UDP socket bound to `address`. Binding to
 * the interface's own address is what makes a broadcast leave by that interface on a machine
 * with several. Broadcasting is enabled only once the socket is bound, as the platform
 * requires. Resolves with the destinations that were written; rejects when none could be.
 */
export async function meshMagicPacketSend(
    transmission: Pick<MeshWakeTransmission, "address" | "mac" | "destinations">,
): Promise<MeshMagicPacketDestination[]> {
    const packet = meshMagicPacket(transmission.mac);
    const socket = createSocket({ type: "udp4" });
    try {
        await new Promise<void>((resolve, reject) => {
            socket.once("error", reject);
            socket.bind(0, transmission.address, () => {
                socket.off("error", reject);
                resolve();
            });
        });
        // A later asynchronous socket fault has no listener waiting for it.
        socket.on("error", () => undefined);
        socket.setBroadcast(true);
        const sent: MeshMagicPacketDestination[] = [];
        let failure: unknown;
        for (const destination of transmission.destinations) {
            try {
                await new Promise<void>((resolve, reject) => {
                    socket.send(packet, destination.port, destination.address, (error) => {
                        if (error) reject(error);
                        else resolve();
                    });
                });
                sent.push(destination);
            } catch (error) {
                failure = error;
            }
        }
        if (sent.length === 0)
            throw failure instanceof Error ? failure : new Error("No magic packet was sent.");
        return sent;
    } finally {
        await new Promise<void>((resolve) => {
            try {
                socket.close(() => resolve());
            } catch {
                resolve();
            }
        });
    }
}

/**
 * The transmissions this node makes for a sleeping node's interfaces: one from each local
 * interface on a target's subnet, to that subnet's broadcast address and to the limited
 * broadcast address. Empty when this node shares no subnet with any target.
 */
export function meshWakePlan(
    local: readonly MeshInterface[],
    targets: readonly MeshWakeTarget[],
    port: number = MESH_WAKE_PORT,
): MeshWakeTransmission[] {
    const plan: MeshWakeTransmission[] = [];
    for (const target of targets) {
        for (const candidate of local) {
            if (!meshOnSubnet(candidate, target.address)) continue;
            if (
                plan.some(
                    (known) => known.address === candidate.address && known.mac === target.mac,
                )
            )
                continue;
            plan.push({
                interface: candidate.name,
                address: candidate.address,
                mac: target.mac,
                destinations: [
                    { address: candidate.broadcast, port },
                    { address: LIMITED_BROADCAST, port },
                ],
            });
        }
    }
    return plan;
}

/** Carry out a plan. A transmission the operating system refuses is reported, never thrown. */
export async function meshWakeTransmit(
    plan: readonly MeshWakeTransmission[],
    send: typeof meshMagicPacketSend = meshMagicPacketSend,
): Promise<MeshWakePacket[]> {
    const packets: MeshWakePacket[] = [];
    for (const transmission of plan) {
        const packet = {
            interface: transmission.interface,
            address: transmission.address,
            mac: transmission.mac,
        };
        try {
            const sent = await send(transmission);
            packets.push({
                ...packet,
                destinations: sent.map(({ address, port }) => `${address}:${String(port)}`),
            });
        } catch (error) {
            packets.push({
                ...packet,
                destinations: [],
                error: (error instanceof Error
                    ? error.message
                    : "The packet could not be sent."
                ).slice(0, 256),
            });
        }
    }
    return packets;
}
