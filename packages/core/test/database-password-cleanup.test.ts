import { afterAll, beforeAll, expect, test } from "bun:test";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { cleanUpDatabasePasswordPickups } from "../src/database-password/cleanup";

let database: TestDatabase;
beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(async () => {
  await database?.stop();
});

test("cleanup deletes expired and closed pickups while retaining a claimable pickup", async () => {
  const db = database.appDb;
  const clock = new ManualClock("2026-01-01T00:00:00Z");
  const person = await db
    .insertInto("person")
    .values({ login: "alex", full_name: "Alex" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await db
    .insertInto("target_system")
    .values({ code: "database", name: "Database", connector_type: "postgres", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await db
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "read",
      name: "Read",
      external_ref: JSON.stringify({ object: "read" }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const grant = await db
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: entitlement.id,
      origin: "import",
      status: "active",
      valid_from: clock.now(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const orders: string[] = [];
  for (const [index, kind] of ["expired", "closed", "claimable"].entries()) {
    const account = await db
      .insertInto("external_account")
      .values({ system_id: system.id, external_id: `account-${index}` })
      .returning("id")
      .executeTakeFirstOrThrow();
    const task = await db
      .insertInto("outbox_task")
      .values({
        operation: "issue_database_password",
        grant_id: grant.id,
        idempotency_key: `task-${index}`,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const order = await db
      .insertInto("database_password_order")
      .values({
        external_account_id: account.id,
        person_id: person.id,
        grant_id: grant.id,
        task_id: task.id,
        access_period: 1,
        ordered_at: clock.now(),
        issued_at: clock.now(),
        closed_at: kind === "closed" ? clock.now() : null,
        reason: "password_first",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    orders.push(order.id);
    await db
      .insertInto("database_password_pickup")
      .values({
        order_id: order.id,
        owner_person_id: person.id,
        sealed: Buffer.alloc(1150),
        expires_at: new Date(clock.now().getTime() + (kind === "expired" ? 0 : 60_000)),
      })
      .execute();
  }
  const claimable = orders[2];
  if (!claimable) throw new Error("Missing claimable order");
  expect(await cleanUpDatabasePasswordPickups(db, { clock })).toBe(2);
  expect(await db.selectFrom("database_password_pickup").select("order_id").execute()).toEqual([
    { order_id: claimable },
  ]);
});
