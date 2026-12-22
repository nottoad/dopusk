import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type {
  CreateRecertificationCampaignBody,
  DecideRecertificationItemBody,
} from "@dopusk/contract";
import {
  createApiBoss,
  type DB,
  type DopuskDatabase,
  grantAppRolePrivileges,
  migratePgBoss,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { sql, type Transaction } from "kysely";
import type { PgBoss } from "pg-boss";
import type { UserActor } from "../../src/auth";
import {
  createOutbox,
  type ExtensionNotifier,
  mergePersons,
  type OutboxService,
  resolveNotificationMailboxes,
  setServiceIdentityOwner,
} from "../../src/index";
import {
  cancelRecertificationCampaign,
  createRecertificationCampaign,
  decideRecertificationItem,
  listRecertificationCampaigns,
  listRecertificationTasks,
  runRecertificationCheck,
} from "../../src/recertification";
import {
  grantLocksHeldBy,
  type HeldTransaction,
  holdTransaction,
  openNamedDb,
  waitForLockWait,
} from "../locks";

const DAY_MS = 86_400_000;
const NOW = "2026-12-08T10:00:00.000Z";

type CampaignScope = Parameters<typeof createRecertificationCampaign>[2]["scope"];

interface AuditEventRow {
  action: string;
  object_id: string | null;
  actor_id: string | null;
  actor_kind: string;
  actor_login: string;
  details: Record<string, unknown>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

describe("owner recertification", () => {
  let tdb: TestDatabase;
  let boss: PgBoss;
  let outbox: OutboxService;
  const clock = new ManualClock(NOW);

  let adminId: string;
  let admin: UserActor;
  let itemOwner: UserActor;
  let coOwner: UserActor;
  let sysOwner: UserActor;
  let outsider: UserActor;
  let holderA: UserActor;

  let sysId: string;
  let otherSysId: string;
  let e1: string;
  let e2: string;
  let e3: string;
  let e9: string;
  let emptyEntitlementId: string;
  let grantA: string;
  let grantB: string;
  let grantCoOwner: string;
  let grantAdmin: string;
  let grantX: string;

  async function setSettings(settings: {
    enabled?: boolean;
    periodDays?: number;
    dueDays?: number;
  }): Promise<void> {
    const values = {
      recertificationEnabled: settings.enabled,
      recertificationPeriodDays: settings.periodDays,
      recertificationDueDays: settings.dueDays,
    };
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) continue;
      const serialized = JSON.stringify(value);
      await tdb.ownerDb
        .insertInto("setting")
        .values({ key, value: serialized, revision: 1, updated_at: clock.now() })
        .onConflict((oc) => oc.column("key").doUpdateSet({ value: serialized }))
        .execute();
    }
  }

  async function createPerson(login: string, fullName: string, role: "admin" | "user" = "user") {
    const row = await tdb.ownerDb
      .insertInto("person")
      .values({ login, full_name: fullName, email: `${login}@example.com` })
      .returning("id")
      .executeTakeFirstOrThrow();
    const actor: UserActor = {
      kind: "user",
      userId: `u-${login}`,
      personId: Number(row.id),
      login,
      role,
    };
    return { id: row.id, actor };
  }

  async function createGrant(
    personId: string,
    entitlementId: string,
    status: "active" | "pending" | "revoked" = "active",
  ): Promise<string> {
    return (
      await tdb.ownerDb
        .insertInto("access_grant")
        .values({
          person_id: personId,
          entitlement_id: entitlementId,
          origin: "import",
          status,
          ...(status === "revoked" ? { revoked_at: clock.now(), revoke_reason: "expired" } : {}),
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
  }

  // A fresh holder with a grant of an item without item owners: the system owner decides it.
  async function createSystemOwnerTask(): Promise<string> {
    const holder = await createPerson(`recert.holder.${crypto.randomUUID()}`, "Fresh Holder");
    return createGrant(holder.id, e2);
  }

  const createCampaign = (title: string, scope: CampaignScope) =>
    createRecertificationCampaign(tdb.appDb, admin, { title, scope }, { clock });

  async function itemIdOf(campaignId: number, grantId: string): Promise<number> {
    const row = (
      await sql<{ id: string }>`
        SELECT id FROM recertification_item WHERE campaign_id = ${String(campaignId)} AND grant_id = ${grantId}
      `.execute(tdb.appDb)
    ).rows[0];
    if (!row) throw new Error("Recertification item not found");
    return Number(row.id);
  }

  const cursorOf = (id: string) =>
    Buffer.from(JSON.stringify({ id }), "utf8").toString("base64url");

  const campaignGrantIds = async (campaignId: number): Promise<string[]> =>
    (
      await sql<{ grant_id: string }>`
        SELECT grant_id FROM recertification_item WHERE campaign_id = ${String(campaignId)}
      `.execute(tdb.appDb)
    ).rows
      .map((row) => row.grant_id)
      .sort();

  const decide = (
    actor: UserActor,
    itemId: number,
    body: DecideRecertificationItemBody,
    deps: OutboxService = outbox,
  ) => decideRecertificationItem(tdb.appDb, actor, itemId, body, { clock, outbox: deps });

  // Starts a confirmation while `change` holds its rows and commits the change once the decision
  // waits for it.
  async function confirmDuring(
    actor: UserActor,
    itemId: number,
    change: (trx: Transaction<DB>) => Promise<void>,
  ) {
    const writerDb = openNamedDb(tdb.appUrl, "recert-holder-writer");
    const deciderDb = openNamedDb(tdb.appUrl, "recert-decider", { lockTimeoutMs: 5_000 });
    const writer = holdTransaction(writerDb, change);
    let settled = false;
    let decision: ReturnType<typeof decideRecertificationItem> | undefined;
    try {
      await writer.held;
      decision = decideRecertificationItem(
        deciderDb,
        actor,
        itemId,
        { action: "confirm" },
        { clock, outbox },
      ).finally(() => {
        settled = true;
      });
      const outcome = Promise.allSettled([decision]);
      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "recert-decider",
          blocker: "recert-holder-writer",
          settled: () => settled,
        }),
      ).toBe("waited");
      writer.release();
      await writer.done;
      const [result] = await outcome;
      return result;
    } finally {
      writer.release();
      await Promise.allSettled([writer.done, decision]);
      await Promise.all([writerDb.destroy(), deciderDb.destroy()]);
    }
  }

  const tasks = (actor: UserActor, campaignId: number, query: object = {}) =>
    listRecertificationTasks(tdb.appDb, actor, { campaignId, ...query });

  const grantIds = async (actor: UserActor, campaignId: number): Promise<string[]> =>
    (await tasks(actor, campaignId)).items.map((item) => String(item.grant.id));

  const grantRow = (grantId: string) =>
    tdb.appDb
      .selectFrom("access_grant")
      .select(["status", "revoke_reason"])
      .where("id", "=", grantId)
      .executeTakeFirstOrThrow();

  const outboxTasks = (grantId: string) =>
    tdb.appDb
      .selectFrom("outbox_task")
      .select(["operation", "grant_id", "status", "requested_by"])
      .where("grant_id", "=", grantId)
      .execute();

  const auditEvents = (grantId: string) => objectEvents("access_grant", grantId);

  async function objectEvents(
    objectType: string,
    objectId: string | number,
  ): Promise<AuditEventRow[]> {
    const rows = await tdb.appDb
      .selectFrom("audit_event")
      .select(["action", "object_id", "actor_id", "actor_kind", "actor_login", "details"])
      .where("object_type", "=", objectType)
      .where("object_id", "=", String(objectId))
      .orderBy("id")
      .execute();
    return rows.map((row) => ({
      action: row.action,
      object_id: row.object_id,
      actor_id: row.actor_id,
      actor_kind: row.actor_kind,
      actor_login: row.actor_login,
      details: isPlainRecord(row.details) ? row.details : {},
    }));
  }

  async function campaignRow(campaignId: number) {
    return (
      await sql<{
        status: string;
        title: string;
        scope_kind: string;
        created_by_person_id: string | null;
        due_at: Date;
      }>`
        SELECT status, title, scope_kind, created_by_person_id, due_at
        FROM recertification_campaign WHERE id = ${String(campaignId)}
      `.execute(tdb.appDb)
    ).rows[0];
  }

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    boss = createApiBoss(tdb.appUrl);
    boss.on("error", () => {});
    await boss.start();
    outbox = createOutbox({ boss });

    const adminPerson = await createPerson("recert.admin", "Recert Admin", "admin");
    const itemOwnerPerson = await createPerson("recert.item-owner", "Item Owner");
    const coOwnerPerson = await createPerson("recert.co-owner", "Co Owner");
    const sysOwnerPerson = await createPerson("recert.sys-owner", "System Owner");
    const outsiderPerson = await createPerson("recert.outsider", "Outsider");
    const holderAPerson = await createPerson("recert.holder.a", "Holder A");
    const holderB = await createPerson("recert.holder.b", "Holder B");
    const holderX = await createPerson("recert.holder.x", "Holder X");
    const holderPending = await createPerson("recert.holder.pending", "Holder Pending");
    adminId = adminPerson.id;
    admin = adminPerson.actor;
    itemOwner = itemOwnerPerson.actor;
    coOwner = coOwnerPerson.actor;
    sysOwner = sysOwnerPerson.actor;
    outsider = outsiderPerson.actor;
    holderA = holderAPerson.actor;

    const system = async (code: string) =>
      (
        await tdb.ownerDb
          .insertInto("target_system")
          .values({ code, name: code, connector_type: "gitlab", mark: 0 })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
    [sysId, otherSysId] = [await system("recert-sys"), await system("recert-other")];
    const entitlement = async (systemId: string, code: string) =>
      (
        await tdb.ownerDb
          .insertInto("entitlement")
          .values({
            system_id: systemId,
            code,
            name: `Access ${code}`,
            external_ref: JSON.stringify({ object: `group:${code}` }),
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
    e1 = await entitlement(sysId, "recert-e1");
    e2 = await entitlement(sysId, "recert-e2");
    e3 = await entitlement(sysId, "recert-e3");
    e9 = await entitlement(otherSysId, "recert-e9");
    emptyEntitlementId = await entitlement(sysId, "recert-empty");

    // Item owners override the system owner, who decides only items without another item owner.
    await tdb.ownerDb
      .insertInto("system_owner")
      .values({ system_id: sysId, person_id: sysOwnerPerson.id })
      .execute();
    await tdb.ownerDb
      .insertInto("entitlement_owner")
      .values([
        { entitlement_id: e1, person_id: itemOwnerPerson.id },
        { entitlement_id: e1, person_id: coOwnerPerson.id },
        { entitlement_id: e3, person_id: itemOwnerPerson.id },
        { entitlement_id: e3, person_id: coOwnerPerson.id },
      ])
      .execute();

    grantA = await createGrant(holderAPerson.id, e1);
    grantB = await createGrant(holderB.id, e2);
    grantCoOwner = await createGrant(coOwnerPerson.id, e3);
    grantAdmin = await createGrant(adminPerson.id, e2);
    grantX = await createGrant(holderX.id, e9);
    // Neither a pending nor a closed grant is active access.
    await createGrant(holderPending.id, e1, "pending");
    await createGrant(holderAPerson.id, e1, "revoked");
  }, 60_000);

  afterAll(async () => {
    await boss.stop().catch(() => {});
    await tdb.stop();
  });

  it("creates no campaign while recertification is disabled", async () => {
    await expect(createCampaign("Q4", { kind: "all" })).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "recertification_disabled" },
    });
    expect(await runRecertificationCheck(tdb.appDb, { clock })).toEqual({
      enabled: false,
      createdCampaignId: null,
    });
    expect(
      (await sql`SELECT count(*)::int AS count FROM recertification_campaign`.execute(tdb.appDb))
        .rows,
    ).toEqual([{ count: 0 }]);
    expect(
      (
        await sql`SELECT count(*)::int AS count FROM audit_event WHERE action LIKE 'recertification.%'`.execute(
          tdb.appDb,
        )
      ).rows,
    ).toEqual([{ count: 0 }]);
  });

  it("runs the periodic check once per period", async () => {
    await setSettings({ enabled: true, periodDays: 90, dueDays: 14 });
    const first = await runRecertificationCheck(tdb.appDb, { clock });
    expect(first.enabled).toBe(true);
    expect(first.createdCampaignId).not.toBeNull();
    const firstId = Number(first.createdCampaignId);
    expect(await campaignRow(firstId)).toEqual({
      title: "2026-12-08",
      scope_kind: "all",
      status: "open",
      created_by_person_id: null,
      due_at: new Date("2026-12-22T10:00:00.000Z"),
    });
    expect(await campaignGrantIds(firstId)).toEqual(
      [grantA, grantB, grantCoOwner, grantAdmin, grantX].sort(),
    );
    expect(await objectEvents("recertification_campaign", firstId)).toEqual([
      {
        action: "recertification.campaign_created",
        object_id: String(firstId),
        actor_id: null,
        actor_kind: "system",
        actor_login: "system",
        details: {
          title: "2026-12-08",
          scopeKind: "all",
          dueAt: "2026-12-22T10:00:00.000Z",
          itemCount: 5,
          source: "periodic",
        },
      },
    ]);

    const notCreated = { enabled: true, createdCampaignId: null };
    expect(await runRecertificationCheck(tdb.appDb, { clock })).toEqual(notCreated);
    clock.advanceBy(89 * DAY_MS);
    expect(await runRecertificationCheck(tdb.appDb, { clock })).toEqual(notCreated);
    await cancelRecertificationCampaign(tdb.appDb, admin, firstId, { clock });
    expect(await runRecertificationCheck(tdb.appDb, { clock })).toEqual(notCreated);

    clock.advanceBy(DAY_MS);
    const second = await runRecertificationCheck(tdb.appDb, { clock });
    expect(second.createdCampaignId).not.toBeNull();
    expect(second.createdCampaignId).not.toBe(first.createdCampaignId);
    expect((await campaignRow(Number(second.createdCampaignId)))?.title).toBe("2027-03-08");
    expect((await campaignRow(firstId))?.status).toBe("cancelled");
    clock.set(NOW);

    // An open campaign holds the period back, even once the period has passed.
    clock.set("2027-06-06T10:00:00.000Z");
    expect(await runRecertificationCheck(tdb.appDb, { clock })).toEqual(notCreated);
    clock.set(NOW);

    // A stored value outside the contract limits fails the check instead of running on a default.
    await setSettings({ periodDays: 3651 });
    await expect(runRecertificationCheck(tdb.appDb, { clock })).rejects.toMatchObject({
      code: "validation",
    });
    await setSettings({ periodDays: 3650, dueDays: 365 });
    expect(await runRecertificationCheck(tdb.appDb, { clock })).toEqual(notCreated);
    await setSettings({ periodDays: 90, dueDays: 14 });
  });

  it("snapshots the active grants of the scope and closes a campaign without tasks", async () => {
    const campaign = await createCampaign("  System review  ", {
      kind: "system",
      systemId: Number(sysId),
    });
    expect(campaign).toEqual({
      id: campaign.id,
      title: "System review",
      scope: {
        kind: "system",
        systemId: Number(sysId),
        systemCode: "recert-sys",
        systemName: "recert-sys",
      },
      status: "open",
      dueAt: "2026-12-22T10:00:00.000Z",
      createdBy: { id: Number(adminId), login: "recert.admin", fullName: "Recert Admin" },
      createdAt: NOW,
      counts: { total: 4, pending: 4, confirmed: 0, revoked: 0, skipped: 0 },
    });
    expect(await campaignGrantIds(campaign.id)).toEqual(
      [grantA, grantB, grantCoOwner, grantAdmin].sort(),
    );

    const empty = await createCampaign("Empty", {
      kind: "entitlement",
      entitlementId: Number(emptyEntitlementId),
    });
    expect(empty).toEqual({
      id: empty.id,
      title: "Empty",
      scope: {
        kind: "entitlement",
        entitlementId: Number(emptyEntitlementId),
        entitlementCode: "recert-empty",
        entitlementName: "Access recert-empty",
        systemId: Number(sysId),
        systemCode: "recert-sys",
        systemName: "recert-sys",
      },
      status: "completed",
      dueAt: "2026-12-22T10:00:00.000Z",
      createdBy: { id: Number(adminId), login: "recert.admin", fullName: "Recert Admin" },
      createdAt: NOW,
      completedAt: NOW,
      counts: { total: 0, pending: 0, confirmed: 0, revoked: 0, skipped: 0 },
    });

    const create = (title: string, scope: CampaignScope, dueAt?: string) =>
      createRecertificationCampaign(tdb.appDb, admin, { title, scope, dueAt }, { clock });
    await expect(create("Past", { kind: "all" }, NOW)).rejects.toMatchObject({
      code: "validation",
      details: { issues: [{ path: "dueAt" }] },
    });
    await expect(create("Past", { kind: "all" }, "not a date")).rejects.toMatchObject({
      code: "validation",
    });
    await expect(createCampaign("   ", { kind: "all" })).rejects.toMatchObject({
      code: "validation",
      details: { issues: [{ path: "title" }] },
    });
    await expect(
      createCampaign("Ghost", { kind: "system", systemId: 999_999 }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      createRecertificationCampaign(
        tdb.appDb,
        outsider,
        { title: "Mine", scope: { kind: "all" } },
        { clock },
      ),
    ).rejects.toMatchObject({ code: "forbidden", details: { reason: "admin_required" } });
  });

  it("shows each caller only the tasks that caller may decide", async () => {
    const campaign = await createCampaign("Inbox", { kind: "all" });

    expect((await grantIds(itemOwner, campaign.id)).sort()).toEqual([grantA, grantCoOwner].sort());
    expect(await grantIds(coOwner, campaign.id)).toEqual([grantA]);
    expect((await grantIds(sysOwner, campaign.id)).sort()).toEqual([grantB, grantAdmin].sort());
    expect((await grantIds(admin, campaign.id)).sort()).toEqual(
      [grantA, grantB, grantCoOwner, grantX].sort(),
    );
    expect((await tasks(outsider, campaign.id)).items).toEqual([]);
    expect((await tasks(holderA, campaign.id)).items).toEqual([]);
    await expect(listRecertificationTasks(tdb.appDb, null, {})).rejects.toMatchObject({
      code: "unauthenticated",
    });

    const found = (await tasks(itemOwner, campaign.id)).items.find(
      (task) => String(task.grant.id) === grantA,
    );
    if (!found) throw new Error("Task not listed");
    expect(found).toEqual({
      id: found.id,
      campaignId: campaign.id,
      campaignTitle: "Inbox",
      campaignDueAt: "2026-12-22T10:00:00.000Z",
      status: "pending",
      grant: { id: Number(grantA), status: "active", validFrom: found.grant.validFrom },
      person: {
        id: holderA.personId,
        login: "recert.holder.a",
        fullName: "Holder A",
        kind: "employee",
        status: "active",
      },
      entitlement: { id: Number(e1), code: "recert-e1", name: "Access recert-e1" },
      system: { id: Number(sysId), code: "recert-sys", name: "recert-sys", mark: 0 },
      createdAt: NOW,
    });

    const first = await tasks(admin, campaign.id, { limit: 2 });
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).toBeString();
    const second = await tasks(admin, campaign.id, { limit: 2, cursor: first.nextCursor ?? "" });
    expect(second.nextCursor).toBeNull();
    expect([...first.items, ...second.items].map((task) => String(task.grant.id)).sort()).toEqual(
      [grantA, grantB, grantCoOwner, grantX].sort(),
    );
    await expect(tasks(admin, campaign.id, { cursor: "not-a-cursor" })).rejects.toMatchObject({
      code: "validation",
    });
    // A cursor is a bigint id: anything above the PostgreSQL range is invalid, not a database error.
    const tail = await tasks(admin, campaign.id, { cursor: cursorOf("9223372036854775807") });
    expect(tail.items).toHaveLength(4);
    expect(tail.nextCursor).toBeNull();
    await expect(
      tasks(admin, campaign.id, { cursor: cursorOf("9223372036854775808") }),
    ).rejects.toMatchObject({ code: "validation", details: { issues: [{ path: "cursor" }] } });
    expect((await tasks(admin, campaign.id, { status: "confirmed" })).items).toEqual([]);
  });

  it("refuses a decision on the caller's own access or without the ownership", async () => {
    const campaign = await createCampaign("Guard", { kind: "all" });
    const own = await itemIdOf(campaign.id, grantCoOwner);
    const adminOwn = await itemIdOf(campaign.id, grantAdmin);
    const itemA = await itemIdOf(campaign.id, grantA);

    const ownAccess = { code: "forbidden", details: { reason: "recertification_own_access" } };
    await expect(decide(coOwner, own, { action: "confirm" })).rejects.toMatchObject(ownAccess);
    await expect(decide(admin, adminOwn, { action: "revoke" })).rejects.toMatchObject(ownAccess);
    const ownerRequired = { code: "forbidden", details: { reason: "owner_required" } };
    await expect(decide(outsider, itemA, { action: "confirm" })).rejects.toMatchObject(
      ownerRequired,
    );
    // A system owner does not decide an item that has other item owners.
    await expect(decide(sysOwner, itemA, { action: "revoke" })).rejects.toMatchObject(
      ownerRequired,
    );
    await expect(decide(holderA, itemA, { action: "confirm" })).rejects.toMatchObject(ownAccess);

    expect((await tasks(admin, campaign.id)).items.map((task) => task.status)).toEqual([
      "pending",
      "pending",
      "pending",
      "pending",
    ]);
    expect(await grantRow(grantA)).toEqual({ status: "active", revoke_reason: null });
    expect(await outboxTasks(grantA)).toEqual([]);
    expect(await auditEvents(grantA)).toEqual([]);
  });

  it("records a confirmation with its decision in the audit log", async () => {
    const campaign = await createCampaign("Confirm", { kind: "all" });
    const itemA = await itemIdOf(campaign.id, grantA);
    clock.set("2026-12-09T09:00:00.000Z");

    const confirmed = await decide(itemOwner, itemA, {
      action: "confirm",
      note: "  Still on the project  ",
    });
    expect(confirmed).toEqual({
      id: itemA,
      campaignId: campaign.id,
      campaignTitle: "Confirm",
      campaignDueAt: "2026-12-22T10:00:00.000Z",
      status: "confirmed",
      grant: { id: Number(grantA), status: "active", validFrom: confirmed.grant.validFrom },
      person: confirmed.person,
      entitlement: confirmed.entitlement,
      system: confirmed.system,
      decidedBy: { id: itemOwner.personId, login: "recert.item-owner", fullName: "Item Owner" },
      decidedAt: "2026-12-09T09:00:00.000Z",
      decisionNote: "Still on the project",
      createdAt: NOW,
    });
    expect(await grantRow(grantA)).toEqual({ status: "active", revoke_reason: null });
    expect(await auditEvents(grantA)).toEqual([]);
    expect(await objectEvents("recertification_item", itemA)).toEqual([
      {
        action: "recertification.item_decided",
        object_id: String(itemA),
        actor_id: String(itemOwner.personId),
        actor_kind: "user",
        actor_login: "recert.item-owner",
        details: {
          decision: "confirmed",
          campaignId: campaign.id,
          grantId: Number(grantA),
          systemCode: "recert-sys",
          systemName: "recert-sys",
          entitlementId: Number(e1),
          entitlementCode: "recert-e1",
          entitlementName: "Access recert-e1",
          personId: holderA.personId,
          personLogin: "recert.holder.a",
          personName: "Holder A",
          comment: "Still on the project",
        },
      },
    ]);

    await expect(decide(itemOwner, itemA, { action: "revoke" })).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "item_not_pending" },
    });
    await expect(decide(admin, 999_999, { action: "confirm" })).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(
      decide(admin, itemA, { action: "confirm", note: "x".repeat(1001) }),
    ).rejects.toMatchObject({ code: "validation", details: { issues: [{ path: "note" }] } });
    expect((await campaignRow(campaign.id))?.status).toBe("open");
    clock.set(NOW);
  });

  it("revokes the grant through the outbox in the same transaction", async () => {
    const campaign = await createCampaign("Revoke", { kind: "all" });
    const itemB = await itemIdOf(campaign.id, grantB);
    clock.set("2026-12-09T11:00:00.000Z");

    const revoked = await decide(sysOwner, itemB, { action: "revoke", note: "Left the team" });
    expect(revoked).toMatchObject({
      id: itemB,
      status: "revoked",
      decidedBy: { id: sysOwner.personId, login: "recert.sys-owner" },
      decidedAt: "2026-12-09T11:00:00.000Z",
      decisionNote: "Left the team",
      grant: { id: Number(grantB), status: "revoking" },
    });
    expect(await grantRow(grantB)).toEqual({ status: "revoking", revoke_reason: "manual" });
    const queued = await tdb.appDb
      .selectFrom("outbox_task")
      .select(["id", "operation", "grant_id", "status", "requested_by"])
      .where("grant_id", "=", grantB)
      .execute();
    const task = queued[0];
    if (!task) throw new Error("sync_grant task not queued");
    expect(queued).toEqual([
      {
        id: task.id,
        operation: "sync_grant",
        grant_id: grantB,
        status: "queued",
        requested_by: String(sysOwner.personId),
      },
    ]);
    expect(
      (
        await sql`SELECT name FROM pgboss.job WHERE data->>'taskId' = ${task.id}`.execute(
          tdb.ownerDb,
        )
      ).rows,
    ).toEqual([{ name: "sync_grant" }]);
    expect((await auditEvents(grantB)).map((event) => [event.action, event.details])).toEqual([
      [
        "grant.revoked",
        expect.objectContaining({
          status: "revoking",
          reason: "manual",
          comment: "Left the team",
          personLogin: "recert.holder.b",
          campaignId: campaign.id,
          recertificationItemId: itemB,
        }),
      ],
    ]);
    expect(
      (await objectEvents("recertification_item", itemB)).map((event) => [
        event.action,
        event.details.decision,
        event.details.comment,
      ]),
    ).toEqual([["recertification.item_decided", "revoked", "Left the team"]]);
    expect(
      [...(await auditEvents(grantB)), ...(await objectEvents("recertification_item", itemB))].map(
        (event) => event.actor_id,
      ),
    ).toEqual([String(sysOwner.personId), String(sysOwner.personId)]);
    clock.set(NOW);
  });

  it("leaves nothing behind when the transaction fails after the job is queued", async () => {
    const campaign = await createCampaign("Atomic", { kind: "all" });
    const itemX = await itemIdOf(campaign.id, grantX);
    const failingOutbox: OutboxService = {
      enqueue: async (trx, task) => {
        await outbox.enqueue(trx, task);
        throw new Error("commit blocked");
      },
    };

    await expect(decide(admin, itemX, { action: "revoke" }, failingOutbox)).rejects.toThrow(
      "commit blocked",
    );
    expect(await grantRow(grantX)).toEqual({ status: "active", revoke_reason: null });
    expect(await outboxTasks(grantX)).toEqual([]);
    expect(await auditEvents(grantX)).toEqual([]);
    expect((await tasks(admin, campaign.id)).items.find((task) => task.id === itemX)).toMatchObject(
      {
        status: "pending",
      },
    );

    expect(await decide(admin, itemX, { action: "revoke" })).toMatchObject({ status: "revoked" });
    expect(await grantRow(grantX)).toEqual({ status: "revoking", revoke_reason: "manual" });
  });

  it("skips a task whose grant is no longer active access", async () => {
    const stale = await createSystemOwnerTask();
    const campaign = await createCampaign("Skipped", { kind: "all" });
    await tdb.ownerDb
      .updateTable("access_grant")
      .set({ status: "revoked", revoked_at: clock.now(), revoke_reason: "expired" })
      .where("id", "=", stale)
      .execute();

    const skipped = await decide(sysOwner, await itemIdOf(campaign.id, stale), {
      action: "confirm",
    });
    expect(skipped).toMatchObject({
      status: "skipped",
      decidedAt: NOW,
      grant: { id: Number(stale), status: "revoked" },
    });
    expect(skipped.decidedBy).toBeUndefined();
    expect(skipped.decisionNote).toBeUndefined();
    expect(await auditEvents(stale)).toEqual([]);
  });

  it("leaves a co-owner's revocation to a peer request or an administrator", async () => {
    const first = await createCampaign("Peer", {
      kind: "entitlement",
      entitlementId: Number(e3),
    });
    const item = await itemIdOf(first.id, grantCoOwner);

    await expect(decide(itemOwner, item, { action: "revoke" })).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "recertification_peer_approval_required" },
    });
    expect(await grantRow(grantCoOwner)).toEqual({ status: "active", revoke_reason: null });
    expect(await outboxTasks(grantCoOwner)).toEqual([]);
    expect((await tasks(itemOwner, first.id)).items[0]?.status).toBe("pending");

    const second = await createCampaign("Peer admin", {
      kind: "entitlement",
      entitlementId: Number(e3),
    });
    expect(
      await decide(admin, await itemIdOf(second.id, grantCoOwner), { action: "revoke" }),
    ).toMatchObject({ status: "revoked" });
    expect(await grantRow(grantCoOwner)).toEqual({ status: "revoking", revoke_reason: "manual" });
  });

  it("closes the campaign when its last task is decided", async () => {
    const systemTask = await createSystemOwnerTask();
    const campaign = await createCampaign("Finish", { kind: "all" });
    expect((await campaignRow(campaign.id))?.status).toBe("open");
    const decideIn = async (
      actor: UserActor,
      grantId: string,
      body: DecideRecertificationItemBody,
    ) => decide(actor, await itemIdOf(campaign.id, grantId), body);

    await decideIn(itemOwner, grantA, { action: "confirm" });
    expect(
      (await listRecertificationCampaigns(tdb.appDb, admin, {})).items.find(
        (entry) => entry.id === campaign.id,
      ),
    ).toMatchObject({
      status: "open",
      counts: { total: 3, confirmed: 1, revoked: 0, pending: 2, skipped: 0 },
    });
    // Nobody decides their own access: an administrator's task goes to the system owner.
    await decideIn(sysOwner, grantAdmin, { action: "confirm" });
    expect((await campaignRow(campaign.id))?.status).toBe("open");
    const last = await decideIn(sysOwner, systemTask, { action: "revoke" });
    expect(last.status).toBe("revoked");

    expect(
      (await listRecertificationCampaigns(tdb.appDb, admin, {})).items.find(
        (entry) => entry.id === campaign.id,
      ),
    ).toEqual({
      id: campaign.id,
      title: "Finish",
      scope: { kind: "all" },
      status: "completed",
      dueAt: "2026-12-22T10:00:00.000Z",
      createdBy: { id: Number(adminId), login: "recert.admin", fullName: "Recert Admin" },
      createdAt: NOW,
      completedAt: NOW,
      counts: { total: 3, confirmed: 2, revoked: 1, pending: 0, skipped: 0 },
    });
  });

  it("cancels an open campaign and skips its pending tasks", async () => {
    const kept = await createSystemOwnerTask();
    const dropped = await createSystemOwnerTask();
    const campaign = await createCampaign("Cancel", { kind: "all" });
    const keptItem = await itemIdOf(campaign.id, kept);
    await decide(sysOwner, keptItem, { action: "confirm" });
    clock.set("2026-12-10T08:00:00.000Z");

    const cancelled = await cancelRecertificationCampaign(tdb.appDb, admin, campaign.id, { clock });
    expect(cancelled).toEqual({
      id: campaign.id,
      title: "Cancel",
      scope: { kind: "all" },
      status: "cancelled",
      dueAt: "2026-12-22T10:00:00.000Z",
      createdBy: { id: Number(adminId), login: "recert.admin", fullName: "Recert Admin" },
      createdAt: NOW,
      cancelledAt: "2026-12-10T08:00:00.000Z",
      counts: { total: 4, confirmed: 1, revoked: 0, pending: 0, skipped: 3 },
    });
    const remaining = (await tasks(admin, campaign.id)).items;
    expect(remaining.find((task) => task.id === keptItem)).toMatchObject({ status: "confirmed" });
    expect(remaining.find((task) => task.grant.id === Number(dropped))).toMatchObject({
      status: "skipped",
      decidedAt: "2026-12-10T08:00:00.000Z",
    });
    expect(remaining.find((task) => task.grant.id === Number(dropped))?.decidedBy).toBeUndefined();
    expect(await grantRow(dropped)).toEqual({ status: "active", revoke_reason: null });

    await expect(
      cancelRecertificationCampaign(tdb.appDb, admin, campaign.id, { clock }),
    ).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "recertification_campaign_not_open" },
    });
    await expect(
      cancelRecertificationCampaign(tdb.appDb, outsider, campaign.id, { clock }),
    ).rejects.toMatchObject({ code: "forbidden", details: { reason: "admin_required" } });
    await expect(
      cancelRecertificationCampaign(tdb.appDb, admin, 999_999, { clock }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(
      decide(sysOwner, await itemIdOf(campaign.id, dropped), { action: "confirm" }),
    ).rejects.toMatchObject({ code: "conflict", details: { reason: "item_not_pending" } });
    clock.set(NOW);
  });

  it("refuses a caller without the right before looking at the state of the task", async () => {
    const decided = await createCampaign("Hidden decided", { kind: "all" });
    const skipped = await createCampaign("Hidden cancelled", { kind: "all" });
    await decide(itemOwner, await itemIdOf(decided.id, grantA), { action: "confirm" });
    await decide(sysOwner, await itemIdOf(decided.id, grantAdmin), { action: "confirm" });
    await cancelRecertificationCampaign(tdb.appDb, admin, skipped.id, { clock });

    const ownerRequired = { code: "forbidden", details: { reason: "owner_required" } };
    const ownAccess = { code: "forbidden", details: { reason: "recertification_own_access" } };
    for (const campaignId of [decided.id, skipped.id]) {
      const itemA = await itemIdOf(campaignId, grantA);
      await expect(decide(outsider, itemA, { action: "confirm" })).rejects.toMatchObject(
        ownerRequired,
      );
      // Excluded by Option B2: the item has other item owners.
      await expect(decide(sysOwner, itemA, { action: "revoke" })).rejects.toMatchObject(
        ownerRequired,
      );
      await expect(decide(holderA, itemA, { action: "confirm" })).rejects.toMatchObject(ownAccess);
      await expect(
        decide(admin, await itemIdOf(campaignId, grantAdmin), { action: "revoke" }),
      ).rejects.toMatchObject(ownAccess);
      // Only the caller with the right learns that the task is closed.
      await expect(decide(itemOwner, itemA, { action: "confirm" })).rejects.toMatchObject({
        code: "conflict",
        details: { reason: "item_not_pending" },
      });
    }

    // A direct caller does not get past the service with an unknown action or scope.
    const pending = await createCampaign("Unknown inputs", { kind: "all" });
    const item = await itemIdOf(pending.id, grantA);
    const rawDecide = (actor: UserActor, body: unknown) =>
      decide(actor, item, body as DecideRecertificationItemBody);
    await expect(rawDecide(itemOwner, { action: "approve" })).rejects.toMatchObject({
      code: "validation",
      details: { issues: [{ path: "action" }] },
    });
    expect(
      (await tasks(itemOwner, pending.id)).items.find((task) => task.id === item),
    ).toMatchObject({ status: "pending" });
    expect(await grantRow(grantA)).toEqual({ status: "active", revoke_reason: null });

    const campaigns = (await listRecertificationCampaigns(tdb.appDb, admin, {})).items.length;
    const rawCreate = (body: unknown) =>
      createRecertificationCampaign(tdb.appDb, admin, body as CreateRecertificationCampaignBody, {
        clock,
      });
    await expect(rawCreate({ title: "Wide", scope: { kind: "everything" } })).rejects.toMatchObject(
      { code: "validation", details: { issues: [{ path: "scope.kind" }] } },
    );
    await expect(rawCreate({ title: "Wide" })).rejects.toMatchObject({ code: "validation" });
    expect((await listRecertificationCampaigns(tdb.appDb, admin, {})).items.length).toBe(campaigns);
  });

  it("lists campaigns for administrators", async () => {
    await expect(listRecertificationCampaigns(tdb.appDb, itemOwner, {})).rejects.toMatchObject({
      code: "forbidden",
      details: { reason: "admin_required" },
    });

    const all = await listRecertificationCampaigns(tdb.appDb, admin, {});
    expect(all.nextCursor).toBeNull();
    expect(all.items.map((entry) => entry.id)).toEqual(
      all.items.map((entry) => entry.id).sort((left, right) => right - left),
    );
    expect(all.items.find((entry) => entry.title === "System review")).toMatchObject({
      scope: { kind: "system", systemId: Number(sysId) },
      counts: { total: 4, confirmed: 0, revoked: 0, pending: 4, skipped: 0 },
    });

    const first = await listRecertificationCampaigns(tdb.appDb, admin, { limit: 3 });
    const second = await listRecertificationCampaigns(tdb.appDb, admin, {
      limit: 3,
      cursor: first.nextCursor ?? "",
    });
    expect(first.items).toHaveLength(3);
    expect([...first.items, ...second.items]).toEqual(all.items.slice(0, 6));

    expect(
      (await listRecertificationCampaigns(tdb.appDb, admin, { status: "cancelled" })).items.map(
        (entry) => entry.title,
      ),
    ).toEqual(expect.arrayContaining(["Cancel"]));
    expect(
      await listRecertificationCampaigns(tdb.appDb, admin, {
        scopeKind: "entitlement",
        entitlementId: Number(e3),
      }),
    ).toMatchObject({
      items: [
        { title: "Peer admin", status: "completed" },
        { title: "Peer", status: "open" },
      ],
      nextCursor: null,
    });
    expect(
      (await listRecertificationCampaigns(tdb.appDb, admin, { systemId: Number(otherSysId) }))
        .items,
    ).toEqual([]);
    await expect(
      listRecertificationCampaigns(tdb.appDb, admin, { cursor: "%%%" }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      listRecertificationCampaigns(tdb.appDb, admin, { cursor: cursorOf("9223372036854775808") }),
    ).rejects.toMatchObject({ code: "validation", details: { issues: [{ path: "cursor" }] } });
    expect(
      (
        await listRecertificationCampaigns(tdb.appDb, admin, {
          cursor: cursorOf("9223372036854775807"),
        })
      ).items.length,
    ).toBe(all.items.length);
  });

  it("records campaign events with the actor who caused them", async () => {
    const entitlementId = (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: sysId,
          code: "recert-events",
          name: "Events access",
          external_ref: JSON.stringify({ object: "group:recert-events" }),
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const holder = await createPerson("recert.events.holder", "Events Holder");
    const grant = await createGrant(holder.id, entitlementId);
    const scope = { kind: "entitlement", entitlementId: Number(entitlementId) } as const;
    const dueAt = "2026-12-22T10:00:00.000Z";

    const first = await createCampaign("Events", scope);
    const firstItem = await itemIdOf(first.id, grant);
    expect(await objectEvents("recertification_campaign", first.id)).toEqual([
      expect.objectContaining({
        action: "recertification.campaign_created",
        actor_id: String(admin.personId),
        actor_kind: "user",
        details: {
          title: "Events",
          scopeKind: "entitlement",
          entitlementId: Number(entitlementId),
          dueAt,
          itemCount: 1,
          source: "manual",
        },
      }),
    ]);

    // The last decision closes the campaign: the decider is the actor of the completion.
    await decide(sysOwner, firstItem, { action: "confirm" });
    expect(
      (await objectEvents("recertification_campaign", first.id)).map((event) => [
        event.action,
        event.actor_id,
        event.details,
      ]),
    ).toEqual([
      ["recertification.campaign_created", String(admin.personId), expect.any(Object)],
      [
        "recertification.campaign_completed",
        String(sysOwner.personId),
        { title: "Events", total: 1, confirmed: 1, revoked: 0, skipped: 0 },
      ],
    ]);

    const second = await createCampaign("Events cancelled", scope);
    await cancelRecertificationCampaign(tdb.appDb, admin, second.id, { clock });
    expect(
      (await objectEvents("recertification_campaign", second.id)).map((event) => [
        event.action,
        event.actor_id,
        event.details,
      ]),
    ).toEqual([
      ["recertification.campaign_created", String(admin.personId), expect.any(Object)],
      [
        "recertification.campaign_cancelled",
        String(admin.personId),
        { title: "Events cancelled", skippedItems: 1 },
      ],
    ]);

    // A campaign without access to review is closed at once and says so.
    const empty = await createCampaign("Nothing to review", {
      kind: "entitlement",
      entitlementId: Number(emptyEntitlementId),
    });
    expect(
      (await objectEvents("recertification_campaign", empty.id)).map((event) => [
        event.action,
        event.details.itemCount ?? event.details.total,
      ]),
    ).toEqual([
      ["recertification.campaign_created", 0],
      ["recertification.campaign_completed", 0],
    ]);
  });

  it("counts the access of a service identity as its owner's own access", async () => {
    await setSettings({ enabled: true, periodDays: 90, dueDays: 14 });
    const owner = await createPerson("recert.service-owner", "Service Owner");
    const secondAdmin = await createPerson("recert.second-admin", "Second Admin", "admin");
    const entitlementId = (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: sysId,
          code: "recert-service",
          name: "Service access",
          external_ref: JSON.stringify({ object: "group:recert-service" }),
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    // The only item owner also owns one of the service identities that hold the item.
    await tdb.ownerDb
      .insertInto("entitlement_owner")
      .values({ entitlement_id: entitlementId, person_id: owner.id })
      .execute();
    const serviceGrant = async (login: string, ownerId: string) => {
      const identity = await tdb.ownerDb
        .insertInto("person")
        .values({ login, full_name: login, kind: "service", owner_id: ownerId })
        .returning("id")
        .executeTakeFirstOrThrow();
      return createGrant(identity.id, entitlementId);
    };
    const ownedByOwner = await serviceGrant("recert.svc.item-owner", owner.id);
    const ownedByAdmin = await serviceGrant("recert.svc.admin", adminId);
    const campaign = await createCampaign("Service identities", {
      kind: "entitlement",
      entitlementId: Number(entitlementId),
    });

    expect(await grantIds(admin, campaign.id)).toEqual([ownedByOwner]);
    expect(await grantIds(owner.actor, campaign.id)).toEqual([ownedByAdmin]);
    expect(await grantIds(sysOwner, campaign.id)).toEqual([ownedByOwner]);
    expect((await grantIds(secondAdmin.actor, campaign.id)).sort()).toEqual(
      [ownedByOwner, ownedByAdmin].sort(),
    );

    const ownerItem = await itemIdOf(campaign.id, ownedByOwner);
    const adminItem = await itemIdOf(campaign.id, ownedByAdmin);
    const ownAccess = { code: "forbidden", details: { reason: "recertification_own_access" } };
    await expect(decide(admin, adminItem, { action: "confirm" })).rejects.toMatchObject(ownAccess);
    await expect(decide(owner.actor, ownerItem, { action: "confirm" })).rejects.toMatchObject(
      ownAccess,
    );
    expect((await decide(sysOwner, ownerItem, { action: "confirm" })).status).toBe("confirmed");
    expect((await decide(secondAdmin.actor, adminItem, { action: "confirm" })).status).toBe(
      "confirmed",
    );
  });

  it("refuses a decider who became the service identity owner before the holder lock", async () => {
    await setSettings({ enabled: true, periodDays: 90, dueDays: 14 });
    const decider = await createPerson("recert.race-admin", "Race Admin", "admin");
    const identity = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "recert.svc.race",
        full_name: "Race Service",
        kind: "service",
        owner_id: adminId,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const grantId = await createGrant(identity.id, e2);
    const campaign = await createCampaign("Ownership race", {
      kind: "entitlement",
      entitlementId: Number(e2),
    });
    const itemId = await itemIdOf(campaign.id, grantId);

    const outcome = await confirmDuring(decider.actor, itemId, async (trx) => {
      await trx
        .updateTable("person")
        .set({ owner_id: decider.id })
        .where("id", "=", identity.id)
        .execute();
    });

    expect(outcome).toMatchObject({
      status: "rejected",
      reason: { code: "forbidden", details: { reason: "recertification_own_access" } },
    });
    expect(
      await tdb.appDb
        .selectFrom("recertification_item")
        .select("status")
        .where("id", "=", String(itemId))
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: "pending" });
  }, 30_000);

  it("decides for the new holder when a merge moves the grant before the holder lock", async () => {
    await setSettings({ enabled: true, periodDays: 90, dueDays: 14 });
    const merged = await createPerson("recert.merged-from", "Merged From");
    const kept = await createPerson("recert.merged-into", "Merged Into");
    const grantId = await createGrant(merged.id, e2);
    const campaign = await createCampaign("Merge race", {
      kind: "entitlement",
      entitlementId: Number(e2),
    });
    const itemId = await itemIdOf(campaign.id, grantId);

    const outcome = await confirmDuring(sysOwner, itemId, async (trx) => {
      await trx.selectFrom("person").select("id").where("id", "=", merged.id).forUpdate().execute();
      await trx
        .updateTable("access_grant")
        .set({ person_id: kept.id })
        .where("id", "=", grantId)
        .execute();
    });

    expect(outcome).toMatchObject({
      status: "fulfilled",
      value: { status: "confirmed", person: { id: Number(kept.id) } },
    });
  }, 30_000);

  it("refuses a decider who receives the identity in a transfer that commits first", async () => {
    await setSettings({ enabled: true, periodDays: 90, dueDays: 14 });
    // Created before the identity, so the transfer locks the decider's row first.
    const decider = await createPerson("recert.transfer-admin", "Transfer Admin", "admin");
    const identity = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "recert.svc.transfer",
        full_name: "Transfer Service",
        kind: "service",
        owner_id: adminId,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const grantId = await createGrant(identity.id, e2);
    const campaign = await createCampaign("Transfer race", {
      kind: "entitlement",
      entitlementId: Number(e2),
    });
    const itemId = await itemIdOf(campaign.id, grantId);

    const blockerDb = openNamedDb(tdb.appUrl, "recert-transfer-blocker");
    const transferDb = openNamedDb(tdb.appUrl, "recert-transfer", { lockTimeoutMs: 5_000 });
    const deciderDb = openNamedDb(tdb.appUrl, "recert-late-decider", { lockTimeoutMs: 5_000 });
    // Stops the transfer at the identity, after it has locked the new owner.
    const blocker = holdTransaction(blockerDb, async (trx) => {
      await trx
        .selectFrom("person")
        .select("id")
        .where("id", "=", identity.id)
        .forKeyShare()
        .execute();
    });
    blocker.done.catch(() => {});
    let transferSettled = false;
    let decisionSettled = false;
    let transfer: ReturnType<typeof setServiceIdentityOwner> | undefined;
    let decision: ReturnType<typeof decideRecertificationItem> | undefined;
    try {
      await blocker.held;
      transfer = setServiceIdentityOwner(
        transferDb,
        admin,
        Number(identity.id),
        { ownerId: Number(decider.id) },
        { clock },
      ).finally(() => {
        transferSettled = true;
      });
      transfer.catch(() => {});
      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "recert-transfer",
          blocker: "recert-transfer-blocker",
          settled: () => transferSettled,
        }),
      ).toBe("waited");
      decision = decideRecertificationItem(
        deciderDb,
        decider.actor,
        itemId,
        { action: "confirm" },
        { clock, outbox },
      ).finally(() => {
        decisionSettled = true;
      });
      decision.catch(() => {});
      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "recert-late-decider",
          blocker: "recert-transfer",
          settled: () => decisionSettled,
        }),
      ).toBe("waited");
      blocker.release();
      await blocker.done;
      expect(await Promise.allSettled([transfer, decision])).toMatchObject([
        { status: "fulfilled", value: { owner: { id: Number(decider.id) } } },
        {
          status: "rejected",
          reason: { code: "forbidden", details: { reason: "recertification_own_access" } },
        },
      ]);
    } finally {
      blocker.release();
      await Promise.allSettled([blocker.done, transfer, decision]);
      await Promise.all([blockerDb.destroy(), transferDb.destroy(), deciderDb.destroy()]);
    }
  }, 30_000);

  it("locks a moved identity after the grants of a merge and before its campaigns", async () => {
    await setSettings({ enabled: true, periodDays: 90, dueDays: 14 });
    const decider = await createPerson("recert.merge-decider", "Merge Decider", "admin");
    const source = await createPerson("recert.merge-source", "Merge Source", "admin");
    const target = await createPerson("recert.merge-target", "Merge Target");
    const identity = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "recert.svc.merge",
        full_name: "Merge Service",
        kind: "service",
        owner_id: source.id,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const grantId = await createGrant(identity.id, e2);
    const campaign = await createRecertificationCampaign(
      tdb.appDb,
      source.actor,
      { title: "Merge order", scope: { kind: "entitlement", entitlementId: Number(e2) } },
      { clock },
    );
    const itemId = await itemIdOf(campaign.id, grantId);

    const blockerDb = openNamedDb(tdb.appUrl, "recert-merge-blocker");
    const deciderDb = openNamedDb(tdb.appUrl, "recert-merge-decider", { lockTimeoutMs: 5_000 });
    const mergeDb = openNamedDb(tdb.appUrl, "recert-merge", { lockTimeoutMs: 5_000 });
    // Stops the merge at the identity it moves. The decision may still share that row.
    const blocker = holdTransaction(blockerDb, async (trx) => {
      await trx
        .selectFrom("person")
        .select("id")
        .where("id", "=", identity.id)
        .forKeyShare()
        .execute();
    });
    blocker.done.catch(() => {});
    let decisionSettled = false;
    let mergeSettled = false;
    let decision: ReturnType<typeof decideRecertificationItem> | undefined;
    let merge: ReturnType<typeof mergePersons> | undefined;
    try {
      await blocker.held;
      merge = mergePersons(mergeDb, admin, Number(target.id), Number(source.id), {
        connectorSchemas: {},
        signInSystems: ["keycloak"],
        clock,
      }).finally(() => {
        mergeSettled = true;
      });
      merge.catch(() => {});
      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "recert-merge",
          blocker: "recert-merge-blocker",
          settled: () => mergeSettled,
        }),
      ).toBe("waited");
      // The grants have moved, and no campaign has been written yet.
      expect(await grantLocksHeldBy(tdb.ownerDb, "recert-merge")).toContain("RowExclusiveLock");
      const campaignWrites = await sql<{ mode: string }>`
        SELECT l.mode
        FROM pg_locks l
        JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE a.application_name = 'recert-merge'
          AND l.relation = 'recertification_campaign'::regclass
          AND l.mode = 'RowExclusiveLock'
      `.execute(tdb.ownerDb);
      expect(campaignWrites.rows).toEqual([]);
      decision = decideRecertificationItem(
        deciderDb,
        decider.actor,
        itemId,
        { action: "confirm" },
        { clock, outbox },
      ).finally(() => {
        decisionSettled = true;
      });
      decision.catch(() => {});
      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "recert-merge-decider",
          blocker: "recert-merge",
          settled: () => decisionSettled,
        }),
      ).toBe("waited");
      blocker.release();
      await blocker.done;
      expect(await Promise.allSettled([decision, merge])).toMatchObject([
        { status: "fulfilled", value: { status: "confirmed" } },
        { status: "fulfilled", value: { canMerge: true } },
      ]);
    } finally {
      blocker.release();
      await Promise.allSettled([blocker.done, decision, merge]);
      await Promise.all([blockerDb.destroy(), deciderDb.destroy(), mergeDb.destroy()]);
    }
  }, 30_000);

  it("revokes an identity grant while a merge of its owner is refused", async () => {
    await setSettings({ enabled: true, periodDays: 90, dueDays: 14 });
    const decider = await createPerson("recert.revoke-admin", "Revoke Admin", "admin");
    // Created before its owner, so the revocation holds the identity when it waits for the owner.
    const identity = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "recert.svc.revoke",
        full_name: "Revoke Service",
        kind: "service",
        owner_id: adminId,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const owner = await createPerson("recert.revoke-owner", "Revoke Owner", "admin");
    await tdb.ownerDb
      .updateTable("person")
      .set({ owner_id: owner.id })
      .where("id", "=", identity.id)
      .execute();
    // A kept person without an address takes the owner's, which the merge locks before its checks.
    const kept = await tdb.ownerDb
      .insertInto("person")
      .values({ login: "recert.revoke-kept", full_name: "Revoke Kept" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const grantId = await createGrant(identity.id, e2);
    const change = await tdb.ownerDb
      .insertInto("request")
      .values({ author_id: owner.id, beneficiary_id: identity.id, justification: "Needs more" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const item = await tdb.ownerDb
      .insertInto("request_item")
      .values({
        request_id: change.id,
        entitlement_id: e2,
        kind: "level",
        grant_id: grantId,
        level: "maintainer",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const campaign = await createCampaign("Revocation race", {
      kind: "entitlement",
      entitlementId: Number(e2),
    });
    const itemId = await itemIdOf(campaign.id, grantId);
    // The row names the author of the cancelled change, as a channel notification does.
    const notify: ExtensionNotifier = async (trx, event) => {
      if (!("recipientId" in event)) return;
      await trx
        .insertInto("notification")
        .values({
          event: event.event,
          recipient_id: String(event.recipientId),
          channel: "email",
          dedupe_key: event.dedupeKey,
          payload: JSON.stringify(event.payload),
        })
        .execute();
    };

    const blockerDb = openNamedDb(tdb.appUrl, "recert-revoke-blocker");
    const mergeDb = openNamedDb(tdb.appUrl, "recert-revoke-merge", { lockTimeoutMs: 5_000 });
    const deciderDb = openNamedDb(tdb.appUrl, "recert-revoke-decider", { lockTimeoutMs: 5_000 });
    // Stops the merge after it has locked both people and before it checks any rule.
    const blocker = holdTransaction(blockerDb, async (trx) => {
      const addressLock = "person.email:recert.revoke-owner@example.com";
      await sql`
        SELECT pg_advisory_xact_lock(hashtextextended(${addressLock}::text, 0))
      `.execute(trx);
    });
    blocker.done.catch(() => {});
    let mergeSettled = false;
    let decisionSettled = false;
    let merge: ReturnType<typeof mergePersons> | undefined;
    let decision: ReturnType<typeof decideRecertificationItem> | undefined;
    try {
      await blocker.held;
      merge = mergePersons(mergeDb, admin, Number(kept.id), Number(owner.id), {
        connectorSchemas: {},
        signInSystems: ["keycloak"],
        clock,
      }).finally(() => {
        mergeSettled = true;
      });
      merge.catch(() => {});
      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "recert-revoke-merge",
          blocker: "recert-revoke-blocker",
          settled: () => mergeSettled,
        }),
      ).toBe("waited");
      // The merge holds both people and has not locked the identity.
      await expect(
        tdb.ownerDb
          .selectFrom("person")
          .select("id")
          .where("id", "=", identity.id)
          .forUpdate()
          .noWait()
          .execute(),
      ).resolves.toEqual([{ id: identity.id }]);
      decision = decideRecertificationItem(
        deciderDb,
        decider.actor,
        itemId,
        { action: "revoke" },
        { clock, outbox, notify },
      ).finally(() => {
        decisionSettled = true;
      });
      decision.catch(() => {});
      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "recert-revoke-decider",
          blocker: "recert-revoke-merge",
          settled: () => decisionSettled,
        }),
      ).toBe("waited");
      // The revocation waits for the owner before it takes the campaign and the grant.
      await expect(
        tdb.ownerDb
          .selectFrom("recertification_campaign")
          .select("id")
          .where("id", "=", String(campaign.id))
          .forUpdate()
          .noWait()
          .execute(),
      ).resolves.toEqual([{ id: String(campaign.id) }]);
      blocker.release();
      await blocker.done;
      expect(await Promise.allSettled([merge, decision])).toMatchObject([
        {
          status: "rejected",
          reason: {
            details: {
              reason: "merge_blocked",
              blockers: [{ reason: "merge_open_request", requestId: Number(change.id) }],
            },
          },
        },
        { status: "fulfilled", value: { status: "revoked" } },
      ]);
      expect(
        await tdb.appDb
          .selectFrom("request_item")
          .select(["status", "cancel_reason"])
          .where("id", "=", item.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ status: "cancelled", cancel_reason: "grant_revoked" });
      expect(
        await tdb.appDb
          .selectFrom("notification")
          .select(["event", "recipient_id"])
          .where("dedupe_key", "=", `item.cancelled_grant_revoked:${item.id}`)
          .execute(),
      ).toEqual([{ event: "item.cancelled_grant_revoked", recipient_id: owner.id }]);
    } finally {
      blocker.release();
      await Promise.allSettled([blocker.done, merge, decision]);
      await Promise.all([blockerDb.destroy(), mergeDb.destroy(), deciderDb.destroy()]);
    }
  }, 30_000);

  it("revokes an identity grant when a transfer changes its owner before the lock", async () => {
    await setSettings({ enabled: true, periodDays: 90, dueDays: 14 });
    const decider = await createPerson("recert.change-admin", "Change Admin", "admin");
    // Created before the identity, so the decision locks the previous owner first.
    const previous = await createPerson("recert.change-previous", "Change Previous");
    const identity = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "recert.svc.change",
        full_name: "Change Service",
        kind: "service",
        owner_id: previous.id,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const next = await createPerson("recert.change-next", "Change Next");
    const grantId = await createGrant(identity.id, e2);
    const change = await tdb.ownerDb
      .insertInto("request")
      .values({ author_id: previous.id, beneficiary_id: identity.id, justification: "Needs more" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const item = await tdb.ownerDb
      .insertInto("request_item")
      .values({
        request_id: change.id,
        entitlement_id: e2,
        kind: "level",
        grant_id: grantId,
        level: "maintainer",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const campaign = await createCampaign("Revocation after a transfer", {
      kind: "entitlement",
      entitlementId: Number(e2),
    });
    const itemId = await itemIdOf(campaign.id, grantId);
    // Writes one email row per mailbox, resolved as the notifier resolves it.
    const notify: ExtensionNotifier = async (trx, event) => {
      if (!("recipientId" in event)) return;
      const mailboxes = await resolveNotificationMailboxes(trx, event.recipients.map(String));
      await trx
        .insertInto("notification")
        .values(
          [...mailboxes].map(([address, sharing]) => ({
            event: event.event,
            recipient_id: sharing[0],
            channel: "email",
            dedupe_key: `${event.dedupeKey}:email:${address}`,
            payload: JSON.stringify(event.payload),
          })),
        )
        .execute();
    };

    const previousDb = openNamedDb(tdb.appUrl, "recert-change-previous");
    const nextDb = openNamedDb(tdb.appUrl, "recert-change-next");
    const deciderDb = openNamedDb(tdb.appUrl, "recert-change-decider", { lockTimeoutMs: 5_000 });
    const lockPerson = (db: DopuskDatabase, id: string) =>
      holdTransaction(db, async (trx) => {
        await trx.selectFrom("person").select("id").where("id", "=", id).forUpdate().execute();
      });
    // Stops the decision after it has read the owner and before it locks the identity.
    const previousLock = lockPerson(previousDb, previous.id);
    previousLock.done.catch(() => {});
    let nextLock: HeldTransaction | undefined;
    let decisionSettled = false;
    let decision: ReturnType<typeof decideRecertificationItem> | undefined;
    try {
      await previousLock.held;
      decision = decideRecertificationItem(
        deciderDb,
        decider.actor,
        itemId,
        { action: "revoke" },
        { clock, outbox, notify },
      ).finally(() => {
        decisionSettled = true;
      });
      decision.catch(() => {});
      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "recert-change-decider",
          blocker: "recert-change-previous",
          settled: () => decisionSettled,
        }),
      ).toBe("waited");
      await setServiceIdentityOwner(
        tdb.appDb,
        admin,
        Number(identity.id),
        { ownerId: Number(next.id) },
        { clock },
      );
      // Locked after the transfer, whose foreign key check shares the new owner's row.
      nextLock = lockPerson(nextDb, next.id);
      nextLock.done.catch(() => {});
      await nextLock.held;
      previousLock.release();
      await previousLock.done;
      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "recert-change-decider",
          blocker: "recert-change-next",
          settled: () => decisionSettled,
        }),
      ).toBe("waited");
      // The revocation waits for the new owner before it takes the campaign and the grant.
      await expect(
        tdb.ownerDb
          .selectFrom("recertification_campaign")
          .select("id")
          .where("id", "=", String(campaign.id))
          .forUpdate()
          .noWait()
          .execute(),
      ).resolves.toEqual([{ id: String(campaign.id) }]);
      nextLock.release();
      await nextLock.done;
      await expect(decision).resolves.toMatchObject({ status: "revoked" });
      expect(
        await tdb.appDb
          .selectFrom("request_item")
          .select(["status", "cancel_reason"])
          .where("id", "=", item.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ status: "cancelled", cancel_reason: "grant_revoked" });
      // The identity's mail goes to its new owner, and the previous one hears as the author.
      const mail = `item.cancelled_grant_revoked:${item.id}:email`;
      expect(
        await tdb.appDb
          .selectFrom("notification")
          .select(["dedupe_key", "recipient_id"])
          .where("dedupe_key", "like", `${mail}:%`)
          .orderBy("dedupe_key")
          .execute(),
      ).toEqual([
        { dedupe_key: `${mail}:recert.change-next@example.com`, recipient_id: next.id },
        { dedupe_key: `${mail}:recert.change-previous@example.com`, recipient_id: previous.id },
      ]);
    } finally {
      previousLock.release();
      nextLock?.release();
      await Promise.allSettled([previousLock.done, nextLock?.done, decision]);
      await Promise.all([previousDb.destroy(), nextDb.destroy(), deciderDb.destroy()]);
    }
  }, 30_000);
});
