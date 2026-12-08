import {
  type AppConfig,
  redactSecrets,
  type SystemConfig,
  scheduleIntervalToCron,
} from "@dopusk/config";
import {
  type ConnectionCheck,
  type Connector,
  ConnectorSecretRejectedError,
  type ExternalMember,
  type ExternalObject,
} from "@dopusk/connector-kit";
import {
  applySystemSnapshot,
  enqueueOutboxTask,
  type OutboxRegistry,
  type PersonNameFormat,
  saveSystemFavicon,
  type WorkerLogger,
  type WorkerScheduleRegistration,
} from "@dopusk/core";
import type { PgBoss } from "pg-boss";
import { usesIdentityLogin } from "./accounts";
import { resolveSystemAndConnector, toTaskError } from "./common";
import { type FaviconFetchFn, fetchSystemFavicon } from "./favicon";

export interface SnapshotHandlerDeps {
  config: AppConfig;
  resolveConnector: (systemCode: string) => Connector;
  secretValues?: readonly string[];
  logger?: WorkerLogger;
  onSecretRejected?: (systemCode: string, error: unknown) => Promise<void>;
  faviconFetch?: FaviconFetchFn;
  faviconTimeoutMs?: number;
}

export function intervalMsToCron(intervalMs: number): string {
  const cron = scheduleIntervalToCron(intervalMs);
  if (cron === null) {
    throw new RangeError(`Interval ${intervalMs}ms does not map to an exact cron schedule`);
  }
  return cron;
}

function connectionNameFormat(
  connection: Readonly<Record<string, unknown>> | undefined,
): PersonNameFormat {
  return connection?.nameFormat === "firstLast" ? "firstLast" : "lastFirst";
}

function connectionIdentityAccountField(system: SystemConfig | undefined): "externalId" | "login" {
  return system && usesIdentityLogin(system) ? "login" : "externalId";
}

export function registerSnapshotHandlers(
  registry: OutboxRegistry,
  deps: SnapshotHandlerDeps,
): OutboxRegistry {
  const secretValues = deps.secretValues ?? [];

  registry.register("check_connection", {
    execute: async (task, ctx) => {
      const { systemCode, connector } = await resolveSystemAndConnector(ctx, task.systemId, deps);
      let checkResult: ConnectionCheck;
      try {
        checkResult = await connector.check();
      } catch (error) {
        await deps.onSecretRejected?.(systemCode, error);
        toTaskError(error, secretValues, systemCode);
      }

      const version =
        checkResult.version !== undefined
          ? redactSecrets(checkResult.version, secretValues)
          : undefined;
      if (
        (checkResult.error && checkResult.credentialsRejected) ||
        checkResult.missingPermissions.some((permission) => permission === "authentication")
      ) {
        await deps.onSecretRejected?.(
          systemCode,
          new ConnectorSecretRejectedError(
            "Connector rejected credentials during connection check",
          ),
        );
      }

      const { reachable, error, missingPermissions, warnings } = checkResult;
      return {
        ok: error === undefined,
        reachable,
        ...(version !== undefined ? { version } : {}),
        missingPermissions: [...missingPermissions],
        warnings: [...warnings],
        checkedAt: ctx.clock.now().toISOString(),
        ...(error !== undefined ? { error } : {}),
      };
    },
  });

  registry.register("refresh_snapshot", {
    execute: async (task, ctx) => {
      const { systemId, systemCode, connector } = await resolveSystemAndConnector(
        ctx,
        task.systemId,
        deps,
      );

      // Capture before reading so a disable that runs concurrently with listing is never treated
      // as older than this snapshot.
      const observedAt = ctx.clock.now();
      let objects: readonly ExternalObject[];
      const membersByGroup = new Map<string, readonly ExternalMember[]>();
      try {
        objects = await connector.listObjects();
        for (const obj of objects) {
          if (obj.kind === "group") {
            const members = await connector.listMembers(obj.externalId);
            membersByGroup.set(obj.externalId, members);
          }
        }
      } catch (error) {
        await deps.onSecretRejected?.(systemCode, error);
        toTaskError(error, secretValues, systemCode);
      }

      const systemConfig = deps.config.systems.find((system) => system.code === systemCode);
      const snapshotResult = await applySystemSnapshot(ctx.db, {
        systemId,
        systemCode,
        identitySystemCode: deps.config.auth.identitySystem,
        objects,
        membersByGroup,
        nameFormat: connectionNameFormat(systemConfig?.connection),
        identityAccountField: connectionIdentityAccountField(systemConfig),
        observedAt,
        clock: ctx.clock,
        logger: deps.logger,
        secretValues,
      });

      const baseUrl =
        systemConfig && typeof systemConfig.connection.baseUrl === "string"
          ? systemConfig.connection.baseUrl
          : undefined;

      let faviconSummary = "skipped: no baseUrl configured";
      if (baseUrl !== undefined) {
        try {
          const faviconResult = await fetchSystemFavicon(baseUrl, {
            fetch: deps.faviconFetch,
            timeoutMs: deps.faviconTimeoutMs,
            secretValues,
          });
          faviconSummary = faviconResult.summary;
          if (faviconResult.ok) {
            await saveSystemFavicon(ctx.db, {
              systemId,
              icon: faviconResult.icon,
              iconType: faviconResult.iconType,
              iconAt: ctx.clock.now(),
            });
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          faviconSummary = redactSecrets(`failed: ${message}`, secretValues)
            .replaceAll(/[\r\n]+/g, " ")
            .trim();
        }
      }

      return {
        snapshotAt: snapshotResult.snapshotAt.toISOString(),
        groups: snapshotResult.counts.groups,
        roles: snapshotResult.counts.roles,
        accounts: snapshotResult.counts.accounts,
        memberships: snapshotResult.counts.memberships,
        accountsCreated: snapshotResult.counts.accountsCreated,
        accountsLinked: snapshotResult.counts.accountsLinked,
        peopleUpdated: snapshotResult.counts.peopleUpdated,
        peopleEmailConflicts: snapshotResult.counts.peopleEmailConflicts,
        favicon: faviconSummary,
      };
    },
  });

  return registry;
}

export function createSnapshotRefreshSchedule(
  config: AppConfig,
  boss: PgBoss,
): WorkerScheduleRegistration {
  return {
    name: "snapshot.refresh",
    cron: intervalMsToCron(config.snapshot.interval),
    handler: async (ctx) => {
      if (config.systems.length === 0) {
        return;
      }
      const codes = config.systems.map((system) => system.code);
      const systems = await ctx.db
        .selectFrom("target_system")
        .select(["id"])
        .where("code", "in", codes)
        .execute();

      if (systems.length === 0) {
        return;
      }

      await ctx.db.transaction().execute(async (trx) => {
        for (const system of systems) {
          if (ctx.signal.aborted) {
            break;
          }
          await enqueueOutboxTask(
            trx,
            boss,
            {
              operation: "refresh_snapshot",
              systemId: system.id,
              requestedBy: null,
            },
            { outboxConfig: config.outbox },
          );
        }
      });
    },
  };
}
