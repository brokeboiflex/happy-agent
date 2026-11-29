import { defineAgentTool } from "@slopus/happy-agent-base";
import { Type } from "@sinclair/typebox";
import { peerNodeIdSchema } from "../../config/index.js";
import type { MeshModule } from "../MeshModule.js";
import {
    meshInvitationCreatedSchema,
    meshNodeRemovalSchema,
    meshPairingAcceptedSchema,
} from "../MeshPairingProtocol.js";

/**
 * The tools that add and remove a device, offered only to an active admin bot. Authority is
 * checked again when each one runs, as the peer administration tools do. None is transactional:
 * each waits for settings that are applied only after its own writes commit.
 */
export function meshPairingTools(module: MeshModule, agentId: string) {
    const toLLM = (result: unknown) => [{ type: "text" as const, text: JSON.stringify(result) }];
    const requireAdministrator = async (ctx: Parameters<MeshModule["administrator"]>[0]) => {
        if (!(await module.administrator(ctx, agentId)))
            throw new Error("Only an active admin bot can pair or remove devices.");
    };
    return [
        defineAgentTool({
            name: "create_node_invitation",
            defer: true,
            capabilities: ["Invite another of the person's devices to join this one's mesh."],
            searchKeywords: [
                "add device",
                "pair device",
                "pairing code",
                "invite node",
                "connect another computer",
            ],
            description:
                "Create a one-time pairing code that lets another Happy Agent installation join this one. Give the code to the person exactly as returned; they paste it on the other device, or its admin bot passes it to accept_node_invitation there. The code is a secret for the ten minutes it is valid and joins exactly one device. Creating it turns peer messaging on and opens this installation's peer listener to its network and Tailscale addresses, unless the person bound the listener to an address of their own in happy.toml. The result lists the addresses the other device will try; loopbackOnly=true means only this same computer can use the code. Only active admin bots may use this tool.",
            parameters: Type.Object({}, { additionalProperties: false }),
            returnType: meshInvitationCreatedSchema,
            durable: false,
            requiresAutoOrFullAccess: true,
            shouldReviewInAutoMode: () => true,
            shouldRunInFullAccessInAutoMode: () => true,
            describeAutoPermissionAction: () =>
                "opening this machine's peer listener to its local network and Tailscale addresses and creating a one-time code that lets one other installation join as a peer",
            execute: async (ctx) => {
                await requireAdministrator(ctx);
                return await module.createInvitation(ctx);
            },
            toLLM,
        }),
        defineAgentTool({
            name: "accept_node_invitation",
            defer: true,
            capabilities: ["Join another of the person's devices with a pairing code from it."],
            searchKeywords: [
                "pair with code",
                "join device",
                "accept invitation",
                "pairing code",
                "connect to my other computer",
            ],
            description:
                "Join the installation that created a pairing code. Pass the code exactly as the person gave it. This installation tries the addresses in the code, proves to the other device that it holds the code without sending it, and saves a long-lived pair token on both sides; the link then comes up by itself and survives restarts. The result names the node that was joined and whether the link is already online. A code that is expired, cancelled, already used, or not reachable from this network is refused with the reason. Only active admin bots may use this tool.",
            parameters: Type.Object(
                { code: Type.String({ minLength: 1, maxLength: 1024 }) },
                { additionalProperties: false },
            ),
            returnType: meshPairingAcceptedSchema,
            durable: false,
            requiresAutoOrFullAccess: true,
            shouldReviewInAutoMode: () => true,
            shouldRunInFullAccessInAutoMode: () => true,
            describeAutoPermissionAction: () =>
                "contacting another installation on the network with a pairing code, saving a shared credential in private machine settings, and granting that installation agent-message and mesh authority here",
            execute: async (ctx, args) => {
                await requireAdministrator(ctx);
                return await module.acceptInvitation(ctx, args.code);
            },
            toLLM,
        }),
        defineAgentTool({
            name: "remove_node",
            defer: true,
            capabilities: ["Remove a paired device from this installation's mesh."],
            searchKeywords: ["remove device", "unpair", "forget node", "disconnect computer"],
            description:
                "Forget a peer node: delete it from this installation's own settings, close its link, and ask the other installation to forget this one too. peerForgot=false means the other side could not be told, usually because it is offline, and still lists this device until it is removed there. A node the person wrote in happy.toml cannot be removed with this tool; say so and tell them to edit that file. Use list_nodes for the node IDs. Only active admin bots may use this tool.",
            parameters: Type.Object({ node_id: peerNodeIdSchema }, { additionalProperties: false }),
            returnType: meshNodeRemovalSchema,
            durable: false,
            requiresAutoOrFullAccess: true,
            shouldReviewInAutoMode: () => true,
            shouldRunInFullAccessInAutoMode: () => true,
            describeAutoPermissionAction: (args) =>
                `revoking node ${args.node_id} in private machine settings and asking that installation to revoke this one`,
            execute: async (ctx, args) => {
                await requireAdministrator(ctx);
                return await module.removeNode(ctx, args.node_id);
            },
            toLLM,
        }),
    ];
}
