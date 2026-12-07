import { type Kysely, sql } from "kysely";

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`
    CREATE TABLE public.agent_token (
      id            uuid PRIMARY KEY,
      person_id     bigint NOT NULL REFERENCES public.person (id) ON DELETE CASCADE,
      auth_user_id  text NOT NULL REFERENCES public.auth_user (id) ON DELETE CASCADE,
      token_hash    text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
      scopes        text[] NOT NULL CHECK (
        array_ndims(scopes) = 1 AND cardinality(scopes) BETWEEN 1 AND 4
        AND scopes <@ ARRAY['mcp:read', 'mcp:request', 'mcp:approve', 'mcp:drift']::text[]
      ),
      created_at    timestamptz NOT NULL,
      expires_at    timestamptz NOT NULL,
      revoked_at    timestamptz,
      CHECK (
        isfinite(created_at) AND isfinite(expires_at)
        AND expires_at > created_at AND expires_at <= created_at + interval '2160 hours'
      )
    )
  `.execute(db);

  await sql`CREATE INDEX agent_token_person_idx ON public.agent_token (person_id)`.execute(db);
  await sql`CREATE INDEX agent_token_auth_user_idx ON public.agent_token (auth_user_id)`.execute(
    db,
  );

  await sql`
    CREATE FUNCTION public.revoke_agent_tokens_for_person() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog AS $$
    BEGIN
      UPDATE public.agent_token SET revoked_at = CURRENT_TIMESTAMP
       WHERE person_id = NEW.id AND revoked_at IS NULL;
      RETURN NEW;
    END;
    $$
  `.execute(db);
  await sql`
    CREATE TRIGGER agent_token_person_deactivated
    AFTER UPDATE OF status ON public.person
    FOR EACH ROW WHEN (OLD.status = 'active' AND NEW.status <> 'active')
    EXECUTE FUNCTION public.revoke_agent_tokens_for_person()
  `.execute(db);

  await sql`
    CREATE FUNCTION public.revoke_agent_tokens_for_user() RETURNS trigger
    LANGUAGE plpgsql SET search_path = pg_catalog AS $$
    BEGIN
      UPDATE public.agent_token SET revoked_at = CURRENT_TIMESTAMP
       WHERE auth_user_id = NEW.id AND revoked_at IS NULL;
      RETURN NEW;
    END;
    $$
  `.execute(db);
  await sql`
    CREATE TRIGGER agent_token_user_changed
    AFTER UPDATE OF banned, ban_expires, person_id ON public.auth_user
    FOR EACH ROW WHEN (
      OLD.person_id IS DISTINCT FROM NEW.person_id
      OR (NEW.banned AND (NOT OLD.banned OR OLD.ban_expires IS DISTINCT FROM NEW.ban_expires))
    )
    EXECUTE FUNCTION public.revoke_agent_tokens_for_user()
  `.execute(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`DROP TRIGGER agent_token_user_changed ON public.auth_user`.execute(db);
  await sql`DROP TRIGGER agent_token_person_deactivated ON public.person`.execute(db);
  await sql`DROP FUNCTION public.revoke_agent_tokens_for_user()`.execute(db);
  await sql`DROP FUNCTION public.revoke_agent_tokens_for_person()`.execute(db);
  await sql`DROP TABLE public.agent_token`.execute(db);
}
