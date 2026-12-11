import type { AppConfig } from "@dopusk/config";
import type { ContractHandlers } from "@dopusk/contract";
import {
  type Actor,
  AppError,
  archiveRequest,
  type Clock,
  cancelRequest,
  cancelRequestItem,
  createOutbox,
  createRequest,
  getRequestDetail,
  listRequests,
  type RequestOptions,
} from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";
import { createNotifier } from "@dopusk/notify";
import type { PgBoss } from "pg-boss";
import { getAuditCorrelationId } from "../audit";

export interface RequestHandlersDeps {
  db: DopuskDatabase;
  config: AppConfig;
  clock: Clock;
  resolveRequestActor: (request: Request) => Promise<Actor | null>;
  secretValues?: readonly string[];
  boss: PgBoss;
  bossReady: () => Promise<boolean>;
}

export type RequestHandlerKeys =
  | "requestItems.cancel"
  | "requests.cancel"
  | "requests.archive"
  | "requests.create"
  | "requests.get"
  | "requests.list";

export function createRequestHandlers(
  deps: RequestHandlersDeps,
): Pick<ContractHandlers, RequestHandlerKeys> {
  const notifier = createNotifier({
    boss: deps.boss,
    config: deps.config,
    outboxConfig: deps.config.outbox,
  });
  const outbox = createOutbox({ boss: deps.boss, outboxConfig: deps.config.outbox });
  // Job enqueue shares the write transaction, so the queue must be up before the write starts.
  const mutationOptions = async (): Promise<RequestOptions> => {
    if (!(await deps.bossReady())) {
      throw new AppError("internal", "Queue is unavailable");
    }
    return {
      config: deps.config,
      clock: deps.clock,
      correlationId: getAuditCorrelationId(),
      secretValues: deps.secretValues,
      identitySystemCode: deps.config.auth.identitySystem,
      outbox,
      notify: (trx, event) => notifier.notify(trx, event),
    };
  };

  return {
    "requests.archive": async ({ request, params, body }) => {
      const actor = await deps.resolveRequestActor(request);
      return archiveRequest(deps.db, actor, params.id, body, {
        clock: deps.clock,
        correlationId: getAuditCorrelationId(),
        secretValues: deps.secretValues,
        identitySystemCode: deps.config.auth.identitySystem,
      });
    },
    "requests.create": async ({ request, body }) => {
      const actor = await deps.resolveRequestActor(request);
      return createRequest(deps.db, actor, body, await mutationOptions());
    },
    "requests.list": async ({ request, query }) => {
      const actor = await deps.resolveRequestActor(request);
      return listRequests(deps.db, actor, query);
    },
    "requests.get": async ({ request, params }) => {
      const actor = await deps.resolveRequestActor(request);
      return getRequestDetail(
        deps.db,
        actor,
        params.id,
        deps.config.auth.identitySystem,
        deps.clock,
        deps.config.systems,
      );
    },
    "requests.cancel": async ({ request, params, body }) => {
      const actor = await deps.resolveRequestActor(request);
      return cancelRequest(deps.db, actor, params.id, body, await mutationOptions());
    },
    "requestItems.cancel": async ({ request, params, body }) => {
      const actor = await deps.resolveRequestActor(request);
      return cancelRequestItem(deps.db, actor, params.id, body, await mutationOptions());
    },
  };
}
