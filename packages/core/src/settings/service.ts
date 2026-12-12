import { type AppConfig, getEffectiveSystemCeiling, systemClock } from "@dopusk/config";
import type {
  AdminSettings,
  AdminSettingsResponse,
  EffectiveSettingsResponse,
  EffectiveTermConfig,
  ReadonlyConfigSummary,
  UpdateAdminSettingsBody,
  UpdateAdminSettingsResponse,
} from "@dopusk/contract";
import { type DB, type DopuskDatabase, pickSystemGlyph } from "@dopusk/db";
import type { Transaction } from "kysely";
import type { Actor } from "../actor";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE, type AuditLogger, auditedTransaction } from "../audit";
import { isUserBanned, requireAdmin, requireAuth } from "../auth";
import type { Clock } from "../clock";
import { AppError } from "../errors";
import { isDelegatedAgent } from "../requests/common";
import { clearTelemetryState, getTelemetryStatus } from "../telemetry/service";
import { lockSettings } from "./read-key";
import {
  collectPatchedSettingKeys,
  DEFAULT_ADMIN_SETTINGS,
  mergeAdminSettings,
  SETTING_KEYS,
  type SettingKey,
  validateAdminSettings,
  validateUpdateAdminSettingsInput,
} from "./schema";

export type SettingsDb = DopuskDatabase | Transaction<DB>;

interface SettingsChangedEvent {
  event: "settings.changed";
  dedupeKey: string;
  payload: {
    actorName: string;
    changedAt: string;
    changedCount: number;
  };
}

export type SettingsChangedNotifier = (
  trx: Transaction<DB>,
  event: SettingsChangedEvent,
) => Promise<unknown>;

export interface SettingsMutationOptions {
  clock?: Clock;
  correlationId?: string;
  logger?: AuditLogger;
  secretValues?: readonly string[];
  notify?: SettingsChangedNotifier;
}

interface SettingRow {
  key: string;
  value: unknown;
  revision: number;
}

const SETTING_KEY_SET: ReadonlySet<string> = new Set(SETTING_KEYS);

function parseSettingsFromRows(rows: readonly SettingRow[]): AdminSettings {
  const raw: Record<string, unknown> = structuredClone(DEFAULT_ADMIN_SETTINGS);
  for (const row of rows) {
    if (SETTING_KEY_SET.has(row.key)) {
      raw[row.key] = row.value;
    }
  }
  return validateAdminSettings(raw);
}

function toEffectiveTerm(term: AdminSettings["terms"]["standard"]): EffectiveTermConfig {
  return {
    perpetualDefault: term.perpetualDefault,
    ...(term.defaultDays !== undefined ? { defaultDays: term.defaultDays } : {}),
    ...(term.maxDays !== undefined ? { maxDays: term.maxDays } : {}),
  };
}

async function isAnyResourceOwner(db: SettingsDb, personId: number): Promise<boolean> {
  const pid = String(personId);
  const direct = await db
    .selectFrom("entitlement_owner")
    .select(["person_id"])
    .where("person_id", "=", pid)
    .limit(1)
    .executeTakeFirst();
  if (direct) {
    return true;
  }

  const systemOwner = await db
    .selectFrom("system_owner")
    .select(["person_id"])
    .where("person_id", "=", pid)
    .limit(1)
    .executeTakeFirst();
  return Boolean(systemOwner);
}

async function buildReadonlyConfigSummary(
  db: SettingsDb,
  config: AppConfig,
): Promise<ReadonlyConfigSummary> {
  const systemRows =
    config.systems.length > 0
      ? await db.selectFrom("target_system").select(["code", "mark", "icon_at"]).execute()
      : [];
  const byCode = new Map(systemRows.map((row) => [row.code, row]));

  const systems = config.systems.map((system) => {
    const row = byCode.get(system.code);
    const mark = row?.mark ?? system.mark ?? pickSystemGlyph(system.name);
    const iconAt =
      row?.icon_at !== null && row?.icon_at !== undefined
        ? row.icon_at instanceof Date
          ? row.icon_at.toISOString()
          : new Date(row.icon_at).toISOString()
        : undefined;

    return {
      code: system.code,
      name: system.name,
      type: system.type,
      reconcileCeiling: system.reconcileCeiling,
      effectiveCeiling: getEffectiveSystemCeiling(system.reconcileCeiling, config.reconcileCeiling),
      mark,
      ...(iconAt !== undefined ? { iconAt } : {}),
    };
  });

  return {
    systems,
    notifyChannels: [],
    identitySystem: config.auth.identitySystem,
    ...(config.reconcileCeiling !== undefined ? { reconcileCeiling: config.reconcileCeiling } : {}),
  };
}

