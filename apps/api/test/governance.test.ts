import { afterAll, beforeAll, expect, it } from "bun:test";
import { loadConfig } from "@dopusk/config";
import { type Actor, applySystemSnapshot } from "@dopusk/core";
import { type DopuskDatabase, syncTargetSystems } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import type { ApiApp } from "../src/index";
import { createTestApp } from "./app";
import { createTestBoss, prepareTestQueue } from "./boss";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();
const clock = new ManualClock("2026-10-15T10:00:00.000Z");
let testDb: TestDatabase;
let db: DopuskDatabase;
let boss: PgBoss;
let app: ApiApp;
let entitlementId: string;
const actors: Record<string, Actor> = {};

beforeAll(async () => {
  testDb = await createTestDatabase();
  await prepareTestQueue(testDb);
  db = testDb.appDb;
  boss = createTestBoss(testDb);
  const config = loadConfig(
    {
      DOPUSK_ENV: "test",
      DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
      DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
      DOPUSK_DATABASE_URL: testDb.appUrl,
      DOPUSK_AUTH_SECRET: "governance-api-session-secret-32bytes",
      DOPUSK_OIDC_CLIENT_SECRET: "governance-api-oidc-secret-value",
    },
    {
      profile: "api",
      yaml: `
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
      clientSecret: KC_GOVERNANCE_TEST_SECRET
    reconcileCeiling: observe
`,
    },
  );
  await syncTargetSystems(db, config.systems);
  const system = await db
    .selectFrom("target_system")
    .select("id")
    .where("code", "=", "keycloak")
    .executeTakeFirstOrThrow();
  entitlementId = (
    await db
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: "governance",
        name: "Governance",
        reconcile_mode: "off",
        external_ref: { object: "/governance" },
      })
      .returning("id")
      .executeTakeFirstOrThrow()
  ).id;
  for (const [login, role] of [
    ["first", "admin"],
    ["second", "admin"],
    ["ordinary", "user"],
  ] as const) {
    const person = await db
      .insertInto("person")
      .values({ login, full_name: login, status: "active" })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("auth_user")
      .values({
        id: login,
        name: login,
        email: `${login}@example.com`,
        email_verified: true,
        role,
        banned: false,
        person_id: person.id,
        locale: "en",
      })
      .execute();
    actors[login] = { kind: "user", userId: login, personId: Number(person.id), login, role };
  }
  app = createTestApp({
    boss,
    config,
    db,
    clock,
    resolveActor: async (request) => actors[request.headers.get("x-test-actor") ?? ""] ?? null,
  });
}, 120_000);
afterAll(async () => {
  await app?.stop().catch(() => {});
  await boss?.stop().catch(() => {});
  await testDb?.stop();
}, 60_000);

