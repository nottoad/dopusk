import { afterAll, beforeAll, expect, test } from "bun:test";
import { loadConfig } from "@dopusk/config";
import {
  createOutbox,
  createOutboxRegistry,
  mergePersons,
  pickupDatabasePassword,
  requestDatabasePassword,
} from "@dopusk/core";
import { createApiBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createNotifier } from "@dopusk/notify";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { registerResolveDriftHandler } from "../src/handlers/resolve-drift";

let database: TestDatabase;
let boss: PgBoss;
const clock = new ManualClock("2026-01-01T00:00:00Z");
const config = loadConfig(
  { DOPUSK_ENV: "test" },
  {
    yaml: JSON.stringify({
      app: { baseUrl: "https://dopusk.example.com" },
      auth: {
        identitySystem: "db-locks",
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
          code: "db-locks",
          name: "Database",
          type: "postgres",
          connection: {
            accounts: "jit",
            roles: ["app_ro"],
            auth: { provider: "yandex_mdb", clusterId: "locks-cluster", method: "password" },
          },
        },
      ],
    }),
  },
);

beforeAll(async () => {
  database = await createTestDatabase();
  await migratePgBoss(database.url);
  await grantAppRolePrivileges(database.ownerDb);
  boss = createApiBoss(database.appUrl);
  await boss.start();
});
afterAll(async () => {
  await boss?.stop();
  await database?.stop();
});

async function waitForLockCount(count: number) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = await database.ownerPool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> pg_backend_pid()",
    );
    if ((result.rows[0]?.count ?? 0) >= count) return;
    await Bun.sleep(20);
  }
  throw new Error(`Expected ${count} waiting sessions`);
}

async function settleWithoutCycle(
  promises: [Promise<unknown> | undefined, Promise<unknown> | undefined],
) {
  let pending = true;
  let cycle = false;
  const settled = Promise.allSettled(promises).finally(() => {
    pending = false;
  });
  for (let attempt = 0; pending && attempt < 400; attempt += 1) {
    const result = await database.ownerPool.query<{ cycle: boolean }>(
      "SELECT EXISTS (SELECT 1 FROM pg_stat_activity AS a CROSS JOIN LATERAL unnest(pg_blocking_pids(a.pid)) AS b(pid) WHERE a.datname = current_database() AND a.pid = ANY(pg_blocking_pids(b.pid))) AS cycle",
    );
    cycle ||= result.rows[0]?.cycle === true;
    if (pending) await Bun.sleep(10);
  }
  if (pending) throw new Error("Concurrent operations did not finish within the lock check");
  const results = await settled;
  expect(cycle).toBe(false);
  return results;
}

async function fixture(label: string) {
  const db = database.appDb;
  const person = await db
    .insertInto("person")
    .values({ login: `holder-${label}`, full_name: "Holder", email: `${label}@example.com` })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await db
    .selectFrom("target_system")
    .select("id")
    .where("code", "=", "db-locks")
    .executeTakeFirstOrThrow();
  const account = await db
    .insertInto("external_account")
    .values({ system_id: system.id, person_id: person.id, external_id: `dopusk_${label}` })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await db
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: `read-${label}`,
      name: "Read",
      external_ref: JSON.stringify({ object: `app_ro_${label.replaceAll("-", "_")}` }),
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
      cluster_id: "locks-cluster",
      name: `dopusk_${label}`,
      role_oid: 12345,
      access_period: 1,
    })
    .execute();
  const holder = {
    kind: "user" as const,
    userId: label,
    personId: Number(person.id),
    login: `holder-${label}`,
    role: "user" as const,
  };
  return { person, system, account, entitlement, grant, holder };
}

