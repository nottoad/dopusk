import { afterAll, beforeAll, expect, it } from "bun:test";
import {
  type ConnectorAccount,
  ConnectorError,
  type ConnectorPerson,
  type ExternalRef,
  type GrantOptions,
} from "@dopusk/connector-kit";
import { FakeConnector } from "@dopusk/connector-kit/testing";
import {
  createApiBoss,
  createKysely,
  createServicePool,
  type DopuskDatabase,
  grantAppRolePrivileges,
  migratePgBoss,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import type { PgBoss } from "pg-boss";
import { linkExternalAccount } from "../../src/drift";
import { lockExternalAccountTarget } from "../../src/external-accounts/target-claim";
import {
  executeSyncGrant,
  expireGrants,
  failSyncGrant,
  revokeGrant,
  type SyncGrantDeps,
} from "../../src/grants";
import { reconcileFailedSync } from "../../src/grants/sync";
import { recalculateOffboardingStatus } from "../../src/offboarding";
import { createOutbox, enqueueOutboxTask, type OutboxTaskFor, TaskError } from "../../src/outbox";
import { applySystemSnapshot } from "../../src/snapshot";
import { grantLocksHeldBy, holdTransaction, openNamedDb, waitForLockWait } from "../locks";

let tdb: TestDatabase;
let boss: PgBoss;
const clock = new ManualClock("2026-11-02T09:00:00.000Z");

async function waitForLockedBackend(
  observer: DopuskDatabase,
  applicationName: string,
): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const row = await sql<{ pid: number }>`
      SELECT pid FROM pg_stat_activity
      WHERE application_name = ${applicationName} AND wait_event_type = 'Lock'
    `.execute(observer);
    if (row.rows.length > 0) return;
    await Bun.sleep(20);
  }
  throw new Error(`${applicationName} did not wait on a lock within 5000 ms`);
}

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

