import { afterAll, beforeAll, expect, it } from "bun:test";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { type Actor, listMyGrants } from "../../src/index";

let database: TestDatabase;
const clock = new ManualClock("2026-08-01T10:00:00.000Z");
const short = new Date("2026-08-10T10:00:00.000Z");
const long = new Date("2026-08-20T10:00:00.000Z");

beforeAll(async () => {
  database = await createTestDatabase();
}, 120_000);

afterAll(async () => {
  await database?.stop();
}, 60_000);

it("marks active grants covered at their current level through their entire term", async () => {
  const db = database.appDb;
  const person = await db
    .insertInto("person")
    .values({ login: "coverage-holder", full_name: "Coverage Holder" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const holder: Actor = {
    kind: "user",
    userId: "coverage-holder",
    personId: Number(person.id),
    login: "coverage-holder",
    role: "user",
    locale: "en",
  };
  const system = await db
    .insertInto("target_system")
    .values({ code: "gitlab", name: "GitLab", connector_type: "gitlab", mark: 1 })
    .returning("id")
    .executeTakeFirstOrThrow();

  const fixtures = [
    { code: "parent", object: "group:sample", level: "developer", expiry: short },
    { code: "equal", object: "project:sample/equal", level: "developer", expiry: short },
    { code: "lower", object: "project:sample/lower", level: "reporter", expiry: short },
    { code: "higher", object: "project:sample/higher", level: "maintainer", expiry: short },
    { code: "longer", object: "project:sample/longer", level: "developer", expiry: long },
    { code: "perpetual", object: "project:sample/perpetual", level: "developer", expiry: null },
  ];
  const byCode = new Map<string, number>();
  for (const { code, object, level, expiry } of fixtures) {
    const entitlement = await db
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code,
        name: code,
        approval_class: "standard",
        external_ref: JSON.stringify({ object, level, maxLevel: "maintainer" }),
        is_requestable: true,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    byCode.set(code, Number(entitlement.id));
    await db
      .insertInto("access_grant")
      .values({
        person_id: person.id,
        entitlement_id: entitlement.id,
        origin: "import",
        status: "active",
        level,
        valid_from: clock.now(),
        expires_at: expiry,
      })
      .execute();
  }
  const parentId = byCode.get("parent");
  if (parentId === undefined) throw new Error("Missing parent fixture");
  const { items } = await listMyGrants(db, holder, {}, { clock });
  expect(
    items
      .filter(({ covered }) => covered)
      .map(({ entitlement, covered }) => ({
        code: entitlement.code,
        covered,
      })),
  ).toEqual(
    ["equal", "lower"].map((code) => ({
      code,
      covered: {
        by: { id: parentId, name: "parent" },
        source: "structure",
        level: "developer",
        until: short.toISOString(),
      },
    })),
  );
});
