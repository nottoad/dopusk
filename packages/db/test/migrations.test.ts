import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestDatabase, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import {
  checkSchemaVersion,
  createKysely,
  createServicePool,
  listMigrationNames,
  MIGRATION_NAMES,
  migrateToLatest,
} from "../src/index";

describe("migration catalog", () => {
  const tempDirs: string[] = [];
  let tdb: TestDatabase;

  beforeAll(async () => {
    tdb = await createTestDatabase();
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lists TypeScript migration files in sorted order while ignoring declaration and non-TS files", () => {
    const dir = mkdtempSync(join(tmpdir(), "dopusk-migrations-"));
    tempDirs.push(dir);

    writeFileSync(join(dir, "002_second.ts"), "export async function up() {}\n");
    writeFileSync(join(dir, "001_first.ts"), "export async function up() {}\n");
    writeFileSync(join(dir, "003_third.mts"), "export async function up() {}\n");
    writeFileSync(join(dir, "004_ignore.d.ts"), "export type Ignored = string;\n");
    writeFileSync(join(dir, "README.md"), "# ignore\n");

    expect(listMigrationNames(dir)).toEqual(["001_first", "002_second", "003_third"]);
  });

  it("exports MIGRATION_NAMES matching the migrations applied by migrateToLatest", async () => {
    const applied = await sql<{ name: string }>`
      SELECT name FROM kysely_migration ORDER BY name
    `.execute(tdb.ownerDb);

    expect(MIGRATION_NAMES.length).toBeGreaterThan(0);
    expect([...MIGRATION_NAMES]).toEqual(applied.rows.map((row) => row.name));
  });

  it("identifies a backfilled migration and leaves all pending migrations unapplied", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dopusk-migrations-"));
    tempDirs.push(dir);
    for (const name of [...MIGRATION_NAMES, "015_reserved", "999_future"]) {
      writeFileSync(join(dir, `${name}.ts`), "export async function up() {}\n");
    }

    const before = await checkSchemaVersion(tdb.ownerDb);
    await expect(migrateToLatest(tdb.ownerDb, dir)).rejects.toThrow(
      `Migration 015_reserved sorts before the latest applied migration ${before.appliedMigrations.at(-1)}. Assign it a new number above the applied migrations.`,
    );
    expect(await checkSchemaVersion(tdb.ownerDb, listMigrationNames(dir))).toMatchObject({
      appliedMigrations: before.appliedMigrations,
      missingMigrations: ["015_reserved", "999_future"],
    });
  });

  it("checks schema version for matching, newer, older, and unmigrated databases", async () => {
    const okStatus = await checkSchemaVersion(tdb.appDb);
    expect(okStatus.ok).toBe(true);
    expect(okStatus.tableExists).toBe(true);
    expect(okStatus.missingMigrations).toEqual([]);

    const olderStatus = await checkSchemaVersion(tdb.appDb, [
      ...MIGRATION_NAMES,
      "999_missing_migration",
    ]);
    expect(olderStatus.ok).toBe(false);
    expect(olderStatus.tableExists).toBe(true);
    expect(olderStatus.missingMigrations).toEqual(["999_missing_migration"]);

    const subsetStatus = await checkSchemaVersion(tdb.appDb, MIGRATION_NAMES.slice(0, -1));
    expect(subsetStatus.ok).toBe(true);
    expect(subsetStatus.missingMigrations).toEqual([]);

    await sql.raw("CREATE DATABASE check_schema_unmigrated").execute(tdb.ownerDb);
    const unmigratedUrl = new URL(tdb.url);
    unmigratedUrl.pathname = "/check_schema_unmigrated";
    const unmigratedPool = createServicePool({ connectionString: unmigratedUrl.toString() });
    const unmigratedDb = createKysely(unmigratedPool);
    try {
      const unmigratedStatus = await checkSchemaVersion(unmigratedDb);
      expect(unmigratedStatus.ok).toBe(false);
      expect(unmigratedStatus.tableExists).toBe(false);
      expect(unmigratedStatus.missingMigrations).toEqual([...MIGRATION_NAMES]);
    } finally {
      await unmigratedDb.destroy().catch(() => {});
      await sql.raw("DROP DATABASE IF EXISTS check_schema_unmigrated").execute(tdb.ownerDb);
    }
  });
});
