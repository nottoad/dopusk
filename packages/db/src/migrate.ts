import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SystemConfig } from "@dopusk/config";
import { type Kysely, sql } from "kysely";
import { type MigrationResult, Migrator } from "kysely/migration";
import { TSFileMigrationProvider } from "kysely-ctl";
import { migratePgBoss } from "./pgboss";
import type { DopuskDatabase } from "./pool";
import { grantAppRolePrivileges } from "./roles";
import { syncTargetSystems } from "./sync-systems";

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), "migrations");
const TS_MIGRATION_RE = /\.(?:ts|mts|cts)$/;
const DECLARATION_RE = /\.d\.(?:ts|mts|cts)$/;

export function listMigrationNames(migrationFolder = MIGRATIONS_DIR): string[] {
  return readdirSync(migrationFolder, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() && TS_MIGRATION_RE.test(entry.name) && !DECLARATION_RE.test(entry.name),
    )
    .map((entry) => entry.name.replace(TS_MIGRATION_RE, ""))
    .sort();
}

export const MIGRATION_NAMES: readonly string[] = Object.freeze(listMigrationNames());

export interface SchemaVersionStatus {
  ok: boolean;
  tableExists: boolean;
  appliedMigrations: string[];
  missingMigrations: string[];
}

function isUndefinedTableError(error: unknown): boolean {
  for (
    let current = error;
    current && typeof current === "object";
    current = (current as { cause?: unknown }).cause
  ) {
    if ((current as { code?: unknown }).code === "42P01") {
      return true;
    }
  }
  return false;
}

export async function checkSchemaVersion<T>(
  db: Kysely<T>,
  requiredMigrations: readonly string[] = MIGRATION_NAMES,
): Promise<SchemaVersionStatus> {
  if (requiredMigrations.length === 0) {
    return {
      ok: false,
      tableExists: false,
      appliedMigrations: [],
      missingMigrations: [],
    };
  }

  let rows: Array<{ name: string }>;
  try {
    const result = await sql<{ name: string }>`
      SELECT name FROM kysely_migration ORDER BY name
    `.execute(db);
    rows = result.rows;
  } catch (error) {
    if (isUndefinedTableError(error)) {
      return {
        ok: false,
        tableExists: false,
        appliedMigrations: [],
        missingMigrations: [...requiredMigrations],
      };
    }
    throw error;
  }

  const appliedMigrations = rows.map((row) => row.name);
  const appliedSet = new Set(appliedMigrations);
  const missingMigrations = requiredMigrations.filter((name) => !appliedSet.has(name));

  return {
    ok: missingMigrations.length === 0,
    tableExists: true,
    appliedMigrations,
    missingMigrations,
  };
}

export async function migrateToLatest<T>(
  db: Kysely<T>,
  migrationFolder = MIGRATIONS_DIR,
): Promise<MigrationResult[]> {
  const migrator = new Migrator({
    db,
    provider: new TSFileMigrationProvider({
      migrationFolder,
    }),
  });
  const migrations = await migrator.getMigrations();
  const latestApplied = migrations.filter(({ executedAt }) => executedAt !== undefined).at(-1);
  const firstPending = migrations.find(({ executedAt }) => executedAt === undefined);
  if (latestApplied && firstPending && firstPending.name < latestApplied.name) {
    throw new Error(
      `Migration ${firstPending.name} sorts before the latest applied migration ${latestApplied.name}. Assign it a new number above the applied migrations.`,
    );
  }

  const { error, results } = await migrator.migrateToLatest();
  if (error) {
    throw error instanceof Error ? error : new Error(String(error));
  }

  return results ?? [];
}

export interface MigrateDatabaseOptions {
  connectionString?: string;
  queues?: readonly string[];
}

export async function migrateDatabase(
  db: DopuskDatabase,
  systems: readonly SystemConfig[],
  options: MigrateDatabaseOptions = {},
): Promise<MigrationResult[]> {
  const results = await migrateToLatest(db);
  if (options.connectionString) {
    await migratePgBoss(options.connectionString, options.queues);
  }
  await grantAppRolePrivileges(db);
  await syncTargetSystems(db, systems);
  return results;
}
