import { type Kysely, sql } from "kysely";
import { grantAppRolePrivileges } from "../roles";

async function setScopesCheck<T>(db: Kysely<T>, includeOffboard: boolean): Promise<void> {
  const scopes = includeOffboard
    ? sql`ARRAY['mcp:read', 'mcp:request', 'mcp:approve', 'mcp:drift', 'mcp:offboard']::text[]`
    : sql`ARRAY['mcp:read', 'mcp:request', 'mcp:approve', 'mcp:drift']::text[]`;
  const maxScopes = sql.lit(includeOffboard ? 5 : 4);
  await sql`
    ALTER TABLE public.agent_token
      DROP CONSTRAINT agent_token_scopes_check,
      ADD CONSTRAINT agent_token_scopes_check CHECK (
        array_ndims(scopes) = 1 AND cardinality(scopes) BETWEEN 1 AND ${maxScopes}
        AND scopes <@ ${scopes}
      )
  `.execute(db);
}

export async function up<T>(db: Kysely<T>): Promise<void> {
  await setScopesCheck(db, true);

  await sql`
    CREATE TABLE public.mcp_idempotency (
      credential_id   uuid NOT NULL REFERENCES public.agent_token (id) ON DELETE CASCADE,
      tool_name       text NOT NULL CHECK (tool_name ~ '^[a-z_]{1,64}$'),
      idempotency_key text NOT NULL CHECK (idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
      request_hash    text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
      response_json   jsonb NOT NULL CHECK (jsonb_typeof(response_json) = 'object'),
      created_at      timestamptz NOT NULL,
      expires_at      timestamptz NOT NULL,
      PRIMARY KEY (credential_id, tool_name, idempotency_key),
      CHECK (isfinite(created_at) AND isfinite(expires_at) AND expires_at > created_at)
    )
  `.execute(db);
  await sql`CREATE INDEX mcp_idempotency_expires_idx ON public.mcp_idempotency (expires_at)`.execute(
    db,
  );

  await grantAppRolePrivileges(db);
}

// The previous release knows no offboarding scope: it is dropped from every credential, and a
// credential that held nothing else cannot be represented and is deleted.
export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`DROP TABLE public.mcp_idempotency`.execute(db);
  await sql`
    DELETE FROM public.agent_token WHERE scopes <@ ARRAY['mcp:offboard']::text[]
  `.execute(db);
  await sql`
    UPDATE public.agent_token SET scopes = array_remove(scopes, 'mcp:offboard')
     WHERE 'mcp:offboard' = ANY (scopes)
  `.execute(db);
  await setScopesCheck(db, false);
}
