import { afterAll, beforeAll, describe, expect, it, mock } from "bun:test";
import { type ConnectorAccount, ConnectorError, type ExternalRef } from "@dopusk/connector-kit";
import { FakeConnector } from "@dopusk/connector-kit/testing";
import { createApiBoss, type DB, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { Transaction } from "kysely";
import type { PgBoss } from "pg-boss";
import type { ExtensionNotifierEvent } from "../../src/extension";
import {
  executeSyncGrant,
  failSyncGrant,
  type GrantNotifierEvent,
  revokeGrant,
} from "../../src/grants";
import {
  type Actor,
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  createOutbox,
  enqueueOutboxTask,
  getRequestTimelineDetail,
  type OutboxService,
  type OutboxTaskFor,
} from "../../src/index";
import { holdTransaction, openNamedDb, waitForLockWait } from "../locks";

class SpyConnector extends FakeConnector {
  grantCalls = 0;

  override async grant(
    account: ConnectorAccount,
    ref: ExternalRef,
    options?: { expiresAt?: Date; level?: string },
  ) {
    this.grantCalls += 1;
    return super.grant(account, ref, options);
  }
}

describe("grant withdrawn before it is granted", () => {
  const enforceConfig = { systems: [{ code: "life-sys", reconcileCeiling: "enforce" }] } as const;
  let tdb: TestDatabase;
  let boss: PgBoss;
  let outbox: OutboxService;
  const clock = new ManualClock("2026-11-02T09:00:00.000Z");

  let adminPersonId: string;
  let systemId: string;
  let entitlementId: string;
  let adminActor: Actor;
  let holderSeq = 0;

  const syncCtx = () => ({
    db: tdb.appDb,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 3,
  });

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    boss = createApiBoss(tdb.appUrl);
    boss.on("error", () => {});
    await boss.start();
    outbox = createOutbox({ boss });

    adminPersonId = (
      await tdb.ownerDb
        .insertInto("person")
        .values({ login: "life.admin", full_name: "Life Admin", email: "life.admin@example.com" })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    adminActor = {
      kind: "user",
      userId: "u-life-admin",
      personId: Number(adminPersonId),
      login: "life.admin",
      role: "admin",
      locale: "en",
    };

    systemId = (
      await tdb.ownerDb
        .insertInto("target_system")
        .values({ code: "life-sys", name: "Life System", connector_type: "gitlab", mark: 0 })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    entitlementId = (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: systemId,
          code: "life-ent",
          reconcile_mode: "enforce",
          name: "Life Access",
          external_ref: JSON.stringify({
            object: "group:life",
            level: "developer",
            maxLevel: "developer",
          }),
          term_policy: "fixed",
          default_term_days: 30,
          max_term_days: 90,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
  }, 60_000);

  afterAll(async () => {
    await boss.stop().catch(() => {});
    await tdb.stop();
  });

  // Every holder has an account, so a sync_grant that wrongly grants reaches the connector.
  async function createHolder() {
    holderSeq += 1;
    const login = `life.holder.${holderSeq}`;
    const personId = (
      await tdb.ownerDb
        .insertInto("person")
        .values({ login, full_name: `Holder ${holderSeq}`, email: `${login}@example.com` })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const externalId = `ext-${login}`;
    await tdb.ownerDb
      .insertInto("external_account")
      .values({ system_id: systemId, external_id: externalId, login, person_id: personId })
      .execute();
    const actor: Actor = {
      kind: "user",
      userId: `u-${login}`,
      personId: Number(personId),
      login,
      role: "user",
      locale: "en",
    };
    const connector = new SpyConnector({
      accounts: [{ externalId, login }],
      groups: { "group:life": "Life", "group:life-active": "Life Active" },
    });
    return { personId, externalId, actor, connector };
  }

  async function seedApprovedItem(personId: string, expiresAt: Date | null = null) {
    return tdb.appDb.transaction().execute(async (trx) => {
      const request = await trx
        .insertInto("request")
        .values({
          kind: "access",
          author_id: personId,
          beneficiary_id: personId,
          justification: "Need access",
          status: "in_progress",
          created_at: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const item = await trx
        .insertInto("request_item")
        .values({
          request_id: request.id,
          entitlement_id: entitlementId,
          kind: "grant",
          status: "approved",
          requested_until: expiresAt,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const grant = await trx
        .insertInto("access_grant")
        .values({
          person_id: personId,
          entitlement_id: entitlementId,
          request_item_id: item.id,
          origin: "request",
          status: "pending",
          valid_from: clock.now(),
          expires_at: expiresAt,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      const task = await enqueueOutboxTask(trx, boss, {
        operation: "sync_grant",
        grantId: grant.id,
        grantStatus: "pending",
        expiresAt: grant.expires_at,
        requestedBy: adminPersonId,
      });
      return {
        requestId: request.id,
        itemId: item.id,
        grantId: grant.id,
        task: task as OutboxTaskFor<"sync_grant">,
      };
    });
  }

  async function readState(seeded: { requestId: string; itemId: string; grantId: string }) {
    const [grant, item, request] = await Promise.all([
      tdb.appDb
        .selectFrom("access_grant")
        .select(["status", "revoke_reason"])
        .where("id", "=", seeded.grantId)
        .executeTakeFirstOrThrow(),
      tdb.appDb
        .selectFrom("request_item")
        .select(["status", "cancel_reason"])
        .where("id", "=", seeded.itemId)
        .executeTakeFirstOrThrow(),
      tdb.appDb
        .selectFrom("request")
        .select(["status", "closed_at"])
        .where("id", "=", seeded.requestId)
        .executeTakeFirstOrThrow(),
    ]);
    return { grant, item, request };
  }

  async function itemCancelAudits(itemId: string) {
    return tdb.appDb
      .selectFrom("audit_event")
      .select(["details"])
      .where("action", "=", AUDIT_ACTION.REQUEST_ITEM_CANCELLED)
      .where("object_type", "=", AUDIT_OBJECT_TYPE.REQUEST_ITEM)
      .where("object_id", "=", itemId)
      .execute();
  }

  async function revokingTask(grantId: string) {
    const row = await tdb.appDb
      .selectFrom("outbox_task")
      .select("id")
      .where("grant_id", "=", grantId)
      .where("operation", "=", "sync_grant")
      .where("idempotency_key", "like", "%:revoking:%")
      .executeTakeFirstOrThrow();
    return { id: row.id, operation: "sync_grant", grantId } as OutboxTaskFor<"sync_grant">;
  }

  async function seedExtension(personId: string) {
    const DAY_MS = 24 * 60 * 60 * 1000;
    return tdb.appDb.transaction().execute(async (trx) => {
      const grant = await trx
        .insertInto("access_grant")
        .values({
          person_id: personId,
          entitlement_id: entitlementId,
          origin: "import",
          status: "active",
          valid_from: clock.now(),
          expires_at: new Date(clock.now().getTime() + 10 * DAY_MS),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const request = await trx
        .insertInto("request")
        .values({
          kind: "access",
          author_id: personId,
          beneficiary_id: personId,
          justification: "Still needed",
          status: "pending",
          created_at: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const item = await trx
        .insertInto("request_item")
        .values({
          request_id: request.id,
          entitlement_id: entitlementId,
          kind: "extension",
          grant_id: grant.id,
          requested_until: new Date(clock.now().getTime() + 40 * DAY_MS),
          status: "pending",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return { grantId: grant.id, requestId: request.id, itemId: item.id };
    });
  }

  async function seedLevelChange(personId: string) {
    return tdb.appDb.transaction().execute(async (trx) => {
      const grant = await trx
        .insertInto("access_grant")
        .values({
          person_id: personId,
          entitlement_id: entitlementId,
          origin: "import",
          status: "active",
          valid_from: clock.now(),
          level: "developer",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const request = await trx
        .insertInto("request")
        .values({
          kind: "access",
          author_id: adminPersonId,
          beneficiary_id: personId,
          justification: "Adjust access",
          status: "in_progress",
          created_at: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const item = await trx
        .insertInto("request_item")
        .values({
          request_id: request.id,
          entitlement_id: entitlementId,
          kind: "level",
          grant_id: grant.id,
          status: "approved",
          level: "reporter",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const task = await enqueueOutboxTask(trx, boss, {
        operation: "sync_grant",
        grantId: grant.id,
        idempotencyKey: `sync_grant:${grant.id}:level:${item.id}`,
      });
      return {
        requestId: request.id,
        itemId: item.id,
        grantId: grant.id,
        task: task as OutboxTaskFor<"sync_grant">,
      };
    });
  }

  async function readLevel(grantId: string) {
    const row = await tdb.appDb
      .selectFrom("access_grant")
      .select("level")
      .where("id", "=", grantId)
      .executeTakeFirstOrThrow();
    return row.level;
  }

  it.each(["changed", "already"] as const)(
    "applies an approved level change only after connector returns %s",
    async (result) => {
      const holder = await createHolder();
      const seeded = await seedLevelChange(holder.personId);
      let suppliedLevel: string | undefined;
      let storedDuringCall: string | null | undefined;
      holder.connector.grant = async (_account, _ref, options?: { level?: string }) => {
        suppliedLevel = options?.level;
        storedDuringCall = await readLevel(seeded.grantId);
        return { result };
      };
      await executeSyncGrant(syncCtx(), seeded.task, {
        resolveConnector: () => holder.connector,
        reconcileConfig: enforceConfig,
        notify: async () => {},
        outbox,
      });
      expect(suppliedLevel).toBe("reporter");
      expect(storedDuringCall).toBe("developer");
      expect(await readLevel(seeded.grantId)).toBe("reporter");
      expect((await readState(seeded)).item.status).toBe("provisioned");
      expect((await readState(seeded)).request.status).toBe("completed");
      const timeline = await getRequestTimelineDetail(
        tdb.appDb,
        holder.actor,
        Number(seeded.requestId),
        {
          clock,
          identitySystemCode: "life-sys",
        },
      );
      expect(timeline.items[0]?.timeline.at(-1)).toMatchObject({
        stage: "provisioned",
        previousLevel: "developer",
        level: "reporter",
        outcome: result,
      });
    },
  );

  it.each(["observe", "off"] as const)(
    "closes an expired grant and cancels its approved level change in %s mode",
    async (ceiling) => {
      const holder = await createHolder();
      const seeded = await seedLevelChange(holder.personId);
      const expiresAt = new Date(clock.now().getTime() + 60_000);
      await tdb.appDb
        .updateTable("access_grant")
        .set({ expires_at: expiresAt })
        .where("id", "=", seeded.grantId)
        .execute();
      clock.set(expiresAt);
      const resolveConnector = mock(() => holder.connector);

      const outcome = await executeSyncGrant(syncCtx(), seeded.task, {
        resolveConnector,
        notify: async () => {},
        outbox,
        reconcileConfig: { systems: [{ code: "life-sys", reconcileCeiling: ceiling }] },
      });

      expect(outcome).toEqual({ status: "revoked", result: "noop" });
      expect(resolveConnector).not.toHaveBeenCalled();
      expect(await readLevel(seeded.grantId)).toBe("developer");
      const state = await readState(seeded);
      expect(state.grant).toEqual({ status: "revoked", revoke_reason: "expired" });
      expect(state.item).toEqual({ status: "cancelled", cancel_reason: "grant_revoked" });
      expect(state.request.status).toBe("cancelled");
      const tasks = await tdb.appDb
        .selectFrom("outbox_task")
        .select("id")
        .where("grant_id", "=", seeded.grantId)
        .where("operation", "=", "sync_grant")
        .execute();
      expect(tasks).toEqual([{ id: seeded.task.id }]);
    },
  );

  it("keeps the original level and fails the request on permanent connector failure", async () => {
    const holder = await createHolder();
    const seeded = await seedLevelChange(holder.personId);
    holder.connector.grant = async () => {
      throw new ConnectorError("permanent", "unknown", "Membership update refused");
    };
    const events: (GrantNotifierEvent | ExtensionNotifierEvent)[] = [];
    const deps = {
      resolveConnector: () => holder.connector,
      reconcileConfig: enforceConfig,
      notify: async (_trx: unknown, event: GrantNotifierEvent | ExtensionNotifierEvent) => {
        events.push(event);
      },
      outbox,
    };
    await expect(executeSyncGrant(syncCtx(), seeded.task, deps)).rejects.toMatchObject({
      kind: "permanent",
    });
    await tdb.appDb
      .transaction()
      .execute((trx) =>
        failSyncGrant(
          trx,
          seeded.task,
          { kind: "permanent", message: "Membership update refused" },
          deps,
          { clock },
        ),
      );
    expect(await readLevel(seeded.grantId)).toBe("developer");
    expect((await readState(seeded)).item.status).toBe("failed");
    expect((await readState(seeded)).request.status).toBe("failed");
    expect(events).toContainEqual(
      expect.objectContaining({
        event: "grant.level_change_failed",
        recipients: [Number(holder.personId), Number(adminPersonId)],
      }),
    );
  });

  it("cancels the approved level item when revocation wins against its queued sync", async () => {
    const holder = await createHolder();
    const seeded = await seedLevelChange(holder.personId);
    let sync: Promise<unknown> | undefined;
    try {
      await revokeGrant(
        tdb.appDb,
        adminActor,
        Number(seeded.grantId),
        { comment: "Emergency revocation" },
        {
          clock,
          notify: async () => {},
          outbox: {
            enqueue: async (trx, task) => {
              const queued = await outbox.enqueue(trx, task);
              sync = executeSyncGrant(syncCtx(), seeded.task, {
                resolveConnector: () => holder.connector,
                reconcileConfig: enforceConfig,
                notify: async () => {},
                outbox,
              });
              return queued;
            },
          },
        },
      );
    } finally {
      await sync;
    }
    expect(await readLevel(seeded.grantId)).toBe("developer");
    expect((await readState(seeded)).item).toEqual({
      status: "cancelled",
      cancel_reason: "grant_revoked",
    });
    expect((await readState(seeded)).request.status).toBe("cancelled");
    expect(holder.connector.grantCalls).toBe(0);
  });

  it("does not commit the level when the grant is revoked during connector I/O", async () => {
    const holder = await createHolder();
    const seeded = await seedLevelChange(holder.personId);
    const enteredConnector = Promise.withResolvers<void>();
    const releaseConnector = Promise.withResolvers<void>();
    holder.connector.grant = async (_account, _ref, options?: { level?: string }) => {
      if (options?.level === "reporter") {
        enteredConnector.resolve();
        await releaseConnector.promise;
      }
      return { result: "changed" };
    };
    const sync = executeSyncGrant(syncCtx(), seeded.task, {
      resolveConnector: () => holder.connector,
      reconcileConfig: enforceConfig,
      notify: async () => {},
      outbox,
    });
    try {
      await Promise.race([enteredConnector.promise, sync]);
      await revokeGrant(
        tdb.appDb,
        adminActor,
        Number(seeded.grantId),
        { comment: "Emergency revocation" },
        { clock, outbox, notify: async () => {} },
      );
    } finally {
      releaseConnector.resolve();
      await sync;
    }
    expect(await readLevel(seeded.grantId)).toBe("developer");
    expect((await readState(seeded)).item).toEqual({
      status: "cancelled",
      cancel_reason: "grant_revoked",
    });
    expect((await readState(seeded)).grant.status).toBe("revoking");
    const audit = await tdb.appDb
      .selectFrom("audit_event")
      .select("id")
      .where("object_id", "=", seeded.grantId)
      .where("action", "=", "grant.level_changed")
      .execute();
    expect(audit).toHaveLength(0);
  });

  it("closes the request item and the request when a pending grant is revoked manually", async () => {
    const holder = await createHolder();
    const seeded = await seedApprovedItem(holder.personId);

    await revokeGrant(
      tdb.appDb,
      adminActor,
      Number(seeded.grantId),
      { comment: "Project cancelled" },
      { clock, outbox, notify: async () => {} },
    );

    const afterRevoke = await readState(seeded);
    expect(afterRevoke.grant).toEqual({ status: "revoking", revoke_reason: "manual" });
    expect(afterRevoke.item).toEqual({ status: "cancelled", cancel_reason: "grant_revoked" });
    expect(afterRevoke.request.status).toBe("cancelled");
    expect(afterRevoke.request.closed_at).not.toBeNull();
    const audits = await itemCancelAudits(seeded.itemId);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.details).toMatchObject({
      reason: "grant_revoked",
      grantId: Number(seeded.grantId),
      comment: "Project cancelled",
    });

    // The delayed grant job finds the grant revoking and revokes; the item stays closed.
    await executeSyncGrant(syncCtx(), seeded.task, {
      resolveConnector: () => holder.connector,
      reconcileConfig: enforceConfig,
      outbox,
      notify: async () => {},
    });
    const final = await readState(seeded);
    expect(final.grant.status).toBe("revoked");
    expect(final.item).toEqual({ status: "cancelled", cancel_reason: "grant_revoked" });
    expect(final.request.status).toBe("cancelled");
    expect(holder.connector.grantCalls).toBe(0);
  });

  it("does not grant a pending grant whose expiry passed while its job waited, and revokes it", async () => {
    const holder = await createHolder();
    const seeded = await seedApprovedItem(
      holder.personId,
      new Date(clock.now().getTime() + 60 * 60 * 1000),
    );

    const notifications: (GrantNotifierEvent | ExtensionNotifierEvent)[] = [];
    const deps = {
      resolveConnector: () => holder.connector,
      reconcileConfig: enforceConfig,
      outbox,
      notify: async (_trx: unknown, event: GrantNotifierEvent | ExtensionNotifierEvent) => {
        notifications.push(event);
      },
    };
    // The job starts while another transaction holds the grant, and the expiry passes while the
    // job waits for that lock.
    const grantHolderDb = openNamedDb(tdb.appUrl, "expiry-grant-holder");
    const syncDb = openNamedDb(tdb.appUrl, "expiry-sync");
    const grantHolder = holdTransaction(grantHolderDb, async (trx) => {
      await trx
        .selectFrom("access_grant")
        .select("id")
        .where("id", "=", seeded.grantId)
        .forUpdate()
        .executeTakeFirstOrThrow();
    });
    let sync: ReturnType<typeof executeSyncGrant> | undefined;
    let outcome: Awaited<ReturnType<typeof executeSyncGrant>>;
    try {
      await grantHolder.held;
      let syncSettled = false;
      sync = executeSyncGrant({ ...syncCtx(), db: syncDb }, seeded.task, deps);
      sync.then(
        () => {
          syncSettled = true;
        },
        () => {
          syncSettled = true;
        },
      );
      const syncWait = await waitForLockWait({
        observer: tdb.ownerDb,
        waiter: "expiry-sync",
        blocker: "expiry-grant-holder",
        settled: () => syncSettled,
      });
      expect(syncWait).toBe("waited");
      clock.advanceBy(2 * 60 * 60 * 1000);
      grantHolder.release();
      await grantHolder.done;
      outcome = await sync;
    } finally {
      grantHolder.release();
      await Promise.allSettled([grantHolder.done, sync]);
      await Promise.all([grantHolderDb.destroy(), syncDb.destroy()]);
    }

    expect(holder.connector.grantCalls).toBe(0);
    expect(outcome).toEqual({ status: "revoking", result: "noop" });
    const afterSync = await readState(seeded);
    expect(afterSync.grant).toEqual({ status: "revoking", revoke_reason: "expired" });
    expect(afterSync.item).toEqual({ status: "cancelled", cancel_reason: "term_passed" });
    expect(afterSync.request.status).toBe("cancelled");
    expect(afterSync.request.closed_at).not.toBeNull();
    const grantAudit = await tdb.appDb
      .selectFrom("audit_event")
      .select("details")
      .where("action", "=", AUDIT_ACTION.GRANT_REVOKED)
      .where("object_type", "=", AUDIT_OBJECT_TYPE.ACCESS_GRANT)
      .where("object_id", "=", seeded.grantId)
      .executeTakeFirstOrThrow();
    expect(grantAudit.details).toMatchObject({ status: "revoking", reason: "expired" });
    const itemAudits = await itemCancelAudits(seeded.itemId);
    expect(itemAudits.map((row) => row.details)).toEqual([
      expect.objectContaining({ reason: "term_passed", grantId: Number(seeded.grantId) }),
    ]);

    await executeSyncGrant(syncCtx(), await revokingTask(seeded.grantId), deps);
    const final = await readState(seeded);
    expect(final.grant).toEqual({ status: "revoked", revoke_reason: "expired" });
    expect(holder.connector.grantCalls).toBe(0);
    expect(holder.connector.memberships.get("group:life")?.has(holder.externalId) ?? false).toBe(
      false,
    );
    expect(notifications.map((event) => event.event)).toEqual(["grant.revoked"]);
  }, 20_000);

  it.each(["observe", "off"] as const)(
    "closes an expired pending grant in %s mode without another sync task",
    async (ceiling) => {
      const holder = await createHolder();
      const expiresAt = new Date(clock.now().getTime() + 60_000);
      const seeded = await seedApprovedItem(holder.personId, expiresAt);
      clock.set(expiresAt);
      const connectorResolutions: string[] = [];

      const outcome = await executeSyncGrant(syncCtx(), seeded.task, {
        resolveConnector: (systemCode) => {
          connectorResolutions.push(systemCode);
          return holder.connector;
        },
        outbox,
        notify: async () => {},
        reconcileConfig: { systems: [{ code: "life-sys", reconcileCeiling: ceiling }] },
      });

      const state = await readState(seeded);
      expect(state.grant).toEqual({ status: "revoked", revoke_reason: "expired" });
      expect(state.item).toEqual({ status: "cancelled", cancel_reason: "term_passed" });
      expect(state.request.status).toBe("cancelled");
      const tasks = await tdb.appDb
        .selectFrom("outbox_task")
        .select("id")
        .where("grant_id", "=", seeded.grantId)
        .where("operation", "=", "sync_grant")
        .execute();
      expect(tasks).toEqual([{ id: seeded.task.id }]);
      expect(connectorResolutions).toEqual([]);
      expect(outcome).toEqual({ status: "revoked", result: "noop" });
    },
    20_000,
  );

  it("does not grant to a disabled holder and revokes the pending or active grant instead", async () => {
    const holder = await createHolder();
    const seeded = await seedApprovedItem(holder.personId);
    const activeEntitlementId = (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: systemId,
          code: "life-ent-active",
          name: "Life Active Access",
          external_ref: JSON.stringify({ object: "group:life-active", level: "developer" }),
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const { activeGrantId, activeTask } = await tdb.appDb.transaction().execute(async (trx) => {
      const grant = await trx
        .insertInto("access_grant")
        .values({
          person_id: holder.personId,
          entitlement_id: activeEntitlementId,
          origin: "import",
          status: "active",
          valid_from: clock.now(),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      const task = await enqueueOutboxTask(trx, boss, {
        operation: "sync_grant",
        grantId: grant.id,
        grantStatus: "active",
        expiresAt: null,
      });
      return { activeGrantId: grant.id, activeTask: task as OutboxTaskFor<"sync_grant"> };
    });
    // The holder was disabled while both grants stayed open, as a retry or an import racing an
    // offboarding could leave them.
    await tdb.appDb
      .updateTable("person")
      .set({ status: "disabled", disabled_at: clock.now() })
      .where("id", "=", holder.personId)
      .execute();
    const deps = {
      resolveConnector: () => holder.connector,
      reconcileConfig: enforceConfig,
      outbox,
      notify: async () => {},
    };

    const pendingOutcome = await executeSyncGrant(syncCtx(), seeded.task, deps);
    const activeOutcome = await executeSyncGrant(syncCtx(), activeTask, deps);

    expect(holder.connector.grantCalls).toBe(0);
    expect(pendingOutcome).toEqual({ status: "revoking", result: "noop" });
    expect(activeOutcome).toEqual({ status: "revoking", result: "noop" });
    const afterSync = await readState(seeded);
    expect(afterSync.grant).toEqual({ status: "revoking", revoke_reason: "offboarding" });
    expect(afterSync.item).toEqual({ status: "cancelled", cancel_reason: "offboarding" });
    expect(afterSync.request.status).toBe("cancelled");
    const activeGrant = await tdb.appDb
      .selectFrom("access_grant")
      .select(["status", "revoke_reason"])
      .where("id", "=", activeGrantId)
      .executeTakeFirstOrThrow();
    expect(activeGrant).toEqual({ status: "revoking", revoke_reason: "offboarding" });

    await executeSyncGrant(syncCtx(), await revokingTask(seeded.grantId), deps);
    await executeSyncGrant(syncCtx(), await revokingTask(activeGrantId), deps);
    const finalStatuses = await tdb.appDb
      .selectFrom("access_grant")
      .select("status")
      .where("person_id", "=", holder.personId)
      .execute();
    expect(finalStatuses.map((row) => row.status)).toEqual(["revoked", "revoked"]);
    expect(holder.connector.grantCalls).toBe(0);
  });

  it("cancels a pending extension and tells its author when the grant is revoked or given up", async () => {
    const revoked = await createHolder();
    const gaveUp = await createHolder();
    const revokedExtension = await seedExtension(revoked.personId);
    const gaveUpExtension = await seedExtension(gaveUp.personId);
    const events: ExtensionNotifierEvent[] = [];
    const notify = async (_trx: unknown, event: ExtensionNotifierEvent) => {
      events.push(event);
    };

    await revokeGrant(
      tdb.appDb,
      adminActor,
      Number(revokedExtension.grantId),
      { comment: "Role changed" },
      { clock, outbox, notify },
    );
    await revokeGrant(
      tdb.appDb,
      gaveUp.actor,
      Number(gaveUpExtension.grantId),
      { giveUp: true },
      { clock, outbox, notify },
    );

    for (const [extension, holder] of [
      [revokedExtension, revoked],
      [gaveUpExtension, gaveUp],
    ] as const) {
      const item = await tdb.appDb
        .selectFrom("request_item")
        .select(["status", "cancel_reason"])
        .where("id", "=", extension.itemId)
        .executeTakeFirstOrThrow();
      expect(item).toEqual({ status: "cancelled", cancel_reason: "grant_revoked" });
      const request = await tdb.appDb
        .selectFrom("request")
        .select(["status", "closed_at"])
        .where("id", "=", extension.requestId)
        .executeTakeFirstOrThrow();
      expect(request.status).toBe("cancelled");
      expect(request.closed_at).not.toBeNull();
      expect(await itemCancelAudits(extension.itemId)).toEqual([
        { details: expect.objectContaining({ reason: "grant_revoked" }) },
      ]);
      expect(events).toContainEqual(
        expect.objectContaining({
          event: "extension.cancelled_grant_revoked",
          recipients: [Number(holder.personId)],
          payload: expect.objectContaining({ requestId: Number(extension.requestId) }),
        }),
      );
    }
    expect(events).toHaveLength(2);
  });

  it("cancels a pending extension held by a decision once the decision ends, unless it closed the extension", async () => {
    const failedHolder = await createHolder();
    const rejectedHolder = await createHolder();
    const failedDecision = await seedExtension(failedHolder.personId);
    const rejectingDecision = await seedExtension(rejectedHolder.personId);
    const events: ExtensionNotifierEvent[] = [];
    const notify = async (_trx: unknown, event: ExtensionNotifierEvent) => {
      events.push(event);
    };

    // A decision has locked the extension's request and item, in decideRequestItem's order, and
    // is still running when the revocation starts; `decide` is what it does before it ends.
    const revokeWhileDecisionRuns = async (
      extension: Awaited<ReturnType<typeof seedExtension>>,
      decide: (trx: Transaction<DB>) => Promise<void>,
    ) => {
      const decisionDb = openNamedDb(tdb.appUrl, "extension-decision");
      const revokeDb = openNamedDb(tdb.appUrl, "extension-revoke");
      const decision = holdTransaction(decisionDb, async (trx) => {
        await trx
          .selectFrom("request")
          .select("id")
          .where("id", "=", extension.requestId)
          .forUpdate()
          .executeTakeFirstOrThrow();
        await trx
          .selectFrom("request_item")
          .select("id")
          .where("id", "=", extension.itemId)
          .forUpdate()
          .executeTakeFirstOrThrow();
        await decide(trx);
      });
      let revoke: ReturnType<typeof revokeGrant> | undefined;
      try {
        await decision.held;
        let revokeSettled = false;
        revoke = revokeGrant(
          revokeDb,
          adminActor,
          Number(extension.grantId),
          { comment: "Role changed" },
          { clock, outbox, notify },
        );
        revoke.then(
          () => {
            revokeSettled = true;
          },
          () => {
            revokeSettled = true;
          },
        );
        const revokeWait = await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "extension-revoke",
          blocker: "extension-decision",
          settled: () => revokeSettled,
        });
        decision.release();
        await decision.done;
        await revoke;
        return revokeWait;
      } finally {
        decision.release();
        await Promise.allSettled([decision.done, revoke]);
        await Promise.all([decisionDb.destroy(), revokeDb.destroy()]);
      }
    };
    const extensionState = async (extension: Awaited<ReturnType<typeof seedExtension>>) => {
      const [grant, item] = await Promise.all([
        tdb.appDb
          .selectFrom("access_grant")
          .select(["status", "revoke_reason"])
          .where("id", "=", extension.grantId)
          .executeTakeFirstOrThrow(),
        tdb.appDb
          .selectFrom("request_item")
          .select(["status", "cancel_reason"])
          .where("id", "=", extension.itemId)
          .executeTakeFirstOrThrow(),
      ]);
      return { grant, item };
    };

    // A decision that fails (not eligible, say) ends without a change and leaves the extension
    // pending: the revocation cancels it.
    const failedWait = await revokeWhileDecisionRuns(failedDecision, async () => {});
    expect(await extensionState(failedDecision)).toEqual({
      grant: { status: "revoking", revoke_reason: "manual" },
      item: { status: "cancelled", cancel_reason: "grant_revoked" },
    });
    expect(await itemCancelAudits(failedDecision.itemId)).toEqual([
      { details: expect.objectContaining({ reason: "grant_revoked" }) },
    ]);
    expect(failedWait).toBe("waited");

    // A decision that rejects the extension has closed it: the revocation leaves it rejected.
    const rejectingWait = await revokeWhileDecisionRuns(rejectingDecision, async (trx) => {
      await trx
        .updateTable("request_item")
        .set({ status: "rejected" })
        .where("id", "=", rejectingDecision.itemId)
        .execute();
    });
    expect(await extensionState(rejectingDecision)).toEqual({
      grant: { status: "revoking", revoke_reason: "manual" },
      item: { status: "rejected", cancel_reason: null },
    });
    expect(await itemCancelAudits(rejectingDecision.itemId)).toEqual([]);
    expect(rejectingWait).toBe("waited");

    expect(events).toEqual([
      expect.objectContaining({
        event: "extension.cancelled_grant_revoked",
        recipients: [Number(failedHolder.personId)],
        payload: expect.objectContaining({ requestId: Number(failedDecision.requestId) }),
      }),
    ]);
  }, 20_000);
});
