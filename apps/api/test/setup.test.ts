import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import {
  adminSettingsResponseSchema,
  completeSetupResponseSchema,
  errorEnvelopeSchema,
  setupStateResponseSchema,
  updateAdminSettingsResponseSchema,
} from "@dopusk/contract";
import type { Actor } from "@dopusk/core";
import { type DopuskDatabase, syncTargetSystems } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { createTestApp } from "./app";
import { createTestBoss, prepareTestQueue } from "./boss";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "api-setup-session-secret-32-bytes",
  DOPUSK_OIDC_CLIENT_SECRET: "api-setup-oidc-secret-value",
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
      clientSecretEnv: KC_SETUP_API_TEST_SECRET
    reconcileCeiling: observe
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://git.example.com
    secrets:
      tokenEnv: GL_SETUP_API_TEST_SECRET
    reconcileCeiling: observe
`;

function makeTestConfig(): AppConfig {
  return loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML });
}

describe("Initial setup HTTP API (/api/admin/setup)", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  const clock = new ManualClock("2026-06-20T09:00:00.000Z");

  let app: ReturnType<typeof createTestApp>;
  const actors: Record<string, Actor> = {};
  const personIds: Record<string, string> = {};
  const systemIds: Record<string, string> = {};
  let taskSeq = 0;

  async function seedPerson(login: string): Promise<string> {
    const row = await db
      .insertInto("person")
      .values({
        login,
        full_name: `Person ${login}`,
        email: `${login}@example.com`,
        kind: "employee",
        status: "active",
      })
      .returning(["id"])
      .executeTakeFirstOrThrow();
    return row.id;
  }

  async function seedAuthUser(
    personId: string,
    login: string,
    options: { role: "admin" | "user"; banned?: boolean },
  ): Promise<void> {
    await db
      .insertInto("auth_user")
      .values({
        id: `u-${login}`,
        name: `Person ${login}`,
        email: `${login}@example.com`,
        email_verified: true,
        role: options.role,
        banned: options.banned ?? false,
        person_id: personId,
        locale: "en",
      })
      .execute();
  }

  async function seedActor(login: string, role: "admin" | "user"): Promise<string> {
    const personId = await seedPerson(login);
    personIds[login] = personId;
    actors[login] = {
      kind: "user",
      userId: `u-${login}`,
      personId: Number(personId),
      login,
      role,
      locale: "en",
    };
    return personId;
  }

  async function recordCheck(system: string, ok: boolean): Promise<void> {
    taskSeq += 1;
    await db
      .insertInto("outbox_task")
      .values({
        operation: "check_connection",
        system_id: systemIds[system] ?? "",
        idempotency_key: `setup-check:${taskSeq}`,
        status: ok ? "done" : "failed",
        attempts: 1,
        result: ok
          ? JSON.stringify({ ok: true, checkedAt: clock.now().toISOString(), warnings: [] })
          : JSON.stringify({ kind: "retryable", code: "system_unavailable" }),
        last_error: ok ? null : "Connection refused",
        finished_at: clock.now(),
      })
      .execute();
  }

  async function recordSnapshot(system: string): Promise<void> {
    await db
      .insertInto("external_object")
      .values({
        system_id: systemIds[system] ?? "",
        kind: "group",
        external_id: "/ops",
        attrs: "{}",
        seen_at: clock.now(),
      })
      .execute();
  }

  async function addEntitlement(
    system: string,
    code: string,
    options: { requestable?: boolean; retired?: boolean } = {},
  ): Promise<string> {
    const row = await db
      .insertInto("entitlement")
      .values({
        system_id: systemIds[system] ?? "",
        code,
        name: code,
        external_ref: JSON.stringify({ object: `/${code}` }),
        is_requestable: options.requestable ?? true,
        retired_at: options.retired ? clock.now() : null,
      })
      .returning(["id"])
      .executeTakeFirstOrThrow();
    return row.id;
  }

  function request(
    path: string,
    actor: string,
    method: "GET" | "POST" | "PUT" = "GET",
    body?: unknown,
  ) {
    return app.handle(
      new Request(`http://localhost${path}`, {
        method,
        headers: {
          "x-test-actor": actor,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
  }

  async function getState(actor = "admin.one") {
    const res = await request("/api/admin/setup", actor);
    expect(res.status).toBe(200);
    return setupStateResponseSchema.parse(await res.json());
  }

  async function getSettings(actor = "admin.one") {
    const res = await request("/api/admin/settings", actor);
    expect(res.status).toBe(200);
    return adminSettingsResponseSchema.parse(await res.json());
  }

  async function setupAuditEvents() {
    return db
      .selectFrom("audit_event")
      .select(["actor_id", "actor_login", "details"])
      .where("action", "=", "setup.completed")
      .execute();
  }

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await prepareTestQueue(testDb);
    db = testDb.appDb;
    boss = createTestBoss(testDb);

    const config = makeTestConfig();
    await syncTargetSystems(db, config.systems);
    const systems = await db.selectFrom("target_system").select(["id", "code"]).execute();
    for (const system of systems) {
      systemIds[system.code] = system.id;
    }

    const adminOne = await seedActor("admin.one", "admin");
    await seedAuthUser(adminOne, "admin.one", { role: "admin" });
    await seedActor("admin.two", "admin");
    await seedActor("regular", "user");

    app = createTestApp({
      boss,
      config,
      db,
      clock,
      resolveActor: async (request) => {
        const key = request.headers.get("x-test-actor");
        return key ? (actors[key] ?? null) : null;
      },
    });
  }, 120_000);

  afterAll(async () => {
    await boss?.stop().catch(() => {});
    await testDb?.stop();
  }, 60_000);

  it("computes open steps from the current data until each step is satisfied", async () => {
    expect(await getState()).toEqual({
      openSteps: 3,
      systems: { total: 2, ready: 0 },
      catalog: { entitlements: 0, notRequestable: 0, withoutOwners: 0, bySystem: [] },
      admins: 1,
    });

    // Systems: a snapshot without a connection check, a check without a snapshot and a newer failed
    // check each leave the system not ready.
    await recordSnapshot("keycloak");
    expect((await getState()).systems).toEqual({ total: 2, ready: 0 });
    await recordCheck("keycloak", true);
    expect(await getState()).toMatchObject({ openSteps: 3, systems: { total: 2, ready: 1 } });
    await recordCheck("gitlab", true);
    expect(await getState()).toMatchObject({ openSteps: 3, systems: { total: 2, ready: 1 } });
    await recordSnapshot("gitlab");
    expect(await getState()).toMatchObject({ openSteps: 2, systems: { total: 2, ready: 2 } });
    await recordCheck("keycloak", false);
    expect(await getState()).toMatchObject({ openSteps: 3, systems: { total: 2, ready: 1 } });
    await recordCheck("keycloak", true);
    expect(await getState()).toMatchObject({ openSteps: 2, systems: { total: 2, ready: 2 } });

    // Import: a retired entitlement is not in the catalog and is not counted anywhere.
    await addEntitlement("keycloak", "retired", { requestable: false, retired: true });
    expect((await getState()).catalog).toEqual({
      entitlements: 0,
      notRequestable: 0,
      withoutOwners: 0,
      bySystem: [],
    });
    expect((await getState()).openSteps).toBe(2);

    // People: admins and owners decide the last step; a banned admin and a retired entitlement
    // without an owner do not count.
    await addEntitlement("keycloak", "ops", { requestable: false });
    const direct = await addEntitlement("gitlab", "platform");
    expect(await getState()).toMatchObject({
      openSteps: 1,
      catalog: {
        entitlements: 2,
        notRequestable: 1,
        withoutOwners: 2,
        bySystem: [
          { system: "gitlab", entitlements: 1 },
          { system: "keycloak", entitlements: 1 },
        ],
      },
      admins: 1,
    });

    const banned = await seedPerson("admin.banned");
    await seedAuthUser(banned, "admin.banned", { role: "admin", banned: true });
    expect((await getState()).admins).toBe(1);

    const secondAdmin = String(personIds["admin.two"]);
    await seedAuthUser(secondAdmin, "admin.two", { role: "admin" });
    expect(await getState()).toMatchObject({ openSteps: 1, admins: 2 });

    await db
      .insertInto("entitlement_owner")
      .values({ entitlement_id: direct, person_id: secondAdmin })
      .execute();
    expect((await getState()).catalog.withoutOwners).toBe(1);

    await db
      .insertInto("system_owner")
      .values({ system_id: systemIds.keycloak ?? "", person_id: secondAdmin })
      .execute();
    const done = await getState();
    expect(done.catalog.withoutOwners).toBe(0);
    expect(done.openSteps).toBe(0);
    expect(done.completedAt).toBeUndefined();
  }, 60_000);

  it("stores the completion once with one audit event and leaves the settings revision alone", async () => {
    // An open step does not block completion; the audit event records how many were open.
    await addEntitlement("gitlab", "unowned");
    expect((await getState()).openSteps).toBe(1);

    const settingsBefore = await getSettings();
    expect(settingsBefore.revision).toBe(1);
    expect(settingsBefore.updatedAt).toBeUndefined();
    expect(settingsBefore.updatedBy).toBeUndefined();

    const completedAt = clock.now().toISOString();
    const responses = await Promise.all(
      ["admin.one", "admin.two", "admin.one"].map((actor) =>
        request("/api/admin/setup/complete", actor, "POST"),
      ),
    );
    const bodies = [];
    for (const res of responses) {
      expect(res.status).toBe(200);
      bodies.push(completeSetupResponseSchema.parse(await res.json()));
    }
    const [first] = bodies;
    if (!first) throw new Error("no completion response");
    expect(first.completedAt).toBe(completedAt);
    for (const body of bodies) {
      expect(body).toEqual(first);
    }

    const events = await setupAuditEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.actor_login).toBe(first.completedBy.login);
    expect(events[0]?.details).toEqual({ openSteps: 1 });
    const stored = await db
      .selectFrom("setting")
      .select(["value", "updated_by", "updated_at"])
      .where("key", "=", "setup")
      .executeTakeFirstOrThrow();
    expect(stored.value).toEqual({ completedAt });
    expect(String(stored.updated_by)).toBe(String(events[0]?.actor_id));

    // A later call by the other admin returns the stored state and writes nothing.
    clock.advanceBy(3_600_000);
    const other = first.completedBy.login === "admin.one" ? "admin.two" : "admin.one";
    const repeat = await request("/api/admin/setup/complete", other, "POST");
    expect(repeat.status).toBe(200);
    expect(completeSetupResponseSchema.parse(await repeat.json())).toEqual(first);
    expect(await setupAuditEvents()).toHaveLength(1);
    const afterRepeat = await db
      .selectFrom("setting")
      .select(["value", "updated_by", "updated_at"])
      .where("key", "=", "setup")
      .executeTakeFirstOrThrow();
    expect(afterRepeat).toEqual(stored);

    const state = await getState(other);
    expect(state.completedAt).toBe(completedAt);
    expect(state.completedBy).toEqual(first.completedBy);
    expect(state.openSteps).toBe(1);

    // Once completed, the stored state stays admin-only.
    for (const [path, method] of [
      ["/api/admin/setup", "GET"],
      ["/api/admin/setup/complete", "POST"],
    ] as const) {
      const denied = await request(path, "regular", method);
      expect(denied.status).toBe(403);
      expect(errorEnvelopeSchema.parse(await denied.json()).code).toBe("forbidden");
    }

    // The marker row is not an admin setting: neither revision nor last-change author moved ...
    const settingsAfter = await getSettings();
    expect(settingsAfter.revision).toBe(1);
    expect(settingsAfter.updatedAt).toBeUndefined();
    expect(settingsAfter.updatedBy).toBeUndefined();

    // ... and saving real settings still works with the marker present.
    const update = await request("/api/admin/settings", "admin.one", "PUT", {
      settings: { autoCancelDays: 21 },
      revision: 1,
    });
    expect(update.status).toBe(200);
    const updated = updateAdminSettingsResponseSchema.parse(await update.json());
    expect(updated.revision).toBe(2);
    expect(updated.updatedBy?.login).toBe("admin.one");
    expect((await getSettings()).updatedBy?.login).toBe("admin.one");
  }, 60_000);
});
