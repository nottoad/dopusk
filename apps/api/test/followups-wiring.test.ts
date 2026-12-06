import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { taskAcceptedSchema, updateAdminSettingsResponseSchema } from "@dopusk/contract";
import type { Actor } from "@dopusk/core";
import {
  createApiBoss,
  type DopuskDatabase,
  grantAppRolePrivileges,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import type { ApiApp } from "../src/index";
import { createTestApp } from "./app";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "api-followups-session-secret-32b",
  DOPUSK_OIDC_CLIENT_SECRET: "api-followups-oidc-secret-value",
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
    secrets:
      clientSecret: KC_FOLLOWUPS_TEST_SECRET
    reconcileCeiling: observe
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

describe("createApp followups wiring", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let app: ApiApp;
  const clock = new ManualClock("2026-06-24T09:00:00.000Z");

  let adminActor: Actor;
  let invitedPersonId: number;
  let identitySystemId: string;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);
    db = testDb.appDb;

    const config = makeTestConfig();
    await syncTargetSystems(db, config.systems);
    identitySystemId = (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "keycloak")
        .executeTakeFirstOrThrow()
    ).id;

    const pAdmin = await db
      .insertInto("person")
      .values({
        login: "wiring.admin",
        full_name: "Wiring Admin",
        email: "wiring.admin@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const pInvited = await db
      .insertInto("person")
      .values({
        login: "wiring.invited",
        full_name: "Wiring Invited",
        email: "wiring.invited@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    invitedPersonId = Number(pInvited.id);

    await db
      .insertInto("external_account")
      .values({
        system_id: identitySystemId,
        external_id: "kc-wiring.invited",
        login: "wiring.invited",
        person_id: pInvited.id,
        created_by_dopusk: true,
      })
      .execute();

    adminActor = {
      kind: "user",
      userId: "wiring-admin",
      personId: Number(pAdmin.id),
      login: "wiring.admin",
      role: "admin",
      locale: "en",
    };

    const boss = createApiBoss(testDb.appUrl);
    app = createTestApp({
      config,
      db,
      clock,
      boss,
      resolveActor: async (request) =>
        request.headers.get("x-test-actor") === "admin" ? adminActor : null,
    });
  }, 120_000);

  afterAll(async () => {
    await app?.stop().catch(() => {});
    await testDb?.stop();
  }, 60_000);

  it("wires resend-invite outbox and settings.changed notification through createApp with real pg-boss", async () => {
    const resendRes = await app.handle(
      new Request(`http://localhost/api/people/${invitedPersonId}/resend-invite`, {
        method: "POST",
        headers: { "x-test-actor": "admin" },
      }),
    );
    expect(resendRes.status).toBe(202);
    const { taskId } = taskAcceptedSchema.parse(await resendRes.json());

    const resendTask = await db
      .selectFrom("outbox_task")
      .selectAll()
      .where("id", "=", String(taskId))
      .executeTakeFirstOrThrow();
    expect(resendTask).toMatchObject({
      operation: "ensure_account",
      person_id: String(invitedPersonId),
      system_id: identitySystemId,
      payload: { resendEmail: true },
      status: "queued",
    });

    const resendJobs = await sql<{ count: string }>`SELECT count(*)::text AS count FROM pgboss.job
      WHERE name = 'ensure_account' AND data->>'taskId' = ${String(taskId)}`.execute(
      testDb.ownerDb,
    );
    expect(resendJobs.rows[0]?.count).toBe("1");

    const settingsRes = await app.handle(
      new Request("http://localhost/api/admin/settings", {
        method: "PUT",
        headers: { "x-test-actor": "admin", "content-type": "application/json" },
        body: JSON.stringify({ settings: { autoCancelDays: 7 }, revision: 1 }),
      }),
    );
    expect(settingsRes.status).toBe(200);
    const settingsBody = updateAdminSettingsResponseSchema.parse(await settingsRes.json());
    expect(settingsBody.revision).toBe(2);

    const notifications = await db.selectFrom("notification").selectAll().execute();
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      event: "settings.changed",
      channel: "admins",
      dedupe_key: "settings.changed:2",
      status: "pending",
    });

    const notifyTasks = await db
      .selectFrom("outbox_task")
      .selectAll()
      .where("operation", "=", "notify")
      .execute();
    expect(notifyTasks).toHaveLength(1);
    expect(notifyTasks[0]).toMatchObject({
      notification_id: notifications[0]?.id,
      status: "queued",
    });

    const notifyJobs = await sql<{ count: string }>`SELECT count(*)::text AS count FROM pgboss.job
      WHERE name = 'notify' AND data->>'taskId' = ${String(notifyTasks[0]?.id)}`.execute(
      testDb.ownerDb,
    );
    expect(notifyJobs.rows[0]?.count).toBe("1");
  }, 60_000);
});
