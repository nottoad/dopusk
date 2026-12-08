import type { ExternalMember, ExternalObject } from "@dopusk/connector-kit";
import type { PoolClient } from "pg";

export const MANAGED_ROLE_COMMENT = "managed by dopusk";

export const PRIVILEGED_ROLES = [
  "pg_write_all_data",
  "pg_write_server_files",
  "pg_read_server_files",
  "pg_execute_server_program",
  "pg_database_owner",
  "pg_signal_backend",
  "rds_superuser",
  "mdb_admin",
  "mdb_superuser",
  "mdb_write_all_data",
  "mdb_replication",
] as const;

export const PRIVILEGED_ROLE_SET: ReadonlySet<string> = new Set(PRIVILEGED_ROLES);

export interface Server {
  roleName: string;
  version: string;
  supported: boolean;
  canCreateRoles: boolean;
  canTerminateSessions: boolean;
  yandexManaged: boolean;
}

export async function readServer(client: PoolClient): Promise<Server> {
  const { rows } = await client.query<Server>(`
    SELECT r.rolname AS "roleName",
           current_setting('server_version') AS version,
           current_setting('server_version_num')::integer >= 160000 AS supported,
           r.rolcreaterole AND NOT r.rolsuper AS "canCreateRoles",
           pg_has_role(r.oid, 'pg_signal_backend', 'USAGE') AS "canTerminateSessions",
           EXISTS (SELECT FROM pg_roles WHERE rolname = 'mdb_admin') AS "yandexManaged"
    FROM pg_roles r
    WHERE r.rolname = CURRENT_USER
  `);
  const server = rows[0];
  if (!server) throw new Error("PostgreSQL session role is missing");
  return server;
}

export interface Role {
  name: string;
  canLogin: boolean;
  managed: boolean;
  tokenAccount: boolean;
  privileged: boolean;
  canAdminister: boolean;
  connectorHasAccess: boolean;
  hasOtherMembers: boolean;
}

export async function readRoles(client: PoolClient, names: readonly string[]): Promise<Role[]> {
  const { rows } = await client.query<Role>(
    `SELECT r.rolname AS name,
            r.rolcanlogin AS "canLogin",
            shobj_description(r.oid, 'pg_authid') IS NOT DISTINCT FROM $3 AS managed,
            r.rolname IN (CURRENT_USER, SESSION_USER) AS "tokenAccount",
            EXISTS (
              SELECT FROM pg_roles p
              WHERE (p.rolsuper OR p.rolcreaterole OR p.rolcreatedb OR p.rolreplication
                     OR p.rolbypassrls OR p.rolname = ANY($2::name[]))
                AND pg_has_role(r.oid, p.oid, 'MEMBER')
            ) AS privileged,
            EXISTS (
              SELECT FROM pg_auth_members m
              JOIN pg_roles service ON service.oid = m.member
              WHERE m.roleid = r.oid AND m.admin_option AND service.rolname = CURRENT_USER
            ) AS "canAdminister",
            (pg_has_role(CURRENT_USER, r.oid, 'USAGE') OR pg_has_role(CURRENT_USER, r.oid, 'SET'))
              AS "connectorHasAccess",
            EXISTS (
              SELECT FROM pg_auth_members m
              JOIN pg_roles member ON member.oid = m.member
              WHERE m.roleid = r.oid
                AND NOT (member.rolname = CURRENT_USER AND m.admin_option
                         AND NOT m.inherit_option AND NOT m.set_option)
            ) AS "hasOtherMembers"
     FROM pg_roles r
     WHERE r.rolname = ANY($1::name[])`,
    [names, PRIVILEGED_ROLES, MANAGED_ROLE_COMMENT],
  );
  return rows;
}

export async function findWritableRoles(
  client: PoolClient,
  names: readonly string[],
): Promise<string[]> {
  const { rows } = await client.query<{ name: string }>(
    `SELECT r.rolname AS name
     FROM pg_roles r
     WHERE r.rolname = ANY($1::name[])
       AND EXISTS (
         SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname <> 'information_schema' AND left(n.nspname, 3) <> 'pg_'
           AND c.relkind IN ('r', 'p', 'v', 'f')
           AND (has_table_privilege(r.oid, c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE')
                OR has_any_column_privilege(r.oid, c.oid, 'INSERT,UPDATE'))
       )
     ORDER BY r.rolname`,
    [names],
  );
  return rows.map(({ name }) => name);
}

export async function readObjects(
  client: PoolClient,
  names: readonly string[],
): Promise<ExternalObject[]> {
  const { rows } = await client.query<{
    name: string;
    group: boolean;
    account: boolean;
    canLogin: boolean;
    managed: boolean;
    tokenAccount: boolean;
  }>(
    `WITH objects AS (
       SELECT r.rolname AS name,
              r.rolname = ANY($1::name[]) AS "group",
              r.rolcanlogin AS "canLogin",
              shobj_description(r.oid, 'pg_authid') IS NOT DISTINCT FROM $2 AS managed,
              r.rolname IN (CURRENT_USER, SESSION_USER) AS "tokenAccount",
              EXISTS (
                SELECT FROM pg_auth_members m
                JOIN pg_roles target ON target.oid = m.roleid
                WHERE m.member = r.oid AND target.rolname = ANY($1::name[])
              ) AS member
       FROM pg_roles r
     )
     SELECT *, "canLogin" OR managed OR "tokenAccount" OR member AS account
     FROM objects
     WHERE "group" OR "canLogin" OR managed OR "tokenAccount" OR member
     ORDER BY name`,
    [names, MANAGED_ROLE_COMMENT],
  );
  const objects: ExternalObject[] = [];
  for (const role of rows) {
    if (role.group) {
      objects.push({ kind: "group", externalId: role.name, name: role.name, attrs: {} });
    }
    if (role.account) {
      objects.push({
        kind: "account",
        externalId: role.name,
        name: role.name,
        attrs: {
          login: role.name,
          canLogin: role.canLogin,
          managed: role.managed,
          ...(role.tokenAccount ? { tokenAccount: true } : {}),
        },
      });
    }
  }
  return objects;
}

export async function readMembers(client: PoolClient, group: string): Promise<ExternalMember[]> {
  const { rows } = await client.query<{ name: string; grantor: string; canLogin: boolean }>(
    `SELECT member.rolname AS name, grantor.rolname AS grantor, member.rolcanlogin AS "canLogin"
     FROM pg_auth_members m
     JOIN pg_roles target ON target.oid = m.roleid
     JOIN pg_roles member ON member.oid = m.member
     JOIN pg_roles grantor ON grantor.oid = m.grantor
     WHERE target.rolname = $1
     ORDER BY member.rolname, grantor.rolname <> CURRENT_USER, grantor.rolname`,
    [group],
  );
  return rows.map(({ name, grantor, canLogin }) => ({
    account: { externalId: name, login: name },
    attrs: { grantor, canLogin },
  }));
}

export interface AccountMembership {
  group: string;
  grantor: string;
}

export async function readAccountMemberships(
  client: PoolClient,
  name: string,
  groups: readonly string[],
): Promise<AccountMembership[]> {
  const { rows } = await client.query<AccountMembership>(
    `SELECT target.rolname AS "group", grantor.rolname AS grantor
     FROM pg_auth_members m
     JOIN pg_roles target ON target.oid = m.roleid
     JOIN pg_roles member ON member.oid = m.member
     JOIN pg_roles grantor ON grantor.oid = m.grantor
     WHERE member.rolname = $1 AND target.rolname = ANY($2::name[])
     ORDER BY target.rolname, grantor.rolname`,
    [name, groups],
  );
  return rows;
}
