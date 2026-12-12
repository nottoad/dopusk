import type { AppConfig } from "@dopusk/config";
import {
  createOutbox,
  type ExpiryRunResult,
  expireGrants,
  type WorkerLogger,
  type WorkerScheduleRegistration,
} from "@dopusk/core";
import { createNotifier } from "@dopusk/notify";
import type { PgBoss } from "pg-boss";
import { intervalMsToCron } from "./snapshot";

export const EXPIRY_SCHEDULE = "grants.expire";

export interface ExpiryScheduleDeps {
  config: AppConfig;
  boss: PgBoss;
  secretValues?: readonly string[];
  logger?: WorkerLogger;
  onRun?: (result: ExpiryRunResult) => Promise<void> | void;
}

export function createExpirySchedule(deps: ExpiryScheduleDeps): WorkerScheduleRegistration {
  const outbox = createOutbox({ boss: deps.boss, outboxConfig: deps.config.outbox });
  const notifier = createNotifier({
    boss: deps.boss,
    config: deps.config,
    outboxConfig: deps.config.outbox,
  });
  return {
    name: EXPIRY_SCHEDULE,
    cron: intervalMsToCron(deps.config.lifecycle.expiryEvery),
    handler: async (ctx) => {
      const result = await expireGrants(ctx.db, {
        clock: ctx.clock,
        outbox,
        reconcileConfig: deps.config,
        logger: deps.logger,
        secretValues: deps.secretValues,
        notify: (trx, event) => notifier.notify(trx, event),
        systems: deps.config.systems,
      });
      await deps.onRun?.(result);
    },
  };
}
