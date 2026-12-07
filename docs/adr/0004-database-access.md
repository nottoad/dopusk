# ADR-0004: Database Access Through Group Roles

- **Status:** Accepted
- **Date:** 2026-12-03

## Context

Database administrators define object privileges and authentication. dopusk tracks approved access and its expiry, reuses the existing job queue and snapshot, and applies access without handling credentials for the people who use the database.

## Decision

- **Cluster-wide roles.** The PostgreSQL target represents one cluster. Access items map to existing `NOLOGIN` group roles named in the installation's allowlist. dopusk manages direct membership with `INHERIT TRUE, SET FALSE`. The installation defines the privileges of each group role. Start with read-only roles.
- **Personal identities.** dopusk creates a role named after the person's lowercase login, with a null password and a management comment. A matching unmarked role is adopted only when the installation explicitly enables adoption. The installation authenticates clients directly to the target and maps their identities to database logins.
- **Dedicated connector role.** The worker alone receives the target connection URL. PostgreSQL 16 or newer allows a non-superuser connector with `CREATEROLE`, `ADMIN OPTION` on the listed groups and membership in `pg_signal_backend`. The group grants to the connector use `INHERIT FALSE, SET FALSE`. The connector protects its own role, refuses to grant or disable configured protected accounts and privileged roles, and can revoke its own grants to those accounts.
- **Revocation and disablement.** The connector removes its own membership and checks for remaining grantors. An outside grant leaves a permanent error for the administrator to resolve. Offboarding disables sign-in with `NOLOGIN` and terminates sessions, preserving the role and its audit history.
- **Just-in-time sign-in.** JIT accounts start at `NOLOGIN`, keep the same role, and enable sign-in when a grant adds access. The last revoke disables sign-in and terminates sessions. The connector serializes membership and sign-in changes on the account and commits the disabled state before terminating sessions. JIT reuses the existing durations in days and the worker's expiry jobs. The personal-account mode allows sign-in until offboarding.

## Consequences

- Database clients connect directly using the installation's authentication. AWS RDS IAM setup uses membership in `rds_iam` configured in `accountRoles` and a matching IAM policy controlled by the installation. Authentication-only roles do not count as access grants. Yandex Managed PostgreSQL requires a separate integration through the provider API.
- PostgreSQL has no expiry on role memberships. The expiry sweep and the worker bound revocation delay while healthy. An unavailable worker leaves the grant effective until processing resumes.
- The role allowlist applies at cluster scope. The connection check can report ordinary write permissions only in the database to which the worker connects. Administrators define and verify these roles across the cluster.
- The application schema, task types and snapshot types stay the same.
