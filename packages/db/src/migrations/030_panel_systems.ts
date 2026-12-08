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
        )
      ) IS TRUE)
  `.execute(db);
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`DELETE FROM target_system WHERE source = 'panel'`.execute(db);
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
