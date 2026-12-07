import { type AppConfig, redactSecrets, type SystemConfig } from "@dopusk/config";
import {
  type ConnectionCheck,
  type Connector,
  ConnectorSecretRejectedError,
} from "@dopusk/connector-kit";
import { type Clock, getConnectorSchema, type WorkerScheduleRegistration } from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";
import type { Notifier, NotifyResult } from "@dopusk/notify";
import { type AppLogger, getMeter } from "@dopusk/observability";
import {
  classifyConnectorFailureKind,
  recordConnectorError,
  recordConnectorSecretRejected,
} from "../metrics";

export const SECRET_EXPIRY_SCHEDULE = "check_secret_expiry";
export const SECRET_EXPIRY_CRON = "0 3 * * *";

// Ascending: the lowest reached threshold is used, so a skipped day still yields one reminder.
const SECRET_EXPIRY_THRESHOLDS_DAYS = [0, 7, 30] as const;
const DAY_MS = 86_400_000;

interface Credential {
  readonly name: string;
  readonly label: string;
}

const consoleLogger: Pick<AppLogger, "warn" | "error"> = {
  warn: (message, details) => console.warn(`[worker] ${message}`, details ?? ""),
  error: (message, details) => console.error(`[worker] ${message}`, details ?? ""),
};

export interface SecretAlertDeps {
  readonly config: AppConfig;
  readonly db: DopuskDatabase;
  readonly clock: Clock;
  readonly notifier: Notifier;
  readonly secretValues?: readonly string[];
  readonly logger?: Pick<AppLogger, "warn" | "error">;
}

export interface SecretExpiryDeps extends SecretAlertDeps {
  readonly resolveConnector: (systemCode: string) => Connector;
}

function credentialOf(system: SystemConfig): Credential {
  const schema = getConnectorSchema(system.type);
  return {
    name: schema?.credentialName ?? system.type,
    label: schema?.credentialLabel ?? "credential",
  };
}

function notifySecretRejected(deps: SecretAlertDeps, system: SystemConfig): Promise<NotifyResult> {
  const occurredAt = deps.clock.now().toISOString();
  return deps.db.transaction().execute((trx) =>
    deps.notifier.notify(trx, {
      event: "secret.rejected",
      // Dated: a lasting rejection is reminded once a day, a rejection after rotation is a new one.
      dedupeKey: `secret.rejected:${system.code}:${occurredAt.slice(0, 10)}`,
      payload: {
        systemName: system.name,
        credentialName: credentialOf(system).name,
        occurredAt,
      },
    }),
  );
}

export async function reportSecretRejected(
  deps: SecretAlertDeps,
  systemCode: string,
  error: unknown,
): Promise<void> {
  if (!(error instanceof ConnectorSecretRejectedError)) {
    return;
  }
  // The failing handler's own transaction rolls back, so the alert is committed separately.
  const system = deps.config.systems.find((item) => item.code === systemCode);
  recordConnectorSecretRejected(systemCode, system ? credentialOf(system).label : "credential");
  if (system) {
    await notifySecretRejected(deps, system);
  }
}

