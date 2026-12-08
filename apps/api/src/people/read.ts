import type { AppConfig } from "@dopusk/config";
import type { ContractHandlers } from "@dopusk/contract";
import {
  type Actor,
  type Clock,
  getPersonCard,
  listDuplicatePersonSuggestions,
  listEntitlementHolders,
  listPeople,
  updatePerson,
} from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";
import { getAuditCorrelationId } from "../audit";

export interface PeopleReadHandlersDeps {
  db: DopuskDatabase;
  clock: Clock;
  config?: Pick<AppConfig, "systems" | "auth">;
  resolveRequestActor: (request: Request) => Promise<Actor | null>;
  secretValues?: readonly string[];
}

export type PeopleReadHandlerKeys =
  | "adminPeople.update"
  | "entitlements.holders"
  | "people.duplicates"
  | "people.get"
  | "people.list";

export function createPeopleReadHandlers(
  deps: PeopleReadHandlersDeps,
): Pick<ContractHandlers, PeopleReadHandlerKeys> {
  return {
    "people.list": async ({ request, query }) =>
      listPeople(deps.db, await deps.resolveRequestActor(request), query),
    "people.duplicates": async ({ request }) =>
      listDuplicatePersonSuggestions(deps.db, await deps.resolveRequestActor(request)),
    "people.get": async ({ request, params }) =>
      getPersonCard(deps.db, await deps.resolveRequestActor(request), params.id, {
        clock: deps.clock,
        systems: deps.config?.systems,
        identitySystem: deps.config?.auth.identitySystem,
      }),
    "adminPeople.update": async ({ request, params, body }) =>
      updatePerson(deps.db, await deps.resolveRequestActor(request), params.id, body, {
        clock: deps.clock,
        correlationId: getAuditCorrelationId(),
        secretValues: deps.secretValues,
      }),
    "entitlements.holders": async ({ request, params, query }) =>
      listEntitlementHolders(deps.db, await deps.resolveRequestActor(request), params.id, query),
  };
}
