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
import { SENTRY_CONNECTOR_TYPE, SENTRY_ORG_ROLE_OBJECT } from "@dopusk/connector-sentry/schema";
import {
  AppError,
  applyAutoPeopleImport,
  applySystemSnapshot,
  enqueueOutboxTask,
  type OutboxHandlerContext,
  type OutboxRegistry,
  type PersonNameFormat,
  readPeopleImportAuto,
  saveSystemFavicon,
  type WorkerLogger,
  type WorkerScheduleRegistration,
} from "@dopusk/core";
import type { PgBoss } from "pg-boss";
import { usesIdentityLogin } from "./accounts";
import {
  findTargetSystem,
  resolveConfiguredConnector,
  resolveSystemAndConnector,
  toTaskError,
} from "./common";
import { type FaviconFetchFn, fetchSystemFavicon } from "./favicon";
import { checkPanelSystemConnection, type PanelSystemCheckDeps } from "./panel-systems";

export interface SnapshotHandlerDeps extends PanelSystemCheckDeps {
  config: AppConfig;
  resolveConnector: (systemCode: string) => Connector;
  logger?: WorkerLogger;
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

function externalRefObject(ref: unknown): string | undefined {
  return typeof ref === "object" &&
    ref !== null &&
    "object" in ref &&
    typeof ref.object === "string"
    ? ref.object
    : undefined;
}

// A Sentry team membership carries the base organization role: without an open grant on the role, a
// `member` of a team holds it through the team. Reported as a holder of the role, they would be extra
// access for a grant that only keeps what another grant requires.
async function withoutTeamCarriedOrgRoles(
  db: OutboxHandlerContext["db"],
  systemId: string,
  connectorType: string,
  membersByGroup: Map<string, readonly ExternalMember[]>,
): Promise<void> {
  if (connectorType !== SENTRY_CONNECTOR_TYPE) return;
  const holders = membersByGroup.get(SENTRY_ORG_ROLE_OBJECT);
  if (!holders) return;
  const inTeams = new Set(
    [...membersByGroup].flatMap(([object, members]) =>
      object.startsWith("team:") ? members.map(({ account }) => account.externalId) : [],
    ),
  );
  const carried = ({ account, attrs }: ExternalMember) =>
    attrs.level === "member" && inTeams.has(account.externalId);
  if (!holders.some(carried)) return;

  const grants = await db
    .selectFrom("external_account")
    .innerJoin("access_grant", "access_grant.person_id", "external_account.person_id")
    .innerJoin("entitlement", "entitlement.id", "access_grant.entitlement_id")
    .select(["external_account.external_id", "entitlement.external_ref"])
    .where("external_account.system_id", "=", systemId)
    .where("entitlement.system_id", "=", systemId)
    .where("access_grant.status", "in", ["pending", "active", "revoking"])
    .execute();
  const granted = new Set(
    grants.flatMap(({ external_id, external_ref }) =>
      externalRefObject(external_ref) === SENTRY_ORG_ROLE_OBJECT ? [external_id] : [],
    ),
  );
  membersByGroup.set(
    SENTRY_ORG_ROLE_OBJECT,
    holders.filter(
      ({ account, attrs }) => !carried({ account, attrs }) || granted.has(account.externalId),
    ),
  );
}

export function registerSnapshotHandlers(
  registry: OutboxRegistry,
  deps: SnapshotHandlerDeps,
): OutboxRegistry {
  const secretValues = deps.secretValues ?? [];

  registry.register("check_connection", {
    execute: async (task, ctx) => {
      const target = await findTargetSystem(ctx, task.systemId);
      if (target.source === "panel") {
        return checkPanelSystemConnection(ctx, target.systemId, deps);
      }
      const systemCode = target.systemCode;
      const connector = await resolveConfiguredConnector(target, deps);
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
        await withoutTeamCarriedOrgRoles(
          ctx.db,
          systemId,
          connector.describe().type,
          membersByGroup,
        );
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

      let peopleCreated = 0;
      let peopleLinked = 0;
      let peopleImportError: string | undefined;
      if (systemCode === deps.config.auth.identitySystem) {
        try {
          if (await readPeopleImportAuto(ctx.db, deps.logger)) {
            const autoImport = await applyAutoPeopleImport(ctx.db, systemCode, {
              config: deps.config,
              clock: ctx.clock,
              secretValues,
            });
            peopleCreated = autoImport.created;
            peopleLinked = autoImport.linked;
          }
        } catch (error) {
          const code =
            error instanceof AppError
              ? error.code
              : error instanceof Error
                ? error.name
                : "unknown";
          const detail = error instanceof Error ? error.message : String(error);
          peopleImportError = redactSecrets(`failed: ${code}`, secretValues)
            .replaceAll(/[\r\n]+/g, " ")
            .trim();
          deps.logger?.error("Automatic people import failed", {
            system: systemCode,
            code,
            error: redactSecrets(detail, secretValues)
              .replaceAll(/[\r\n]+/g, " ")
              .trim(),
          });
        }
      }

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
        peopleCreated,
        peopleLinked,
        ...(peopleImportError !== undefined ? { peopleImport: peopleImportError } : {}),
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
