---
title: "Not a single admin is left"
description: "Regain administrator access when nobody holds the dopusk admin role."
---

## Symptoms

- Nobody can access **Users and roles**, **Settings**, **Catalog management**, or other **Administration** pages in dopusk.
- The last admin left the company, lost their IdP account, was offboarded/blocked externally, or a fresh/cleared database has zero `admin` rows in `auth_user`.

The web panel blocks removing the role from or blocking the last active admin, so this state occurs when an admin loses external sign-in access or after database recovery / realm changes.

## Steps

### 1. Inspect existing users via CLI

Run `dopusk admin list` inside an `api` pod:

```sh
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin list
```

The output prints `role<TAB>email<TAB>login<TAB>active|banned` for every row in `auth_user`.

### 2. Assign the `admin` role

#### Case A: At least one user exists in `dopusk admin list`

1. If the chosen person was offboarded (`person.status = 'disabled'` / `banned`), reactivate them first (see [mistaken-offboarding.md](./mistaken-offboarding.md)):
   ```sh
   kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin reactivate <login>
   ```
2. Grant the `admin` role to an active user's email:
   ```sh
   kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin set-role <email> admin
   ```
   This updates `auth_user.role` to `admin` and records `role.granted` and `cli.command` in `audit_event`. Because dopusk checks roles on every request without caching roles in cookies, the new role takes effect immediately.

#### Case B: `dopusk admin list` prints `No users found.`

1. Verify `bootstrapAdmin` (`DOPUSK_BOOTSTRAP_ADMIN`) in Helm values is set to the verified email address of the person who will be the first admin.
2. Have that person open the panel and click **Sign in with SSO**. While zero `admin` rows exist in `auth_user`, `DOPUSK_BOOTSTRAP_ADMIN` admits that verified email regardless of the registration mode (admin setting **Sign-in**) and grants `admin`.
3. Alternatively, if another user signs in first under the `domain` or `open` registration mode, run `dopusk admin set-role <email> admin` (Case A).

### 3. Assign a second admin and update Keycloak protection

1. Sign in to dopusk as the restored admin, open **Users and roles**, and assign a **second admin** (**Make admin**).
2. Add every new `admin` account to `dopusk-users-deny-protected` in Keycloak per [admin-role-change.md](./admin-role-change.md) and [ADR-0002](../adr/0002-keycloak-service-client.md#4-fgap-v2-scope-permissions-admin-permissions-decisionstrategy-unanimous).
3. If the previous admin left the organization, ensure their account is offboarded on their **People** card (**Offboard person**).

## Expected result

- `dopusk admin list` shows at least two `active` users with role `admin`.
- Admins can open **Users and roles** and **Settings** in the web panel.
- Every active dopusk admin is protected in Keycloak `dopusk-users-deny-protected`.
