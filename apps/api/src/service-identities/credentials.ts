import type { AppConfig } from "@dopusk/config";
import type { ContractHandlers } from "@dopusk/contract";
import {
  type Actor,
  type Clock,
  listGrantServiceCredentials,
  type OutboxService,
  pickupServiceCredential,
  requestServiceCredential,
} from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";
import { getAuditCorrelationId } from "../audit";
import { buildConnectorSchemaMap } from "../catalog/schemas";

export interface ServiceCredentialHandlersDeps {
  db: DopuskDatabase;
  config: AppConfig;
  clock: Clock;
  outbox: OutboxService;
  resolveRequestActor: (request: Request) => Promise<Actor | null>;
  secretValues?: readonly string[];
}

export type ServiceCredentialHandlerKeys =
  | "serviceCredentials.issue"
  | "serviceCredentials.pickup"
  | "serviceCredentials.list";

export function createServiceCredentialHandlers(
  deps: ServiceCredentialHandlersDeps,
): Pick<ContractHandlers, ServiceCredentialHandlerKeys> {
  const connectorSchemas = buildConnectorSchemaMap(deps.config.systems);

  return {
    "serviceCredentials.issue": async ({ request, params, body }) =>
      requestServiceCredential(deps.db, await deps.resolveRequestActor(request), params.id, body, {
        outbox: deps.outbox,
        connectorSchemas,
        clock: deps.clock,
      }),
    "serviceCredentials.pickup": async ({ request, params }) =>
      pickupServiceCredential(deps.db, await deps.resolveRequestActor(request), params.id, {
        clock: deps.clock,
        correlationId: getAuditCorrelationId(),
        secretValues: deps.secretValues,
      }),
    "serviceCredentials.list": async ({ request, params }) =>
      listGrantServiceCredentials(deps.db, await deps.resolveRequestActor(request), params.id),
  };
}
