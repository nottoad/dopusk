import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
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
import type { PgBoss } from "pg-boss";
import type { ApiApp } from "../src/index";
import { createTestApp } from "./app";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "api-outbox-wiring-session-secret-32b",
  DOPUSK_OIDC_CLIENT_SECRET: "api-outbox-wiring-oidc-secret-value",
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
outbox:
  retryLimit: 3
  retryDelay: 5s
  retryDelayMax: 20s
systems:
  - code: keycloak
    name: Keycloak
    type: keycloak
    connection:
      baseUrl: https://idp.example.com
      realm: main
    secrets:
      clientSecretEnv: KC_UNUSED_IN_API_PROFILE
    reconcileCeiling: observe
`;

function makeApiConfig(): AppConfig {
  return loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML });
}

describe("API outbox retry config wiring", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  let app: ApiApp;
  const clock = new ManualClock("2026-08-20T10:00:00.000Z");
  let adminActor: Extract<Actor, { kind: "user" }>;
  let admin2Actor: Extract<Actor, { kind: "user" }>;
  let keycloakSystemId: string;
  let entitlementId: number;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);

    const config = makeApiConfig();
    await syncTargetSystems(db, config.systems);
    keycloakSystemId = (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "keycloak")
        .executeTakeFirstOrThrow()
    ).id;

    const adminPerson = await db
      .insertInto("person")
      .values({
        login: "wiring-admin",
        full_name: "Wiring Admin",
        email: "wiring-admin@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    adminActor = {
      kind: "user",
      userId: "u-wiring-admin",
      personId: Number(adminPerson.id),
      login: "wiring-admin",
      role: "admin",
      locale: "en",
    };

    const admin2Person = await db
      .insertInto("person")
      .values({
        login: "wiring-admin-2",
        full_name: "Wiring Admin 2",
        email: "wiring-admin-2@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    admin2Actor = {
      kind: "user",
      userId: "u-wiring-admin-2",
      personId: Number(admin2Person.id),
      login: "wiring-admin-2",
      role: "admin",
      locale: "en",
    };

    const ent = await db
      .insertInto("entitlement")
      .values({
        system_id: keycloakSystemId,
        code: "wiring-ent",
        name: "Wiring Entitlement",
        description: "Entitlement for outbox config wiring test",
        external_ref: { object: "/wiring", realmRoles: ["app-viewer"] },
        approval_class: "standard",
        term_policy: "class",
        is_requestable: true,
        reconcile_mode: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    entitlementId = Number(ent.id);

    await db
      .insertInto("entitlement_owner")
      .values({ entitlement_id: String(entitlementId), person_id: admin2Person.id })
      .execute();

    boss = createApiBoss(testDb.appUrl);
    boss.on("error", () => {});
    await boss.start();

    app = createTestApp({
      config,
      db,
      clock,
      boss,
      resolveActor: async (request) => {
        const key = request.headers.get("x-test-actor");
        if (key === "admin") return adminActor;
        if (key === "admin2") return admin2Actor;
        return null;
      },
    });
  }, 120_000);

  afterAll(async () => {
    await boss?.stop().catch(() => {});
    await testDb?.stop();
  }, 60_000);

  async function getJobRetrySettings(taskId: number) {
    const res = await sql<{
      retry_limit: number;
      retry_delay: number;
      retry_delay_max: number | null;
    }>`
      SELECT retry_limit, retry_delay, retry_delay_max
      FROM pgboss.job
      WHERE data->>'taskId' = ${String(taskId)}
      ORDER BY created_on DESC
      LIMIT 1
    `.execute(testDb.ownerDb);
    return res.rows[0];
  }

  it("applies config.outbox to apply_entitlement, onboarding ensure_account, and admin system tasks", async () => {
    const applyRes = await app.handle(
      new Request(`http://localhost/api/admin/entitlements/${entitlementId}/apply`, {
        method: "POST",
        headers: { "x-test-actor": "admin" },
      }),
    );
    expect(applyRes.status).toBe(202);
    const applyBody = (await applyRes.json()) as { taskId: number };
    expect(await getJobRetrySettings(applyBody.taskId)).toEqual({
      retry_limit: 3,
      retry_delay: 5,
      retry_delay_max: 20,
    });

    const onboardingRes = await app.handle(
      new Request("http://localhost/api/onboarding", {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-actor": "admin" },
        body: JSON.stringify({
          login: "new.wiring.user",
          fullName: "New Wiring User",
          email: "new.wiring.user@example.com",
          kind: "employee",
          items: [{ entitlementId, perpetual: true }],
          justification: "Testing outbox config wiring",
        }),
      }),
    );
    expect(onboardingRes.status).toBe(201);
    const onboardingBody = (await onboardingRes.json()) as {
      id: number;
      beneficiary: { id: number };
      items: Array<{ id: number }>;
    };
    const itemId = onboardingBody.items[0]?.id;
    expect(itemId).toBeGreaterThan(0);

    const approveRes = await app.handle(
      new Request(`http://localhost/api/request-items/${itemId}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-actor": "admin2" },
        body: JSON.stringify({ decision: "approved" }),
      }),
    );
    expect(approveRes.status).toBe(200);

    const ensureRow = await db
      .selectFrom("outbox_task")
      .select(["id"])
      .where("operation", "=", "ensure_account")
      .where("person_id", "=", String(onboardingBody.beneficiary.id))
      .executeTakeFirstOrThrow();
    expect(await getJobRetrySettings(Number(ensureRow.id))).toEqual({
      retry_limit: 3,
      retry_delay: 5,
      retry_delay_max: 20,
    });

    // Mark ensure_account failed so onboarding.retryAccount enqueues a fresh job.
    await db
      .updateTable("outbox_task")
      .set({ status: "failed", last_error: "simulated failure" })
      .where("id", "=", ensureRow.id)
      .execute();

    const retryRes = await app.handle(
      new Request(`http://localhost/api/onboarding/${onboardingBody.id}/retry-account`, {
        method: "POST",
        headers: { "x-test-actor": "admin" },
      }),
    );
    expect(retryRes.status).toBe(202);
    const retryBody = (await retryRes.json()) as { taskId: number };
    expect(await getJobRetrySettings(retryBody.taskId)).toEqual({
      retry_limit: 3,
      retry_delay: 5,
      retry_delay_max: 20,
    });

    const checkRes = await app.handle(
      new Request("http://localhost/api/admin/systems/keycloak/check", {
        method: "POST",
        headers: { "x-test-actor": "admin" },
      }),
    );
    expect(checkRes.status).toBe(202);
    const checkBody = (await checkRes.json()) as { taskId: number };
    expect(await getJobRetrySettings(checkBody.taskId)).toEqual({
      retry_limit: 3,
      retry_delay: 5,
      retry_delay_max: 20,
    });

    const refreshRes = await app.handle(
      new Request("http://localhost/api/admin/systems/keycloak/refresh", {
        method: "POST",
        headers: { "x-test-actor": "admin" },
      }),
    );
    expect(refreshRes.status).toBe(202);
    const refreshBody = (await refreshRes.json()) as { taskId: number };
    expect(await getJobRetrySettings(refreshBody.taskId)).toEqual({
      retry_limit: 3,
      retry_delay: 5,
      retry_delay_max: 20,
    });
  });
});
