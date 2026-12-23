import { afterAll, beforeAll, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { DB_APP_ROLE, loadConfig } from "@dopusk/config";
import type { Connector } from "@dopusk/connector-kit";
import { createPostgresConnector, type PostgresConnectorOptions } from "@dopusk/connector-postgres";
import { AUDIT_ACTION, createOutboxRegistry } from "@dopusk/core";
import { createKysely, createServicePool } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { registerAccountHandlers } from "../src/handlers/accounts";

let database: TestDatabase;
beforeAll(async () => {
  database = await createTestDatabase();
}, 60_000);
afterAll(async () => {
  await database?.stop();
});

const { privateKey: FIXTURE_PRIVATE_KEY } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

function createRecoveryConfig(systemCode: string, clusterId: string, roles: readonly string[]) {
  return loadConfig(
    { DOPUSK_ENV: "test" },
    {
      yaml: [
        "app:",
        "  baseUrl: https://dopusk.example.com",
        "auth:",
        "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
        `  identitySystem: ${systemCode}`,
        "systems:",
        `  - code: ${systemCode}`,
        "    name: Database",
        "    type: postgres",
        "    reconcileCeiling: enforce",
        "    connection:",
        "      accounts: jit",
        `      roles: [${roles.join(", ")}]`,
        "      auth:",
        "        provider: yandex_mdb",
        `        clusterId: ${clusterId}`,
        "        method: password",
      ].join("\n"),
    },
  );
}

function makeRecoveryTask(id: string, key: string, systemId: string, accountId: string, now: Date) {
  return {
    id,
    operation: "remove_account_access" as const,
    grant_id: null,
    person_id: null,
    system_id: systemId,
    entitlement_id: null,
    notification_id: null,
    drift_event_id: null,
    payload: { mdbEndRecovery: true, externalAccountId: Number(accountId) },
    idempotency_key: key,
    status: "queued" as const,
    attempts: 1,
    last_error: null,
    result: null,
    requested_by: null,
    created_at: now,
    finished_at: null,
  };
}

async function openUserSession(roleName: string): Promise<() => Promise<void>> {
  const sessionUrl = new URL(database.url);
  sessionUrl.username = roleName;
  sessionUrl.password = "fixture-session-password";
  const pool = createServicePool({
    connectionString: sessionUrl.href,
    max: 1,
    onIdleError: () => {},
  });
  await pool.query("SELECT 1");
  return async () => {
    await pool.end().catch(() => {});
  };
}

async function waitForAdvisoryWaiter(pool: ReturnType<typeof createServicePool>): Promise<void> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const { rows } = await database.ownerPool.query<{ waiting: boolean }>(
      `SELECT EXISTS (
         SELECT 1
           FROM pg_locks
          WHERE locktype = 'advisory'
            AND objsubid = 1
            AND NOT granted
       ) AS waiting`,
    );
    if (rows[0]?.waiting && pool.idleCount === 0 && pool.totalCount === 1) {
      return;
    }
    await Bun.sleep(25);
  }
  throw new Error(
    `Timed out waiting for advisory lock contention (idle=${pool.idleCount}, total=${pool.totalCount})`,
  );
}

