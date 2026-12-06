import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import type { Connector } from "@dopusk/connector-kit";
import { FakeConnector } from "@dopusk/connector-kit/testing";
import {
  type Actor,
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  createOutbox,
  decideRequestItemWithExtension,
  requestExtension,
  updateAdminSettings,
} from "@dopusk/core";
import {
  createApiBoss,
  createWorkerBoss,
  grantAppRolePrivileges,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { createNotifier, notificationPayloadSchemas } from "@dopusk/notify";
import { initObservability, type ObservabilityRuntime } from "@dopusk/observability";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { REMINDERS_CRON, REMINDERS_SCHEDULE } from "../src/handlers/reminders";
import { createWorker, EXPIRY_SCHEDULE, type WorkerRuntime } from "../src/index";

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_APP_LANGUAGE: "en",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "worker-reminders-session-secret-32-bytes",
  DOPUSK_OIDC_CLIENT_SECRET: "worker-reminders-oidc-secret-value",
  DOPUSK_KEYCLOAK_CLIENT_SECRET: "worker-reminders-kc-secret-value",
};

const TEST_YAML = `
env: test
app:
  baseUrl: https://dopusk.example.com
auth:
  providers:
    - id: keycloak
      name: Keycloak
      type: oidc
      issuer: https://idp.example.com/realms/main
      clientId: dopusk-web
      clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET
  identitySystem: keycloak
systems:
  - code: keycloak
    name: Keycloak
    type: keycloak
    connection:
      baseUrl: https://idp.example.com
      realm: main
      clientId: dopusk-svc
    secrets:
      clientSecretEnv: DOPUSK_KEYCLOAK_CLIENT_SECRET
    reconcileCeiling: enforce
lifecycle:
  expiryEvery: 5m
notify:
  channels:
    - name: test-log
      adapter: log
  routes:
    "*": test-log
outbox:
  retryLimit: 1
  retryDelay: 1s
  retryDelayMax: 1s
`;

const DAY_MS = 86_400_000;
const HOLDER = "u-wr-holder";

