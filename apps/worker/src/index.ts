import {
  type AppConfig,
  ConfigError,
  type ConfigIssue,
  getConfigSecretValues,
  redactSecrets,
} from "@dopusk/config";
import type { Connector, ConnectorRegistry } from "@dopusk/connector-kit";
import {
  type Clock,
  createAutoCancelSchedule,
  createOutboxRegistry,
  createWorkerRunner,
  getConnectorSchema,
  type OutboxMetricsRecorder,
  type OutboxRegistry,
  recordStartupReconcileCeilings,
  type ScheduledTaskHandler,
  validateConfiguredConnections,
  type WorkerScheduleOptions,
  type WorkerScheduleRegistration,
} from "@dopusk/core";
import { checkSchemaVersion, createWorkerBoss, type DopuskDatabase } from "@dopusk/db";
import {
  createNotifier,
  createNotifyOutboxHandler,
  type FetchFn,
  isNotificationEventName,
  type NotifyMetricsRecorder,
  type VpnProfileEmail,
} from "@dopusk/notify";
import type { AppLogger, ObservabilityRuntime } from "@dopusk/observability";
import type { PgBoss } from "pg-boss";
import {
  createDefaultConnectorRegistry,
  createPanelSystemConnectorResolver,
  createSystemConnectorResolver,
  validateConfiguredConnectorTypes,
} from "./connectors";
import { registerApplyHandler } from "./handlers/apply";
import { createCredentialPickupCleanupSchedule } from "./handlers/credential-pickup-cleanup";
import { registerServiceCredentialHandler } from "./handlers/credentials";
import { registerDatabasePasswordHandler } from "./handlers/database-password";
import { createDatabasePasswordPickupCleanupSchedule } from "./handlers/database-password-pickup-cleanup";
import { createExpirySchedule } from "./handlers/expiry";
import type { FaviconFetchFn } from "./handlers/favicon";
import { registerGrantHandlers } from "./handlers/grants";
import {
  createOffboardingExecuteSchedule,
  wrapRegistryWithOffboardingHooks,
} from "./handlers/offboarding";
import { registerOnboardingAccountHandlers } from "./handlers/onboarding";
import { createRecertificationSchedule } from "./handlers/recertification";
import { withReconcileAfterSnapshot } from "./handlers/reconcile";
import { createRemindersSchedule } from "./handlers/reminders";
import { registerResolveDriftHandler } from "./handlers/resolve-drift";
import { createExpiredGrantsMonitor } from "./handlers/revoke";
import {
  createSecretExpirySchedule,
  refreshSecretExpiryMetrics,
  reportSecretRejected,
  type SecretAlertDeps,
} from "./handlers/secrets";
import { createSnapshotRefreshSchedule, registerSnapshotHandlers } from "./handlers/snapshot";
import { registerSshHandler } from "./handlers/ssh";
import {
  createTelemetrySchedule,
  initializeTelemetrySchedule,
  type TelemetryFetch,
} from "./handlers/telemetry";
import { createVpnPickupCleanupSchedule } from "./handlers/vpn-pickup-cleanup";
import { registerVpnProfileHandler } from "./handlers/vpn-profile";
import { createWorkerHealthHandler } from "./health";
import { createWorkerMetricsMonitor } from "./metrics";

export {
  createDefaultConnectorRegistry,
  createSystemConnectorResolver,
} from "./connectors";
export type { ResendEmailConnector } from "./handlers/accounts";

export { EXPIRY_SCHEDULE } from "./handlers/expiry";
export {
  extractFaviconLinksFromHtml,
  fetchSystemFavicon,
} from "./handlers/favicon";

export { OFFBOARDING_EXECUTE_SCHEDULE } from "./handlers/offboarding";
export { RECERTIFICATION_SCHEDULE } from "./handlers/recertification";
export { REMINDERS_SCHEDULE } from "./handlers/reminders";

export {
  SECRET_EXPIRY_CRON,
  SECRET_EXPIRY_SCHEDULE,
} from "./handlers/secrets";
export { createSnapshotRefreshSchedule } from "./handlers/snapshot";
export { createWorkerHealthHandler } from "./health";

