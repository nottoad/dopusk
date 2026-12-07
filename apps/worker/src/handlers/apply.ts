import { type AppConfig, redactSecrets } from "@dopusk/config";
import {
  CONNECTOR_ERROR_REASONS,
  type Connector,
  type ConnectorErrorReason,
  type MutationResult,
} from "@dopusk/connector-kit";
import {
  type Actor,
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  type AuditDetails,
  audit,
  flushTransactionAuditLogs,
  type OutboxFailureInfo,
  type OutboxRegistry,
  outboxIdempotencyKey,
  resolveEffectiveReconcileMode,
  TaskError,
  type WorkerLogger,
} from "@dopusk/core";
import type { DopuskDatabase, JsonValue } from "@dopusk/db";
import type { Notifier } from "@dopusk/notify";
import { toTaskError } from "./common";

type DbTransaction = Parameters<
  Parameters<ReturnType<DopuskDatabase["transaction"]>["execute"]>[0]
>[0];

const SYSTEM_ACTOR: Actor = { kind: "system", login: "system" };
const CONNECTOR_REASON_SET: ReadonlySet<string> = new Set(CONNECTOR_ERROR_REASONS);

export interface ApplyHandlerDeps {
  config: AppConfig;
  resolveConnector: (systemCode: string) => Connector;
  notifier: Notifier;
  secretValues?: readonly string[];
  logger?: WorkerLogger;
  onSecretRejected: (systemCode: string, error: unknown) => Promise<void>;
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

function readRoleChanges(
  raw: unknown,
): { realmRoles: string[]; clientRoles: Array<{ client: string; role: string }> } | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const realmRoles = Array.isArray(obj.realmRoles)
    ? obj.realmRoles.filter((item): item is string => typeof item === "string")
    : [];
  const clientRoles: Array<{ client: string; role: string }> = [];
  if (Array.isArray(obj.clientRoles)) {
    for (const entry of obj.clientRoles) {
      if (
        entry !== null &&
        typeof entry === "object" &&
        !Array.isArray(entry) &&
        typeof (entry as Record<string, unknown>).client === "string" &&
        typeof (entry as Record<string, unknown>).role === "string"
      ) {
        clientRoles.push({
          client: (entry as { client: string }).client,
          role: (entry as { role: string }).role,
        });
      }
    }
  }
  return { realmRoles, clientRoles };
}

function sanitizeDetailsObject(raw: unknown): JsonValue {
  if (
    raw === null ||
    typeof raw === "string" ||
    typeof raw === "number" ||
    typeof raw === "boolean"
  ) {
    return raw;
  }
  if (Array.isArray(raw)) {
    return raw.map((item) => sanitizeDetailsObject(item));
  }
  if (typeof raw === "object") {
    const out: Record<string, JsonValue> = {};
    for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
      if (val !== undefined) {
        out[key] = sanitizeDetailsObject(val);
      }
    }
    return out;
  }
  return String(raw);
}

