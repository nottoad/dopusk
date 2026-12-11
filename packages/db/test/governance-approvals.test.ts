import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createTestDatabase, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";

let tdb: TestDatabase;
let adminId: string;
let secondAdminId: string;
let entitlementId: string;

beforeAll(async () => {
  tdb = await createTestDatabase();
  const people = await tdb.ownerDb
    .insertInto("person")
    .values([
      { login: "governance.admin", full_name: "First Admin" },
      { login: "governance.second", full_name: "Second Admin" },
    ])
    .returning("id")
    .execute();
  adminId = people[0]?.id ?? "";
  secondAdminId = people[1]?.id ?? "";
  const system = await tdb.ownerDb
    .insertInto("target_system")
    .values({
      code: "governance",
      name: "Governance",
      connector_type: "keycloak",
      mark: 1,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  entitlementId = (
    await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: "item",
        name: "Item",
        external_ref: JSON.stringify({ object: "/item" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow()
  ).id;
}, 120_000);
afterAll(async () => {
  await tdb?.stop();
}, 60_000);

describe("governance approval migration", () => {
  it("creates the governance request table with application access", async () => {
    const result = await sql<{ present: boolean }>`
      SELECT to_regclass('public.governance_request') IS NOT NULL AS present
    `.execute(tdb.appDb);
    expect(result.rows[0]?.present).toBe(true);
  });

  it("stores a pending mode change once, then allows a new request after a decision", async () => {
    const create = () =>
      sql<{ id: string }>`
      INSERT INTO governance_request (kind, status, entitlement_id, previous_mode, target_mode,
        expected_revision, payload, summary, initiated_by)
      VALUES ('reconcile_mode', 'pending', ${entitlementId}, 'enforce', 'observe', 1,
        '{}'::jsonb, '{}'::jsonb, ${adminId}) RETURNING id
    `.execute(tdb.appDb);
    const first = await create();
    await expect(create()).rejects.toMatchObject({ code: "23505" });
    await expect(
      sql`
      UPDATE governance_request SET status = 'approved' WHERE id = ${first.rows[0]?.id}
    `.execute(tdb.appDb),
    ).rejects.toMatchObject({ code: "23514" });
    await sql`
      UPDATE governance_request SET status = 'approved', decided_by = ${secondAdminId},
        decided_at = now() WHERE id = ${first.rows[0]?.id}
    `.execute(tdb.appDb);
    expect((await create()).rows).toHaveLength(1);
  });
});