function parseExpiryDate(value: string | undefined): Date | undefined {
  if (!value) {
    return undefined;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

// Calendar days in UTC: a run at any hour of the day sees the same number.
function daysUntil(now: Date, expiresAt: Date): number {
  const utcDay = (ms: number) => Math.floor(ms / DAY_MS) * DAY_MS;
  return (utcDay(expiresAt.getTime()) - utcDay(now.getTime())) / DAY_MS;
}

type AppMeter = ReturnType<typeof getMeter>;
type AppGauge = ReturnType<AppMeter["createGauge"]>;

interface SecretExpiryInstruments {
  readonly expiryDays: AppGauge;
  readonly dateMissing: AppGauge;
}

const secretExpiryInstruments = new WeakMap<AppMeter, SecretExpiryInstruments>();

function getSecretExpiryInstruments(): SecretExpiryInstruments {
  const meter = getMeter();
  let instruments = secretExpiryInstruments.get(meter);
  if (!instruments) {
    instruments = {
      expiryDays: meter.createGauge("secret_expiry_days", {
        description: "Days until a connector secret expires",
      }),
      dateMissing: meter.createGauge("secret_expiry_date_missing", {
        description: "1 when the expiry date of a connector secret is not set",
      }),
    };
    secretExpiryInstruments.set(meter, instruments);
  }
  return instruments;
}

async function resolveExpiry(
  deps: SecretExpiryDeps,
  system: SystemConfig,
  logger: Pick<AppLogger, "warn" | "error">,
  secretValues: readonly string[],
  notify: boolean,
): Promise<Date | undefined> {
  const configured = parseExpiryDate(system.secretExpiresAt);
  if (!getConnectorSchema(system.type)?.supportsCredentialExpiryLookup) {
    return configured;
  }
  let check: ConnectionCheck;
  try {
    check = await deps.resolveConnector(system.code).check();
  } catch (error) {
    recordConnectorError(system.code, classifyConnectorFailureKind(error));
    if (error instanceof ConnectorSecretRejectedError) {
      recordConnectorSecretRejected(system.code, credentialOf(system).label);
      if (notify) {
        await notifySecretRejected(deps, system);
      }
    }
    logger.error("Connector connection check failed", {
      system: system.code,
      message: redactSecrets(error instanceof Error ? error.message : String(error), secretValues),
    });
    return configured;
  }
  if (check.missingPermissions.some((permission) => permission === "authentication")) {
    recordConnectorSecretRejected(system.code, credentialOf(system).label);
    if (notify) {
      await notifySecretRejected(deps, system);
    }
  }
  return check.credentialExpiresAt ?? configured;
}

async function checkSecretExpiries(
  deps: SecretExpiryDeps,
  options: { clock: Clock; notify: boolean },
): Promise<void> {
  const { expiryDays, dateMissing } = getSecretExpiryInstruments();
  const logger = deps.logger ?? consoleLogger;
  const secretValues = deps.secretValues ?? [];

  for (const system of deps.config.systems) {
    if (getConnectorSchema(system.type)?.credentialExpires === false) {
      continue;
    }
    const credential = credentialOf(system);
    const attributes = { system: system.code, credential: credential.label };
    const expiresAt = await resolveExpiry(deps, system, logger, secretValues, options.notify);
    if (!expiresAt) {
      dateMissing.record(1, attributes);
      if (options.notify) {
        logger.warn("Secret expiry date is not set", attributes);
      }
      continue;
    }

    dateMissing.record(0, attributes);
    const days = daysUntil(options.clock.now(), expiresAt);
    expiryDays.record(days, attributes);

    if (!options.notify) {
      continue;
    }

    const threshold = SECRET_EXPIRY_THRESHOLDS_DAYS.find((item) => days >= 0 && days <= item);
    if (threshold === undefined) {
      continue;
    }
    await deps.db.transaction().execute((trx) =>
      deps.notifier.notify(trx, {
        event: "secret.expiring",
        // Expiry date in the key: the next rotation alerts again.
        dedupeKey: `secret.expiring:${system.code}:${threshold}:${expiresAt.toISOString().slice(0, 10)}`,
        payload: {
          systemName: system.name,
          credentialName: credential.name,
          daysRemaining: days,
          expiresAt: expiresAt.toISOString(),
        },
      }),
    );
  }
}

export async function refreshSecretExpiryMetrics(deps: SecretExpiryDeps): Promise<void> {
  await checkSecretExpiries(deps, { clock: deps.clock, notify: false });
}

export function createSecretExpirySchedule(deps: SecretExpiryDeps): WorkerScheduleRegistration {
  getSecretExpiryInstruments();

  return {
    name: SECRET_EXPIRY_SCHEDULE,
    cron: SECRET_EXPIRY_CRON,
    handler: async (ctx) => {
      await checkSecretExpiries(deps, { clock: ctx.clock, notify: true });
    },
  };
}
