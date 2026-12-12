import type { AppConfig } from "@dopusk/config";
import type { ContractHandlers } from "@dopusk/contract";
import {
  type Actor,
  AppError,
  type BundleCatalogOptions,
  type Clock,
  createBundle,
  createBundleRequest,
  createOutbox,
  deleteBundle,
  getAdminBundle,
  getBundleGrant,
  getCatalogBundle,
  listAdminBundles,
  listCatalogBundles,
  listMyBundleGrants,
  type OutboxService,
  type RequestOptions,
  requestBundleExtension,
  restoreBundle,
  retireBundle,
  revokeBundleGrant,
  updateBundle,
} from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";
import { createNotifier } from "@dopusk/notify";
import type { PgBoss } from "pg-boss";
import { getAuditCorrelationId } from "../audit";

export interface BundleHandlersDeps {
  db: DopuskDatabase;
  config: AppConfig;
  clock: Clock;
  resolveRequestActor: (request: Request) => Promise<Actor | null>;
  secretValues?: readonly string[];
  boss: PgBoss;
  bossReady: () => Promise<boolean>;
}

export type BundleHandlerKeys =
  | "adminBundles.create"
  | "adminBundles.delete"
  | "adminBundles.get"
  | "adminBundles.list"
  | "adminBundles.restore"
  | "adminBundles.retire"
  | "adminBundles.update"
  | "bundleGrants.extend"
  | "bundleGrants.get"
  | "bundleGrants.mine"
  | "bundleGrants.revoke"
  | "bundleRequests.create"
  | "catalogBundles.get"
  | "catalogBundles.list";

export function createBundleHandlers(
  deps: BundleHandlersDeps,
): Pick<ContractHandlers, BundleHandlerKeys> {
  const rawOutbox = createOutbox({ boss: deps.boss, outboxConfig: deps.config.outbox });
  const notifier = createNotifier({
    boss: deps.boss,
    config: deps.config,
    outboxConfig: deps.config.outbox,
  });
  const ensureBossReady = async (): Promise<void> => {
    if (!(await deps.bossReady())) {
      throw new AppError("internal", "Queue is unavailable");
    }
  };
  const outbox: OutboxService = {
    enqueue: async (trx, task) => {
      await ensureBossReady();
      return rawOutbox.enqueue(trx, task);
    },
  };
  const requestOptions = async (): Promise<RequestOptions> => {
    await ensureBossReady();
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
  const catalogOptions = (): BundleCatalogOptions => ({
    clock: deps.clock,
    correlationId: getAuditCorrelationId(),
    secretValues: deps.secretValues,
    systems: deps.config.systems,
  });

  return {
    "catalogBundles.list": async ({ request, query }) =>
      listCatalogBundles(deps.db, await deps.resolveRequestActor(request), query),
    "catalogBundles.get": async ({ request, params, query }) =>
      getCatalogBundle(deps.db, await deps.resolveRequestActor(request), params.id, query),
    "adminBundles.list": async ({ request, query }) =>
      listAdminBundles(deps.db, await deps.resolveRequestActor(request), query),
    "adminBundles.get": async ({ request, params }) =>
      getAdminBundle(deps.db, await deps.resolveRequestActor(request), params.id),
    "adminBundles.create": async ({ request, body }) =>
      createBundle(deps.db, await deps.resolveRequestActor(request), body, catalogOptions()),
    "adminBundles.update": async ({ request, params, body }) =>
      updateBundle(
        deps.db,
        await deps.resolveRequestActor(request),
        params.id,
        body,
        catalogOptions(),
      ),
    "adminBundles.retire": async ({ request, params, body }) =>
      retireBundle(
        deps.db,
        await deps.resolveRequestActor(request),
        params.id,
        body,
        catalogOptions(),
      ),
    "adminBundles.restore": async ({ request, params, body }) =>
      restoreBundle(
        deps.db,
        await deps.resolveRequestActor(request),
        params.id,
        body,
        catalogOptions(),
      ),
    "adminBundles.delete": async ({ request, params }) =>
      deleteBundle(deps.db, await deps.resolveRequestActor(request), params.id, catalogOptions()),
    "bundleRequests.create": async ({ request, body }) =>
      createBundleRequest(
        deps.db,
        await deps.resolveRequestActor(request),
        body,
        await requestOptions(),
      ),
    "bundleGrants.mine": async ({ request, query }) =>
      listMyBundleGrants(deps.db, await deps.resolveRequestActor(request), query, {
        clock: deps.clock,
      }),
    "bundleGrants.get": async ({ request, params }) =>
      getBundleGrant(deps.db, await deps.resolveRequestActor(request), params.id, {
        clock: deps.clock,
      }),
    "bundleGrants.extend": async ({ request, params, body }) =>
      requestBundleExtension(
        deps.db,
        await deps.resolveRequestActor(request),
        params.id,
        body,
        await requestOptions(),
      ),
    "bundleGrants.revoke": async ({ request, params, body }) =>
      revokeBundleGrant(deps.db, await deps.resolveRequestActor(request), params.id, body, {
        clock: deps.clock,
        correlationId: getAuditCorrelationId(),
        secretValues: deps.secretValues,
        outbox,
        notify: async (trx, event) => {
          await ensureBossReady();
          return notifier.notify(trx, event);
        },
        systems: deps.config.systems,
      }),
  };
}
