---
title: "Reconciler in enforce revoked extra access because of a catalog mistake"
sidebarTitle: "Catalog mistake in enforce"
description: "Restore access that the reconciler removed in enforce mode after a catalog or import mistake, and fix the catalog."
---

## Symptoms

- `DopuskNewDrift` (`warning` on growth of `dopusk_open_drift`) or `DopuskOpenDriftRemaining` (`info` while unresolved drift remains) fired prior to or after switching a resource to `enforce`.
- Valid group or project memberships in Keycloak or GitLab disappeared after a reconciliation run.
- **Reconciliation -> Closed** shows `extra` drift items with resolution `enforced` (`removed by reconciliation`), or **Audit log** records `drift.resolved` entries with reason `reconcile_enforced` (`removed by reconciliation`).
- Cause: an access item was set to `enforce` before all valid holders were imported, or its external object/role mapping in the catalog was wrong.

## Steps

### 1. Switch the access item to `observe` immediately

1. Open **Catalog management**, locate the affected access item, and click **Edit**.
2. Change **Reconciliation mode** from **Enforce** to **Observe** (or **Off**) and save.
3. If multiple access items in a system are affected, lower `systems[].reconcileCeiling` to `observe` in Helm values (or set `reconcileCeiling: "observe"` for `DOPUSK_RECONCILE_CEILING=observe` globally) and deploy.

### 2. Identify everyone whose access was removed

Check **Reconciliation -> Closed** in the panel (filter by system and access item), or query PostgreSQL for recently enforced `extra` drift events:

```sql
SELECT
  d.id AS drift_id,
  d.detected_at,
  d.resolved_at,
  s.code AS system_code,
  e.code AS entitlement_code,
  e.name AS entitlement_name,
  ea.external_id,
  ea.login AS account_login,
  p.login AS person_login
FROM drift_event d
JOIN entitlement e ON e.id = d.entitlement_id
JOIN target_system s ON s.id = e.system_id
JOIN external_account ea ON ea.id = d.external_account_id
LEFT JOIN person p ON p.id = ea.person_id
WHERE d.kind = 'extra'
  AND d.resolution = 'enforced'
ORDER BY d.resolved_at DESC
LIMIT 100;
```

### 3. Fix the catalog mistake

1. If the catalog `external_ref` (group path, project path, roles, or GitLab access level) was wrong, update it in **Catalog management -> Edit** and wait for `apply_entitlement` to succeed (**Applied**).
2. If members were missing from dopusk because member import was not run yet, open **Catalog management -> Import groups / Import members** after restoring/verifying any remaining members, or proceed to step 4.

### 4. Restore access for affected people

Choose one of two paths:

- **Through dopusk requests (standard path)**:
  1. In **Catalog**, submit requests (**Request for someone else**) for the affected people and approve them.
  2. `worker` executes `sync_grant` and restores their membership in Keycloak or GitLab with active `access_grant` records.
- **If access was already restored manually in the target system**:
  1. Open **Systems** and click **Refresh snapshot** (Wait for snapshot and reconciliation in `observe` mode).
  2. Open **Reconciliation -> Drift**: each manually restored membership appears as `extra`.
  3. Click **Accept** (`Accept and create access`) on each item. This creates an `access_grant` with `origin = 'import'` and default duration, and closes the drift item. Note: an admin cannot **Accept** drift on their own account — a second admin must accept it.

### 5. Keep in `observe` before re-enabling `enforce`

Run at least one full snapshot and reconciliation cycle in `observe` mode and confirm **Reconciliation -> Drift** shows `No drift` (zero unexpected `extra` or `missing` items) before switching the access item back to `enforce`.

## Expected result

- The affected access item's effective reconciliation mode is **Observe** (no further automatic removals).
- The catalog resource definition and `access_grant` records match the intended holders.
- All affected people have their access restored in Keycloak/GitLab and active grants in dopusk.
