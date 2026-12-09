---
title: "ADR-0015: Account Enabled State in Reconciliation and Drift"
sidebarTitle: "ADR-0015: Account state"
description: "How reconciliation and drift track whether linked external accounts are enabled or disabled."
---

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
3. **Enforcement and ceiling semantics:**
   - **Mode selection:** account state uses the system's effective reconciliation ceiling (`min(systems[].reconcileCeiling, DOPUSK_RECONCILE_CEILING)`). Per-entitlement modes do not apply because an account belongs to the system rather than a single catalog item.
   - **Automatic enforcement under `enforce`:** for every open `account` drift row whose connector supports the required capability (`enableAccount` / `disableAccount`), where no `enable_account` / `disable_account` task is queued or finished after the snapshot, and where `last_error` is not set for the unchanged observation:
     - **A2 (active/pending person, externally disabled account):** reconciliation enqueues `enable_account` with `payload.driftEventId` and `requestedBy: null` and records a `drift.enforce_enqueued` (`mode: "automatic"`) audit event.
     - **B2 (disabled person, externally enabled account):** reconciliation enqueues `disable_account` with `payload.driftEventId` and `requestedBy: null` and records a `drift.enforce_enqueued` (`mode: "automatic"`) audit event.
     - The worker re-checks the effective system ceiling for automatic tasks (`requestedBy === null`) before mutating the external system and logs `drift.enforce_skipped` if the ceiling was lowered (for example via `DOPUSK_RECONCILE_CEILING=observe`).
   - **Under `observe` (including global `DOPUSK_RECONCILE_CEILING=observe` overriding system `enforce`):** reconciliation opens and tracks `account` drift rows but enqueues zero automatic account-state tasks.
   - **Manual actions:** administrators can trigger `enable_account` or `disable_account` manually via `POST /api/drift/:id/enforce` in any mode (including `observe`), guarded by `403 own_account`, `409 protected_account`, and `409 account_action_not_supported`. Drift-triggered `disable_account` (`payload.driftEventId`) bypasses the offboarding `disabled_at !== null` short-circuit so a manually re-enabled account is disabled again in the target system.
   - **Completion and retry suppression:** on worker success (`changed` or `already`), the drift row closes with `resolution = "enforced"` (`resolved_at = now`), records a `drift.resolved` audit event, and sends a `drift.account_enabled` or `drift.account_disabled` notification. On permanent failure or exhausted retries, the worker records `drift_event.last_error` and sends a `drift.account_failed` notification; automatic enforcement pauses until the observed account state changes or an administrator retries manually (which clears `last_error`).
4. **Deleted external accounts:**
   - **Visibility and manual unlink:** linked accounts absent from both `kind = 'account'` and `kind = 'membership'` rows in a system's latest account-directory snapshot (`accountDirectory !== "derived"` with at least one account snapshot row) are flagged `missingInSnapshot: true` on `GET /api/people/:id` (and `sourceState: "not_in_system"` on drift rows). Administrators can manually unlink such accounts on non-identity systems via `DELETE /api/admin/external-accounts/:id/link` (`method: "manual_missing"` in audit), allowing subsequent `sync_grant` runs to enqueue `ensure_account` on capable connectors or the next snapshot to link a recreated account. In-snapshot non-manual links remain forbidden (`409 account_link_not_manual`), and `auth.identitySystem` remains fail-closed (`403 identity_system_manual_link`).
   - **Automatic restore under `enforce` (`systems[].reconcileRestoreDeletedAccounts`, default `true`):** on non-identity systems under effective `enforce` whose connector supports `ensureAccount` (with `connection.createAccounts !== false`, `accountDirectory !== "derived"`, and an account snapshot present), reconciliation atomically unlinks stale missing accounts of active non-merged people holding at least one active grant on an `enforce` entitlement (skipping active admins, `protectedAccounts`, `import.excludeAccounts`, `disabled_at IS NOT NULL`, and accounts with in-flight or post-snapshot `ensure_account` / `enable_account` / `disable_account` tasks or post-snapshot `created_at`), closes open drift rows on that `external_account_id` as `disappeared`, clears stale `account_missing` `last_error` on their active grants' missing drift, writes `external_account.unlinked` (`actor: system`, `method: "reconcile_deleted_restore"`), and lets `observeDrift` + `enqueueEnforceTasks` restore the account and memberships via `sync_grant` → `ensure_account`. Under `observe`, `DOPUSK_RECONCILE_CEILING=observe`, `reconcileRestoreDeletedAccounts: false`, or `auth.identitySystem`, zero auto-unlinks or restores run.

## Consequences

- `DriftItem.entitlement` is optional in the API contract; `DriftItem.system` is always populated so consumers (web UI, MCP, API clients) do not have to dereference `entitlement.system`.
- Notifications (`drift.detected`, `drift.account_enabled`, `drift.account_disabled`, `drift.account_failed`) and Prometheus metrics cover account-state drift and enforcement.
- Under `enforce`, disabling an account directly in a target system while the person remains active in dopusk is reverted by dopusk on the next reconciliation run (within `snapshot.interval`). Emergency lockouts must use dopusk offboarding rather than disabling the account directly in the target system.
- Systems without an account enabled boolean in snapshots (PostgreSQL, Tailscale/Headscale) are not covered by account-state drift, and deleted accounts in `auth.identitySystem` or on systems with `reconcileRestoreDeletedAccounts: false` / without `ensureAccount` are not recreated automatically.
