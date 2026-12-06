import { normalizeEmail } from "@dopusk/config";
import { type Kysely, sql } from "kysely";

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`LOCK TABLE auth_user IN EXCLUSIVE MODE`.execute(db);
  const { rows } = await sql<{
    id: string;
    email: string;
  }>`SELECT id, email FROM auth_user ORDER BY id`.execute(db);
  const identities = new Map<string, string[]>();
  for (const row of rows) {
    const email = normalizeEmail(row.email);
    const ids = identities.get(email) ?? [];
    ids.push(row.id);
    identities.set(email, ids);
  }
  const duplicates = [...identities.values()].filter((ids) => ids.length > 1);
  if (duplicates.length > 0) {
    const ids = duplicates.flat();
    throw new Error(
      `Duplicate auth_user email identities found (${ids.length} users, IDs: ${JSON.stringify(ids)}); resolve duplicate accounts before upgrading`,
    );
  }
  for (const row of rows) {
    const email = normalizeEmail(row.email);
    if (email !== row.email) {
      await sql`UPDATE auth_user SET email = ${email} WHERE id = ${row.id}`.execute(db);
    }
  }
  await sql`CREATE UNIQUE INDEX auth_user_normalized_email_uq ON auth_user (email)`.execute(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`DROP INDEX auth_user_normalized_email_uq`.execute(db);
}
