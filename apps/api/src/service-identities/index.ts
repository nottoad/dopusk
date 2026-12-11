import type { AppConfig } from "@dopusk/config";
import type { ContractHandlers } from "@dopusk/contract";
import {
  type Actor,
  type Clock,
  createServiceIdentity,
  listAdminServiceIdentities,
  listMyServiceIdentities,
  type OffboardingNotifier,
  type OutboxService,
  type RetireServiceIdentityOptions,
  retireMyServiceIdentity,
  retireServiceIdentityAsAdmin,
  type ServiceIdentityOptions,
  setServiceIdentityOwner,
} from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";
import { getAuditCorrelationId } from "../audit";
import { buildConnectorSchemaMap } from "../catalog/schemas";

export interface ServiceIdentityHandlersDeps {
  db: DopuskDatabase;
  config: AppConfig;
  clock: Clock;
  outbox: OutboxService;
  notify?: OffboardingNotifier;
  resolveRequestActor: (request: Request) => Promise<Actor | null>;
  secretValues?: readonly string[];
}

export type ServiceIdentityHandlerKeys =
  | "me.serviceIdentities"
  | "me.createServiceIdentity"
  | "me.retireServiceIdentity"
  | "adminServiceIdentities.list"
  | "adminServiceIdentities.setOwner"
  | "adminServiceIdentities.retire";

export function createServiceIdentityHandlers(
  deps: ServiceIdentityHandlersDeps,
): Pick<ContractHandlers, ServiceIdentityHandlerKeys> {
  const connectorSchemas = buildConnectorSchemaMap(deps.config.systems);
  const baseOptions = (): ServiceIdentityOptions => ({
    clock: deps.clock,
    correlationId: getAuditCorrelationId(),
    secretValues: deps.secretValues,
  });
  const retireOptions = (): RetireServiceIdentityOptions => ({
    ...baseOptions(),
    outbox: deps.outbox,
    connectorSchemas,
    ...(deps.notify ? { notify: deps.notify } : {}),
    identitySystemCode: deps.config.auth.identitySystem,
    systems: deps.config.systems,
  });

  return {
    "me.serviceIdentities": async ({ request }) =>
      listMyServiceIdentities(deps.db, await deps.resolveRequestActor(request)),
    "me.createServiceIdentity": async ({ request, body }) =>
      createServiceIdentity(deps.db, await deps.resolveRequestActor(request), body, baseOptions()),
    "me.retireServiceIdentity": async ({ request, params, body }) =>
      retireMyServiceIdentity(
        deps.db,
        await deps.resolveRequestActor(request),
        params.id,
        body,
        retireOptions(),
      ),
    "adminServiceIdentities.list": async ({ request, query }) =>
      listAdminServiceIdentities(deps.db, await deps.resolveRequestActor(request), query),
    "adminServiceIdentities.setOwner": async ({ request, params, body }) =>
      setServiceIdentityOwner(
        deps.db,
        await deps.resolveRequestActor(request),
        params.id,
        body,
        baseOptions(),
      ),
    "adminServiceIdentities.retire": async ({ request, params, body }) =>
      retireServiceIdentityAsAdmin(
        deps.db,
        await deps.resolveRequestActor(request),
        params.id,
        body,
        retireOptions(),
      ),
  };
}
