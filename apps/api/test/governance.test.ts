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

it("returns a pending JSON response even for CSV and applies an approved member import", async () => {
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
      reconcile_mode: "observe",
      external_ref: { object: "/governance-members" },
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
    ],
    membersByGroup: new Map([
      ["/governance-members", [{ account: { externalId: "member-one" }, attrs: {} }]],
    ]),
  });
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
