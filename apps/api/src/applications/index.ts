import type { ContractHandlers } from "@dopusk/contract";
import {
  type Actor,
  type ApplicationOptions,
  assignEntitlementsApplication,
  type Clock,
  createApplication,
  deleteApplication,
  getApplication,
  listApplications,
  listCatalogApplications,
  matchImportApplication,
  updateApplication,
} from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";
import { getAuditCorrelationId } from "../audit";

export interface ApplicationHandlersDeps {
  db: DopuskDatabase;
  clock: Clock;
  resolveRequestActor: (request: Request) => Promise<Actor | null>;
  secretValues?: readonly string[];
}

export type ApplicationHandlerKeys =
  | "adminEntitlements.setApplication"
  | "applications.assign"
  | "applications.create"
  | "applications.delete"
  | "applications.get"
  | "applications.list"
  | "applications.match"
  | "applications.update"
  | "catalog.applications";

export function createApplicationHandlers(
  deps: ApplicationHandlersDeps,
): Pick<ContractHandlers, ApplicationHandlerKeys> {
  const mutationOptions = (): ApplicationOptions => ({
    clock: deps.clock,
    correlationId: getAuditCorrelationId(),
    secretValues: deps.secretValues,
  });

  return {
    "catalog.applications": async ({ request }) =>
      listCatalogApplications(deps.db, await deps.resolveRequestActor(request)),
    "applications.list": async ({ request, query }) =>
      listApplications(deps.db, await deps.resolveRequestActor(request), query),
    "applications.get": async ({ request, params }) =>
      getApplication(deps.db, await deps.resolveRequestActor(request), params.id),
    "applications.create": async ({ request, body }) =>
      createApplication(deps.db, await deps.resolveRequestActor(request), body, mutationOptions()),
    "applications.update": async ({ request, params, body }) =>
      updateApplication(
        deps.db,
        await deps.resolveRequestActor(request),
        params.id,
        body,
        mutationOptions(),
      ),
    "applications.delete": async ({ request, params }) =>
      deleteApplication(
        deps.db,
        await deps.resolveRequestActor(request),
        params.id,
        mutationOptions(),
      ),
    "applications.assign": async ({ request, body }) =>
      assignEntitlementsApplication(
        deps.db,
        await deps.resolveRequestActor(request),
        body,
        mutationOptions(),
      ),
    "applications.match": async ({ request, query }) =>
      matchImportApplication(deps.db, await deps.resolveRequestActor(request), query),
    "adminEntitlements.setApplication": async ({ request, params, body }) =>
      assignEntitlementsApplication(
        deps.db,
        await deps.resolveRequestActor(request),
        { entitlementIds: [params.id], applicationId: body.applicationId },
        mutationOptions(),
      ),
  };
}
