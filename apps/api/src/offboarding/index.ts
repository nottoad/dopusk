import type { AppConfig } from "@dopusk/config";
import type { ContractHandlers } from "@dopusk/contract";
import {
  type Actor,
  approveOffboarding,
  type Clock,
  cancelOffboarding,
  type OffboardingNotifier,
  type OffboardPlanOptions,
  type OutboxService,
  rejectOffboarding,
  requestOffboarding,
  rescheduleOffboarding,
  retryOffboarding,
  retryRequestOffboarding,
} from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";
import type { PgBoss } from "pg-boss";
import { getAuditCorrelationId } from "../audit";
import { buildConnectorSchemaMap } from "../catalog/schemas";

export interface OffboardingHandlersDeps {
  db: DopuskDatabase;
  config: AppConfig;
  clock: Clock;
  outbox: OutboxService;
  boss: PgBoss;
  ensureQueue?: () => Promise<void>;
  notify?: OffboardingNotifier;
  resolveRequestActor: (request: Request) => Promise<Actor | null>;
  secretValues?: readonly string[];
  onAdminStateChanged?: () => Promise<void>;
}

export type OffboardingHandlerKeys =
  | "people.offboard"
  | "people.offboardApprove"
  | "people.offboardReject"
  | "people.offboardCancel"
  | "people.offboardReschedule"
  | "people.offboardRetry"
  | "requests.offboardingRetry";

export function createOffboardingHandlers(
  deps: OffboardingHandlersDeps,
): Pick<ContractHandlers, OffboardingHandlerKeys> {
  const connectorSchemas = buildConnectorSchemaMap(deps.config.systems);
  const options = (): OffboardPlanOptions => ({
    clock: deps.clock,
    correlationId: getAuditCorrelationId(),
    secretValues: deps.secretValues,
    outbox: deps.outbox,
    boss: deps.boss,
    ...(deps.ensureQueue ? { ensureQueue: deps.ensureQueue } : {}),
    connectorSchemas,
    ...(deps.notify ? { notify: deps.notify } : {}),
  });

  return {
    "people.offboard": async ({ request, params, body }) => {
      const actor = await deps.resolveRequestActor(request);
      const result = await requestOffboarding(deps.db, actor, params.id, body, options());
      await deps.onAdminStateChanged?.();
      return result;
    },
    "people.offboardApprove": async ({ request, params, body }) => {
      const actor = await deps.resolveRequestActor(request);
      const result = await approveOffboarding(deps.db, actor, params.id, body, options());
      await deps.onAdminStateChanged?.();
      return result;
    },
    "people.offboardReject": async ({ request, params, body }) => {
      const actor = await deps.resolveRequestActor(request);
      return rejectOffboarding(deps.db, actor, params.id, body, options());
    },
    "people.offboardCancel": async ({ request, params, body }) => {
      const actor = await deps.resolveRequestActor(request);
      return cancelOffboarding(deps.db, actor, params.id, body, options());
    },
    "people.offboardReschedule": async ({ request, params, body }) => {
      const actor = await deps.resolveRequestActor(request);
      const result = await rescheduleOffboarding(deps.db, actor, params.id, body, options());
      await deps.onAdminStateChanged?.();
      return result;
    },
    "people.offboardRetry": async ({ request, params }) => {
      const actor = await deps.resolveRequestActor(request);
      return retryOffboarding(deps.db, actor, params.id, options());
    },
    "requests.offboardingRetry": async ({ request, params }) => {
      const actor = await deps.resolveRequestActor(request);
      return retryRequestOffboarding(deps.db, actor, params.id, options());
    },
  };
}
