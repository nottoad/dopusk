import type { Clock, WorkerLogger, WorkerScheduleRegistration } from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";

export const RECERTIFICATION_SCHEDULE = "recertification.check";
export const RECERTIFICATION_CRON = "0 3 * * *";

// TEMP(Part 2: wire core/index.ts before merge to main, #19): `@dopusk/core` does not export the
// recertification module yet, so the use case is injected instead of imported from the package.
export type RecertificationCheck = (
  db: DopuskDatabase,
  options: { clock: Clock; logger?: WorkerLogger; secretValues?: readonly string[] },
) => Promise<unknown>;

export interface RecertificationScheduleDeps {
  runRecertificationCheck: RecertificationCheck;
  logger?: WorkerLogger;
  secretValues?: readonly string[];
}

export function createRecertificationSchedule(
  deps: RecertificationScheduleDeps,
): WorkerScheduleRegistration {
  return {
    name: RECERTIFICATION_SCHEDULE,
    cron: RECERTIFICATION_CRON,
    handler: async (ctx) => {
      await deps.runRecertificationCheck(ctx.db, {
        clock: ctx.clock,
        logger: deps.logger,
        secretValues: deps.secretValues,
      });
    },
  };
}
