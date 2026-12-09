import { type Kysely, sql } from "kysely";

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`
    CREATE TABLE public.admin_login_token (
      id          uuid PRIMARY KEY,
      user_id     text NOT NULL REFERENCES public.auth_user (id) ON DELETE CASCADE,
      token_hash  text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
      created_at  timestamptz NOT NULL,
      expires_at  timestamptz NOT NULL,
      used_at     timestamptz,
      created_by  text NOT NULL CHECK (btrim(created_by) <> ''),
      CHECK (
        isfinite(created_at) AND isfinite(expires_at)
        AND expires_at > created_at AND expires_at <= created_at + interval '60 minutes'
      ),
      CHECK (used_at IS NULL OR (isfinite(used_at) AND used_at >= created_at))
    )
  `.execute(db);

  await sql`
    CREATE INDEX admin_login_token_user_idx ON public.admin_login_token (user_id)
  `.execute(db);

  await sql`
    CREATE INDEX admin_login_token_expires_idx ON public.admin_login_token (expires_at)
      WHERE used_at IS NULL
  `.execute(db);

  await sql`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dopusk_app') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.admin_login_token TO dopusk_app;
      END IF;
    END
    $$
  `.execute(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`DROP TABLE public.admin_login_token`.execute(db);
}
