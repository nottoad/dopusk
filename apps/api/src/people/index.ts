import type { AppConfig } from "@dopusk/config";
import type { ContractHandlers } from "@dopusk/contract";
import {
  type Actor,
  applyPeopleImport,
  type Clock,
  changeManualAccountLink,
  listPersonSignInMethods,
  lookupExternalAccounts,
  mergePersons,
  type OutboxService,
  previewPeopleImport,
  previewPersonMerge,
  reactivatePerson,
  resendInvite,
  type SignInProviderInfo,
  unlinkPersonSignInMethod,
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
  signInProviders?: ReadonlyArray<SignInProviderInfo>;
}

export type PeopleHandlerKeys =
  | "peopleImport.preview"
  | "peopleImport.apply"
  | "adminExternalAccounts.lookup"
  | "adminExternalAccounts.link"
  | "adminExternalAccounts.unlink"
  | "people.merge"
  | "people.mergePreview"
  | "people.resendInvite"
  | "people.reactivate"
  | "people.signInMethods"
  | "people.unlinkSignInMethod";

export function createPeopleHandlers(
  deps: PeopleHandlersDeps,
): Pick<ContractHandlers, PeopleHandlerKeys> {
  const connectorSchemas = buildConnectorSchemaMap(deps.config.systems);
  const signInSystems = [
    deps.config.auth.identitySystem,
    ...deps.config.auth.providers.flatMap((provider) => (provider.system ? [provider.system] : [])),
  ];
  const manualLinkContext = () => ({
    identitySystem: deps.config.auth.identitySystem,
    systems: deps.config.systems,
    clock: deps.clock,
    correlationId: getAuditCorrelationId(),
    secretValues: deps.secretValues,
  });
  return {
    "peopleImport.preview": async ({ request, query }) =>
      previewPeopleImport(deps.db, await deps.resolveRequestActor(request), query.system, {
        config: deps.config,
        clock: deps.clock,
      }),
    "peopleImport.apply": async ({ request, body }) =>
      applyPeopleImport(deps.db, await deps.resolveRequestActor(request), body, {
        config: deps.config,
        clock: deps.clock,
        correlationId: getAuditCorrelationId(),
        secretValues: deps.secretValues,
      }),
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
    "people.signInMethods": async ({ request, params }) =>
      listPersonSignInMethods(
        deps.db,
        await deps.resolveRequestActor(request),
        params.id,
        deps.signInProviders ?? [],
      ),
    "people.unlinkSignInMethod": async ({ request, params }) =>
      unlinkPersonSignInMethod(
        deps.db,
        await deps.resolveRequestActor(request),
        params.id,
        params.accountId,
        {
          providers: deps.signInProviders ?? [],
          clock: deps.clock,
          correlationId: getAuditCorrelationId(),
          secretValues: deps.secretValues,
        },
      ),
    "people.reactivate": async ({ request, params }) =>
      reactivatePerson(deps.db, await deps.resolveRequestActor(request), params.id, {
        clock: deps.clock,
        correlationId: getAuditCorrelationId(),
        secretValues: deps.secretValues,
        outbox: deps.outbox,
        connectorSchemas,
      }),
    "people.mergePreview": async ({ request, params, query }) =>
      previewPersonMerge(
        deps.db,
        await deps.resolveRequestActor(request),
        params.id,
        query.sourceId,
        {
          clock: deps.clock,
          correlationId: getAuditCorrelationId(),
          secretValues: deps.secretValues,
          connectorSchemas,
          signInSystems,
        },
      ),
    "people.merge": async ({ request, params, body }) =>
      mergePersons(deps.db, await deps.resolveRequestActor(request), params.id, body.sourceId, {
        clock: deps.clock,
        correlationId: getAuditCorrelationId(),
        secretValues: deps.secretValues,
        connectorSchemas,
        signInSystems,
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
