import { type Kysely, sql } from "kysely";

async function setOutboxConstraints<T>(
  db: Kysely<T>,
  includeRemoveAccountAccess: boolean,
): Promise<void> {
  const systemOperations = includeRemoveAccountAccess
    ? sql`'refresh_snapshot', 'check_connection', 'remove_account_access'`
    : sql`'refresh_snapshot', 'check_connection'`;

  await sql`
    ALTER TABLE outbox_task
      DROP CONSTRAINT outbox_task_operation_check,
      DROP CONSTRAINT outbox_task_check,
      ADD CONSTRAINT outbox_task_operation_check CHECK (operation IN (
        'sync_grant', 'issue_vpn_profile',
        'ensure_account', 'disable_account', 'issue_ssh_certificate', 'enable_account',
        'apply_entitlement',
        ${systemOperations}, 'notify', 'resolve_drift'
      )),
      ADD CONSTRAINT outbox_task_check CHECK (
        (operation IN ('sync_grant', 'issue_vpn_profile')
          AND num_nonnulls(grant_id) = 1
          AND num_nonnulls(person_id, system_id, entitlement_id, notification_id, drift_event_id) = 0)
        OR (operation IN ('ensure_account', 'disable_account', 'issue_ssh_certificate', 'enable_account')
          AND num_nonnulls(person_id, system_id) = 2
          AND num_nonnulls(grant_id, entitlement_id, notification_id, drift_event_id) = 0)
        OR (operation = 'apply_entitlement'
          AND num_nonnulls(entitlement_id) = 1
          AND num_nonnulls(grant_id, person_id, system_id, notification_id, drift_event_id) = 0)
        OR (operation IN (${systemOperations})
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
}

export async function down<T>(db: Kysely<T>): Promise<void> {
  await sql`DELETE FROM outbox_task WHERE operation = 'remove_account_access'`.execute(db);
  await setOutboxConstraints(db, false);
}
