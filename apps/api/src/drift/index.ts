import type { AppConfig } from "@dopusk/config";
import type { ContractHandlers } from "@dopusk/contract";
import {
  type Actor,
  AppError,
  acceptDrift,
  type Clock,
  type DriftNotifier,
  enforceAccountDrift,
  enforceDrift,
  getReconcileSummary,
  linkExternalAccount,
  listDrift,
  listReconcileRuns,
  type OutboxService,
  removeDisabledUnlinkedAccountAccess,
} from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";
import { getAuditCorrelationId } from "../audit";
import { buildConnectorSchemaMap } from "../catalog/schemas";

export interface DriftHandlersDeps {
  db: DopuskDatabase;
  config: AppConfig;
  clock: Clock;
  resolveRequestActor: (request: Request) => Promise<Actor | null>;
  secretValues?: readonly string[];
  notify?: DriftNotifier;
  outbox?: OutboxService;
}

export type DriftHandlerKeys =
  | "drift.accept"
  | "drift.enforce"
  | "drift.enforceAccount"
  | "drift.removeAccountAccess"
  | "drift.list"
  | "externalAccounts.link"
  | "reconcile.runs"
  | "reconcile.summary";

export function createDriftHandlers(
  deps: DriftHandlersDeps,
): Pick<ContractHandlers, DriftHandlerKeys> {
  const schemas = buildConnectorSchemaMap(deps.config.systems);
  const mutationContext = () => ({
    clock: deps.clock,
    correlationId: getAuditCorrelationId(),
    secretValues: deps.secretValues,
    ...(deps.notify ? { notify: deps.notify } : {}),
  });

  return {
    "drift.list": async ({ request, query }) => {
      const actor = await deps.resolveRequestActor(request);
      return listDrift(deps.db, actor, query, {
        config: deps.config,
        secretValues: deps.secretValues,
      });
    },
    "reconcile.runs": async ({ request, query }) => {
      const actor = await deps.resolveRequestActor(request);
      return listReconcileRuns(deps.db, actor, query, {
        secretValues: deps.secretValues,
      });
    },
    "reconcile.summary": async ({ request }) => {
      const actor = await deps.resolveRequestActor(request);
      return getReconcileSummary(deps.db, actor, {
        config: deps.config,
        secretValues: deps.secretValues,
      });
    },
    "drift.accept": async ({ request, params }) => {
      const actor = await deps.resolveRequestActor(request);
      return acceptDrift(deps.db, actor, params.id, {
        config: deps.config,
        ...mutationContext(),
      });
    },
    "drift.enforce": async ({ request, params }) => {
      const actor = await deps.resolveRequestActor(request);
      if (!deps.outbox) {
        throw new AppError("internal", "Queue is unavailable");
      }
      return enforceDrift(deps.db, actor, params.id, {
        config: deps.config,
        outbox: deps.outbox,
        schemas,
        clock: deps.clock,
        correlationId: getAuditCorrelationId(),
        secretValues: deps.secretValues,
      });
    },
    "drift.enforceAccount": async ({ request, params }) => {
      const actor = await deps.resolveRequestActor(request);
      if (!deps.outbox) {
        throw new AppError("internal", "Queue is unavailable");
      }
      return enforceAccountDrift(deps.db, actor, params.id, {
        config: deps.config,
        outbox: deps.outbox,
        schemas,
        clock: deps.clock,
        correlationId: getAuditCorrelationId(),
        secretValues: deps.secretValues,
      });
    },
    "drift.removeAccountAccess": async ({ request, params }) => {
      const actor = await deps.resolveRequestActor(request);
      if (!deps.outbox) {
        throw new AppError("internal", "Queue is unavailable");
      }
      return removeDisabledUnlinkedAccountAccess(deps.db, actor, params.id, {
        config: deps.config,
        outbox: deps.outbox,
        schemas,
        clock: deps.clock,
        correlationId: getAuditCorrelationId(),
        secretValues: deps.secretValues,
      });
    },
    "externalAccounts.link": async ({ request, params, body }) => {
      const actor = await deps.resolveRequestActor(request);
      return linkExternalAccount(deps.db, actor, params.id, body, mutationContext());
    },
  };
}
