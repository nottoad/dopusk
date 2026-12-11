import type { AppConfig } from "@dopusk/config";
import type { ContractHandlers } from "@dopusk/contract";
import {
  type Actor,
  AppError,
  type CatalogOptions,
  type Clock,
  createEntitlement,
  createOutbox,
  deleteEntitlement,
  type OutboxService,
  restoreEntitlement,
  retireEntitlement,
  retryEntitlementApply,
  updateEntitlement,
} from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";
import { createNotifier } from "@dopusk/notify";
import type { PgBoss } from "pg-boss";
import { getAuditCorrelationId } from "../audit";
import { buildConnectorSchemaMap } from "./schemas";

export interface CatalogHandlersDeps {
  db: DopuskDatabase;
  config: AppConfig;
  clock: Clock;
  resolveRequestActor: (request: Request) => Promise<Actor | null>;
  secretValues?: readonly string[];
  boss: PgBoss;
  bossReady: () => Promise<boolean>;
}

export type CatalogHandlerKeys =
  | "adminEntitlements.create"
  | "adminEntitlements.update"
  | "adminEntitlements.retire"
  | "adminEntitlements.restore"
  | "adminEntitlements.delete"
  | "adminEntitlements.apply";

export function createCatalogMutationOptions(deps: CatalogHandlersDeps): () => CatalogOptions {
  const schemas = buildConnectorSchemaMap(deps.config.systems);
  const rawOutbox = createOutbox({ boss: deps.boss, outboxConfig: deps.config.outbox });
  const notifier = createNotifier({
    boss: deps.boss,
    config: deps.config,
    outboxConfig: deps.config.outbox,
  });
  // Start the queue only after core auth/validation checks pass and a job is actually enqueued.
  const ensureBossReady = async (): Promise<void> => {
    if (!(await deps.bossReady())) {
      throw new AppError("internal", "Queue is unavailable");
    }
  };
  const outbox: OutboxService = {
    enqueue: async (trx, task) => {
      await ensureBossReady();
      return rawOutbox.enqueue(trx, task);
    },
  };
  const mutationOptions = (): CatalogOptions => ({
    clock: deps.clock,
    correlationId: getAuditCorrelationId(),
    secretValues: deps.secretValues,
    config: deps.config,
    schemas,
    outbox,
    notify: async (trx, event) => {
      await ensureBossReady();
      return notifier.notify(trx, event);
    },
  });

  return mutationOptions;
}

export function createCatalogHandlers(
  deps: CatalogHandlersDeps,
): Pick<ContractHandlers, CatalogHandlerKeys> {
  const mutationOptions = createCatalogMutationOptions(deps);
  return {
    "adminEntitlements.create": async ({ request, body }) => {
      const actor = await deps.resolveRequestActor(request);
      return createEntitlement(deps.db, actor, body, mutationOptions());
    },
    "adminEntitlements.update": async ({ request, params, body }) => {
      const actor = await deps.resolveRequestActor(request);
      return updateEntitlement(deps.db, actor, params.id, body, mutationOptions());
    },
    "adminEntitlements.retire": async ({ request, params, body }) => {
      const actor = await deps.resolveRequestActor(request);
      return retireEntitlement(deps.db, actor, params.id, body, mutationOptions());
    },
    "adminEntitlements.restore": async ({ request, params, body }) => {
      const actor = await deps.resolveRequestActor(request);
      return restoreEntitlement(deps.db, actor, params.id, body, mutationOptions());
    },
    "adminEntitlements.delete": async ({ request, params }) => {
      const actor = await deps.resolveRequestActor(request);
      return deleteEntitlement(deps.db, actor, params.id, mutationOptions());
    },
    "adminEntitlements.apply": async ({ request, params }) => {
      const actor = await deps.resolveRequestActor(request);
      return {
        taskId: await retryEntitlementApply(deps.db, actor, params.id, mutationOptions()),
      };
    },
  };
}
