import { agentDatabaseRows, agentDatabaseRun } from "@slopus/happy-agent-base";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { Context } from "@steve.kite/stdlib";
import { sql } from "drizzle-orm";

import {
    mobilePhoneComputerSchema,
    type MobileOwner,
    type MobilePhoneComputer,
    type MobilePhoneLink,
    type MobilePhoneReport,
} from "../MobileConnector.js";
import { MOBILE_DEVICES_TABLE, MOBILE_PHONE_REPORTS_TABLE } from "../MobileConnectorMigrations.js";

const computersArraySchema = Type.Array(mobilePhoneComputerSchema, { maxItems: 100 });
const MAX_MESH_PHONES = 64;

export async function saveMobilePhoneReport(
    ctx: Context,
    deviceId: string,
    report: MobilePhoneReport,
    updatedAt: number,
): Promise<void> {
    await agentDatabaseRun(
        ctx.db,
        sql`INSERT INTO ${sql.raw(MOBILE_PHONE_REPORTS_TABLE)}
            (device_id, phone_id, name, platform, computers_json, updated_at)
            VALUES (
                ${deviceId},
                ${report.phoneId},
                ${report.name},
                ${report.platform},
                ${JSON.stringify(report.computers)},
                ${updatedAt}
            )
            ON CONFLICT(device_id) DO UPDATE SET
                phone_id = excluded.phone_id,
                name = excluded.name,
                platform = excluded.platform,
                computers_json = excluded.computers_json,
                updated_at = excluded.updated_at`,
    );
}

export async function deleteMobilePhoneReport(ctx: Context, deviceId: string): Promise<void> {
    await agentDatabaseRun(
        ctx.db,
        sql`DELETE FROM ${sql.raw(MOBILE_PHONE_REPORTS_TABLE)} WHERE device_id = ${deviceId}`,
    );
}

export async function mobileDeviceExists(
    ctx: Context,
    owner: MobileOwner,
    deviceId: string,
): Promise<boolean> {
    const rows = await agentDatabaseRows<{ id: string }>(
        ctx.db,
        sql`SELECT id FROM ${sql.raw(MOBILE_DEVICES_TABLE)}
            WHERE owner_id = ${owner} AND id = ${deviceId}`,
    );
    return rows.length > 0;
}

/** Paired phones of `owner` merged with any self-report each phone sent, oldest first. */
export async function queryMobilePhoneLinks(
    ctx: Context,
    owner: MobileOwner,
): Promise<MobilePhoneLink[]> {
    const rows = await agentDatabaseRows<{
        id: string;
        device_name: string;
        device_platform: string;
        phone_id: string | null;
        report_name: string | null;
        report_platform: string | null;
        computers_json: string | null;
    }>(
        ctx.db,
        sql`SELECT
                d.id AS id,
                d.name AS device_name,
                d.platform AS device_platform,
                r.phone_id AS phone_id,
                r.name AS report_name,
                r.platform AS report_platform,
                r.computers_json AS computers_json
            FROM ${sql.raw(MOBILE_DEVICES_TABLE)} d
            LEFT JOIN ${sql.raw(MOBILE_PHONE_REPORTS_TABLE)} r ON r.device_id = d.id
            WHERE d.owner_id = ${owner}
            ORDER BY d.created_at, d.id
            LIMIT ${MAX_MESH_PHONES}`,
    );
    return rows.map((row) => {
        let computers: MobilePhoneComputer[] = [];
        if (row.computers_json !== null) {
            try {
                const parsed: unknown = JSON.parse(row.computers_json);
                if (Value.Check(computersArraySchema, parsed)) computers = parsed;
            } catch {
                computers = [];
            }
        }
        return {
            deviceId: row.id,
            phoneId: row.phone_id,
            name: row.report_name ?? row.device_name,
            platform: row.report_platform ?? row.device_platform,
            computers,
        };
    });
}
