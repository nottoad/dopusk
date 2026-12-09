import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { FakeConnector } from "@dopusk/connector-kit/testing";
import { grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { createRecertificationSchedule } from "../src/handlers/recertification";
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

  const campaigns = () =>
    tdb.ownerDb
      .selectFrom("recertification_campaign")
      .select(["title", "status", "created_by_person_id", "due_at"])
      .orderBy("id")
      .execute();

  const setSetting = (key: string, value: unknown) =>
    tdb.ownerDb
      .insertInto("setting")
      .values({ key, value: JSON.stringify(value), revision: 1, updated_at: clock.now() })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value: JSON.stringify(value) }))
      .execute();

  it("registers the daily check with the worker", async () => {
    const schedule = createRecertificationSchedule({ logger: silentLogger });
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

  it("runs the check on the worker's database handle and clock and logs through the worker", async () => {
    const infos: Array<{ message: string; details: unknown }> = [];
    const logger = {
      ...silentLogger,
      info: (message: string, details?: unknown) => infos.push({ message, details }),
    };
    const schedule = createRecertificationSchedule({ logger });

    await schedule.handler(context());
    // The campaign is dated by the worker's clock, not by the wall clock.
    expect(await campaigns()).toEqual([
      {
        title: "2026-12-08",
        status: "completed",
        created_by_person_id: null,
        due_at: new Date("2026-12-22T03:00:00.000Z"),
      },
    ]);
    expect(
      infos.map((entry) => [
        entry.message,
        (entry.details as { action?: string } | undefined)?.action,
      ]),
    ).toEqual([
      ["audit.event", "recertification.campaign_created"],
      ["audit.event", "recertification.campaign_completed"],
    ]);

    // A second run in the same period creates nothing.
    await schedule.handler(context());
    expect(await campaigns()).toHaveLength(1);
  });

  it("keeps the worker's secrets out of the audit details", async () => {
    await tdb.ownerDb.deleteFrom("recertification_campaign").execute();
    const schedule = createRecertificationSchedule({
      logger: silentLogger,
      secretValues: ["2026-12-22T03"],
    });
    await expect(schedule.handler(context())).rejects.toThrow(
      "Audit details must not contain secret values",
    );
    expect(await campaigns()).toEqual([]);
  });

  it("fails the run when the check fails", async () => {
    await setSetting("recertificationPeriodDays", 3651);
    const schedule = createRecertificationSchedule({ logger: silentLogger });
    await expect(schedule.handler(context())).rejects.toMatchObject({ code: "validation" });
    expect(await campaigns()).toEqual([]);
    await setSetting("recertificationPeriodDays", 90);
  });
});
