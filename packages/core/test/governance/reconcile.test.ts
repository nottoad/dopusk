import { afterAll, beforeAll, expect, it } from "bun:test";
import { loadConfig } from "@dopusk/config";
import type { DopuskDatabase } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import {
  type CatalogOptions,
  createPanelSystem,
  decideGovernanceRequest,
  enablePanelSystem,
  getPanelSystem,
  getSettingsState,
  type OutboxService,
  recordPanelSystemCheck,
  type UserActor,
  updateAdminSettings,
  updateEntitlement,
  updatePanelSystem,
} from "../../src/index";

const clock = new ManualClock("2026-08-01T10:00:00.000Z");
let testDb: TestDatabase;
let db: DopuskDatabase;
let admin: UserActor;
let reviewer: UserActor;
let entitlementId: number;
let options: CatalogOptions;

beforeAll(async () => {
  testDb = await createTestDatabase();
  db = testDb.appDb;
  const system = await db
    .insertInto("target_system")
    .values({
      code: "identity",
      name: "Identity",
      connector_type: "keycloak",
      mark: 1,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const person = await db
    .insertInto("person")
    .values({
      login: "admin",
      full_name: "Admin",
      kind: "employee",
      status: "active",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  admin = {
    kind: "user",
    userId: "admin",
    personId: Number(person.id),
    login: "admin",
    role: "admin",
  };
  await db
    .insertInto("auth_user")
    .values({
      id: admin.userId,
      name: admin.login,
      email: "admin@example.com",
      email_verified: true,
      role: "admin",
      banned: false,
      person_id: String(admin.personId),
      locale: "en",
    })
    .execute();
  const second = await db
    .insertInto("person")
    .values({
      login: "reviewer",
      full_name: "Reviewer",
      kind: "employee",
      status: "active",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  reviewer = {
    kind: "user",
    userId: "reviewer",
    personId: Number(second.id),
    login: "reviewer",
    role: "admin",
  };
  await db
    .insertInto("auth_user")
    .values({
      id: reviewer.userId,
      name: reviewer.login,
      email: "reviewer@example.com",
      email_verified: true,
      role: "admin",
      banned: false,
      person_id: second.id,
      locale: "en",
    })
    .execute();
  const entitlement = await db
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "item",
      name: "Item",
      external_ref: { object: "/item" },
      reconcile_mode: "off",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  entitlementId = Number(entitlement.id);
  const outbox: OutboxService = {
    enqueue: async () => {
      throw new Error("Unexpected enqueue");
    },
  };
  options = {
    clock,
    config: loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "identity",
        DOPUSK_DATABASE_URL: testDb.appUrl,
        DOPUSK_AUTH_SECRET: "governance-test-session-secret-32b",
        DOPUSK_OIDC_CLIENT_SECRET: "governance-test-oidc-secret-value",
      },
      {
        profile: "api",
        yaml: `
app:
  baseUrl: https://dopusk.example.com
auth:
  providers:
    - id: identity
      name: Identity
      type: oidc
      issuer: https://idp.example.com/realms/main
      clientId: dopusk-web
      clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET
  identitySystem: identity
systems:
  - code: identity
    name: Identity
    type: keycloak
    connection:
      baseUrl: https://idp.example.com
      realm: main
    secrets:
      clientSecret: KC_GOVERNANCE_SECRET
    reconcileCeiling: observe
`,
      },
    ),
    schemas: {},
    outbox,
    notify: async () => {},
  };
}, 120_000);
afterAll(async () => {
  await testDb?.stop();
}, 60_000);

it("applies directly while disabled but leaves an enabled mode change pending", async () => {
  const initial = await updateEntitlement(
    db,
    admin,
    entitlementId,
    { revision: 1, reconcileMode: "observe" },
    options,
  );
  if ("requestId" in initial) throw new Error("Unexpected pending request");
  expect(initial.reconcileMode).toBe("observe");
  await db
    .insertInto("setting")
    .values({
      key: "reconcileModeRequiresApproval",
      value: JSON.stringify(true),
      revision: 2,
      updated_by: String(admin.personId),
      updated_at: clock.now(),
    })
    .execute();
  const requested = await updateEntitlement(
    db,
    admin,
    entitlementId,
    { revision: initial.revision, reconcileMode: "off" },
    options,
  );
  expect(requested).toHaveProperty("requestId");
  if (!("requestId" in requested)) throw new Error("Expected a pending request");
  const stored = await db
    .selectFrom("entitlement")
    .select("reconcile_mode")
    .where("id", "=", String(entitlementId))
    .executeTakeFirstOrThrow();
  expect(stored.reconcile_mode).toBe("observe");
  const pending = await db
    .selectFrom("governance_request")
    .select(["status", "previous_mode", "target_mode"])
    .where("entitlement_id", "=", String(entitlementId))
    .executeTakeFirstOrThrow();
  expect(pending).toMatchObject({
    status: "pending",
    previous_mode: "observe",
    target_mode: "off",
  });
  const governance = {
    catalog: options,
    memberImport: { config: options.config, clock },
    panelSystems: { enabled: false, allowedHosts: [] },
    clock,
  };
  await expect(
    decideGovernanceRequest(db, admin, requested.requestId, "approve", {}, governance),
  ).rejects.toMatchObject({ code: "forbidden", details: { reason: "own_account" } });
  await db
    .updateTable("auth_user")
    .set({ role: "user" })
    .where("id", "=", reviewer.userId)
    .execute();
  await expect(
    decideGovernanceRequest(db, reviewer, requested.requestId, "approve", {}, governance),
  ).rejects.toMatchObject({ code: "forbidden", details: { reason: "admin_required" } });
  await db
    .updateTable("auth_user")
    .set({ role: "admin" })
    .where("id", "=", reviewer.userId)
    .execute();
  const approved = await decideGovernanceRequest(
    db,
    reviewer,
    requested.requestId,
    "approve",
    {},
    governance,
  );
  expect(approved).toMatchObject({
    status: "approved",
    initiatedBy: admin.personId,
    decidedBy: reviewer.personId,
  });
  const after = await db
    .selectFrom("entitlement")
    .select(["reconcile_mode", "revision"])
    .where("id", "=", String(entitlementId))
    .executeTakeFirstOrThrow();
  expect(after.reconcile_mode).toBe("off");
  const event = await db
    .selectFrom("audit_event")
    .select(["action", "details"])
    .where("action", "=", "governance.approved")
    .executeTakeFirstOrThrow();
  expect(event.details).toMatchObject({
    before: "observe",
    after: "off",
    scope: { code: "item", system: "identity" },
    initiatedBy: admin.personId,
    decidedBy: reviewer.personId,
  });
  const stale = await updateEntitlement(
    db,
    admin,
    entitlementId,
    { revision: after.revision, reconcileMode: "observe" },
    options,
  );
  expect(stale).toHaveProperty("requestId");
  if (!("requestId" in stale)) throw new Error("Expected a pending request");
  await db
    .updateTable("entitlement")
    .set({ revision: after.revision + 1, reconcile_mode: "observe" })
    .where("id", "=", String(entitlementId))
    .execute();
  await expect(
    decideGovernanceRequest(db, reviewer, stale.requestId, "approve", {}, governance),
  ).rejects.toMatchObject({ code: "conflict", details: { reason: "stale_revision" } });
  expect(
    (
      await db
        .selectFrom("entitlement")
        .select("reconcile_mode")
        .where("id", "=", String(entitlementId))
        .executeTakeFirstOrThrow()
    ).reconcile_mode,
  ).toBe("observe");
});

it("keeps pending changes decidable after governance is disabled", async () => {
  const system = await db
    .selectFrom("target_system")
    .select("id")
    .where("code", "=", "identity")
    .executeTakeFirstOrThrow();
  const requestIds: number[] = [];
  const itemIds: string[] = [];
  for (const suffix of ["approve", "reject", "cancel"]) {
    const item = await db
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: `disable-${suffix}`,
        name: suffix,
        external_ref: { object: `/disable-${suffix}` },
        reconcile_mode: "off",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const pending = await updateEntitlement(
      db,
      admin,
      Number(item.id),
      { revision: 1, reconcileMode: "observe" },
      options,
    );
    expect(pending).toHaveProperty("requestId");
    if (!("requestId" in pending)) throw new Error("Expected a pending request");
    requestIds.push(pending.requestId);
    itemIds.push(item.id);
  }
  const revision = (await getSettingsState(db)).revision;
  await updateAdminSettings(
    db,
    admin,
    { revision, settings: { reconcileModeRequiresApproval: false } },
    { clock },
  );
  const governance = {
    catalog: options,
    memberImport: { config: options.config, clock },
    panelSystems: { enabled: false, allowedHosts: [] },
    clock,
  };
  const [approveId, rejectId, cancelId] = requestIds;
  if (!approveId || !rejectId || !cancelId) throw new Error("Missing requests");
  expect(
    (await decideGovernanceRequest(db, reviewer, approveId, "approve", {}, governance)).status,
  ).toBe("approved");
  expect(
    (await decideGovernanceRequest(db, reviewer, rejectId, "reject", {}, governance)).status,
  ).toBe("rejected");
  expect(
    (await decideGovernanceRequest(db, admin, cancelId, "cancel", {}, governance)).status,
  ).toBe("cancelled");
  const rows = await db
    .selectFrom("entitlement")
    .select(["id", "reconcile_mode"])
    .where("id", "in", itemIds)
    .execute();
  expect(rows.find((row) => row.id === itemIds[0])?.reconcile_mode).toBe("observe");
  expect(rows.find((row) => row.id === itemIds[1])?.reconcile_mode).toBe("off");
  expect(rows.find((row) => row.id === itemIds[2])?.reconcile_mode).toBe("off");
  const event = await db
    .selectFrom("audit_event")
    .select("details")
    .where("action", "=", "settings.changed")
    .orderBy("id", "desc")
    .executeTakeFirstOrThrow();
  expect(event.details).toMatchObject({
    before: { reconcileModeRequiresApproval: true },
    after: { reconcileModeRequiresApproval: false },
  });
});

it("separates panel ceiling changes and tolerates unrelated checks and enablement", async () => {
  const panelSettings = {
    enabled: true,
    allowedHosts: ["gitlab.example.com", "other.example.com"],
  };
  const panel = await createPanelSystem(
    db,
    admin,
    panelSettings,
    {
      code: "governance-panel",
      name: "Governance panel",
      type: "gitlab",
      connection: { baseUrl: "https://gitlab.example.com" },
      secretRefs: { tokenEnv: "governance.token" },
      reconcileCeiling: "off",
    },
    { clock },
  );
  const revision = (await getSettingsState(db)).revision;
  await updateAdminSettings(
    db,
    admin,
    { revision, settings: { reconcileModeRequiresApproval: true } },
    { clock },
  );
  await expect(
    updatePanelSystem(
      db,
      admin,
      panelSettings,
      panel.id,
      { revision: panel.revision, reconcileCeiling: "observe", name: "Changed" },
      { clock },
    ),
  ).rejects.toMatchObject({ code: "conflict", details: { reason: "governance_separate_change" } });
  const pending = await updatePanelSystem(
    db,
    admin,
    panelSettings,
    panel.id,
    { revision: panel.revision, reconcileCeiling: "observe", name: panel.name },
    { clock },
  );
  if (!("requestId" in pending)) throw new Error("Expected a pending request");
  const governance = {
    catalog: options,
    memberImport: { config: options.config, clock },
    panelSystems: panelSettings,
    clock,
  };
  await recordPanelSystemCheck(
    db,
    panel.id,
    { connection: panel.connection, scope: panel.scope, credentialRefs: panel.credentialRefs },
    true,
    { clock },
  );
  await enablePanelSystem(db, admin, panelSettings, panel.id, { clock });
  expect(
    (await decideGovernanceRequest(db, reviewer, pending.requestId, "approve", {}, governance))
      .status,
  ).toBe("approved");
  const afterApprove = await getPanelSystem(db, panel.id);
  expect(afterApprove).toMatchObject({
    reconcileCeiling: "observe",
    status: "enabled",
    revision: panel.revision + 1,
  });
  const repointed = await updatePanelSystem(
    db,
    admin,
    panelSettings,
    panel.id,
    { revision: afterApprove?.revision ?? 2, reconcileCeiling: "off" },
    { clock },
  );
  if (!("requestId" in repointed)) throw new Error("Expected a pending request");
  const afterScope = await updatePanelSystem(
    db,
    admin,
    panelSettings,
    panel.id,
    { revision: afterApprove?.revision ?? 2, scope: { groups: ["new-group"] } },
    { clock },
  );
  if ("requestId" in afterScope) throw new Error("Expected panel update");
  await expect(
    decideGovernanceRequest(db, reviewer, repointed.requestId, "approve", {}, governance),
  ).rejects.toMatchObject({
    code: "conflict",
    details: { reason: "stale_revision" },
  });
  expect((await getPanelSystem(db, panel.id))?.reconcileCeiling).toBe("observe");
  await decideGovernanceRequest(db, admin, repointed.requestId, "cancel", {}, governance);
  const addressRequest = await updatePanelSystem(
    db,
    admin,
    panelSettings,
    panel.id,
    { revision: afterScope.revision, reconcileCeiling: "off" },
    { clock },
  );
  if (!("requestId" in addressRequest)) throw new Error("Expected a pending request");
  const afterAddress = await updatePanelSystem(
    db,
    admin,
    panelSettings,
    panel.id,
    { revision: afterScope.revision, connection: { baseUrl: "https://other.example.com" } },
    { clock },
  );
  if ("requestId" in afterAddress) throw new Error("Expected panel update");
  await expect(
    decideGovernanceRequest(db, reviewer, addressRequest.requestId, "approve", {}, governance),
  ).rejects.toMatchObject({ code: "conflict", details: { reason: "stale_revision" } });
  await decideGovernanceRequest(db, admin, addressRequest.requestId, "cancel", {}, governance);
  const next = await updatePanelSystem(
    db,
    admin,
    panelSettings,
    panel.id,
    { revision: afterAddress.revision, reconcileCeiling: "off" },
    { clock },
  );
  if (!("requestId" in next)) throw new Error("Expected a pending request");
  await db
    .updateTable("target_system")
    .set({ reconcile_ceiling: "off" })
    .where("id", "=", String(panel.id))
    .execute();
  await expect(
    decideGovernanceRequest(db, reviewer, next.requestId, "approve", {}, governance),
  ).rejects.toMatchObject({ code: "conflict", details: { reason: "stale_revision" } });
});
