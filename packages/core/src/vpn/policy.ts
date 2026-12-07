import type { DB } from "@dopusk/db";
import type { Transaction } from "kysely";

export function vpnGrantIsActive(grant: { status: string; expires_at: Date | null }, now: Date) {
  return grant.status === "active" && (grant.expires_at === null || grant.expires_at > now);
}

export async function activeVpnDeviceCount(
  trx: Transaction<DB>,
  personId: string,
  systemId: string,
  endpoint: string,
): Promise<number> {
  const { count } = await trx
    .selectFrom("vpn_device")
    .select((eb) => eb.fn.countAll().as("count"))
    .where("person_id", "=", personId)
    .where("system_id", "=", systemId)
    .where("endpoint", "=", endpoint)
    .where("revoked_at", "is", null)
    .executeTakeFirstOrThrow();
  return Number(count);
}
