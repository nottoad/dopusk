import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { createOutboxRegistry } from "@dopusk/core";
import {
  createKysely,
  createServicePool,
  grantAppRolePrivileges,
  MIGRATION_NAMES,
  migratePgBoss,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { createWorker, SchemaVersionError } from "../src/index";

function makeWorkerConfig(dbUrl: string): AppConfig {
  return loadConfig(
    {
      DOPUSK_ENV: "test",
      DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
      DOPUSK_AUTH_IDENTITY_SYSTEM: "worker-sys",
      DOPUSK_DATABASE_URL: dbUrl,
      GITLAB_TEST_TOKEN: "worker-schema-test-token",
    },
    {
      profile: "worker",
      yaml: [
        "app:",
        "  baseUrl: https://dopusk.example.com",
        "auth:",
        "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
        "  identitySystem: worker-sys",
        "systems:",
        "  - code: worker-sys",
        "    name: Worker Sys",
        "    type: gitlab",
        "    connection:",
        "      baseUrl: https://git.example.com",
        "    secrets:",
        "      tokenEnv: GITLAB_TEST_TOKEN",
        "",
      ].join("\n"),
    },
  );
}

describe("worker schema version guard", () => {
  let tdb: TestDatabase;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  it("refuses to start on an unmigrated database without kysely_migration", async () => {
    await tdb.ownerPool.query("CREATE DATABASE worker_unmigrated_db");
    const unmigratedUrl = new URL(tdb.url);
    unmigratedUrl.pathname = "/worker_unmigrated_db";

    const unmigratedPool = createServicePool({ connectionString: unmigratedUrl.toString() });
    const unmigratedDb = createKysely(unmigratedPool);
    const worker = createWorker({
      config: makeWorkerConfig(unmigratedUrl.toString()),
      db: unmigratedDb,
      clock: new ManualClock("2026-06-01T15:00:00.000Z"),
      registry: createOutboxRegistry(),
      schedules: [],
      port: 0,
      hostname: "127.0.0.1",
    });

    try {
      let caught: unknown;
      try {
        await worker.start();
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(SchemaVersionError);
      expect((caught as SchemaVersionError).tableExists).toBe(false);
      expect((caught as SchemaVersionError).missingMigrations).toEqual([...MIGRATION_NAMES]);
      expect(worker.port).toBeUndefined();
      const healthRes = worker.handle(new Request("http://localhost/healthz"));
      expect(healthRes.status).toBe(503);
      expect(await healthRes.json()).toEqual({ status: "stopped", queue: "stopped" });
    } finally {
      await worker.stop();
      await unmigratedDb.destroy().catch(() => {});
      await tdb.ownerPool.query("DROP DATABASE IF EXISTS worker_unmigrated_db");
    }
  }, 30_000);

  it("refuses to start on a schema older than its migrations", async () => {
    const latestMigration = MIGRATION_NAMES[MIGRATION_NAMES.length - 1];
    expect(latestMigration).toBeDefined();

    const deleted = await tdb.ownerPool.query<{ name: string; timestamp: string }>(
      "DELETE FROM kysely_migration WHERE name = $1 RETURNING name, timestamp",
      [latestMigration],
    );
    const removedRow = deleted.rows[0];
    expect(removedRow).toBeDefined();

    const worker = createWorker({
      config: makeWorkerConfig(tdb.appUrl),
      db: tdb.appDb,
      clock: new ManualClock("2026-06-01T15:00:00.000Z"),
      registry: createOutboxRegistry(),
      schedules: [],
      port: 0,
      hostname: "127.0.0.1",
    });

    try {
      let caught: unknown;
      try {
        await worker.start();
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(SchemaVersionError);
      expect((caught as SchemaVersionError).tableExists).toBe(true);
      expect((caught as SchemaVersionError).missingMigrations).toEqual([latestMigration ?? ""]);
      expect((caught as Error).message).toContain(latestMigration ?? "");
      expect(worker.port).toBeUndefined();
    } finally {
      await worker.stop();
      if (removedRow) {
        await tdb.ownerPool.query(
          "INSERT INTO kysely_migration (name, timestamp) VALUES ($1, $2) ON CONFLICT (name) DO NOTHING",
          [removedRow.name, removedRow.timestamp],
        );
      }
    }
  }, 30_000);

  it("starts normally when the schema contains all required migrations plus newer ones (rollback compatible)", async () => {
    await tdb.ownerPool.query(
      "INSERT INTO kysely_migration (name, timestamp) VALUES ('999_future_compatible', '2026-12-01T00:00:00.000Z') ON CONFLICT (name) DO NOTHING",
    );

    const worker = createWorker({
      config: makeWorkerConfig(tdb.appUrl),
      db: tdb.appDb,
      clock: new ManualClock("2026-06-01T15:00:00.000Z"),
      registry: createOutboxRegistry(),
      schedules: [],
      port: 0,
      hostname: "127.0.0.1",
    });

    try {
      await worker.start();
      expect(worker.port).toBeGreaterThan(0);

      const res = await fetch(`http://127.0.0.1:${worker.port}/healthz`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: "ok" });
    } finally {
      await worker.stop();
      await tdb.ownerPool.query(
        "DELETE FROM kysely_migration WHERE name = '999_future_compatible'",
      );
    }
  }, 30_000);
});
