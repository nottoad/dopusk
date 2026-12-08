import { normalizeEmail } from "@dopusk/config";
import { type Kysely, sql } from "kysely";

const EMAIL_OWNER_KINDS = new Set(["employee", "guest"]);

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`LOCK TABLE person IN EXCLUSIVE MODE`.execute(db);
  await sql`LOCK TABLE external_account IN EXCLUSIVE MODE`.execute(db);

  const { rows } = await sql<{
    id: string;
    email: string;
    kind: string;
  }>`SELECT id, email, kind FROM person WHERE email IS NOT NULL ORDER BY id`.execute(db);

  const identities = new Map<string, string[]>();
  const updates: Array<{ id: string; email: string | null }> = [];
  for (const row of rows) {
    const email = normalizeEmail(row.email) || null;
    if (email !== null && EMAIL_OWNER_KINDS.has(row.kind)) {
      const ids = identities.get(email) ?? [];
      ids.push(row.id);
      identities.set(email, ids);
    }
    if (email !== row.email) {
      updates.push({ id: row.id, email });
    }
  }

  const duplicates = [...identities.values()].filter((ids) => ids.length > 1);
  if (duplicates.length > 0) {
    const ids = duplicates.flat();
    throw new Error(
      `Duplicate person email identities found (${ids.length} people, IDs: ${JSON.stringify(ids)}); resolve duplicate people before upgrading`,
    );
  }

  const { rows: accountRows } = await sql<{
    id: string;
    synced_email: string;
  }>`SELECT id, synced_email FROM external_account WHERE synced_email IS NOT NULL ORDER BY id`.execute(
    db,
  );
  const accountUpdates: Array<{ id: string; syncedEmail: string | null }> = [];
  for (const row of accountRows) {
    const syncedEmail = normalizeEmail(row.synced_email) || null;
    if (syncedEmail !== row.synced_email) {
      accountUpdates.push({ id: row.id, syncedEmail });
    }
  }

  await sql`DROP INDEX IF EXISTS person_email_uq`.execute(db);
  for (const row of updates) {
    await sql`UPDATE person SET email = ${row.email} WHERE id = ${row.id}`.execute(db);
  }
  await sql`
    CREATE UNIQUE INDEX person_email_uq
      ON person (email)
      WHERE email IS NOT NULL AND kind IN ('employee', 'guest')
  `.execute(db);

  for (const row of accountUpdates) {
    await sql`UPDATE external_account SET synced_email = ${row.syncedEmail} WHERE id = ${row.id}`.execute(
      db,
    );
  }
}

// The rewrite is one-way: the original spelling of an address is not kept.
export async function down(): Promise<void> {}
