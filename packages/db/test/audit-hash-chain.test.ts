import { expect, it } from "bun:test";
import { join } from "node:path";
import { startPostgres } from "@dopusk/testing";
import { sql } from "kysely";
import { Migrator } from "kysely/migration";
import { TSFileMigrationProvider } from "kysely-ctl";
import { createKysely, createServicePool, migrateToLatest } from "../src/index";

it("backfills existing audit events in ID order and appends after the migrated head", async () => {
  const postgres = await startPostgres();
  const db = createKysely(createServicePool({ connectionString: postgres.url }));
  try {
    const migrator = new Migrator({
      db,
      provider: new TSFileMigrationProvider({
        migrationFolder: join(import.meta.dir, "../src/migrations"),
      }),
    });
    const baseline = await migrator.migrateTo("005_entitlement_details");
    expect(baseline.error).toBeUndefined();
    await sql`
      INSERT INTO audit_event (id, actor_kind, actor_login, action, object_type, occurred_at, details)
      OVERRIDING SYSTEM VALUE VALUES
        (3, 'system', 'system', 'test.created', 'person', '2026-01-02T00:00:00.123456Z', '{"a": 1.50}'),
        (1, 'system', 'system', 'test.created', 'person', '2026-01-03T00:00:00Z', '{"b": [null, 2]}')
    `.execute(db);
    await sql`SELECT setval(pg_get_serial_sequence('audit_event', 'id'), 3)`.execute(db);

    const migrations = await migrateToLatest(db);
    expect(
      migrations.some(
        (migration) =>
          migration.migrationName === "007_audit_hash_chain" && migration.status === "Success",
      ),
    ).toBe(true);

    await db.transaction().execute(async (trx) => {
      await sql`SET LOCAL TIME ZONE 'America/New_York'`.execute(trx);
      await trx
        .insertInto("audit_event")
        .values({
          actor_kind: "system",
          actor_login: "system",
          action: "test.created",
          object_type: "person",
        })
        .execute();
    });
    const chain = await sql<{
      id: string;
      previous_event_id: string | null;
      previous_hash: string | null;
      event_hash: string;
    }>`
      SELECT id, previous_event_id, encode(previous_hash, 'hex') AS previous_hash,
        encode(event_hash, 'hex') AS event_hash
      FROM audit_event ORDER BY chain_position
    `.execute(db);
    expect(chain.rows.map((row) => [row.id, row.previous_event_id])).toEqual([
      ["1", null],
      ["3", "1"],
      ["4", "3"],
    ]);
    expect(chain.rows.map((row) => row.previous_hash)).toEqual([
      null,
      ...chain.rows.slice(0, -1).map((row) => row.event_hash),
    ]);
    expect((await sql`SELECT dopusk_audit.first_broken_event() AS id`.execute(db)).rows).toEqual([
      { id: null },
    ]);
  } finally {
    await db.destroy();
    await postgres.stop();
  }
}, 60_000);
