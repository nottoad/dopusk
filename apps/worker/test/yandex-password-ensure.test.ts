import { afterAll, beforeAll, expect, test } from "bun:test";
import { loadConfig } from "@dopusk/config";
import { type Connector, ConnectorError } from "@dopusk/connector-kit";
import { createPostgresConnectorSchema } from "@dopusk/connector-postgres/schema";
import { createOutboxRegistry } from "@dopusk/core";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { registerAccountHandlers } from "../src/handlers/accounts";

let database: TestDatabase;
beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(async () => {
  await database?.stop();
});

test("worker persists the creation claim before a lost answer and links the confirmed instance once", async () => {
  const person = await database.appDb
    .insertInto("person")
    .values({ login: "jane", full_name: "Jane" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await database.appDb
    .insertInto("target_system")
    .values({ code: "password-db", name: "Database", connector_type: "postgres", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const connection = {
    accounts: "jit",
    roles: ["app_ro"],
    auth: { provider: "yandex_mdb", clusterId: "cluster1", method: "password" },
  };
  const config = loadConfig(
    { DOPUSK_ENV: "test" },
    {
      yaml: [
        "app:",
        "  baseUrl: https://dopusk.example.com",
        "auth:",
        "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
        "  identitySystem: password-db",
        "systems:",
        "  - code: password-db",
        "    name: Database",
        "    type: postgres",
        "    connection:",
        "      accounts: jit",
        "      roles: [app_ro]",
        "      auth:",
        "        provider: yandex_mdb",
        "        clusterId: cluster1",
        "        method: password",
      ].join("\n"),
    },
  );
  let attempts = 0;
  let firstKey = "";
  const connector: Connector & {
    ensurePasswordAccount(input: {
      systemId: string;
      personId: string;
      name: string;
      claimKey: string;
    }): Promise<{ claimKey: string; roleOid: number }>;
  } = {
    describe: () => createPostgresConnectorSchema(connection),
    check: async () => ({ reachable: true, warnings: [], missingPermissions: [] }),
    listObjects: async () => [],
    listMembers: async () => [],
    grant: async () => ({ result: "already" }),
    revoke: async () => ({ result: "already" }),
    ensurePasswordAccount: async (input) => {
      const claim = await database.appDb
        .selectFrom("yandex_mdb_creation_claim")
        .selectAll()
        .where("system_id", "=", system.id)
        .executeTakeFirstOrThrow();
      expect(claim.attempt_key).toBe(input.claimKey);
      attempts += 1;
      if (attempts === 1) {
        firstKey = input.claimKey;
        throw new ConnectorError("retryable", "system_unavailable", "lost response");
      }
      expect(input.claimKey).toBe(firstKey);
      return { claimKey: input.claimKey, roleOid: 12345 };
    },
  };
  const clock = new ManualClock("2026-01-01T00:00:00Z");
  const handler = registerAccountHandlers(createOutboxRegistry(), {
    config,
    resolveConnector: () => connector,
    onSecretRejected: async () => {},
  }).getInternal("ensure_account");
  if (!handler) throw new Error("Missing ensure_account handler");
  const task = {
    id: "1",
    operation: "ensure_account" as const,
    grant_id: null,
    person_id: person.id,
    system_id: system.id,
    entitlement_id: null,
    notification_id: null,
    drift_event_id: null,
    payload: {},
    idempotency_key: "fixture-task",
    status: "queued" as const,
    attempts: 1,
    last_error: null,
    result: null,
    requested_by: null,
    created_at: clock.now(),
    finished_at: null,
  };
  const ctx = {
    db: database.appDb,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 2,
  };
  await expect(handler.execute(task, ctx)).rejects.toMatchObject({ kind: "retryable" });
  expect(
    await database.appDb
      .selectFrom("external_account")
      .select("id")
      .where("person_id", "=", person.id)
      .execute(),
  ).toHaveLength(0);
  expect(await handler.execute(task, ctx)).toEqual({
    result: "changed",
    externalId: "dopusk_jane",
  });
  expect(await handler.execute(task, ctx)).toEqual({
    result: "already",
    externalId: "dopusk_jane",
  });
  expect(attempts).toBe(2);
  expect(
    await database.appDb
      .selectFrom("yandex_mdb_password_state")
      .select(["role_oid", "access_period"])
      .execute(),
  ).toEqual([{ role_oid: "12345", access_period: "0" }]);
  expect(
    await database.appDb.selectFrom("yandex_mdb_creation_claim").select("name").execute(),
  ).toHaveLength(0);

  const second = await database.appDb
    .insertInto("person")
    .values({ login: "alex", full_name: "Alex" })
    .returning("id")
    .executeTakeFirstOrThrow();
  connector.ensurePasswordAccount = async (input) => {
    await database.appDb
      .updateTable("person")
      .set({ status: "disabled", disabled_at: clock.now() })
      .where("id", "=", second.id)
      .execute();
    return { claimKey: input.claimKey, roleOid: 23456 };
  };
  expect(await handler.execute({ ...task, person_id: second.id }, ctx)).toEqual({
    result: "skipped",
  });
  expect(
    await database.appDb
      .selectFrom("external_account")
      .select("id")
      .where("person_id", "=", second.id)
      .execute(),
  ).toHaveLength(0);
});
