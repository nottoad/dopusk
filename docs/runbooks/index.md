---
title: "Runbooks"
description: "Procedures for incidents, recovery and security maintenance in dopusk."
---

Operational procedures for incidents, recovery, and security maintenance in dopusk.

## Requirements

The PostgreSQL 18 database is external to the dopusk Helm chart; backups and recovery are operated by the installation (for example, through its PostgreSQL operator, see [Installing dopusk](../INSTALL.md#1-database)):

- **Daily database backups**: take automated backups of the dopusk database at least once every 24 hours.
- **Logical backups**: use `pg_dump --no-unlogged-table-data` to preserve table definitions and omit unlogged data. VPN browser download uses the `UNLOGGED` table `vpn_profile_pickup` for sealed profile remainders awaiting pickup, service-credential rotation uses the `UNLOGGED` table `credential_pickup` for sealed tokens awaiting pickup, and a Yandex Managed PostgreSQL password issuance uses the `UNLOGGED` table `database_password_pickup` for the sealed password awaiting pickup. PostgreSQL omits these rows from streaming replication and empties the tables after a crash. Expect pending downloads, credential pickups and passwords awaiting pickup to be lost on failover, crash recovery, or restore from a logical backup; a holder whose pending password pickup is lost orders a new password from the active grant. Volume snapshots of the primary can contain the sealed data. [VPN design](../adr/0009-vpn-module.md#5-profile-delivery-by-email-and-browser-download) · [ADR-0022](../adr/0022-yandex-mdb-password-credentials.md) · [PostgreSQL logical backup options](https://www.postgresql.org/docs/18/app-pgdump.html)
- **Verified restore**: verify restoring from a backup at least once before production use (and after database operator or storage changes) by following [database-restore.md](./database-restore.md) — start `api` with `worker.replicas: 0` and `DOPUSK_RECONCILE_CEILING=observe`, inspect `outbox_task` and expired grants, start `worker`, review drift, and confirm no external access changes occur unintentionally.

## Scenarios

| Scenario | File | When to use |
|---|---|---|
| dopusk is unavailable | [dopusk-unavailable.md](./dopusk-unavailable.md) | Web panel or `api`/`worker` is down; handle urgent requests and revocations manually |
| Restoring the database from a backup | [database-restore.md](./database-restore.md) | Point-in-time or snapshot recovery without running stale jobs or reverting offboardings |
| Changing the sign-in realm | [realm-change.md](./realm-change.md) | Moving from a test realm to a production realm or changing the OIDC realm |
| Mistaken offboarding | [mistaken-offboarding.md](./mistaken-offboarding.md) · [Русский](../ru/runbooks/mistaken-offboarding.md) | A person was offboarded by mistake and must be reactivated; lists where the direct Keycloak roles removed by offboarding are recorded |
| Admin assigned or removed | [admin-role-change.md](./admin-role-change.md) | Updating the Keycloak targeted deny policy after changing dopusk `admin` roles |
| Service account or token compromise | [credential-compromise.md](./credential-compromise.md) · [Русский](../ru/runbooks/credential-compromise.md) | Rotating leaked or rejected connector, OIDC, or session secrets and auditing impact |
| SSH CA key compromise | [Remove trust in the compromised CA](./credential-compromise.md#compromised-ssh-certificate-authority) | Remove a stolen signing key from host trust and check certificates and sessions |
| OpenVPN CA compromise or rotation | [credential-compromise.md#compromised-or-rotating-openvpn-ca](./credential-compromise.md#compromised-or-rotating-openvpn-ca) · [Русский](../ru/runbooks/credential-compromise.md#компрометация-и-ротация-уц-openvpn) | Update the server `ca` bundle, restart OpenVPN, rotate `worker` CA secrets, and reissue `.ovpn` profiles |
| Connector failure and queue growth | [connector-failure-queue-backlog.md](./connector-failure-queue-backlog.md) | `outbox_task` backlog grows or expired grants stay unrevoked |
| Enforce revoked extra access by mistake | [enforce-catalog-mistake.md](./enforce-catalog-mistake.md) | Reconciler in `enforce` mode removed valid access due to a catalog or import mistake |
| Not a single admin is left | [no-admins-left.md](./no-admins-left.md) | Nobody with the `admin` role can sign in or reach administrative pages |
| Emails do not arrive | [emails-do-not-arrive.md](./emails-do-not-arrive.md) | Participants get no service emails, `dopusk_notifications_failed_total{channel="email"}` grows |

## Emergency CLI reference

Commands run inside an `api` pod (see [Installing dopusk](../INSTALL.md#emergency-commands)) and write events to `audit_event`:

```sh
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin list
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin set-role <email> <admin|user>
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin reactivate <login>
```

## Key metrics and overrides

- `dopusk_outbox_oldest_pending_age_seconds` — age in seconds of the oldest unfinished `outbox_task` (exported by `worker`; `DopuskWorkerDown` alerts if `worker` is unreachable or this series disappears).
- `dopusk_expired_grants_unrevoked` — count of `active` or `revoking` grants past `expires_at` (exported by `worker`).
- `dopusk_worker_schedule_last_success_timestamp_seconds` — Unix timestamp in seconds of the last successful run of each `worker` schedule (`schedule="grants.expire"` feeds `DopuskExpiryScheduleStale`).
- `dopusk_secret_expiry_days` — days remaining until `secretExpiresAt` (or GitLab token expiry); `dopusk_secret_expiry_date_missing` is `1` when the date is unset.
- `dopusk_open_drift` — open drift items per target system and `kind` (`DopuskNewDrift` warns on growth; `DopuskOpenDriftRemaining` is `info` while drift remains open).
- `dopusk_notifications_sent_total`, `dopusk_notifications_failed_total` — delivered and failed notifications by `event`, `channel` and `adapter`; email is `channel="email"`, `adapter="smtp"`.
- `DOPUSK_RECONCILE_CEILING=observe|off` — emergency global reconciliation override (`reconcileCeiling` in Helm values). Lowers every system's effective ceiling without editing each system entry. Both settings close expired grants locally and leave target-system membership in place. `off` also disables reconciliation.
