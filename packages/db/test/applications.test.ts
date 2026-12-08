import { afterAll, beforeAll, expect, it } from "bun:test";
import { DB_APP_ROLE } from "@dopusk/config";
import type { DopuskDatabase } from "@dopusk/db";
import { createTestDatabase, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import { grantAppRolePrivileges } from "../src/index";
import { down, up } from "../src/migrations/029_applications";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MISSING_APPLICATION_ID = "0b0e0000-0000-4000-8000-000000000001";
const REJECTED_SLUGS = ["", "Billing", "-billing", "billing-", "billing_platform", "a".repeat(65)];
const REJECTED_MARKS = [
  "",
  "<svg onload=alert(1)>",
  "https://example.com/i.png",
  "Receipt",
  "a".repeat(33),
];

let tdb: TestDatabase;

beforeAll(async () => {
  tdb = await createTestDatabase();
}, 120_000);

afterAll(async () => {
  await tdb?.stop();
}, 60_000);

function insertApplication(
  db: DopuskDatabase,
  values: { slug: string; name?: string | null; mark?: string | null },
) {
  return sql<{ id: string }>`
    INSERT INTO application (slug, name, mark)
    VALUES (${values.slug}, ${values.name === undefined ? "Application" : values.name}, ${values.mark ?? null})
    RETURNING id
  `.execute(db);
}

function assignApplication(db: DopuskDatabase, entitlementId: string, applicationId: string) {
  return sql`
    UPDATE entitlement SET application_id = ${applicationId}::uuid WHERE id = ${entitlementId}::bigint
  `.execute(db);
}

// Resolves to "accepted" or to the PostgreSQL result code of the failure.
async function outcome(statement: Promise<unknown>): Promise<string> {
  return statement.then(
    () => "accepted",
    (error: unknown) =>
      typeof error === "object" && error !== null && "code" in error
        ? String(error.code)
        : "failed",
  );
}

async function applicationOf(db: DopuskDatabase, entitlementId: string): Promise<string | null> {
  const { rows } = await sql<{ application_id: string | null }>`
    SELECT application_id FROM entitlement WHERE id = ${entitlementId}::bigint
  `.execute(db);
  return rows[0]?.application_id ?? null;
}

async function columnExists(db: DopuskDatabase, table: string, column: string): Promise<boolean> {
  const { rows } = await sql<{ present: boolean }>`
    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = ${table} AND column_name = ${column}
    ) AS present
  `.execute(db);
  return rows[0]?.present === true;
}

it("adds the application directory, detaches entitlements on delete and rolls 029 back and forth", async () => {
  const { appDb, ownerDb } = tdb;

  // The fresh database from migrateToLatest carries 029 and the app role grants.
  const journal = await sql<{ name: string }>`
    SELECT name FROM kysely_migration WHERE name = '029_applications'
  `.execute(ownerDb);
  expect(journal.rows).toEqual([{ name: "029_applications" }]);

  const grants = await sql<{ privilege_type: string }>`
    SELECT privilege_type FROM information_schema.table_privileges
    WHERE grantee = ${DB_APP_ROLE} AND table_schema = 'public' AND table_name = 'application'
    ORDER BY privilege_type
  `.execute(ownerDb);
  expect(grants.rows.map((row) => row.privilege_type)).toEqual([
    "DELETE",
    "INSERT",
    "SELECT",
    "UPDATE",
  ]);

  const foreignKey = await sql<{
    referenced_table: string;
    referenced_column: string;
    delete_rule: string;
  }>`
    SELECT p.relname AS referenced_table, pa.attname AS referenced_column, c.confdeltype::text AS delete_rule
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
    JOIN pg_class p ON p.oid = c.confrelid
    JOIN pg_attribute pa ON pa.attrelid = c.confrelid AND pa.attnum = c.confkey[1]
    WHERE c.contype = 'f' AND t.relname = 'entitlement' AND a.attname = 'application_id'
      AND array_length(c.conkey, 1) = 1
  `.execute(ownerDb);
  expect(foreignKey.rows).toEqual([
    { referenced_table: "application", referenced_column: "id", delete_rule: "n" },
  ]);

  const index = await sql<{ indexdef: string }>`
    SELECT indexdef FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'entitlement' AND indexname = 'entitlement_application_id_idx'
  `.execute(ownerDb);
  expect(index.rows).toHaveLength(1);
  expect(index.rows[0]?.indexdef).toContain("(application_id)");
  expect(index.rows[0]?.indexdef).toContain("WHERE (application_id IS NOT NULL)");

  const columns = await sql<{
    column_name: string;
    data_type: string;
    is_nullable: string;
    column_default: string | null;
  }>`
    SELECT column_name, data_type, is_nullable, column_default
    FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'application'
    ORDER BY ordinal_position
  `.execute(ownerDb);
  expect(columns.rows).toEqual([
    {
      column_name: "id",
      data_type: "uuid",
      is_nullable: "NO",
      column_default: "gen_random_uuid()",
    },
    { column_name: "slug", data_type: "text", is_nullable: "NO", column_default: null },
    { column_name: "name", data_type: "text", is_nullable: "NO", column_default: null },
    { column_name: "mark", data_type: "text", is_nullable: "YES", column_default: null },
    { column_name: "description", data_type: "text", is_nullable: "YES", column_default: null },
    {
      column_name: "created_at",
      data_type: "timestamp with time zone",
      is_nullable: "NO",
      column_default: "now()",
    },
    {
      column_name: "updated_at",
      data_type: "timestamp with time zone",
      is_nullable: "NO",
      column_default: "now()",
    },
  ]);

  // The app role reads and writes the directory; the database keeps keys and marks as safe tokens.
  const { rows: inserted } = await insertApplication(appDb, {
    slug: "billing",
    name: "Billing",
    mark: "receipt",
  });
  const applicationId = inserted[0]?.id ?? "";
  expect(applicationId).toMatch(UUID_RE);
  const stored = await sql<{ mark: string | null; created_at: Date; updated_at: Date }>`
    SELECT mark, created_at, updated_at FROM application WHERE id = ${applicationId}::uuid
  `.execute(appDb);
  expect(stored.rows[0]?.mark).toBe("receipt");
  expect(stored.rows[0]?.created_at).toBeInstanceOf(Date);
  expect(stored.rows[0]?.updated_at).toBeInstanceOf(Date);

  await expect(insertApplication(appDb, { slug: "billing" })).rejects.toMatchObject({
    code: "23505",
    constraint: "application_slug_key",
  });
  const slugOutcomes: [string, string][] = [];
  for (const slug of REJECTED_SLUGS) {
    slugOutcomes.push([slug, await outcome(insertApplication(appDb, { slug }))]);
  }
  expect(slugOutcomes).toEqual(REJECTED_SLUGS.map((slug): [string, string] => [slug, "23514"]));
  await expect(
    sql`INSERT INTO application (slug, name) VALUES ('nameless', NULL)`.execute(appDb),
  ).rejects.toMatchObject({ code: "23502" });
  const markOutcomes: [string, string][] = [];
  for (const [position, mark] of REJECTED_MARKS.entries()) {
    markOutcomes.push([
      mark,
      await outcome(insertApplication(appDb, { slug: `mark-${position}`, mark })),
    ]);
  }
  expect(markOutcomes).toEqual(REJECTED_MARKS.map((mark): [string, string] => [mark, "23514"]));
  await insertApplication(appDb, { slug: "no-mark" });

  const system = await appDb
    .insertInto("target_system")
    .values({
      code: "applications-test",
      name: "Applications test",
      connector_type: "keycloak",
      mark: 0,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = (code: string) =>
    appDb
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code,
        name: code,
        external_ref: { object: `/${code}` },
        approval_class: "standard",
        is_requestable: false,
        reconcile_mode: "off",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
  const first = await entitlement("invoices-view");
  const second = await entitlement("invoices-edit");

  await assignApplication(appDb, first.id, applicationId);
  expect(await applicationOf(appDb, first.id)).toBe(applicationId);
  await expect(assignApplication(appDb, second.id, MISSING_APPLICATION_ID)).rejects.toMatchObject({
    code: "23503",
  });

  // Deleting an application detaches its entitlements instead of failing or cascading.
  await sql`DELETE FROM application WHERE id = ${applicationId}::uuid`.execute(appDb);
  expect(await applicationOf(appDb, first.id)).toBeNull();

  const replacement = (await insertApplication(ownerDb, { slug: "billing" })).rows[0]?.id ?? "";
  await assignApplication(appDb, first.id, replacement);

  // 029 runs again explicitly on top of the fresh database, against populated tables.
  await ownerDb.transaction().execute((trx) => down(trx));
  try {
    expect(await columnExists(ownerDb, "entitlement", "application_id")).toBe(false);
    expect(await columnExists(ownerDb, "application", "id")).toBe(false);
    const remaining = await sql<{ count: number }>`
      SELECT count(*)::int AS count FROM entitlement
    `.execute(ownerDb);
    expect(remaining.rows[0]?.count).toBe(2);
  } finally {
    await ownerDb.transaction().execute((trx) => up(trx));
  }
  expect(await columnExists(ownerDb, "entitlement", "application_id")).toBe(true);
  expect(await applicationOf(ownerDb, first.id)).toBeNull();

  // The recreated table starts without app grants; dopusk migrate re-runs the grant step.
  await expect(insertApplication(appDb, { slug: "after-rollback" })).rejects.toMatchObject({
    code: "42501",
  });
  await grantAppRolePrivileges(ownerDb);
  await insertApplication(appDb, { slug: "after-rollback" });
  await expect(insertApplication(appDb, { slug: "after-rollback" })).rejects.toMatchObject({
    code: "23505",
    constraint: "application_slug_key",
  });
}, 60_000);