// Admin settings only: other keys in `setting` (the setup marker) must not move the revision.
function selectSettingRows(db: SettingsDb) {
  return db
    .selectFrom("setting")
    .select(["key", "value", "revision"])
    .where("key", "in", SETTING_KEYS);
}

export async function getSettings(db: SettingsDb): Promise<AdminSettings> {
  const rows = await selectSettingRows(db).execute();
  return parseSettingsFromRows(rows);
}

export async function getSettingsState(
  db: SettingsDb,
): Promise<{ settings: AdminSettings; revision: number }> {
  const rows = await selectSettingRows(db).execute();
  const settings = parseSettingsFromRows(rows);
  const revision = rows.length === 0 ? 1 : Math.max(1, ...rows.map((row) => row.revision));
  return { settings, revision };
}

async function getLastSettingsChange(
  db: SettingsDb,
): Promise<Pick<AdminSettingsResponse, "updatedAt" | "updatedBy">> {
  const last = await db
    .selectFrom("setting")
    .innerJoin("person", "person.id", "setting.updated_by")
    .select(["setting.updated_at", "person.id", "person.login", "person.full_name"])
    .where("setting.key", "in", SETTING_KEYS)
    .orderBy("setting.revision", "desc")
    .limit(1)
    .executeTakeFirst();
  if (!last) {
    return {};
  }
  return {
    updatedAt: last.updated_at.toISOString(),
    updatedBy: { id: Number(last.id), login: last.login, fullName: last.full_name },
  };
}

export async function getAdminSettings(
  db: SettingsDb,
  actor: Actor | null,
  config: AppConfig,
  clock: Clock = systemClock,
): Promise<AdminSettingsResponse> {
  requireAdmin(actor);
  const [{ settings, revision }, readonlyConfig, lastChange] = await Promise.all([
    getSettingsState(db),
    buildReadonlyConfigSummary(db, config),
    getLastSettingsChange(db),
  ]);
  return {
    settings,
    revision,
    config: readonlyConfig,
    telemetry: await getTelemetryStatus(db, config, clock, settings.telemetry.enabled),
    ...lastChange,
  };
}

export async function getEffectiveSettings(
  db: SettingsDb,
  actor: Actor | null,
): Promise<EffectiveSettingsResponse> {
  const authed = requireAuth(actor);
  const settings = await getSettings(db);
  const principal = authed.kind === "user" || isDelegatedAgent(authed) ? authed : undefined;

  let requestForOthers = false;
  if (settings.requestForOthers === "all") {
    requestForOthers = true;
  } else if (principal?.role === "admin") {
    requestForOthers = true;
  } else if (settings.requestForOthers === "owners_admins" && principal) {
    requestForOthers = await isAnyResourceOwner(db, principal.personId);
  }

  return {
    requestForOthers,
    justificationRequired: {
      standard: settings.justification === "always",
      privileged: true,
    },
    terms: {
      standard: toEffectiveTerm(settings.terms.standard),
      privileged: toEffectiveTerm(settings.terms.privileged),
    },
    accessVisibility: settings.accessVisibility,
    requestVisibility: settings.requestVisibility,
    serviceIdentitiesEnabled: settings.serviceIdentitiesEnabled,
    agentsEnabled: settings.agentsEnabled,
  };
}

