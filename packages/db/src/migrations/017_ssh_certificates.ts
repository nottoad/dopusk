import { type Kysely, sql } from "kysely";

async function setOutboxConstraints<T>(db: Kysely<T>, includeSsh: boolean): Promise<void> {
  const { rows } = await sql<{ vpn: boolean }>`
    SELECT to_regclass('public.vpn_device') IS NOT NULL AS vpn
  `.execute(db);
  const grantOperations = rows[0]?.vpn ? sql`'sync_grant', 'issue_vpn_profile'` : sql`'sync_grant'`;
  const personOperations = includeSsh
    ? sql`'ensure_account', 'disable_account', 'issue_ssh_certificate'`
    : sql`'ensure_account', 'disable_account'`;

  await sql`
    ALTER TABLE outbox_task
      DROP CONSTRAINT outbox_task_operation_check,
      DROP CONSTRAINT outbox_task_check,
      ADD CONSTRAINT outbox_task_operation_check CHECK (operation IN (
        ${grantOperations}, ${personOperations}, 'apply_entitlement',
        'refresh_snapshot', 'check_connection', 'notify', 'resolve_drift'
      )),
      ADD CONSTRAINT outbox_task_check CHECK (
        (operation IN (${grantOperations})
          AND num_nonnulls(grant_id) = 1
          AND num_nonnulls(person_id, system_id, entitlement_id, notification_id, drift_event_id) = 0)
        OR (operation IN (${personOperations})
          AND num_nonnulls(person_id, system_id) = 2
          AND num_nonnulls(grant_id, entitlement_id, notification_id, drift_event_id) = 0)
        OR (operation = 'apply_entitlement'
          AND num_nonnulls(entitlement_id) = 1
          AND num_nonnulls(grant_id, person_id, system_id, notification_id, drift_event_id) = 0)
        OR (operation IN ('refresh_snapshot', 'check_connection')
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
  await setOutboxConstraints(db, true);
  await sql`
    CREATE SEQUENCE ssh_certificate_serial_seq AS bigint;

    CREATE TABLE ssh_certificate (
      serial          bigint PRIMARY KEY,
      system_id       bigint NOT NULL REFERENCES target_system (id),
      person_id       bigint NOT NULL REFERENCES person (id),
      task_id         bigint NOT NULL UNIQUE REFERENCES outbox_task (id),
      ca_fingerprint  text NOT NULL,
      key_type        text NOT NULL,
      key_fingerprint text NOT NULL,
      public_key      text NOT NULL,
      principals      text[] NOT NULL CHECK (cardinality(principals) > 0),
      key_id          text NOT NULL,
      valid_after     timestamptz NOT NULL,
      valid_before    timestamptz NOT NULL CHECK (valid_before > valid_after),
      certificate     text NOT NULL,
      issued_at       timestamptz NOT NULL
    );

    CREATE TABLE ssh_certificate_grant (
      serial   bigint NOT NULL REFERENCES ssh_certificate (serial),
      grant_id bigint NOT NULL REFERENCES access_grant (id),
      PRIMARY KEY (serial, grant_id)
    );

    CREATE INDEX ssh_certificate_person_idx ON ssh_certificate (person_id, serial DESC);
    CREATE INDEX ssh_certificate_system_validity_idx ON ssh_certificate (system_id, valid_before);

    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dopusk_app') THEN
        GRANT INSERT, SELECT ON ssh_certificate, ssh_certificate_grant TO dopusk_app;
        GRANT USAGE ON SEQUENCE ssh_certificate_serial_seq TO dopusk_app;
      END IF;
    END
    $$
  `.execute(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`
    DROP TABLE ssh_certificate_grant, ssh_certificate;
    DROP SEQUENCE ssh_certificate_serial_seq;
    DELETE FROM outbox_task WHERE operation = 'issue_ssh_certificate';
  `.execute(db);
  await setOutboxConstraints(db, false);
}
