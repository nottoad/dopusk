import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { loadConfig } from "@dopusk/config";
import {
  createApiBoss,
  type DopuskDatabase,
  grantAppRolePrivileges,
  migratePgBoss,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import {
  type Actor,
  AUDIT_ACTION,
  autoCancelRequests,
  cancelRequest,
  cancelRequestItem,
  createOnboarding,
  createOnboardingApprovalHook,
  createOutbox,
  createRequest,
  decideRequestItemWithExtension,
  getRequestDetail,
  listRequests,
  type RequestNotifierEvent,
  recalculateRequestStatuses,
  updateAdminSettings,
} from "../../src/index";

describe("core requests", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  const clock = new ManualClock("2026-07-01T10:00:00.000Z");

  let adminActor: Extract<Actor, { kind: "user" }>;
  let ownerActor: Extract<Actor, { kind: "user" }>;
  let user1Actor: Extract<Actor, { kind: "user" }>;
  let user2Actor: Extract<Actor, { kind: "user" }>;
  let user3Actor: Extract<Actor, { kind: "user" }>;
  let pendingPersonId: number;
  let disabledPersonId: number;

  let stdEntitlementId: number;
  let stdFixedEntitlementId: number;
  let privEntitlementId: number;
  let retiredEntitlementId: number;
  let unrequestableEntitlementId: number;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;

    const system = await db
      .insertInto("target_system")
      .values({ code: "keycloak", name: "Keycloak", connector_type: "keycloak", mark: 1 })
      .returning("id")
      .executeTakeFirstOrThrow();

    const seedPerson = async (
      login: string,
      fullName: string,
      status: "active" | "pending" | "disabled" = "active",
    ) =>
      Number(
        (
          await db
            .insertInto("person")
            .values({
              login,
              full_name: fullName,
              email: `${login}@example.com`,
              kind: "employee",
              status,
              ...(status === "disabled" ? { disabled_at: clock.now() } : {}),
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id,
      );

    const adminId = await seedPerson("req.admin", "Admin Person");
    const ownerId = await seedPerson("req.owner", "Owner Person");
    const u1Id = await seedPerson("req.user1", "User One");
    const u2Id = await seedPerson("req.user2", "User Two");
    const u3Id = await seedPerson("req.user3", "User Three");
    pendingPersonId = await seedPerson("req.pending", "Pending Person", "pending");
    disabledPersonId = await seedPerson("req.disabled", "Disabled Person", "disabled");

    adminActor = {
      kind: "user",
      userId: "u-req-admin",
      personId: adminId,
      login: "req.admin",
      role: "admin",
      locale: "en",
    };
    ownerActor = {
      kind: "user",
      userId: "u-req-owner",
      personId: ownerId,
      login: "req.owner",
      role: "user",
      locale: "en",
    };
    user1Actor = {
      kind: "user",
      userId: "u-req-u1",
      personId: u1Id,
      login: "req.user1",
      role: "user",
      locale: "en",
    };
    user2Actor = {
      kind: "user",
      userId: "u-req-u2",
      personId: u2Id,
      login: "req.user2",
      role: "user",
      locale: "en",
    };
    user3Actor = {
      kind: "user",
      userId: "u-req-u3",
      personId: u3Id,
      login: "req.user3",
      role: "user",
      locale: "en",
    };

    const seedEnt = async (values: {
      code: string;
      name: string;
      approvalClass?: "standard" | "privileged";
      termPolicy?: "class" | "fixed" | "perpetual";
      defaultTermDays?: number;
      maxTermDays?: number;
      isRequestable?: boolean;
      retired?: boolean;
    }) =>
      Number(
        (
          await db
            .insertInto("entitlement")
            .values({
              system_id: system.id,
              code: values.code,
              name: values.name,
              external_ref: JSON.stringify({ object: `/${values.code}` }),
              approval_class: values.approvalClass ?? "standard",
              term_policy: values.termPolicy ?? "class",
              default_term_days: values.defaultTermDays ?? null,
              max_term_days: values.maxTermDays ?? null,
              is_requestable: values.isRequestable ?? true,
              ...(values.retired ? { retired_at: clock.now() } : {}),
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id,
      );

    stdEntitlementId = await seedEnt({ code: "std-open", name: "Standard Open" });
    stdFixedEntitlementId = await seedEnt({
      code: "std-fixed",
      name: "Standard Fixed",
      termPolicy: "fixed",
      defaultTermDays: 7,
      maxTermDays: 20,
    });
    privEntitlementId = await seedEnt({
      code: "priv-ops",
      name: "Privileged Ops",
      approvalClass: "privileged",
    });
    retiredEntitlementId = await seedEnt({
      code: "retired-ent",
      name: "Retired Access",
      retired: true,
    });
    unrequestableEntitlementId = await seedEnt({
      code: "draft-ent",
      name: "Draft Access",
      isRequestable: false,
    });

    await db
      .insertInto("entitlement_owner")
      .values({ entitlement_id: String(stdEntitlementId), person_id: String(ownerId) })
      .execute();
    await db
      .insertInto("entitlement_owner")
      .values({ entitlement_id: String(privEntitlementId), person_id: String(ownerId) })
      .execute();
  }, 120_000);

  afterAll(async () => {
    await testDb?.stop();
  }, 60_000);

  it("rolls back the entire multi-item request when a later item fails validation or conflict", async () => {
    const events: RequestNotifierEvent[] = [];
    const beforeCount = Number(
      (
        await db
          .selectFrom("request")
          .select((eb) => eb.fn.countAll<string>().as("cnt"))
          .executeTakeFirstOrThrow()
      ).cnt,
    );

    await expect(
      createRequest(
        db,
        user1Actor,
        {
          justification: "Need three items",
          items: [
            { entitlementId: stdEntitlementId, perpetual: true },
            { entitlementId: stdFixedEntitlementId },
            { entitlementId: retiredEntitlementId, perpetual: true },
          ],
        },
        { clock, notify: async (_trx, ev) => events.push(ev) },
      ),
    ).rejects.toMatchObject({
      code: "validation",
      details: { issues: [{ path: "items.2.entitlementId", message: "not_requestable" }] },
    });

    await expect(
      createRequest(
        db,
        user1Actor,
        {
          justification: "Need unrequestable",
          items: [
            { entitlementId: stdEntitlementId, perpetual: true },
            { entitlementId: unrequestableEntitlementId, perpetual: true },
          ],
        },
        { clock, notify: async (_trx, ev) => events.push(ev) },
      ),
    ).rejects.toMatchObject({
      code: "validation",
      details: { issues: [{ path: "items.1.entitlementId", message: "not_requestable" }] },
    });

    const afterCount = Number(
      (
        await db
          .selectFrom("request")
          .select((eb) => eb.fn.countAll<string>().as("cnt"))
          .executeTakeFirstOrThrow()
      ).cnt,
    );
    expect(afterCount).toBe(beforeCount);
    expect(events).toHaveLength(0);
  });

  it("computes stepsTotal for owner_then_admin and uses requester full_name in notifications", async () => {
    await updateAdminSettings(
      db,
      adminActor,
      { settings: { approvals: { standardMode: "owner_then_admin" } }, revision: 1 },
      { clock },
    );

    const events: RequestNotifierEvent[] = [];
    const created = await createRequest(
      db,
      user1Actor,
      {
        beneficiaryId: user2Actor.kind === "user" ? user2Actor.personId : undefined,
        justification: "Project work",
        items: [{ entitlementId: stdEntitlementId, perpetual: true }],
      },
      { clock, notify: async (_trx, ev) => events.push(ev) },
    );

    expect(created.items[0]?.stepsTotal).toBe(2);
    expect(created.items[0]?.entitlement.approvalsRequired).toBe(2);
    expect(events).toHaveLength(3);
    // Step 1 of owner_then_admin belongs to the owners; the admin joins at step 2.
    expect(events[0]).toMatchObject({
      event: "request.awaiting_approval",
      recipients: [ownerActor.kind === "user" ? ownerActor.personId : 0],
      payload: {
        requestId: created.id,
        resource: "Standard Open",
        requesterName: "User One",
        step: 1,
        totalSteps: 2,
      },
    });
    expect(events[1]).toMatchObject({
      event: "request.submitted",
      recipients: [user1Actor.kind === "user" ? user1Actor.personId : 0],
      payload: {
        requestId: created.id,
        resources: ["Standard Open"],
        beneficiaryName: "User Two",
      },
    });
    expect(events[2]).toMatchObject({
      event: "request.for_recipient",
      recipientId: user2Actor.kind === "user" ? user2Actor.personId : 0,
      recipients: [user2Actor.kind === "user" ? user2Actor.personId : 0],
      payload: {
        requestId: created.id,
        resource: "Standard Open",
        requesterName: "User One",
      },
    });

    // Reset standardMode back to default
    await updateAdminSettings(
      db,
      adminActor,
      { settings: { approvals: { standardMode: "owner_or_admin" } }, revision: 2 },
      { clock },
    );
  });

  it("auto-cancels undecided requests older than N days with auto_cancel_timeout and skips when N = 0", async () => {
    const events: RequestNotifierEvent[] = [];
    const req1 = await createRequest(
      db,
      user1Actor,
      {
        justification: "Old request",
        items: [{ entitlementId: stdFixedEntitlementId }],
      },
      { clock, notify: async () => {} },
    );
    const req2 = await createRequest(
      db,
      user3Actor,
      {
        justification: "Decided request",
        items: [{ entitlementId: stdFixedEntitlementId }],
      },
      { clock, notify: async () => {} },
    );

    // Add a step-1 approval to req2 so it should not be auto-cancelled
    await db
      .insertInto("approval")
      .values({
        request_item_id: String(req2.items[0]?.id ?? 0),
        step: 1,
        approver_id: String(adminActor.kind === "user" ? adminActor.personId : 0),
        decision: "approved",
        decided_at: clock.now(),
      })
      .execute();

    // Advance 10 days (< 14 default): nothing cancelled
    clock.advanceBy(10 * 24 * 60 * 60 * 1000);
    expect(
      await autoCancelRequests(db, { clock, notify: async (_trx, ev) => events.push(ev) }),
    ).toBe(0);

    // Advance 5 more days (15 days >= 14), but set autoCancelDays = 0: disabled
    clock.advanceBy(5 * 24 * 60 * 60 * 1000);
    await updateAdminSettings(
      db,
      adminActor,
      { settings: { autoCancelDays: 0 }, revision: 3 },
      { clock },
    );
    expect(
      await autoCancelRequests(db, { clock, notify: async (_trx, ev) => events.push(ev) }),
    ).toBe(0);

    // Set autoCancelDays = 14: req1 (and earlier req from user1->user2) are cancelled once; req2 stays
    await updateAdminSettings(
      db,
      adminActor,
      { settings: { autoCancelDays: 14 }, revision: 4 },
      { clock },
    );
    const cancelledCount = await autoCancelRequests(db, {
      clock,
      notify: async (_trx, ev) => events.push(ev),
    });
    expect(cancelledCount).toBe(2);
    expect(
      await autoCancelRequests(db, { clock, notify: async (_trx, ev) => events.push(ev) }),
    ).toBe(0);

    const detail1 = await getRequestDetail(db, user1Actor, req1.id, "keycloak");
    expect(detail1.status).toBe("cancelled");
    expect(detail1.closedAt).toBe(clock.now().toISOString());
    expect(detail1.items[0]?.status).toBe("cancelled");
    expect(detail1.items[0]?.cancelReason).toBe("auto_cancel_timeout");

    const dbRow = await db
      .selectFrom("request_item")
      .select(["status", "cancel_reason"])
      .where("id", "=", String(req1.items[0]?.id ?? 0))
      .executeTakeFirstOrThrow();
    expect(dbRow).toEqual({ status: "cancelled", cancel_reason: "auto_cancel_timeout" });

    const autoNotif = events.find(
      (e) => e.event === "request.auto_cancelled" && e.payload.requestId === req1.id,
    );
    expect(autoNotif).toMatchObject({
      event: "request.auto_cancelled",
      recipientId: user1Actor.kind === "user" ? user1Actor.personId : 0,
      recipients: [user1Actor.kind === "user" ? user1Actor.personId : 0],
      payload: {
        requestId: req1.id,
        requesterName: "User One",
        days: 14,
      },
    });

    const audits = await sql<{ action: string; details: Record<string, unknown> }>`
      SELECT action, details FROM audit_event
      WHERE object_type = 'request' AND object_id = ${String(req1.id)}::bigint
      ORDER BY id
    `.execute(db);
    expect(audits.rows.map((r) => r.action)).toContain(AUDIT_ACTION.REQUEST_AUTO_CANCELLED);

    const detail2 = await getRequestDetail(db, user3Actor, req2.id, "keycloak");
    expect(detail2.status).toBe("pending");
  });

  it("enforces requestVisibility, recipient status validation, and item cancellation reasons", async () => {
    const req = await createRequest(
      db,
      user1Actor,
      {
        beneficiaryId: user2Actor.kind === "user" ? user2Actor.personId : undefined,
        justification: "Multi item",
        items: [
          { entitlementId: stdEntitlementId, perpetual: true },
          { entitlementId: privEntitlementId },
        ],
      },
      { clock, notify: async () => {} },
    );

    const item1 = await cancelRequestItem(
      db,
      user1Actor,
      req.items[0]?.id ?? 0,
      { comment: "No longer needed" },
      { clock, notify: async () => {} },
    );
    expect(item1.status).toBe("cancelled");
    expect(item1.cancelReason).toBe("author_cancelled");

    const afterItemCancel = await getRequestDetail(db, user1Actor, req.id, "keycloak");
    expect(afterItemCancel.status).toBe("pending");
    expect(afterItemCancel.items[1]?.status).toBe("pending");

    // Recipient cannot cancel the request or an item
    await expect(
      cancelRequest(db, user2Actor, req.id, {}, { clock, notify: async () => {} }),
    ).rejects.toMatchObject({ code: "forbidden", details: { reason: "author_only" } });
    await expect(
      cancelRequestItem(
        db,
        user2Actor,
        req.items[1]?.id ?? 0,
        {},
        { clock, notify: async () => {} },
      ),
    ).rejects.toMatchObject({ code: "forbidden", details: { reason: "author_only" } });

    // Inactive/pending recipients are rejected with validation
    for (const badId of [pendingPersonId, disabledPersonId, 999999]) {
      await expect(
        createRequest(
          db,
          adminActor,
          {
            beneficiaryId: badId,
            justification: "Bad recipient",
            items: [{ entitlementId: stdEntitlementId, perpetual: true }],
          },
          { clock, notify: async () => {} },
        ),
      ).rejects.toMatchObject({
        code: "validation",
        details: { issues: [{ path: "beneficiaryId" }] },
      });
    }

    // Participants visibility: owner of standard item sees it, user3 does not
    await updateAdminSettings(
      db,
      adminActor,
      { settings: { requestVisibility: "participants" }, revision: 5 },
      { clock },
    );
    expect((await getRequestDetail(db, ownerActor, req.id, "keycloak")).id).toBe(req.id);
    await expect(getRequestDetail(db, user3Actor, req.id, "keycloak")).rejects.toMatchObject({
      code: "forbidden",
      details: { reason: "visibility" },
    });
    await expect(listRequests(db, user3Actor, { scope: "all" })).rejects.toMatchObject({
      code: "forbidden",
      details: { reason: "visibility" },
    });
    expect((await listRequests(db, user3Actor, { scope: "mine" })).items.length).toBeGreaterThan(0);

    const cancelledReq = await cancelRequest(
      db,
      user1Actor,
      req.id,
      { comment: "No longer needed" },
      { clock, notify: async () => {} },
    );
    expect(cancelledReq.status).toBe("cancelled");
    expect(cancelledReq.items[1]?.status).toBe("cancelled");
    expect(cancelledReq.items[1]?.cancelReason).toBe("author_cancelled");
    const cancelAudits = await sql<{ action: string; details: Record<string, unknown> }>`
      SELECT action, details FROM audit_event
      WHERE object_type = 'request' AND object_id = ${String(req.id)}::bigint
      ORDER BY id
    `.execute(db);
    expect(cancelAudits.rows).toContainEqual({
      action: AUDIT_ACTION.REQUEST_CANCELLED,
      details: expect.objectContaining({
        reason: "author_cancelled",
        personName: "User Two",
        itemIds: [req.items[1]?.id],
        comment: "No longer needed",
      }),
    });
  });

  it("scopes onboarding request status and accountStep to the sign-in system in a multi-system setup", async () => {
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);
    const boss = createApiBoss(testDb.appUrl);
    await boss.start();
    const outbox = createOutbox({ boss });

    try {
      const config = loadConfig(
        {
          DOPUSK_ENV: "test",
          DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
          DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
          DOPUSK_DATABASE_URL: testDb.appUrl,
          DOPUSK_AUTH_SECRET: "core-req-multi-session-secret-32b",
          DOPUSK_OIDC_CLIENT_SECRET: "core-req-multi-oidc-secret-value",
        },
        {
          profile: "api",
          yaml: `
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
      clientSecret: KC_REQ_TEST_SECRET
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://git.example.com
    secrets:
      token: GL_REQ_TEST_SECRET
`,
        },
      );

      const kcSystem = await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "keycloak")
        .executeTakeFirstOrThrow();
      const glSystem = await db
        .insertInto("target_system")
        .values({ code: "gitlab", name: "GitLab", connector_type: "gitlab", mark: 2 })
        .returning("id")
        .executeTakeFirstOrThrow();

      const glEntId = Number(
        (
          await db
            .insertInto("entitlement")
            .values({
              system_id: glSystem.id,
              code: "gl-core-grp",
              name: "GitLab Core Group",
              external_ref: JSON.stringify({ object: "platform/core" }),
              approval_class: "standard",
              term_policy: "class",
              is_requestable: true,
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id,
      );
      await db
        .insertInto("entitlement_owner")
        .values({ entitlement_id: String(glEntId), person_id: String(ownerActor.personId) })
        .execute();

      const approvalOptions = {
        clock,
        outbox,
        notify: async () => {},
        onOnboardingFirstItemApproved: createOnboardingApprovalHook({ config, outbox }),
      };

      // Case 1: Keycloak ensure_account failed, later GitLab ensure_account is queued.
      const req1 = await createOnboarding(
        db,
        adminActor,
        {
          login: "multi.case1",
          fullName: "Multi Case One",
          email: "multi.case1@example.com",
          kind: "employee",
          justification: "Two-system failure isolation",
          items: [
            { entitlementId: glEntId, perpetual: true },
            { entitlementId: stdEntitlementId, perpetual: true },
          ],
        },
        { config, clock, notify: async () => {} },
      );

      const req1GlItem = req1.items.find((item) => item.entitlement.id === glEntId);
      if (!req1GlItem) throw new Error("Missing GitLab item in req1");
      await decideRequestItemWithExtension(
        db,
        ownerActor,
        req1GlItem.id,
        { decision: "approved" },
        approvalOptions,
        async () => {},
      );

      const kcTask1 = await db
        .selectFrom("outbox_task")
        .select("id")
        .where("operation", "=", "ensure_account")
        .where("person_id", "=", String(req1.beneficiary.id))
        .where("system_id", "=", kcSystem.id)
        .executeTakeFirstOrThrow();

      await db
        .updateTable("outbox_task")
        .set({
          status: "failed",
          last_error: "SMTP not configured",
          result: { kind: "permanent", code: "mail_not_configured" },
          finished_at: clock.now(),
        })
        .where("id", "=", kcTask1.id)
        .execute();
      await db
        .updateTable("request")
        .set({ status: "failed", closed_at: null })
        .where("id", "=", String(req1.id))
        .execute();

      // Simulate sync_grant enqueuing ensure_account for GitLab after Keycloak failed.
      await db.transaction().execute((trx) =>
        outbox.enqueue(trx, {
          operation: "ensure_account",
          personId: String(req1.beneficiary.id),
          systemId: glSystem.id,
          requestedBy: null,
        }),
      );

      await db
        .transaction()
        .execute((trx) => recalculateRequestStatuses(trx, [String(req1.id)], clock.now()));

      const detail1 = await getRequestDetail(db, adminActor, req1.id, config.auth.identitySystem);
      expect(detail1.status).toBe("failed");
      expect(detail1.accountStep).toEqual({
        status: "failed",
        taskId: Number(kcTask1.id),
        error: "mail_not_configured",
      });

      // Case 2: Keycloak ensure_account is queued, later GitLab ensure_account failed (system_denied).
      const req2 = await createOnboarding(
        db,
        adminActor,
        {
          login: "multi.case2",
          fullName: "Multi Case Two",
          email: "multi.case2@example.com",
          kind: "employee",
          justification: "Two-system queued isolation",
          items: [
            { entitlementId: glEntId, perpetual: true },
            { entitlementId: stdEntitlementId, perpetual: true },
          ],
        },
        { config, clock, notify: async () => {} },
      );

      const req2GlItem = req2.items.find((item) => item.entitlement.id === glEntId);
      if (!req2GlItem) throw new Error("Missing GitLab item in req2");
      await decideRequestItemWithExtension(
        db,
        ownerActor,
        req2GlItem.id,
        { decision: "approved" },
        approvalOptions,
        async () => {},
      );

      const kcTask2 = await db
        .selectFrom("outbox_task")
        .select("id")
        .where("operation", "=", "ensure_account")
        .where("person_id", "=", String(req2.beneficiary.id))
        .where("system_id", "=", kcSystem.id)
        .executeTakeFirstOrThrow();

      const glTask2 = await db.transaction().execute((trx) =>
        outbox.enqueue(trx, {
          operation: "ensure_account",
          personId: String(req2.beneficiary.id),
          systemId: glSystem.id,
          requestedBy: null,
        }),
      );
      await db
        .updateTable("outbox_task")
        .set({
          status: "failed",
          last_error: "Account creation disabled",
          result: { kind: "permanent", code: "system_denied" },
          finished_at: clock.now(),
        })
        .where("id", "=", glTask2.id)
        .execute();

      await db
        .transaction()
        .execute((trx) => recalculateRequestStatuses(trx, [String(req2.id)], clock.now()));

      const detail2 = await getRequestDetail(db, adminActor, req2.id, config.auth.identitySystem);
      expect(detail2.status).toBe("pending");
      expect(detail2.accountStep).toEqual({
        status: "creating",
        taskId: Number(kcTask2.id),
      });

      // Case 3: When active and GitLab external_account exists with an earlier id, accountStep still picks Keycloak.
      const glCreatedAt = new Date("2026-07-01T10:01:00.000Z");
      const kcCreatedAt = new Date("2026-07-01T10:02:00.000Z");
      await db
        .insertInto("external_account")
        .values({
          system_id: glSystem.id,
          external_id: "gl-multi-case2",
          login: "multi.case2",
          person_id: String(req2.beneficiary.id),
          created_by_dopusk: true,
          created_at: glCreatedAt,
        })
        .execute();
      await db
        .insertInto("external_account")
        .values({
          system_id: kcSystem.id,
          external_id: "kc-multi-case2",
          login: "multi.case2",
          person_id: String(req2.beneficiary.id),
          created_by_dopusk: true,
          created_at: kcCreatedAt,
        })
        .execute();
      await db
        .updateTable("outbox_task")
        .set({ status: "done", finished_at: kcCreatedAt })
        .where("id", "=", kcTask2.id)
        .execute();
      await db
        .updateTable("person")
        .set({ status: "active" })
        .where("id", "=", String(req2.beneficiary.id))
        .execute();

      const detail2Active = await getRequestDetail(
        db,
        adminActor,
        req2.id,
        config.auth.identitySystem,
      );
      expect(detail2Active.accountStep).toEqual({
        status: "created",
        taskId: Number(kcTask2.id),
        createdAt: kcCreatedAt.toISOString(),
      });
    } finally {
      await boss.stop().catch(() => {});
    }
  }, 60_000);
});
