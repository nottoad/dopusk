import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { ConnectorSchemaMap } from "@dopusk/connector-kit";
import { FAKE_CONNECTOR_SCHEMA } from "@dopusk/connector-kit/testing";
import type { DopuskDatabase } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import {
  type Actor,
  cliReactivatePerson,
  type OutboxService,
  reactivatePerson,
} from "../../src/index";

const clock = new ManualClock("2026-12-07T12:00:00.000Z");
const unusedOutbox: OutboxService = {
  enqueue: async () => {
    throw new Error("Restoring this person must not queue a task");
  },
};
const options = {
  clock,
  outbox: unusedOutbox,
  connectorSchemas: { "roles-merged": FAKE_CONNECTOR_SCHEMA } satisfies ConnectorSchemaMap,
};

// The value or the refusal of an action, so that an unexpected success fails an assertion.
function settleOf<T>(run: () => Promise<T>): Promise<T | { code?: unknown; details?: unknown }> {
  return run().then(
    (value) => value,
    (caught: unknown) => caught as { code?: unknown; details?: unknown },
  );
}

describe("a person merged into another is not restored", () => {
  let tdb: TestDatabase;
  let db: DopuskDatabase;
  let admin: Actor;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    db = tdb.appDb;
    const adminPerson = await db
      .insertInto("person")
      .values({
        login: "merged.admin",
        full_name: "Merged Admin",
        email: "merged.admin@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    admin = {
      kind: "user",
      userId: "merged-admin",
      personId: Number(adminPerson.id),
      login: "merged.admin",
      role: "admin",
      locale: "en",
    };
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  // A disabled person: offboarded, or merged into another person when `mergedInto` is given.
  async function seedDisabled(login: string, mergedInto: string | null): Promise<string> {
    const person = await db
      .insertInto("person")
      .values({
        login,
        full_name: login,
        email: `${login}@example.com`,
        kind: "employee",
        status: "disabled",
        disabled_at: clock.now(),
        merged_into: mergedInto,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return person.id;
  }

  function personRow(id: string) {
    return db.selectFrom("person").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
  }

  async function countEvents(): Promise<number> {
    const row = await db
      .selectFrom("audit_event")
      .select((eb) => eb.fn.countAll<string>().as("count"))
      .executeTakeFirstOrThrow();
    return Number(row.count);
  }

  it("refuses the panel and the CLI, changes nothing and writes no event", async () => {
    const kept = await db
      .insertInto("person")
      .values({ login: "roles.kept", full_name: "Roles Kept", email: "roles.kept@example.com" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const merged = await seedDisabled("roles.merged", kept.id);
    const before = await personRow(merged);
    const eventsBefore = await countEvents();

    expect(
      await settleOf(() => reactivatePerson(db, admin, Number(merged), options)),
    ).toMatchObject({ code: "conflict", details: { reason: "person_merged" } });
    expect(
      await settleOf(() => cliReactivatePerson(db, { login: "roles.merged", ...options })),
    ).toMatchObject({ code: "conflict", details: { reason: "person_merged" } });

    expect(await personRow(merged)).toEqual(before);
    expect(await countEvents()).toBe(eventsBefore);
  });

  it("still restores a person that is only offboarded", async () => {
    const offboarded = await seedDisabled("roles.offboarded", null);

    expect(
      await settleOf(() => reactivatePerson(db, admin, Number(offboarded), options)),
    ).toMatchObject({ personId: Number(offboarded), previousStatus: "disabled" });
    expect(await personRow(offboarded)).toMatchObject({
      status: "active",
      disabled_at: null,
      merged_into: null,
    });
  });
});
