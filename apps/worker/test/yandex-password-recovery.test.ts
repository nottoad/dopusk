import { afterAll, beforeAll, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { DB_APP_ROLE, loadConfig } from "@dopusk/config";
import { type Connector, ConnectorError } from "@dopusk/connector-kit";
import { createPostgresConnector, type PostgresConnectorOptions } from "@dopusk/connector-postgres";
import { createPostgresConnectorSchema } from "@dopusk/connector-postgres/schema";
import { createOutboxRegistry, expireGrants, type OutboxService } from "@dopusk/core";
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

test("pending first enable expired in observe completes with a confirmed end-of-access write after membership disappears", async () => {
  const db = database.appDb;
  const clock = new ManualClock("2026-10-01T10:00:00Z");
  await database.ownerPool.query(
    `CREATE ROLE app_pending_ro NOLOGIN; CREATE ROLE dopusk_pending NOLOGIN; GRANT pg_signal_backend TO ${DB_APP_ROLE}`,
  );
  const oidResult = await database.ownerPool.query<{ oid: string }>(
    "SELECT oid::bigint AS oid FROM pg_roles WHERE rolname = $1",
    ["dopusk_pending"],
  );
  const roleOid = oidResult.rows[0]?.oid;
  if (!roleOid) throw new Error("missing fixture role");

  const person = await db
    .insertInto("person")
    .values({ login: "pending", full_name: "Pending User" })
    .returning(["id", "login", "full_name"])
    .executeTakeFirstOrThrow();
  const system = await db
    .insertInto("target_system")
    .values({ code: "password-pending-db", name: "Database", connector_type: "postgres", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const account = await db
    .insertInto("external_account")
    .values({
      system_id: system.id,
      person_id: person.id,
      external_id: "dopusk_pending",
      login: "dopusk_pending",
      created_by_dopusk: true,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await db
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "app-pending",
      name: "App Pending",
      external_ref: { object: "app_pending_ro" },
      reconcile_mode: "observe",
    })
    .returning(["id", "code", "name", "reconcile_mode"])
    .executeTakeFirstOrThrow();
  await db
    .insertInto("yandex_mdb_password_state")
    .values({
      external_account_id: account.id,
      cluster_id: "cluster-pending-worker",
      name: "dopusk_pending",
      role_oid: roleOid,
      access_period: 0,
      deferred_entitlement_ids: [],
      sessions_ended: false,
      write_key: crypto.randomUUID(),
      operation_id: "first-enable",
      write_kind: "enable",
      write_login: true,
      write_outcome: "pending",
    })
    .execute();
  await db
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: entitlement.id,
      origin: "import",
      status: "active",
      valid_from: new Date(clock.now().getTime() - 60_000),
      expires_at: clock.now(),
    })
    .execute();

  const connection = {
    accounts: "jit" as const,
    roles: ["app_pending_ro"],
    auth: {
      provider: "yandex_mdb" as const,
      clusterId: "cluster-pending-worker",
      method: "password" as const,
    },
  };
  const config = loadConfig(
    { DOPUSK_ENV: "test" },
    {
      yaml: JSON.stringify({
        app: { baseUrl: "https://dopusk.example.com" },
        auth: {
          identitySystem: "password-pending-db",
          providers: [
            {
              id: "keycloak",
              name: "Keycloak",
              type: "oidc",
              issuer: "https://idp.example.com/realms/main",
              clientId: "dopusk-web",
              clientSecretEnv: "DOPUSK_OIDC_CLIENT_SECRET",
            },
          ],
        },
        systems: [
          {
            code: "password-pending-db",
            name: "Database",
            type: "postgres",
            reconcileCeiling: "enforce",
            connection,
          },
        ],
      }),
    },
  );
  const unusedOutbox: OutboxService = {
    enqueue: async () => {
      throw new Error("observe expiry must not enqueue outbox tasks");
    },
  };
  await expireGrants(db, { clock, outbox: unusedOutbox, reconcileConfig: config });
  await db
    .updateTable("entitlement")
    .set({ reconcile_mode: "enforce" })
    .where("id", "=", entitlement.id)
    .execute();

  const dbName = new URL(database.appUrl).pathname.slice(1);
  const events: string[] = [];
  let login = true;
  let endWrites = 0;
  const fetch: NonNullable<PostgresConnectorOptions["fetch"]> = async (url, init) => {
    if (url.endsWith("/iam/v1/tokens")) {
      return Response.json({ iamToken: "fixture-token", expiresAt: "2027-01-01T00:00:00Z" });
    }
    if (url.endsWith("/operations/first-enable")) {
      events.push("enable-settled");
      return Response.json({ id: "first-enable", done: true });
    }
    if (init?.method === "GET" && url.endsWith("/users/dopusk_pending")) {
      events.push("read-user");
      return Response.json({
        name: "dopusk_pending",
        login,
        grants: [],
        permissions: [{ databaseName: dbName }],
        authMethod: "AUTH_METHOD_PASSWORD",
      });
    }
    if (init?.method === "PATCH" && url.endsWith("/users/dopusk_pending")) {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      if (typeof body.password === "string") {
        endWrites += 1;
        events.push("end-write");
        expect(body.login).toBe(false);
        expect(body.userPasswordEncryption).toBe("USER_PASSWORD_ENCRYPTION_SCRAM_SHA_256");
        expect(body.updateMask).toBe("password,userPasswordEncryption,login");
        expect(/^[A-Za-z0-9]{32}$/.test(body.password)).toBe(true);
        expect(new Headers(init.headers).get("Idempotency-Key")).toBeTruthy();
        login = false;
      }
      return Response.json({ id: `end-op-${endWrites}`, done: true });
    }
    return Response.json({}, { status: 500 });
  };
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const connector = createPostgresConnector(
    {
      connection,
      secrets: {
        urlEnv: database.appUrl,
        yandexSaKeyJsonEnv: JSON.stringify({
          id: "key",
          service_account_id: "account",
          private_key: privateKey,
        }),
      },
    },
    {
      yandexMdbLockUrl: database.appUrl,
      clock,
      fetch,
      yandexMdb: { pollIntervalMs: 1, maxPollAttempts: 2, sleep: async () => {} },
      clearPasswordPickup: async (client, accountId) => {
        await client.query(
          "DELETE FROM database_password_pickup WHERE order_id IN (SELECT id FROM database_password_order WHERE external_account_id = $1)",
          [accountId],
        );
      },
    },
  );
  const handler = registerAccountHandlers(createOutboxRegistry(), {
    config,
    resolveConnector: () => connector,
    onSecretRejected: async () => {},
  }).getInternal("remove_account_access");
  if (!handler) throw new Error("missing handler");
  const task = {
    id: "2",
    operation: "remove_account_access" as const,
    grant_id: null,
    person_id: null,
    system_id: system.id,
    entitlement_id: null,
    notification_id: null,
    drift_event_id: null,
    payload: { mdbEndRecovery: true, externalAccountId: Number(account.id) },
    idempotency_key: "fixture-pending-enable-recovery",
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

  expect(await handler.execute(task, ctx)).toEqual({ result: "changed" });
  expect(events).toEqual(["enable-settled", "read-user", "end-write"]);
  expect(endWrites).toBe(1);
  expect(login).toBe(false);
  const state = await db
    .selectFrom("yandex_mdb_password_state")
    .select([
      "access_period",
      "write_kind",
      "write_login",
      "write_outcome",
      "sessions_ended",
      "deferred_entitlement_ids",
      "end_requested",
    ])
    .where("external_account_id", "=", account.id)
    .executeTakeFirstOrThrow();
  expect(state).toEqual({
    access_period: "1",
    write_kind: "end",
    write_login: false,
    write_outcome: "succeeded",
    sessions_ended: true,
    deferred_entitlement_ids: [],
    end_requested: false,
  });
}, 60_000);
