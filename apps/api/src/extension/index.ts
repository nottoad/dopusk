import type { AppConfig } from "@dopusk/config";
import type { ContractHandlers } from "@dopusk/contract";
import { type Actor, AppError, type Clock, requestExtension } from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";
import { createNotifier } from "@dopusk/notify";
import type { PgBoss } from "pg-boss";
import { getAuditCorrelationId } from "../audit";

export interface ExtensionHandlersDeps {
  db: DopuskDatabase;
  config: AppConfig;
  clock: Clock;
  resolveRequestActor: (request: Request) => Promise<Actor | null>;
  secretValues?: readonly string[];
  boss: PgBoss;
  bossReady: () => Promise<boolean>;
}

export type ExtensionHandlerKeys = "grants.extend";

export function createExtensionHandlers(
  deps: ExtensionHandlersDeps,
): Pick<ContractHandlers, ExtensionHandlerKeys> {
  const notifier = createNotifier({
    boss: deps.boss,
    config: deps.config,
    outboxConfig: deps.config.outbox,
  });

  return {
    "grants.extend": async ({ request, params, body }) => {
      const actor = await deps.resolveRequestActor(request);
      return requestExtension(deps.db, actor, params.id, body, {
        clock: deps.clock,
        correlationId: getAuditCorrelationId(),
        secretValues: deps.secretValues,
        systems: deps.config.systems,
        identitySystemCode: deps.config.auth.identitySystem,
        notify: async (trx, event) => {
          if (!(await deps.bossReady())) {
            throw new AppError("internal", "Queue is unavailable");
          }
          return notifier.notify(trx, event);
        },
      });
    },
  };
}
