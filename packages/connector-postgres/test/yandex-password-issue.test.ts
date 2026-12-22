import { afterAll, beforeAll, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { ConnectorError } from "@dopusk/connector-kit";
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

test("issuance commits the write and pickup removal together and rolls both back on callback failure", async () => {
  const db = database.appDb;
  const clock = new ManualClock("2026-01-01T00:00:00Z");
  await database.ownerPool.query("CREATE ROLE app_read NOLOGIN; CREATE ROLE dopusk_sam NOLOGIN");
  const role = await database.ownerPool.query<{ oid: string }>(
    "SELECT oid::bigint AS oid FROM pg_roles WHERE rolname = $1",
    ["dopusk_sam"],
  );
  const oid = role.rows[0]?.oid;
  if (!oid) throw new Error("Missing fixture role");
  const person = await db
    .insertInto("person")
    .values({ login: "sam", full_name: "Sam" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await db
    .insertInto("target_system")
    .values({ code: "database", name: "Database", connector_type: "postgres", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const account = await db
    .insertInto("external_account")
    .values({ system_id: system.id, person_id: person.id, external_id: "dopusk_sam" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await db
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "read",
      name: "Read",
      external_ref: JSON.stringify({ object: "app_read" }),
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
  const task = await db
    .insertInto("outbox_task")
    .values({
      operation: "issue_database_password",
      grant_id: grant.id,
      idempotency_key: "fixture-task",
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
      reason: "password_first",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("database_password_pickup")
    .values({
      order_id: order.id,
      owner_person_id: person.id,
      sealed: Buffer.alloc(1150, 3),
      expires_at: new Date(clock.now().getTime() + 60_000),
    })
    .execute();
  const previousKey = crypto.randomUUID();
  await db
    .insertInto("yandex_mdb_password_state")
    .values({
      external_account_id: account.id,
      cluster_id: "cluster1",
      name: "dopusk_sam",
      role_oid: oid,
      access_period: 1,
      write_key: previousKey,
      write_kind: "enable",
      write_login: true,
      write_outcome: "succeeded",
      operation_id: "previous",
    })
    .execute();
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  let abort = true;
  let writes = 0;
  let generated = false;
  const keys: string[] = [];
  const generatedPasswords: string[] = [];
  const fetch: YandexFetch = async (url, init) => {
    if (url.endsWith("/iam/v1/tokens"))
      return Response.json({ iamToken: "fixture-token", expiresAt: "2027-01-01T00:00:00Z" });
    if (init?.method === "GET" && url.endsWith("/users/dopusk_sam"))
      return Response.json({
        name: "dopusk_sam",
        login: true,
        grants: ["app_read"],
        permissions: [],
        authMethod: "AUTH_METHOD_PASSWORD",
      });
    if (init?.method === "PATCH") {
      writes += 1;
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual([
        "password",
        "updateMask",
        "userPasswordEncryption",
      ]);
      expect(body.updateMask).toBe("password,userPasswordEncryption");
      expect(body.userPasswordEncryption).toBe("USER_PASSWORD_ENCRYPTION_SCRAM_SHA_256");
      expect(typeof body.password === "string" && /^[A-Za-z0-9]{32}$/.test(body.password)).toBe(
        true,
      );
      if (typeof body.password === "string") generatedPasswords.push(body.password);
      const state = await db
        .selectFrom("yandex_mdb_password_state")
        .select(["write_key", "write_kind", "write_outcome"])
        .where("external_account_id", "=", account.id)
        .executeTakeFirstOrThrow();
      expect(state).toMatchObject({ write_kind: "issue", write_outcome: "pending" });
      expect(new Headers(init.headers).get("Idempotency-Key")).toBe(state.write_key);
      keys.push(state.write_key ?? "");
      expect(
        await db.selectFrom("database_password_pickup").select("order_id").execute(),
      ).toHaveLength(0);
      return Response.json({ id: "issue-operation", done: true });
    }
    return Response.json({}, { status: 500 });
  };
  const connector = createPostgresConnector(
    {
      connection: {
        accounts: "jit",
        roles: ["app_read"],
        auth: { provider: "yandex_mdb", clusterId: "cluster1", method: "password" },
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
      clearPasswordPickup: async (client, accountId) => {
        await client.query(
          "DELETE FROM database_password_pickup WHERE order_id IN (SELECT id FROM database_password_order WHERE external_account_id = $1)",
          [accountId],
        );
        if (abort)
          throw new ConnectorError("retryable", "system_unavailable", "Fixture callback failed");
      },
    },
  );
  const input = {
    account: { externalId: "dopusk_sam" },
    beforeWrite: async () => undefined,
    onPasswordGenerated: () => {
      generated = true;
    },
  };
  await expect(connector.issuePassword(input)).rejects.toMatchObject({ kind: "retryable" });
  expect(writes).toBe(0);
  expect(generated).toBe(false);
  const prior = await db
    .selectFrom("yandex_mdb_password_state")
    .select(["write_key", "write_kind", "write_outcome"])
    .where("external_account_id", "=", account.id)
    .executeTakeFirstOrThrow();
  expect(prior).toEqual({
    write_key: previousKey,
    write_kind: "enable",
    write_outcome: "succeeded",
  });
  expect(await db.selectFrom("database_password_pickup").select("order_id").execute()).toHaveLength(
    1,
  );
  abort = false;
  const result = await connector.issuePassword(input);
  if ("refused" in result) throw new Error("Unexpected refusal");
  expect(generated).toBe(true);
  expect(writes).toBe(1);
  expect(typeof result.password === "string" && result.password.length === 32).toBe(true);
  const state = await db
    .selectFrom("yandex_mdb_password_state")
    .select(["write_key", "write_kind", "write_outcome"])
    .where("external_account_id", "=", account.id)
    .executeTakeFirstOrThrow();
  expect(state).toEqual({
    write_key: result.writeKey,
    write_kind: "issue",
    write_outcome: "succeeded",
  });
  const lostKey = crypto.randomUUID();
  await db
    .updateTable("yandex_mdb_password_state")
    .set({
      write_key: lostKey,
      operation_id: null,
      write_kind: "issue",
      write_login: null,
      write_outcome: "pending",
    })
    .where("external_account_id", "=", account.id)
    .execute();
  const retried = await connector.issuePassword({
    ...input,
    beforeWrite: async () => {
      const settled = await db
        .selectFrom("yandex_mdb_password_state")
        .select(["write_key", "write_outcome"])
        .where("external_account_id", "=", account.id)
        .executeTakeFirstOrThrow();
      expect(settled).toEqual({ write_key: keys.at(-1) ?? null, write_outcome: "succeeded" });
      return undefined;
    },
  });
  if ("refused" in retried) throw new Error("Unexpected refusal");
  expect(writes).toBe(3);
  expect(keys.at(-1)).toBe(retried.writeKey);
  expect(new Set([lostKey, ...keys.slice(-2)]).size).toBe(3);
  expect(generatedPasswords.at(-2) !== generatedPasswords.at(-1)).toBe(true);
});
