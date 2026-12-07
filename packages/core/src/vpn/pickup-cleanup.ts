import type { DopuskDatabase } from "@dopusk/db";
import type { Clock } from "../clock";
import type { OutboxService } from "../outbox";

export const VPN_PICKUP_TTL_MS = 5 * 60_000;

export async function cleanUpVpnPickups(
  db: DopuskDatabase,
  { clock, outbox }: { clock: Clock; outbox: OutboxService },
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const now = clock.now();
    const cutoff = new Date(now.getTime() - VPN_PICKUP_TTL_MS);
    const stale = trx
      .selectFrom("vpn_device")
      .where("origin", "=", "browser")
      .where("delivered_at", "is", null)
      .where("revoked_at", "is", null)
      .where("created_at", "<=", cutoff);
    const expired = trx
      .selectFrom("vpn_profile_pickup")
      .innerJoin("vpn_device", "vpn_device.id", "vpn_profile_pickup.device_id")
      .where("vpn_profile_pickup.expires_at", "<=", now);

    const grants = await trx
      .selectFrom("access_grant")
      .select("id")
      .where(({ eb, or }) =>
        or([
          eb("id", "in", stale.select("grant_id")),
          eb("id", "in", expired.select("vpn_device.grant_id")),
        ]),
      )
      .orderBy("id")
      .forNoKeyUpdate()
      .skipLocked()
      .execute();

    if (grants.length === 0) return;
    const grantIds = grants.map(({ id }) => id);
    await trx
      .deleteFrom("vpn_profile_pickup")
      .where(
        "device_id",
        "in",
        expired.where("vpn_device.grant_id", "in", grantIds).select("vpn_profile_pickup.device_id"),
      )
      .execute();

    const devices = await trx
      .updateTable("vpn_device")
      .set({ revoked_at: now })
      .where("id", "in", stale.select("id"))
      .where("grant_id", "in", grantIds)
      .where("delivered_at", "is", null)
      .where("revoked_at", "is", null)
      .returning(["id", "grant_id"])
      .execute();
    for (const device of devices) {
      await outbox.enqueue(trx, {
        operation: "sync_grant",
        grantId: device.grant_id,
        idempotencyKey: `sync_grant:${device.grant_id}:vpn_device:${device.id}`,
      });
    }
  });
}
