import { afterAll, beforeAll, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { DB_APP_ROLE } from "@dopusk/config";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { Client } from "pg";
import { createPostgresConnector } from "../src/index";
import type { YandexFetch } from "../src/yandex-mdb";

let database: TestDatabase;
beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(async () => {
  await database?.stop();
});

test("a grant turns sign-in on with a fresh password after the previous password write finishes", async () => {
  await database.ownerPool.query(
    `CREATE ROLE app_ro NOLOGIN; CREATE ROLE dopusk_jane NOLOGIN; GRANT pg_signal_backend TO ${DB_APP_ROLE}`,
  );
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
  const account = await database.appDb
    .insertInto("external_account")
    .values({
      system_id: system.id,
      person_id: person.id,
      external_id: "dopusk_jane",
      login: "dopusk_jane",
      created_by_dopusk: true,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const role = await database.ownerPool.query<{ oid: string }>(
    "SELECT oid::bigint AS oid FROM pg_roles WHERE rolname = $1",
    ["dopusk_jane"],
  );
  const oid = role.rows[0]?.oid;
  if (!oid) throw new Error("fixture role missing");
  const previousKey = crypto.randomUUID();
  await database.appDb
    .insertInto("yandex_mdb_password_state")
    .values({
      external_account_id: account.id,
      cluster_id: "cluster1",
      name: "dopusk_jane",
      role_oid: oid,
      access_period: 1,
      write_key: previousKey,
      operation_id: "previous",
      write_kind: "end",
      write_login: false,
      write_outcome: "pending",
    })
    .execute();
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const events: string[] = [];
  let login = false;
  let grants: string[] = [];
  let passwordWrites = 0;
  let lostKey: string | null = null;
  let authMethod = "AUTH_METHOD_PASSWORD";
  const dbName = new URL(database.appUrl).pathname.slice(1);
  const fetch: YandexFetch = async (url, init) => {
    if (url.endsWith("/iam/v1/tokens"))
      return Response.json({ iamToken: "fixture-token", expiresAt: "2027-01-01T00:00:00Z" });
    if (url.endsWith("/operations/previous")) {
      events.push("previous-terminal");
      return Response.json({ id: "previous", done: true });
    }
    if (url.endsWith("/operations/blocked")) {
      events.push("previous-pending");
      return Response.json({ id: "blocked", done: false });
    }
    if (init?.method === "GET" && url.endsWith("/users/dopusk_jane")) {
      events.push("read-user");
      return Response.json({
        name: "dopusk_jane",
        login,
        grants,
        permissions: [{ databaseName: dbName }],
        authMethod,
      });
    }
    if (init?.method === "PATCH") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      // The live service refuses a used key that arrives with a new password.
      if (lostKey && new Headers(init.headers).get("Idempotency-Key") === lostKey)
        return Response.json({}, { status: 400 });
      if (typeof body.password === "string") {
        passwordWrites += 1;
        events.push("password-write");
        expect(/^[A-Za-z0-9]{32}$/.test(body.password)).toBe(true);
        login = body.login === true;
      }
      if (typeof body.login === "boolean" && typeof body.password !== "string") {
        events.push("login-write");
        login = body.login;
      }
      if (Array.isArray(body.grants)) {
        events.push("grants-write");
        grants = body.grants;
      }
      return Response.json({ id: `operation-${events.length}`, done: true });
    }
    return Response.json({}, { status: 500 });
  };
  const secrets = {
    urlEnv: database.appUrl,
    yandexSaKeyJsonEnv: JSON.stringify({
      id: "key",
      service_account_id: "account",
      private_key: privateKey,
    }),
  };
  const options = {
    yandexMdbLockUrl: database.appUrl,
    clearPasswordPickup: async (client: Client, accountId: string) => {
      await client.query(
        "DELETE FROM database_password_pickup WHERE order_id IN (SELECT id FROM database_password_order WHERE external_account_id = $1)",
        [accountId],
      );
    },
    clock: new ManualClock("2026-01-01T00:00:00Z"),
    yandexMdb: { pollIntervalMs: 1, maxPollAttempts: 2, sleep: async () => {} },
    fetch,
  };
  const connector = createPostgresConnector(
    {
      connection: {
        accounts: "jit",
        roles: ["app_ro"],
        auth: { provider: "yandex_mdb", clusterId: "cluster1", method: "password" },
      },
      secrets,
    },
    options,
  );
  await expect(
    connector.grant({ externalId: "dopusk_jane" }, { object: "app_ro" }),
  ).resolves.toEqual({ result: "changed" });
  expect(events.indexOf("previous-terminal")).toBeLessThan(events.indexOf("read-user"));
  expect(passwordWrites).toBe(1);
  expect(login).toBe(true);
  expect(grants).toEqual(["app_ro"]);
  expect(
    await database.appDb
      .selectFrom("yandex_mdb_password_state")
      .select(["access_period", "write_kind", "write_outcome"])
      .where("external_account_id", "=", account.id)
      .executeTakeFirstOrThrow(),
  ).toEqual({ access_period: "2", write_kind: "enable", write_outcome: "succeeded" });
  lostKey = crypto.randomUUID();
  await database.appDb
    .updateTable("yandex_mdb_password_state")
    .set({
      write_key: lostKey,
      operation_id: null,
      write_kind: "end",
      write_login: false,
      write_outcome: "pending",
    })
    .where("external_account_id", "=", account.id)
    .execute();
  login = false;
  events.length = 0;
  await expect(
    connector.grant({ externalId: "dopusk_jane" }, { object: "app_ro" }),
  ).resolves.toEqual({ result: "changed" });
  expect(events).toEqual(["password-write", "read-user", "password-write"]);
  expect(login).toBe(true);
  expect(passwordWrites).toBe(3);
  lostKey = null;
  await database.ownerPool.query(
    "ALTER ROLE dopusk_jane LOGIN PASSWORD 'fixture-session-password'",
  );
  const sessionUrl = new URL(database.url);
  sessionUrl.username = "dopusk_jane";
  sessionUrl.password = "fixture-session-password";
  const session = new Client({ connectionString: sessionUrl.href });
  session.on("error", () => {});
  await session.connect();
  try {
    await database.ownerPool.query(`REVOKE pg_signal_backend FROM ${DB_APP_ROLE}`);
    await expect(
      connector.revoke({ externalId: "dopusk_jane" }, { object: "app_ro" }),
    ).rejects.toMatchObject({ kind: "retryable" });
    expect(login).toBe(false);
    expect(passwordWrites).toBe(4);
    await database.ownerPool.query(`GRANT pg_signal_backend TO ${DB_APP_ROLE}`);
    await connector.revoke({ externalId: "dopusk_jane" }, { object: "app_ro" });
    expect(passwordWrites).toBe(4);
    const remaining = await database.ownerPool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM pg_stat_activity WHERE usename = $1",
      ["dopusk_jane"],
    );
    expect(remaining.rows[0]?.count).toBe("0");
  } finally {
    await database.ownerPool.query(`GRANT pg_signal_backend TO ${DB_APP_ROLE}`);
    await session.end().catch(() => {});
  }
  grants = ["app_ro"];
  login = false;
  await database.appDb
    .updateTable("yandex_mdb_password_state")
    .set({
      write_key: crypto.randomUUID(),
      operation_id: "old-enable",
      write_kind: "enable",
      write_login: true,
      write_outcome: "succeeded",
    })
    .where("external_account_id", "=", account.id)
    .execute();
  await connector.revoke({ externalId: "dopusk_jane" }, { object: "app_ro" });
  expect(passwordWrites).toBe(5);
  expect(login).toBe(false);
  grants = ["app_ro"];
  login = true;
  await database.appDb
    .updateTable("yandex_mdb_password_state")
    .set({
      write_key: crypto.randomUUID(),
      operation_id: "old-enable-2",
      write_kind: "enable",
      write_login: true,
      write_outcome: "succeeded",
    })
    .where("external_account_id", "=", account.id)
    .execute();
  await expect(connector.disableAccount({ externalId: "dopusk_jane" })).resolves.toEqual({
    result: "changed",
  });
  expect(passwordWrites).toBe(6);
  expect(grants).toEqual([]);
  expect(login).toBe(false);
  login = true;
  grants = ["app_ro"];
  events.length = 0;
  await database.appDb
    .updateTable("yandex_mdb_password_state")
    .set({
      write_key: crypto.randomUUID(),
      operation_id: "blocked",
      write_kind: "end",
      write_login: false,
      write_outcome: "pending",
    })
    .where("external_account_id", "=", account.id)
    .execute();
  await expect(
    connector.grant({ externalId: "dopusk_jane" }, { object: "app_ro" }),
  ).rejects.toMatchObject({ kind: "retryable" });
  expect(events).toEqual(["previous-pending", "previous-pending"]);
  events.length = 0;
  await expect(
    connector.revoke({ externalId: "dopusk_jane" }, { object: "app_ro" }),
  ).rejects.toMatchObject({ kind: "retryable" });
  expect(events).toEqual(["previous-pending", "previous-pending"]);
  events.length = 0;
  await expect(connector.disableAccount({ externalId: "dopusk_jane" })).rejects.toMatchObject({
    kind: "retryable",
  });
  expect(events).toEqual(["previous-pending", "previous-pending"]);
  await database.appDb
    .updateTable("yandex_mdb_password_state")
    .set({ role_oid: null, operation_id: null })
    .where("external_account_id", "=", account.id)
    .execute();
  events.length = 0;
  await expect(
    connector.grant({ externalId: "dopusk_jane" }, { object: "app_ro" }),
  ).rejects.toMatchObject({ kind: "permanent", reason: "yandex_mdb_user_conflict" });
  expect(events).toEqual([]);
  await expect(
    connector.revoke({ externalId: "dopusk_jane" }, { object: "app_ro" }),
  ).resolves.toEqual({ result: "changed" });
  expect(events).toEqual(["read-user", "grants-write"]);
  expect(login).toBe(true);
  grants = ["app_ro"];
  events.length = 0;
  await expect(connector.disableAccount({ externalId: "dopusk_jane" })).resolves.toEqual({
    result: "changed",
  });
  expect(events).toEqual(["read-user", "grants-write"]);
  expect(login).toBe(true);
  await database.appDb
    .updateTable("yandex_mdb_password_state")
    .set({
      role_oid: oid,
      write_key: null,
      operation_id: null,
      write_kind: null,
      write_login: null,
      write_outcome: null,
    })
    .where("external_account_id", "=", account.id)
    .execute();
  authMethod = "AUTH_METHOD_IAM";
  events.length = 0;
  await expect(
    connector.grant({ externalId: "dopusk_jane" }, { object: "app_ro" }),
  ).rejects.toMatchObject({ kind: "permanent", reason: "yandex_mdb_auth_method_mismatch" });
  expect(events).toEqual(["read-user"]);
  grants = ["app_ro"];
  login = true;
  const writesBeforeIamRevoke = passwordWrites;
  await expect(
    connector.revoke({ externalId: "dopusk_jane" }, { object: "app_ro" }),
  ).resolves.toEqual({ result: "changed" });
  expect(grants).toEqual([]);
  expect(login).toBe(false);
  login = true;
  await expect(connector.disableAccount({ externalId: "dopusk_jane" })).resolves.toEqual({
    result: "changed",
  });
  expect(login).toBe(false);
  expect(passwordWrites).toBe(writesBeforeIamRevoke);
  authMethod = "AUTH_METHOD_PASSWORD";
  const iamConnector = createPostgresConnector(
    {
      connection: {
        accounts: "personal",
        roles: ["app_ro"],
        auth: { provider: "yandex_mdb", clusterId: "cluster1", method: "iam" },
      },
      secrets,
    },
    options,
  );
  if (!iamConnector.enableAccount) throw new Error("IAM personal connector cannot enable accounts");
  events.length = 0;
  await expect(iamConnector.enableAccount({ externalId: "dopusk_jane" })).rejects.toMatchObject({
    kind: "permanent",
    reason: "yandex_mdb_auth_method_mismatch",
  });
  expect(events).toEqual(["read-user"]);
  await database.appDb
    .updateTable("yandex_mdb_password_state")
    .set({
      write_key: crypto.randomUUID(),
      operation_id: "blocked",
      write_kind: "end",
      write_login: false,
      write_outcome: "pending",
    })
    .where("external_account_id", "=", account.id)
    .execute();
  events.length = 0;
  await expect(iamConnector.enableAccount({ externalId: "dopusk_jane" })).rejects.toMatchObject({
    kind: "retryable",
  });
  expect(events).toEqual(["previous-pending", "previous-pending"]);
  const unavailableUrl = new URL(database.appUrl);
  unavailableUrl.port = "1";
  let unreachableWrites = 0;
  const unreachable = createPostgresConnector(
    {
      connection: {
        accounts: "jit",
        roles: ["app_ro"],
        auth: { provider: "yandex_mdb", clusterId: "cluster1", method: "password" },
      },
      secrets: { ...secrets, urlEnv: unavailableUrl.href },
    },
    {
      ...options,
      fetch: async () => {
        unreachableWrites += 1;
        return Response.json({}, { status: 500 });
      },
    },
  );
  await expect(
    unreachable.revoke({ externalId: "dopusk_jane" }, { object: "app_ro" }),
  ).rejects.toMatchObject({ kind: "retryable" });
  expect(unreachableWrites).toBe(0);

  const deferred = await database.appDb
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "observe-role",
      name: "Observe role",
      external_ref: { object: "observe_role" },
      reconcile_mode: "observe",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const current = await database.appDb
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "app-role",
      name: "App role",
      external_ref: { object: "app_ro" },
      reconcile_mode: "enforce",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await database.appDb
    .updateTable("yandex_mdb_password_state")
    .set({
      role_oid: oid,
      deferred_entitlement_ids: [deferred.id],
      end_requested: false,
      end_role: null,
      write_key: crypto.randomUUID(),
      operation_id: "old-enable-3",
      write_kind: "enable",
      write_login: true,
      write_outcome: "succeeded",
      sessions_ended: false,
    })
    .where("external_account_id", "=", account.id)
    .execute();
  login = true;
  grants = ["app_ro"];
  const writesBeforeDeferredEnd = passwordWrites;
  await connector.revoke({ externalId: "dopusk_jane" }, { object: "app_ro" });
  expect(grants).toEqual([]);
  expect(login).toBe(true);
  expect(passwordWrites).toBe(writesBeforeDeferredEnd);
  const waiting = await database.appDb
    .selectFrom("yandex_mdb_password_state")
    .select("deferred_entitlement_ids")
    .where("external_account_id", "=", account.id)
    .executeTakeFirstOrThrow();
  expect(waiting.deferred_entitlement_ids).toEqual([deferred.id, current.id]);
  await database.appDb
    .updateTable("entitlement")
    .set({ reconcile_mode: "enforce" })
    .where("id", "=", deferred.id)
    .execute();
  await connector.revoke({ externalId: "dopusk_jane" }, { object: "app_ro" });
  expect(login).toBe(false);
  expect(passwordWrites).toBe(writesBeforeDeferredEnd + 1);

  await database.appDb
    .updateTable("entitlement")
    .set({ reconcile_mode: "observe" })
    .where("id", "=", deferred.id)
    .execute();
  await database.appDb
    .updateTable("yandex_mdb_password_state")
    .set({
      deferred_entitlement_ids: [deferred.id],
      write_key: crypto.randomUUID(),
      write_kind: "enable",
      write_login: true,
      write_outcome: "succeeded",
      sessions_ended: false,
    })
    .where("external_account_id", "=", account.id)
    .execute();
  login = true;
  grants = ["app_ro"];
  if (
    !("revokePasswordAfterDecision" in connector) ||
    typeof connector.revokePasswordAfterDecision !== "function"
  )
    throw new Error("missing decided revocation");
  await connector.revokePasswordAfterDecision({ externalId: "dopusk_jane" }, { object: "app_ro" });
  expect(login).toBe(false);
  expect(passwordWrites).toBe(writesBeforeDeferredEnd + 2);

  await database.ownerPool.query("DROP ROLE dopusk_jane; CREATE ROLE dopusk_jane NOLOGIN");
  login = false;
  grants = [];
  events.length = 0;
  await expect(
    connector.grant({ externalId: "dopusk_jane" }, { object: "app_ro" }),
  ).rejects.toMatchObject({ kind: "permanent", reason: "yandex_mdb_user_conflict" });
  expect(events).toEqual(["read-user"]);
});

test("recoverPasswordEnd rechecks deferred state and blocking grants under the cluster-user lock", async () => {
  await database.ownerPool.query(
    `CREATE ROLE app_rec_ro NOLOGIN; CREATE ROLE dopusk_rec NOLOGIN; GRANT pg_signal_backend TO ${DB_APP_ROLE}`,
  );
  const role = await database.ownerPool.query<{ oid: string }>(
    "SELECT oid::bigint AS oid FROM pg_roles WHERE rolname = $1",
    ["dopusk_rec"],
  );
  const oid = role.rows[0]?.oid;
  if (!oid) throw new Error("fixture role missing");

  const person = await database.appDb
    .insertInto("person")
    .values({ login: "rec", full_name: "Rec" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await database.appDb
    .insertInto("target_system")
    .values({ code: "password-rec-db", name: "Rec DB", connector_type: "postgres", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const account = await database.appDb
    .insertInto("external_account")
    .values({
      system_id: system.id,
      person_id: person.id,
      external_id: "dopusk_rec",
      login: "dopusk_rec",
      created_by_dopusk: true,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await database.appDb
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "app-rec",
      name: "App Rec",
      external_ref: { object: "app_rec_ro" },
      reconcile_mode: "enforce",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const clock = new ManualClock("2026-01-01T00:00:00Z");
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  let login = true;
  let grants: string[] = [];
  let endWrites = 0;
  const dbName = new URL(database.appUrl).pathname.slice(1);
  const fetch: YandexFetch = async (url, init) => {
    if (url.endsWith("/iam/v1/tokens")) {
      return Response.json({ iamToken: "fixture-token", expiresAt: "2027-01-01T00:00:00Z" });
    }
    if (init?.method === "GET" && url.endsWith("/users/dopusk_rec")) {
      return Response.json({
        name: "dopusk_rec",
        login,
        grants,
        permissions: [{ databaseName: dbName }],
        authMethod: "AUTH_METHOD_PASSWORD",
      });
    }
    if (init?.method === "PATCH" && url.endsWith("/users/dopusk_rec")) {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      if (Array.isArray(body.grants)) grants = body.grants as string[];
      if (typeof body.password === "string") {
        if (body.login === true) login = true;
        if (body.login === false) {
          endWrites += 1;
          login = false;
        }
      }
      return Response.json({ id: `rec-op-${endWrites + grants.length}`, done: true });
    }
    return Response.json({}, { status: 500 });
  };
  const connector = createPostgresConnector(
    {
      connection: {
        accounts: "jit",
        roles: ["app_rec_ro"],
        auth: { provider: "yandex_mdb", clusterId: "cluster-rec", method: "password" },
      },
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

  await database.appDb
    .insertInto("yandex_mdb_password_state")
    .values({
      external_account_id: account.id,
      cluster_id: "cluster-rec",
      name: "dopusk_rec",
      role_oid: oid,
      access_period: 1,
      deferred_entitlement_ids: [entitlement.id],
      end_requested: false,
      end_role: null,
      sessions_ended: false,
      write_key: crypto.randomUUID(),
      write_kind: "enable",
      write_login: true,
      write_outcome: "succeeded",
    })
    .execute();

  // A pending or revoking grant holds recovery back under the cluster-user lock.
  const blockingGrant = await database.appDb
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: entitlement.id,
      origin: "import",
      status: "pending",
      valid_from: new Date(clock.now().getTime() + 60_000),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await expect(
    connector.recoverPasswordEnd({ externalId: "dopusk_rec" }, { object: "app_rec_ro" }),
  ).resolves.toEqual({ result: "already" });
  expect(endWrites).toBe(0);

  await database.appDb
    .updateTable("access_grant")
    .set({
      status: "revoking",
      revoke_reason: "expired",
      valid_from: new Date(clock.now().getTime() - 60_000),
      expires_at: clock.now(),
    })
    .where("id", "=", blockingGrant.id)
    .execute();
  await expect(
    connector.recoverPasswordEnd({ externalId: "dopusk_rec" }, { object: "app_rec_ro" }),
  ).resolves.toEqual({ result: "already" });
  expect(endWrites).toBe(0);

  await database.appDb.deleteFrom("access_grant").where("id", "=", blockingGrant.id).execute();

  // A concurrent grant on the same role while login is already true prunes deferred_entitlement_ids.
  await connector.grant({ externalId: "dopusk_rec" }, { object: "app_rec_ro" });
  await expect(
    connector.recoverPasswordEnd({ externalId: "dopusk_rec" }, { object: "app_rec_ro" }),
  ).resolves.toEqual({ result: "already" });
  expect(grants).toEqual(["app_rec_ro"]);
  expect(login).toBe(true);
  expect(endWrites).toBe(0);

  // Without blocking grants and with a deferred enforce target, recovery completes the end write.
  grants = [];
  await database.appDb
    .updateTable("yandex_mdb_password_state")
    .set({ deferred_entitlement_ids: [entitlement.id] })
    .where("external_account_id", "=", account.id)
    .execute();
  await expect(
    connector.recoverPasswordEnd({ externalId: "dopusk_rec" }, { object: "app_rec_ro" }),
  ).resolves.toEqual({ result: "changed" });
  expect(login).toBe(false);
  expect(endWrites).toBe(1);

  // Interrupted disableAccount leaves end_requested=true and end_role=NULL with deferred enforce targets:
  // recovery still completes the end write while preserving non-NULL end_role specificity.
  login = true;
  grants = [];
  await database.appDb
    .updateTable("yandex_mdb_password_state")
    .set({
      deferred_entitlement_ids: [entitlement.id],
      end_requested: true,
      end_role: null,
      write_key: crypto.randomUUID(),
      write_kind: "enable",
      write_login: true,
      write_outcome: "succeeded",
      sessions_ended: false,
    })
    .where("external_account_id", "=", account.id)
    .execute();
  await expect(
    connector.recoverPasswordEnd({ externalId: "dopusk_rec" }, { object: "app_rec_ro" }),
  ).resolves.toEqual({ result: "changed" });
  expect(login).toBe(false);
  expect(endWrites).toBe(2);

  login = true;
  await database.appDb
    .updateTable("yandex_mdb_password_state")
    .set({
      deferred_entitlement_ids: [entitlement.id],
      end_requested: true,
      end_role: "app_rec_other",
      write_key: crypto.randomUUID(),
      write_kind: "enable",
      write_login: true,
      write_outcome: "succeeded",
      sessions_ended: false,
    })
    .where("external_account_id", "=", account.id)
    .execute();
  await expect(
    connector.recoverPasswordEnd({ externalId: "dopusk_rec" }, { object: "app_rec_ro" }),
  ).resolves.toEqual({ result: "already" });
  expect(login).toBe(true);
  expect(endWrites).toBe(2);

  // shouldRecover receives a live query client backed by the advisory-lock connection.
  await database.appDb
    .updateTable("yandex_mdb_password_state")
    .set({
      deferred_entitlement_ids: [entitlement.id],
      end_requested: false,
      end_role: null,
      write_key: crypto.randomUUID(),
      write_kind: "enable",
      write_login: true,
      write_outcome: "succeeded",
      sessions_ended: false,
    })
    .where("external_account_id", "=", account.id)
    .execute();
  let holdsAdvisoryLock = false;
  await expect(
    connector.recoverPasswordEnd(
      { externalId: "dopusk_rec" },
      { object: "app_rec_ro" },
      async (lockClient) => {
        const { rows } = await lockClient.query(
          "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE pid = pg_backend_pid() AND locktype = 'advisory' AND granted) AS held",
        );
        holdsAdvisoryLock = rows[0]?.held === true;
        return false;
      },
    ),
  ).resolves.toEqual({ result: "already" });
  expect(holdsAdvisoryLock).toBe(true);
  expect(endWrites).toBe(2);
});

test("recoverPasswordEnd classifies lockClient Query read timeout as retryable, marks the lock lost, and keeps permanent errors permanent", async () => {
  await database.ownerPool.query(
    `CREATE ROLE app_qto_ro NOLOGIN; CREATE ROLE dopusk_qto NOLOGIN; GRANT pg_signal_backend TO ${DB_APP_ROLE}`,
  );
  const role = await database.ownerPool.query<{ oid: string }>(
    "SELECT oid::bigint AS oid FROM pg_roles WHERE rolname = $1",
    ["dopusk_qto"],
  );
  const oid = role.rows[0]?.oid;
  if (!oid) throw new Error("fixture role missing");

  const person = await database.appDb
    .insertInto("person")
    .values({ login: "qto", full_name: "Qto" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await database.appDb
    .insertInto("target_system")
    .values({ code: "password-qto-db", name: "Qto DB", connector_type: "postgres", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const account = await database.appDb
    .insertInto("external_account")
    .values({
      system_id: system.id,
      person_id: person.id,
      external_id: "dopusk_qto",
      login: "dopusk_qto",
      created_by_dopusk: true,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await database.appDb
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "app-qto",
      name: "App Qto",
      external_ref: { object: "app_qto_ro" },
      reconcile_mode: "enforce",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await database.appDb
    .insertInto("yandex_mdb_password_state")
    .values({
      external_account_id: account.id,
      cluster_id: "cluster-qto",
      name: "dopusk_qto",
      role_oid: oid,
      access_period: 1,
      deferred_entitlement_ids: [entitlement.id],
      end_requested: false,
      end_role: null,
      sessions_ended: false,
      write_key: crypto.randomUUID(),
      write_kind: "enable",
      write_login: true,
      write_outcome: "succeeded",
    })
    .execute();

  const clock = new ManualClock("2026-01-01T00:00:00Z");
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  let login = true;
  let endWrites = 0;
  const dbName = new URL(database.appUrl).pathname.slice(1);
  const fetch: YandexFetch = async (url, init) => {
    if (url.endsWith("/iam/v1/tokens")) {
      return Response.json({ iamToken: "fixture-token", expiresAt: "2027-01-01T00:00:00Z" });
    }
    if (init?.method === "GET" && url.endsWith("/users/dopusk_qto")) {
      return Response.json({
        name: "dopusk_qto",
        login,
        grants: [],
        permissions: [{ databaseName: dbName }],
        authMethod: "AUTH_METHOD_PASSWORD",
      });
    }
    if (init?.method === "PATCH" && url.endsWith("/users/dopusk_qto")) {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      if (typeof body.password === "string" && body.login === false) {
        endWrites += 1;
        login = false;
      }
      return Response.json({ id: `qto-op-${endWrites}`, done: true });
    }
    return Response.json({}, { status: 500 });
  };
  const connector = createPostgresConnector(
    {
      connection: {
        accounts: "jit",
        roles: ["app_qto_ro"],
        auth: { provider: "yandex_mdb", clusterId: "cluster-qto", method: "password" },
      },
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
      yandexMdbLockTimeoutMs: 200,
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

  const waitForLockRelease = async () => {
    for (let attempt = 0; attempt < 160; attempt += 1) {
      const { rows } = await database.ownerPool.query<{ held: boolean }>(
        `SELECT EXISTS (
           SELECT 1
             FROM pg_locks
            WHERE locktype = 'advisory'
              AND objsubid = 1
              AND granted
         ) AS held`,
      );
      if (!rows[0]?.held) return;
      await Bun.sleep(50);
    }
    throw new Error("Timed out waiting for advisory lock release");
  };

  // Uncaught Query read timeout on lockClient maps to retryable/system_unavailable with zero writes.
  await expect(
    connector.recoverPasswordEnd(
      { externalId: "dopusk_qto" },
      { object: "app_qto_ro" },
      async (lockClient) => {
        await lockClient.query("SELECT pg_sleep(6.5)");
        return true;
      },
    ),
  ).rejects.toMatchObject({ kind: "retryable", reason: "system_unavailable" });
  expect(endWrites).toBe(0);
  expect(login).toBe(true);
  await waitForLockRelease();

  // Even if shouldRecover catches Query read timeout, lockClient is marked lost and rejects further queries and writes.
  let secondQueryError: unknown;
  await expect(
    connector.recoverPasswordEnd(
      { externalId: "dopusk_qto" },
      { object: "app_qto_ro" },
      async (lockClient) => {
        try {
          await lockClient.query("SELECT pg_sleep(6.5)");
        } catch {
          try {
            await lockClient.query("SELECT 1");
          } catch (followUp) {
            secondQueryError = followUp;
          }
          return true;
        }
        return true;
      },
    ),
  ).rejects.toMatchObject({ kind: "retryable", reason: "system_unavailable" });
  expect(secondQueryError).toMatchObject({ kind: "retryable", reason: "system_unavailable" });
  expect(endWrites).toBe(0);
  expect(login).toBe(true);
  await waitForLockRelease();

  // Permanent SQL errors and invalid row schemas stay permanent and are not masked as retryable.
  await expect(
    connector.recoverPasswordEnd(
      { externalId: "dopusk_qto" },
      { object: "app_qto_ro" },
      async (lockClient) => {
        await lockClient.query(
          "DO $$ BEGIN RAISE EXCEPTION 'Query read timeout' USING ERRCODE = '42501'; END $$",
        );
        return true;
      },
    ),
  ).rejects.toMatchObject({ kind: "permanent", reason: "system_denied" });
  await expect(
    connector.recoverPasswordEnd(
      { externalId: "dopusk_qto" },
      { object: "app_qto_ro" },
      async (lockClient) => {
        await lockClient.query(
          "DO $$ BEGIN RAISE EXCEPTION 'missing role' USING ERRCODE = '42704'; END $$",
        );
        return true;
      },
    ),
  ).rejects.toMatchObject({ kind: "permanent", reason: "role_missing" });
  await expect(
    connector.recoverPasswordEnd(
      { externalId: "dopusk_qto" },
      { object: "app_qto_ro" },
      async () => {
        throw new TypeError("Expected string for status");
      },
    ),
  ).rejects.toMatchObject({ kind: "permanent", reason: "unknown" });
  expect(endWrites).toBe(0);
  expect(login).toBe(true);

  // Subsequent recovery without delay completes the end write.
  await expect(
    connector.recoverPasswordEnd(
      { externalId: "dopusk_qto" },
      { object: "app_qto_ro" },
      async (lockClient) => {
        const { rows } = await lockClient.query("SELECT 1 AS ok");
        return rows[0]?.ok === 1;
      },
    ),
  ).resolves.toEqual({ result: "changed" });
  expect(endWrites).toBe(1);
  expect(login).toBe(false);
}, 60_000);

test("a write whose answer was lost is settled under a new key, never by repeating the old one", async () => {
  await database.ownerPool.query(
    `CREATE ROLE settle_ro NOLOGIN; CREATE ROLE dopusk_lena NOLOGIN; GRANT pg_signal_backend TO ${DB_APP_ROLE}`,
  );
  const db = database.appDb;
  const person = await db
    .insertInto("person")
    .values({ login: "lena", full_name: "Lena" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await db
    .insertInto("target_system")
    .values({ code: "password-settle", name: "Database", connector_type: "postgres", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const account = await db
    .insertInto("external_account")
    .values({ system_id: system.id, person_id: person.id, external_id: "dopusk_lena" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const role = await database.ownerPool.query<{ oid: string }>(
    "SELECT oid::bigint AS oid FROM pg_roles WHERE rolname = $1",
    ["dopusk_lena"],
  );
  const lostKey = crypto.randomUUID();
  await db
    .insertInto("yandex_mdb_password_state")
    .values({
      external_account_id: account.id,
      cluster_id: "cluster-settle",
      name: "dopusk_lena",
      role_oid: role.rows[0]?.oid,
      write_key: lostKey,
      write_kind: "enable",
      write_login: true,
      write_outcome: "pending",
    })
    .execute();
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const dbName = new URL(database.appUrl).pathname.slice(1);
  const sent: (string | null)[] = [];
  const passwordFormats: boolean[] = [];
  let busy = true;
  const connector = createPostgresConnector(
    {
      connection: {
        accounts: "jit",
        roles: ["settle_ro"],
        auth: { provider: "yandex_mdb", clusterId: "cluster-settle", method: "password" },
      },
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
      clock: new ManualClock("2026-01-01T00:00:00Z"),
      fetch: async (url, init) => {
        if (url.endsWith("/iam/v1/tokens"))
          return Response.json({ iamToken: "fixture-token", expiresAt: "2027-01-01T00:00:00Z" });
        if (init?.method === "GET" && url.endsWith("/users/dopusk_lena"))
          return Response.json({
            name: "dopusk_lena",
            login: true,
            grants: ["settle_ro"],
            permissions: [{ databaseName: dbName }],
            authMethod: "AUTH_METHOD_PASSWORD",
          });
        if (init?.method === "PATCH") {
          const key = new Headers(init.headers).get("Idempotency-Key");
          sent.push(key);
          const { password } = JSON.parse(String(init.body)) as Record<string, unknown>;
          passwordFormats.push(typeof password === "string" && /^[A-Za-z0-9]{32}$/.test(password));
          // The live service refuses a used key that arrives with a new password.
          if (key === lostKey) return Response.json({}, { status: 400 });
          if (busy) return Response.json({}, { status: 409 });
          return Response.json({ id: "settle-operation", done: true });
        }
        return Response.json({}, { status: 500 });
      },
    },
  );
  const grant = () => connector.grant({ externalId: "dopusk_lena" }, { object: "settle_ro" });
  const state = () =>
    db
      .selectFrom("yandex_mdb_password_state")
      .select(["write_key", "operation_id", "write_outcome"])
      .where("external_account_id", "=", account.id)
      .executeTakeFirstOrThrow();

  await expect(grant()).rejects.toMatchObject({
    kind: "retryable",
    reason: "system_unavailable",
  });
  expect(await state()).toEqual({
    write_key: sent[0] ?? null,
    operation_id: null,
    write_outcome: "pending",
  });
  busy = false;
  await expect(grant()).resolves.toEqual({ result: "already" });
  expect(await state()).toEqual({
    write_key: sent[1] ?? null,
    operation_id: "settle-operation",
    write_outcome: "succeeded",
  });
  expect(sent).toHaveLength(2);
  expect(new Set([lostKey, ...sent]).size).toBe(3);
  expect(passwordFormats).toEqual([true, true]);
});
