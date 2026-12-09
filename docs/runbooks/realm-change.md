---
title: "Changing the sign-in realm"
description: "Switch dopusk to another Keycloak realm without breaking sign-in or linking the wrong identities."
---

## Symptoms

- dopusk must switch to a different Keycloak realm (for example, cutting over from a test realm to the production realm) or to a recreated realm where user `sub` identifiers changed.

Users in a new realm have different `sub` values (`auth_account.account_id` and `external_account.external_id`). Reusing `auth_*` rows from the old realm blocks sign-in or links to wrong identities.

## Steps

Choose **Option A (Seamless overlap without deleting `auth_*` rows)** when moving users to a new realm or OIDC provider where users keep the same trusted email address (preserves `admin` roles, `locale`, `theme`, and active sessions). Choose **Option B** when switching from a test realm to a production realm with zero leftover test-realm rows. Choose **Option C** when keeping catalog, people, and grant data while replacing the sign-in realm at once by clearing `auth_*` tables.

### Option A: Seamless overlap without deleting `auth_*` rows (recommended for provider migration)

1. Keep the existing provider entry in `auth.providers[]` with its original `id` unchanged. Add the new realm or provider as a second entry in `auth.providers[]` with a distinct `id` and `emailTrust: claim` (if the new provider emits `email_verified: true`) or `emailTrust: always`. Provide the new provider's `clientSecretEnv` and allow its endpoints in `networkPolicy.api.additionalIdps`.
   If also cutting over a `keycloak` system in `systems[]`, keep `reconcileCeiling: "observe"` until the new realm snapshot is verified.
2. Deploy the updated configuration and verify `GET /readyz` returns HTTP `200`. Both providers appear on the sign-in page.
3. Have users sign in through the new provider during the migration window. For each existing user whose trusted email matches `auth_user.email`, dopusk links a second `auth_account` row for the new `provider_id` and records `auth_account.linked` in the audit log, preserving their role, locale, theme, and active sessions.
4. Once users have signed in through the new provider, remove the old provider from `auth.providers[]` (keeping the new provider's `id` unchanged).
   Note: `auth_account` rows for the removed provider remain in PostgreSQL, and `api` logs a startup warning about unconfigured provider IDs. This does not affect users who already linked the new provider. If a user missed the overlap window and cannot sign in, either temporarily restore the old provider entry or delete only that user's stale `auth_account` row and let them re-link via the new provider.
5. If switching the Keycloak `systems[]` target as well, update `systems[]` (`connection.baseUrl`, `connection.realm`, `connection.clientId`, `secretExpiresAt`) and `DOPUSK_KEYCLOAK_CLIENT_SECRET`, run **Systems -> Test connection** and **Refresh snapshot**, and review stale `external_account` rows in **Reconciliation** and **People -> Accounts**.

### Option B: Clean database (recommended for pilot cutover)

1. Scale `api` and `worker` to `0` replicas (or pause Argo CD sync) and recreate the PostgreSQL database. Ensure the `dopusk_app` role exists (see [Installing dopusk](../INSTALL.md#1-database)).
2. Update your Helm values and secrets:
   - `auth.providers[].issuer`, `auth.providers[].clientId`, `bootstrapAdmin`
   - `systems[]` entry for Keycloak: `connection.baseUrl`, `connection.realm`, `connection.clientId`, `secretExpiresAt`, and `reconcileCeiling: observe`
   - Secret store values for `DOPUSK_OIDC_CLIENT_SECRET` and `DOPUSK_KEYCLOAK_CLIENT_SECRET`
3. Deploy the chart (`dopusk migrate` runs automatically before `api` and `worker` start):
   ```sh
   kubectl -n dopusk rollout status deploy/dopusk-api deploy/dopusk-worker
   curl -fsS https://dopusk.example.com/readyz
   ```
4. Sign in via SSO with the `bootstrapAdmin` email to receive the first `admin` role, assign a second admin in **Users and roles**, and add both admins to `dopusk-users-deny-protected` (see [admin-role-change.md](./admin-role-change.md) and [ADR-0002](../adr/0002-keycloak-service-client.md#4-fgap-v2-scope-permissions-admin-permissions-decisionstrategy-unanimous)).

### Option C: Keep the database and clear `auth_*` tables

1. Scale `api` and `worker` to `0` so no sign-in or session writes occur during the switch:
   ```sh
   kubectl -n dopusk scale deploy/dopusk-api deploy/dopusk-worker --replicas=0
   ```
2. Update Helm values (`auth.providers[].issuer`, `auth.providers[].clientId`, `bootstrapAdmin`, and Keycloak `systems[]` connection + `secretExpiresAt`) and update `DOPUSK_OIDC_CLIENT_SECRET` and `DOPUSK_KEYCLOAK_CLIENT_SECRET` in the secret store. Keep `reconcileCeiling: "observe"` until the first snapshot against the new realm is reviewed.
3. Clear the better-auth tables in PostgreSQL in a single transaction (using `DELETE`, which works for both the schema owner and `dopusk_app`):
   ```sql
   BEGIN;
   DELETE FROM auth_verification;
   DELETE FROM auth_session;
   DELETE FROM auth_account;
   DELETE FROM auth_user;
   COMMIT;
   ```
   Verify all four tables are empty:
   ```sql
   SELECT
     (SELECT count(*) FROM auth_user) AS auth_users,
     (SELECT count(*) FROM auth_account) AS auth_accounts,
     (SELECT count(*) FROM auth_session) AS auth_sessions,
     (SELECT count(*) FROM auth_verification) AS auth_verifications;
   ```
   Note: existing `person` rows retain their `email`, so returning users match by verified email on first sign-in in the new realm. If `external_account` rows already exist for `auth.identitySystem` from the previous realm, their `external_id` still holds the old realm `sub`; review **Reconciliation** and **People -> Accounts** after refreshing the snapshot.
   If a user is denied sign-in with `account_not_linked` (because their IdP account was recreated with a new `sub` for the same email or an existing `person` already has a linked `auth_user` / `external_account`), link the new external account in **Reconciliation** or update/clear the stale `external_account` (`external_id`) and `auth_account` (`account_id`) rows holding the old `sub`.
4. Scale `api` and `worker` back up (or sync Helm/Argo CD values with `api.replicas: 2`, `worker.replicas: 1`):
   ```sh
   kubectl -n dopusk rollout status deploy/dopusk-api deploy/dopusk-worker
   curl -fsS https://dopusk.example.com/readyz
   ```
5. Sign in via SSO as `bootstrapAdmin` (`DOPUSK_BOOTSTRAP_ADMIN`) — while zero `admin` rows exist in `auth_user`, this email is admitted regardless of the registration mode and receives `admin`.
6. Assign a second admin in **Users and roles**, add both admins to `dopusk-users-deny-protected` in the new realm ([admin-role-change.md](./admin-role-change.md)), and run **Systems -> Test connection** and **Refresh snapshot**.

## Expected result

- `GET /readyz` returns HTTP `200`.
- Users sign in through the new Keycloak realm; `bootstrapAdmin` and at least one second admin exist in `dopusk admin list`.
- Both admins are listed in `dopusk-users-deny-protected` in the new realm.
- **Systems -> Test connection** is **Connected** and a snapshot from the new realm is received.
