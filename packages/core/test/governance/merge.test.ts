import { afterAll, beforeAll, expect, it } from "bun:test";
import type { DopuskDatabase } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { mergePersons, type UserActor } from "../../src/index";

let testDb: TestDatabase;
let db: DopuskDatabase;
const clock = new ManualClock("2026-10-15T10:00:00.000Z");
let admin: UserActor;
let sourceId: string;
let targetId: string;
let systemId: string;

beforeAll(async () => {
  testDb = await createTestDatabase();
  db = testDb.appDb;
  const people = await db
    .insertInto("person")
    .values([
      { login: "merge-admin", full_name: "Admin", status: "active" },
      { login: "merge-source", full_name: "Source", status: "active" },
      { login: "merge-target", full_name: "Target", status: "active" },
    ])
    .returning("id")
    .execute();
  const [adminRow, source, target] = people;
  if (!adminRow || !source || !target) throw new Error("Missing fixture people");
  admin = {
    kind: "user",
    userId: "admin",
    personId: Number(adminRow.id),
    login: "merge-admin",
    role: "admin",
  };
  sourceId = source.id;
  targetId = target.id;
  systemId = (
    await db
      .insertInto("target_system")
      .values({ code: "identity", name: "Identity", connector_type: "keycloak", mark: 1 })
      .returning("id")
      .executeTakeFirstOrThrow()
  ).id;
}, 120_000);
afterAll(async () => {
  await testDb?.stop();
}, 60_000);

it("transfers both governance person references on a merge", async () => {
  const pending = await db
    .insertInto("governance_request")
    .values({
      kind: "member_import",
      status: "pending",
      entitlement_id: null,
      system_id: systemId,
      previous_mode: null,
      target_mode: null,
      expected_revision: null,
      payload: JSON.stringify({}),
      summary: JSON.stringify({}),
      initiated_by: sourceId,
      decided_by: null,
      decided_at: null,
      decision_note: null,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const decided = await db
    .insertInto("governance_request")
    .values({
      kind: "member_import",
      status: "cancelled",
      entitlement_id: null,
      system_id: systemId,
      previous_mode: null,
      target_mode: null,
      expected_revision: null,
      payload: JSON.stringify({}),
      summary: JSON.stringify({}),
      initiated_by: String(admin.personId),
      decided_by: sourceId,
      decided_at: clock.now(),
      decision_note: null,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await mergePersons(db, admin, Number(targetId), Number(sourceId), {
    connectorSchemas: {},
    signInSystems: ["identity"],
    clock,
  });
  const rows = await db
    .selectFrom("governance_request")
    .select(["id", "initiated_by", "decided_by"])
    .where("id", "in", [pending.id, decided.id])
    .execute();
  expect(rows.find((row) => row.id === pending.id)?.initiated_by).toBe(targetId);
  expect(rows.find((row) => row.id === decided.id)?.decided_by).toBe(targetId);
});
