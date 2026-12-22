import type { AppConfig } from "@dopusk/config";
import {
  KEYCLOAK_CONNECTOR_TYPE,
  keycloakDirectRolesSchema,
} from "@dopusk/connector-keycloak/schema";
import {
  CONNECTOR_ERROR_REASONS,
  type Connector,
  type ConnectorAccount,
  type ConnectorErrorReason,
  type ExternalRef,
  type MutationResult,
  type TargetedDirectRoleRemovalResult,
} from "@dopusk/connector-kit";
import {
  type Actor,
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  audit,
  flushTransactionAuditLogs,
  getConnectorSchema,
  isDriftAccountProtected,
  loadActiveAdminProtection,
  loadCatalogRoleCarriers,
  loadPreviousExternalIds,
  matchesAccountIdentifierSet,
  normalizeAccountIdentifiers,
  type OutboxFailureInfo,
  type OutboxRegistry,
  parseDriftDetails,
  resolveDirectRoleEffectiveMode,
  resolveEffectiveReconcileMode,
  snapshotGroupEnforceBlock,
  supportsTargetedDirectRoleRemoval,
  TaskError,
  type WorkerLogger,
  withPreviousExternalIds,
} from "@dopusk/core";
import type { DopuskDatabase, Json } from "@dopusk/db";
import type { Notifier } from "@dopusk/notify";
import { toTaskError } from "./common";

type DbTransaction = Parameters<
  Parameters<ReturnType<DopuskDatabase["transaction"]>["execute"]>[0]
>[0];

const SYSTEM_ACTOR: Actor = { kind: "system", login: "system" };
const CONNECTOR_REASON_SET: ReadonlySet<string> = new Set(CONNECTOR_ERROR_REASONS);

export interface ResolveDriftHandlerDeps {
  config: AppConfig;
  resolveConnector: (systemCode: string) => Connector;
  notifier: Notifier;
  secretValues?: readonly string[];
  logger?: WorkerLogger;
  onSecretRejected?: (systemCode: string, error: unknown) => Promise<void>;
}

function isPlainRecord(value: Json | undefined): value is Record<string, Json | undefined> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseExternalRef(raw: Json, entitlementId: string): ExternalRef {
  if (!isPlainRecord(raw) || typeof raw.object !== "string" || raw.object.trim() === "") {
    throw new TaskError("permanent", `Entitlement ${entitlementId} has invalid external_ref`, {
      code: "group_missing",
    });
  }
  return { ...raw, object: raw.object };
}

