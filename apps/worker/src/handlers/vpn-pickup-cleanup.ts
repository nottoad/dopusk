import type { AppConfig } from "@dopusk/config";
import { cleanUpVpnPickups, createOutbox, type WorkerScheduleRegistration } from "@dopusk/core";
import type { PgBoss } from "pg-boss";

export function createVpnPickupCleanupSchedule(
  config: AppConfig,
  boss: PgBoss,
): WorkerScheduleRegistration {
  const outbox = createOutbox({ boss, outboxConfig: config.outbox });
  return {
    name: "vpn.pickup_cleanup",
    cron: "* * * * *",
    handler: ({ db, clock }) => cleanUpVpnPickups(db, { clock, outbox }),
  };
}