export async function updateAdminSettings(
  db: DopuskDatabase,
  actor: Actor | null,
  input: UpdateAdminSettingsBody,
  options: SettingsMutationOptions = {},
): Promise<UpdateAdminSettingsResponse> {
  const admin = requireAdmin(actor);
  const parsedInput = validateUpdateAdminSettingsInput(input);
  const touchedKeys: SettingKey[] = collectPatchedSettingKeys(parsedInput.settings);
  if (touchedKeys.length === 0) {
    throw new AppError("validation", "At least one setting field must be provided", {
      issues: [{ path: "settings", message: "At least one setting field is required" }],
    });
  }

  const clock = options.clock ?? systemClock;
  const now = clock.now();

  return auditedTransaction(
    db,
    {
      actor: admin,
      clock,
      correlationId: options.correlationId,
      logger: options.logger,
      secretValues: options.secretValues,
    },
    async ({ trx, audit: record }) => {
      await lockSettings(trx);

      const rows = await selectSettingRows(trx).forUpdate().execute();

      const currentRevision =
        rows.length === 0 ? 1 : Math.max(1, ...rows.map((row) => row.revision));
      if (parsedInput.revision !== currentRevision) {
        throw new AppError("conflict", "Settings revision conflict", {
          reason: "stale_revision",
          currentRevision,
        });
      }

      const currentSettings = parseSettingsFromRows(rows);
      const nextSettings = validateAdminSettings(
        mergeAdminSettings(currentSettings, parsedInput.settings),
        "settings",
        parsedInput.settings,
      );
      const importApprovalRank = { off: 0, own_account: 1, all: 2 } as const;
      if (
        (!currentSettings.reconcileModeRequiresApproval &&
          nextSettings.reconcileModeRequiresApproval) ||
        importApprovalRank[nextSettings.memberImportApproval] >
          importApprovalRank[currentSettings.memberImportApproval]
      ) {
        await trx
          .selectFrom("auth_user")
          .select("id")
          .where("role", "=", "admin")
          .orderBy("id")
          .forUpdate()
          .execute();
        const admins = await trx
          .selectFrom("auth_user")
          .innerJoin("person", "person.id", "auth_user.person_id")
          .select(["auth_user.banned", "auth_user.ban_expires", "person.status"])
          .where("auth_user.role", "=", "admin")
          .execute();
        const activeAdmins = admins.filter(
          (row) => row.status !== "disabled" && !isUserBanned(row.banned, row.ban_expires, now),
        );
        if (activeAdmins.length < 2) {
          throw new AppError("conflict", "A second active administrator is required", {
            reason: "last_admin",
          });
        }
      }

      const nextRevision = currentRevision + 1;

      if (parsedInput.settings.leadsManagementEnabled === false) {
        const { count } = await trx
          .selectFrom("entitlement")
          .select(({ fn }) => fn.countAll<number | string>().as("count"))
          .where("managed_by", "=", "leads")
          .executeTakeFirstOrThrow();
        const leadsCount = Number(count);
        if (leadsCount > 0) {
          throw new AppError("conflict", `Catalog items managed by leads: ${leadsCount}`, {
            reason: "leads_management_in_use",
            count: leadsCount,
          });
        }
      }

      if (parsedInput.settings.telemetry?.enabled === false) {
        await clearTelemetryState(trx);
      }

      const before: Record<string, unknown> = {};
      const after: Record<string, unknown> = {};

      for (const key of touchedKeys) {
        const serialized = JSON.stringify(nextSettings[key]);
        await trx
          .insertInto("setting")
          .values({
            key,
            value: serialized,
            revision: nextRevision,
            updated_at: now,
            updated_by: String(admin.personId),
          })
          .onConflict((oc) =>
            oc.column("key").doUpdateSet({
              value: serialized,
              revision: nextRevision,
              updated_at: now,
              updated_by: String(admin.personId),
            }),
          )
          .execute();

        before[key] = currentSettings[key];
        after[key] = nextSettings[key];
      }

      const lastChange = await getLastSettingsChange(trx);

      const receipt = await record({
        action: AUDIT_ACTION.SETTINGS_CHANGED,
        objectType: AUDIT_OBJECT_TYPE.SETTING,
        details: {
          revision: nextRevision,
          before,
          after,
        },
      });

      if (options.notify) {
        await options.notify(trx, {
          event: "settings.changed",
          dedupeKey: `settings.changed:${nextRevision}`,
          payload: {
            actorName: lastChange.updatedBy?.fullName ?? admin.login,
            changedAt: now.toISOString(),
            changedCount: touchedKeys.length,
          },
        });
      }

      return {
        result: {
          settings: nextSettings,
          revision: nextRevision,
          ...lastChange,
        },
        audit: receipt,
      };
    },
  );
}