function extractSnapshotEmail(attrs: Json | undefined): string | undefined {
  if (!isPlainRecord(attrs) || typeof attrs.email !== "string") {
    return undefined;
  }
  const trimmed = attrs.email.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isConnectorErrorReason(value: string | undefined): value is ConnectorErrorReason {
  return value !== undefined && CONNECTOR_REASON_SET.has(value);
}

function normalizeFailureReason(error: OutboxFailureInfo): ConnectorErrorReason {
  if (isConnectorErrorReason(error.code)) {
    return error.code;
  }
  return error.kind === "retryable" ? "system_unavailable" : "unknown";
}

interface TokenAccountConnector {
  getTokenAccount(): Promise<(ConnectorAccount & { readonly email?: string }) | undefined>;
}

function hasGetTokenAccount(connector: Connector): connector is Connector & TokenAccountConnector {
  return (
    "getTokenAccount" in connector &&
    typeof (connector as { getTokenAccount?: unknown }).getTokenAccount === "function"
  );
}

async function readConnectorTokenIdentifiers(connector: Connector): Promise<readonly string[]> {
  if (!hasGetTokenAccount(connector)) {
    return [];
  }
  const tokenAccount = await connector.getTokenAccount();
  if (!tokenAccount) {
    throw new TaskError("retryable", "Unable to determine connector token account", {
      code: "system_unavailable",
    });
  }
  return [tokenAccount.externalId, tokenAccount.login, tokenAccount.email].filter(
    (value): value is string => typeof value === "string" && value.trim().length > 0,
  );
}

export function registerResolveDriftHandler(
  registry: OutboxRegistry,
  deps: ResolveDriftHandlerDeps,
): OutboxRegistry {
  const secretValues = deps.secretValues ?? [];

  registry.register("resolve_drift", {
    execute: async (task, ctx) => {
      const now = ctx.clock.now();
      let committedTrx: DbTransaction | undefined;

      const outcome = await ctx.db.transaction().execute(async (trx) => {
        committedTrx = trx;
        const drift = await trx
          .selectFrom("drift_event")
          .selectAll()
          .where("id", "=", task.driftEventId)
          .forUpdate()
          .executeTakeFirst();

        if (!drift) {
          throw new TaskError("permanent", `Drift event ${task.driftEventId} not found`, {
            code: "unknown",
          });
        }
        if (drift.resolved_at !== null) {
          return { status: "already_resolved", result: "noop" as const };
        }
        if (drift.kind !== "extra" && drift.kind !== "direct_role") {
          throw new TaskError(
            "permanent",
            `Drift event ${drift.id} kind "${drift.kind}" is not supported by resolve_drift`,
            { code: "unknown" },
          );
        }

        const currentTask = await trx
          .selectFrom("outbox_task")
          .select("requested_by")
          .where("id", "=", task.id)
          .executeTakeFirst();
        const requestedBy = currentTask !== undefined ? currentTask.requested_by : task.requestedBy;

        if (drift.kind === "direct_role") {
          const account =
            drift.external_account_id !== null
              ? await trx
                  .selectFrom("external_account")
                  .select(["id", "system_id", "external_id", "login", "person_id"])
                  .where("id", "=", drift.external_account_id)
                  .forUpdate()
                  .executeTakeFirst()
              : undefined;
          if (!account) {
            throw new TaskError("permanent", `Drift event ${drift.id} has no external account`, {
              code: "account_missing",
            });
          }

          const system = await trx
            .selectFrom("target_system")
            .select(["id", "code", "name", "connector_type"])
            .where("id", "=", account.system_id)
            .executeTakeFirstOrThrow();

          const systemConfig = deps.config.systems.find((entry) => entry.code === system.code);
          const connection =
            systemConfig?.type === system.connector_type ? systemConfig.connection : undefined;
          const schema = getConnectorSchema(system.connector_type, connection);
          const parsedDirectRoles =
            system.connector_type === KEYCLOAK_CONNECTOR_TYPE
              ? keycloakDirectRolesSchema.safeParse(connection?.directRoles)
              : undefined;
          const directRolesIgnored =
            system.connector_type !== KEYCLOAK_CONNECTOR_TYPE ||
            (parsedDirectRoles?.success && parsedDirectRoles.data.mode === "ignore");

          if (directRolesIgnored) {
            if (requestedBy === null) {
              await audit(
                trx,
                SYSTEM_ACTOR,
                {
                  action: AUDIT_ACTION.DRIFT_ENFORCE_SKIPPED,
                  objectType: AUDIT_OBJECT_TYPE.DRIFT_EVENT,
                  objectId: Number(drift.id),
                  details: {
                    mode: "automatic",
                    kind: "direct_role",
                    skipReason: "direct_roles_ignored",
                    operation: "resolve_drift",
                    taskId: Number(task.id),
                    systemCode: system.code,
                    systemName: system.name,
                  },
                },
                { clock: ctx.clock, secretValues },
              );
              return { status: "skipped", result: "noop" as const, reason: "direct_roles_ignored" };
            }
            throw new TaskError("permanent", "Direct role removal is disabled for this system", {
              code: "unknown",
            });
          }

          if (requestedBy === null) {
            const systemCeiling = systemConfig?.reconcileCeiling ?? "observe";
            const effective = resolveDirectRoleEffectiveMode(
              await loadCatalogRoleCarriers(trx, system.id),
              parseDriftDetails(drift.details).catalogRoles ?? [],
              { systemCeiling, globalCeiling: deps.config.reconcileCeiling },
            );
            if (effective.mode !== "enforce") {
              await audit(
                trx,
                SYSTEM_ACTOR,
                {
                  action: AUDIT_ACTION.DRIFT_ENFORCE_SKIPPED,
                  objectType: AUDIT_OBJECT_TYPE.DRIFT_EVENT,
                  objectId: Number(drift.id),
                  details: {
                    mode: "automatic",
                    kind: "direct_role",
                    skipReason: effective.reason,
                    operation: "resolve_drift",
                    taskId: Number(task.id),
                    systemCode: system.code,
                    systemName: system.name,
                    systemCeiling,
                    effectiveMode: effective.mode,
                    ...(deps.config.reconcileCeiling !== undefined
                      ? { globalCeiling: deps.config.reconcileCeiling }
                      : {}),
                  },
                },
                { clock: ctx.clock, secretValues },
              );
              return { status: "skipped", result: "noop" as const, reason: effective.reason };
            }
          }

          const [snapshotAccount, activeAdmins, person] = await Promise.all([
            trx
              .selectFrom("external_object")
              .select("attrs")
              .where("system_id", "=", system.id)
              .where("kind", "=", "account")
              .where("parent_external_id", "=", "")
              .where("external_id", "=", account.external_id)
              .executeTakeFirst(),
            loadActiveAdminProtection(trx, now, {
              bootstrapAdmin: deps.config.bootstrapAdmin,
            }),
            account.person_id !== null
              ? trx
                  .selectFrom("person")
                  .select(["id", "login", "full_name", "email"])
                  .where("id", "=", account.person_id)
                  .executeTakeFirst()
              : Promise.resolve(undefined),
          ]);
          const snapshotEmail = extractSnapshotEmail(snapshotAccount?.attrs);
          const personEmail = person?.email?.trim() || undefined;
          const configuredProtected = Array.isArray(connection?.protectedAccounts)
            ? connection.protectedAccounts.filter(
                (value): value is string => typeof value === "string" && value.trim().length > 0,
              )
            : [];
          const protectedAccounts = [
            ...(schema?.membershipProtectedAccounts ?? []),
            ...configuredProtected,
            ...activeAdmins.adminEmails,
          ];
          const isProtected =
            (account.person_id !== null && activeAdmins.adminPersonIds.has(account.person_id)) ||
            isDriftAccountProtected({
              account,
              snapshotAttrs: snapshotAccount?.attrs,
              snapshotEmail,
              protectedAccounts,
              connection,
            }) ||
            (personEmail !== undefined &&
              personEmail !== snapshotEmail &&
              isDriftAccountProtected({
                account,
                snapshotAttrs: snapshotAccount?.attrs,
                snapshotEmail: personEmail,
                protectedAccounts,
                connection,
              }));
          if (isProtected) {
            throw new TaskError(
              "permanent",
              `Account "${account.login ?? account.external_id}" is protected`,
              { code: "protected_account" },
            );
          }

          let connector: Connector;
          try {
            connector = deps.resolveConnector(system.code);
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            throw new TaskError("permanent", msg, { code: "unknown", cause: error });
          }

          if (!supportsTargetedDirectRoleRemoval(connector)) {
            throw new TaskError(
              "permanent",
              `Connector "${system.code}" does not support targeted direct role removal`,
              { code: "unknown" },
            );
          }

          const connectorAccount: ConnectorAccount = {
            externalId: account.external_id,
            ...(account.login !== null ? { login: account.login } : {}),
          };
          const roleKeys = parseDriftDetails(drift.details).directRoles ?? [];

          let removal: TargetedDirectRoleRemovalResult;
          try {
            const tokenIdentifiers = await readConnectorTokenIdentifiers(connector);
            if (
              tokenIdentifiers.length > 0 &&
              matchesAccountIdentifierSet(
                account,
                snapshotEmail,
                normalizeAccountIdentifiers(tokenIdentifiers),
              )
            ) {
              throw new TaskError(
                "permanent",
                `Account "${account.login ?? account.external_id}" is protected`,
                { code: "protected_account" },
              );
            }
            removal = await connector.removeDirectRoles(connectorAccount, roleKeys);
          } catch (error) {
            if (error instanceof TaskError) {
              throw error;
            }
            await deps.onSecretRejected?.(system.code, error);
            toTaskError(error, secretValues);
          }

          if (removal.remainingDirectRoles.length > 0) {
            const retryableReason = removal.hasRetryableFailure
              ? (removal.remainingDirectRoles.find((entry) => entry.reason === "system_unavailable")
                  ?.reason ?? "system_unavailable")
              : (removal.remainingDirectRoles[0]?.reason ?? "unknown");
            throw new TaskError(
              removal.hasRetryableFailure ? "retryable" : "permanent",
              `Failed to remove ${removal.remainingDirectRoles.length} direct role(s) for account "${account.login ?? account.external_id}"`,
              {
                code: retryableReason,
                details: {
                  ...(removal.removedDirectRoles.length > 0
                    ? { removedDirectRoles: [...removal.removedDirectRoles] }
                    : {}),
                  remainingDirectRoles: removal.remainingDirectRoles.map((entry) => ({
                    role: entry.role,
                    reason: entry.reason,
                  })),
                },
              },
            );
          }

          await trx
            .updateTable("drift_event")
            .set({ resolved_at: now, resolution: "enforced", last_error: null })
            .where("id", "=", drift.id)
            .execute();

          await audit(
            trx,
            SYSTEM_ACTOR,
            {
              action: AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP,
              objectType: AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT,
              objectId: Number(account.id),
              details: {
                operation: "resolve_drift",
                kind: "direct_role",
                result: removal.result,
                systemCode: system.code,
                accountId: Number(account.id),
                externalId: account.external_id,
                ...(account.login !== null ? { accountLogin: account.login } : {}),
                ...(person ? { personId: Number(person.id) } : {}),
                ...(removal.removedDirectRoles.length > 0
                  ? { removedDirectRoles: [...removal.removedDirectRoles] }
                  : {}),
                ...(requestedBy !== null ? { requestedBy: Number(requestedBy) } : {}),
              },
            },
            { clock: ctx.clock, secretValues },
          );

          await audit(
            trx,
            SYSTEM_ACTOR,
            {
              action: AUDIT_ACTION.DRIFT_RESOLVED,
              objectType: AUDIT_OBJECT_TYPE.DRIFT_EVENT,
              objectId: Number(drift.id),
              details: {
                reason: "reconcile_enforced",
                kind: "direct_role",
                result: removal.result,
                systemCode: system.code,
                systemName: system.name,
                accountId: Number(account.id),
                externalId: account.external_id,
                ...(account.login !== null ? { accountLogin: account.login } : {}),
                ...(person
                  ? {
                      personId: Number(person.id),
                      personLogin: person.login,
                      personName: person.full_name,
                    }
                  : {}),
                ...(removal.removedDirectRoles.length > 0
                  ? { removedDirectRoles: [...removal.removedDirectRoles] }
                  : {}),
                ...(requestedBy !== null ? { requestedBy: Number(requestedBy) } : {}),
              },
            },
            { clock: ctx.clock, secretValues },
          );

          return {
            status: "enforced",
            result: removal.result,
            ...(removal.removedDirectRoles.length > 0
              ? { removedDirectRoles: [...removal.removedDirectRoles] }
              : {}),
          };
        }

        const entitlement = await trx
          .selectFrom("entitlement")
          .innerJoin("target_system", "target_system.id", "entitlement.system_id")
          .select((eb) => [
            "entitlement.id",
            "entitlement.system_id",
            "entitlement.code",
            "entitlement.name",
            "entitlement.external_ref",
            "entitlement.reconcile_mode",
            eb.ref("target_system.code").as("system_code"),
            eb.ref("target_system.name").as("system_name"),
            eb.ref("target_system.connector_type").as("connector_type"),
          ])
          .where("entitlement.id", "=", drift.entitlement_id)
          .executeTakeFirstOrThrow();

        const systemConfig = deps.config.systems.find(
          (entry) => entry.code === entitlement.system_code,
        );
        const connection =
          systemConfig?.type === entitlement.connector_type ? systemConfig.connection : undefined;
        const schema = getConnectorSchema(entitlement.connector_type, connection);

        if (requestedBy === null) {
          const systemCeiling = systemConfig?.reconcileCeiling ?? "observe";
          const effective = resolveEffectiveReconcileMode({
            entitlementMode: entitlement.reconcile_mode,
            systemCeiling,
            globalCeiling: deps.config.reconcileCeiling,
          });
          const reason =
            effective.reason ??
            (await snapshotGroupEnforceBlock(
              trx,
              systemConfig && getConnectorSchema(systemConfig.type, systemConfig.connection),
              entitlement.system_id,
              entitlement.external_ref,
            ));
          if (reason) {
            await audit(
              trx,
              SYSTEM_ACTOR,
              {
                action: AUDIT_ACTION.DRIFT_ENFORCE_SKIPPED,
                objectType: AUDIT_OBJECT_TYPE.DRIFT_EVENT,
                objectId: Number(drift.id),
                details: {
                  mode: "automatic",
                  skipReason: reason,
                  operation: "resolve_drift",
                  taskId: Number(task.id),
                  entitlementId: Number(entitlement.id),
                  entitlementCode: entitlement.code,
                  entitlementName: entitlement.name,
                  entitlementMode: entitlement.reconcile_mode,
                  systemCode: entitlement.system_code,
                  systemName: entitlement.system_name,
                  systemCeiling,
                  effectiveMode: effective.mode === "enforce" ? "observe" : effective.mode,
                  ...(deps.config.reconcileCeiling !== undefined
                    ? { globalCeiling: deps.config.reconcileCeiling }
                    : {}),
                },
              },
              { clock: ctx.clock, secretValues },
            );
            return { status: "skipped", result: "noop" as const, reason };
          }
        }

        const account =
          drift.external_account_id !== null
            ? await trx
                .selectFrom("external_account")
                .select(["id", "external_id", "login", "person_id"])
                .where("id", "=", drift.external_account_id)
                .forUpdate()
                .executeTakeFirst()
            : undefined;
        if (!account) {
          throw new TaskError("permanent", `Drift event ${drift.id} has no external account`, {
            code: "account_missing",
          });
        }

        const snapshotAccount = await trx
          .selectFrom("external_object")
          .select("attrs")
          .where("system_id", "=", entitlement.system_id)
          .where("kind", "=", "account")
          .where("parent_external_id", "=", "")
          .where("external_id", "=", account.external_id)
          .executeTakeFirst();
        const snapshotEmail = extractSnapshotEmail(snapshotAccount?.attrs);
        if (
          isDriftAccountProtected({
            account,
            snapshotAttrs: snapshotAccount?.attrs,
            snapshotEmail,
            protectedAccounts: schema?.membershipProtectedAccounts,
            connection,
          })
        ) {
          throw new TaskError(
            "permanent",
            `Account "${account.login ?? account.external_id}" is protected`,
            { code: "protected_account" },
          );
        }

        let person: { id: string; login: string; full_name: string } | undefined;
        if (account.person_id !== null) {
          const [personRow, openGrant] = await Promise.all([
            trx
              .selectFrom("person")
              .select(["id", "login", "full_name"])
              .where("id", "=", account.person_id)
              .executeTakeFirst(),
            trx
              .selectFrom("access_grant")
              .select(["id"])
              .where("person_id", "=", account.person_id)
              .where("entitlement_id", "=", entitlement.id)
              .where("status", "in", ["pending", "active", "revoking"])
              .forUpdate()
              .executeTakeFirst(),
          ]);
          person = personRow;

          if (openGrant) {
            await trx
              .updateTable("drift_event")
              .set({ resolved_at: now, resolution: "disappeared", last_error: null })
              .where("id", "=", drift.id)
              .execute();

            await audit(
              trx,
              SYSTEM_ACTOR,
              {
                action: AUDIT_ACTION.DRIFT_RESOLVED,
                objectType: AUDIT_OBJECT_TYPE.DRIFT_EVENT,
                objectId: Number(drift.id),
                details: {
                  reason: "disappeared",
                  grantId: Number(openGrant.id),
                  entitlementId: Number(entitlement.id),
                  entitlementCode: entitlement.code,
                  entitlementName: entitlement.name,
                  systemCode: entitlement.system_code,
                  systemName: entitlement.system_name,
                  accountId: Number(account.id),
                  externalId: account.external_id,
                  personId: Number(account.person_id),
                  ...(person ? { personLogin: person.login, personName: person.full_name } : {}),
                },
              },
              { clock: ctx.clock, secretValues },
            );

            return { status: "disappeared", result: "noop" as const };
          }
        }

        const externalRef = parseExternalRef(entitlement.external_ref, entitlement.id);
        let connector: Connector;
        try {
          connector = deps.resolveConnector(entitlement.system_code);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          throw new TaskError("permanent", msg, { code: "unknown", cause: error });
        }

        const connectorAccount = withPreviousExternalIds(
          {
            externalId: account.external_id,
            ...(account.login !== null ? { login: account.login } : {}),
          },
          await loadPreviousExternalIds(trx, account.id),
        );

        const closeDisappeared = async () => {
          await trx
            .updateTable("drift_event")
            .set({ resolved_at: now, resolution: "disappeared", last_error: null })
            .where("id", "=", drift.id)
            .execute();

          await audit(
            trx,
            SYSTEM_ACTOR,
            {
              action: AUDIT_ACTION.DRIFT_RESOLVED,
              objectType: AUDIT_OBJECT_TYPE.DRIFT_EVENT,
              objectId: Number(drift.id),
              details: {
                reason: "disappeared",
                entitlementId: Number(entitlement.id),
                entitlementCode: entitlement.code,
                entitlementName: entitlement.name,
                systemCode: entitlement.system_code,
                systemName: entitlement.system_name,
                accountId: Number(account.id),
                externalId: account.external_id,
                ...(account.login !== null ? { accountLogin: account.login } : {}),
                ...(person
                  ? {
                      personId: Number(person.id),
                      personLogin: person.login,
                      personName: person.full_name,
                    }
                  : {}),
                ...(requestedBy !== null ? { requestedBy: Number(requestedBy) } : {}),
              },
            },
            { clock: ctx.clock, secretValues },
          );

          return { status: "disappeared", result: "noop" as const };
        };

        // A snapshot older than a rebinding reports the old ID again. A revocation for an ID the
        // system no longer has would reach the member the connector finds by address instead.
        let revokeAccount = connectorAccount;
        if (connector.resolveAccount) {
          let resolved: ConnectorAccount | null;
          try {
            resolved = await connector.resolveAccount(connectorAccount);
          } catch (error) {
            await deps.onSecretRejected?.(entitlement.system_code, error);
            toTaskError(error, secretValues);
          }
          if (resolved?.externalId !== account.external_id) {
            return closeDisappeared();
          }
          // The member can still disappear before the call: it must not move on to another one.
          revokeAccount = { ...connectorAccount, exactIdOnly: true };
        }

        let mutation: MutationResult;
        try {
          const tokenIdentifiers = await readConnectorTokenIdentifiers(connector);
          if (
            tokenIdentifiers.length > 0 &&
            matchesAccountIdentifierSet(
              account,
              snapshotEmail,
              normalizeAccountIdentifiers(tokenIdentifiers),
            )
          ) {
            throw new TaskError(
              "permanent",
              `Account "${account.login ?? account.external_id}" is protected`,
              { code: "protected_account" },
            );
          }
          mutation = await connector.revoke(revokeAccount, externalRef);
        } catch (error) {
          if (error instanceof TaskError) {
            throw error;
          }
          await deps.onSecretRejected?.(entitlement.system_code, error);
          toTaskError(error, secretValues);
        }
        if (mutation.result === "already" && mutation.accountMissing) {
          return closeDisappeared();
        }

        await trx
          .updateTable("drift_event")
          .set({ resolved_at: now, resolution: "enforced", last_error: null })
          .where("id", "=", drift.id)
          .execute();

        await audit(
          trx,
          SYSTEM_ACTOR,
          {
            action: AUDIT_ACTION.DRIFT_RESOLVED,
            objectType: AUDIT_OBJECT_TYPE.DRIFT_EVENT,
            objectId: Number(drift.id),
            details: {
              reason: "reconcile_enforced",
              result: mutation.result,
              entitlementId: Number(entitlement.id),
              entitlementCode: entitlement.code,
              entitlementName: entitlement.name,
              systemCode: entitlement.system_code,
              systemName: entitlement.system_name,
              accountId: Number(account.id),
              externalId: account.external_id,
              ...(account.login !== null ? { accountLogin: account.login } : {}),
              ...(person
                ? {
                    personId: Number(person.id),
                    personLogin: person.login,
                    personName: person.full_name,
                  }
                : {}),
              ...(requestedBy !== null ? { requestedBy: Number(requestedBy) } : {}),
            },
          },
          { clock: ctx.clock, secretValues },
        );

        await deps.notifier.notify(trx, {
          event: "drift.extra_removed",
          dedupeKey: `drift.extra_removed:${drift.id}`,
          payload: {
            resource: entitlement.name,
            personName: person?.full_name ?? account.login ?? account.external_id,
            systemName: entitlement.system_name,
            resolvedAt: now.toISOString(),
          },
        });

        return { status: "enforced", result: mutation.result };
      });

      if (committedTrx) {
        flushTransactionAuditLogs(committedTrx, deps.logger);
      }

      return outcome;
    },
    onFailure: async (trx, task, error) => {
      const newerTask = await trx
        .selectFrom("outbox_task")
        .select("id")
        .where("drift_event_id", "=", task.driftEventId)
        .where("operation", "=", "resolve_drift")
        .where("id", ">", task.id)
        .limit(1)
        .executeTakeFirst();
      if (newerTask) {
        return;
      }

      const reasonCode = normalizeFailureReason(error);
      await trx
        .updateTable("drift_event")
        .set({ last_error: reasonCode })
        .where("id", "=", task.driftEventId)
        .where("resolved_at", "is", null)
        .execute();
    },
  });

  return registry;
}
