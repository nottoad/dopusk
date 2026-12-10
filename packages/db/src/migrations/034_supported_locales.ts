import { type Kysely, sql } from "kysely";

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`
    ALTER TABLE auth_user
      DROP CONSTRAINT auth_user_locale_check,
      ADD CONSTRAINT auth_user_locale_check CHECK (locale IN ('en', 'ru', 'zh', 'ja'))
  `.execute(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  // The previous constraint cannot hold the new languages; those profiles return to the product default.
  await sql`UPDATE auth_user SET locale = 'en' WHERE locale NOT IN ('ru', 'en')`.execute(db);
  await sql`
    ALTER TABLE auth_user
      DROP CONSTRAINT auth_user_locale_check,
      ADD CONSTRAINT auth_user_locale_check CHECK (locale IN ('ru', 'en'))
  `.execute(db);
}
