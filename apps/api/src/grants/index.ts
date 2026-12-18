import type { AppConfig } from "@dopusk/config";
import type { ContractHandlers } from "@dopusk/contract";
import {
  type Actor,
  AppError,
  type Clock,
  closeGrant,
  createOutbox,
  type GrantMutationOptions,
  listMyGrants,
  type OutboxService,
  requestGrantLevelChange,
  retryGrant,
  revokeGrant,
} from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";
import { createNotifier } from "@dopusk/notify";
import type { PgBoss } from "pg-boss";
import { getAuditCorrelationId } from "../audit";

export interface GrantHandlersDeps {
  db: DopuskDatabase;
  config: AppConfig;
  clock: Clock;
  resolveRequestActor: (request: Request) => Promise<Actor | null>;
  secretValues?: readonly string[];
  boss: PgBoss;
  bossReady: () => Promise<boolean>;
}

export type GrantHandlerKeys =
  | "grants.changeLevel"
  | "grants.close"
  | "grants.mine"
  | "grants.retry"
  | "grants.revoke";

export function createGrantHandlers(
  deps: GrantHandlersDeps,
): Pick<ContractHandlers, GrantHandlerKeys> {
  const rawOutbox = createOutbox({ boss: deps.boss, outboxConfig: deps.config.outbox });
  const notifier = createNotifier({
    boss: deps.boss,
    config: deps.config,
    outboxConfig: deps.config.outbox,
  });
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
  const options = (): GrantMutationOptions => ({
    clock: deps.clock,
    correlationId: getAuditCorrelationId(),
    secretValues: deps.secretValues,
    outbox,
  });

  return {
    "grants.changeLevel": async ({ request, params, body }) => {
      const actor = await deps.resolveRequestActor(request);
      return requestGrantLevelChange(deps.db, actor, params.id, body, {
        ...options(),
        systems: deps.config.systems,
        notify: async (trx, event) => {
          await ensureBossReady();
          return notifier.notify(trx, event);
        },
      });
    },
    "grants.close": async ({ request, params }) => {
      const actor = await deps.resolveRequestActor(request);
      return closeGrant(deps.db, actor, params.id, options());
    },
    "grants.mine": async ({ request, query }) => {
      const actor = await deps.resolveRequestActor(request);
      return listMyGrants(deps.db, actor, query, {
        clock: deps.clock,
        systems: deps.config.systems,
        emailEnabled: deps.config.notify.email?.enabled === true,
      });
    },
    "grants.retry": async ({ request, params }) => {
      const actor = await deps.resolveRequestActor(request);
      return retryGrant(deps.db, actor, params.id, options());
    },
    "grants.revoke": async ({ request, params, body }) => {
      const actor = await deps.resolveRequestActor(request);
      return revokeGrant(deps.db, actor, params.id, body, {
        clock: deps.clock,
        correlationId: getAuditCorrelationId(),
        secretValues: deps.secretValues,
        outbox,
        notify: async (trx, event) => {
          await ensureBossReady();
          return notifier.notify(trx, event);
        },
        systems: deps.config.systems,
      });
    },
  };
}
