import {
  type AdminSettings,
  adminSettingsSchema,
  localeSchema,
  registrationSettingSchema,
  telemetrySettingSchema,
} from "@dopusk/contract";
import type { DB, DopuskDatabase } from "@dopusk/db";
import { sql, type Transaction } from "kysely";
import { DEFAULT_ADMIN_SETTINGS, type SettingKey } from "./schema";

export interface SettingReadLogger {
  error(message: string, details?: unknown): void;
}

type SettingsReader = DopuskDatabase | Transaction<DB>;

export async function lockSettings(trx: Transaction<DB>): Promise<void> {
  // The key may not exist yet. Serialize leads assignments with settings updates.
  await sql`SELECT pg_advisory_xact_lock(hashtext('dopusk.setting'))`.execute(trx);
}

interface SettingParser<T> {
  safeParse(
    value: unknown,
  ):
    | { success: true; data: T }
    | { success: false; error: { issues: readonly { path: readonly PropertyKey[] }[] } };
}

// Reads one key, uncached: a broken value of another key must not lock out sign-in or notifications.
// A missing row is the code default; an unreadable value falls back to `unreadable` and is logged.
async function readSettingKey<K extends SettingKey & keyof AdminSettings>(
  db: SettingsReader,
  key: K,
  schema: SettingParser<AdminSettings[K]>,
  unreadable: AdminSettings[K],
  logger?: SettingReadLogger,
): Promise<AdminSettings[K]> {
  const row = await db
    .selectFrom("setting")
    .select(["value"])
    .where("key", "=", key)
    .executeTakeFirst();
  if (!row) {
    return structuredClone(DEFAULT_ADMIN_SETTINGS[key]);
  }
  const parsed = schema.safeParse(row.value);
  if (!parsed.success) {
    logger?.error(`Stored setting "${key}" is invalid, using a safe fallback`, {
      issues: parsed.error.issues.map((issue) => issue.path.map(String).join(".") || "root"),
    });
    return structuredClone(unreadable);
  }
  return parsed.data;
}

export function readRegistrationSetting(db: SettingsReader, logger?: SettingReadLogger) {
  return readSettingKey(
    db,
    "registration",
    registrationSettingSchema,
    { mode: "closed", allowedDomains: [] },
    logger,
  );
}

export function readDefaultLanguage(db: SettingsReader, logger?: SettingReadLogger) {
  return readSettingKey(
    db,
    "defaultLanguage",
    localeSchema,
    DEFAULT_ADMIN_SETTINGS.defaultLanguage,
    logger,
  );
}

export function readTelemetrySetting(db: SettingsReader) {
  return readSettingKey(db, "telemetry", telemetrySettingSchema, { enabled: false });
}

export function readLeadsManagementEnabled(db: SettingsReader) {
  return readSettingKey(
    db,
    "leadsManagementEnabled",
    adminSettingsSchema.shape.leadsManagementEnabled,
    false,
  );
}

// Fails closed: an unreadable value keeps the second-admin gate on.
export function readOffboardingRequiresApproval(db: SettingsReader) {
  return readSettingKey(
    db,
    "offboardingRequiresApproval",
    adminSettingsSchema.shape.offboardingRequiresApproval,
    true,
  );
}

export function readReconcileModeRequiresApproval(db: SettingsReader) {
  return readSettingKey(
    db,
    "reconcileModeRequiresApproval",
    adminSettingsSchema.shape.reconcileModeRequiresApproval,
    true,
  );
}

export function readMemberImportApproval(db: SettingsReader) {
  return readSettingKey(
    db,
    "memberImportApproval",
    adminSettingsSchema.shape.memberImportApproval,
    "all",
  );
}

// Fails closed: an unreadable value keeps agent access off.
export function readAgentsEnabled(db: SettingsReader) {
  return readSettingKey(db, "agentsEnabled", adminSettingsSchema.shape.agentsEnabled, false);
}

// Fails closed: an unreadable value keeps service identity creation off.
export function readServiceIdentitiesEnabled(db: SettingsReader) {
  return readSettingKey(
    db,
    "serviceIdentitiesEnabled",
    adminSettingsSchema.shape.serviceIdentitiesEnabled,
    false,
  );
}

// Fails closed: an unreadable value keeps automatic people import off.
export function readPeopleImportAuto(db: SettingsReader, logger?: SettingReadLogger) {
  return readSettingKey(
    db,
    "peopleImportAuto",
    adminSettingsSchema.shape.peopleImportAuto,
    false,
    logger,
  );
}
