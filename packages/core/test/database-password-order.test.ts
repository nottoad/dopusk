import { afterAll, beforeAll, expect, test } from "bun:test";
import { loadConfig } from "@dopusk/config";
import { createApiBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { Actor } from "../src/actor";
import { requestDatabasePassword } from "../src/database-password/order";
import { pickupDatabasePassword } from "../src/database-password/pickup";
import { listMyGrants } from "../src/grants/mine";
import { createOutbox } from "../src/outbox";

let database: TestDatabase;
beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(async () => {
  await database?.stop();
});

test("password connection is visible to the active holder and tracks delivery and order eligibility", async () => {
  const db = database.appDb;
  const clock = new ManualClock("2026-01-01T00:00:00Z");
  const person = await db
    .insertInto("person")
    .values({ login: "card-holder", full_name: "Holder", email: "holder@example.com" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await db
    .insertInto("target_system")
    .values({ code: "card-db", name: "Database", connector_type: "postgres", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await db
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "card-read",
      name: "Read",
      external_ref: JSON.stringify({ object: "app_ro" }),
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
  const account = await db
    .insertInto("external_account")
    .values({ system_id: system.id, person_id: person.id, external_id: "dopusk_holder" })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("yandex_mdb_password_state")
    .values({
      external_account_id: account.id,
      cluster_id: "card-cluster",
      name: "dopusk_holder",
      role_oid: 12345,
      access_period: 2,
    })
    .execute();
  const config = loadConfig(
    { DOPUSK_ENV: "test" },
    {
      yaml: JSON.stringify({
        app: { baseUrl: "https://dopusk.example.com" },
        auth: {
          identitySystem: "card-db",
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
        systems: [
          {
            code: "card-db",
            name: "Database",
            type: "postgres",
            connection: {
              accounts: "jit",
              roles: ["app_ro"],
              auth: {
                provider: "yandex_mdb",
                clusterId: "card-cluster",
                method: "password",
                reissue: "once",
              },
            },
          },
        ],
      }),
    },
  );
  const holder: Actor = {
    kind: "user",
    userId: "holder",
    personId: Number(person.id),
    login: "card-holder",
    role: "user",
  };
  const agent: Actor = {
    kind: "agent",
    agentId: "agent",
    personId: Number(person.id),
    login: "agent",
    role: "user",
  };
  const options = { clock, systems: config.systems, emailEnabled: true };
  const read = async (actor: Actor, emailEnabled = true) =>
    (await listMyGrants(db, actor, {}, { ...options, emailEnabled })).items.find(
      (item) => item.id === Number(grant.id),
    );
  expect((await read(holder))?.databaseConnection?.auth).toEqual({
    method: "password",
    login: "dopusk_holder",
    canOrder: true,
  });
  expect((await read(holder, false))?.databaseConnection?.auth).toMatchObject({ canOrder: false });
  expect(await read(agent)).not.toHaveProperty("databaseConnection");
  const task = await db
    .insertInto("outbox_task")
    .values({
      operation: "issue_database_password",
      grant_id: grant.id,
      idempotency_key: "card-task",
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
      delivered_at: clock.now(),
      reason: "password_first",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  expect((await read(holder))?.databaseConnection?.auth).toEqual({
    method: "password",
    login: "dopusk_holder",
    lastDeliveredAt: clock.now().toISOString(),
    canOrder: true,
  });
  const pendingTask = await db
    .insertInto("outbox_task")
    .values({
      operation: "issue_database_password",
      grant_id: grant.id,
      idempotency_key: "card-pending",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const pending = await db
    .insertInto("database_password_order")
    .values({
      external_account_id: account.id,
      person_id: person.id,
      grant_id: grant.id,
      task_id: pendingTask.id,
      access_period: 2,
      ordered_at: clock.now(),
      reason: "password_first",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  expect((await read(holder))?.databaseConnection?.auth).toMatchObject({ canOrder: false });
  await db
    .updateTable("database_password_order")
    .set({ closed_at: clock.now() })
    .where("id", "=", pending.id)
    .execute();
  expect((await read(holder))?.databaseConnection?.auth).toMatchObject({ canOrder: true });
  await db
    .updateTable("database_password_order")
    .set({ access_period: 2 })
    .where("id", "=", order.id)
    .execute();
  expect((await read(holder))?.databaseConnection?.auth).toMatchObject({ canOrder: false });
  await db
    .updateTable("access_grant")
    .set({
      valid_from: new Date(clock.now().getTime() - 2000),
      expires_at: new Date(clock.now().getTime() - 1000),
    })
    .where("id", "=", grant.id)
    .execute();
  expect(await read(holder)).not.toHaveProperty("databaseConnection");
});

for (const reason of [
  "yandex_mdb_auth_method_mismatch",
  "account_missing",
  "yandex_mdb_user_conflict",
  "grant_not_active",
  "password_order_pending",
  "password_reissue_off",
  "mail_not_configured",
  "email_missing",
] as const) {
  test(`order commits audit before refusing ${reason}`, async () => {
    const db = database.appDb;
    const clock = new ManualClock("2026-01-01T00:00:00Z");
    const person = await db
      .insertInto("person")
      .values({
        login: `u-${reason}`,
        full_name: "User",
        email: reason === "email_missing" ? null : `${reason}@example.com`,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const system = await db
      .insertInto("target_system")
      .values({ code: `db-${reason}`, name: "Database", connector_type: "postgres", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    const entitlement = await db
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: "read",
        name: "Read",
        external_ref: JSON.stringify({ object: "read" }),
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
        valid_from:
          reason === "grant_not_active" ? new Date(clock.now().getTime() + 1000) : clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const config = loadConfig(
      { DOPUSK_ENV: "test" },
      {
        yaml: JSON.stringify({
          app: { baseUrl: "https://dopusk.example.com" },
          auth: {
            identitySystem: `db-${reason}`,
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
          systems: [
            {
              code: `db-${reason}`,
              name: "Database",
              type: "postgres",
              connection: {
                accounts: "jit",
                roles: ["app_ro"],
                auth: {
                  provider: "yandex_mdb",
                  clusterId: "cluster1",
                  method: reason === "yandex_mdb_auth_method_mismatch" ? "iam" : "password",
                  ...(reason === "password_reissue_off" ? { reissue: "once" } : {}),
                },
              },
            },
          ],
        }),
      },
    );
    if (reason !== "yandex_mdb_auth_method_mismatch" && reason !== "account_missing") {
      const account = await db
        .insertInto("external_account")
        .values({ system_id: system.id, person_id: person.id, external_id: `account-${reason}` })
        .returning("id")
        .executeTakeFirstOrThrow();
      if (reason !== "yandex_mdb_user_conflict") {
        await db
          .insertInto("yandex_mdb_password_state")
          .values({
            external_account_id: account.id,
            cluster_id: `cluster-${reason}`,
            name: `account-${reason}`,
            role_oid: 12345,
            access_period: 1,
          })
          .execute();
      }
      if (reason === "password_order_pending" || reason === "password_reissue_off") {
        const task = await db
          .insertInto("outbox_task")
          .values({
            operation: "issue_database_password",
            grant_id: grant.id,
            idempotency_key: `task-${reason}`,
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        await db
          .insertInto("database_password_order")
          .values({
            external_account_id: account.id,
            person_id: person.id,
            grant_id: grant.id,
            task_id: task.id,
            access_period: 1,
            ordered_at: clock.now(),
            issued_at: reason === "password_reissue_off" ? clock.now() : null,
            delivered_at: reason === "password_reissue_off" ? clock.now() : null,
            reason: "password_first",
          })
          .execute();
      }
    }
    const actor: Actor = {
      kind: "user",
      userId: "user",
      personId: Number(person.id),
      login: `u-${reason}`,
      role: "user",
    };
    await expect(
      requestDatabasePassword(
        db,
        actor,
        Number(grant.id),
        { recipientKey: Buffer.alloc(1216).toString("base64url") },
        {
          systems: config.systems,
          clock,
          emailEnabled: reason !== "mail_not_configured",
          outbox: {
            enqueue: async () => {
              throw new Error("Unexpected enqueue");
            },
          },
        },
      ),
    ).rejects.toMatchObject({ code: "conflict", details: { reason } });
    const event = await db
      .selectFrom("audit_event")
      .select(["action", "details"])
      .where("object_id", "=", grant.id)
      .where("action", "=", "database_password.refused")
      .executeTakeFirstOrThrow();
    expect(event.details).toMatchObject({
      reason,
      grantId: Number(grant.id),
      systemCode: `db-${reason}`,
    });
  });
}

test("only the holder can claim once and a new access period permits a new order", async () => {
  const db = database.appDb;
  const clock = new ManualClock("2026-01-01T00:00:00Z");
  await migratePgBoss(database.url);
  await grantAppRolePrivileges(database.ownerDb);
  const boss = createApiBoss(database.appUrl);
  await boss.start();
  try {
    const person = await db
      .insertInto("person")
      .values({ login: "pickup-user", full_name: "User", email: "pickup-user@example.com" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const other = await db
      .insertInto("person")
      .values({ login: "pickup-other", full_name: "Other" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const system = await db
      .insertInto("target_system")
      .values({ code: "pickup-db", name: "Database", connector_type: "postgres", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    const entitlement = await db
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: "read",
        name: "Read",
        external_ref: JSON.stringify({ object: "read" }),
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
    const account = await db
      .insertInto("external_account")
      .values({ system_id: system.id, person_id: person.id, external_id: "dopusk_pickup" })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("yandex_mdb_password_state")
      .values({
        external_account_id: account.id,
        cluster_id: "pickup-cluster",
        name: "dopusk_pickup",
        role_oid: 12345,
        access_period: 1,
      })
      .execute();
    const task = await db
      .insertInto("outbox_task")
      .values({
        operation: "issue_database_password",
        grant_id: grant.id,
        idempotency_key: "pickup-task",
        status: "done",
        finished_at: clock.now(),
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
    const config = loadConfig(
      { DOPUSK_ENV: "test" },
      {
        yaml: JSON.stringify({
          app: { baseUrl: "https://dopusk.example.com" },
          auth: {
            identitySystem: "pickup-db",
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
          systems: [
            {
              code: "pickup-db",
              name: "Database",
              type: "postgres",
              connection: {
                accounts: "jit",
                roles: ["app_ro"],
                auth: {
                  provider: "yandex_mdb",
                  clusterId: "pickup-cluster",
                  method: "password",
                  reissue: "once",
                },
              },
            },
          ],
        }),
      },
    );
    const holder: Actor = {
      kind: "user",
      userId: "holder",
      personId: Number(person.id),
      login: "pickup-user",
      role: "user",
    };
    const foreign: Actor = {
      kind: "user",
      userId: "admin",
      personId: Number(other.id),
      login: "pickup-other",
      role: "admin",
    };
    const options = { systems: config.systems, clock, emailEnabled: true };
    await expect(
      pickupDatabasePassword(db, foreign, Number(order.id), options),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      requestDatabasePassword(
        db,
        foreign,
        Number(grant.id),
        { recipientKey: Buffer.alloc(1216).toString("base64url") },
        { ...options, outbox: createOutbox({ boss }) },
      ),
    ).rejects.toMatchObject({ code: "not_found" });
    const claims = await Promise.allSettled([
      pickupDatabasePassword(db, holder, Number(order.id), options),
      pickupDatabasePassword(db, holder, Number(order.id), options),
    ]);
    expect(claims.filter((claim) => claim.status === "fulfilled")).toHaveLength(1);
    expect(claims.filter((claim) => claim.status === "rejected")).toHaveLength(1);
    const successfulClaim = claims.find((claim) => claim.status === "fulfilled");
    expect(successfulClaim?.value).toEqual({ sealed: Buffer.alloc(1150, 3).toString("base64url") });
    const failedClaim = claims.find((claim) => claim.status === "rejected");
    expect(failedClaim?.reason).toMatchObject({ code: "not_found" });
    const delivered = await db
      .selectFrom("database_password_order")
      .select("delivered_at")
      .where("id", "=", order.id)
      .executeTakeFirstOrThrow();
    expect(delivered.delivered_at).toEqual(clock.now());
    await expect(
      requestDatabasePassword(
        db,
        holder,
        Number(grant.id),
        { recipientKey: Buffer.alloc(1216).toString("base64url") },
        { ...options, outbox: createOutbox({ boss }) },
      ),
    ).rejects.toMatchObject({ code: "conflict", details: { reason: "password_reissue_off" } });
    await db
      .updateTable("yandex_mdb_password_state")
      .set({ access_period: 2 })
      .where("external_account_id", "=", account.id)
      .execute();
    const next = await requestDatabasePassword(
      db,
      holder,
      Number(grant.id),
      { recipientKey: Buffer.alloc(1216).toString("base64url") },
      { ...options, outbox: createOutbox({ boss }) },
    );
    expect(next.taskId).toBeGreaterThan(0);
    const secondEntitlement = await db
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: "write",
        name: "Write",
        external_ref: JSON.stringify({ object: "write" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const secondGrant = await db
      .insertInto("access_grant")
      .values({
        person_id: person.id,
        entitlement_id: secondEntitlement.id,
        origin: "import",
        status: "active",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await expect(
      requestDatabasePassword(
        db,
        holder,
        Number(secondGrant.id),
        { recipientKey: Buffer.alloc(1216).toString("base64url") },
        { ...options, outbox: createOutbox({ boss }) },
      ),
    ).rejects.toMatchObject({ code: "conflict", details: { reason: "password_order_pending" } });
    const expiredOrder = await db
      .selectFrom("database_password_order")
      .select("id")
      .where("task_id", "=", String(next.taskId))
      .executeTakeFirstOrThrow();
    await db
      .updateTable("database_password_order")
      .set({ issued_at: clock.now() })
      .where("id", "=", expiredOrder.id)
      .execute();
    await db
      .insertInto("database_password_pickup")
      .values({
        order_id: expiredOrder.id,
        owner_person_id: person.id,
        sealed: Buffer.alloc(1150, 3),
        expires_at: clock.now(),
      })
      .execute();
    await expect(
      pickupDatabasePassword(db, holder, Number(expiredOrder.id), options),
    ).rejects.toMatchObject({ code: "not_found" });
    const replacement = await requestDatabasePassword(
      db,
      holder,
      Number(secondGrant.id),
      { recipientKey: Buffer.alloc(1216).toString("base64url") },
      { ...options, outbox: createOutbox({ boss }) },
    );
    expect(replacement.taskId).toBeGreaterThan(0);
    const lostOrder = await db
      .selectFrom("database_password_order")
      .select("id")
      .where("task_id", "=", String(replacement.taskId))
      .executeTakeFirstOrThrow();
    await db
      .updateTable("database_password_order")
      .set({ issued_at: clock.now() })
      .where("id", "=", lostOrder.id)
      .execute();
    const afterFailover = await requestDatabasePassword(
      db,
      holder,
      Number(grant.id),
      { recipientKey: Buffer.alloc(1216).toString("base64url") },
      { ...options, outbox: createOutbox({ boss }) },
    );
    expect(afterFailover.taskId).toBeGreaterThan(0);
    await db
      .updateTable("database_password_order")
      .set({ closed_at: clock.now() })
      .where("task_id", "=", String(afterFailover.taskId))
      .execute();
    const orders = await Promise.allSettled([
      requestDatabasePassword(
        db,
        holder,
        Number(grant.id),
        { recipientKey: Buffer.alloc(1216).toString("base64url") },
        { ...options, outbox: createOutbox({ boss }) },
      ),
      requestDatabasePassword(
        db,
        holder,
        Number(secondGrant.id),
        { recipientKey: Buffer.alloc(1216).toString("base64url") },
        { ...options, outbox: createOutbox({ boss }) },
      ),
    ]);
    expect(orders.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    const failedOrder = orders.find((item) => item.status === "rejected");
    expect(failedOrder?.reason).toMatchObject({
      code: "conflict",
      details: { reason: "password_order_pending" },
    });
    await db
      .updateTable("database_password_order")
      .set({ closed_at: clock.now() })
      .where("external_account_id", "=", account.id)
      .where("closed_at", "is", null)
      .where("delivered_at", "is", null)
      .execute();
    await db
      .updateTable("database_password_order")
      .set({ access_period: 2 })
      .where("id", "=", order.id)
      .execute();
    const repeatableSystems = config.systems.map((system) =>
      system.code === "pickup-db"
        ? {
            ...system,
            connection: {
              accounts: "jit",
              roles: ["app_ro"],
              auth: {
                provider: "yandex_mdb",
                clusterId: "pickup-cluster",
                method: "password",
                reissue: "repeatable",
              },
            },
          }
        : system,
    );
    const repeated = await requestDatabasePassword(
      db,
      holder,
      Number(grant.id),
      { recipientKey: Buffer.alloc(1216).toString("base64url") },
      { ...options, systems: repeatableSystems, outbox: createOutbox({ boss }) },
    );
    expect(repeated.taskId).toBeGreaterThan(0);
    clock.advanceBy(1000);
    await db
      .updateTable("access_grant")
      .set({ expires_at: clock.now() })
      .where("id", "=", grant.id)
      .execute();
    const afterExpiry = await requestDatabasePassword(
      db,
      holder,
      Number(secondGrant.id),
      { recipientKey: Buffer.alloc(1216).toString("base64url") },
      { ...options, systems: repeatableSystems, outbox: createOutbox({ boss }) },
    );
    expect(afterExpiry.taskId).toBeGreaterThan(0);
    const closed = await db
      .selectFrom("database_password_order")
      .select("closed_at")
      .where("task_id", "=", String(repeated.taskId))
      .executeTakeFirstOrThrow();
    expect(closed.closed_at).toEqual(clock.now());
  } finally {
    await boss.stop();
  }
});
