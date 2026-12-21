import { afterAll, beforeAll, expect, test } from "bun:test";
import { loadConfig } from "@dopusk/config";
import type { PasswordIssuanceConnector } from "@dopusk/connector-postgres";
import { createPostgresConnectorSchema } from "@dopusk/connector-postgres/schema";
import {
  createOutbox,
  createOutboxRegistry,
  expireGrants,
  mergePersons,
  offboardPerson,
  pickupDatabasePassword,
  requestDatabasePassword,
  revokeGrant,
} from "@dopusk/core";
import { createApiBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createNotifier } from "@dopusk/notify";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { registerDatabasePasswordHandler } from "../src/handlers/database-password";
import { createExpirySchedule } from "../src/handlers/expiry";
import { registerGrantHandlers } from "../src/handlers/grants";
import { registerResolveDriftHandler } from "../src/handlers/resolve-drift";

type KemSubtle = SubtleCrypto & {
  generateKey(
    algorithm: "ML-KEM-768",
    extractable: false,
    usages: ["decapsulateBits"],
  ): Promise<CryptoKeyPair>;
  exportKey(format: "raw-public", key: CryptoKey): Promise<ArrayBuffer>;
};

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
      notify: {
        email: { enabled: true, from: "dopusk@example.com", smtp: { host: "smtp.example.com" } },
      },
    }),
  },
);

