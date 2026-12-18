import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { FakeConnector } from "@dopusk/connector-kit/testing";
import { createOutboxRegistry } from "@dopusk/core";
import { grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import {
  createWorker,
  EXPIRY_SCHEDULE,
  OFFBOARDING_EXECUTE_SCHEDULE,
  RECERTIFICATION_SCHEDULE,
  REMINDERS_SCHEDULE,
  SECRET_EXPIRY_SCHEDULE,
} from "../src/index";

function makeConfig(dbUrl: string, withSystems: boolean): AppConfig {
  const systemsYaml = withSystems
    ? [
        "systems:",
        "  - code: gitlab-sys",
        "    name: GitLab Sys",
        "    type: gitlab",
        "    connection:",
        "      baseUrl: https://git.example.com",
        "    secrets:",
        "      tokenEnv: GITLAB_TEST_TOKEN",
      ]
    : ["systems: []"];

  return loadConfig(
    {
      DOPUSK_ENV: "test",
      DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
      DOPUSK_AUTH_IDENTITY_SYSTEM: "gitlab-sys",
      DOPUSK_DATABASE_URL: dbUrl,
      GITLAB_TEST_TOKEN: "gl-test-token",
    },
    {
      profile: "worker",
      yaml: [
        "app:",
        "  baseUrl: https://dopusk.example.com",
        "auth:",
        "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
        "  identitySystem: gitlab-sys",
        ...systemsYaml,
        "",
      ].join("\n"),
    },
  );
}

describe("worker stale schedule cleanup", () => {
  let tdb: TestDatabase;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  it("removes refresh_snapshot schedule when systems are removed from config on restart", async () => {
    const clock = new ManualClock("2026-06-01T15:00:00.000Z");
    const connector = new FakeConnector({ groups: {} });
    const silentLogger = {
      info: () => {},
      error: () => {},
      warn: () => {},
      debug: () => {},
      fatal: () => {},
    };

    const workerWithSystems = createWorker({
      config: makeConfig(tdb.appUrl, true),
      db: tdb.appDb,
      clock,
      resolveConnector: () => connector,
      port: 0,
      hostname: "127.0.0.1",
      pollingIntervalSeconds: 0.5,
      logger: silentLogger,
    });

    await workerWithSystems.start();
    try {
      const schedules = await workerWithSystems.boss.getSchedules();
      const names = schedules.map((s) => s.name).sort();
      expect(names).toContain("snapshot.refresh");
      expect(names).toContain(EXPIRY_SCHEDULE);
      expect(names).toContain(REMINDERS_SCHEDULE);
      expect(names).toContain(SECRET_EXPIRY_SCHEDULE);
      expect(names).toContain(RECERTIFICATION_SCHEDULE);
      expect(names).toContain(OFFBOARDING_EXECUTE_SCHEDULE);
      expect(names).toContain("requests.auto_cancel");
    } finally {
      await workerWithSystems.stop();
    }

    const workerWithoutSystems = createWorker({
      config: makeConfig(tdb.appUrl, false),
      db: tdb.appDb,
      clock,
      resolveConnector: () => connector,
      port: 0,
      hostname: "127.0.0.1",
      pollingIntervalSeconds: 0.5,
      logger: silentLogger,
    });

    await workerWithoutSystems.start();
    try {
      const schedules = await workerWithoutSystems.boss.getSchedules();
      const names = schedules.map((s) => s.name).sort();
      expect(names).not.toContain("snapshot.refresh");
      expect(names).toEqual(
        [
          "requests.auto_cancel",
          EXPIRY_SCHEDULE,
          OFFBOARDING_EXECUTE_SCHEDULE,
          RECERTIFICATION_SCHEDULE,
          REMINDERS_SCHEDULE,
          SECRET_EXPIRY_SCHEDULE,
          "database_password.pickup_cleanup",
          "service_credentials.pickup_cleanup",
          "vpn.pickup_cleanup",
        ].sort(),
      );
    } finally {
      await workerWithoutSystems.stop();
    }
  }, 30_000);

  it("revokes old unclaimed browser devices and enqueues sync even without pickup rows", async () => {
    const clock = new ManualClock("2026-06-01T15:00:00.000Z");
    const db = tdb.appDb;
    const { id: personId } = await db
      .insertInto("person")
      .values({ login: "pickup-holder", full_name: "Pickup Holder", status: "active" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const { id: systemId } = await db
      .insertInto("target_system")
      .values({ code: "gateway", name: "Gateway", connector_type: "vpn", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    const { id: entitlementId } = await db
      .insertInto("entitlement")
      .values({ system_id: systemId, code: "vpn", name: "VPN", external_ref: { object: "wg" } })
      .returning("id")
      .executeTakeFirstOrThrow();
    const { id: grantId } = await db
      .insertInto("access_grant")
      .values({
        person_id: personId,
        entitlement_id: entitlementId,
        origin: "bootstrap",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const createDevice = (number: number, ageMs: number, deliveredAt: Date | null = null) =>
      db
        .insertInto("vpn_device")
        .values({
          grant_id: grantId,
          person_id: personId,
          system_id: systemId,
          name: `Browser ${number}`,
          endpoint: "wg",
          protocol: "wireguard",
          origin: "browser",
          public_key: Buffer.alloc(32, number).toString("base64"),
          address: `192.0.2.${number}`,
          created_at: new Date(clock.now().getTime() - ageMs),
          delivered_at: deliveredAt,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
    const expired = await createDevice(1, 300_001);
    const delivered = await createDevice(2, 300_001, clock.now());
    const recent = await createDevice(3, 0);
    await db
      .insertInto("vpn_profile_pickup")
      .values({
        device_id: expired.id,
        person_id: personId,
        sealed: Buffer.alloc(1150),
        expires_at: new Date(clock.now().getTime() - 1),
      })
      .execute();

    const worker = createWorker({
      config: makeConfig(tdb.appUrl, false),
      db,
      clock,
      registry: createOutboxRegistry().register("sync_grant", { execute: async () => {} }),
      port: 0,
      hostname: "127.0.0.1",
      pollingIntervalSeconds: 0.5,
    });
    const schedule = "vpn.pickup_cleanup";
    const runCleanup = async () => {
      const jobId = await worker.boss.send(schedule, {});
      if (!jobId) throw new Error("Cleanup job was not queued");
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const job = await worker.boss.getJobById(schedule, jobId);
        if (job?.state === "completed") return;
        await Bun.sleep(50);
      }
      throw new Error("Cleanup job did not complete");
    };
    const readDevices = () =>
      db
        .selectFrom("vpn_device")
        .select(["id", "revoked_at"])
        .where("grant_id", "=", grantId)
        .orderBy("id")
        .execute();
    const readSyncTasks = () =>
      db
        .selectFrom("outbox_task")
        .select("id")
        .where("operation", "=", "sync_grant")
        .where("grant_id", "=", grantId)
        .execute();

    try {
      await db.transaction().execute(async (trx) => {
        await trx
          .selectFrom("access_grant")
          .select("id")
          .where("id", "=", grantId)
          .forUpdate()
          .executeTakeFirstOrThrow();
        await worker.start();
        const schedules = await worker.boss.getSchedules();
        expect(schedules.find(({ name }) => name === schedule)?.cron).toBe("* * * * *");
        await worker.boss.unschedule(schedule);
        await runCleanup();
        expect(await db.selectFrom("vpn_profile_pickup").select("device_id").execute()).toEqual([
          { device_id: expired.id },
        ]);
        expect(await readSyncTasks()).toEqual([]);
      });
      await runCleanup();
      expect(await db.selectFrom("vpn_profile_pickup").select("device_id").execute()).toEqual([]);
      expect(await readDevices()).toEqual([
        { id: expired.id, revoked_at: clock.now() },
        { id: delivered.id, revoked_at: null },
        { id: recent.id, revoked_at: null },
      ]);
      expect(await readSyncTasks()).toHaveLength(1);

      clock.advanceBy(300_001);
      await runCleanup();
      expect(await readDevices()).toEqual([
        { id: expired.id, revoked_at: new Date("2026-06-01T15:00:00.000Z") },
        { id: delivered.id, revoked_at: null },
        { id: recent.id, revoked_at: clock.now() },
      ]);
      expect(await readSyncTasks()).toHaveLength(2);
    } finally {
      await worker.stop();
    }
  }, 30_000);
});
