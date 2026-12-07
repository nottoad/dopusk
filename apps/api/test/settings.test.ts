import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import {
  adminSettingsResponseSchema,
  effectiveSettingsResponseSchema,
  errorEnvelopeSchema,
  type HierarchyPreviewResponse,
  updateAdminSettingsResponseSchema,
} from "@dopusk/contract";
import { type Actor, DEFAULT_ADMIN_SETTINGS, getSettings } from "@dopusk/core";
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
  DOPUSK_AUTH_SECRET: "api-settings-session-secret-32-bytes",
  DOPUSK_OIDC_CLIENT_SECRET: "api-settings-oidc-secret-value",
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
      clientSecret: KC_API_TEST_SECRET
    reconcileCeiling: observe
`;

function makeTestConfig(): AppConfig {
  return loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML });
}

describe("Settings HTTP API (/api/admin/settings and /api/settings/effective)", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  const clock = new ManualClock("2026-06-20T09:00:00.000Z");

  let adminActor: Actor;
  let secondAdminActor: Actor;
  let ownerActor: Extract<Actor, { kind: "user" }>;
  let regularActor: Extract<Actor, { kind: "user" }>;
  let adminPersonId: number;
  let secondAdminPersonId: number;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await prepareTestQueue(testDb);
    db = testDb.appDb;
    boss = createTestBoss(testDb);

    const config = makeTestConfig();
    await syncTargetSystems(db, config.systems);
    const sys = await db
      .selectFrom("target_system")
      .select(["id"])
      .where("code", "=", "keycloak")
      .executeTakeFirstOrThrow();

    const insertPerson = async (login: string, fullName: string, email: string) =>
      db
        .insertInto("person")
        .values({ login, full_name: fullName, email, kind: "employee", status: "active" })
        .returning(["id"])
        .executeTakeFirstOrThrow();

    const pAdmin = await insertPerson("api.admin", "API Admin", "api.admin@example.com");
    const pAdmin2 = await insertPerson("api.admin2", "API Admin Two", "api.admin2@example.com");
    const pOwner = await insertPerson("api.owner", "API Owner", "api.owner@example.com");
    const pUser = await insertPerson("api.user", "API User", "api.user@example.com");
    adminPersonId = Number(pAdmin.id);
    secondAdminPersonId = Number(pAdmin2.id);

    await db
      .insertInto("system_owner")
      .values({ system_id: sys.id, person_id: pOwner.id })
      .execute();

    adminActor = {
      kind: "user",
      userId: "api-admin",
      personId: Number(pAdmin.id),
      login: "api.admin",
      role: "admin",
      locale: "ru",
    };
    secondAdminActor = {
      kind: "user",
      userId: "api-admin-2",
      personId: secondAdminPersonId,
      login: "api.admin2",
      role: "admin",
      locale: "ru",
    };
    ownerActor = {
      kind: "user",
      userId: "api-owner",
      personId: Number(pOwner.id),
      login: "api.owner",
      role: "user",
      locale: "ru",
    };
    regularActor = {
      kind: "user",
      userId: "api-user",
      personId: Number(pUser.id),
      login: "api.user",
      role: "user",
      locale: "ru",
    };
  }, 120_000);

  afterAll(async () => {
    await boss?.stop().catch(() => {});
    await testDb?.stop();
  }, 60_000);

  function createSettingsTestApp(actorMap: Record<string, Actor>, config = makeTestConfig()) {
    return createTestApp({
      boss,
      config,
      db,
      clock,
      resolveActor: async (request) => {
        const key = request.headers.get("x-test-actor");
        return key ? (actorMap[key] ?? null) : null;
      },
    });
  }

  it("previews naming links from catalog paths and saves them under a separate revision", async () => {
    const config = makeTestConfig();
    const [keycloak] = config.systems;
    if (!keycloak) throw new Error("Missing Keycloak test system");
    const app = createSettingsTestApp(
      { admin: adminActor },
      {
        ...config,
        systems: [keycloak, { ...keycloak, code: "constructor", name: "Construction" }],
      },
    );
    const request = (path: string, method = "GET", body?: unknown) =>
      app.handle(
        new Request(`http://localhost${path}`, {
          method,
          headers: {
            "x-test-actor": "admin",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    const path = "/api/admin/hierarchy";
    const initial = await request(path);
    expect(initial.status).toBe(200);
    expect(await initial.json()).toMatchObject({
      revision: 1,
      systems: [
        { code: "keycloak", patterns: [], supportsNaming: true },
        { code: "constructor", patterns: [], supportsNaming: true },
      ],
    });

    const system = await db
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", "keycloak")
      .executeTakeFirstOrThrow();
    const [admin, edit, viewer, equal, other, unknown, unmatched] = await db
      .insertInto("entitlement")
      .values(
        [
          ["admin", "/scope/PROD-MY-APP-ADMINS"],
          ["edit", "/scope/prod-my-app-edit"],
          ["viewer", "/scope/prod-my-app-observer"],
          ["equal", "/scope/prod-my-app-admin"],
          ["other", "/other/prod-my-app-observer"],
          ["unknown", "/scope/prod-my-app-custom"],
          ["unmatched", "/scope/legacy"],
        ].map(([code, object]) => ({
          system_id: system.id,
          code: `naming-${code}`,
          name: `Naming ${code}`,
          external_ref: JSON.stringify({ object }),
          retired_at: code === "admin" ? clock.now() : null,
        })),
      )
      .returning("id")
      .execute();
    if (!admin || !edit || !viewer || !equal || !other || !unknown || !unmatched) {
      throw new Error("Missing naming test entitlements");
    }

    const grant = { origin: "import", status: "active", valid_from: clock.now() };
    await db
      .insertInto("access_grant")
      .values([
        { ...grant, person_id: String(regularActor.personId), entitlement_id: admin.id },
        { ...grant, person_id: String(regularActor.personId), entitlement_id: edit.id },
        {
          ...grant,
          person_id: String(ownerActor.personId),
          entitlement_id: equal.id,
          valid_from: "2026-06-18T09:00:00Z",
          expires_at: "2026-06-19T09:00:00Z",
        },
      ])
      .execute();
    const generalBefore = await (await request("/api/admin/settings")).json();

    const invalid = await request(`${path}/preview`, "POST", {
      levels: [["Viewer"], ["viewer"]],
      systems: { keycloak: { patterns: ["{app}{role}"] } },
    });
    expect(invalid.status).toBe(422);
    expect(await invalid.json()).toMatchObject({
      details: {
        issues: expect.arrayContaining([
          { path: "levels.1.0", message: "duplicate" },
          { path: "systems.keycloak.patterns.0", message: "parts_need_separator" },
        ]),
      },
    });

    const patch = {
      levels: [["OBSERVER"], ["EDIT"], ["ADMIN"]],
      systems: { keycloak: { patterns: ["{env}-{app}-{role}", "{app}-{role}"] } },
    };
    const preview = await request(`${path}/preview`, "POST", patch);
    expect(preview.status).toBe(200);
    const [result] = ((await preview.json()) as HierarchyPreviewResponse).systems;
    expect(result).toMatchObject({
      code: "keycloak",
      affectedPeople: 1,
      groups: expect.arrayContaining([
        {
          key: { pattern: 0, context: ["scope"], app: "my-app", env: "prod" },
          positions: [Number(admin.id), Number(equal.id), Number(edit.id), Number(viewer.id)],
        },
        {
          key: { pattern: 0, context: ["other"], app: "my-app", env: "prod" },
          positions: [Number(other.id)],
        },
      ]),
      positions: expect.arrayContaining([
        expect.objectContaining({
          id: Number(admin.id),
          match: { app: "my-app", env: "prod", role: "admins", rank: 3, pattern: 0 },
        }),
        expect.objectContaining({ id: Number(unknown.id), skip: "unknown_role" }),
        expect.objectContaining({ id: Number(unmatched.id), skip: "no_match" }),
      ]),
      diff: {
        added: [
          { entitlementId: Number(admin.id), coveredId: Number(edit.id) },
          { entitlementId: Number(admin.id), coveredId: Number(viewer.id) },
          { entitlementId: Number(equal.id), coveredId: Number(edit.id) },
          { entitlementId: Number(equal.id), coveredId: Number(viewer.id) },
          { entitlementId: Number(edit.id), coveredId: Number(viewer.id) },
        ],
        removed: [],
      },
    });
    expect(
      await db.selectFrom("setting").select("key").where("key", "=", "hierarchy").execute(),
    ).toEqual([]);

    const saves = await Promise.all([
      request(path, "PUT", { ...patch, revision: 1 }),
      request(path, "PUT", { ...patch, revision: 1 }),
    ]);
    expect(saves.map(({ status }) => status).sort()).toEqual([200, 409]);
    const saved = await request(path);
    expect(await saved.json()).toMatchObject({
      levels: [["observer"], ["edit"], ["admin"]],
      revision: 2,
      updatedBy: { id: adminPersonId },
    });
    expect(await (await request("/api/admin/settings")).json()).toEqual(generalBefore);
    const auditRows = await db
      .selectFrom("audit_event")
      .select("details")
      .where("action", "=", "settings.changed")
      .execute();
    expect(auditRows).toEqual([
      {
        details: expect.objectContaining({
          key: "hierarchy",
          revision: 2,
          before: expect.any(Object),
          after: expect.any(Object),
        }),
      },
    ]);

    const disabled = await request(`${path}/preview`, "POST", {
      systems: { keycloak: { patterns: [] } },
    });
    expect(await disabled.json()).toMatchObject({
      systems: [{ diff: { added: [], removed: result?.diff.added }, affectedPeople: 0 }],
    });
  }, 60_000);

  it("enforces auth and role guards, persists updates with audit, rejects invalid fields with path, and rejects stale revisions", async () => {
    const app = createSettingsTestApp({
      admin: adminActor,
      owner: ownerActor,
      user: regularActor,
    });

    // Unauthenticated -> 401
    for (const [method, path, body] of [
      ["GET", "/api/settings/effective", undefined],
      ["GET", "/api/admin/settings", undefined],
      ["PUT", "/api/admin/settings", { settings: { autoCancelDays: 5 }, revision: 1 }],
    ] as const) {
      const res = await app.handle(
        new Request(`http://localhost${path}`, {
          method,
          ...(body
            ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
            : {}),
        }),
      );
      expect(res.status).toBe(401);
      expect(errorEnvelopeSchema.parse(await res.json()).code).toBe("unauthenticated");
    }

    // Regular user & owner -> 403 on /api/admin/settings, 200 on /api/settings/effective
    for (const actorKey of ["user", "owner"] as const) {
      const getAdminRes = await app.handle(
        new Request("http://localhost/api/admin/settings", {
          headers: { "x-test-actor": actorKey },
        }),
      );
      expect(getAdminRes.status).toBe(403);
      expect(errorEnvelopeSchema.parse(await getAdminRes.json()).code).toBe("forbidden");

      const putAdminRes = await app.handle(
        new Request("http://localhost/api/admin/settings", {
          method: "PUT",
          headers: {
            "x-test-actor": actorKey,
            "content-type": "application/json",
          },
          body: JSON.stringify({ settings: { autoCancelDays: 5 }, revision: 1 }),
        }),
      );
      expect(putAdminRes.status).toBe(403);
      expect(errorEnvelopeSchema.parse(await putAdminRes.json()).code).toBe("forbidden");

      const effRes = await app.handle(
        new Request("http://localhost/api/settings/effective", {
          headers: { "x-test-actor": actorKey },
        }),
      );
      expect(effRes.status).toBe(200);
      const effBody = effectiveSettingsResponseSchema.parse(await effRes.json());
      expect(effBody.requestForOthers).toBe(true);
      expect(effBody.justificationRequired).toEqual({ standard: true, privileged: true });
    }

    // Admin GET /api/admin/settings returns defaults, revision 1, and secret-free config
    const initialRes = await app.handle(
      new Request("http://localhost/api/admin/settings", {
        headers: { "x-test-actor": "admin" },
      }),
    );
    expect(initialRes.status).toBe(200);
    const initialBody = adminSettingsResponseSchema.parse(await initialRes.json());
    expect(initialBody.revision).toBe(1);
    expect(initialBody.settings).toEqual(DEFAULT_ADMIN_SETTINGS);
    expect(initialBody.config.notifyChannels).toEqual([]);
    expect(initialBody.config.systems).toHaveLength(1);
    expect(initialBody.config.systems[0]?.reconcileCeiling).toBe("observe");
    expect(initialBody.config.systems[0]?.effectiveCeiling).toBe("observe");

    const rawConfigText = JSON.stringify(initialBody.config);
    expect(rawConfigText).not.toContain("api-settings-session-secret-32-bytes");
    expect(rawConfigText).not.toContain("api-settings-oidc-secret-value");
    expect(rawConfigText).not.toContain("KC_API_TEST_SECRET");
    expect(rawConfigText).not.toContain("postgres://");

    // Validation failures return 422 with field paths
    const badApprovalsRes = await app.handle(
      new Request("http://localhost/api/admin/settings", {
        method: "PUT",
        headers: {
          "x-test-actor": "admin",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          settings: { approvals: { privilegedRequired: 3 } },
          revision: 1,
        }),
      }),
    );
    expect(badApprovalsRes.status).toBe(422);
    const badApprovalsErr = errorEnvelopeSchema.parse(await badApprovalsRes.json());
    expect(badApprovalsErr.code).toBe("validation");
    const badApprovalsIssues = badApprovalsErr.details?.issues as
      | Array<{ path: string }>
      | undefined;
    expect(badApprovalsIssues?.some((i) => i.path.includes("privilegedRequired"))).toBe(true);

    const badAutoCancelRes = await app.handle(
      new Request("http://localhost/api/admin/settings", {
        method: "PUT",
        headers: {
          "x-test-actor": "admin",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          settings: { autoCancelDays: -1 },
          revision: 1,
        }),
      }),
    );
    expect(badAutoCancelRes.status).toBe(422);
    const badAutoCancelErr = errorEnvelopeSchema.parse(await badAutoCancelRes.json());
    expect(badAutoCancelErr.code).toBe("validation");
    const badAutoCancelIssues = badAutoCancelErr.details?.issues as
      | Array<{ path: string }>
      | undefined;
    expect(badAutoCancelIssues?.some((i) => i.path.includes("autoCancelDays"))).toBe(true);

    const badMaxDaysRes = await app.handle(
      new Request("http://localhost/api/admin/settings", {
        method: "PUT",
        headers: {
          "x-test-actor": "admin",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          settings: { terms: { privileged: { maxDays: 10 } } },
          revision: 1,
        }),
      }),
    );
    expect(badMaxDaysRes.status).toBe(422);
    const badMaxDaysErr = errorEnvelopeSchema.parse(await badMaxDaysRes.json());
    expect(badMaxDaysErr.code).toBe("validation");
    const badMaxDaysIssues = badMaxDaysErr.details?.issues as Array<{ path: string }> | undefined;
    expect(badMaxDaysIssues?.some((i) => i.path.includes("terms.privileged.maxDays"))).toBe(true);

    // Valid PUT /api/admin/settings persists and writes audit event
    const correlationId = "77777777-7777-4777-8777-777777777777";
    const putRes = await app.handle(
      new Request("http://localhost/api/admin/settings", {
        method: "PUT",
        headers: {
          "x-test-actor": "admin",
          "x-correlation-id": correlationId,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          settings: {
            accessVisibility: "admins",
            requestVisibility: "participants",
            justification: "privileged",
            requestForOthers: "owners_admins",
            autoCancelDays: 0,
          },
          revision: 1,
        }),
      }),
    );
    expect(putRes.status).toBe(200);
    const putBody = updateAdminSettingsResponseSchema.parse(await putRes.json());
    expect(putBody.revision).toBe(2);
    expect(putBody.settings.autoCancelDays).toBe(0);

    // Stale revision -> 409 conflict
    const staleRes = await app.handle(
      new Request("http://localhost/api/admin/settings", {
        method: "PUT",
        headers: {
          "x-test-actor": "admin",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          settings: { autoCancelDays: 10 },
          revision: 1,
        }),
      }),
    );
    expect(staleRes.status).toBe(409);
    const staleErr = errorEnvelopeSchema.parse(await staleRes.json());
    expect(staleErr.code).toBe("conflict");
    expect(staleErr.details).toMatchObject({ reason: "stale_revision" });

    // Next request sees persisted settings via both GET /api/admin/settings and getSettings(trx)
    const nextAdminRes = await app.handle(
      new Request("http://localhost/api/admin/settings", {
        headers: { "x-test-actor": "admin" },
      }),
    );
    expect(nextAdminRes.status).toBe(200);
    const nextAdminBody = adminSettingsResponseSchema.parse(await nextAdminRes.json());
    expect(nextAdminBody.revision).toBe(2);
    expect(nextAdminBody.settings).toEqual(putBody.settings);

    const fromCore = await db.transaction().execute((trx) => getSettings(trx));
    expect(fromCore).toEqual(putBody.settings);

    // Effective settings for regular user vs system owner
    const regularEffRes = await app.handle(
      new Request("http://localhost/api/settings/effective", {
        headers: { "x-test-actor": "user" },
      }),
    );
    expect(regularEffRes.status).toBe(200);
    const regularEff = effectiveSettingsResponseSchema.parse(await regularEffRes.json());
    expect(regularEff.requestForOthers).toBe(false);
    expect(regularEff.accessVisibility).toBe("admins");
    expect(regularEff.requestVisibility).toBe("participants");
    expect(regularEff.justificationRequired).toEqual({ standard: false, privileged: true });

    const ownerEffRes = await app.handle(
      new Request("http://localhost/api/settings/effective", {
        headers: { "x-test-actor": "owner" },
      }),
    );
    expect(ownerEffRes.status).toBe(200);
    const ownerEff = effectiveSettingsResponseSchema.parse(await ownerEffRes.json());
    expect(ownerEff.requestForOthers).toBe(true);

    // Audit event recorded with correlation ID and before/after values
    const auditRow = await db
      .selectFrom("audit_event")
      .select(["action", "object_type", "details"])
      .where("correlation_id", "=", correlationId)
      .executeTakeFirstOrThrow();
    expect(auditRow.action).toBe("settings.changed");
    expect(auditRow.object_type).toBe("setting");
    expect(auditRow.details).toMatchObject({
      revision: 2,
      before: { autoCancelDays: 14, accessVisibility: "all" },
      after: { autoCancelDays: 0, accessVisibility: "admins" },
    });
  }, 60_000);

  it("saves maxDays: null as no limit and reads it back", async () => {
    const app = createSettingsTestApp({ admin: adminActor });

    const beforeRes = await app.handle(
      new Request("http://localhost/api/admin/settings", {
        headers: { "x-test-actor": "admin" },
      }),
    );
    const before = adminSettingsResponseSchema.parse(await beforeRes.json());
    expect(before.settings.terms.privileged.maxDays).toBe(90);

    const putRes = await app.handle(
      new Request("http://localhost/api/admin/settings", {
        method: "PUT",
        headers: { "x-test-actor": "admin", "content-type": "application/json" },
        body: JSON.stringify({
          settings: { terms: { privileged: { maxDays: null } } },
          revision: before.revision,
        }),
      }),
    );
    expect(putRes.status).toBe(200);
    const putBody = updateAdminSettingsResponseSchema.parse(await putRes.json());
    expect(putBody.revision).toBe(before.revision + 1);
    expect(putBody.settings.terms.privileged).toEqual({
      perpetualDefault: false,
      defaultDays: 30,
      reminderDays: [14, 7, 1],
    });

    const afterRes = await app.handle(
      new Request("http://localhost/api/admin/settings", {
        headers: { "x-test-actor": "admin" },
      }),
    );
    const after = adminSettingsResponseSchema.parse(await afterRes.json());
    expect(after.settings.terms.privileged.maxDays).toBeUndefined();

    const effectiveRes = await app.handle(
      new Request("http://localhost/api/settings/effective", {
        headers: { "x-test-actor": "admin" },
      }),
    );
    const effective = effectiveSettingsResponseSchema.parse(await effectiveRes.json());
    expect(effective.terms.privileged).toEqual({ perpetualDefault: false, defaultDays: 30 });
  }, 60_000);

  it("reports who and when changed the settings last, on PUT and on GET", async () => {
    const app = createSettingsTestApp({ admin: adminActor, admin2: secondAdminActor });

    const currentRevision = async () => {
      const res = await app.handle(
        new Request("http://localhost/api/admin/settings", {
          headers: { "x-test-actor": "admin" },
        }),
      );
      return adminSettingsResponseSchema.parse(await res.json()).revision;
    };
    const put = async (actorKey: string, autoCancelDays: number) => {
      const res = await app.handle(
        new Request("http://localhost/api/admin/settings", {
          method: "PUT",
          headers: { "x-test-actor": actorKey, "content-type": "application/json" },
          body: JSON.stringify({
            settings: { autoCancelDays },
            revision: await currentRevision(),
          }),
        }),
      );
      expect(res.status).toBe(200);
      return updateAdminSettingsResponseSchema.parse(await res.json());
    };

    const firstAt = clock.advanceBy(60_000).toISOString();
    const first = await put("admin", 7);
    expect(first.updatedAt).toBe(firstAt);
    expect(first.updatedBy).toEqual({
      id: adminPersonId,
      login: "api.admin",
      fullName: "API Admin",
    });

    // A later change by another admin is the one reported, also to the first admin
    const secondAt = clock.advanceBy(60_000).toISOString();
    const second = await put("admin2", 9);
    expect(second.updatedAt).toBe(secondAt);
    expect(second.updatedBy).toEqual({
      id: secondAdminPersonId,
      login: "api.admin2",
      fullName: "API Admin Two",
    });

    const getRes = await app.handle(
      new Request("http://localhost/api/admin/settings", {
        headers: { "x-test-actor": "admin" },
      }),
    );
    const getBody = adminSettingsResponseSchema.parse(await getRes.json());
    expect(getBody.updatedAt).toBe(secondAt);
    expect(getBody.updatedBy).toEqual(second.updatedBy);
  }, 60_000);
});
