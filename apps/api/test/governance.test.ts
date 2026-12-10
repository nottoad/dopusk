import { afterAll, beforeAll, expect, it } from "bun:test";
import { loadConfig } from "@dopusk/config";
import {
  type Actor,
  applySystemSnapshot,
  createOutbox,
  getConnectorSchema,
  runSystemReconcile,
} from "@dopusk/core";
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
  - code: gateway
    name: VPN Gateway
    type: vpn
    reconcileCeiling: observe
    connection:
      agentUrl: https://gateway.example.com
      agentServerCertificates: |
        -----BEGIN CERTIFICATE-----
        Zml4dHVyZQ==
        -----END CERTIFICATE-----
      agentClientCertificate: |
        -----BEGIN CERTIFICATE-----
        Zml4dHVyZQ==
        -----END CERTIFICATE-----
      endpoints:
        wg:
          protocol: wireguard
          addressPool: 192.0.2.0/24
          publicAddress: vpn.example.com:51820
          routes:
            - 198.51.100.0/24
          maxDevicesPerPerson: 5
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

it("rejects mixed changes before any field or request is stored", async () => {
  const system = await db
    .selectFrom("target_system")
    .select("id")
    .where("code", "=", "keycloak")
    .executeTakeFirstOrThrow();
  const item = await db
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "mixed-rejected",
      name: "Before",
      reconcile_mode: "off",
      external_ref: { object: "/mixed-rejected" },
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const response = await call("first", "PATCH", `/api/admin/entitlements/${item.id}`, {
    revision: 1,
    reconcileMode: "observe",
    name: "After",
  });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    details: { reason: "governance_separate_change" },
  });
  expect(
    await db
      .selectFrom("entitlement")
      .select(["name", "reconcile_mode", "revision"])
      .where("id", "=", item.id)
      .executeTakeFirstOrThrow(),
  ).toEqual({ name: "Before", reconcile_mode: "off", revision: 1 });
  expect(
    await db
      .selectFrom("governance_request")
      .select("id")
      .where("entitlement_id", "=", item.id)
      .execute(),
  ).toEqual([]);
});

it("does not repoint enforced reconciliation before a mode approval", async () => {
  const system = await db
    .selectFrom("target_system")
    .select("id")
    .where("code", "=", "keycloak")
    .executeTakeFirstOrThrow();
  const item = await db
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "guard-repoint",
      name: "Guard",
      reconcile_mode: "enforce",
      external_ref: { object: "/guard-old" },
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const members = ["guard-1", "guard-2", "guard-3"];
  await applySystemSnapshot(db, {
    systemId: system.id,
    systemCode: "keycloak",
    identitySystemCode: "keycloak",
    clock,
    objects: [
      { kind: "group", externalId: "/guard-old", name: "Old", attrs: {} },
      { kind: "group", externalId: "/guard-new", name: "New", attrs: {} },
      ...members.map((externalId) => ({
        kind: "account" as const,
        externalId,
        name: externalId,
        attrs: { login: externalId },
      })),
    ],
    membersByGroup: new Map([
      ["/guard-old", []],
      ["/guard-new", members.map((externalId) => ({ account: { externalId }, attrs: {} }))],
    ]),
  });
  const response = await call("first", "PATCH", `/api/admin/entitlements/${item.id}`, {
    revision: 1,
    reconcileMode: "observe",
    externalRef: { object: "/guard-new" },
  });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    details: { reason: "governance_separate_change" },
  });
  expect(
    await db
      .selectFrom("entitlement")
      .select(["external_ref", "reconcile_mode"])
      .where("id", "=", item.id)
      .executeTakeFirstOrThrow(),
  ).toEqual({ external_ref: { object: "/guard-old" }, reconcile_mode: "enforce" });
  const result = await runSystemReconcile(db, system.id, {
    clock,
    ceiling: "enforce",
    outbox: createOutbox({ boss }),
    schema: getConnectorSchema("keycloak"),
  });
  expect(result.status).toBe("done");
  expect(
    await db
      .selectFrom("outbox_task")
      .innerJoin("drift_event", "drift_event.id", "outbox_task.drift_event_id")
      .select("outbox_task.id")
      .where("drift_event.entitlement_id", "=", item.id)
      .where("outbox_task.operation", "=", "resolve_drift")
      .execute(),
  ).toEqual([]);
  expect(
    await db
      .selectFrom("drift_event")
      .select("id")
      .where("entitlement_id", "=", item.id)
      .where("kind", "=", "extra")
      .execute(),
  ).toEqual([]);
  expect(
    await db
      .selectFrom("external_object")
      .select("id")
      .where("system_id", "=", system.id)
      .where("kind", "=", "membership")
      .where("parent_external_id", "=", "/guard-new")
      .execute(),
  ).toHaveLength(3);
});