async function call(actor: string, method: string, path: string, body?: unknown) {
  return app.handle(
    new Request(`http://localhost${path}`, {
      method,
      headers: {
        "x-test-actor": actor,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
}

it("requires a different active admin through the HTTP routes", async () => {
  const enabled = await call("first", "PUT", "/api/admin/settings", {
    revision: 1,
    settings: { reconcileModeRequiresApproval: true },
  });
  expect(enabled.status).toBe(200);
  const changed = await call("first", "PATCH", `/api/admin/entitlements/${entitlementId}`, {
    revision: 1,
    reconcileMode: "observe",
  });
  expect(changed.status).toBe(200);
  const pending = (await changed.json()) as { status: string; requestId: number };
  expect(pending.status).toBe("pending");
  expect(
    (
      await db
        .selectFrom("entitlement")
        .select("reconcile_mode")
        .where("id", "=", entitlementId)
        .executeTakeFirstOrThrow()
    ).reconcile_mode,
  ).toBe("off");
  expect((await call("ordinary", "GET", "/api/admin/governance")).status).toBe(403);
  const self = await call(
    "first",
    "POST",
    `/api/admin/governance/${pending.requestId}/approve`,
    {},
  );
  expect(self.status).toBe(403);
  expect(await self.json()).toMatchObject({
    code: "forbidden",
    details: { reason: "own_account" },
  });
  const approved = await call(
    "second",
    "POST",
    `/api/admin/governance/${pending.requestId}/approve`,
    {},
  );
  expect(approved.status).toBe(200);
  expect(await approved.json()).toMatchObject({ status: "approved" });
  expect(
    (
      await db
        .selectFrom("entitlement")
        .select("reconcile_mode")
        .where("id", "=", entitlementId)
        .executeTakeFirstOrThrow()
    ).reconcile_mode,
  ).toBe("observe");
});

it("blocks deletion only while a governance request is pending", async () => {
  const system = await db
    .selectFrom("target_system")
    .select("id")
    .where("code", "=", "keycloak")
    .executeTakeFirstOrThrow();
  for (const decision of ["cancel", "reject", "approve"] as const) {
    const item = await db
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: `delete-${decision}`,
        name: decision,
        reconcile_mode: "off",
        external_ref: { object: `/delete-${decision}` },
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const response = await call("first", "PATCH", `/api/admin/entitlements/${item.id}`, {
      revision: 1,
      reconcileMode: "observe",
    });
    const pending = (await response.json()) as { requestId: number };
    expect(response.status).toBe(200);
    const blocked = await call("first", "DELETE", `/api/admin/entitlements/${item.id}`);
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ details: { reason: "governance_pending" } });
    expect(
      (
        await call(
          decision === "cancel" ? "first" : "second",
          "POST",
          `/api/admin/governance/${pending.requestId}/${decision}`,
          {},
        )
      ).status,
    ).toBe(200);
    expect((await call("first", "DELETE", `/api/admin/entitlements/${item.id}`)).status).toBe(200);
  }
});

it("saves non-mode fields by the initiator and defers only the mode", async () => {
  const system = await db
    .selectFrom("target_system")
    .select("id")
    .where("code", "=", "keycloak")
    .executeTakeFirstOrThrow();
  const item = await db
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "mixed-change",
      name: "Before",
      reconcile_mode: "off",
      external_ref: { object: "/mixed-change" },
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const response = await call("first", "PATCH", `/api/admin/entitlements/${item.id}`, {
    revision: 1,
    reconcileMode: "observe",
    name: "After",
  });
  expect(response.status).toBe(200);
  const pending = (await response.json()) as { requestId: number; saved: boolean };
  expect(pending.saved).toBe(true);
  expect(
    await db
      .selectFrom("entitlement")
      .select(["name", "reconcile_mode"])
      .where("id", "=", item.id)
      .executeTakeFirstOrThrow(),
  ).toEqual({ name: "After", reconcile_mode: "off" });
  const saved = await db
    .selectFrom("audit_event")
    .select("actor_id")
    .where("action", "=", "catalog.changed")
    .where("object_id", "=", item.id)
    .orderBy("id", "desc")
    .executeTakeFirstOrThrow();
  expect(saved.actor_id).toBe(String(actors.first?.kind === "user" ? actors.first.personId : 1));
  expect(
    (await call("second", "POST", `/api/admin/governance/${pending.requestId}/approve`, {})).status,
  ).toBe(200);
  expect(
    await db
      .selectFrom("entitlement")
      .select(["name", "reconcile_mode"])
      .where("id", "=", item.id)
      .executeTakeFirstOrThrow(),
  ).toEqual({ name: "After", reconcile_mode: "observe" });
});

it("keeps mode approval on when its stored setting is invalid", async () => {
  const system = await db
    .selectFrom("target_system")
    .select("id")
    .where("code", "=", "keycloak")
    .executeTakeFirstOrThrow();
  const item = await db
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "invalid-setting",
      name: "Invalid setting",
      reconcile_mode: "off",
      external_ref: { object: "/invalid-setting" },
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("setting")
    .values({
      key: "reconcileModeRequiresApproval",
      value: JSON.stringify("invalid"),
      revision: 1,
      updated_by: String(actors.first?.kind === "user" ? actors.first.personId : 1),
      updated_at: clock.now(),
    })
    .onConflict((oc) => oc.column("key").doUpdateSet({ value: JSON.stringify("invalid") }))
    .execute();
  const response = await call("first", "PATCH", `/api/admin/entitlements/${item.id}`, {
    revision: 1,
    reconcileMode: "observe",
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ status: "pending" });
  expect(
    (
      await db
        .selectFrom("entitlement")
        .select("reconcile_mode")
        .where("id", "=", item.id)
        .executeTakeFirstOrThrow()
    ).reconcile_mode,
  ).toBe("off");
  await db
    .updateTable("setting")
    .set({ value: JSON.stringify(true) })
    .where("key", "=", "reconcileModeRequiresApproval")
    .execute();
});

it("returns a pending JSON response even for CSV and applies an approved member import", async () => {
  const initialSettings = (await (await call("first", "GET", "/api/admin/settings")).json()) as {
    revision: number;
  };
  expect(
    (
      await call("first", "PUT", "/api/admin/settings", {
        revision: initialSettings.revision,
        settings: { reconcileModeRequiresApproval: true, memberImportApproval: "off" },
      })
    ).status,
  ).toBe(200);
  const system = await db
    .selectFrom("target_system")
    .select("id")
    .where("code", "=", "keycloak")
    .executeTakeFirstOrThrow();
  const item = await db
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "governance-members",
      name: "Members",
      reconcile_mode: "off",
      external_ref: { object: "/governance-members" },
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const disabled = await db
    .insertInto("person")
    .values({
      login: "disabled-member",
      full_name: "Disabled member",
      status: "disabled",
      disabled_at: clock.now(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await applySystemSnapshot(db, {
    systemId: system.id,
    systemCode: "keycloak",
    identitySystemCode: "keycloak",
    clock,
    objects: [
      { kind: "group", externalId: "/governance-members", name: "Members", attrs: {} },
      {
        kind: "account",
        externalId: "member-one",
        name: "member-one",
        attrs: { login: "member-one", email: "member.one@example.com", emailVerified: true },
      },
      {
        kind: "account",
        externalId: "disabled-member",
        name: "disabled-member",
        attrs: {
          login: "disabled-member",
          email: "disabled.member@example.com",
          emailVerified: true,
        },
      },
    ],
    membersByGroup: new Map([
      [
        "/governance-members",
        [
          { account: { externalId: "member-one" }, attrs: {} },
          { account: { externalId: "disabled-member" }, attrs: {} },
        ],
      ],
    ]),
  });
  await db
    .updateTable("external_account")
    .set({ person_id: disabled.id })
    .where("system_id", "=", system.id)
    .where("external_id", "=", "disabled-member")
    .execute();
  const modePendingResponse = await call(
    "first",
    "POST",
    "/api/admin/catalog/import/members/apply",
    { entitlementIds: [Number(item.id)] },
  );
  const modePending = (await modePendingResponse.json()) as { status: string; requestId: number };
  expect(modePending.status).toBe("pending");
  const waiting = (await (await call("second", "GET", "/api/admin/governance")).json()) as {
    requests: { id: number; summary: { memberCount: number } }[];
  };
  expect(
    waiting.requests.find((row) => row.id === modePending.requestId)?.summary.memberCount,
  ).toBe(1);
  expect(
    (
      await db
        .selectFrom("entitlement")
        .select("reconcile_mode")
        .where("id", "=", item.id)
        .executeTakeFirstOrThrow()
    ).reconcile_mode,
  ).toBe("off");
  expect(
    (await call("first", "POST", `/api/admin/governance/${modePending.requestId}/cancel`, {}))
      .status,
  ).toBe(200);
  const settings = (await (await call("first", "GET", "/api/admin/settings")).json()) as {
    revision: number;
  };
  expect(
    (
      await call("first", "PUT", "/api/admin/settings", {
        revision: settings.revision,
        settings: { memberImportApproval: "all" },
      })
    ).status,
  ).toBe(200);
  const response = await call(
    "first",
    "POST",
    "/api/admin/catalog/import/members/apply?format=csv",
    { entitlementIds: [Number(item.id)] },
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("application/json");
  const pending = (await response.json()) as { status: string; requestId: number };
  expect(pending.status).toBe("pending");
  expect(
    await db
      .selectFrom("access_grant")
      .select("id")
      .where("entitlement_id", "=", item.id)
      .execute(),
  ).toEqual([]);
  expect(
    (await call("first", "POST", `/api/admin/governance/${pending.requestId}/approve`, {})).status,
  ).toBe(403);
  expect(
    (await call("second", "POST", `/api/admin/governance/${pending.requestId}/approve`, {})).status,
  ).toBe(200);
  expect(
    await db
      .selectFrom("access_grant")
      .select("id")
      .where("entitlement_id", "=", item.id)
      .execute(),
  ).toHaveLength(1);
});
