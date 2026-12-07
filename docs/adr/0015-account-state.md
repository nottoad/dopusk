# ADR 0015: Account Enabled State in Reconciliation and Drift

- Status: Accepted
- Date: 2026-12-07

## Context

Previously, dopusk only updated `external_account.disabled_at` when its own offboarding `disable_account` or reactivation `enable_account` tasks ran, and surfaced external state only as `account.sourceState` badges attached to existing entitlement drift items. That left two blind spots:

1. An offboarded person whose account is re-enabled outside dopusk (while holding no entitlement drift) produced no signal in **Reconciliation**.
2. An active person whose account is disabled manually in an external system had no dedicated drift row unless they happened to hold another open entitlement mismatch.

## Decision

dopusk acts as the source of truth for the enabled state of linked external accounts as well as group memberships:

1. **Data model (`024_drift_account_state.ts`):** `drift_event.entitlement_id` becomes nullable, `kind` adds `'account'` alongside `'extra' | 'missing' | 'object'`, a partial unique index enforces at most one unresolved `'account'` drift row per `external_account_id`, and `reconcile_run` adds `account_found`.
2. **Observation after snapshot:** In systems whose effective reconciliation ceiling is not `off` and whose connector reports `attrs.enabled` for accounts (excluding `derived` account directories such as VPN and Kubernetes), reconciliation compares each linked account's snapshot `enabled` boolean against `person.status === "disabled"`:
   - Non-disabled person + `enabled: false` opens an `account` drift row (`actualEnabled: false, expectedEnabled: true`).
   - Disabled person + `enabled: true` opens an `account` drift row (`actualEnabled: true, expectedEnabled: false`).
   - Subsequent matching snapshots close the open row with resolution `disappeared`.
   - Protected accounts (`connection.protectedAccounts`, active dopusk admins), bots, token accounts, excluded import accounts (`connection.import.excludeAccounts`), unlinked accounts, and accounts with queued or post-snapshot `enable_account` / `disable_account` tasks are skipped.
3. **Phased enforcement:**
   - Phase 1 (current): reconciliation does not enqueue automatic `enable_account` or `disable_account` jobs yet (manual actions only), while `effectiveMode` on `account` drift items reflects the system ceiling (`systemCeiling(...)`). Administrators can trigger `enable_account` or `disable_account` manually via `POST /api/drift/:id/enforce` (available in any mode, including `observe`), guarded by `403 own_account`, `409 protected_account`, and `409 account_action_not_supported`. Drift-triggered `disable_account` (`payload.driftEventId`) bypasses the offboarding `disabled_at !== null` short-circuit so a manually re-enabled account is disabled again in the target system.
   - Follow-up PRs add dedicated Reconciliation UI controls, automatic `enforce` handling, and reactivation/auto-link rules.

## Consequences

- `DriftItem.entitlement` is optional in the API contract; `DriftItem.system` is always populated so consumers (web UI, MCP, API clients) do not have to dereference `entitlement.system`.
- Notifications (`drift.detected`) and Prometheus metrics include `account` drift counts.
- Once automatic enforcement is introduced, disabling an account directly in a target system for an active person in dopusk will be reverted by dopusk; operators must offboard or disable the person in dopusk.
