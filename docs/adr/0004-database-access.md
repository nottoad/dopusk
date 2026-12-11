---
title: "ADR-0004: Database Access Through Group Roles"
sidebarTitle: "ADR-0004: Database access"
description: "How dopusk grants PostgreSQL access through group roles that database administrators define, without handling database credentials."
---

- **Status:** Accepted
- **Date:** 2026-12-03

## Context

Database administrators define object privileges and authentication. dopusk tracks approved access and its expiry, reuses the existing job queue and snapshot, and applies access without handling credentials for the people who use the database.

## Decision

- **Cluster-wide roles.** The PostgreSQL target represents one cluster. Access items map to existing `NOLOGIN` group roles named in the installation's allowlist. dopusk manages direct membership with `INHERIT TRUE, SET FALSE`. The installation defines the privileges of each group role. Start with read-only roles.
- **Personal identities.** dopusk creates a role named after the person's lowercase login, with a null password and a management comment. Yandex Managed PostgreSQL is the exception: an IAM user must be named with the IAM subject ID of the person, so with `connection.auth.provider: yandex_mdb` the name is the ID from a protected attribute of the sign-in system snapshot, in exact case, never the login. Without a usable ID, or when the ID or a same-named cluster user belongs to someone else, creation fails before any cluster or link change. An account stored under another name is not granted or re-enabled again, while revocation and disabling use the stored name. A matching unmarked role is adopted only when the installation explicitly enables adoption; a Yandex user that does not use IAM authentication is never adopted. The installation authenticates clients directly to the target and maps their identities to database logins.
- **Dedicated connector role.** The worker alone receives the target connection URL. PostgreSQL 16 or newer allows a non-superuser connector with `CREATEROLE`, `ADMIN OPTION` on the listed groups and membership in `pg_signal_backend`. The group grants to the connector use `INHERIT FALSE, SET FALSE`. When `connection.auth.provider` is `aws_rds_iam`, the worker generates 15-minute AWS SigV4 `rds-db:connect` auth tokens via `awsAccessKeyIdEnv`, `awsSecretAccessKeyEnv`, and optional `awsSessionTokenEnv` and refreshes them before expiry through the driver's password callback. When `connection.auth.provider` is `yandex_mdb`, the worker signs PS256 JWTs from the worker-only Yandex Cloud service account authorized key JSON (`yandexSaKeyJsonEnv`), exchanges them for cached IAM tokens, manages cluster users, `grants`, and `login` flags through the Yandex Managed Service for PostgreSQL v1 REST API and async Operations API, and uses the PostgreSQL SQL connection (`urlEnv`, with password or IAM token when passwordless) for catalog checks, advisory serialization locks, and session termination (`pg_signal_backend`). The connector protects its own role, refuses to grant or disable configured protected accounts and privileged roles, and can revoke its own grants to those accounts.
- **Revocation and disablement.** The connector removes its own membership and checks for remaining grantors. An outside grant leaves a permanent error for the administrator to resolve. Offboarding disables sign-in with `NOLOGIN` and terminates sessions, preserving the role and its audit history.
- **Just-in-time sign-in.** JIT accounts start at `NOLOGIN`, keep the same role, and enable sign-in when a grant adds access. The last revoke disables sign-in and terminates sessions. The connector serializes membership and sign-in changes on the account and commits the disabled state before terminating sessions. JIT reuses the existing durations in days and the worker's expiry jobs. The personal-account mode allows sign-in until offboarding.

## Consequences

- Database clients connect directly using the installation's authentication. AWS RDS IAM setup uses `connection.auth` (`provider: aws_rds_iam`, `region`, optional `endpoint`), worker-only AWS credentials (`awsAccessKeyIdEnv`, `awsSecretAccessKeyEnv`, optional `awsSessionTokenEnv`), membership in `rds_iam` configured in `accountRoles`, and matching `rds-db:connect` IAM policies controlled by the installation for both the worker and database users (with live AWS cluster acceptance verified at installation time). Authentication-only roles do not count as access grants. Yandex Managed PostgreSQL setup uses `connection.auth` (`provider: yandex_mdb`, `clusterId`, optional HTTPS `iamEndpoint`, `mdbEndpoint`, and `operationEndpoint`) with worker-only `yandexSaKeyJsonEnv` and `urlEnv`; without `provider: yandex_mdb`, detecting `mdb_admin` keeps reporting `postgres_provider_connector_required`. Live Yandex Managed PostgreSQL cluster acceptance is verified at installation time.
- PostgreSQL has no expiry on role memberships. The expiry sweep and the worker bound revocation delay while healthy. An unavailable worker leaves the grant effective until processing resumes.
- The role allowlist applies at cluster scope. The connection check can report ordinary write permissions only in the database to which the worker connects. Administrators define and verify these roles across the cluster.
- The application schema, task types and snapshot types stay the same.