test("an order and a queued extra-membership resolution finish in either arrival order", async () => {
  const db = database.appDb;
  await db
    .insertInto("target_system")
    .values({ code: "db-locks", name: "Database", connector_type: "postgres", mark: 0 })
    .execute();
  const row = await fixture("drift");
  const run = await db
    .insertInto("reconcile_run")
    .values({ system_id: row.system.id, ceiling: "enforce" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const handler = registerResolveDriftHandler(createOutboxRegistry(), {
    config,
    resolveConnector: () => {
      throw new Error("An active grant must prevent connector work");
    },
    notifier: createNotifier({ boss, config, outboxConfig: config.outbox }),
  }).getInternal("resolve_drift");
  if (!handler) throw new Error("Missing resolve_drift handler");
  const ctx = {
    db,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 2,
  };
  for (const first of ["drift", "order"] as const) {
    const drift = await db
      .insertInto("drift_event")
      .values({
        run_id: run.id,
        kind: "extra",
        entitlement_id: row.entitlement.id,
        external_account_id: row.account.id,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const task = await db
      .insertInto("outbox_task")
      .values({
        operation: "resolve_drift",
        drift_event_id: drift.id,
        requested_by: row.person.id,
        idempotency_key: `drift-${first}`,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const blocker = await database.appPool.connect();
    let released = false;
    let driftResult: Promise<unknown> | undefined;
    let orderResult: Promise<unknown> | undefined;
    const resolve = () => handler.execute(task, ctx);
    const order = () =>
      requestDatabasePassword(
        db,
        row.holder,
        Number(row.grant.id),
        { recipientKey: Buffer.alloc(1216).toString("base64url") },
        { clock, systems: config.systems, emailEnabled: true, outbox: createOutbox({ boss }) },
      );
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT id FROM access_grant WHERE id = $1 FOR UPDATE", [row.grant.id]);
      if (first === "drift") driftResult = resolve();
      else orderResult = order();
      await waitForLockCount(1);
      if (first === "drift") orderResult = order();
      else driftResult = resolve();
      await waitForLockCount(2);
      await blocker.query("COMMIT");
      released = true;
    } finally {
      if (!released) await blocker.query("ROLLBACK").catch(() => {});
      blocker.release();
    }
    const [resolved, ordered] = await settleWithoutCycle([driftResult, orderResult]);
    if (resolved.status === "rejected") throw resolved.reason;
    if (ordered.status === "rejected") throw ordered.reason;
    expect(resolved.status).toBe("fulfilled");
    expect(ordered.status).toBe("fulfilled");
    await db
      .updateTable("database_password_order")
      .set({ closed_at: clock.now() })
      .where("grant_id", "=", row.grant.id)
      .where("closed_at", "is", null)
      .execute();
  }
});

test("merge and pickup finish in either arrival order", async () => {
  const db = database.appDb;
  const adminPerson = await db
    .insertInto("person")
    .values({ login: "merge-lock-admin", full_name: "Admin" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const admin = {
    kind: "user" as const,
    userId: "admin",
    personId: Number(adminPerson.id),
    login: "merge-lock-admin",
    role: "admin" as const,
  };
  for (const first of ["merge", "pickup"] as const) {
    const row = await fixture(`merge-${first}`);
    const kept = await db
      .insertInto("person")
      .values({ login: `kept-${first}`, full_name: "Kept" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const task = await db
      .insertInto("outbox_task")
      .values({
        operation: "issue_database_password",
        grant_id: row.grant.id,
        idempotency_key: `pickup-${first}`,
        status: "done",
        finished_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const order = await db
      .insertInto("database_password_order")
      .values({
        external_account_id: row.account.id,
        person_id: row.person.id,
        grant_id: row.grant.id,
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
        owner_person_id: row.person.id,
        sealed: Buffer.alloc(1150, 3),
        expires_at: new Date(clock.now().getTime() + 60_000),
      })
      .execute();
    const blocker = await database.appPool.connect();
    let released = false;
    let mergeResult: Promise<unknown> | undefined;
    let pickupResult: Promise<unknown> | undefined;
    const merge = () =>
      mergePersons(db, admin, Number(kept.id), Number(row.person.id), {
        clock,
        connectorSchemas: {},
        signInSystems: ["idp"],
      });
    const pickup = () =>
      pickupDatabasePassword(db, row.holder, Number(order.id), { clock, systems: config.systems });
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT id FROM external_account WHERE id = $1 FOR UPDATE", [
        row.account.id,
      ]);
      if (first === "merge") mergeResult = merge();
      else pickupResult = pickup();
      await waitForLockCount(1);
      if (first === "merge") pickupResult = pickup();
      else mergeResult = merge();
      await waitForLockCount(2);
      await blocker.query("COMMIT");
      released = true;
    } finally {
      if (!released) await blocker.query("ROLLBACK").catch(() => {});
      blocker.release();
    }
    const [merged, claimed] = await settleWithoutCycle([mergeResult, pickupResult]);
    expect(merged.status).toBe("fulfilled");
    expect(claimed.status).toBe(first === "merge" ? "rejected" : "fulfilled");
    if (claimed.status === "rejected") expect(claimed.reason).toMatchObject({ code: "not_found" });
  }
});
