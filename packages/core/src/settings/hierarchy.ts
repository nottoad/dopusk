import { type AppConfig, systemClock } from "@dopusk/config";
import {
  DEFAULT_ROLE_LEVELS,
  type HierarchyPatch,
  type HierarchyResponse,
  type HierarchySettings,
  type HierarchyValidationCode,
  hierarchySettingsSchema,
  NAMING_PATTERN_PRESETS,
  type UpdateHierarchyBody,
  validatedHierarchyPatchSchema,
} from "@dopusk/contract";
import type { DopuskDatabase } from "@dopusk/db";
import { sql } from "kysely";
import type { Actor } from "../actor";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE, auditedTransaction } from "../audit";
import { requireAdmin } from "../auth";
import { getConnectorSchema } from "../connector-schemas";
import { AppError } from "../errors";
import type { SettingReadLogger } from "./read-key";
import type { SettingsDb, SettingsMutationOptions } from "./service";

const HIERARCHY_KEY = "hierarchy";
type ReadMetadata = Pick<HierarchyResponse, "revision" | "updatedAt" | "updatedBy">;
type HierarchyMutationOptions = Pick<
  SettingsMutationOptions,
  "clock" | "correlationId" | "secretValues"
> & { logger?: SettingReadLogger };

function defaultHierarchy(): HierarchySettings {
  return { levels: DEFAULT_ROLE_LEVELS.map((words) => [...words]), systems: {} };
}

export async function readHierarchySettings(
  db: SettingsDb,
  logger?: SettingReadLogger,
): Promise<{ settings: HierarchySettings } & ReadMetadata> {
  const row = await db
    .selectFrom("setting")
    .leftJoin("person", "person.id", "setting.updated_by")
    .select([
      "setting.value",
      "setting.revision",
      "setting.updated_at",
      "person.id",
      "person.login",
      "person.full_name",
    ])
    .where("setting.key", "=", HIERARCHY_KEY)
    .executeTakeFirst();
  if (!row) return { settings: defaultHierarchy(), revision: 1 };

  const parsed = hierarchySettingsSchema.safeParse(row.value);
  if (!parsed.success) {
    logger?.error('Stored setting "hierarchy" is invalid, using a safe fallback', {
      issues: parsed.error.issues.map((issue) => issue.path.map(String).join(".") || "root"),
    });
  }
  return {
    settings: parsed.success ? parsed.data : defaultHierarchy(),
    revision: row.revision,
    updatedAt: row.updated_at.toISOString(),
    ...(row.id !== null && row.login !== null && row.full_name !== null
      ? { updatedBy: { id: Number(row.id), login: row.login, fullName: row.full_name } }
      : {}),
  };
}

function hierarchyResponse(
  config: AppConfig,
  { settings, ...metadata }: Awaited<ReturnType<typeof readHierarchySettings>>,
): HierarchyResponse {
  return {
    levels: settings.levels,
    systems: config.systems.map(({ code, type }) => {
      const supportsNaming = getConnectorSchema(type)?.namingPath !== undefined;
      return {
        code,
        patterns: supportsNaming ? (settings.systems[code]?.patterns ?? []) : [],
        supportsNaming,
      };
    }),
    presets: [...NAMING_PATTERN_PRESETS],
    ...metadata,
  };
}

export function validateHierarchyPatch(config: AppConfig, patch: HierarchyPatch): HierarchyPatch {
  const parsed = validatedHierarchyPatchSchema.safeParse(patch);
  if (!parsed.success) {
    throw new AppError("validation", "Invalid hierarchy settings", {
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.map(String).join(".") || "root",
        message: issue.message,
      })),
    });
  }
  const configured = new Map(config.systems.map(({ code, type }) => [code, type]));
  const issues: { path: string; message: HierarchyValidationCode }[] = [];
  for (const [code, { patterns }] of Object.entries(parsed.data.systems ?? {})) {
    const type = configured.get(code);
    if (type === undefined) {
      issues.push({ path: `systems.${code}`, message: "unknown_system" });
    } else if (patterns.length > 0 && !getConnectorSchema(type)?.namingPath) {
      issues.push({ path: `systems.${code}.patterns`, message: "no_naming" });
    }
  }
  if (issues.length > 0) {
    throw new AppError("validation", "Invalid hierarchy settings", { issues });
  }
  return parsed.data;
}

export function mergeHierarchySettings(
  current: HierarchySettings,
  patch: HierarchyPatch,
): HierarchySettings {
  return {
    levels: patch.levels ?? current.levels,
    systems: { ...current.systems, ...patch.systems },
  };
}

export async function getHierarchySettings(
  db: SettingsDb,
  actor: Actor | null,
  config: AppConfig,
  logger?: SettingReadLogger,
): Promise<HierarchyResponse> {
  requireAdmin(actor);
  return hierarchyResponse(config, await readHierarchySettings(db, logger));
}

function auditValue({ levels, systems }: HierarchySettings) {
  return {
    levels,
    systems: Object.entries(systems).map(([code, { patterns }]) => ({ code, patterns })),
  };
}

export async function updateHierarchySettings(
  db: DopuskDatabase,
  actor: Actor | null,
  config: AppConfig,
  { revision, ...input }: UpdateHierarchyBody,
  options: HierarchyMutationOptions = {},
): Promise<HierarchyResponse> {
  const admin = requireAdmin(actor);
  const patch = validateHierarchyPatch(config, input);
  if (patch.levels === undefined && Object.keys(patch.systems ?? {}).length === 0) {
    throw new AppError("validation", "At least one hierarchy setting is required", {
      issues: [{ path: "root", message: "too_few" }],
    });
  }
  const clock = options.clock ?? systemClock;
  return auditedTransaction(
    db,
    {
      actor: admin,
      clock,
      correlationId: options.correlationId,
      secretValues: options.secretValues,
    },
    async ({ trx, audit }) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext('dopusk.setting.hierarchy'))`.execute(trx);
      const current = await readHierarchySettings(trx, options.logger);
      if (current.revision !== revision) {
        throw new AppError("conflict", "Hierarchy revision conflict", {
          reason: "stale_revision",
          currentRevision: current.revision,
        });
      }

      const settings = mergeHierarchySettings(current.settings, patch);
      const change = {
        value: JSON.stringify(settings),
        revision: revision + 1,
        updated_at: clock.now(),
        updated_by: String(admin.personId),
      };
      await trx
        .insertInto("setting")
        .values({ key: HIERARCHY_KEY, ...change })
        .onConflict((conflict) => conflict.column("key").doUpdateSet(change))
        .execute();
      const receipt = await audit({
        action: AUDIT_ACTION.SETTINGS_CHANGED,
        objectType: AUDIT_OBJECT_TYPE.SETTING,
        details: {
          key: HIERARCHY_KEY,
          before: auditValue(current.settings),
          after: auditValue(settings),
          revision: change.revision,
        },
      });
      return {
        result: hierarchyResponse(config, await readHierarchySettings(trx, options.logger)),
        audit: receipt,
      };
    },
  );
}
