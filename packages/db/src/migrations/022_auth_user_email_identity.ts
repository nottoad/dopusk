import { type Kysely, sql } from "kysely";

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM auth_user
        GROUP BY lower(regexp_replace(normalize(email, NFC), '^[ \\t\\n\\r\\u00A0]+|[ \\t\\n\\r\\u00A0]+$', '', 'g'))
        HAVING count(*) > 1
      ) THEN
        RAISE EXCEPTION 'Duplicate auth_user email identities found; resolve duplicate accounts before upgrading';
      END IF;
    END $$
  `.execute(db);
  await sql`
    CREATE UNIQUE INDEX auth_user_normalized_email_uq
      ON auth_user (lower(regexp_replace(normalize(email, NFC), '^[ \\t\\n\\r\\u00A0]+|[ \\t\\n\\r\\u00A0]+$', '', 'g')))
  `.execute(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`DROP INDEX auth_user_normalized_email_uq`.execute(db);
}
