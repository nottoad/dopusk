import type { AppConfig } from "@dopusk/config";
import type { ContractHandlers } from "@dopusk/contract";
import {
  type Actor,
  type Clock,
  changeManualAccountLink,
  lookupExternalAccounts,
  type OutboxService,
  reactivatePerson,
  resendInvite,
} from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";
import { getAuditCorrelationId } from "../audit";
import { buildConnectorSchemaMap } from "../catalog/schemas";

export { createPeopleReadHandlers } from "./read";

export interface PeopleHandlersDeps {
  db: DopuskDatabase;
  config: AppConfig;
  clock: Clock;
  outbox: OutboxService;
  resolveRequestActor: (request: Request) => Promise<Actor | null>;
  secretValues?: readonly string[];
}

export type PeopleHandlerKeys =
  | "adminExternalAccounts.lookup"
  | "adminExternalAccounts.link"
  | "adminExternalAccounts.unlink"
  | "people.resendInvite"
  | "people.reactivate";

export function createPeopleHandlers(
  deps: PeopleHandlersDeps,
): Pick<ContractHandlers, PeopleHandlerKeys> {
  const connectorSchemas = buildConnectorSchemaMap(deps.config.systems);
  const manualLinkContext = () => ({
    identitySystem: deps.config.auth.identitySystem,
    clock: deps.clock,
    correlationId: getAuditCorrelationId(),
    secretValues: deps.secretValues,
  });
  return {
    "adminExternalAccounts.lookup": async ({ request, query }) =>
      lookupExternalAccounts(
        deps.db,
        await deps.resolveRequestActor(request),
        query,
        deps.config.auth.identitySystem,
      ),
    "adminExternalAccounts.link": async ({ request, params, body }) =>
      changeManualAccountLink(
        deps.db,
        await deps.resolveRequestActor(request),
        params.id,
        body.personId,
        "link",
        manualLinkContext(),
      ),
    "adminExternalAccounts.unlink": async ({ request, params, query }) =>
      changeManualAccountLink(
        deps.db,
        await deps.resolveRequestActor(request),
        params.id,
        query.personId,
        "unlink",
        manualLinkContext(),
      ),
    "people.reactivate": async ({ request, params }) =>
      reactivatePerson(deps.db, await deps.resolveRequestActor(request), params.id, {
        clock: deps.clock,
        correlationId: getAuditCorrelationId(),
        secretValues: deps.secretValues,
        outbox: deps.outbox,
        connectorSchemas,
      }),
    "people.resendInvite": async ({ request, params }) => {
      const actor = await deps.resolveRequestActor(request);
      return resendInvite(deps.db, actor, params.id, {
        config: deps.config,
        outbox: deps.outbox,
        clock: deps.clock,
        correlationId: getAuditCorrelationId(),
        secretValues: deps.secretValues,
      });
    },
  };
}