async function seedRecoveryFixture(input: {
  slug: string;
  roles: readonly string[];
  primaryRole: string;
  withLoginPassword?: boolean;
}) {
  const userName = `dopusk_${input.slug}`;
  const clusterId = `cluster-${input.slug}`;
  const systemCode = `password-${input.slug}-db`;
  const roleDdl = input.roles.map((role) => `CREATE ROLE ${role} NOLOGIN;`).join(" ");
  const userDdl = input.withLoginPassword
    ? `CREATE ROLE ${userName} LOGIN PASSWORD 'fixture-session-password';`
    : `CREATE ROLE ${userName} NOLOGIN;`;
  await database.ownerPool.query(`${roleDdl} ${userDdl} GRANT pg_signal_backend TO ${DB_APP_ROLE}`);
  const oidResult = await database.ownerPool.query<{ oid: string }>(
    "SELECT oid::bigint AS oid FROM pg_roles WHERE rolname = $1",
    [userName],
  );
  const roleOid = oidResult.rows[0]?.oid;
  if (!roleOid) throw new Error(`missing fixture role ${userName}`);

  const person = await database.appDb
    .insertInto("person")
    .values({ login: `${input.slug}-user`, full_name: `${input.slug} User` })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await database.appDb
    .insertInto("target_system")
    .values({ code: systemCode, name: "Database", connector_type: "postgres", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const account = await database.appDb
    .insertInto("external_account")
    .values({
      system_id: system.id,
      person_id: person.id,
      external_id: userName,
      login: userName,
      created_by_dopusk: true,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await database.appDb
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: `app-${input.slug}`,
      name: `App ${input.slug}`,
      external_ref: { object: input.primaryRole },
      reconcile_mode: "enforce",
    })
    .returning("id")
    .executeTakeFirstOrThrow();

  await database.appDb
    .insertInto("yandex_mdb_password_state")
    .values({
      external_account_id: account.id,
      cluster_id: clusterId,
      name: userName,
      role_oid: roleOid,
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

  const config = createRecoveryConfig(systemCode, clusterId, input.roles);
  const connection = {
    accounts: "jit" as const,
    roles: [...input.roles],
    auth: { provider: "yandex_mdb" as const, clusterId, method: "password" as const },
  };
  return {
    userName,
    clusterId,
    systemCode,
    person,
    system,
    account,
    entitlement,
    config,
    connection,
  };
}

function makeStubConnector(
  connection: {
    accounts: "jit";
    roles: string[];
    auth: { provider: "yandex_mdb"; clusterId: string; method: "password" };
  },
  clock: ManualClock,
  fetch: NonNullable<PostgresConnectorOptions["fetch"]>,
  extraOptions?: Partial<Pick<PostgresConnectorOptions, "yandexMdbLockTimeoutMs">>,
) {
  return createPostgresConnector(
    {
      connection,
      secrets: {
        urlEnv: database.appUrl,
        yandexSaKeyJsonEnv: JSON.stringify({
          id: "key",
          service_account_id: "account",
          private_key: FIXTURE_PRIVATE_KEY,
        }),
      },
    },
    {
      yandexMdbLockUrl: database.appUrl,
      ...extraOptions,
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
}

async function waitForAdvisoryLockRelease(): Promise<void> {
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
  throw new Error("Timed out waiting for advisory lock release after read timeout");
}

test("R635-1a: recovery finishes password end and sessions after disableAccount fails 503 before password write", async () => {
  const db = database.appDb;
  const clock = new ManualClock("2026-10-01T10:00:00Z");
  const fixture = await seedRecoveryFixture({
    slug: "dis",
    roles: ["app_dis_ro", "app_dis_other"],
    primaryRole: "app_dis_ro",
    withLoginPassword: true,
  });
  const dbName = new URL(database.appUrl).pathname.slice(1);
  let login = true;
  let grants = ["app_dis_ro"];
  let endWrites = 0;
  let failMembershipPatchAfterRemove = true;
  const connector = makeStubConnector(fixture.connection, clock, async (url, init) => {
    if (url.endsWith("/iam/v1/tokens")) {
      return Response.json({ iamToken: "fixture-token", expiresAt: "2027-01-01T00:00:00Z" });
    }
    if (init?.method === "GET" && url.endsWith(`/users/${fixture.userName}`)) {
      return Response.json({
        name: fixture.userName,
        login,
        grants,
        permissions: [{ databaseName: dbName }],
        authMethod: "AUTH_METHOD_PASSWORD",
      });
    }
    if (init?.method === "PATCH" && url.endsWith(`/users/${fixture.userName}`)) {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      if (Array.isArray(body.grants)) {
        grants = body.grants as string[];
        if (failMembershipPatchAfterRemove) {
          failMembershipPatchAfterRemove = false;
          return Response.json({ message: "unavailable" }, { status: 503 });
        }
      }
      if (typeof body.password === "string" && body.login === false) {
        endWrites += 1;
        login = false;
      }
      return Response.json({ id: `dis-op-${endWrites + grants.length}`, done: true });
    }
    return Response.json({}, { status: 500 });
  });
  const handler = registerAccountHandlers(createOutboxRegistry(), {
    config: fixture.config,
    resolveConnector: () => connector,
    onSecretRejected: async () => {},
  }).getInternal("remove_account_access");
  if (!handler) throw new Error("missing handler");
  const ctx = {
    db,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 2,
  };

  const closeSession = await openUserSession(fixture.userName);
  try {
    await expect(connector.disableAccount({ externalId: fixture.userName })).rejects.toMatchObject({
      kind: "retryable",
      reason: "system_unavailable",
    });
    expect(grants).toEqual([]);
    expect(login).toBe(true);
    expect(endWrites).toBe(0);
    const interrupted = await db
      .selectFrom("yandex_mdb_password_state")
      .select([
        "end_requested",
        "end_role",
        "deferred_entitlement_ids",
        "write_kind",
        "write_outcome",
        "sessions_ended",
      ])
      .where("external_account_id", "=", fixture.account.id)
      .executeTakeFirstOrThrow();
    expect(interrupted).toEqual({
      end_requested: true,
      end_role: null,
      deferred_entitlement_ids: [fixture.entitlement.id],
      write_kind: "enable",
      write_outcome: "succeeded",
      sessions_ended: false,
    });

    // Respect observe mode and blocking grants even when end_requested=true, end_role=NULL.
    await db
      .updateTable("entitlement")
      .set({ reconcile_mode: "observe" })
      .where("id", "=", fixture.entitlement.id)
      .execute();
    expect(
      await handler.execute(
        makeRecoveryTask("100", "dis-observe", fixture.system.id, fixture.account.id, clock.now()),
        ctx,
      ),
    ).toEqual({ result: "already" });
    expect(endWrites).toBe(0);
    await db
      .updateTable("entitlement")
      .set({ reconcile_mode: "enforce" })
      .where("id", "=", fixture.entitlement.id)
      .execute();

    const blockingGrant = await db
      .insertInto("access_grant")
      .values({
        person_id: fixture.person.id,
        entitlement_id: fixture.entitlement.id,
        origin: "import",
        status: "pending",
        valid_from: new Date(clock.now().getTime() + 60_000),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    expect(
      await handler.execute(
        makeRecoveryTask("100b", "dis-pending", fixture.system.id, fixture.account.id, clock.now()),
        ctx,
      ),
    ).toEqual({ result: "already" });
    expect(endWrites).toBe(0);
    await db.deleteFrom("access_grant").where("id", "=", blockingGrant.id).execute();

    expect(
      await handler.execute(
        makeRecoveryTask("101", "dis-recover", fixture.system.id, fixture.account.id, clock.now()),
        ctx,
      ),
    ).toEqual({ result: "changed" });
    expect(endWrites).toBe(1);
    expect(login).toBe(false);
    const remaining = await database.ownerPool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM pg_stat_activity WHERE usename = $1",
      [fixture.userName],
    );
    expect(remaining.rows[0]?.count).toBe("0");
    const recovered = await db
      .selectFrom("yandex_mdb_password_state")
      .select([
        "end_requested",
        "end_role",
        "deferred_entitlement_ids",
        "write_kind",
        "write_outcome",
        "sessions_ended",
      ])
      .where("external_account_id", "=", fixture.account.id)
      .executeTakeFirstOrThrow();
    expect(recovered).toEqual({
      end_requested: false,
      end_role: null,
      deferred_entitlement_ids: [],
      write_kind: "end",
      write_outcome: "succeeded",
      sessions_ended: true,
    });
    const audits = await db
      .selectFrom("audit_event")
      .select(["action", "details"])
      .where("action", "=", AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP)
      .where("object_id", "=", fixture.account.id)
      .execute();
    expect(audits).toHaveLength(1);
  } finally {
    await closeSession();
  }

  // Non-NULL end_role='app_dis_other' does not match deferred 'app_dis_ro'.
  login = true;
  await db
    .updateTable("yandex_mdb_password_state")
    .set({
      deferred_entitlement_ids: [fixture.entitlement.id],
      end_requested: true,
      end_role: "app_dis_other",
      write_key: crypto.randomUUID(),
      operation_id: "enable-op-other",
      write_kind: "enable",
      write_login: true,
      write_outcome: "succeeded",
      sessions_ended: false,
    })
    .where("external_account_id", "=", fixture.account.id)
    .execute();
  expect(
    await connector.recoverPasswordEnd({ externalId: fixture.userName }, { object: "app_dis_ro" }),
  ).toEqual({ result: "already" });
  expect(endWrites).toBe(1);
  expect(login).toBe(true);
}, 60_000);

test("R635-1b: recovery finishes unfinished sessions after confirmed end write with end_requested=true and end_role=NULL", async () => {
  const db = database.appDb;
  const clock = new ManualClock("2026-10-01T10:00:00Z");
  const fixture = await seedRecoveryFixture({
    slug: "sess",
    roles: ["app_sess_ro"],
    primaryRole: "app_sess_ro",
    withLoginPassword: true,
  });
  const dbName = new URL(database.appUrl).pathname.slice(1);
  let login = true;
  let endWrites = 0;
  const connector = makeStubConnector(fixture.connection, clock, async (url, init) => {
    if (url.endsWith("/iam/v1/tokens")) {
      return Response.json({ iamToken: "fixture-token", expiresAt: "2027-01-01T00:00:00Z" });
    }
    if (init?.method === "GET" && url.endsWith(`/users/${fixture.userName}`)) {
      return Response.json({
        name: fixture.userName,
        login,
        grants: [],
        permissions: [{ databaseName: dbName }],
        authMethod: "AUTH_METHOD_PASSWORD",
      });
    }
    if (init?.method === "PATCH" && url.endsWith(`/users/${fixture.userName}`)) {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      if (typeof body.password === "string" && body.login === false) {
        endWrites += 1;
        login = false;
      }
      return Response.json({ id: `sess-op-${endWrites}`, done: true });
    }
    return Response.json({}, { status: 500 });
  });
  const handler = registerAccountHandlers(createOutboxRegistry(), {
    config: fixture.config,
    resolveConnector: () => connector,
    onSecretRejected: async () => {},
  }).getInternal("remove_account_access");
  if (!handler) throw new Error("missing handler");
  const ctx = {
    db,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 2,
  };

  const closeSession = await openUserSession(fixture.userName);
  try {
    await database.ownerPool.query(`REVOKE pg_signal_backend FROM ${DB_APP_ROLE}`);
    await expect(connector.disableAccount({ externalId: fixture.userName })).rejects.toMatchObject({
      kind: "retryable",
      reason: "system_unavailable",
    });
    expect(endWrites).toBe(1);
    expect(login).toBe(false);
    const interrupted = await db
      .selectFrom("yandex_mdb_password_state")
      .select([
        "end_requested",
        "end_role",
        "deferred_entitlement_ids",
        "write_kind",
        "write_outcome",
        "sessions_ended",
      ])
      .where("external_account_id", "=", fixture.account.id)
      .executeTakeFirstOrThrow();
    expect(interrupted).toEqual({
      end_requested: true,
      end_role: null,
      deferred_entitlement_ids: [fixture.entitlement.id],
      write_kind: "end",
      write_outcome: "succeeded",
      sessions_ended: false,
    });

    await database.ownerPool.query(`GRANT pg_signal_backend TO ${DB_APP_ROLE}`);
    expect(
      await handler.execute(
        makeRecoveryTask("102", "sess-recover", fixture.system.id, fixture.account.id, clock.now()),
        ctx,
      ),
    ).toEqual({ result: "already" });
    expect(endWrites).toBe(1);
    const remaining = await database.ownerPool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM pg_stat_activity WHERE usename = $1",
      [fixture.userName],
    );
    expect(remaining.rows[0]?.count).toBe("0");
    const recovered = await db
      .selectFrom("yandex_mdb_password_state")
      .select(["end_requested", "end_role", "deferred_entitlement_ids", "sessions_ended"])
      .where("external_account_id", "=", fixture.account.id)
      .executeTakeFirstOrThrow();
    expect(recovered).toEqual({
      end_requested: false,
      end_role: null,
      deferred_entitlement_ids: [],
      sessions_ended: true,
    });
    const audits = await db
      .selectFrom("audit_event")
      .select(["action", "details"])
      .where("action", "=", AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP)
      .where("object_id", "=", fixture.account.id)
      .execute();
    expect(audits).toHaveLength(1);
  } finally {
    await database.ownerPool.query(`GRANT pg_signal_backend TO ${DB_APP_ROLE}`);
    await closeSession();
  }
}, 60_000);

test("R635-2: recovery rechecks under lock without borrowing from a 1-connection worker pool during concurrent grant", async () => {
  const clock = new ManualClock("2026-10-01T10:00:00Z");
  const fixture = await seedRecoveryFixture({
    slug: "pool",
    roles: ["app_pool_ro"],
    primaryRole: "app_pool_ro",
  });
  const dbName = new URL(database.appUrl).pathname.slice(1);
  let login = true;
  let grants: string[] = [];
  let enableWrites = 0;
  let endWrites = 0;
  const realConnector = makeStubConnector(fixture.connection, clock, async (url, init) => {
    if (url.endsWith("/iam/v1/tokens")) {
      return Response.json({ iamToken: "fixture-token", expiresAt: "2027-01-01T00:00:00Z" });
    }
    if (init?.method === "GET" && url.endsWith(`/users/${fixture.userName}`)) {
      return Response.json({
        name: fixture.userName,
        login,
        grants,
        permissions: [{ databaseName: dbName }],
        authMethod: "AUTH_METHOD_PASSWORD",
      });
    }
    if (init?.method === "PATCH" && url.endsWith(`/users/${fixture.userName}`)) {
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
        id: `pool-op-${enableWrites + endWrites + grants.length}`,
        done: true,
      });
    }
    return Response.json({}, { status: 500 });
  });

  let onShouldRecover: (() => Promise<void>) | undefined;
  const hookedConnector: Connector = new Proxy(realConnector, {
    get(target, prop, receiver) {
      if (prop === "recoverPasswordEnd") {
        return (
          accountArg: Parameters<typeof target.recoverPasswordEnd>[0],
          refArg: Parameters<typeof target.recoverPasswordEnd>[1],
          shouldRecover?: Parameters<typeof target.recoverPasswordEnd>[2],
        ) =>
          target.recoverPasswordEnd(
            accountArg,
            refArg,
            shouldRecover
              ? async (...args) => {
                  if (onShouldRecover) {
                    const hook = onShouldRecover;
                    onShouldRecover = undefined;
                    await hook();
                  }
                  return shouldRecover(...args);
                }
              : undefined,
          );
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const workerPool = createServicePool({
    connectionString: database.appUrl,
    max: 1,
    connectionTimeoutMillis: 2_000,
    onIdleError: () => {},
  });
  const workerDb = createKysely(workerPool);

  try {
    const handler = registerAccountHandlers(createOutboxRegistry(), {
      config: fixture.config,
      resolveConnector: () => hookedConnector,
      onSecretRejected: async () => {},
    }).getInternal("remove_account_access");
    if (!handler) throw new Error("missing handler");
    const ctx = {
      db: workerDb,
      clock,
      signal: new AbortController().signal,
      attempt: 1,
      retryCount: 0,
      retryLimit: 2,
    };

    // Case 1: recovery holds the advisory lock while a parallel grant holds the single worker pool connection
    // and waits on the same advisory lock. Both finish without timeout or system_unavailable.
    let grantPromise: Promise<{ result: "changed" | "already" }> | undefined;
    onShouldRecover = async () => {
      grantPromise = workerDb.transaction().execute(async (trx) => {
        await trx
          .selectFrom("external_account")
          .select("id")
          .where("id", "=", fixture.account.id)
          .executeTakeFirstOrThrow();
        return realConnector.grant({ externalId: fixture.userName }, { object: "app_pool_ro" });
      });
      await waitForAdvisoryWaiter(workerPool);
    };

    expect(
      await handler.execute(
        makeRecoveryTask("201", "pool-grant", fixture.system.id, fixture.account.id, clock.now()),
        ctx,
      ),
    ).toEqual({ result: "changed" });
    if (!grantPromise) throw new Error("concurrent grant did not start");
    expect(await grantPromise).toEqual({ result: "changed" });
    expect(endWrites).toBe(1);
    expect(enableWrites).toBe(1);
    expect(grants).toEqual(["app_pool_ro"]);
    expect(login).toBe(true);

    // Case 2: a parallel new grant on the same role holds the 1-connection pool (with FOR UPDATE on the grant)
    // while waiting on the advisory lock; recovery rechecks via lockClient and cancels without disrupting access.
    grants = [];
    login = true;
    await database.appDb
      .updateTable("yandex_mdb_password_state")
      .set({
        deferred_entitlement_ids: [fixture.entitlement.id],
        end_requested: false,
        end_role: null,
        write_key: crypto.randomUUID(),
        write_kind: "enable",
        write_login: true,
        write_outcome: "succeeded",
        sessions_ended: false,
      })
      .where("external_account_id", "=", fixture.account.id)
      .execute();

    let pendingGrantPromise: Promise<{ result: "changed" | "already" }> | undefined;
    onShouldRecover = async () => {
      const pendingGrant = await database.appDb
        .insertInto("access_grant")
        .values({
          person_id: fixture.person.id,
          entitlement_id: fixture.entitlement.id,
          origin: "import",
          status: "pending",
          valid_from: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      pendingGrantPromise = workerDb.transaction().execute(async (trx) => {
        await trx
          .selectFrom("access_grant")
          .select("id")
          .where("id", "=", pendingGrant.id)
          .forUpdate()
          .executeTakeFirstOrThrow();
        const result = await realConnector.grant(
          { externalId: fixture.userName },
          { object: "app_pool_ro" },
        );
        await trx
          .updateTable("access_grant")
          .set({ status: "active" })
          .where("id", "=", pendingGrant.id)
          .execute();
        return result;
      });
      await waitForAdvisoryWaiter(workerPool);
    };

    expect(
      await handler.execute(
        makeRecoveryTask("202", "pool-pending", fixture.system.id, fixture.account.id, clock.now()),
        ctx,
      ),
    ).toEqual({ result: "already" });
    if (!pendingGrantPromise) throw new Error("concurrent pending grant did not start");
    expect(await pendingGrantPromise).toEqual({ result: "changed" });
    expect(endWrites).toBe(1);
    expect(grants).toEqual(["app_pool_ro"]);
    expect(login).toBe(true);
  } finally {
    await workerDb.destroy().catch(() => {});
  }
}, 60_000);

test("R635-3: query_timeout on lockClient target recheck is retryable/system_unavailable and recovery succeeds on retry", async () => {
  const db = database.appDb;
  const clock = new ManualClock("2026-10-01T10:00:00Z");
  const fixture = await seedRecoveryFixture({
    slug: "qto",
    roles: ["app_qto_ro"],
    primaryRole: "app_qto_ro",
  });
  const dbName = new URL(database.appUrl).pathname.slice(1);
  let login = true;
  let endWrites = 0;
  const realConnector = makeStubConnector(
    fixture.connection,
    clock,
    async (url, init) => {
      if (url.endsWith("/iam/v1/tokens")) {
        return Response.json({ iamToken: "fixture-token", expiresAt: "2027-01-01T00:00:00Z" });
      }
      if (init?.method === "GET" && url.endsWith(`/users/${fixture.userName}`)) {
        return Response.json({
          name: fixture.userName,
          login,
          grants: [],
          permissions: [{ databaseName: dbName }],
          authMethod: "AUTH_METHOD_PASSWORD",
        });
      }
      if (init?.method === "PATCH" && url.endsWith(`/users/${fixture.userName}`)) {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        if (typeof body.password === "string" && body.login === false) {
          endWrites += 1;
          login = false;
        }
        return Response.json({ id: `qto-op-${endWrites}`, done: true });
      }
      return Response.json({}, { status: 500 });
    },
    { yandexMdbLockTimeoutMs: 200 },
  );

  let delayQueryNumber = 1;
  let lockQueries = 0;
  const hookedConnector: Connector = new Proxy(realConnector, {
    get(target, prop, receiver) {
      if (prop === "recoverPasswordEnd") {
        return (
          accountArg: Parameters<typeof target.recoverPasswordEnd>[0],
          refArg: Parameters<typeof target.recoverPasswordEnd>[1],
          shouldRecover?: Parameters<typeof target.recoverPasswordEnd>[2],
        ) =>
          target.recoverPasswordEnd(
            accountArg,
            refArg,
            shouldRecover
              ? async (lockClient) =>
                  shouldRecover({
                    query: (text, values) => {
                      lockQueries += 1;
                      const sql =
                        delayQueryNumber > 0 && lockQueries === delayQueryNumber
                          ? `WITH delay AS MATERIALIZED (SELECT pg_sleep(6.5)) SELECT q.* FROM (${text}) AS q WHERE EXISTS (SELECT 1 FROM delay)`
                          : text;
                      return lockClient.query(sql, values);
                    },
                  })
              : undefined,
          );
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const handler = registerAccountHandlers(createOutboxRegistry(), {
    config: fixture.config,
    resolveConnector: () => hookedConnector,
    onSecretRejected: async () => {},
  }).getInternal("remove_account_access");
  if (!handler) throw new Error("missing handler");
  const ctx = {
    db,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 2,
  };

  await expect(
    handler.execute(
      makeRecoveryTask("301", "qto-timeout", fixture.system.id, fixture.account.id, clock.now()),
      ctx,
    ),
  ).rejects.toMatchObject({
    kind: "retryable",
    code: "system_unavailable",
  });
  expect(lockQueries).toBe(1);
  expect(endWrites).toBe(0);
  expect(login).toBe(true);
  const afterTimeout = await db
    .selectFrom("yandex_mdb_password_state")
    .select(["write_kind", "write_outcome", "sessions_ended", "end_requested"])
    .where("external_account_id", "=", fixture.account.id)
    .executeTakeFirstOrThrow();
  expect(afterTimeout).toEqual({
    write_kind: "enable",
    write_outcome: "succeeded",
    sessions_ended: false,
    end_requested: false,
  });
  const auditsBeforeRetry = await db
    .selectFrom("audit_event")
    .select("id")
    .where("action", "=", AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP)
    .where("object_id", "=", fixture.account.id)
    .execute();
  expect(auditsBeforeRetry).toHaveLength(0);

  await waitForAdvisoryLockRelease();

  delayQueryNumber = 0;
  lockQueries = 0;
  expect(
    await handler.execute(
      makeRecoveryTask("302", "qto-retry", fixture.system.id, fixture.account.id, clock.now()),
      ctx,
    ),
  ).toEqual({ result: "changed" });
  expect(lockQueries).toBe(3);
  expect(endWrites).toBe(1);
  expect(login).toBe(false);
  const afterRetry = await db
    .selectFrom("yandex_mdb_password_state")
    .select([
      "write_kind",
      "write_outcome",
      "sessions_ended",
      "end_requested",
      "deferred_entitlement_ids",
    ])
    .where("external_account_id", "=", fixture.account.id)
    .executeTakeFirstOrThrow();
  expect(afterRetry).toEqual({
    write_kind: "end",
    write_outcome: "succeeded",
    sessions_ended: true,
    end_requested: false,
    deferred_entitlement_ids: [],
  });
  const auditsAfterRetry = await db
    .selectFrom("audit_event")
    .select("id")
    .where("action", "=", AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP)
    .where("object_id", "=", fixture.account.id)
    .execute();
  expect(auditsAfterRetry).toHaveLength(1);
}, 60_000);