it("rejects approval when a mode target is repointed before reconciliation", async () => {
  const system = await db
    .selectFrom("target_system")
    .select("id")
    .where("code", "=", "keycloak")
    .executeTakeFirstOrThrow();
  const item = await db
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "pending-repoint",
      name: "Pending",
      reconcile_mode: "observe",
      external_ref: { object: "/empty-group" },
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const members = ["repoint-1", "repoint-2", "repoint-3"];
  await applySystemSnapshot(db, {
    systemId: system.id,
    systemCode: "keycloak",
    identitySystemCode: "keycloak",
    clock,
    objects: [
      { kind: "group", externalId: "/empty-group", name: "Empty", attrs: {} },
      { kind: "group", externalId: "/busy-group", name: "Busy", attrs: {} },
      ...members.map((externalId) => ({
        kind: "account" as const,
        externalId,
        name: externalId,
        attrs: { login: externalId },
      })),
    ],
    membersByGroup: new Map([
      ["/empty-group", []],
      ["/busy-group", members.map((externalId) => ({ account: { externalId }, attrs: {} }))],
    ]),
  });
  const response = await call("first", "PATCH", `/api/admin/entitlements/${item.id}`, {
    revision: 1,
    reconcileMode: "enforce",
  });
  const pending = (await response.json()) as { requestId: number };
  const list = (await (await call("second", "GET", "/api/admin/governance")).json()) as {
    requests: { id: number; summary: unknown }[];
  };
  expect(list.requests.find((request) => request.id === pending.requestId)?.summary).toMatchObject({
    externalRef: { object: "/empty-group" },
  });
  expect(
    (
      await call("first", "PATCH", `/api/admin/entitlements/${item.id}`, {
        revision: 1,
        externalRef: { object: "/busy-group" },
      })
    ).status,
  ).toBe(200);
  const approval = await call(
    "second",
    "POST",
    `/api/admin/governance/${pending.requestId}/approve`,
    {},
  );
  expect(approval.status).toBe(409);
  expect(await approval.json()).toMatchObject({ details: { reason: "stale_revision" } });
  const result = await runSystemReconcile(db, system.id, {
    clock,
    ceiling: "enforce",
    outbox: createOutbox({ boss }),
    schema: getConnectorSchema("keycloak"),
  });
  expect(result.status).toBe("done");
  expect(
    await db
      .selectFrom("outbox_task")
      .innerJoin("drift_event", "drift_event.id", "outbox_task.drift_event_id")
      .select("outbox_task.id")
      .where("drift_event.entitlement_id", "=", item.id)
      .where("outbox_task.operation", "=", "resolve_drift")
      .execute(),
  ).toEqual([]);
});

