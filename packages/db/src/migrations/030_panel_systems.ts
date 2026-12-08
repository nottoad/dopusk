import { type Kysely, sql } from "kysely";

export async function up<T>(db: Kysely<T>): Promise<void> {
  await sql`
    ALTER TABLE target_system
      ADD COLUMN source text NOT NULL DEFAULT 'config',
      ADD COLUMN panel_status text,
      ADD COLUMN reconcile_ceiling text,
      ADD COLUMN panel_connection_json jsonb,
      ADD COLUMN panel_scope_json jsonb,
      ADD COLUMN panel_secret_refs_json jsonb,
      ADD COLUMN last_checked_at timestamptz,
      ADD COLUMN last_check_ok boolean,
      ADD CONSTRAINT target_system_source_check CHECK (source IN ('config', 'panel')),
      ADD CONSTRAINT target_system_panel_status_check CHECK (
        panel_status IN ('draft', 'enabled', 'disabled')
      ),
      ADD CONSTRAINT target_system_reconcile_ceiling_check CHECK (
        reconcile_ceiling IN ('off', 'observe')
      ),
      ADD CONSTRAINT target_system_panel_connector_type_check CHECK (
        source <> 'panel'
        OR connector_type IN ('gitlab', 'github', 'google-workspace', 'tailscale', 'headscale')
      ),
      ADD CONSTRAINT target_system_panel_shape_check CHECK ((
        (
          source = 'config'
          AND panel_status IS NULL
          AND reconcile_ceiling IS NULL
          AND panel_connection_json IS NULL
          AND panel_scope_json IS NULL
          AND panel_secret_refs_json IS NULL
          AND last_checked_at IS NULL
          AND last_check_ok IS NULL
        )
        OR (
          source = 'panel'
          AND panel_status IS NOT NULL
          AND reconcile_ceiling IS NOT NULL
          AND jsonb_typeof(panel_connection_json) = 'object'
          AND jsonb_typeof(panel_secret_refs_json) = 'object'
          AND (panel_scope_json IS NULL OR jsonb_typeof(panel_scope_json) = 'object')
          AND num_nonnulls(last_checked_at, last_check_ok) IN (0, 2)
          AND (panel_status <> 'enabled' OR last_checked_at IS NOT NULL)
        )
      ) IS TRUE)
  `.execute(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  // Panel systems are removed with everything that belongs to them. Foreign keys are checked at
  // the end of the statement, so the circular references between grants, items, tasks and
  // certificates can be deleted in one pass.
  await sql`
    WITH panel_system AS MATERIALIZED (
      SELECT id FROM target_system WHERE source = 'panel'
    ),
    panel_entitlement AS MATERIALIZED (
      SELECT id FROM entitlement WHERE system_id IN (SELECT id FROM panel_system)
    ),
    panel_account AS MATERIALIZED (
      SELECT id FROM external_account WHERE system_id IN (SELECT id FROM panel_system)
    ),
    panel_run AS MATERIALIZED (
      SELECT id FROM reconcile_run WHERE system_id IN (SELECT id FROM panel_system)
    ),
    panel_grant AS MATERIALIZED (
      SELECT id FROM access_grant WHERE entitlement_id IN (SELECT id FROM panel_entitlement)
    ),
    panel_item AS MATERIALIZED (
      SELECT id FROM request_item WHERE entitlement_id IN (SELECT id FROM panel_entitlement)
    ),
    panel_drift AS MATERIALIZED (
      SELECT id FROM drift_event
      WHERE run_id IN (SELECT id FROM panel_run)
        OR entitlement_id IN (SELECT id FROM panel_entitlement)
        OR external_account_id IN (SELECT id FROM panel_account)
        OR grant_id IN (SELECT id FROM panel_grant)
    ),
    panel_task AS MATERIALIZED (
      SELECT id FROM outbox_task
      WHERE system_id IN (SELECT id FROM panel_system)
        OR entitlement_id IN (SELECT id FROM panel_entitlement)
        OR grant_id IN (SELECT id FROM panel_grant)
        OR drift_event_id IN (SELECT id FROM panel_drift)
    ),
    panel_certificate AS MATERIALIZED (
      SELECT serial FROM ssh_certificate
      WHERE system_id IN (SELECT id FROM panel_system)
        OR task_id IN (SELECT id FROM panel_task)
    ),
    panel_device AS MATERIALIZED (
      SELECT id FROM vpn_device
      WHERE system_id IN (SELECT id FROM panel_system)
        OR grant_id IN (SELECT id FROM panel_grant)
    ),
    drop_pickup AS (
      DELETE FROM vpn_profile_pickup WHERE device_id IN (SELECT id FROM panel_device)
    ),
    drop_certificate_grant AS (
      DELETE FROM ssh_certificate_grant
      WHERE serial IN (SELECT serial FROM panel_certificate)
        OR grant_id IN (SELECT id FROM panel_grant)
    ),
    drop_certificate AS (
      DELETE FROM ssh_certificate WHERE serial IN (SELECT serial FROM panel_certificate)
    ),
    drop_device AS (DELETE FROM vpn_device WHERE id IN (SELECT id FROM panel_device)),
    drop_task AS (DELETE FROM outbox_task WHERE id IN (SELECT id FROM panel_task)),
    drop_drift AS (DELETE FROM drift_event WHERE id IN (SELECT id FROM panel_drift)),
    drop_item AS (DELETE FROM request_item WHERE id IN (SELECT id FROM panel_item)),
    drop_grant AS (DELETE FROM access_grant WHERE id IN (SELECT id FROM panel_grant)),
    drop_object AS (
      DELETE FROM external_object WHERE system_id IN (SELECT id FROM panel_system)
    ),
    drop_run AS (DELETE FROM reconcile_run WHERE id IN (SELECT id FROM panel_run)),
    drop_account AS (DELETE FROM external_account WHERE id IN (SELECT id FROM panel_account)),
    drop_entitlement AS (
      DELETE FROM entitlement WHERE id IN (SELECT id FROM panel_entitlement)
    ),
    drop_system AS (
      DELETE FROM target_system WHERE id IN (SELECT id FROM panel_system) RETURNING id
    )
    SELECT count(*) FROM drop_system
  `.execute(db);
  await sql`
    ALTER TABLE target_system
      DROP CONSTRAINT target_system_panel_shape_check,
      DROP CONSTRAINT target_system_panel_connector_type_check,
      DROP CONSTRAINT target_system_reconcile_ceiling_check,
      DROP CONSTRAINT target_system_panel_status_check,
      DROP CONSTRAINT target_system_source_check,
      DROP COLUMN last_check_ok,
      DROP COLUMN last_checked_at,
      DROP COLUMN panel_secret_refs_json,
      DROP COLUMN panel_scope_json,
      DROP COLUMN panel_connection_json,
      DROP COLUMN reconcile_ceiling,
      DROP COLUMN panel_status,
      DROP COLUMN source
  `.execute(db);
}
