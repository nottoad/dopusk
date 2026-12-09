import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createTestDatabase, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import type { DopuskDatabase } from "../src/index";
import { down, up } from "../src/migrations/031_recertification";

type ScopeKind = "all" | "system" | "entitlement";
type ItemStatus = "pending" | "confirmed" | "revoked" | "skipped";

interface IdRow {
  id: string;
}

interface CampaignRow {
  title: string;
  scopeKind: ScopeKind;
  systemId?: string;
  entitlementId?: string;
  createdByPersonId?: string;
}

interface ItemRow {
  campaignId: string;
  grantId: string;
  personId: string;
  entitlementId: string;
  status?: ItemStatus;
  decidedByPersonId?: string;
  decidedAt?: string;
  decisionNote?: string;
}

function insertCampaign(db: DopuskDatabase, row: CampaignRow) {
  return sql<IdRow>`
    INSERT INTO recertification_campaign
      (title, scope_kind, system_id, entitlement_id, due_at, created_by_person_id)
    VALUES (
      ${row.title}, ${row.scopeKind}, ${row.systemId ?? null}, ${row.entitlementId ?? null},
      '2026-12-31T00:00:00.000Z', ${row.createdByPersonId ?? null}
    )
    RETURNING id
  `.execute(db);
}

function insertItem(db: DopuskDatabase, row: ItemRow) {
  return sql<IdRow>`
    INSERT INTO recertification_item
      (campaign_id, grant_id, person_id, entitlement_id, status, decided_by_person_id, decided_at, decision_note)
    VALUES (
      ${row.campaignId}, ${row.grantId}, ${row.personId}, ${row.entitlementId},
      ${row.status ?? "pending"}, ${row.decidedByPersonId ?? null}, ${row.decidedAt ?? null},
      ${row.decisionNote ?? null}
    )
    RETURNING id
  `.execute(db);
}

const DECIDED_AT = "2026-12-10T12:00:00.000Z";

