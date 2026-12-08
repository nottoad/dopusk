import { type AppConfig, getEffectiveSystemCeiling, systemClock } from "@dopusk/config";
import {
  KEYCLOAK_CONNECTOR_TYPE,
  keycloakDirectRolesSchema,
} from "@dopusk/connector-keycloak/schema";
import {
  type Clock,
  createOutbox,
  excludedImportAccounts,
  getConnectorSchema,
  loadActiveAdminProtection,
  type OutboxHandlerContext,
  type OutboxRegistry,
  runSystemReconcile,
  type WorkerLogger,
} from "@dopusk/core";
import type { DopuskDatabase, Json, JsonValue } from "@dopusk/db";
import { createNotifier } from "@dopusk/notify";
import type { PgBoss } from "pg-boss";

type DbTransaction = Parameters<
  Parameters<ReturnType<DopuskDatabase["transaction"]>["execute"]>[0]
>[0];

export type WorkerReconcileDb = DopuskDatabase | DbTransaction;

export interface ReconcileHandlerDeps {
  config: AppConfig;
  boss: PgBoss;
  secretValues?: readonly string[];
  logger?: WorkerLogger;
}

function isSnapshotAccountFlag(
  attrs: Json | null | undefined,
  flag: "bot" | "tokenAccount",
): boolean {
  return (
    attrs !== null &&
    attrs !== undefined &&
    typeof attrs === "object" &&
    !Array.isArray(attrs) &&
    attrs[flag] === true
  );
}

