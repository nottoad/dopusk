import type { AppConfig } from "@dopusk/config";
import type { Connector } from "@dopusk/connector-kit";
import {
  type Actor,
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  audit,
  createOutbox,
  executeSyncGrant,
  failSyncGrant,
  flushTransactionAuditLogs,
  getConnectorSchema,
  isCascadeGrantSyncKey,
  isSyncRaceReconcileKey,
  type OutboxHandlerContext,
  type OutboxRegistry,
  type OutboxTaskFor,
  reconcileFailedSync,
  resolveEffectiveReconcileMode,
  snapshotGroupEnforceBlock,
  type WorkerLogger,
} from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";
import { createNotifier } from "@dopusk/notify";
import { getMeter, traceConnectorCall } from "@dopusk/observability";
import type { PgBoss } from "pg-boss";
import { classifyConnectorFailureKind, recordConnectorError } from "../metrics";

type DbTransaction = Parameters<
  Parameters<ReturnType<DopuskDatabase["transaction"]>["execute"]>[0]
>[0];

const SYSTEM_ACTOR: Actor = { kind: "system", login: "system" };

export interface GrantHandlerDeps {
  config: AppConfig;
  boss: PgBoss;
  resolveConnector: (systemCode: string) => Connector;
  secretValues?: readonly string[];
  logger?: WorkerLogger;
  onSecretRejected: (systemCode: string, error: unknown) => Promise<void>;
  onApprovalToGrantingDuration?: (durationSeconds: number, systemCode: string) => void;
}

const DURATION_BUCKET_BOUNDARIES_SECONDS = [0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600];

function supportsAccountCreationForSystem(
  config: AppConfig,
  systemCode: string,
  connector: Connector,
): boolean {
  const system = config.systems.find((entry) => entry.code === systemCode);
  if (
    system &&
    "createAccounts" in system.connection &&
    system.connection.createAccounts === false
  ) {
    return false;
  }
  return (
    typeof connector.ensureAccount === "function" &&
    connector.describe().capabilities.includes("ensureAccount")
  );
}

// It takes an access back, so the limits on granting one automatically do not apply to it.
function isCompensation({ payload }: OutboxTaskFor<"sync_grant">): boolean {
  return (
    payload !== null &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    payload.compensation === true
  );
}

async function skipAutomaticMissingSyncIfNotEnforced(
  ctx: OutboxHandlerContext,
  task: OutboxTaskFor<"sync_grant">,
  deps: Pick<GrantHandlerDeps, "config" | "logger">,
  secretValues: readonly string[],
): Promise<{ status: "skipped"; result: "noop"; reason: string } | null> {
  if (
    isCompensation(task) ||
    task.requestedBy !== null ||
    isCascadeGrantSyncKey(task.idempotencyKey, task.grantId) ||
    isSyncRaceReconcileKey(task.idempotencyKey, task.grantId)
  ) {
    return null;
  }

  let committedTrx: DbTransaction | undefined;
  const skipped = await ctx.db.transaction().execute(async (trx) => {
    committedTrx = trx;
    const grant = await trx
      .selectFrom("access_grant")
      .select(["id", "status", "entitlement_id"])
      .where("id", "=", task.grantId)
      .forUpdate()
      .executeTakeFirst();
    if (grant?.status !== "active") {
      return null;
    }

    const currentTask = await trx
      .selectFrom("outbox_task")
      .select("requested_by")
      .where("id", "=", task.id)
      .executeTakeFirst();
    if (currentTask && currentTask.requested_by !== null) {
      return null;
    }

    const openMissingDrifts = await trx
      .selectFrom("drift_event")
      .select("id")
      .where("grant_id", "=", grant.id)
      .where("kind", "=", "missing")
      .where("resolved_at", "is", null)
      .orderBy("id", "asc")
      .forUpdate()
      .execute();
    if (openMissingDrifts.length === 0) {
      return null;
    }

    const entitlement = await trx
      .selectFrom("entitlement")
      .innerJoin("target_system", "target_system.id", "entitlement.system_id")
      .select((eb) => [
        "entitlement.id",
        "entitlement.code",
        "entitlement.name",
        "entitlement.reconcile_mode",
        "entitlement.system_id",
        "entitlement.external_ref",
        eb.ref("target_system.code").as("system_code"),
        eb.ref("target_system.name").as("system_name"),
      ])
      .where("entitlement.id", "=", grant.entitlement_id)
      .executeTakeFirstOrThrow();

    const systemConfig = deps.config.systems.find(
      (entry) => entry.code === entitlement.system_code,
    );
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
    if (!reason) {
      return null;
    }

    for (const drift of openMissingDrifts) {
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
            operation: "sync_grant",
            taskId: Number(task.id),
            grantId: Number(grant.id),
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
    }

    return {
      status: "skipped" as const,
      result: "noop" as const,
      reason,
    };
  });

  if (skipped && committedTrx) {
    flushTransactionAuditLogs(committedTrx, deps.logger);
  }
  return skipped;
}

