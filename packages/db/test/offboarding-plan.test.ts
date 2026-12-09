import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createTestDatabase, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import type { DopuskDatabase } from "../src/index";
import { down, up } from "../src/migrations/033_offboarding_schedule_approval";

type PlanStatus = "pending_approval" | "scheduled" | "completed" | "rejected" | "cancelled";

interface PlanRow {
  personId: string;
  initiatedBy: string;
  status?: PlanStatus;
  effectiveAt?: string;
  ownershipTransfer?: string;
  approvedBy?: string;
  approvedAt?: string;
  closedBy?: string;
  closedAt?: string;
  closingNote?: string;
  blockedReason?: string;
  blockedAt?: string;
  blockedPersonId?: string;
  requestId?: string;
}

interface IdRow {
  id: string;
}

const MOMENT = "2026-12-20T09:00:00.000Z";

function insertPlan(db: DopuskDatabase, row: PlanRow) {
  return sql<IdRow>`
    INSERT INTO offboarding_plan (
      person_id, status, justification, effective_at, ownership_transfer, initiated_by,
      approved_by, approved_at, closed_by, closed_at, closing_note,
      blocked_reason, blocked_at, blocked_person_id, request_id
    )
    VALUES (
      ${row.personId}, ${row.status ?? "pending_approval"}, 'Leaves the team',
      ${row.effectiveAt ?? null}, ${row.ownershipTransfer ?? null}::jsonb, ${row.initiatedBy},
      ${row.approvedBy ?? null}, ${row.approvedAt ?? null}, ${row.closedBy ?? null},
      ${row.closedAt ?? null}, ${row.closingNote ?? null},
      ${row.blockedReason ?? null}, ${row.blockedAt ?? null}, ${row.blockedPersonId ?? null},
      ${row.requestId ?? null}
    )
    RETURNING id
  `.execute(db);
}

