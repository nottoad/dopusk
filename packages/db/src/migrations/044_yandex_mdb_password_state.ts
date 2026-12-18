import { type Kysely, sql } from "kysely";
import { grantAppRolePrivileges } from "../roles";

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`
    CREATE TABLE yandex_mdb_creation_claim (
      system_id bigint NOT NULL REFERENCES target_system (id),
      person_id bigint NOT NULL REFERENCES person (id),
      name text NOT NULL,
      attempt_key uuid NOT NULL,
      PRIMARY KEY (system_id, name),
      UNIQUE (system_id, person_id)
    )
  `.execute(db);

  await sql`
    CREATE TABLE yandex_mdb_password_state (
      external_account_id bigint PRIMARY KEY REFERENCES external_account (id) ON DELETE CASCADE,
      cluster_id text NOT NULL,
      name text NOT NULL,
      role_oid bigint CHECK (role_oid BETWEEN 1 AND 4294967295),
      access_period bigint NOT NULL DEFAULT 0 CHECK (access_period >= 0),
      sessions_ended boolean NOT NULL DEFAULT true,
      deferred_entitlement_ids bigint[] NOT NULL DEFAULT '{}'
        CHECK (array_position(deferred_entitlement_ids, NULL) IS NULL),
      end_requested boolean NOT NULL DEFAULT false,
      end_role text,
      write_key uuid,
      operation_id text,
      write_kind text CHECK (write_kind IN ('enable', 'end', 'issue')),
      write_login boolean,
      write_outcome text CHECK (write_outcome IN ('pending', 'succeeded', 'failed')),
      UNIQUE (cluster_id, name),
      CHECK (
        (write_key IS NULL AND operation_id IS NULL AND write_kind IS NULL AND write_login IS NULL AND write_outcome IS NULL)
        OR (write_key IS NOT NULL AND write_kind IS NOT NULL AND write_outcome IS NOT NULL
          AND ((write_kind = 'issue' AND write_login IS NULL)
            OR (write_kind = 'enable' AND write_login IS TRUE)
            OR (write_kind = 'end' AND write_login IS FALSE)))
      )
    )
  `.execute(db);
  await grantAppRolePrivileges(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`DROP TABLE yandex_mdb_password_state`.execute(db);
  await sql`DROP TABLE yandex_mdb_creation_claim`.execute(db);
}
