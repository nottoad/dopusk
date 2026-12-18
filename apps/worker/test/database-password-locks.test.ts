import { afterAll, beforeAll, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { loadConfig } from "@dopusk/config";
import { createPostgresConnector } from "@dopusk/connector-postgres";
import { type Actor, pickupDatabasePassword } from "@dopusk/core";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";

let database: TestDatabase;
beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(async () => {
  await database?.stop();
});

async function waitForLockCount(count: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await database.ownerPool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()",
    );
    if ((result.rows[0]?.count ?? 0) >= count) return;
    await Bun.sleep(20);
  }
  throw new Error(`Expected ${count} waiting sessions`);
}

test("a pickup and a password write finish in both lock arrival orders", async () => {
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
    .values({ login: "sam", full_name: "Sam", email: "sam@example.com" })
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
  await db
    .insertInto("yandex_mdb_password_state")
    .values({
      external_account_id: account.id,
      cluster_id: "cluster1",
      name: "dopusk_sam",
      role_oid: oid,
      access_period: 1,
    })
    .execute();
  const connection = {
    accounts: "jit",
    roles: ["app_read"],
    auth: { provider: "yandex_mdb", clusterId: "cluster1", method: "password" },
  };
  const config = loadConfig(
    { DOPUSK_ENV: "test" },
    {
      yaml: JSON.stringify({
        app: { baseUrl: "https://dopusk.example.com" },
        auth: {
          identitySystem: "database",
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
        systems: [{ code: "database", name: "Database", type: "postgres", connection }],
      }),
    },
  );
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  let signalEntered: () => void = () => {};
  let releaseWrite: () => void = () => {};
  const entered = new Promise<void>((resolve) => {
    signalEntered = resolve;
  });
  const released = new Promise<void>((resolve) => {
    releaseWrite = resolve;
  });
  let pause = true;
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
      clock,
      yandexMdbLockUrl: database.appUrl,
      yandexMdbLockTimeoutMs: 5000,
      fetch: async (url, init) => {
        if (url.endsWith("/iam/v1/tokens"))
          return Response.json({ iamToken: "fixture-token", expiresAt: "2027-01-01T00:00:00Z" });
        if (init?.method === "GET")
          return Response.json({
            name: "dopusk_sam",
            login: true,
            grants: ["app_read"],
            permissions: [],
            authMethod: "AUTH_METHOD_PASSWORD",
          });
        if (init?.method === "PATCH") return Response.json({ id: crypto.randomUUID(), done: true });
        return Response.json({}, { status: 500 });
      },
      clearPasswordPickup: async (client, accountId) => {
        await client.query(
          "DELETE FROM database_password_pickup WHERE order_id IN (SELECT id FROM database_password_order WHERE external_account_id = $1)",
          [accountId],
        );
        if (pause) {
          signalEntered();
          await released;
        }
      },
    },
  );
  const holder: Actor = {
    kind: "user",
    userId: "sam",
    personId: Number(person.id),
    login: "sam",
    role: "user",
  };
  const makePickup = async (label: string) => {
    const task = await db
      .insertInto("outbox_task")
      .values({
        operation: "issue_database_password",
        grant_id: grant.id,
        requested_by: person.id,
        idempotency_key: label,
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
    return order.id;
  };
  const input = {
    account: { externalId: "dopusk_sam" },
    beforeWrite: async () => undefined,
    onPasswordGenerated: () => {},
  };
  const first = await makePickup("first");
  const writeFirst = connector.issuePassword(input);
  let claimSecond: Promise<unknown> | undefined;
  try {
    await entered;
    claimSecond = pickupDatabasePassword(db, holder, Number(first), {
      systems: config.systems,
      clock,
    });
    await waitForLockCount(1);
  } finally {
    releaseWrite();
  }
  const [writeResult, claimResult] = await Promise.allSettled([writeFirst, claimSecond]);
  expect(writeResult.status).toBe("fulfilled");
  expect(claimResult.status).toBe("rejected");
  if (claimResult.status === "rejected")
    expect(claimResult.reason).toMatchObject({ code: "not_found" });

  pause = false;
  const second = await makePickup("second");
  const blocker = await database.appPool.connect();
  let blockReleased = false;
  let claimFirst: Promise<unknown> | undefined;
  let writeSecond: Promise<unknown> | undefined;
  try {
    await blocker.query("BEGIN");
    await blocker.query(
      "SELECT order_id FROM database_password_pickup WHERE order_id = $1 FOR UPDATE",
      [second],
    );
    claimFirst = pickupDatabasePassword(db, holder, Number(second), {
      systems: config.systems,
      clock,
    });
    await waitForLockCount(1);
    writeSecond = connector.issuePassword(input);
    await waitForLockCount(2);
    await blocker.query("COMMIT");
    blockReleased = true;
  } finally {
    if (!blockReleased) await blocker.query("ROLLBACK").catch(() => {});
    blocker.release();
  }
  const [claimFirstResult, writeSecondResult] = await Promise.allSettled([claimFirst, writeSecond]);
  expect(claimFirstResult.status).toBe("fulfilled");
  expect(writeSecondResult.status).toBe("fulfilled");
});
