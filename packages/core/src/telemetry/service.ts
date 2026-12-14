import { type AppConfig, TELEMETRY_REPORT_URL } from "@dopusk/config";
import {
  isoDatetimeSchema,
  type TelemetryOutcome,
  type TelemetryStatus,
  telemetryStatusSchema,
  usageReportSchema,
} from "@dopusk/contract";
import type { DB, DopuskDatabase } from "@dopusk/db";
import { sql, type Transaction } from "kysely";
import type { Clock } from "../clock";
import { readTelemetrySetting } from "../settings/read-key";
import type { SettingsDb } from "../settings/service";
import { buildUsageReport } from "./report";

const STATE_KEY = "telemetry_state";
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const SAMPLE_INSTALLATION_ID = "00000000-0000-4000-8000-000000000000";

const storedPayloadSchema = telemetryStatusSchema.shape.lastPayload.refine((value) => {
  if (value === undefined) return true;
  try {
    return usageReportSchema.safeParse(JSON.parse(value)).success;
  } catch {
    return false;
  }
});

const stateSchema = telemetryStatusSchema
  .pick({ lastAttemptOn: true, lastOutcome: true })
  .extend({
    installationId: usageReportSchema.shape.installationId,
    firstSeenOn: isoDatetimeSchema,
    lastPayload: storedPayloadSchema,
  })
  .strict();
type TelemetryState = ReturnType<typeof stateSchema.parse>;

async function lockTelemetry(trx: Transaction<DB>): Promise<void> {
  await sql`SELECT pg_advisory_xact_lock(hashtext('dopusk.telemetry'))`.execute(trx);
}

async function readState(db: SettingsDb): Promise<TelemetryState | undefined> {
  const row = await db
    .selectFrom("setting")
    .select("value")
    .where("key", "=", STATE_KEY)
    .executeTakeFirst();
  return stateSchema.safeParse(row?.value).data;
}

async function saveState(trx: Transaction<DB>, state: TelemetryState, now: Date): Promise<void> {
  const value = JSON.stringify(state);
  await trx
    .insertInto("setting")
    .values({ key: STATE_KEY, value, updated_at: now })
    .onConflict((conflict) => conflict.column("key").doUpdateSet({ value, updated_at: now }))
    .execute();
}

export async function clearTelemetryState(trx: Transaction<DB>): Promise<void> {
  await lockTelemetry(trx);
  await trx.deleteFrom("setting").where("key", "=", STATE_KEY).execute();
}

function disabledReason(config: AppConfig, enabled: boolean | null): TelemetryStatus["reason"] {
  if (config.env !== "production") return "stand";
  if (!config.telemetry.enabled) return "config";
  if (enabled === null) return "unanswered";
  if (!enabled) return "admin";
  return undefined;
}

function firstSendTime(state: TelemetryState): Date {
  const eligibleAt = Date.parse(state.firstSeenOn) + DAY_MS;
  return new Date(Math.ceil(eligibleAt / MINUTE_MS) * MINUTE_MS);
}

async function prepareState(
  trx: Transaction<DB>,
  config: AppConfig,
  clock: Clock,
): Promise<TelemetryState | undefined> {
  await lockTelemetry(trx);
  const { enabled } = await readTelemetrySetting(trx);
  if (disabledReason(config, enabled)) {
    await trx.deleteFrom("setting").where("key", "=", STATE_KEY).execute();
    return undefined;
  }

  const existing = await readState(trx);
  if (existing) return existing;
  const now = clock.now();
  const state = { installationId: crypto.randomUUID(), firstSeenOn: now.toISOString() };
  await saveState(trx, state, now);
  return state;
}

export async function initializeTelemetry(
  db: DopuskDatabase,
  config: AppConfig,
  clock: Clock,
): Promise<Date | undefined> {
  const state = await db.transaction().execute((trx) => prepareState(trx, config, clock));
  return state ? firstSendTime(state) : undefined;
}

export async function getTelemetryStatus(
  db: SettingsDb,
  config: AppConfig,
  clock: Clock,
  enabled: boolean | null,
): Promise<TelemetryStatus> {
  const reason = disabledReason(config, enabled);
  const state = reason ? undefined : await readState(db);
  const firstSendOn = state ? firstSendTime(state).toISOString() : undefined;
  const status = reason
    ? "off"
    : !firstSendOn || firstSendOn > clock.now().toISOString()
      ? "notice"
      : "on";

  return {
    status,
    ...(reason ? { reason } : {}),
    ...(firstSendOn ? { firstSendOn } : {}),
    ...(state?.lastAttemptOn ? { lastAttemptOn: state.lastAttemptOn } : {}),
    ...(state?.lastOutcome ? { lastOutcome: state.lastOutcome } : {}),
    ...(state?.lastPayload ? { lastPayload: state.lastPayload } : {}),
    receiver: TELEMETRY_REPORT_URL,
    preview: await buildUsageReport(db, config, state?.installationId ?? SAMPLE_INSTALLATION_ID),
    previewUsesSampleId: !state,
  };
}

export async function runTelemetryReport(
  db: DopuskDatabase,
  config: AppConfig,
  clock: Clock,
  send: (body: string) => Promise<TelemetryOutcome>,
): Promise<void> {
  await db.transaction().execute(async (trx) => {
    const state = await prepareState(trx, config, clock);
    const now = clock.now();
    if (!state || now < firstSendTime(state)) return;
    const attemptOn = now.toISOString();
    if (state.lastAttemptOn?.slice(0, 10) === attemptOn.slice(0, 10)) return;

    const report = await buildUsageReport(trx, config, state.installationId);
    const body = JSON.stringify(report, null, 2);
    const outcome = await send(body);
    await saveState(
      trx,
      {
        ...state,
        lastAttemptOn: attemptOn,
        lastOutcome: outcome,
        ...(outcome === "sent" ? { lastPayload: body } : {}),
      },
      now,
    );
  });
}