describe("033_offboarding_schedule_approval migration", () => {
  let tdb: TestDatabase;
  let adminId: string;
  let secondAdminId: string;
  let seq = 0;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    const insertPerson = async (login: string) =>
      (
        await tdb.ownerDb
          .insertInto("person")
          .values({ login, full_name: login })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
    adminId = await insertPerson("plan.admin");
    secondAdminId = await insertPerson("plan.second");
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  async function newPerson(): Promise<string> {
    seq += 1;
    const person = await tdb.ownerDb
      .insertInto("person")
      .values({ login: `plan.leaver.${seq}`, full_name: `Leaver ${seq}` })
      .returning("id")
      .executeTakeFirstOrThrow();
    return person.id;
  }

  async function newRequest(personId: string): Promise<string> {
    const request = await tdb.ownerDb
      .insertInto("request")
      .values({
        author_id: adminId,
        beneficiary_id: personId,
        kind: "offboarding",
        status: "completed",
        justification: "Leaves the team",
        closed_at: MOMENT,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return request.id;
  }

  const planColumns = async (): Promise<string[]> => {
    const result = await sql<{ column_name: string }>`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'offboarding_plan'
      ORDER BY column_name
    `.execute(tdb.ownerDb);
    return result.rows.map((row) => row.column_name);
  };

  it("lets dopusk_app create, read and update plans through every status", async () => {
    const personId = await newPerson();
    const planId = (await insertPlan(tdb.appDb, { personId, initiatedBy: adminId })).rows[0]?.id;
    await sql`
      UPDATE offboarding_plan
      SET status = 'scheduled', effective_at = ${MOMENT}, approved_by = ${secondAdminId},
        approved_at = ${MOMENT}, ownership_transfer = '{"systems": []}'::jsonb
      WHERE id = ${planId ?? ""}
    `.execute(tdb.appDb);
    await sql`
      UPDATE offboarding_plan
      SET blocked_reason = 'last_admin', blocked_at = ${MOMENT}
      WHERE id = ${planId ?? ""}
    `.execute(tdb.appDb);
    await sql`
      UPDATE offboarding_plan
      SET blocked_reason = NULL, blocked_at = NULL, blocked_person_id = NULL
      WHERE id = ${planId ?? ""}
    `.execute(tdb.appDb);
    const requestId = await newRequest(personId);
    await sql`
      UPDATE offboarding_plan
      SET status = 'completed', request_id = ${requestId}, closed_at = ${MOMENT}
      WHERE id = ${planId ?? ""}
    `.execute(tdb.appDb);

    const row = await sql`
      SELECT status, person_id, initiated_by, approved_by, request_id, blocked_reason
      FROM offboarding_plan WHERE id = ${planId ?? ""}
    `.execute(tdb.appDb);
    expect(row.rows).toEqual([
      {
        status: "completed",
        person_id: personId,
        initiated_by: adminId,
        approved_by: secondAdminId,
        request_id: requestId,
        blocked_reason: null,
      },
    ]);
  });

  it("allows one open plan per person and a new one once the previous is closed", async () => {
    const personId = await newPerson();
    const first = await insertPlan(tdb.appDb, { personId, initiatedBy: adminId });
    const firstId = first.rows[0]?.id ?? "";

    await expect(insertPlan(tdb.appDb, { personId, initiatedBy: adminId })).rejects.toMatchObject({
      code: "23505",
      constraint: "offboarding_plan_open_person_uq",
    });
    await expect(
      insertPlan(tdb.appDb, {
        personId,
        initiatedBy: adminId,
        status: "scheduled",
        effectiveAt: MOMENT,
      }),
    ).rejects.toMatchObject({ code: "23505", constraint: "offboarding_plan_open_person_uq" });

    await sql`
      UPDATE offboarding_plan
      SET status = 'rejected', closed_by = ${secondAdminId}, closed_at = ${MOMENT}
      WHERE id = ${firstId}
    `.execute(tdb.appDb);
    await insertPlan(tdb.appDb, {
      personId,
      initiatedBy: adminId,
      status: "scheduled",
      effectiveAt: MOMENT,
    });

    const other = await newPerson();
    await insertPlan(tdb.appDb, { personId: other, initiatedBy: adminId });
  });

  it("requires a date for a scheduled plan and keeps approval fields paired", async () => {
    const personId = await newPerson();
    await expect(
      insertPlan(tdb.appDb, { personId, initiatedBy: adminId, status: "scheduled" }),
    ).rejects.toMatchObject({ code: "23514", constraint: "offboarding_plan_effective_check" });
    await expect(
      insertPlan(tdb.appDb, { personId, initiatedBy: adminId, approvedBy: secondAdminId }),
    ).rejects.toMatchObject({ code: "23514", constraint: "offboarding_plan_approval_check" });
    await expect(
      insertPlan(tdb.appDb, {
        personId,
        initiatedBy: adminId,
        approvedBy: secondAdminId,
        approvedAt: MOMENT,
      }),
    ).rejects.toMatchObject({ code: "23514", constraint: "offboarding_plan_approval_check" });
  });

  it("ties the closing fields to a closed status and the executed request to completion", async () => {
    const personId = await newPerson();
    await expect(
      insertPlan(tdb.appDb, { personId, initiatedBy: adminId, status: "cancelled" }),
    ).rejects.toMatchObject({ code: "23514", constraint: "offboarding_plan_closing_check" });
    await expect(
      insertPlan(tdb.appDb, { personId, initiatedBy: adminId, closedAt: MOMENT }),
    ).rejects.toMatchObject({ code: "23514", constraint: "offboarding_plan_closing_check" });
    await expect(
      insertPlan(tdb.appDb, {
        personId,
        initiatedBy: adminId,
        status: "completed",
        closedAt: MOMENT,
      }),
    ).rejects.toMatchObject({ code: "23514", constraint: "offboarding_plan_request_check" });
    await expect(
      insertPlan(tdb.appDb, {
        personId,
        initiatedBy: adminId,
        status: "rejected",
        closedAt: MOMENT,
        requestId: await newRequest(personId),
      }),
    ).rejects.toMatchObject({ code: "23514", constraint: "offboarding_plan_request_check" });
    await expect(
      insertPlan(tdb.appDb, {
        personId,
        initiatedBy: adminId,
        status: "completed",
        closedAt: MOMENT,
        closedBy: adminId,
        requestId: await newRequest(personId),
      }),
    ).rejects.toMatchObject({ code: "23514", constraint: "offboarding_plan_closing_check" });

    await insertPlan(tdb.appDb, {
      personId,
      initiatedBy: adminId,
      status: "cancelled",
      closedBy: adminId,
      closedAt: MOMENT,
      closingNote: "Plans changed",
    });
  });

  it("allows a hold reason only on a scheduled plan and a held person only for a successor reason", async () => {
    const personId = await newPerson();
    const scheduled = { personId, initiatedBy: adminId, effectiveAt: MOMENT };
    await expect(
      insertPlan(tdb.appDb, {
        ...scheduled,
        blockedReason: "last_admin",
        blockedAt: MOMENT,
      }),
    ).rejects.toMatchObject({ code: "23514", constraint: "offboarding_plan_blocked_check" });
    await expect(
      insertPlan(tdb.appDb, {
        ...scheduled,
        status: "scheduled",
        blockedReason: "last_admin",
      }),
    ).rejects.toMatchObject({ code: "23514", constraint: "offboarding_plan_blocked_check" });
    await expect(
      insertPlan(tdb.appDb, {
        ...scheduled,
        status: "scheduled",
        blockedReason: "last_admin",
        blockedAt: MOMENT,
        blockedPersonId: secondAdminId,
      }),
    ).rejects.toMatchObject({ code: "23514", constraint: "offboarding_plan_blocked_check" });
    await expect(
      insertPlan(tdb.appDb, {
        ...scheduled,
        status: "scheduled",
        blockedReason: "unknown",
        blockedAt: MOMENT,
      }),
    ).rejects.toMatchObject({ code: "23514" });

    await insertPlan(tdb.appDb, {
      ...scheduled,
      status: "scheduled",
      blockedReason: "successor_disabled",
      blockedAt: MOMENT,
      blockedPersonId: secondAdminId,
    });
  });

  it("rejects an unknown status, an empty justification and a non-object transfer", async () => {
    const personId = await newPerson();
    await expect(
      sql`
        INSERT INTO offboarding_plan (person_id, status, justification, initiated_by)
        VALUES (${personId}, 'executing', 'Leaves', ${adminId})
      `.execute(tdb.appDb),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      sql`
        INSERT INTO offboarding_plan (person_id, status, justification, initiated_by)
        VALUES (${personId}, 'pending_approval', '  ', ${adminId})
      `.execute(tdb.appDb),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      insertPlan(tdb.appDb, { personId, initiatedBy: adminId, ownershipTransfer: "[]" }),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("indexes due scheduled plans only and rolls back to a schema without the table", async () => {
    const dueIndex = await sql<{ def: string }>`
      SELECT indexdef AS def FROM pg_indexes WHERE indexname = 'offboarding_plan_due_idx'
    `.execute(tdb.ownerDb);
    expect(dueIndex.rows[0]?.def).toContain("blocked_reason IS NULL");
    const columns = await planColumns();
    expect(columns).toContain("request_id");

    await tdb.ownerDb.transaction().execute((trx) => down(trx));
    try {
      expect(await planColumns()).toEqual([]);
    } finally {
      await tdb.ownerDb.transaction().execute((trx) => up(trx));
    }

    expect(await planColumns()).toEqual(columns);
    const personId = await newPerson();
    await insertPlan(tdb.appDb, { personId, initiatedBy: adminId });
  });
});
