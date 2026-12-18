import { afterAll, beforeAll, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { DB_APP_ROLE } from "@dopusk/config";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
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
  let replayKey: string | null = null;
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
      if (replayKey && new Headers(init.headers).get("Idempotency-Key") === replayKey) {
        events.push("replayed-key");
        expect(typeof body.password === "string" && /^[A-Za-z0-9]{32}$/.test(body.password)).toBe(
          true,
        );
        return Response.json({ id: "lost-operation", done: true });
      }
      if (typeof body.password === "string") {
        passwordWrites += 1;
        events.push("password-write");
        expect(/^[A-Za-z0-9]{32}$/.test(body.password)).toBe(true);
        login = body.login === true;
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
  replayKey = crypto.randomUUID();
  await database.appDb
    .updateTable("yandex_mdb_password_state")
    .set({
      write_key: replayKey,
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
  expect(events).toEqual(["replayed-key", "read-user", "password-write"]);
  expect(login).toBe(true);
  expect(passwordWrites).toBe(2);
  replayKey = null;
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
});
