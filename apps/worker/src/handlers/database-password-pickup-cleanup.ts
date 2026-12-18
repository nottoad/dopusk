import { cleanUpDatabasePasswordPickups, type WorkerScheduleRegistration } from "@dopusk/core";

export function createDatabasePasswordPickupCleanupSchedule(): WorkerScheduleRegistration {
  return {
    name: "database_password.pickup_cleanup",
    cron: "* * * * *",
    handler: async ({ db, clock }) => {
      await cleanUpDatabasePasswordPickups(db, { clock });
    },
  };
}
