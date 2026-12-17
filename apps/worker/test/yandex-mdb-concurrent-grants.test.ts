import { afterAll, beforeAll, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfig } from "@dopusk/config";
import { createPostgresConnector, type PostgresConnectorOptions } from "@dopusk/connector-postgres";
import { createOutbox, executeSyncGrant, type OutboxTaskFor } from "@dopusk/core";
import { createApiBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { createWorker } from "../src";

const clusterId = "c9qtestcluster123456";
const clock = new ManualClock("2026-12-08T10:00:00.000Z");
const systems = ["app", "bi"] as const;
type Target = (typeof systems)[number];
type TestTarget = { systemId: string; entitlementId: string };
type YandexFetch = NonNullable<PostgresConnectorOptions["fetch"]>;
type GrantStatus = "pending" | "active" | "revoking";
type UserAccess = { grants: string[]; permissions: { databaseName: string }[] };

let tdb: TestDatabase;
let boss: ReturnType<typeof createApiBoss>;
let keyJson: string;

beforeAll(async () => {
  tdb = await createTestDatabase();
  await tdb.ownerPool.query("CREATE DATABASE app");
  await tdb.ownerPool.query("CREATE DATABASE bi");
  await tdb.ownerPool.query(`
    CREATE ROLE mdb_connector LOGIN PASSWORD 'connector-fixture';
    CREATE ROLE ro_app NOLOGIN;
    CREATE ROLE ro_bi NOLOGIN;
  `);
  await migratePgBoss(tdb.url);
  await grantAppRolePrivileges(tdb.ownerDb);
  boss = createApiBoss(tdb.appUrl);
  await boss.start();
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  keyJson = JSON.stringify({
    id: "aje11111111111111111",
    service_account_id: "aje22222222222222222",
    private_key: privateKey,
  });
}, 60_000);

afterAll(async () => {
  try {
    await boss?.stop();
  } finally {
    await tdb?.stop();
  }
});

async function seedTarget(code: string) {
  return tdb.appDb
    .insertInto("target_system")
    .values({ code, name: code, connector_type: "postgres", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
}

async function seedEntitlement(systemId: string, target: Target): Promise<TestTarget> {
  const entitlement = await tdb.appDb
    .insertInto("entitlement")
    .values({
      system_id: systemId,
      code: target,
      name: target,
      external_ref: JSON.stringify({ object: `ro_${target}` }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return { systemId, entitlementId: entitlement.id };
}

async function seedSyncTasks(
  login: string,
  appStatus: GrantStatus,
  biStatus: GrantStatus,
  targets?: readonly [TestTarget, TestTarget],
) {
  const db = tdb.appDb;
  const outbox = createOutbox({ boss });
  const person = await db
    .insertInto("person")
    .values({ login, full_name: "Example User" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const subjectId = `AjeExampleUser${person.id}`;

  const signIn = await db
    .insertInto("target_system")
    .values({ code: `${login}-idp`, name: "Sign-in", connector_type: "keycloak", mark: 0 })
    .returning(["id", "code"])
    .executeTakeFirstOrThrow();
  await db
    .insertInto("external_account")
    .values({ system_id: signIn.id, external_id: login, person_id: person.id })
    .execute();
  await db
    .insertInto("external_object")
    .values({
      system_id: signIn.id,
      kind: "account",
      external_id: login,
      attrs: JSON.stringify({ enabled: true, yandexIamSubjectId: subjectId }),
    })
    .execute();

  const [app, bi] = targets ?? [
    await seedEntitlement((await seedTarget(`${login}-app`)).id, "app"),
    await seedEntitlement((await seedTarget(`${login}-bi`)).id, "bi"),
  ];
  for (const systemId of new Set([app.systemId, bi.systemId])) {
    await db
      .insertInto("external_account")
      .values({ system_id: systemId, external_id: subjectId, person_id: person.id })
      .execute();
  }

  async function seedTask(entitlementId: string, status: GrantStatus) {
    const grant = await db
      .insertInto("access_grant")
      .values({
        entitlement_id: entitlementId,
        person_id: person.id,
        status,
        origin: "import",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const task = await db
      .transaction()
      .execute((trx) =>
        outbox.enqueue(trx, { operation: "sync_grant", grantId: grant.id, grantStatus: status }),
      );
    if (task.operation !== "sync_grant") throw new Error("Expected a sync grant task");
    return task;
  }

  return {
    outbox,
    subjectId,
    identitySystem: signIn.code,
    appTask: await seedTask(app.entitlementId, appStatus),
    biTask: await seedTask(bi.entitlementId, biStatus),
  };
}

function targetUrl(target: Target): string {
  const url = new URL(tdb.url);
  url.username = "mdb_connector";
  url.password = "connector-fixture";
  url.pathname = `/${target}`;
  return url.href;
}

function userPath(name: string): string {
  return `/managed-postgresql/v1/clusters/${clusterId}/users/${name}`;
}

function stubYandex(users: YandexFetch): YandexFetch {
  return async (request, init) => {
    if (new URL(request).pathname === "/iam/v1/tokens" && init?.method === "POST") {
      return Response.json({
        iamToken: "t1.stub-yandex-iam-token",
        expiresAt: new Date(clock.now().getTime() + 3600_000).toISOString(),
      });
    }
    return users(request, init);
  };
}

function syncContext() {
  return {
    db: tdb.appDb,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 3,
  };
}

function syncGrant(
  { outbox, identitySystem }: Awaited<ReturnType<typeof seedSyncTasks>>,
  task: OutboxTaskFor<"sync_grant">,
  connector: ReturnType<typeof createPostgresConnector>,
) {
  return executeSyncGrant(syncContext(), task, {
    outbox,
    notify: async () => {},
    resolveConnector: () => connector,
    reconcileConfig: { auth: { identitySystem }, systems: [] },
  });
}

async function syncConcurrently(
  login: string,
  initial: UserAccess,
  appStatus: GrantStatus,
  biStatus: GrantStatus,
) {
  const tasks = await seedSyncTasks(login, appStatus, biStatus);
  const { subjectId, appTask, biTask } = tasks;
  const user = { ...initial, name: subjectId, login: true, authMethod: "AUTH_METHOD_IAM" };
  const firstRead = Promise.withResolvers<void>();
  const releaseFirstRead = Promise.withResolvers<void>();
  const firstFinished = Promise.withResolvers<void>();
  let secondRead = false;
  const patches: { target: Target; permissions: UserAccess["permissions"] | undefined }[] = [];

  function connector(target: Target) {
    const options = {
      clock,
      yandexMdbLockUrl: tdb.appUrl,
      fetch: stubYandex(async (request, init) => {
        const path = new URL(request).pathname;
        if (path === userPath(subjectId) && init?.method === "GET") {
          const snapshot = Response.json(user);
          if (target === "app") {
            firstRead.resolve();
            await releaseFirstRead.promise;
          } else {
            secondRead = true;
            await firstFinished.promise;
          }
          return snapshot;
        }
        if (path === userPath(subjectId) && init?.method === "PATCH") {
          const patch = JSON.parse(String(init.body)) as Partial<UserAccess> & {
            updateMask: string;
          };
          const fields = patch.updateMask.split(",");
          patches.push({ target, permissions: patch.permissions });
          if (fields.includes("grants")) user.grants = patch.grants ?? [];
          if (fields.includes("permissions")) user.permissions = patch.permissions ?? [];
          return Response.json({ id: "update-user", done: true });
        }
        throw new Error(`Unexpected Yandex API request: ${init?.method} ${path}`);
      }),
    };
    return createPostgresConnector(
      {
        connection: {
          roles: [`ro_${target}`],
          auth: { provider: "yandex_mdb", clusterId, databases: [target] },
        },
        secrets: { urlEnv: targetUrl(target), yandexSaKeyJsonEnv: keyJson },
      },
      options,
    );
  }

  const first = syncGrant(tasks, appTask, connector("app")).finally(firstFinished.resolve);
  try {
    await Promise.race([firstRead.promise, first]);
    const second = syncGrant(tasks, biTask, connector("bi"));
    const results = Promise.all([first, second]);
    try {
      await Promise.race([results, waitForSecondReadOrLock(() => secondRead)]);
    } finally {
      releaseFirstRead.resolve();
      await results;
    }
    return { user, results: await results, patches };
  } finally {
    releaseFirstRead.resolve();
    await first;
  }
}

async function waitForSecondReadOrLock(secondRead: () => boolean) {
  const deadline = performance.now() + 5_000;
  // Release the first read only after the second side has a snapshot or is blocked in PostgreSQL.
  while (!secondRead()) {
    const { rows } = await tdb.ownerPool.query<{ waiting: boolean }>(`
      SELECT EXISTS (
        SELECT FROM pg_locks
        WHERE locktype = 'advisory' AND NOT granted
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
      ) AS waiting
    `);
    if (rows[0]?.waiting) return;
    if (performance.now() > deadline) throw new Error("Second mutation neither read nor waited");
  }
}

test("concurrent grants through different databases preserve both roles and database permissions", async () => {
  const { user, results } = await syncConcurrently(
    "concurrent-grants",
    { grants: [], permissions: [] },
    "pending",
    "pending",
  );
  expect(results).toEqual([
    { status: "active", result: "changed" },
    { status: "active", result: "changed" },
  ]);
  expect(user).toMatchObject({
    grants: ["ro_app", "ro_bi"],
    permissions: [{ databaseName: "app" }, { databaseName: "bi" }],
  });
}, 15_000);

test.each([
  { login: "extensions-both-missing", initialPermissions: [], firstResult: "changed" },
  {
    login: "extensions-bi-missing",
    initialPermissions: [{ databaseName: "app" }],
    firstResult: "already",
  },
])(
  "concurrent extensions preserve roles and add only their missing database ($login)",
  async ({ login, initialPermissions, firstResult }) => {
    const permissions = [{ databaseName: "app" }, { databaseName: "bi" }];
    const { user, results, patches } = await syncConcurrently(
      login,
      { grants: ["ro_app", "ro_bi"], permissions: [...initialPermissions] },
      "active",
      "active",
    );
    expect(results).toEqual([
      { status: "active", result: firstResult },
      { status: "active", result: "changed" },
    ]);
    expect(user).toMatchObject({ grants: ["ro_app", "ro_bi"], permissions });
    const expectedPatches: typeof patches = [{ target: "bi", permissions }];
    if (firstResult === "changed") {
      expectedPatches.unshift({ target: "app", permissions: permissions.slice(0, 1) });
    }
    expect(patches).toEqual(expectedPatches);
  },
  15_000,
);

test("a grant through another database preserves a concurrent revocation", async () => {
  const { user, results } = await syncConcurrently(
    "concurrent-revoke-grant",
    { grants: ["ro_app"], permissions: [{ databaseName: "app" }] },
    "revoking",
    "pending",
  );
  expect(results).toEqual([
    { status: "revoked", result: "changed" },
    { status: "active", result: "changed" },
  ]);
  expect(user.grants).toEqual(["ro_bi"]);
  expect(user.permissions).toEqual([{ databaseName: "app" }, { databaseName: "bi" }]);
}, 15_000);

function accountLockKey(name: string): string {
  return `dopusk:yandex_mdb:${clusterId}:${name}`;
}

async function accountLockPid(name: string, granted: boolean): Promise<number | undefined> {
  const { rows } = await tdb.ownerPool.query<{ pid: number }>(
    `SELECT pid FROM pg_locks
     CROSS JOIN (SELECT hashtextextended($1, 0) AS key) account_lock
     WHERE locktype = 'advisory' AND granted = $2 AND objsubid = 1
       AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
       AND classid::bigint = ((key >> 32) & 4294967295)
       AND objid::bigint = (key & 4294967295)`,
    [accountLockKey(name), granted],
  );
  return rows[0]?.pid;
}

function mdbConnector(fetch: YandexFetch, lockOptions: PostgresConnectorOptions = {}) {
  return createPostgresConnector(
    {
      connection: { roles: ["ro_app", "ro_bi"], auth: { provider: "yandex_mdb", clusterId } },
      secrets: { urlEnv: targetUrl("app"), yandexSaKeyJsonEnv: keyJson },
    },
    { clock, yandexMdbLockUrl: tdb.appUrl, fetch: stubYandex(fetch), ...lockOptions },
  );
}

test("an account waiting for its lock leaves a target connection available to another user", async () => {
  const system = await seedTarget("shared-pool");
  const targets = [
    await seedEntitlement(system.id, "app"),
    await seedEntitlement(system.id, "bi"),
  ] as const;
  const sameUser = await seedSyncTasks("shared-pool-user", "pending", "pending", targets);
  const otherUser = await seedSyncTasks("shared-pool-other", "pending", "pending", targets);
  const firstRead = Promise.withResolvers<void>();
  const releaseFirstRead = Promise.withResolvers<void>();
  const grants = new Map<string, string[]>();

  const connector = mdbConnector(async (request, init) => {
    const path = new URL(request).pathname;
    if (init?.method === "GET") {
      if (path === userPath(sameUser.subjectId)) {
        firstRead.resolve();
        await releaseFirstRead.promise;
      }
      return Response.json({
        name: path.split("/").at(-1),
        login: true,
        authMethod: "AUTH_METHOD_IAM",
        grants: grants.get(path) ?? [],
        permissions: [{ databaseName: "app" }],
      });
    }
    if (init?.method === "PATCH") {
      const patch = JSON.parse(String(init.body)) as Pick<UserAccess, "grants">;
      grants.set(path, patch.grants);
      return Response.json({ id: "update-user", done: true });
    }
    throw new Error(`Unexpected Yandex API request: ${init?.method} ${path}`);
  });

  const first = syncGrant(sameUser, sameUser.appTask, connector);
  try {
    await Promise.race([firstRead.promise, first]);
    const second = syncGrant(sameUser, sameUser.biTask, connector);
    const both = Promise.all([first, second]);
    try {
      await Promise.race([both, waitForAccountWaiter(sameUser.subjectId)]);
      expect(await syncGrant(otherUser, otherUser.appTask, connector)).toEqual({
        status: "active",
        result: "changed",
      });
      expect(await accountLockPid(sameUser.subjectId, false)).toBeDefined();
    } finally {
      releaseFirstRead.resolve();
      await both;
    }
    expect(grants.get(userPath(sameUser.subjectId))).toEqual(["ro_app", "ro_bi"]);
    expect(grants.get(userPath(otherUser.subjectId))).toEqual(["ro_app"]);
  } finally {
    releaseFirstRead.resolve();
    await first;
  }
}, 15_000);

async function waitForAccountWaiter(name: string, signal?: AbortSignal) {
  const deadline = performance.now() + 5_000;
  while (performance.now() < deadline) {
    if ((await accountLockPid(name, false)) !== undefined) return;
    await delay(10, undefined, { signal });
  }
  throw new Error("Second mutation did not wait for the account advisory lock");
}

test("a held account lock times out before the waiter reads or writes the user", async () => {
  const tasks = await seedSyncTasks("lock-timeout", "pending", "pending");
  const holder = await tdb.ownerPool.connect();
  const lockTimeout = { yandexMdbLockTimeoutMs: 150 };
  const apiCalls: string[] = [];
  const connector = mdbConnector((request, init) => {
    apiCalls.push(init?.method ?? "unknown");
    return Promise.reject(new Error(`Unexpected user call: ${new URL(request).pathname}`));
  }, lockTimeout);

  try {
    const key = accountLockKey(tasks.subjectId);
    await holder.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [key]);
    const waiting = syncGrant(tasks, tasks.appTask, connector);
    const deadline = new AbortController();
    try {
      await expect(
        Promise.race([waiting, delay(2_000, "still waiting", { signal: deadline.signal })]),
      ).rejects.toMatchObject({ kind: "retryable", code: "system_unavailable" });
      expect(apiCalls).toEqual([]);
    } finally {
      deadline.abort();
      await holder.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [key]);
      await Promise.allSettled([waiting]);
    }
  } finally {
    holder.release();
  }
}, 10_000);

test("losing the account lock after reading the user stops the grant before PATCH", async () => {
  const tasks = await seedSyncTasks("lock-disconnected", "pending", "pending");
  const patches: string[] = [];
  const connector = mdbConnector(async (request, init) => {
    const path = new URL(request).pathname;
    if (path === userPath(tasks.subjectId) && init?.method === "GET") {
      const pid = await accountLockPid(tasks.subjectId, true);
      expect(pid).toBeDefined();
      const { rows } = await tdb.ownerPool.query<{ terminated: boolean }>(
        "SELECT pg_terminate_backend($1, 5000) AS terminated",
        [pid],
      );
      expect(rows[0]?.terminated).toBe(true);
      return Response.json({ name: tasks.subjectId, login: true, authMethod: "AUTH_METHOD_IAM" });
    }
    if (path === userPath(tasks.subjectId) && init?.method === "PATCH") {
      patches.push(path);
      return Response.json({ id: "update-user", done: true });
    }
    throw new Error(`Unexpected Yandex API request: ${init?.method} ${path}`);
  });

  await expect(syncGrant(tasks, tasks.appTask, connector)).rejects.toMatchObject({
    kind: "retryable",
    code: "system_unavailable",
  });
  expect(patches).toEqual([]);
}, 10_000);

test("the worker uses its database URL to serialize grants across target URLs", async () => {
  const login = "worker-lock";
  const tasks = await seedSyncTasks(login, "pending", "pending");
  const { subjectId, identitySystem } = tasks;
  const config = loadConfig(
    {
      DOPUSK_DATABASE_URL: tdb.appUrl,
      DOPUSK_OIDC_CLIENT_SECRET: "oidc-fixture",
      KC_SECRET: "keycloak-fixture",
      PG_APP_URL: targetUrl("app"),
      PG_BI_URL: targetUrl("bi"),
      YANDEX_SA_KEY_JSON: keyJson,
    },
    {
      profile: "worker",
      yaml: JSON.stringify({
        app: { baseUrl: "https://dopusk.example.com" },
        auth: {
          identitySystem,
          providers: [
            {
              id: "keycloak",
              name: "Keycloak",
              type: "oidc",
              issuer: "https://idp.example.com/realms/main",
              clientId: "dopusk",
              clientSecretEnv: "DOPUSK_OIDC_CLIENT_SECRET",
            },
          ],
        },
        systems: [
          {
            code: identitySystem,
            name: "Identity",
            type: "keycloak",
            connection: { baseUrl: "https://idp.example.com", realm: "main", clientId: "worker" },
            secrets: { clientSecretEnv: "KC_SECRET" },
          },
          ...systems.map((target) => ({
            code: `${login}-${target}`,
            name: target,
            type: "postgres",
            connection: { roles: [`ro_${target}`], auth: { provider: "yandex_mdb", clusterId } },
            secrets: {
              urlEnv: `PG_${target.toUpperCase()}_URL`,
              yandexSaKeyJsonEnv: "YANDEX_SA_KEY_JSON",
            },
          })),
        ],
      }),
    },
  );
  const worker = createWorker({ config, db: tdb.appDb, clock, boss });
  const handler = worker.registry.getInternal("sync_grant");
  if (!handler) throw new Error("Expected worker sync_grant handler");
  const loadTask = (id: string) =>
    tdb.appDb.selectFrom("outbox_task").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
  const [app, bi] = await Promise.all([loadTask(tasks.appTask.id), loadTask(tasks.biTask.id)]);

  const firstRead = Promise.withResolvers<void>();
  const releaseFirstRead = Promise.withResolvers<void>();
  const secondRead = Promise.withResolvers<void>();
  let reads = 0;
  let grants: string[] = [];
  const fetchYandex = stubYandex(async (request, init) => {
    const path = new URL(request).pathname;
    if (path === userPath(subjectId) && init?.method === "GET") {
      const snapshot = Response.json({
        name: subjectId,
        login: true,
        authMethod: "AUTH_METHOD_IAM",
        grants,
      });
      reads += 1;
      if (reads === 1) {
        firstRead.resolve();
        await releaseFirstRead.promise;
      } else {
        secondRead.resolve();
      }
      return snapshot;
    }
    if (path === userPath(subjectId) && init?.method === "PATCH") {
      const patch = JSON.parse(String(init.body)) as Pick<UserAccess, "grants">;
      grants = patch.grants;
      return Response.json({ id: "update-user", done: true });
    }
    throw new Error(`Unexpected Yandex API request: ${init?.method} ${path}`);
  });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(
    (request: RequestInfo | URL, init?: RequestInit) => fetchYandex(String(request), init),
    { preconnect: originalFetch.preconnect },
  );
  const first = handler.execute(app, syncContext());
  try {
    await Promise.race([firstRead.promise, first]);
    const second = handler.execute(bi, syncContext());
    const stopWaiting = new AbortController();
    try {
      expect(
        await Promise.race([
          waitForAccountWaiter(subjectId, stopWaiting.signal).then(() => "waiting"),
          secondRead.promise.then(() => "read the user"),
          second.then(() => "finished"),
        ]),
      ).toBe("waiting");
    } finally {
      stopWaiting.abort();
      releaseFirstRead.resolve();
      await Promise.allSettled([second]);
    }
    expect(await second).toEqual({ status: "active", result: "changed" });
    expect(await first).toEqual({ status: "active", result: "changed" });
    expect(grants).toEqual(["ro_app", "ro_bi"]);
  } finally {
    releaseFirstRead.resolve();
    await Promise.allSettled([first]);
    globalThis.fetch = originalFetch;
  }
}, 15_000);
