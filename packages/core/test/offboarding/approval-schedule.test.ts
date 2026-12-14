import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { ConnectorSchemaMap } from "@dopusk/connector-kit";
import { FAKE_CONNECTOR_SCHEMA } from "@dopusk/connector-kit/testing";
import { type OffboardOwnershipTransfer, offboardOwnershipTransferSchema } from "@dopusk/contract";
import {
  createApiBoss,
  type DopuskDatabase,
  grantAppRolePrivileges,
  migratePgBoss,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import type { PgBoss } from "pg-boss";
import {
  type Actor,
  AUDIT_ACTION,
  approveOffboarding as approvePlan,
  cancelOffboarding,
  createOutbox,
  executeMcpOffboarding,
  executeScheduledOffboarding,
  getPersonCard,
  type OffboardPlanOptions,
  type OutboxService,
  previewOffboarding,
  rejectOffboarding,
  requestOffboarding,
  rescheduleOffboarding,
  runOffboardingSweep,
} from "../../src/index";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

describe("offboarding approval and scheduled effective date", () => {
  let tdb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  let outbox: OutboxService;
  const clock = new ManualClock("2026-12-01T09:00:00.000Z");

  let adminOne: Actor;
  let adminTwo: Actor;
  let adminOneId: string;
  let adminTwoId: string;
  let options: OffboardPlanOptions;
  let seq = 0;

  const connectorSchemas: ConnectorSchemaMap = {
    keycloak: {
      ...FAKE_CONNECTOR_SCHEMA,
      type: "keycloak",
      capabilities: ["ensureAccount", "disableAccount"],
    },
  };

  async function createPerson(
    login: string,
    role: "admin" | "user" = "user",
  ): Promise<{ personId: string; userId: string }> {
    const person = await db
      .insertInto("person")
      .values({
        login,
        full_name: login,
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
        name: login,
        email: `${login}@example.com`,
        email_verified: true,
        role,
        banned: false,
        person_id: person.id,
        locale: "en",
      })
      .execute();
    return { personId: person.id, userId };
  }

  async function newLeaver(): Promise<string> {
    seq += 1;
    return (await createPerson(`plan.leaver.${seq}`)).personId;
  }

  async function setApproval(enabled: boolean): Promise<void> {
    const value = JSON.stringify(enabled);
    await db
      .insertInto("setting")
      .values({ key: "offboardingRequiresApproval", value, revision: 1, updated_at: clock.now() })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value }))
      .execute();
  }

  const request = (actor: Actor, personId: string, body: Record<string, unknown> = {}) =>
    requestOffboarding(
      db,
      actor,
      Number(personId),
      { justification: "Leaves the team", ...body },
      options,
    );

  const statusOf = async (personId: string) =>
    (
      await db
        .selectFrom("person")
        .select("status")
        .where("id", "=", personId)
        .executeTakeFirstOrThrow()
    ).status;

  const planOf = (personId: string) =>
    db.selectFrom("offboarding_plan").selectAll().where("person_id", "=", personId).execute();

  async function approveOffboarding(
    database: DopuskDatabase,
    actor: Actor,
    personId: number,
    opts: OffboardPlanOptions,
  ) {
    const plan = await database
      .selectFrom("offboarding_plan")
      .selectAll()
      .where("person_id", "=", String(personId))
      .where("status", "in", ["pending_approval", "scheduled"])
      .executeTakeFirst();
    return approvePlan(
      database,
      actor,
      personId,
      {
        planId: Number(plan?.id ?? 1),
        effectiveAt: plan?.effective_at?.toISOString() ?? null,
        ownershipTransfer:
          plan?.ownership_transfer == null
            ? null
            : offboardOwnershipTransferSchema.parse(plan.ownership_transfer),
      },
      opts,
    );
  }

  const auditActions = async (personId: string) =>
    (
      await db
        .selectFrom("audit_event")
        .select("action")
        .where("object_type", "=", "person")
        .where("object_id", "=", personId)
        .orderBy("id")
        .execute()
    ).map((row) => row.action);

  const offboardingRequests = async (personId: string) =>
    db
      .selectFrom("request")
      .select("id")
      .where("beneficiary_id", "=", personId)
      .where("kind", "=", "offboarding")
      .execute();

  async function executionJobs(planId: number): Promise<Array<{ effectiveAt: string }>> {
    const rows = await sql<{ data: { planId: number; effectiveAt: string } }>`
      SELECT data FROM pgboss.job
      WHERE name = 'offboarding.execute' AND (data->>'planId')::int = ${planId}
      ORDER BY created_on
    `.execute(db);
    return rows.rows.map((row) => ({ effectiveAt: row.data.effectiveAt }));
  }

  const at = (offsetMs: number) => new Date(clock.now().getTime() + offsetMs).toISOString();

  async function systemWithEntitlement(
    ownerId: string,
  ): Promise<{ code: string; entitlementId: string }> {
    seq += 1;
    const system = await db
      .insertInto("target_system")
      .values({
        code: `plan-held-sys-${seq}`,
        name: `Plan Held System ${seq}`,
        connector_type: "keycloak",
        mark: 0,
      })
      .returning(["id", "code"])
      .executeTakeFirstOrThrow();
    await db
      .insertInto("system_owner")
      .values({ system_id: system.id, person_id: ownerId })
      .execute();
    const entitlement = await db
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: `plan-held-ent-${seq}`,
        name: `Plan Held Entitlement ${seq}`,
        external_ref: { object: "/team" },
        approval_class: "standard",
        term_policy: "perpetual",
        reconcile_mode: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return { code: system.code, entitlementId: entitlement.id };
  }

  beforeAll(async () => {
    tdb = await createTestDatabase();
    db = tdb.appDb;
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    boss = createApiBoss(tdb.url);
    await boss.start();
    outbox = createOutbox({ boss });

    const one = await createPerson("plan.admin1", "admin");
    const two = await createPerson("plan.admin2", "admin");
    const actorOf = (login: string, ids: { personId: string; userId: string }): Actor => ({
      kind: "user",
      userId: ids.userId,
      personId: Number(ids.personId),
      login,
      role: "admin",
      locale: "en",
    });
    adminOneId = one.personId;
    adminTwoId = two.personId;
    adminOne = actorOf("plan.admin1", one);
    adminTwo = actorOf("plan.admin2", two);
    options = { clock, outbox, connectorSchemas, boss };
  }, 120_000);

  afterAll(async () => {
    await boss.stop().catch(() => {});
    await tdb.stop();
  });

  describe("approval gate", () => {
    it("offboards at once while the setting is off and the date is omitted or not in the future", async () => {
      await setApproval(false);
      const immediate = await newLeaver();
      const result = await request(adminOne, immediate);
      expect("kind" in result && result.kind).toBe("offboarding");
      expect(await statusOf(immediate)).toBe("disabled");

      const pastDate = await newLeaver();
      const pastResult = await request(adminOne, pastDate, { effectiveAt: at(-MINUTE) });
      expect("kind" in pastResult).toBe(true);
      expect(await statusOf(pastDate)).toBe("disabled");
      expect(await planOf(pastDate)).toEqual([]);
    });

    it("keeps the person active behind a pending plan and lets only a second admin approve", async () => {
      await setApproval(true);
      const leaver = await newLeaver();

      const plan = await request(adminOne, leaver);
      expect("kind" in plan).toBe(false);
      expect(plan).toMatchObject({ status: "pending_approval", personId: Number(leaver) });
      expect(await statusOf(leaver)).toBe("active");
      expect(await offboardingRequests(leaver)).toEqual([]);
      expect(await auditActions(leaver)).toEqual([AUDIT_ACTION.PERSON_OFFBOARDING_REQUESTED]);

      const card = await getPersonCard(db, adminOne, Number(leaver), { clock });
      expect(card.offboardingPlan).toMatchObject({ status: "pending_approval" });

      await expect(approveOffboarding(db, adminOne, Number(leaver), options)).rejects.toMatchObject(
        { code: "forbidden", details: { reason: "own_request" } },
      );
      expect(await statusOf(leaver)).toBe("active");

      const approved = await approveOffboarding(db, adminTwo, Number(leaver), options);
      expect(approved).toMatchObject({ status: "completed" });
      expect(approved.requestId).toBeGreaterThan(0);
      expect(await statusOf(leaver)).toBe("disabled");
      expect((await offboardingRequests(leaver)).length).toBe(1);
      expect(await auditActions(leaver)).toEqual([
        AUDIT_ACTION.PERSON_OFFBOARDING_REQUESTED,
        AUDIT_ACTION.PERSON_OFFBOARDING_APPROVED,
        AUDIT_ACTION.PERSON_OFFBOARDED,
      ]);
    });

    it("forbids acting on one's own offboarding and refuses a duplicate open plan", async () => {
      await setApproval(true);
      await expect(request(adminOne, adminOneId)).rejects.toMatchObject({
        code: "forbidden",
        details: { reason: "own_account" },
      });
      await expect(
        approveOffboarding(db, adminTwo, Number(adminTwoId), options),
      ).rejects.toMatchObject({ code: "forbidden", details: { reason: "own_account" } });

      const leaver = await newLeaver();
      await request(adminOne, leaver);
      await expect(request(adminTwo, leaver)).rejects.toMatchObject({
        code: "conflict",
        details: { reason: "offboarding_already_open" },
      });
      expect((await planOf(leaver)).length).toBe(1);
    });

    it("refuses the last active admin and an already disabled person", async () => {
      await setApproval(true);
      await db
        .updateTable("auth_user")
        .set({ banned: true })
        .where("id", "=", "u-plan.admin1")
        .execute();
      try {
        await expect(request(adminOne, adminTwoId)).rejects.toMatchObject({
          code: "conflict",
          details: { reason: "last_admin" },
        });
      } finally {
        await db
          .updateTable("auth_user")
          .set({ banned: false })
          .where("id", "=", "u-plan.admin1")
          .execute();
      }

      const leaver = await newLeaver();
      await db
        .updateTable("person")
        .set({ status: "disabled", disabled_at: clock.now() })
        .where("id", "=", leaver)
        .execute();
      await expect(request(adminOne, leaver)).rejects.toMatchObject({ code: "conflict" });
      expect(await planOf(leaver)).toEqual([]);
    });
  });

  describe("reject and cancel", () => {
    it("rejects a pending plan once, leaves the person active and allows a new request", async () => {
      await setApproval(true);
      const leaver = await newLeaver();
      await request(adminOne, leaver);

      await expect(
        rejectOffboarding(db, adminOne, Number(leaver), {}, options),
      ).rejects.toMatchObject({ code: "forbidden", details: { reason: "own_request" } });

      const rejected = await rejectOffboarding(
        db,
        adminTwo,
        Number(leaver),
        { note: "Still needed" },
        options,
      );
      expect(rejected).toMatchObject({ status: "rejected" });
      expect(await statusOf(leaver)).toBe("active");

      await expect(
        rejectOffboarding(db, adminTwo, Number(leaver), {}, options),
      ).rejects.toMatchObject({ code: "conflict", details: { reason: "offboarding_not_open" } });
      await expect(approveOffboarding(db, adminTwo, Number(leaver), options)).rejects.toMatchObject(
        { code: "conflict", details: { reason: "offboarding_not_open" } },
      );
      expect(await auditActions(leaver)).toEqual([
        AUDIT_ACTION.PERSON_OFFBOARDING_REQUESTED,
        AUDIT_ACTION.PERSON_OFFBOARDING_REJECTED,
      ]);

      const again = await request(adminOne, leaver);
      expect(again).toMatchObject({ status: "pending_approval" });
      expect((await planOf(leaver)).map((plan) => plan.status).sort()).toEqual([
        "pending_approval",
        "rejected",
      ]);
    });

    it("cancels a scheduled plan once and its delayed job then does nothing", async () => {
      await setApproval(false);
      const leaver = await newLeaver();
      const plan = await request(adminOne, leaver, { effectiveAt: at(DAY) });
      if ("kind" in plan) throw new Error("expected a plan");
      expect(plan.status).toBe("scheduled");

      const cancelled = await cancelOffboarding(db, adminTwo, Number(leaver), {}, options);
      expect(cancelled).toMatchObject({ status: "cancelled" });
      await expect(
        cancelOffboarding(db, adminTwo, Number(leaver), {}, options),
      ).rejects.toMatchObject({ code: "conflict", details: { reason: "offboarding_not_open" } });

      clock.advanceBy(2 * DAY);
      try {
        expect(
          await executeScheduledOffboarding(db, plan.id, options, new Date(plan.effectiveAt ?? 0)),
        ).toBe("skipped");
        expect(await runOffboardingSweep(db, options)).toMatchObject({ executed: 0 });
      } finally {
        clock.advanceBy(-2 * DAY);
      }
      expect(await statusOf(leaver)).toBe("active");
      expect(await offboardingRequests(leaver)).toEqual([]);
      expect(await auditActions(leaver)).toEqual([
        AUDIT_ACTION.PERSON_OFFBOARDING_REQUESTED,
        AUDIT_ACTION.PERSON_OFFBOARDING_SCHEDULED,
        AUDIT_ACTION.PERSON_OFFBOARDING_CANCELLED,
      ]);
    });
  });

  describe("scheduled execution", () => {
    it("queues a delayed job with the plan and runs the offboarding exactly once at the date", async () => {
      await setApproval(false);
      const leaver = await newLeaver();
      const effectiveAt = at(3 * DAY);
      const plan = await request(adminOne, leaver, { effectiveAt });
      if ("kind" in plan) throw new Error("expected a plan");

      expect(plan).toMatchObject({ status: "scheduled", effectiveAt });
      expect(await statusOf(leaver)).toBe("active");
      expect(await executionJobs(plan.id)).toEqual([{ effectiveAt }]);

      expect(await executeScheduledOffboarding(db, plan.id, options, new Date(effectiveAt))).toBe(
        "skipped",
      );
      expect(await statusOf(leaver)).toBe("active");

      clock.advanceBy(3 * DAY);
      const outcomes = await Promise.all([
        executeScheduledOffboarding(db, plan.id, options, new Date(effectiveAt)),
        executeScheduledOffboarding(db, plan.id, options, new Date(effectiveAt)),
        executeScheduledOffboarding(db, plan.id, options),
      ]);
      expect(outcomes.filter((outcome) => outcome === "executed")).toHaveLength(1);
      expect(outcomes.filter((outcome) => outcome === "skipped")).toHaveLength(2);

      expect(await statusOf(leaver)).toBe("disabled");
      expect((await offboardingRequests(leaver)).length).toBe(1);
      expect((await planOf(leaver))[0]).toMatchObject({ status: "completed" });
      expect(
        (await auditActions(leaver)).filter((action) => action === AUDIT_ACTION.PERSON_OFFBOARDED),
      ).toHaveLength(1);
      expect(await runOffboardingSweep(db, options)).toEqual({
        executed: 0,
        blocked: 0,
        cancelled: 0,
      });
    });

    it("runs a plan the delayed job missed when the sweep finds it due", async () => {
      await setApproval(false);
      const leaver = await newLeaver();
      const plan = await request(adminOne, leaver, { effectiveAt: at(DAY) });
      if ("kind" in plan) throw new Error("expected a plan");

      clock.advanceBy(DAY + MINUTE);
      const swept = await runOffboardingSweep(db, options);
      expect(swept.executed).toBe(1);
      expect(await statusOf(leaver)).toBe("disabled");
      expect((await offboardingRequests(leaver)).length).toBe(1);
    });

    it("schedules at approval and executes it at the date when approval is required", async () => {
      await setApproval(true);
      const leaver = await newLeaver();
      const effectiveAt = at(5 * DAY);
      const pending = await request(adminOne, leaver, { effectiveAt });
      if ("kind" in pending) throw new Error("expected a plan");
      expect(await executionJobs(pending.id)).toEqual([]);

      const approved = await approveOffboarding(db, adminTwo, Number(leaver), options);
      expect(approved).toMatchObject({ status: "scheduled", effectiveAt });
      expect(await executionJobs(pending.id)).toEqual([{ effectiveAt }]);
      expect(await statusOf(leaver)).toBe("active");
      expect(await auditActions(leaver)).toEqual([
        AUDIT_ACTION.PERSON_OFFBOARDING_REQUESTED,
        AUDIT_ACTION.PERSON_OFFBOARDING_APPROVED,
        AUDIT_ACTION.PERSON_OFFBOARDING_SCHEDULED,
      ]);

      clock.advanceBy(5 * DAY);
      expect(
        await executeScheduledOffboarding(db, pending.id, options, new Date(effectiveAt)),
      ).toBe("executed");
      expect(await statusOf(leaver)).toBe("disabled");
    });

    it("queues the delayed job in the approving transaction, so a failure after it leaves no job", async () => {
      await setApproval(true);
      const leaver = await newLeaver();
      const pending = await request(adminOne, leaver, { effectiveAt: at(DAY) });
      if ("kind" in pending) throw new Error("expected a plan");

      const failingBoss = Object.assign(Object.create(boss), {
        send: async (
          name: string,
          data: object,
          sendOptions: Parameters<PgBoss["send"]>[2],
        ): Promise<string | null> => {
          await boss.send(name, data, sendOptions);
          throw new Error("failed after the job was queued");
        },
      });
      await expect(
        approveOffboarding(db, adminTwo, Number(leaver), { ...options, boss: failingBoss }),
      ).rejects.toThrow("failed after the job was queued");
      expect(await executionJobs(pending.id)).toEqual([]);
      expect((await planOf(leaver))[0]).toMatchObject({ status: "pending_approval" });
      expect(await auditActions(leaver)).toEqual([AUDIT_ACTION.PERSON_OFFBOARDING_REQUESTED]);

      const approved = await approveOffboarding(db, adminTwo, Number(leaver), options);
      expect(approved).toMatchObject({ status: "scheduled" });
      expect((await executionJobs(pending.id)).length).toBe(1);
      await cancelOffboarding(db, adminTwo, Number(leaver), {}, options);
    });

    it("turns the job of an earlier date into a no-op after a reschedule", async () => {
      await setApproval(false);
      const leaver = await newLeaver();
      const first = at(DAY);
      const second = at(3 * DAY);
      const plan = await request(adminOne, leaver, { effectiveAt: first });
      if ("kind" in plan) throw new Error("expected a plan");

      const moved = await rescheduleOffboarding(
        db,
        adminTwo,
        Number(leaver),
        { effectiveAt: second },
        options,
      );
      expect(moved).toMatchObject({ status: "scheduled", effectiveAt: second });
      expect((await executionJobs(plan.id)).map((job) => job.effectiveAt)).toEqual([first, second]);

      clock.advanceBy(DAY + MINUTE);
      expect(await executeScheduledOffboarding(db, plan.id, options, new Date(first))).toBe(
        "skipped",
      );
      expect(await runOffboardingSweep(db, options)).toMatchObject({ executed: 0 });
      expect(await statusOf(leaver)).toBe("active");

      clock.advanceBy(2 * DAY);
      expect(await executeScheduledOffboarding(db, plan.id, options, new Date(second))).toBe(
        "executed",
      );
      expect(await statusOf(leaver)).toBe("disabled");
    });

    it("requires fresh approval after an approved plan is rescheduled", async () => {
      await setApproval(true);
      const leaver = await newLeaver();
      const first = at(DAY);
      const second = at(2 * DAY);
      const plan = await request(adminOne, leaver, { effectiveAt: first });
      if ("kind" in plan) throw new Error("expected a plan");
      await approveOffboarding(db, adminTwo, Number(leaver), options);
      await db
        .updateTable("offboarding_plan")
        .set({ blocked_reason: "last_admin", blocked_at: clock.now() })
        .where("id", "=", String(plan.id))
        .execute();

      const moved = await rescheduleOffboarding(
        db,
        adminOne,
        Number(leaver),
        { effectiveAt: second },
        options,
      );
      expect(moved).toMatchObject({ status: "pending_approval", effectiveAt: second });
      expect(moved.approvedBy).toBeUndefined();
      expect(moved.approvedAt).toBeUndefined();
      expect(moved.blockedReason).toBeUndefined();
      expect((await planOf(leaver))[0]).toMatchObject({ blocked_reason: null, blocked_at: null });
      const event = await db
        .selectFrom("audit_event")
        .select("details")
        .where("object_type", "=", "person")
        .where("object_id", "=", leaver)
        .where("action", "=", AUDIT_ACTION.PERSON_OFFBOARDING_SCHEDULED)
        .orderBy("id", "desc")
        .executeTakeFirstOrThrow();
      expect(event.details).toMatchObject({
        approvalReset: true,
        previousEffectiveAt: first,
        effectiveAt: second,
      });
      expect(await executionJobs(plan.id)).toEqual([{ effectiveAt: first }]);
      await expect(approveOffboarding(db, adminOne, Number(leaver), options)).rejects.toMatchObject(
        {
          code: "forbidden",
          details: { reason: "own_request" },
        },
      );
      clock.advanceBy(2 * DAY + MINUTE);
      expect(await executeScheduledOffboarding(db, plan.id, options, new Date(first))).toBe(
        "skipped",
      );
      expect((await runOffboardingSweep(db, options)).executed).toBe(0);
      expect(await statusOf(leaver)).toBe("active");
      expect(await offboardingRequests(leaver)).toEqual([]);
      expect((await approveOffboarding(db, adminTwo, Number(leaver), options)).status).toBe(
        "completed",
      );
      expect(await statusOf(leaver)).toBe("disabled");

      const another = await newLeaver();
      const future = await request(adminOne, another, { effectiveAt: at(DAY) });
      if ("kind" in future) throw new Error("expected a plan");
      await approveOffboarding(db, adminTwo, Number(another), options);
      const past = at(-MINUTE);
      const movedToPast = await rescheduleOffboarding(
        db,
        adminOne,
        Number(another),
        { effectiveAt: past },
        options,
      );
      expect(movedToPast).toMatchObject({ status: "pending_approval", effectiveAt: past });
      expect(await statusOf(another)).toBe("active");
      expect(await offboardingRequests(another)).toEqual([]);
    });

    it("refuses to reschedule a pending plan without changing it", async () => {
      await setApproval(true);
      const leaver = await newLeaver();
      const first = at(DAY);
      const plan = await request(adminOne, leaver, {
        effectiveAt: first,
        ownershipTransfer: { defaultToPersonId: Number(adminTwoId) },
      });
      if ("kind" in plan) throw new Error("expected a plan");
      const second = at(2 * DAY);
      const before = (await planOf(leaver))[0];
      const audits = await auditActions(leaver);
      await expect(
        rescheduleOffboarding(
          db,
          adminOne,
          Number(leaver),
          { effectiveAt: second, ownershipTransfer: { defaultToPersonId: Number(adminOneId) } },
          options,
        ),
      ).rejects.toMatchObject({
        code: "conflict",
        details: { reason: "offboarding_not_scheduled" },
      });
      const after = (await planOf(leaver))[0];
      expect(after).toMatchObject({
        status: "pending_approval",
        effective_at: new Date(first),
        ownership_transfer: before?.ownership_transfer,
        approved_by: null,
        approved_at: null,
      });
      expect(await auditActions(leaver)).toEqual(audits);
      expect(await executionJobs(plan.id)).toEqual([]);
    });

    it.each(["date", "recipient"] as const)(
      "rejects an approval queued before a later %s change",
      async (change) => {
        await setApproval(true);
        const leaver = await newLeaver();
        const first = at(30 * DAY);
        const past = at(-MINUTE);
        const initialTransfer = { defaultToPersonId: Number(adminTwoId) };
        const nextTransfer = { defaultToPersonId: Number(adminOneId) };
        const effectiveAt = change === "date" ? past : first;
        const plan = await request(adminOne, leaver, {
          effectiveAt: first,
          ownershipTransfer: initialTransfer,
        });
        if ("kind" in plan) throw new Error("expected a plan");
        const operations: Array<Promise<PromiseSettledResult<unknown>>> = [];
        const settle = (promise: Promise<unknown>) =>
          promise.then(
            (value) => ({ status: "fulfilled" as const, value }),
            (reason: unknown) => ({ status: "rejected" as const, reason }),
          );
        const waitForLocks = async (count: number) => {
          for (let attempt = 0; attempt < 200; attempt++) {
            const result = await sql<{
              count: string;
            }>`SELECT count(*) AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%person%'`.execute(
              tdb.ownerDb,
            );
            if (Number(result.rows[0]?.count) >= count) return;
            await Bun.sleep(20);
          }
          throw new Error(`expected ${count} operations waiting on a person lock`);
        };
        await tdb.ownerDb.transaction().execute(async (trx) => {
          await trx
            .selectFrom("person")
            .select("id")
            .where("id", "=", leaver)
            .forUpdate()
            .executeTakeFirstOrThrow();
          operations.push(settle(approveOffboarding(db, adminTwo, Number(leaver), options)));
          await waitForLocks(1);
          operations.push(
            settle(
              rescheduleOffboarding(
                db,
                adminOne,
                Number(leaver),
                {
                  effectiveAt,
                  ownershipTransfer: change === "recipient" ? nextTransfer : initialTransfer,
                },
                options,
              ),
            ),
          );
          await waitForLocks(2);
          operations.push(settle(approveOffboarding(db, adminTwo, Number(leaver), options)));
          await waitForLocks(3);
        });
        const [firstApproval, moved, secondApproval] = await Promise.all(operations);
        expect(firstApproval).toMatchObject({
          status: "fulfilled",
          value: { status: "scheduled" },
        });
        expect(moved).toMatchObject({
          status: "fulfilled",
          value: { status: "pending_approval", effectiveAt },
        });
        expect(secondApproval).toMatchObject({ status: "rejected", reason: { code: "conflict" } });
        expect((await planOf(leaver))[0]).toMatchObject({
          status: "pending_approval",
          effective_at: new Date(effectiveAt),
          ownership_transfer: change === "recipient" ? nextTransfer : initialTransfer,
        });
        expect(await statusOf(leaver)).toBe("active");
        expect(await offboardingRequests(leaver)).toEqual([]);
      },
    );

    it("rejects an approval queued behind a reschedule of a scheduled plan", async () => {
      await setApproval(true);
      const leaver = await newLeaver();
      const first = at(DAY);
      const second = at(2 * DAY);
      await request(adminOne, leaver, { effectiveAt: first });
      expect(await approveOffboarding(db, adminTwo, Number(leaver), options)).toMatchObject({
        status: "scheduled",
      });

      const operations: Array<Promise<PromiseSettledResult<unknown>>> = [];
      const settle = (promise: Promise<unknown>) =>
        promise.then(
          (value) => ({ status: "fulfilled" as const, value }),
          (reason: unknown) => ({ status: "rejected" as const, reason }),
        );
      let secondSettled = false;
      const waitForLocks = async (count: number, allowSettled = false) => {
        for (let attempt = 0; attempt < 200; attempt++) {
          const result = await sql<{
            count: string;
          }>`SELECT count(*) AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%person%'`.execute(
            tdb.ownerDb,
          );
          if (Number(result.rows[0]?.count) >= count || (allowSettled && secondSettled)) return;
          await Bun.sleep(20);
        }
        throw new Error(`expected ${count} operations waiting on a person lock`);
      };
      await tdb.ownerDb.transaction().execute(async (trx) => {
        await trx
          .selectFrom("person")
          .select("id")
          .where("id", "=", leaver)
          .forUpdate()
          .executeTakeFirstOrThrow();
        operations.push(
          settle(
            rescheduleOffboarding(db, adminOne, Number(leaver), { effectiveAt: second }, options),
          ),
        );
        await waitForLocks(1);
        operations.push(
          settle(approveOffboarding(db, adminTwo, Number(leaver), options)).then((result) => {
            secondSettled = true;
            return result;
          }),
        );
        await waitForLocks(2, true);
      });
      const [moved, secondApproval] = await Promise.all(operations);
      expect(moved).toMatchObject({
        status: "fulfilled",
        value: { status: "pending_approval", effectiveAt: second },
      });
      expect(secondApproval).toMatchObject({
        status: "rejected",
        reason: { code: "conflict", details: { reason: "offboarding_not_pending" } },
      });
      expect((await planOf(leaver))[0]).toMatchObject({
        status: "pending_approval",
        effective_at: new Date(second),
      });
    });

    it("invalidates an approval that races with a reschedule", async () => {
      await setApproval(true);
      const leaver = await newLeaver();
      const first = at(DAY);
      const second = at(2 * DAY);
      const plan = await request(adminOne, leaver, { effectiveAt: first });
      if ("kind" in plan) throw new Error("expected a plan");
      let entered = () => {};
      let release = () => {};
      const enteredSend = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const continueSend = new Promise<void>((resolve) => {
        release = resolve;
      });
      const slowBoss = Object.assign(Object.create(boss), {
        send: async (...args: Parameters<PgBoss["send"]>) => {
          entered();
          await continueSend;
          return boss.send(...args);
        },
      });
      const approval = approveOffboarding(db, adminTwo, Number(leaver), {
        ...options,
        boss: slowBoss,
      });
      await enteredSend;
      const moving = rescheduleOffboarding(
        db,
        adminOne,
        Number(leaver),
        { effectiveAt: second },
        options,
      );
      try {
        let waiting = false;
        for (let attempt = 0; attempt < 200; attempt++) {
          const result = await sql<{
            count: string;
          }>`SELECT count(*) AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE '%person%'`.execute(
            tdb.ownerDb,
          );
          if (Number(result.rows[0]?.count) > 0) {
            waiting = true;
            break;
          }
          await Bun.sleep(20);
        }
        expect(waiting).toBe(true);
      } finally {
        release();
      }
      await approval;
      expect(await moving).toMatchObject({ status: "pending_approval", effectiveAt: second });
      clock.advanceBy(2 * DAY + MINUTE);
      expect((await runOffboardingSweep(db, options)).executed).toBe(0);
      expect(await statusOf(leaver)).toBe("active");
    });

    it("ignores a job of the old date even when the new, earlier date has already come", async () => {
      await setApproval(false);
      const leaver = await newLeaver();
      const first = at(3 * DAY);
      const second = at(DAY);
      const plan = await request(adminOne, leaver, { effectiveAt: first });
      if ("kind" in plan) throw new Error("expected a plan");
      await rescheduleOffboarding(db, adminTwo, Number(leaver), { effectiveAt: second }, options);

      clock.advanceBy(DAY + MINUTE);
      expect(await executeScheduledOffboarding(db, plan.id, options, new Date(first))).toBe(
        "skipped",
      );
      expect(await statusOf(leaver)).toBe("active");
      expect(await executeScheduledOffboarding(db, plan.id, options, new Date(second))).toBe(
        "executed",
      );
      expect(await statusOf(leaver)).toBe("disabled");
    });
  });

  describe("the run at the date", () => {
    for (const trigger of ["delayed job", "sweep"] as const) {
      it(`hands ownership to the chosen successors and closes the access when the ${trigger} runs it`, async () => {
        await setApproval(false);
        const leaver = await newLeaver();
        const systemSuccessor = await newLeaver();
        const itemSuccessor = await newLeaver();
        const system = await systemWithEntitlement(leaver);
        const direct = await systemWithEntitlement(adminOneId);
        await db
          .insertInto("entitlement_owner")
          .values({ entitlement_id: direct.entitlementId, person_id: leaver })
          .execute();
        const grant = await db
          .insertInto("access_grant")
          .values({
            person_id: leaver,
            entitlement_id: system.entitlementId,
            origin: "import",
            status: "active",
            valid_from: clock.now(),
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        const effectiveAt = at(DAY);

        const plan = await request(adminOne, leaver, {
          effectiveAt,
          ownershipTransfer: {
            systems: [{ systemCode: system.code, toPersonId: Number(systemSuccessor) }],
            entitlements: [
              { entitlementId: Number(direct.entitlementId), toPersonId: Number(itemSuccessor) },
            ],
          },
        });
        if ("kind" in plan) throw new Error("expected a plan");
        const grantStatus = async () =>
          db
            .selectFrom("access_grant")
            .select(["status", "revoke_reason"])
            .where("id", "=", grant.id)
            .executeTakeFirstOrThrow();
        expect(await grantStatus()).toEqual({ status: "active", revoke_reason: null });

        clock.advanceBy(DAY + MINUTE);
        if (trigger === "delayed job") {
          expect(
            await executeScheduledOffboarding(db, plan.id, options, new Date(effectiveAt)),
          ).toBe("executed");
        } else {
          expect((await runOffboardingSweep(db, options)).executed).toBeGreaterThanOrEqual(1);
        }

        expect(await statusOf(leaver)).toBe("disabled");
        expect(await grantStatus()).toEqual({ status: "revoking", revoke_reason: "offboarding" });
        const systemOwners = await db
          .selectFrom("system_owner")
          .innerJoin("target_system", "target_system.id", "system_owner.system_id")
          .select("system_owner.person_id")
          .where("target_system.code", "=", system.code)
          .execute();
        expect(systemOwners.map((row) => row.person_id)).toEqual([systemSuccessor]);
        const itemOwners = await db
          .selectFrom("entitlement_owner")
          .select("person_id")
          .where("entitlement_id", "=", direct.entitlementId)
          .execute();
        expect(itemOwners.map((row) => row.person_id)).toEqual([itemSuccessor]);
        expect((await planOf(leaver))[0]).toMatchObject({ status: "completed" });
        expect((await offboardingRequests(leaver)).length).toBe(1);
        expect(
          (await auditActions(leaver)).filter(
            (action) => action === AUDIT_ACTION.PERSON_OFFBOARDED,
          ),
        ).toHaveLength(1);
      });
    }
  });

  describe("checks right before the scheduled run", () => {
    async function ownedSystem(ownerId: string): Promise<string> {
      seq += 1;
      const system = await db
        .insertInto("target_system")
        .values({
          code: `plan-sys-${seq}`,
          name: `Plan System ${seq}`,
          connector_type: "keycloak",
          mark: 0,
        })
        .returning(["id", "code"])
        .executeTakeFirstOrThrow();
      await db
        .insertInto("system_owner")
        .values({ system_id: system.id, person_id: ownerId })
        .execute();
      return system.code;
    }

    it("blocks the run when the successor was disabled, then runs it after a new owner is chosen", async () => {
      await setApproval(false);
      const leaver = await newLeaver();
      const successor = await newLeaver();
      const replacement = await newLeaver();
      const systemCode = await ownedSystem(leaver);
      const effectiveAt = at(DAY);

      const plan = await request(adminOne, leaver, {
        effectiveAt,
        ownershipTransfer: { systems: [{ systemCode, toPersonId: Number(successor) }] },
      });
      if ("kind" in plan) throw new Error("expected a plan");

      await db
        .updateTable("person")
        .set({ status: "disabled", disabled_at: clock.now() })
        .where("id", "=", successor)
        .execute();
      clock.advanceBy(DAY + MINUTE);

      expect(await executeScheduledOffboarding(db, plan.id, options, new Date(effectiveAt))).toBe(
        "blocked",
      );
      expect(await statusOf(leaver)).toBe("active");
      expect(await offboardingRequests(leaver)).toEqual([]);
      const blocked = (await getPersonCard(db, adminOne, Number(leaver), { clock }))
        .offboardingPlan;
      expect(blocked).toMatchObject({
        status: "scheduled",
        blockedReason: "successor_disabled",
        blockedPerson: { id: Number(successor) },
      });
      expect(await runOffboardingSweep(db, options)).toMatchObject({ executed: 0, blocked: 0 });
      expect(await auditActions(leaver)).toContain(AUDIT_ACTION.PERSON_OFFBOARDING_BLOCKED);

      await expect(
        rescheduleOffboarding(
          db,
          adminTwo,
          Number(leaver),
          {
            effectiveAt: at(-MINUTE),
            ownershipTransfer: { systems: [{ systemCode, toPersonId: Number(successor) }] },
          },
          options,
        ),
      ).rejects.toMatchObject({ code: "conflict", details: { reason: "person_disabled" } });
      expect(await statusOf(leaver)).toBe("active");

      const retried = await rescheduleOffboarding(
        db,
        adminTwo,
        Number(leaver),
        {
          effectiveAt: at(-MINUTE),
          ownershipTransfer: { systems: [{ systemCode, toPersonId: Number(replacement) }] },
        },
        options,
      );
      expect(retried).toMatchObject({ status: "completed" });
      expect(await statusOf(leaver)).toBe("disabled");
      const owners = await db
        .selectFrom("system_owner")
        .innerJoin("target_system", "target_system.id", "system_owner.system_id")
        .select("system_owner.person_id")
        .where("target_system.code", "=", systemCode)
        .execute();
      expect(owners.map((row) => row.person_id)).toEqual([replacement]);
    });

    it("blocks the run when the successor was merged into someone else", async () => {
      await setApproval(false);
      const leaver = await newLeaver();
      const successor = await newLeaver();
      const target = await newLeaver();
      const systemCode = await ownedSystem(leaver);
      const effectiveAt = at(DAY);

      const plan = await request(adminOne, leaver, {
        effectiveAt,
        ownershipTransfer: { systems: [{ systemCode, toPersonId: Number(successor) }] },
      });
      if ("kind" in plan) throw new Error("expected a plan");

      await db
        .updateTable("person")
        .set({ status: "disabled", disabled_at: clock.now(), merged_into: target })
        .where("id", "=", successor)
        .execute();
      clock.advanceBy(DAY + MINUTE);

      expect(await executeScheduledOffboarding(db, plan.id, options, new Date(effectiveAt))).toBe(
        "blocked",
      );
      expect((await planOf(leaver))[0]).toMatchObject({
        blocked_reason: "successor_merged",
        blocked_person_id: successor,
      });
      expect(await statusOf(leaver)).toBe("active");
    });

    it("blocks the run when the person became the last active admin", async () => {
      await setApproval(false);
      const departing = await createPerson("plan.admin3", "admin");
      const effectiveAt = at(DAY);
      const plan = await request(adminOne, departing.personId, { effectiveAt });
      if ("kind" in plan) throw new Error("expected a plan");

      await db
        .updateTable("auth_user")
        .set({ banned: true })
        .where("id", "in", ["u-plan.admin1", "u-plan.admin2"])
        .execute();
      clock.advanceBy(DAY + MINUTE);
      try {
        expect(await executeScheduledOffboarding(db, plan.id, options, new Date(effectiveAt))).toBe(
          "blocked",
        );
        expect((await planOf(departing.personId))[0]).toMatchObject({
          blocked_reason: "last_admin",
        });
        expect(await statusOf(departing.personId)).toBe("active");
      } finally {
        await db
          .updateTable("auth_user")
          .set({ banned: false })
          .where("id", "in", ["u-plan.admin1", "u-plan.admin2"])
          .execute();
      }

      const retried = await rescheduleOffboarding(
        db,
        adminTwo,
        Number(departing.personId),
        { effectiveAt: at(-MINUTE) },
        options,
      );
      expect(retried).toMatchObject({ status: "completed" });
      expect(await statusOf(departing.personId)).toBe("disabled");
    });

    for (const cause of ["person_disabled", "person_merged"] as const) {
      it(`ends the plan with the cause ${cause} when the person is gone by the date`, async () => {
        await setApproval(false);
        const leaver = await newLeaver();
        const keeper = await newLeaver();
        const effectiveAt = at(DAY);
        const plan = await request(adminOne, leaver, { effectiveAt });
        if ("kind" in plan) throw new Error("expected a plan");

        await db
          .updateTable("person")
          .set({
            status: "disabled",
            disabled_at: clock.now(),
            ...(cause === "person_merged" ? { merged_into: keeper } : {}),
          })
          .where("id", "=", leaver)
          .execute();
        clock.advanceBy(DAY + MINUTE);

        expect(await executeScheduledOffboarding(db, plan.id, options, new Date(effectiveAt))).toBe(
          "cancelled",
        );
        expect((await planOf(leaver))[0]).toMatchObject({ status: "cancelled" });
        const cancelled = await db
          .selectFrom("audit_event")
          .select("details")
          .where("action", "=", AUDIT_ACTION.PERSON_OFFBOARDING_CANCELLED)
          .where("object_id", "=", leaver)
          .executeTakeFirstOrThrow();
        expect(cancelled.details).toMatchObject({ reason: cause });
      });
    }

    it("holds the run when the stored handoff cannot be read, instead of offboarding without it", async () => {
      await setApproval(false);
      const leaver = await newLeaver();
      const successor = await newLeaver();
      const systemCode = await ownedSystem(leaver);
      const effectiveAt = at(DAY);
      const plan = await request(adminOne, leaver, {
        effectiveAt,
        ownershipTransfer: { systems: [{ systemCode, toPersonId: Number(successor) }] },
      });
      if ("kind" in plan) throw new Error("expected a plan");

      await db
        .updateTable("offboarding_plan")
        .set({ ownership_transfer: JSON.stringify({ systems: "not a list" }) })
        .where("id", "=", String(plan.id))
        .execute();
      clock.advanceBy(DAY + MINUTE);

      expect(await executeScheduledOffboarding(db, plan.id, options, new Date(effectiveAt))).toBe(
        "blocked",
      );
      expect((await planOf(leaver))[0]).toMatchObject({
        status: "scheduled",
        blocked_reason: "transfer_invalid",
      });
      expect(await statusOf(leaver)).toBe("active");
      expect(await offboardingRequests(leaver)).toEqual([]);

      await expect(
        rescheduleOffboarding(db, adminTwo, Number(leaver), { effectiveAt: at(-MINUTE) }, options),
      ).rejects.toMatchObject({ code: "validation" });
      expect(await statusOf(leaver)).toBe("active");

      const retried = await rescheduleOffboarding(
        db,
        adminTwo,
        Number(leaver),
        {
          effectiveAt: at(-MINUTE),
          ownershipTransfer: { systems: [{ systemCode, toPersonId: Number(successor) }] },
        },
        options,
      );
      expect(retried).toMatchObject({ status: "completed" });
      expect(await statusOf(leaver)).toBe("disabled");
    });

    it("transfers owned service identities via explicit entry or defaultToPersonId on immediate, scheduled, and rescheduled offboarding, and holds on disabled or merged successor", async () => {
      await setApproval(false);
      const seedServiceIdentity = async (ownerId: string, login: string) => {
        const row = await db
          .insertInto("person")
          .values({
            login,
            full_name: `Service ${login}`,
            kind: "service",
            status: "active",
            owner_id: ownerId,
            purpose: "Automated deployment",
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        return row.id;
      };

      // Immediate offboarding: explicit entry overrides defaultToPersonId.
      const immediateLeaver = await newLeaver();
      const explicitSuccessor = await newLeaver();
      const defaultSuccessor = await newLeaver();
      const siExplicit = await seedServiceIdentity(immediateLeaver, "svc.immediate.explicit");
      const siDefault = await seedServiceIdentity(immediateLeaver, "svc.immediate.default");

      const immediateResult = await request(adminOne, immediateLeaver, {
        ownershipTransfer: {
          defaultToPersonId: Number(defaultSuccessor),
          serviceIdentities: [
            { personId: Number(siExplicit), toPersonId: Number(explicitSuccessor) },
          ],
        },
      });
      expect("kind" in immediateResult && immediateResult.kind).toBe("offboarding");

      const afterImmediate = await db
        .selectFrom("person")
        .select(["id", "owner_id", "status"])
        .where("id", "in", [siExplicit, siDefault])
        .orderBy("id", "asc")
        .execute();
      expect(afterImmediate).toEqual([
        { id: siExplicit, owner_id: explicitSuccessor, status: "active" },
        { id: siDefault, owner_id: defaultSuccessor, status: "active" },
      ]);

      const immediateAudit = await db
        .selectFrom("audit_event")
        .select(["object_id", "details"])
        .where("action", "=", AUDIT_ACTION.SERVICE_IDENTITY_OWNER_CHANGED)
        .where("object_id", "in", [siExplicit, siDefault])
        .orderBy("object_id", "asc")
        .execute();
      expect(immediateAudit).toHaveLength(2);
      expect(immediateAudit[0]?.details).toMatchObject({
        source: "offboarding",
        before: { ownerId: Number(immediateLeaver) },
        after: { ownerId: Number(explicitSuccessor) },
      });
      expect(immediateAudit[1]?.details).toMatchObject({
        source: "offboarding",
        before: { ownerId: Number(immediateLeaver) },
        after: { ownerId: Number(defaultSuccessor) },
      });

      // Scheduled offboarding: disabled or merged successor holds with existing blocked_reason,
      // and rescheduling to an active successor completes the transfer.
      const scheduledLeaver = await newLeaver();
      const disabledSuccessor = await newLeaver();
      const mergedSuccessor = await newLeaver();
      const mergedKeeper = await newLeaver();
      const finalSuccessor = await newLeaver();
      const siScheduled = await seedServiceIdentity(scheduledLeaver, "svc.scheduled.transfer");

      const firstDue = at(DAY);
      const plan = await request(adminOne, scheduledLeaver, {
        effectiveAt: firstDue,
        ownershipTransfer: {
          serviceIdentities: [
            { personId: Number(siScheduled), toPersonId: Number(disabledSuccessor) },
          ],
        },
      });
      if ("kind" in plan) throw new Error("expected a scheduled plan");

      await db
        .updateTable("person")
        .set({ status: "disabled", disabled_at: clock.now() })
        .where("id", "=", disabledSuccessor)
        .execute();
      clock.advanceBy(DAY + MINUTE);

      expect(await executeScheduledOffboarding(db, plan.id, options, new Date(firstDue))).toBe(
        "blocked",
      );
      expect((await planOf(scheduledLeaver))[0]).toMatchObject({
        status: "scheduled",
        blocked_reason: "successor_disabled",
        blocked_person_id: disabledSuccessor,
      });
      expect(
        await db
          .selectFrom("person")
          .select(["owner_id", "status"])
          .where("id", "=", siScheduled)
          .executeTakeFirstOrThrow(),
      ).toEqual({ owner_id: scheduledLeaver, status: "active" });

      // Reschedule to a successor who then gets merged before the new due date.
      const secondDue = at(DAY);
      await rescheduleOffboarding(
        db,
        adminTwo,
        Number(scheduledLeaver),
        {
          effectiveAt: secondDue,
          ownershipTransfer: { defaultToPersonId: Number(mergedSuccessor) },
        },
        options,
      );
      await db
        .updateTable("person")
        .set({ status: "disabled", disabled_at: clock.now(), merged_into: mergedKeeper })
        .where("id", "=", mergedSuccessor)
        .execute();
      clock.advanceBy(DAY + MINUTE);

      expect(await executeScheduledOffboarding(db, plan.id, options, new Date(secondDue))).toBe(
        "blocked",
      );
      expect((await planOf(scheduledLeaver))[0]).toMatchObject({
        status: "scheduled",
        blocked_reason: "successor_merged",
        blocked_person_id: mergedSuccessor,
      });

      // Reschedule to an active successor and run at the new date.
      const thirdDue = at(DAY);
      await rescheduleOffboarding(
        db,
        adminOne,
        Number(scheduledLeaver),
        {
          effectiveAt: thirdDue,
          ownershipTransfer: {
            serviceIdentities: [
              { personId: Number(siScheduled), toPersonId: Number(finalSuccessor) },
            ],
          },
        },
        options,
      );
      clock.advanceBy(DAY + MINUTE);

      expect(await executeScheduledOffboarding(db, plan.id, options, new Date(thirdDue))).toBe(
        "executed",
      );
      expect(await statusOf(scheduledLeaver)).toBe("disabled");
      expect(
        await db
          .selectFrom("person")
          .select(["owner_id", "status"])
          .where("id", "=", siScheduled)
          .executeTakeFirstOrThrow(),
      ).toEqual({ owner_id: finalSuccessor, status: "active" });
    });
  });

  describe("offboarding through an admin's agent", () => {
    async function agentOf(
      personId: string,
      login: string,
    ): Promise<Extract<Actor, { kind: "agent" }>> {
      const id = crypto.randomUUID();
      await db
        .insertInto("agent_token")
        .values({
          id,
          person_id: personId,
          auth_user_id: `u-${login}`,
          token_hash: id.replaceAll("-", "").repeat(2),
          scopes: ["mcp:offboard"],
          created_at: clock.now(),
          expires_at: new Date(clock.now().getTime() + DAY),
        })
        .execute();
      return { kind: "agent", agentId: id, login, personId: Number(personId), role: "admin" };
    }

    const runThroughAgent = async (
      agent: Actor,
      personId: string,
      idempotencyKey: string,
      input: { ownershipTransfer?: OffboardOwnershipTransfer } = {},
    ) => {
      const preview = await previewOffboarding(
        db,
        agent,
        { personId: Number(personId), ...input },
        { clock, systems: [] },
      );
      const body = {
        personId: Number(personId),
        ...input,
        justification: "Leaves the team",
        planDigest: preview.planDigest,
        idempotencyKey,
      };
      const execute = () => executeMcpOffboarding(db, agent, body, { ...options, systems: [] });
      return { preview, execute };
    };

    it("leaves the offboarding to a second admin when approval is required", async () => {
      await setApproval(true);
      const agent = await agentOf(adminOneId, "plan.admin1");
      const leaver = await newLeaver();
      const { preview, execute } = await runThroughAgent(agent, leaver, "agent-plan-0001", {
        ownershipTransfer: {},
      });
      expect(preview).toMatchObject({
        requiresApproval: true,
        outcome: "pending_approval",
        blockers: [],
      });

      const pending = await execute();
      const [plan] = await planOf(leaver);
      expect(pending).toEqual({
        personId: Number(leaver),
        status: "pending_approval",
        planDigest: preview.planDigest,
        planId: Number(plan?.id),
      });
      expect(plan).toMatchObject({
        status: "pending_approval",
        initiated_by: adminOneId,
        effective_at: null,
        ownership_transfer: null,
      });
      expect(await statusOf(leaver)).toBe("active");
      expect(await offboardingRequests(leaver)).toEqual([]);
      const requested = await db
        .selectFrom("audit_event")
        .select(["actor_kind", "actor_id", "details"])
        .where("object_id", "=", leaver)
        .where("action", "=", AUDIT_ACTION.PERSON_OFFBOARDING_REQUESTED)
        .execute();
      expect(requested).toEqual([
        {
          actor_kind: "agent",
          actor_id: adminOneId,
          details: expect.objectContaining({
            credentialId: agent.agentId,
            planDigest: preview.planDigest,
            idempotencyKey: "agent-plan-0001",
            comment: "Leaves the team",
            requiresApproval: true,
          }),
        },
      ]);

      expect(await execute()).toEqual(pending);
      expect(await planOf(leaver)).toHaveLength(1);
      await expect(approveOffboarding(db, adminOne, Number(leaver), options)).rejects.toMatchObject(
        { code: "forbidden", details: { reason: "own_request" } },
      );
      expect((await approveOffboarding(db, adminTwo, Number(leaver), options)).status).toBe(
        "completed",
      );
      expect(await statusOf(leaver)).toBe("disabled");
      await setApproval(false);
    });

    it("refuses an effective date, so no plan of an agent runs later without its checks", async () => {
      await setApproval(false);
      const agent = await agentOf(adminOneId, "plan.admin1");
      const leaver = await newLeaver();
      const dated = { personId: Number(leaver), effectiveAt: at(DAY) };
      await expect(
        previewOffboarding(db, agent, dated, { clock, systems: [] }),
      ).rejects.toMatchObject({ code: "validation" });

      const { preview } = await runThroughAgent(agent, leaver, "agent-plan-0002");
      const body = {
        ...dated,
        justification: "Leaves the team",
        planDigest: preview.planDigest,
        idempotencyKey: "agent-plan-0002",
      };
      await expect(
        executeMcpOffboarding(db, agent, body, { ...options, systems: [] }),
      ).rejects.toMatchObject({ code: "validation" });
      expect(await planOf(leaver)).toEqual([]);
      expect(await offboardingRequests(leaver)).toEqual([]);
      expect(await statusOf(leaver)).toBe("active");
    });

    it("counts a reschedule recorded for an admin's agent as that admin's own", async () => {
      await setApproval(true);
      const leaver = await newLeaver();
      const plan = await request(adminTwo, leaver, { effectiveAt: at(DAY) });
      if ("kind" in plan) throw new Error("expected a plan");
      await db
        .insertInto("audit_event")
        .values({
          actor_kind: "agent",
          actor_id: adminOneId,
          actor_login: "plan.admin1",
          action: AUDIT_ACTION.PERSON_OFFBOARDING_SCHEDULED,
          object_type: "person",
          object_id: leaver,
          details: JSON.stringify({
            planId: plan.id,
            previousEffectiveAt: at(2 * DAY),
            effectiveAt: at(DAY),
          }),
        })
        .execute();

      await expect(approveOffboarding(db, adminOne, Number(leaver), options)).rejects.toMatchObject(
        { code: "forbidden", details: { reason: "own_request" } },
      );
      expect(await statusOf(leaver)).toBe("active");
      await setApproval(false);
    });
  });
});