function makeTestConfig(): AppConfig {
  return loadConfig(TEST_ENV, { profile: "worker", yaml: TEST_YAML });
}

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 15_000,
  intervalMs = 50,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await Bun.sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("worker reminders schedule and extension flow", () => {
  let tdb: TestDatabase;
  let apiBoss: PgBoss;
  let worker: WorkerRuntime;
  let obs: ObservabilityRuntime;
  let config: AppConfig;
  const clock = new ManualClock("2026-09-10T10:00:00.000Z");
  let connector: FakeConnector;

  let systemId: string;
  let holderId: string;
  let holderActor: Actor;
  let adminActor: Actor;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);

    config = makeTestConfig();
    obs = await initObservability({
      component: "worker",
      config,
      metricsHost: "127.0.0.1",
      metricsPort: 0,
      writeLogLine: () => {},
    });

    await syncTargetSystems(tdb.appDb, config.systems);
    systemId = (
      await tdb.appDb
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "keycloak")
        .executeTakeFirstOrThrow()
    ).id;

    const insertPerson = async (login: string, fullName: string) =>
      (
        await tdb.appDb
          .insertInto("person")
          .values({
            login,
            full_name: fullName,
            email: `${login}@example.com`,
            kind: "employee",
            status: "active",
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;

    const adminId = await insertPerson("wr.admin", "Worker Reminders Admin");
    holderId = await insertPerson("wr.holder", "Worker Reminders Holder");
    adminActor = {
      kind: "user",
      userId: "wr-admin-user",
      personId: Number(adminId),
      login: "wr.admin",
      role: "admin",
      locale: "en",
    };
    holderActor = {
      kind: "user",
      userId: "wr-holder-user",
      personId: Number(holderId),
      login: "wr.holder",
      role: "user",
      locale: "en",
    };

    await tdb.appDb
      .insertInto("auth_user")
      .values({
        id: "wr-admin-user",
        name: "Worker Reminders Admin",
        email: "wr.admin@example.com",
        role: "admin",
        person_id: adminId,
        locale: "en",
      })
      .execute();

    await tdb.appDb
      .insertInto("external_account")
      .values({ system_id: systemId, external_id: HOLDER, login: "wr.holder", person_id: holderId })
      .execute();

    connector = new FakeConnector({
      accounts: [{ externalId: HOLDER, login: "wr.holder" }],
      groups: { "/wr-ext": "WR ext", "/wr-pend": "WR pend" },
      members: { "/wr-ext": [HOLDER], "/wr-pend": [HOLDER] },
    });

    apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    const workerBoss = createWorkerBoss(tdb.appUrl, {
      superviseIntervalSeconds: 1,
      monitorIntervalSeconds: 1,
    });
    worker = createWorker({
      config,
      db: tdb.appDb,
      clock,
      boss: workerBoss,
      resolveConnector: (): Connector => connector,
      observability: obs,
      port: 0,
      pollingIntervalSeconds: 0.5,
      localConcurrency: 8,
      logger: obs.logger,
    });
    await worker.start();
  }, 120_000);

  afterAll(async () => {
    await worker?.stop().catch(() => {});
    await apiBoss?.stop().catch(() => {});
    await obs?.shutdown().catch(() => {});
    await tdb?.stop();
  }, 60_000);

  async function seedEntitlement(code: string, name: string) {
    return (
      await tdb.appDb
        .insertInto("entitlement")
        .values({
          system_id: systemId,
          code,
          name,
          external_ref: JSON.stringify({ object: `/${code}` }),
          approval_class: "standard",
          term_policy: "perpetual",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
  }

  async function seedActiveGrant(code: string, name: string, expiresAt: Date | null) {
    return (
      await tdb.appDb
        .insertInto("access_grant")
        .values({
          person_id: holderId,
          entitlement_id: await seedEntitlement(code, name),
          origin: "import",
          status: "active",
          valid_from: new Date(clock.now().getTime() - DAY_MS),
          expires_at: expiresAt,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
  }

  async function runSchedule(name: string) {
    const jobId = await worker.boss.send(name, {});
    expect(jobId).not.toBeNull();
    await waitUntil(async () => {
      const job = await worker.boss.getJobById(name, jobId ?? "");
      return job?.state === "completed";
    });
  }

  const reminders = async () =>
    tdb.appDb
      .selectFrom("notification")
      .selectAll()
      .where("event", "=", "grant.expiry_reminder")
      .orderBy("dedupe_key", "asc")
      .execute();

  async function finishedSyncTask(grantId: string) {
    const latest = () =>
      tdb.appDb
        .selectFrom("outbox_task")
        .select(["status", "result"])
        .where("operation", "=", "sync_grant")
        .where("grant_id", "=", grantId)
        .orderBy("id", "desc")
        .executeTakeFirst();
    let task = await latest();
    await waitUntil(async () => {
      task = await latest();
      return task !== undefined && task.status !== "queued";
    });
    return task;
  }

  it("registers the daily reminders schedule and sends one reminder per threshold, without duplicates on a same-day re-run", async () => {
    const schedules = await worker.boss.getSchedules(REMINDERS_SCHEDULE);
    expect(schedules).toMatchObject([{ name: REMINDERS_SCHEDULE, cron: REMINDERS_CRON }]);

    // 2026-09-10T10:00Z: calendar days in UTC to each expiry.
    const inDays = (days: number, time = "15:00:00.000Z") =>
      new Date(`2026-09-${String(10 + days).padStart(2, "0")}T${time}`);
    await seedActiveGrant("wr-d20", "WR d20", inDays(20));
    const d14 = await seedActiveGrant("wr-d14", "WR d14", inDays(14));
    const d7 = await seedActiveGrant("wr-d7", "WR d7", inDays(7, "08:00:00.000Z"));
    const d1 = await seedActiveGrant("wr-d1", "WR d1", inDays(1, "23:00:00.000Z"));
    const d5 = await seedActiveGrant("wr-d5", "WR d5", inDays(5));
    await seedActiveGrant("wr-perp", "WR perp", null);

    await runSchedule(REMINDERS_SCHEDULE);

    const summary = (rows: Awaited<ReturnType<typeof reminders>>) =>
      rows
        .map((row) => {
          const payload = notificationPayloadSchemas["grant.expiry_reminder"].parse(row.payload);
          return [row.recipient_id, payload.daysRemaining, payload.grantId];
        })
        .sort((a, b) => Number(b[1]) - Number(a[1]));
    const sent = await reminders();
    expect(summary(sent)).toEqual([
      [holderId, 14, Number(d14)],
      [holderId, 7, Number(d7)],
      [holderId, 5, Number(d5)],
      [holderId, 1, Number(d1)],
    ]);
    expect(
      sent.find((row) => row.dedupe_key.startsWith(`grant.expiry_reminder:${d5}:`))?.dedupe_key,
    ).toBe(`grant.expiry_reminder:${d5}:7:${inDays(5).toISOString()}`);
    expect(
      sent.find((row) => row.dedupe_key.startsWith(`grant.expiry_reminder:${d14}:`))?.payload,
    ).toMatchObject({
      resource: "WR d14",
      holderName: "Worker Reminders Holder",
      expiresAt: inDays(14).toISOString(),
    });
    const notifyTasks = await tdb.appDb
      .selectFrom("outbox_task")
      .select("notification_id")
      .where("operation", "=", "notify")
      .where(
        "notification_id",
        "in",
        sent.map((row) => row.id),
      )
      .execute();
    expect(notifyTasks).toHaveLength(4);

    // Same day: dedupe_key keeps the second run from sending again.
    clock.advanceBy(3_600_000);
    await runSchedule(REMINDERS_SCHEDULE);
    expect(await reminders()).toHaveLength(4);

    // Thresholds come from the class settings.
    await updateAdminSettings(
      tdb.appDb,
      adminActor,
      { settings: { terms: { standard: { reminderDays: [5] } } }, revision: 1 },
      { clock },
    );
    await runSchedule(REMINDERS_SCHEDULE);
    const afterSettings = await reminders();
    expect(afterSettings).toHaveLength(6);
    expect(summary(afterSettings)).toEqual([
      [holderId, 14, Number(d14)],
      [holderId, 7, Number(d7)],
      [holderId, 5, Number(d5)],
      [holderId, 5, Number(d5)],
      [holderId, 1, Number(d1)],
      [holderId, 1, Number(d1)],
    ]);
    expect(
      afterSettings.some(
        (row) => row.dedupe_key === `grant.expiry_reminder:${d5}:5:${inDays(5).toISOString()}`,
      ),
    ).toBe(true);
    expect(
      afterSettings.some(
        (row) =>
          row.dedupe_key ===
          `grant.expiry_reminder:${d1}:5:${inDays(1, "23:00:00.000Z").toISOString()}`,
      ),
    ).toBe(true);
  }, 60_000);

  it("moves the member's expiry in the fake connector after approval and cancels a pending extension when the grant expires", async () => {
    const oldExpiry = new Date(clock.now().getTime() + 7 * DAY_MS);
    const newExpiry = new Date(clock.now().getTime() + 30 * DAY_MS);
    connector.memberships.set("/wr-ext", new Map([[HOLDER, { expiresAt: oldExpiry }]]));
    const extGrant = await seedActiveGrant("wr-ext", "WR ext", oldExpiry);

    const notifier = createNotifier({ boss: apiBoss, config, outboxConfig: config.outbox });
    const outbox = createOutbox({ boss: apiBoss, outboxConfig: config.outbox });
    const notify = (
      trx: Parameters<typeof notifier.notify>[0],
      event: Parameters<typeof notifier.notify>[1],
    ) => notifier.notify(trx, event);
    const request = await requestExtension(
      tdb.appDb,
      holderActor,
      Number(extGrant),
      { requestedUntil: newExpiry.toISOString(), justification: "Project extended" },
      { clock, notify },
    );
    const itemId = request.items[0]?.id ?? 0;
    await decideRequestItemWithExtension(
      tdb.appDb,
      adminActor,
      itemId,
      { decision: "approved" },
      { clock, outbox, notify },
      notify,
    );

    const syncTask = await finishedSyncTask(extGrant);
    expect(syncTask).toMatchObject({
      status: "done",
      result: { status: "active", result: "changed" },
    });
    expect(connector.memberships.get("/wr-ext")?.get(HOLDER)?.expiresAt?.getTime()).toBe(
      newExpiry.getTime(),
    );
    const grants = await tdb.appDb
      .selectFrom("access_grant")
      .select(["status", "expires_at"])
      .where("person_id", "=", holderId)
      .where("entitlement_id", "=", String(request.items[0]?.entitlement.id))
      .execute();
    expect(grants).toEqual([{ status: "active", expires_at: newExpiry }]);

    // Pending extension when the expiry job revokes the grant.
    const soonExpiry = new Date(clock.now().getTime() + 3 * DAY_MS);
    const pendGrant = await seedActiveGrant("wr-pend", "WR pend", soonExpiry);
    const pending = await requestExtension(
      tdb.appDb,
      holderActor,
      Number(pendGrant),
      { requestedUntil: newExpiry.toISOString(), justification: "Still needed" },
      { clock, notify },
    );
    const pendingItemId = pending.items[0]?.id ?? 0;
    clock.set(new Date(soonExpiry.getTime() + 60_000));
    await worker.boss.send(EXPIRY_SCHEDULE, {});
    await waitUntil(async () => {
      const row = await tdb.appDb
        .selectFrom("access_grant")
        .select("status")
        .where("id", "=", pendGrant)
        .executeTakeFirst();
      return row?.status === "revoked";
    });

    const [item, requestRow, cancelledNotified, audits] = await Promise.all([
      tdb.appDb
        .selectFrom("request_item")
        .select(["status", "cancel_reason"])
        .where("id", "=", String(pendingItemId))
        .executeTakeFirstOrThrow(),
      tdb.appDb
        .selectFrom("request")
        .select("status")
        .where("id", "=", String(pending.id))
        .executeTakeFirstOrThrow(),
      tdb.appDb
        .selectFrom("notification")
        .select(["event", "recipient_id", "payload"])
        .where("dedupe_key", "=", `extension.cancelled_grant_revoked:${pendingItemId}`)
        .executeTakeFirstOrThrow(),
      tdb.appDb
        .selectFrom("audit_event")
        .select("details")
        .where("action", "=", AUDIT_ACTION.REQUEST_ITEM_CANCELLED)
        .where("object_type", "=", AUDIT_OBJECT_TYPE.REQUEST_ITEM)
        .where("object_id", "=", String(pendingItemId))
        .execute(),
    ]);
    expect(item).toEqual({ status: "cancelled", cancel_reason: "grant_revoked" });
    expect(requestRow.status).toBe("cancelled");
    expect(cancelledNotified).toMatchObject({
      event: "extension.cancelled_grant_revoked",
      recipient_id: holderId,
      payload: { requestId: pending.id, resource: "WR pend" },
    });
    expect(audits).toHaveLength(1);
    expect(audits[0]?.details).toMatchObject({
      reason: "grant_revoked",
      grantId: Number(pendGrant),
    });
  }, 60_000);
});
