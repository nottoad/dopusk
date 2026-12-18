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

test("recovery rechecks modes and retries session termination after a committed end", async () => {
  const db = database.appDb;
  const clock = new ManualClock("2026-10-01T10:00:00Z");
  const person = await db
    .insertInto("person")
    .values({ login: "jane", full_name: "Jane" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await db
    .insertInto("target_system")
    .values({ code: "password-db", name: "Database", connector_type: "postgres", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const account = await db
    .insertInto("external_account")
    .values({
      system_id: system.id,
      person_id: person.id,
      external_id: "dopusk_jane",
      login: "dopusk_jane",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await db
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "app",
      name: "App",
      external_ref: { object: "app_ro" },
      reconcile_mode: "observe",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("yandex_mdb_password_state")
    .values({
      external_account_id: account.id,
      cluster_id: "cluster1",
      name: "dopusk_jane",
      role_oid: 12345,
      access_period: 1,
      deferred_entitlement_ids: [entitlement.id],
      sessions_ended: false,
      write_key: crypto.randomUUID(),
      write_kind: "enable",
      write_login: true,
      write_outcome: "succeeded",
    })
    .execute();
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
        "    reconcileCeiling: enforce",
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
  let calls = 0;
  const connector: Connector = {
    describe: () => createPostgresConnectorSchema(connection),
    check: async () => ({ reachable: true, warnings: [], missingPermissions: [] }),
    listObjects: async () => [],
    listMembers: async () => [],
    grant: async () => ({ result: "already" }),
    revoke: async (_account, ref) => {
      expect(ref.object).toBe("app_ro");
      calls += 1;
      if (calls === 1) {
        await db
          .updateTable("yandex_mdb_password_state")
          .set({
            end_requested: true,
            end_role: "app_ro",
            write_key: crypto.randomUUID(),
            write_kind: "end",
            write_login: false,
            write_outcome: "succeeded",
            sessions_ended: false,
          })
          .where("external_account_id", "=", account.id)
          .execute();
        throw new ConnectorError("retryable", "system_unavailable", "session termination failed");
      }
      await db
        .updateTable("yandex_mdb_password_state")
        .set({
          end_requested: false,
          end_role: null,
          sessions_ended: true,
          deferred_entitlement_ids: [],
        })
        .where("external_account_id", "=", account.id)
        .execute();
      return { result: "already" };
    },
  };
  const handler = registerAccountHandlers(createOutboxRegistry(), {
    config,
    resolveConnector: () => connector,
    onSecretRejected: async () => {},
  }).getInternal("remove_account_access");
  if (!handler) throw new Error("missing handler");
  const task = {
    id: "1",
    operation: "remove_account_access" as const,
    grant_id: null,
    person_id: null,
    system_id: system.id,
    entitlement_id: null,
    notification_id: null,
    drift_event_id: null,
    payload: { mdbEndRecovery: true, externalAccountId: Number(account.id) },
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
    db,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 2,
  };
  expect(await handler.execute(task, ctx)).toEqual({ result: "already" });
  expect(calls).toBe(0);
  await db
    .updateTable("entitlement")
    .set({ reconcile_mode: "enforce" })
    .where("id", "=", entitlement.id)
    .execute();
  await expect(handler.execute(task, ctx)).rejects.toMatchObject({ kind: "retryable" });
  expect(await handler.execute(task, ctx)).toEqual({ result: "already" });
  expect(calls).toBe(2);
  const state = await db
    .selectFrom("yandex_mdb_password_state")
    .select(["sessions_ended", "deferred_entitlement_ids"])
    .where("external_account_id", "=", account.id)
    .executeTakeFirstOrThrow();
  expect(state).toEqual({ sessions_ended: true, deferred_entitlement_ids: [] });
  expect(
    (
      await db
        .selectFrom("external_account")
        .select("disabled_at")
        .where("id", "=", account.id)
        .executeTakeFirstOrThrow()
    ).disabled_at,
  ).toBeNull();
}, 60_000);