beforeAll(async () => {
  database = await createTestDatabase();
  await migratePgBoss(database.url);
  await grantAppRolePrivileges(database.ownerDb);
  boss = createApiBoss(database.appUrl);
  await boss.start();
  await database.appDb
    .insertInto("target_system")
    .values({ code: "db-locks", name: "Database", connector_type: "postgres", mark: 0 })
    .execute();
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

async function fixture(
  label: string,
  terms: { status?: "active" | "pending"; expiresAt?: Date; mode?: "observe" | "off" } = {},
) {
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
      ...(terms.mode ? { reconcile_mode: terms.mode } : {}),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const grant = await db
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: entitlement.id,
      origin: "import",
      status: terms.status ?? "active",
      valid_from: clock.now(),
      expires_at: terms.expiresAt ?? null,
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

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function recipientKey(): Promise<string> {
  const subtle = crypto.subtle as KemSubtle;
  const mlKem = await subtle.generateKey("ML-KEM-768", false, ["decapsulateBits"]);
  const x25519 = await crypto.subtle.generateKey("X25519", false, ["deriveBits"]);
  const ml = new Uint8Array(await subtle.exportKey("raw-public", mlKem.publicKey));
  const x = new Uint8Array(await subtle.exportKey("raw", x25519.publicKey));
  return Buffer.concat([ml, x]).toString("base64url");
}

function gate() {
  let open: () => void = () => {};
  let enter: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  return {
    entered,
    open,
    pass: async () => {
      enter();
      await opened;
    },
  };
}

async function passwordOrder(
  row: Fixture,
  label: string,
  grantId: string,
  input: { issued: boolean; recipientKey?: string },
) {
  const db = database.appDb;
  const task = await db
    .insertInto("outbox_task")
    .values({
      operation: "issue_database_password",
      grant_id: grantId,
      requested_by: row.person.id,
      idempotency_key: `password-${label}`,
      ...(input.recipientKey
        ? { payload: JSON.stringify({ recipientKey: input.recipientKey }) }
        : {}),
      ...(input.issued ? { status: "done" as const, finished_at: clock.now() } : {}),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const order = await db
    .insertInto("database_password_order")
    .values({
      external_account_id: row.account.id,
      person_id: row.person.id,
      grant_id: grantId,
      task_id: task.id,
      access_period: 1,
      ordered_at: clock.now(),
      issued_at: input.issued ? clock.now() : null,
      reason: "password_first",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  if (input.issued)
    await db
      .insertInto("database_password_pickup")
      .values({
        order_id: order.id,
        owner_person_id: row.person.id,
        sealed: Buffer.alloc(1150, 3),
        expires_at: new Date(clock.now().getTime() + 60_000),
      })
      .execute();
  return { task, order };
}

function stubConnector(hooks: {
  grant?: () => Promise<void>;
  revoke?: () => Promise<void>;
  afterWrite?: () => Promise<void>;
  accountId?: string;
}): PasswordIssuanceConnector {
  const connection = config.systems[0]?.connection ?? {};
  return {
    describe: () => createPostgresConnectorSchema(connection),
    check: async () => ({ reachable: true, warnings: [], missingPermissions: [] }),
    listObjects: async () => [],
    listMembers: async () => [],
    grant: async () => {
      await hooks.grant?.();
      return { result: "changed" };
    },
    revoke: async () => {
      await hooks.revoke?.();
      return { result: "changed" };
    },
    ensurePasswordAccount: async () => {
      throw new Error("Unexpected ensure");
    },
    issuePassword: async ({ beforeWrite, onPasswordGenerated }) => {
      const refusal = await beforeWrite();
      if (refusal) return { refused: refusal };
      const password = "FixturePassword0123456789abcdefgh";
      const writeKey = crypto.randomUUID();
      onPasswordGenerated(password);
      await database.appDb
        .updateTable("yandex_mdb_password_state")
        .set({
          write_key: writeKey,
          write_kind: "issue",
          write_outcome: "succeeded",
          operation_id: "fixture-operation",
        })
        .where("external_account_id", "=", hooks.accountId ?? "0")
        .execute();
      await hooks.afterWrite?.();
      return { password, writeKey };
    },
  };
}

function handlerContext() {
  return {
    db: database.appDb,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 2,
  };
}

function syncGrantHandler(connector: PasswordIssuanceConnector) {
  const handler = registerGrantHandlers(createOutboxRegistry(), {
    config,
    boss,
    resolveConnector: () => connector,
    onSecretRejected: async () => {},
  }).getInternal("sync_grant");
  if (!handler) throw new Error("Missing sync_grant handler");
  return handler;
}

function issueHandler(connector: PasswordIssuanceConnector) {
  const registry = createOutboxRegistry();
  registerDatabasePasswordHandler(registry, {
    config,
    notifier: createNotifier({ boss, config }),
    resolveConnector: () => connector,
    onSecretRejected: async () => {},
  });
  const handler = registry.getInternal("issue_database_password");
  if (!handler) throw new Error("Missing issue_database_password handler");
  return handler;
}

function runExpiry() {
  return createExpirySchedule({ config, boss }).handler({
    db: database.appDb,
    clock,
    signal: new AbortController().signal,
  });
}

async function adminActor(label: string) {
  const row = await database.appDb
    .insertInto("person")
    .values({ login: `admin-${label}`, full_name: "Admin" })
    .returning("id")
    .executeTakeFirstOrThrow();
  return {
    kind: "user" as const,
    userId: `admin-${label}`,
    personId: Number(row.id),
    login: `admin-${label}`,
    role: "admin" as const,
  };
}

async function revokeAndQueueSync(row: Fixture, label: string) {
  await revokeGrant(
    database.appDb,
    await adminActor(label),
    Number(row.grant.id),
    { comment: "Access ended" },
    { clock, outbox: createOutbox({ boss }), systems: config.systems, notify: async () => {} },
  );
  return database.appDb
    .selectFrom("outbox_task")
    .selectAll()
    .where("operation", "=", "sync_grant")
    .where("grant_id", "=", row.grant.id)
    .where("status", "=", "queued")
    .executeTakeFirstOrThrow();
}

async function holdRow(sql: string, id: string) {
  const blocker = await database.appPool.connect();
  await blocker.query("BEGIN");
  await blocker.query(sql, [id]);
  let released = false;
  return {
    release: async () => {
      if (released) return;
      released = true;
      try {
        await blocker.query("COMMIT");
      } finally {
        blocker.release();
      }
    },
  };
}

function orderPassword(row: Fixture, grantId: string) {
  return requestDatabasePassword(
    database.appDb,
    row.holder,
    Number(grantId),
    { recipientKey: Buffer.alloc(1216).toString("base64url") },
    { clock, systems: config.systems, emailEnabled: true, outbox: createOutbox({ boss }) },
  );
}

function claimPassword(row: Fixture, orderId: string) {
  return pickupDatabasePassword(database.appDb, row.holder, Number(orderId), {
    clock,
    systems: config.systems,
  });
}

test("an order and a queued extra-membership resolution finish in either arrival order", async () => {
  const db = database.appDb;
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

test("a pickup and a sync_grant revocation of its grant finish without a lock cycle", async () => {
  const row = await fixture("sync-pickup");
  const issued = await passwordOrder(row, "sync-pickup", row.grant.id, { issued: true });
  const task = await revokeAndQueueSync(row, "sync-pickup");
  const revoke = gate();
  const synced = syncGrantHandler(stubConnector({ revoke: revoke.pass })).execute(
    task,
    handlerContext(),
  );
  let blocker: Awaited<ReturnType<typeof holdRow>> | undefined;
  let claimed: Promise<unknown> | undefined;
  try {
    await revoke.entered;
    blocker = await holdRow("SELECT id FROM access_grant WHERE id = $1 FOR UPDATE", row.grant.id);
    revoke.open();
    await waitForLockCount(1);
    claimed = claimPassword(row, issued.order.id);
    await waitForLockCount(2);
  } finally {
    revoke.open();
    await blocker?.release();
  }
  const [sync, claim] = await settleWithoutCycle([synced, claimed]);
  expect(sync).toMatchObject({ status: "fulfilled", value: { status: "revoked" } });
  expect(claim).toMatchObject({ status: "rejected", reason: { code: "not_found" } });
});

for (const mode of ["observe", "off"] as const) {
  test(`a pickup and expiry in ${mode} finish without a lock cycle`, async () => {
    const label = `expiry-pickup-${mode}`;
    const row = await fixture(label, { expiresAt: new Date(clock.now().getTime() + 1000), mode });
    const issued = await passwordOrder(row, label, row.grant.id, { issued: true });
    clock.advanceBy(2000);
    const blocker = await holdRow(
      "SELECT id FROM database_password_order WHERE id = $1 FOR UPDATE",
      issued.order.id,
    );
    let expired: Promise<unknown> | undefined;
    let claimed: Promise<unknown> | undefined;
    try {
      expired = runExpiry();
      await waitForLockCount(1);
      claimed = claimPassword(row, issued.order.id);
      await waitForLockCount(2);
    } finally {
      await blocker.release();
    }
    const [expiry, claim] = await settleWithoutCycle([expired, claimed]);
    expect(expiry.status).toBe("fulfilled");
    expect(claim).toMatchObject({ status: "rejected", reason: { code: "not_found" } });
    const grant = await database.appDb
      .selectFrom("access_grant")
      .select("status")
      .where("id", "=", row.grant.id)
      .executeTakeFirstOrThrow();
    expect(grant.status).toBe("revoked");
  });

  test(`an order through another grant and expiry in ${mode} of the ordering grant finish without a lock cycle`, async () => {
    const db = database.appDb;
    const label = `expiry-order-${mode}`;
    const row = await fixture(label, { expiresAt: new Date(clock.now().getTime() + 1000), mode });
    const other = await db
      .insertInto("entitlement")
      .values({
        system_id: row.system.id,
        code: `write-${label}`,
        name: "Write",
        external_ref: JSON.stringify({ object: `app_rw_${label.replaceAll("-", "_")}` }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const keeping = await db
      .insertInto("access_grant")
      .values({
        person_id: row.person.id,
        entitlement_id: other.id,
        origin: "import",
        status: "active",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const pending = await passwordOrder(row, label, row.grant.id, { issued: false });
    clock.advanceBy(2000);
    const blocker = await holdRow(
      "SELECT external_account_id FROM yandex_mdb_password_state WHERE external_account_id = $1 FOR UPDATE",
      row.account.id,
    );
    let ordered: Promise<unknown> | undefined;
    let expired: Promise<unknown> | undefined;
    try {
      ordered = orderPassword(row, keeping.id);
      await waitForLockCount(1);
      expired = runExpiry();
      await waitForLockCount(2);
    } finally {
      await blocker.release();
    }
    const [placed, expiry] = await settleWithoutCycle([ordered, expired]);
    expect(placed.status).toBe("fulfilled");
    expect(expiry.status).toBe("fulfilled");
    const orders = await db
      .selectFrom("database_password_order")
      .select(["id", "grant_id", "closed_at"])
      .where("external_account_id", "=", row.account.id)
      .orderBy("id")
      .execute();
    expect(orders).toMatchObject([
      { id: pending.order.id, closed_at: clock.now() },
      { grant_id: keeping.id, closed_at: null },
    ]);
  });
}

test("an order and the sync_grant activation of its grant finish without a lock cycle", async () => {
  const row = await fixture("sync-order", { status: "pending" });
  const task = await database.appDb.transaction().execute((trx) =>
    createOutbox({ boss }).enqueue(trx, {
      operation: "sync_grant",
      grantId: row.grant.id,
      grantStatus: "pending",
    }),
  );
  const queued = await database.appDb
    .selectFrom("outbox_task")
    .selectAll()
    .where("id", "=", task.id)
    .executeTakeFirstOrThrow();
  const granting = gate();
  const synced = syncGrantHandler(stubConnector({ grant: granting.pass })).execute(
    queued,
    handlerContext(),
  );
  let blocker: Awaited<ReturnType<typeof holdRow>> | undefined;
  let ordered: Promise<unknown> | undefined;
  let waitError: unknown;
  try {
    await granting.entered;
    blocker = await holdRow("SELECT id FROM access_grant WHERE id = $1 FOR UPDATE", row.grant.id);
    granting.open();
    await waitForLockCount(1);
    ordered = orderPassword(row, row.grant.id);
    await waitForLockCount(2);
  } catch (error) {
    waitError = error;
  } finally {
    granting.open();
    await blocker?.release();
  }
  const [sync, placed] = await settleWithoutCycle([synced, ordered]);
  if (waitError) throw waitError;
  expect(sync).toMatchObject({ status: "fulfilled", value: { status: "active" } });
  const orders = await database.appDb
    .selectFrom("database_password_order")
    .select("closed_at")
    .where("grant_id", "=", row.grant.id)
    .execute();
  if (placed.status === "fulfilled") {
    expect(orders.filter((order) => order.closed_at === null)).toHaveLength(1);
  } else {
    expect(placed.status).toBe("rejected");
    expect(placed.reason).toMatchObject({
      code: "conflict",
      details: { reason: "grant_not_active" },
    });
    expect(orders).toHaveLength(0);
  }
  const grant = await database.appDb
    .selectFrom("access_grant")
    .select("status")
    .where("id", "=", row.grant.id)
    .executeTakeFirstOrThrow();
  expect(grant.status).toBe("active");
});

for (const ending of ["revoke", "observe", "off"] as const) {
  test(`the issuance commit and a ${ending} ending of its grant finish without a lock cycle`, async () => {
    const label = `issue-${ending}`;
    const row = await fixture(
      label,
      ending === "revoke"
        ? {}
        : { expiresAt: new Date(clock.now().getTime() + 1000), mode: ending },
    );
    const issuing = await passwordOrder(row, label, row.grant.id, {
      issued: false,
      recipientKey: await recipientKey(),
    });
    const revoke = gate();
    let ended: Promise<unknown> | undefined;
    let blocker: Awaited<ReturnType<typeof holdRow>> | undefined;
    const connector = stubConnector({
      accountId: row.account.id,
      revoke: revoke.pass,
      afterWrite: async () => {
        if (ending === "revoke") {
          const task = await revokeAndQueueSync(row, label);
          ended = syncGrantHandler(connector).execute(task, handlerContext());
          await revoke.entered;
          blocker = await holdRow(
            "SELECT id FROM access_grant WHERE id = $1 FOR UPDATE",
            row.grant.id,
          );
          revoke.open();
          await waitForLockCount(1);
          return;
        }
        clock.advanceBy(2000);
        blocker = await holdRow(
          "SELECT id FROM database_password_order WHERE id = $1 FOR UPDATE",
          issuing.order.id,
        );
        ended = runExpiry();
        await waitForLockCount(1);
      },
    });
    const issued = issueHandler(connector).execute(issuing.task, handlerContext());
    try {
      await waitForLockCount(2);
    } finally {
      revoke.open();
      await blocker?.release();
    }
    const [issue, end] = await settleWithoutCycle([issued, ended]);
    expect(issue).toMatchObject({
      status: "rejected",
      reason: { kind: "permanent", code: "grant_not_active" },
    });
    expect(end.status).toBe("fulfilled");
    expect(
      await database.appDb
        .selectFrom("database_password_pickup")
        .select("order_id")
        .where("order_id", "=", issuing.order.id)
        .execute(),
    ).toHaveLength(0);
  });
}

test("a pickup and a queued extra-membership resolution finish in either arrival order", async () => {
  const db = database.appDb;
  const row = await fixture("drift-pickup");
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
  for (const first of ["drift", "pickup"] as const) {
    const issued = await passwordOrder(row, `drift-pickup-${first}`, row.grant.id, {
      issued: true,
    });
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
        idempotency_key: `drift-pickup-${first}`,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const resolve = () => handler.execute(task, handlerContext());
    const claim = () => claimPassword(row, issued.order.id);
    const blocker = await holdRow(
      "SELECT id FROM access_grant WHERE id = $1 FOR UPDATE",
      row.grant.id,
    );
    let resolved: Promise<unknown> | undefined;
    let claimed: Promise<unknown> | undefined;
    try {
      if (first === "drift") resolved = resolve();
      else claimed = claim();
      await waitForLockCount(1);
      if (first === "drift") claimed = claim();
      else resolved = resolve();
      await waitForLockCount(2);
    } finally {
      await blocker.release();
    }
    const [resolution, delivery] = await settleWithoutCycle([resolved, claimed]);
    if (resolution.status === "rejected") throw resolution.reason;
    if (delivery.status === "rejected") throw delivery.reason;
    expect(delivery.value).toMatchObject({ sealed: expect.any(String) });
    const event = await db
      .selectFrom("drift_event")
      .select("resolved_at")
      .where("id", "=", drift.id)
      .executeTakeFirstOrThrow();
    expect(event.resolved_at).not.toBeNull();
  }
});

test("merge and order finish in either arrival order", async () => {
  const admin = await adminActor("merge-order");
  for (const first of ["merge", "order"] as const) {
    const row = await fixture(`merge-order-${first}`);
    const kept = await database.appDb
      .insertInto("person")
      .values({ login: `kept-order-${first}`, full_name: "Kept" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const merge = () =>
      mergePersons(database.appDb, admin, Number(kept.id), Number(row.person.id), {
        clock,
        connectorSchemas: {},
        signInSystems: ["idp"],
      });
    const place = () => orderPassword(row, row.grant.id);
    const blocker = await holdRow(
      "SELECT id FROM external_account WHERE id = $1 FOR UPDATE",
      row.account.id,
    );
    let merged: Promise<unknown> | undefined;
    let ordered: Promise<unknown> | undefined;
    try {
      if (first === "merge") merged = merge();
      else ordered = place();
      await waitForLockCount(1);
      if (first === "merge") ordered = place();
      else merged = merge();
      await waitForLockCount(2);
    } finally {
      await blocker.release();
    }
    const [merging, placing] = await settleWithoutCycle([merged, ordered]);
    if (first === "merge") {
      expect(merging.status).toBe("fulfilled");
      expect(placing).toMatchObject({ status: "rejected", reason: { code: "not_found" } });
    } else {
      expect(placing.status).toBe("fulfilled");
      expect(merging).toMatchObject({
        status: "rejected",
        reason: {
          code: "conflict",
          details: { reason: "merge_blocked", blockers: [{ reason: "merge_in_progress" }] },
        },
      });
    }
  }
});

test("offboarding and enforce expiry of a grant with an open order finish without a lock cycle", async () => {
  const db = database.appDb;
  const row = await fixture("offboard-expiry", {
    expiresAt: new Date(clock.now().getTime() + 1000),
  });
  await db
    .updateTable("entitlement")
    .set({ reconcile_mode: "enforce" })
    .where("id", "=", row.entitlement.id)
    .execute();
  const pending = await passwordOrder(row, "offboard-expiry", row.grant.id, { issued: false });
  await db
    .insertInto("auth_user")
    .values({
      id: "offboard-expiry",
      name: "Holder",
      email: "offboard-expiry@example.com",
      person_id: row.person.id,
      locale: "en",
    })
    .execute();
  await db
    .insertInto("auth_session")
    .values({
      id: "offboard-expiry",
      user_id: "offboard-expiry",
      token: "offboard-expiry",
      expires_at: new Date(clock.now().getTime() + 3_600_000),
    })
    .execute();
  clock.advanceBy(2000);
  const admin = await adminActor("offboard-expiry");
  const outbox = createOutbox({ boss });
  const blocker = await holdRow(
    "SELECT id FROM auth_session WHERE user_id = $1 FOR UPDATE",
    "offboard-expiry",
  );
  let offboarded: Promise<unknown> | undefined;
  let expired: Promise<unknown> | undefined;
  try {
    offboarded = offboardPerson(
      db,
      admin,
      Number(row.person.id),
      { justification: "Contract ended" },
      { clock, outbox, connectorSchemas: {} },
    );
    await waitForLockCount(1);
    expired = expireGrants(db, {
      clock,
      outbox,
      reconcileConfig: { systems: [{ code: "db-locks", reconcileCeiling: "enforce" }] },
    });
    await Promise.race([waitForLockCount(2).catch(() => {}), expired.catch(() => {})]);
  } finally {
    await blocker.release();
  }
  const [offboarding, expiry] = await settleWithoutCycle([offboarded, expired]);
  expect(offboarding.status).toBe("fulfilled");
  expect(expiry.status).toBe("fulfilled");
  const order = await db
    .selectFrom("database_password_order")
    .select("closed_at")
    .where("id", "=", pending.order.id)
    .executeTakeFirstOrThrow();
  expect(order.closed_at).not.toBeNull();
});
