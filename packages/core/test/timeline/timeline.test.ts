import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { personSummarySchema, requestDetailSchema, type TimelineStep } from "@dopusk/contract";
import type { DopuskDatabase } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import {
  type Actor,
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  audit,
  getRequestTimelineDetail,
  getSettingsState,
  updateAdminSettings,
} from "../../src/index";

describe("core request timeline", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  const clock = new ManualClock("2026-07-12T10:00:00.000Z");
  const timelineOptions = { clock, identitySystemCode: "keycloak" };

  let systemId: string;
  let admin1: Extract<Actor, { kind: "user" }>;
  let admin2: Extract<Actor, { kind: "user" }>;
  let owner1: Extract<Actor, { kind: "user" }>;
  let user1: Extract<Actor, { kind: "user" }>;
  let user2: Extract<Actor, { kind: "user" }>;
  let outsider: Extract<Actor, { kind: "user" }>;

  let stdEntId: number;
  let privEnt2Id: number;
  let otherEntId: number;
  let settingsRevision = 1;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;

    const system = await db
      .insertInto("target_system")
      .values({ code: "keycloak", name: "Keycloak", connector_type: "keycloak", mark: 1 })
      .returning("id")
      .executeTakeFirstOrThrow();
    systemId = system.id;

    const seedUser = async (
      login: string,
      fullName: string,
      role: "admin" | "user",
    ): Promise<Extract<Actor, { kind: "user" }>> => {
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
      const userId = `tl-${login}`;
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
      return {
        kind: "user",
        userId,
        personId: Number(person.id),
        login,
        role,
        locale: "en",
      };
    };

    admin1 = await seedUser("tl.admin1", "Elena Admin", "admin");
    admin2 = await seedUser("tl.admin2", "Oleg Admin", "admin");
    owner1 = await seedUser("tl.owner1", "Dmitry Owner", "user");
    user1 = await seedUser("tl.user1", "Anna Requester", "user");
    user2 = await seedUser("tl.user2", "Roman Recipient", "user");
    outsider = await seedUser("tl.outsider", "Ivan Outsider", "user");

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
    privEnt2Id = await seedEnt("prod-admin", "Production Admin", "privileged", 2);
    otherEntId = await seedEnt("vault-read", "Vault Read");

    await db
      .insertInto("entitlement_owner")
      .values([{ entitlement_id: String(stdEntId), person_id: String(owner1.personId) }])
      .execute();

    const updated = await updateAdminSettings(
      db,
      admin1,
      {
        settings: { approvals: { standardMode: "owner_or_admin", privilegedRequired: 1 } },
        revision: 1,
      },
      { clock },
    );
    settingsRevision = updated.revision;
  }, 120_000);

  afterAll(async () => {
    await testDb?.stop();
  }, 60_000);

  it("shows pending approver pool, 2-step approval progress, and grant timestamps", async () => {
    const submittedAt = new Date("2026-07-12T10:00:00.000Z");
    const req = await db
      .insertInto("request")
      .values({
        kind: "access",
        author_id: String(user1.personId),
        beneficiary_id: String(user2.personId),
        justification: "Observability and production admin",
        status: "pending",
        created_at: submittedAt,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const [stdItem, privItem] = await db
      .insertInto("request_item")
      .values([
        { request_id: req.id, entitlement_id: String(stdEntId), status: "pending" },
        { request_id: req.id, entitlement_id: String(privEnt2Id), status: "pending" },
      ])
      .returning("id")
      .execute();
    if (!stdItem || !privItem) {
      throw new Error("Missing seeded items");
    }

    // Before any decisions: stdItem awaits owners [owner1], privItem awaits admins [admin1, admin2] step 1 of 2
    const detailAsOwner = requestDetailSchema.parse(
      await getRequestTimelineDetail(db, owner1, Number(req.id), timelineOptions),
    );
    const stdBefore = detailAsOwner.items.find((i) => i.id === Number(stdItem.id));
    const privBefore = detailAsOwner.items.find((i) => i.id === Number(privItem.id));
    expect(stdBefore).toMatchObject({
      currentStep: 1,
      stepsTotal: 1,
      canDecide: true,
      currentApprovers: {
        kind: "owners_or_admins",
        noApprover: false,
        people: [expect.objectContaining({ id: owner1.personId, fullName: "Dmitry Owner" })],
      },
      timeline: [
        { stage: "submitted", at: submittedAt.toISOString() },
        {
          stage: "awaiting_approval",
          step: 1,
          stepsTotal: 1,
          approvers: {
            kind: "owners_or_admins",
            noApprover: false,
            people: [expect.objectContaining({ id: owner1.personId })],
          },
        },
      ],
    });
    expect(privBefore?.canDecide).toBe(false);
    expect(privBefore?.currentApprovers?.kind).toBe("admins");
    expect(privBefore?.currentApprovers?.people?.map((p) => p.id).sort()).toEqual(
      [admin1.personId, admin2.personId].sort(),
    );

    // Step 1 decision on privItem by admin1 + provision stdItem
    const step1At = new Date("2026-07-12T10:15:00.000Z");
    const stdApprovedAt = new Date("2026-07-12T10:10:00.000Z");
    const stdTaskCreatedAt = new Date("2026-07-12T10:10:01.000Z");
    const stdTaskFinishedAt = new Date("2026-07-12T10:12:00.000Z");

    await db
      .insertInto("approval")
      .values([
        {
          request_item_id: stdItem.id,
          step: 1,
          approver_id: String(owner1.personId),
          decision: "approved",
          decided_at: stdApprovedAt,
        },
        {
          request_item_id: privItem.id,
          step: 1,
          approver_id: String(admin1.personId),
          decision: "approved",
          comment: "Step 1 verified",
          decided_at: step1At,
        },
      ])
      .execute();

    const stdGrant = await db
      .insertInto("access_grant")
      .values({
        person_id: String(user2.personId),
        entitlement_id: String(stdEntId),
        request_item_id: stdItem.id,
        origin: "request",
        status: "active",
        valid_from: stdApprovedAt,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("outbox_task")
      .values({
        operation: "sync_grant",
        grant_id: stdGrant.id,
        idempotency_key: `sync_grant:${stdGrant.id}:pending:perpetual`,
        status: "done",
        created_at: stdTaskCreatedAt,
        finished_at: stdTaskFinishedAt,
      })
      .execute();

    await db.transaction().execute(async (trx) => {
      await audit(
        trx,
        { kind: "system", login: "sync_grant" },
        {
          action: AUDIT_ACTION.GRANT_ACTIVATED,
          objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
          objectId: Number(stdGrant.id),
          details: { requestItemId: Number(stdItem.id), result: "changed" },
        },
        { clock: new ManualClock(stdTaskFinishedAt.toISOString()) },
      );
    });

    await db
      .updateTable("request_item")
      .set({ status: "provisioned" })
      .where("id", "=", stdItem.id)
      .execute();

    // Check as admin1 (who decided step 1, so cannot decide step 2) and admin2 (can decide step 2)
    const detailAsAdmin1 = requestDetailSchema.parse(
      await getRequestTimelineDetail(db, admin1, Number(req.id), timelineOptions),
    );
    const detailAsAdmin2 = requestDetailSchema.parse(
      await getRequestTimelineDetail(db, admin2, Number(req.id), timelineOptions),
    );

    const stdAfter = detailAsAdmin1.items.find((i) => i.id === Number(stdItem.id));
    expect(stdAfter?.grantId).toBe(Number(stdGrant.id));
    expect(stdAfter?.canDecide).toBe(false);
    expect(stdAfter?.currentStep).toBeUndefined();
    expect(stdAfter?.timeline).toEqual([
      {
        stage: "submitted",
        at: submittedAt.toISOString(),
        actor: personSummarySchema.parse(detailAsAdmin1.author),
      },
      {
        stage: "approved",
        step: 1,
        at: stdApprovedAt.toISOString(),
        actor: expect.objectContaining({ id: owner1.personId }),
      },
      { stage: "provisioning", at: stdTaskCreatedAt.toISOString(), attempts: 0 },
      { stage: "provisioned", at: stdTaskFinishedAt.toISOString(), outcome: "changed" },
    ]);

    const privStep2ForAdmin1 = detailAsAdmin1.items.find((i) => i.id === Number(privItem.id));
    const privStep2ForAdmin2 = detailAsAdmin2.items.find((i) => i.id === Number(privItem.id));
    expect(privStep2ForAdmin1?.canDecide).toBe(false);
    expect(privStep2ForAdmin2?.canDecide).toBe(true);
    expect(privStep2ForAdmin2?.currentStep).toBe(2);
    expect(privStep2ForAdmin2?.stepsTotal).toBe(2);
    expect(privStep2ForAdmin2?.currentApprovers).toEqual({
      kind: "admins",
      noApprover: false,
      people: [expect.objectContaining({ id: admin2.personId, fullName: "Oleg Admin" })],
    });
    expect(privStep2ForAdmin2?.timeline).toEqual([
      {
        stage: "submitted",
        at: submittedAt.toISOString(),
        actor: personSummarySchema.parse(detailAsAdmin2.author),
      },
      {
        stage: "approved",
        step: 1,
        at: step1At.toISOString(),
        actor: expect.objectContaining({ id: admin1.personId }),
        comment: "Step 1 verified",
      },
      {
        stage: "awaiting_approval",
        step: 2,
        stepsTotal: 2,
        approvers: {
          kind: "admins",
          noApprover: false,
          people: [expect.objectContaining({ id: admin2.personId })],
        },
      },
    ]);
  });

  it("exposes failed reason code without technical error text and returns to provisioning on Retry", async () => {
    const createdAt = new Date("2026-07-12T11:00:00.000Z");
    const approvedAt = new Date("2026-07-12T11:05:00.000Z");
    const firstTaskCreatedAt = new Date("2026-07-12T11:05:01.000Z");
    const firstTaskFailedAt = new Date("2026-07-12T11:10:00.000Z");

    const req = await db
      .insertInto("request")
      .values({
        kind: "access",
        author_id: String(user1.personId),
        beneficiary_id: String(user2.personId),
        justification: "Needs vault read",
        status: "failed",
        created_at: createdAt,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const item = await db
      .insertInto("request_item")
      .values({
        request_id: req.id,
        entitlement_id: String(otherEntId),
        status: "failed",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("approval")
      .values({
        request_item_id: item.id,
        step: 1,
        approver_id: String(admin1.personId),
        decision: "approved",
        decided_at: approvedAt,
      })
      .execute();

    const grant = await db
      .insertInto("access_grant")
      .values({
        person_id: String(user2.personId),
        entitlement_id: String(otherEntId),
        request_item_id: item.id,
        origin: "request",
        status: "failed",
        valid_from: approvedAt,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const TECHNICAL_TEXT = "HTTP 500 Internal Server Error at connector /groups/vault-read";
    await db
      .insertInto("outbox_task")
      .values({
        operation: "sync_grant",
        grant_id: grant.id,
        idempotency_key: `sync_grant:${grant.id}:pending:perpetual`,
        status: "failed",
        attempts: 10,
        last_error: TECHNICAL_TEXT,
        result: { kind: "permanent", code: "group_missing" },
        created_at: firstTaskCreatedAt,
        finished_at: firstTaskFailedAt,
      })
      .execute();

    await db.transaction().execute(async (trx) => {
      await audit(
        trx,
        { kind: "system", login: "sync_grant" },
        {
          action: AUDIT_ACTION.GRANT_FAILED,
          objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
          objectId: Number(grant.id),
          details: { requestId: Number(req.id), reason: "group_missing" },
        },
        { clock: new ManualClock(firstTaskFailedAt.toISOString()) },
      );
    });

    const failedDetail = requestDetailSchema.parse(
      await getRequestTimelineDetail(db, user1, Number(req.id), timelineOptions),
    );
    expect(JSON.stringify(failedDetail)).not.toContain(TECHNICAL_TEXT);
    expect(failedDetail.items[0]?.grantId).toBe(Number(grant.id));
    expect(failedDetail.items[0]?.timeline).toEqual([
      {
        stage: "submitted",
        at: createdAt.toISOString(),
        actor: personSummarySchema.parse(failedDetail.author),
      },
      {
        stage: "approved",
        step: 1,
        at: approvedAt.toISOString(),
        actor: expect.objectContaining({ id: admin1.personId }),
      },
      { stage: "provisioning", at: firstTaskCreatedAt.toISOString(), attempts: 10 },
      {
        stage: "failed",
        at: firstTaskFailedAt.toISOString(),
        reason: "group_missing",
        attempts: 10,
      },
    ]);

    // Simulate admin Retry: grant -> pending, item -> approved, request -> in_progress, new queued sync_grant task
    const retryAt = new Date("2026-07-12T11:20:00.000Z");
    await db
      .updateTable("access_grant")
      .set({ status: "pending" })
      .where("id", "=", grant.id)
      .execute();
    await db
      .updateTable("request_item")
      .set({ status: "approved" })
      .where("id", "=", item.id)
      .execute();
    await db
      .updateTable("request")
      .set({ status: "in_progress" })
      .where("id", "=", req.id)
      .execute();
    await db
      .insertInto("outbox_task")
      .values({
        operation: "sync_grant",
        grant_id: grant.id,
        idempotency_key: `sync_grant:${grant.id}:pending:perpetual`,
        status: "queued",
        created_at: retryAt,
      })
      .execute();

    const retriedDetail = requestDetailSchema.parse(
      await getRequestTimelineDetail(db, user1, Number(req.id), timelineOptions),
    );
    expect(retriedDetail.items[0]?.timeline).toEqual([
      {
        stage: "submitted",
        at: createdAt.toISOString(),
        actor: personSummarySchema.parse(retriedDetail.author),
      },
      {
        stage: "approved",
        step: 1,
        at: approvedAt.toISOString(),
        actor: expect.objectContaining({ id: admin1.personId }),
      },
      { stage: "provisioning", at: retryAt.toISOString(), attempts: 0 },
    ]);
  });

  it("reads cancelled reason from request_item.cancel_reason (not audit log) and comment from audit", async () => {
    const createdAt = new Date("2026-07-12T12:00:00.000Z");
    const cancelledAt = new Date("2026-07-12T12:05:00.000Z");
    const req = await db
      .insertInto("request")
      .values({
        kind: "access",
        author_id: String(user1.personId),
        beneficiary_id: String(user1.personId),
        justification: "Self cancel check",
        status: "cancelled",
        created_at: createdAt,
        closed_at: cancelledAt,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const item = await db
      .insertInto("request_item")
      .values({
        request_id: req.id,
        entitlement_id: String(stdEntId),
        status: "cancelled",
        cancel_reason: "retired",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    // Even if audit_event carries a different reason in details, timeline must take cancel_reason from request_item
    await db.transaction().execute(async (trx) => {
      await audit(
        trx,
        user1,
        {
          action: AUDIT_ACTION.REQUEST_ITEM_CANCELLED,
          objectType: AUDIT_OBJECT_TYPE.REQUEST_ITEM,
          objectId: Number(item.id),
          details: {
            requestId: Number(req.id),
            reason: "author_cancelled",
            comment: "No longer required",
          },
        },
        { clock: new ManualClock(cancelledAt.toISOString()) },
      );
    });

    const detail = requestDetailSchema.parse(
      await getRequestTimelineDetail(db, user1, Number(req.id), timelineOptions),
    );
    expect(detail.items[0]?.cancelReason).toBe("retired");
    expect(detail.items[0]?.timeline).toEqual([
      {
        stage: "submitted",
        at: createdAt.toISOString(),
        actor: personSummarySchema.parse(detail.author),
      },
      {
        stage: "cancelled",
        at: cancelledAt.toISOString(),
        reason: "retired",
        comment: "No longer required",
      },
    ]);
  });

  it("derives onboarding accountStep from ensure_account tasks while ignoring :invite resend tasks", async () => {
    const hire = await db
      .insertInto("person")
      .values({
        login: "tl.hire",
        full_name: "New Hire",
        email: "tl.hire@example.com",
        kind: "employee",
        status: "pending",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const req = await db
      .insertInto("request")
      .values({
        kind: "onboarding",
        author_id: String(admin1.personId),
        beneficiary_id: hire.id,
        justification: "Onboard new hire",
        status: "pending",
        created_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("request_item")
      .values({ request_id: req.id, entitlement_id: String(stdEntId), status: "pending" })
      .execute();

    // 1. Before ensure_account task exists -> awaiting_approval
    const d1 = requestDetailSchema.parse(
      await getRequestTimelineDetail(db, admin1, Number(req.id), timelineOptions),
    );
    expect(d1.accountStep).toEqual({ status: "awaiting_approval" });

    // 2. Queued ensure_account task -> creating
    const ensureTask = await db
      .insertInto("outbox_task")
      .values({
        operation: "ensure_account",
        person_id: hire.id,
        system_id: systemId,
        idempotency_key: `ensure_account:${hire.id}:${systemId}`,
        status: "queued",
        created_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const d2 = requestDetailSchema.parse(
      await getRequestTimelineDetail(db, admin1, Number(req.id), timelineOptions),
    );
    expect(d2.accountStep).toEqual({ status: "creating", taskId: Number(ensureTask.id) });

    // 3. Done ensure_account + account created + later :invite task failed -> still created (ignores :invite)
    const accCreatedAt = new Date("2026-07-12T10:30:00.000Z");
    await db
      .updateTable("outbox_task")
      .set({ status: "done", finished_at: accCreatedAt })
      .where("id", "=", ensureTask.id)
      .execute();
    await db
      .insertInto("external_account")
      .values({
        system_id: systemId,
        external_id: "kc-tl-hire",
        login: "tl.hire",
        person_id: hire.id,
        created_by_dopusk: true,
        created_at: accCreatedAt,
      })
      .execute();
    await db
      .insertInto("outbox_task")
      .values({
        operation: "ensure_account",
        person_id: hire.id,
        system_id: systemId,
        idempotency_key: `ensure_account:${hire.id}:${systemId}:invite`,
        status: "failed",
        last_error: "mail_not_configured",
        result: { kind: "permanent", code: "mail_not_configured" },
        created_at: new Date("2026-07-12T10:35:00.000Z"),
        finished_at: new Date("2026-07-12T10:35:05.000Z"),
      })
      .execute();

    const d3 = requestDetailSchema.parse(
      await getRequestTimelineDetail(db, admin1, Number(req.id), timelineOptions),
    );
    expect(d3.accountStep).toEqual({
      status: "created",
      taskId: Number(ensureTask.id),
      createdAt: accCreatedAt.toISOString(),
    });
  });

  it("enforces requestVisibility=participants and shows escalation to admins", async () => {
    const req = await db
      .insertInto("request")
      .values({
        kind: "access",
        author_id: String(owner1.personId),
        beneficiary_id: String(owner1.personId),
        justification: "Owner requesting own owned access",
        status: "pending",
        created_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("request_item")
      .values({ request_id: req.id, entitlement_id: String(stdEntId), status: "pending" })
      .execute();

    await updateAdminSettings(
      db,
      admin1,
      {
        settings: {
          requestVisibility: "participants",
          approvals: { standardMode: "owner_only" },
        },
        revision: settingsRevision,
      },
      { clock },
    );

    try {
      await expect(
        getRequestTimelineDetail(db, outsider, Number(req.id), timelineOptions),
      ).rejects.toMatchObject({
        code: "forbidden",
        details: { reason: "visibility" },
      });

      const ownerDetail = requestDetailSchema.parse(
        await getRequestTimelineDetail(db, owner1, Number(req.id), timelineOptions),
      );
      expect(ownerDetail.items[0]?.canDecide).toBe(false);
      const escalatedPool = {
        kind: "admins",
        noApprover: false,
        escalationReason: "no_other_owner",
        escalation: "no_other_owner",
      };
      expect(ownerDetail.items[0]).toMatchObject({
        currentApprovers: {
          ...escalatedPool,
          people: [{ id: admin1.personId }, { id: admin2.personId }],
        },
        timeline: [
          { stage: "submitted" },
          { stage: "awaiting_approval", approvers: escalatedPool },
        ],
      });
      const adminDetail = requestDetailSchema.parse(
        await getRequestTimelineDetail(db, admin1, Number(req.id), timelineOptions),
      );
      expect(adminDetail.items[0]?.canDecide).toBe(true);
    } finally {
      const latest = await getSettingsState(db);
      settingsRevision = latest.revision;
      await updateAdminSettings(
        db,
        admin1,
        {
          settings: {
            requestVisibility: "all",
            approvals: { standardMode: "owner_or_admin" },
          },
          revision: settingsRevision,
        },
        { clock },
      );
    }
  });

  it("handles rejected items, provisioned extensions, failed onboarding accountStep, and offboarding requests", async () => {
    const createdAt = new Date("2026-07-12T13:00:00.000Z");
    const rejectedAt = new Date("2026-07-12T13:10:00.000Z");
    const extApprovedAt = new Date("2026-07-12T13:15:00.000Z");

    const existingGrant = await db
      .insertInto("access_grant")
      .values({
        person_id: String(outsider.personId),
        entitlement_id: String(otherEntId),
        origin: "import",
        status: "active",
        valid_from: new Date("2026-07-01T00:00:00.000Z"),
        expires_at: new Date("2026-07-20T00:00:00.000Z"),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const req = await db
      .insertInto("request")
      .values({
        kind: "access",
        author_id: String(user1.personId),
        beneficiary_id: String(outsider.personId),
        justification: "Extension and privileged check",
        status: "in_progress",
        created_at: createdAt,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const [extItem, rejItem] = await db
      .insertInto("request_item")
      .values([
        {
          request_id: req.id,
          entitlement_id: String(otherEntId),
          kind: "extension",
          grant_id: existingGrant.id,
          requested_until: new Date("2026-08-20T00:00:00.000Z"),
          status: "provisioned",
        },
        {
          request_id: req.id,
          entitlement_id: String(privEnt2Id),
          status: "rejected",
        },
      ])
      .returning("id")
      .execute();
    if (!extItem || !rejItem) {
      throw new Error("Missing seeded extension/rejected items");
    }

    await db
      .insertInto("approval")
      .values([
        {
          request_item_id: extItem.id,
          step: 1,
          approver_id: String(admin1.personId),
          decision: "approved",
          decided_at: extApprovedAt,
        },
        {
          request_item_id: rejItem.id,
          step: 1,
          approver_id: String(admin2.personId),
          decision: "rejected",
          comment: "Access not justified for this sprint",
          decided_at: rejectedAt,
        },
      ])
      .execute();

    const accessDetail = requestDetailSchema.parse(
      await getRequestTimelineDetail(db, user1, Number(req.id), timelineOptions),
    );
    const extDetail = accessDetail.items.find((i) => i.id === Number(extItem.id));
    const rejDetail = accessDetail.items.find((i) => i.id === Number(rejItem.id));
    expect(extDetail?.timeline).toEqual([
      {
        stage: "submitted",
        at: createdAt.toISOString(),
        actor: personSummarySchema.parse(accessDetail.author),
      },
      {
        stage: "approved",
        step: 1,
        at: extApprovedAt.toISOString(),
        actor: expect.objectContaining({ id: admin1.personId }),
      },
      { stage: "provisioned", at: extApprovedAt.toISOString() },
    ]);
    expect(rejDetail?.timeline).toEqual([
      {
        stage: "submitted",
        at: createdAt.toISOString(),
        actor: personSummarySchema.parse(accessDetail.author),
      },
      {
        stage: "rejected",
        step: 1,
        at: rejectedAt.toISOString(),
        actor: expect.objectContaining({ id: admin2.personId }),
        comment: "Access not justified for this sprint",
      },
    ]);

    // Failed onboarding accountStep without leaking raw error text
    const failedHire = await db
      .insertInto("person")
      .values({
        login: "tl.failhire",
        full_name: "Failed Hire",
        email: "tl.failhire@example.com",
        kind: "employee",
        status: "pending",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const failOnbReq = await db
      .insertInto("request")
      .values({
        kind: "onboarding",
        author_id: String(admin1.personId),
        beneficiary_id: failedHire.id,
        justification: "Onboard with failing email",
        status: "failed",
        created_at: createdAt,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("request_item")
      .values({ request_id: failOnbReq.id, entitlement_id: String(stdEntId), status: "approved" })
      .execute();
    const failedAccTask = await db
      .insertInto("outbox_task")
      .values({
        operation: "ensure_account",
        person_id: failedHire.id,
        system_id: systemId,
        idempotency_key: `ensure_account:${failedHire.id}:${systemId}`,
        status: "failed",
        last_error: "RAW SMTP trace: auth error",
        result: { kind: "permanent", code: "mail_not_configured" },
        created_at: createdAt,
        finished_at: rejectedAt,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const failOnbDetail = requestDetailSchema.parse(
      await getRequestTimelineDetail(db, admin1, Number(failOnbReq.id), timelineOptions),
    );
    expect(failOnbDetail.accountStep).toEqual({
      status: "failed",
      taskId: Number(failedAccTask.id),
      error: "mail_not_configured",
    });
    expect(JSON.stringify(failOnbDetail)).not.toContain("RAW SMTP trace");

    // Offboarding request returns items: [] and no accountStep
    const offReq = await db
      .insertInto("request")
      .values({
        kind: "offboarding",
        author_id: String(admin1.personId),
        beneficiary_id: String(user2.personId),
        justification: "Departure",
        status: "in_progress",
        created_at: createdAt,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const offDetail = requestDetailSchema.parse(
      await getRequestTimelineDetail(db, admin1, Number(offReq.id), timelineOptions),
    );
    expect(offDetail.items).toEqual([]);
    expect(offDetail.accountStep).toBeUndefined();
  });

  it("keeps the steps of a granted item when later :active: sync tasks appear on its grant", async () => {
    const submittedAt = new Date("2026-07-12T14:00:00.000Z");
    const approvedAt = new Date("2026-07-12T14:10:00.000Z");
    const grantTaskCreatedAt = new Date("2026-07-12T14:10:01.000Z");
    const grantTaskFinishedAt = new Date("2026-07-12T14:12:00.000Z");
    const activeTaskCreatedAt = new Date("2026-07-25T14:00:00.000Z");
    const activeTaskFinishedAt = new Date("2026-07-25T14:05:00.000Z");

    const req = await db
      .insertInto("request")
      .values({
        kind: "access",
        author_id: String(user1.personId),
        beneficiary_id: String(outsider.personId),
        justification: "Access later extended and re-checked",
        status: "in_progress",
        created_at: submittedAt,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const item = await db
      .insertInto("request_item")
      .values({ request_id: req.id, entitlement_id: String(privEnt2Id), status: "provisioned" })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("approval")
      .values({
        request_item_id: item.id,
        step: 1,
        approver_id: String(admin2.personId),
        decision: "approved",
        decided_at: approvedAt,
      })
      .execute();

    const grant = await db
      .insertInto("access_grant")
      .values({
        person_id: String(outsider.personId),
        entitlement_id: String(privEnt2Id),
        request_item_id: item.id,
        origin: "request",
        status: "active",
        valid_from: approvedAt,
        expires_at: new Date("2026-08-12T00:00:00.000Z"),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("outbox_task")
      .values({
        operation: "sync_grant",
        grant_id: grant.id,
        idempotency_key: `sync_grant:${grant.id}:pending:2026-08-12T00:00:00.000Z`,
        status: "done",
        attempts: 1,
        result: { status: "active", result: "already" },
        created_at: grantTaskCreatedAt,
        finished_at: grantTaskFinishedAt,
      })
      .execute();

    const readDetail = async () =>
      requestDetailSchema.parse(
        await getRequestTimelineDetail(db, user1, Number(req.id), timelineOptions),
      );
    const firstDetail = await readDetail();
    const grantedSteps: TimelineStep[] = [
      {
        stage: "submitted",
        at: submittedAt.toISOString(),
        actor: personSummarySchema.parse(firstDetail.author),
      },
      {
        stage: "approved",
        step: 1,
        at: approvedAt.toISOString(),
        actor: expect.objectContaining({ id: admin2.personId }),
      },
      { stage: "provisioning", at: grantTaskCreatedAt.toISOString(), attempts: 1 },
      { stage: "provisioned", at: grantTaskFinishedAt.toISOString(), outcome: "already" },
    ];
    expect(firstDetail.items[0]?.timeline).toEqual(grantedSteps);

    // A later extension or reconciler re-issue on the same grant is not part of this item's story
    const activeTask = await db
      .insertInto("outbox_task")
      .values({
        operation: "sync_grant",
        grant_id: grant.id,
        idempotency_key: `sync_grant:${grant.id}:active:2026-09-12T00:00:00.000Z`,
        status: "queued",
        created_at: activeTaskCreatedAt,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    expect((await readDetail()).items[0]?.timeline).toEqual(grantedSteps);

    await db
      .updateTable("outbox_task")
      .set({
        status: "failed",
        last_error: "HTTP 500 Internal Server Error at connector /groups/grafana-edit",
        result: { kind: "permanent", code: "group_missing" },
        finished_at: activeTaskFinishedAt,
      })
      .where("id", "=", activeTask.id)
      .execute();

    expect((await readDetail()).items[0]?.timeline).toEqual(grantedSteps);

    await db
      .updateTable("outbox_task")
      .set({
        status: "done",
        last_error: null,
        result: { kind: "changed" },
        finished_at: activeTaskFinishedAt,
      })
      .where("id", "=", activeTask.id)
      .execute();

    expect((await readDetail()).items[0]?.timeline).toEqual(grantedSteps);
  });

  it("uses only the :active: task queued after the extension decision and never a failed task's end", async () => {
    const submittedAt = new Date("2026-07-12T15:00:00.000Z");
    const approvedAt = new Date("2026-07-12T15:10:00.000Z");
    const syncTaskCreatedAt = new Date("2026-07-12T15:10:01.000Z");
    const syncTaskFinishedAt = new Date("2026-07-12T15:15:00.000Z");

    const grant = await db
      .insertInto("access_grant")
      .values({
        person_id: String(user1.personId),
        entitlement_id: String(stdEntId),
        origin: "import",
        status: "active",
        valid_from: new Date("2026-07-01T00:00:00.000Z"),
        expires_at: new Date("2026-07-20T00:00:00.000Z"),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    // An earlier reconciler re-issue of the same grant predates the extension decision
    await db
      .insertInto("outbox_task")
      .values({
        operation: "sync_grant",
        grant_id: grant.id,
        idempotency_key: `sync_grant:${grant.id}:active:2026-07-20T00:00:00.000Z`,
        status: "done",
        created_at: new Date("2026-07-10T09:00:00.000Z"),
        finished_at: new Date("2026-07-10T09:01:00.000Z"),
      })
      .execute();

    const req = await db
      .insertInto("request")
      .values({
        kind: "access",
        author_id: String(user1.personId),
        beneficiary_id: String(user1.personId),
        justification: "Extend observability access",
        status: "in_progress",
        created_at: submittedAt,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const item = await db
      .insertInto("request_item")
      .values({
        request_id: req.id,
        entitlement_id: String(stdEntId),
        kind: "extension",
        grant_id: grant.id,
        requested_until: new Date("2026-08-20T00:00:00.000Z"),
        status: "provisioned",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("approval")
      .values({
        request_item_id: item.id,
        step: 1,
        approver_id: String(owner1.personId),
        decision: "approved",
        decided_at: approvedAt,
      })
      .execute();

    const readDetail = async () =>
      requestDetailSchema.parse(
        await getRequestTimelineDetail(db, user1, Number(req.id), timelineOptions),
      );
    const detail = await readDetail();
    const submittedStep: TimelineStep = {
      stage: "submitted",
      at: submittedAt.toISOString(),
      actor: personSummarySchema.parse(detail.author),
    };
    const approvedStep: TimelineStep = {
      stage: "approved",
      step: 1,
      at: approvedAt.toISOString(),
      actor: expect.objectContaining({ id: owner1.personId }),
    };
    const provisioningStep: TimelineStep = {
      stage: "provisioning",
      at: syncTaskCreatedAt.toISOString(),
    };

    // The pre-decision task is not the extension's own sync
    expect(detail.items[0]?.timeline).toEqual([
      submittedStep,
      approvedStep,
      { stage: "provisioned", at: approvedAt.toISOString() },
    ]);

    const syncTask = await db
      .insertInto("outbox_task")
      .values({
        operation: "sync_grant",
        grant_id: grant.id,
        idempotency_key: `sync_grant:${grant.id}:active:2026-08-20T00:00:00.000Z`,
        status: "queued",
        created_at: syncTaskCreatedAt,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    expect((await readDetail()).items[0]?.timeline).toEqual([
      submittedStep,
      approvedStep,
      provisioningStep,
      { stage: "provisioned", at: approvedAt.toISOString() },
    ]);

    await db
      .updateTable("outbox_task")
      .set({
        status: "failed",
        last_error: "HTTP 500 Internal Server Error at connector /groups/grafana-edit",
        result: { kind: "permanent", code: "group_missing" },
        finished_at: syncTaskFinishedAt,
      })
      .where("id", "=", syncTask.id)
      .execute();

    expect((await readDetail()).items[0]?.timeline).toEqual([
      submittedStep,
      approvedStep,
      provisioningStep,
      { stage: "provisioned", at: approvedAt.toISOString() },
    ]);

    await db
      .updateTable("outbox_task")
      .set({
        status: "done",
        last_error: null,
        result: { kind: "changed" },
        finished_at: syncTaskFinishedAt,
      })
      .where("id", "=", syncTask.id)
      .execute();

    expect((await readDetail()).items[0]?.timeline).toEqual([
      submittedStep,
      approvedStep,
      provisioningStep,
      { stage: "provisioned", at: syncTaskFinishedAt.toISOString() },
    ]);

    await db.transaction().execute(async (trx) => {
      await audit(
        trx,
        owner1,
        {
          action: AUDIT_ACTION.GRANT_EXTENDED,
          objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
          objectId: Number(grant.id),
          details: {
            requestItemId: Number(item.id),
            step: 1,
            taskId: Number(syncTask.id),
            escalationReason: "no_other_owner",
          },
        },
        { clock: new ManualClock(approvedAt.toISOString()) },
      );
    });
    await db
      .updateTable("outbox_task")
      .set({ attempts: 2, result: { status: "active", result: "changed" } })
      .where("id", "=", syncTask.id)
      .execute();
    await db
      .insertInto("outbox_task")
      .values({
        operation: "sync_grant",
        grant_id: grant.id,
        idempotency_key: `sync_grant:${grant.id}:active:2026-08-20T00:00:00.000Z`,
        status: "done",
        attempts: 1,
        result: { status: "active", result: "already" },
        created_at: syncTaskFinishedAt,
        finished_at: syncTaskFinishedAt,
      })
      .execute();
    expect((await readDetail()).items[0]?.timeline).toEqual([
      submittedStep,
      { ...approvedStep, escalation: "no_other_owner" },
      { ...provisioningStep, attempts: 2 },
      { stage: "provisioned", at: syncTaskFinishedAt.toISOString(), outcome: "changed" },
    ]);
  });
});
