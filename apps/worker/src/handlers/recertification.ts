import {
  runRecertificationCheck,
  type WorkerLogger,
  type WorkerScheduleRegistration,
} from "@dopusk/core";

export const RECERTIFICATION_SCHEDULE = "recertification.check";
export const RECERTIFICATION_CRON = "0 3 * * *";

export interface RecertificationScheduleDeps {
  logger?: WorkerLogger;
  secretValues?: readonly string[];
}

export function createRecertificationSchedule(
  deps: RecertificationScheduleDeps = {},
): WorkerScheduleRegistration {
  return {
    name: RECERTIFICATION_SCHEDULE,
    cron: RECERTIFICATION_CRON,
    handler: async (ctx) => {
      await runRecertificationCheck(ctx.db, {
        clock: ctx.clock,
        logger: deps.logger,
        secretValues: deps.secretValues,
      });
    },
  };
}
