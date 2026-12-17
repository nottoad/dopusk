import { afterAll, beforeAll, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { createPostgresConnector } from "@dopusk/connector-postgres";
import { createOutbox, executeSyncGrant, type OutboxTaskFor } from "@dopusk/core";
import { createApiBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";

const clusterId = "c9qtestcluster123456";
const clock = new ManualClock("2026-12-08T10:00:00.000Z");
const systems = ["app", "bi"] as const;
type Target = (typeof systems)[number];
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

async function seedSyncTasks(login: string, appStatus: GrantStatus, biStatus: GrantStatus) {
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

  async function seedTask(target: Target, status: GrantStatus) {
    const system = await db
      .insertInto("target_system")
      .values({ code: `${login}-${target}`, name: target, connector_type: "postgres", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("external_account")
      .values({ system_id: system.id, external_id: subjectId, person_id: person.id })
      .execute();
    const entitlement = await db
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: target,
        name: target,
        external_ref: JSON.stringify({ object: `ro_${target}` }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const grant = await db
      .insertInto("access_grant")
      .values({
        entitlement_id: entitlement.id,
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
    appTask: await seedTask("app", appStatus),
    biTask: await seedTask("bi", biStatus),
  };
}

async function syncConcurrently(
  login: string,
  initial: UserAccess,
  appStatus: GrantStatus,
  biStatus: GrantStatus,
) {
  const { outbox, subjectId, identitySystem, appTask, biTask } = await seedSyncTasks(
    login,
    appStatus,
    biStatus,
  );
  const user = { ...initial, name: subjectId, login: true, authMethod: "AUTH_METHOD_IAM" };
  const firstRead = Promise.withResolvers<void>();
  const releaseFirstRead = Promise.withResolvers<void>();
  const firstFinished = Promise.withResolvers<void>();
  let secondRead = false;
  const patches: { target: Target; permissions: UserAccess["permissions"] | undefined }[] = [];

  function connector(target: Target) {
    const url = new URL(tdb.url);
    url.username = "mdb_connector";
    url.password = "connector-fixture";
    url.pathname = `/${target}`;
    const userPath = `/managed-postgresql/v1/clusters/${clusterId}/users/${subjectId}`;
    const options = {
      clock,
      yandexMdbLockUrl: tdb.appUrl,
      fetch: async (request: URL | string, init?: RequestInit) => {
        const path = new URL(request).pathname;
        if (path === "/iam/v1/tokens" && init?.method === "POST") {
          return Response.json({
            iamToken: "t1.stub-yandex-iam-token",
            expiresAt: new Date(clock.now().getTime() + 3600_000).toISOString(),
          });
        }
        if (path === userPath && init?.method === "GET") {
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
        if (path === userPath && init?.method === "PATCH") {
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
      },
    };
    return createPostgresConnector(
      {
        connection: {
          roles: [`ro_${target}`],
          auth: { provider: "yandex_mdb", clusterId, databases: [target] },
        },
        secrets: { urlEnv: url.href, yandexSaKeyJsonEnv: keyJson },
      },
      options,
    );
  }

  const run = (target: Target, task: OutboxTaskFor<"sync_grant">) =>
    executeSyncGrant(
      {
        db: tdb.appDb,
        clock,
        signal: new AbortController().signal,
        attempt: 1,
        retryCount: 0,
        retryLimit: 3,
      },
      task,
      {
        outbox,
        notify: async () => {},
        resolveConnector: () => connector(target),
        reconcileConfig: { auth: { identitySystem }, systems: [] },
      },
    );

  const first = run("app", appTask).finally(firstFinished.resolve);
  try {
    await Promise.race([firstRead.promise, first]);
    const second = run("bi", biTask);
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
