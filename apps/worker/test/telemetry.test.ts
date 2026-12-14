import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { loadConfig, TELEMETRY_REPORT_URL } from "@dopusk/config";
import { type Actor, getAdminSettings, getSettingsState, updateAdminSettings } from "@dopusk/core";
import { grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { createWorker, type WorkerRuntime } from "../src/index";

const REPORT_JOB = "telemetry.report";
const DAY_MS = 86_400_000;

describe("worker usage reports", () => {
  let tdb: TestDatabase;
  let admin: Actor;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    const person = await tdb.appDb
      .insertInto("person")
      .values({ login: "sam.admin", full_name: "Sam Admin", email: "sam.admin@example.com" })
      .returning("id")
      .executeTakeFirstOrThrow();
    admin = {
      kind: "user",
      personId: Number(person.id),
      userId: "test-admin",
      login: "sam.admin",
      role: "admin",
      locale: "en",
    };
    const system = await tdb.appDb
      .insertInto("target_system")
      .values({ code: "directory", name: "Example Directory", connector_type: "keycloak", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.appDb
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: "operators",
        name: "Example Operators",
        external_ref: JSON.stringify({ object: "/operators" }),
      })
      .execute();
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  function makeConfig(telemetry?: "off") {
    return loadConfig(
      { DOPUSK_DATABASE_URL: tdb.appUrl, DOPUSK_TELEMETRY: telemetry },
      {
        profile: "worker",
        yaml: [
          "env: production",
          "app: { baseUrl: 'https://dopusk.example.com' }",
          "auth: { providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: 'https://idp.example.com', clientId: dopusk, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }], identitySystem: directory }",
        ].join("\n"),
      },
    );
  }

  async function runJob(worker: WorkerRuntime) {
    const id = await worker.boss.send(REPORT_JOB, {});
    if (!id) throw new Error("Usage report job was not queued");
    for (let attempt = 0; attempt < 100; attempt++) {
      const job = await worker.boss.getJobById(REPORT_JOB, id);
      if (job?.state === "completed" || job?.state === "failed") {
        expect(job.state).toBe("completed");
        return;
      }
      await Bun.sleep(100);
    }
    throw new Error("Usage report job did not finish");
  }

  it("keeps no installation ID and sends nothing until an administrator answers", async () => {
    const config = makeConfig();
    const clock = new ManualClock("2026-10-10T08:00:00Z");
    let calls = 0;
    const worker = createWorker({
      config,
      db: tdb.appDb,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      pollingIntervalSeconds: 0.5,
      telemetryFetch: async () => {
        calls++;
        return new Response(null, { status: 204 });
      },
    });
    await worker.start();
    try {
      expect((await getAdminSettings(tdb.appDb, admin, config, clock)).telemetry).toMatchObject({
        status: "off",
        reason: "unanswered",
        previewUsesSampleId: true,
      });
      clock.advanceBy(2 * DAY_MS);
      await runJob(worker);
      expect(calls).toBe(0);
      expect(
        await tdb.appDb
          .selectFrom("setting")
          .select("key")
          .where("key", "=", "telemetry_state")
          .executeTakeFirst(),
      ).toBeUndefined();
    } finally {
      await worker.stop();
    }
  }, 30_000);

  it("waits a day, reports only ranges and sends nothing after the administrator turns it off", async () => {
    const config = makeConfig();
    const clock = new ManualClock("2026-10-12T17:27:00Z");
    const { revision } = await getSettingsState(tdb.appDb);
    await updateAdminSettings(
      tdb.appDb,
      admin,
      { revision, settings: { telemetry: { enabled: true } } },
      { clock },
    );
    const calls: { url: string; init: RequestInit }[] = [];
    let receiverUnavailable = false;
    const worker = createWorker({
      config,
      db: tdb.appDb,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      pollingIntervalSeconds: 0.5,
      telemetryFetch: async (url, init) => {
        calls.push({ url, init });
        if (receiverUnavailable) throw new Error("Receiver unreachable");
        return new Response(null, { status: 204 });
      },
    });
    await worker.start();
    try {
      expect((await worker.boss.getSchedules()).find(({ name }) => name === REPORT_JOB)?.cron).toBe(
        "27 17 * * *",
      );
      const before = await getAdminSettings(tdb.appDb, admin, config, clock);
      expect(before.telemetry.status).toBe("notice");
      clock.advanceBy(DAY_MS - 1);
      await runJob(worker);
      expect(calls).toHaveLength(0);

      clock.advanceBy(1);
      await runJob(worker);
      await runJob(worker);
      expect(calls).toHaveLength(1);
      const body = JSON.stringify(before.telemetry.preview, null, 2);
      expect(calls[0]).toMatchObject({
        url: TELEMETRY_REPORT_URL,
        init: { method: "POST", body, redirect: "manual", credentials: "omit" },
      });
      expect(before.telemetry.preview).toMatchObject({
        size: { people: "1-10", systems: "1-10", catalogItems: "1-10", activeGrants: "0" },
        connectors: { keycloak: "1-10" },
        reconcile: { observe: "1-10" },
      });
      expect(body).not.toMatch(/Sam Admin|sam\.admin|example\.com|operators/i);
      expect((await getAdminSettings(tdb.appDb, admin, config, clock)).telemetry.lastPayload).toBe(
        body,
      );

      receiverUnavailable = true;
      clock.advanceBy(DAY_MS);
      await runJob(worker);
      await runJob(worker);
      expect(calls).toHaveLength(2);
      expect((await getAdminSettings(tdb.appDb, admin, config, clock)).telemetry).toMatchObject({
        lastOutcome: "unreachable",
        lastPayload: body,
      });

      await updateAdminSettings(
        tdb.appDb,
        admin,
        { revision: before.revision, settings: { telemetry: { enabled: false } } },
        { clock },
      );
      clock.advanceBy(2 * DAY_MS);
      await runJob(worker);
      expect(calls).toHaveLength(2);
      const after = await getAdminSettings(tdb.appDb, admin, config, clock);
      expect(after.telemetry).toMatchObject({
        status: "off",
        reason: "admin",
        previewUsesSampleId: true,
      });
      expect(after.telemetry.lastPayload).toBeUndefined();
      expect(
        await tdb.appDb
          .selectFrom("setting")
          .select("key")
          .where("key", "=", "telemetry_state")
          .executeTakeFirst(),
      ).toBeUndefined();
    } finally {
      await worker.stop();
    }
  }, 30_000);

  it("does not fetch with DOPUSK_TELEMETRY=off even when the administrator allows reports", async () => {
    const config = makeConfig("off");
    const clock = new ManualClock("2026-10-15T17:27:00Z");
    const { revision } = await getSettingsState(tdb.appDb);
    await updateAdminSettings(
      tdb.appDb,
      admin,
      { revision, settings: { telemetry: { enabled: true } } },
      { clock },
    );

    let calls = 0;
    const worker = createWorker({
      config,
      db: tdb.appDb,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      pollingIntervalSeconds: 0.5,
      telemetryFetch: async () => {
        calls++;
        return new Response(null, { status: 204 });
      },
    });
    await worker.start();
    try {
      await runJob(worker);
      clock.advanceBy(2 * DAY_MS);
      await runJob(worker);
      expect(calls).toBe(0);
      expect((await getAdminSettings(tdb.appDb, admin, config, clock)).telemetry.reason).toBe(
        "config",
      );
    } finally {
      await worker.stop();
    }
  }, 30_000);
});
