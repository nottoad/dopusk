---
title: "ADR-0005: Google Workspace Service Account"
description: "How the worker reads directory users and groups and manages Google Group memberships through a dedicated service account."
---

- **Status:** Accepted
- **Date:** 2026-12-03

## Context

Google Workspace can supply sign-in, directory users and Google Groups for access.
The worker reads directory users and groups and adds or removes direct user
memberships through the Admin SDK Directory API. Account creation, suspension
and deletion stay with the installation's Google Workspace administrators.

## Decision

1. **Direct service account by default.** Assign a dedicated Google Cloud service account
   a custom Google Workspace admin role for reading users and groups and managing group
   memberships. This keeps impersonation disabled. Google excludes Super Admin
   from the roles assignable to a service account.
   [Assign specific admin roles](https://knowledge.workspace.google.com/admin/users/assign-specific-admin-roles)
2. **Domain-wide delegation when required.** Use a dedicated Workspace user with the
   same custom role and set its address in `connection.delegatedAdmin`. Use a Super
   Admin interactively to authorize the client ID and scopes in the Admin console.
   The worker refuses a configured delegated account with Super Admin privileges
   when checking the connection and before membership writes. Domain-wide delegation
   permits a compromised service account key to impersonate users across the domain
   within the authorized scopes, regardless of the account configured in dopusk.
   [Service account security practices](https://docs.cloud.google.com/iam/docs/best-practices-service-accounts)
3. **Three Directory API scopes.** Use only the following for the connector.
   [Directory API scopes](https://developers.google.com/workspace/admin/directory/v1/guides/authorizing)

   - `https://www.googleapis.com/auth/admin.directory.user.readonly`
   - `https://www.googleapis.com/auth/admin.directory.group.readonly`
   - `https://www.googleapis.com/auth/admin.directory.group.member`

4. **Group scope and protection.** Set an explicit `connection.scope.groups` for the
   pilot. `connection.forbiddenGroups` excludes primary addresses and aliases. The
   worker refuses membership changes for Workspace administrators, owners of the
   target group, the delegated account and configured protected accounts. A snapshot
   must confirm direct membership before automatic enforcement. Nested groups and
   whole-customer members block automatic enforcement because they can still confer access
   after a direct member is removed. External direct members are visible as extra access
   when the catalog has no grant. Member import leaves them unlinked.
5. **Worker-only key and rotation.** Store the service account JSON in the installation's
   secret store and expose it to the worker through `serviceAccountKeyEnv`. Use a separate
   OAuth client for sign-in. Schedule rotation at least every 90 days and track the next
   expiry or rotation deadline in `secretExpiresAt`. Rotate immediately on suspected
   compromise. Replace the JSON and restart the worker. After a successful connection
   check, disable and retire the previous key. A cached Google access token can remain
   valid after its signing key is deleted. Account disablement is the immediate way to
   revoke a compromised service account's access.
   [Service account key rotation](https://docs.cloud.google.com/iam/docs/key-rotation)

## Consequences

The application can manage direct memberships without user-management scopes.
Group changes made after the last successful snapshot take effect in reconciliation
after the next refresh. Google Workspace controls any downstream SAML or SCIM
propagation. Installation steps and the credential reference are in
[Installing dopusk](../INSTALL.md#google-workspace).
