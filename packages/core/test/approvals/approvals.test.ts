import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { DopuskDatabase } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import {
  type Actor,
  type ApprovalNotifierEvent,
  AUDIT_ACTION,
  approversOf,
  type Clock,
  decideRequestItemWithExtension,
  getSettings,
  listDecidedApprovals,
  listPendingApprovals,
  type OutboxService,
  type OutboxTaskInput,
  type OutboxTaskRecord,
  resolveItemStepPool,
  revokeAdminRole,
  setEntitlementOwners,
  setSystemOwners,
  updateAdminSettings,
} from "../../src/index";

function createFakeOutbox(): { outbox: OutboxService; enqueued: OutboxTaskInput[] } {
  const enqueued: OutboxTaskInput[] = [];
  const outbox: OutboxService = {
    enqueue: async (trx, task) => {
      enqueued.push(task);
      const id = crypto.randomUUID();
      const now = new Date("2026-07-10T10:00:00.000Z");
      const inserted = await trx
        .insertInto("outbox_task")
        .values({
          operation: task.operation,
          grant_id: task.operation === "sync_grant" ? String(task.grantId) : null,
          payload: task.payload ?? {},
          idempotency_key: `fake:${task.operation}:${id}`,
          status: "queued",
          requested_by:
            task.requestedBy !== undefined && task.requestedBy !== null
              ? String(task.requestedBy)
              : null,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      return {
        id: inserted.id,
        operation: task.operation,
        grantId: inserted.grant_id,
        personId: inserted.person_id,
        systemId: inserted.system_id,
        entitlementId: inserted.entitlement_id,
        notificationId: inserted.notification_id,
        driftEventId: inserted.drift_event_id,
        payload: inserted.payload,
        idempotencyKey: inserted.idempotency_key,
        status: "queued",
        attempts: 0,
        lastError: null,
        result: null,
        requestedBy: inserted.requested_by,
        createdAt: now,
        finishedAt: null,
      } as OutboxTaskRecord;
    },
  };
  return { outbox, enqueued };
}

describe("core approvals", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  const clock: ManualClock = new ManualClock("2026-07-10T10:00:00.000Z");

  let systemId: string;
  let admin1: Extract<Actor, { kind: "user" }>;
  let admin2: Extract<Actor, { kind: "user" }>;
  let admin3: Extract<Actor, { kind: "user" }>;
  let owner1: Extract<Actor, { kind: "user" }>;
  let owner2: Extract<Actor, { kind: "user" }>;
  let user1: Extract<Actor, { kind: "user" }>;
  let user2: Extract<Actor, { kind: "user" }>;

  let stdEntId: number;
  let stdNoOwnerEntId: number;
  let stdOtherEntId: number;
  let privEnt1Id: number;
  let privEnt2Id: number;

  let settingsRevision = 0;

  async function setApprovalsSettings(
    approvals: {
      standardMode?: "owner_or_admin" | "owner_only" | "owner_then_admin";
      privilegedRequired?: 1 | 2;
    },
    c: Clock = clock,
  ) {
    const updated = await updateAdminSettings(
      db,
      admin1,
      { settings: { approvals }, revision: settingsRevision },
      { clock: c },
    );
    settingsRevision = updated.revision;
  }

  async function seedUser(
    login: string,
    fullName: string,
    role: "admin" | "user",
  ): Promise<Extract<Actor, { kind: "user" }>> {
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
    const userId = `u-${login}`;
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
  }

  async function seedRequest(opts: {
    author: Extract<Actor, { kind: "user" }>;
    beneficiary?: Extract<Actor, { kind: "user" }>;
    kind?: "access" | "onboarding";
    items: Array<{
      entitlementId: number;
      requestedUntil?: Date | null;
      itemKind?: "grant" | "extension";
      grantId?: number;
    }>;
  }): Promise<{ requestId: number; itemIds: number[] }> {
    const req = await db
      .insertInto("request")
      .values({
        kind: opts.kind ?? "access",
        author_id: String(opts.author.personId),
        beneficiary_id: String((opts.beneficiary ?? opts.author).personId),
        justification: "Test justification",
        created_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const rows = await db
      .insertInto("request_item")
      .values(
        opts.items.map((item) => ({
          request_id: req.id,
          entitlement_id: String(item.entitlementId),
          kind: item.itemKind ?? "grant",
          grant_id: item.grantId !== undefined ? String(item.grantId) : null,
          requested_until: item.requestedUntil ?? null,
        })),
      )
      .returning("id")
      .execute();
    return { requestId: Number(req.id), itemIds: rows.map((r) => Number(r.id)) };
  }

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;

    const system = await db
      .insertInto("target_system")
      .values({ code: "keycloak", name: "Keycloak", connector_type: "keycloak", mark: 1 })
      .returning("id")
      .executeTakeFirstOrThrow();
    systemId = system.id;

    admin1 = await seedUser("appr.admin1", "Admin One", "admin");
    admin2 = await seedUser("appr.admin2", "Admin Two", "admin");
    admin3 = await seedUser("appr.admin3", "Admin Three", "admin");
    owner1 = await seedUser("appr.owner1", "Owner One", "user");
    owner2 = await seedUser("appr.owner2", "Owner Two", "user");
    user1 = await seedUser("appr.user1", "User One", "user");
    user2 = await seedUser("appr.user2", "User Two", "user");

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

    stdEntId = await seedEnt("std-owned", "Standard Owned");
    stdNoOwnerEntId = await seedEnt("std-no-owner", "Standard Unowned");
    stdOtherEntId = await seedEnt("std-other", "Standard Other");
    privEnt1Id = await seedEnt("priv-one", "Privileged One", "privileged", 1);
    privEnt2Id = await seedEnt("priv-two", "Privileged Two", "privileged", 2);

    await db
      .insertInto("entitlement_owner")
      .values([
        { entitlement_id: String(stdEntId), person_id: String(owner1.personId) },
        { entitlement_id: String(stdOtherEntId), person_id: String(owner2.personId) },
        { entitlement_id: String(privEnt1Id), person_id: String(owner1.personId) },
        { entitlement_id: String(privEnt2Id), person_id: String(owner1.personId) },
      ])
      .execute();

    // Initialize settings row once so revision tracking starts cleanly.
    const initial = await updateAdminSettings(
      db,
      admin1,
      {
        settings: { approvals: { standardMode: "owner_or_admin", privilegedRequired: 1 } },
        revision: 1,
      },
      { clock },
    );
    settingsRevision = initial.revision;
  }, 120_000);

  afterAll(async () => {
    await testDb?.stop();
  }, 60_000);

  it("forbids requester and recipient from approving own item for all four admin/owner combinations", async () => {
    const { outbox } = createFakeOutbox();
    const notify = async () => {};

    // 1) Admin is requester (self and for-other)
    const reqAdminAuthor = await seedRequest({
      author: admin1,
      beneficiary: user1,
      items: [{ entitlementId: privEnt1Id }],
    });
    const reqAdminSelf = await seedRequest({
      author: admin1,
      items: [{ entitlementId: stdEntId }],
    });
    // 2) Admin is recipient (for-other)
    const reqAdminBeneficiary = await seedRequest({
      author: user1,
      beneficiary: admin1,
      items: [{ entitlementId: privEnt1Id }],
    });
    // 3) Owner is requester
    const reqOwnerAuthor = await seedRequest({
      author: owner1,
      beneficiary: user1,
      items: [{ entitlementId: stdEntId }],
    });
    // 4) Owner is recipient
    const reqOwnerBeneficiary = await seedRequest({
      author: user1,
      beneficiary: owner1,
      items: [{ entitlementId: stdEntId }],
    });

    for (const [actor, itemId] of [
      [admin1, reqAdminAuthor.itemIds[0] ?? 0],
      [admin1, reqAdminSelf.itemIds[0] ?? 0],
      [admin1, reqAdminBeneficiary.itemIds[0] ?? 0],
      [owner1, reqOwnerAuthor.itemIds[0] ?? 0],
      [owner1, reqOwnerBeneficiary.itemIds[0] ?? 0],
    ] as const) {
      await expect(
        decideRequestItemWithExtension(
          db,
          actor,
          itemId,
          { decision: "approved" },
          { clock, outbox, notify },
          async () => {},
        ),
      ).rejects.toMatchObject({ code: "forbidden", details: { reason: "own_request" } });

      const queue = await listPendingApprovals(db, actor, {}, { clock });
      expect(queue.items.some((entry) => entry.itemId === itemId)).toBe(false);
    }
  });

  it("forbids an owner from deciding a privileged item or an item for another resource", async () => {
    const { outbox } = createFakeOutbox();
    const notify = async () => {};

    const req = await seedRequest({
      author: user1,
      items: [{ entitlementId: privEnt1Id }, { entitlementId: stdOtherEntId }],
    });

    const privItemId = req.itemIds[0] ?? 0;
    const otherItemId = req.itemIds[1] ?? 0;

    // owner1 owns privEnt1Id (privileged) and stdEntId, NOT stdOtherEntId
    await expect(
      decideRequestItemWithExtension(
        db,
        owner1,
        privItemId,
        { decision: "approved" },
        { clock, outbox, notify },
        async () => {},
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      decideRequestItemWithExtension(
        db,
        owner1,
        otherItemId,
        { decision: "approved" },
        { clock, outbox, notify },
        async () => {},
      ),
    ).rejects.toMatchObject({ code: "forbidden" });

    const owner1Queue = await listPendingApprovals(db, owner1, {}, { clock });
    expect(owner1Queue.items.some((entry) => entry.itemId === privItemId)).toBe(false);
    expect(owner1Queue.items.some((entry) => entry.itemId === otherItemId)).toBe(false);
  });

  it("enforces two-step approval: different approvers, grant after second, rejection on second rejects item", async () => {
    const { outbox, enqueued } = createFakeOutbox();
    const events: ApprovalNotifierEvent[] = [];
    const notify = async (_trx: unknown, event: ApprovalNotifierEvent) => {
      events.push(event);
    };

    const reqApprove = await seedRequest({
      author: user1,
      items: [{ entitlementId: privEnt2Id }],
    });
    const itemApproveId = reqApprove.itemIds[0] ?? 0;

    // Step 1 by admin1
    const step1 = await decideRequestItemWithExtension(
      db,
      admin1,
      itemApproveId,
      { decision: "approved", comment: "Step 1 ok" },
      { clock, outbox, notify },
      async () => {},
    );
    expect(step1.step).toBe(1);
    expect(step1.item.status).toBe("pending");
    expect(step1.item.currentStep).toBe(2);
    expect(enqueued).toHaveLength(0);
    expect(
      await db
        .selectFrom("access_grant")
        .select("id")
        .where("request_item_id", "=", String(itemApproveId))
        .executeTakeFirst(),
    ).toBeUndefined();
    const step2Event = events.find(
      (e) => e.event === "request.awaiting_approval" && e.payload.step === 2,
    );
    // The admins left after the author and the first approver.
    expect(step2Event).toMatchObject({ recipients: [admin2.personId, admin3.personId] });

    // Same person cannot decide step 2
    await expect(
      decideRequestItemWithExtension(
        db,
        admin1,
        itemApproveId,
        { decision: "approved" },
        { clock, outbox, notify },
        async () => {},
      ),
    ).rejects.toMatchObject({ code: "forbidden" });

    // admin1 no longer sees it in awaiting, sees it in decided
    const admin1Pending = await listPendingApprovals(db, admin1, {}, { clock });
    expect(admin1Pending.items.some((entry) => entry.itemId === itemApproveId)).toBe(false);
    const admin1Decided = await listDecidedApprovals(db, admin1, {}, { clock });
    expect(admin1Decided.items.some((entry) => entry.item.itemId === itemApproveId)).toBe(true);

    // admin2 approves step 2 -> grant + outbox + audit created in one transaction
    const step2 = await decideRequestItemWithExtension(
      db,
      admin2,
      itemApproveId,
      { decision: "approved" },
      { clock, outbox, notify },
      async () => {},
    );
    expect(step2.step).toBe(2);
    expect(step2.item.status).toBe("approved");
    expect(step2.item.decisions).toHaveLength(2);
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]).toMatchObject({ operation: "sync_grant", grantStatus: "pending" });

    const grant = await db
      .selectFrom("access_grant")
      .selectAll()
      .where("request_item_id", "=", String(itemApproveId))
      .executeTakeFirstOrThrow();
    expect(grant.status).toBe("pending");
    expect(grant.origin).toBe("request");

    const reqRowAfterApprove = await db
      .selectFrom("request")
      .select(["status", "closed_at"])
      .where("id", "=", String(reqApprove.requestId))
      .executeTakeFirstOrThrow();
    expect(reqRowAfterApprove.status).toBe("in_progress");
    expect(reqRowAfterApprove.closed_at).toBeNull();

    // Rejecting on step 2 rejects the item and the request
    const reqReject = await seedRequest({
      author: user2,
      items: [{ entitlementId: privEnt2Id }],
    });
    const itemRejectId = reqReject.itemIds[0] ?? 0;

    await decideRequestItemWithExtension(
      db,
      admin1,
      itemRejectId,
      { decision: "approved" },
      { clock, outbox, notify },
      async () => {},
    );
    await expect(
      decideRequestItemWithExtension(
        db,
        admin2,
        itemRejectId,
        { decision: "rejected", comment: "too short" },
        { clock, outbox, notify },
        async () => {},
      ),
    ).rejects.toMatchObject({ code: "validation", details: { issues: [{ path: "comment" }] } });

    const rejectedRes = await decideRequestItemWithExtension(
      db,
      admin2,
      itemRejectId,
      { decision: "rejected", comment: "Excessive privileges for this role" },
      { clock, outbox, notify },
      async () => {},
    );
    expect(rejectedRes.step).toBe(2);
    expect(rejectedRes.item.status).toBe("rejected");
    const reqRowAfterReject = await db
      .selectFrom("request")
      .select(["status", "closed_at"])
      .where("id", "=", String(reqReject.requestId))
      .executeTakeFirstOrThrow();
    expect(reqRowAfterReject.status).toBe("rejected");
    expect(reqRowAfterReject.closed_at).not.toBeNull();
  });

  it("sends decisions to the author and the recipient once each", async () => {
    const { outbox } = createFakeOutbox();
    const events: ApprovalNotifierEvent[] = [];
    const notify = async (_trx: unknown, event: ApprovalNotifierEvent) => {
      events.push(event);
    };

    // Fresh people, so the grants made here do not block other tests.
    const author = await seedUser("appr.mail.author", "Mail Author", "user");
    const recipient = await seedUser("appr.mail.recipient", "Mail Recipient", "user");
    const forOther = await seedRequest({
      author,
      beneficiary: recipient,
      items: [{ entitlementId: stdEntId }, { entitlementId: stdOtherEntId }],
    });
    const [approvedId = 0, rejectedId = 0] = forOther.itemIds;
    await decideRequestItemWithExtension(
      db,
      admin1,
      approvedId,
      { decision: "approved" },
      { clock, outbox, notify },
      async () => {},
    );
    await decideRequestItemWithExtension(
      db,
      admin1,
      rejectedId,
      { decision: "rejected", comment: "Not needed for this project" },
      { clock, outbox, notify },
      async () => {},
    );
    const forSelf = await seedRequest({
      author: recipient,
      items: [{ entitlementId: stdOtherEntId }],
    });
    await decideRequestItemWithExtension(
      db,
      admin1,
      forSelf.itemIds[0] ?? 0,
      { decision: "approved" },
      { clock, outbox, notify },
      async () => {},
    );

    const decisions = events.filter(
      (e) => e.event === "item.approved" || e.event === "item.rejected",
    );
    expect(decisions.map((e) => [e.event, e.recipients])).toEqual([
      ["item.approved", [author.personId, recipient.personId]],
      ["item.rejected", [author.personId, recipient.personId]],
      ["item.approved", [recipient.personId]],
    ]);
  });

  it("supports owner_then_admin and owner_only modes accurately", async () => {
    const { outbox } = createFakeOutbox();
    const notify = async () => {};

    try {
      // owner_then_admin: step 1 = owner only, step 2 = admin only
      await setApprovalsSettings({ standardMode: "owner_then_admin" });
      const reqThen = await seedRequest({
        author: user1,
        items: [{ entitlementId: stdEntId }],
      });
      const thenItemId = reqThen.itemIds[0] ?? 0;

      // Admin cannot decide step 1
      await expect(
        decideRequestItemWithExtension(
          db,
          admin1,
          thenItemId,
          { decision: "approved" },
          { clock, outbox, notify },
          async () => {},
        ),
      ).rejects.toMatchObject({ code: "forbidden" });
      // Owner decides step 1
      const s1 = await decideRequestItemWithExtension(
        db,
        owner1,
        thenItemId,
        { decision: "approved" },
        { clock, outbox, notify },
        async () => {},
      );
      expect(s1.step).toBe(1);
      expect(s1.item.status).toBe("pending");
      // Owner cannot decide step 2
      await expect(
        decideRequestItemWithExtension(
          db,
          owner2,
          thenItemId,
          { decision: "approved" },
          { clock, outbox, notify },
          async () => {},
        ),
      ).rejects.toMatchObject({ code: "forbidden" });
      // Admin decides step 2
      const s2 = await decideRequestItemWithExtension(
        db,
        admin1,
        thenItemId,
        { decision: "approved" },
        { clock, outbox, notify },
        async () => {},
      );
      expect(s2.step).toBe(2);
      expect(s2.item.status).toBe("approved");

      // owner_only: admin cannot decide while an owner exists; admin decides when no owner exists
      await setApprovalsSettings({ standardMode: "owner_only" });
      const reqOwnerOnly = await seedRequest({
        author: user2,
        items: [{ entitlementId: stdEntId }, { entitlementId: stdNoOwnerEntId }],
      });
      const ownedItemId = reqOwnerOnly.itemIds[0] ?? 0;
      const unownedItemId = reqOwnerOnly.itemIds[1] ?? 0;

      await expect(
        decideRequestItemWithExtension(
          db,
          admin1,
          ownedItemId,
          { decision: "approved" },
          { clock, outbox, notify },
          async () => {},
        ),
      ).rejects.toMatchObject({ code: "forbidden" });
      const unownedPool = await approversOf(db, unownedItemId, { clock });
      expect(unownedPool.approvers?.noOwner).toBe(true);
      expect(unownedPool.approvers?.kind).toBe("admins");

      const ownerOnlyRes = await decideRequestItemWithExtension(
        db,
        owner1,
        ownedItemId,
        { decision: "approved" },
        { clock, outbox, notify },
        async () => {},
      );
      expect(ownerOnlyRes.item.status).toBe("approved");
      const adminFallbackRes = await decideRequestItemWithExtension(
        db,
        admin1,
        unownedItemId,
        { decision: "approved" },
        { clock, outbox, notify },
        async () => {},
      );
      expect(adminFallbackRes.item.status).toBe("approved");
    } finally {
      await setApprovalsSettings({ standardMode: "owner_or_admin" });
    }
  });

  it("escalates an unavailable access owner to system owners, then admins, without repeating an approver", async () => {
    const system = await db
      .insertInto("target_system")
      .values({
        code: "escalation",
        name: "Escalation",
        connector_type: "keycloak",
        mark: 2,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const entitlement = await db
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: "escalation",
        name: "Escalation",
        external_ref: JSON.stringify({ object: "/escalation" }),
        approval_class: "standard",
        approvals_required: 2,
        is_requestable: true,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("entitlement_owner")
      .values({
        entitlement_id: entitlement.id,
        person_id: String(owner1.personId),
      })
      .execute();
    await db
      .insertInto("system_owner")
      .values({
        system_id: system.id,
        person_id: String(owner2.personId),
      })
      .execute();
    const { outbox } = createFakeOutbox();
    const notify = async () => {};
    try {
      for (const standardMode of ["owner_or_admin", "owner_only", "owner_then_admin"] as const) {
        await setApprovalsSettings({ standardMode });
        const request = await seedRequest({
          author: owner1,
          items: [{ entitlementId: Number(entitlement.id) }],
        });
        const itemId = request.itemIds[0] ?? 0;
        const pool = await approversOf(db, itemId, { clock });
        if (standardMode === "owner_or_admin") {
          expect(pool.eligiblePersonIds).toEqual([
            owner2.personId,
            admin1.personId,
            admin2.personId,
            admin3.personId,
          ]);
          expect(pool.approvers?.escalationReason).toBeUndefined();
        } else {
          expect(pool.eligiblePersonIds).toEqual([owner2.personId]);
          expect(pool.approvers).toMatchObject({ escalationReason: "no_other_owner" });
        }
      }

      const recipientOwner = await seedRequest({
        author: user1,
        beneficiary: owner1,
        items: [{ entitlementId: Number(entitlement.id) }],
      });
      expect(
        (await approversOf(db, recipientOwner.itemIds[0] ?? 0, { clock })).eligiblePersonIds,
      ).toEqual([owner2.personId]);
      const excludedSystemOwner = await seedRequest({
        author: owner1,
        beneficiary: owner2,
        items: [{ entitlementId: Number(entitlement.id) }],
      });
      expect(
        (await approversOf(db, excludedSystemOwner.itemIds[0] ?? 0, { clock })).eligiblePersonIds,
      ).toContain(admin1.personId);
      await db
        .deleteFrom("entitlement_owner")
        .where("entitlement_id", "=", entitlement.id)
        .execute();
      const noGroupOwner = await seedRequest({
        author: user1,
        items: [{ entitlementId: Number(entitlement.id) }],
      });
      expect(
        (await approversOf(db, noGroupOwner.itemIds[0] ?? 0, { clock })).eligiblePersonIds,
      ).toEqual([owner2.personId]);
      await db
        .insertInto("entitlement_owner")
        .values({ entitlement_id: entitlement.id, person_id: String(owner1.personId) })
        .execute();

      await db.deleteFrom("system_owner").where("system_id", "=", system.id).execute();
      await setApprovalsSettings({ standardMode: "owner_then_admin" });
      const request = await seedRequest({
        author: owner1,
        items: [{ entitlementId: Number(entitlement.id) }],
      });
      const itemId = request.itemIds[0] ?? 0;
      expect((await approversOf(db, itemId, { clock })).eligiblePersonIds).toContain(
        admin1.personId,
      );
      await decideRequestItemWithExtension(
        db,
        admin1,
        itemId,
        { decision: "approved" },
        { clock, outbox, notify },
        async () => {},
      );
      const audit = await db
        .selectFrom("audit_event")
        .select("details")
        .where("action", "=", AUDIT_ACTION.DECISION_RECORDED)
        .where("object_id", "=", String(itemId))
        .executeTakeFirstOrThrow();
      expect(audit.details).toMatchObject({ escalationReason: "no_other_owner" });
      expect((await approversOf(db, itemId, { clock })).eligiblePersonIds).not.toContain(
        admin1.personId,
      );
      await expect(
        decideRequestItemWithExtension(
          db,
          admin1,
          itemId,
          { decision: "approved" },
          { clock, outbox, notify },
          async () => {},
        ),
      ).rejects.toMatchObject({ code: "forbidden", details: { reason: "previous_step_approver" } });
      expect(
        (
          await decideRequestItemWithExtension(
            db,
            admin2,
            itemId,
            { decision: "approved" },
            { clock, outbox, notify },
            async () => {},
          )
        ).step,
      ).toBe(2);

      await db
        .deleteFrom("entitlement_owner")
        .where("entitlement_id", "=", entitlement.id)
        .execute();
      const unowned = await seedRequest({
        author: user1,
        items: [{ entitlementId: Number(entitlement.id) }],
      });
      expect(
        (await approversOf(db, unowned.itemIds[0] ?? 0, { clock })).eligiblePersonIds,
      ).toContain(admin1.personId);
    } finally {
      await setApprovalsSettings({ standardMode: "owner_or_admin" });
    }
  });

  it("keeps admins eligible alongside inherited owners in owner_or_admin mode", async () => {
    await setApprovalsSettings({ standardMode: "owner_or_admin" });
    const system = await db
      .insertInto("target_system")
      .values({
        code: "inherited-approval",
        name: "Inherited approval",
        connector_type: "keycloak",
        mark: 2,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const entitlement = await db
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: "inherited",
        name: "Inherited",
        external_ref: JSON.stringify({ object: "/inherited" }),
        approval_class: "standard",
        is_requestable: true,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("system_owner")
      .values({ system_id: system.id, person_id: String(owner2.personId) })
      .execute();
    const request = await seedRequest({
      author: user1,
      items: [{ entitlementId: Number(entitlement.id) }],
    });
    const itemId = request.itemIds[0] ?? 0;
    const pool = await approversOf(db, itemId, { clock });
    expect(pool.eligiblePersonIds).toEqual([
      owner2.personId,
      admin1.personId,
      admin2.personId,
      admin3.personId,
    ]);
    expect(pool.approvers?.escalationReason).toBeUndefined();
    const queue = await listPendingApprovals(db, admin1, {}, { clock });
    expect(queue.items.some((entry) => entry.itemId === itemId)).toBe(true);
    const { outbox } = createFakeOutbox();
    const result = await decideRequestItemWithExtension(
      db,
      admin1,
      itemId,
      { decision: "approved" },
      { clock, outbox, notify: async () => {} },
      async () => {},
    );
    expect(result.item.status).toBe("approved");
  });

  it("continues owner_only two-step approval when all owners are excluded", async () => {
    await setApprovalsSettings({ standardMode: "owner_only" });
    const { outbox } = createFakeOutbox();
    try {
      for (const withSystemOwner of [false, true]) {
        const system = await db
          .insertInto("target_system")
          .values({
            code: withSystemOwner ? "two-step-inherited" : "two-step-admin",
            name: "Two step",
            connector_type: "keycloak",
            mark: 2,
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        const entitlement = await db
          .insertInto("entitlement")
          .values({
            system_id: system.id,
            code: "two-step",
            name: "Two step",
            external_ref: JSON.stringify({ object: "/two-step" }),
            approval_class: "standard",
            approvals_required: 2,
            is_requestable: true,
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        await db
          .insertInto("entitlement_owner")
          .values({ entitlement_id: entitlement.id, person_id: String(owner1.personId) })
          .execute();
        if (withSystemOwner)
          await db
            .insertInto("system_owner")
            .values({ system_id: system.id, person_id: String(owner2.personId) })
            .execute();
        const request = await seedRequest({
          author: owner1,
          beneficiary: admin3,
          items: [{ entitlementId: Number(entitlement.id) }],
        });
        const itemId = request.itemIds[0] ?? 0;
        const first = withSystemOwner ? owner2 : admin1;
        const firstResult = await decideRequestItemWithExtension(
          db,
          first,
          itemId,
          { decision: "approved" },
          { clock, outbox, notify: async () => {} },
          async () => {},
        );
        expect(firstResult.item.currentApprovers?.escalationReason).toBe("no_other_owner");
        const pool = await approversOf(db, itemId, { clock });
        expect(pool.eligiblePersonIds).toContain(admin2.personId);
        expect(pool.eligiblePersonIds).not.toContain(first.personId);
        expect(pool.eligiblePersonIds).not.toContain(owner1.personId);
        expect(pool.eligiblePersonIds).not.toContain(admin3.personId);
        expect(pool.approvers).toMatchObject({
          kind: "admins",
          noApprover: false,
          escalationReason: "no_other_owner",
        });
        await expect(
          decideRequestItemWithExtension(
            db,
            first,
            itemId,
            { decision: "approved" },
            { clock, outbox, notify: async () => {} },
            async () => {},
          ),
        ).rejects.toMatchObject({ code: "forbidden" });
        const result = await decideRequestItemWithExtension(
          db,
          admin2,
          itemId,
          { decision: "approved" },
          { clock, outbox, notify: async () => {} },
          async () => {},
        );
        expect(result.item.status).toBe("approved");
      }
    } finally {
      await setApprovalsSettings({ standardMode: "owner_or_admin" });
    }
  });

  it("recalculates pending pools after owner removal and keeps privileged access admin-only", async () => {
    await setApprovalsSettings({ standardMode: "owner_only" });
    const request = await seedRequest({
      author: user1,
      items: [{ entitlementId: stdOtherEntId }, { entitlementId: privEnt1Id }],
    });
    const itemId = request.itemIds[0] ?? 0;
    try {
      expect((await approversOf(db, itemId, { clock })).eligiblePersonIds).toEqual([
        owner2.personId,
      ]);
      await db
        .deleteFrom("entitlement_owner")
        .where("entitlement_id", "=", String(stdOtherEntId))
        .execute();
      const pool = await approversOf(db, itemId, { clock });
      expect(pool.eligiblePersonIds).toContain(admin1.personId);
      expect(pool.eligiblePersonIds).not.toContain(owner2.personId);
      expect(pool.approvers).toMatchObject({ escalationReason: "no_other_owner" });
      const privileged = await approversOf(db, request.itemIds[1] ?? 0, { clock });
      expect(privileged.eligiblePersonIds).toEqual([
        admin1.personId,
        admin2.personId,
        admin3.personId,
      ]);
      expect(privileged.approvers?.escalationReason).toBeUndefined();
    } finally {
      await db
        .insertInto("entitlement_owner")
        .values({ entitlement_id: String(stdOtherEntId), person_id: String(owner2.personId) })
        .execute();
      await setApprovalsSettings({ standardMode: "owner_or_admin" });
    }
  });

  it("does not mark cancelled extension audit events as escalated decisions", async () => {
    await setApprovalsSettings({ standardMode: "owner_only" });
    const { outbox } = createFakeOutbox();
    try {
      const grant = await db
        .insertInto("access_grant")
        .values({
          person_id: String(owner1.personId),
          entitlement_id: String(stdEntId),
          origin: "import",
          status: "active",
          valid_from: new Date(clock.now().getTime() - 86400000),
          expires_at: new Date(clock.now().getTime() - 1000),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const request = await seedRequest({
        author: owner1,
        items: [
          {
            entitlementId: stdEntId,
            itemKind: "extension",
            grantId: Number(grant.id),
            requestedUntil: new Date(clock.now().getTime() + 86400000),
          },
        ],
      });
      const itemId = request.itemIds[0] ?? 0;
      expect((await approversOf(db, itemId, { clock })).approvers?.escalationReason).toBe(
        "no_other_owner",
      );
      await expect(
        decideRequestItemWithExtension(
          db,
          admin1,
          itemId,
          { decision: "approved" },
          { clock, outbox, notify: async () => {} },
          async () => {},
        ),
      ).rejects.toMatchObject({ code: "conflict" });
      const audit = await db
        .selectFrom("audit_event")
        .select("details")
        .where("action", "=", AUDIT_ACTION.REQUEST_ITEM_CANCELLED)
        .where("object_id", "=", String(itemId))
        .executeTakeFirstOrThrow();
      expect(audit.details).toMatchObject({ reason: "grant_revoked" });
      expect(audit.details).not.toHaveProperty("escalationReason");
      await db
        .updateTable("access_grant")
        .set({ expires_at: new Date(clock.now().getTime() + 86400000) })
        .where("id", "=", grant.id)
        .execute();
      const validRequest = await seedRequest({
        author: owner1,
        items: [
          {
            entitlementId: stdEntId,
            itemKind: "extension",
            grantId: Number(grant.id),
            requestedUntil: new Date(clock.now().getTime() + 172800000),
          },
        ],
      });
      await decideRequestItemWithExtension(
        db,
        admin1,
        validRequest.itemIds[0] ?? 0,
        { decision: "approved" },
        { clock, outbox, notify: async () => {} },
        async () => {},
      );
      const extended = await db
        .selectFrom("audit_event")
        .select("details")
        .where("action", "=", AUDIT_ACTION.GRANT_EXTENDED)
        .where("object_id", "=", grant.id)
        .executeTakeFirstOrThrow();
      expect(extended.details).toMatchObject({ escalationReason: "no_other_owner" });
    } finally {
      await setApprovalsSettings({ standardMode: "owner_or_admin" });
    }
  });

  it("removes person from approver pool immediately when admin role is revoked", async () => {
    const { outbox } = createFakeOutbox();
    const notify = async () => {};

    const req = await seedRequest({
      author: user1,
      items: [{ entitlementId: privEnt1Id }],
    });
    const itemId = req.itemIds[0] ?? 0;

    const beforePool = await approversOf(db, itemId, { clock });
    expect(beforePool.eligiblePersonIds).toContain(admin3.personId);

    try {
      await revokeAdminRole(db, admin1, admin3.userId, { clock });

      const afterPool = await approversOf(db, itemId, { clock });
      expect(afterPool.eligiblePersonIds).not.toContain(admin3.personId);

      await expect(
        decideRequestItemWithExtension(
          db,
          { ...admin3, role: "user" },
          itemId,
          { decision: "approved" },
          { clock, outbox, notify },
          async () => {},
        ),
      ).rejects.toMatchObject({ code: "forbidden" });
    } finally {
      await db
        .updateTable("auth_user")
        .set({ role: "admin" })
        .where("id", "=", admin3.userId)
        .execute();
    }
  });

  it("rolls back approval and grant if outbox enqueue throws", async () => {
    const req = await seedRequest({
      author: user1,
      items: [{ entitlementId: stdNoOwnerEntId }],
    });
    const itemId = req.itemIds[0] ?? 0;

    const failingOutbox: OutboxService = {
      enqueue: async () => {
        throw new Error("Simulated queue failure");
      },
    };
    await expect(
      decideRequestItemWithExtension(
        db,
        admin1,
        itemId,
        { decision: "approved" },
        { clock, outbox: failingOutbox, notify: async () => {} },
        async () => {},
      ),
    ).rejects.toThrow("Simulated queue failure");

    const itemAfter = await db
      .selectFrom("request_item")
      .select("status")
      .where("id", "=", String(itemId))
      .executeTakeFirstOrThrow();
    expect(itemAfter.status).toBe("pending");
    expect(
      await db
        .selectFrom("approval")
        .select("id")
        .where("request_item_id", "=", String(itemId))
        .execute(),
    ).toHaveLength(0);
    expect(
      await db
        .selectFrom("access_grant")
        .select("id")
        .where("request_item_id", "=", String(itemId))
        .execute(),
    ).toHaveLength(0);
  });

  it("handles concurrent decision race with exactly one decision and one grant", async () => {
    const { outbox } = createFakeOutbox();
    const notify = async () => {};

    const req = await seedRequest({
      author: user1,
      items: [{ entitlementId: privEnt1Id }],
    });
    const itemId = req.itemIds[0] ?? 0;

    const results = await Promise.allSettled([
      decideRequestItemWithExtension(
        db,
        admin1,
        itemId,
        { decision: "approved" },
        { clock, outbox, notify },
        async () => {},
      ),
      decideRequestItemWithExtension(
        db,
        admin2,
        itemId,
        { decision: "approved" },
        { clock, outbox, notify },
        async () => {},
      ),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    if (rejected[0]?.status === "rejected") {
      expect(rejected[0].reason).toMatchObject({
        code: "conflict",
        details: { reason: "already_decided" },
      });
    }

    const approvals = await db
      .selectFrom("approval")
      .select("id")
      .where("request_item_id", "=", String(itemId))
      .execute();
    const grants = await db
      .selectFrom("access_grant")
      .select("id")
      .where("request_item_id", "=", String(itemId))
      .execute();
    expect(approvals).toHaveLength(1);
    expect(grants).toHaveLength(1);
  });

  it("auto-cancels with term_passed or already_granted instead of failing with internal error", async () => {
    const { outbox } = createFakeOutbox();
    const notify = async () => {};
    const targetUser = await seedUser("appr.expireuser", "Expire User", "user");

    const pastExpiry = new Date(clock.now().getTime() + 60_000);
    const reqExpired = await seedRequest({
      author: targetUser,
      items: [{ entitlementId: stdNoOwnerEntId, requestedUntil: pastExpiry }],
    });
    const expiredItemId = reqExpired.itemIds[0] ?? 0;

    clock.advanceBy(120_000);
    const resExpired = await decideRequestItemWithExtension(
      db,
      admin1,
      expiredItemId,
      { decision: "approved" },
      { clock, outbox, notify },
      async () => {},
    );
    expect(resExpired.item.status).toBe("cancelled");
    expect(resExpired.item.cancelReason).toBe("term_passed");

    const reqAfterExpired = await db
      .selectFrom("request")
      .select(["status", "closed_at"])
      .where("id", "=", String(reqExpired.requestId))
      .executeTakeFirstOrThrow();
    expect(reqAfterExpired.status).toBe("cancelled");
    expect(reqAfterExpired.closed_at).not.toBeNull();

    const audits = await sql<{ action: string; details: Record<string, unknown> }>`
      SELECT action, details FROM audit_event
      WHERE object_type = 'request_item' AND object_id = ${String(expiredItemId)}::bigint
    `.execute(db);
    expect(audits.rows[0]).toMatchObject({
      action: AUDIT_ACTION.REQUEST_ITEM_CANCELLED,
      details: { reason: "term_passed" },
    });

    // Open grant exists -> already_granted
    const reqDup = await seedRequest({
      author: targetUser,
      items: [{ entitlementId: stdNoOwnerEntId }],
    });
    const dupItemId = reqDup.itemIds[0] ?? 0;
    await db
      .insertInto("access_grant")
      .values({
        person_id: String(targetUser.personId),
        entitlement_id: String(stdNoOwnerEntId),
        origin: "import",
        status: "active",
      })
      .execute();

    const resDup = await decideRequestItemWithExtension(
      db,
      admin1,
      dupItemId,
      { decision: "approved" },
      { clock, outbox, notify },
      async () => {},
    );
    expect(resDup.item.status).toBe("cancelled");
    expect(resDup.item.cancelReason).toBe("already_granted");
  });

  it("flags privileged item of sole admin as noApprover and runs the onboarding hook once", async () => {
    const { outbox } = createFakeOutbox();
    const notify = async () => {};
    const onbHire = await seedUser("appr.onbhire", "Onboard Hire", "user");

    // Remove admin2 and admin3 temporarily so admin1 is the sole admin
    try {
      await revokeAdminRole(db, admin1, admin2.userId, { clock });
      const admin3Row = await db
        .selectFrom("auth_user")
        .select("role")
        .where("id", "=", admin3.userId)
        .executeTakeFirstOrThrow();
      if (admin3Row.role === "admin") {
        await revokeAdminRole(db, admin1, admin3.userId, { clock });
      }

      const soleAdminReq = await seedRequest({
        author: admin1,
        items: [{ entitlementId: privEnt1Id }],
      });
      const soleItemId = soleAdminReq.itemIds[0] ?? 0;

      const pool = await approversOf(db, soleItemId, { clock });
      expect(pool.approvers?.noApprover).toBe(true);
      expect(pool.eligiblePersonIds).toEqual([]);

      const queue = await listPendingApprovals(db, admin1, {}, { clock });
      expect(queue.items.some((entry) => entry.itemId === soleItemId)).toBe(false);
      const soleEntry = queue.noApprover?.find((entry) => entry.itemId === soleItemId);
      expect(soleEntry).toBeDefined();
      expect(soleEntry?.isOwn).toBe(true);
    } finally {
      // Restore admin2 and admin3 for remaining tests
      await db
        .updateTable("auth_user")
        .set({ role: "admin" })
        .where("id", "in", [admin2.userId, admin3.userId])
        .execute();
    }

    // Onboarding extension point fires once on first final approval only
    const onboardingCalls: number[] = [];
    const reqOnb = await seedRequest({
      author: admin1,
      beneficiary: onbHire,
      kind: "onboarding",
      items: [{ entitlementId: privEnt2Id }, { entitlementId: stdEntId }],
    });
    const onbPrivItemId = reqOnb.itemIds[0] ?? 0;
    const onbStdItemId = reqOnb.itemIds[1] ?? 0;

    await decideRequestItemWithExtension(
      db,
      admin2,
      onbPrivItemId,
      { decision: "approved" },
      {
        clock,
        outbox,
        notify,
        onOnboardingFirstItemApproved: async (_trx, ctx) => {
          onboardingCalls.push(ctx.itemId);
        },
      },
      async () => {},
    );
    // Step 1 of 2 must NOT trigger onboarding account creation
    expect(onboardingCalls).toEqual([]);

    await decideRequestItemWithExtension(
      db,
      owner1,
      onbStdItemId,
      { decision: "approved" },
      {
        clock,
        outbox,
        notify,
        onOnboardingFirstItemApproved: async (_trx, ctx) => {
          onboardingCalls.push(ctx.itemId);
        },
      },
      async () => {},
    );
    expect(onboardingCalls).toEqual([onbStdItemId]);

    // Step 2 of onbPrivItemId must NOT fire onboarding hook a second time
    await decideRequestItemWithExtension(
      db,
      admin3,
      onbPrivItemId,
      { decision: "approved" },
      {
        clock,
        outbox,
        notify,
        onOnboardingFirstItemApproved: async (_trx, ctx) => {
          onboardingCalls.push(ctx.itemId);
        },
      },
      async () => {},
    );
    expect(onboardingCalls).toEqual([onbStdItemId]);
  });

  it("respects approvals_required=1 override under owner_then_admin and paginates queues", async () => {
    const { outbox } = createFakeOutbox();
    const notify = async () => {};

    const overrideEntId = Number(
      (
        await db
          .insertInto("entitlement")
          .values({
            system_id: systemId,
            code: "std-override-one",
            name: "Standard Override One",
            external_ref: JSON.stringify({ object: "/std-override-one" }),
            approval_class: "standard",
            approvals_required: 1,
            is_requestable: true,
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id,
    );
    await db
      .insertInto("entitlement_owner")
      .values({ entitlement_id: String(overrideEntId), person_id: String(owner1.personId) })
      .execute();

    try {
      await setApprovalsSettings({ standardMode: "owner_then_admin" });
      const req = await seedRequest({
        author: user1,
        items: [{ entitlementId: overrideEntId }],
      });
      const itemId = req.itemIds[0] ?? 0;

      // Admin cannot decide step 1 even with override=1
      await expect(
        decideRequestItemWithExtension(
          db,
          admin1,
          itemId,
          { decision: "approved" },
          { clock, outbox, notify },
          async () => {},
        ),
      ).rejects.toMatchObject({ code: "forbidden" });
      // Owner approves and item is immediately approved (1 of 1)
      const res = await decideRequestItemWithExtension(
        db,
        owner1,
        itemId,
        { decision: "approved" },
        { clock, outbox, notify },
        async () => {},
      );
      expect(res.step).toBe(1);
      expect(res.item.stepsTotal).toBe(1);
      expect(res.item.status).toBe("approved");
    } finally {
      await setApprovalsSettings({ standardMode: "owner_or_admin" });
    }

    // Pagination on listDecidedApprovals
    const p1 = await listDecidedApprovals(db, admin1, { limit: 1 }, { clock });
    expect(p1.items).toHaveLength(1);
    expect(p1.nextCursor).not.toBeNull();
    const p2 = await listDecidedApprovals(
      db,
      admin1,
      { limit: 1, cursor: p1.nextCursor ?? undefined },
      { clock },
    );
    expect(p2.items).toHaveLength(1);
    expect(p2.items[0]?.item.itemId).not.toBe(p1.items[0]?.item.itemId);
  });

  it("routes pending item whose required steps shrank after step 1 to admin noApprover and makes admin decision final", async () => {
    const { outbox, enqueued } = createFakeOutbox();
    const notify = async () => {};

    const privSettingsEntId = Number(
      (
        await db
          .insertInto("entitlement")
          .values({
            system_id: systemId,
            code: "priv-settings-driven",
            name: "Privileged Settings Driven",
            external_ref: JSON.stringify({ object: "/priv-settings-driven" }),
            approval_class: "privileged",
            approvals_required: null,
            is_requestable: true,
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id,
    );

    try {
      await setApprovalsSettings({ privilegedRequired: 2, standardMode: "owner_then_admin" });

      const privReq = await seedRequest({
        author: user1,
        items: [{ entitlementId: privSettingsEntId }],
      });
      const privItemId = privReq.itemIds[0] ?? 0;

      const stdReq = await seedRequest({
        author: user2,
        items: [{ entitlementId: stdEntId }],
      });
      const stdItemId = stdReq.itemIds[0] ?? 0;

      // Step 1 approved while 2 steps are required
      await decideRequestItemWithExtension(
        db,
        admin1,
        privItemId,
        { decision: "approved" },
        { clock, outbox, notify },
        async () => {},
      );
      await decideRequestItemWithExtension(
        db,
        owner1,
        stdItemId,
        { decision: "approved" },
        { clock, outbox, notify },
        async () => {},
      );

      // Shrink required steps to 1 for both items
      await setApprovalsSettings({ privilegedRequired: 1, standardMode: "owner_or_admin" });

      const privPool = await approversOf(db, privItemId, { clock });
      expect(privPool.step).toBeUndefined();
      expect(privPool.stepsTotal).toBe(1);
      expect(privPool.approvers?.noApprover).toBe(true);

      const admin2Queue = await listPendingApprovals(db, admin2, {}, { clock });
      expect(admin2Queue.items.some((entry) => entry.itemId === privItemId)).toBe(false);
      expect(admin2Queue.noApprover?.some((entry) => entry.itemId === privItemId)).toBe(true);
      expect(admin2Queue.items.some((entry) => entry.itemId === stdItemId)).toBe(false);
      expect(admin2Queue.noApprover?.some((entry) => entry.itemId === stdItemId)).toBe(true);

      const owner2Queue = await listPendingApprovals(db, owner2, {}, { clock });
      expect(owner2Queue.items.some((entry) => entry.itemId === stdItemId)).toBe(false);
      expect(owner2Queue.noApprover).toBeUndefined();

      // Non-admin and prior step-1 approver cannot decide the stepless item
      await expect(
        decideRequestItemWithExtension(
          db,
          owner2,
          stdItemId,
          { decision: "approved" },
          { clock, outbox, notify },
          async () => {},
        ),
      ).rejects.toMatchObject({ code: "forbidden" });
      await expect(
        decideRequestItemWithExtension(
          db,
          admin1,
          privItemId,
          { decision: "approved" },
          { clock, outbox, notify },
          async () => {},
        ),
      ).rejects.toMatchObject({ code: "forbidden" });

      // Admin's approval on the stepless privileged item is final
      const finalApprove = await decideRequestItemWithExtension(
        db,
        admin2,
        privItemId,
        { decision: "approved" },
        { clock, outbox, notify },
        async () => {},
      );
      expect(finalApprove.step).toBe(2);
      expect(finalApprove.item.status).toBe("approved");
      expect(enqueued).toHaveLength(1);
      const grant = await db
        .selectFrom("access_grant")
        .select("status")
        .where("request_item_id", "=", String(privItemId))
        .executeTakeFirstOrThrow();
      expect(grant.status).toBe("pending");

      // Admin's rejection on the stepless standard item is final
      const finalReject = await decideRequestItemWithExtension(
        db,
        admin1,
        stdItemId,
        { decision: "rejected", comment: "Access no longer needed after policy change" },
        { clock, outbox, notify },
        async () => {},
      );
      expect(finalReject.step).toBe(2);
      expect(finalReject.item.status).toBe("rejected");
    } finally {
      await setApprovalsSettings({ privilegedRequired: 1, standardMode: "owner_or_admin" });
    }
  });

  it("reports owners_or_admins in owner_or_admin mode when both eligible owners and admins exist", async () => {
    const req = await seedRequest({
      author: user1,
      items: [{ entitlementId: stdEntId }, { entitlementId: stdNoOwnerEntId }],
    });
    const ownedItemId = req.itemIds[0] ?? 0;
    const unownedItemId = req.itemIds[1] ?? 0;

    const ownedPool = await approversOf(db, ownedItemId, { clock });
    expect(ownedPool.approvers?.kind).toBe("owners_or_admins");
    expect(ownedPool.approvers?.noApprover).toBe(false);
    expect(ownedPool.approvers?.people?.map((p) => p.id)).toEqual([owner1.personId]);
    expect(ownedPool.eligiblePersonIds).toContain(owner1.personId);
    expect(ownedPool.eligiblePersonIds).toContain(admin1.personId);

    const unownedPool = await approversOf(db, unownedItemId, { clock });
    expect(unownedPool.approvers?.kind).toBe("admins");
    expect(unownedPool.eligiblePersonIds).toContain(admin1.personId);

    const ownerSummary = {
      id: String(owner1.personId),
      login: owner1.login,
      full_name: "Owner One",
      kind: "employee",
      status: "active",
      title: null,
      team: null,
    };
    const settings = await getSettings(db);
    const ownersOnlyPool = resolveItemStepPool({
      itemId: 999,
      status: "pending",
      approvalClass: "standard",
      approvalsRequired: null,
      settings,
      authorId: String(user1.personId),
      beneficiaryId: String(user1.personId),
      priorApprovals: [],
      owners: [ownerSummary],
      admins: [],
    });
    expect(ownersOnlyPool.approvers?.kind).toBe("owners");
    expect(ownersOnlyPool.approvers?.people?.map((p) => p.id)).toEqual([owner1.personId]);
  });

  it("excludes system owners from primary approval pool when item owners exist across all standard modes", async () => {
    const { outbox } = createFakeOutbox();
    const notify = async () => {};
    const sysOwner = await seedUser("appr.b2.sysowner", "B2 System Owner", "user");
    const itemOwner1 = await seedUser("appr.b2.itemowner1", "B2 Item Owner 1", "user");
    const itemOwner2 = await seedUser("appr.b2.itemowner2", "B2 Item Owner 2", "user");

    const system = await db
      .insertInto("target_system")
      .values({ code: "b2-override", name: "B2 Override", connector_type: "keycloak", mark: 3 })
      .returning("id")
      .executeTakeFirstOrThrow();
    const mkEnt = async (
      code: string,
      approvalClass: "standard" | "privileged",
      reqs: 1 | 2 | null,
    ) =>
      Number(
        (
          await db
            .insertInto("entitlement")
            .values({
              system_id: system.id,
              code,
              name: code,
              external_ref: JSON.stringify({ object: `/${code}` }),
              approval_class: approvalClass,
              approvals_required: reqs,
              is_requestable: true,
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id,
      );

    const entOneOwnerId = await mkEnt("b2-one-owner", "standard", 1);
    const entTwoOwnersId = await mkEnt("b2-two-owners", "standard", 2);
    const entSystemOnlyId = await mkEnt("b2-system-only", "standard", 1);
    const entPrivId = await mkEnt("b2-priv", "privileged", 1);

    await setSystemOwners(db, admin1, "b2-override", { personIds: [sysOwner.personId] }, { clock });
    await setEntitlementOwners(
      db,
      admin1,
      entOneOwnerId,
      { personIds: [itemOwner1.personId] },
      { clock },
    );
    await setEntitlementOwners(
      db,
      admin1,
      entTwoOwnersId,
      { personIds: [itemOwner1.personId, itemOwner2.personId] },
      { clock },
    );
    await setEntitlementOwners(
      db,
      admin1,
      entPrivId,
      { personIds: [itemOwner1.personId] },
      { clock },
    );

    try {
      // 1) owner_or_admin: system owner is excluded when item owners exist; included when no item owners exist
      await setApprovalsSettings({ standardMode: "owner_or_admin" });
      const reqOrAdmin = await seedRequest({
        author: user1,
        items: [{ entitlementId: entOneOwnerId }, { entitlementId: entSystemOnlyId }],
      });
      const ownedItemId = reqOrAdmin.itemIds[0] ?? 0;
      const sysOnlyItemId = reqOrAdmin.itemIds[1] ?? 0;

      const ownedPool = await approversOf(db, ownedItemId, { clock });
      expect(ownedPool.approvers?.kind).toBe("owners_or_admins");
      expect(ownedPool.approvers?.people?.map((p) => p.id)).toEqual([itemOwner1.personId]);
      expect(ownedPool.eligiblePersonIds).toEqual([
        itemOwner1.personId,
        admin1.personId,
        admin2.personId,
        admin3.personId,
      ]);
      expect(ownedPool.eligiblePersonIds).not.toContain(sysOwner.personId);

      const sysOwnerQueue = await listPendingApprovals(db, sysOwner, {}, { clock });
      expect(sysOwnerQueue.items.some((entry) => entry.itemId === ownedItemId)).toBe(false);
      expect(sysOwnerQueue.items.some((entry) => entry.itemId === sysOnlyItemId)).toBe(true);

      await expect(
        decideRequestItemWithExtension(
          db,
          sysOwner,
          ownedItemId,
          { decision: "approved" },
          { clock, outbox, notify },
          async () => {},
        ),
      ).rejects.toMatchObject({ code: "forbidden", details: { reason: "not_eligible" } });

      const sysOnlyPool = await approversOf(db, sysOnlyItemId, { clock });
      expect(sysOnlyPool.approvers?.escalationReason).toBeUndefined();
      expect(sysOnlyPool.eligiblePersonIds).toContain(sysOwner.personId);

      // 2) owner_only (1-step and 2-step): only item owners decide on both steps while available
      await setApprovalsSettings({ standardMode: "owner_only" });
      const reqOwnerOnly = await seedRequest({
        author: user1,
        items: [
          { entitlementId: entOneOwnerId },
          { entitlementId: entTwoOwnersId },
          { entitlementId: entSystemOnlyId },
          { entitlementId: entPrivId },
        ],
      });
      const ooOneId = reqOwnerOnly.itemIds[0] ?? 0;
      const ooTwoId = reqOwnerOnly.itemIds[1] ?? 0;
      const ooSysId = reqOwnerOnly.itemIds[2] ?? 0;
      const ooPrivId = reqOwnerOnly.itemIds[3] ?? 0;

      const ooOnePool = await approversOf(db, ooOneId, { clock });
      expect(ooOnePool.eligiblePersonIds).toEqual([itemOwner1.personId]);
      expect(ooOnePool.approvers).toMatchObject({ kind: "owners", noOwner: false });
      expect(ooOnePool.approvers?.escalationReason).toBeUndefined();

      const ooSysPool = await approversOf(db, ooSysId, { clock });
      expect(ooSysPool.eligiblePersonIds).toEqual([sysOwner.personId]);
      expect(ooSysPool.approvers).toMatchObject({ kind: "owners", noOwner: false });
      expect(ooSysPool.approvers?.escalationReason).toBeUndefined();

      // Privileged item remains admin-only regardless of item or system owners
      const ooPrivPool = await approversOf(db, ooPrivId, { clock });
      expect(ooPrivPool.eligiblePersonIds).toEqual([
        admin1.personId,
        admin2.personId,
        admin3.personId,
      ]);
      expect(ooPrivPool.eligiblePersonIds).not.toContain(itemOwner1.personId);
      expect(ooPrivPool.eligiblePersonIds).not.toContain(sysOwner.personId);

      // 2-step with 2 item owners: step 1 = [itemOwner1, itemOwner2], step 2 after itemOwner1 = [itemOwner2] (never sysOwner)
      const ooTwoStep1 = await approversOf(db, ooTwoId, { clock });
      expect(ooTwoStep1.eligiblePersonIds).toEqual([itemOwner1.personId, itemOwner2.personId]);
      await decideRequestItemWithExtension(
        db,
        itemOwner1,
        ooTwoId,
        { decision: "approved" },
        { clock, outbox, notify },
        async () => {},
      );
      const ooTwoStep2 = await approversOf(db, ooTwoId, { clock });
      expect(ooTwoStep2.step).toBe(2);
      expect(ooTwoStep2.eligiblePersonIds).toEqual([itemOwner2.personId]);
      expect(ooTwoStep2.approvers?.escalationReason).toBeUndefined();
      await expect(
        decideRequestItemWithExtension(
          db,
          sysOwner,
          ooTwoId,
          { decision: "approved" },
          { clock, outbox, notify },
          async () => {},
        ),
      ).rejects.toMatchObject({ code: "forbidden", details: { reason: "not_eligible" } });

      // 3) owner_then_admin: step 1 = only itemOwner1 (never sysOwner), step 2 = admins
      await setApprovalsSettings({ standardMode: "owner_then_admin" });
      const reqThen = await seedRequest({
        author: user1,
        items: [{ entitlementId: entOneOwnerId }],
      });
      const thenItemId = reqThen.itemIds[0] ?? 0;
      const thenPool1 = await approversOf(db, thenItemId, { clock });
      expect(thenPool1.eligiblePersonIds).toEqual([itemOwner1.personId]);
      expect(thenPool1.approvers?.escalationReason).toBeUndefined();
      await expect(
        decideRequestItemWithExtension(
          db,
          sysOwner,
          thenItemId,
          { decision: "approved" },
          { clock, outbox, notify },
          async () => {},
        ),
      ).rejects.toMatchObject({ code: "forbidden", details: { reason: "not_eligible" } });
    } finally {
      await setApprovalsSettings({ standardMode: "owner_or_admin" });
    }
  });

  it("falls back to system owners when item owners are excluded or disabled, and recalculates on owner changes", async () => {
    const { outbox } = createFakeOutbox();
    const notify = async () => {};
    const sysOwner = await seedUser("appr.b2fb.sysowner", "B2FB Sys Owner", "user");
    const itemOwner = await seedUser("appr.b2fb.itemowner", "B2FB Item Owner", "user");

    const system = await db
      .insertInto("target_system")
      .values({ code: "b2-fallback", name: "B2 Fallback", connector_type: "keycloak", mark: 4 })
      .returning("id")
      .executeTakeFirstOrThrow();
    const ent = await db
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: "b2-fb-ent",
        name: "B2 Fallback Ent",
        external_ref: JSON.stringify({ object: "/b2-fb-ent" }),
        approval_class: "standard",
        approvals_required: 2,
        is_requestable: true,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const entId = Number(ent.id);

    await setSystemOwners(db, admin1, "b2-fallback", { personIds: [sysOwner.personId] }, { clock });

    try {
      await setApprovalsSettings({ standardMode: "owner_only" });

      // Start with NO item owners -> primary pool is system owner
      const req = await seedRequest({
        author: user1,
        items: [{ entitlementId: entId }],
      });
      const itemId = req.itemIds[0] ?? 0;
      expect((await approversOf(db, itemId, { clock })).eligiblePersonIds).toEqual([
        sysOwner.personId,
      ]);

      // Add item owner dynamically -> pending pool drops system owner and uses item owner
      await setEntitlementOwners(db, admin1, entId, { personIds: [itemOwner.personId] }, { clock });
      const afterAdd = await approversOf(db, itemId, { clock });
      expect(afterAdd.eligiblePersonIds).toEqual([itemOwner.personId]);
      expect(afterAdd.approvers?.escalationReason).toBeUndefined();

      // Remove item owner dynamically -> pending pool restores system owner
      await setEntitlementOwners(db, admin1, entId, { personIds: [] }, { clock });
      const afterRemove = await approversOf(db, itemId, { clock });
      expect(afterRemove.eligiblePersonIds).toEqual([sysOwner.personId]);
      expect(afterRemove.approvers?.escalationReason).toBeUndefined();

      // Re-add item owner: step 1 goes to itemOwner; after itemOwner approves, step 2 falls back to sysOwner (before admins)
      await setEntitlementOwners(db, admin1, entId, { personIds: [itemOwner.personId] }, { clock });
      await decideRequestItemWithExtension(
        db,
        itemOwner,
        itemId,
        { decision: "approved" },
        { clock, outbox, notify },
        async () => {},
      );
      const step2Pool = await approversOf(db, itemId, { clock });
      expect(step2Pool.step).toBe(2);
      expect(step2Pool.eligiblePersonIds).toEqual([sysOwner.personId]);
      expect(step2Pool.approvers).toMatchObject({
        kind: "owners",
        escalationReason: "no_other_owner",
      });
      const step2Done = await decideRequestItemWithExtension(
        db,
        sysOwner,
        itemId,
        { decision: "approved" },
        { clock, outbox, notify },
        async () => {},
      );
      expect(step2Done.item.status).toBe("approved");

      // Disabled item owner -> loadActiveOwnersByEntitlement skips disabled person, falls back to sysOwner
      const reqDisabled = await seedRequest({
        author: user2,
        items: [{ entitlementId: entId }],
      });
      const disabledItemId = reqDisabled.itemIds[0] ?? 0;
      await db
        .updateTable("person")
        .set({ status: "disabled", disabled_at: clock.now() })
        .where("id", "=", String(itemOwner.personId))
        .execute();
      const disabledPool = await approversOf(db, disabledItemId, { clock });
      expect(disabledPool.eligiblePersonIds).toEqual([sysOwner.personId]);
      await db
        .updateTable("person")
        .set({ status: "active", disabled_at: null })
        .where("id", "=", String(itemOwner.personId))
        .execute();

      // Both item owner (author) and system owner (beneficiary) excluded -> escalates to admins
      const reqBothExcluded = await seedRequest({
        author: itemOwner,
        beneficiary: sysOwner,
        items: [{ entitlementId: entId }],
      });
      const bothExclPool = await approversOf(db, reqBothExcluded.itemIds[0] ?? 0, { clock });
      expect(bothExclPool.approvers).toMatchObject({
        kind: "admins",
        noOwner: false,
        escalationReason: "no_other_owner",
      });
      expect(bothExclPool.eligiblePersonIds).toEqual([
        admin1.personId,
        admin2.personId,
        admin3.personId,
      ]);

      // Dual-level ownership: sysOwner2 is system_owner only; sysOwner is BOTH system_owner and entitlement_owner.
      // Primary pool must include sysOwner (alongside itemOwner) and exclude sysOwner2.
      const sysOwner2 = await seedUser("appr.b2fb.sysowner2", "B2FB Sys Owner 2", "user");
      await setSystemOwners(
        db,
        admin1,
        "b2-fallback",
        { personIds: [sysOwner.personId, sysOwner2.personId] },
        { clock },
      );
      await setEntitlementOwners(
        db,
        admin1,
        entId,
        { personIds: [itemOwner.personId, sysOwner.personId] },
        { clock },
      );
      const dualReq = await seedRequest({
        author: user2,
        items: [{ entitlementId: entId }],
      });
      const dualPool = await approversOf(db, dualReq.itemIds[0] ?? 0, { clock });
      expect(new Set(dualPool.eligiblePersonIds)).toEqual(
        new Set([itemOwner.personId, sysOwner.personId]),
      );
      expect(dualPool.eligiblePersonIds).not.toContain(sysOwner2.personId);
    } finally {
      await db
        .updateTable("person")
        .set({ status: "active", disabled_at: null })
        .where("id", "=", String(itemOwner.personId))
        .execute();
      await setApprovalsSettings({ standardMode: "owner_or_admin" });
    }
  });
});
