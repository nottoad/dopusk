---
title: "dopusk is unavailable"
description: "What keeps working while dopusk is down, and how to handle urgent requests and bring the service back."
---

## Symptoms

- The web panel fails to load or returns HTTP `502` / `503`.
- `GET /readyz` on `api` returns `503` or times out.
- `dopusk-api` or `dopusk-worker` pods are crashing, pending, or unreachable (`DopuskWorkerDown` / `DopuskExpiryScheduleStale` alerts fire when `worker` stops or its expiry schedule stalls).
- Requests cannot be submitted or approved in the panel, and scheduled revocations or reconciliation runs do not execute.

Active access in Keycloak and GitLab keeps working because dopusk is not on the sign-in or authorization path of target systems.

## Steps

### 1. Check service and dependency health

```sh
kubectl -n dopusk get pods,jobs
kubectl -n dopusk logs deploy/dopusk-api --tail=100
kubectl -n dopusk logs deploy/dopusk-worker --tail=100
curl -fsS https://dopusk.example.com/readyz
```

If `GET /readyz` fails, verify the PostgreSQL cluster, Keycloak IdP reachability (for `api` sign-in), and Kubernetes Secrets (`dopusk-api-secrets`, `dopusk-worker-secrets`).

### 2. Handle urgent access requests manually

While dopusk is down, grant urgent access directly in the target systems only after obtaining owner approval through your incident or approval channel (record who requested, who approved, and the intended expiry):

1. **Keycloak**: in the target realm, open **Users** -> select the user -> **Groups** -> **Join Group** and add them to the target group.
2. **GitLab**: open the target group or project -> **Manage -> Members** -> **Invite members** with the required access level and optional expiration date.
3. **After dopusk recovers**:
   - If the access item is in `observe` mode, wait for the next snapshot and reconciliation run (`Reconciliation -> Drift`), then click **Accept** on the `extra` drift item to create an imported access record (or submit and approve a request with the intended expiry and let it converge).
   - If the access item is in `enforce` mode, submit and approve the request in dopusk before the next reconciliation run (or temporarily set `reconcileCeiling: "observe"` via `DOPUSK_RECONCILE_CEILING=observe`) so `enforce` does not remove the manually granted membership.

### 3. Handle urgent revocations and offboardings manually

Do not wait for dopusk recovery to revoke compromised or leaving employee access:

1. **Keycloak**: open the target realm -> **Users** -> select the user -> set **Enabled** to `OFF` -> **Save**, then open **Sessions** and click **Sign out all sessions** (or remove the user from specific groups).
2. **GitLab**: open **Admin -> Overview -> Users** -> find the user -> **Block** (or remove the user from specific groups/projects).
3. **After dopusk recovers**: open the person's card under **People** and run **Offboard person** (or open the specific grant and click **Revoke**) so dopusk blocks sign-in, records the revocation in `audit_event`, and keeps target state aligned.

### 4. Verify recovery

```sh
kubectl -n dopusk rollout status deploy/dopusk-api deploy/dopusk-worker
curl -fsS https://dopusk.example.com/readyz
```

In the web panel, open **Systems**, run **Test connection** and **Refresh snapshot** for each system, and verify queued tasks drain.

## Expected result

- `GET /readyz` returns HTTP `200`.
- `dopusk-api` and `dopusk-worker` pods are `Ready`.
- Urgent manual grants are recorded in dopusk (accepted or requested) and urgent manual offboardings/revocations are executed in dopusk.