function readSnapshotStringAttr(attrs: Json | null | undefined, key: string): string | undefined {
  if (attrs === null || attrs === undefined || typeof attrs !== "object" || Array.isArray(attrs)) {
    return undefined;
  }
  const value = (attrs as Record<string, unknown>)[key];
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export interface DefaultProtectedAccounts {
  readonly identifiers: readonly string[];
  readonly adminPersonIds: ReadonlySet<string>;
  readonly adminEmails: ReadonlySet<string>;
  readonly tokenAccountExternalIds: ReadonlySet<string>;
  readonly botAccountExternalIds: ReadonlySet<string>;
}

export function collectMembershipProtectedAccounts(input: {
  defaults: Pick<DefaultProtectedAccounts, "tokenAccountExternalIds" | "botAccountExternalIds">;
  schema?: { readonly membershipProtectedAccounts?: readonly string[] };
}): readonly string[] {
  return [
    ...input.defaults.tokenAccountExternalIds,
    ...input.defaults.botAccountExternalIds,
    ...(input.schema?.membershipProtectedAccounts ?? []),
  ];
}

export async function loadDefaultProtectedAccounts(
  db: WorkerReconcileDb,
  config: AppConfig,
  systemId: string,
  clock: Clock = systemClock,
): Promise<DefaultProtectedAccounts> {
  const now = clock.now();
  const [activeAdmins, snapshotAccountRows] = await Promise.all([
    loadActiveAdminProtection(db, now, { bootstrapAdmin: config.bootstrapAdmin }),
    db
      .selectFrom("external_object")
      .select(["external_id", "name", "attrs"])
      .where("system_id", "=", systemId)
      .where("kind", "=", "account")
      .where("parent_external_id", "=", "")
      .execute(),
  ]);

  const { adminPersonIds, adminEmails } = activeAdmins;
  const identifiers: string[] = [...adminEmails];

  if (adminPersonIds.size > 0) {
    const adminExtAccounts = await db
      .selectFrom("external_account")
      .select(["external_id", "login"])
      .where("system_id", "=", systemId)
      .where("person_id", "in", [...adminPersonIds])
      .execute();
    for (const account of adminExtAccounts) {
      identifiers.push(account.external_id);
      if (account.login !== null) {
        identifiers.push(account.login);
      }
    }
  }

  const tokenAccountExternalIds = new Set<string>();
  const botAccountExternalIds = new Set<string>();
  for (const row of snapshotAccountRows) {
    if (isSnapshotAccountFlag(row.attrs, "bot")) {
      botAccountExternalIds.add(row.external_id);
    }
    if (!isSnapshotAccountFlag(row.attrs, "tokenAccount")) {
      continue;
    }
    tokenAccountExternalIds.add(row.external_id);
    identifiers.push(row.external_id);
    if (row.name !== null) {
      identifiers.push(row.name);
    }
    const login = readSnapshotStringAttr(row.attrs, "login");
    if (login !== undefined) {
      identifiers.push(login);
    }
    const email = readSnapshotStringAttr(row.attrs, "email");
    if (email !== undefined) {
      identifiers.push(email);
    }
  }

  return {
    identifiers,
    adminPersonIds,
    adminEmails,
    tokenAccountExternalIds,
    botAccountExternalIds,
  };
}

export function withReconcileAfterSnapshot(
  registry: OutboxRegistry,
  deps: ReconcileHandlerDeps,
): OutboxRegistry {
  const snapshot = registry.getInternal("refresh_snapshot");
  if (!snapshot) {
    return registry;
  }

  const secretValues = deps.secretValues ?? [];
  const outbox = createOutbox({ boss: deps.boss, outboxConfig: deps.config.outbox });
  const notifier = createNotifier({
    boss: deps.boss,
    config: deps.config,
    outboxConfig: deps.config.outbox,
  });

  const reconcile = async (
    ctx: OutboxHandlerContext,
    systemId: string,
    snapshotAt?: Date,
  ): Promise<void> => {
    const system = await ctx.db
      .selectFrom("target_system")
      .select(["code"])
      .where("id", "=", systemId)
      .executeTakeFirst();
    const systemConfig = system && deps.config.systems.find((entry) => entry.code === system.code);
    if (!systemConfig) {
      return;
    }

    const defaults = await loadDefaultProtectedAccounts(ctx.db, deps.config, systemId, ctx.clock);
    const schema = getConnectorSchema(systemConfig.type, systemConfig.connection);
    const membershipProtectedAccounts = collectMembershipProtectedAccounts({
      defaults,
      schema,
    });
    const configuredProtectedAccounts = Array.isArray(systemConfig.connection?.protectedAccounts)
      ? systemConfig.connection.protectedAccounts.filter(
          (value): value is string => typeof value === "string" && value.trim().length > 0,
        )
      : [];

    const parsedDirectRoles =
      systemConfig.type === KEYCLOAK_CONNECTOR_TYPE
        ? keycloakDirectRolesSchema.safeParse(systemConfig.connection?.directRoles)
        : undefined;

    const result = await runSystemReconcile(ctx.db, systemId, {
      clock: ctx.clock,
      ceiling: getEffectiveSystemCeiling(
        systemConfig.reconcileCeiling,
        deps.config.reconcileCeiling,
      ),
      identitySystem: deps.config.auth.identitySystem,
      reconcileRestoreDeletedAccounts:
        systemConfig.reconcileRestoreDeletedAccounts !== false &&
        systemConfig.connection?.createAccounts !== false,
      accountDirectory: schema?.accountDirectory,
      schema,
      snapshotAt,
      protectedAccounts: [...defaults.identifiers, ...configuredProtectedAccounts],
      membershipProtectedAccounts,
      excludedAccounts: [...excludedImportAccounts(systemConfig.connection)],
      ...(parsedDirectRoles?.success ? { directRoles: parsedDirectRoles.data } : {}),
      outbox,
      notify: (trx, event) => notifier.notify(trx, event),
      secretValues,
      logger: deps.logger,
    });
    if (result.status === "failed") {
      deps.logger?.error("reconcile run failed", { system: system.code, error: result.error });
    }
  };

  return {
    register: (operation, registration) => registry.register(operation, registration),
    has: (operation) => registry.has(operation),
    operations: () => registry.operations(),
    getInternal: (operation) =>
      operation === "refresh_snapshot"
        ? {
            execute: async (row, ctx): Promise<JsonValue | undefined> => {
              const result = await snapshot.execute(row, ctx);
              if (row.system_id !== null) {
                const timestamp =
                  result === undefined ? undefined : readSnapshotStringAttr(result, "snapshotAt");
                const snapshotAt = timestamp === undefined ? undefined : new Date(timestamp);
                await reconcile(
                  ctx,
                  row.system_id,
                  snapshotAt && !Number.isNaN(snapshotAt.getTime()) ? snapshotAt : undefined,
                );
              }
              return result === undefined ? undefined : result;
            },
            ...(snapshot.onFailure ? { onFailure: snapshot.onFailure } : {}),
          }
        : registry.getInternal(operation),
  };
}
