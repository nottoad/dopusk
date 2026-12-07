import { type Kysely, sql } from "kysely";

async function setOutboxConstraints<T>(db: Kysely<T>, includeVpnProfile: boolean): Promise<void> {
  const grantOperations = includeVpnProfile
    ? sql`'sync_grant', 'issue_vpn_profile'`
    : sql`'sync_grant'`;
  await sql`
    ALTER TABLE outbox_task
      DROP CONSTRAINT outbox_task_operation_check,
      DROP CONSTRAINT outbox_task_check,
      ADD CONSTRAINT outbox_task_operation_check CHECK (operation IN (
        ${grantOperations}, 'ensure_account', 'disable_account', 'apply_entitlement',
        'refresh_snapshot', 'check_connection', 'notify', 'resolve_drift'
      )),
      ADD CONSTRAINT outbox_task_check CHECK (
        (operation IN (${grantOperations})
          AND num_nonnulls(grant_id) = 1
          AND num_nonnulls(person_id, system_id, entitlement_id, notification_id, drift_event_id) = 0)
        OR (operation IN ('ensure_account', 'disable_account')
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
  await sql`
    CREATE TABLE vpn_device (
      id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      grant_id       bigint NOT NULL REFERENCES access_grant (id),
      person_id      bigint NOT NULL REFERENCES person (id),
      system_id      bigint NOT NULL REFERENCES target_system (id),
      endpoint       text NOT NULL,
      protocol       text NOT NULL CHECK (protocol IN ('wireguard', 'amneziawg', 'openvpn')),
      name           text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 64),
      origin         text NOT NULL CHECK (origin IN ('browser', 'own_key', 'emailed', 'imported')),
      public_key     text,
      address        inet,
      cert_serial    text,
      certificate    text,
      cert_not_after timestamptz,
      cert_issuer    text,
      created_at     timestamptz NOT NULL DEFAULT now(),
      delivered_at   timestamptz,
      revoked_at     timestamptz,
      CHECK ((protocol = 'openvpn') = (address IS NULL)),
      CHECK (protocol = 'openvpn' OR cert_serial IS NULL),
      CHECK (protocol = 'openvpn' OR public_key ~ '^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$'),
      CONSTRAINT vpn_device_public_key_required_check
        CHECK (public_key IS NOT NULL OR (protocol = 'openvpn' AND origin = 'imported')),
      CONSTRAINT vpn_device_peer_origin_check
        CHECK (protocol = 'openvpn' OR origin IN ('emailed', 'imported')),
      CHECK ((cert_serial IS NULL) = (cert_not_after IS NULL)),
      CHECK (certificate IS NULL OR cert_serial IS NOT NULL),
      CHECK (origin = 'imported' OR (certificate IS NULL) = (cert_serial IS NULL)),
      CHECK (origin = 'emailed' OR delivered_at IS NULL),
      CONSTRAINT vpn_device_emailed_openvpn_check
        CHECK (protocol <> 'openvpn' OR origin <> 'emailed' OR cert_serial IS NOT NULL),
      CONSTRAINT vpn_device_active_imported_openvpn_check
        CHECK (
          protocol <> 'openvpn' OR origin <> 'imported' OR revoked_at IS NOT NULL OR (
            NULLIF(btrim(cert_serial), '') IS NOT NULL AND cert_not_after IS NOT NULL
            AND NULLIF(btrim(cert_issuer), '') IS NOT NULL
          )
        )
    )
  `.execute(db);

  await sql`
    CREATE UNIQUE INDEX vpn_device_cert_issuer_serial_uq ON vpn_device (cert_issuer, cert_serial)
      NULLS NOT DISTINCT WHERE cert_serial IS NOT NULL;
    CREATE UNIQUE INDEX vpn_device_active_address_uq ON vpn_device (system_id, endpoint, address)
      WHERE revoked_at IS NULL;
    CREATE UNIQUE INDEX vpn_device_active_public_key_uq ON vpn_device (system_id, endpoint, public_key)
      WHERE revoked_at IS NULL;
    CREATE INDEX vpn_device_active_grant_idx ON vpn_device (grant_id) WHERE revoked_at IS NULL;
    CREATE INDEX vpn_device_person_idx ON vpn_device (person_id)
  `.execute(db);

  await setOutboxConstraints(db, true);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await setOutboxConstraints(db, false);
  await sql`DROP TABLE vpn_device`.execute(db);
}
