---
title: "ADR-0002: Keycloak Service Client Permissions (FGAP v2)"
sidebarTitle: "ADR-0002: Keycloak service client"
description: "The fine-grained admin permissions the worker's Keycloak service client needs, and the accepted residual risk."
---

- **Status:** Accepted; reset-password on unprotected accounts — accepted residual risk (owner, 2026-11-29)
- **Date:** 2026-11-29

## Context

The dopusk `worker` process manages Keycloak groups, group role mappings, group membership, and user accounts (`ensureAccount`, `disableAccount`, `enableAccount`, `logout`; enabling an account needs the same `Users:manage` right as disabling it) using an OIDC confidential service client (`client_credentials`). Only `worker` holds the client secret; `api` never calls Keycloak Admin REST APIs.

The recipe also grants the service client `Users:map-roles`, the right that removing roles mapped directly to a user needs. When `connection.directRoles.mode` is `remove` (default), grant revocation in `worker` removes direct assignments of the revoked catalog item's roles (except the realm default role and `connection.directRoles.keep`) and the connection check verifies the right; see [ADOPTION.md §4 (Keycloak)](../ADOPTION.md#keycloak).

Keycloak is pinned to **26.8.2** (`quay.io/keycloak/keycloak:26.8.2@sha256:7e66a96e4739239070aeaf72e4c5decf0f7f682cfc725b9f7ea2b336eaba38b3`) with Fine-Grained Admin Permissions v2 (`adminPermissionsEnabled: true`).

## Decision

Configure the service client with minimal privileges via Keycloak 26.8.2 FGAP v2 (`admin-permissions` resource server) plus explicit negative overrides on protected accounts and privileged roles, following steps 1–4 in order.

### 1. Enable FGAP v2 and Harden the Target Realm

1. Enable **Admin permissions** on the target realm (`Realm settings -> General -> Admin permissions = ON`, i.e., `adminPermissionsEnabled: true`). This creates the built-in `admin-permissions` resource-server client with `decisionStrategy: UNANIMOUS`.
2. Disable self-registration (`registrationAllowed: false`).
3. Configure Realm User Profile (`users/profile`): set `email` attribute `permissions.edit = ["admin"]` (read-only for end users, editable only by admins/connector).
4. Configure the SMTP server so `PUT /users/{id}/execute-actions-email` (`UPDATE_PASSWORD`) delivers onboarding password-setup emails.

### 2. Service Client & Token Configuration

Create a confidential OIDC client (e.g. `dopusk-connector`) in the target realm:

- `standardFlowEnabled`: `false`
- `directAccessGrantsEnabled`: `false`
- `serviceAccountsEnabled`: `true`
- `fullScopeAllowed`: `false`
- **Default Client Scopes:** add the built-in `kc-admin-api` scope (provides `oidc-admin-api-audience-mapper` so access tokens include the `/admin/realms/<realm>` audience; without `kc-admin-api`, all Admin REST API requests return `401 Unauthorized` in Keycloak 26.8.2).
- **Client role on `service-account-<clientId>`:** assign **only** `realm-management:view-realm` to both the service account user's role mappings and the client's `scope-mappings` (`Roles` in FGAP v2 only defines `map-role`, `map-role-client-scope`, `map-role-composite` and has no `view` scope; `view-realm` enables read-only `GET /roles` and `GET /` realm metadata checks without granting any mutations). Do not assign `manage-*`, `view-users`, `view-clients`, `query-*`, or `realm-admin`. Any other `realm-management` role overrides every deny permission below, so `bun run keycloak:setup` refuses before its first write (exit 2, `--dry-run` marks the step `refuse`) while the service account's effective role mappings — composites and groups included — or its effective token scope (default and optional client scopes) hold one; the operator removes it.

### 3. FGAP v2 Policies (`admin-permissions`)

Create the **User** policies first, targeting `service-account-<clientId>` (`Client` policies do not authorize service-account tokens in Keycloak 26.8.2 FGAP v2):

| Order | Policy name | Type | Logic | Target |
|---|---|---|---|---|
| 1 | `dopusk-allow-service-account` | `user` | `POSITIVE` | `service-account-<clientId>` |
| 2 | `dopusk-deny-service-account` | `user` | `NEGATIVE` | `service-account-<clientId>` |

### 4. FGAP v2 Scope Permissions (`admin-permissions`, `decisionStrategy: UNANIMOUS`)

After creating both policies above, create the following scope permissions in this order. The denies come first, so a setup that stops halfway leaves no new allow without them:

