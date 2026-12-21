import { afterAll, beforeAll, expect, test } from "bun:test";
import { createApiBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { transitionExpiredGrant } from "../../src/grants/expiry";
import { createOutbox } from "../../src/outbox";
import { passwordRecoveryTargets, runSystemReconcile } from "../../src/reconcile";

let tdb: TestDatabase;
let boss: PgBoss;
const clock = new ManualClock("2026-10-01T10:00:00Z");

beforeAll(async () => {
  tdb = await createTestDatabase();
  await migratePgBoss(tdb.url);
  await grantAppRolePrivileges(tdb.ownerDb);
  boss = createApiBoss(tdb.appUrl);
  boss.on("error", () => {});
  await boss.start();
}, 60_000);
afterAll(async () => {
  await boss?.stop().catch(() => {});
  await tdb?.stop();
});

test("deferred expiry waits for all modes and schedules recovery without membership", async () => {
  const db = tdb.appDb;
  const system = await db
    .insertInto("target_system")
    .values({ code: "password-recovery", name: "Recovery", connector_type: "postgres", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const person = await db
    .insertInto("person")
    .values({ login: "recovery", full_name: "Recovery" })
    .returning(["id", "login", "full_name"])
    .executeTakeFirstOrThrow();
  const account = await db
    .insertInto("external_account")
    .values({
      system_id: system.id,
      external_id: "dopusk_recovery",
      login: "dopusk_recovery",
      person_id: person.id,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const targets = await db
    .insertInto("entitlement")
    .values([
      {
        system_id: system.id,
        code: "role-a",
        name: "A",
        external_ref: { object: "role_a" },
        reconcile_mode: "observe",
      },
      {
        system_id: system.id,
        code: "role-b",
        name: "B",
        external_ref: { object: "role_b" },
        reconcile_mode: "enforce",
      },
    ])
    .returning(["id", "code", "name", "reconcile_mode"])
    .execute();
  const a = targets[0];
  const b = targets[1];
  if (!a || !b) throw new Error("missing entitlements");
  const grants = await db
    .insertInto("access_grant")
    .values([
      {
        person_id: person.id,
        entitlement_id: a.id,
        origin: "import",
        status: "active",
        valid_from: new Date(clock.now().getTime() - 60_000),
        expires_at: clock.now(),
      },
      {
        person_id: person.id,
        entitlement_id: b.id,
        origin: "import",
        status: "active",
        valid_from: clock.now(),
        expires_at: new Date(clock.now().getTime() + 60_000),
      },
    ])
    .returning(["id", "person_id"])
    .execute();
  const grantA = grants[0];
  const grantB = grants[1];
  if (!grantA || !grantB) throw new Error("missing grants");
  await db
    .insertInto("yandex_mdb_password_state")
    .values({
      external_account_id: account.id,
      cluster_id: "cluster",
      name: "dopusk_recovery",
      role_oid: 12345,
      access_period: 1,
      sessions_ended: false,
      write_key: crypto.randomUUID(),
      write_kind: "enable",
      write_login: true,
      write_outcome: "succeeded",
    })
    .execute();
  await db.transaction().execute((trx) =>
    transitionExpiredGrant(
      trx,
      {
        grant: grantA,
        entitlement: { ...a, system_code: "password-recovery", system_name: "Recovery" },
        person,
      },
      "observe",
      { now: clock.now(), clock },
    ),
  );
  const getTargets = (ceiling: "enforce" | "observe") =>
    db.transaction().execute((trx) =>
      passwordRecoveryTargets(trx, {
        accountId: account.id,
        systemId: system.id,
        ceiling,
        now: clock.now(),
      }),
    );
  expect(await getTargets("enforce")).toEqual([]);
  await db
    .updateTable("access_grant")
    .set({ status: "revoked", revoked_at: clock.now() })
    .where("id", "=", grantB.id)
    .execute();
  expect(await getTargets("enforce")).toEqual([]);
  await db
    .updateTable("entitlement")
    .set({ reconcile_mode: "enforce" })
    .where("id", "=", a.id)
    .execute();
  expect(await getTargets("observe")).toEqual([]);
  expect(await getTargets("enforce")).toEqual([{ object: "role_a" }]);
  const result = await runSystemReconcile(db, system.id, {
    clock,
    ceiling: "enforce",
    outbox: createOutbox({ boss }),
  });
  if (result.status === "failed") throw new Error(result.error);
  expect(result.status).toBe("done");
  const task = await db
    .selectFrom("outbox_task")
    .select(["operation", "payload"])
    .where("system_id", "=", system.id)
    .where("operation", "=", "remove_account_access")
    .executeTakeFirstOrThrow();
  expect(task.payload).toMatchObject({
    mdbEndRecovery: true,
    externalAccountId: Number(account.id),
  });
  await db
    .updateTable("entitlement")
    .set({ retired_at: clock.now() })
    .where("id", "=", a.id)
    .execute();
  expect(await getTargets("enforce")).toEqual([]);
  await db
    .updateTable("yandex_mdb_password_state")
    .set({ end_requested: true, end_role: null })
    .where("external_account_id", "=", account.id)
    .execute();
  expect(await getTargets("enforce")).toEqual([]);
  await db.updateTable("entitlement").set({ retired_at: null }).where("id", "=", a.id).execute();
  expect(await getTargets("enforce")).toEqual([{ object: "role_a" }]);
  await db
    .updateTable("entitlement")
    .set({ retired_at: clock.now() })
    .where("id", "=", a.id)
    .execute();
  await db
    .updateTable("yandex_mdb_password_state")
    .set({ end_requested: true, end_role: "role_b" })
    .where("external_account_id", "=", account.id)
    .execute();
  expect(await getTargets("enforce")).toEqual([{ object: "role_b" }]);
  await db
    .updateTable("yandex_mdb_password_state")
    .set({ role_oid: null })
    .where("external_account_id", "=", account.id)
    .execute();
  expect(await getTargets("enforce")).toEqual([]);
}, 60_000);

test("pending first enable expired in observe yields a recovery target while access_period 0 without pending enable does not", async () => {
  const db = tdb.appDb;
  const system = await db
    .insertInto("target_system")
    .values({
      code: "password-pending-enable",
      name: "Pending Enable",
      connector_type: "postgres",
      mark: 0,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const person = await db
    .insertInto("person")
    .values({ login: "pending-enable", full_name: "Pending Enable" })
    .returning(["id", "login", "full_name"])
    .executeTakeFirstOrThrow();
  const account = await db
    .insertInto("external_account")
    .values({
      system_id: system.id,
      external_id: "dopusk_pending_enable",
      login: "dopusk_pending_enable",
      person_id: person.id,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await db
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "role-pending",
      name: "Pending Role",
      external_ref: { object: "role_pending" },
      reconcile_mode: "enforce",
    })
    .returning(["id", "code", "name", "reconcile_mode"])
    .executeTakeFirstOrThrow();
  await db
    .insertInto("yandex_mdb_password_state")
    .values({
      external_account_id: account.id,
      cluster_id: "cluster-pending",
      name: "dopusk_pending_enable",
      role_oid: 22345,
      access_period: 0,
      deferred_entitlement_ids: [entitlement.id],
      sessions_ended: false,
    })
    .execute();

  const getTargets = (ceiling: "enforce" | "observe") =>
    db.transaction().execute((trx) =>
      passwordRecoveryTargets(trx, {
        accountId: account.id,
        systemId: system.id,
        ceiling,
        now: clock.now(),
      }),
    );

  expect(await getTargets("enforce")).toEqual([]);

  await db
    .updateTable("yandex_mdb_password_state")
    .set({
      write_key: crypto.randomUUID(),
      operation_id: "failed-enable",
      write_kind: "enable",
      write_login: true,
      write_outcome: "failed",
    })
    .where("external_account_id", "=", account.id)
    .execute();
  expect(await getTargets("enforce")).toEqual([]);

  await db
    .updateTable("entitlement")
    .set({ reconcile_mode: "observe" })
    .where("id", "=", entitlement.id)
    .execute();
  await db
    .updateTable("yandex_mdb_password_state")
    .set({
      deferred_entitlement_ids: [],
      write_key: crypto.randomUUID(),
      operation_id: "pending-enable",
      write_kind: "enable",
      write_login: true,
      write_outcome: "pending",
    })
    .where("external_account_id", "=", account.id)
    .execute();
  const grant = await db
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: entitlement.id,
      origin: "import",
      status: "active",
      valid_from: new Date(clock.now().getTime() - 60_000),
      expires_at: clock.now(),
    })
    .returning(["id", "person_id"])
    .executeTakeFirstOrThrow();

  await db.transaction().execute((trx) =>
    transitionExpiredGrant(
      trx,
      {
        grant,
        entitlement: {
          ...entitlement,
          reconcile_mode: "observe",
          system_code: "password-pending-enable",
          system_name: "Pending Enable",
        },
        person,
      },
      "observe",
      { now: clock.now(), clock },
    ),
  );
  expect(await getTargets("enforce")).toEqual([]);

  await db
    .updateTable("entitlement")
    .set({ reconcile_mode: "enforce" })
    .where("id", "=", entitlement.id)
    .execute();
  expect(await getTargets("enforce")).toEqual([{ object: "role_pending" }]);

  const result = await runSystemReconcile(db, system.id, {
    clock,
    ceiling: "enforce",
    outbox: createOutbox({ boss }),
  });
  if (result.status === "failed") throw new Error(result.error);
  expect(result.status).toBe("done");
  const task = await db
    .selectFrom("outbox_task")
    .select(["operation", "payload"])
    .where("system_id", "=", system.id)
    .where("operation", "=", "remove_account_access")
    .executeTakeFirstOrThrow();
  expect(task.payload).toMatchObject({
    mdbEndRecovery: true,
    externalAccountId: Number(account.id),
  });
}, 60_000);

test("pending and revoking grants hold password recovery back", async () => {
  const db = tdb.appDb;
  const system = await db
    .insertInto("target_system")
    .values({
      code: "password-recovery-block",
      name: "Recovery Block",
      connector_type: "postgres",
      mark: 0,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const person = await db
    .insertInto("person")
    .values({ login: "recovery-block", full_name: "Recovery Block" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const account = await db
    .insertInto("external_account")
    .values({
      system_id: system.id,
      external_id: "dopusk_recovery_block",
      login: "dopusk_recovery_block",
      person_id: person.id,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await db
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "role-block",
      name: "Block Role",
      external_ref: { object: "role_block" },
      reconcile_mode: "enforce",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("yandex_mdb_password_state")
    .values({
      external_account_id: account.id,
      cluster_id: "cluster-block",
      name: "dopusk_recovery_block",
      role_oid: 32345,
      access_period: 1,
      deferred_entitlement_ids: [entitlement.id],
      sessions_ended: false,
      write_key: crypto.randomUUID(),
      write_kind: "enable",
      write_login: true,
      write_outcome: "succeeded",
    })
    .execute();

  const getTargets = () =>
    db.transaction().execute((trx) =>
      passwordRecoveryTargets(trx, {
        accountId: account.id,
        systemId: system.id,
        ceiling: "enforce",
        now: clock.now(),
      }),
    );

  expect(await getTargets()).toEqual([{ object: "role_block" }]);

  const grant = await db
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: entitlement.id,
      origin: "import",
      status: "pending",
      valid_from: new Date(clock.now().getTime() + 60_000),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  expect(await getTargets()).toEqual([]);

  await db
    .updateTable("access_grant")
    .set({
      status: "revoking",
      revoke_reason: "expired",
      valid_from: new Date(clock.now().getTime() - 60_000),
      expires_at: clock.now(),
    })
    .where("id", "=", grant.id)
    .execute();
  expect(await getTargets()).toEqual([]);

  await db
    .updateTable("access_grant")
    .set({ status: "revoked", revoked_at: clock.now() })
    .where("id", "=", grant.id)
    .execute();
  expect(await getTargets()).toEqual([{ object: "role_block" }]);

  // Single-connection query client rechecks without FOR UPDATE and rejects lockGrants !== false.
  const executedSql: string[] = [];
  const queryClient = {
    query: async (text: string, values?: readonly unknown[]) => {
      executedSql.push(text);
      const result = await tdb.appPool.query<Record<string, unknown>>(
        text,
        values ? [...values] : undefined,
      );
      return { rows: result.rows };
    },
  };
  await expect(
    passwordRecoveryTargets(queryClient, {
      accountId: account.id,
      systemId: system.id,
      ceiling: "enforce",
      now: clock.now(),
    }),
  ).rejects.toThrow("lockGrants: false");
  expect(
    await passwordRecoveryTargets(queryClient, {
      accountId: account.id,
      systemId: system.id,
      ceiling: "enforce",
      now: clock.now(),
      lockGrants: false,
    }),
  ).toEqual([{ object: "role_block" }]);
  expect(executedSql.some((statement) => /\bfor\s+update\b/i.test(statement))).toBe(false);
}, 60_000);
