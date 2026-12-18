import { afterAll, beforeAll, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { createPostgresConnector, isPasswordAccountConnector } from "../src/index";

let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(async () => {
  await database?.stop();
});

test("an interrupted creation is confirmed with its claim key before the instance is linked", async () => {
  const person = await database.ownerDb
    .insertInto("person")
    .values({ login: "jane", full_name: "Jane" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await database.ownerDb
    .insertInto("target_system")
    .values({ code: "postgres-test", name: "Postgres", connector_type: "postgres", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const initialKey = crypto.randomUUID();
  await database.ownerDb
    .insertInto("yandex_mdb_creation_claim")
    .values({
      system_id: system.id,
      person_id: person.id,
      name: "dopusk_jane",
      attempt_key: initialKey,
    })
    .execute();
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const dbName = new URL(database.url).pathname.slice(1);
  let created = false;
  let firstKey: string | null = null;
  let creates = 0;
  let userReads = 0;
  let polls = 0;
  let userLogin = false;
  let userGrants: string[] = [];
  let userPermissions = [{ databaseName: dbName }];
  const connector = createPostgresConnector(
    {
      connection: {
        accounts: "jit",
        roles: ["app_ro"],
        auth: { provider: "yandex_mdb", clusterId: "cluster1", method: "password" },
      },
      secrets: {
        urlEnv: database.url,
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
        if (url.endsWith("/operations/pending")) {
          polls += 1;
          return Response.json({ id: "pending", done: true });
        }
        if (init?.method === "GET" && url.endsWith("/users/dopusk_jane")) {
          userReads += 1;
          return created
            ? Response.json({
                name: "dopusk_jane",
                login: userLogin,
                grants: userGrants,
                permissions: userPermissions,
                authMethod: "AUTH_METHOD_PASSWORD",
              })
            : Response.json({}, { status: 404 });
        }
        if (init?.method === "POST" && url.endsWith("/users")) {
          creates += 1;
          const key = new Headers(init.headers).get("Idempotency-Key");
          if (!created) {
            firstKey = key;
            created = true;
            await database.ownerPool.query("CREATE ROLE dopusk_jane NOLOGIN");
            throw new Error("lost response");
          }
          if (key !== firstKey) return Response.json({}, { status: 409 });
          return Response.json({ id: "create-operation", done: true });
        }
        return Response.json({}, { status: 500 });
      },
    },
  );
  expect(isPasswordAccountConnector(connector)).toBe(true);
  if (!isPasswordAccountConnector(connector))
    throw new Error("password account creation unavailable");
  const input = {
    systemId: system.id,
    personId: person.id,
    name: "dopusk_jane",
    claimKey: initialKey,
  };
  await expect(connector.ensurePasswordAccount(input)).rejects.toMatchObject({ kind: "retryable" });
  const claim = await database.ownerDb
    .selectFrom("yandex_mdb_creation_claim")
    .select("attempt_key")
    .where("system_id", "=", system.id)
    .executeTakeFirstOrThrow();
  const result = await connector.ensurePasswordAccount({ ...input, claimKey: claim.attempt_key });
  expect(result.claimKey === String(firstKey)).toBe(true);
  expect(result.roleOid).toBeGreaterThan(0);
  expect(creates).toBe(2);

  const repeat = () => connector.ensurePasswordAccount({ ...input, claimKey: claim.attempt_key });
  const conflict = { kind: "permanent", reason: "yandex_mdb_user_conflict" };
  userLogin = true;
  await expect(repeat()).rejects.toMatchObject(conflict);
  userLogin = false;
  userGrants = ["foreign_role"];
  await expect(repeat()).rejects.toMatchObject(conflict);
  userGrants = [];
  userPermissions = [{ databaseName: dbName }, { databaseName: "foreign_db" }];
  await expect(repeat()).rejects.toMatchObject(conflict);
  userPermissions = [{ databaseName: dbName }];
  await database.ownerPool.query(
    "CREATE ROLE foreign_role NOLOGIN; GRANT foreign_role TO dopusk_jane",
  );
  await expect(repeat()).rejects.toMatchObject(conflict);
  await database.ownerPool.query(
    "REVOKE foreign_role FROM dopusk_jane; CREATE TABLE user_object (id integer); ALTER TABLE user_object OWNER TO dopusk_jane",
  );
  await expect(repeat()).rejects.toMatchObject(conflict);
  await database.ownerPool.query("DROP TABLE user_object");
  firstKey = "another-attempt";
  await expect(repeat()).rejects.toMatchObject(conflict);

  const account = await database.ownerDb
    .insertInto("external_account")
    .values({
      system_id: system.id,
      person_id: person.id,
      external_id: "dopusk_jane",
      login: "dopusk_jane",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await database.ownerDb
    .insertInto("yandex_mdb_password_state")
    .values({
      external_account_id: account.id,
      cluster_id: "cluster1",
      name: "dopusk_jane",
      role_oid: null,
      write_key: crypto.randomUUID(),
      write_kind: "enable",
      write_login: true,
      write_outcome: "pending",
    })
    .execute();
  const readsBeforeUnconfirmed = userReads;
  const createsBeforeUnconfirmed = creates;
  await expect(repeat()).rejects.toMatchObject(conflict);
  expect(userReads).toBe(readsBeforeUnconfirmed);
  expect(creates).toBe(createsBeforeUnconfirmed);
  await database.ownerDb
    .updateTable("yandex_mdb_password_state")
    .set({ operation_id: "pending" })
    .where("external_account_id", "=", account.id)
    .execute();
  await expect(repeat()).rejects.toMatchObject(conflict);
  expect(polls).toBe(1);
  expect(
    (
      await database.ownerDb
        .selectFrom("yandex_mdb_password_state")
        .select("write_outcome")
        .where("external_account_id", "=", account.id)
        .executeTakeFirstOrThrow()
    ).write_outcome,
  ).toBe("succeeded");
});