describe("recertification migration 031", () => {
  let tdb: TestDatabase;

  let adminId: string;
  let ownerId: string;
  let systemId: string;
  let entitlementId: string;

  // One open grant per person and item, so every grant needs its own holder.
  async function createGrant(): Promise<{ grantId: string; holderId: string }> {
    const holder = await tdb.ownerDb
      .insertInto("person")
      .values({ login: `recert.holder.${crypto.randomUUID()}`, full_name: "Grant Holder" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const grant = await tdb.ownerDb
      .insertInto("access_grant")
      .values({ person_id: holder.id, entitlement_id: entitlementId, origin: "import" })
      .returning("id")
      .executeTakeFirstOrThrow();
    return { grantId: grant.id, holderId: holder.id };
  }

  async function createCampaign(row: Omit<CampaignRow, "createdByPersonId">): Promise<string> {
    const campaign = await insertCampaign(tdb.appDb, { ...row, createdByPersonId: adminId });
    const id = campaign.rows[0]?.id;
    if (!id) throw new Error("Campaign not created");
    return id;
  }

  beforeAll(async () => {
    tdb = await createTestDatabase();
    const ownerDb = tdb.ownerDb;

    const insertPerson = async (login: string) =>
      (
        await ownerDb
          .insertInto("person")
          .values({ login, full_name: login, email: `${login}@example.com` })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
    const [admin, owner] = await Promise.all(["recert.admin", "recert.owner"].map(insertPerson));
    if (!admin || !owner) throw new Error("Persons not created");
    adminId = admin;
    ownerId = owner;

    systemId = (
      await ownerDb
        .insertInto("target_system")
        .values({
          code: "recert-sys",
          name: "Recertification System",
          connector_type: "keycloak",
          mark: 0,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    entitlementId = (
      await ownerDb
        .insertInto("entitlement")
        .values({
          system_id: systemId,
          code: "recert-ent",
          name: "Recertification Access",
          external_ref: JSON.stringify({ object: "group:recert" }),
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  it("lets dopusk_app create, read and update campaigns of every scope, with or without a creator, and their items", async () => {
    const scopes: Array<Omit<CampaignRow, "createdByPersonId">> = [
      { title: "All access", scopeKind: "all" },
      { title: "System access", scopeKind: "system", systemId },
      { title: "Item access", scopeKind: "entitlement", entitlementId },
    ];
    const ids: string[] = [];
    for (const scope of scopes) {
      ids.push(await createCampaign(scope));
    }
    const scheduled = await insertCampaign(tdb.appDb, { title: "2026-12-08", scopeKind: "all" });
    ids.push(scheduled.rows[0]?.id ?? "");

    const { grantId, holderId } = await createGrant();
    const campaignId = ids[0] ?? "";
    const itemId = (
      await insertItem(tdb.appDb, { campaignId, grantId, personId: holderId, entitlementId })
    ).rows[0]?.id;
    await sql`
      UPDATE recertification_item
      SET status = 'confirmed', decided_by_person_id = ${ownerId}, decided_at = ${DECIDED_AT}
      WHERE id = ${itemId ?? ""}
    `.execute(tdb.appDb);

    expect(
      (
        await sql`
          SELECT scope_kind, system_id, entitlement_id, status, created_by_person_id
          FROM recertification_campaign
          ORDER BY id
        `.execute(tdb.appDb)
      ).rows,
    ).toEqual([
      {
        scope_kind: "all",
        system_id: null,
        entitlement_id: null,
        status: "open",
        created_by_person_id: adminId,
      },
      {
        scope_kind: "system",
        system_id: systemId,
        entitlement_id: null,
        status: "open",
        created_by_person_id: adminId,
      },
      {
        scope_kind: "entitlement",
        system_id: null,
        entitlement_id: entitlementId,
        status: "open",
        created_by_person_id: adminId,
      },
      {
        scope_kind: "all",
        system_id: null,
        entitlement_id: null,
        status: "open",
        created_by_person_id: null,
      },
    ]);
    expect(
      (
        await sql`
          SELECT campaign_id, grant_id, status, decided_by_person_id, decision_note
          FROM recertification_item
          WHERE id = ${itemId ?? ""}
        `.execute(tdb.appDb)
      ).rows,
    ).toEqual([
      {
        campaign_id: campaignId,
        grant_id: grantId,
        status: "confirmed",
        decided_by_person_id: ownerId,
        decision_note: null,
      },
    ]);
  });

  it("rejects a scope without its subject and a closed status without its timestamp", async () => {
    const admin = { createdByPersonId: adminId };
    await expect(
      insertCampaign(tdb.appDb, { ...admin, title: "Mixed", scopeKind: "all", systemId }),
    ).rejects.toMatchObject({ code: "23514", constraint: "recertification_campaign_scope_check" });
    await expect(
      insertCampaign(tdb.appDb, { ...admin, title: "Mixed", scopeKind: "system" }),
    ).rejects.toMatchObject({ code: "23514", constraint: "recertification_campaign_scope_check" });
    await expect(
      insertCampaign(tdb.appDb, {
        ...admin,
        title: "Mixed",
        scopeKind: "entitlement",
        entitlementId,
        systemId,
      }),
    ).rejects.toMatchObject({ code: "23514", constraint: "recertification_campaign_scope_check" });

    const campaignId = await createCampaign({ title: "Quarterly", scopeKind: "system", systemId });
    await expect(
      sql`UPDATE recertification_campaign SET status = 'completed' WHERE id = ${campaignId}`.execute(
        tdb.appDb,
      ),
    ).rejects.toMatchObject({
      code: "23514",
      constraint: "recertification_campaign_closing_check",
    });
    await sql`
      UPDATE recertification_campaign SET status = 'cancelled', cancelled_at = now()
      WHERE id = ${campaignId}
    `.execute(tdb.appDb);
  });

  it("keeps one item per grant in a campaign and ties the decision fields to the status", async () => {
    const campaignId = await createCampaign({
      title: "Decision rules",
      scopeKind: "entitlement",
      entitlementId,
    });
    const first = await createGrant();
    const item = {
      campaignId,
      personId: first.holderId,
      entitlementId,
      grantId: first.grantId,
    };
    await insertItem(tdb.appDb, item);
    await expect(insertItem(tdb.appDb, item)).rejects.toMatchObject({
      code: "23505",
      constraint: "recertification_item_campaign_grant_uq",
    });

    const nextItem = async () => ({ ...item, ...(await createGrant()) });
    await expect(
      insertItem(tdb.appDb, { ...(await nextItem()), status: "confirmed", decidedAt: DECIDED_AT }),
    ).rejects.toMatchObject({ code: "23514", constraint: "recertification_item_decider_check" });
    await expect(
      insertItem(tdb.appDb, { ...(await nextItem()), decidedAt: DECIDED_AT }),
    ).rejects.toMatchObject({ code: "23514", constraint: "recertification_item_decided_at_check" });
    await expect(
      insertItem(tdb.appDb, {
        ...(await nextItem()),
        decisionNote: "Not decided yet",
      }),
    ).rejects.toMatchObject({ code: "23514", constraint: "recertification_item_note_check" });

    const revoked = await insertItem(tdb.appDb, {
      ...(await nextItem()),
      status: "revoked",
      decidedByPersonId: ownerId,
      decidedAt: DECIDED_AT,
      decisionNote: "Project finished",
    });
    const skipped = await insertItem(tdb.appDb, {
      ...(await nextItem()),
      status: "skipped",
      decidedAt: DECIDED_AT,
    });
    expect(revoked.rows).toHaveLength(1);
    expect(skipped.rows).toHaveLength(1);
  });

  it("removes items with their campaign and campaigns with their entitlement", async () => {
    const ownEntitlement = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: systemId,
        code: "recert-own",
        name: "Recertification Own Access",
        external_ref: JSON.stringify({ object: "group:recert-own" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const scope = { scopeKind: "entitlement" as const, entitlementId: ownEntitlement.id };
    const campaignId = await createCampaign({ ...scope, title: "Cascade" });
    const { grantId, holderId } = await createGrant();
    await insertItem(tdb.appDb, { campaignId, grantId, personId: holderId, entitlementId });

    await sql`DELETE FROM recertification_campaign WHERE id = ${campaignId}`.execute(tdb.appDb);
    expect(
      (
        await sql`SELECT id FROM recertification_item WHERE campaign_id = ${campaignId}`.execute(
          tdb.appDb,
        )
      ).rows,
    ).toEqual([]);

    await createCampaign({ ...scope, title: "Cascade" });
    await tdb.ownerDb.deleteFrom("entitlement").where("id", "=", ownEntitlement.id).execute();
    expect(
      (
        await sql`SELECT id FROM recertification_campaign WHERE entitlement_id = ${ownEntitlement.id}`.execute(
          tdb.appDb,
        )
      ).rows,
    ).toEqual([]);
  });

  it("rolls back 031 and applies it again", async () => {
    await tdb.ownerDb.transaction().execute((trx) => down(trx));
    try {
      await expect(
        insertCampaign(tdb.appDb, {
          title: "Gone",
          scopeKind: "all",
          createdByPersonId: adminId,
        }),
      ).rejects.toMatchObject({ code: "42P01" });
    } finally {
      await tdb.ownerDb.transaction().execute((trx) => up(trx));
    }
    expect(
      (
        await insertCampaign(tdb.appDb, {
          title: "Back",
          scopeKind: "all",
          createdByPersonId: adminId,
        })
      ).rows,
    ).toHaveLength(1);
  });
});