it("refuses a combined management and mode change before validating the resulting combination", async () => {
  const settings = (await (await call("first", "GET", "/api/admin/settings")).json()) as {
    revision: number;
  };
  expect(
    (
      await call("first", "PUT", "/api/admin/settings", {
        revision: settings.revision,
        settings: { leadsManagementEnabled: true },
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
      code: "guard-leads",
      name: "Leads",
      reconcile_mode: "enforce",
      external_ref: { object: "/guard-leads" },
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const response = await call("first", "PATCH", `/api/admin/entitlements/${item.id}`, {
    revision: 1,
    managedBy: "leads",
    reconcileMode: "observe",
  });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    details: { reason: "governance_separate_change" },
  });
  expect(
    await db
      .selectFrom("entitlement")
      .select(["managed_by", "reconcile_mode"])
      .where("id", "=", item.id)
      .executeTakeFirstOrThrow(),
  ).toEqual({ managed_by: "dopusk", reconcile_mode: "enforce" });
});

it("accepts unchanged fields and approves after an unrelated edit", async () => {
  const system = await db
    .selectFrom("target_system")
    .select("id")
    .where("code", "=", "keycloak")
    .executeTakeFirstOrThrow();
  const item = await db
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "mode-only",
      name: "Before",
      reconcile_mode: "off",
      external_ref: { object: "/mode-only" },
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const response = await call("first", "PATCH", `/api/admin/entitlements/${item.id}`, {
    revision: 1,
    reconcileMode: "observe",
    name: "Before",
  });
  expect(response.status).toBe(200);
  const pending = (await response.json()) as { requestId: number; saved?: boolean };
  expect(pending.saved).toBeUndefined();
  expect(
    (
      await call("first", "PATCH", `/api/admin/entitlements/${item.id}`, {
        revision: 1,
        name: "After",
      })
    ).status,
  ).toBe(200);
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
  const blockedDelete = await call("first", "DELETE", `/api/admin/entitlements/${item.id}`);
  expect(blockedDelete.status).toBe(409);
  expect(await blockedDelete.json()).toMatchObject({ details: { reason: "governance_pending" } });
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

it("allows deleting an import target after the pending batch is cancelled", async () => {
  const system = await db
    .selectFrom("target_system")
    .select("id")
    .where("code", "=", "keycloak")
    .executeTakeFirstOrThrow();
  const item = await db
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "empty-import-delete",
      name: "Empty",
      reconcile_mode: "observe",
      external_ref: { object: "/empty-import-delete" },
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await applySystemSnapshot(db, {
    systemId: system.id,
    systemCode: "keycloak",
    identitySystemCode: "keycloak",
    clock,
    objects: [{ kind: "group", externalId: "/empty-import-delete", name: "Empty", attrs: {} }],
    membersByGroup: new Map([["/empty-import-delete", []]]),
  });
  const response = await call("first", "POST", "/api/admin/catalog/import/members/apply", {
    entitlementIds: [Number(item.id)],
  });
  expect(response.status).toBe(200);
  const pending = (await response.json()) as { status: string; requestId: number };
  expect(pending.status).toBe("pending");
  const blocked = await call("first", "DELETE", `/api/admin/entitlements/${item.id}`);
  expect(blocked.status).toBe(409);
  expect(await blocked.json()).toMatchObject({ details: { reason: "governance_pending" } });
  expect(
    (await call("first", "POST", `/api/admin/governance/${pending.requestId}/cancel`, {})).status,
  ).toBe(200);
  expect((await call("first", "DELETE", `/api/admin/entitlements/${item.id}`)).status).toBe(200);
});

it("approves an unchanged VPN outcome after a heartbeat but rejects new devices and members", async () => {
  const system = await db
    .selectFrom("target_system")
    .select("id")
    .where("code", "=", "gateway")
    .executeTakeFirstOrThrow();
  const item = await db
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "governance-vpn",
      name: "VPN",
      reconcile_mode: "observe",
      external_ref: { object: "wg" },
      term_policy: "fixed",
      default_term_days: 10,
      max_term_days: 90,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("person")
    .values({
      login: "vpn-alice",
      full_name: "VPN Alice",
      email: "vpn.alice@example.com",
      status: "active",
    })
    .execute();
  await db
    .insertInto("person")
    .values({
      login: "vpn-bob",
      full_name: "VPN Bob",
      email: "vpn.bob@example.com",
      status: "active",
    })
    .execute();
  const firstKey = Buffer.alloc(32, 7).toString("base64");
  const secondKey = Buffer.alloc(32, 8).toString("base64");
  const snapshot = (lastSeenAt: string, extraDevice = false, extraMember = false) =>
    applySystemSnapshot(db, {
      systemId: system.id,
      systemCode: "gateway",
      identitySystemCode: "keycloak",
      clock,
      objects: [
        {
          kind: "group",
          externalId: "wg",
          name: "wg",
          attrs: {
            protocol: "wireguard",
            mode: "readOnly",
            server: { publicKey: Buffer.alloc(32, 9).toString("base64"), listenPort: 51820 },
            health: { interface: "ok" },
          },
        },
      ],
      membersByGroup: new Map([
        [
          "wg",
          [
            {
              account: { externalId: "vpn-alice", login: "vpn-alice" },
              attrs: {
                devices: [
                  { publicKey: firstKey, address: "192.0.2.10", hasPsk: true, lastSeenAt },
                  ...(extraDevice
                    ? [{ publicKey: secondKey, address: "192.0.2.11", hasPsk: true, lastSeenAt }]
                    : []),
                ],
              },
            },
            ...(extraMember
              ? [{ account: { externalId: "vpn-bob", login: "vpn-bob" }, attrs: { devices: [] } }]
              : []),
          ],
        ],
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
  await snapshot("2026-10-15T09:00:00.000Z");
  const submit = async () =>
    (await (
      await call("first", "POST", "/api/admin/catalog/import/members/apply", {
        entitlementIds: [Number(item.id)],
      })
    ).json()) as { requestId: number; status: string };
  const firstDevice = await submit();
  await snapshot("2026-10-15T09:01:00.000Z", true);
  const staleDevice = await call(
    "second",
    "POST",
    `/api/admin/governance/${firstDevice.requestId}/approve`,
    {},
  );
  expect(staleDevice.status).toBe(409);
  expect(await staleDevice.json()).toMatchObject({ details: { reason: "stale_revision" } });
  expect(
    (await call("first", "POST", `/api/admin/governance/${firstDevice.requestId}/cancel`, {}))
      .status,
  ).toBe(200);
  await snapshot("2026-10-15T09:00:00.000Z");
  const heartbeat = await submit();
  expect(heartbeat.status).toBe("pending");
  await snapshot("2026-10-15T09:05:00.000Z");
  await db
    .insertInto("person")
    .values({ login: "unrelated-person", full_name: "Unrelated person", status: "active" })
    .execute();
  expect(
    (await call("second", "POST", `/api/admin/governance/${heartbeat.requestId}/approve`, {}))
      .status,
  ).toBe(200);
  const device = await submit();
  await snapshot("2026-10-15T09:06:00.000Z", true);
  expect(
    (await call("second", "POST", `/api/admin/governance/${device.requestId}/approve`, {})).status,
  ).toBe(409);
  expect(
    (await call("first", "POST", `/api/admin/governance/${device.requestId}/cancel`, {})).status,
  ).toBe(200);
  const member = await submit();
  await snapshot("2026-10-15T09:07:00.000Z", true, true);
  expect(
    (await call("second", "POST", `/api/admin/governance/${member.requestId}/approve`, {})).status,
  ).toBe(409);
  expect(
    (await call("first", "POST", `/api/admin/governance/${member.requestId}/cancel`, {})).status,
  ).toBe(200);
});

it.each([
  ["leave", 60],
  ["return", 70],
  ["revoke", 80],
] as const)(
  "approves unchanged VPN effects after an imported member: %s",
  async (scenario, offset) => {
    const system = await db
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", "gateway")
      .executeTakeFirstOrThrow();
    const item = await db
      .selectFrom("entitlement")
      .select("id")
      .where("code", "=", "governance-vpn")
      .executeTakeFirstOrThrow();
    const alice = `vpn-${scenario}-alice`;
    const dave = `vpn-${scenario}-dave`;
    const newcomer = `vpn-${scenario}-new`;
    for (const login of [alice, dave, newcomer]) {
      await db
        .insertInto("person")
        .values({ login, full_name: login, email: `${login}@example.com`, status: "active" })
        .execute();
    }
    const snapshot = (members: Record<string, number>) =>
      applySystemSnapshot(db, {
        systemId: system.id,
        systemCode: "gateway",
        identitySystemCode: "keycloak",
        clock,
        objects: [
          {
            kind: "group",
            externalId: "wg",
            name: "wg",
            attrs: {
              protocol: "wireguard",
              mode: "readOnly",
              server: { publicKey: Buffer.alloc(32, 99).toString("base64"), listenPort: 51820 },
              health: { interface: "ok" },
            },
          },
        ],
        membersByGroup: new Map([
          [
            "wg",
            Object.entries(members).map(([login, n]) => ({
              account: { externalId: login, login },
              attrs: {
                devices: [
                  {
                    publicKey: Buffer.alloc(32, n).toString("base64"),
                    address: `192.0.2.${n}`,
                    hasPsk: true,
                  },
                ],
              },
            })),
          ],
        ]),
      });
    const submit = async () => {
      const response = await call("first", "POST", "/api/admin/catalog/import/members/apply", {
        entitlementIds: [Number(item.id)],
      });
      const pending = (await response.json()) as { status: string; requestId: number };
      expect(pending.status).toBe("pending");
      return pending.requestId;
    };
    const approve = async (id: number) =>
      (await call("second", "POST", `/api/admin/governance/${id}/approve`, {})).status;
    await snapshot({ [alice]: offset, [dave]: offset + 1 });
    expect(await approve(await submit())).toBe(200);
    await snapshot(
      scenario === "return"
        ? { [alice]: offset, [newcomer]: offset + 2 }
        : { [alice]: offset, [dave]: offset + 1, [newcomer]: offset + 2 },
    );
    const pending = await submit();
    if (scenario === "revoke") {
      const grant = await db
        .selectFrom("access_grant as g")
        .innerJoin("person as p", "p.id", "g.person_id")
        .select("g.id")
        .where("p.login", "=", dave)
        .where("g.entitlement_id", "=", item.id)
        .executeTakeFirstOrThrow();
      expect(
        (
          await call("first", "POST", `/api/grants/${grant.id}/revoke`, {
            comment: "left the team",
          })
        ).status,
      ).toBe(200);
    }
    await snapshot(
      scenario === "return"
        ? { [alice]: offset, [dave]: offset + 1, [newcomer]: offset + 2 }
        : { [alice]: offset, [newcomer]: offset + 2 },
    );
    const status = await approve(pending);
    if (status !== 200) await call("first", "POST", `/api/admin/governance/${pending}/cancel`, {});
    expect(status).toBe(200);
  },
);
