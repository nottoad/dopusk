import { afterAll, beforeAll, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { loadConfig } from "@dopusk/config";
import { type Connector, ConnectorError } from "@dopusk/connector-kit";
import { createPostgresConnector } from "@dopusk/connector-postgres";
import { createPostgresConnectorSchema } from "@dopusk/connector-postgres/schema";
import { createOutbox, createOutboxRegistry, requestDatabasePassword } from "@dopusk/core";
import { createApiBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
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
  const clock = new ManualClock("2026-01-01T00:00:00Z");
  const person = await database.appDb
    .insertInto("person")
    .values({ login: "jane", full_name: "Jane", email: "jane@example.com" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await database.appDb
    .insertInto("target_system")
    .values({ code: "password-db", name: "Database", connector_type: "postgres", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const previousAccount = await database.appDb
    .insertInto("external_account")
    .values({ system_id: system.id, external_id: "dopusk_jane", login: "dopusk_jane" })
    .returning("id")
    .executeTakeFirstOrThrow();
  await database.appDb
    .insertInto("yandex_mdb_password_state")
    .values({
      external_account_id: previousAccount.id,
      cluster_id: "cluster1",
      name: "dopusk_jane",
      access_period: 1,
    })
    .execute();
  const connection = {
    accounts: "jit",
    roles: ["app_ro"],
    auth: { provider: "yandex_mdb", clusterId: "cluster1", method: "password", reissue: "once" },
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
        "        reissue: once",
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
  const entitlement = await database.appDb
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "read",
      name: "Read",
      external_ref: JSON.stringify({ object: "app_ro" }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const previousGrant = await database.appDb
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: entitlement.id,
      origin: "import",
      status: "revoked",
      valid_from: clock.now(),
      revoked_at: clock.now(),
      revoke_reason: "manual",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const previousTask = await database.appDb
    .insertInto("outbox_task")
    .values({
      operation: "issue_database_password",
      grant_id: previousGrant.id,
      idempotency_key: "previous-password",
      status: "done",
      finished_at: clock.now(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await database.appDb
    .insertInto("database_password_order")
    .values({
      external_account_id: previousAccount.id,
      person_id: person.id,
      grant_id: previousGrant.id,
      task_id: previousTask.id,
      access_period: 1,
      ordered_at: clock.now(),
      issued_at: clock.now(),
      delivered_at: clock.now(),
      reason: "password_first",
    })
    .execute();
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
  const account = await database.appDb
    .selectFrom("external_account")
    .select("id")
    .where("system_id", "=", system.id)
    .where("person_id", "=", person.id)
    .executeTakeFirstOrThrow();
  const event = await database.appDb
    .selectFrom("audit_event")
    .select("details")
    .where("object_type", "=", "external_account")
    .where("object_id", "=", account.id)
    .where("action", "=", "connector.service_account")
    .executeTakeFirstOrThrow();
  expect(event.details).toMatchObject({ operation: "ensure_account", authMethod: "password" });
  expect(
    await database.appDb.selectFrom("yandex_mdb_creation_claim").select("name").execute(),
  ).toHaveLength(0);

  const newGrant = await database.appDb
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
  await database.ownerPool.query(
    "UPDATE yandex_mdb_password_state SET access_period = access_period + 1 WHERE external_account_id = $1",
    [account.id],
  );
  await migratePgBoss(database.url);
  await grantAppRolePrivileges(database.ownerDb);
  const boss = createApiBoss(database.appUrl);
  await boss.start();
  try {
    const ordered = await requestDatabasePassword(
      database.appDb,
      { kind: "user", userId: "jane", personId: Number(person.id), login: "jane", role: "user" },
      Number(newGrant.id),
      { recipientKey: Buffer.alloc(1216).toString("base64url") },
      { clock, systems: config.systems, emailEnabled: true, outbox: createOutbox({ boss }) },
    );
    expect(ordered.taskId).toBeGreaterThan(0);
    expect(
      await database.appDb
        .selectFrom("yandex_mdb_password_state")
        .select(["role_oid", "access_period"])
        .where("external_account_id", "=", account.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ role_oid: "12345", access_period: "2" });
  } finally {
    await boss.stop();
  }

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

test("worker confirms its recorded creation operation after creation succeeds before linking", async () => {
  const db = database.appDb;
  const clock = new ManualClock("2026-01-01T00:00:00Z");
  await database.ownerPool.query("CREATE ROLE app_ro NOLOGIN");
  const person = await db
    .insertInto("person")
    .values({ login: "mira", full_name: "Mira" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await db
    .insertInto("target_system")
    .values({ code: "password-real", name: "Database", connector_type: "postgres", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const connection = {
    accounts: "jit",
    roles: ["app_ro"],
    auth: { provider: "yandex_mdb", clusterId: "cluster-real", method: "password" },
  };
  const config = loadConfig(
    { DOPUSK_ENV: "test" },
    {
      yaml: JSON.stringify({
        app: { baseUrl: "https://dopusk.example.com" },
        auth: {
          identitySystem: "password-real",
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
        systems: [{ code: "password-real", name: "Database", type: "postgres", connection }],
      }),
    },
  );
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const dbName = new URL(database.appUrl).pathname.slice(1);
  let created = false;
  let interrupt = true;
  const recordedKey: { value: string | null } = { value: null };
  let creates = 0;
  let createRequests = 0;
  const connector = createPostgresConnector(
    {
      connection,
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
      clock,
      fetch: async (url, init) => {
        if (url.endsWith("/iam/v1/tokens"))
          return Response.json({ iamToken: "fixture-token", expiresAt: "2027-01-01T00:00:00Z" });
        if (url.endsWith("/operations/creation-operation"))
          return Response.json({ id: "creation-operation", done: true });
        if (url.endsWith("/users/dopusk_mira") && init?.method === "GET") {
          if (!created) return Response.json({}, { status: 404 });
          if (interrupt) {
            interrupt = false;
            throw new Error("connection lost after creation");
          }
          return Response.json({
            name: "dopusk_mira",
            login: false,
            grants: [],
            permissions: [{ databaseName: dbName }],
            authMethod: "AUTH_METHOD_PASSWORD",
          });
        }
        if (url.endsWith("/users") && init?.method === "POST") {
          const attemptKey = new Headers(init.headers).get("Idempotency-Key");
          createRequests += 1;
          if (!created) {
            recordedKey.value = attemptKey;
            created = true;
            creates += 1;
            await database.ownerPool.query("CREATE ROLE dopusk_mira NOLOGIN");
          } else if (attemptKey !== recordedKey.value) return Response.json({}, { status: 409 });
          return Response.json({ id: "creation-operation", done: true });
        }
        return Response.json({}, { status: 500 });
      },
    },
  );
  const handler = registerAccountHandlers(createOutboxRegistry(), {
    config,
    resolveConnector: () => connector,
    onSecretRejected: async () => {},
  }).getInternal("ensure_account");
  if (!handler) throw new Error("missing handler");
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
    db,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 2,
  };
  await expect(handler.execute(task, ctx)).rejects.toMatchObject({ kind: "retryable" });
  expect(
    await db
      .selectFrom("external_account")
      .select("id")
      .where("person_id", "=", person.id)
      .execute(),
  ).toHaveLength(0);
  const claim = await db
    .selectFrom("yandex_mdb_creation_claim")
    .select("attempt_key")
    .where("person_id", "=", person.id)
    .executeTakeFirstOrThrow();
  expect(typeof recordedKey.value === "string" && claim.attempt_key === recordedKey.value).toBe(
    true,
  );
  expect(await handler.execute(task, ctx)).toEqual({
    result: "changed",
    externalId: "dopusk_mira",
  });
  expect(creates).toBe(1);
  expect(createRequests).toBe(1);
  const state = await db
    .selectFrom("yandex_mdb_password_state")
    .innerJoin(
      "external_account",
      "external_account.id",
      "yandex_mdb_password_state.external_account_id",
    )
    .select(["yandex_mdb_password_state.role_oid", "external_account.person_id"])
    .where("external_account.person_id", "=", person.id)
    .executeTakeFirstOrThrow();
  expect(state.role_oid).not.toBeNull();
  expect(state.person_id).toBe(person.id);
}, 60_000);

test("worker links a creation that outlived polling by its operation and removes the claim", async () => {
  const db = database.appDb;
  const clock = new ManualClock("2026-01-01T00:00:00Z");
  await database.ownerPool.query("CREATE ROLE timeout_ro NOLOGIN");
  const person = await db
    .insertInto("person")
    .values({ login: "omar", full_name: "Omar" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await db
    .insertInto("target_system")
    .values({ code: "password-timeout", name: "Database", connector_type: "postgres", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const connection = {
    accounts: "jit",
    roles: ["timeout_ro"],
    auth: { provider: "yandex_mdb", clusterId: "cluster-timeout", method: "password" },
  };
  const config = loadConfig(
    { DOPUSK_ENV: "test" },
    {
      yaml: JSON.stringify({
        app: { baseUrl: "https://dopusk.example.com" },
        auth: {
          identitySystem: "password-timeout",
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
        systems: [{ code: "password-timeout", name: "Database", type: "postgres", connection }],
      }),
    },
  );
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const dbName = new URL(database.appUrl).pathname.slice(1);
  let created = false;
  let operationDone = false;
  let operationReads = 0;
  const createKeys: (string | null)[] = [];
  const connector = createPostgresConnector(
    {
      connection,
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
      clock,
      yandexMdb: { pollIntervalMs: 1, maxPollAttempts: 2, sleep: async () => {} },
      fetch: async (url, init) => {
        if (url.endsWith("/iam/v1/tokens"))
          return Response.json({ iamToken: "fixture-token", expiresAt: "2027-01-01T00:00:00Z" });
        if (url.endsWith("/operations/timeout-operation")) {
          operationReads += 1;
          return Response.json({ id: "timeout-operation", done: operationDone });
        }
        if (url.endsWith("/users/dopusk_omar") && init?.method === "GET")
          return created
            ? Response.json({
                name: "dopusk_omar",
                login: false,
                grants: [],
                permissions: [{ databaseName: dbName }],
                authMethod: "AUTH_METHOD_PASSWORD",
              })
            : Response.json({}, { status: 404 });
        if (url.endsWith("/users") && init?.method === "POST") {
          const key = new Headers(init.headers).get("Idempotency-Key");
          const used = createKeys.includes(key);
          createKeys.push(key);
          // The live service refuses a used key that arrives with a new password.
          if (used) return Response.json({}, { status: 400 });
          created = true;
          await database.ownerPool.query("CREATE ROLE dopusk_omar NOLOGIN");
          return Response.json({ id: "timeout-operation", done: false });
        }
        return Response.json({}, { status: 500 });
      },
    },
  );
  const handler = registerAccountHandlers(createOutboxRegistry(), {
    config,
    resolveConnector: () => connector,
    onSecretRejected: async () => {},
  }).getInternal("ensure_account");
  if (!handler) throw new Error("missing handler");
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
    db,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 2,
  };
  const claims = () =>
    db.selectFrom("yandex_mdb_creation_claim").where("person_id", "=", person.id);
  const linked = () =>
    db
      .selectFrom("external_account")
      .innerJoin(
        "yandex_mdb_password_state",
        "yandex_mdb_password_state.external_account_id",
        "external_account.id",
      )
      .select(["external_account.external_id", "yandex_mdb_password_state.role_oid"])
      .where("external_account.person_id", "=", person.id)
      .execute();

  await expect(handler.execute(task, ctx)).rejects.toMatchObject({
    kind: "retryable",
    code: "system_unavailable",
  });
  // Both polls of the limit ran.
  expect(operationReads).toBe(2);
  expect(await claims().select("operation_id").execute()).toEqual([
    { operation_id: "timeout-operation" },
  ]);
  expect(await linked()).toEqual([]);

  operationDone = true;
  expect(await handler.execute(task, ctx)).toEqual({
    result: "changed",
    externalId: "dopusk_omar",
  });
  // The second attempt read the recorded operation before it linked the user.
  expect(operationReads).toBe(3);
  expect(createKeys).toHaveLength(1);
  const role = await database.ownerPool.query<{ oid: string }>(
    "SELECT oid::bigint AS oid FROM pg_roles WHERE rolname = 'dopusk_omar'",
  );
  expect(await linked()).toEqual([
    { external_id: "dopusk_omar", role_oid: role.rows[0]?.oid ?? null },
  ]);
  expect(await claims().select("name").execute()).toHaveLength(0);
}, 60_000);
