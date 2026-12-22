---
title: "ADR-0001: better-auth OIDC/Hooks and pg-boss Transactional Enqueue"
sidebarTitle: "ADR-0001: Auth and transactional outbox"
description: "How the API signs people in with better-auth over OIDC and enqueues pg-boss jobs in the same transaction as state changes."
---

- **Status:** Accepted
- **Date:** 2026-11-29
- **Verified versions:** `better-auth@1.7.26`, `pg-boss@12.38.0`, `kysely@0.29.7`, `pg@8.23.1`, `elysia@1.4.30`, `typescript@7.0.2`, `bun@1.4.4`, PostgreSQL `18.6`, Keycloak `26.8.2`

## Context

`dopusk api` needs OIDC sign-in, session management, role enforcement (`admin` / `user`), and transactional background job enqueueing in PostgreSQL without storing IdP tokens, allowing password login, or drifting from the domain transaction model:

1. `better-auth` must map its tables onto `auth_user`, `auth_session`, `auth_account`, and `auth_verification`, expose `person_id` and `locale`, reject unpermitted sign-ins before writing user/account rows, disable implicit email linking, keep all IdP token/password columns `NULL` (`CHECK (num_nonnulls(access_token, refresh_token, id_token, password) = 0)`), and block mutating `admin` plugin routes so custom Kysely transactions handle role and ban changes with audit logging.
2. `api` must enqueue `pg-boss` jobs inside the same Kysely database transaction as state and audit writes (`boss.send(..., { db })`) without running `pg-boss` maintenance, schedules, or migrations inside `api`.

## Decision

1. **Table mapping and custom user fields:** Map all four `better-auth` tables and snake_case columns explicitly via `modelName` and `fields`. Add `person_id` (`bigint`, passed as `string` across the full 64-bit range because `pg` returns `bigint` as `string` and `Number(...)` loses precision above `Number.MAX_SAFE_INTEGER`) and `locale` (`ru` | `en`) via `additionalFields` and `databaseHooks.user.create.before` (reading `Accept-Language`).
2. **Sign-in gating and no implicit linking:** Disable email/password sign-in (`emailAndPassword: { enabled: false }`) and implicit/manual account linking (`accountLinking: { enabled: false, disableImplicitLinking: true }`). Perform all registration-mode, domain, and disabled-person checks in `user.validateUserInfo` (which executes before `createUser` / `createAccount`) and gate `person.email` matching strictly on `emailVerified === true`. Keep `databaseHooks.session.create.before` as defense in depth.
3. **Zero stored IdP tokens:** Set `updateAccountOnSignIn: false` and clear `accessToken`, `refreshToken`, `idToken`, `accessTokenExpiresAt`, `refreshTokenExpiresAt`, and `password` to `null` in `databaseHooks.account.create.before` and `databaseHooks.account.update.before`.
4. **Disabled plugin routes and custom role routes:** Disable mutating `admin` plugin routes in `disabledPaths` using the normalized `/admin/` prefix (`/admin/create-user`, `/admin/update-user`, `/admin/remove-user`, `/admin/set-user-password`, `/admin/set-role`, `/admin/ban-user`, `/admin/unban-user`, `/admin/impersonate-user`, `/admin/stop-impersonating`, `/admin/revoke-user-session`, `/admin/revoke-user-sessions`). Also disable `/admin/list-users`, `/admin/list-user-sessions`, `/list-sessions`, `/revoke-session`, `/revoke-sessions`, `/revoke-other-sessions`, `/link-social`, `/unlink-account`, and `/update-user`. Keep cookie role caching disabled so custom transactional role and block endpoints take effect on the next request. Block sign-in marks the user as banned, deletes that user's database sessions and writes the audit event in one transaction, so a new sign-in is required after unblocking. `better-auth` inserts a session after `databaseHooks.session.create.before` has returned, so the adapter runs that insert in a short transaction that holds `FOR SHARE` on the `auth_user` row and checks the block again: a concurrent block either waits and deletes the new session, or the insert is refused with `sign_in_blocked`.
5. **Enqueue-only `PgBoss` in `api`:** Instantiate `apiBoss` with its own `connectionString` (`migrate: false, createSchema: false, supervise: false, schedule: false, registerInstance: false`), attach `apiBoss.on("error", ...)` before `await apiBoss.start()`, call `await apiBoss.stop()` on shutdown, and enqueue inside Kysely transactions via `apiBoss.send(name, data, { db: fromKysely(trx) })`. Do not share Kysely's `appPool` via `db: fromKysely(appDb)` because `pg-boss` cache misses and insert-error handling query `this.db` while `trx` holds a connection.
6. **Least-privilege `pgboss` grants:** Have `dopusk migrate` create the `pgboss` schema/queues and grant `USAGE` on schema `pgboss`, `SELECT, INSERT, UPDATE, DELETE` on all tables in `pgboss`, and `USAGE` on all sequences in `pgboss` to `dopusk_app`.
7. **Fixed session deadline and client address:** Set `session.disableSessionRefresh: true` so session reads keep the expiry set at sign-in from `auth.sessionLifetime`. The handler that forwards requests to `better-auth` removes any incoming `x-dopusk-client-ip` and sets it only when `extractClientIp` resolves an address. `advanced.ipAddress.ipAddressHeaders` makes `better-auth` read that header alone, for its rate limits and for the address it records on a session. `better-auth` reduces an IPv6 address to its `/64` for both, while a sign-in link records the full address.

## Consequences

- Rejected first-time OIDC logins leave no orphaned `auth_user` or `auth_account` rows, and `auth_account` satisfies the zero-secret `CHECK` constraint across both initial and repeat sign-ins.
- Mutating `admin` plugin routes return `404`, while role grants, revocations, and sign-in blocks commit atomically with `audit_event` records.
- `api` creates a dedicated `pg.Pool` for `apiBoss` (default `max: 10`) alongside `appPool` and keeps two lightweight `Manager` timers (`queueCacheInterval` 60s read-only refresh and `wipInterval` 2s in-memory no-op) with no DDL, supervision, or scheduling; PostgreSQL `max_connections` sizing must account for both pools per `api` replica.
- Using `pg` under TypeScript `strict: true` requires `@types/pg` in dependencies.
- The resulting schema matches `packages/db/schema.dump.sql` and is documented in [`docs/ARCHITECTURE.md`](../ARCHITECTURE.md).
