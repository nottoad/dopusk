# ADR 0016: Panel-Configured Target Systems

- Status: Accepted
- Date: 2026-12-08

## Context

Every target system is declared in `systems[]` of the installation configuration and applied by `dopusk migrate`. Connecting another GitLab instance, GitHub App, Google Workspace domain or tailnet therefore needs a configuration change and a redeploy by the operator who owns the deployment, even when an administrator only needs to connect a system that dopusk already supports.

The configuration path must stay as it is for the systems an installation depends on. The identity provider, the SSH CA, the VPN gateway, Kubernetes and PostgreSQL take part in sign-in, break-glass access, and cluster and database administration. A mistake made in a panel must not be able to disable dopusk itself or reach these systems.

## Decision

1. **Two paths, one table.** A target system comes from the installation configuration (`target_system.source = 'config'`) or from the panel (`source = 'panel'`). Both are rows of `target_system` and are used by the same catalog, grants, snapshots and reconciliation. **The configuration wins on a code conflict:** the panel cannot create a system whose `code` is already taken, and a system that later appears in `systems[]` with the code of a panel row takes the row over.
2. **Supported types.** The panel connects `gitlab`, `github`, `google-workspace`, `tailscale` and `headscale`. `keycloak`, `ssh-ca`, `vpn`, `kubernetes` and `postgres` stay configuration-only. PostgreSQL enforces the list for rows with `source = 'panel'`.
3. **No secrets in the database.** A panel system stores the non-secret connection settings and, for each credential slot of its connector schema (`secretKeys`), a reference to a file in the worker's panel secrets directory (`panelSystems.secretsDir`). The reference is a file name that matches `^[a-z0-9][a-z0-9._-]{0,63}$`; the value is never stored, returned or logged. The worker answers a reference only with `found` or `missing`.
4. **Trust boundary.** `panelSystems.allowedHosts` of the installation configuration lists the hosts that may receive panel credentials: exact host names or `*.` suffixes with at least two labels. The same check runs twice: in the core use case before a system is saved (for every address stored in the connection) and in the worker immediately before credentials are sent (for the actual request target, which also covers the fixed API hosts of Google Workspace and Tailscale). The check accepts only HTTPS without user info, refuses IP literals in any notation (which covers loopback, link-local, cloud metadata and private addresses), single-label names such as `localhost` and names under `.localhost`, matches a host exactly or at a label boundary of a `*.` suffix, and fails closed: an empty list allows no host. Enabling panel systems requires both `secretsDir` and a non-empty `allowedHosts`. When `panelSystems.enabled` is `false`, the panel use cases refuse to create, change or enable a system; disabling stays available.
5. **Lifecycle.** A panel system starts as `draft`. The existing connection check (`check_connection`) tests the draft and records `last_checked_at` and `last_check_ok`. Only a system whose last check succeeded is enabled, with the ceiling `off` or `observe`. Changing the connection, scope or credential references returns the system to `draft` and discards the check result. A later failed check is recorded and leaves an enabled system enabled; only an administrator disables it. A system is disabled, never deleted, so catalog history stays valid.
6. **`enforce` only through configuration.** The database accepts only `off` and `observe` for a panel system. Automatic enforcement keeps requiring a configuration change.
7. **Audit and rollback.** Creating, changing, enabling and disabling a panel system record one `audit_event` with the `before` and `after` snapshots of the non-secret fields in the same transaction. A change is rolled back by entering the `before` values again; a connection is rolled back by disabling the system.
8. **Data model (`030_panel_systems.ts`).** `target_system` gains `source`, `panel_status` (`draft`, `enabled`, `disabled`), `reconcile_ceiling`, `panel_connection_json`, `panel_scope_json`, `panel_secret_refs_json`, `last_checked_at` and `last_check_ok`. A check constraint keeps configuration rows free of panel fields and panel rows complete and within the limits above.

## Consequences

- Administrators connect supported systems without a redeploy. The operator keeps control of the trust boundary and of which credential files exist.
- The worker reads credential files only from `panelSystems.secretsDir`, refuses symbolic links, directories and files above the size limit, and sends credentials only to allowed hosts.
- The effective ceiling of a panel system is still lowered by the global `DOPUSK_RECONCILE_CEILING` override.
- `dopusk migrate` keeps applying `systems[]` by code. When a configured system later uses the code of a panel row, the migration updates the name and connector type of that row; moving the row to `source = 'config'` and clearing its panel fields belongs to the configuration wiring of the panel. A clash with a configuration-only type stops the migration at the check constraint.
