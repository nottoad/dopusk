import type { AppConfig } from "@dopusk/config";
import type { ContractHandlers } from "@dopusk/contract";
import {
  type Actor,
  type Clock,
  type OutboxService,
  pickupDatabasePassword,
  requestDatabasePassword,
} from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";
import { getAuditCorrelationId } from "./audit";

export function createDatabasePasswordHandlers(deps: {
  db: DopuskDatabase;
  config: AppConfig;
  clock: Clock;
  outbox: OutboxService;
  resolveRequestActor: (request: Request) => Promise<Actor | null>;
  secretValues?: readonly string[];
}): Pick<ContractHandlers, "databasePassword.order" | "databasePassword.pickup"> {
  return {
    "databasePassword.order": async ({ request, params, body }) =>
      requestDatabasePassword(deps.db, await deps.resolveRequestActor(request), params.id, body, {
        systems: deps.config.systems,
        outbox: deps.outbox,
        emailEnabled: deps.config.notify.email?.enabled === true,
        clock: deps.clock,
        correlationId: getAuditCorrelationId(),
        secretValues: deps.secretValues,
      }),
    "databasePassword.pickup": async ({ request, params }) =>
      pickupDatabasePassword(deps.db, await deps.resolveRequestActor(request), params.id, {
        systems: deps.config.systems,
        clock: deps.clock,
        correlationId: getAuditCorrelationId(),
        secretValues: deps.secretValues,
      }),
  };
}
