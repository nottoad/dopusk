import { expect, it } from "bun:test";
import { fileURLToPath } from "node:url";
import { createTestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import { Migrator } from "kysely/migration";
import { TSFileMigrationProvider } from "kysely-ctl";
import { migrateToLatest } from "../src/index";

it("backfills levels on open grants and waiting request items from the catalog", async () => {
  const { ownerDb: db, stop } = await createTestDatabase();
  try {
    const migrator = new Migrator({
      db,
      provider: new TSFileMigrationProvider({
        migrationFolder: fileURLToPath(new URL("../src/migrations", import.meta.url)),
      }),
    });
    const baseline = await migrator.migrateTo("010_access_level_name");
    if (baseline.error) throw baseline.error;

    const person = await db
      .insertInto("person")
      .values({ login: "sam", full_name: "Sam" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const system = await db
      .insertInto("target_system")
      .values({ code: "gitlab", name: "GitLab", connector_type: "gitlab", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    const entitlement = async (code: string, level?: string) =>
      db
        .insertInto("entitlement")
        .values({
          system_id: system.id,
          code,
          name: code,
          external_ref: { object: `group:${code}`, level },
        })
        .returning("id")
        .executeTakeFirstOrThrow();
    const open = await entitlement("open", "developer");
    const ended = await entitlement("ended", "maintainer");
    const awaiting = await entitlement("awaiting", "reporter");
    const noLevel = await entitlement("no-level");
    const request = await db
      .insertInto("request")
      .values({ author_id: person.id, beneficiary_id: person.id, justification: "" })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("request_item")
      .values([
        { request_id: request.id, entitlement_id: awaiting.id, status: "pending" },
        { request_id: request.id, entitlement_id: open.id, status: "approved" },
        { request_id: request.id, entitlement_id: ended.id, status: "rejected" },
        { request_id: request.id, entitlement_id: noLevel.id, status: "pending" },
      ])
      .execute();
    await db
      .insertInto("access_grant")
      .values([
        { person_id: person.id, entitlement_id: open.id, origin: "import", status: "active" },
        { person_id: person.id, entitlement_id: ended.id, origin: "import", status: "failed" },
        { person_id: person.id, entitlement_id: noLevel.id, origin: "import", status: "pending" },
      ])
      .execute();

    await migrateToLatest(db);

    const grants = await sql<{ status: string; level: string | null }>`
      SELECT status, to_jsonb(g)->>'level' AS level FROM access_grant AS g ORDER BY id
    `.execute(db);
    const items = await sql<{ status: string; level: string | null }>`
      SELECT status, to_jsonb(i)->>'level' AS level FROM request_item AS i ORDER BY id
    `.execute(db);

    expect(grants.rows).toEqual([
      { status: "active", level: "developer" },
      { status: "failed", level: null },
      { status: "pending", level: null },
    ]);
    expect(items.rows).toEqual([
      { status: "pending", level: "reporter" },
      { status: "approved", level: "developer" },
      { status: "rejected", level: null },
      { status: "pending", level: null },
    ]);
  } finally {
    await stop();
  }
}, 60_000);
