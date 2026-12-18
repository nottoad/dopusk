import { type Kysely, sql } from "kysely";
import { grantAppRolePrivileges } from "../roles";

async function setOutboxConstraints<T>(db: Kysely<T>, includePassword: boolean): Promise<void> {
  const grantOperations = includePassword
    ? sql`'sync_grant', 'issue_vpn_profile', 'issue_credential', 'issue_database_password'`
    : sql`'sync_grant', 'issue_vpn_profile', 'issue_credential'`;
  await sql`
    ALTER TABLE outbox_task
      DROP CONSTRAINT outbox_task_operation_check,
      DROP CONSTRAINT outbox_task_check,
      ADD CONSTRAINT outbox_task_operation_check CHECK (operation IN (
        ${grantOperations},
        'ensure_account', 'disable_account', 'issue_ssh_certificate', 'enable_account',
        'apply_entitlement', 'refresh_snapshot', 'check_connection', 'remove_account_access',
        'notify', 'resolve_drift'
      )),
      ADD CONSTRAINT outbox_task_check CHECK (
        (operation IN (${grantOperations})
          AND num_nonnulls(grant_id) = 1
          AND num_nonnulls(person_id, system_id, entitlement_id, notification_id, drift_event_id) = 0)
        OR (operation IN ('ensure_account', 'disable_account', 'issue_ssh_certificate', 'enable_account')
          AND num_nonnulls(person_id, system_id) = 2
          AND num_nonnulls(grant_id, entitlement_id, notification_id, drift_event_id) = 0)
        OR (operation = 'apply_entitlement'
          AND num_nonnulls(entitlement_id) = 1
          AND num_nonnulls(grant_id, person_id, system_id, notification_id, drift_event_id) = 0)
        OR (operation IN ('refresh_snapshot', 'check_connection', 'remove_account_access')
          AND num_nonnulls(system_id) = 1
          AND num_nonnulls(grant_id, person_id, entitlement_id, notification_id, drift_event_id) = 0)
        OR (operation = 'notify'
          AND num_nonnulls(notification_id) = 1
          AND num_nonnulls(grant_id, person_id, system_id, entitlement_id, drift_event_id) = 0)
        OR (operation = 'resolve_drift'
          AND num_nonnulls(drift_event_id) = 1
          AND num_nonnulls(grant_id, person_id, system_id, entitlement_id, notification_id) = 0)
      )
  `.execute(db);
}

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`
    CREATE TABLE database_password_order (
      id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      external_account_id bigint NOT NULL REFERENCES external_account (id),
      person_id bigint NOT NULL REFERENCES person (id),
      grant_id bigint NOT NULL REFERENCES access_grant (id),
      task_id bigint NOT NULL UNIQUE REFERENCES outbox_task (id),
      access_period bigint NOT NULL CHECK (access_period >= 0),
      write_key uuid,
      ordered_at timestamptz NOT NULL CHECK (isfinite(ordered_at)),
      issued_at timestamptz CHECK (issued_at IS NULL OR isfinite(issued_at)),
      delivered_at timestamptz CHECK (delivered_at IS NULL OR isfinite(delivered_at)),
      closed_at timestamptz CHECK (closed_at IS NULL OR isfinite(closed_at)),
      reason text NOT NULL CHECK (reason IN ('password_first', 'password_reissue'))
    );
    CREATE INDEX database_password_order_account_idx ON database_password_order (external_account_id);
    CREATE INDEX database_password_order_person_idx ON database_password_order (person_id);
    CREATE INDEX database_password_order_grant_idx ON database_password_order (grant_id);
    CREATE UNIQUE INDEX database_password_order_open_account_uq
      ON database_password_order (external_account_id)
      WHERE delivered_at IS NULL AND closed_at IS NULL
  `.execute(db);
  await sql`
    CREATE UNLOGGED TABLE database_password_pickup (
      order_id bigint PRIMARY KEY REFERENCES database_password_order (id),
      owner_person_id bigint NOT NULL REFERENCES person (id),
      sealed bytea NOT NULL CHECK (octet_length(sealed) BETWEEN 1150 AND 16384),
      expires_at timestamptz NOT NULL CHECK (isfinite(expires_at))
    ) WITH (
      autovacuum_vacuum_threshold = 0,
      autovacuum_vacuum_scale_factor = 0,
      toast.autovacuum_vacuum_threshold = 0,
      toast.autovacuum_vacuum_scale_factor = 0
    )
  `.execute(db);
  await setOutboxConstraints(db, true);
  await grantAppRolePrivileges(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`DROP TABLE database_password_pickup`.execute(db);
  await sql`DROP TABLE database_password_order`.execute(db);
  await sql`DELETE FROM outbox_task WHERE operation = 'issue_database_password'`.execute(db);
  await setOutboxConstraints(db, false);
}
