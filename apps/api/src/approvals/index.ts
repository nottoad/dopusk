import type { AppConfig } from "@dopusk/config";
import type { ContractHandlers } from "@dopusk/contract";
import {
  type Actor,
  AppError,
  type ApprovalDecisionOptions,
  type Clock,
  createOnboardingApprovalHook,
  createOutbox,
  decideRequestItemWithExtension,
  listDecidedApprovals,
  listPendingApprovals,
} from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";
import { createNotifier } from "@dopusk/notify";
import type { PgBoss } from "pg-boss";
import { getAuditCorrelationId } from "../audit";

export interface ApprovalHandlersDeps {
  db: DopuskDatabase;
  config: AppConfig;
  clock: Clock;
  resolveRequestActor: (request: Request) => Promise<Actor | null>;
  secretValues?: readonly string[];
  boss: PgBoss;
  bossReady: () => Promise<boolean>;
}

export type ApprovalHandlerKeys = "approvals.decided" | "approvals.list" | "requestItems.decision";

export function createApprovalHandlers(
  deps: ApprovalHandlersDeps,
): Pick<ContractHandlers, ApprovalHandlerKeys> {
  const notifier = createNotifier({
    boss: deps.boss,
    config: deps.config,
    outboxConfig: deps.config.outbox,
  });
  const outbox = createOutbox({ boss: deps.boss, outboxConfig: deps.config.outbox });

  // Job enqueue shares the write transaction, so the queue must be up before the write starts.
  const decisionOptions = async (): Promise<ApprovalDecisionOptions> => {
    if (!(await deps.bossReady())) {
      throw new AppError("internal", "Queue is unavailable");
    }
    return {
      clock: deps.clock,
      correlationId: getAuditCorrelationId(),
      secretValues: deps.secretValues,
      outbox,
      notify: (trx, event) => notifier.notify(trx, event),
      systems: deps.config.systems,
      onOnboardingFirstItemApproved: createOnboardingApprovalHook({
        config: deps.config,
        outbox,
      }),
    };
  };

  return {
    "approvals.list": async ({ request, query }) => {
      const actor = await deps.resolveRequestActor(request);
      return listPendingApprovals(deps.db, actor, query, { clock: deps.clock });
    },
    "approvals.decided": async ({ request, query }) => {
      const actor = await deps.resolveRequestActor(request);
      return listDecidedApprovals(deps.db, actor, query, { clock: deps.clock });
    },
    "requestItems.decision": async ({ request, params, body }) => {
      const actor = await deps.resolveRequestActor(request);
      return decideRequestItemWithExtension(
        deps.db,
        actor,
        params.id,
        body,
        await decisionOptions(),
        (trx, event) => notifier.notify(trx, event),
      );
    },
  };
}
