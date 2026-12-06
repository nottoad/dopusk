import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { adminSettingsResponseSchema, updateAdminSettingsResponseSchema } from "@dopusk/contract";
import type { Actor, SettingsChangedNotifier } from "@dopusk/core";
import {
  createApiBoss,
  type DopuskDatabase,
  grantAppRolePrivileges,
  migratePgBoss,
} from "@dopusk/db";
import { createNotifier } from "@dopusk/notify";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import { createSettingsHandlers } from "../src/settings";
import { createTestApp } from "./app";
import { createIdleBoss } from "./boss";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "api-settings-notify-session-secret",
  DOPUSK_OIDC_CLIENT_SECRET: "api-settings-notify-oidc-secret",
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
notify:
  channels:
    - name: admins
      adapter: log
  routes:
    settings.changed: admins
`;

function makeTestConfig(): AppConfig {
  return loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML });
}

describe("PUT /api/admin/settings notifies admins", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let apiBoss: ReturnType<typeof createApiBoss>;
  let notifier: SettingsChangedNotifier;
  const clock = new ManualClock("2026-06-23T09:00:00.000Z");

  let adminActor: Actor;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);
    db = testDb.appDb;

    const admin = await db
      .insertInto("person")
      .values({
        login: "notify.admin",
        full_name: "Notify Admin",
        email: "notify.admin@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    adminActor = {
      kind: "user",
      userId: "notify-admin",
      personId: Number(admin.id),
      login: "notify.admin",
      role: "admin",
      locale: "en",
    };

    apiBoss = createApiBoss(testDb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();
    notifier = createNotifier({ boss: apiBoss, config: makeTestConfig() }).notify;
  }, 120_000);

  afterAll(async () => {
    await apiBoss?.stop().catch(() => {});
    await testDb?.stop();
  }, 60_000);

  const countRows = async (table: "notification" | "outbox_task" | "audit_event") => {
    const row = await sql<{
      count: string;
    }>`SELECT count(*)::text AS count FROM ${sql.raw(table)}`.execute(db);
    return Number(row.rows[0]?.count);
  };

  const countNotifyJobs = async () => {
    const row = await sql<{ count: string }>`SELECT count(*)::text AS count FROM pgboss.job
      WHERE name = 'notify'`.execute(testDb.ownerDb);
    return Number(row.rows[0]?.count);
  };

  // Everything a settings change leaves behind; a rollback must leave it untouched.
  const snapshot = async () => ({
    notifications: await countRows("notification"),
    tasks: await countRows("outbox_task"),
    events: await countRows("audit_event"),
    jobs: await countNotifyJobs(),
  });

  function createSettingsTestApp(notify: SettingsChangedNotifier) {
    const resolveActor = async (request: Request) =>
      request.headers.get("x-test-actor") === "admin" ? adminActor : null;
    return createTestApp({
      boss: createIdleBoss(),
      config: makeTestConfig(),
      db,
      clock,
      resolveActor,
      handlers: {
        ...createSettingsHandlers({
          db,
          config: makeTestConfig(),
          clock,
          resolveRequestActor: resolveActor,
          notify,
        }),
      },
    });
  }

  const putSettings = (
    app: ReturnType<typeof createSettingsTestApp>,
    settings: Record<string, unknown>,
    revision: number,
  ) =>
    app.handle(
      new Request("http://localhost/api/admin/settings", {
        method: "PUT",
        headers: { "x-test-actor": "admin", "content-type": "application/json" },
        body: JSON.stringify({ settings, revision }),
      }),
    );

  it("enqueues exactly one notify task in the transaction that changes the settings", async () => {
    const app = createSettingsTestApp(notifier);

    const res = await putSettings(app, { autoCancelDays: 7, requestForOthers: "admins" }, 1);
    expect(res.status).toBe(200);
    const body = updateAdminSettingsResponseSchema.parse(await res.json());
    expect(body.revision).toBe(2);

    const notifications = await db.selectFrom("notification").selectAll().execute();
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      event: "settings.changed",
      recipient_id: null,
      channel: "admins",
      dedupe_key: "settings.changed:2",
      payload: {
        actorName: "Notify Admin",
        changedAt: "2026-06-23T09:00:00.000Z",
        changedCount: 2,
      },
      status: "pending",
    });

    const tasks = await db.selectFrom("outbox_task").selectAll().execute();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      operation: "notify",
      notification_id: notifications[0]?.id,
      idempotency_key: `notify:${notifications[0]?.id}`,
      status: "queued",
    });
    expect(await countNotifyJobs()).toBe(1);
    expect(await countRows("audit_event")).toBe(1);
  }, 60_000);

  it("enqueues nothing when the settings transaction rolls back", async () => {
    const failingNotifier: SettingsChangedNotifier = async (trx, event) => {
      await notifier(trx, event);
      throw new Error("failure after the notification is queued");
    };
    const app = createSettingsTestApp(failingNotifier);

    const before = await snapshot();
    const res = await putSettings(app, { autoCancelDays: 10 }, 2);
    expect(res.status).toBe(500);
    expect(await snapshot()).toEqual(before);

    const get = await app.handle(
      new Request("http://localhost/api/admin/settings", {
        headers: { "x-test-actor": "admin" },
      }),
    );
    const current = adminSettingsResponseSchema.parse(await get.json());
    expect(current.revision).toBe(2);
    expect(current.settings.autoCancelDays).toBe(7);
  }, 60_000);
});