export interface WorkerDeps {
  config: AppConfig;
  db: DopuskDatabase;
  clock: Clock;
  boss?: PgBoss;
  registry?: OutboxRegistry;
  connectorRegistry?: ConnectorRegistry;
  resolveConnector?: (systemCode: string) => Connector;
  schedules?: readonly WorkerScheduleRegistration[];
  port?: number;
  hostname?: string;
  logger?: AppLogger;
  metrics?: OutboxMetricsRecorder;
  observability?: ObservabilityRuntime;
  notifyMetrics?: NotifyMetricsRecorder;
  notifyFetch?: FetchFn;
  notifyTimeoutMs?: number;
  sendVpnProfile?: (message: VpnProfileEmail, signal: AbortSignal) => Promise<void>;
  faviconFetch?: FaviconFetchFn;
  faviconTimeoutMs?: number;
  telemetryFetch?: TelemetryFetch;
  pollingIntervalSeconds?: number;
  localConcurrency?: number;
  metricsRefreshIntervalMs?: number;
}

export interface WorkerRuntime {
  readonly port: number | undefined;
  readonly boss: PgBoss;
  readonly registry: OutboxRegistry;
  schedule: (
    name: string,
    cron: string,
    handler: ScheduledTaskHandler,
    options?: WorkerScheduleOptions,
  ) => Promise<void>;
  handle: (request: Request) => Response;
  start: () => Promise<void>;
  stop: () => Promise<void>;
}

const DEFAULT_PORT = 3001;
const DEFAULT_HOSTNAME = "0.0.0.0";

export class SchemaVersionError extends Error {
  readonly tableExists: boolean;
  readonly missingMigrations: readonly string[];

  constructor(
    message: string,
    options: { tableExists: boolean; missingMigrations: readonly string[] },
  ) {
    super(message);
    this.name = "SchemaVersionError";
    this.tableExists = options.tableExists;
    this.missingMigrations = options.missingMigrations;
  }
}

async function assertWorkerSchemaVersion(db: DopuskDatabase): Promise<void> {
  const status = await checkSchemaVersion(db);
  if (status.ok) return;

  const missing =
    status.missingMigrations.length > 0 ? status.missingMigrations.join(", ") : "none";
  const reason = status.tableExists
    ? `Database schema is older than worker migrations (missing: ${missing})`
    : `Database schema is uninitialized or older than worker migrations (missing: ${missing})`;
  throw new SchemaVersionError(`${reason}. Run "dopusk migrate" before starting worker.`, {
    tableExists: status.tableExists,
    missingMigrations: status.missingMigrations,
  });
}

export function collectConfigSecretValues(config: AppConfig): string[] {
  return getConfigSecretValues(config);
}

function throwConfigIssues(issues: readonly ConfigIssue[], secretValues: readonly string[]): void {
  if (issues.length > 0) {
    const summary = issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ");
    throw new ConfigError(redactSecrets(`Invalid configuration: ${summary}`, secretValues), issues);
  }
}

function validateConfiguredSecrets(config: AppConfig, secretValues: readonly string[]): void {
  const issues: ConfigIssue[] = [];
  for (const [index, system] of config.systems.entries()) {
    const schema = getConnectorSchema(system.type, system.connection);
    const requiredKeys = schema?.secretKeys;
    if (!requiredKeys) continue;

    for (const key of requiredKeys) {
      if (!Object.hasOwn(system.secrets, key)) {
        issues.push({
          path: `systems.${index}.secrets`,
          message: `Missing required secret key "${key}" for ${system.type} connector`,
        });
      }
    }
    const expectedKeys = [...requiredKeys, ...(schema?.optionalSecretKeys ?? [])];
    for (const key of Object.keys(system.secrets)) {
      if (!expectedKeys.includes(key)) {
        const expected = expectedKeys.map((key) => JSON.stringify(key)).join(", ");
        issues.push({
          path: `systems.${index}.secrets.${key}`,
          message: `Unexpected secret key "${key}" for ${system.type} connector; expected ${expected || "no secret keys"}`,
        });
      }
    }
  }
  throwConfigIssues(issues, secretValues);
}

function validateConfiguredNotifyRoutes(config: AppConfig, secretValues: readonly string[]): void {
  const issues: ConfigIssue[] = [];
  for (const eventKey of Object.keys(config.notify.routes)) {
    if (eventKey !== "*" && !isNotificationEventName(eventKey)) {
      issues.push({
        path: `notify.routes.${eventKey}`,
        message: `Unknown notification event "${eventKey}"`,
      });
    }
  }
  throwConfigIssues(issues, secretValues);
}

