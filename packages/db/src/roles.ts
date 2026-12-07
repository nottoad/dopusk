import { DB_APP_ROLE } from "@dopusk/config";
import { type Kysely, sql } from "kysely";

const SAFE_PG_IDENT_RE = /^[a-z_][a-z0-9_]*$/;

function quoteIdent(name: string): string {
  if (!SAFE_PG_IDENT_RE.test(name)) {
    throw new Error(`Invalid PostgreSQL identifier: ${name}`);
  }
  return `"${name}"`;
}

export async function grantAppRolePrivileges<T>(db: Kysely<T>): Promise<void> {
  const roleLiteral = DB_APP_ROLE;
  const roleIdent = quoteIdent(DB_APP_ROLE);
  // Role name comes from @dopusk/config name setting and is validated above.
  await sql
    .raw(`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${roleLiteral}') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${roleIdent};
        REVOKE UPDATE, DELETE, TRUNCATE ON audit_event FROM ${roleIdent};
        IF to_regclass('public.ssh_certificate') IS NOT NULL THEN
          REVOKE UPDATE, DELETE, TRUNCATE ON ssh_certificate, ssh_certificate_grant FROM ${roleIdent};
        END IF;
        IF to_regclass('public.kysely_migration') IS NOT NULL THEN
          REVOKE ALL PRIVILEGES ON TABLE public.kysely_migration FROM ${roleIdent};
          GRANT SELECT ON TABLE public.kysely_migration TO ${roleIdent};
        END IF;
        IF to_regclass('public.kysely_migration_lock') IS NOT NULL THEN
          REVOKE ALL PRIVILEGES ON TABLE public.kysely_migration_lock FROM ${roleIdent};
        END IF;
        GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO ${roleIdent};
        IF EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = 'pgboss') THEN
          GRANT USAGE ON SCHEMA pgboss TO ${roleIdent};
          GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA pgboss TO ${roleIdent};
          GRANT USAGE ON ALL SEQUENCES IN SCHEMA pgboss TO ${roleIdent};
        END IF;
      END IF;
    END
    $$
  `)
    .execute(db);
}

export async function revokeAppRolePrivileges<T>(db: Kysely<T>): Promise<void> {
  const roleLiteral = DB_APP_ROLE;
  const roleIdent = quoteIdent(DB_APP_ROLE);
  await sql
    .raw(`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${roleLiteral}') THEN
        REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM ${roleIdent};
        REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM ${roleIdent};
      END IF;
    END
    $$
  `)
    .execute(db);
}
