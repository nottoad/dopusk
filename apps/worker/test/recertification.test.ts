import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { FakeConnector } from "@dopusk/connector-kit/testing";
import { grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import {
  createRecertificationSchedule,
  type RecertificationCheck,
} from "../src/handlers/recertification";
import { createWorker } from "../src/index";

function makeConfig(dbUrl: string): AppConfig {
  return loadConfig(
    {
      DOPUSK_ENV: "test",
      DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
      DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
      DOPUSK_DATABASE_URL: dbUrl,
    },
    {
      profile: "worker",
      yaml: [
        "app:",
        "  baseUrl: https://dopusk.example.com",
        "auth:",
        "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
        "  identitySystem: keycloak",
        "systems: []",
        "",
      ].join("\n"),
    },
  );
}

const silentLogger = {
  info: () => {},
  error: () => {},
  warn: () => {},
  debug: () => {},
  fatal: () => {},
};

describe("worker recertification schedule", () => {
  let tdb: TestDatabase;
  const clock = new ManualClock("2026-12-08T03:00:00.000Z");

  const context = () => ({ db: tdb.appDb, clock, signal: new AbortController().signal });

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    await tdb.ownerDb
      .insertInto("setting")
      .values({
        key: "recertificationEnabled",
        value: "true",
        revision: 1,
        updated_at: clock.now(),
      })
      .execute();
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  it("registers the daily check with the worker", async () => {
    const schedule = createRecertificationSchedule({
      runRecertificationCheck: async () => undefined,
      logger: silentLogger,
    });
    expect(schedule.name).toBe("recertification.check");
    expect(schedule.cron).toBe("0 3 * * *");

    const worker = createWorker({
      config: makeConfig(tdb.appUrl),
      db: tdb.appDb,
      clock,
      resolveConnector: () => new FakeConnector({ groups: {} }),
      port: 0,
      hostname: "127.0.0.1",
      pollingIntervalSeconds: 0.5,
      logger: silentLogger,
      schedules: [schedule],
    });
    await worker.start();
    try {
      const registered = (await worker.boss.getSchedules()).map((entry) => [
        entry.name,
        entry.cron,
      ]);
      expect(registered).toEqual([["recertification.check", "0 3 * * *"]]);
    } finally {
      await worker.stop();
    }
  });

  it("hands the worker's database handle and clock to the use case", async () => {
    const seen: Array<{
      clockNow: string;
      logger: unknown;
      secretValues: readonly string[] | undefined;
      enabled: unknown;
    }> = [];
    // The use case reads the settings on the worker's connection, inside its own transaction.
    const runRecertificationCheck: RecertificationCheck = async (db, options) => {
      const enabled = await db.transaction().execute(async (trx) => {
        const settings = await trx
          .selectFrom("setting")
          .select("value")
          .where("key", "=", "recertificationEnabled")
          .execute();
        return settings[0]?.value;
      });
      seen.push({
        clockNow: options.clock.now().toISOString(),
        logger: options.logger,
        secretValues: options.secretValues,
        enabled,
      });
    };

    const schedule = createRecertificationSchedule({
      runRecertificationCheck,
      logger: silentLogger,
      secretValues: ["worker-recertification-secret"],
    });
    await schedule.handler(context());
    await schedule.handler(context());

    expect(seen).toEqual([
      {
        clockNow: "2026-12-08T03:00:00.000Z",
        logger: silentLogger,
        secretValues: ["worker-recertification-secret"],
        enabled: true,
      },
      {
        clockNow: "2026-12-08T03:00:00.000Z",
        logger: silentLogger,
        secretValues: ["worker-recertification-secret"],
        enabled: true,
      },
    ]);
  });

  it("fails the run when the use case fails", async () => {
    const schedule = createRecertificationSchedule({
      runRecertificationCheck: async () => {
        throw new Error("database unavailable");
      },
      logger: silentLogger,
    });
    await expect(schedule.handler(context())).rejects.toThrow("database unavailable");
  });
});
