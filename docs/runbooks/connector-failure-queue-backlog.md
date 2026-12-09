---
title: "Connector failure and job queue growth"
description: "Find out why requests stay in Granting or Revoking while the job queue grows, and recover."
---

## Symptoms

- Monitoring alerts fire on `dopusk_outbox_oldest_pending_age_seconds` (`DopuskOutboxBacklogStale`), `dopusk_expired_grants_unrevoked > 0` (`DopuskExpiredGrantsUnrevoked`), `DopuskWorkerDown` (`worker` unreachable or absent from scrapes), or `DopuskExpiryScheduleStale` (`grants.expire` has not succeeded for over 15 minutes).
- Requests stay in **Granting**, revocations stay in **Revoking**, offboarding steps fail, or **Not granted** / **Not revoked** notifications arrive.
- **Systems** shows **Not connected** or stale `snapshotAt`.

## Steps

### 1. Check `worker`, metrics, and system connections

```sh
kubectl -n dopusk get pods
kubectl -n dopusk logs deploy/dopusk-worker --tail=200
```

In the web panel, open **Systems** and run **Test connection** on each system:

- `401` / `authentication` failure (`secret.rejected`): the connector secret expired or was revoked — follow [credential-compromise.md](./credential-compromise.md) to rotate it.
- Network timeout / DNS / `5xx`: check `networkPolicy.worker.egress`, DNS, and target system (Keycloak / GitLab) availability.
- `403` / missing permission (`system_denied`): verify Keycloak FGAP v2 permissions ([ADR-0002](../adr/0002-keycloak-service-client.md)) or GitLab token scopes (`api`, `admin_mode`) and `connection.scope`.

### 2. Inspect the outbox queue and unrevoked expired grants

Check the oldest `queued` and `failed` tasks in PostgreSQL:

```sql
SELECT
  t.id,
  t.operation,
  t.status,
  t.attempts,
  t.created_at,
  t.last_error,
  t.grant_id,
  t.person_id,
  t.system_id
FROM outbox_task t
WHERE t.status IN ('queued', 'failed')
ORDER BY t.status, t.created_at
LIMIT 50;
```

List grants past their expiry that have not transitioned to `revoked`:

```sql
SELECT
  g.id AS grant_id,
  p.login,
  s.code AS system_code,
  e.code AS entitlement_code,
  g.status,
  g.expires_at,
  g.revoke_reason
FROM access_grant g
JOIN person p ON p.id = g.person_id
JOIN entitlement e ON e.id = g.entitlement_id
JOIN target_system s ON s.id = e.system_id
WHERE g.status IN ('active', 'revoking')
  AND g.expires_at IS NOT NULL
  AND g.expires_at <= now()
ORDER BY g.expires_at, g.id;
```

### 3. Mitigate prolonged outages for expired grants or offboardings

If the connector or `worker` cannot be restored quickly and expired grants or offboardings must take effect immediately:

1. Use the `access_grant` query output above to remove the person from the corresponding Keycloak group or GitLab group/project manually (and disable/block offboarded accounts if `disable_account` tasks are failing).
2. Leave the grants in `revoking` in dopusk: `sync_grant` is idempotent (`already` when membership is already absent), so once `worker` recovers and retries, it transitions them cleanly to `revoked`.

### 4. Recover and retry failed operations

Once the target system, network, or secret is restored and **Systems -> Test connection** reports **Connected**:

1. **Queued tasks** (`status = 'queued'`): `worker` retries automatically with exponential backoff (`outbox.retryDelay` to `outbox.retryDelayMax`) up to `outbox.retryLimit` (default `10`).
2. **Failed or stuck grants** (`status = 'failed'` or `status = 'revoking'`): open the request or person card and click **Retry** (`POST /api/grants/:id/retry`). For a failed grant that should not be granted, click **Close item** (`POST /api/grants/:id/close`) to transition it to `revoking` and ensure removal in the target system.
3. **Failed offboarding steps**: open the person's **Offboarding** tab and click **Retry N failed** (`POST /api/people/:id/offboard/retry`).
4. **Failed catalog applies**: open the resource in **Catalog management** and retry apply (`POST /api/admin/entitlements/:id/apply`).

### 5. Verify queue and metrics clear

Confirm `dopusk_outbox_oldest_pending_age_seconds` returns to baseline and `dopusk_expired_grants_unrevoked` reaches `0` (via Prometheus or `worker` metrics on port `9464`), and re-run the two SQL queries to confirm no backlog remains.

## Expected result

- **Systems -> Test connection** is **Connected** for all systems.
- `outbox_task` has no unexpected `queued` or `failed` backlog.
- `dopusk_expired_grants_unrevoked` is `0` and all expired grants have `status = 'revoked'`.
