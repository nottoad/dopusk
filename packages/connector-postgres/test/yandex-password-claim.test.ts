import { afterAll, beforeAll, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { createPostgresConnector, isPasswordAccountConnector } from "../src/index";

let database: TestDatabase;
const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

beforeAll(async () => {
  database = await createTestDatabase();
});

afterAll(async () => {
  await database?.stop();
});

test("an interrupted creation is confirmed by its recorded operation before the instance is linked", async () => {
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
  const dbName = new URL(database.url).pathname.slice(1);
  let created = false;
  let pollLost = true;
  let operationError: { code: number } | undefined;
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
      yandexMdb: { pollIntervalMs: 1, sleep: async () => {} },
      fetch: async (url, init) => {
        if (url.endsWith("/iam/v1/tokens"))
          return Response.json({ iamToken: "fixture-token", expiresAt: "2027-01-01T00:00:00Z" });
        if (url.endsWith("/operations/create-operation")) {
          if (pollLost) {
            pollLost = false;
            throw new Error("lost response");
          }
          return Response.json({ id: "create-operation", done: true, error: operationError });
        }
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
          // The live service refuses a used key that arrives with a new password.
          if (created) return Response.json({}, { status: 400 });
          firstKey = new Headers(init.headers).get("Idempotency-Key");
          created = true;
          await database.ownerPool.query("CREATE ROLE dopusk_jane NOLOGIN");
          return Response.json({ id: "create-operation", done: false });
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
  expect(creates).toBe(1);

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
  operationError = { code: 6 };
  await expect(repeat()).rejects.toMatchObject(conflict);
  expect(creates).toBe(1);
  expect(
    (
      await database.ownerDb
        .selectFrom("yandex_mdb_creation_claim")
        .select("operation_id")
        .where("system_id", "=", system.id)
        .executeTakeFirstOrThrow()
    ).operation_id,
  ).toBe("create-operation");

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

// null stands for an operation the service no longer knows.
type StubOperation = { done: boolean; error?: { code: number } } | null;

// Like the live service, the stub refuses a used Idempotency-Key with HTTP 400: every
// creation request carries a new password, so its body never matches the first one.
async function claimFixture(login: string) {
  const name = `dopusk_${login}`;
  const person = await database.ownerDb
    .insertInto("person")
    .values({ login, full_name: login })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await database.ownerDb
    .insertInto("target_system")
    .values({ code: `postgres-${login}`, name: login, connector_type: "postgres", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  await database.ownerDb
    .insertInto("yandex_mdb_creation_claim")
    .values({
      system_id: system.id,
      person_id: person.id,
      name,
      attempt_key: crypto.randomUUID(),
    })
    .execute();
  const cluster: {
    user: boolean;
    userReads: number;
    operation: StubOperation;
    // Given in order to the next operation reads, before `operation` applies.
    answers: StubOperation[];
    createsUser: boolean;
    loseAnswer: boolean;
    createKeys: (string | null)[];
  } = {
    user: false,
    userReads: 0,
    operation: { done: false },
    answers: [],
    createsUser: true,
    loseAnswer: false,
    createKeys: [],
  };
  const setUser = async (exists: boolean) => {
    if (cluster.user === exists) return;
    cluster.user = exists;
    await database.ownerPool.query(exists ? `CREATE ROLE ${name} NOLOGIN` : `DROP ROLE ${name}`);
  };
  const dbName = new URL(database.url).pathname.slice(1);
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
      yandexMdb: { pollIntervalMs: 1, maxPollAttempts: 2, sleep: async () => {} },
      fetch: async (url, init) => {
        if (url.endsWith("/iam/v1/tokens"))
          return Response.json({ iamToken: "fixture-token", expiresAt: "2027-01-01T00:00:00Z" });
        const operationId = url.split("/operations/")[1];
        if (operationId) {
          const answer = cluster.answers.length > 0 ? cluster.answers.shift() : cluster.operation;
          return answer
            ? Response.json({ id: operationId, ...answer })
            : Response.json({}, { status: 404 });
        }
        if (init?.method === "GET" && url.endsWith(`/users/${name}`)) {
          cluster.userReads += 1;
          return cluster.user
            ? Response.json({
                name,
                login: false,
                grants: [],
                permissions: [{ databaseName: dbName }],
                authMethod: "AUTH_METHOD_PASSWORD",
              })
            : Response.json({}, { status: 404 });
        }
        if (init?.method === "POST" && url.endsWith("/users")) {
          const key = new Headers(init.headers).get("Idempotency-Key");
          const used = cluster.createKeys.includes(key);
          cluster.createKeys.push(key);
          if (used) return Response.json({}, { status: 400 });
          if (cluster.createsUser && !cluster.operation?.error) await setUser(true);
          if (cluster.loseAnswer) throw new Error("lost response");
          return Response.json({ id: `op-${cluster.createKeys.length}`, done: false });
        }
        return Response.json({}, { status: 500 });
      },
    },
  );
  if (!isPasswordAccountConnector(connector))
    throw new Error("password account creation unavailable");
  const claim = () =>
    database.ownerDb.selectFrom("yandex_mdb_creation_claim").where("system_id", "=", system.id);
  return {
    cluster,
    setUser,
    async ensure(claimKey?: string) {
      const current = await claim().select("attempt_key").executeTakeFirstOrThrow();
      return connector.ensurePasswordAccount({
        systemId: system.id,
        personId: person.id,
        name,
        claimKey: claimKey ?? current.attempt_key,
      });
    },
    operationId: async () =>
      (await claim().select("operation_id").executeTakeFirstOrThrow()).operation_id,
  };
}

const conflict = { kind: "permanent", reason: "yandex_mdb_user_conflict" };
const unavailable = { kind: "retryable", reason: "system_unavailable" };

test("a creation that outlives polling is confirmed by its operation without a second request", async () => {
  const fixture = await claimFixture("omar");
  await expect(fixture.ensure()).rejects.toMatchObject({ kind: "retryable" });
  fixture.cluster.operation = { done: true };
  await expect(fixture.ensure(crypto.randomUUID())).rejects.toMatchObject({ kind: "retryable" });
  fixture.cluster.userReads = 0;
  await expect(fixture.ensure()).resolves.toMatchObject({ roleOid: expect.any(Number) });
  // A second read could find the user gone and end the task instead of retrying it.
  expect(fixture.cluster.userReads).toBe(1);
  expect(fixture.cluster.createKeys).toHaveLength(1);
  expect(await fixture.operationId()).toBe("op-1");
});

test("a cluster user without a recorded operation is a conflict and gets no second request", async () => {
  const fixture = await claimFixture("nina");
  fixture.cluster.loseAnswer = true;
  await expect(fixture.ensure()).rejects.toMatchObject({ kind: "retryable" });
  fixture.cluster.loseAnswer = false;
  await expect(fixture.ensure()).rejects.toMatchObject(conflict);
  expect(fixture.cluster.createKeys).toHaveLength(1);
});

const forgettingPoints = [
  { point: "on the first read of a recorded operation", recorded: true, answers: [] },
  { point: "while a recorded operation is polled", recorded: true, answers: [{ done: false }] },
  { point: "while the creating request polls", recorded: false, answers: [] },
];

for (const [index, { point, recorded, answers }] of forgettingPoints.entries()) {
  test(`an operation forgotten ${point} is retried when it left no user`, async () => {
    const fixture = await claimFixture(`gone${index}`);
    const { cluster } = fixture;
    if (recorded) await expect(fixture.ensure()).rejects.toMatchObject({ kind: "retryable" });
    await fixture.setUser(false);
    cluster.createsUser = false;
    cluster.answers = [...answers];
    cluster.operation = null;
    await expect(fixture.ensure()).rejects.toMatchObject(unavailable);
    expect(await fixture.operationId()).toBeNull();
    expect(cluster.createKeys).toHaveLength(1);

    cluster.createsUser = true;
    cluster.operation = { done: true };
    await expect(fixture.ensure()).resolves.toMatchObject({ roleOid: expect.any(Number) });
    expect(new Set(cluster.createKeys).size).toBe(2);
  });

  test(`an operation forgotten ${point} is a conflict when a user exists`, async () => {
    const fixture = await claimFixture(`kept${index}`);
    const { cluster } = fixture;
    if (recorded) await expect(fixture.ensure()).rejects.toMatchObject({ kind: "retryable" });
    cluster.answers = [...answers];
    cluster.operation = null;
    await expect(fixture.ensure()).rejects.toMatchObject(conflict);
    expect(await fixture.operationId()).toBe("op-1");
    expect(cluster.createKeys).toHaveLength(1);
  });
}

test("a failed or vanished creation sends its replacement only in a later attempt", async () => {
  const fixture = await claimFixture("petr");
  const { cluster } = fixture;
  await expect(fixture.ensure()).rejects.toMatchObject({ kind: "retryable" });

  // A failed operation confirms nothing about a user that exists.
  cluster.operation = { done: true, error: { code: 14 } };
  await expect(fixture.ensure()).rejects.toMatchObject(conflict);
  expect(await fixture.operationId()).toBe("op-1");

  // Fails after the polling limit and leaves no user.
  await fixture.setUser(false);
  await expect(fixture.ensure()).rejects.toMatchObject(unavailable);
  expect(await fixture.operationId()).toBeNull();

  // Fails while the request that started it is still polling.
  await expect(fixture.ensure()).rejects.toMatchObject(unavailable);
  expect(cluster.createKeys).toHaveLength(2);
  expect(await fixture.operationId()).toBeNull();

  // A refusal of the service keeps its own reason.
  cluster.operation = { done: true, error: { code: 7 } };
  await expect(fixture.ensure()).rejects.toMatchObject({
    kind: "permanent",
    reason: "system_denied",
  });
  expect(await fixture.operationId()).toBeNull();

  // The operation succeeded, then the user was removed from the cluster.
  cluster.operation = { done: false };
  await expect(fixture.ensure()).rejects.toMatchObject({ kind: "retryable" });
  await fixture.setUser(false);
  cluster.operation = { done: true };
  await expect(fixture.ensure()).rejects.toMatchObject(unavailable);
  expect(await fixture.operationId()).toBeNull();
  expect(cluster.createKeys).toHaveLength(4);
  await expect(fixture.ensure()).resolves.toMatchObject({ roleOid: expect.any(Number) });
  expect(cluster.createKeys).toHaveLength(5);
  expect(new Set(cluster.createKeys).size).toBe(5);
});