| Order | Permission | Resource type | Resources | Scopes | Policy |
|---|---|---|---|---|---|
| 1 | `dopusk-groups-deny-privileged` | `Groups` | Groups holding forbidden roles, configured groups and descendants | `manage`, `manage-membership` | `dopusk-deny-service-account` |
| 2 | `dopusk-users-deny-protected` | `Users` | Configured users and holders of forbidden roles, directly or through groups | `manage`, `reset-password` (safeguard), `map-roles`, `impersonate`, `delegate` | `dopusk-deny-service-account` |
| 3 | `dopusk-roles-deny-forbidden` | `Roles` | Transitive closure of all `realm-management` client role IDs, privileged realm roles, and all realm/client composite roles including any of them | `map-role` | `dopusk-deny-service-account` |
| 4 | `dopusk-users-allow` | `Users` | All (`Users`) | `view`, `manage`, `manage-group-membership`, `map-roles` | `dopusk-allow-service-account` |
| 5 | `dopusk-groups-allow` | `Groups` | All (`Groups`) | `view`, `manage`, `view-members`, `manage-membership` | `dopusk-allow-service-account` |
| 6 | `dopusk-roles-allow` | `Roles` | All (`Roles`) | `map-role` | `dopusk-allow-service-account` |
| 7 | `dopusk-clients-view` | `Clients` | All (`Clients`) | `view` | `dopusk-allow-service-account` |

Notes on specific permissions:

