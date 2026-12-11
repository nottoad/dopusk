import { type Kysely, sql } from "kysely";
import { grantAppRolePrivileges } from "../roles";

async function setOutboxConstraints<T>(
  db: Kysely<T>,
  includeIssueCredential: boolean,
): Promise<void> {
  const grantOperations = includeIssueCredential
    ? sql`'sync_grant', 'issue_vpn_profile', 'issue_credential'`
    : sql`'sync_grant', 'issue_vpn_profile'`;

  await sql`
    ALTER TABLE outbox_task
      DROP CONSTRAINT outbox_task_operation_check,
      DROP CONSTRAINT outbox_task_check,
      ADD CONSTRAINT outbox_task_operation_check CHECK (operation IN (
        ${grantOperations},
        'ensure_account', 'disable_account', 'issue_ssh_certificate', 'enable_account',
        'apply_entitlement',
        'refresh_snapshot', 'check_connection', 'remove_account_access',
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
    CREATE TABLE service_credential (
      id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      grant_id            bigint NOT NULL REFERENCES access_grant (id),
      external_account_id bigint NOT NULL REFERENCES external_account (id),
      external_id         text NOT NULL CHECK (btrim(external_id) <> ''),
      issued_at           timestamptz NOT NULL DEFAULT now() CHECK (isfinite(issued_at)),
      expires_at          timestamptz NOT NULL CHECK (isfinite(expires_at)),
      delivered_at        timestamptz CHECK (delivered_at IS NULL OR isfinite(delivered_at)),
      revoked_at          timestamptz CHECK (revoked_at IS NULL OR isfinite(revoked_at)),
      issued_by           bigint REFERENCES person (id)
    )
  `.execute(db);

  await sql`
    CREATE UNIQUE INDEX service_credential_active_grant_uq
      ON service_credential (grant_id)
      WHERE revoked_at IS NULL;
    CREATE INDEX service_credential_grant_idx ON service_credential (grant_id);
    CREATE INDEX service_credential_account_idx ON service_credential (external_account_id)
  `.execute(db);

  await sql`
    CREATE UNLOGGED TABLE credential_pickup (
      credential_id   bigint PRIMARY KEY REFERENCES service_credential (id),
      owner_person_id bigint NOT NULL REFERENCES person (id),
      sealed          bytea NOT NULL CHECK (octet_length(sealed) BETWEEN 1150 AND 16384),
      expires_at      timestamptz NOT NULL CHECK (isfinite(expires_at))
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
  await sql`DELETE FROM outbox_task WHERE operation = 'issue_credential'`.execute(db);
  await setOutboxConstraints(db, false);
  await sql`DROP TABLE credential_pickup`.execute(db);
  await sql`DROP TABLE service_credential`.execute(db);
}