it("does not hold a grant lock or transaction while revoking externally", async () => {
  const person = await tdb.ownerDb
    .insertInto("person")
    .values({
      login: "sync.lock",
      full_name: "Sync Lock",
      email: "sync.lock@example.com",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await tdb.ownerDb
    .insertInto("target_system")
    .values({
      code: "sync-lock",
      name: "Sync Lock",
      connector_type: "keycloak",
      mark: 0,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await tdb.ownerDb
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "sync-lock",
      name: "Sync Lock",
      external_ref: JSON.stringify({ object: "/alpha" }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb
    .insertInto("external_account")
    .values({
      system_id: system.id,
      person_id: person.id,
      external_id: "sync-lock",
      login: "sync.lock",
    })
    .execute();
  const grant = await tdb.ownerDb
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: entitlement.id,
      origin: "import",
      status: "revoking",
      valid_from: clock.now(),
      revoke_reason: "manual",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const task = (await tdb.appDb.transaction().execute((trx) =>
    enqueueOutboxTask(trx, boss, {
      operation: "sync_grant",
      grantId: grant.id,
      grantStatus: "revoking",
    }),
  )) as OutboxTaskFor<"sync_grant">;

  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markEntered = () => {};
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  class BlockingConnector extends FakeConnector {
    override async revoke(account: ConnectorAccount, ref: ExternalRef) {
      markEntered();
      await gate;
      return super.revoke(account, ref);
    }
  }
  const connector = new BlockingConnector({
    accounts: [{ externalId: "sync-lock", login: "sync.lock" }],
    groups: { "/alpha": "Alpha" },
  });
  const syncDb = openNamedDb(tdb.appUrl, "sync-outside-tx");
  const revokeDb = openNamedDb(tdb.appUrl, "sync-outside-tx-revoke");
  const outbox = createOutbox({ boss });
  const deps = {
    resolveConnector: () => connector,
    outbox,
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };
  const ctx = {
    db: syncDb,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 3,
  };
  const sync = executeSyncGrant(ctx, task, deps);
  let revoke: Promise<unknown> | undefined;
  try {
    await Promise.race([entered, sync]);
    const locks = await grantLocksHeldBy(tdb.ownerDb, "sync-outside-tx");
    const sessions = await sql<{
      state: string;
    }>`SELECT state FROM pg_stat_activity WHERE application_name = ${"sync-outside-tx"} AND state = 'idle in transaction'`.execute(
      tdb.ownerDb,
    );
    let settled = false;
    revoke = revokeGrant(
      revokeDb,
      {
        kind: "user",
        userId: "sync-user",
        personId: Number(person.id),
        login: "sync.lock",
        role: "user",
        locale: "en",
      },
      Number(grant.id),
      { giveUp: true },
      { clock, outbox, notify: async () => {} },
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    void revoke.then(() => {
      settled = true;
    });
    const wait = await waitForLockWait({
      observer: tdb.ownerDb,
      waiter: "sync-outside-tx-revoke",
      blocker: "sync-outside-tx",
      settled: () => settled,
    });
    expect(locks).toEqual([]);
    expect(sessions.rows).toEqual([]);
    expect(wait).toBe("settled");
    expect(await revoke).toMatchObject({
      code: "conflict",
      details: { reason: "grant_not_active" },
    });
  } finally {
    release();
    await Promise.allSettled([sync, revoke]);
    await Promise.all([syncDb.destroy(), revokeDb.destroy()]);
  }
}, 20_000);

it.each(["observe", "off", "downgraded"] as const)(
  "keeps expiry local in %s when a grant finishes late",
  async (mode) => {
    const initialMode: "enforce" | "observe" | "off" = mode === "downgraded" ? "enforce" : mode;
    const expiryClock = new ManualClock("2026-11-02T09:00:00.000Z");
    const expiresAt = new Date("2026-11-02T09:01:00.000Z");
    const person = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: `sync.expiry.${mode}`,
        full_name: "Sync Expiry",
        email: `sync.expiry.${mode}@example.com`,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const system = await tdb.ownerDb
      .insertInto("target_system")
      .values({
        code: `sync-expiry-${mode}`,
        name: "Sync Expiry",
        connector_type: "keycloak",
        mark: 0,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const entitlement = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: "sync-expiry",
        name: "Sync Expiry",
        reconcile_mode: initialMode,
        external_ref: JSON.stringify({ object: "/expiry" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: system.id,
        person_id: person.id,
        external_id: "expiry-account",
        login: `sync.expiry.${mode}`,
      })
      .execute();
    const grant = await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: person.id,
        entitlement_id: entitlement.id,
        origin: "import",
        status: "active",
        valid_from: expiryClock.now(),
        expires_at: expiresAt,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .insertInto("access_grant_source")
      .values({ grant_id: grant.id, expires_at: expiresAt })
      .execute();
    const task = (await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, boss, {
        operation: "sync_grant",
        grantId: grant.id,
        grantStatus: "active",
      }),
    )) as OutboxTaskFor<"sync_grant">;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markEntered = () => {};
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    let revokes = 0;
    class BlockingGrant extends FakeConnector {
      override async grant(account: ConnectorAccount, ref: ExternalRef) {
        markEntered();
        await gate;
        return super.grant(account, ref);
      }
      override async revoke(account: ConnectorAccount, ref: ExternalRef) {
        revokes += 1;
        return super.revoke(account, ref);
      }
    }
    const connector = new BlockingGrant({
      accounts: [{ externalId: "expiry-account" }],
      groups: { "/expiry": "Expiry" },
    });
    const outbox = createOutbox({ boss });
    const reconcileConfig = {
      systems: [{ code: `sync-expiry-${mode}`, reconcileCeiling: initialMode }],
    };
    const deps = {
      resolveConnector: () => connector,
      outbox,
      notify: async () => {},
      reconcileConfig,
    };
    const sync = executeSyncGrant(
      {
        db: tdb.appDb,
        clock: expiryClock,
        signal: new AbortController().signal,
        attempt: 1,
        retryCount: 0,
        retryLimit: 3,
      },
      task,
      deps,
    );
    try {
      await Promise.race([entered, sync]);
      expiryClock.set(expiresAt);
      await expireGrants(tdb.appDb, { clock: expiryClock, outbox, reconcileConfig });
      expect(
        (
          await tdb.appDb
            .selectFrom("access_grant")
            .select("status")
            .where("id", "=", grant.id)
            .executeTakeFirstOrThrow()
        ).status,
      ).toBe(mode === "downgraded" ? "revoking" : "revoked");
      if (mode === "downgraded") {
        const systemConfig = reconcileConfig.systems[0];
        if (!systemConfig) throw new Error("Missing system configuration");
        systemConfig.reconcileCeiling = "observe";
      }
      release();
      expect(await sync).toEqual({ status: "revoked", result: "noop" });
      expect(revokes).toBe(0);
      expect(connector.memberships.get("/expiry")?.has("expiry-account")).toBe(true);
    } finally {
      release();
      await Promise.allSettled([sync]);
    }
  },
  20_000,
);

it.each([false, true])(
  "compensates a service credential created after revocation, first revoke fails: %s",
  async (firstFails) => {
    const suffix = firstFails ? "failure" : "success";
    const owner = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: `sync.owner.${suffix}`,
        full_name: "Sync Owner",
        email: `sync.owner.${suffix}@example.com`,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const person = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: `sync.service.${suffix}`,
        full_name: "Sync Service",
        kind: "service",
        owner_id: owner.id,
        purpose: "Automation",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const system = await tdb.ownerDb
      .insertInto("target_system")
      .values({
        code: `sync-service-${suffix}`,
        name: "Sync Service",
        connector_type: "keycloak",
        mark: 0,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const entitlement = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: "sync-service",
        name: "Sync Service",
        external_ref: JSON.stringify({ object: "/service" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const grant = await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: person.id,
        entitlement_id: entitlement.id,
        origin: "import",
        status: "pending",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb.insertInto("access_grant_source").values({ grant_id: grant.id }).execute();
    const task = (await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, boss, {
        operation: "sync_grant",
        grantId: grant.id,
        grantStatus: "pending",
      }),
    )) as OutboxTaskFor<"sync_grant">;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markEntered = () => {};
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    let tokenActive = false;
    let createCalls = 0;
    let revokeCalls = 0;
    class ServiceConnector extends FakeConnector {
      async createServiceAccount() {
        createCalls += 1;
        markEntered();
        await gate;
        tokenActive = true;
        return {
          result: "changed" as const,
          account: { externalId: "service-bot" },
          credentialId: "credential",
          expiresAt: new Date("2027-01-01T00:00:00.000Z"),
        };
      }
      override async revoke() {
        revokeCalls += 1;
        if (firstFails && revokeCalls === 1)
          throw new ConnectorError("retryable", "system_unavailable", "Revoke unavailable");
        tokenActive = false;
        return { result: "changed" as const };
      }
    }
    const connector = new ServiceConnector({
      capabilities: ["credentials"],
      groups: { "/service": "Service" },
    });
    const syncDb = openNamedDb(tdb.appUrl, "sync-service-create");
    const revokeDb = openNamedDb(tdb.appUrl, "sync-service-revoke");
    const outbox = createOutbox({ boss });
    const deps = {
      resolveConnector: () => connector,
      outbox,
      notify: async () => {},
      reconcileConfig: { systems: [] },
    };
    const ctx = {
      db: syncDb,
      clock,
      signal: new AbortController().signal,
      attempt: 1,
      retryCount: 0,
      retryLimit: 3,
    };
    const sync = executeSyncGrant(ctx, task, deps);
    let revokeSync: Promise<unknown> | undefined;
    try {
      await Promise.race([entered, sync]);
      expect(await grantLocksHeldBy(tdb.ownerDb, "sync-service-create")).toEqual([]);
      const sessions = await sql<{
        state: string;
      }>`SELECT state FROM pg_stat_activity WHERE application_name = ${"sync-service-create"} AND state = 'idle in transaction'`.execute(
        tdb.ownerDb,
      );
      expect(sessions.rows).toEqual([]);
      await revokeGrant(
        tdb.appDb,
        {
          kind: "user",
          userId: "sync-owner",
          personId: Number(owner.id),
          login: "sync.owner",
          role: "user",
          locale: "en",
        },
        Number(grant.id),
        { giveUp: true },
        { clock, outbox, notify: async () => {} },
      );
      const row = await tdb.appDb
        .selectFrom("outbox_task")
        .selectAll()
        .where("grant_id", "=", grant.id)
        .where("idempotency_key", "like", "%:revoking:%")
        .executeTakeFirstOrThrow();
      let settled = false;
      revokeSync = executeSyncGrant(
        { ...ctx, db: revokeDb },
        { ...task, id: row.id, idempotencyKey: row.idempotency_key },
        deps,
      );
      void revokeSync.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "sync-service-revoke",
          blocker: "sync-service-create",
          settled: () => settled,
        }),
      ).toBe("waited");
      release();
      if (firstFails) await expect(sync).rejects.toMatchObject({ kind: "retryable" });
      else expect(await sync).toEqual({ status: "revoking", result: "noop" });
      expect(await revokeSync).toMatchObject({ status: "revoked" });
      expect(tokenActive).toBe(false);
      const advisoryLocks = await sql<{
        pid: number;
      }>`SELECT l.pid FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE a.application_name IN (${"sync-service-create"}, ${"sync-service-revoke"}) AND l.locktype = 'advisory' AND l.granted`.execute(
        tdb.ownerDb,
      );
      expect(advisoryLocks.rows).toEqual([]);
      const closedCompensation = await tdb.appDb
        .selectFrom("outbox_task")
        .selectAll()
        .where("grant_id", "=", grant.id)
        .where("idempotency_key", "like", "%:compensate:%")
        .executeTakeFirstOrThrow();
      expect(closedCompensation.status).toBe("done");
      const recorded = await tdb.appDb
        .selectFrom("external_account")
        .select(["external_id", "person_id"])
        .where("external_id", "=", "service-bot")
        .where("system_id", "=", system.id)
        .executeTakeFirst();
      expect(
        await tdb.appDb
          .selectFrom("service_credential")
          .select("id")
          .where("grant_id", "=", grant.id)
          .where("revoked_at", "is", null)
          .execute(),
      ).toEqual([]);
      if (!firstFails) {
        expect(recorded).toEqual({ external_id: "service-bot", person_id: null });
        const replacement = await tdb.appDb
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
        await tdb.appDb
          .insertInto("access_grant_source")
          .values({ grant_id: replacement.id })
          .execute();
        await tdb.appDb
          .updateTable("external_account")
          .set({ person_id: person.id })
          .where("system_id", "=", system.id)
          .where("external_id", "=", "service-bot")
          .execute();
        const linked = await tdb.appDb
          .selectFrom("external_account")
          .select("id")
          .where("person_id", "=", person.id)
          .where("system_id", "=", system.id)
          .executeTakeFirstOrThrow();
        await tdb.appDb
          .insertInto("service_credential")
          .values({
            grant_id: replacement.id,
            external_account_id: linked.id,
            external_id: "replacement-token",
            expires_at: new Date("2027-01-01T00:00:00.000Z"),
          })
          .execute();
        tokenActive = true;
        const compensation = await tdb.appDb
          .selectFrom("outbox_task")
          .selectAll()
          .where("grant_id", "=", grant.id)
          .where("idempotency_key", "like", "%:compensate:%")
          .executeTakeFirstOrThrow();
        await executeSyncGrant(
          ctx,
          {
            ...task,
            id: compensation.id,
            idempotencyKey: compensation.idempotency_key,
            payload: compensation.payload,
          },
          deps,
        );
        expect(tokenActive).toBe(true);
      } else {
        await tdb.appDb
          .updateTable("outbox_task")
          .set({
            status: "failed",
            last_error: "Revoke failed",
            result: { kind: "permanent", code: "group_missing" },
            finished_at: clock.now(),
          })
          .where("id", "=", closedCompensation.id)
          .execute();
        expect(recorded).toEqual({ external_id: "service-bot", person_id: null });
        expect(createCalls).toBe(1);
        const replacement = await tdb.appDb
          .insertInto("access_grant")
          .values({
            person_id: person.id,
            entitlement_id: entitlement.id,
            origin: "import",
            status: "pending",
            valid_from: clock.now(),
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        await tdb.appDb
          .insertInto("access_grant_source")
          .values({ grant_id: replacement.id })
          .execute();
        const replacementTask = (await tdb.appDb.transaction().execute((trx) =>
          enqueueOutboxTask(trx, boss, {
            operation: "sync_grant",
            grantId: replacement.id,
            grantStatus: "pending",
          }),
        )) as OutboxTaskFor<"sync_grant">;
        expect(await executeSyncGrant(ctx, replacementTask, deps)).toMatchObject({
          status: "active",
        });
        expect(createCalls).toBe(2);
      }
    } finally {
      release();
      await Promise.allSettled([sync, revokeSync]);
      await Promise.all([syncDb.destroy(), revokeDb.destroy()]);
    }
  },
  20_000,
);

it("does not create two token bots for concurrent grants to the same service identity", async () => {
  const owner = await tdb.ownerDb
    .insertInto("person")
    .values({
      login: "sync.parallel.owner",
      full_name: "Owner",
      email: "sync.parallel.owner@example.com",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const person = await tdb.ownerDb
    .insertInto("person")
    .values({
      login: "sync.parallel",
      full_name: "Service",
      kind: "service",
      owner_id: owner.id,
      purpose: "Automation",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await tdb.ownerDb
    .insertInto("target_system")
    .values({ code: "sync-parallel", name: "Sync Parallel", connector_type: "keycloak", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const makeTask = async (name: string) => {
    const entitlement = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: name,
        name,
        external_ref: JSON.stringify({ object: name }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const grant = await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: person.id,
        entitlement_id: entitlement.id,
        origin: "import",
        status: "pending",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb.insertInto("access_grant_source").values({ grant_id: grant.id }).execute();
    return (await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, boss, {
        operation: "sync_grant",
        grantId: grant.id,
        grantStatus: "pending",
      }),
    )) as OutboxTaskFor<"sync_grant">;
  };
  const firstTask = await makeTask("parallel-one");
  const secondTask = await makeTask("parallel-two");
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markFirst = () => {};
  const firstEntered = new Promise<void>((resolve) => {
    markFirst = resolve;
  });
  let markSecond = () => {};
  const secondEntered = new Promise<void>((resolve) => {
    markSecond = resolve;
  });
  let calls = 0;
  const activeTokens = new Set<string>();
  class ServiceConnector extends FakeConnector {
    async createServiceAccount(ref: ExternalRef) {
      calls += 1;
      if (calls === 1) markFirst();
      else markSecond();
      await gate;
      activeTokens.add(ref.object);
      return {
        result: "changed" as const,
        account: { externalId: ref.object },
        credentialId: ref.object,
        expiresAt: new Date("2027-01-01T00:00:00.000Z"),
      };
    }
    override async revoke(_account: ConnectorAccount, ref: ExternalRef) {
      activeTokens.delete(ref.object);
      return { result: "changed" as const };
    }
  }
  const connector = new ServiceConnector({ capabilities: ["credentials"] });
  const outbox = createOutbox({ boss });
  const deps = {
    resolveConnector: () => connector,
    outbox,
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };
  const firstDb = openNamedDb(tdb.appUrl, "sync-service-first");
  const secondDb = openNamedDb(tdb.appUrl, "sync-service-second");
  const context = (db: DopuskDatabase) => ({
    db,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 3,
  });
  const first = executeSyncGrant(context(firstDb), firstTask, deps);
  let second: Promise<unknown> | undefined;
  try {
    await Promise.race([firstEntered, first]);
    let settled = false;
    second = executeSyncGrant(context(secondDb), secondTask, deps).then(
      (value) => value,
      (error: unknown) => error,
    );
    void second.then(() => {
      settled = true;
    });
    await Promise.race([
      secondEntered,
      waitForLockWait({
        observer: tdb.ownerDb,
        waiter: "sync-service-second",
        blocker: "sync-service-first",
        settled: () => settled,
      }),
    ]);
    release();
    await Promise.allSettled([first, second]);
    expect(calls).toBe(1);
    expect(activeTokens.size).toBe(1);
  } finally {
    release();
    await Promise.allSettled([first, second]);
    await Promise.all([firstDb.destroy(), secondDb.destroy()]);
  }
}, 20_000);

it("does not create a service token again after a lost response and revocation", async () => {
  const owner = await tdb.ownerDb
    .insertInto("person")
    .values({ login: "sync.lost.owner", full_name: "Owner", email: "sync.lost.owner@example.com" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const person = await tdb.ownerDb
    .insertInto("person")
    .values({
      login: "sync.lost.service",
      full_name: "Service",
      kind: "service",
      owner_id: owner.id,
      purpose: "Automation",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await tdb.ownerDb
    .insertInto("target_system")
    .values({
      code: "sync-lost-service",
      name: "Sync Service",
      connector_type: "keycloak",
      mark: 0,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await tdb.ownerDb
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "sync-lost",
      name: "Sync Lost",
      external_ref: JSON.stringify({ object: "/lost" }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const grant = await tdb.ownerDb
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: entitlement.id,
      origin: "import",
      status: "pending",
      valid_from: clock.now(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb.insertInto("access_grant_source").values({ grant_id: grant.id }).execute();
  const task = (await tdb.appDb.transaction().execute((trx) =>
    enqueueOutboxTask(trx, boss, {
      operation: "sync_grant",
      grantId: grant.id,
      grantStatus: "pending",
    }),
  )) as OutboxTaskFor<"sync_grant">;
  let calls = 0;
  let tokenActive = false;
  class LostResponseConnector extends FakeConnector {
    async createServiceAccount(): Promise<never> {
      calls += 1;
      tokenActive = true;
      throw new ConnectorError("retryable", "system_unavailable", "Response lost");
    }
  }
  const connector = new LostResponseConnector({ capabilities: ["credentials"] });
  const outbox = createOutbox({ boss });
  const url = new URL(tdb.appUrl);
  url.searchParams.set("application_name", "sync-service-single");
  const singleDb = createKysely(createServicePool({ connectionString: url.toString(), max: 1 }));
  let rejectionLocks: { pid: number }[] | undefined;
  let reusedConnection = false;
  const deps = {
    resolveConnector: () => connector,
    outbox,
    notify: async () => {},
    reconcileConfig: { systems: [] },
    onSecretRejected: async () => {
      const locks = await sql<{
        pid: number;
      }>`SELECT l.pid FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE a.application_name = ${"sync-service-single"} AND l.locktype = 'advisory' AND l.granted`.execute(
        tdb.ownerDb,
      );
      rejectionLocks = locks.rows;
      if (locks.rows.length === 0) {
        await sql`SELECT 1`.execute(singleDb);
        reusedConnection = true;
      }
    },
  };
  const ctx = {
    db: singleDb,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 3,
  };
  try {
    await expect(executeSyncGrant(ctx, task, deps)).rejects.toMatchObject({ kind: "retryable" });
    expect(rejectionLocks).toEqual([]);
    expect(reusedConnection).toBe(true);
    await revokeGrant(
      tdb.appDb,
      {
        kind: "user",
        userId: "lost-owner",
        personId: Number(owner.id),
        login: "sync.lost.owner",
        role: "user",
        locale: "en",
      },
      Number(grant.id),
      { giveUp: true },
      { clock, outbox, notify: async () => {} },
    );
    const row = await tdb.appDb
      .selectFrom("outbox_task")
      .selectAll()
      .where("grant_id", "=", grant.id)
      .where("idempotency_key", "like", "%:revoking:%")
      .executeTakeFirstOrThrow();
    expect(
      await executeSyncGrant(
        ctx,
        { ...task, id: row.id, idempotencyKey: row.idempotency_key },
        deps,
      ),
    ).toMatchObject({ status: "revoked" });
    expect(await executeSyncGrant(ctx, task, deps)).toEqual({ status: "revoked", result: "noop" });
    expect(calls).toBe(1);
    expect(tokenActive).toBe(true);
    expect(
      await tdb.appDb
        .selectFrom("service_credential")
        .select("id")
        .where("grant_id", "=", grant.id)
        .execute(),
    ).toEqual([]);
  } finally {
    await singleDb.destroy();
  }
}, 20_000);

it("restores a pending descendant when parent revocation crosses its grant", async () => {
  const person = await tdb.ownerDb
    .insertInto("person")
    .values({ login: "sync.tree", full_name: "Tree", email: "sync.tree@example.com" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await tdb.ownerDb
    .insertInto("target_system")
    .values({ code: "sync-tree", name: "Sync Tree", connector_type: "gitlab", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb
    .insertInto("external_account")
    .values({ system_id: system.id, person_id: person.id, external_id: "tree-user" })
    .execute();
  const seed = async (path: string, status: "pending" | "revoking") => {
    const entitlement = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: path === "group:tree" ? "tree" : "child",
        name: path,
        external_ref: JSON.stringify({ object: path, level: "developer" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const grant = await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: person.id,
        entitlement_id: entitlement.id,
        origin: "import",
        status,
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    if (status === "pending")
      await tdb.ownerDb.insertInto("access_grant_source").values({ grant_id: grant.id }).execute();
    const task = (await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, boss, {
        operation: "sync_grant",
        grantId: grant.id,
        grantStatus: status,
      }),
    )) as OutboxTaskFor<"sync_grant">;
    return { grant, task };
  };
  const parent = await seed("group:tree", "revoking");
  const child = await seed("group:tree/child", "pending");
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markEntered = () => {};
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  class CascadeConnector extends FakeConnector {
    override async grant(account: ConnectorAccount, ref: ExternalRef) {
      const mutation = await super.grant(account, ref);
      if (ref.object === "group:tree/child") {
        markEntered();
        await gate;
      }
      return mutation;
    }
    override async revoke(account: ConnectorAccount, ref: ExternalRef) {
      if (ref.object === "group:tree")
        this.memberships.get("group:tree/child")?.delete(account.externalId);
      return super.revoke(account, ref);
    }
  }
  const connector = new CascadeConnector({
    accounts: [{ externalId: "tree-user" }],
    groups: { "group:tree": "Tree", "group:tree/child": "Child" },
    members: { "group:tree": ["tree-user"] },
  });
  const outbox = createOutbox({ boss });
  const deps = {
    resolveConnector: () => connector,
    outbox,
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };
  const ctx = {
    db: tdb.appDb,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 3,
  };
  const childSync = executeSyncGrant(ctx, child.task, deps);
  try {
    await Promise.race([entered, childSync]);
    expect(await executeSyncGrant(ctx, parent.task, deps)).toMatchObject({ status: "revoked" });
    const cascade = await tdb.appDb
      .selectFrom("outbox_task")
      .selectAll()
      .where("grant_id", "=", child.grant.id)
      .where("idempotency_key", "=", `sync_grant:${child.grant.id}:cascade:${parent.grant.id}`)
      .executeTakeFirst();
    release();
    await childSync;
    expect(cascade).toBeDefined();
    if (!cascade) return;
    await executeSyncGrant(
      ctx,
      { ...child.task, id: cascade.id, idempotencyKey: cascade.idempotency_key },
      deps,
    );
    expect(connector.memberships.get("group:tree/child")?.has("tree-user")).toBe(true);
  } finally {
    release();
    await Promise.allSettled([childSync]);
  }
}, 20_000);

it("does not apply a late level change after revocation completes", async () => {
  const person = await tdb.ownerDb
    .insertInto("person")
    .values({ login: "sync.level", full_name: "Level", email: "sync.level@example.com" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await tdb.ownerDb
    .insertInto("target_system")
    .values({ code: "sync-level", name: "Sync Level", connector_type: "gitlab", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await tdb.ownerDb
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "sync-level",
      name: "Sync Level",
      external_ref: JSON.stringify({
        object: "group:level",
        level: "developer",
        maxLevel: "developer",
      }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb
    .insertInto("external_account")
    .values({ system_id: system.id, person_id: person.id, external_id: "level-user" })
    .execute();
  const grant = await tdb.ownerDb
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: entitlement.id,
      origin: "import",
      status: "active",
      valid_from: clock.now(),
      level: "developer",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb
    .insertInto("access_grant_source")
    .values({ grant_id: grant.id, level: "developer" })
    .execute();
  const request = await tdb.appDb
    .insertInto("request")
    .values({
      kind: "access",
      author_id: person.id,
      beneficiary_id: person.id,
      justification: "Adjust access",
      status: "in_progress",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const item = await tdb.appDb
    .insertInto("request_item")
    .values({
      request_id: request.id,
      entitlement_id: entitlement.id,
      kind: "level",
      grant_id: grant.id,
      status: "approved",
      level: "reporter",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const task = (await tdb.appDb.transaction().execute((trx) =>
    enqueueOutboxTask(trx, boss, {
      operation: "sync_grant",
      grantId: grant.id,
      idempotencyKey: `sync_grant:${grant.id}:level:${item.id}`,
    }),
  )) as OutboxTaskFor<"sync_grant">;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markEntered = () => {};
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  class LevelConnector extends FakeConnector {
    override async grant(account: ConnectorAccount, ref: ExternalRef) {
      markEntered();
      await gate;
      return super.grant(account, ref);
    }
  }
  const connector = new LevelConnector({
    accounts: [{ externalId: "level-user" }],
    groups: { "group:level": "Level" },
    members: { "group:level": ["level-user"] },
  });
  const outbox = createOutbox({ boss });
  const deps = {
    resolveConnector: () => connector,
    outbox,
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };
  const grantDb = openNamedDb(tdb.appUrl, "sync-level-grant");
  const revokeDb = openNamedDb(tdb.appUrl, "sync-level-revoke");
  const context = (db: DopuskDatabase) => ({
    db,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 3,
  });
  const sync = executeSyncGrant(context(grantDb), task, deps);
  let revokeSync: Promise<unknown> | undefined;
  try {
    await Promise.race([entered, sync]);
    await revokeGrant(
      tdb.appDb,
      {
        kind: "user",
        userId: "level-user",
        personId: Number(person.id),
        login: "sync.level",
        role: "user",
        locale: "en",
      },
      Number(grant.id),
      { giveUp: true },
      { clock, outbox, notify: async () => {} },
    );
    const row = await tdb.appDb
      .selectFrom("outbox_task")
      .selectAll()
      .where("grant_id", "=", grant.id)
      .where("idempotency_key", "like", "%:revoking:%")
      .executeTakeFirstOrThrow();
    let settled = false;
    revokeSync = executeSyncGrant(
      context(revokeDb),
      { ...task, id: row.id, idempotencyKey: row.idempotency_key },
      deps,
    );
    void revokeSync.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    expect(
      await waitForLockWait({
        observer: tdb.ownerDb,
        waiter: "sync-level-revoke",
        blocker: "sync-level-grant",
        settled: () => settled,
      }),
    ).toBe("settled");
    expect(await revokeSync).toMatchObject({ status: "revoked" });
    release();
    expect(await sync).toEqual({ status: "revoked", result: "noop" });
    expect(
      await tdb.appDb
        .selectFrom("access_grant")
        .select(["status", "level"])
        .where("id", "=", grant.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "revoked", level: "developer" });
    expect(
      (
        await tdb.appDb
          .selectFrom("request_item")
          .select("status")
          .where("id", "=", item.id)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe("cancelled");
    expect(connector.memberships.get("group:level")?.has("level-user") ?? false).toBe(false);
  } finally {
    release();
    await Promise.allSettled([sync, revokeSync]);
    await Promise.all([grantDb.destroy(), revokeDb.destroy()]);
  }
}, 20_000);

it("reconciles an older grant response after its level changed", async () => {
  const person = await tdb.ownerDb
    .insertInto("person")
    .values({
      login: "sync.level.order",
      full_name: "Level Order",
      email: "sync.level.order@example.com",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await tdb.ownerDb
    .insertInto("target_system")
    .values({ code: "sync-level-order", name: "Level Order", connector_type: "gitlab", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await tdb.ownerDb
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "level-order",
      name: "Level Order",
      external_ref: JSON.stringify({
        object: "group:order",
        level: "developer",
        maxLevel: "developer",
      }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb
    .insertInto("external_account")
    .values({ system_id: system.id, person_id: person.id, external_id: "order-user" })
    .execute();
  const grant = await tdb.ownerDb
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: entitlement.id,
      origin: "import",
      status: "active",
      valid_from: clock.now(),
      level: "developer",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb
    .insertInto("access_grant_source")
    .values({ grant_id: grant.id, level: "developer" })
    .execute();
  const oldTask = (await tdb.appDb.transaction().execute((trx) =>
    enqueueOutboxTask(trx, boss, {
      operation: "sync_grant",
      grantId: grant.id,
      grantStatus: "active",
    }),
  )) as OutboxTaskFor<"sync_grant">;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markEntered = () => {};
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  let calls = 0;
  let externalLevel: string | undefined;
  class LevelConnector extends FakeConnector {
    override async grant(_account: ConnectorAccount, _ref: ExternalRef, options?: GrantOptions) {
      calls += 1;
      if (calls === 1) {
        markEntered();
        await gate;
      }
      externalLevel = options?.level;
      return { result: "changed" as const };
    }
  }
  const connector = new LevelConnector({
    accounts: [{ externalId: "order-user" }],
    groups: { "group:order": "Order" },
  });
  const outbox = createOutbox({ boss });
  const deps = {
    resolveConnector: () => connector,
    outbox,
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };
  const ctx = {
    db: tdb.appDb,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 3,
  };
  const old = executeSyncGrant(ctx, oldTask, deps);
  try {
    await Promise.race([entered, old]);
    await tdb.appDb.transaction().execute(async (trx) => {
      await trx
        .updateTable("access_grant")
        .set({ level: "reporter" })
        .where("id", "=", grant.id)
        .execute();
      await trx
        .updateTable("access_grant_source")
        .set({ level: "reporter" })
        .where("grant_id", "=", grant.id)
        .execute();
    });
    const newTask = (await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, boss, {
        operation: "sync_grant",
        grantId: grant.id,
        idempotencyKey: `sync_grant:${grant.id}:update:new`,
      }),
    )) as OutboxTaskFor<"sync_grant">;
    await executeSyncGrant(ctx, newTask, deps);
    expect(externalLevel).toBe("reporter");
    release();
    await old;
    const repair = await tdb.appDb
      .selectFrom("outbox_task")
      .selectAll()
      .where("idempotency_key", "=", `sync_grant:${grant.id}:reconcile-sync:${oldTask.id}:1`)
      .executeTakeFirst();
    expect(repair).toBeDefined();
    if (!repair) return;
    await executeSyncGrant(
      ctx,
      { ...oldTask, id: repair.id, idempotencyKey: repair.idempotency_key },
      deps,
    );
    expect(externalLevel).toBe("reporter");
  } finally {
    release();
    await Promise.allSettled([old]);
  }
}, 20_000);

it.each(["grant", "revoke"] as const)(
  "cleans up after a connector %s error",
  async (operation) => {
    const person = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: `sync.error.${operation}`,
        full_name: "Error",
        email: `sync.error.${operation}@example.com`,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const system = await tdb.ownerDb
      .insertInto("target_system")
      .values({
        code: `sync-error-${operation}`,
        name: "Sync Error",
        connector_type: "keycloak",
        mark: 0,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const entitlement = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: "sync-error",
        name: "Sync Error",
        external_ref: JSON.stringify({ object: "/error" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .insertInto("external_account")
      .values({ system_id: system.id, person_id: person.id, external_id: "error-user" })
      .execute();
    const status = operation === "grant" ? "pending" : "revoking";
    const grant = await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: person.id,
        entitlement_id: entitlement.id,
        origin: "import",
        status,
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const task = (await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, boss, {
        operation: "sync_grant",
        grantId: grant.id,
        grantStatus: status,
      }),
    )) as OutboxTaskFor<"sync_grant">;
    class FailingConnector extends FakeConnector {
      override async grant(): Promise<never> {
        throw new ConnectorError("retryable", "system_unavailable", "failure dummy-secret-value");
      }
      override async revoke(): Promise<never> {
        throw new ConnectorError("permanent", "group_missing", "failure dummy-secret-value");
      }
    }
    const connector = new FailingConnector({
      accounts: [{ externalId: "error-user" }],
      groups: { "/error": "Error" },
    });
    let rejected = 0;
    let locksAtRejection: string[] | undefined;
    const db = openNamedDb(tdb.appUrl, `sync-error-${operation}`);
    try {
      const outcome = await executeSyncGrant(
        {
          db,
          clock,
          signal: new AbortController().signal,
          attempt: 1,
          retryCount: 0,
          retryLimit: 3,
        },
        task,
        {
          resolveConnector: () => connector,
          outbox: createOutbox({ boss }),
          notify: async () => {},
          reconcileConfig: { systems: [] },
          secretValues: ["dummy-secret-value"],
          onSecretRejected: async () => {
            rejected += 1;
            locksAtRejection = await grantLocksHeldBy(tdb.ownerDb, `sync-error-${operation}`);
          },
        },
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(outcome).toMatchObject({ kind: operation === "grant" ? "retryable" : "permanent" });
      expect(outcome).toBeInstanceOf(Error);
      if (!(outcome instanceof Error)) throw new Error("Expected task error");
      expect(outcome.message).not.toContain("dummy-secret-value");
      expect(rejected).toBe(1);
      expect(locksAtRejection).toEqual([]);
      expect(
        (
          await tdb.appDb
            .selectFrom("access_grant")
            .select("status")
            .where("id", "=", grant.id)
            .executeTakeFirstOrThrow()
        ).status,
      ).toBe(status);
      expect(await grantLocksHeldBy(tdb.ownerDb, `sync-error-${operation}`)).toEqual([]);
      const sessions = await sql<{
        state: string;
      }>`SELECT state FROM pg_stat_activity WHERE application_name = ${`sync-error-${operation}`} AND state = 'idle in transaction'`.execute(
        tdb.ownerDb,
      );
      expect(sessions.rows).toEqual([]);
    } finally {
      await db.destroy();
    }
  },
  20_000,
);

it("does not persist unsafe external reference fields in an outbox intent", async () => {
  const person = await tdb.ownerDb
    .insertInto("person")
    .values({
      login: "sync.invalid.ref",
      full_name: "Invalid Ref",
      email: "sync.invalid.ref@example.com",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await tdb.ownerDb
    .insertInto("target_system")
    .values({ code: "sync-invalid-ref", name: "Invalid Ref", connector_type: "keycloak", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await tdb.ownerDb
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "invalid-ref",
      name: "Invalid Ref",
      external_ref: JSON.stringify({ object: "/invalid", secret: "fake-only" }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb
    .insertInto("external_account")
    .values({ system_id: system.id, person_id: person.id, external_id: "invalid-user" })
    .execute();
  const grant = await tdb.ownerDb
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: entitlement.id,
      origin: "import",
      status: "pending",
      valid_from: clock.now(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const queued = await tdb.appDb.transaction().execute((trx) =>
    enqueueOutboxTask(trx, boss, {
      operation: "sync_grant",
      grantId: grant.id,
      grantStatus: "pending",
    }),
  );
  const task = queued as OutboxTaskFor<"sync_grant">;
  let calls = 0;
  class CountingConnector extends FakeConnector {
    override async grant(account: ConnectorAccount, ref: ExternalRef) {
      calls += 1;
      return super.grant(account, ref);
    }
  }
  const connector = new CountingConnector({
    accounts: [{ externalId: "invalid-user" }],
    groups: { "/invalid": "Invalid" },
  });
  const ctx = {
    db: tdb.appDb,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 3,
  };
  await expect(
    executeSyncGrant(ctx, task, {
      resolveConnector: () => connector,
      outbox: createOutbox({ boss }),
      notify: async () => {},
      reconcileConfig: { systems: [] },
    }),
  ).rejects.toMatchObject({ code: "validation" });
  expect(calls).toBe(0);
  expect(
    (
      await tdb.appDb
        .selectFrom("outbox_task")
        .select("payload")
        .where("id", "=", task.id)
        .executeTakeFirstOrThrow()
    ).payload,
  ).toEqual({});
}, 20_000);

it("records one revocation when two connector calls finish concurrently", async () => {
  const person = await tdb.ownerDb
    .insertInto("person")
    .values({
      login: "sync.tworevokes",
      full_name: "Two Revokes",
      email: "sync.tworevokes@example.com",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await tdb.ownerDb
    .insertInto("target_system")
    .values({ code: "sync-two-revokes", name: "Two Revokes", connector_type: "keycloak", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await tdb.ownerDb
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "two-revokes",
      name: "Two Revokes",
      external_ref: JSON.stringify({ object: "/two" }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb
    .insertInto("external_account")
    .values({ system_id: system.id, person_id: person.id, external_id: "two-user" })
    .execute();
  const grant = await tdb.ownerDb
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: entitlement.id,
      origin: "import",
      status: "revoking",
      revoke_reason: "manual",
      valid_from: clock.now(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const task = (await tdb.appDb.transaction().execute((trx) =>
    enqueueOutboxTask(trx, boss, {
      operation: "sync_grant",
      grantId: grant.id,
      grantStatus: "revoking",
    }),
  )) as OutboxTaskFor<"sync_grant">;
  const secondTask = (await tdb.appDb.transaction().execute((trx) =>
    enqueueOutboxTask(trx, boss, {
      operation: "sync_grant",
      grantId: grant.id,
      idempotencyKey: `sync_grant:${grant.id}:parallel-revoke`,
    }),
  )) as OutboxTaskFor<"sync_grant">;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markEntered = () => {};
  const bothEntered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  let markFirst = () => {};
  const firstEntered = new Promise<void>((resolve) => {
    markFirst = resolve;
  });
  let calls = 0;
  class BlockingRevoke extends FakeConnector {
    override async revoke(account: ConnectorAccount, ref: ExternalRef) {
      calls += 1;
      if (calls === 1) markFirst();
      if (calls === 2) markEntered();
      await gate;
      return super.revoke(account, ref);
    }
  }
  const connector = new BlockingRevoke({
    accounts: [{ externalId: "two-user" }],
    groups: { "/two": "Two" },
    members: { "/two": ["two-user"] },
  });
  let notifications = 0;
  const deps = {
    resolveConnector: () => connector,
    outbox: createOutbox({ boss }),
    notify: async () => {
      notifications += 1;
    },
    reconcileConfig: { systems: [] },
  };
  const firstDb = openNamedDb(tdb.appUrl, "sync-double-first");
  const secondDb = openNamedDb(tdb.appUrl, "sync-double-second");
  const ctx = (db: DopuskDatabase) => ({
    db,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 3,
  });
  const first = executeSyncGrant(ctx(firstDb), task, deps);
  let second: Promise<Awaited<typeof first>> | undefined;
  let settled = false;
  try {
    await Promise.race([firstEntered, first]);
    second = executeSyncGrant(ctx(secondDb), secondTask, deps);
    void second.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    const state = await Promise.race([
      bothEntered.then(() => "settled" as const),
      waitForLockWait({
        observer: tdb.ownerDb,
        waiter: "sync-double-second",
        blocker: "sync-double-first",
        settled: () => settled,
      }),
    ]);
    expect(state).toBe("settled");
    release();
    const results = await Promise.all([first, second]);
    expect(results.filter((result) => result.result === "noop")).toHaveLength(1);
    expect(results.every((result) => result.status === "revoked")).toBe(true);
    expect(notifications).toBe(1);
    const audits = await tdb.appDb
      .selectFrom("audit_event")
      .select("id")
      .where("action", "=", "grant.revoked")
      .where("object_id", "=", grant.id)
      .execute();
    expect(audits).toHaveLength(1);
  } finally {
    release();
    await Promise.allSettled([first, second]);
    await Promise.all([firstDb.destroy(), secondDb.destroy()]);
  }
}, 20_000);

it.each(["returned", "lost", "commit-failed", "cleanup-failed", "replacement"])(
  "compensates a late grant after concurrent revocation: %s",
  async (mode) => {
    const suffix = mode;
    const person = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: `sync.${suffix}`,
        full_name: "Sync Race",
        email: `sync.${suffix}@example.com`,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const system = await tdb.ownerDb
      .insertInto("target_system")
      .values({ code: `sync-${suffix}`, name: "Sync Race", connector_type: "keycloak", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    const entitlement = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: "sync-race",
        name: "Sync Race",
        external_ref: JSON.stringify({ object: "/race" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: system.id,
        person_id: person.id,
        external_id: "sync-race",
        login: `sync.${suffix}`,
      })
      .execute();
    const grant = await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: person.id,
        entitlement_id: entitlement.id,
        origin: "import",
        status: "pending",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb.insertInto("access_grant_source").values({ grant_id: grant.id }).execute();
    const task = (await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, boss, {
        operation: "sync_grant",
        grantId: grant.id,
        grantStatus: "pending",
      }),
    )) as OutboxTaskFor<"sync_grant">;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markEntered = () => {};
    const entered = new Promise<void>((resolve) => {
      markEntered = resolve;
    });
    let cleanupFailed = false;
    class BlockingGrant extends FakeConnector {
      override async grant(account: ConnectorAccount, ref: ExternalRef) {
        markEntered();
        await gate;
        const result = await super.grant(account, ref);
        if (mode === "lost")
          throw new ConnectorError("retryable", "system_unavailable", "Response lost");
        return result;
      }

      override async revoke(account: ConnectorAccount, ref: ExternalRef) {
        if (
          mode === "cleanup-failed" &&
          !cleanupFailed &&
          this.memberships.get(ref.object)?.has(account.externalId)
        ) {
          cleanupFailed = true;
          throw new ConnectorError("retryable", "system_unavailable", "Cleanup unavailable");
        }
        return super.revoke(account, ref);
      }
    }
    const connector = new BlockingGrant({
      accounts: [{ externalId: "sync-race", login: "sync.race" }],
      groups: { "/race": "Race" },
    });
    const outbox = createOutbox({ boss });
    const deps = {
      resolveConnector: () => connector,
      outbox,
      notify: async () => {},
      reconcileConfig: { systems: [] },
    };
    const syncDb = openNamedDb(tdb.appUrl, "sync-race-grant");
    const revokeDb = openNamedDb(tdb.appUrl, "sync-race-revoke");
    const ctx = {
      db: syncDb,
      clock,
      signal: new AbortController().signal,
      attempt: 1,
      retryCount: 0,
      retryLimit: 3,
    };
    let transactions = 0;
    const failingDb: DopuskDatabase = new Proxy(syncDb, {
      get(target, property) {
        if (property === "transaction") {
          return () => {
            transactions += 1;
            if (transactions === 2) throw new Error("Phase 2 unavailable");
            return target.transaction();
          };
        }
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const sync = executeSyncGrant(
      { ...ctx, db: mode === "commit-failed" ? failingDb : syncDb },
      task,
      deps,
    );
    let revoke: Promise<unknown> | undefined;
    try {
      await Promise.race([entered, sync]);
      expect(await grantLocksHeldBy(tdb.ownerDb, "sync-race-grant")).toEqual([]);
      let settled = false;
      revoke = revokeGrant(
        revokeDb,
        {
          kind: "user",
          userId: "sync-race-user",
          personId: Number(person.id),
          login: "sync.race",
          role: "user",
          locale: "en",
        },
        Number(grant.id),
        { giveUp: true },
        { clock, outbox, notify: async () => {} },
      );
      void revoke.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "sync-race-revoke",
          blocker: "sync-race-grant",
          settled: () => settled,
        }),
      ).toBe("settled");
      await revoke;
      const row = await tdb.appDb
        .selectFrom("outbox_task")
        .selectAll()
        .where("grant_id", "=", grant.id)
        .where("idempotency_key", "like", "%:revoking:%")
        .executeTakeFirstOrThrow();
      const revokeTask = { ...task, id: row.id, idempotencyKey: row.idempotency_key };
      expect(await executeSyncGrant(ctx, revokeTask, deps)).toMatchObject({ status: "revoked" });
      release();
      if (mode === "lost") {
        await expect(sync).rejects.toMatchObject({ kind: "retryable" });
      } else if (mode === "commit-failed") {
        await expect(sync).rejects.toThrow("Phase 2 unavailable");
        await executeSyncGrant(ctx, task, deps);
      } else if (mode === "cleanup-failed") {
        await expect(sync).rejects.toMatchObject({ kind: "retryable" });
        const compensation = await tdb.appDb
          .selectFrom("outbox_task")
          .selectAll()
          .where("grant_id", "=", grant.id)
          .where("idempotency_key", "like", "%:compensate:%")
          .executeTakeFirstOrThrow();
        const events: string[] = [];
        await tdb.appDb.transaction().execute((trx) =>
          failSyncGrant(
            trx,
            {
              id: compensation.id,
              grantId: grant.id,
              idempotencyKey: compensation.idempotency_key,
            },
            { kind: "retryable", code: "system_unavailable", message: "Cleanup unavailable" },
            {
              notify: async (_trx, event) => {
                events.push(event.event);
              },
            },
            { clock },
          ),
        );
        expect(events).toEqual(["revoke.failed"]);
        await executeSyncGrant(
          ctx,
          {
            ...task,
            id: compensation.id,
            idempotencyKey: compensation.idempotency_key,
            payload: compensation.payload,
          },
          deps,
        );
      } else {
        expect(await sync).toEqual({ status: "revoked", result: "noop" });
      }
      if (mode === "replacement") {
        const replacement = await tdb.appDb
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
        await tdb.appDb
          .insertInto("access_grant_source")
          .values({ grant_id: replacement.id })
          .execute();
        await connector.grant({ externalId: "sync-race" }, { object: "/race" });
        const compensation = await tdb.appDb
          .selectFrom("outbox_task")
          .selectAll()
          .where("grant_id", "=", grant.id)
          .where("idempotency_key", "like", "%:compensate:%")
          .executeTakeFirstOrThrow();
        await executeSyncGrant(
          ctx,
          {
            ...task,
            id: compensation.id,
            idempotencyKey: compensation.idempotency_key,
            payload: compensation.payload,
          },
          deps,
        );
        expect(connector.memberships.get("/race")?.has("sync-race")).toBe(true);
        return;
      }
      expect(
        (
          await tdb.appDb
            .selectFrom("access_grant")
            .select("status")
            .where("id", "=", grant.id)
            .executeTakeFirstOrThrow()
        ).status,
      ).toBe("revoked");
      expect(connector.memberships.get("/race")?.has("sync-race") ?? false).toBe(false);
    } finally {
      release();
      await Promise.allSettled([sync, revoke]);
      await Promise.all([syncDb.destroy(), revokeDb.destroy()]);
    }
  },
  20_000,
);

it("reconciles an active replacement when a delayed concurrent revoke removes its membership", async () => {
  const person = await tdb.ownerDb
    .insertInto("person")
    .values({
      login: "sync.f1",
      full_name: "Sync F1",
      email: "sync.f1@example.com",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await tdb.ownerDb
    .insertInto("target_system")
    .values({ code: "sync-f1", name: "Sync F1", connector_type: "keycloak", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await tdb.ownerDb
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "sync-f1",
      name: "Sync F1",
      external_ref: JSON.stringify({ object: "/f1" }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb
    .insertInto("external_account")
    .values({
      system_id: system.id,
      person_id: person.id,
      external_id: "f1-user",
      login: "sync.f1",
    })
    .execute();
  const grant = await tdb.ownerDb
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: entitlement.id,
      origin: "import",
      status: "revoking",
      revoke_reason: "manual",
      valid_from: clock.now(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const firstTask = (await tdb.appDb.transaction().execute((trx) =>
    enqueueOutboxTask(trx, boss, {
      operation: "sync_grant",
      grantId: grant.id,
      grantStatus: "revoking",
    }),
  )) as OutboxTaskFor<"sync_grant">;
  const secondTask = (await tdb.appDb.transaction().execute((trx) =>
    enqueueOutboxTask(trx, boss, {
      operation: "sync_grant",
      grantId: grant.id,
      idempotencyKey: `sync_grant:${grant.id}:parallel-delayed-revoke`,
    }),
  )) as OutboxTaskFor<"sync_grant">;
  let releaseFirst = () => {};
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let releaseSecond = () => {};
  const secondGate = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  let markFirst = () => {};
  const firstEntered = new Promise<void>((resolve) => {
    markFirst = resolve;
  });
  let markSecond = () => {};
  const secondEntered = new Promise<void>((resolve) => {
    markSecond = resolve;
  });
  let calls = 0;
  class TwoGateRevoke extends FakeConnector {
    override async revoke(account: ConnectorAccount, ref: ExternalRef) {
      calls += 1;
      if (calls === 1) {
        markFirst();
        await firstGate;
      } else {
        markSecond();
        await secondGate;
      }
      return super.revoke(account, ref);
    }
  }
  const connector = new TwoGateRevoke({
    accounts: [{ externalId: "f1-user", login: "sync.f1" }],
    groups: { "/f1": "F1" },
    members: { "/f1": ["f1-user"] },
  });
  const outbox = createOutbox({ boss });
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox,
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };
  const firstDb = openNamedDb(tdb.appUrl, "sync-f1-first");
  const secondDb = openNamedDb(tdb.appUrl, "sync-f1-second");
  const ctx = (db: DopuskDatabase) => ({
    db,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 3,
  });
  const first = executeSyncGrant(ctx(firstDb), firstTask, deps);
  let second: Promise<Awaited<typeof first>> | undefined;
  try {
    await Promise.race([firstEntered, first]);
    second = executeSyncGrant(ctx(secondDb), secondTask, deps);
    await secondEntered;
    releaseFirst();
    expect(await first).toMatchObject({ status: "revoked" });
    const replacement = await tdb.ownerDb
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
    await tdb.ownerDb
      .insertInto("access_grant_source")
      .values({ grant_id: replacement.id })
      .execute();
    await connector.grant({ externalId: "f1-user" }, { object: "/f1" });
    expect(connector.memberships.get("/f1")?.has("f1-user")).toBe(true);
    releaseSecond();
    expect(await second).toEqual({ status: "revoked", result: "noop" });
    expect(connector.memberships.get("/f1")?.has("f1-user") ?? false).toBe(false);
    const repair = await tdb.appDb
      .selectFrom("outbox_task")
      .selectAll()
      .where("idempotency_key", "=", `sync_grant:${replacement.id}:reconcile:${secondTask.id}`)
      .executeTakeFirst();
    expect(repair).toBeDefined();
    if (!repair) return;
    await executeSyncGrant(
      ctx(tdb.appDb),
      {
        ...secondTask,
        id: repair.id,
        grantId: repair.grant_id ?? secondTask.grantId,
        idempotencyKey: repair.idempotency_key,
        payload: repair.payload,
      },
      deps,
    );
    expect(connector.memberships.get("/f1")?.has("f1-user")).toBe(true);
  } finally {
    releaseFirst();
    releaseSecond();
    await Promise.allSettled([first, second]);
    await Promise.all([firstDb.destroy(), secondDb.destroy()]);
  }
}, 20_000);

it("keeps revocation failure visible when a late grant finishes on a revoking grant", async () => {
  const person = await tdb.ownerDb
    .insertInto("person")
    .values({
      login: "sync.f3",
      full_name: "Sync F3",
      email: "sync.f3@example.com",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await tdb.ownerDb
    .insertInto("target_system")
    .values({ code: "sync-f3", name: "Sync F3", connector_type: "keycloak", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await tdb.ownerDb
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "sync-f3",
      name: "Sync F3",
      external_ref: JSON.stringify({ object: "/f3" }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb
    .insertInto("external_account")
    .values({
      system_id: system.id,
      person_id: person.id,
      external_id: "f3-user",
      login: "sync.f3",
    })
    .execute();
  const grant = await tdb.ownerDb
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: entitlement.id,
      origin: "import",
      status: "pending",
      valid_from: clock.now(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb.insertInto("access_grant_source").values({ grant_id: grant.id }).execute();
  const lateTask = (await tdb.appDb.transaction().execute((trx) =>
    enqueueOutboxTask(trx, boss, {
      operation: "sync_grant",
      grantId: grant.id,
      grantStatus: "pending",
    }),
  )) as OutboxTaskFor<"sync_grant">;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markEntered = () => {};
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  class F3Connector extends FakeConnector {
    override async grant(account: ConnectorAccount, ref: ExternalRef) {
      markEntered();
      await gate;
      return super.grant(account, ref);
    }
  }
  const connector = new F3Connector({
    accounts: [{ externalId: "f3-user", login: "sync.f3" }],
    groups: { "/f3": "F3" },
  });
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox: createOutbox({ boss }),
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };
  const lateDb = openNamedDb(tdb.appUrl, "sync-f3-late");
  const late = executeSyncGrant(
    {
      db: lateDb,
      clock,
      signal: new AbortController().signal,
      attempt: 1,
      retryCount: 0,
      retryLimit: 3,
    },
    lateTask,
    deps,
  );
  try {
    await Promise.race([entered, late]);
    const request = await tdb.appDb
      .insertInto("request")
      .values({
        kind: "offboarding",
        author_id: person.id,
        beneficiary_id: person.id,
        justification: "Offboarding",
        status: "in_progress",
        created_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .updateTable("person")
      .set({ status: "disabled", disabled_at: clock.now() })
      .where("id", "=", person.id)
      .execute();
    await tdb.ownerDb
      .updateTable("access_grant")
      .set({ status: "revoking", revoke_reason: "offboarding" })
      .where("id", "=", grant.id)
      .execute();
    const revokeTask = (await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, boss, {
        operation: "sync_grant",
        grantId: grant.id,
        idempotencyKey: `sync_grant:${grant.id}:revoking:${request.id}`,
      }),
    )) as OutboxTaskFor<"sync_grant">;
    release();
    expect(await late).toEqual({ status: "revoking", result: "noop" });
    expect(connector.memberships.get("/f3")?.has("f3-user") ?? false).toBe(false);
    const compensation = await tdb.appDb
      .selectFrom("outbox_task")
      .selectAll()
      .where("grant_id", "=", grant.id)
      .where("idempotency_key", "like", "%:compensate:%")
      .executeTakeFirstOrThrow();
    expect(compensation.id > revokeTask.id).toBe(true);
    expect(compensation.status).toBe("queued");
    await tdb.appDb
      .updateTable("outbox_task")
      .set({
        status: "failed",
        last_error: "Revoke failed",
        result: { kind: "permanent", code: "group_missing" },
        finished_at: clock.now(),
      })
      .where("id", "=", revokeTask.id)
      .execute();
    const events: string[] = [];
    await tdb.appDb.transaction().execute((trx) =>
      failSyncGrant(
        trx,
        revokeTask,
        { kind: "permanent", code: "group_missing", message: "Revoke failed" },
        {
          notify: async (_trx, event) => {
            events.push(event.event);
          },
        },
        { clock },
      ),
    );
    expect(events).toEqual(["revoke.failed"]);
    expect(
      await tdb.appDb
        .selectFrom("audit_event")
        .select("id")
        .where("action", "=", "grant.failed")
        .where("object_id", "=", grant.id)
        .execute(),
    ).toHaveLength(1);
    expect(
      (
        await tdb.appDb
          .selectFrom("access_grant")
          .select("status")
          .where("id", "=", grant.id)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe("revoking");
    expect(
      await tdb.appDb
        .transaction()
        .execute((trx) => recalculateOffboardingStatus(trx, person.id, clock.now())),
    ).toBe("in_progress");
    expect(
      await executeSyncGrant(
        {
          db: lateDb,
          clock,
          signal: new AbortController().signal,
          attempt: 1,
          retryCount: 0,
          retryLimit: 3,
        },
        {
          ...lateTask,
          id: compensation.id,
          idempotencyKey: compensation.idempotency_key,
          payload: compensation.payload,
        },
        deps,
      ),
    ).toMatchObject({ status: "revoked" });
    expect(
      (
        await tdb.appDb
          .selectFrom("access_grant")
          .select("status")
          .where("id", "=", grant.id)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe("revoked");
    expect(
      await tdb.appDb
        .transaction()
        .execute((trx) => recalculateOffboardingStatus(trx, person.id, clock.now())),
    ).toBe("completed");
  } finally {
    release();
    await Promise.allSettled([late]);
    await lateDb.destroy();
  }
}, 20_000);

it("settles a revoking service grant from its compensation task and reports revoke failure", async () => {
  const owner = await tdb.ownerDb
    .insertInto("person")
    .values({
      login: "sync.f3s.owner",
      full_name: "Owner F3S",
      email: "sync.f3s.owner@example.com",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const person = await tdb.ownerDb
    .insertInto("person")
    .values({
      login: "sync.f3s.service",
      full_name: "Service F3S",
      kind: "service",
      owner_id: owner.id,
      purpose: "Automation",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await tdb.ownerDb
    .insertInto("target_system")
    .values({ code: "sync-f3s", name: "Sync F3S", connector_type: "keycloak", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await tdb.ownerDb
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "sync-f3s",
      name: "Sync F3S",
      external_ref: JSON.stringify({ object: "/f3s" }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const grant = await tdb.ownerDb
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: entitlement.id,
      origin: "import",
      status: "pending",
      valid_from: clock.now(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb.insertInto("access_grant_source").values({ grant_id: grant.id }).execute();
  const lateTask = (await tdb.appDb.transaction().execute((trx) =>
    enqueueOutboxTask(trx, boss, {
      operation: "sync_grant",
      grantId: grant.id,
      grantStatus: "pending",
    }),
  )) as OutboxTaskFor<"sync_grant">;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markEntered = () => {};
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  let revokeCalls = 0;
  class F3ServiceConnector extends FakeConnector {
    async createServiceAccount() {
      markEntered();
      await gate;
      return {
        result: "changed" as const,
        account: { externalId: "f3s-bot" },
        credentialId: "f3s-credential",
        expiresAt: new Date("2027-01-01T00:00:00.000Z"),
      };
    }
    override async revoke() {
      revokeCalls += 1;
      if (revokeCalls === 1) {
        throw new ConnectorError("retryable", "system_unavailable", "Revoke unavailable");
      }
      return { result: "changed" as const };
    }
  }
  const connector = new F3ServiceConnector({
    capabilities: ["credentials"],
    groups: { "/f3s": "F3S" },
  });
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox: createOutbox({ boss }),
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };
  const lateDb = openNamedDb(tdb.appUrl, "sync-f3s-late");
  const ctx = {
    db: lateDb,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 3,
  };
  const late = executeSyncGrant(ctx, lateTask, deps);
  try {
    await Promise.race([entered, late]);
    await tdb.ownerDb
      .updateTable("access_grant")
      .set({ status: "revoking", revoke_reason: "manual" })
      .where("id", "=", grant.id)
      .execute();
    const revokeTask = (await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, boss, {
        operation: "sync_grant",
        grantId: grant.id,
        idempotencyKey: `sync_grant:${grant.id}:revoking:manual`,
      }),
    )) as OutboxTaskFor<"sync_grant">;
    release();
    await expect(late).rejects.toMatchObject({ kind: "retryable" });
    const compensation = await tdb.appDb
      .selectFrom("outbox_task")
      .selectAll()
      .where("grant_id", "=", grant.id)
      .where("idempotency_key", "like", "%:compensate:%")
      .executeTakeFirstOrThrow();
    expect(compensation.id > revokeTask.id).toBe(true);
    expect(compensation.status).toBe("queued");
    await tdb.appDb
      .updateTable("outbox_task")
      .set({
        status: "failed",
        last_error: "Revoke failed",
        result: { kind: "permanent", code: "group_missing" },
        finished_at: clock.now(),
      })
      .where("id", "=", revokeTask.id)
      .execute();
    const events: string[] = [];
    await tdb.appDb.transaction().execute((trx) =>
      failSyncGrant(
        trx,
        revokeTask,
        { kind: "permanent", code: "group_missing", message: "Revoke failed" },
        {
          notify: async (_trx, event) => {
            events.push(event.event);
          },
        },
        { clock },
      ),
    );
    expect(events).toEqual(["revoke.failed"]);
    expect(
      await tdb.appDb
        .selectFrom("audit_event")
        .select("id")
        .where("action", "=", "grant.failed")
        .where("object_id", "=", grant.id)
        .execute(),
    ).toHaveLength(1);
    expect(
      await executeSyncGrant(
        ctx,
        {
          ...lateTask,
          id: compensation.id,
          idempotencyKey: compensation.idempotency_key,
          payload: compensation.payload,
        },
        deps,
      ),
    ).toMatchObject({ status: "revoked" });
    expect(
      (
        await tdb.appDb
          .selectFrom("access_grant")
          .select("status")
          .where("id", "=", grant.id)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe("revoked");
    expect(revokeCalls).toBe(2);
  } finally {
    release();
    await Promise.allSettled([late]);
    await lateDb.destroy();
  }
}, 20_000);

it("reconciles an external level change when the level item is cancelled before the retry", async () => {
  const person = await tdb.ownerDb
    .insertInto("person")
    .values({
      login: "sync.f4",
      full_name: "Level F4",
      email: "sync.f4@example.com",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await tdb.ownerDb
    .insertInto("target_system")
    .values({ code: "sync-f4", name: "Level F4", connector_type: "gitlab", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await tdb.ownerDb
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "sync-f4",
      name: "Level F4",
      external_ref: JSON.stringify({
        object: "group:f4",
        level: "developer",
        maxLevel: "maintainer",
      }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb
    .insertInto("external_account")
    .values({ system_id: system.id, person_id: person.id, external_id: "f4-user" })
    .execute();
  const grant = await tdb.ownerDb
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: entitlement.id,
      origin: "import",
      status: "active",
      valid_from: clock.now(),
      level: "developer",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb
    .insertInto("access_grant_source")
    .values({ grant_id: grant.id, level: "developer" })
    .execute();
  const request = await tdb.appDb
    .insertInto("request")
    .values({
      kind: "access",
      author_id: person.id,
      beneficiary_id: person.id,
      justification: "Adjust access",
      status: "in_progress",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const item = await tdb.appDb
    .insertInto("request_item")
    .values({
      request_id: request.id,
      entitlement_id: entitlement.id,
      kind: "level",
      grant_id: grant.id,
      status: "approved",
      level: "maintainer",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const task = (await tdb.appDb.transaction().execute((trx) =>
    enqueueOutboxTask(trx, boss, {
      operation: "sync_grant",
      grantId: grant.id,
      idempotencyKey: `sync_grant:${grant.id}:level:${item.id}`,
    }),
  )) as OutboxTaskFor<"sync_grant">;
  let calls = 0;
  let externalLevel = "developer";
  class F4Connector extends FakeConnector {
    override async grant(_account: ConnectorAccount, _ref: ExternalRef, options?: GrantOptions) {
      calls += 1;
      externalLevel = options?.level ?? externalLevel;
      if (calls === 1) {
        throw new ConnectorError("retryable", "system_unavailable", "Response lost");
      }
      return { result: "changed" as const };
    }
  }
  const connector = new F4Connector({
    accounts: [{ externalId: "f4-user" }],
    groups: { "group:f4": "F4" },
  });
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox: createOutbox({ boss }),
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };
  const ctx = {
    db: tdb.appDb,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 3,
  };
  await expect(executeSyncGrant(ctx, task, deps)).rejects.toMatchObject({ kind: "retryable" });
  expect(externalLevel).toBe("maintainer");
  await tdb.appDb
    .updateTable("request_item")
    .set({ status: "cancelled", cancel_reason: "author_cancelled" })
    .where("id", "=", item.id)
    .execute();
  const stored = await tdb.appDb
    .selectFrom("outbox_task")
    .select("payload")
    .where("id", "=", task.id)
    .executeTakeFirstOrThrow();
  expect(await executeSyncGrant(ctx, { ...task, payload: stored.payload }, deps)).toEqual({
    status: "active",
    result: "noop",
  });
  expect(externalLevel).toBe("maintainer");
  const repair = await tdb.appDb
    .selectFrom("outbox_task")
    .selectAll()
    .where("idempotency_key", "=", `sync_grant:${grant.id}:reconcile-sync:${task.id}:1`)
    .executeTakeFirst();
  expect(repair).toBeDefined();
  if (!repair) return;
  const cleared = await tdb.appDb
    .selectFrom("outbox_task")
    .select("payload")
    .where("id", "=", task.id)
    .executeTakeFirstOrThrow();
  expect(cleared.payload).toEqual({});
  await executeSyncGrant(
    ctx,
    { ...task, id: repair.id, idempotencyKey: repair.idempotency_key, payload: repair.payload },
    deps,
  );
  expect(externalLevel).toBe("developer");
}, 20_000);

it("waits for a worker revocation on the service lock before creating a replacement token", async () => {
  const owner = await tdb.ownerDb
    .insertInto("person")
    .values({
      login: "sync.f5.owner",
      full_name: "Owner F5",
      email: "sync.f5.owner@example.com",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const person = await tdb.ownerDb
    .insertInto("person")
    .values({
      login: "sync.f5.service",
      full_name: "Service F5",
      kind: "service",
      owner_id: owner.id,
      purpose: "Automation",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await tdb.ownerDb
    .insertInto("target_system")
    .values({ code: "sync-f5", name: "Sync F5", connector_type: "keycloak", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const firstEntitlement = await tdb.ownerDb
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "sync-f5-one",
      name: "Sync F5 One",
      external_ref: JSON.stringify({ object: "/f5-one" }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const secondEntitlement = await tdb.ownerDb
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "sync-f5-two",
      name: "Sync F5 Two",
      external_ref: JSON.stringify({ object: "/f5-two" }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const account = await tdb.ownerDb
    .insertInto("external_account")
    .values({
      system_id: system.id,
      person_id: person.id,
      external_id: "f5-bot",
      login: "f5-bot",
      created_by_dopusk: true,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const firstGrant = await tdb.ownerDb
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: firstEntitlement.id,
      origin: "import",
      status: "revoking",
      revoke_reason: "manual",
      valid_from: clock.now(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb
    .insertInto("service_credential")
    .values({
      grant_id: firstGrant.id,
      external_account_id: account.id,
      external_id: "f5-credential",
      expires_at: new Date("2027-01-01T00:00:00.000Z"),
    })
    .execute();
  const revokeTask = (await tdb.appDb.transaction().execute((trx) =>
    enqueueOutboxTask(trx, boss, {
      operation: "sync_grant",
      grantId: firstGrant.id,
      idempotencyKey: `sync_grant:${firstGrant.id}:revoking:manual`,
    }),
  )) as OutboxTaskFor<"sync_grant">;
  const secondGrant = await tdb.ownerDb
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: secondEntitlement.id,
      origin: "import",
      status: "pending",
      valid_from: clock.now(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb
    .insertInto("access_grant_source")
    .values({ grant_id: secondGrant.id })
    .execute();
  const grantTask = (await tdb.appDb.transaction().execute((trx) =>
    enqueueOutboxTask(trx, boss, {
      operation: "sync_grant",
      grantId: secondGrant.id,
      grantStatus: "pending",
    }),
  )) as OutboxTaskFor<"sync_grant">;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markEntered = () => {};
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  let createCalls = 0;
  class F5Connector extends FakeConnector {
    async createServiceAccount() {
      createCalls += 1;
      return {
        result: "changed" as const,
        account: { externalId: "f5-bot-new" },
        credentialId: "f5-credential-new",
        expiresAt: new Date("2027-01-01T00:00:00.000Z"),
      };
    }
    override async revoke() {
      markEntered();
      await gate;
      return { result: "changed" as const };
    }
  }
  const connector = new F5Connector({
    capabilities: ["credentials"],
    accounts: [{ externalId: "f5-bot", login: "f5-bot" }],
    groups: { "/f5-one": "F5 One", "/f5-two": "F5 Two" },
  });
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox: createOutbox({ boss }),
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };
  const revokeDb = openNamedDb(tdb.appUrl, "sync-f5-revoke");
  const grantDb = openNamedDb(tdb.appUrl, "sync-f5-grant");
  const ctx = (db: DopuskDatabase) => ({
    db,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 3,
  });
  const revokeSync = executeSyncGrant(ctx(revokeDb), revokeTask, deps);
  let grantSync: Promise<unknown> | undefined;
  let settled = false;
  try {
    await Promise.race([entered, revokeSync]);
    grantSync = executeSyncGrant(ctx(grantDb), grantTask, deps).then(
      (value) => value,
      (error: unknown) => error,
    );
    void grantSync.then(() => {
      settled = true;
    });
    expect(
      await waitForLockWait({
        observer: tdb.ownerDb,
        waiter: "sync-f5-grant",
        blocker: "sync-f5-revoke",
        settled: () => settled,
      }),
    ).toBe("waited");
    release();
    expect(await revokeSync).toMatchObject({ status: "revoked" });
    expect(await grantSync).toMatchObject({ status: "active" });
    expect(
      (
        await tdb.appDb
          .selectFrom("access_grant")
          .select("status")
          .where("id", "=", secondGrant.id)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe("active");
    expect(createCalls).toBe(1);
    expect(
      await tdb.appDb
        .selectFrom("service_credential")
        .select("id")
        .where("grant_id", "=", secondGrant.id)
        .where("revoked_at", "is", null)
        .execute(),
    ).toHaveLength(1);
    expect(
      await tdb.appDb
        .selectFrom("service_credential")
        .select("revoked_at")
        .where("grant_id", "=", firstGrant.id)
        .executeTakeFirstOrThrow(),
    ).not.toEqual({ revoked_at: null });
  } finally {
    release();
    await Promise.allSettled([revokeSync, grantSync]);
    await Promise.all([revokeDb.destroy(), grantDb.destroy()]);
  }
}, 20_000);

it("flushes committed audit logs when finishCompensation fails after a phase commit", async () => {
  const f6Clock = new ManualClock("2026-11-02T09:00:00.000Z");
  const expiresAt = new Date(f6Clock.now().getTime() + 60_000);
  const person = await tdb.ownerDb
    .insertInto("person")
    .values({
      login: "sync.f6.phase",
      full_name: "Sync F6 Phase",
      email: "sync.f6.phase@example.com",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await tdb.ownerDb
    .insertInto("target_system")
    .values({
      code: "sync-f6-phase",
      name: "Sync F6 Phase",
      connector_type: "keycloak",
      mark: 0,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await tdb.ownerDb
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "sync-f6-phase",
      name: "Sync F6 Phase",
      reconcile_mode: "enforce",
      external_ref: JSON.stringify({ object: "/f6-phase" }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb
    .insertInto("external_account")
    .values({
      system_id: system.id,
      person_id: person.id,
      external_id: "f6-phase-user",
      login: "sync.f6.phase",
    })
    .execute();
  const grant = await tdb.ownerDb
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: entitlement.id,
      origin: "import",
      status: "pending",
      valid_from: f6Clock.now(),
      expires_at: expiresAt,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb.insertInto("access_grant_source").values({ grant_id: grant.id }).execute();
  const task = (await tdb.appDb.transaction().execute((trx) =>
    enqueueOutboxTask(trx, boss, {
      operation: "sync_grant",
      grantId: grant.id,
      grantStatus: "pending",
    }),
  )) as OutboxTaskFor<"sync_grant">;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markEntered = () => {};
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  class F6Connector extends FakeConnector {
    override async grant(account: ConnectorAccount, ref: ExternalRef) {
      markEntered();
      await gate;
      return super.grant(account, ref);
    }
    override async revoke(): Promise<never> {
      throw new ConnectorError("retryable", "system_unavailable", "Cleanup unavailable");
    }
  }
  const connector = new F6Connector({
    accounts: [{ externalId: "f6-phase-user", login: "sync.f6.phase" }],
    groups: { "/f6-phase": "F6 Phase" },
  });
  const logged: { message: string; details?: unknown }[] = [];
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox: createOutbox({ boss }),
    notify: async () => {},
    reconcileConfig: {
      systems: [{ code: "sync-f6-phase", reconcileCeiling: "enforce" }],
    },
    logger: {
      info: (message, details) => {
        logged.push({ message, details });
      },
    },
  };
  const syncDb = openNamedDb(tdb.appUrl, "sync-f6-phase");
  const sync = executeSyncGrant(
    {
      db: syncDb,
      clock: f6Clock,
      signal: new AbortController().signal,
      attempt: 1,
      retryCount: 0,
      retryLimit: 3,
    },
    task,
    deps,
  );
  try {
    await Promise.race([entered, sync]);
    f6Clock.set(new Date(expiresAt.getTime() + 1000));
    release();
    await expect(sync).rejects.toMatchObject({ kind: "retryable" });
    const actions = logged
      .filter((entry) => entry.message === "audit.event")
      .map((entry) => (entry.details as { action?: string }).action);
    expect(actions).toContain("grant.revoked");
    expect(
      await tdb.appDb
        .selectFrom("audit_event")
        .select("id")
        .where("action", "=", "grant.revoked")
        .where("object_id", "=", grant.id)
        .execute(),
    ).toHaveLength(1);
  } finally {
    release();
    await Promise.allSettled([sync]);
    await syncDb.destroy();
  }
}, 20_000);

it("flushes committed audit logs from a recovery transaction before rethrowing", async () => {
  const person = await tdb.ownerDb
    .insertInto("person")
    .values({
      login: "sync.f6.recovery",
      full_name: "Sync F6 Recovery",
      email: "sync.f6.recovery@example.com",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await tdb.ownerDb
    .insertInto("target_system")
    .values({
      code: "sync-f6-recovery",
      name: "Sync F6 Recovery",
      connector_type: "keycloak",
      mark: 0,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await tdb.ownerDb
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "sync-f6-recovery",
      name: "Sync F6 Recovery",
      reconcile_mode: "observe",
      external_ref: JSON.stringify({ object: "/f6-recovery" }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb
    .insertInto("external_account")
    .values({
      system_id: system.id,
      person_id: person.id,
      external_id: "f6-recovery-user",
      login: "sync.f6.recovery",
    })
    .execute();
  const grant = await tdb.ownerDb
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: entitlement.id,
      origin: "import",
      status: "pending",
      valid_from: clock.now(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb.insertInto("access_grant_source").values({ grant_id: grant.id }).execute();
  const task = (await tdb.appDb.transaction().execute((trx) =>
    enqueueOutboxTask(trx, boss, {
      operation: "sync_grant",
      grantId: grant.id,
      grantStatus: "pending",
    }),
  )) as OutboxTaskFor<"sync_grant">;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markEntered = () => {};
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  class F6RecoveryConnector extends FakeConnector {
    override async grant(): Promise<never> {
      markEntered();
      await gate;
      throw new ConnectorError("retryable", "system_unavailable", "Response lost");
    }
  }
  const connector = new F6RecoveryConnector({
    accounts: [{ externalId: "f6-recovery-user", login: "sync.f6.recovery" }],
    groups: { "/f6-recovery": "F6 Recovery" },
  });
  const logged: { message: string; details?: unknown }[] = [];
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox: createOutbox({ boss }),
    notify: async () => {},
    reconcileConfig: { systems: [] },
    logger: {
      info: (message, details) => {
        logged.push({ message, details });
      },
    },
  };
  const syncDb = openNamedDb(tdb.appUrl, "sync-f6-recovery");
  const sync = executeSyncGrant(
    {
      db: syncDb,
      clock,
      signal: new AbortController().signal,
      attempt: 1,
      retryCount: 0,
      retryLimit: 3,
    },
    task,
    deps,
  );
  try {
    await Promise.race([entered, sync]);
    await tdb.ownerDb
      .updateTable("access_grant")
      .set({ status: "revoking", revoke_reason: "expired" })
      .where("id", "=", grant.id)
      .execute();
    release();
    await expect(sync).rejects.toMatchObject({ kind: "retryable" });
    const actions = logged
      .filter((entry) => entry.message === "audit.event")
      .map((entry) => (entry.details as { action?: string }).action);
    expect(actions).toContain("grant.revoked");
    expect(
      (
        await tdb.appDb
          .selectFrom("access_grant")
          .select("status")
          .where("id", "=", grant.id)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe("revoked");
  } finally {
    release();
    await Promise.allSettled([sync]);
    await syncDb.destroy();
  }
}, 20_000);

it("reports offboarding failure when a late grant compensation task fails on a revoking grant", async () => {
  const person = await tdb.ownerDb
    .insertInto("person")
    .values({
      login: "sync.f3.fail",
      full_name: "Sync F3 Fail",
      email: "sync.f3.fail@example.com",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await tdb.ownerDb
    .insertInto("target_system")
    .values({ code: "sync-f3-fail", name: "Sync F3 Fail", connector_type: "keycloak", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await tdb.ownerDb
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "sync-f3-fail",
      name: "Sync F3 Fail",
      external_ref: JSON.stringify({ object: "/f3-fail" }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb
    .insertInto("external_account")
    .values({
      system_id: system.id,
      person_id: person.id,
      external_id: "f3-fail-user",
      login: "sync.f3.fail",
    })
    .execute();
  const grant = await tdb.ownerDb
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: entitlement.id,
      origin: "import",
      status: "pending",
      valid_from: clock.now(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb.insertInto("access_grant_source").values({ grant_id: grant.id }).execute();
  const lateTask = (await tdb.appDb.transaction().execute((trx) =>
    enqueueOutboxTask(trx, boss, {
      operation: "sync_grant",
      grantId: grant.id,
      grantStatus: "pending",
    }),
  )) as OutboxTaskFor<"sync_grant">;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markEntered = () => {};
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  let revokeCalls = 0;
  class F3FailConnector extends FakeConnector {
    override async grant(account: ConnectorAccount, ref: ExternalRef) {
      markEntered();
      await gate;
      return super.grant(account, ref);
    }
    override async revoke(account: ConnectorAccount, ref: ExternalRef) {
      revokeCalls += 1;
      if (revokeCalls === 2) {
        throw new ConnectorError("retryable", "system_unavailable", "Revoke unavailable");
      }
      return super.revoke(account, ref);
    }
  }
  const connector = new F3FailConnector({
    accounts: [{ externalId: "f3-fail-user", login: "sync.f3.fail" }],
    groups: { "/f3-fail": "F3 Fail" },
  });
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox: createOutbox({ boss }),
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };
  const lateDb = openNamedDb(tdb.appUrl, "sync-f3-fail-late");
  const ctx = {
    db: lateDb,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 3,
  };
  const late = executeSyncGrant(ctx, lateTask, deps);
  try {
    await Promise.race([entered, late]);
    const request = await tdb.appDb
      .insertInto("request")
      .values({
        kind: "offboarding",
        author_id: person.id,
        beneficiary_id: person.id,
        justification: "Offboarding",
        status: "in_progress",
        created_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .updateTable("person")
      .set({ status: "disabled", disabled_at: clock.now() })
      .where("id", "=", person.id)
      .execute();
    await tdb.ownerDb
      .updateTable("access_grant")
      .set({ status: "revoking", revoke_reason: "offboarding" })
      .where("id", "=", grant.id)
      .execute();
    const revokeTask = (await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(trx, boss, {
        operation: "sync_grant",
        grantId: grant.id,
        idempotencyKey: `sync_grant:${grant.id}:revoking:${request.id}`,
      }),
    )) as OutboxTaskFor<"sync_grant">;
    release();
    expect(await late).toEqual({ status: "revoking", result: "noop" });
    expect(connector.memberships.get("/f3-fail")?.has("f3-fail-user") ?? false).toBe(false);
    const compensation = await tdb.appDb
      .selectFrom("outbox_task")
      .selectAll()
      .where("grant_id", "=", grant.id)
      .where("idempotency_key", "like", "%:compensate:%")
      .executeTakeFirstOrThrow();
    expect(compensation.id > revokeTask.id).toBe(true);
    expect(compensation.status).toBe("queued");
    await tdb.appDb
      .updateTable("outbox_task")
      .set({
        status: "failed",
        last_error: "Revoke failed",
        result: { kind: "permanent", code: "group_missing" },
        finished_at: clock.now(),
      })
      .where("id", "=", revokeTask.id)
      .execute();
    const events: string[] = [];
    await tdb.appDb.transaction().execute((trx) =>
      failSyncGrant(
        trx,
        revokeTask,
        { kind: "permanent", code: "group_missing", message: "Revoke failed" },
        {
          notify: async (_trx, event) => {
            events.push(event.event);
          },
        },
        { clock },
      ),
    );
    expect(events).toEqual(["revoke.failed"]);
    expect(
      await tdb.appDb
        .selectFrom("audit_event")
        .select("id")
        .where("action", "=", "grant.failed")
        .where("object_id", "=", grant.id)
        .execute(),
    ).toHaveLength(1);
    expect(
      (
        await tdb.appDb
          .selectFrom("access_grant")
          .select("status")
          .where("id", "=", grant.id)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe("revoking");
    await expect(
      executeSyncGrant(
        ctx,
        {
          ...lateTask,
          id: compensation.id,
          idempotencyKey: compensation.idempotency_key,
          payload: compensation.payload,
        },
        deps,
      ),
    ).rejects.toMatchObject({ kind: "retryable" });
    expect(revokeCalls).toBe(2);
    await tdb.appDb
      .updateTable("outbox_task")
      .set({
        status: "failed",
        last_error: "Revoke unavailable",
        result: { kind: "retryable", code: "system_unavailable" },
        finished_at: clock.now(),
      })
      .where("id", "=", compensation.id)
      .execute();
    const compensationEvents: string[] = [];
    await tdb.appDb.transaction().execute((trx) =>
      failSyncGrant(
        trx,
        {
          id: compensation.id,
          grantId: grant.id,
          idempotencyKey: compensation.idempotency_key,
        },
        { kind: "retryable", code: "system_unavailable", message: "Revoke unavailable" },
        {
          notify: async (_trx, event) => {
            compensationEvents.push(event.event);
          },
        },
        { clock },
      ),
    );
    expect(compensationEvents).toEqual(["revoke.failed"]);
    expect(
      (
        await tdb.appDb
          .selectFrom("access_grant")
          .select("status")
          .where("id", "=", grant.id)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe("revoking");
    expect(
      await tdb.appDb
        .transaction()
        .execute((trx) => recalculateOffboardingStatus(trx, person.id, clock.now())),
    ).toBe("failed");
  } finally {
    release();
    await Promise.allSettled([late]);
    await lateDb.destroy();
  }
}, 20_000);

it("queues durable compensation when a late grant finishes while a revocation is queued", async () => {
  const person = await tdb.ownerDb
    .insertInto("person")
    .values({
      login: "sync.r21",
      full_name: "Sync R21",
      email: "sync.r21@example.com",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await tdb.ownerDb
    .insertInto("target_system")
    .values({ code: "sync-r21", name: "Sync R21", connector_type: "keycloak", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await tdb.ownerDb
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "sync-r21",
      name: "Sync R21",
      external_ref: JSON.stringify({ object: "/r21" }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb
    .insertInto("external_account")
    .values({
      system_id: system.id,
      person_id: person.id,
      external_id: "r21-user",
      login: "sync.r21",
    })
    .execute();
  const grant = await tdb.ownerDb
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: entitlement.id,
      origin: "import",
      status: "pending",
      valid_from: clock.now(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb.insertInto("access_grant_source").values({ grant_id: grant.id }).execute();
  const lateTask = (await tdb.appDb.transaction().execute((trx) =>
    enqueueOutboxTask(trx, boss, {
      operation: "sync_grant",
      grantId: grant.id,
      grantStatus: "pending",
    }),
  )) as OutboxTaskFor<"sync_grant">;
  let releaseGrant = () => {};
  const grantGate = new Promise<void>((resolve) => {
    releaseGrant = resolve;
  });
  let markGrantEntered = () => {};
  const grantEntered = new Promise<void>((resolve) => {
    markGrantEntered = resolve;
  });
  let releaseRevoke = () => {};
  const revokeGate = new Promise<void>((resolve) => {
    releaseRevoke = resolve;
  });
  let markRevokeReturned = () => {};
  const revokeReturned = new Promise<void>((resolve) => {
    markRevokeReturned = resolve;
  });
  let revokeCalls = 0;
  class R21Connector extends FakeConnector {
    override async grant(account: ConnectorAccount, ref: ExternalRef) {
      markGrantEntered();
      await grantGate;
      return super.grant(account, ref);
    }
    override async revoke(account: ConnectorAccount, ref: ExternalRef) {
      revokeCalls += 1;
      if (revokeCalls === 1) {
        const result = await super.revoke(account, ref);
        markRevokeReturned();
        await revokeGate;
        return result;
      }
      if (revokeCalls === 2) {
        throw new ConnectorError("retryable", "system_unavailable", "Cleanup unavailable");
      }
      return super.revoke(account, ref);
    }
  }
  const connector = new R21Connector({
    accounts: [{ externalId: "r21-user", login: "sync.r21" }],
    groups: { "/r21": "R21" },
  });
  const outbox = createOutbox({ boss });
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox,
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };
  const lateDb = openNamedDb(tdb.appUrl, "sync-r21-late");
  const revokeDb = openNamedDb(tdb.appUrl, "sync-r21-revoke");
  const ctx = (db: DopuskDatabase) => ({
    db,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 3,
  });
  const late = executeSyncGrant(ctx(lateDb), lateTask, deps);
  let revokeSync: Promise<Awaited<typeof late>> | undefined;
  try {
    await Promise.race([grantEntered, late]);
    await revokeGrant(
      tdb.appDb,
      {
        kind: "user",
        userId: "sync-r21-user",
        personId: Number(person.id),
        login: "sync.r21",
        role: "user",
        locale: "en",
      },
      Number(grant.id),
      { giveUp: true },
      { clock, outbox, notify: async () => {} },
    );
    const revokeRow = await tdb.appDb
      .selectFrom("outbox_task")
      .selectAll()
      .where("grant_id", "=", grant.id)
      .where("idempotency_key", "like", "%:revoking:%")
      .executeTakeFirstOrThrow();
    revokeSync = executeSyncGrant(
      ctx(revokeDb),
      { ...lateTask, id: revokeRow.id, idempotencyKey: revokeRow.idempotency_key },
      deps,
    );
    await Promise.race([revokeReturned, revokeSync]);
    releaseGrant();
    await expect(late).rejects.toMatchObject({ kind: "retryable" });
    const compensations = await tdb.appDb
      .selectFrom("outbox_task")
      .selectAll()
      .where("grant_id", "=", grant.id)
      .where("idempotency_key", "like", "%:compensate:%")
      .execute();
    expect(compensations).toHaveLength(1);
    expect(compensations[0]?.status).toBe("queued");
    releaseRevoke();
    expect(await revokeSync).toMatchObject({ status: "revoked" });
    expect(await executeSyncGrant(ctx(lateDb), lateTask, deps)).toEqual({
      status: "revoked",
      result: "noop",
    });
    expect(connector.memberships.get("/r21")?.has("r21-user") ?? false).toBe(true);
    const compensation = compensations[0];
    if (!compensation) return;
    await executeSyncGrant(
      ctx(lateDb),
      {
        ...lateTask,
        id: compensation.id,
        idempotencyKey: compensation.idempotency_key,
        payload: compensation.payload,
      },
      deps,
    );
    expect(connector.memberships.get("/r21")?.has("r21-user") ?? false).toBe(false);
  } finally {
    releaseGrant();
    releaseRevoke();
    await Promise.allSettled([late, revokeSync]);
    await Promise.all([lateDb.destroy(), revokeDb.destroy()]);
  }
}, 20_000);

it("closes only its own compensation task when a late grant cleanup finishes", async () => {
  const person = await tdb.ownerDb
    .insertInto("person")
    .values({
      login: "sync.r22",
      full_name: "Sync R22",
      email: "sync.r22@example.com",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await tdb.ownerDb
    .insertInto("target_system")
    .values({ code: "sync-r22", name: "Sync R22", connector_type: "keycloak", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await tdb.ownerDb
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "sync-r22",
      name: "Sync R22",
      external_ref: JSON.stringify({ object: "/r22" }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb
    .insertInto("external_account")
    .values({
      system_id: system.id,
      person_id: person.id,
      external_id: "r22-user",
      login: "sync.r22",
    })
    .execute();
  const grant = await tdb.ownerDb
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: entitlement.id,
      origin: "import",
      status: "pending",
      valid_from: clock.now(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb.insertInto("access_grant_source").values({ grant_id: grant.id }).execute();
  const taskA = (await tdb.appDb.transaction().execute((trx) =>
    enqueueOutboxTask(trx, boss, {
      operation: "sync_grant",
      grantId: grant.id,
      idempotencyKey: `sync_grant:${grant.id}:delayed:a`,
    }),
  )) as OutboxTaskFor<"sync_grant">;
  const taskB = (await tdb.appDb.transaction().execute((trx) =>
    enqueueOutboxTask(trx, boss, {
      operation: "sync_grant",
      grantId: grant.id,
      idempotencyKey: `sync_grant:${grant.id}:delayed:b`,
    }),
  )) as OutboxTaskFor<"sync_grant">;
  let releaseGrantA = () => {};
  const grantGateA = new Promise<void>((resolve) => {
    releaseGrantA = resolve;
  });
  let releaseGrantB = () => {};
  const grantGateB = new Promise<void>((resolve) => {
    releaseGrantB = resolve;
  });
  let markGrantA = () => {};
  const grantAEntered = new Promise<void>((resolve) => {
    markGrantA = resolve;
  });
  let markGrantB = () => {};
  const grantBEntered = new Promise<void>((resolve) => {
    markGrantB = resolve;
  });
  let releaseRevokeA = () => {};
  const revokeAGate = new Promise<void>((resolve) => {
    releaseRevokeA = resolve;
  });
  let markRevokeA = () => {};
  const revokeAEntered = new Promise<void>((resolve) => {
    markRevokeA = resolve;
  });
  let grantCalls = 0;
  let revokeCalls = 0;
  class R22Connector extends FakeConnector {
    override async grant(account: ConnectorAccount, ref: ExternalRef) {
      grantCalls += 1;
      if (grantCalls === 1) {
        markGrantA();
        await grantGateA;
      } else {
        markGrantB();
        await grantGateB;
      }
      return super.grant(account, ref);
    }
    override async revoke(account: ConnectorAccount, ref: ExternalRef) {
      revokeCalls += 1;
      if (revokeCalls === 1) {
        const result = await super.revoke(account, ref);
        markRevokeA();
        await revokeAGate;
        return result;
      }
      if (revokeCalls === 2) {
        throw new ConnectorError("retryable", "system_unavailable", "Cleanup unavailable");
      }
      return super.revoke(account, ref);
    }
  }
  const connector = new R22Connector({
    accounts: [{ externalId: "r22-user", login: "sync.r22" }],
    groups: { "/r22": "R22" },
  });
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox: createOutbox({ boss }),
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };
  const dbA = openNamedDb(tdb.appUrl, "sync-r22-a");
  const dbB = openNamedDb(tdb.appUrl, "sync-r22-b");
  const ctx = (db: DopuskDatabase) => ({
    db,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 3,
  });
  const first = executeSyncGrant(ctx(dbA), taskA, deps);
  let second: Promise<Awaited<typeof first>> | undefined;
  try {
    await Promise.race([grantAEntered, first]);
    second = executeSyncGrant(ctx(dbB), taskB, deps);
    await Promise.race([grantBEntered, second]);
    await tdb.ownerDb
      .updateTable("access_grant")
      .set({ status: "revoked", revoked_at: clock.now() })
      .where("id", "=", grant.id)
      .execute();
    releaseGrantA();
    await revokeAEntered;
    releaseGrantB();
    await expect(second).rejects.toMatchObject({ kind: "retryable" });
    const compensationA = await tdb.appDb
      .selectFrom("outbox_task")
      .selectAll()
      .where("idempotency_key", "=", `sync_grant:${grant.id}:compensate:${taskA.id}`)
      .executeTakeFirstOrThrow();
    const compensationB = await tdb.appDb
      .selectFrom("outbox_task")
      .selectAll()
      .where("idempotency_key", "=", `sync_grant:${grant.id}:compensate:${taskB.id}`)
      .executeTakeFirstOrThrow();
    expect(compensationA.status).toBe("queued");
    expect(compensationB.status).toBe("queued");
    releaseRevokeA();
    expect(await first).toEqual({ status: "revoked", result: "noop" });
    expect(
      (
        await tdb.appDb
          .selectFrom("outbox_task")
          .select("status")
          .where("id", "=", compensationA.id)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe("done");
    expect(
      (
        await tdb.appDb
          .selectFrom("outbox_task")
          .select("status")
          .where("id", "=", compensationB.id)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe("queued");
    await executeSyncGrant(
      ctx(dbB),
      {
        ...taskB,
        id: compensationB.id,
        idempotencyKey: compensationB.idempotency_key,
        payload: compensationB.payload,
      },
      deps,
    );
    expect(connector.memberships.get("/r22")?.has("r22-user") ?? false).toBe(false);
  } finally {
    releaseGrantA();
    releaseGrantB();
    releaseRevokeA();
    await Promise.allSettled([first, second]);
    await Promise.all([dbA.destroy(), dbB.destroy()]);
  }
}, 20_000);

it("does not deadlock when a compensation task overlaps a late grant cleanup", async () => {
  const person = await tdb.ownerDb
    .insertInto("person")
    .values({
      login: "sync.r23",
      full_name: "Sync R23",
      email: "sync.r23@example.com",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await tdb.ownerDb
    .insertInto("target_system")
    .values({ code: "sync-r23", name: "Sync R23", connector_type: "keycloak", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await tdb.ownerDb
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "sync-r23",
      name: "Sync R23",
      external_ref: JSON.stringify({ object: "/r23" }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb
    .insertInto("external_account")
    .values({
      system_id: system.id,
      person_id: person.id,
      external_id: "r23-user",
      login: "sync.r23",
    })
    .execute();
  const grant = await tdb.ownerDb
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: entitlement.id,
      origin: "import",
      status: "pending",
      valid_from: clock.now(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb.insertInto("access_grant_source").values({ grant_id: grant.id }).execute();
  const firstTask = (await tdb.appDb.transaction().execute((trx) =>
    enqueueOutboxTask(trx, boss, {
      operation: "sync_grant",
      grantId: grant.id,
      idempotencyKey: `sync_grant:${grant.id}:delayed:first`,
    }),
  )) as OutboxTaskFor<"sync_grant">;
  const secondTask = (await tdb.appDb.transaction().execute((trx) =>
    enqueueOutboxTask(trx, boss, {
      operation: "sync_grant",
      grantId: grant.id,
      idempotencyKey: `sync_grant:${grant.id}:delayed:second`,
    }),
  )) as OutboxTaskFor<"sync_grant">;
  let releaseGrantA = () => {};
  const grantGateA = new Promise<void>((resolve) => {
    releaseGrantA = resolve;
  });
  let releaseGrantB = () => {};
  const grantGateB = new Promise<void>((resolve) => {
    releaseGrantB = resolve;
  });
  let markGrantA = () => {};
  const grantAEntered = new Promise<void>((resolve) => {
    markGrantA = resolve;
  });
  let markGrantB = () => {};
  const grantBEntered = new Promise<void>((resolve) => {
    markGrantB = resolve;
  });
  let releaseRevokeB = () => {};
  const revokeBGate = new Promise<void>((resolve) => {
    releaseRevokeB = resolve;
  });
  let markRevokeB = () => {};
  const revokeBEntered = new Promise<void>((resolve) => {
    markRevokeB = resolve;
  });
  let grantCalls = 0;
  let revokeCalls = 0;
  class R23Connector extends FakeConnector {
    override async grant(account: ConnectorAccount, ref: ExternalRef) {
      grantCalls += 1;
      if (grantCalls === 1) {
        markGrantA();
        await grantGateA;
      } else {
        markGrantB();
        await grantGateB;
      }
      return super.grant(account, ref);
    }
    override async revoke(account: ConnectorAccount, ref: ExternalRef) {
      revokeCalls += 1;
      if (revokeCalls === 1) {
        throw new ConnectorError("retryable", "system_unavailable", "Cleanup unavailable");
      }
      if (revokeCalls === 2) {
        markRevokeB();
        await revokeBGate;
      }
      return super.revoke(account, ref);
    }
  }
  const connector = new R23Connector({
    accounts: [{ externalId: "r23-user", login: "sync.r23" }],
    groups: { "/r23": "R23" },
  });
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox: createOutbox({ boss }),
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };
  const dbA = openNamedDb(tdb.appUrl, "sync-r23-first");
  const dbB = openNamedDb(tdb.appUrl, "sync-r23-second");
  const dbComp = openNamedDb(tdb.appUrl, "sync-r23-comp");
  const dbHelper = openNamedDb(tdb.appUrl, "sync-r23-helper");
  const ctx = (db: DopuskDatabase) => ({
    db,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 3,
  });
  const capture = <T>(promise: Promise<T>) =>
    promise.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
  const first = executeSyncGrant(ctx(dbA), firstTask, deps);
  let second:
    | Promise<{ ok: true; value: Awaited<typeof first> } | { ok: false; error: unknown }>
    | undefined;
  let helper: ReturnType<typeof holdTransaction> | undefined;
  let compensationTask: Promise<unknown> | undefined;
  try {
    await Promise.race([grantAEntered, first]);
    second = capture(executeSyncGrant(ctx(dbB), secondTask, deps));
    await Promise.race([grantBEntered, second]);
    await tdb.ownerDb
      .updateTable("access_grant")
      .set({ status: "revoked", revoked_at: clock.now() })
      .where("id", "=", grant.id)
      .execute();
    releaseGrantA();
    await expect(first).rejects.toMatchObject({ kind: "retryable" });
    releaseGrantB();
    await revokeBEntered;
    const compensationA = await tdb.appDb
      .selectFrom("outbox_task")
      .selectAll()
      .where("idempotency_key", "=", `sync_grant:${grant.id}:compensate:${firstTask.id}`)
      .executeTakeFirstOrThrow();
    helper = holdTransaction(dbHelper, async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`sync_grant:${grant.id}`}, 0))`.execute(
        trx,
      );
    });
    await helper.held;
    const compensationResult = capture(
      executeSyncGrant(
        ctx(dbComp),
        {
          ...firstTask,
          id: compensationA.id,
          idempotencyKey: compensationA.idempotency_key,
          payload: compensationA.payload,
        },
        deps,
      ),
    );
    compensationTask = compensationResult;
    expect(
      await waitForLockWait({
        observer: tdb.ownerDb,
        waiter: "sync-r23-comp",
        blocker: "sync-r23-helper",
        settled: () => false,
      }),
    ).toBe("waited");
    releaseRevokeB();
    await waitForLockedBackend(tdb.ownerDb, "sync-r23-second");
    helper.release();
    await helper.done;
    helper = undefined;
    if (!second) throw new Error("second task was not started");
    const [compensationOutcome, secondOutcome] = await Promise.all([compensationResult, second]);
    expect(compensationOutcome).toMatchObject({ ok: true });
    expect(secondOutcome).toMatchObject({ ok: true });
    expect(connector.memberships.get("/r23")?.has("r23-user") ?? false).toBe(false);
  } finally {
    releaseGrantA();
    releaseGrantB();
    releaseRevokeB();
    if (helper) {
      helper.release();
      await helper.done.catch(() => {});
    }
    await Promise.allSettled([first, second, compensationTask]);
    await Promise.all([dbA.destroy(), dbB.destroy(), dbComp.destroy(), dbHelper.destroy()]);
  }
}, 20_000);

it("keeps blocking a new service token after a failed service compensation and a later noop sync", async () => {
  const owner = await tdb.ownerDb
    .insertInto("person")
    .values({
      login: "sync.r24.owner",
      full_name: "Owner R24",
      email: "sync.r24.owner@example.com",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const person = await tdb.ownerDb
    .insertInto("person")
    .values({
      login: "sync.r24.service",
      full_name: "Service R24",
      kind: "service",
      owner_id: owner.id,
      purpose: "Automation",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await tdb.ownerDb
    .insertInto("target_system")
    .values({ code: "sync-r24", name: "Sync R24", connector_type: "keycloak", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await tdb.ownerDb
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "sync-r24",
      name: "Sync R24",
      external_ref: JSON.stringify({ object: "/r24" }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb
    .insertInto("external_account")
    .values({
      system_id: system.id,
      external_id: "r24-bot-1",
      login: null,
      person_id: null,
      created_by_dopusk: true,
    })
    .execute();
  const firstGrant = await tdb.ownerDb
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: entitlement.id,
      origin: "import",
      status: "failed",
      valid_from: clock.now(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const compensationTask = (await tdb.appDb.transaction().execute((trx) =>
    enqueueOutboxTask(trx, boss, {
      operation: "sync_grant",
      grantId: firstGrant.id,
      idempotencyKey: `sync_grant:${firstGrant.id}:compensate:900001`,
      payload: {
        compensation: true,
        externalId: "r24-bot-1",
        login: null,
        externalRef: { object: "/r24" },
        service: true,
      },
    }),
  )) as OutboxTaskFor<"sync_grant">;
  await tdb.appDb
    .updateTable("outbox_task")
    .set({
      status: "failed",
      last_error: "Revoke failed",
      result: { kind: "permanent", code: "group_missing" },
      finished_at: clock.now(),
    })
    .where("id", "=", compensationTask.id)
    .execute();
  const cascadeTask = (await tdb.appDb.transaction().execute((trx) =>
    enqueueOutboxTask(trx, boss, {
      operation: "sync_grant",
      grantId: firstGrant.id,
      idempotencyKey: `sync_grant:${firstGrant.id}:cascade:1`,
    }),
  )) as OutboxTaskFor<"sync_grant">;
  const createdBots: string[] = [];
  class R24Connector extends FakeConnector {
    async createServiceAccount() {
      const externalId = `r24-bot-${createdBots.length + 2}`;
      createdBots.push(externalId);
      return {
        result: "changed" as const,
        account: { externalId },
        credentialId: `r24-credential-${createdBots.length}`,
        expiresAt: new Date("2027-01-01T00:00:00.000Z"),
      };
    }
  }
  const connector = new R24Connector({
    capabilities: ["credentials"],
    groups: { "/r24": "R24" },
  });
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox: createOutbox({ boss }),
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };
  const ctx = {
    db: tdb.appDb,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 3,
  };
  expect(await executeSyncGrant(ctx, cascadeTask, deps)).toEqual({
    status: "failed",
    result: "noop",
  });
  await tdb.appDb
    .updateTable("outbox_task")
    .set({ status: "done", finished_at: clock.now() })
    .where("id", "=", cascadeTask.id)
    .execute();
  const secondGrant = await tdb.ownerDb
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: entitlement.id,
      origin: "import",
      status: "pending",
      valid_from: clock.now(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb
    .insertInto("access_grant_source")
    .values({ grant_id: secondGrant.id })
    .execute();
  const secondTask = (await tdb.appDb.transaction().execute((trx) =>
    enqueueOutboxTask(trx, boss, {
      operation: "sync_grant",
      grantId: secondGrant.id,
      grantStatus: "pending",
    }),
  )) as OutboxTaskFor<"sync_grant">;
  await expect(executeSyncGrant(ctx, secondTask, deps)).rejects.toMatchObject({
    kind: "retryable",
    code: "service_credential_exists",
  });
  expect(createdBots).toEqual([]);
});

it("does not revoke again on retry after a lost grant response recovered into compensation", async () => {
  const person = await tdb.ownerDb
    .insertInto("person")
    .values({
      login: "sync.f7",
      full_name: "Sync F7",
      email: "sync.f7@example.com",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await tdb.ownerDb
    .insertInto("target_system")
    .values({ code: "sync-f7", name: "Sync F7", connector_type: "keycloak", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await tdb.ownerDb
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "sync-f7",
      name: "Sync F7",
      external_ref: JSON.stringify({ object: "/f7" }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb
    .insertInto("external_account")
    .values({
      system_id: system.id,
      person_id: person.id,
      external_id: "f7-user",
      login: "sync.f7",
    })
    .execute();
  const grant = await tdb.ownerDb
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: entitlement.id,
      origin: "import",
      status: "pending",
      valid_from: clock.now(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb.insertInto("access_grant_source").values({ grant_id: grant.id }).execute();
  const task = (await tdb.appDb.transaction().execute((trx) =>
    enqueueOutboxTask(trx, boss, {
      operation: "sync_grant",
      grantId: grant.id,
      grantStatus: "pending",
    }),
  )) as OutboxTaskFor<"sync_grant">;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markEntered = () => {};
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  let revokeCalls = 0;
  class F7Connector extends FakeConnector {
    override async grant(account: ConnectorAccount, ref: ExternalRef): Promise<never> {
      markEntered();
      await gate;
      await super.grant(account, ref);
      throw new ConnectorError("retryable", "system_unavailable", "Response lost");
    }
    override async revoke(account: ConnectorAccount, ref: ExternalRef) {
      revokeCalls += 1;
      return super.revoke(account, ref);
    }
  }
  const connector = new F7Connector({
    accounts: [{ externalId: "f7-user", login: "sync.f7" }],
    groups: { "/f7": "F7" },
    members: { "/f7": ["f7-user"] },
  });
  const outbox = createOutbox({ boss });
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox,
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };
  const syncDb = openNamedDb(tdb.appUrl, "sync-f7");
  const revokeDb = openNamedDb(tdb.appUrl, "sync-f7-revoke");
  const ctx = (db: DopuskDatabase) => ({
    db,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 3,
  });
  const sync = executeSyncGrant(ctx(syncDb), task, deps);
  try {
    await Promise.race([entered, sync]);
    await revokeGrant(
      revokeDb,
      {
        kind: "user",
        userId: "sync-f7-user",
        personId: Number(person.id),
        login: "sync.f7",
        role: "user",
        locale: "en",
      },
      Number(grant.id),
      { giveUp: true },
      { clock, outbox, notify: async () => {} },
    );
    const revokeRow = await tdb.appDb
      .selectFrom("outbox_task")
      .selectAll()
      .where("grant_id", "=", grant.id)
      .where("idempotency_key", "like", "%:revoking:%")
      .executeTakeFirstOrThrow();
    expect(
      await executeSyncGrant(
        ctx(revokeDb),
        { ...task, id: revokeRow.id, idempotencyKey: revokeRow.idempotency_key },
        deps,
      ),
    ).toMatchObject({ status: "revoked" });
    const revokesBeforeRelease = revokeCalls;
    release();
    await expect(sync).rejects.toMatchObject({ kind: "retryable" });
    expect(revokeCalls).toBe(revokesBeforeRelease + 1);
    const afterRecovery = revokeCalls;
    const stored = await tdb.appDb
      .selectFrom("outbox_task")
      .select("payload")
      .where("id", "=", task.id)
      .executeTakeFirstOrThrow();
    expect(stored.payload).toEqual({});
    const compensation = await tdb.appDb
      .selectFrom("outbox_task")
      .selectAll()
      .where("grant_id", "=", grant.id)
      .where("idempotency_key", "like", "%:compensate:%")
      .executeTakeFirstOrThrow();
    expect(compensation.status).toBe("done");
    expect(await executeSyncGrant(ctx(syncDb), { ...task, payload: stored.payload }, deps)).toEqual(
      { status: "revoked", result: "noop" },
    );
    expect(revokeCalls).toBe(afterRecovery);
    expect(connector.memberships.get("/f7")?.has("f7-user") ?? false).toBe(false);
  } finally {
    release();
    await Promise.allSettled([sync]);
    await Promise.all([syncDb.destroy(), revokeDb.destroy()]);
  }
}, 20_000);

function directContext({ attempt = 1, retryCount = 0 } = {}) {
  return {
    db: tdb.appDb,
    clock,
    signal: new AbortController().signal,
    attempt,
    retryCount,
    retryLimit: 3,
  };
}

function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

async function seedHolder(slug: string) {
  const person = await tdb.ownerDb
    .insertInto("person")
    .values({ login: slug, full_name: slug, email: `${slug}@example.com` })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await tdb.ownerDb
    .insertInto("target_system")
    .values({ code: slug, name: slug, connector_type: "gitlab", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  await tdb.ownerDb
    .insertInto("external_account")
    .values({ system_id: system.id, person_id: person.id, external_id: slug })
    .execute();
  const seedGrant = async (
    code: string,
    object: string,
    status: "active" | "pending",
    personId = person.id,
  ) => {
    const entitlement = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code,
        name: code,
        external_ref: JSON.stringify({ object, level: "developer", maxLevel: "developer" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const grant = await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: personId,
        entitlement_id: entitlement.id,
        origin: "import",
        status,
        valid_from: clock.now(),
        level: "developer",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .insertInto("access_grant_source")
      .values({ grant_id: grant.id, level: "developer" })
      .execute();
    return { grantId: grant.id, entitlementId: entitlement.id };
  };
  return { personId: person.id, seedGrant };
}

async function enqueueSyncTask(grantId: string, idempotencyKey: string) {
  return (await tdb.appDb
    .transaction()
    .execute((trx) =>
      enqueueOutboxTask(trx, boss, { operation: "sync_grant", grantId, idempotencyKey }),
    )) as OutboxTaskFor<"sync_grant">;
}

async function approveLevelChange(
  personId: string,
  grant: { grantId: string; entitlementId: string },
  level: string,
) {
  const request = await tdb.appDb
    .insertInto("request")
    .values({
      kind: "access",
      author_id: personId,
      beneficiary_id: personId,
      justification: "Adjust access",
      status: "in_progress",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const item = await tdb.appDb
    .insertInto("request_item")
    .values({
      request_id: request.id,
      entitlement_id: grant.entitlementId,
      kind: "level",
      grant_id: grant.grantId,
      status: "approved",
      level,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return enqueueSyncTask(grant.grantId, `sync_grant:${grant.grantId}:level:${item.id}`);
}

function queuedTasks(grantId: string, kind: "reconcile-sync" | "cascade" | "compensate") {
  return tdb.appDb
    .selectFrom("outbox_task")
    .selectAll()
    .where("grant_id", "=", grantId)
    .where("idempotency_key", "like", `sync_grant:${grantId}:${kind}:%`)
    .orderBy("id")
    .execute();
}

// Runs the queued tasks of one kind until none is left unrun, and returns their keys.
async function runQueuedTasks(
  template: OutboxTaskFor<"sync_grant">,
  grantId: string,
  kind: "reconcile-sync" | "cascade" | "compensate",
  deps: SyncGrantDeps,
  ran: Set<string> = new Set(),
): Promise<string[]> {
  const keys: string[] = [];
  for (let round = 0; round < 5; round += 1) {
    const rows = (await queuedTasks(grantId, kind)).filter((row) => !ran.has(row.id));
    if (rows.length === 0) return keys;
    for (const row of rows) {
      ran.add(row.id);
      keys.push(row.idempotency_key);
      await executeSyncGrant(
        directContext(),
        {
          ...template,
          id: row.id,
          grantId,
          idempotencyKey: row.idempotency_key,
          payload: row.payload,
        },
        deps,
      );
    }
  }
  throw new Error(`${kind} tasks of grant ${grantId} did not settle`);
}

async function levelOf(grantId: string) {
  const row = await tdb.appDb
    .selectFrom("access_grant")
    .select("level")
    .where("id", "=", grantId)
    .executeTakeFirstOrThrow();
  return row.level;
}

it.each(["old sync first", "old response lost", "level task first"] as const)(
  "converges to the new level when a level change overlaps an older sync, %s",
  async (order) => {
    const slug = `sync-race-${order.replaceAll(" ", "-")}`;
    const holder = await seedHolder(slug);
    const grant = await holder.seedGrant(slug, `group:${slug}`, "active");
    const oldTask = await enqueueSyncTask(grant.grantId, `sync_grant:${grant.grantId}:update:old`);
    const oldEntered = gate();
    const oldMayApply = gate();
    const oldApplied = gate();
    const oldMayReturn = gate();
    const levelApplied = gate();
    const levelMayReturn = gate();
    let externalLevel: string | undefined;
    let oldCalls = 0;
    class RaceConnector extends FakeConnector {
      override async grant(_account: ConnectorAccount, _ref: ExternalRef, options?: GrantOptions) {
        if (options?.level === "developer" && oldCalls === 0) {
          oldCalls += 1;
          oldEntered.open();
          await oldMayApply.opened;
          externalLevel = options.level;
          oldApplied.open();
          await oldMayReturn.opened;
          if (order === "old response lost") {
            throw new ConnectorError("retryable", "system_unavailable", "lost response");
          }
        } else {
          externalLevel = options?.level;
          levelApplied.open();
          await levelMayReturn.opened;
        }
        return { result: "changed" as const };
      }
    }
    const connector = new RaceConnector();
    const deps: SyncGrantDeps = {
      resolveConnector: () => connector,
      outbox: createOutbox({ boss }),
      notify: async () => {},
      reconcileConfig: { systems: [] },
    };
    const old = executeSyncGrant(directContext(), oldTask, deps).then(
      () => undefined,
      (error: unknown) => error,
    );
    let level: Promise<unknown> | undefined;
    try {
      await Promise.race([oldEntered.opened, old]);
      const levelTask = await approveLevelChange(holder.personId, grant, "reporter");
      level = executeSyncGrant(directContext(), levelTask, deps);
      await Promise.race([levelApplied.opened, level]);
      oldMayApply.open();
      await Promise.race([oldApplied.opened, old]);
      expect(externalLevel).toBe("developer");
      if (order === "level task first") {
        levelMayReturn.open();
        await level;
        oldMayReturn.open();
        await old;
      } else {
        oldMayReturn.open();
        await old;
        // A repair queued before the new level is committed would resend the old one.
        expect(await queuedTasks(grant.grantId, "reconcile-sync")).toEqual([]);
        levelMayReturn.open();
        await level;
      }
      const oldError = await old;
      if (order === "old response lost") {
        expect(oldError).toBeInstanceOf(TaskError);
        expect(oldError).toMatchObject({ kind: "retryable" });
      } else {
        expect(oldError).toBeUndefined();
      }
      expect(await levelOf(grant.grantId)).toBe("reporter");
      const repairs = await runQueuedTasks(oldTask, grant.grantId, "reconcile-sync", deps);
      expect(externalLevel).toBe("reporter");
      const repairOf = (taskId: string) => `sync_grant:${grant.grantId}:reconcile-sync:${taskId}:1`;
      // With the level stored first the older sync sees the mismatch itself.
      if (order === "level task first") expect(repairs).toContain(repairOf(oldTask.id));
      else expect(repairs).toEqual([repairOf(levelTask.id)]);
    } finally {
      oldMayApply.open();
      oldMayReturn.open();
      levelMayReturn.open();
      await Promise.allSettled([old, level]);
    }
  },
  20_000,
);

it("queues no repair for a level change that starts after the older sync settled", async () => {
  const slug = "sync-race-none";
  const holder = await seedHolder(slug);
  const grant = await holder.seedGrant(slug, `group:${slug}`, "active");
  const oldTask = await enqueueSyncTask(grant.grantId, `sync_grant:${grant.grantId}:update:old`);
  const entered = gate();
  const release = gate();
  let externalLevel: string | undefined;
  class GatedConnector extends FakeConnector {
    override async grant(_account: ConnectorAccount, _ref: ExternalRef, options?: GrantOptions) {
      entered.open();
      await release.opened;
      externalLevel = options?.level;
      return { result: "changed" as const };
    }
  }
  const connector = new GatedConnector();
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox: createOutbox({ boss }),
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };
  const old = executeSyncGrant(directContext(), oldTask, deps);
  try {
    await Promise.race([entered.opened, old]);
    const levelTask = await approveLevelChange(holder.personId, grant, "reporter");
    release.open();
    await old;
    await executeSyncGrant(directContext(), levelTask, deps);
    expect(externalLevel).toBe("reporter");
    expect(await levelOf(grant.grantId)).toBe("reporter");
    expect(await queuedTasks(grant.grantId, "reconcile-sync")).toEqual([]);
  } finally {
    release.open();
    await Promise.allSettled([old]);
  }
}, 20_000);

it.each(["late grant", "concurrent revoke", "recovered grant"] as const)(
  "restores a descendant after a repeated parent revocation, %s",
  async (path) => {
    const slug = `sync-casc-${path.replaceAll(" ", "-")}`;
    const parentObject = `group:${slug}`;
    const childObject = `${parentObject}/child`;
    const holder = await seedHolder(slug);
    const child = await holder.seedGrant(`${slug}-child`, childObject, "active");
    const parent = await holder.seedGrant(
      `${slug}-parent`,
      parentObject,
      path === "concurrent revoke" ? "active" : "pending",
    );
    const entered = gate();
    const release = gate();
    let gated = false;
    class CascadingConnector extends FakeConnector {
      override async grant(account: ConnectorAccount, ref: ExternalRef, options?: GrantOptions) {
        if (ref.object !== parentObject || gated) return super.grant(account, ref, options);
        gated = true;
        if (path === "recovered grant") {
          await super.grant(account, ref, options);
          throw new ConnectorError("retryable", "system_unavailable", "lost response");
        }
        entered.open();
        await release.opened;
        return super.grant(account, ref, options);
      }
      override async revoke(account: ConnectorAccount, ref: ExternalRef) {
        if (ref.object === parentObject && path === "concurrent revoke" && !gated) {
          gated = true;
          entered.open();
          await release.opened;
        }
        if (ref.object === parentObject) {
          this.memberships.get(childObject)?.delete(account.externalId);
        }
        return super.revoke(account, ref);
      }
    }
    const connector = new CascadingConnector({
      accounts: [{ externalId: slug }],
      groups: { [parentObject]: "Parent", [childObject]: "Child" },
      members: {
        [childObject]: [slug],
        ...(path === "concurrent revoke" ? { [parentObject]: [slug] } : {}),
      },
    });
    const outbox = createOutbox({ boss });
    const deps: SyncGrantDeps = {
      resolveConnector: () => connector,
      outbox,
      notify: async () => {},
      reconcileConfig: { systems: [] },
    };
    const ran = new Set<string>();
    const childIsMember = () => connector.memberships.get(childObject)?.has(slug) ?? false;
    const revokeParent = async () => {
      await revokeGrant(
        tdb.appDb,
        {
          kind: "user",
          userId: slug,
          personId: Number(holder.personId),
          login: slug,
          role: "user",
          locale: "en",
        },
        Number(parent.grantId),
        { giveUp: true },
        { clock, outbox, notify: async () => {} },
      );
      const row = await tdb.appDb
        .selectFrom("outbox_task")
        .select("idempotency_key")
        .where("grant_id", "=", parent.grantId)
        .where("idempotency_key", "like", "%:revoking:%")
        .executeTakeFirstOrThrow();
      return enqueueSyncTask(parent.grantId, row.idempotency_key);
    };
    const parentTask = await enqueueSyncTask(
      parent.grantId,
      `sync_grant:${parent.grantId}:pending:perpetual`,
    );
    const restoreChild = async () => {
      await runQueuedTasks(parentTask, child.grantId, "cascade", deps, ran);
      expect(childIsMember()).toBe(true);
    };

    let first: Promise<unknown> | undefined;
    try {
      if (path === "concurrent revoke") {
        const revoking = await revokeParent();
        const second = await enqueueSyncTask(
          parent.grantId,
          `sync_grant:${parent.grantId}:parallel`,
        );
        first = executeSyncGrant(directContext(), revoking, deps);
        await Promise.race([entered.opened, first]);
        await executeSyncGrant(directContext(), second, deps);
      } else {
        if (path === "late grant") {
          first = executeSyncGrant(directContext(), parentTask, deps);
          await Promise.race([entered.opened, first]);
        } else {
          await expect(executeSyncGrant(directContext(), parentTask, deps)).rejects.toMatchObject({
            kind: "retryable",
          });
        }
        await executeSyncGrant(directContext(), await revokeParent(), deps);
      }
      await restoreChild();

      release.open();
      // The retry finds its saved intent on the revoked grant and revokes once more.
      if (path === "recovered grant") await executeSyncGrant(directContext(), parentTask, deps);
      await first;
      expect(connector.memberships.get(parentObject)?.has(slug) ?? false).toBe(false);
      expect(childIsMember()).toBe(false);
      await restoreChild();
    } finally {
      release.open();
      await Promise.allSettled([first]);
    }
  },
  20_000,
);

it("repairs a call that lands after the repair of a newer level and fails for good", async () => {
  const slug = "sync-race-late";
  const holder = await seedHolder(slug);
  const grant = await holder.seedGrant(slug, `group:${slug}`, "active");
  const oldTask = await enqueueSyncTask(grant.grantId, `sync_grant:${grant.grantId}:update:old`);
  const entered = gate();
  const mayApply = gate();
  let externalLevel: string | undefined;
  let calls = 0;
  class LateConnector extends FakeConnector {
    override async grant(_account: ConnectorAccount, _ref: ExternalRef, options?: GrantOptions) {
      calls += 1;
      if (calls > 1) {
        externalLevel = options?.level;
        return { result: "changed" as const };
      }
      entered.open();
      await mayApply.opened;
      externalLevel = options?.level;
      throw new ConnectorError("retryable", "system_unavailable", "lost response");
    }
  }
  const connector = new LateConnector();
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox: createOutbox({ boss }),
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };
  const ran = new Set<string>();
  const old = executeSyncGrant(directContext({ retryCount: 3 }), oldTask, deps).then(
    () => undefined,
    (error: unknown) => error,
  );
  try {
    await Promise.race([entered.opened, old]);
    const levelTask = await approveLevelChange(holder.personId, grant, "reporter");
    await executeSyncGrant(directContext(), levelTask, deps);
    await runQueuedTasks(oldTask, grant.grantId, "reconcile-sync", deps, ran);
    expect(externalLevel).toBe("reporter");

    mayApply.open();
    const error = await old;
    expect(error).toBeInstanceOf(TaskError);
    expect(error).toMatchObject({ kind: "retryable" });
    expect(externalLevel).toBe("developer");
    await tdb.appDb
      .updateTable("outbox_task")
      .set({ status: "failed", finished_at: clock.now() })
      .where("id", "=", oldTask.id)
      .execute();
    await tdb.appDb
      .transaction()
      .execute((trx) =>
        failSyncGrant(
          trx,
          oldTask,
          { kind: "retryable", message: "lost response" },
          { notify: async () => {} },
          { clock },
        ),
      );

    const repairs = await runQueuedTasks(oldTask, grant.grantId, "reconcile-sync", deps, ran);
    expect(externalLevel).toBe("reporter");
    expect(repairs).toEqual([`sync_grant:${grant.grantId}:reconcile-sync:${oldTask.id}:1`]);
    const stored = await tdb.appDb
      .selectFrom("outbox_task")
      .select("payload")
      .where("id", "=", oldTask.id)
      .executeTakeFirstOrThrow();
    expect(stored.payload).toEqual({});
  } finally {
    mayApply.open();
    await Promise.allSettled([old]);
  }
}, 20_000);

it("does not store a level change the queue gave up on while its call was in flight", async () => {
  const slug = "sync-race-given-up";
  const holder = await seedHolder(slug);
  const grant = await holder.seedGrant(slug, `group:${slug}`, "active");
  const oldTask = await enqueueSyncTask(grant.grantId, `sync_grant:${grant.grantId}:update:old`);
  const oldApplied = gate();
  const oldMayReturn = gate();
  const levelApplied = gate();
  const levelMayReturn = gate();
  let externalLevel: string | undefined;
  class GivenUpConnector extends FakeConnector {
    override async grant(_account: ConnectorAccount, _ref: ExternalRef, options?: GrantOptions) {
      externalLevel = options?.level;
      const isLevel = options?.level === "reporter";
      (isLevel ? levelApplied : oldApplied).open();
      await (isLevel ? levelMayReturn : oldMayReturn).opened;
      return { result: "changed" as const };
    }
  }
  const connector = new GivenUpConnector();
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox: createOutbox({ boss }),
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };
  const old = executeSyncGrant(directContext(), oldTask, deps);
  let level: Promise<unknown> | undefined;
  try {
    await Promise.race([oldApplied.opened, old]);
    const levelTask = await approveLevelChange(holder.personId, grant, "reporter");
    level = executeSyncGrant(directContext(), levelTask, deps);
    await Promise.race([levelApplied.opened, level]);
    // The attempt timed out: the queue failed the task, its failure handler has not run yet.
    await tdb.appDb
      .updateTable("outbox_task")
      .set({ status: "failed", finished_at: clock.now() })
      .where("id", "=", levelTask.id)
      .execute();
    oldMayReturn.open();
    await old;
    levelMayReturn.open();

    expect(await level).toEqual({ status: "active", result: "noop" });
    expect(await levelOf(grant.grantId)).toBe("developer");
    expect(externalLevel).toBe("reporter");
    const repairs = await runQueuedTasks(oldTask, grant.grantId, "reconcile-sync", deps);
    expect(externalLevel).toBe("developer");
    expect(repairs).toEqual([`sync_grant:${grant.grantId}:reconcile-sync:${levelTask.id}:1`]);
  } finally {
    oldMayReturn.open();
    levelMayReturn.open();
    await Promise.allSettled([old, level]);
  }
}, 20_000);

it("records a level overlap without waiting for the level task or its requester", async () => {
  const slug = "sync-race-locks";
  const holder = await seedHolder(slug);
  const grant = await holder.seedGrant(slug, `group:${slug}`, "active");
  const approver = await seedHolder(`${slug}-approver`);
  const oldTask = await enqueueSyncTask(grant.grantId, `sync_grant:${grant.grantId}:update:old`);
  const oldEntered = gate();
  const oldMayReturn = gate();
  const levelEntered = gate();
  const levelMayReturn = gate();
  class GatedConnector extends FakeConnector {
    override async grant(_account: ConnectorAccount, _ref: ExternalRef, options?: GrantOptions) {
      const isLevel = options?.level === "reporter";
      (isLevel ? levelEntered : oldEntered).open();
      await (isLevel ? levelMayReturn : oldMayReturn).opened;
      return { result: "changed" as const };
    }
  }
  const connector = new GatedConnector();
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox: createOutbox({ boss }),
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };
  const oldDb = openNamedDb(tdb.appUrl, "sync-locks-old");
  const levelDb = openNamedDb(tdb.appUrl, "sync-locks-level");
  const holderDb = openNamedDb(tdb.appUrl, "sync-locks-holder");
  const waitForHolder = (waiter: string, pending: Promise<unknown>) => {
    let settled = false;
    const markSettled = () => {
      settled = true;
    };
    void pending.then(markSettled, markSettled);
    return waitForLockWait({
      observer: tdb.ownerDb,
      waiter,
      blocker: "sync-locks-holder",
      settled: () => settled,
    });
  };
  const old = executeSyncGrant({ ...directContext(), db: oldDb }, oldTask, deps);
  let level: Promise<unknown> | undefined;
  let held: ReturnType<typeof holdTransaction> | undefined;
  try {
    await Promise.race([oldEntered.opened, old]);
    const levelTask = await approveLevelChange(holder.personId, grant, "reporter");
    level = executeSyncGrant(
      { ...directContext(), db: levelDb },
      { ...levelTask, requestedBy: approver.personId },
      deps,
    );
    await Promise.race([levelEntered.opened, level]);

    // A people merge updates outbox rows in bulk, in no particular order.
    held = holdTransaction(holderDb, async (trx) => {
      await trx
        .selectFrom("outbox_task")
        .select("id")
        .where("id", "=", levelTask.id)
        .forUpdate()
        .execute();
    });
    await held.held;
    oldMayReturn.open();
    expect(await waitForHolder("sync-locks-old", old)).toBe("settled");
    await old;
    held.release();
    await held.done;

    // An offboarding or a merge holds the person who approved the change.
    held = holdTransaction(holderDb, async (trx) => {
      await trx
        .selectFrom("person")
        .select("id")
        .where("id", "=", approver.personId)
        .forUpdate()
        .execute();
    });
    await held.held;
    levelMayReturn.open();
    expect(await waitForHolder("sync-locks-level", level)).toBe("settled");
    await level;
    expect(await queuedTasks(grant.grantId, "reconcile-sync")).toHaveLength(1);
  } finally {
    held?.release();
    oldMayReturn.open();
    levelMayReturn.open();
    await Promise.allSettled([old, level, held?.done]);
    await Promise.all([oldDb.destroy(), levelDb.destroy(), holderDb.destroy()]);
  }
}, 20_000);

it("does not grant an expired grant again while repairing a race", async () => {
  const slug = "sync-race-expired";
  const holder = await seedHolder(slug);
  const grant = await holder.seedGrant(slug, `group:${slug}`, "active");
  const oldTask = await enqueueSyncTask(grant.grantId, `sync_grant:${grant.grantId}:update:old`);
  const entered = gate();
  const release = gate();
  let calls = 0;
  class GatedConnector extends FakeConnector {
    override async grant() {
      calls += 1;
      entered.open();
      await release.opened;
      return { result: "changed" as const };
    }
  }
  const connector = new GatedConnector();
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox: createOutbox({ boss }),
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };
  const expiresAt = new Date(clock.now().getTime() + 60_000);
  const old = executeSyncGrant(directContext(), oldTask, deps);
  try {
    await Promise.race([entered.opened, old]);
    await tdb.appDb
      .updateTable("access_grant")
      .set({ expires_at: expiresAt })
      .where("id", "=", grant.grantId)
      .execute();
    release.open();
    await old;
    const [repair] = await tdb.appDb
      .selectFrom("outbox_task")
      .selectAll()
      .where("grant_id", "=", grant.grantId)
      .where("idempotency_key", "like", `sync_grant:${grant.grantId}:reconcile%`)
      .execute();
    if (!repair) throw new Error("Missing repair task");

    const afterExpiry = new ManualClock(new Date(expiresAt.getTime() + 60_000));
    expect(
      await executeSyncGrant(
        { ...directContext(), clock: afterExpiry },
        {
          ...oldTask,
          id: repair.id,
          idempotencyKey: repair.idempotency_key,
          payload: repair.payload,
        },
        deps,
      ),
    ).toEqual({ status: "active", result: "noop" });
    expect(calls).toBe(1);
  } finally {
    release.open();
    await Promise.allSettled([old]);
  }
}, 20_000);

it("restores a descendant when the same parent revocation task is delivered again", async () => {
  const slug = "sync-casc-redelivery";
  const parentObject = `group:${slug}`;
  const childObject = `${parentObject}/child`;
  const holder = await seedHolder(slug);
  const child = await holder.seedGrant(`${slug}-child`, childObject, "active");
  const parent = await holder.seedGrant(`${slug}-parent`, parentObject, "pending");
  const first = { entered: gate(), release: gate() };
  const second = { entered: gate(), release: gate() };
  const held: (typeof first)[] = [];
  let lost = false;
  class CascadingConnector extends FakeConnector {
    override async grant(account: ConnectorAccount, ref: ExternalRef, options?: GrantOptions) {
      const result = await super.grant(account, ref, options);
      if (ref.object === parentObject && !lost) {
        lost = true;
        throw new ConnectorError("retryable", "system_unavailable", "lost response");
      }
      return result;
    }
    override async revoke(account: ConnectorAccount, ref: ExternalRef) {
      if (ref.object === parentObject) {
        const delivery = held.shift();
        if (delivery) {
          delivery.entered.open();
          await delivery.release.opened;
        }
        this.memberships.get(childObject)?.delete(account.externalId);
      }
      return super.revoke(account, ref);
    }
  }
  const connector = new CascadingConnector({
    accounts: [{ externalId: slug }],
    groups: { [parentObject]: "Parent", [childObject]: "Child" },
    members: { [childObject]: [slug] },
  });
  const outbox = createOutbox({ boss });
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox,
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };
  const ran = new Set<string>();
  const childIsMember = () => connector.memberships.get(childObject)?.has(slug) ?? false;
  const parentTask = await enqueueSyncTask(
    parent.grantId,
    `sync_grant:${parent.grantId}:pending:perpetual`,
  );
  const restoreChild = async () => {
    await runQueuedTasks(parentTask, child.grantId, "cascade", deps, ran);
    expect(childIsMember()).toBe(true);
  };

  await expect(executeSyncGrant(directContext(), parentTask, deps)).rejects.toMatchObject({
    kind: "retryable",
  });
  await revokeGrant(
    tdb.appDb,
    {
      kind: "user",
      userId: slug,
      personId: Number(holder.personId),
      login: slug,
      role: "user",
      locale: "en",
    },
    Number(parent.grantId),
    { giveUp: true },
    { clock, outbox, notify: async () => {} },
  );
  const revocation = await tdb.appDb
    .selectFrom("outbox_task")
    .select("idempotency_key")
    .where("grant_id", "=", parent.grantId)
    .where("idempotency_key", "like", "%:revoking:%")
    .executeTakeFirstOrThrow();
  const revoking = await enqueueSyncTask(parent.grantId, revocation.idempotency_key);
  await executeSyncGrant(directContext(), revoking, deps);
  await restoreChild();

  // Two executions of one task prepare a revocation from the same saved intent.
  held.push(first, second);
  let earlier: Promise<unknown> | undefined;
  let later: Promise<unknown> | undefined;
  try {
    earlier = executeSyncGrant(directContext({ attempt: 2 }), parentTask, deps);
    await Promise.race([first.entered.opened, earlier]);
    later = executeSyncGrant(directContext({ attempt: 3 }), parentTask, deps);
    await Promise.race([second.entered.opened, later]);

    first.release.open();
    await earlier;
    // Run directly, the cascade row stays queued, as before the runner marks it done.
    await restoreChild();
    second.release.open();
    await later;
    expect(childIsMember()).toBe(false);
    await restoreChild();
  } finally {
    first.release.open();
    second.release.open();
    await Promise.allSettled([earlier, later]);
  }
}, 20_000);

it("repairs a level change call that lands after a newer level change", async () => {
  const slug = "sync-level-late";
  const holder = await seedHolder(slug);
  const grant = await holder.seedGrant(slug, `group:${slug}`, "active");
  const entered = gate();
  const mayApply = gate();
  let externalLevel: string | undefined;
  class LateLevelConnector extends FakeConnector {
    override async grant(_account: ConnectorAccount, _ref: ExternalRef, options?: GrantOptions) {
      if (options?.level === "guest") {
        entered.open();
        await mayApply.opened;
        externalLevel = options.level;
        throw new ConnectorError("retryable", "system_unavailable", "lost response");
      }
      externalLevel = options?.level;
      return { result: "changed" as const };
    }
  }
  const connector = new LateLevelConnector();
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox: createOutbox({ boss }),
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };
  const ran = new Set<string>();
  const oldTask = await approveLevelChange(holder.personId, grant, "guest");
  const old = executeSyncGrant(directContext(), oldTask, deps).then(
    () => undefined,
    (error: unknown) => error,
  );
  try {
    await Promise.race([entered.opened, old]);
    // The attempt timed out: the queue fails the task and its handler closes the change.
    await tdb.appDb
      .updateTable("outbox_task")
      .set({ status: "failed", finished_at: clock.now() })
      .where("id", "=", oldTask.id)
      .execute();
    await tdb.appDb.transaction().execute(async (trx) => {
      await reconcileFailedSync(trx, oldTask, deps.outbox);
      await failSyncGrant(
        trx,
        oldTask,
        { kind: "retryable", message: "Task attempt aborted after timeout" },
        { notify: async () => {} },
        { clock },
      );
    });
    const newTask = await approveLevelChange(holder.personId, grant, "reporter");
    await executeSyncGrant(directContext(), newTask, deps);
    await runQueuedTasks(oldTask, grant.grantId, "reconcile-sync", deps, ran);
    expect(externalLevel).toBe("reporter");

    mayApply.open();
    expect(await old).toBeInstanceOf(TaskError);
    expect(externalLevel).toBe("guest");
    const repairs = await runQueuedTasks(oldTask, grant.grantId, "reconcile-sync", deps, ran);
    expect(repairs).toEqual([`sync_grant:${grant.grantId}:reconcile-sync:${oldTask.id}:1`]);
    expect(externalLevel).toBe("reporter");
    expect(await levelOf(grant.grantId)).toBe("reporter");
  } finally {
    mayApply.open();
    await Promise.allSettled([old]);
  }
}, 20_000);

it.each(["timed out", "delivered again"] as const)(
  "does not store a level change from an attempt the queue discarded, %s",
  async (loss) => {
    const slug = `sync-level-${loss.replaceAll(" ", "-")}`;
    const holder = await seedHolder(slug);
    const grant = await holder.seedGrant(slug, `group:${slug}`, "active");
    const task = await approveLevelChange(holder.personId, grant, "reporter");
    const attempt = new AbortController();
    class DiscardedConnector extends FakeConnector {
      override async grant() {
        if (loss === "timed out") {
          attempt.abort();
        } else {
          // A redelivery claims the row with the next attempt number while this call is in flight.
          await tdb.appDb
            .updateTable("outbox_task")
            .set({ attempts: 2 })
            .where("id", "=", task.id)
            .execute();
        }
        return { result: "changed" as const };
      }
    }
    const connector = new DiscardedConnector();
    const deps: SyncGrantDeps = {
      resolveConnector: () => connector,
      outbox: createOutbox({ boss }),
      notify: async () => {},
      reconcileConfig: { systems: [] },
    };

    expect(
      await executeSyncGrant({ ...directContext(), signal: attempt.signal }, task, deps),
    ).toEqual({ status: "active", result: "noop" });

    expect(await levelOf(grant.grantId)).toBe("developer");
    const item = await tdb.appDb
      .selectFrom("request_item")
      .select("status")
      .where("grant_id", "=", grant.grantId)
      .executeTakeFirstOrThrow();
    expect(item.status).toBe("approved");
    const repairs = await queuedTasks(grant.grantId, "reconcile-sync");
    expect(repairs.map((row) => row.idempotency_key)).toEqual([
      `sync_grant:${grant.grantId}:reconcile-sync:${task.id}:1`,
    ]);
    const stored = await tdb.appDb
      .selectFrom("outbox_task")
      .select("payload")
      .where("id", "=", task.id)
      .executeTakeFirstOrThrow();
    // The intent now belongs to the newer delivery, whose call may still be in flight.
    expect(stored.payload).toEqual(
      loss === "delivered again" ? { syncGrantIntent: expect.anything() } : {},
    );
  },
  20_000,
);

it("keeps the intent of a newer delivery when a discarded attempt fails for good", async () => {
  const slug = "sync-level-superseded";
  const holder = await seedHolder(slug);
  const grant = await holder.seedGrant(slug, `group:${slug}`, "active");
  const task = await approveLevelChange(holder.personId, grant, "reporter");
  const firstEntered = gate();
  const firstMayFail = gate();
  const secondEntered = gate();
  const secondMayReturn = gate();
  let calls = 0;
  class SupersededConnector extends FakeConnector {
    override async grant() {
      calls += 1;
      if (calls === 1) {
        firstEntered.open();
        await firstMayFail.opened;
        throw new ConnectorError("permanent", "system_denied", "refused");
      }
      secondEntered.open();
      await secondMayReturn.opened;
      return { result: "changed" as const };
    }
  }
  const connector = new SupersededConnector();
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox: createOutbox({ boss }),
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };
  const storedTask = () =>
    tdb.appDb
      .selectFrom("outbox_task")
      .select("payload")
      .where("id", "=", task.id)
      .executeTakeFirstOrThrow();
  const first = executeSyncGrant(directContext(), task, deps).then(
    () => undefined,
    (error: unknown) => error,
  );
  let second: Promise<unknown> | undefined;
  try {
    await Promise.race([firstEntered.opened, first]);
    // The first attempt expired and the queue delivered the task again.
    await tdb.appDb
      .updateTable("outbox_task")
      .set({ attempts: 2 })
      .where("id", "=", task.id)
      .execute();
    second = executeSyncGrant(directContext({ attempt: 2, retryCount: 1 }), task, deps);
    await Promise.race([secondEntered.opened, second]);
    firstMayFail.open();
    expect(await first).toMatchObject({ kind: "permanent" });

    const repairs = await queuedTasks(grant.grantId, "reconcile-sync");
    expect(repairs.map((row) => row.idempotency_key)).toEqual([
      `sync_grant:${grant.grantId}:reconcile-sync:${task.id}:1`,
    ]);
    expect((await storedTask()).payload).toEqual({ syncGrantIntent: expect.anything() });

    secondMayReturn.open();
    expect(await second).toEqual({ status: "active", result: "changed" });
  } finally {
    firstMayFail.open();
    secondMayReturn.open();
    await Promise.allSettled([first, second]);
  }
}, 20_000);

it("rolls back a level change when the attempt is aborted while it is being stored", async () => {
  const slug = "sync-level-aborted-write";
  const holder = await seedHolder(slug);
  const grant = await holder.seedGrant(slug, `group:${slug}`, "active");
  const task = await approveLevelChange(holder.personId, grant, "reporter");
  const attempt = new AbortController();
  class AbortedWriteConnector extends FakeConnector {
    override async grant() {
      return { result: "changed" as const };
    }
  }
  const connector = new AbortedWriteConnector();
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox: createOutbox({ boss }),
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };
  const syncDb = openNamedDb(tdb.appUrl, "sync-abort-sync");
  const holderDb = openNamedDb(tdb.appUrl, "sync-abort-holder");
  // Phase 2 updates the item after it has checked the signal and written the level.
  const itemLock = holdTransaction(holderDb, async (trx) => {
    await trx
      .selectFrom("request_item")
      .select("id")
      .where("grant_id", "=", grant.grantId)
      .forUpdate()
      .executeTakeFirstOrThrow();
  });
  let sync: Promise<unknown> | undefined;
  try {
    await itemLock.held;
    let settled = false;
    sync = executeSyncGrant(
      { ...directContext(), db: syncDb, signal: attempt.signal },
      task,
      deps,
    ).finally(() => {
      settled = true;
    });
    expect(
      await waitForLockWait({
        observer: tdb.ownerDb,
        waiter: "sync-abort-sync",
        blocker: "sync-abort-holder",
        settled: () => settled,
      }),
    ).toBe("waited");
    attempt.abort();
    itemLock.release();
    await itemLock.done;

    expect(await sync).toEqual({ status: "active", result: "noop" });
    expect(await levelOf(grant.grantId)).toBe("developer");
    const change = await tdb.appDb
      .selectFrom("request_item")
      .select("status")
      .where("grant_id", "=", grant.grantId)
      .executeTakeFirstOrThrow();
    expect(change.status).toBe("approved");
    const repairs = await queuedTasks(grant.grantId, "reconcile-sync");
    expect(repairs.map((row) => row.idempotency_key)).toEqual([
      `sync_grant:${grant.grantId}:reconcile-sync:${task.id}:1`,
    ]);
  } finally {
    itemLock.release();
    await Promise.allSettled([itemLock.done, sync]);
    await Promise.all([syncDb.destroy(), holderDb.destroy()]);
  }
}, 20_000);

it("queues one repair for a level change the system keeps refusing", async () => {
  const slug = "sync-level-down";
  const holder = await seedHolder(slug);
  const grant = await holder.seedGrant(slug, `group:${slug}`, "active");
  const task = await approveLevelChange(holder.personId, grant, "reporter");
  class DownConnector extends FakeConnector {
    override async grant(): Promise<never> {
      throw new ConnectorError("retryable", "system_unavailable", "unavailable");
    }
  }
  const connector = new DownConnector();
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox: createOutbox({ boss }),
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };

  await expect(executeSyncGrant(directContext(), task, deps)).rejects.toBeInstanceOf(TaskError);
  expect(await queuedTasks(grant.grantId, "reconcile-sync")).toEqual([]);

  const lastAttempt = directContext({ attempt: 4, retryCount: 3 });
  await expect(executeSyncGrant(lastAttempt, task, deps)).rejects.toBeInstanceOf(TaskError);
  const [repair] = await queuedTasks(grant.grantId, "reconcile-sync");
  if (!repair) throw new Error("Missing repair task");
  expect(repair.idempotency_key).toBe(`sync_grant:${grant.grantId}:reconcile-sync:${task.id}:4`);

  // The repair sends what the grant holds, so its own failure queues nothing more.
  await expect(
    executeSyncGrant(
      lastAttempt,
      { ...task, id: repair.id, idempotencyKey: repair.idempotency_key, payload: repair.payload },
      deps,
    ),
  ).rejects.toBeInstanceOf(TaskError);
  expect(await queuedTasks(grant.grantId, "reconcile-sync")).toHaveLength(1);
}, 20_000);

it("lets the failure handler and a late error of one sync finish without a deadlock", async () => {
  const slug = "sync-order-lock";
  const holder = await seedHolder(slug);
  const grant = await holder.seedGrant(slug, `group:${slug}`, "active");
  const task = await enqueueSyncTask(grant.grantId, `sync_grant:${grant.grantId}:update:old`);
  const entered = gate();
  const mayFail = gate();
  class LostConnector extends FakeConnector {
    override async grant(): Promise<never> {
      entered.open();
      await mayFail.opened;
      throw new ConnectorError("retryable", "system_unavailable", "lost response");
    }
  }
  const connector = new LostConnector();
  const outbox = createOutbox({ boss });
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox,
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };
  const syncDb = openNamedDb(tdb.appUrl, "sync-order-sync");
  const handlerDb = openNamedDb(tdb.appUrl, "sync-order-handler");
  const lastAttempt = { ...directContext({ attempt: 4, retryCount: 3 }), db: syncDb };
  const sync = executeSyncGrant(lastAttempt, task, deps).then(
    () => undefined,
    (error: unknown) => error,
  );
  const rowLocked = gate();
  const mayHandle = gate();
  let handled: Promise<void> | undefined;
  try {
    await Promise.race([entered.opened, sync]);
    // The terms move on, and the queue times the attempt out while its call is still in flight.
    await tdb.appDb
      .updateTable("access_grant")
      .set({ level: "reporter" })
      .where("id", "=", grant.grantId)
      .execute();
    await tdb.appDb
      .updateTable("outbox_task")
      .set({ status: "failed", finished_at: clock.now() })
      .where("id", "=", task.id)
      .execute();
    // As the queue's failure handler does: the task row first, then the grant.
    handled = handlerDb.transaction().execute(async (trx) => {
      await trx
        .selectFrom("outbox_task")
        .select("id")
        .where("id", "=", task.id)
        .forUpdate()
        .skipLocked()
        .executeTakeFirstOrThrow();
      rowLocked.open();
      await mayHandle.opened;
      await reconcileFailedSync(trx, task, outbox);
    });
    await Promise.race([rowLocked.opened, handled]);
    mayFail.open();
    let settled = false;
    void sync.then(() => {
      settled = true;
    });
    expect(
      await waitForLockWait({
        observer: tdb.ownerDb,
        waiter: "sync-order-sync",
        blocker: "sync-order-handler",
        settled: () => settled,
      }),
    ).toBe("waited");
    mayHandle.open();
    await handled;
    const error = await sync;
    expect(error).toBeInstanceOf(TaskError);
    expect(error).toMatchObject({ kind: "retryable" });
    // One repair from each side: the handler ran before the call landed, the error path after.
    const repairs = await queuedTasks(grant.grantId, "reconcile-sync");
    expect(repairs.map((row) => row.idempotency_key)).toEqual([
      `sync_grant:${grant.grantId}:reconcile-sync:${task.id}:0`,
      `sync_grant:${grant.grantId}:reconcile-sync:${task.id}:4`,
    ]);
    const stored = await tdb.appDb
      .selectFrom("outbox_task")
      .select("payload")
      .where("id", "=", task.id)
      .executeTakeFirstOrThrow();
    expect(stored.payload).toEqual({});
  } finally {
    mayHandle.open();
    mayFail.open();
    await Promise.allSettled([sync, handled]);
    await Promise.all([syncDb.destroy(), handlerDb.destroy()]);
  }
}, 20_000);

function accountsInSystem(code: string) {
  return tdb.appDb
    .selectFrom("external_account")
    .innerJoin("target_system", "target_system.id", "external_account.system_id")
    .select(["external_account.external_id", "external_account.person_id"])
    .where("target_system.code", "=", code)
    .orderBy("external_account.id")
    .execute();
}

async function linkEventsIn(code: string) {
  const events = await tdb.appDb
    .selectFrom("audit_event")
    .select("action")
    .where("action", "like", "external_account.%")
    .where(sql<boolean>`details ->> 'systemCode' = ${code}`)
    .orderBy("id")
    .execute();
  return events.map(({ action }) => action);
}

async function linkAccount(systemCode: string, externalId: string, personId: string) {
  const system = await tdb.appDb
    .selectFrom("target_system")
    .select("id")
    .where("code", "=", systemCode)
    .executeTakeFirstOrThrow();
  await tdb.ownerDb
    .insertInto("external_account")
    .values({ system_id: system.id, external_id: externalId, person_id: personId })
    .execute();
}

async function statusOf(grantId: string) {
  const grant = await tdb.appDb
    .selectFrom("access_grant")
    .select("status")
    .where("id", "=", grantId)
    .executeTakeFirstOrThrow();
  return grant.status;
}

async function seedPerson(login: string) {
  const person = await tdb.ownerDb
    .insertInto("person")
    .values({ login, full_name: login, email: `${login}@example.com` })
    .returning("id")
    .executeTakeFirstOrThrow();
  return person.id;
}

async function runningTransactionOf(applicationName: string) {
  const { rows } = await sql<{ xid: string }>`
    SELECT backend_xid::text AS xid FROM pg_stat_activity
    WHERE application_name = ${applicationName} AND backend_xid IS NOT NULL
  `.execute(tdb.ownerDb);
  const [running] = rows;
  if (!running || rows.length > 1) throw new Error(`${applicationName} runs ${rows.length} writes`);
  return running.xid;
}

async function transactionStatus(xid: string) {
  const { rows } = await sql<{ status: string | null }>`
    SELECT pg_xact_status(${xid}::text::xid8) AS status
  `.execute(tdb.ownerDb);
  return rows[0]?.status;
}

it.each(["unlinked", "foreign"] as const)(
  "takes a new pass when the new ID is stored during a rebinding, %s row",
  async (stored) => {
    const slug = `sync-rebind-${stored}`;
    const movedId = `${slug}-moved`;
    const holder = await seedHolder(slug);
    const grant = await holder.seedGrant(slug, `group:${slug}`, "pending");
    const other = stored === "foreign" ? await seedPerson(`${slug}-other`) : null;
    const system = await tdb.appDb
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", slug)
      .executeTakeFirstOrThrow();
    const task = await enqueueSyncTask(grant.grantId, `sync_grant:${grant.grantId}:update:moved`);
    class MovedConnector extends FakeConnector {
      override async grant() {
        return { result: "changed" as const, resolvedAccount: { externalId: movedId } };
      }
    }
    const connector = new MovedConnector();
    const deps: SyncGrantDeps = {
      resolveConnector: () => connector,
      outbox: createOutbox({ boss }),
      notify: async () => {},
      reconcileConfig: { systems: [] },
    };
    const syncDb = openNamedDb(tdb.appUrl, `${slug}-sync`);
    const insertDb = openNamedDb(tdb.appUrl, `${slug}-insert`);
    // Not committed yet: the first pass does not see the row, and its update waits for it.
    const insert = holdTransaction(insertDb, async (trx) => {
      await trx
        .insertInto("external_account")
        .values({ system_id: system.id, external_id: movedId, person_id: other })
        .execute();
    });
    let sync: Promise<unknown> | undefined;
    try {
      await insert.held;
      let settled = false;
      sync = executeSyncGrant({ ...directContext(), db: syncDb }, task, deps).finally(() => {
        settled = true;
      });
      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: `${slug}-sync`,
          blocker: `${slug}-insert`,
          settled: () => settled,
        }),
      ).toBe("waited");
      const firstPass = await runningTransactionOf(`${slug}-sync`);
      insert.release();
      await insert.done;

      expect(await sync).toEqual({ status: "active", result: "changed" });
      // Rolled back to a savepoint, the first pass would commit with the second one and keep its
      // locks until then.
      expect(await transactionStatus(firstPass)).toBe("aborted");
      expect(await accountsInSystem(slug)).toEqual([
        { external_id: slug, person_id: stored === "unlinked" ? null : holder.personId },
        { external_id: movedId, person_id: stored === "unlinked" ? holder.personId : other },
      ]);
      expect(await linkEventsIn(slug)).toEqual(
        stored === "unlinked" ? ["external_account.unlinked", "external_account.linked"] : [],
      );
    } finally {
      insert.release();
      await Promise.allSettled([insert.done, sync]);
      await Promise.all([syncDb.destroy(), insertDb.destroy()]);
    }
  },
  20_000,
);

it("reports a link that keeps losing the new ID once and leaves the grant active", async () => {
  const slug = "sync-rebind-exhausted";
  const holder = await seedHolder(slug);
  const grant = await holder.seedGrant(slug, `group:${slug}`, "pending");
  const task = await enqueueSyncTask(grant.grantId, `sync_grant:${grant.grantId}:update:moved`);
  class MovedConnector extends FakeConnector {
    override async grant() {
      return { result: "changed" as const, resolvedAccount: { externalId: `${slug}-moved` } };
    }
  }
  const connector = new MovedConnector();
  const warnings: string[] = [];
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox: createOutbox({ boss }),
    notify: async () => {},
    logger: {
      info: () => {},
      warn: (message) => {
        warnings.push(message);
      },
    },
    reconcileConfig: { systems: [] },
  };
  // A sequence keeps its count when the pass that advanced it is rolled back.
  await sql`CREATE SEQUENCE refused_rebind_passes`.execute(tdb.ownerDb);
  await sql`CREATE FUNCTION refuse_rebind() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
    BEGIN
      PERFORM nextval('refused_rebind_passes');
      RAISE EXCEPTION 'the new ID is taken' USING
        ERRCODE = '23505',
        CONSTRAINT = 'external_account_system_id_external_id_key';
    END
  $$`.execute(tdb.ownerDb);
  await sql`CREATE TRIGGER refuse_rebind BEFORE UPDATE OF external_id ON external_account
    FOR EACH ROW EXECUTE FUNCTION refuse_rebind()`.execute(tdb.ownerDb);
  try {
    expect(await executeSyncGrant(directContext(), task, deps)).toEqual({
      status: "active",
      result: "changed",
    });
    const passes = await sql<{ count: number }>`
      SELECT last_value::int AS count FROM refused_rebind_passes
    `.execute(tdb.ownerDb);
    expect(passes.rows).toEqual([{ count: 3 }]);
  } finally {
    await sql`DROP FUNCTION refuse_rebind() CASCADE`.execute(tdb.ownerDb);
    await sql`DROP SEQUENCE refused_rebind_passes`.execute(tdb.ownerDb);
  }
  expect(warnings).toHaveLength(1);
  expect(await statusOf(grant.grantId)).toBe("active");
  expect(await accountsInSystem(slug)).toEqual([{ external_id: slug, person_id: holder.personId }]);
  expect(await linkEventsIn(slug)).toEqual([]);
}, 20_000);

it.each(["before the link is taken", "while the link waits"] as const)(
  "keeps the account link when the attempt times out after its commit, %s",
  async (moment) => {
    const slug = `sync-late-abort-${moment.startsWith("before") ? "before" : "during"}`;
    const holder = await seedHolder(slug);
    const grant = await holder.seedGrant(slug, `group:${slug}`, "pending");
    const task = await enqueueSyncTask(grant.grantId, `sync_grant:${grant.grantId}:update:moved`);
    const attempt = new AbortController();
    let granted = false;
    class MovedConnector extends FakeConnector {
      override async grant() {
        granted = true;
        return { result: "changed" as const, resolvedAccount: { externalId: `${slug}-moved` } };
      }
    }
    const connector = new MovedConnector();
    const deps: SyncGrantDeps = {
      resolveConnector: () => connector,
      outbox: createOutbox({ boss }),
      notify: async () => {},
      logger: {
        // The audit log is written right after the commit of the activated grant.
        info: () => {
          if (granted && moment === "before the link is taken") attempt.abort();
        },
      },
      reconcileConfig: { systems: [] },
    };
    const syncDb = openNamedDb(tdb.appUrl, `${slug}-sync`);
    const systemDb = openNamedDb(tdb.appUrl, `${slug}-system`);
    // Only the rebinding locks the system row.
    const systemLock = holdTransaction(systemDb, async (trx) => {
      await trx
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", slug)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
    });
    let sync: Promise<unknown> | undefined;
    try {
      await systemLock.held;
      let settled = false;
      sync = executeSyncGrant(
        { ...directContext(), db: syncDb, signal: attempt.signal },
        task,
        deps,
      ).finally(() => {
        settled = true;
      });
      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: `${slug}-sync`,
          blocker: `${slug}-system`,
          settled: () => settled,
        }),
      ).toBe(moment === "before the link is taken" ? "settled" : "waited");
      expect(await statusOf(grant.grantId)).toBe("active");
      attempt.abort();
      systemLock.release();
      await systemLock.done;

      expect(await sync).toEqual({ status: "active", result: "changed" });
      expect(await accountsInSystem(slug)).toEqual([
        { external_id: slug, person_id: holder.personId },
      ]);
      expect(await linkEventsIn(slug)).toEqual([]);
    } finally {
      systemLock.release();
      await Promise.allSettled([systemLock.done, sync]);
      await Promise.all([syncDb.destroy(), systemDb.destroy()]);
    }
  },
  20_000,
);

it("moves the account link only with a call for the terms the grant still has", async () => {
  const slug = "sync-rebind-terms";
  const movedId = `${slug}-moved`;
  const holder = await seedHolder(slug);
  const grant = await holder.seedGrant(slug, `group:${slug}`, "active");
  const task = await enqueueSyncTask(grant.grantId, `sync_grant:${grant.grantId}:update:moved`);
  let changesTerms = true;
  class MovedConnector extends FakeConnector {
    override async grant() {
      if (changesTerms) {
        changesTerms = false;
        await tdb.ownerDb
          .updateTable("access_grant")
          .set({ expires_at: new Date(clock.now().getTime() + 86_400_000) })
          .where("id", "=", grant.grantId)
          .execute();
      }
      return { result: "changed" as const, resolvedAccount: { externalId: movedId } };
    }
  }
  const connector = new MovedConnector();
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox: createOutbox({ boss }),
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };

  expect(await executeSyncGrant(directContext(), task, deps)).toEqual({
    status: "active",
    result: "changed",
  });
  expect(await accountsInSystem(slug)).toEqual([{ external_id: slug, person_id: holder.personId }]);
  expect(await linkEventsIn(slug)).toEqual([]);

  expect(await runQueuedTasks(task, grant.grantId, "reconcile-sync", deps)).toEqual([
    `sync_grant:${grant.grantId}:reconcile-sync:${task.id}:1`,
  ]);
  expect(await accountsInSystem(slug)).toEqual([
    { external_id: movedId, person_id: holder.personId },
  ]);
  expect(await linkEventsIn(slug)).toEqual(["external_account.linked"]);
}, 20_000);

it("calls the system for one account on behalf of one person at a time", async () => {
  const slug = "sync-claim";
  const sharedId = `${slug}-shared`;
  const holder = await seedHolder(slug);
  const rival = await seedPerson(`${slug}-rival`);
  await linkAccount(slug, `${slug}-rival`, rival);
  const grant = await holder.seedGrant(slug, `group:${slug}`, "pending");
  const rivalGrant = await holder.seedGrant(`${slug}-2`, `group:${slug}-2`, "pending", rival);
  const task = await enqueueSyncTask(grant.grantId, `sync_grant:${grant.grantId}:update:moved`);
  const rivalTask = await enqueueSyncTask(
    rivalGrant.grantId,
    `sync_grant:${rivalGrant.grantId}:update:moved`,
  );
  const entered = gate();
  const release = gate();
  const calls: string[] = [];
  class SharedConnector extends FakeConnector {
    async resolveAccount() {
      return { externalId: sharedId };
    }
    override async grant(_account: ConnectorAccount, ref: ExternalRef) {
      calls.push(ref.object);
      if (calls.length === 1) {
        entered.open();
        await release.opened;
      }
      return { result: "changed" as const };
    }
  }
  const connector = new SharedConnector();
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox: createOutbox({ boss }),
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };
  const claim = async () => {
    const stored = await tdb.appDb
      .selectFrom("outbox_task")
      .select(sql<unknown>`payload -> 'targetClaim'`.as("claim"))
      .where("id", "=", task.id)
      .executeTakeFirstOrThrow();
    return stored.claim;
  };
  const syncDb = openNamedDb(tdb.appUrl, `${slug}-sync`);
  const sync = executeSyncGrant({ ...directContext(), db: syncDb }, task, deps);
  try {
    await Promise.race([entered.opened, sync]);
    expect(await claim()).toMatchObject({ externalId: sharedId, personId: holder.personId });
    const open = await sql`
      SELECT pid FROM pg_stat_activity
      WHERE application_name = ${`${slug}-sync`} AND xact_start IS NOT NULL
    `.execute(tdb.ownerDb);
    expect(open.rows).toEqual([]);
    await expect(executeSyncGrant(directContext(), rivalTask, deps)).rejects.toMatchObject({
      kind: "retryable",
      code: "system_unavailable",
    });

    release.open();
    expect(await sync).toEqual({ status: "active", result: "changed" });
    expect(await claim()).toBeNull();
    // The account is the holder's now, so a retry cannot help the rival.
    await expect(executeSyncGrant(directContext(), rivalTask, deps)).rejects.toMatchObject({
      kind: "permanent",
      code: "email_mismatch",
    });
    expect(calls).toEqual([`group:${slug}`]);
  } finally {
    release.open();
    await Promise.allSettled([sync]);
    await syncDb.destroy();
  }
}, 20_000);

it("repeats only the database work when Phase 2 is a deadlock victim", async () => {
  const slug = "sync-phase2-deadlock";
  const holder = await seedHolder(slug);
  const grant = await holder.seedGrant(slug, `group:${slug}`, "pending");
  const task = await enqueueSyncTask(grant.grantId, `sync_grant:${grant.grantId}:update:deadlock`);
  let grants = 0;
  class CountingConnector extends FakeConnector {
    override async grant() {
      grants += 1;
      return { result: "changed" as const };
    }
  }
  const connector = new CountingConnector();
  let notices = 0;
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox: createOutbox({ boss }),
    // Fails the first Phase 2 before its commit, as PostgreSQL fails a deadlock victim.
    notify: async () => {
      notices += 1;
      if (notices === 1) throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
    },
    reconcileConfig: { systems: [] },
  };

  expect(await executeSyncGrant(directContext(), task, deps)).toEqual({
    status: "active",
    result: "changed",
  });
  expect(notices).toBe(2);
  expect(grants).toBe(1);
}, 20_000);

it.each(["revoked", "superseded", "aborted"] as const)(
  "keeps the account link when Phase 2 does not accept the grant result, %s",
  async (reason) => {
    const slug = `sync-keep-${reason}`;
    const movedId = `${slug}-moved`;
    const holder = await seedHolder(slug);
    const grant = await holder.seedGrant(slug, `group:${slug}`, "pending");
    const task = await enqueueSyncTask(grant.grantId, `sync_grant:${grant.grantId}:update:moved`);
    const entered = gate();
    const release = gate();
    const revoked: string[] = [];
    class MovedConnector extends FakeConnector {
      override async grant() {
        entered.open();
        await release.opened;
        return { result: "changed" as const, resolvedAccount: { externalId: movedId } };
      }
      override async revoke(account: ConnectorAccount) {
        revoked.push(account.externalId);
        return { result: "changed" as const };
      }
    }
    const connector = new MovedConnector();
    const deps: SyncGrantDeps = {
      resolveConnector: () => connector,
      outbox: createOutbox({ boss }),
      notify: async () => {},
      reconcileConfig: { systems: [] },
    };
    const attempt = new AbortController();
    const sync = executeSyncGrant({ ...directContext(), signal: attempt.signal }, task, deps);
    try {
      await Promise.race([entered.opened, sync]);
      if (reason === "revoked") {
        await tdb.ownerDb
          .updateTable("access_grant")
          .set({ status: "revoked", revoked_at: clock.now() })
          .where("id", "=", grant.grantId)
          .execute();
      }
      if (reason === "superseded") {
        await tdb.appDb
          .updateTable("outbox_task")
          .set({ attempts: 2 })
          .where("id", "=", task.id)
          .execute();
      }
      if (reason === "aborted") attempt.abort();
      release.open();

      expect(await sync).toEqual(
        reason === "revoked"
          ? { status: "revoked", result: "noop" }
          : { status: "active", result: "changed" },
      );
      expect(revoked).toEqual(reason === "revoked" ? [movedId] : []);
      expect(await accountsInSystem(slug)).toEqual([
        { external_id: slug, person_id: holder.personId },
      ]);
      expect(await linkEventsIn(slug)).toEqual([]);
    } finally {
      release.open();
      await Promise.allSettled([sync]);
    }
  },
  20_000,
);

it.each([
  "own account",
  "invited account",
  "lost response",
  "lost invitation",
  "gone account",
  "foreign account",
] as const)(
  "compensates the reached ID from the durable task, %s",
  async (path) => {
    const slug = `sync-durable-${path.replaceAll(" ", "-")}`;
    const movedId = `${slug}-moved`;
    const email = `${slug}@example.com`;
    const holder = await seedHolder(slug);
    const grant = await holder.seedGrant(slug, `group:${slug}`, "pending");
    const task = await enqueueSyncTask(grant.grantId, `sync_grant:${grant.grantId}:update:moved`);
    const invites = path === "invited account" || path === "lost invitation";
    const entered = gate();
    const release = gate();
    const revoked: ConnectorAccount[] = [];
    let invited = false;
    let gone = false;
    class MovedConnector extends FakeConnector {
      // The system holds the new ID only, whichever ID is asked for; an invitation creates it, and
      // then only the address it went to leads there.
      async resolveAccount(account: ConnectorAccount) {
        if (gone) return account.exactIdOnly ? null : { externalId: `${slug}-namesake` };
        const found = !invites || (invited && (account.exactIdOnly || account.login === email));
        return found ? { externalId: movedId } : null;
      }
      async ensureAccount() {
        invited = true;
        if (path === "lost invitation") {
          entered.open();
          await release.opened;
          throw new ConnectorError("retryable", "system_unavailable", "Response lost");
        }
        return { result: "changed" as const, account: { externalId: movedId } };
      }
      override async grant() {
        entered.open();
        await release.opened;
        if (path === "lost response" || path === "invited account") {
          throw new ConnectorError("retryable", "system_unavailable", "Response lost");
        }
        return { result: "changed" as const };
      }
      override async revoke(account: ConnectorAccount) {
        revoked.push(account);
        if (revoked.length === 1) {
          throw new ConnectorError("retryable", "system_unavailable", "Cleanup unavailable");
        }
        return { result: "changed" as const };
      }
    }
    const connector = new MovedConnector();
    const deps: SyncGrantDeps = {
      resolveConnector: () => connector,
      outbox: createOutbox({ boss }),
      notify: async () => {},
      reconcileConfig: { systems: [] },
    };
    // Every call names the exact ID and leaves the stored one on record for the protection check.
    const reached: ConnectorAccount = {
      externalId: movedId,
      exactIdOnly: true,
      previousExternalIds: [slug],
    };
    const sync = executeSyncGrant(directContext(), task, deps);
    try {
      await Promise.race([entered.opened, sync]);
      await tdb.ownerDb
        .updateTable("access_grant")
        .set({ status: "revoked", revoked_at: clock.now() })
        .where("id", "=", grant.grantId)
        .execute();
      if (path === "own account") {
        await tdb.ownerDb
          .updateTable("external_account")
          .set({ person_id: null })
          .where("external_id", "=", slug)
          .execute();
        await linkAccount(slug, movedId, holder.personId);
      }
      release.open();
      await expect(sync).rejects.toMatchObject({ kind: "retryable" });
      expect(revoked).toEqual([reached]);
      const compensation = await tdb.appDb
        .selectFrom("outbox_task")
        .selectAll()
        .where("idempotency_key", "=", `sync_grant:${grant.grantId}:compensate:${task.id}`)
        .executeTakeFirstOrThrow();
      expect(compensation.status).toBe("queued");
      // Only a lost invitation leaves no ID to hold the revocation to: it is looked up again.
      expect(compensation.payload).toMatchObject({
        compensation: true,
        ...(path === "lost invitation"
          ? { externalId: slug, login: email, exactIdOnly: false, previousExternalIds: [] }
          : reached),
      });
      if (path === "foreign account") {
        await linkAccount(slug, movedId, await seedPerson(`${slug}-other`));
      }
      gone = path === "gone account";

      // A fresh execution has nothing but the stored task to go on.
      const durable = executeSyncGrant(
        directContext(),
        {
          ...task,
          id: compensation.id,
          idempotencyKey: compensation.idempotency_key,
          payload: compensation.payload,
        },
        deps,
      );
      if (path === "foreign account") {
        await expect(durable).rejects.toMatchObject({ kind: "permanent", code: "email_mismatch" });
        expect(revoked).toEqual([reached]);
      } else {
        expect(await durable).toEqual({ status: "revoked", result: "noop" });
        expect(revoked).toEqual(gone ? [reached] : [reached, reached]);
      }
    } finally {
      release.open();
      await Promise.allSettled([sync]);
    }
  },
  20_000,
);

async function systemIdOf(code: string) {
  const system = await tdb.appDb
    .selectFrom("target_system")
    .select("id")
    .where("code", "=", code)
    .executeTakeFirstOrThrow();
  return system.id;
}

async function payloadOf(taskId: string) {
  const task = await tdb.appDb
    .selectFrom("outbox_task")
    .select("payload")
    .where("id", "=", taskId)
    .executeTakeFirstOrThrow();
  return task.payload;
}

it.each(["drift link", "stored row", "new row"] as const)(
  "links nobody else to an account while a grant calls the system for it, %s",
  async (path) => {
    const slug = `sync-owner-${path.replace(" ", "-")}`;
    const sharedId = `${slug}-shared`;
    const holder = await seedHolder(slug);
    const rival = await seedPerson(`${slug}-rival`);
    const admin = await seedPerson(`${slug}-admin`);
    const systemId = await systemIdOf(slug);
    // The address of the account is the rival's, so a link and a snapshot both lead to them.
    const attrs = { email: `${slug}-rival@example.com` };
    const stored =
      path === "new row"
        ? undefined
        : await tdb.ownerDb
            .insertInto("external_account")
            .values({ system_id: systemId, external_id: sharedId })
            .returning("id")
            .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .insertInto("external_object")
      .values({
        system_id: systemId,
        kind: "account",
        external_id: sharedId,
        parent_external_id: "",
        name: sharedId,
        attrs: JSON.stringify(attrs),
        seen_at: clock.now(),
      })
      .execute();
    const grant = await holder.seedGrant(slug, `group:${slug}`, "pending");
    const task = await enqueueSyncTask(grant.grantId, `sync_grant:${grant.grantId}:update:moved`);
    const entered = gate();
    const release = gate();
    class SharedConnector extends FakeConnector {
      async resolveAccount() {
        return { externalId: sharedId };
      }
      override async grant() {
        entered.open();
        await release.opened;
        return { result: "changed" as const };
      }
    }
    const connector = new SharedConnector();
    const deps: SyncGrantDeps = {
      resolveConnector: () => connector,
      outbox: createOutbox({ boss }),
      notify: async () => {},
      reconcileConfig: { systems: [] },
    };
    const sync = executeSyncGrant(directContext(), task, deps);
    try {
      await Promise.race([entered.opened, sync]);
      if (path === "drift link") {
        await expect(
          linkExternalAccount(
            tdb.appDb,
            {
              kind: "user",
              userId: slug,
              personId: Number(admin),
              login: `${slug}-admin`,
              role: "admin",
              locale: "en",
            },
            Number(stored?.id),
            { personId: Number(rival) },
            { clock },
          ),
        ).rejects.toMatchObject({ code: "conflict", details: { reason: "account_linked" } });
      } else {
        const { counts } = await applySystemSnapshot(tdb.appDb, {
          systemId,
          systemCode: slug,
          identitySystemCode: "sync-identity",
          objects: [
            { kind: "account", externalId: slug, name: slug, attrs: {} },
            { kind: "account", externalId: sharedId, name: sharedId, attrs },
          ],
          membersByGroup: new Map(),
          clock,
        });
        expect(counts.accountsLinked).toBe(0);
      }
      expect(await accountsInSystem(slug)).toEqual([
        { external_id: slug, person_id: holder.personId },
        { external_id: sharedId, person_id: null },
      ]);

      release.open();
      expect(await sync).toEqual({ status: "active", result: "changed" });
      expect(await accountsInSystem(slug)).toEqual([
        { external_id: slug, person_id: null },
        { external_id: sharedId, person_id: holder.personId },
      ]);
    } finally {
      release.open();
      await Promise.allSettled([sync]);
    }
  },
  20_000,
);

it.each(["reached account", "gone account", "repeated attempt", "lost invitation"] as const)(
  "revokes after a lost worker only what its call was held to, %s",
  async (path) => {
    const slug = `sync-lost-${path.replace(" ", "-")}`;
    const movedId = `${slug}-moved`;
    const email = `${slug}@example.com`;
    const invites = path === "lost invitation";
    const holder = await seedHolder(slug);
    const grant = await holder.seedGrant(slug, `group:${slug}`, "pending");
    const task = await enqueueSyncTask(grant.grantId, `sync_grant:${grant.grantId}:update:moved`);
    const entered = gate();
    const release = gate();
    const granted: ConnectorAccount[] = [];
    const revoked: ConnectorAccount[] = [];
    // The member the address leads to; the system knows no other one.
    let current = invites ? undefined : movedId;
    let available = true;
    class MovedConnector extends FakeConnector {
      async resolveAccount(account: ConnectorAccount) {
        if (!available) throw new ConnectorError("retryable", "system_unavailable", "unavailable");
        if (!current || (account.exactIdOnly && account.externalId !== current)) return null;
        if (invites && !account.exactIdOnly && account.login !== email) return null;
        return { externalId: current };
      }
      async ensureAccount() {
        entered.open();
        await release.opened;
        return { result: "changed" as const, account: { externalId: movedId } };
      }
      override async grant(account: ConnectorAccount) {
        granted.push(account);
        entered.open();
        await release.opened;
        return { result: "changed" as const };
      }
      override async revoke(account: ConnectorAccount) {
        revoked.push(account);
        return { result: "changed" as const };
      }
    }
    const connector = new MovedConnector();
    const deps: SyncGrantDeps = {
      resolveConnector: () => connector,
      outbox: createOutbox({ boss }),
      notify: async () => {},
      reconcileConfig: { systems: [] },
    };
    const redeliver = async (attempt: number) => {
      await tdb.appDb
        .updateTable("outbox_task")
        .set({ attempts: attempt })
        .where("id", "=", task.id)
        .execute();
      return executeSyncGrant(directContext({ attempt }), task, deps);
    };
    const held: ConnectorAccount = {
      externalId: movedId,
      exactIdOnly: true,
      previousExternalIds: [slug],
    };
    const lostDb = openNamedDb(tdb.appUrl, `${slug}-lost`);
    const lost = executeSyncGrant({ ...directContext(), db: lostDb }, task, deps).then(
      () => undefined,
      (error: unknown) => error,
    );
    try {
      await Promise.race([entered.opened, lost]);
      // The worker is gone during its call, and nothing of the result reaches the database.
      await lostDb.destroy();
      // An invitation has no ID before its answer: the intent names the stored one and the address
      // of the person, which the stored account lacks. Nothing is granted yet.
      expect(granted).toEqual(invites ? [] : [held]);
      const account = invites
        ? { externalId: slug, login: email, exactIdOnly: false, previousExternalIds: [] }
        : held;
      const intent = { syncGrantIntent: { account } };
      expect(await payloadOf(task.id)).toMatchObject(intent);

      if (path === "repeated attempt") {
        available = false;
        await expect(redeliver(2)).rejects.toMatchObject({ kind: "retryable" });
        expect(await payloadOf(task.id)).toMatchObject(intent);
        available = true;
      }
      // Another member takes the address over once the reached one is gone.
      const gone = path === "gone account" || path === "repeated attempt";
      current = gone ? `${slug}-namesake` : movedId;
      await tdb.ownerDb
        .updateTable("access_grant")
        .set({ status: "revoked", revoked_at: clock.now() })
        .where("id", "=", grant.grantId)
        .execute();

      expect(await redeliver(3)).toEqual({ status: "revoked", result: "noop" });
      expect(revoked).toEqual(gone ? [] : [held]);
      expect(await queuedTasks(grant.grantId, "compensate")).toEqual([]);
    } finally {
      release.open();
      await lost;
      await lostDb.destroy();
    }
  },
  20_000,
);

it.each([
  ["unavailable lookup", "revoked"],
  ["failed invitation", "revoking"],
] as const)(
  "revokes what a lost attempt was held to after the person got another account, %s, %s",
  async (failure, status) => {
    const slug = `sync-relinked-${status}`;
    const linkedId = `${slug}-linked`;
    const held: ConnectorAccount = {
      externalId: `${slug}-held`,
      exactIdOnly: true,
      previousExternalIds: [slug],
    };
    const holder = await seedHolder(slug);
    const grant = await holder.seedGrant(slug, `group:${slug}`, "pending");
    const task = await enqueueSyncTask(grant.grantId, `sync_grant:${grant.grantId}:update:moved`);
    const entered = gate();
    const release = gate();
    const revoked: ConnectorAccount[] = [];
    let failing = false;
    class RelinkedConnector extends FakeConnector {
      async resolveAccount(account: ConnectorAccount) {
        if (account.externalId !== linkedId) return { externalId: held.externalId };
        if (!failing) return { externalId: linkedId };
        if (failure === "failed invitation") return null;
        throw new ConnectorError("retryable", "system_unavailable", "Lookup unavailable");
      }
      async ensureAccount(): Promise<never> {
        throw new ConnectorError("retryable", "system_unavailable", "Invitation unavailable");
      }
      override async grant() {
        entered.open();
        await release.opened;
        return { result: "changed" as const };
      }
      override async revoke(account: ConnectorAccount) {
        revoked.push(account);
        return { result: "changed" as const };
      }
    }
    const connector = new RelinkedConnector();
    const deps: SyncGrantDeps = {
      resolveConnector: () => connector,
      outbox: createOutbox({ boss }),
      notify: async () => {},
      reconcileConfig: { systems: [] },
    };
    const redeliver = async (attempt: number) => {
      await tdb.appDb
        .updateTable("outbox_task")
        .set({ attempts: attempt })
        .where("id", "=", task.id)
        .execute();
      return executeSyncGrant(directContext({ attempt }), task, deps);
    };
    const lostDb = openNamedDb(tdb.appUrl, `${slug}-lost`);
    const lost = executeSyncGrant({ ...directContext(), db: lostDb }, task, deps).then(
      () => undefined,
      (error: unknown) => error,
    );
    try {
      await Promise.race([entered.opened, lost]);
      await lostDb.destroy();
      expect(await payloadOf(task.id)).toMatchObject({
        syncGrantIntent: { account: held },
      });

      await tdb.ownerDb
        .updateTable("external_account")
        .set({ person_id: null })
        .where("external_id", "=", slug)
        .execute();
      await linkAccount(slug, linkedId, holder.personId);
      failing = true;
      await expect(redeliver(2)).rejects.toMatchObject({ kind: "retryable" });
      failing = false;
      const invitee: ConnectorAccount = { externalId: linkedId, login: `${slug}@example.com` };
      const invites = failure === "failed invitation";
      expect(await payloadOf(task.id)).toMatchObject({
        syncGrantIntent: invites
          ? { account: { ...invitee, exactIdOnly: false }, extraAccounts: [held] }
          : { account: held },
      });

      await tdb.ownerDb
        .updateTable("access_grant")
        .set({ status, revoked_at: status === "revoked" ? clock.now() : null })
        .where("id", "=", grant.grantId)
        .execute();
      expect(await redeliver(3)).toEqual({
        status: "revoked",
        result: status === "revoking" ? "changed" : "noop",
      });
      // The invitation may have worked as well, so it is revoked first and settles the grant.
      const compensations = await runQueuedTasks(task, grant.grantId, "compensate", deps);
      expect(compensations).toHaveLength(invites ? 1 : 0);
      expect(revoked).toEqual(invites ? [{ ...invitee, exactIdOnly: true }, held] : [held]);
    } finally {
      release.open();
      await lost;
      await lostDb.destroy();
    }
  },
  20_000,
);

// A grant whose worker can be lost during a connector call: a pending one or, for the tasks that
// only an active one gets, an active one. The system knows `members` by ID, and by address those in
// `addresses`: from the start the one it invites.
async function seedLossyGrant(
  slug: string,
  members: Set<string>,
  kind: "update:moved" | "level" | "cascade:1" | "reconcile-sync:1:1" = "update:moved",
) {
  const invitedId = `${slug}-invited`;
  const addresses = new Map([[`${slug}@example.com`, invitedId]]);
  const holder = await seedHolder(slug);
  const status = kind === "update:moved" ? "pending" : "active";
  const grant = await holder.seedGrant(slug, `group:${slug}`, status);
  const { grantId } = grant;
  const task =
    kind === "level"
      ? await approveLevelChange(holder.personId, grant, "reporter")
      : await enqueueSyncTask(grantId, `sync_grant:${grantId}:${kind}`);
  const release = gate();
  const lost: Promise<unknown>[] = [];
  const revoked: ConnectorAccount[] = [];
  const invitation = { refused: false };
  const revocation: { available: boolean; during?: () => Promise<void> } = { available: true };
  let entered: ReturnType<typeof gate> | undefined;
  let during: (() => Promise<void>) | undefined;
  async function call() {
    await during?.();
    if (!entered) return;
    entered.open();
    await release.opened;
  }
  class LossyConnector extends FakeConnector {
    async resolveAccount({ externalId, login, exactIdOnly }: ConnectorAccount) {
      if (members.has(externalId)) return { externalId };
      const found = exactIdOnly || login === undefined ? undefined : addresses.get(login);
      return found !== undefined && members.has(found) ? { externalId: found } : null;
    }
    async ensureAccount() {
      // Like Sentry, it refuses a protected account before it invites anyone.
      if (invitation.refused) {
        throw new ConnectorError("permanent", "protected_account", "Protected account");
      }
      members.add(invitedId);
      await call();
      return { result: "changed" as const, account: { externalId: invitedId } };
    }
    override async grant() {
      await call();
      return { result: "changed" as const };
    }
    override async revoke(account: ConnectorAccount) {
      if (!revocation.available) {
        throw new ConnectorError("retryable", "system_unavailable", "Revocation unavailable");
      }
      await revocation.during?.();
      revoked.push(account);
      return { result: "changed" as const };
    }
  }
  const connector = new LossyConnector();
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox: createOutbox({ boss }),
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };
  async function deliver(attempt: number, db: DopuskDatabase = tdb.appDb) {
    await tdb.appDb
      .updateTable("outbox_task")
      .set({ attempts: attempt })
      .where("id", "=", task.id)
      .execute();
    return executeSyncGrant({ ...directContext({ attempt }), db }, task, deps);
  }
  return {
    grantId,
    personId: holder.personId,
    task,
    deps,
    revoked,
    invitation,
    revocation,
    deliver,
    // `change` happens while the call is in flight, and an error of it is the answer.
    async deliverDuring(attempt: number, change: () => Promise<void>) {
      during = change;
      try {
        return await deliver(attempt);
      } finally {
        during = undefined;
      }
    },
    // The call may have worked, but nothing of its result reaches the database.
    async loseWorker(attempt: number) {
      const current = gate();
      entered = current;
      const lostDb = openNamedDb(tdb.appUrl, `${slug}-${attempt}`);
      const sync = deliver(attempt, lostDb).then(
        () => undefined,
        (error: unknown) => error,
      );
      lost.push(sync);
      await Promise.race([current.opened, sync]);
      await lostDb.destroy();
      entered = undefined;
    },
    async relink(externalId: string) {
      await tdb.ownerDb
        .updateTable("external_account")
        .set({ person_id: null })
        .where("person_id", "=", holder.personId)
        .execute();
      await linkAccount(slug, externalId, holder.personId);
    },
    // The person gets another address, which leads to another member.
    async readdress() {
      const login = `${slug}-new@example.com`;
      members.add(`${slug}-new`);
      addresses.set(login, `${slug}-new`);
      await tdb.ownerDb
        .updateTable("external_account")
        .set({ login })
        .where("external_id", "=", slug)
        .execute();
    },
    runCompensations: () => runQueuedTasks(task, grantId, "compensate", deps),
    // The task every withdrawal queues.
    async runRevocation() {
      const revocationTask = await enqueueSyncTask(grantId, `sync_grant:${grantId}:revoking:own`);
      return executeSyncGrant(directContext(), revocationTask, deps);
    },
    async finish() {
      release.open();
      await Promise.all(lost);
    },
  };
}

it.each([
  ["grant", "revoked"],
  ["grant", "revoking"],
  ["invitation", "revoked"],
  ["invitation", "revoking"],
] as const)(
  "revokes both accounts that two lost calls may have reached, second %s, %s",
  async (second, status) => {
    const slug = `sync-lost-twice-${second}-${status}`;
    const linkedId = `${slug}-linked`;
    const invites = second === "invitation";
    const held: ConnectorAccount = { externalId: slug, exactIdOnly: true };
    const lossy = await seedLossyGrant(slug, new Set(invites ? [slug] : [slug, linkedId]));
    const { grantId, task, revoked } = lossy;
    try {
      await lossy.loseWorker(1);
      await lossy.relink(linkedId);
      await lossy.loseWorker(2);
      const called = invites
        ? { externalId: linkedId, login: `${slug}@example.com`, exactIdOnly: false }
        : { externalId: linkedId, exactIdOnly: true };
      expect(await payloadOf(task.id)).toMatchObject({
        syncGrantIntent: { account: called, extraAccounts: [held] },
      });
      await tdb.ownerDb
        .updateTable("access_grant")
        .set({ status, revoked_at: status === "revoked" ? clock.now() : null })
        .where("id", "=", grantId)
        .execute();

      const reached: ConnectorAccount = invites
        ? { externalId: `${slug}-invited`, exactIdOnly: true, previousExternalIds: [linkedId] }
        : { externalId: linkedId, exactIdOnly: true };
      const compensations = [`sync_grant:${grantId}:compensate:${task.id}:3:1`];
      if (status === "revoked") {
        expect(await lossy.deliver(3)).toEqual({ status: "revoked", result: "noop" });
        expect(await lossy.runCompensations()).toEqual(compensations);
        expect(revoked).toEqual([reached, held]);
        return;
      }
      lossy.revocation.available = false;
      await expect(lossy.deliver(3)).rejects.toMatchObject({ kind: "retryable" });
      lossy.revocation.available = true;
      // Revoking the account the person left does not settle the grant: the linked one is still on.
      expect(await lossy.runCompensations()).toEqual(compensations);
      expect(revoked).toEqual([held]);
      expect(await statusOf(grantId)).toBe("revoking");
      expect(await lossy.deliver(4)).toEqual(
        invites ? { status: "revoking", result: "noop" } : { status: "revoked", result: "changed" },
      );
      expect(revoked).toEqual([held, reached]);
      // The invitation led to another member than the linked one.
      if (invites) {
        expect(await lossy.runRevocation()).toEqual({ status: "revoked", result: "already" });
      }
    } finally {
      await lossy.finish();
    }
  },
  20_000,
);

it.each(["another account", "the same account"] as const)(
  "compensates a lost call once a later grant is accepted on %s",
  async (path) => {
    const slug = `sync-lost-accepted-${path.replaceAll(" ", "-")}`;
    const same = path === "the same account";
    // The lost call was an invitation, and the person is then linked to the member it created.
    const linkedId = same ? `${slug}-invited` : `${slug}-linked`;
    const lossy = await seedLossyGrant(slug, new Set(same ? [] : [slug, linkedId]));
    const { grantId, task, revoked } = lossy;
    try {
      await lossy.loseWorker(1);
      await lossy.relink(linkedId);
      expect(await lossy.deliver(2)).toEqual({ status: "active", result: "changed" });
      expect(await payloadOf(task.id)).toEqual({});
      expect(await lossy.runCompensations()).toEqual([
        `sync_grant:${grantId}:compensate:${task.id}:2:1`,
      ]);
      expect(revoked).toEqual(same ? [] : [{ externalId: slug, exactIdOnly: true }]);
      expect(await statusOf(grantId)).toBe("active");
    } finally {
      await lossy.finish();
    }
  },
  20_000,
);

it("compensates a lost call when the grant is withdrawn before the next one", async () => {
  const slug = "sync-lost-withdrawn";
  const linkedId = `${slug}-linked`;
  const lossy = await seedLossyGrant(slug, new Set([slug, linkedId]));
  const { grantId, task, revoked } = lossy;
  try {
    await lossy.loseWorker(1);
    await lossy.relink(linkedId);
    await tdb.ownerDb
      .updateTable("person")
      .set({ status: "disabled", disabled_at: clock.now() })
      .where("id", "=", lossy.personId)
      .execute();
    expect(await lossy.deliver(2)).toEqual({ status: "revoking", result: "noop" });
    expect(await lossy.runCompensations()).toEqual([
      `sync_grant:${grantId}:compensate:${task.id}:2:1`,
    ]);
    expect(revoked).toEqual([{ externalId: slug, exactIdOnly: true }]);
    expect(await statusOf(grantId)).toBe("revoking");
  } finally {
    await lossy.finish();
  }
}, 20_000);

async function setStatus(grantId: string, status: "revoking" | "revoked" | "failed") {
  await tdb.ownerDb
    .updateTable("access_grant")
    .set({ status, revoked_at: status === "revoked" ? clock.now() : null })
    .where("id", "=", grantId)
    .execute();
}

it.each(["revoked", "revoking", "pending"] as const)(
  "follows an intent that names one account without its ID being held, %s",
  async (status) => {
    const slug = `sync-single-target-${status}`;
    const linkedId = `${slug}-linked`;
    const lossy = await seedLossyGrant(slug, new Set([slug, linkedId]));
    const { grantId, task, revoked } = lossy;
    const account = { externalId: slug, login: `${slug}@example.com` };
    const intent = {
      kind: "grant",
      externalRef: { object: `group:${slug}`, level: "developer", maxLevel: "developer" },
      account,
      terms: { level: "developer", expiresAt: null, devices: null },
    };
    try {
      await tdb.appDb
        .updateTable("outbox_task")
        .set({ payload: JSON.stringify({ syncGrantIntent: intent }) })
        .where("id", "=", task.id)
        .execute();
      await lossy.relink(linkedId);
      if (status === "pending") {
        await lossy.loseWorker(2);
        expect(await payloadOf(task.id)).toMatchObject({
          syncGrantIntent: {
            account: { externalId: linkedId, exactIdOnly: true },
            extraAccounts: [{ ...account, exactIdOnly: false }],
          },
        });
        expect(await lossy.deliver(3)).toEqual({ status: "active", result: "changed" });
        expect(await lossy.runCompensations()).toEqual([
          `sync_grant:${grantId}:compensate:${task.id}:3:1`,
        ]);
      } else {
        await setStatus(grantId, status);
        expect(await lossy.deliver(2)).toEqual({ status, result: "noop" });
      }
      expect(revoked).toEqual([{ ...account, exactIdOnly: true }]);
      expect(await statusOf(grantId)).toBe(status === "pending" ? "active" : status);
    } finally {
      await lossy.finish();
    }
  },
  20_000,
);

it("leaves a withdrawal open when a stale invitation led to another member", async () => {
  const slug = "sync-lost-readdressed";
  const lossy = await seedLossyGrant(slug, new Set());
  const { grantId, revoked } = lossy;
  try {
    await lossy.loseWorker(1);
    await lossy.readdress();
    await setStatus(grantId, "revoking");
    expect(await lossy.deliver(2)).toEqual({ status: "revoking", result: "noop" });
    expect(revoked.map(({ externalId }) => externalId)).toEqual([`${slug}-invited`]);
    expect(await statusOf(grantId)).toBe("revoking");

    expect(await lossy.runRevocation()).toEqual({ status: "revoked", result: "changed" });
    expect(revoked.map(({ externalId }) => externalId)).toEqual([`${slug}-invited`, `${slug}-new`]);
  } finally {
    await lossy.finish();
  }
}, 20_000);

it("leaves a withdrawal open when a compensation had left the linked account alone", async () => {
  const slug = "sync-kept-withdrawn";
  const holder = await seedHolder(slug);
  const { grantId } = await holder.seedGrant(slug, `group:${slug}`, "active");
  const revoked: string[] = [];
  let withdraws = true;
  class WithdrawnConnector extends FakeConnector {
    async resolveAccount({ externalId }: ConnectorAccount) {
      // The compensation has found the grant active and has not called the system yet.
      if (withdraws) await setStatus(grantId, "revoking");
      withdraws = false;
      return { externalId };
    }
    override async revoke({ externalId }: ConnectorAccount) {
      revoked.push(externalId);
      return { result: "changed" as const };
    }
  }
  const connector = new WithdrawnConnector();
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox: createOutbox({ boss }),
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };
  const compensation = (await tdb.appDb.transaction().execute((trx) =>
    enqueueOutboxTask(trx, boss, {
      operation: "sync_grant",
      grantId,
      idempotencyKey: `sync_grant:${grantId}:compensate:1:1:1`,
      payload: {
        compensation: true,
        externalId: slug,
        exactIdOnly: false,
        previousExternalIds: [],
        externalRef: { object: `group:${slug}` },
        service: false,
        reachedExternalId: slug,
      },
    }),
  )) as OutboxTaskFor<"sync_grant">;

  expect(await executeSyncGrant(directContext(), compensation, deps)).toEqual({
    status: "revoking",
    result: "noop",
  });
  expect(revoked).toEqual([]);
  expect(await statusOf(grantId)).toBe("revoking");

  const task = await enqueueSyncTask(grantId, `sync_grant:${grantId}:revoking:own`);
  expect(await executeSyncGrant(directContext(), task, deps)).toEqual({
    status: "revoked",
    result: "changed",
  });
  expect(revoked).toEqual([slug]);
}, 20_000);

async function cancelLevelChange(grantId: string) {
  await tdb.appDb
    .updateTable("request_item")
    .set({ status: "cancelled", cancel_reason: "author_cancelled" })
    .where("grant_id", "=", grantId)
    .execute();
}

it("compensates the account a cancelled level change reached before the link moved", async () => {
  const slug = "sync-level-relinked";
  const linkedId = `${slug}-linked`;
  const lossy = await seedLossyGrant(slug, new Set([slug, linkedId]), "level");
  const { grantId, task, revoked } = lossy;
  try {
    expect(
      await lossy.deliverDuring(1, async () => {
        await lossy.relink(linkedId);
        await cancelLevelChange(grantId);
      }),
    ).toEqual({ status: "active", result: "noop" });
    expect(await queuedTasks(grantId, "reconcile-sync")).toHaveLength(1);
    expect(await lossy.runCompensations()).toEqual([
      `sync_grant:${grantId}:compensate:${task.id}:1:1`,
    ]);
    expect(revoked).toEqual([{ externalId: slug, exactIdOnly: true }]);
    expect(await statusOf(grantId)).toBe("active");
  } finally {
    await lossy.finish();
  }
}, 20_000);

it("compensates a lost invitation of a cancelled level change to an earlier address", async () => {
  const slug = "sync-level-readdressed";
  const lossy = await seedLossyGrant(slug, new Set(), "level");
  const { grantId, task, revoked } = lossy;
  try {
    await lossy.loseWorker(1);
    await lossy.readdress();
    await cancelLevelChange(grantId);
    expect(await lossy.deliver(2)).toEqual({ status: "active", result: "noop" });
    expect(await payloadOf(task.id)).not.toHaveProperty("syncGrantIntent");
    expect(await queuedTasks(grantId, "reconcile-sync")).toHaveLength(1);
    expect(await lossy.runCompensations()).toEqual([
      `sync_grant:${grantId}:compensate:${task.id}:2:1`,
    ]);
    expect(revoked.map(({ externalId }) => externalId)).toEqual([`${slug}-invited`]);
    expect(await statusOf(grantId)).toBe("active");
  } finally {
    await lossy.finish();
  }
}, 20_000);

it.each(["permanent", "retryable"] as const)(
  "compensates only the account the person left when a pending grant fails for good, %s",
  async (kind) => {
    const slug = `sync-lost-failed-${kind}`;
    const linkedId = `${slug}-linked`;
    const lossy = await seedLossyGrant(slug, new Set([slug, linkedId]));
    const { grantId, task, revoked, deps } = lossy;
    try {
      await lossy.loseWorker(1);
      await lossy.relink(linkedId);
      const failure = { kind, code: "system_unavailable" as const, message: "Refused" };
      await expect(
        lossy.deliverDuring(2, async () => {
          throw new ConnectorError(kind, failure.code, failure.message);
        }),
      ).rejects.toMatchObject({ kind });
      const key = `sync_grant:${grantId}:compensate:${task.id}:0:1`;
      await tdb.appDb.transaction().execute(async (trx) => {
        await reconcileFailedSync(trx, task, deps.outbox);
        await failSyncGrant(trx, task, failure, deps, { clock });
        // The transaction that fails the grant queues the revocation too.
        const queued = await trx
          .selectFrom("outbox_task")
          .select(["idempotency_key", "requested_by"])
          .where("grant_id", "=", grantId)
          .where("id", ">", task.id)
          .execute();
        expect(queued).toEqual([{ idempotency_key: key, requested_by: null }]);
      });
      expect(await statusOf(grantId)).toBe("failed");
      expect(await payloadOf(task.id)).not.toHaveProperty("syncGrantIntent");
      expect(await lossy.runCompensations()).toEqual([key]);
      expect(revoked).toEqual([{ externalId: slug, exactIdOnly: true }]);
      expect(await statusOf(grantId)).toBe("failed");
    } finally {
      await lossy.finish();
    }
  },
  20_000,
);

it.each(["cascade:1", "reconcile-sync:1:1"] as const)(
  "compensates a lost call when its task finds the active grant past its term, %s",
  async (kind) => {
    const slug = `sync-lost-overdue-${kind.startsWith("cascade") ? "cascade" : "reconcile"}`;
    const linkedId = `${slug}-linked`;
    const lossy = await seedLossyGrant(slug, new Set([slug, linkedId]), kind);
    const { grantId, task, revoked } = lossy;
    try {
      await lossy.loseWorker(1);
      await lossy.relink(linkedId);
      await tdb.ownerDb
        .updateTable("access_grant")
        .set({
          valid_from: new Date(clock.now().getTime() - 172_800_000),
          expires_at: new Date(clock.now().getTime() - 86_400_000),
        })
        .where("id", "=", grantId)
        .execute();
      expect(await lossy.deliver(2)).toEqual({ status: "active", result: "noop" });
      expect(await payloadOf(task.id)).not.toHaveProperty("syncGrantIntent");
      expect(await lossy.runCompensations()).toEqual([
        `sync_grant:${grantId}:compensate:${task.id}:2:1`,
      ]);
      expect(revoked).toEqual([{ externalId: slug, exactIdOnly: true }]);
    } finally {
      await lossy.finish();
    }
  },
  20_000,
);

async function passTerm(grantId: string) {
  await tdb.ownerDb
    .updateTable("access_grant")
    .set({
      valid_from: new Date(clock.now().getTime() - 172_800_000),
      expires_at: new Date(clock.now().getTime() - 86_400_000),
    })
    .where("id", "=", grantId)
    .execute();
}

async function setReconcileMode(slug: string, mode: "enforce" | "observe" | "off") {
  await tdb.ownerDb
    .updateTable("entitlement")
    .set({ reconcile_mode: mode })
    .where("code", "=", slug)
    .execute();
}

function revocationsOf(grantId: string) {
  return tdb.appDb
    .selectFrom("audit_event")
    .select("id")
    .where("action", "=", "grant.revoked")
    .where("object_id", "=", grantId)
    .execute();
}

// What an expiry outside enforce leaves of a grant: closed in the database, its access untouched.
async function expireLocally(slug: string, grantId: string, mode: "observe" | "off") {
  await setReconcileMode(slug, mode);
  await tdb.ownerDb
    .updateTable("access_grant")
    .set({ status: "revoked", revoke_reason: "expired", revoked_at: clock.now() })
    .where("id", "=", grantId)
    .execute();
}

function queueCompensation(grantId: string, slug: string, externalId: string) {
  return tdb.appDb.transaction().execute((trx) =>
    enqueueOutboxTask(trx, boss, {
      operation: "sync_grant",
      grantId,
      idempotencyKey: `sync_grant:${grantId}:compensate:1:1:1`,
      payload: {
        compensation: true,
        externalId,
        exactIdOnly: true,
        previousExternalIds: [],
        externalRef: { object: `group:${slug}` },
        service: false,
      },
    }),
  );
}

it.each(["observe", "off"] as const)(
  "revokes the account the person left, and not the linked one, after a local expiry, %s",
  async (mode) => {
    const slug = `sync-lost-expired-${mode}`;
    const linkedId = `${slug}-linked`;
    const lossy = await seedLossyGrant(slug, new Set([slug, linkedId]), "cascade:1");
    const { grantId, task, revoked } = lossy;
    try {
      await lossy.loseWorker(1);
      await lossy.relink(linkedId);
      await passTerm(grantId);
      expect(await lossy.deliver(2)).toEqual({ status: "active", result: "noop" });
      await queueCompensation(grantId, slug, linkedId);
      // The expiry comes before either compensation has run.
      await expireLocally(slug, grantId, mode);
      expect(await lossy.runCompensations()).toEqual([
        `sync_grant:${grantId}:compensate:${task.id}:2:1`,
        `sync_grant:${grantId}:compensate:1:1:1`,
      ]);
      expect(revoked).toEqual([{ externalId: slug, exactIdOnly: true }]);
      expect(await statusOf(grantId)).toBe("revoked");
    } finally {
      await lossy.finish();
    }
  },
  20_000,
);

it.each(["before the retry", "during the call", "noticed after the call"] as const)(
  "compensates the account the person left when a local expiry ends the task, %s",
  async (moment) => {
    const slug = `sync-expired-${moment.replaceAll(" ", "-")}`;
    const linkedId = `${slug}-linked`;
    const lossy = await seedLossyGrant(slug, new Set([slug, linkedId]));
    const { grantId, task, revoked } = lossy;
    const retried = moment === "before the retry";
    const expire = async () => {
      await lossy.relink(linkedId);
      if (moment === "noticed after the call") await passTerm(grantId);
      else await expireLocally(slug, grantId, "observe");
    };
    try {
      if (retried) {
        await lossy.loseWorker(1);
        await expire();
      }
      const outcome = await (retried ? lossy.deliver(2) : lossy.deliverDuring(1, expire));
      expect(outcome).toEqual({ status: "revoked", result: "noop" });
      expect(await payloadOf(task.id)).not.toHaveProperty("syncGrantIntent");
      expect(await lossy.runCompensations()).toEqual([
        `sync_grant:${grantId}:compensate:${task.id}:${retried ? 2 : 1}:1`,
      ]);
      expect(revoked).toEqual([{ externalId: slug, exactIdOnly: true }]);
      expect(await statusOf(grantId)).toBe("revoked");
    } finally {
      await lossy.finish();
    }
  },
  20_000,
);

it.each([
  ["recovery", "present"],
  ["recovery", "gone"],
  ["compensation", "present"],
  ["compensation", "gone"],
] as const)(
  "leaves a withdrawal open when the person has no linked account any more, %s, %s",
  async (path, member) => {
    const slug = `sync-unlinked-${path}-${member}`;
    const members = new Set([slug]);
    const lossy = await seedLossyGrant(slug, members);
    const { grantId, revoked } = lossy;
    const held: ConnectorAccount = { externalId: slug, exactIdOnly: true };
    try {
      await lossy.loseWorker(1);
      await tdb.ownerDb
        .updateTable("external_account")
        .set({ person_id: null })
        .where("external_id", "=", slug)
        .execute();
      if (member === "gone") members.delete(slug);
      await setStatus(grantId, "revoking");
      if (path === "recovery") {
        expect(await lossy.deliver(2)).toEqual({ status: "revoking", result: "noop" });
      } else {
        await queueCompensation(grantId, slug, slug);
        expect(await lossy.runCompensations()).toHaveLength(1);
      }
      expect(revoked).toEqual(member === "present" ? [held] : []);
      expect(await statusOf(grantId)).toBe("revoking");
      expect(await revocationsOf(grantId)).toEqual([]);

      expect(await lossy.runRevocation()).toEqual({ status: "revoked", result: "already" });
      expect(await revocationsOf(grantId)).toHaveLength(1);
    } finally {
      await lossy.finish();
    }
  },
  20_000,
);

it.each([
  ["retry", "observe"],
  ["retry", "off"],
  ["answer", "observe"],
  ["answer", "off"],
  ["error", "observe"],
  ["error", "off"],
  ["own revocation", "observe"],
  ["own revocation", "off"],
] as const)(
  "leaves an expired withdrawal open when the link is gone and the mode has changed, %s, %s",
  async (path, mode) => {
    const slug = `sync-unlinked-expired-${path.replace(" ", "-")}-${mode}`;
    const linkedId = `${slug}-linked`;
    const lossy = await seedLossyGrant(slug, new Set([slug, linkedId]));
    const { grantId, task, deps, revoked } = lossy;
    const changesLate = path === "own revocation";
    const expire = async () => {
      await tdb.ownerDb
        .updateTable("access_grant")
        .set({ status: "revoking", revoke_reason: "expired" })
        .where("id", "=", grantId)
        .execute();
      await tdb.ownerDb
        .updateTable("external_account")
        .set({ person_id: null })
        .where("external_id", "=", linkedId)
        .execute();
      if (!changesLate) await setReconcileMode(slug, mode);
    };
    deps.reconcileConfig = { systems: [{ code: slug, reconcileCeiling: "enforce" }] };
    try {
      await setReconcileMode(slug, "enforce");
      await lossy.loseWorker(1);
      await lossy.relink(linkedId);
      if (path === "error") {
        await expect(
          lossy.deliverDuring(2, async () => {
            await expire();
            throw new ConnectorError("retryable", "system_unavailable", "Response lost");
          }),
        ).rejects.toMatchObject({ kind: "retryable" });
      } else {
        const retried = path !== "answer";
        if (retried) {
          await lossy.loseWorker(2);
          await expire();
        }
        if (changesLate) lossy.revocation.during = () => setReconcileMode(slug, mode);
        const outcome = await (retried ? lossy.deliver(3) : lossy.deliverDuring(2, expire));
        expect(outcome).toEqual({ status: "revoking", result: "noop" });
      }
      expect(await payloadOf(task.id)).not.toHaveProperty("syncGrantIntent.account");
      // A retry that still finds enforce revokes the first account itself.
      expect(await lossy.runCompensations()).toHaveLength(changesLate ? 1 : 2);
      expect(revoked).toEqual([
        { externalId: slug, exactIdOnly: true },
        { externalId: linkedId, exactIdOnly: true },
      ]);
      expect(await statusOf(grantId)).toBe("revoking");
      expect(await revocationsOf(grantId)).toEqual([]);

      expect(await lossy.runRevocation()).toEqual({ status: "revoked", result: "noop" });
      expect(await revocationsOf(grantId)).toHaveLength(1);
    } finally {
      await lossy.finish();
    }
  },
  20_000,
);

it.each([
  ["invitation", "email_mismatch"],
  ["invitation", "protected_account"],
  ["grant", "system_denied"],
  ["grant", "role_missing"],
] as const)(
  "compensates after a permanent error only a call that may have written, %s, %s",
  async (call, code) => {
    const slug = `sync-permanent-${code.replaceAll("_", "-")}`;
    const linkedId = `${slug}-linked`;
    const invites = call === "invitation";
    const written = code === "email_mismatch" || code === "system_denied";
    const members = new Set(invites ? [linkedId] : [slug, linkedId]);
    const lossy = await seedLossyGrant(slug, members);
    const { grantId, task, revoked, deps } = lossy;
    lossy.invitation.refused = code === "protected_account";
    try {
      await expect(
        lossy.deliverDuring(1, async () => {
          throw new ConnectorError("permanent", code, "Refused");
        }),
      ).rejects.toMatchObject({ kind: "permanent", code });
      expect(members.has(`${slug}-invited`)).toBe(invites && written);
      const target = invites
        ? { externalId: slug, login: `${slug}@example.com`, exactIdOnly: false }
        : { externalId: slug, exactIdOnly: true };
      const payload = await payloadOf(task.id);
      if (written) expect(payload).toMatchObject({ syncGrantIntent: { account: target } });
      else expect(payload).not.toHaveProperty("syncGrantIntent.account");

      await lossy.relink(linkedId);
      await tdb.appDb.transaction().execute(async (trx) => {
        await reconcileFailedSync(trx, task, deps.outbox);
        const failure = { kind: "permanent" as const, code, message: "Refused" };
        await failSyncGrant(trx, task, failure, deps, { clock });
      });
      expect(await statusOf(grantId)).toBe("failed");
      expect(await lossy.runCompensations()).toHaveLength(written ? 1 : 0);
      const reached = invites ? `${slug}-invited` : slug;
      expect(revoked.map(({ externalId }) => externalId)).toEqual(written ? [reached] : []);
    } finally {
      await lossy.finish();
    }
  },
  20_000,
);

it.each([
  ["observe", "first"],
  ["off", "first"],
  ["revoked", "first"],
  ["revoking", "first"],
  ["observe", "second"],
  ["off", "second"],
  ["revoked", "second"],
  ["revoking", "second"],
] as const)(
  "takes back nothing for a call refused only after the grant had ended, %s, %s call",
  async (end, call) => {
    const slug = `sync-late-refused-${end}-${call}`;
    const linkedId = `${slug}-linked`;
    const repeated = call === "second";
    const calledId = repeated ? `${slug}-called` : slug;
    const lossy = await seedLossyGrant(slug, new Set([slug, calledId, linkedId]));
    const { grantId, task, revoked } = lossy;
    const lost: ConnectorAccount[] = repeated ? [{ externalId: slug, exactIdOnly: true }] : [];
    try {
      if (repeated) {
        await lossy.loseWorker(1);
        await lossy.relink(calledId);
      }
      await expect(
        lossy.deliverDuring(2, async () => {
          await lossy.relink(linkedId);
          if (end === "observe" || end === "off") await expireLocally(slug, grantId, end);
          else await setStatus(grantId, end);
          throw new ConnectorError("permanent", "role_missing", "Refused");
        }),
      ).rejects.toMatchObject({ kind: "permanent", code: "role_missing" });
      expect(await payloadOf(task.id)).not.toHaveProperty("syncGrantIntent");
      expect(await lossy.runCompensations()).toHaveLength(lost.length);
      expect(revoked).toEqual(lost);
      expect(await statusOf(grantId)).toBe(end === "revoking" ? "revoking" : "revoked");
    } finally {
      await lossy.finish();
    }
  },
  20_000,
);

it.each([
  ["answer", "linked"],
  ["answer", "linked by address"],
  ["answer", "left"],
  ["error", "linked"],
  ["error", "left"],
  ["lost worker", "linked"],
  ["lost worker", "left"],
] as const)(
  "takes back from a failed grant only an account the link does not lead to, %s, %s",
  async (end, account) => {
    const slug = `sync-late-failed-${end}-${account}`.replaceAll(" ", "-");
    const linkedId = `${slug}-linked`;
    const byAddress = account === "linked by address";
    const lossy = await seedLossyGrant(slug, new Set(byAddress ? [] : [slug, linkedId]));
    const { grantId, revoked } = lossy;
    const held: ConnectorAccount = { externalId: slug, exactIdOnly: true };
    // Another attempt has failed for good meanwhile.
    const fail = async () => {
      if (account === "left") await lossy.relink(linkedId);
      await setStatus(grantId, "failed");
    };
    try {
      if (byAddress) await lossy.readdress();
      if (end === "error") {
        await expect(
          lossy.deliverDuring(1, async () => {
            await fail();
            throw new ConnectorError("retryable", "system_unavailable", "Response lost");
          }),
        ).rejects.toMatchObject({ kind: "retryable" });
      } else {
        if (end === "lost worker") {
          await lossy.loseWorker(1);
          await fail();
        }
        const outcome = await (end === "answer" ? lossy.deliverDuring(1, fail) : lossy.deliver(2));
        expect(outcome).toEqual({ status: "failed", result: "noop" });
      }
      // That the link leads to an account by its address shows only in the system.
      expect(await lossy.runCompensations()).toHaveLength(account === "linked" ? 0 : 1);
      expect(revoked).toEqual(account === "left" ? [held] : []);
      expect(await statusOf(grantId)).toBe("failed");
    } finally {
      await lossy.finish();
    }
  },
  20_000,
);

it.each(["address", "linked ID", "earlier ID"] as const)(
  "invites nobody for an access that a protected account is refused, %s",
  async (path) => {
    const slug = `sync-protected-${path.replace(" ", "-").toLowerCase()}`;
    const movedId = `${slug}-moved`;
    const email = `${slug}@example.com`;
    const protectedBy = { address: email, "linked ID": movedId, "earlier ID": slug }[path];
    const holder = await seedHolder(slug);
    const first = await holder.seedGrant(`${slug}-first`, `group:${slug}-first`, "pending");
    const object = `group:${slug}`;
    const grant = await holder.seedGrant(slug, object, "pending");
    const invited: ConnectorPerson[] = [];
    const granted: string[] = [];
    let present = true;
    class ProtectingConnector extends FakeConnector {
      async resolveAccount() {
        return present ? { externalId: movedId } : null;
      }
      // Like Sentry, it can tell a refused access only by the reference and every known ID.
      async ensureAccount(
        person: ConnectorPerson,
        options?: { readonly ref?: ExternalRef; readonly account?: ConnectorAccount },
      ) {
        const account = options?.account;
        const known = [person.email, account?.externalId, ...(account?.previousExternalIds ?? [])];
        if (options?.ref?.object === object && known.includes(protectedBy)) {
          throw new ConnectorError("permanent", "protected_account", "Protected account");
        }
        invited.push(person);
        return { result: "changed" as const, account: { externalId: `${slug}-invited` } };
      }
      override async grant(_account: ConnectorAccount, ref: ExternalRef) {
        granted.push(ref.object);
        return { result: "changed" as const };
      }
    }
    const connector = new ProtectingConnector();
    const deps: SyncGrantDeps = {
      resolveConnector: () => connector,
      outbox: createOutbox({ boss }),
      notify: async () => {},
      reconcileConfig: { systems: [] },
    };
    // The first grant moves the link, so the ID it had stays only in the history of the account.
    const move = await enqueueSyncTask(first.grantId, `sync_grant:${first.grantId}:update:moved`);
    await executeSyncGrant(directContext(), move, deps);
    expect(await accountsInSystem(slug)).toEqual([
      { external_id: movedId, person_id: holder.personId },
    ]);
    present = false;

    const task = await enqueueSyncTask(grant.grantId, `sync_grant:${grant.grantId}:update:moved`);
    await expect(executeSyncGrant(directContext(), task, deps)).rejects.toMatchObject({
      kind: "permanent",
      code: "protected_account",
    });
    expect(invited).toEqual([]);
    expect(granted).toEqual([`${object}-first`]);
    expect(await statusOf(grant.grantId)).toBe("pending");
  },
  20_000,
);

it("refuses a grant when the lookup finds nobody and the system may not invite", async () => {
  const slug = "sync-nobody";
  const holder = await seedHolder(slug);
  const grant = await holder.seedGrant(slug, `group:${slug}`, "pending");
  const task = await enqueueSyncTask(grant.grantId, `sync_grant:${grant.grantId}:update:moved`);
  let calls = 0;
  class LateConnector extends FakeConnector {
    async resolveAccount() {
      return null;
    }
    // A member that appears under the address after the lookup, as a second one would find it.
    override async grant() {
      calls += 1;
      return { result: "changed" as const, resolvedAccount: { externalId: `${slug}-late` } };
    }
  }
  const connector = new LateConnector();
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox: createOutbox({ boss }),
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };

  await expect(executeSyncGrant(directContext(), task, deps)).rejects.toMatchObject({
    kind: "permanent",
    code: "account_missing",
  });
  expect(calls).toBe(0);
  expect(await statusOf(grant.grantId)).toBe("pending");
}, 20_000);

it("grants nothing to an ensured account that is linked to another person", async () => {
  const slug = "sync-ensured-foreign";
  const lateId = `${slug}-late`;
  const holder = await seedHolder(slug);
  await linkAccount(slug, lateId, await seedPerson(`${slug}-other`));
  const grant = await holder.seedGrant(slug, `group:${slug}`, "pending");
  const task = await enqueueSyncTask(grant.grantId, `sync_grant:${grant.grantId}:update:moved`);
  let calls = 0;
  class LateConnector extends FakeConnector {
    async resolveAccount() {
      return null;
    }
    // The member appeared after the lookup, so there was nobody to invite.
    async ensureAccount() {
      return { result: "already" as const, account: { externalId: lateId } };
    }
    override async grant() {
      calls += 1;
      return { result: "changed" as const };
    }
  }
  const connector = new LateConnector();
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox: createOutbox({ boss }),
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };

  await expect(executeSyncGrant(directContext(), task, deps)).rejects.toMatchObject({
    kind: "permanent",
    code: "email_mismatch",
  });
  expect(calls).toBe(0);
}, 20_000);

it("claims the invited account before the grant and moves the link to it", async () => {
  const slug = "sync-ensured-invited";
  const movedId = `${slug}-moved`;
  const email = `${slug}@example.com`;
  const holder = await seedHolder(slug);
  const grant = await holder.seedGrant(slug, `group:${slug}`, "pending");
  const task = await enqueueSyncTask(grant.grantId, `sync_grant:${grant.grantId}:update:moved`);
  const held: ConnectorAccount = {
    externalId: movedId,
    login: email,
    exactIdOnly: true,
    previousExternalIds: [slug],
  };
  const invited: ConnectorPerson[] = [];
  const signals: (AbortSignal | undefined)[] = [];
  const granted: ConnectorAccount[] = [];
  let payload: unknown;
  class InvitingConnector extends FakeConnector {
    async resolveAccount() {
      return null;
    }
    async ensureAccount(person: ConnectorPerson, options?: { readonly signal?: AbortSignal }) {
      invited.push(person);
      signals.push(options?.signal);
      return { result: "changed" as const, account: { externalId: movedId, login: email } };
    }
    // The invitation has already given everything the grant asks for.
    override async grant(account: ConnectorAccount) {
      granted.push(account);
      payload = await payloadOf(task.id);
      return { result: "already" as const };
    }
  }
  const connector = new InvitingConnector();
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox: createOutbox({ boss }),
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };

  expect(await executeSyncGrant(directContext(), task, deps)).toEqual({
    status: "active",
    result: "changed",
  });
  expect(invited).toEqual([{ login: slug, email, fullName: slug }]);
  expect(signals).toEqual([expect.any(AbortSignal)]);
  expect(granted).toEqual([held]);
  expect(payload).toMatchObject({
    syncGrantIntent: { account: held },
    targetClaim: { externalId: movedId, personId: holder.personId },
  });
  expect(await accountsInSystem(slug)).toEqual([
    { external_id: movedId, person_id: holder.personId },
  ]);
  expect(await payloadOf(task.id)).not.toHaveProperty("targetClaim");
  expect(await queuedTasks(grant.grantId, "compensate")).toEqual([]);
}, 20_000);

it("claims nothing and calls nobody when the attempt ends while it waits for a lock", async () => {
  const slug = "sync-claim-cancelled";
  const movedId = `${slug}-moved`;
  const holder = await seedHolder(slug);
  const systemId = await systemIdOf(slug);
  const grant = await holder.seedGrant(slug, `group:${slug}`, "pending");
  const task = await enqueueSyncTask(grant.grantId, `sync_grant:${grant.grantId}:update:moved`);
  let calls = 0;
  class MovedConnector extends FakeConnector {
    async resolveAccount() {
      return { externalId: movedId };
    }
    override async grant() {
      calls += 1;
      return { result: "changed" as const };
    }
  }
  const connector = new MovedConnector();
  const deps: SyncGrantDeps = {
    resolveConnector: () => connector,
    outbox: createOutbox({ boss }),
    notify: async () => {},
    reconcileConfig: { systems: [] },
  };
  const attempt = new AbortController();
  const syncDb = openNamedDb(tdb.appUrl, `${slug}-sync`);
  const lockDb = openNamedDb(tdb.appUrl, `${slug}-lock`);
  const targetLock = holdTransaction(lockDb, (trx) =>
    lockExternalAccountTarget(trx, systemId, movedId),
  );
  let sync: Promise<unknown> | undefined;
  try {
    await targetLock.held;
    let settled = false;
    sync = executeSyncGrant(
      { ...directContext(), db: syncDb, signal: attempt.signal },
      task,
      deps,
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    void sync.then(() => {
      settled = true;
    });
    expect(
      await waitForLockWait({
        observer: tdb.ownerDb,
        waiter: `${slug}-sync`,
        blocker: `${slug}-lock`,
        settled: () => settled,
      }),
    ).toBe("waited");
    attempt.abort();
    targetLock.release();
    await targetLock.done;

    expect(await sync).toMatchObject({ kind: "retryable", code: "system_unavailable" });
    expect(calls).toBe(0);
    // One write stores the claim and the reached ID: without the ID there was no claim either.
    expect(await payloadOf(task.id)).toEqual({
      syncGrantIntent: {
        kind: "grant",
        externalRef: expect.anything(),
        terms: expect.anything(),
      },
    });
  } finally {
    targetLock.release();
    await Promise.allSettled([targetLock.done, sync]);
    await Promise.all([syncDb.destroy(), lockDb.destroy()]);
  }
}, 20_000);

it.each(["attempt", "claim"] as const)(
  "ends the connector call of a grant with its %s",
  async (ending) => {
    const slug = `sync-call-${ending}`;
    const holder = await seedHolder(slug);
    const grant = await holder.seedGrant(slug, `group:${slug}`, "pending");
    const task = await enqueueSyncTask(grant.grantId, `sync_grant:${grant.grantId}:update:held`);
    const attempt = new AbortController();
    let resolved = false;
    let reads = 0;
    // The claim takes the first reading after the lookup; the call then starts 100 ms before the
    // margin of that claim.
    const callClock = {
      now: () => {
        if (resolved) reads += 1;
        const passed = ending === "claim" && reads > 1 ? 14 * 60_000 + 29_900 : 0;
        return new Date(clock.now().getTime() + passed);
      },
    };
    class HangingConnector extends FakeConnector {
      async resolveAccount(account: ConnectorAccount) {
        resolved = true;
        return { externalId: account.externalId };
      }
      override async grant(_account: ConnectorAccount, _ref: ExternalRef, options?: GrantOptions) {
        const ended = new Promise<boolean>((resolve) => {
          options?.signal?.addEventListener("abort", () => resolve(true), { once: true });
        });
        if (ending === "attempt") attempt.abort();
        // A call that nothing ends gets its answer.
        if (!(await Promise.race([ended, Bun.sleep(5_000).then(() => false)]))) {
          return { result: "changed" as const };
        }
        throw new ConnectorError("retryable", "system_unavailable", "Call cancelled");
      }
    }
    const connector = new HangingConnector();
    const deps: SyncGrantDeps = {
      resolveConnector: () => connector,
      outbox: createOutbox({ boss }),
      notify: async () => {},
      reconcileConfig: { systems: [] },
    };

    await expect(
      executeSyncGrant(
        { ...directContext(), clock: callClock, signal: attempt.signal },
        task,
        deps,
      ),
    ).rejects.toMatchObject({ kind: "retryable", code: "system_unavailable" });
    expect(await statusOf(grant.grantId)).toBe("pending");
  },
  20_000,
);
