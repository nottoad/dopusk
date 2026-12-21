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

test("recovery rechecks targets under the cluster-user lock so a concurrent grant on the same role keeps access", async () => {
  const db = database.appDb;
  const clock = new ManualClock("2026-10-01T10:00:00Z");
  await database.ownerPool.query(
    `CREATE ROLE app_race_ro NOLOGIN; CREATE ROLE dopusk_race NOLOGIN; GRANT pg_signal_backend TO ${DB_APP_ROLE}`,
  );
  const oidResult = await database.ownerPool.query<{ oid: string }>(
    "SELECT oid::bigint AS oid FROM pg_roles WHERE rolname = $1",
    ["dopusk_race"],
  );
  const roleOid = oidResult.rows[0]?.oid;
  if (!roleOid) throw new Error("missing fixture role");

  const person = await db
    .insertInto("person")
    .values({ login: "race", full_name: "Race User" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await db
    .insertInto("target_system")
    .values({ code: "password-race-db", name: "Race DB", connector_type: "postgres", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const account = await db
    .insertInto("external_account")
    .values({
      system_id: system.id,
      person_id: person.id,
      external_id: "dopusk_race",
      login: "dopusk_race",
      created_by_dopusk: true,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await db
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "app-race",
      name: "App Race",
      external_ref: { object: "app_race_ro" },
      reconcile_mode: "enforce",
    })
    .returning("id")
    .executeTakeFirstOrThrow();

  const connection = {
    accounts: "jit" as const,
    roles: ["app_race_ro"],
    auth: {
      provider: "yandex_mdb" as const,
      clusterId: "cluster-race-worker",
      method: "password" as const,
    },
  };
  const config = loadConfig(
    { DOPUSK_ENV: "test" },
    {
      yaml: JSON.stringify({
        app: { baseUrl: "https://dopusk.example.com" },
        auth: {
          identitySystem: "password-race-db",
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
            code: "password-race-db",
            name: "Race DB",
            type: "postgres",
            reconcileCeiling: "enforce",
            connection,
          },
        ],
      }),
    },
  );

  const dbName = new URL(database.appUrl).pathname.slice(1);
  let login = false;
  let grants: string[] = [];
  let endWrites = 0;
  let enableWrites = 0;
  const fetch: NonNullable<PostgresConnectorOptions["fetch"]> = async (url, init) => {
    if (url.endsWith("/iam/v1/tokens")) {
      return Response.json({ iamToken: "fixture-token", expiresAt: "2027-01-01T00:00:00Z" });
    }
    if (init?.method === "GET" && url.endsWith("/users/dopusk_race")) {
      return Response.json({
        name: "dopusk_race",
        login,
        grants,
        permissions: [{ databaseName: dbName }],
        authMethod: "AUTH_METHOD_PASSWORD",
      });
    }
    if (init?.method === "PATCH" && url.endsWith("/users/dopusk_race")) {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      if (Array.isArray(body.grants)) {
        grants = body.grants as string[];
      }
      if (typeof body.password === "string") {
        if (body.login === true) {
          enableWrites += 1;
          login = true;
        } else if (body.login === false) {
          endWrites += 1;
          login = false;
        }
      }
      return Response.json({
        id: `race-op-${enableWrites + endWrites + grants.length}`,
        done: true,
      });
    }
    return Response.json({}, { status: 500 });
  };
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const realConnector = createPostgresConnector(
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

  // Case 1: new grant enables sign-in between target calculation and taking the cluster-user lock.
  await db
    .insertInto("yandex_mdb_password_state")
    .values({
      external_account_id: account.id,
      cluster_id: "cluster-race-worker",
      name: "dopusk_race",
      role_oid: roleOid,
      access_period: 1,
      deferred_entitlement_ids: [entitlement.id],
      end_requested: true,
      end_role: "app_race_ro",
      sessions_ended: false,
      write_key: crypto.randomUUID(),
      write_kind: "end",
      write_login: false,
      write_outcome: "succeeded",
    })
    .execute();

  let interleave: (() => Promise<void>) | undefined;
  const racedConnector: Connector = new Proxy(realConnector, {
    get(target, prop, receiver) {
      if (prop === "revoke") {
        return async (
          accountArg: Parameters<typeof target.revoke>[0],
          refArg: Parameters<typeof target.revoke>[1],
        ) => {
          if (interleave) {
            const run = interleave;
            interleave = undefined;
            await run();
          }
          return target.revoke(accountArg, refArg);
        };
      }
      if (prop === "recoverPasswordEnd") {
        return async (
          accountArg: Parameters<typeof target.recoverPasswordEnd>[0],
          refArg: Parameters<typeof target.recoverPasswordEnd>[1],
          shouldRecover?: Parameters<typeof target.recoverPasswordEnd>[2],
        ) => {
          if (interleave) {
            const run = interleave;
            interleave = undefined;
            await run();
          }
          return target.recoverPasswordEnd(accountArg, refArg, shouldRecover);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const handler = registerAccountHandlers(createOutboxRegistry(), {
    config,
    resolveConnector: () => racedConnector,
    onSecretRejected: async () => {},
  }).getInternal("remove_account_access");
  if (!handler) throw new Error("missing handler");

  const makeTask = (id: string, key: string) => ({
    id,
    operation: "remove_account_access" as const,
    grant_id: null,
    person_id: null,
    system_id: system.id,
    entitlement_id: null,
    notification_id: null,
    drift_event_id: null,
    payload: { mdbEndRecovery: true, externalAccountId: Number(account.id) },
    idempotency_key: key,
    status: "queued" as const,
    attempts: 1,
    last_error: null,
    result: null,
    requested_by: null,
    created_at: clock.now(),
    finished_at: null,
  });
  const ctx = {
    db,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 2,
  };

  interleave = async () => {
    const newGrant = await db
      .insertInto("access_grant")
      .values({
        person_id: person.id,
        entitlement_id: entitlement.id,
        origin: "import",
        status: "pending",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await realConnector.grant({ externalId: "dopusk_race" }, { object: "app_race_ro" });
    await db
      .updateTable("access_grant")
      .set({ status: "active" })
      .where("id", "=", newGrant.id)
      .execute();
  };

  expect(await handler.execute(makeTask("3", "race-enable"), ctx)).toEqual({ result: "already" });
  expect(grants).toEqual(["app_race_ro"]);
  expect(login).toBe(true);
  expect(enableWrites).toBe(1);
  expect(endWrites).toBe(0);

  // Case 2: login is already true (deferred observe expiry), and a new grant arrives on the same role.
  await db.deleteFrom("access_grant").where("person_id", "=", person.id).execute();
  grants = [];
  login = true;
  await db
    .updateTable("yandex_mdb_password_state")
    .set({
      deferred_entitlement_ids: [entitlement.id],
      end_requested: false,
      end_role: null,
      sessions_ended: false,
      write_key: crypto.randomUUID(),
      write_kind: "enable",
      write_login: true,
      write_outcome: "succeeded",
    })
    .where("external_account_id", "=", account.id)
    .execute();

  interleave = async () => {
    const newGrant = await db
      .insertInto("access_grant")
      .values({
        person_id: person.id,
        entitlement_id: entitlement.id,
        origin: "import",
        status: "pending",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await realConnector.grant({ externalId: "dopusk_race" }, { object: "app_race_ro" });
    await db
      .updateTable("access_grant")
      .set({ status: "active" })
      .where("id", "=", newGrant.id)
      .execute();
  };

  expect(await handler.execute(makeTask("4", "race-already-login"), ctx)).toEqual({
    result: "already",
  });
  expect(grants).toEqual(["app_race_ro"]);
  expect(login).toBe(true);
  expect(endWrites).toBe(0);

  // Case 3: a pending grant appears between target calculation and taking the lock before grant runs.
  await db.deleteFrom("access_grant").where("person_id", "=", person.id).execute();
  grants = [];
  login = true;
  await db
    .updateTable("yandex_mdb_password_state")
    .set({
      deferred_entitlement_ids: [entitlement.id],
      end_requested: false,
      end_role: null,
      sessions_ended: false,
      write_key: crypto.randomUUID(),
      write_kind: "enable",
      write_login: true,
      write_outcome: "succeeded",
    })
    .where("external_account_id", "=", account.id)
    .execute();

  interleave = async () => {
    await db
      .insertInto("access_grant")
      .values({
        person_id: person.id,
        entitlement_id: entitlement.id,
        origin: "import",
        status: "pending",
        valid_from: clock.now(),
      })
      .execute();
  };

  expect(await handler.execute(makeTask("5", "race-pending-grant"), ctx)).toEqual({
    result: "already",
  });
  expect(login).toBe(true);
  expect(endWrites).toBe(0);
}, 60_000);
