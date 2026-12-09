import type { AppConfig } from "@dopusk/config";
import type { ContractHandlers } from "@dopusk/contract";
import {
  type Actor,
  AppError,
  type Clock,
  cancelRecertificationCampaign,
  createOutbox,
  createRecertificationCampaign,
  decideRecertificationItem,
  listRecertificationCampaigns,
  listRecertificationTasks,
  type OutboxService,
  type RecertificationOptions,
} from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";
import { createNotifier } from "@dopusk/notify";
import type { PgBoss } from "pg-boss";
import { getAuditCorrelationId } from "../audit";

export interface RecertificationHandlersDeps {
  db: DopuskDatabase;
  config: AppConfig;
  clock: Clock;
  resolveRequestActor: (request: Request) => Promise<Actor | null>;
  secretValues?: readonly string[];
  boss: PgBoss;
  bossReady: () => Promise<boolean>;
}

export type RecertificationHandlerKeys =
  | "recertificationCampaigns.cancel"
  | "recertificationCampaigns.create"
  | "recertificationCampaigns.list"
  | "recertificationItems.decide"
  | "recertificationTasks.list";

export function createRecertificationHandlers(
  deps: RecertificationHandlersDeps,
): Pick<ContractHandlers, RecertificationHandlerKeys> {
  const rawOutbox = createOutbox({ boss: deps.boss, outboxConfig: deps.config.outbox });
  const notifier = createNotifier({
    boss: deps.boss,
    config: deps.config,
    outboxConfig: deps.config.outbox,
  });
  // The job enqueue shares the decision's transaction, so the queue must be up before it starts.
  const outbox: OutboxService = {
    enqueue: async (trx, task) => {
      if (!(await deps.bossReady())) {
        throw new AppError("internal", "Queue is unavailable");
      }
      return rawOutbox.enqueue(trx, task);
    },
  };
  const options = (): RecertificationOptions => ({
    clock: deps.clock,
    correlationId: getAuditCorrelationId(),
    secretValues: deps.secretValues,
  });

  return {
    "recertificationTasks.list": async ({ request, query }) =>
      listRecertificationTasks(deps.db, await deps.resolveRequestActor(request), query),
    "recertificationItems.decide": async ({ request, params, body }) => ({
      item: await decideRecertificationItem(
        deps.db,
        await deps.resolveRequestActor(request),
        params.id,
        body,
        { ...options(), outbox, notify: (trx, event) => notifier.notify(trx, event) },
      ),
    }),
    "recertificationCampaigns.list": async ({ request, query }) =>
      listRecertificationCampaigns(deps.db, await deps.resolveRequestActor(request), query),
    "recertificationCampaigns.create": async ({ request, body }) =>
      createRecertificationCampaign(
        deps.db,
        await deps.resolveRequestActor(request),
        body,
        options(),
      ),
    "recertificationCampaigns.cancel": async ({ request, params }) =>
      cancelRecertificationCampaign(
        deps.db,
        await deps.resolveRequestActor(request),
        params.id,
        options(),
      ),
  };
}
