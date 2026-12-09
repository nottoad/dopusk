import type { AppConfig, SystemConfig } from "@dopusk/config";
import type { ConnectorSchema, ConnectorSchemaMap } from "@dopusk/connector-kit";
import {
  createOutbox,
  executeScheduledOffboarding,
  getConnectorSchema,
  type OutboxOperation,
  type OutboxOperationRegistration,
  type OutboxRegistry,
  type OutboxTaskFor,
  recalculateOffboardingStatus,
  runOffboardingSweep,
  type WorkerLogger,
  type WorkerScheduleRegistration,
} from "@dopusk/core";
import { type JsonValue, OFFBOARDING_EXECUTE_QUEUE } from "@dopusk/db";
import { createNotifier } from "@dopusk/notify";
import type { PgBoss } from "pg-boss";

export interface OffboardingHandlerDeps {
  config: AppConfig;
  boss: PgBoss;
  onOffboardingDuration?: (durationSeconds: number) => void;
}

export function wrapRegistryWithOffboardingHooks(
  base: OutboxRegistry,
  deps: OffboardingHandlerDeps,
): OutboxRegistry {
  const notifier = createNotifier({
    boss: deps.boss,
    config: deps.config,
    outboxConfig: deps.config.outbox,
  });

  const recalculateOptions = () => ({
    notify: (
      trx: Parameters<typeof notifier.notify>[0],
      event: Parameters<typeof notifier.notify>[1],
    ) => notifier.notify(trx, event),
    onOffboardingDuration: deps.onOffboardingDuration,
  });

  const wrapped: OutboxRegistry = {
    register<Op extends OutboxOperation>(
      operation: Op,
      registration: OutboxOperationRegistration<Op>,
    ): OutboxRegistry {
      if (operation === "disable_account") {
        const reg = registration as OutboxOperationRegistration<"disable_account">;
        const hooked: OutboxOperationRegistration<"disable_account"> = {
          execute: async (
            task: OutboxTaskFor<"disable_account">,
            ctx,
          ): Promise<JsonValue | undefined> =>
            (await reg.execute(task, ctx)) as JsonValue | undefined,
          onSuccess: async (trx, task: OutboxTaskFor<"disable_account">, ctx) => {
            await reg.onSuccess?.(trx, task, ctx);
            await recalculateOffboardingStatus(
              trx,
              task.personId,
              ctx.clock.now(),
              recalculateOptions(),
            );
          },
          onFailure: async (trx, task: OutboxTaskFor<"disable_account">, error, ctx) => {
            await reg.onFailure?.(trx, task, error, ctx);
            await recalculateOffboardingStatus(
              trx,
              task.personId,
              ctx.clock.now(),
              recalculateOptions(),
            );
          },
        };
        base.register(operation, hooked as OutboxOperationRegistration<Op>);
        return wrapped;
      }

      if (operation === "sync_grant") {
        const reg = registration as OutboxOperationRegistration<"sync_grant">;
        const hooked: OutboxOperationRegistration<"sync_grant"> = {
          execute: async (task: OutboxTaskFor<"sync_grant">, ctx): Promise<JsonValue | undefined> =>
            (await reg.execute(task, ctx)) as JsonValue | undefined,
          onSuccess: async (trx, task: OutboxTaskFor<"sync_grant">, ctx) => {
            await reg.onSuccess?.(trx, task, ctx);
            const grant = await trx
              .selectFrom("access_grant")
              .select(["person_id", "status"])
              .where("id", "=", task.grantId)
              .executeTakeFirst();
            if (grant && grant.status === "revoked") {
              await recalculateOffboardingStatus(
                trx,
                grant.person_id,
                ctx.clock.now(),
                recalculateOptions(),
              );
            }
          },
          onFailure: async (trx, task: OutboxTaskFor<"sync_grant">, error, ctx) => {
            await reg.onFailure?.(trx, task, error, ctx);
            const grant = await trx
              .selectFrom("access_grant")
              .select(["person_id", "status"])
              .where("id", "=", task.grantId)
              .executeTakeFirst();
            if (grant && grant.status === "revoking") {
              await recalculateOffboardingStatus(
                trx,
                grant.person_id,
                ctx.clock.now(),
                recalculateOptions(),
              );
            }
          },
        };
        base.register(operation, hooked as OutboxOperationRegistration<Op>);
        return wrapped;
      }

      base.register(operation, registration);
      return wrapped;
    },
    has: (operation) => base.has(operation),
    operations: () => base.operations(),
    getInternal: (operation) => base.getInternal(operation),
  };

  return wrapped;
}

