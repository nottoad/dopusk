import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { fileURLToPath } from "node:url";
import { createTestDatabase, type TestDatabase } from "@dopusk/testing";
import { Migrator } from "kysely/migration";
import { TSFileMigrationProvider } from "kysely-ctl";
import { migrateToLatest } from "../src/index";

const BEFORE = "041_service_credentials";
const TELEMETRY_STATE = {
  installationId: "00000000-0000-4000-8000-000000000001",
  firstSeenOn: "2026-10-01T00:00:00.000Z",
};

describe("042_telemetry_consent migration", () => {
  let tdb: TestDatabase;
  let migrator: Migrator;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    migrator = new Migrator({
      db: tdb.ownerDb,
      provider: new TSFileMigrationProvider({
        migrationFolder: fileURLToPath(new URL("../src/migrations", import.meta.url)),
      }),
    });
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  async function setting(key: string) {
    return tdb.ownerDb
      .selectFrom("setting")
      .select(["value", "revision"])
      .where("key", "=", key)
      .executeTakeFirst();
  }

  async function clearTelemetryRows() {
    await tdb.ownerDb
      .deleteFrom("setting")
      .where("key", "in", ["telemetry", "telemetry_state"])
      .execute();
  }

  async function seedSettings(rows: Array<{ key: string; value: unknown; revision?: number }>) {
    await clearTelemetryRows();
    if (rows.length === 0) return;
    await tdb.ownerDb
      .insertInto("setting")
      .values(
        rows.map((row) => ({
          key: row.key,
          value: JSON.stringify(row.value),
          ...(row.revision !== undefined ? { revision: row.revision } : {}),
        })),
      )
      .execute();
  }

  async function migrateDownToBefore() {
    const result = await migrator.migrateTo(BEFORE);
    if (result.error) throw result.error;
  }

  it("up resets telemetry {enabled: true} to null, keeps revision, and deletes telemetry_state", async () => {
    await migrateDownToBefore();
    await seedSettings([
      { key: "telemetry", value: { enabled: true }, revision: 7 },
      { key: "telemetry_state", value: TELEMETRY_STATE },
    ]);

    await migrateToLatest(tdb.ownerDb);
    expect(await setting("telemetry")).toEqual({ value: { enabled: null }, revision: 7 });
    expect(await setting("telemetry_state")).toBeUndefined();
  }, 60_000);

  it("up resets telemetry {enabled: false} to null, keeps revision, and deletes telemetry_state", async () => {
    await migrateDownToBefore();
    await seedSettings([
      { key: "telemetry", value: { enabled: false }, revision: 11 },
      { key: "telemetry_state", value: TELEMETRY_STATE },
    ]);

    await migrateToLatest(tdb.ownerDb);
    expect(await setting("telemetry")).toEqual({ value: { enabled: null }, revision: 11 });
    expect(await setting("telemetry_state")).toBeUndefined();
  }, 60_000);

  it("up deletes telemetry_state without inserting a telemetry row when none existed", async () => {
    await migrateDownToBefore();
    await seedSettings([{ key: "telemetry_state", value: TELEMETRY_STATE }]);

    await migrateToLatest(tdb.ownerDb);
    expect(await setting("telemetry")).toBeUndefined();
    expect(await setting("telemetry_state")).toBeUndefined();
  }, 60_000);

  it("down inserts {enabled: false} when no telemetry row exists", async () => {
    await migrateToLatest(tdb.ownerDb);
    await clearTelemetryRows();

    await migrateDownToBefore();
    expect(await setting("telemetry")).toEqual({ value: { enabled: false }, revision: 1 });
  }, 60_000);

  it("down converts unanswered {enabled: null} to {enabled: false} without lowering revision", async () => {
    await migrateToLatest(tdb.ownerDb);
    await seedSettings([{ key: "telemetry", value: { enabled: null }, revision: 7 }]);

    await migrateDownToBefore();
    expect(await setting("telemetry")).toEqual({ value: { enabled: false }, revision: 7 });
  }, 60_000);

  it("down preserves an explicit {enabled: true} consent choice and revision", async () => {
    await migrateToLatest(tdb.ownerDb);
    await seedSettings([{ key: "telemetry", value: { enabled: true }, revision: 9 }]);

    await migrateDownToBefore();
    expect(await setting("telemetry")).toEqual({ value: { enabled: true }, revision: 9 });
  }, 60_000);
});
