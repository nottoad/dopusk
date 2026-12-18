import { afterAll, beforeAll, expect, test } from "bun:test";
import { createPostgresConnectorSchema } from "@dopusk/connector-postgres/schema";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { type Actor, changeManualAccountLink, mergePersons } from "../../src/index";

let database: TestDatabase;
beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(async () => {
  await database?.stop();
});

test("manual linking and unlinking clear the recorded password account instance", async () => {
  const clock = new ManualClock("2026-01-01T00:00:00Z");
  const people = await database.appDb
    .insertInto("person")
    .values([
      { login: "admin", full_name: "Admin" },
      { login: "jane", full_name: "Jane" },
    ])
    .returning(["id", "login"])
    .execute();
  const admin = people.find((person) => person.login === "admin");
  const jane = people.find((person) => person.login === "jane");
  if (!admin || !jane) throw new Error("fixture people missing");
  const actor: Actor = {
    kind: "user",
    userId: "admin",
    personId: Number(admin.id),
    login: "admin",
    role: "admin",
    locale: "en",
  };
  const system = await database.appDb
    .insertInto("target_system")
    .values({ code: "password-db", name: "Database", connector_type: "postgres", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const account = await database.appDb
    .insertInto("external_account")
    .values({ system_id: system.id, external_id: "dopusk_jane", login: "dopusk_jane" })
    .returning("id")
    .executeTakeFirstOrThrow();
  await database.appDb
    .insertInto("external_object")
    .values({
      system_id: system.id,
      kind: "account",
      external_id: "dopusk_jane",
      parent_external_id: "",
      attrs: {},
      seen_at: clock.now(),
    })
    .execute();
  await database.appDb
    .insertInto("yandex_mdb_password_state")
    .values({
      external_account_id: account.id,
      cluster_id: "cluster1",
      name: "dopusk_jane",
      role_oid: 12345,
    })
    .execute();
  const oid = async () =>
    (
      await database.appDb
        .selectFrom("yandex_mdb_password_state")
        .select("role_oid")
        .where("external_account_id", "=", account.id)
        .executeTakeFirstOrThrow()
    ).role_oid;
  await changeManualAccountLink(
    database.appDb,
    actor,
    Number(account.id),
    Number(jane.id),
    "link",
    { identitySystem: "identity", clock },
  );
  expect(await oid()).toBeNull();
  await database.appDb
    .updateTable("yandex_mdb_password_state")
    .set({ role_oid: 23456 })
    .where("external_account_id", "=", account.id)
    .execute();
  await changeManualAccountLink(
    database.appDb,
    actor,
    Number(account.id),
    Number(jane.id),
    "unlink",
    { identitySystem: "identity", clock },
  );
  expect(await oid()).toBeNull();
  await changeManualAccountLink(
    database.appDb,
    actor,
    Number(account.id),
    Number(jane.id),
    "link",
    { identitySystem: "identity", clock },
  );
  expect(await oid()).toBeNull();
});

test("merging a person keeps the recorded password account instance", async () => {
  const clock = new ManualClock("2026-01-01T00:00:00Z");
  const people = await database.appDb
    .insertInto("person")
    .values([
      { login: "merge-admin", full_name: "Admin" },
      { login: "merge-source", full_name: "Source" },
      { login: "merge-target", full_name: "Target" },
    ])
    .returning(["id", "login"])
    .execute();
  const admin = people.find((person) => person.login === "merge-admin");
  const source = people.find((person) => person.login === "merge-source");
  const target = people.find((person) => person.login === "merge-target");
  if (!admin || !source || !target) throw new Error("fixture people missing");
  const actor: Actor = {
    kind: "user",
    userId: "merge-admin",
    personId: Number(admin.id),
    login: "merge-admin",
    role: "admin",
    locale: "en",
  };
  const system = await database.appDb
    .insertInto("target_system")
    .values({ code: "password-merge", name: "Database", connector_type: "postgres", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const account = await database.appDb
    .insertInto("external_account")
    .values({
      system_id: system.id,
      external_id: "dopusk_merge-source",
      login: "dopusk_merge-source",
      person_id: source.id,
      created_by_dopusk: true,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await database.appDb
    .insertInto("yandex_mdb_password_state")
    .values({
      external_account_id: account.id,
      cluster_id: "cluster2",
      name: "dopusk_merge-source",
      role_oid: 12345,
    })
    .execute();
  await mergePersons(database.appDb, actor, Number(target.id), Number(source.id), {
    connectorSchemas: {
      "password-merge": createPostgresConnectorSchema({
        accounts: "jit",
        roles: ["app_ro"],
        auth: { provider: "yandex_mdb", clusterId: "cluster2", method: "password" },
      }),
    },
    signInSystems: ["identity"],
    clock,
  });
  expect(
    await database.appDb
      .selectFrom("external_account")
      .select("person_id")
      .where("id", "=", account.id)
      .executeTakeFirstOrThrow(),
  ).toEqual({ person_id: target.id });
  expect(
    await database.appDb
      .selectFrom("yandex_mdb_password_state")
      .select("role_oid")
      .where("external_account_id", "=", account.id)
      .executeTakeFirstOrThrow(),
  ).toEqual({ role_oid: "12345" });
});