export function createWorker(deps: WorkerDeps): WorkerRuntime {
  const port = deps.port ?? DEFAULT_PORT;
  const hostname = deps.hostname ?? DEFAULT_HOSTNAME;
  const secretValues = collectConfigSecretValues(deps.config);
  const connectorRegistry =
    deps.connectorRegistry ??
    createDefaultConnectorRegistry(deps.clock, deps.config.version, {
      yandexMdbLockUrl: deps.config.secrets.dbUrl,
    });
  validateConfiguredNotifyRoutes(deps.config, secretValues);
  if (!deps.registry && !deps.resolveConnector) {
    validateConfiguredConnectorTypes(deps.config, connectorRegistry);
    validateConfiguredConnections(deps.config.systems, secretValues);
    validateConfiguredSecrets(deps.config, secretValues);
  }
  const resolveConnector =
    deps.resolveConnector ??
    createSystemConnectorResolver(deps.config, connectorRegistry, secretValues);

  const boss =
    deps.boss ??
    (() => {
      const dbUrl = deps.config.secrets.dbUrl;
      if (!dbUrl) {
        throw new ConfigError("Missing required database URL", [
          { path: "db.urlEnv", message: "Missing required database URL" },
        ]);
      }
      return createWorkerBoss(dbUrl);
    })();

  const logger = deps.logger ?? deps.observability?.logger;
  const expiredGrantsMonitor = createExpiredGrantsMonitor({
    db: deps.db,
    clock: deps.clock,
    observability: deps.observability,
  });
  const workerMetricsMonitor = createWorkerMetricsMonitor({
    db: deps.db,
    clock: deps.clock,
    config: deps.config,
    observability: deps.observability,
    refreshIntervalMs: deps.metricsRefreshIntervalMs,
    onRefresh: () => expiredGrantsMonitor.refresh(),
  });

  const notifier = createNotifier({ boss, config: deps.config, outboxConfig: deps.config.outbox });
  const secretAlerts: SecretAlertDeps = {
    config: deps.config,
    db: deps.db,
    clock: deps.clock,
    notifier,
    secretValues,
    logger,
  };

  let registry = deps.registry;
  if (!registry) {
    registry = wrapRegistryWithOffboardingHooks(createOutboxRegistry(), {
      config: deps.config,
      boss,
    });
    registerOnboardingAccountHandlers(
      registry,
      {
        config: deps.config,
        resolveConnector,
        notifier,
        secretValues,
        logger,
        onSecretRejected: (systemCode, error) =>
          reportSecretRejected(secretAlerts, systemCode, error),
      },
      {
        config: deps.config,
        boss,
        secretValues,
        logger,
      },
    );
    registerApplyHandler(registry, {
      config: deps.config,
      resolveConnector,
      notifier,
      secretValues,
      logger,
      onSecretRejected: (systemCode, error) =>
        reportSecretRejected(secretAlerts, systemCode, error),
    });
    registerGrantHandlers(registry, {
      config: deps.config,
      boss,
      resolveConnector,
      secretValues,
      logger,
      onSecretRejected: (systemCode, error) =>
        reportSecretRejected(secretAlerts, systemCode, error),
    });
    registerResolveDriftHandler(registry, {
      config: deps.config,
      resolveConnector,
      notifier,
      secretValues,
      logger,
      onSecretRejected: (systemCode, error) =>
        reportSecretRejected(secretAlerts, systemCode, error),
    });
    registerSnapshotHandlers(registry, {
      config: deps.config,
      resolveConnector,
      resolvePanelConnector: createPanelSystemConnectorResolver({
        db: deps.db,
        config: deps.config,
        clock: deps.clock,
        version: deps.config.version,
        secretValues,
      }),
      secretValues,
      logger,
      onSecretRejected: (systemCode, error) =>
        reportSecretRejected(secretAlerts, systemCode, error),
      faviconFetch: deps.faviconFetch,
      faviconTimeoutMs: deps.faviconTimeoutMs,
    });
    registerSshHandler(registry, {
      config: deps.config,
      resolveConnector,
      secretValues,
      logger,
      onSecretRejected: (systemCode, error) =>
        reportSecretRejected(secretAlerts, systemCode, error),
    });
    registerVpnProfileHandler(registry, {
      config: deps.config,
      boss,
      notifier,
      resolveConnector,
      secretValues,
      logger,
      sendProfile: deps.sendVpnProfile,
      onSecretRejected: (systemCode, error) =>
        reportSecretRejected(secretAlerts, systemCode, error),
    });
    registerServiceCredentialHandler(registry, {
      resolveConnector,
      secretValues,
      logger,
      onSecretRejected: (systemCode, error) =>
        reportSecretRejected(secretAlerts, systemCode, error),
    });
    registerDatabasePasswordHandler(registry, {
      config: deps.config,
      notifier,
      resolveConnector,
      secretValues,
      logger,
      onSecretRejected: (systemCode, error) =>
        reportSecretRejected(secretAlerts, systemCode, error),
    });
    registry = withReconcileAfterSnapshot(registry, {
      config: deps.config,
      boss,
      secretValues,
      logger,
    });
  }

  if (!registry.has("notify")) {
    registry.register(
      "notify",
      createNotifyOutboxHandler({
        config: deps.config,
        fetch: deps.notifyFetch,
        logger,
        metrics: deps.notifyMetrics,
        secretValues,
        requestTimeoutMs: deps.notifyTimeoutMs,
      }),
    );
  }

  const defaultSchedules: WorkerScheduleRegistration[] = [
    createAutoCancelSchedule({
      notify: (trx, event) => notifier.notify(trx, event),
      logger,
      secretValues,
    }),
    ...(registry.has("sync_grant")
      ? [
          createExpirySchedule({
            config: deps.config,
            boss,
            secretValues,
            logger,
            onRun: async () => {
              await expiredGrantsMonitor.refresh();
            },
          }),
          createVpnPickupCleanupSchedule(deps.config, boss),
          createCredentialPickupCleanupSchedule(),
          createDatabasePasswordPickupCleanupSchedule(),
        ]
      : []),
    ...(registry.has("notify") ? [createRemindersSchedule({ config: deps.config, boss })] : []),
    ...(registry.has("refresh_snapshot") && deps.config.systems.length > 0
      ? [createSnapshotRefreshSchedule(deps.config, boss)]
      : []),
    createSecretExpirySchedule({ ...secretAlerts, resolveConnector }),
    createRecertificationSchedule({ logger, secretValues }),
    createOffboardingExecuteSchedule({ config: deps.config, boss, secretValues, logger }),
  ];

  const telemetrySchedule =
    deps.schedules === undefined && deps.config.env === "production"
      ? workerMetricsMonitor.wrapSchedule(createTelemetrySchedule(deps.config, deps.telemetryFetch))
      : undefined;
  const schedules = (deps.schedules ?? defaultSchedules).map((reg) =>
    workerMetricsMonitor.wrapSchedule(reg),
  );
  if (telemetrySchedule) schedules.push(telemetrySchedule);

  const runner = createWorkerRunner({
    db: deps.db,
    boss,
    clock: deps.clock,
    registry,
    schedules,
    secretValues,
    metrics: workerMetricsMonitor.wrapOutboxMetrics(
      expiredGrantsMonitor.wrapOutboxMetrics(deps.metrics),
    ),
    logger,
    pollingIntervalSeconds: deps.pollingIntervalSeconds,
    localConcurrency: deps.localConcurrency,
  });

  let server: ReturnType<typeof Bun.serve> | undefined;
  let started = false;
  let queueRunning = false;

  boss.on("stopped", () => {
    queueRunning = false;
  });

  const handleHealthRequest = createWorkerHealthHandler({
    isQueueRunning: () => queueRunning,
  });

  return {
    get port() {
      return server?.port;
    },
    boss,
    registry,
    schedule: (name, cron, handler, options) =>
      runner.schedule(
        name,
        cron,
        workerMetricsMonitor.wrapSchedule({ name, cron, handler, options }).handler,
        options,
      ),
    handle: (request) => handleHealthRequest(request),
    start: async () => {
      if (started) return;
      await assertWorkerSchemaVersion(deps.db);
      await workerMetricsMonitor.refresh();
      workerMetricsMonitor.start();
      await refreshSecretExpiryMetrics({ ...secretAlerts, resolveConnector });
      await recordStartupReconcileCeilings({
        config: deps.config,
        db: deps.db,
        clock: deps.clock,
        secretValues,
        logger,
      });
      if (telemetrySchedule) {
        await initializeTelemetrySchedule(telemetrySchedule, deps.db, deps.config, deps.clock);
      }
      await runner.start();
      queueRunning = true;
      try {
        server = Bun.serve({
          port,
          hostname,
          fetch: (request) => handleHealthRequest(request),
        });
        started = true;
      } catch (error) {
        queueRunning = false;
        workerMetricsMonitor.stop();
        await runner.stop().catch(() => {});
        throw error;
      }
    },
    stop: async () => {
      queueRunning = false;
      if (!started && !server) return;
      started = false;
      workerMetricsMonitor.stop();
      try {
        await server?.stop(true);
      } finally {
        server = undefined;
        await runner.stop();
      }
    },
  };
}
