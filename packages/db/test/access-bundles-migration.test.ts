import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { fileURLToPath } from "node:url";
import { createTestDatabase, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import { Migrator } from "kysely/migration";
import { TSFileMigrationProvider } from "kysely-ctl";
import { migrateToLatest } from "../src/index";

const BEFORE = "038_panel_system_revision";
const VALID_FROM = new Date("2026-11-01T09:00:00Z");
const EXPIRES_AT = new Date("2026-12-31T09:00:00Z");

describe("040_access_bundles migration", () => {
  let tdb: TestDatabase;
  let migrator: Migrator;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    migrator = new Migrator({
      db: tdb.ownerDb,
      provider: new TSFileMigrationProvider({
        migrationFolder: fileURLToPath(new URL("../src/migrations", import.meta.url)),
      }),
    });
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  async function rollBack() {
    const result = await migrator.migrateTo(BEFORE);
    if (result.error) throw result.error;
  }

  async function tableExists(name: string): Promise<boolean> {
    const row = await sql<{ found: string | null }>`
      SELECT to_regclass(${`public.${name}`})::text AS found
    `.execute(tdb.ownerDb);
    return row.rows[0]?.found != null;
  }

  it("gives every pending, active and failed grant one live direct source", async () => {
    await rollBack();
    const db = tdb.ownerDb;
    const person = await db
      .insertInto("person")
      .values({ login: "sam", full_name: "Sam Example" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const system = await db
      .insertInto("target_system")
      .values({ code: "gitlab", name: "GitLab", connector_type: "gitlab", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    const request = await db
      .insertInto("request")
      .values({ author_id: person.id, beneficiary_id: person.id, justification: "" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const statuses = ["pending", "active", "failed", "revoking", "revoked"] as const;
    const grants: { id: string; status: string; itemId: string | null }[] = [];
    for (const [index, status] of statuses.entries()) {
      const entitlement = await db
        .insertInto("entitlement")
        .values({
          system_id: system.id,
          code: `group-${status}`,
          name: `Group ${status}`,
          external_ref: JSON.stringify({ object: `group:${status}`, level: "developer" }),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const fromRequest = index % 2 === 0;
      const item = fromRequest
        ? await db
            .insertInto("request_item")
            .values({
              request_id: request.id,
              entitlement_id: entitlement.id,
              status: status === "active" || status === "revoked" ? "provisioned" : "approved",
              level: "maintainer",
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        : undefined;
      const grant = await db
        .insertInto("access_grant")
        .values({
          person_id: person.id,
          entitlement_id: entitlement.id,
          request_item_id: item?.id ?? null,
          origin: item ? "request" : "import",
          status,
          valid_from: VALID_FROM,
          expires_at: index === 1 ? null : EXPIRES_AT,
          level: index === 2 ? null : "maintainer",
          ...(status === "revoked"
            ? { revoked_at: VALID_FROM, revoke_reason: "manual" }
            : status === "revoking"
              ? { revoke_reason: "manual" }
              : {}),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      grants.push({ id: grant.id, status, itemId: item?.id ?? null });
    }

    await migrateToLatest(db);

    const sources = await db
      .selectFrom("access_grant_source")
      .innerJoin("access_grant", "access_grant.id", "access_grant_source.grant_id")
      .select([
        "access_grant.status",
        "access_grant_source.grant_id",
        "access_grant_source.bundle_grant_id",
        "access_grant_source.request_item_id",
        "access_grant_source.level",
        "access_grant_source.expires_at",
        "access_grant_source.created_at",
        "access_grant_source.released_at",
      ])
      .orderBy("access_grant_source.grant_id")
      .execute();
    expect(sources).toEqual(
      grants
        .filter((grant) => ["pending", "active", "failed"].includes(grant.status))
        .map((grant, index) => ({
          status: grant.status,
          grant_id: grant.id,
          bundle_grant_id: null,
          request_item_id: grant.itemId,
          level: index === 2 ? null : "maintainer",
          expires_at: index === 1 ? null : EXPIRES_AT,
          created_at: VALID_FROM,
          released_at: null,
        })),
    );
  }, 120_000);

  it("refuses to roll back over a bundle_closed item and rolls back once none is left", async () => {
    const db = tdb.ownerDb;
    const item = await db
      .selectFrom("request_item")
      .select("id")
      .where("status", "=", "approved")
      .executeTakeFirstOrThrow();
    await db
      .updateTable("request_item")
      .set({ status: "cancelled", cancel_reason: "bundle_closed" })
      .where("id", "=", item.id)
      .execute();

    const refused = await migrator.migrateTo(BEFORE);
    expect(String(refused.error)).toContain("bundle_closed");
    expect(await tableExists("access_grant_source")).toBe(true);

    await db
      .updateTable("request_item")
      .set({ cancel_reason: "grant_revoked" })
      .where("id", "=", item.id)
      .execute();
    await rollBack();

    for (const table of ["access_bundle", "access_bundle_item", "bundle_grant"]) {
      expect(await tableExists(table)).toBe(false);
    }
    expect(await tableExists("access_grant_source")).toBe(false);
    const bundleColumn = await sql<{ name: string }>`
      SELECT column_name AS name FROM information_schema.columns
       WHERE table_name = 'request' AND column_name = 'bundle_id'
    `.execute(db);
    expect(bundleColumn.rows).toEqual([]);
    await expect(
      db
        .updateTable("request_item")
        .set({ cancel_reason: "bundle_closed" })
        .where("id", "=", item.id)
        .execute(),
    ).rejects.toThrow("request_item_cancel_reason_check");

    await migrateToLatest(db);
    expect(await tableExists("access_grant_source")).toBe(true);
  }, 120_000);
});
