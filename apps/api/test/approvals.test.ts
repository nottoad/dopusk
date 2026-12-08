import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import {
  adminCatalogListResponseSchema,
  adminSettingsResponseSchema,
  approvalsDecidedResponseSchema,
  approvalsListResponseSchema,
  catalogDetailSchema,
  entitlementHoldersResponseSchema,
  entitlementOwnersResponseSchema,
  errorEnvelopeSchema,
  itemDecisionResponseSchema,
  personCardSchema,
  requestDetailSchema,
  updateAdminSettingsResponseSchema,
} from "@dopusk/contract";
import { type Actor, AUDIT_ACTION, getSettingsState, updateAdminSettings } from "@dopusk/core";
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
import { createApprovalHandlers } from "../src/approvals";
import type { ApiApp } from "../src/index";
import { createTestApp } from "./app";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "api-approvals-session-secret-32-bytes",
  DOPUSK_OIDC_CLIENT_SECRET: "api-approvals-oidc-secret-value",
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
      clientSecret: KC_APPR_TEST_SECRET
    reconcileCeiling: enforce
notify:
  channels:
    - name: test-log
      adapter: log
  routes:
    "*": test-log
`;

function makeTestConfig(): AppConfig {
  return loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML });
}

describe("Approvals HTTP API (/api/approvals, /api/request-items/:id/decision)", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  let app: ApiApp;
  const clock = new ManualClock("2026-07-15T12:00:00.000Z");

  const actors: Record<string, Extract<Actor, { kind: "user" }>> = {};
  let stdEntId: number;
  let otherEntId: number;
  let privEnt2Id: number;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);

    const config = makeTestConfig();
    await syncTargetSystems(db, config.systems);
    const systemId = (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "keycloak")
        .executeTakeFirstOrThrow()
    ).id;

    const seedActor = async (
      key: string,
      login: string,
      fullName: string,
      role: "admin" | "user",
    ) => {
      const person = await db
        .insertInto("person")
        .values({
          login,
          full_name: fullName,
          email: `${login}@example.com`,
          kind: "employee",
          status: "active",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const userId = `api-appr-${key}`;
      await db
        .insertInto("auth_user")
        .values({
          id: userId,
          name: fullName,
          email: `${login}@example.com`,
          role,
          person_id: person.id,
          locale: "en",
        })
        .execute();
      actors[key] = {
        kind: "user",
        userId,
        personId: Number(person.id),
        login,
        role,
        locale: "en",
      };
    };

    await seedActor("admin1", "api.appr.admin1", "Elena Admin", "admin");
    await seedActor("admin2", "api.appr.admin2", "Oleg Admin", "admin");
    await seedActor("owner1", "api.appr.owner1", "Dmitry Owner", "user");
    await seedActor("user1", "api.appr.user1", "Anna User", "user");
    await seedActor("user2", "api.appr.user2", "Roman User", "user");
    await seedActor("user3", "api.appr.user3", "Ivan User", "user");
    await seedActor("requester", "api.appr.requester", "Nadia Requester", "user");
    await seedActor("recipient", "api.appr.recipient", "Max Recipient", "user");

    const seedEnt = async (
      code: string,
      name: string,
      approvalClass: "standard" | "privileged" = "standard",
      approvalsRequired: 1 | 2 | null = null,
    ) =>
      Number(
        (
          await db
            .insertInto("entitlement")
            .values({
              system_id: systemId,
              code,
              name,
              external_ref: JSON.stringify({ object: `/${code}` }),
              approval_class: approvalClass,
              approvals_required: approvalsRequired,
              is_requestable: true,
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id,
      );

    stdEntId = await seedEnt("grafana-edit", "Grafana Editor");
    otherEntId = await seedEnt("vault-read", "Vault Read");
    privEnt2Id = await seedEnt("kc-admin", "Keycloak Admin", "privileged", 2);

    await db
      .insertInto("entitlement_owner")
      .values([
        { entitlement_id: String(stdEntId), person_id: String(actors.owner1?.personId ?? 0) },
        { entitlement_id: String(privEnt2Id), person_id: String(actors.owner1?.personId ?? 0) },
      ])
      .execute();

    boss = createApiBoss(testDb.appUrl);
    let started: Promise<boolean> | undefined;
    const bossReady = () => {
      started ??= boss.start({ attempts: 3 }).then(
        () => true,
        () => false,
      );
      return started;
    };
    const resolveActor = async (request: Request): Promise<Actor | null> =>
      actors[request.headers.get("x-test-actor") ?? ""] ?? null;

    const approvalHandlers = createApprovalHandlers({
      db,
      config,
      clock,
      resolveRequestActor: resolveActor,
      boss,
      bossReady,
    });

    app = createTestApp({
      config,
      db,
      clock,
      boss,
      resolveActor,
      handlers: approvalHandlers,
    });
  }, 120_000);

  afterAll(async () => {
    await app?.stop().catch(() => {});
    await testDb?.stop();
  }, 60_000);

  async function call(
    method: string,
    path: string,
    actor?: string,
    body?: unknown,
  ): Promise<{ status: number; body: unknown }> {
    const res = await app.handle(
      new Request(`http://localhost${path}`, {
        method,
        headers: {
          ...(actor ? { "x-test-actor": actor } : {}),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  it("requires authentication and owner_or_admin role for approval queues", async () => {
    expect((await call("GET", "/api/approvals")).status).toBe(401);
    expect((await call("GET", "/api/approvals", "user1")).status).toBe(403);
    expect((await call("GET", "/api/approvals/decided", "user1")).status).toBe(403);

    const ownerQueue = await call("GET", "/api/approvals", "owner1");
    expect(ownerQueue.status).toBe(200);
    const parsedOwner = approvalsListResponseSchema.parse(ownerQueue.body);
    expect(parsedOwner.noApprover).toBeUndefined();
  });

  it("handles full request-item decision flow through createApp with outbox, notifications, race, and pagination", async () => {
    // Submit a 2-item request via POST /api/requests (user1 -> user2)
    const created = await call("POST", "/api/requests", "user1", {
      beneficiaryId: actors.user2?.personId,
      justification: "On-call rotation",
      items: [{ entitlementId: stdEntId, perpetual: true }, { entitlementId: privEnt2Id }],
    });
    expect(created.status).toBe(201);
    const reqDetail = created.body as {
      id: number;
      items: Array<{ id: number; entitlement: { id: number } }>;
    };
    const stdItemId = reqDetail.items.find((i) => i.entitlement.id === stdEntId)?.id ?? 0;
    const privItemId = reqDetail.items.find((i) => i.entitlement.id === privEnt2Id)?.id ?? 0;

    // Owner sees only standard item, not privileged item
    const ownerList = await call("GET", "/api/approvals", "owner1");
    expect(ownerList.status).toBe(200);
    const ownerParsed = approvalsListResponseSchema.parse(ownerList.body);
    expect(ownerParsed.items.map((i) => i.itemId)).toEqual([stdItemId]);
    expect(ownerParsed.items[0]).toMatchObject({
      author: { canOpenCard: false },
      beneficiary: { canOpenCard: false },
    });

    // Owner cannot decide privileged item
    const ownerPriv = await call("POST", `/api/request-items/${privItemId}/decision`, "owner1", {
      decision: "approved",
    });
    expect(ownerPriv.status).toBe(403);

    // Author and beneficiary cannot decide standard item
    for (const selfActor of ["user1", "user2"]) {
      const res = await call("POST", `/api/request-items/${stdItemId}/decision`, selfActor, {
        decision: "approved",
      });
      expect(res.status).toBe(403);
      expect(errorEnvelopeSchema.parse(res.body).details).toMatchObject({ reason: "own_request" });
    }

    // Concurrent race on stdItemId between owner1 and admin1: one wins, one gets 409 already_decided
    const [r1, r2] = await Promise.all([
      call("POST", `/api/request-items/${stdItemId}/decision`, "owner1", { decision: "approved" }),
      call("POST", `/api/request-items/${stdItemId}/decision`, "admin1", { decision: "approved" }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);
    const winnerRes = r1.status === 200 ? r1 : r2;
    const loserRes = r1.status === 409 ? r1 : r2;
    expect(itemDecisionResponseSchema.parse(winnerRes.body).item.status).toBe("approved");
    expect(errorEnvelopeSchema.parse(loserRes.body).details).toMatchObject({
      reason: "already_decided",
    });

    // Verify sync_grant outbox task + pg-boss job + item.approved notification + audit event
    const grant = await db
      .selectFrom("access_grant")
      .selectAll()
      .where("request_item_id", "=", String(stdItemId))
      .executeTakeFirstOrThrow();
    expect(grant.status).toBe("pending");

    const syncTask = await db
      .selectFrom("outbox_task")
      .selectAll()
      .where("grant_id", "=", grant.id)
      .where("operation", "=", "sync_grant")
      .executeTakeFirstOrThrow();
    expect(syncTask.status).toBe("queued");

    const approvedNotif = await db
      .selectFrom("notification")
      .selectAll()
      .where("dedupe_key", "=", `item.approved:${stdItemId}`)
      .executeTakeFirstOrThrow();
    expect(approvedNotif.event).toBe("item.approved");

    const auditRes = await sql<{ action: string }>`
      SELECT action FROM audit_event
      WHERE object_type = 'request_item' AND object_id = ${String(stdItemId)}::bigint
    `.execute(db);
    expect(auditRes.rows.map((r) => r.action)).toContain(AUDIT_ACTION.DECISION_RECORDED);

    // Two-step privileged item: admin1 approves step 1 -> admin2 rejects step 2 (validation < 10 chars fails)
    const step1 = await call("POST", `/api/request-items/${privItemId}/decision`, "admin1", {
      decision: "approved",
    });
    expect(step1.status).toBe(200);
    const step1Parsed = itemDecisionResponseSchema.parse(step1.body);
    expect(step1Parsed.step).toBe(1);
    expect(step1Parsed.item.status).toBe("pending");
    expect(step1Parsed.item.currentStep).toBe(2);

    const sameApprover = await call("POST", `/api/request-items/${privItemId}/decision`, "admin1", {
      decision: "approved",
    });
    expect(sameApprover.status).toBe(403);
    expect(errorEnvelopeSchema.parse(sameApprover.body).details).toMatchObject({
      reason: "previous_step_approver",
    });

    const shortReject = await call("POST", `/api/request-items/${privItemId}/decision`, "admin2", {
      decision: "rejected",
      comment: "short",
    });
    expect(shortReject.status).toBe(422);
    expect(errorEnvelopeSchema.parse(shortReject.body).details).toMatchObject({
      issues: [{ path: "comment" }],
    });

    const step2Reject = await call("POST", `/api/request-items/${privItemId}/decision`, "admin2", {
      decision: "rejected",
      comment: "Privileged role requires security clearance first.",
    });
    expect(step2Reject.status).toBe(200);
    expect(itemDecisionResponseSchema.parse(step2Reject.body).item.status).toBe("rejected");

    // Request is now in_progress because stdItemId is approved and privItemId is rejected
    const reqAfter = await db
      .selectFrom("request")
      .select("status")
      .where("id", "=", String(reqDetail.id))
      .executeTakeFirstOrThrow();
    expect(reqAfter.status).toBe("in_progress");

    // Decided list for admin1 & admin2
    const decidedAdmin1 = await call("GET", "/api/approvals/decided", "admin1");
    expect(decidedAdmin1.status).toBe(200);
    const parsedDecided = approvalsDecidedResponseSchema.parse(decidedAdmin1.body);
    expect(parsedDecided.items.some((entry) => entry.item.itemId === privItemId)).toBe(true);
  });

  it("enforces owner_only and escalates the sole owner’s request to admins", async () => {
    const initial = await getSettingsState(db);
    let currentRevision = (
      await updateAdminSettings(
        db,
        actors.admin1 ?? null,
        { settings: { approvals: { standardMode: "owner_only" } }, revision: initial.revision },
        { clock },
      )
    ).revision;

    try {
      const created = await call("POST", "/api/requests", "user1", {
        justification: "Need owned and unowned standard items",
        items: [
          { entitlementId: stdEntId, perpetual: true },
          { entitlementId: otherEntId, perpetual: true },
        ],
      });
      expect(created.status).toBe(201);
      const reqDetail = created.body as {
        items: Array<{ id: number; entitlement: { id: number } }>;
      };
      const ownedItemId = reqDetail.items.find((i) => i.entitlement.id === stdEntId)?.id ?? 0;

      // owner_only: admin1 cannot decide ownedItemId while owner1 exists
      const adminBlocked = await call(
        "POST",
        `/api/request-items/${ownedItemId}/decision`,
        "admin1",
        {
          decision: "approved",
        },
      );
      expect(adminBlocked.status).toBe(403);

      // The sole owner requests the resource, so eligible admins receive the item.
      const ownerSelf = await call("POST", "/api/requests", "owner1", {
        justification: "Owner requesting own owned resource",
        items: [{ entitlementId: stdEntId, perpetual: true }],
      });
      expect(ownerSelf.status).toBe(201);
      const ownerSelfItemId =
        (ownerSelf.body as { items: Array<{ id: number }> }).items[0]?.id ?? 0;

      const adminQueue = await call("GET", "/api/approvals?limit=100", "admin1");
      expect(adminQueue.status).toBe(200);
      const parsed = approvalsListResponseSchema.parse(adminQueue.body);
      expect(parsed.items.some((entry) => entry.itemId === ownerSelfItemId)).toBe(true);
      expect(parsed.noApprover?.some((entry) => entry.itemId === ownerSelfItemId) ?? false).toBe(
        false,
      );
      const escalationDecision = await call(
        "POST",
        `/api/request-items/${ownerSelfItemId}/decision`,
        "admin1",
        { decision: "approved" },
      );
      expect(escalationDecision.status).toBe(200);
      expect(itemDecisionResponseSchema.parse(escalationDecision.body).item.status).toBe(
        "approved",
      );
    } finally {
      currentRevision = (
        await updateAdminSettings(
          db,
          actors.admin1 ?? null,
          {
            settings: { approvals: { standardMode: initial.settings.approvals.standardMode } },
            revision: currentRevision,
          },
          { clock },
        )
      ).revision;
    }
  });

  it("hides decided item approver name from outsiders under requestVisibility=participants while keeping 409 person for race losers", async () => {
    const initial = await getSettingsState(db);
    let currentRevision = (
      await updateAdminSettings(
        db,
        actors.admin1 ?? null,
        {
          settings: {
            requestVisibility: "participants",
            approvals: { standardMode: "owner_or_admin" },
          },
          revision: initial.revision,
        },
        { clock },
      )
    ).revision;

    try {
      const created = await call("POST", "/api/requests", "user3", {
        justification: "Visibility check request",
        items: [{ entitlementId: stdEntId, perpetual: true }],
      });
      expect(created.status).toBe(201);
      const reqDetail = created.body as { id: number; items: Array<{ id: number }> };
      const itemId = reqDetail.items[0]?.id ?? 0;

      const outsiderPending = await call("POST", `/api/request-items/${itemId}/decision`, "user2", {
        decision: "approved",
      });
      expect(outsiderPending.status).toBe(403);
      expect(errorEnvelopeSchema.parse(outsiderPending.body).details).not.toHaveProperty("person");

      const [r1, r2] = await Promise.all([
        call("POST", `/api/request-items/${itemId}/decision`, "owner1", { decision: "approved" }),
        call("POST", `/api/request-items/${itemId}/decision`, "admin1", { decision: "approved" }),
      ]);
      expect([r1.status, r2.status].sort()).toEqual([200, 409]);
      const loserRes = r1.status === 409 ? r1 : r2;
      const winnerName = r1.status === 200 ? "Dmitry Owner" : "Elena Admin";
      expect(errorEnvelopeSchema.parse(loserRes.body).details).toMatchObject({
        reason: "already_decided",
        person: winnerName,
      });

      const outsiderRead = await call("GET", `/api/requests/${reqDetail.id}`, "user2");
      expect(outsiderRead.status).toBe(403);

      const outsiderDecided = await call("POST", `/api/request-items/${itemId}/decision`, "user2", {
        decision: "approved",
      });
      expect(outsiderDecided.status).toBe(403);
      expect(errorEnvelopeSchema.parse(outsiderDecided.body).details).not.toHaveProperty("person");
    } finally {
      currentRevision = (
        await updateAdminSettings(
          db,
          actors.admin1 ?? null,
          {
            settings: {
              requestVisibility: initial.settings.requestVisibility,
              approvals: { standardMode: initial.settings.approvals.standardMode },
            },
            revision: currentRevision,
          },
          { clock },
        )
      ).revision;
    }
  });

  it("persists the owner auto-approval flag through the admin settings API", async () => {
    const before = await call("GET", "/api/admin/settings", "admin1");
    const initial = adminSettingsResponseSchema.parse(before.body);
    expect(initial.settings.approvals.autoApproveOwnerRequests).toBe(false);
    const save = await call("PUT", "/api/admin/settings", "admin1", {
      revision: initial.revision,
      settings: { approvals: { autoApproveOwnerRequests: true } },
    });
    expect(save.status).toBe(200);
    const updated = updateAdminSettingsResponseSchema.parse(save.body);
    expect(updated.revision).toBe(initial.revision + 1);
    expect(updated.settings.approvals).toEqual({
      ...initial.settings.approvals,
      autoApproveOwnerRequests: true,
    });
    const after = await call("GET", "/api/admin/settings", "admin1");
    expect(adminSettingsResponseSchema.parse(after.body).settings.approvals).toEqual(
      updated.settings.approvals,
    );
    const reset = await call("PUT", "/api/admin/settings", "admin1", {
      revision: updated.revision,
      settings: { approvals: { autoApproveOwnerRequests: false } },
    });
    expect(reset.status).toBe(200);
    expect(updateAdminSettingsResponseSchema.parse(reset.body).settings.approvals).toEqual(
      initial.settings.approvals,
    );
  });

  it.each([
    { name: "setting off", enabled: false, ownership: "system" },
    { name: "system owner", enabled: true, ownership: "system", auto: true },
    { name: "access owner", enabled: true, ownership: "access", auto: true },
    { name: "privileged access", enabled: true, ownership: "system", privileged: true },
    { name: "request for self", enabled: true, ownership: "system", self: true },
    { name: "different system", enabled: true, ownership: "none" },
    { name: "two steps", enabled: true, ownership: "system", auto: true, twoSteps: true },
  ])("applies owner request auto-approval: $name", async (scenario) => {
    const slug = scenario.name.replaceAll(" ", "-");
    const ownerId = String(actors.owner1?.personId);
    const system = await db
      .insertInto("target_system")
      .values({ code: slug, name: scenario.name, connector_type: "keycloak", mark: 1 })
      .returning("id")
      .executeTakeFirstOrThrow();
    const entitlement = await db
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: slug,
        name: scenario.name,
        external_ref: JSON.stringify({ object: `/${slug}` }),
        approval_class: scenario.privileged ? "privileged" : "standard",
        is_requestable: true,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    if (scenario.ownership === "system") {
      await db
        .insertInto("system_owner")
        .values({ system_id: system.id, person_id: ownerId })
        .execute();
    }
    if (scenario.ownership === "access") {
      await db
        .insertInto("entitlement_owner")
        .values({ entitlement_id: entitlement.id, person_id: ownerId })
        .execute();
    }
    const value = JSON.stringify({
      standardMode: scenario.twoSteps ? "owner_then_admin" : "owner_or_admin",
      privilegedRequired: 1,
      autoApproveOwnerRequests: scenario.enabled,
    });
    await db
      .insertInto("setting")
      .values({
        key: "approvals",
        value,
        updated_at: clock.now(),
        updated_by: String(actors.admin1?.personId),
      })
      .onConflict((conflict) => conflict.column("key").doUpdateSet({ value }))
      .execute();

    const created = await call("POST", "/api/requests", "owner1", {
      beneficiaryId: scenario.self ? actors.owner1?.personId : actors.user2?.personId,
      justification: "Project work",
      items: [{ entitlementId: Number(entitlement.id) }],
    });
    expect(created.status).toBe(201);
    const detail = requestDetailSchema.parse(created.body);
    const [item] = detail.items;
    if (!item) throw new Error("Missing request item");
    const final = scenario.auto && !scenario.twoSteps;
    expect(detail.status).toBe(final ? "in_progress" : "pending");
    expect(item.status).toBe(final ? "approved" : "pending");
    expect(item.decisions).toEqual(
      scenario.auto
        ? [
            expect.objectContaining({
              step: 1,
              decision: "approved",
              approver: expect.objectContaining({ id: Number(ownerId) }),
            }),
          ]
        : [],
    );
    const grant = await db
      .selectFrom("access_grant")
      .select(["id", "status"])
      .where("request_item_id", "=", String(item.id))
      .executeTakeFirst();
    const decisionPath = `/api/request-items/${item.id}/decision`;
    if (!final) {
      expect(grant).toBeUndefined();
      const ownerDecision = await call("POST", decisionPath, "owner1", { decision: "approved" });
      expect(ownerDecision.status).toBe(403);
      expect(errorEnvelopeSchema.parse(ownerDecision.body).details).toMatchObject({
        reason: "own_request",
      });
    }
    if (scenario.auto) {
      const audit = await db
        .selectFrom("audit_event")
        .select(["actor_kind", "details"])
        .where("action", "=", AUDIT_ACTION.DECISION_RECORDED)
        .where("object_type", "=", "request_item")
        .where("object_id", "=", String(item.id))
        .executeTakeFirstOrThrow();
      expect(audit).toMatchObject({
        actor_kind: "system",
        details: { reason: "owner_request_auto_approved", decision: "approved", step: 1 },
      });
    }
    if (grant) {
      expect(grant.status).toBe("pending");
      const task = await db
        .selectFrom("outbox_task")
        .select("status")
        .where("grant_id", "=", grant.id)
        .where("operation", "=", "sync_grant")
        .executeTakeFirstOrThrow();
      expect(task.status).toBe("queued");
    }
    if (scenario.twoSteps) {
      const queue = await call("GET", "/api/approvals", "admin1");
      expect(approvalsListResponseSchema.parse(queue.body).items).toContainEqual(
        expect.objectContaining({ itemId: item.id, step: 2 }),
      );
      const approved = await call("POST", decisionPath, "admin1", { decision: "approved" });
      expect(approved.status).toBe(200);
      expect(itemDecisionResponseSchema.parse(approved.body)).toMatchObject({
        step: 2,
        item: { status: "approved" },
      });
    }
  });

  describe("request participant card links", () => {
    let standardRequest: Awaited<ReturnType<typeof submitRequest>>;
    let privilegedRequest: Awaited<ReturnType<typeof submitRequest>>;
    let initial: Awaited<ReturnType<typeof getSettingsState>>;

    async function submitRequest(entitlementId: number) {
      const created = await call("POST", "/api/requests", "requester", {
        beneficiaryId: actors.recipient?.personId,
        justification: "Access for the next rotation",
        items: [{ entitlementId }],
      });
      expect(created.status).toBe(201);
      return requestDetailSchema.parse(created.body);
    }

    beforeAll(async () => {
      standardRequest = await submitRequest(stdEntId);
      privilegedRequest = await submitRequest(privEnt2Id);
      initial = await getSettingsState(db);
      await updateAdminSettings(
        db,
        actors.admin1 ?? null,
        {
          settings: { accessVisibility: "admins", approvals: { autoApproveOwnerRequests: true } },
          revision: initial.revision,
        },
        { clock },
      );
    });

    afterAll(async () => {
      if (!initial) return;
      const { revision } = await getSettingsState(db);
      await updateAdminSettings(
        db,
        actors.admin1 ?? null,
        {
          settings: {
            accessVisibility: initial.settings.accessVisibility,
            approvals: {
              autoApproveOwnerRequests: initial.settings.approvals.autoApproveOwnerRequests,
            },
          },
          revision,
        },
        { clock },
      );
    });

    const noLinkException = {
      author: { canOpenCard: false },
      beneficiary: { canOpenCard: false },
    };

    it("links both people for the current and past manual approver", async () => {
      const requestPath = `/api/requests/${standardRequest.id}`;
      const owner = "owner1";
      const expectedLinks = {
        author: { id: standardRequest.author.id, canOpenCard: true },
        beneficiary: { id: standardRequest.beneficiary.id, canOpenCard: true },
      };
      const [item] = standardRequest.items;
      if (!item) throw new Error("Missing request item");
      const queue = await call("GET", "/api/approvals", owner);
      expect(queue.status).toBe(200);
      expect(
        approvalsListResponseSchema
          .parse(queue.body)
          .items.find(({ itemId }) => itemId === item.id),
      ).toMatchObject(expectedLinks);

      const pending = await call("GET", requestPath, owner);
      expect(pending.status).toBe(200);
      expect(pending.body).toMatchObject(expectedLinks);
      expect(pending.body).not.toHaveProperty("items.0.timeline.0.actor.canOpenCard");

      const decision = await call("POST", `/api/request-items/${item.id}/decision`, owner, {
        decision: "rejected",
        comment: "The requester should use a narrower access.",
      });
      expect(decision.status).toBe(200);

      const closed = await call("GET", requestPath, owner);
      expect(closed.status).toBe(200);
      expect(closed.body).toMatchObject(expectedLinks);

      const decided = await call("GET", "/api/approvals/decided", owner);
      expect(decided.status).toBe(200);
      expect(
        approvalsDecidedResponseSchema
          .parse(decided.body)
          .items.find((entry) => entry.item.itemId === item.id)?.item,
      ).toMatchObject(expectedLinks);
    });

    it("keeps cards readable and omits the link exception for outsiders and unrelated owners", async () => {
      for (const { id } of [standardRequest.author, standardRequest.beneficiary]) {
        const response = await call("GET", `/api/people/${id}`, "user3");
        expect(response.status).toBe(200);
        expect(personCardSchema.parse(response.body)).toMatchObject({
          person: { id },
          accessVisible: false,
          grants: [],
        });
      }

      for (const [requestId, viewer] of [
        [standardRequest.id, "user3"],
        [privilegedRequest.id, "owner1"],
      ] as const) {
        const response = await call("GET", `/api/requests/${requestId}`, viewer);
        expect(response.status).toBe(200);
        expect(requestDetailSchema.parse(response.body)).toMatchObject(noLinkException);
      }
    });

    it("does not grant the link exception for an automatic owner approval", async () => {
      const created = await call("POST", "/api/requests", "owner1", {
        beneficiaryId: actors.requester?.personId,
        justification: "Cover the next rotation",
        items: [{ entitlementId: stdEntId }],
      });
      expect(created.status).toBe(201);
      const request = requestDetailSchema.parse(created.body);
      const [item] = request.items;
      if (!item) throw new Error("Missing request item");
      expect(item.decisions).toMatchObject([
        { decision: "approved", approver: { id: request.author.id } },
      ]);

      const detail = await call("GET", `/api/requests/${request.id}`, "owner1");
      expect(detail.status).toBe(200);
      expect(detail.body).toMatchObject(noLinkException);

      const decided = await call("GET", "/api/approvals/decided", "owner1");
      expect(decided.status).toBe(200);
      expect(
        approvalsDecidedResponseSchema
          .parse(decided.body)
          .items.find((entry) => entry.item.itemId === item.id)?.item,
      ).toMatchObject(noLinkException);
    });

    it("does not need the link exception for admins in any approval view", async () => {
      const [item] = privilegedRequest.items;
      if (!item) throw new Error("Missing request item");
      const admin = "admin1";

      const queue = await call("GET", "/api/approvals", admin);
      expect(queue.status).toBe(200);
      expect(
        approvalsListResponseSchema
          .parse(queue.body)
          .items.find(({ itemId }) => itemId === item.id),
      ).toMatchObject(noLinkException);

      const detail = await call("GET", `/api/requests/${privilegedRequest.id}`, admin);
      expect(detail.status).toBe(200);
      expect(detail.body).toMatchObject(noLinkException);

      const decision = await call("POST", `/api/request-items/${item.id}/decision`, admin, {
        decision: "rejected",
        comment: "The privileged role requires security clearance.",
      });
      expect(decision.status).toBe(200);

      const decided = await call("GET", "/api/approvals/decided", admin);
      expect(decided.status).toBe(200);
      expect(
        approvalsDecidedResponseSchema
          .parse(decided.body)
          .items.find((entry) => entry.item.itemId === item.id)?.item,
      ).toMatchObject(noLinkException);
    });
  });

  describe("item owners override system owners (#109)", () => {
    let overrideSystemId: string;
    let overrideEntId: number;
    let initialSettings: Awaited<ReturnType<typeof getSettingsState>>;

    async function seedLocalActor(key: string, login: string, fullName: string) {
      const person = await db
        .insertInto("person")
        .values({
          login,
          full_name: fullName,
          email: `${login}@example.com`,
          kind: "employee",
          status: "active",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const userId = `api-appr-${key}`;
      await db
        .insertInto("auth_user")
        .values({
          id: userId,
          name: fullName,
          email: `${login}@example.com`,
          role: "user",
          person_id: person.id,
          locale: "en",
        })
        .execute();
      actors[key] = {
        kind: "user",
        userId,
        personId: Number(person.id),
        login,
        role: "user",
        locale: "en",
      };
    }

    beforeAll(async () => {
      await seedLocalActor("sysOwner109", "api.appr.sysowner109", "Sergei SystemOwner");
      await seedLocalActor("itemOwner109", "api.appr.itemowner109", "Irina ItemOwner");
      await seedLocalActor("holder109", "api.appr.holder109", "Pavel Holder");

      const system = await db
        .insertInto("target_system")
        .values({ code: "keycloak-109", name: "Keycloak 109", connector_type: "keycloak", mark: 5 })
        .returning("id")
        .executeTakeFirstOrThrow();
      overrideSystemId = system.id;

      const ent = await db
        .insertInto("entitlement")
        .values({
          system_id: overrideSystemId,
          code: "kc-109-override",
          name: "Keycloak 109 Override",
          external_ref: JSON.stringify({ object: "/kc-109-override" }),
          approval_class: "standard",
          is_requestable: true,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      overrideEntId = Number(ent.id);

      const sysRes = await call("PUT", "/api/admin/systems/keycloak-109/owners", "admin1", {
        personIds: [actors.sysOwner109?.personId],
      });
      expect(sysRes.status).toBe(200);

      initialSettings = await getSettingsState(db);
    });

    afterAll(async () => {
      if (!initialSettings) return;
      const { revision } = await getSettingsState(db);
      await updateAdminSettings(
        db,
        actors.admin1 ?? null,
        {
          settings: {
            accessVisibility: initialSettings.settings.accessVisibility,
            requestVisibility: initialSettings.settings.requestVisibility,
            approvals: initialSettings.settings.approvals,
          },
          revision,
        },
        { clock },
      );
    });

    it("overrides system owners on primary pool, falls back when item owners are unavailable, keeps oversight visibility, and recalculates dynamically", async () => {
      const rev0 = (await getSettingsState(db)).revision;
      await updateAdminSettings(
        db,
        actors.admin1 ?? null,
        {
          settings: {
            accessVisibility: "owners_admins",
            requestVisibility: "participants",
            approvals: { standardMode: "owner_only", autoApproveOwnerRequests: true },
          },
          revision: rev0,
        },
        { clock },
      );

      // Seed an active grant so oversight visibility on holders and person card can be verified
      await db
        .insertInto("access_grant")
        .values({
          person_id: String(actors.holder109?.personId),
          entitlement_id: String(overrideEntId),
          origin: "import",
          status: "active",
          valid_from: clock.now(),
        })
        .execute();

      // 1) Item starts with NO item owners -> system owner is in primary pool
      const created = await call("POST", "/api/requests", "user1", {
        justification: "Need override test access",
        items: [{ entitlementId: overrideEntId, perpetual: true }],
      });
      expect(created.status).toBe(201);
      const req1 = requestDetailSchema.parse(created.body);
      const item1Id = req1.items[0]?.id ?? 0;

      const sysQueueBefore = approvalsListResponseSchema.parse(
        (await call("GET", "/api/approvals?limit=100", "sysOwner109")).body,
      );
      expect(sysQueueBefore.items.some((entry) => entry.itemId === item1Id)).toBe(true);

      // 2) Add item owner via HTTP -> pending pool drops system owner and includes only item owner
      const setItemOwnerRes = await call(
        "PUT",
        `/api/admin/entitlements/${overrideEntId}/owners`,
        "admin1",
        { personIds: [actors.itemOwner109?.personId] },
      );
      expect(setItemOwnerRes.status).toBe(200);
      expect(entitlementOwnersResponseSchema.parse(setItemOwnerRes.body).owners).toHaveLength(2);

      const sysQueueAfterAdd = approvalsListResponseSchema.parse(
        (await call("GET", "/api/approvals?limit=100", "sysOwner109")).body,
      );
      expect(sysQueueAfterAdd.items.some((entry) => entry.itemId === item1Id)).toBe(false);

      const itemOwnerQueue = approvalsListResponseSchema.parse(
        (await call("GET", "/api/approvals?limit=100", "itemOwner109")).body,
      );
      expect(itemOwnerQueue.items.some((entry) => entry.itemId === item1Id)).toBe(true);

      const sysDeny = await call("POST", `/api/request-items/${item1Id}/decision`, "sysOwner109", {
        decision: "approved",
      });
      expect(sysDeny.status).toBe(403);
      expect(errorEnvelopeSchema.parse(sysDeny.body).details).toMatchObject({
        reason: "not_eligible",
      });

      // Auto-approval for owner requests: system owner submitting for another person does NOT auto-approve when item owners exist
      // (Use requestVisibility: "all" briefly so non-admin sysOwner109 can request for user3, then restore "participants")
      const revAutoVis = (await getSettingsState(db)).revision;
      await updateAdminSettings(
        db,
        actors.admin1 ?? null,
        { settings: { requestVisibility: "all" }, revision: revAutoVis },
        { clock },
      );
      const sysOwnerSubmitted = await call("POST", "/api/requests", "sysOwner109", {
        beneficiaryId: actors.user3?.personId,
        justification: "System owner requesting item with item owner",
        items: [{ entitlementId: overrideEntId, perpetual: true }],
      });
      expect(sysOwnerSubmitted.status).toBe(201);
      const sysReqParsed = requestDetailSchema.parse(sysOwnerSubmitted.body);
      expect(sysReqParsed.status).toBe("pending");
      expect(sysReqParsed.items[0]?.status).toBe("pending");
      expect(sysReqParsed.items[0]?.decisions).toEqual([]);
      const revRestoreVis = (await getSettingsState(db)).revision;
      await updateAdminSettings(
        db,
        actors.admin1 ?? null,
        { settings: { requestVisibility: "participants" }, revision: revRestoreVis },
        { clock },
      );

      // 3) Oversight visibility: even while overridden on primary pool under restricted visibility,
      // system owner can still read the request, catalog card, admin catalog, holders, and person card
      const reqOversight = await call("GET", `/api/requests/${req1.id}`, "sysOwner109");
      expect(reqOversight.status).toBe(200);
      const reqOversightParsed = requestDetailSchema.parse(reqOversight.body);
      expect(reqOversightParsed.items[0]?.canDecide).toBe(false);
      expect(reqOversightParsed.author.canOpenCard).toBe(false);
      expect(reqOversightParsed.items[0]?.currentApprovers).toMatchObject({
        kind: "owners",
        people: [{ id: actors.itemOwner109?.personId }],
      });

      const catalogCardRes = await call("GET", `/api/catalog/${overrideEntId}`, "sysOwner109");
      expect(catalogCardRes.status).toBe(200);
      expect(catalogDetailSchema.parse(catalogCardRes.body).effectiveMode).toBeDefined();

      const adminCatalogRes = await call("GET", "/api/admin/catalog?limit=100", "sysOwner109");
      expect(adminCatalogRes.status).toBe(200);
      expect(
        adminCatalogListResponseSchema
          .parse(adminCatalogRes.body)
          .items.some((entry) => entry.id === overrideEntId),
      ).toBe(true);

      const holdersRes = await call(
        "GET",
        `/api/entitlements/${overrideEntId}/holders`,
        "sysOwner109",
      );
      expect(holdersRes.status).toBe(200);
      expect(
        entitlementHoldersResponseSchema
          .parse(holdersRes.body)
          .items.some((entry) => entry.person.id === actors.holder109?.personId),
      ).toBe(true);

      const holderCardRes = await call(
        "GET",
        `/api/people/${actors.holder109?.personId}`,
        "sysOwner109",
      );
      expect(holderCardRes.status).toBe(200);
      const holderCard = personCardSchema.parse(holderCardRes.body);
      expect(holderCard.accessVisible).toBe(true);
      expect(holderCard.grants.some((g) => g.entitlement.id === overrideEntId)).toBe(true);

      // 4) Fallback when sole item owner is excluded (item owner is requester) -> falls back to system owner before admins
      const rev1 = (await getSettingsState(db)).revision;
      await updateAdminSettings(
        db,
        actors.admin1 ?? null,
        {
          settings: { approvals: { standardMode: "owner_only", autoApproveOwnerRequests: false } },
          revision: rev1,
        },
        { clock },
      );

      const itemOwnerSelfReq = await call("POST", "/api/requests", "itemOwner109", {
        justification: "Item owner requesting for self",
        items: [{ entitlementId: overrideEntId, perpetual: true }],
      });
      expect(itemOwnerSelfReq.status).toBe(201);
      const fallbackReq = requestDetailSchema.parse(itemOwnerSelfReq.body);
      const fallbackItemId = fallbackReq.items[0]?.id ?? 0;
      const fallbackDetailRes = await call("GET", `/api/requests/${fallbackReq.id}`, "sysOwner109");
      expect(fallbackDetailRes.status).toBe(200);
      const fallbackDetail = requestDetailSchema.parse(fallbackDetailRes.body);
      expect(fallbackDetail.items[0]?.canDecide).toBe(true);
      expect(fallbackDetail.items[0]?.currentApprovers).toMatchObject({
        kind: "owners",
        people: [{ id: actors.sysOwner109?.personId }],
        escalationReason: "no_other_owner",
      });

      const adminFallbackDeny = await call(
        "POST",
        `/api/request-items/${fallbackItemId}/decision`,
        "admin1",
        { decision: "approved" },
      );
      expect(adminFallbackDeny.status).toBe(403);

      const sysFallbackApprove = await call(
        "POST",
        `/api/request-items/${fallbackItemId}/decision`,
        "sysOwner109",
        { decision: "approved" },
      );
      expect(sysFallbackApprove.status).toBe(200);
      expect(itemDecisionResponseSchema.parse(sysFallbackApprove.body).item.status).toBe(
        "approved",
      );

      // 5) Remove item owner dynamically via HTTP -> pending item1Id restores system owner and allows approval
      const clearItemOwnersRes = await call(
        "PUT",
        `/api/admin/entitlements/${overrideEntId}/owners`,
        "admin1",
        { personIds: [] },
      );
      expect(clearItemOwnersRes.status).toBe(200);

      const sysQueueRestored = approvalsListResponseSchema.parse(
        (await call("GET", "/api/approvals?limit=100", "sysOwner109")).body,
      );
      expect(sysQueueRestored.items.some((entry) => entry.itemId === item1Id)).toBe(true);

      const sysApproveRestored = await call(
        "POST",
        `/api/request-items/${item1Id}/decision`,
        "sysOwner109",
        { decision: "approved" },
      );
      expect(sysApproveRestored.status).toBe(200);
      expect(itemDecisionResponseSchema.parse(sysApproveRestored.body).item.status).toBe(
        "approved",
      );
    });
  });
});
