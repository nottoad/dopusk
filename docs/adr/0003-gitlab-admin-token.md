---
title: "ADR-0003: GitLab Admin Token Policy and Scope Guards"
sidebarTitle: "ADR-0003: GitLab admin token"
description: "How the worker uses a GitLab admin token for memberships and accounts, and the guards that limit its scope."
---

- **Status:** Accepted
- **Date:** 2026-11-30

## Context

The dopusk `worker` process manages GitLab group/project memberships (`grant`, `revoke`, `listMembers`) and provisions, blocks or unblocks GitLab user accounts (`ensureAccount`, `disableAccount`, `enableAccount`). Creating a user with an OIDC identity (`POST /api/v4/users`), blocking a user (`POST /api/v4/users/:id/block`) and unblocking a user (`POST /api/v4/users/:id/unblock`) require instance-wide GitLab administrator privileges. Unlike Keycloak 26.8.2 Fine-Grained Admin Permissions v2 (`docs/adr/0002-keycloak-service-client.md`), GitLab personal access tokens cannot restrict user creation or blocking to a subset of groups.

## Decision

1. **Dedicated administrator account:** Issue the GitLab personal access token for a dedicated administrator service account (for example, `dopusk-admin`), never a human user account.
2. **Token scopes:** Grant `api` scope, plus `admin_mode` when GitLab Admin Mode is enabled.
3. **1-year lifetime and rotation:** Set token expiry to at most **1 year**. Rotate the token before expiry or immediately upon suspected compromise. Monitor expiry via `secretExpiresAt` configuration and `check()` (`tokenExpiresAt`); `worker` emits 30-day and 7-day expiry alerts.
4. **Secret isolation:** Store the token in the installation's secret manager (for example, Vault via External Secrets) and inject it via environment variable **only** into `worker`. Never store it in PostgreSQL, never expose it to `api`, and redact it from logs, errors, and audit records.
5. **Protected accounts:** `disableAccount` and `enableAccount` refuse `root`, the token account (resolved via `GET /user`, failing closed on errors), and `systems[].connection.protectedAccounts`. dopusk also protects active administrators from account disabling and enabling. Reconciliation, `grant`, and `revoke` can change ordinary membership for configured protected accounts and administrators, while `root` and the token account remain protected from membership changes. Disabled or banned administrators may be offboarded.
6. **Defense-in-depth scope guards:** Configure `connection.scope.groups`, `connection.scope.projects`, and `connection.scope.usernamePrefix` during initial verification against a live GitLab instance so out-of-scope membership mutations, user creations, and user blocks and unblocks (when `login` is known, or before `POST /users/:id/block` and `POST /users/:id/unblock` after loading the user) fail before issuing any mutating HTTP request.
7. **Audit trail:** Successful `ensure_account` (including `resend_invite`), `disable_account` and `enable_account` executions record an append-only `audit_event` (`connector.service_account`) via `audit()` without the token value.
8. **No user deletion and no redirects:** `disableAccount` only blocks users (determined idempotently by reading `state` before calling `/block`) and never deletes them. `enableAccount` unblocks users through `POST /api/v4/users/:id/unblock` only from the `blocked` state, reports `active` as already done, and refuses `ldap_blocked` and `banned` users with a permanent error and no unblock request; HTTP requests use `redirect: "manual"` so credentials are never forwarded across redirects.