export const OFFBOARDING_EXECUTE_SCHEDULE = OFFBOARDING_EXECUTE_QUEUE;
export const OFFBOARDING_EXECUTE_CRON = "* * * * *";

interface ExecuteJob {
  planId: number;
  effectiveAt: Date;
}

function parseExecuteJob(data: unknown): ExecuteJob | undefined {
  if (
    typeof data !== "object" ||
    data === null ||
    !("planId" in data) ||
    !("effectiveAt" in data)
  ) {
    return undefined;
  }
  const { planId, effectiveAt } = data;
  if (typeof planId !== "number" || !Number.isSafeInteger(planId) || planId <= 0) {
    return undefined;
  }
  if (typeof effectiveAt !== "string") {
    return undefined;
  }
  const at = new Date(effectiveAt);
  return Number.isNaN(at.getTime()) ? undefined : { planId, effectiveAt: at };
}

export interface OffboardingExecuteScheduleDeps {
  config: AppConfig;
  boss: PgBoss;
  secretValues?: readonly string[];
  logger?: WorkerLogger;
}

// A connection its connector rejects is reported where it is used. Building the schedule must not
// fail the worker start over it, so offboarding falls back to the connector's static schema.
function schemaOf(system: SystemConfig): ConnectorSchema | undefined {
  try {
    return getConnectorSchema(system.type, system.connection);
  } catch {
    return getConnectorSchema(system.type);
  }
}

function buildConnectorSchemaMap(systems: readonly SystemConfig[]): ConnectorSchemaMap {
  const entries: [string, ConnectorSchema][] = [];
  for (const system of systems) {
    const schema = schemaOf(system);
    if (schema) {
      entries.push([system.code, schema]);
    }
  }
  return Object.fromEntries(entries);
}

// Both the cron run and a delayed job queued at an effective date land here. A job names its plan
// and the date it was queued for, so one left over from an earlier date does nothing; the cron
// run is the safety net that executes whatever came due while the worker was down.
export function createOffboardingExecuteSchedule(
  deps: OffboardingExecuteScheduleDeps,
): WorkerScheduleRegistration {
  const outbox = createOutbox({ boss: deps.boss, outboxConfig: deps.config.outbox });
  const notifier = createNotifier({
    boss: deps.boss,
    config: deps.config,
    outboxConfig: deps.config.outbox,
  });
  const connectorSchemas = buildConnectorSchemaMap(deps.config.systems);
  return {
    name: OFFBOARDING_EXECUTE_SCHEDULE,
    cron: OFFBOARDING_EXECUTE_CRON,
    handler: async (ctx) => {
      const options = {
        clock: ctx.clock,
        outbox,
        connectorSchemas,
        logger: deps.logger,
        secretValues: deps.secretValues,
        notify: (
          trx: Parameters<typeof notifier.notify>[0],
          event: Parameters<typeof notifier.notify>[1],
        ) => notifier.notify(trx, event),
      };
      const job = parseExecuteJob(ctx.data);
      if (job) {
        await executeScheduledOffboarding(ctx.db, job.planId, options, job.effectiveAt);
        return;
      }
      await runOffboardingSweep(ctx.db, options);
    },
  };
}
