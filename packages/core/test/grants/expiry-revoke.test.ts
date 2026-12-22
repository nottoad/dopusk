import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createApiBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import {
  countExpiredUnrevokedGrants,
  expireGrants,
  listMyGrants,
  revokeGrant,
} from "../../src/grants";
import {
  type Actor,
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  createOutbox,
  type OutboxService,
} from "../../src/index";

describe("core grants expiry, early revoke, and mine", () => {
  let tdb: TestDatabase;
  let boss: PgBoss;
  const clock = new ManualClock("2026-09-01T10:00:00.000Z");
  const enforceConfig = { systems: [{ code: "exp-sys", reconcileCeiling: "enforce" }] } as const;

  let systemId: string;
  let otherSystemId: string;
  let entId: string;
  let sysOwnedEntId: string;
  let otherEntId: string;

  let adminPersonId: string;
  let ownerPersonId: string;
  let sysOwnerPersonId: string;
  let holderPersonId: string;
  let otherPersonId: string;

  let adminActor: Actor;
  let ownerActor: Actor;
  let sysOwnerActor: Actor;
  let holderActor: Actor;
  let otherActor: Actor;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    boss = createApiBoss(tdb.appUrl);
    boss.on("error", () => {});
    await boss.start();

    const insertPerson = async (login: string, fullName: string) =>
      (
        await tdb.ownerDb
          .insertInto("person")
          .values({ login, full_name: fullName, email: `${login}@example.com` })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;

    adminPersonId = await insertPerson("core.exp.admin", "Expiry Admin");
    ownerPersonId = await insertPerson("core.exp.owner", "Entitlement Owner");
    sysOwnerPersonId = await insertPerson("core.exp.sysowner", "System Owner");
    holderPersonId = await insertPerson("core.exp.holder", "Grant Holder");
    otherPersonId = await insertPerson("core.exp.other", "Other User");

    adminActor = {
      kind: "user",
      userId: "u-admin",
      personId: Number(adminPersonId),
      login: "core.exp.admin",
      role: "admin",
      locale: "en",
    };
    ownerActor = {
      kind: "user",
      userId: "u-owner",
      personId: Number(ownerPersonId),
      login: "core.exp.owner",
      role: "user",
      locale: "en",
    };
    sysOwnerActor = {
      kind: "user",
      userId: "u-sysowner",
      personId: Number(sysOwnerPersonId),
      login: "core.exp.sysowner",
      role: "user",
      locale: "en",
    };
    holderActor = {
      kind: "user",
      userId: "u-holder",
      personId: Number(holderPersonId),
      login: "core.exp.holder",
      role: "user",
      locale: "en",
    };
    otherActor = {
      kind: "user",
      userId: "u-other",
      personId: Number(otherPersonId),
      login: "core.exp.other",
      role: "user",
      locale: "en",
    };

    systemId = (
      await tdb.ownerDb
        .insertInto("target_system")
        .values({ code: "exp-sys", name: "Expiry System", connector_type: "keycloak", mark: 0 })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    otherSystemId = (
      await tdb.ownerDb
        .insertInto("target_system")
        .values({ code: "other-sys", name: "Other System", connector_type: "gitlab", mark: 1 })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    entId = (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: systemId,
          code: "exp-ent",
          reconcile_mode: "enforce",
          name: "Expiry Ent",
          external_ref: JSON.stringify({ object: "/exp" }),
          term_policy: "fixed",
          default_term_days: 30,
          max_term_days: 90,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    sysOwnedEntId = (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: systemId,
          code: "sys-owned-ent",
          name: "System Owned Ent",
          external_ref: JSON.stringify({ object: "/sys-owned" }),
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    otherEntId = (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: otherSystemId,
          code: "other-ent",
          name: "Other Ent",
          external_ref: JSON.stringify({ object: "/other" }),
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    await tdb.ownerDb
      .insertInto("entitlement_owner")
      .values({ entitlement_id: entId, person_id: ownerPersonId })
      .execute();
    await tdb.ownerDb
      .insertInto("system_owner")
      .values({ system_id: systemId, person_id: sysOwnerPersonId })
      .execute();
  }, 60_000);

  afterAll(async () => {
    await boss.stop().catch(() => {});
    await tdb.stop();
  });

  async function clearOpenGrants(entIds: string[]) {
    await tdb.appDb
      .updateTable("access_grant")
      .set({ status: "revoked", revoked_at: clock.now(), revoke_reason: "manual" })
      .where("entitlement_id", "in", entIds)
      .where("status", "in", ["pending", "active"])
      .execute();
    await tdb.appDb
      .updateTable("access_grant")
      .set({ status: "revoked", revoked_at: clock.now() })
      .where("entitlement_id", "in", entIds)
      .where("status", "=", "revoking")
      .execute();
  }

  it("transitions expired active grants once in a transaction, leaves perpetual and future grants untouched, and prevents duplicate jobs under concurrency", async () => {
    await clearOpenGrants([entId, sysOwnedEntId, otherEntId]);
    const outbox = createOutbox({ boss });
    const now = clock.now();

    const expiredGrant = await tdb.appDb
      .insertInto("access_grant")
      .values({
        person_id: holderPersonId,
        entitlement_id: entId,
        origin: "import",
        status: "active",
        valid_from: new Date(now.getTime() - 10 * 86_400_000),
        expires_at: new Date(now.getTime() - 1000),
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    const futureGrant = await tdb.appDb
      .insertInto("access_grant")
      .values({
        person_id: holderPersonId,
        entitlement_id: sysOwnedEntId,
        origin: "import",
        status: "active",
        valid_from: now,
        expires_at: new Date(now.getTime() + 86_400_000),
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    const perpetualGrant = await tdb.appDb
      .insertInto("access_grant")
      .values({
        person_id: holderPersonId,
        entitlement_id: otherEntId,
        origin: "import",
        status: "active",
        valid_from: now,
        expires_at: null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    expect(await countExpiredUnrevokedGrants(tdb.appDb, clock)).toBe(1);

    const [runA, runB] = await Promise.all([
      expireGrants(tdb.appDb, { clock, outbox, reconcileConfig: enforceConfig }),
      expireGrants(tdb.appDb, { clock, outbox, reconcileConfig: enforceConfig }),
    ]);
    expect(runA.transitioned + runB.transitioned).toBe(1);

    const expiredRow = await tdb.appDb
      .selectFrom("access_grant")
      .select(["status", "revoke_reason"])
      .where("id", "=", expiredGrant.id)
      .executeTakeFirstOrThrow();
    expect(expiredRow).toEqual({ status: "revoking", revoke_reason: "expired" });

    const futureRow = await tdb.appDb
      .selectFrom("access_grant")
      .select("status")
      .where("id", "=", futureGrant.id)
      .executeTakeFirstOrThrow();
    expect(futureRow.status).toBe("active");

    const perpetualRow = await tdb.appDb
      .selectFrom("access_grant")
      .select("status")
      .where("id", "=", perpetualGrant.id)
      .executeTakeFirstOrThrow();
    expect(perpetualRow.status).toBe("active");

    const tasks = await tdb.appDb
      .selectFrom("outbox_task")
      .select(["id", "operation", "status"])
      .where("grant_id", "=", expiredGrant.id)
      .execute();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ operation: "sync_grant", status: "queued" });

    const audits = await tdb.appDb
      .selectFrom("audit_event")
      .select(["action", "actor_kind", "details"])
      .where("object_type", "=", AUDIT_OBJECT_TYPE.ACCESS_GRANT)
      .where("object_id", "=", expiredGrant.id)
      .where("action", "=", AUDIT_ACTION.GRANT_REVOKED)
      .execute();
    expect(audits).toHaveLength(1);
    expect(audits[0]?.actor_kind).toBe("system");
    expect(audits[0]?.details).toMatchObject({ reason: "expired", status: "revoking" });

    // Still unrevoked until sync_grant completes.
    expect(await countExpiredUnrevokedGrants(tdb.appDb, clock)).toBe(1);
  });

  it.each([
    ["enforce", undefined, "enforce", "revoking", 1],
    ["global off", "off", "enforce", "revoked", 0],
    ["system observe", undefined, "observe", "revoked", 0],
  ] as const)(
    "expires a grant at its exact expiry timestamp with %s",
    async (_case, reconcileCeiling, systemCeiling, expectedStatus, expectedTasks) => {
      await clearOpenGrants([entId, sysOwnedEntId, otherEntId]);
      const outbox = createOutbox({ boss });
      const t0 = new Date("2026-09-02T10:00:00.000Z");
      const expiresAt = new Date(t0.getTime() + 5 * 60 * 1000);
      const localClock = new ManualClock(t0.toISOString());

      const soonGrant = await tdb.appDb
        .insertInto("access_grant")
        .values({
          person_id: holderPersonId,
          entitlement_id: entId,
          origin: "import",
          status: "active",
          valid_from: t0,
          expires_at: expiresAt,
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      const reconcileConfig = {
        reconcileCeiling,
        systems: [{ code: "exp-sys", reconcileCeiling: systemCeiling }],
      };
      localClock.set(new Date(expiresAt.getTime() - 1));
      const beforeRes = await expireGrants(tdb.appDb, {
        clock: localClock,
        outbox,
        reconcileConfig,
      });
      expect(beforeRes.transitioned).toBe(0);

      const beforeRow = await tdb.appDb
        .selectFrom("access_grant")
        .select("status")
        .where("id", "=", soonGrant.id)
        .executeTakeFirstOrThrow();
      expect(beforeRow.status).toBe("active");

      localClock.set(expiresAt);
      const atExpiryRes = await expireGrants(tdb.appDb, {
        clock: localClock,
        outbox,
        reconcileConfig,
      });
      expect(atExpiryRes.transitioned).toBe(1);

      const afterRow = await tdb.appDb
        .selectFrom("access_grant")
        .select(["status", "revoke_reason"])
        .where("id", "=", soonGrant.id)
        .executeTakeFirstOrThrow();
      const tasks = await tdb.appDb
        .selectFrom("outbox_task")
        .select("id")
        .where("grant_id", "=", soonGrant.id)
        .where("operation", "=", "sync_grant")
        .execute();
      expect(tasks).toHaveLength(expectedTasks);
      expect(afterRow).toEqual({ status: expectedStatus, revoke_reason: "expired" });
    },
  );

  it("transitions 100 simultaneously expired grants in one run", async () => {
    const outbox = createOutbox({ boss });
    const now = clock.now();
    const bulkEntIds: string[] = [];

    for (let i = 0; i < 100; i += 1) {
      const ent = await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: systemId,
          code: `bulk-exp-${i}`,
          reconcile_mode: "enforce",
          name: `Bulk Exp ${i}`,
          external_ref: JSON.stringify({ object: `/bulk-exp/${i}` }),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      bulkEntIds.push(ent.id);
    }

    await tdb.appDb
      .insertInto("access_grant")
      .values(
        bulkEntIds.map((id) => ({
          person_id: otherPersonId,
          entitlement_id: id,
          origin: "import" as const,
          status: "active" as const,
          valid_from: new Date(now.getTime() - 2 * 86_400_000),
          expires_at: new Date(now.getTime() - 60_000),
        })),
      )
      .execute();

    const result = await expireGrants(tdb.appDb, { clock, outbox, reconcileConfig: enforceConfig });
    expect(result.transitioned).toBe(100);

    const revokingRows = await tdb.appDb
      .selectFrom("access_grant")
      .select(["id", "status", "revoke_reason"])
      .where("person_id", "=", otherPersonId)
      .where("entitlement_id", "in", bulkEntIds)
      .execute();
    expect(revokingRows).toHaveLength(100);
    expect(
      revokingRows.every((row) => row.status === "revoking" && row.revoke_reason === "expired"),
    ).toBe(true);
  });

  it.each([
    ["records it", false],
    ["throws", true],
  ] as const)("expires past a failing grant when the logger %s", async (_, logThrows) => {
    await clearOpenGrants([entId, sysOwnedEntId, otherEntId]);
    const outbox = createOutbox({ boss });
    const now = clock.now();
    const insertExpired = (personId: string) =>
      tdb.appDb
        .insertInto("access_grant")
        .values({
          person_id: personId,
          entitlement_id: entId,
          origin: "import",
          status: "active",
          valid_from: new Date(now.getTime() - 86_400_000),
          expires_at: new Date(now.getTime() - 1000),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
    const stuck = await insertExpired(holderPersonId);
    const next = await insertExpired(otherPersonId);

    const secret = "queue-connection-secret";
    const failure = new Error(`The queue rejected ${secret}`);
    const failing: OutboxService = {
      enqueue: (trx, task) =>
        "grantId" in task && task.grantId === stuck.id
          ? Promise.reject(failure)
          : outbox.enqueue(trx, task),
    };
    const errors: unknown[] = [];
    const logger = {
      info: () => {},
      error: (message: string, details?: unknown) => {
        errors.push([message, details]);
        if (logThrows) {
          throw new Error("The log sink is down");
        }
      },
    };

    await expect(
      expireGrants(tdb.appDb, {
        clock,
        outbox: failing,
        reconcileConfig: enforceConfig,
        logger,
        secretValues: [secret],
      }),
    ).rejects.toBe(failure);

    const rows = await tdb.appDb
      .selectFrom("access_grant")
      .select(["id", "status"])
      .where("id", "in", [stuck.id, next.id])
      .orderBy("id")
      .execute();
    expect(rows).toEqual([
      { id: stuck.id, status: "active" },
      { id: next.id, status: "revoking" },
    ]);
    const tasks = await tdb.appDb
      .selectFrom("outbox_task")
      .select("grant_id")
      .where("grant_id", "in", [stuck.id, next.id])
      .execute();
    expect(tasks).toEqual([{ grant_id: next.id }]);
    expect(errors).toEqual([
      [
        "grant expiry failed",
        {
          grantId: stuck.id,
          correlationId: expect.any(String),
          error: "The queue rejected ***",
        },
      ],
    ]);
  });

  it("enforces early revoke authorization, reason rules, comment rules, and audit recording", async () => {
    await clearOpenGrants([entId, sysOwnedEntId, otherEntId]);
    const outbox = createOutbox({ boss });
    const notify = async () => {};
    const now = clock.now();

    const seedActive = async (
      personId: string,
      entitlementId: string,
      status: "active" | "pending" = "active",
    ) =>
      tdb.appDb
        .insertInto("access_grant")
        .values({
          person_id: personId,
          entitlement_id: entitlementId,
          origin: "import",
          status,
          valid_from: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();

    const holderGrant = await seedActive(holderPersonId, entId);

    // Other employee and unrelated owner are forbidden.
    await expect(
      revokeGrant(
        tdb.appDb,
        otherActor,
        Number(holderGrant.id),
        { comment: "no" },
        { clock, outbox, notify },
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
    await expect(
      revokeGrant(
        tdb.appDb,
        otherActor,
        Number(holderGrant.id),
        { giveUp: true },
        { clock, outbox, notify },
      ),
    ).rejects.toMatchObject({ code: "forbidden" });

    const otherSysGrant = await seedActive(holderPersonId, otherEntId);
    await expect(
      revokeGrant(
        tdb.appDb,
        ownerActor,
        Number(otherSysGrant.id),
        { comment: "Not my resource" },
        { clock, outbox, notify },
      ),
    ).rejects.toMatchObject({ code: "forbidden" });

    // Holder without admin/owner cannot revoke without giveUp: true.
    await expect(
      revokeGrant(
        tdb.appDb,
        holderActor,
        Number(holderGrant.id),
        { comment: "Manual attempt" },
        { clock, outbox, notify },
      ),
    ).rejects.toMatchObject({ code: "forbidden" });

    // Admin/owner calling with giveUp: true on someone else's grant -> validation.
    await expect(
      revokeGrant(
        tdb.appDb,
        adminActor,
        Number(holderGrant.id),
        { giveUp: true },
        { clock, outbox, notify },
      ),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      revokeGrant(
        tdb.appDb,
        ownerActor,
        Number(holderGrant.id),
        { giveUp: true },
        { clock, outbox, notify },
      ),
    ).rejects.toMatchObject({ code: "validation" });

    // Manual revoke without comment -> validation.
    await expect(
      revokeGrant(
        tdb.appDb,
        adminActor,
        Number(holderGrant.id),
        { comment: "   " },
        { clock, outbox, notify },
      ),
    ).rejects.toMatchObject({ code: "validation" });

    // Holder gives up own grant without comment -> given_up.
    const gaveUp = await revokeGrant(
      tdb.appDb,
      holderActor,
      Number(holderGrant.id),
      { giveUp: true },
      { clock, outbox, notify },
    );
    expect(gaveUp).toEqual({
      id: Number(holderGrant.id),
      status: "revoking",
      revokeReason: "given_up",
    });

    // Cannot revoke a grant already in revoking status.
    await expect(
      revokeGrant(
        tdb.appDb,
        adminActor,
        Number(holderGrant.id),
        { comment: "Twice" },
        { clock, outbox, notify },
      ),
    ).rejects.toMatchObject({ code: "conflict" });

    // Inherited system owner revokes pending grant on their system -> manual.
    const sysGrant = await seedActive(holderPersonId, sysOwnedEntId, "pending");
    const sysOwnerRevoked = await revokeGrant(
      tdb.appDb,
      sysOwnerActor,
      Number(sysGrant.id),
      { comment: "No longer needed" },
      { clock, outbox, notify },
    );
    expect(sysOwnerRevoked).toEqual({
      id: Number(sysGrant.id),
      status: "revoking",
      revokeReason: "manual",
    });

    // Admin revokes own grant without giveUp -> manual (comment required).
    const adminOwnGrant = await seedActive(adminPersonId, entId);
    await expect(
      revokeGrant(tdb.appDb, adminActor, Number(adminOwnGrant.id), {}, { clock, outbox, notify }),
    ).rejects.toMatchObject({ code: "validation" });
    const adminOwnManual = await revokeGrant(
      tdb.appDb,
      adminActor,
      Number(adminOwnGrant.id),
      { comment: "Admin self-revoke from card" },
      { clock, outbox, notify },
    );
    expect(adminOwnManual).toEqual({
      id: Number(adminOwnGrant.id),
      status: "revoking",
      revokeReason: "manual",
    });

    const auditRow = await tdb.appDb
      .selectFrom("audit_event")
      .select(["actor_id", "details"])
      .where("object_type", "=", AUDIT_OBJECT_TYPE.ACCESS_GRANT)
      .where("object_id", "=", adminOwnGrant.id)
      .where("action", "=", AUDIT_ACTION.GRANT_REVOKED)
      .executeTakeFirstOrThrow();
    expect(auditRow.actor_id).toBe(adminPersonId);
    expect(auditRow.details).toMatchObject({
      reason: "manual",
      comment: "Admin self-revoke from card",
      status: "revoking",
    });
  });

  it("lists active and history grants with approvers, pending extensions, canExtend, and cursor pagination", async () => {
    await clearOpenGrants([entId, sysOwnedEntId, otherEntId]);
    const now = clock.now();

    const { activeGrant, extItemId, extReqId } = await tdb.appDb
      .transaction()
      .execute(async (trx) => {
        const req = await trx
          .insertInto("request")
          .values({
            kind: "access",
            author_id: holderPersonId,
            beneficiary_id: holderPersonId,
            justification: "Need access",
            status: "completed",
            closed_at: now,
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        const item = await trx
          .insertInto("request_item")
          .values({
            request_id: req.id,
            entitlement_id: entId,
            kind: "grant",
            status: "provisioned",
            requested_until: new Date(now.getTime() + 5 * 86_400_000),
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        await trx
          .insertInto("approval")
          .values({
            request_item_id: item.id,
            step: 1,
            approver_id: adminPersonId,
            decision: "approved",
            decided_at: now,
          })
          .execute();
        const grant = await trx
          .insertInto("access_grant")
          .values({
            person_id: holderPersonId,
            entitlement_id: entId,
            request_item_id: item.id,
            origin: "request",
            status: "active",
            valid_from: new Date(now.getTime() - 10 * 86_400_000),
            expires_at: new Date(now.getTime() + 5 * 86_400_000),
          })
          .returningAll()
          .executeTakeFirstOrThrow();

        const extReq = await trx
          .insertInto("request")
          .values({
            kind: "access",
            author_id: holderPersonId,
            beneficiary_id: holderPersonId,
            justification: "Extend",
            status: "pending",
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        const extItem = await trx
          .insertInto("request_item")
          .values({
            request_id: extReq.id,
            entitlement_id: entId,
            kind: "extension",
            grant_id: grant.id,
            status: "pending",
            requested_until: new Date(now.getTime() + 30 * 86_400_000),
          })
          .returning("id")
          .executeTakeFirstOrThrow();

        return { activeGrant: grant, extItemId: Number(extItem.id), extReqId: Number(extReq.id) };
      });

    const extendableGrant = await tdb.appDb
      .insertInto("access_grant")
      .values({
        person_id: holderPersonId,
        entitlement_id: sysOwnedEntId,
        origin: "import",
        status: "active",
        valid_from: now,
        expires_at: new Date(now.getTime() + 7 * 86_400_000),
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    const perpetualGrant = await tdb.appDb
      .insertInto("access_grant")
      .values({
        person_id: holderPersonId,
        entitlement_id: otherEntId,
        origin: "import",
        status: "active",
        valid_from: now,
        expires_at: null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    const page1 = await listMyGrants(tdb.appDb, holderActor, { limit: 2 }, { clock });
    expect(page1.serverTime).toBe(now.toISOString());
    expect(page1.items).toHaveLength(2);
    expect(page1.nextCursor).not.toBeNull();

    const first = page1.items.find((g) => g.id === Number(activeGrant.id));
    expect(first).toMatchObject({
      id: Number(activeGrant.id),
      status: "active",
      origin: "request",
      pendingExtensionItemId: extItemId,
      pendingExtensionRequestId: extReqId,
      canExtend: false,
    });
    expect(first?.approvedBy.map((a) => a.id)).toEqual([Number(adminPersonId)]);

    const second = page1.items.find((g) => g.id === Number(extendableGrant.id));
    expect(second?.canExtend).toBe(true);

    const page2 = await listMyGrants(
      tdb.appDb,
      holderActor,
      { limit: 2, cursor: page1.nextCursor ?? undefined },
      { clock },
    );
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0]?.id).toBe(Number(perpetualGrant.id));
    expect(page2.items[0]?.canExtend).toBe(false);
    expect(page2.nextCursor).toBeNull();

    const history = await listMyGrants(tdb.appDb, holderActor, { history: true }, { clock });
    expect(history.items.length).toBeGreaterThan(0);
    expect(
      history.items.every((item) => item.status === "revoked" && item.canExtend === false),
    ).toBe(true);
    expect(history.items.some((item) => item.revokeReason === "given_up")).toBe(true);
    expect(history.items.some((item) => item.revokeReason === "expired")).toBe(true);
  });

  it("rejects forged non-ISO pagination cursors with validation instead of SQL timestamp error", async () => {
    const forgedHistoryCursor = Buffer.from(
      JSON.stringify({ mode: "history", revokedAt: "1", id: "1" }),
      "utf8",
    ).toString("base64url");
    await expect(
      listMyGrants(
        tdb.appDb,
        holderActor,
        { history: true, cursor: forgedHistoryCursor },
        { clock },
      ),
    ).rejects.toMatchObject({ code: "validation" });

    const forgedActiveCursor = Buffer.from(
      JSON.stringify({ mode: "active", expiresAt: "2026", id: "1" }),
      "utf8",
    ).toString("base64url");
    await expect(
      listMyGrants(
        tdb.appDb,
        holderActor,
        { history: false, cursor: forgedActiveCursor },
        { clock },
      ),
    ).rejects.toMatchObject({ code: "validation" });
  });

  it("counts only expired active and revoking grants in countExpiredUnrevokedGrants (excluding pending, failed, and revoked)", async () => {
    const now = clock.now();
    await tdb.appDb
      .updateTable("access_grant")
      .set({ status: "revoked", revoked_at: now, revoke_reason: "manual" })
      .where("status", "in", ["pending", "active", "revoking"])
      .execute();
    const expiredAt = new Date(now.getTime() - 60_000);
    const validFrom = new Date(now.getTime() - 86_400_000);

    const insertExpired = async (
      entitlementId: string,
      status: "pending" | "active" | "revoking" | "failed" | "revoked",
      personId = holderPersonId,
    ) => {
      await tdb.appDb
        .insertInto("access_grant")
        .values({
          person_id: personId,
          entitlement_id: entitlementId,
          origin: "import",
          status,
          valid_from: validFrom,
          expires_at: expiredAt,
          ...(status === "revoked" ? { revoked_at: now, revoke_reason: "expired" as const } : {}),
          ...(status === "revoking" ? { revoke_reason: "expired" as const } : {}),
        })
        .execute();
    };

    await insertExpired(entId, "pending", holderPersonId);
    await insertExpired(sysOwnedEntId, "failed", holderPersonId);
    await insertExpired(otherEntId, "revoked", holderPersonId);
    expect(await countExpiredUnrevokedGrants(tdb.appDb, clock)).toBe(0);

    await insertExpired(entId, "active", adminPersonId);
    expect(await countExpiredUnrevokedGrants(tdb.appDb, clock)).toBe(1);

    await insertExpired(sysOwnedEntId, "revoking", adminPersonId);
    expect(await countExpiredUnrevokedGrants(tdb.appDb, clock)).toBe(2);
  });
});
