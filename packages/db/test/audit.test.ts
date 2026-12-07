import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { DB_APP_ROLE } from "@dopusk/config";
import { createTestDatabase, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";

async function expectPgErrorCode(run: () => Promise<unknown>, expectedCode: string): Promise<void> {
  try {
    await run();
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
    expect(code).toBe(expectedCode);
    return;
  }
  throw new Error(`Expected query to fail with SQLSTATE ${expectedCode}`);
}

describe("audit_event append-only enforcement", () => {
  let db: TestDatabase;
  let eventId: string;

  beforeAll(async () => {
    db = await createTestDatabase();
    const inserted = await db.appDb
      .insertInto("audit_event")
      .values({
        actor_kind: "system",
        actor_login: "system",
        action: "test.created",
        object_type: "person",
        object_id: "1",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    eventId = inserted.id;
  }, 120_000);

  afterAll(async () => {
    await db?.stop();
  }, 60_000);

  it("allows INSERT and SELECT for the application role", async () => {
    const row = await db.appDb
      .selectFrom("audit_event")
      .select(["id", "action", "actor_login"])
      .where("id", "=", eventId)
      .executeTakeFirst();

    expect(row).toEqual({
      id: eventId,
      action: "test.created",
      actor_login: "system",
    });
  });

  it("rejects UPDATE, DELETE, and TRUNCATE for the application role by privileges", async () => {
    const privileges = await sql<{
      can_select: boolean;
      can_insert: boolean;
      can_update: boolean;
      can_delete: boolean;
      can_truncate: boolean;
    }>`
      SELECT
        has_table_privilege(${DB_APP_ROLE}, 'public.audit_event', 'SELECT') AS can_select,
        has_table_privilege(${DB_APP_ROLE}, 'public.audit_event', 'INSERT') AS can_insert,
        has_table_privilege(${DB_APP_ROLE}, 'public.audit_event', 'UPDATE') AS can_update,
        has_table_privilege(${DB_APP_ROLE}, 'public.audit_event', 'DELETE') AS can_delete,
        has_table_privilege(${DB_APP_ROLE}, 'public.audit_event', 'TRUNCATE') AS can_truncate
    `.execute(db.ownerDb);

    expect(privileges.rows[0]).toEqual({
      can_select: true,
      can_insert: true,
      can_update: false,
      can_delete: false,
      can_truncate: false,
    });

    await expectPgErrorCode(
      () =>
        db.appDb
          .updateTable("audit_event")
          .set({ action: "test.tampered" })
          .where("id", "=", eventId)
          .execute(),
      "42501",
    );

    await expectPgErrorCode(
      () => db.appDb.deleteFrom("audit_event").where("id", "=", eventId).execute(),
      "42501",
    );

    await expectPgErrorCode(() => sql`TRUNCATE TABLE audit_event`.execute(db.appDb), "42501");
  });

  it("rejects UPDATE, DELETE, and TRUNCATE for the schema owner via trigger", async () => {
    await expect(
      db.ownerDb
        .updateTable("audit_event")
        .set({ action: "test.tampered" })
        .where("id", "=", eventId)
        .execute(),
    ).rejects.toThrow(/audit_event is append-only/);

    await expect(
      db.ownerDb.deleteFrom("audit_event").where("id", "=", eventId).execute(),
    ).rejects.toThrow(/audit_event is append-only/);

    await expect(sql`TRUNCATE TABLE audit_event`.execute(db.ownerDb)).rejects.toThrow(
      /audit_event is append-only/,
    );
  });

  it("denies the application role direct access to the chain head", async () => {
    await expectPgErrorCode(
      () => sql`SELECT event_id FROM dopusk_audit.chain_head`.execute(db.appDb),
      "42501",
    );
    await expectPgErrorCode(
      () => sql`UPDATE dopusk_audit.chain_head SET event_id = NULL`.execute(db.appDb),
      "42501",
    );
  });

  it("uses a trusted search path for audit functions and keeps definer functions private", async () => {
    const { rows } = await sql<{
      name: string;
      trusted_path: boolean | null;
      private_definer: boolean;
    }>`
      SELECT p.proname AS name,
        'search_path=pg_catalog, pg_temp' = ANY(p.proconfig) AS trusted_path,
        NOT p.prosecdef OR NOT pg_catalog.has_function_privilege(
          ${DB_APP_ROLE}, p.oid, 'EXECUTE'
        ) AS private_definer
      FROM pg_catalog.pg_proc AS p
      JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
      WHERE n.nspname = 'dopusk_audit'
      ORDER BY p.proname
    `.execute(db.ownerDb);

    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((fn) => !fn.trusted_path || !fn.private_definer)).toEqual([]);
  });
});
