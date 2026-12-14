import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { fileURLToPath } from "node:url";
import { createTestDatabase, type TestDatabase } from "@dopusk/testing";
import { Migrator } from "kysely/migration";
import { TSFileMigrationProvider } from "kysely-ctl";
import { migrateToLatest } from "../src/index";

const BEFORE = "041_service_credentials";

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

  it("asks again after a saved choice and rolls an unanswered choice back to off", async () => {
    const rolledBack = await migrator.migrateTo(BEFORE);
    if (rolledBack.error) throw rolledBack.error;
    await tdb.ownerDb
      .insertInto("setting")
      .values([
        { key: "telemetry", value: JSON.stringify({ enabled: true }), revision: 7 },
        {
          key: "telemetry_state",
          value: JSON.stringify({
            installationId: "00000000-0000-4000-8000-000000000001",
            firstSeenOn: "2026-10-01T00:00:00.000Z",
          }),
        },
      ])
      .onConflict((conflict) =>
        conflict.column("key").doUpdateSet((eb) => ({
          value: eb.ref("excluded.value"),
          revision: eb.ref("excluded.revision"),
        })),
      )
      .execute();

    await migrateToLatest(tdb.ownerDb);
    expect(await setting("telemetry")).toEqual({ value: { enabled: null }, revision: 7 });
    expect(await setting("telemetry_state")).toBeUndefined();

    const down = await migrator.migrateTo(BEFORE);
    if (down.error) throw down.error;
    expect((await setting("telemetry"))?.value).toEqual({ enabled: false });
  }, 60_000);
});