export function registerApplyHandler(
  registry: OutboxRegistry,
  deps: ApplyHandlerDeps,
): OutboxRegistry {
  const secretValues = deps.secretValues ?? [];

  registry.register("apply_entitlement", {
    execute: async (task, ctx) => {
      let committedTrx: DbTransaction | undefined;
      const outcome = await ctx.db.transaction().execute(async (trx) => {
        committedTrx = trx;
        const entitlement = await trx
          .selectFrom("entitlement")
          .select([
            "id",
            "system_id",
            "code",
            "name",
            "external_ref",
            "revision",
            "reconcile_mode",
            "retired_at",
          ])
          .where("id", "=", task.entitlementId)
          // Reconciliation can still insert rows that reference this entitlement.
          .forNoKeyUpdate()
          .executeTakeFirst();

        if (!entitlement) {
          throw new TaskError("permanent", `Entitlement ${task.entitlementId} not found`, {
            code: "unknown",
          });
        }

        const system = await trx
          .selectFrom("target_system")
          .select(["id", "code", "name"])
          .where("id", "=", entitlement.system_id)
          .executeTakeFirst();

        if (!system) {
          throw new TaskError("permanent", `Target system ${entitlement.system_id} not found`, {
            code: "unknown",
          });
        }

        const drift = await trx
          .selectFrom("drift_event")
          .select(["id", "last_error"])
          .where("entitlement_id", "=", entitlement.id)
          .where("kind", "=", "object")
          .where("resolved_at", "is", null)
          .forUpdate()
          .executeTakeFirst();
        const currentTask = await trx
          .selectFrom("outbox_task")
          .select("requested_by")
          .where("id", "=", task.id)
          .executeTakeFirst();
        const requestedBy = currentTask === undefined ? task.requestedBy : currentTask.requested_by;
        const auditContext = {
          taskId: Number(task.id),
          entitlementId: Number(entitlement.id),
          entitlementCode: entitlement.code,
          entitlementName: entitlement.name,
          systemCode: system.code,
          systemName: system.name,
        };
        if (requestedBy === null) {
          if (!drift) {
            return { result: "skipped" as const };
          }
          const systemCeiling =
            deps.config.systems.find((entry) => entry.code === system.code)?.reconcileCeiling ??
            "observe";
          const effective = resolveEffectiveReconcileMode({
            entitlementMode: entitlement.reconcile_mode,
            systemCeiling,
            globalCeiling: deps.config.reconcileCeiling,
          });
          if (effective.mode !== "enforce") {
            await audit(
              trx,
              SYSTEM_ACTOR,
              {
                action: AUDIT_ACTION.DRIFT_ENFORCE_SKIPPED,
                objectType: AUDIT_OBJECT_TYPE.DRIFT_EVENT,
                objectId: Number(drift.id),
                details: {
                  ...auditContext,
                  operation: task.operation,
                  mode: "automatic",
                  skipReason: effective.reason,
                  entitlementMode: entitlement.reconcile_mode,
                  systemCeiling,
                  effectiveMode: effective.mode,
                  ...(deps.config.reconcileCeiling !== undefined
                    ? { globalCeiling: deps.config.reconcileCeiling }
                    : {}),
                },
              },
              { clock: ctx.clock, secretValues },
            );
            return { result: "skipped" as const, reason: effective.reason };
          }
          if (
            drift.last_error !== null ||
            entitlement.retired_at !== null ||
            task.idempotencyKey !==
              outboxIdempotencyKey.applyEntitlement(entitlement.id, entitlement.revision)
          ) {
            return { result: "skipped" as const };
          }
        }

        let connector: Connector;
        try {
          connector = deps.resolveConnector(system.code);
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          throw new TaskError("permanent", redactSecrets(msg, secretValues), {
            code: "unknown",
            cause: error,
          });
        }

        if (!connector.ensureEntitlement) {
          return { result: "skipped" as const };
        }

        const schema = connector.describe();
        const parsedRef = schema.externalRef.safeParse(entitlement.external_ref);
        if (!parsedRef.success) {
          const summary = parsedRef.error.issues
            .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
            .join("; ");
          const hasObjectIssue = parsedRef.error.issues.some((issue) => issue.path[0] === "object");
          const hasRoleIssue = parsedRef.error.issues.some(
            (issue) => issue.path[0] === "realmRoles" || issue.path[0] === "clientRoles",
          );
          const code: ConnectorErrorReason = hasObjectIssue
            ? "group_missing"
            : hasRoleIssue
              ? "system_denied"
              : "unknown";
          throw new TaskError(
            "permanent",
            redactSecrets(
              `Entitlement ${entitlement.id} has invalid externalRef: ${summary}`,
              secretValues,
            ),
            { code },
          );
        }

        let applied: MutationResult;
        try {
          applied = await connector.ensureEntitlement(parsedRef.data);
        } catch (error) {
          await deps.onSecretRejected(system.code, error);
          toTaskError(error, secretValues, system.code);
        }

        if (drift) {
          const resolution = applied.result === "changed" ? "enforced" : "disappeared";
          await trx
            .updateTable("drift_event")
            .set({ resolved_at: ctx.clock.now(), resolution, last_error: null })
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
                ...auditContext,
                reason: resolution === "enforced" ? "reconcile_enforced" : "disappeared",
                result: applied.result,
                ...(requestedBy !== null ? { requestedBy: Number(requestedBy) } : {}),
              },
            },
            { clock: ctx.clock, secretValues },
          );
        }

        if (applied.result === "already") {
          return {
            result: "already" as const,
            object: parsedRef.data.object,
          };
        }

        const groupCreated = Boolean(applied.details?.groupCreated);
        const added = readRoleChanges(applied.details?.added) ?? {
          realmRoles: [],
          clientRoles: [],
        };
        const removed = readRoleChanges(applied.details?.removed) ?? {
          realmRoles: [],
          clientRoles: [],
        };

        let actorName = "system";
        if (requestedBy !== null) {
          const requester = await trx
            .selectFrom("person")
            .select(["full_name", "login"])
            .where("id", "=", requestedBy)
            .executeTakeFirst();
          if (requester) {
            actorName = requester.full_name.trim() || requester.login;
          }
        }

        const action = groupCreated ? AUDIT_ACTION.GROUP_CREATED : AUDIT_ACTION.GROUP_ROLES_CHANGED;
        const auditDetails: AuditDetails = {
          systemCode: system.code,
          entitlementCode: entitlement.code,
          revision: entitlement.revision,
          object: parsedRef.data.object,
          groupCreated,
          added,
          removed,
        };
        await audit(
          trx,
          SYSTEM_ACTOR,
          {
            action,
            objectType: AUDIT_OBJECT_TYPE.ENTITLEMENT,
            objectId: Number(entitlement.id),
            details: auditDetails,
          },
          { clock: ctx.clock, secretValues },
        );

        await deps.notifier.notify(trx, {
          event: "entitlement.roles_changed",
          dedupeKey: `entitlement.roles_changed:${task.id}`,
          payload: {
            resource: entitlement.name,
            systemName: system.name,
            actorName,
            changedAt: ctx.clock.now().toISOString(),
          },
        });

        return sanitizeDetailsObject({
          result: "changed",
          object: parsedRef.data.object,
          groupCreated,
          added,
          removed,
        });
      });

      if (committedTrx) {
        flushTransactionAuditLogs(committedTrx, deps.logger);
      }

      return outcome;
    },
    onFailure: async (trx, task, error, ctx) => {
      const latest = await trx
        .selectFrom("outbox_task")
        .select("id")
        .where("entitlement_id", "=", task.entitlementId)
        .where("operation", "=", "apply_entitlement")
        .orderBy("id", "desc")
        .limit(1)
        .executeTakeFirst();

      if (latest && latest.id !== task.id) {
        return;
      }

      const reasonCode = normalizeFailureReason(error);
      await trx
        .updateTable("outbox_task")
        .set({
          result: { kind: error.kind, code: reasonCode },
        })
        .where("id", "=", task.id)
        .execute();

      const entitlement = await trx
        .selectFrom("entitlement")
        .select(["id", "name", "system_id", "revision"])
        .where("id", "=", task.entitlementId)
        .executeTakeFirst();
      if (!entitlement) {
        return;
      }

      if (
        task.requestedBy !== null ||
        task.idempotencyKey ===
          outboxIdempotencyKey.applyEntitlement(entitlement.id, entitlement.revision)
      ) {
        await trx
          .updateTable("drift_event")
          .set({ last_error: reasonCode })
          .where("entitlement_id", "=", entitlement.id)
          .where("kind", "=", "object")
          .where("resolved_at", "is", null)
          .execute();
      }

      const system = await trx
        .selectFrom("target_system")
        .select(["name"])
        .where("id", "=", entitlement.system_id)
        .executeTakeFirst();
      if (!system) {
        return;
      }

      await deps.notifier.notify(trx, {
        event: "entitlement.apply_failed",
        dedupeKey: `entitlement.apply_failed:${task.id}`,
        payload: {
          entitlementId: entitlement.id,
          resource: entitlement.name,
          systemName: system.name,
          occurredAt: ctx.clock.now().toISOString(),
          reasonCode,
        },
      });
    },
  });

  return registry;
}