- **Protected accounts and membership:** `view` and `manage-group-membership` remain allowed. The deny scopes protect account operations; group membership is independently denied on privileged groups. The connector checks effective realm-management roles before account disabling, account enabling or password emails, and checks group roles, including parent groups and forbidden composites, before changing membership; inability to read role information fails the operation. It identifies its own service account through Keycloak, marks it in the snapshot and refuses its membership changes.
- **Protected-account `reset-password`:** included in `dopusk-users-deny-protected` as a defense-in-depth safeguard; it is not independently exercised because `Users:manage` deny already causes `UserPermissionsV2.canResetPassword` to return `403` via fallback to `canManage`.
- **Selecting forbidden realm roles and composite closure:** built-in `admin`, `create-realm`, and `manage-realm` roles exist only in the `master` realm. In the target application realm, add every custom realm role that grants administrative or elevated privileges (in the test fixture, `realm-admin-custom`), plus all `realm-management` client roles. Because FGAP v2 `map-role` checks only the directly mapped role ID without traversing composite children at evaluation time, a composite role wrapping a custom forbidden realm role (such as `realm-admin-custom`) returned `204` unless included in the deny list (whereas a composite wrapping `realm-management:realm-admin` returned `403`). Therefore, `bun run keycloak:setup` (`setupKeycloakPermissions` in `apps/cli/src/keycloak-setup/setup-permissions.ts`) computes the transitive closure across all realm and client composite roles and places every directly forbidden role and every composite role (at any nesting depth) that includes one into `dopusk-roles-deny-forbidden`. The denial depends on this setup-time closure: any new or modified composite role created after setup requires re-running permission setup (see Residual Risks #3).
- **Updating protected users and groups:** setup reads Keycloak role holders and groups, including descendants, and unions them with required `protectedUsernames` and optional `protectedGroups`. It cannot read the dopusk database: dopusk administrators must be listed explicitly for FGAP, while dopusk itself protects active administrators from account operations. These targets are static; re-run setup after role, group membership, or administrator changes.

### 5. Verifying the Result

Whether `bun run keycloak:setup` succeeded is decided by what the service client can do after the run, not by the configuration it wrote. After every real run (full or `--protect-only`; `--dry-run` writes nothing and skips it) the command reads the client secret of the service client through the Admin API, signs in with `client_credentials` (the secret stays in memory and never reaches the output) and sends probes (`apps/cli/src/keycloak-setup/verify-permissions.ts`):

- **Allowed, must succeed:** create a group (`201`), create a disabled account (`201`), add the account to the group and remove it (`204`), pass the role-mapping permission check on the probe account (`POST /users/{id}/role-mappings/realm` with `[]`, `204`); read each configured protected user and pass the group membership permission check. `--protect-only` does not write the allow permissions, so it expects `204` from the role-mapping check only while `dopusk-users-allow` grants `map-roles`, and `403` otherwise.
- **Denied, must get `403`:** for every configured protected account — change, disable, end the sessions, reset the password, send required actions, map roles (`POST /users/{id}/role-mappings/realm` with `[]`); add or remove a disposable probe account from each privileged group; change the realm, change the service client, create a client, create an identity provider; map each role of the forbidden closure (permission 3 above) to the probe group and to the probe account.

The setup runs against the real realm, so a probe must change nothing even when Keycloak wrongly lets it through. Each denied call is one that Keycloak 26.8.2 rejects after its permission check or that writes nothing new: an invalid email, an empty password, an unknown required action, an empty role list (`[]`), an unknown group or client, the current realm setting, the current client ID, a duplicate client ID, an unknown identity provider type. The same account calls on the unprotected probe account return `200`, `204`, `400` or `404`, which shows that a `403` on a protected account comes from its protection. A real sign-out (`POST /users/{id}/logout`) cannot be undone, so ending the sessions is probed through a call that needs the same `Users:manage` (revoking the consent of an unknown client). Forbidden role mappings go to the disposable probe group and probe account only. The service client deletes the probe group and account at the end; if it cannot, the administrator does.

The command exits `0` only when every probe gets its expected status. Otherwise it exits `3` and marks the failed probes `FAIL`: the configuration is written, but the service client is not restricted as this ADR requires. The known misconfigurations are still refused before the first write (exit `2`) with a direct message: an extra `realm-management` role (step 2), and for `--protect-only` a `dopusk-deny-service-account` policy that targets another client or whose logic is not `NEGATIVE`.

### 6. Role Allowlist vs Denylist

- **Chosen approach:** FGAP v2 **denylist** (`dopusk-roles-allow` on all `Roles` + `dopusk-roles-deny-forbidden` on all `realm-management` client roles, privileged realm roles, and their composite closure) as defense in depth in Keycloak, combined with two catalog checks that run before any Keycloak call, when an entitlement is created or edited (and when a group is imported):
  - **By name:** the connector `/schema` denylist (`connection.forbiddenRoles` on top of the built-in names). It sees only the names in the request, not the contents of a role, and applies at once.
  - **By snapshot, for composite roles:** at each snapshot the connector reads the contents of every composite role and marks `forbidden` each role that is forbidden by name or contains a forbidden role at any depth. The catalog rejects a role marked this way.
  - **Canonical role names:** Keycloak keeps spaces around a role or client name, while dopusk stores and grants the trimmed name, so roles that differ only by those spaces are one role for dopusk. One function of the connector `/schema` (`canonicalRoleName`) gives that canonical name. The connector applies it when it builds the snapshot: roles that share a canonical name become one snapshot role, marked `forbidden` if any of them is, and the roles of a group are listed by their canonical names. The `externalRef` schema applies it to every role and client name, and both checks compare only canonical names: the check by name, and the snapshot check, which takes the `externalRef` after that schema on create, edit, import preview and import apply. A role whose canonical name is the name of a forbidden role is forbidden, so a benign role padded with spaces next to a forbidden role of the same name is rejected. Letter case is kept: Keycloak on PostgreSQL resolves role names case-sensitively, so `Admin` and `admin` are two roles.
- **Why not a mandatory FGAP allowlist:** an FGAP allowlist (`resources: [allowed role IDs]` on `dopusk-roles-allow`) requires manual FGAP edits whenever a new application role is added in Keycloak. If a specific installation wants an allowlist, it can restrict `dopusk-roles-allow` to specific role IDs without changing connector code.

## Residual Risks

1. **Unprotected account operations inseparable from `Users:manage`:** `PUT /users/{id}` (used for `enabled: false` during offboarding and for `enabled: true` when a disabled person is reactivated) and `POST /users/{id}/logout` require `Users:manage`. FGAP v2 does not separate other user-management actions from `Users:manage`, so the service client can also:
   - change the email of an unprotected account and send `execute-actions-email` to the new address,
   - edit any attribute on an unprotected account,
   - delete an unprotected account (`DELETE /users/{id}`), and
   - remove credentials from an unprotected account (`DELETE /users/{id}/credentials/{credId}`).
   - Mitigations: `dopusk-users-deny-protected` on dopusk admins and break-glass accounts, read-only user-profile `email` for end users, secret isolated to `worker`, audit logging on all operations, and expiry warnings on the client secret.
2. **Group deletion inseparable from `Groups:manage`:** `Groups:manage` permits `DELETE /groups/{id}` on any group in the realm, including groups created outside dopusk. Mitigations: secret isolated to `worker`, audit logging on all operations, and `observe` reconciliation ceiling before `enforce`.
3. **Composite roles created or modified after permission setup:** `dopusk-roles-deny-forbidden` stores a static snapshot of role IDs from the transitive closure computed at setup time. If an administrator creates a new realm or client composite role (or adds a forbidden role to an existing composite) after setup, the service client can assign that wrapper to a group or an unprotected user (`204`) until setup is re-run. Mitigations: avoid including privileged roles in composite roles, re-run permission setup (`bun run keycloak:setup`) after any role-hierarchy change. Every real run, `--protect-only` included, probes each role of the current closure against both the probe group and the probe account and exits `3` while the service client can map one; on a test realm `bun run verify:connectors` verifies it as well. The catalog checks of section 6 narrow this window but do not close it:
   - The check by name (connector `/schema`, `connection.forbiddenRoles`) cannot see that a composite contains a forbidden role.
   - The snapshot check works from the last snapshot. After a role hierarchy change it takes effect with the next successful snapshot refresh; until then only the names are checked. `snapshot.interval` (15 minutes by default) is how often a refresh is scheduled, not a bound on this delay: a refresh that waits in the queue, fails or cannot reach Keycloak pushes the protection later. A composite created or changed after the last snapshot, and a realm that has no snapshot yet, are not caught, and an entitlement saved earlier is not checked again until it is edited.
   - So the FGAP deny list stays the guard that holds in Keycloak itself, and keeping it current after every role hierarchy change remains the operator's duty.
4. **Direct role mapping inseparable from role removal (`Users:map-roles`):** Keycloak FGAP v2 does not split role removal from role assignment on `Users` and does not restrict which roles `Users:map-roles` covers. With `Users:map-roles` on `dopusk-users-allow`, a compromised service client can directly assign or remove any non-forbidden role on any unprotected account, including the realm's default role (`default-roles-<realm>`). It could already grant any non-forbidden role to an unprotected user through a group; the new surface is direct role assignment and removal. Mitigations: `dopusk-users-deny-protected` denies `map-roles` on protected accounts, `dopusk-roles-deny-forbidden` denies `map-role` on privileged roles and their composite closure, and the secret stays in `worker`. With the default `connection.directRoles.mode: remove`, re-run the full `dopusk keycloak-setup` after upgrading; until then the connection check reports `users_map_roles` as missing. An installation that does not want the right sets `mode: ignore`, which silences that check. `ignore` does not change what `keycloak-setup` writes: a full run always grants `Users:map-roles`, so such an installation removes the `map-roles` scope from `dopusk-users-allow` after each full run. `--protect-only` leaves the scopes of that permission as they are and passes with or without it.

## Known Limitation: `reset-password` on Unprotected Users in Keycloak 26.8.2

> **Owner decision status: ACCEPTED (2026-11-29)** — reset-password on unprotected accounts is an accepted residual risk on Keycloak 26.8.2 alongside `Users:manage` risks, to be revisited on a newer Keycloak release.

### Observed behavior and root cause

Testing and inspecting `UserPermissionsV2.class` and `FGAPPolicyEvaluator.class` in `quay.io/keycloak/keycloak:26.8.2@sha256:7e66a96e4739239070aeaf72e4c5decf0f7f682cfc725b9f7ea2b336eaba38b3` showed:

1. **Without a realm-wide `reset-password` permission on `Users`:**
   - `UserPermissionsV2.canResetPassword(user)` invokes `FineGrainedAdminPermissionEvaluator.hasPermission(UserModelRecord, context, "reset-password", () -> canManage(user))`.
   - When no `reset-password` permission is evaluated, it falls back to `canManage(user)`, so `PUT /admin/realms/{realm}/users/{unprotectedId}/reset-password` returns **`204 No Content`** (even though `execute-actions-email` works with `Users:manage` and does not need `reset-password`).
2. **With a realm-wide `reset-password` permission on `Users`:**
   - Adding a `ScopePermission` on `resourceType: "Users"` (no specific user IDs) with `scopes: ["reset-password"]` that evaluates to `DENY` for the service client — tested with both `NEGATIVE` user policy (`dopusk-deny-service-account`) and a `POSITIVE` policy for another principal (`realm-admin` role or another user) — causes **all per-user endpoints** on unprotected users to fail with **`403 Forbidden`**:
     - `GET /users/{id}` -> `403`
     - `PUT /users/{id}` (disable/update) -> `403`
     - `POST /users/{id}/logout` -> `403`
     - `PUT /users/{id}/groups/{groupId}` -> `403`
     - `PUT /users/{id}/reset-password` -> `403`
     - (`POST /users` still returns `201` because `model == null` bypasses `evaluateResourceTypePolicies`.)
   - **Code cause:** `FGAPPolicyEvaluator.evaluateResourceTypePolicies` calls `policyStore.findByResource(server, resourceTypeResource, policyConsumer)` without filtering `ScopePermission`s by the requested scope (`ScopePolicyProvider` logs `"Scope policy ... evaluating using parent class"`), while the `admin-permissions` resource server is hardcoded to `decisionStrategy: UNANIMOUS` (`PUT /authz/resource-server` with `AFFIRMATIVE` returns `400 Not supported for this client`). Any `DENY` on `Users` blocks all per-user scopes.
3. **Per-user `resources: [userId]` permissions work as expected:**
   - `DefaultPolicyEvaluator.evaluateResourcePolicies` filters by scope, so `dopusk-users-deny-protected` (`resources: [protectedUserIds]`) returns **`403 Forbidden`** on `PUT /users/{protectedId}/reset-password` (and all other scopes on protected accounts) without affecting unprotected users.

### Version probe (Option B, keeping pin at 26.8.2)

Checked `quay.io/api/v1/repository/keycloak/keycloak/tag` and `docker buildx imagetools inspect quay.io/keycloak/keycloak:latest` on 2026-11-29:

| Keycloak version | Tag / digest status | Unprotected `reset-password` (no realm-wide deny) | Realm-wide `reset-password` deny impact on `GET/PUT /users/{id}` |
|---|---|---|---|
| `26.8.2` (pinned) | Current `latest` and `26.8` (`sha256:7e66a96e...a38b3`) | `204` (falls back to `Users:manage`) | Breaks with `403` (`FGAPPolicyEvaluator.evaluateResourceTypePolicies`) |
| Newer `26.8.x` / `27.x` | None published on `quay.io/keycloak/keycloak` as of 2026-11-29 | N/A | N/A |

## Limitations

- **Server version check on `/admin/serverinfo`:** Keycloak 26.8.2 omits `systemInfo` (including `systemInfo.version`) from `GET /admin/serverinfo` responses for a realm service client without `master`-realm administrative privileges. Because no other endpoint exposes the server version to this service client, `KeycloakConnector.check()` cannot verify that the target server is at least `26.8.2` and emits a `"version unknown"` warning whenever `systemInfo.version` is absent (operators verify the version during installation/upgrade).

## Verification

- `scripts/keycloak-setup` runs `startKeycloakFixture()` against `quay.io/keycloak/keycloak:26.8.2@sha256:7e66a96e4739239070aeaf72e4c5decf0f7f682cfc725b9f7ea2b336eaba38b3` in testcontainers:
  - `fixture.test.ts` verifies realm hardening, group creation, realm and client role assignment on groups and ordinary accounts (including direct role removal), membership management, account creation (`UPDATE_PASSWORD`) and disabling + logout, and all expected denials (including forbidden roles and composites on users, and protected-account role mapping). `keycloak-setup.test.ts` calls the `keycloakSetup` entry of `apps/cli/src/keycloak-setup/command.ts` (what `dopusk keycloak-setup` and `bun run keycloak:setup` run) on a bare realm: the refusals for a service account with an extra `realm-management` role (mapped, through a group, or in an optional client scope) and for `--protect-only` on a deny policy of another client or with `POSITIVE` logic, the probes of a clean run (including `map roles` on the probe and protected accounts and forbidden roles on accounts), exit `3` when a probe finds a forbidden role the service client may map, and that the probes change nothing even when the service client holds `realm-admin`. `bun run test` and CI run this directory with the other backend tests.
  - `kc:check-perms` uses disabled fictional accounts with the `dopusk-verify-` prefix. It verifies ordinary membership succeeds, privileged group membership is denied, account modifications and protected-account role mapping (with an empty role list) are denied, and forbidden role mappings on both groups and accounts are denied. On the configured unprotected account it assigns and removes each benign composite role, and refuses to run while the account already holds one; forbidden mappings go to an account it creates and deletes.
  - On an external test realm the probe runs as part of `bun run verify:connectors` (`INSTALL.md`, "Verifying the connectors"; test realm only, without the reset-password probe of an unprotected account).
  - Positive `PUT /users/{id}/execute-actions-email` SMTP delivery against `mailpit:1025` is not asserted in the standalone container fixture (no `mailpit` host) and is covered on the local stand and in the Keycloak connector integration test.