function wrapGrantConnector(
  systemCode: string,
  connector: Connector,
  endAlreadyDecided: () => Promise<boolean>,
  secretValues: readonly string[],
): Connector {
  return new Proxy(connector, {
    get(target, prop, receiver) {
      if (prop === "grant") {
        return async (
          account: Parameters<Connector["grant"]>[0],
          ref: Parameters<Connector["grant"]>[1],
          options?: Parameters<Connector["grant"]>[2],
        ) => {
          try {
            return await traceConnectorCall(
              systemCode,
              "grant",
              () => target.grant(account, ref, options),
              { secretValues },
            );
          } catch (error) {
            recordConnectorError(systemCode, classifyConnectorFailureKind(error));
            throw error;
          }
        };
      }
      if (prop === "revoke") {
        return async (
          account: Parameters<Connector["revoke"]>[0],
          ref: Parameters<Connector["revoke"]>[1],
          options?: Parameters<Connector["revoke"]>[2],
        ) => {
          try {
            const revokeFn =
              "revokePasswordAfterDecision" in target &&
              typeof target.revokePasswordAfterDecision === "function" &&
              (await endAlreadyDecided())
                ? target.revokePasswordAfterDecision.bind(target)
                : target.revoke.bind(target);
            return await traceConnectorCall(
              systemCode,
              "revoke",
              () => revokeFn(account, ref, options),
              { secretValues },
            );
          } catch (error) {
            recordConnectorError(systemCode, classifyConnectorFailureKind(error));
            throw error;
          }
        };
      }
      if (prop === "createServiceAccount" && typeof target.createServiceAccount === "function") {
        const createServiceAccount = target.createServiceAccount.bind(target);
        return async (
          ref: Parameters<NonNullable<Connector["createServiceAccount"]>>[0],
          options: Parameters<NonNullable<Connector["createServiceAccount"]>>[1],
        ) => {
          try {
            return await traceConnectorCall(
              systemCode,
              "createServiceAccount",
              () => createServiceAccount(ref, options),
              { secretValues },
            );
          } catch (error) {
            recordConnectorError(systemCode, classifyConnectorFailureKind(error));
            throw error;
          }
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function registerGrantHandlers(
  registry: OutboxRegistry,
  deps: GrantHandlerDeps,
): OutboxRegistry {
  const secretValues = deps.secretValues ?? [];
  const outbox = createOutbox({ boss: deps.boss, outboxConfig: deps.config.outbox });
  const notifier = createNotifier({
    boss: deps.boss,
    config: deps.config,
    outboxConfig: deps.config.outbox,
  });
  const durationHistogram = getMeter().createHistogram("approval_to_granting_duration_seconds", {
    description: "Duration in seconds from approval to granting",
    unit: "s",
    advice: {
      explicitBucketBoundaries: DURATION_BUCKET_BOUNDARIES_SECONDS,
    },
  });

  registry.register("sync_grant", {
    execute: async (task, ctx) => {
      const skipped = await skipAutomaticMissingSyncIfNotEnforced(ctx, task, deps, secretValues);
      if (skipped) {
        return skipped;
      }

      const endAlreadyDecided = async () => {
        const grant = await ctx.db
          .selectFrom("access_grant")
          .select(["status", "revoke_reason"])
          .where("id", "=", task.grantId)
          .executeTakeFirst();
        return (
          grant?.status === "revoking" &&
          grant.revoke_reason !== null &&
          grant.revoke_reason !== "expired"
        );
      };

      const outcome = await executeSyncGrant(ctx, task, {
        resolveConnector: (systemCode) =>
          wrapGrantConnector(
            systemCode,
            deps.resolveConnector(systemCode),
            endAlreadyDecided,
            secretValues,
          ),
        outbox,
        reconcileConfig: deps.config,
        notify: (trx, event) => notifier.notify(trx, event),
        supportsAccountCreation: (systemCode, connector) =>
          supportsAccountCreationForSystem(deps.config, systemCode, connector),
        onSecretRejected: deps.onSecretRejected,
        onApprovalToGrantingDuration: (durationSeconds, systemCode) => {
          durationHistogram.record(durationSeconds, { system: systemCode });
          deps.onApprovalToGrantingDuration?.(durationSeconds, systemCode);
        },
        secretValues,
        logger: deps.logger,
      });

      return { status: outcome.status, result: outcome.result };
    },
    onFailure: async (trx, task, error, ctx) => {
      await reconcileFailedSync(trx, task, outbox);
      await failSyncGrant(
        trx,
        task,
        error,
        {
          notify: (t, event) => notifier.notify(t, event),
          outbox,
          secretValues,
        },
        ctx,
      );
    },
  });

  return registry;
}
