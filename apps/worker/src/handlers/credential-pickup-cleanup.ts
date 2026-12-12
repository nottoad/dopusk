import { cleanUpCredentialPickups, type WorkerScheduleRegistration } from "@dopusk/core";

export function createCredentialPickupCleanupSchedule(): WorkerScheduleRegistration {
  return {
    name: "service_credentials.pickup_cleanup",
    cron: "* * * * *",
    handler: async ({ db, clock }) => {
      await cleanUpCredentialPickups(db, { clock });
    },
  };
}
