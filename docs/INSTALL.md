---
title: "Installing dopusk"
description: "Install dopusk with Helm or Compose, set up Keycloak and connectors, secrets and notifications, and verify the installation."
---

dopusk ships as one container image, one Helm chart and one PostgreSQL database. The installation keeps its own values (in its GitOps repository) and its own secrets (in its secret store): by default the chart takes no secret value, only references to existing Secrets; `secrets.create` is an exception for a trial ([step 4](#4-secrets)).

The examples in `deploy/examples/` are the starting point:

| File | What it gives |
|---|---|
| `values.example.yaml` | Chart values with placeholders: what an installation sets. |
| `argocd-application.example.yaml` | An Argo CD Application: the chart from GHCR, the values from the repository of the installation. |
| `externalsecret.example.yaml` | Three Kubernetes Secrets, one per process, delivered by External Secrets from the secret store of the installation. |

CI renders and validates the three files together with the chart; `bun run neutral:check` keeps them free of names, addresses and secrets of a real installation.

Without Kubernetes, `deploy/compose/minimal/` runs the same three processes on one host with Docker Compose — PostgreSQL, a one-shot `migrate`, `api` and `worker` — with public URLs and client IDs in `config.yaml` and secrets in `.env`. To connect a WireGuard, AmneziaWG, or OpenVPN gateway, use `deploy/compose/minimal/compose.vpn.yaml` and `deploy/compose/minimal/config.vpn.example.yaml` (see [Connecting a VPN gateway (Compose)](#connecting-a-vpn-gateway-compose)); the Helm chart still rejects `type: vpn`. Steps [2](#2-keycloak-realm), [3](#3-gitlab-token) and [8](#8-first-sign-in) apply to both; everything else on this page describes the chart. `deploy/compose/full/README.md` adds Keycloak with a demo realm, Mailpit, Prometheus and Grafana to try everything on one host; it is a demo, not for production.

## Try it in GitHub Codespaces

To look around before installing, [open the repository in GitHub Codespaces](https://codespaces.new/Nottoad/dopusk?quickstart=1) (the button in `README.md`). On each codespace start, the dev container defined in `.devcontainer/devcontainer.json` pulls `ghcr.io/nottoad/dopusk:latest`, starts the stand and seeds the sample catalog. The tag follows the latest release from `main`. Use the test accounts and walkthrough in `README.md`.

- The first start takes several minutes: the codespace is created, `bun install` runs, the stand images are pulled and the Keycloak realm is imported. The panel opens in a new browser tab once port 3000 answers; the creation log ends with the addresses and the test accounts.
- Inside a codespace the stand answers at forwarded addresses instead of `localhost`: `https://<codespace>-3000.app.github.dev` for the panel, `-8080` for Keycloak and `-8025` for Mailpit. Sign-in, links in emails and `stand:seed` use them, and the **Ports** tab lists all three. In the Quick start steps, use them in place of `http://localhost:<port>`.
- The ports stay private: only you, signed in to GitHub, can open them. Keep them private, since the stand uses the fixture passwords.
- The codespace runs on your GitHub account and uses your Codespaces quota; the repository has no prebuilds. Stop or delete the codespace when you are done.
- To apply an updated `devcontainer.json` to an existing codespace, update the checkout and run **Codespaces: Rebuild Container** once. New dopusk releases are picked up when the codespace restarts.
- The `stand:*` commands in the codespace use the published image by default. To run your own changes, build a local image with `DOPUSK_STAND_IMAGE=dopusk:stand DOPUSK_STAND_SKIP_BUILD= bun run stand:up`.

## What you need

- **Kubernetes** with a CNI that enforces NetworkPolicy: the chart ships a NetworkPolicy per process and enables them by default. The panel is exposed over HTTPS by an Ingress or by a Gateway API `HTTPRoute` (see [Exposing the panel](#exposing-the-panel)).
- **Argo CD**, or **Helm** for a command-line install (the chart is validated with Helm 4.3.1).
- **External Secrets Operator**, or any other way to create the three Secrets the chart reads; for a trial the chart can create them from the values (step 4).
- **PostgreSQL 18**, built with ICU support (included in official packages and images and CloudNativePG images): one database and two roles (step 1).
- **Sign-in provider**: a [Keycloak realm](#2-keycloak-realm) or [Google Workspace](#google-workspace).
- **GitLab**, if used: a dedicated administrator account and a token (step 3).
- **The image and the chart** on GHCR: `ghcr.io/nottoad/dopusk` and `oci://ghcr.io/nottoad/charts/dopusk`, directly or through the registry pull-through cache of the installation (step 6). The image is published for `linux/amd64` and `linux/arm64`: one tag is a multi-architecture index, and the container runtime pulls the variant that matches the node.

## Processes and their secrets

| Process | Command | What it does | Secrets |
|---|---|---|---|
| `api` | `dopusk api` | HTTP API, OIDC and GitHub sign-in, serves the web panel | database URL of the application role, session secret, secret of the sign-in client |
| `worker` | `dopusk worker` | job queue, schedules, reconciler, notifications, calls to the connectors | database URL of the application role, secrets of the connectors, webhooks of the notification channels, SMTP password |
| `migrate` | `dopusk migrate` | migrations, queues, system rows, the first administrator; runs before install and upgrade | database URL of the schema owner |

Only `worker` holds the secrets of the connectors. `api` leaves the cluster only for sign-in: its NetworkPolicy allows egress to the database, the IdP and DNS. The emergency commands run in a pod of `api`.

### Usage statistics and outbound traffic

Usage statistics stay off until an administrator chooses **Send anonymous usage reports** in the setup wizard (**Sign-in** step), in **Settings → Usage statistics**, or from the admin reminder banner; choosing **Don’t send** creates no installation ID and sends nothing. Upgrading an existing installation through migration `042_telemetry_consent` resets any saved choice and clears the stored ID so an administrator is asked again. Once allowed, the worker sends an [anonymous usage report](./TELEMETRY.md) once a day over HTTPS to `telemetry.dopusk.dev/v1/report`. The chart's worker egress rules govern that connection. If the receiver is unreachable, the worker skips the report. To disable reporting across a Helm installation without asking in the panel, set `telemetry.enabled: false`. For deployments without the chart, set `DOPUSK_TELEMETRY=off` for the API and worker (or `telemetry.enabled: false` in the configuration file).

### Worker cloud identity

The chart creates a dedicated ServiceAccount for `worker`, named after the worker Deployment. Bind the cloud identity to that account and set any provider annotations under `worker.serviceAccount.annotations` (for example `eks.amazonaws.com/role-arn`). If the provider needs an explicit token projection, set `worker.serviceAccount.projectedToken.enabled: true`, specify its `audience`, and set `path` to an absolute file path in a dedicated directory. The token is off by default and the chart mounts it read-only in `worker` when enabled. Automatic Kubernetes API token mounting stays disabled for both `api` and `worker`.

### The secrets

| Secret | Key | Process | Content |
|---|---|---|---|
| `dopusk-api-secrets` | `DOPUSK_DATABASE_URL` | `api` | Connection string of the application role |
| | `DOPUSK_AUTH_SECRET` | `api` | Session secret: random, 32 characters or more (`openssl rand -base64 32`) |
| | `DOPUSK_OIDC_CLIENT_SECRET` | `api` | Secret of the OIDC sign-in client |
| | `DOPUSK_GITHUB_OAUTH_SECRET` | `api` | Secret of the GitHub sign-in app, when a `type: github` provider names this variable |
| `dopusk-worker-secrets` | `DOPUSK_DATABASE_URL` | `worker` | The same connection string of the application role |
| | `DOPUSK_KEYCLOAK_CLIENT_SECRET` | `worker` | Secret of the Keycloak service client |
| | `GITLAB_ADMIN_TOKEN` | `worker` | Token of the dedicated GitLab administrator account |
| | `DOPUSK_GOOGLE_WORKSPACE_KEY` | `worker` | Service account JSON for the Google Workspace connector, if configured |
| | `DOPUSK_GITHUB_KEY` | `worker` | RSA private key (PEM) of the GitHub App, if configured |
| | `DOPUSK_PG_DEV_URL` | `worker` | Connection URL for a configured PostgreSQL target (`secrets.urlEnv`) |
| | `DOPUSK_TAILSCALE_OAUTH_CLIENT_SECRET` | `worker` | OAuth client secret for the configured Tailscale tailnet |
| | `DOPUSK_HEADSCALE_API_KEY` | `worker` | API key for the configured Headscale server |
| | `DOPUSK_SENTRY_TOKEN` | `worker` | Auth token of the Sentry internal integration, if configured |
| | `DOPUSK_SSH_PROD_CA_KEY` | `worker` | Ed25519 CA private key (PEM) for a configured SSH CA (`secrets.caPrivateKeyEnv`) |
| | `DOPUSK_NOTIFY_WEBHOOK_URL` | `worker` | Incoming webhook of a messenger or webhook channel; only when a channel in `notify.channels` names this variable. Without channels the Secret needs no webhook |
| | `DOPUSK_SMTP_USER` | `worker` | Example variable name for the SMTP relay account when `notify.email.smtp.userEnv` is set and email is enabled |
| | `DOPUSK_SMTP_PASSWORD` | `worker` | Password of the SMTP relay account. Used with `notify.email.enabled`, either SMTP `user` or `userEnv`, and `secrets.worker.smtp.enabled` |
| `dopusk-migrate-secrets` | `DOPUSK_DATABASE_URL` | `migrate` | Connection string of the schema owner |

Connectors configured outside the Helm chart (`kubernetes` and `vpn` in `config.yaml`) also pass their secrets (`DOPUSK_KUBERNETES_TOKEN`, `DOPUSK_VPN_CLIENT_KEY`, and OpenVPN keys) exclusively to `worker`.

The names of the Secrets, of their keys and of the connector variables are values (`secrets.*`, `systems[].secrets`); the table shows the defaults that the examples keep. The database stores no secret.

Raw secret values are forbidden inside `systems[].connection` (keys such as `agentClientKey`, `openvpnCaKey`, `openvpnTlsCryptKey`, `presharedKey`, `tlsCryptKey`, or `passphrase` are rejected at config load); `systems[].secrets` stores only environment variable names. Only `worker` reads and requires every variable named in `systems[].secrets` — setting connector secrets in `api`'s environment triggers a startup warning, and `migrate` does not read them. For VPN gateways (including OpenVPN), see [Connecting a VPN gateway (Compose)](#connecting-a-vpn-gateway-compose) and `deploy/compose/minimal/compose.vpn.yaml`.

## Installation order

### 1. Database

Create a database and two login roles:

- the **schema owner**: owns the schema; `dopusk migrate` connects with it;
- the **application role**, named `dopusk_app`: `api` and `worker` connect with it. The name is fixed in the code.

On every run `dopusk migrate` grants the application role what it needs: read and write on the application tables, insert and read on the audit log, usage of the `pgboss` schema, read-only access to the migration tables. Create the role before the first install; a role created later receives its grants at the next upgrade.

The database is external to the chart; backups are on the side of the installation: daily, with one tested restore. `db.maxConnections` (10) sets the application pool size of each process; `api` and `worker` also open a separate `pg-boss` pool whose size is not overridden (default 10 connections in `node-postgres`). `migrate` opens both pools briefly during migrations. Budget one additional worker connection for each concurrent Yandex MDB user mutation. Keep the sum across all `api` replicas, `worker` and `migrate` under `max_connections` of the PostgreSQL server. Connect directly to PostgreSQL (or through a session-mode pooler), not a transaction-mode pooler, because `pg-boss` and advisory locks rely on session state.

Configure TLS to PostgreSQL in the `DOPUSK_DATABASE_URL` connection string via `sslmode` (for example `?sslmode=verify-full` or `?sslmode=require`). For a private CA, mount the CA certificate with `*.extraVolumes` and `*.extraVolumeMounts` and pass it either via `sslrootcert` in the connection string (`PGSSLROOTCERT`) or via `NODE_EXTRA_CA_CERTS` in `*.extraEnv`.

### 2. Keycloak realm

Keycloak 26.8.2 or newer: the service client is configured through fine-grained admin permissions v2, and 26.8.2 is the version that closes their known vulnerabilities.

**Realm settings**

1. Admin permissions: on (Realm settings, General).
2. Self-registration: off.
3. User profile: the `email` attribute is read-only for users; only administrators edit it.
4. SMTP: configured. A new account receives its password by the "set password" email of the realm; without SMTP, onboarding fails.

**Sign-in client.** A confidential client (for example `dopusk-web`) with the standard flow enabled and the redirect URI `{app.baseUrl}/api/auth/callback/keycloak`. Its ID goes to `auth.providers[].clientId`, its secret to `DOPUSK_OIDC_CLIENT_SECRET`, the issuer of the realm to `auth.providers[].issuer`.

For another OIDC issuer, set `auth.providers[].issuer`, `auth.providers[].clientId` and a stable `auth.providers[].id`. Register the exact redirect URI `{app.baseUrl}/api/auth/callback/{auth.providers[].id}` with the issuer. Keep the provider ID stable for existing installations because it is part of each stored sign-in account's identity.

To require a Google Workspace domain, set `auth.providers[].hostedDomain` to that domain. The IdP must return a verified ID token with a matching `hd` claim, compared without regard to case. dopusk also sends `hd` as a hint in the authorization request. This check runs before bootstrap and registration rules.

An OIDC entry of `auth.providers[]` requires `id`, `name`, `type: oidc`, `issuer`, `clientId`, and `clientSecretEnv`. Optional `system` connects the provider to a matching `systems[].code`: only that system is searched and updated by the provider's `sub`. Omit `system` for an OIDC issuer without a connector. `auth.identitySystem` remains the primary system used for onboarding.

Optional `emailTrust` sets whether dopusk trusts email addresses from the provider (`claim` by default):

- `claim` (default for `type: oidc`): trusts email only when the provider reports `email_verified: true`.
- `always`: treats email from the provider as verified without requiring `email_verified` (use only for trusted corporate directories such as Entra ID when the claim is omitted).
- `never`: never trusts email for `person` matching, `domain` registration, `bootstrapAdmin`, or account linking (use for public services where users choose their own email).

When a user with an existing `auth_user` signs in through a second provider whose `emailTrust` trusts the email (and the existing user's email is also verified), dopusk links the second provider account (`auth_account`) to the existing user and records `auth_account.linked` in the audit log. Keep `claim` or `always` limited to corporate identity providers: overall sign-in security depends on the weakest provider allowed to link by email.

A provider whose email is never trusted (every `type: github` provider, or an OIDC provider with `emailTrust: never`) is not linked at sign-in. The person links it from the profile instead: **My sessions** → **Connect** next to the provider, then confirm the account with the provider. The live session that started the link decides who receives the method; the address is neither trusted nor compared, and a GitHub account already linked to another user is refused with `sign_in_method_in_use`. See [Sign-in methods](./ADMIN.md#sign-in-methods).

When upgrading an existing installation, move the old single-provider fields into the list and preserve the exact former `auth.providerId` as `id` (`keycloak` was the default). Stored sign-in accounts use this ID, so changing it prevents their owners from signing in. The old fields and `DOPUSK_AUTH_ISSUER` / `DOPUSK_AUTH_CLIENT_ID` are rejected at startup. The API warns when stored sign-in accounts reference providers missing from the list.

For example, add GitLab as another OIDC provider next to Keycloak:

```yaml
auth:
  identitySystem: keycloak
  providers:
    - id: keycloak
      name: Keycloak
      type: oidc
      issuer: https://idp.example.com/realms/main
      clientId: dopusk-web
      clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET
      system: keycloak
      emailTrust: claim
    - id: gitlab
      name: GitLab
      type: oidc
      issuer: https://git.example.com
      clientId: dopusk-web
      clientSecretEnv: DOPUSK_GITLAB_OIDC_SECRET
      system: gitlab
      emailTrust: claim
```

Register `{app.baseUrl}/api/auth/callback/gitlab` with GitLab, request `openid`, `profile` and `email`, and make its secret available to API. Any SSO system exposing OIDC can be configured the same way. Add each issuer and its discovery, token, user-info and JWKS endpoints to API egress; in Helm use `networkPolicy.api.additionalIdps` for further destinations.

**Requiring a token claim to sign in.** Any `type: oidc` provider accepts an optional `require` block with `claim` (the exact claim name in the verified ID token) and `anyOf` (a non-empty list of accepted string values). The claim in the verified ID token may be a single string or an array of strings; sign-in proceeds when at least one value matches exactly, and a verified ID token without a matching value is refused with `membership_required` before creating or updating any database rows. dopusk reads the claim only from the verified ID token — never from `userinfo`, the access token, or callback request data. With `require` configured, the provider must include `email` in the ID token (as with `hostedDomain`); otherwise sign-in fails with `unable_to_get_user_info`. The check runs on every sign-in (first and repeat), while an already open session remains valid up to `auth.sessionLifetime` (12 hours by default); use **Block sign-in** or offboarding to end sessions immediately.

- **GitLab** — put direct group paths in `groups_direct` (GitLab includes `groups_direct` in the ID token, whereas inherited `groups` is returned only by `userinfo` and is not read by `require`; use `claim: groups` only if your issuer emits `groups` in the ID token):

  ```yaml
    - id: gitlab
      name: GitLab
      type: oidc
      issuer: https://git.example.com
      clientId: dopusk-web
      clientSecretEnv: DOPUSK_GITLAB_OIDC_SECRET
      system: gitlab
      emailTrust: claim
      require:
        claim: groups_direct # or `groups` when emitted in the ID token
        anyOf: [platform/dopusk]
  ```

- **Keycloak** — add a **Group Membership** (`oidc-group-membership-mapper`) or role protocol mapper to the sign-in client (`dopusk-web`) with **Add to ID token** enabled, emitting a flat claim such as `groups` (with full paths when enabled) or `roles`:

  ```yaml
    - id: keycloak
      name: Keycloak
      type: oidc
      issuer: https://idp.example.com/realms/main
      clientId: dopusk-web
      clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET
      system: keycloak
      require:
        claim: groups
        anyOf: [/dopusk-users]
  ```

- **Microsoft Entra ID** — configure a `groups` token claim or App Roles (`roles`) on the app registration and set `emailTrust: always` if the tenant omits `email_verified`. Entra ID enforces a group-count limit in ID tokens (over 200 groups triggers a group overage indicator `_claim_names` / `hasgroups` and omits `groups` from the token), which causes `require` on `groups` to refuse sign-in; prefer App Roles (`roles`) or assign-filtered security groups on the enterprise application to stay below the limit:

  ```yaml
    - id: entra
      name: Microsoft Entra ID
      type: oidc
      issuer: https://login.microsoftonline.com/<tenant-id>/v2.0
      clientId: <app-client-id>
      clientSecretEnv: DOPUSK_ENTRA_OIDC_SECRET
      emailTrust: always
      require:
        claim: roles # or `groups` (with group IDs) when below Entra's token group limit
        anyOf: [dopusk.member]
  ```

**GitHub sign-in.** A provider with `type: github` signs in through GitHub OAuth, for teams that live in GitHub. It requires `id`, `name`, `clientId` and `clientSecretEnv`. Register the exact redirect URI `{app.baseUrl}/api/auth/callback/{id}` on a GitHub App or OAuth app of your own, separate from the App the GitHub connector uses (that App's private key belongs to `worker`). Allow API egress to `github.com` (for OAuth code exchange at `/login/oauth/access_token`) and `api.github.com` (or the GitHub Enterprise Server host from `baseUrl`).

```yaml
    - id: github
      name: GitHub
      type: github
      clientId: <client-id-of-the-sign-in-app>
      clientSecretEnv: DOPUSK_GITHUB_OAUTH_SECRET
      system: github
      require:
        org: example
        teams: [platform]
```

- A person is matched by the numeric GitHub user ID alone. The login and the email address are never used for matching, registration or linking, so `emailTrust` is always `never` for this type and cannot be set to anything else.
- Optional `system` connects the provider to the `github` system. With it, the first sign-in adopts the person whose account in that system carries this GitHub ID, when the link is trusted through account creation, a confirmed snapshot address, an imported grant or a people-import mark, and the person has no sign-in user yet. Trust through an imported grant or people-import mark also requires the person's email to be absent or equal to the account's `synced_email`. Without `system` no account is matched, and the first sign-in needs the `open` registration mode.
- Optional `require` limits sign-in to the organization (`org`) and to members of at least one of the `teams`, written as `org/team-slug` or as a bare `team-slug` when `org` is set. Membership must be active; a pending invitation does not count. dopusk asks the GitHub API on every sign-in and on every explicit link, and a failing or slow answer refuses with `membership_required`.
- `baseUrl` is the API address of a GitHub Enterprise Server (for example `https://github.example.com/api/v3`); the default is `https://api.github.com`. `scopes` defaults to `read:org` and `user:email`.

**Service client of the connector.** The recipe with every policy and permission is in [`adr/0002-keycloak-service-client.md`](./adr/0002-keycloak-service-client.md); in short:

- A confidential client (for example `dopusk-service`) with service accounts enabled, without the standard flow and without direct access grants, with full scope off, the `kc-admin-api` default client scope and only `realm-management:view-realm` on its service account.
  Its secret goes to `DOPUSK_KEYCLOAK_CLIENT_SECRET` (in `dopusk-worker-secrets`, reaching `worker` only; the sign-in client secret `DOPUSK_OIDC_CLIENT_SECRET` stays in `dopusk-api-secrets` for `api`).
  In the values it is the system of type `keycloak`: `connection.baseUrl`, `connection.realm`, `connection.clientId`; its `code` is `auth.identitySystem`.

```yaml
systems:
  - code: keycloak
    name: Keycloak
    type: keycloak
    connection:
      baseUrl: https://idp.example.com
      realm: main
      clientId: dopusk-service
      protectedAccounts:
        - break-glass
        - dopusk-admin
    secrets:
      clientSecretEnv: DOPUSK_KEYCLOAK_CLIENT_SECRET
    secretExpiresAt: "2027-06-01"
    reconcileCeiling: observe
```
- **Allowed**: all users of the realm (create, add to groups, disable, end sessions, send the "set password" email, map and remove direct roles), all groups (create, manage members), assigning roles to groups and unprotected users, viewing clients.
- **Targeted deny on protected accounts**: the service client can read protected users and manage their ordinary group memberships, but cannot change, disable, reset or change direct roles on the accounts. The recipe includes users holding privileged roles, and the required `protectedUsernames` list adds dopusk administrators and the break-glass account. It denies membership changes to groups holding privileged roles and configured `protectedGroups`, including their descendants. List extra accounts in `systems[].connection.protectedAccounts` for account protection inside dopusk.
- **Direct user roles**: `systems[].connection.directRoles.mode` defaults to `remove` (set `ignore` if the installation manages direct user roles outside dopusk). In `remove` mode, grant revocation removes direct assignments of the revoked catalog item's roles (except the realm default role and `keep` entries) and the connection check reports `users_map_roles` as missing until the full `dopusk keycloak-setup` is re-run on the realm; `ignore` skips direct-role removal and silences that check. `systems[].connection.directRoles.keep` lists role identifiers (`realm:<name>`, `client:<client>:<name>`) to leave untouched; the realm default role does not need to be listed. See [ADOPTION.md §4 (Keycloak)](./ADOPTION.md#keycloak).
- **Composite roles in the catalog**: when an entitlement is created or edited, the catalog rejects the forbidden roles by name at once (the built-in denylist and `connection.forbiddenRoles`). A composite role that contains a forbidden role, at any depth, is recognised from the snapshot: at each snapshot the connector marks such roles, and the catalog rejects the marked ones. Both checks compare role names without the spaces around them: a role that differs from a forbidden one only by those spaces is forbidden too; letter case is kept. This works only after the first successful snapshot refresh that follows a change of roles in the realm; until then only the names are checked. `snapshot.interval` (15 minutes by default) is how often a refresh is scheduled, not a bound on this delay: a refresh that waits in the queue, fails or cannot reach Keycloak pushes the protection later. A composite created or changed after the last snapshot, or in a realm that has no snapshot yet, is not caught, and an entitlement saved earlier is not checked again until it is edited. The deny permission of the service client is the guard that holds in Keycloak itself: re-run its setup after every change of roles.
- **Accepted residual risks**: on unprotected accounts Keycloak 26.8.2 cannot separate changing the email (and sending the "set password" email to the new address) and resetting the password from disabling an account, so the service client can do both; the full list is in the ADR.
  The mitigations are the deny on the protected accounts, the read-only email in the profile, the secret on `worker` only, the audit of every operation and the expiry warnings on the secret. Revisit when Keycloak is upgraded.

**Applying the recipe.** The image carries the command that applies it: `dopusk keycloak-setup` (in a checkout, `bun run keycloak:setup`). It signs in to the `master` realm as a Keycloak administrator or as a client created for the setup, writes the policies and permissions of the service client, then signs in as the service client and probes what it may do. It refuses before its first write while the service account holds a `realm-management` role beyond `view-realm`. `--dry-run` prints the plan and writes nothing; `--protect-only` re-syncs protected accounts and privileged groups and leaves the allow permissions as they are. Exit code: `0` done and verified, `1` a call failed, `2` refused and nothing written, `3` written but a probe found the service client less restricted than required. It reads a YAML file, the address of Keycloak and one pair of sign-in variables:

| Variable | Value |
|---|---|
| `DOPUSK_KC_SETUP_CONFIG` | Path of the YAML file: `realm`, `serviceClientId`, `protectedUsernames` (the dopusk administrators and the break-glass account), `protectedGroups` (optional group paths), `forbiddenRealmRoles`, `forbiddenClientRoles` |
| `DOPUSK_KC_SETUP_BASE_URL` | Address of Keycloak, without `/realms` |
| `DOPUSK_KC_SETUP_ADMIN_USER`, `DOPUSK_KC_SETUP_ADMIN_PASSWORD` | An administrator of the `master` realm |
| `DOPUSK_KC_SETUP_CLIENT_ID`, `DOPUSK_KC_SETUP_CLIENT_SECRET` | A client of the `master` realm with the rights of that administrator, for an installation that keeps no administrator account |

Set exactly one pair: the command refuses before its first call (`2`) when both pairs are set, when only one variable of a pair is, or when neither is. The client is created in `master` for the setup: confidential, with service accounts enabled, its service account holding the `admin` role of `master` (or fine-grained admin permissions that cover the calls of the setup), and with the built-in `kc-admin-api` client scope assigned to it as a default scope. Without that scope Keycloak 26.8.2 answers `401 Unauthorized` to every call of its Admin REST API. The client secret goes to the Secret of the Job like the administrator credentials and never reaches the output of the command.

The chart does not run it. In Kubernetes, run it as a one-off Job in the release namespace once the realm and the service client exist. The credentials go to a Secret of their own, never to the Secrets of `api`, `worker` or `migrate`; create it from a file as in [step 4](#4-secrets) and delete it after the run:

```sh
kubectl -n dopusk create secret generic dopusk-keycloak-setup --from-env-file=keycloak-setup.env
```

```yaml
# keycloak-setup.yaml: kubectl -n dopusk apply -f keycloak-setup.yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: dopusk-keycloak-setup
data:
  keycloak-setup.yaml: |
    realm: main
    serviceClientId: dopusk-service
    protectedUsernames: [dopusk-admin, second-admin, break-glass]
    protectedGroups: []
    forbiddenRealmRoles: [platform-admin]
---
apiVersion: batch/v1
kind: Job
metadata:
  name: dopusk-keycloak-setup
spec:
  backoffLimit: 0
  template:
    spec:
      restartPolicy: Never
      automountServiceAccountToken: false
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        runAsGroup: 1000
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: keycloak-setup
          image: ghcr.io/nottoad/dopusk:<appVersion of the chart>
          args: ["keycloak-setup"]    # ["keycloak-setup", "--dry-run"] for the plan only
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
          env:
            - name: DOPUSK_KC_SETUP_CONFIG
              value: /etc/dopusk/keycloak-setup.yaml
            - name: DOPUSK_KC_SETUP_BASE_URL
              value: https://idp.example.com
          envFrom:
            - secretRef:
                name: dopusk-keycloak-setup    # DOPUSK_KC_SETUP_ADMIN_USER, DOPUSK_KC_SETUP_ADMIN_PASSWORD, or DOPUSK_KC_SETUP_CLIENT_ID, DOPUSK_KC_SETUP_CLIENT_SECRET
          volumeMounts:
            - name: config
              mountPath: /etc/dopusk
              readOnly: true
            - name: tmp
              mountPath: /tmp
      volumes:
        - name: config
          configMap:
            name: dopusk-keycloak-setup
        - name: tmp
          emptyDir: {}
```

`kubectl -n dopusk logs job/dopusk-keycloak-setup` ends with `Verified: the service client can do what dopusk needs and none of what the setup denies.` To run it again, delete the Job and apply the file anew. The NetworkPolicies of the chart do not select this Job; where the namespace denies egress by default, allow it to reach Keycloak. When the image comes from a private mirror, add `imagePullSecrets` as in [step 6](#6-image).

When a dopusk administrator is added or removed, update `protectedUsernames` and run the Job again with `--protect-only`. Re-run the full Job after role or group membership changes, and after upgrading to a release whose recipe adds a permission (such as `Users:map-roles`), so the static FGAP targets and scopes stay current. A full run always grants `Users:map-roles`, whatever `directRoles.mode` says: an installation that does not want it removes the `map-roles` scope from `dopusk-users-allow` after each full run. `--protect-only` passes with or without that scope. Test the permissions against a test realm only, with the denial probe of [Verifying the connectors](#verifying-the-connectors).

### 3. GitLab token

- A **dedicated administrator account** of the instance: the token never belongs to the account of a working person.
- A personal access token with the scope `api`; with Admin Mode enabled on the instance the token also carries `admin_mode`. The connection check in the panel names a missing scope.
- Valid for one year. It lives in the secret store, reaches `worker` only and is rotated on expiry or compromise. Put its expiry day into `secretExpiresAt` of the GitLab system: dopusk warns 30 and 7 days before it.
- The token acts on the whole instance. Use `connection.scope.groups` and `connection.scope.projects` for individual targets. Use `connection.scope.groupTrees` to include a group and all its subgroups. Set `connection.scope.treeProjects: true` to include projects in those groups. It defaults to `false`. Use `connection.scope.usernamePrefix` to limit onboarding and account disabling. On a working instance start with the few groups that are needed.
- Snapshot refresh marks accounts GitLab identifies as bots or internal users. Reconciliation skips their memberships.
- **Protected accounts**: active dopusk administrators and accounts in `systems[].connection.protectedAccounts` are protected from account disabling and password emails; reconciliation and enforcement can change their ordinary memberships. GitLab `root` and each connector's own service account remain protected from membership changes. Disabled or banned administrators are not protected from account disabling so offboarding can complete.
- Set `connection.oidcProvider` (and `connection.createAccounts: true` if dopusk should provision missing GitLab accounts).
- GitLab stores the identifier of the identity provider in each linked account as `extern_uid`. By default that is the subject (`sub`) of the Keycloak account: dopusk creates GitLab accounts with it and links a snapshot account to a person by it. When the provider is configured with another `uid_field`, such as `preferred_username`, set `connection.oidcUidField: login`: dopusk then uses the login of the Keycloak account for both. The option requires `connection.oidcProvider`. A Keycloak account without a login fails the GitLab account creation with a reason; its subject is never used instead.

```yaml
systems:
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://git.example.com
      oidcProvider: keycloak
      scope:
        groups:
          - example/tooling
      protectedAccounts:
        - dopusk-admin
        - ci-bot
    secrets:
      tokenEnv: GITLAB_ADMIN_TOKEN
    secretExpiresAt: "2027-06-01"
    reconcileCeiling: observe
```

Secret key in `dopusk-worker-secrets` (`secrets.worker.existingSecret`, passed to `worker` only): `GITLAB_ADMIN_TOKEN` (`secrets.tokenEnv`).

### Google Workspace

Enable the Admin SDK API in a Google Cloud project and create a dedicated service
account. Assign it a custom Workspace admin role to read users and groups and
manage group members. Start with direct access. For domain-wide delegation, add
`connection.delegatedAdmin` with the email of a dedicated Workspace user and
authorize only the three scopes in [ADR-0005](./adr/0005-google-workspace-service-account.md).
Grant Super Admin privileges only to the human administrator who authorizes
delegation. Keep the service account JSON in `dopusk-worker-secrets`
(`secrets.worker.existingSecret`) under `DOPUSK_GOOGLE_WORKSPACE_KEY`
(`secrets.serviceAccountKeyEnv`) and set the expiry or rotation deadline in
`secretExpiresAt`. If Google OIDC sign-in is also configured, put its web OAuth
client secret in `dopusk-api-secrets` (for example `DOPUSK_GOOGLE_OIDC_SECRET`).

```yaml
systems:
  - code: workspace
    name: Google Workspace
    type: google-workspace
    connection:
      domain: example.com
      scope:
        groups: [engineering@example.com]
      forbiddenGroups: [workspace-admins@example.com]
    secrets:
      serviceAccountKeyEnv: DOPUSK_GOOGLE_WORKSPACE_KEY
    secretExpiresAt: "2027-03-01"
    reconcileCeiling: observe
```

`connection.domain` is the Workspace domain. `customerId` can select an entire
Workspace customer for directory reads. `scope.groupDomain` defaults to the
domain. `scope.groups` and `forbiddenGroups` contain group email addresses.
`protectedAccounts` can list account addresses or IDs whose membership the
connector must preserve. Allow the worker to reach `oauth2.googleapis.com` and
`admin.googleapis.com` over HTTPS through its egress policy.

For Google sign-in, add a provider with `issuer: https://accounts.google.com`,
`id: google`, `hostedDomain: example.com` and `system: workspace`. Set its
`clientId`, `clientSecretEnv` and the API's OAuth client
secret from a separate web application OAuth client. Register
`{app.baseUrl}/api/auth/callback/google` as its redirect URI. Allow API egress to
the issuer and the token, user-info and JWKS endpoints in its discovery document.
Plan any move from an existing provider around the stored provider ID and account
links.
In the panel, run **Check connection**, refresh the snapshot and open
**Import**. The connector manages direct group membership. Offboarding removes
dopusk-managed memberships and blocks sign-in to dopusk. Manage the Workspace
account in Google. External members are visible as extra access in reconciliation
when they have no catalog grant. Groups with indirect members can be observed.
A current snapshot must show direct membership only before enabling automatic
enforcement. Rotate the key as described in [ADR-0005](./adr/0005-google-workspace-service-account.md).

### GitHub

dopusk connects to GitHub through a GitHub App installed on the target organization, never through a personal access token ([ADR-0006](./adr/0006-github-app.md)). Grant the App the organization **Members: read** permission for snapshots and import, or **Members: write** when dopusk also grants and revokes membership. The worker signs its requests with the App's private key and requests installation tokens itself.

- `connection.org` is the organization login.
- Set `connection.appId` (the numeric App ID) or `connection.clientId` (the App's client ID): exactly one of the two is required, and the worker uses it as the issuer of its authentication JWT.
- `connection.installationId` is optional. The worker always looks up the installation of the organization; when the ID is set, it also checks that the installation matches and otherwise fails with `system_denied`, which pins the connection to one installation of the App. [Finding the installation ID](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation)
- `connection.scope.teams` limits the teams dopusk may manage: omit it for all teams, set `[]` for none. `scope.org: false` excludes the organization membership object while keeping the account directory; `scope.org: true` is required to grant or revoke direct organization membership and to offboard accounts from the organization. `connection.protectedAccounts` and `connection.import.excludeTeams` / `excludeAccounts` protect and skip accounts and teams as in other connectors. `connection.baseUrl` defaults to `https://api.github.com`.
- Store the App's RSA private key (PEM) in the worker's Secret under the variable named in `secrets.privateKeyEnv`; with Helm, that is the Secret named by `secrets.worker.existingSecret`. The key has no expiry date: rotate it by replacing the secret, restarting `worker`, checking the connection and retiring the previous key in GitHub.

```yaml
systems:
  - code: github
    name: GitHub
    type: github
    connection:
      baseUrl: https://api.github.com
      org: example
      appId: 123456
      installationId: 654321
      scope:
        teams: [platform]
    secrets:
      privateKeyEnv: DOPUSK_GITHUB_KEY
    reconcileCeiling: observe
```

Start with the ceiling in `observe`. GitHub memberships have no expiry field, so a stopped `worker` delays revocation of time-limited grants until it resumes. See [ADOPTION.md §5 (GitHub)](./ADOPTION.md#github) for the access paths outside dopusk to review before enabling `enforce`.

### 4. Secrets

The three Secrets of the table above must exist in the release namespace before the first install or sync: the `migrate` Job is a pre-install hook, it starts before every plain resource of the release and would wait for a Secret that is not there yet. There are two ways; use one of them.

**A. Existing Secrets (default, for any permanent installation).** The chart only references them by `secrets.*.existingSecret`.

1. Collect the values from the table above (the webhook only when a channel needs it, the SMTP password only when the relay requires a sign-in) and put them in the secret store of the installation.
2. Copy `deploy/examples/externalsecret.example.yaml` (`external-secrets.io/v1`), set the name of the SecretStore and the remote keys, apply it. External Secrets creates `dopusk-api-secrets`, `dopusk-worker-secrets` and `dopusk-migrate-secrets` in the release namespace.
3. Any other tool works the same way: before the first sync the three Secrets exist in the release namespace with the keys from the table.

For a trial without External Secrets, create the same three Secrets from files, so that no value reaches the command line or the shell history. Each file holds `KEY=value` lines with the keys of the table; keep them out of git, `chmod 600`, delete them afterwards:

```sh
kubectl create namespace dopusk
kubectl -n dopusk create secret generic dopusk-api-secrets --from-env-file=api.env
kubectl -n dopusk create secret generic dopusk-worker-secrets --from-env-file=worker.env
kubectl -n dopusk create secret generic dopusk-migrate-secrets --from-env-file=migrate.env
```

**B. Secrets created by the chart (trial only).** With `secrets.create: true` the chart renders the three Secrets itself, under the names `secrets.*.existingSecret`, from `secrets.api.stringData`, `secrets.worker.stringData` and `secrets.migrate.stringData`: the keys are the ones of the table (or the ones set in `secrets.*`), the values are strings. Keep them in a separate values file that is not committed:

```yaml
# secrets.values.yaml: never commit
secrets:
  create: true
  api:
    stringData:
      DOPUSK_DATABASE_URL: "<connection string of the application role>"
      DOPUSK_AUTH_SECRET: "<random, 32 characters or more>"
      DOPUSK_OIDC_CLIENT_SECRET: "<secret of the sign-in client>"
  worker:
    stringData:
      DOPUSK_DATABASE_URL: "<connection string of the application role>"
      DOPUSK_KEYCLOAK_CLIENT_SECRET: "<secret of the Keycloak service client>"
      GITLAB_ADMIN_TOKEN: "<token of the GitLab administrator account>"
  migrate:
    stringData:
      DOPUSK_DATABASE_URL: "<connection string of the schema owner>"
```

```sh
helm upgrade --install dopusk oci://ghcr.io/nottoad/charts/dopusk --version <chart version> \
  --namespace dopusk --create-namespace -f values.yaml -f secrets.values.yaml
```

- The render fails and names the key when one the processes read is missing or empty: the three of `api`, the database URL of `worker` with every connector variable, channel webhook and, with email and `secrets.worker.smtp.enabled`, the SMTP password, the database URL of `migrate`. A key of `connectorKeys` that points to another Secret is not required here.
- `stringData` is accepted only with `create: true`: with `false` the schema rejects a secret value in the values.
- The Secret of `migrate` is a hook created before the migration and removed after it succeeds: the credential of the schema owner does not stay in the cluster. The pods of `api` and `worker` restart when a created Secret changes.
- The values end up in the Helm release record and in the output of `helm get manifest`, and, with Argo CD, in whatever repository holds the values. This is why the way is for a trial: do not use it with Argo CD and values in git, and do not keep `secrets.values.yaml` anywhere shared.
- The chart owns the created Secrets. Applying a Secret or an ExternalSecret of the same name fails or fights the release; to move to way A, create the permanent Secrets under new names, point `secrets.*.existingSecret` at them and set `create: false` in the same upgrade. Turning `create` off alone deletes the two regular Secrets.

### 5. Values

Copy `deploy/chart/values.example.yaml` into the repository of the installation and replace every placeholder:

| Placeholder | Replace with | Keys |
|---|---|---|
| `dopusk.example.com` | Public HTTPS address of the panel | `app.baseUrl`, `httpRoute.hostnames[]` |
| `admin@example.com` | Email of the first administrator | `bootstrapAdmin` |
| `idp.example.com`, `main` | Host and realm of Keycloak | `auth.providers[].issuer`, `connection.baseUrl` and `connection.realm` of the Keycloak system |
| `dopusk-web`, `dopusk-service` | IDs of the sign-in client and of the service client | `auth.providers[].clientId`, `connection.clientId` of the Keycloak system |
| `git.example.com` | Host of GitLab | `connection.baseUrl` of the GitLab system |
| `keycloak` | OIDC provider name on GitLab accounts | `connection.oidcProvider` of the GitLab system |
| `example/tooling` | Groups the connector may manage | `connection.scope.groups` of the GitLab system |
| `break-glass`, `dopusk-admin`, `ci-bot` | Accounts protected from disabling | `connection.protectedAccounts` of each system |
| `2027-06-01` | Expiry days of the service client secret and of the GitLab token | `secretExpiresAt` of each system |
| `shared-gateway`, `gateway-system`, `https` | Name, namespace and HTTPS listener of the existing Gateway | `httpRoute.parentRefs` |
| `gateway-data`, `monitoring` | Namespaces of the Gateway data plane and metrics scrapers | `networkPolicy.api.ingress.from`, `networkPolicy.metrics.from` |
| `database`, `postgres` | Namespace and pods of the PostgreSQL cluster | `networkPolicy.*.database` |
| `198.51.100.10/32`, `198.51.100.0/24` | Networks of the IdP, of GitLab and of the messenger | `networkPolicy.api.idp`, `networkPolicy.worker.egress` |
| `smtp.example.com`, `587`, `starttls`, `dopusk` | Host, port, TLS mode and account of the SMTP relay | `notify.email.smtp` (see [Email](#email)) |
| `noreply@example.com` | Sender address of the emails | `notify.email.from` |
| `203.0.113.25/32`, `587` | Address and port of the SMTP relay | second entry of `networkPolicy.worker.egress` |

Render locally before committing. The chart validates the values against its schema and rejects an unknown key, a secret-looking key anywhere inside a connection, a clock offset and `reconcileCeiling: enforce`:

```sh
helm template dopusk oci://ghcr.io/nottoad/charts/dopusk --version <chart version> -f values.yaml
```

The NetworkPolicy needs to know the database and the IdP: `networkPolicy.api.database`, `networkPolicy.api.idp`, `networkPolicy.worker.database` and `networkPolicy.migrate.database` each take a `podSelector`, a `namespaceSelector` or an `ipBlock` (for the IdP `ipBlock.cidr: 198.51.100.10/32`, for the database the labels of the PostgreSQL pods, as in `deploy/chart/values.example.yaml`). With none of them `helm template` fails and names the key: the chart does not fall back to "any address on that port". Writing `ipBlock.cidr: 0.0.0.0/0` states that choice explicitly.

Use `networkPolicy.api.ingress.from` to allow the ingress controller or Gateway data plane to reach the panel. Use `networkPolicy.metrics.from` to allow the scraper pods to reach `/metrics` on `api` and `worker`, even when `metrics.serviceMonitor.enabled` is `true`. Empty lists grant no ingress through these policies. Before upgrading an existing installation, set the peers for the panel and for any scrapers. See [Exposing the panel](#exposing-the-panel).

### 6. Image

- The chart runs `ghcr.io/nottoad/dopusk` at its `appVersion` when `image.tag` is empty. OCI releases ship the chart and the image at the same version. The `appVersion` in the checkout's `Chart.yaml` is not updated at release and can name an older image. When deploying changes from `main`, set `image.tag` to an image built from that revision and set `image.repository` if needed.
- Versions are CalVer `YYYY.M.MICRO` without `v`, for example `2026.12.1`, listed in GitHub Releases. Check that the image and the chart were built by this repository: `gh attestation verify oci://ghcr.io/nottoad/dopusk:<version> --repo Nottoad/dopusk --signer-workflow Nottoad/dopusk/.github/workflows/image.yml --source-ref refs/heads/main` and `gh attestation verify oci://ghcr.io/nottoad/charts/dopusk:<version> --repo Nottoad/dopusk --signer-workflow Nottoad/dopusk/.github/workflows/release.yml --source-ref refs/heads/main` (replace `refs/heads/main` with `refs/heads/release/YYYY.M` for a patch release from a release branch).
- Through a registry pull-through cache: set `image.repository` to the path of the image in the cache.
- When the cache or another private mirror needs a login to pull, create a Secret of type `kubernetes.io/dockerconfigjson` in the release namespace and name it in `imagePullSecrets`.

### 7. Deploy

**Argo CD.** Copy `deploy/examples/argocd-application.example.yaml`: the chart `dopusk` comes from the OCI repository `ghcr.io/nottoad/charts` at `targetRevision`, the values come from the repository of the installation through the `$values` reference. In Argo CD the repository of an OCI Helm chart is written without the `oci://` scheme, unlike the `helm` CLI. Set the chart version, the URL and the branch of the repository and the path of the values file.

With way A of step 4 the Secrets must exist before the first sync. Keep them in a separate Application or apply them beforehand, and do not add them to this Application as plain resources: the migration Job is a pre-sync hook, it starts before every plain resource of the Application and would wait for Secrets that are not synced yet.

**Helm.**

```sh
kubectl apply -f externalsecret.yaml    # step 4; wait until the three Secrets exist
helm upgrade --install dopusk oci://ghcr.io/nottoad/charts/dopusk --version <chart version> \
  --namespace dopusk --create-namespace -f values.yaml
```

The recommended path is the published OCI chart at the desired version. To install from a release checkout instead, run from the repository root with the same values and Secrets. Replace `<V>` with the checkout tag without its `v` prefix (for example, `2026.12.9` for `v2026.12.9`):

```sh
helm upgrade --install dopusk ./deploy/chart --namespace dopusk --create-namespace \
  -f values.yaml --set image.tag=<V>
```

Without `--set image.tag=<V>`, the source chart uses `appVersion` from `Chart.yaml`, which is not updated at release and may select an older image.

When `networkPolicy.enabled` is `true`, the `migrate` NetworkPolicy is created before the migration Job, including on the first install or sync in a namespace with default-deny policies. Its egress rules need to reach PostgreSQL and DNS. If PostgreSQL has its own ingress policy, allow the migration pods there as well. New `api` and `worker` pods start after the migration succeeds.

On failure, read the logs of every migration attempt before retrying:

```sh
kubectl -n dopusk logs -l job-name=dopusk-migrate --prefix --tail=-1
```

Each retry creates a Pod. `migrate.backoffLimit` defaults to 3 retries and `migrate.ttlSecondsAfterFinished` retains the finished Job and its Pods for 24 hours by default. Helm 4 removes the migration NetworkPolicy when the hook phase ends, including on failure. The failed Job and its Pods are available until their TTL expires or the next Helm migration hook replaces them.

### 8. First sign-in

1. Open the panel and sign in through Keycloak as the user whose verified email equals `bootstrapAdmin`. While the system has no administrator, this email is let in whatever the registration mode is, and receives the `admin` role. `dopusk migrate` grants the same role when a user with this email already exists. An unverified email receives nothing.
2. Assign the second administrator in the panel.
3. Add both administrators to the deny permission of the service client (step 2). `bootstrapAdmin` has no effect once an administrator exists.
4. Open **Settings → Sign-in** and choose who else may sign in for the first time. The choice is not in the values: it is an admin setting stored in the database, applies from the next sign-in attempt without a restart, and is recorded in the audit log.

| Mode | Who gets an account | Use |
|---|---|---|
| Invite only (`closed`) | Only people created in advance, by onboarding or by import. The default until an admin changes it | Strict control over who enters the panel |
| Invited people and email domains (`domain`) | Also anyone with a verified email from the list of domains: an employee without access. A subdomain must be listed on its own | An organization with its own email domain |
| Everyone the sign-in service lets in (`open`) | Everyone the IdP lets in, including an unverified email | Test environments |

The default language and the extension window are admin settings too (**Settings**): `app.language`, `auth.registration`, `auth.allowedDomains` and `lifecycle.extensionWindow` of earlier versions no longer exist. Both the chart schema and the application config schema reject them (`helm upgrade` and process startup fail). After the upgrade the mode is `invite only` until an admin saves it in **Settings**; people who already signed in are not affected.

Sign-in trusts the verified email of the IdP. Do not enable "Trust email" on an identity provider brokered into the sign-in realm unless that provider owns the listed domains.

### 9. Check

- `GET /readyz` returns `200` on `api` (the readiness probe); in Argo CD the Application is Synced and Healthy.
- The `migrate` Job has completed.
- In **Systems**, run **Test connection** for Keycloak and GitLab. Once a system shows **Connected**, select **Refresh snapshot** and wait for the snapshot time to appear.
- Two administrators exist.
- With email on: `worker` is Ready, and a test request produces the email "request submitted" ([Email](#email)).

## Connecting a PostgreSQL target

Use PostgreSQL 16 or newer and a dedicated worker login. Each entry of type `postgres` covers one cluster. Run this setup as a cluster administrator, using group roles whose privileges are maintained by the installation:

```sql
CREATE ROLE app_ro NOLOGIN;
GRANT SELECT ON reporting.summary TO app_ro;
CREATE ROLE dopusk_conn LOGIN CREATEROLE;
GRANT app_ro TO dopusk_conn WITH ADMIN TRUE, INHERIT FALSE, SET FALSE;
GRANT pg_signal_backend TO dopusk_conn WITH INHERIT TRUE, SET FALSE;
```

Set up authentication for `dopusk_conn` separately. Store its PostgreSQL connection URL in `dopusk-worker-secrets` (`secrets.worker.existingSecret`) under `DOPUSK_PG_DEV_URL` (`secrets.urlEnv`), or expose it via `secrets.worker.connectorKeys` / `worker.extraEnv` / `worker.extraEnvFrom`. Connect directly to one database on the cluster, or use a session-mode pooler, so the worker can hold an advisory lock through session termination. Use `sslmode=verify-full` with the target's trusted CA. Allow worker egress to the target in the installation's NetworkPolicy. Keep the URL out of the config file and out of the API and migration environments.

```yaml
systems:
  - code: pg-dev
    name: Development database
    type: postgres
    connection:
      accounts: personal
      roles: [app_ro]
      accountRoles: []
      adoptExisting: false
      protectedAccounts: [app_service]
    secrets:
      urlEnv: DOPUSK_PG_DEV_URL
    reconcileCeiling: observe
```

Run the normal migration step to register the system. In **Systems**, run **Test connection**, review its warnings, and refresh the snapshot. Include only read-only roles in `roles`. The check flags table and column write privileges in the database named by the URL. If the role is also used in other databases on the cluster, verify its privileges there separately. Catalog entries use the exact group role name, with at most 63 ASCII characters. Names start with a letter or underscore and can also contain digits, periods and hyphens.

Configure personal sign-in in PostgreSQL with an authentication method that needs no role password, such as certificate, LDAP or GSSAPI authentication. Bind the external identity to the lowercase dopusk login. Personal logins must follow the same role naming rules as the group roles. A deployment that only supports PostgreSQL password authentication cannot use newly provisioned personal roles. See [ADR-0004](./adr/0004-database-access.md).

Set `accounts: jit` to create accounts with `NOLOGIN` and enable sign-in during a grant. When enabling JIT on an existing target, first switch existing personal roles that hold no managed access to `NOLOGIN` and end their sessions. To adopt a pre-existing personal role, enable `adoptExisting`, give `dopusk_conn` `ADMIN OPTION` with `INHERIT FALSE, SET FALSE` on that role, and prepare its authentication separately. The connector must be its only member. Start an adopted role without a grant at `NOLOGIN`.

Use `accountRoles` for pre-existing authentication roles without data access. These roles and the requestable group list `roles` are disjoint. Give the connector `ADMIN OPTION` on each authentication role with `INHERIT FALSE, SET FALSE`, as for the access groups.

For AWS RDS IAM authentication, enable RDS IAM authentication on the cluster, grant `rds_iam` to `dopusk_conn` with `ADMIN TRUE` (the connector keeps `INHERIT FALSE, SET FALSE` on access `roles`, while `rds_iam` membership lets `dopusk_conn` authenticate and grant `rds_iam` to managed accounts), set `accountRoles: [rds_iam]`, and configure `connection.auth` with worker-only AWS credentials:

```yaml
systems:
  - code: pg-prod
    name: Production database
    type: postgres
    connection:
      accounts: jit
      roles: [app_ro]
      accountRoles: [rds_iam]
      auth:
        provider: aws_rds_iam
        region: us-east-1
        # Optional when urlEnv points to a tunnel or proxy instead of the RDS endpoint:
        # endpoint: pg-prod.123456789012.us-east-1.rds.amazonaws.com:5432
    secrets:
      urlEnv: DOPUSK_PG_PROD_URL # postgresql://dopusk_conn@<rds-endpoint>:5432/<db>?sslmode=verify-full
      awsAccessKeyIdEnv: DOPUSK_PG_PROD_AWS_ACCESS_KEY_ID
      awsSecretAccessKeyEnv: DOPUSK_PG_PROD_AWS_SECRET_ACCESS_KEY
      awsSessionTokenEnv: DOPUSK_PG_PROD_AWS_SESSION_TOKEN # optional, for STS credentials
    reconcileCeiling: observe
```

The worker generates 15-minute SigV4 `rds-db:connect` tokens locally and refreshes them before expiry. Grant `rds-db:connect` in IAM for the worker principal (`dbuser:<dbi-resource-id>/dopusk_conn`) and for each person and their exact lowercase PostgreSQL login. dopusk adds the `rds_iam` SQL membership when it creates the account. Because dopusk's automated tests run without AWS network access, verify live RDS cluster connectivity and IAM policy enforcement in the target installation with **Test connection**. [AWS RDS database authentication](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/database-authentication.html)

For Yandex Managed Service for PostgreSQL, SQL `CREATE ROLE`, `ALTER ROLE`, and persistent `GRANT` statements are managed by the Yandex Cloud control plane. Configure `connection.auth` with `provider: yandex_mdb` and `clusterId`, create the `NOLOGIN` access group roles in the cluster, give `dopusk_conn` the `mdb_admin` role in its Managed PostgreSQL user `grants` (which provides `pg_signal_backend` in Yandex Managed PostgreSQL; no `CREATEROLE` or `ADMIN OPTION` is required), and provide a worker-only Yandex Cloud service account authorized key JSON (`{ id, service_account_id, private_key }`) in `secrets.yandexSaKeyJsonEnv` with permissions to manage users on the cluster (`managed-postgresql.editor` or equivalent) alongside `secrets.urlEnv`:

```yaml
systems:
  - code: pg-mdb
    name: Managed PostgreSQL
    type: postgres
    connection:
      accounts: jit
      roles: [app_ro]
      accountRoles: []
      auth:
        provider: yandex_mdb
        clusterId: c9q1234567890abcdef0
        # Connections reserved for each new user (default: 10):
        # connLimit: 25
        # Databases to grant through Odyssey (new users default to the database in urlEnv):
        # databases: [app, reporting]
        # Optional custom HTTPS API origins (defaults: iam/mdb/operation.api.cloud.yandex.net):
        # iamEndpoint: https://iam.api.cloud.yandex.net
        # mdbEndpoint: https://mdb.api.cloud.yandex.net
        # operationEndpoint: https://operation.api.cloud.yandex.net
    secrets:
      urlEnv: DOPUSK_PG_MDB_URL # postgresql://dopusk_conn@<cluster-host>:6432/<db>?sslmode=verify-full
      yandexSaKeyJsonEnv: DOPUSK_PG_MDB_SA_KEY_JSON
    reconcileCeiling: observe
```

The worker signs PS256 JWTs locally from `yandexSaKeyJsonEnv`, exchanges them for cached IAM tokens, creates IAM-authenticated cluster users (`AUTH_METHOD_IAM`), manages `grants` and `login` via the Managed PostgreSQL v1 API and Operations API, and uses the target SQL connection for catalog verification and session termination. Each concurrent Yandex MDB user mutation uses one dedicated connection to the dopusk database configured by `db.urlEnv`. The worker waits there for a cluster-user advisory lock before checking out a target connection. PostgreSQL limits the wait to 150 seconds and the worker retries on timeout. The worker enables TCP keepalive on the lock connection and holds the lock through the API operation and any session termination while that connection is live. If it detects a lost lock session, it skips subsequent writes and retries. A write already in progress can still finish. When `urlEnv` omits a password, the worker authenticates to PostgreSQL using the same cached Yandex IAM token. Allow worker egress to both the PostgreSQL cluster and Yandex Cloud API endpoints in the installation's NetworkPolicy, and verify live cluster connectivity with **Test connection**.

`connection.auth.connLimit` is the number of connections the cluster reserves for each user that dopusk creates, in `personal` and `jit` modes: an integer of 1 or more, `10` by default, one value for the whole system. Without a limit the provider reserves 50 connections per user. The limit is sent only when a user is created: an existing user keeps its limit, and a repeated creation, a grant, a revocation, offboarding, and reactivation never change it. The provider documents 10 as the minimum in session pooling, where the limit applies to every host of the cluster; check values 1–9 on the cluster in its pooling mode before you use them. The sum of the limits of all users must stay within `max_connections` minus 15 service connections per host. When it is exceeded, creating a user fails with `yandex_mdb_connection_budget_exceeded`: free reserved connections or lower `connLimit`, then retry.

Set `connection.auth.databases` to the databases dopusk-managed users should be able to connect to. In a cluster with multiple databases, Odyssey can return `FATAL: odyssey: user blocked` for a database missing from the user's Managed PostgreSQL permissions, even when the user's group role has SQL `CONNECT` and `SELECT` privileges. Enter a nonempty list of unique database names. Each name may contain up to 63 Latin letters, digits, underscores, and hyphens. The names `postgres`, `template0`, and `template1` are reserved. [Yandex Cloud database naming rules](https://yandex.cloud/en/docs/managed-postgresql/operations/databases)

If you omit `databases`, new users receive access to the database in `secrets.urlEnv`, and existing users keep their current database permissions. If you set the list, new users receive exactly those databases. Include the URL database in the list if users need access to it. The list also fills **Databases** in the **How to connect** dialog of a person's active grant in **My access**, in the order you set.

On the next grant or extension, dopusk adds any missing databases from the configured list to the existing user's permissions. Users keep access to databases granted manually, through another dopusk system, or previously included in the list. When several systems share a `clusterId`, concurrent grants for the same IAM user preserve the database permissions and roles added by each system, even when their `urlEnv` values point to different databases. The group's SQL privileges still determine what users can do in each database.

### Yandex Managed PostgreSQL password sign-in

On a `yandex_mdb` system, `connection.auth.method` selects the sign-in method: `iam` (default) or `password`. With `password`, dopusk creates each cluster user as `dopusk_<lowercased login>` with a password it generates, delivers the password to its holder once through the browser, and replaces or disables it when access changes. People need no Yandex Cloud account and no IAM binding. The method has its own rules:

- `connection.auth.reissue` sets whether an effective grant may order a new password: `repeatable` (default) lets an accepted order issue a new password at any time, one open order per account; `once` delivers one password per access period, and an order after a delivery in the period is refused with `password_reissue_off`. An issuance whose pickup expires unclaimed does not count. The key is rejected with `method: iam`.
- Email delivery is required for a password order and issuance: enable `notify.email` as in [Email](#email) and keep a usable email address on each holder's person record. An order is refused with `409 mail_not_configured` when email delivery is disabled or `409 email_missing` when the holder has no usable address; the worker checks the same two conditions before the password write, and a task that finds either fails with that code and makes no write. An accepted order enqueues a task; the task writes a new password to the cluster user, and then in one transaction enqueues the notification to the holder (a `pending` notification row and its `notify` task) and saves the sealed pickup. If the notification cannot be enqueued after the write, no pickup is stored, so no password is delivered without its email notification being enqueued. The notification task sends the email afterwards: when SMTP becomes unavailable after the notification is enqueued, the issuance and pickup can still complete while the email has not been sent. The email names only the system, the user name and the time of the issuance, never the password.
- `accounts: jit` is required: `method: password` with `accounts: personal` fails at startup. `federationId` is rejected with `method: password` and applies only to `method: iam`; `adoptExisting` does not apply.
- One password system per cluster: two `yandex_mdb` systems on the same `clusterId` cannot both use `method: password`, which fails at startup. Two `yandex_mdb` systems on one cluster, one of them with the password method, must keep the `roles` of each apart from both the `roles` and the `accountRoles` of the other; an overlap in either direction fails at startup. Their `accountRoles` may overlap. Duplicate the privileges into a separate group role for the password system.
- `dopusk_` is reserved for dopusk on clusters with a password system. The user name is `dopusk_` followed by the login converted to lowercase with `toLowerCase`, at most 63 characters. The converted login must be 1 to 56 characters of lowercase Latin letters `a-z`, digits, `_`, `-`, `.` and `@`; the check applies to the converted string, so uppercase letters become lowercase, and a character whose lowercase is outside that set or a converted login longer than 56 characters is rejected. A login that gives no valid name fails with `yandex_mdb_user_name_invalid` before any cluster call. Whether Yandex Cloud `users.create` accepts `.` and `@` is verified on a live installation after release; without them the alphabet narrows to lowercase Latin letters, digits, `_` and `-`. The name is kept for the life of the account, and a later login change does not rename it. Do not create or replace `dopusk_` users by hand: the ownership check relies on that reservation.
- The worker service account needs `managed-postgresql.editor` on the cluster and `dopusk_conn` needs `mdb_admin` in its Managed PostgreSQL user `grants` (which provides `pg_signal_backend`), as for IAM users. The password method needs no organization-level role and no Lockbox role; dopusk does not use Connection Manager. Allow `worker` egress to the Yandex Cloud API endpoints (`iamEndpoint`, `mdbEndpoint`, `operationEndpoint`) and to the cluster host on port 6432. Let clients reach the cluster host on port 6432 with `sslmode=verify-full`.

```yaml
systems:
  - code: pg-mdb-password
    name: Managed PostgreSQL password
    type: postgres
    connection:
      accounts: jit
      roles: [app_ro_password]
      accountRoles: []
      auth:
        provider: yandex_mdb
        clusterId: c9q1234567890abcdef1
        method: password
        # Order a new password each time (default), or allow one delivered password per access period:
        reissue: repeatable
        # Optional custom HTTPS API origins (defaults: iam/mdb/operation.api.cloud.yandex.net):
        # iamEndpoint: https://iam.api.cloud.yandex.net
        # mdbEndpoint: https://mdb.api.cloud.yandex.net
        # operationEndpoint: https://operation.api.cloud.yandex.net
    secrets:
      urlEnv: DOPUSK_PG_MDB_PASSWORD_URL # postgresql://dopusk_conn@<cluster-host>:6432/<db>?sslmode=verify-full
      yandexSaKeyJsonEnv: DOPUSK_PG_MDB_SA_KEY_JSON
    reconcileCeiling: observe
```

`connLimit`, `databases` and custom API origins work as in the IAM example above. The live checks of [ADR-0022](./adr/0022-yandex-mdb-password-credentials.md#verification-on-a-live-installation), including `login: false` refusing connections, a password write moving an MD5 user to SCRAM, and whether `users.create` accepts `.` and `@`, are run on a live installation after release.

### Yandex IAM subject ID of a person

A person signs in to the cluster with an IAM token only as a user named with their IAM subject ID, in its exact case. dopusk never uses the login, the Keycloak user ID, or the email as that ID. It names each cluster user it creates with the ID, never with the login: the user name keeps the exact case and is not shortened. Where the ID comes from depends on the `yandex_mdb` system:

- with `connection.auth.federationId`, [through the identity federation](#through-the-identity-federation): dopusk manages the person's account in Yandex Cloud;
- without it, [from a protected attribute](#without-a-federation): an administrator creates the account in Yandex Cloud and fills in its ID.

#### Without a federation

dopusk takes the ID from one source: a protected user attribute of the Keycloak sign-in system (`auth.identitySystem`).

1. In the realm, declare the attribute under **Realm settings → User profile**, for example `iamSubjectId`, with view and edit permissions for administrators only. Users must not be able to edit it: the value decides which database user is theirs. Do not leave it as an unmanaged attribute, and do not fill it through a mapper from a source the user controls.
2. Set one value for each person: the ID of their user in Yandex Cloud (the **ID** field in Identity Hub), not the user name, the email, or the federation ID, and without the `federatedUser:` or `userAccount:` prefix of a role binding. A usable value has 1 to 63 visible ASCII characters without `:` and is unique in the realm, including users dopusk has not imported as people. A missing, repeated or malformed value is not replaced by anything else.
3. Name the attribute in the connection of the sign-in system:

   ```yaml
   systems:
     - code: keycloak
       type: keycloak
       connection:
         personAttributes:
           yandexIamSubjectId: iamSubjectId
   ```

4. Refresh the snapshot of the sign-in system: **Systems → Keycloak → Refresh snapshot**, or wait for `snapshot.interval` (15 minutes by default). dopusk sees a changed value only after a successful refresh. The admin snapshot API does not return the attribute.
5. Grant each person the `managed-postgresql.clusters.connector` role on the cluster in Yandex Cloud. This is the installation's job: dopusk manages the database users of the cluster and never changes IAM access bindings.

On this path dopusk creates, grants and re-enables a user only under the ID the sign-in snapshot holds at that moment. If the attribute has no usable value, the task fails with `yandex_mdb_iam_subject_missing`: set the attribute, refresh the snapshot, then retry. When the ID belongs to another account or another person, or a cluster user of that name already exists and does not use IAM authentication, it fails with `yandex_mdb_iam_subject_conflict`. In both cases dopusk changes neither the cluster nor the link of the account. `adoptExisting` does not adopt such a user: only a user that already uses IAM authentication under the ID is linked as it is.

Accounts created before this naming rule carry the lowercased login as their name. New grants and re-enabling on them fail: with `yandex_mdb_iam_subject_missing` while the person's attribute has no usable value, and with `yandex_mdb_iam_subject_conflict` once it holds an ID that differs from the stored name; revocation and disabling keep working on the stored name, even when the attribute is missing. Move them one by one with the [administrator procedure](./ADMIN.md#yandex-managed-postgresql-moving-old-accounts-to-iam-subject-ids).

#### Through the identity federation

dopusk manages the person's account in Yandex Cloud through a SAML federation from the Keycloak sign-in system (`auth.identitySystem`) to your organization ([ADR-0019](./adr/0019-yandex-identity-federation.md)). When it creates the cluster account, `worker` writes the person's Keycloak user ID into a user attribute, adds the federated user with that NameID to the federation or finds the existing one, and names the cluster user with the ID of that federated user. The person does not have to sign in to Yandex Cloud first. Disabling the account also suspends the federated user, unless another enabled account of the person is named by the same ID; a new grant or enabling the account reactivates the federated user. A failed suspension does not undo the disable and is recorded in the audit log.

**Yandex Cloud**

Create the federation before the Keycloak SAML client: the client is registered under the federation's ACS URL, so the federation has to exist first.

1. In the organization, create a SAML federation for the realm as in the [Yandex Cloud guide for Keycloak](https://yandex.cloud/en/docs/tutorials/security/integration-keycloak), but with automatic user creation turned off (with `yc`, leave out `--auto-create-account-on-login`), and add the signing certificate of the realm to it. Do not reuse a federation where people already sign in with another NameID: changing the NameID cuts them off from their existing accounts. Then copy the value of the **ACS URL** field from the federation info page: it is the Client ID of the Keycloak SAML client, and Yandex Cloud sends it as the SAML `Issuer` of its requests. It currently has the form `https://auth.yandex.cloud/federations/<federation-id>`.
2. Bind the connection role once to the system group of the federation, instead of to each person:

   ```sh
   yc managed-postgresql cluster add-access-binding <cluster-id> \
     --role managed-postgresql.clusters.connector \
     --subject system:group:federation:<federation-id>:users
   ```

3. Give the service account of `worker` two federation roles on the organization, besides `managed-postgresql.editor` on the cluster:

   ```sh
   yc organization-manager organization add-access-binding <organization-id> \
     --role organization-manager.federations.userAdmin \
     --subject serviceAccount:<service-account-id>
   yc organization-manager organization add-access-binding <organization-id> \
     --role organization-manager.federations.viewer \
     --subject serviceAccount:<service-account-id>
   ```

   `userAdmin` covers adding and removing federated users, and `viewer` covers reading the organization, its federations and its users ([Yandex Identity Hub roles](https://yandex.cloud/en/docs/organization/security/)). Grant both: on a live installation, the lookup of federated users (`listUserAccounts`) failed with HTTP 403 under `userAdmin` alone, and with both roles adding and reactivating federated users worked. Yandex Cloud does not offer these roles on a single federation. They apply to the whole organization, and `userAdmin` also lets the holder of the key delete the MFA factors of federated and local users and end their sessions. Suspension (`suspendUserAccounts`) has not yet been verified against Yandex Cloud, so verify a test grant, IAM sign-in, and suspension before enabling federation in production.

**Keycloak**

1. In the realm, declare an attribute under **Realm settings → User profile**, for example `yandexNameId`, with view and edit permissions for administrators only: a person who could edit it could enter another person's ID and take over their cloud account and database user. dopusk writes the value, the person's Keycloak user ID.
2. Create the SAML client for the federation as in the same guide, with the federation's ACS URL as its **Client ID**. In the client:
   - set **Name ID format** to `persistent` and turn on **Force Name ID format**;
   - under **Client scopes**, open the dedicated scope of the client and add the **User Attribute Mapper For NameID** mapper by configuration, with **Name ID Format** `urn:oasis:names:tc:SAML:2.0:nameid-format:persistent` and **User Attribute** `yandexNameId`.

   Keycloak applies the mapper only when the two formats match; otherwise it sends its own value, and the person cannot sign in. A person whose attribute is still empty cannot sign in through this client.

dopusk cannot write the attribute of a protected account, such as a dopusk administrator, the break-glass account, or a holder of a `realm-management` role (see [Keycloak realm](#2-keycloak-realm)). An administrator sets it once by hand to the person's Keycloak user ID: dopusk accepts a value that already matches, and otherwise refuses with `protected_account`.

**dopusk**

Name the attribute in the connection of the sign-in system and the federation in the connection of each `yandex_mdb` system that uses it:

```yaml
systems:
  - code: keycloak
    type: keycloak
    connection:
      personAttributes:
        federationNameId: yandexNameId
  - code: pg-mdb
    type: postgres
    connection:
      auth:
        provider: yandex_mdb
        clusterId: c9q1234567890abcdef0
        federationId: bpf1234567890abcdef0
        # Optional custom HTTPS API origin (default: https://organization-manager.api.cloud.yandex.net):
        # organizationEndpoint: https://organization-manager.api.cloud.yandex.net
```

A `yandex_mdb` system with `federationId` while the sign-in system has no `federationNameId` is a configuration error at startup. In federation mode, grant sync skips checking the `yandexIamSubjectId` attribute. A person without an enabled Keycloak account fails with `yandex_mdb_iam_subject_missing`; an ID that already names another person's account fails with `yandex_mdb_iam_subject_conflict`. To move an installation that already uses the attribute, see the [administrator procedure](./ADMIN.md#yandex-managed-postgresql-moving-to-the-identity-federation).

**People**

After their first access is granted, each person signs in to Yandex Cloud with one command:

```sh
yc init --federation-id=<federation-id>
```

To connect to a database, they need the `psql` client installed and run:

```sh
yc managed-postgresql connect --id <cluster-id> --db <database>
```

The CLI keeps the IAM token from the sign-in for [no more than 12 hours](https://yandex.cloud/en/docs/cli/operations/authentication/federated-user) and opens a local proxy to the cluster ([command reference](https://yandex.cloud/en/docs/managed-postgresql/cli-ref/connect)), so they need no SSL certificate, host name or public access to the hosts ([connecting with IAM authentication](https://yandex.cloud/en/docs/managed-postgresql/operations/connect/clients#iam)). Yandex Cloud does not describe connecting with `psql` directly and an IAM token as the password.

If the command fails with `could not list master hosts: rpc error: code = PermissionDenied desc = Permission denied`, check that the person may view the hosts of the cluster, for example with `managed-postgresql.auditor` on the cluster. The message reports that listing the hosts of the cluster was denied, and that role [includes viewing hosts](https://yandex.cloud/en/docs/managed-postgresql/security/).

## Connecting a Kubernetes cluster

Configure this connector in the application's `config.yaml` on a deployment
that manages that file directly. The release chart's `systems` values reject
`type: kubernetes`. The steps below use application configuration and
deployment-managed worker secrets.

Each target cluster is a separate `kubernetes` system and requires Kubernetes 1.30 or later. Set up human authentication through the same issuer as dopusk and verify the username mapping before granting access. See [Kubernetes access](./ADMIN.md#kubernetes-access).

1. In the target cluster, choose the managed namespaces and create a namespace for the connector's ServiceAccount if needed. Adapt `deploy/kubernetes/rbac.yaml` and `deploy/kubernetes/fence.yaml` together. The ServiceAccount name and namespace must match the identity in `fence.yaml`. Keep its namespace and all infrastructure namespaces out of the managed set. Use one namespaced RoleBinding for each managed namespace and keep the `bind` rule restricted to the named ClusterRoles.
2. Set `connection.scope.namespaces` to the same managed namespaces, `connection.levels` to the same ClusterRoles in ascending order, and `connection.subject.prefix` to the prefix in the admission policy and the API server's OIDC mapping. Reserve that prefix for human users of the configured issuer. Review the actual permissions of each ClusterRole, including aggregated rules. Add infrastructure namespaces to `connection.denyNamespaces` and break-glass usernames to `connection.protectedSubjects`.
3. Apply the admission policies and their bindings using a cluster administrator context. Then apply the RBAC manifest. The policies use `Deny` and validate this ServiceAccount's writes, including the stored binding on delete. Keep the policy and binding names from the examples so the checks can identify the denials.
4. Request an expiring API token for the dedicated ServiceAccount with `kubectl create token dopusk-connector -n dopusk --duration=24h`. Pipe its output directly into your secret store. Use the actual expiration granted by the API server when scheduling renewal. Map `systems[].secrets.tokenEnv` to `DOPUSK_KUBERNETES_TOKEN` and inject that variable only into the worker environment. Restart `worker` on rotation so it picks up the new token.
5. Set `connection.server` to the target's HTTPS API URL. For a private CA, set `connection.caCert` to the PEM CA bundle. Allow worker egress to the endpoint and port in the deployment's network policy. Run `dopusk config print` to validate the configuration, then run `dopusk migrate` to sync the system.

```yaml
systems:
  - code: k8s-prod
    name: Production Kubernetes
    type: kubernetes
    connection:
      server: https://k8s.example.com:6443
      subject:
        claim: sub
        prefix: "oidc:"
      levels: [view, edit, admin]
      scope:
        namespaces: [payments, billing]
      denyNamespaces: [kube-system, dopusk]
      protectedSubjects: ["oidc:break-glass"]
    secrets:
      tokenEnv: DOPUSK_KUBERNETES_TOKEN
    reconcileCeiling: observe
```

Secret key (in `worker`'s environment only): `DOPUSK_KUBERNETES_TOKEN` (`secrets.tokenEnv`).
6. In **Systems**, test the connection and resolve permission warnings. Refresh the snapshot and check the namespaces, the cluster if enabled, and their access levels. Start with `reconcileCeiling: observe` and use the [reconciliation rollout](./ADMIN.md#reconciliation-and-drift) before enabling enforcement.

### Opt in to cluster-wide access

Set `connection.scope.cluster: true` to enable the `cluster` catalog object.
Set `connection.clusterLevels` to the ordered ClusterRoles the system may grant.
It defaults to `[view]`. Keep that list identical to the cluster admission
policy's ladder and to the `bind` rule's `resourceNames` in
`dopusk-connector-clusterbindings`. Allow named `get` on the union of both
ladders in `dopusk-connector-read`. Use the same OIDC prefix in both policies.

At cluster scope, the built-in `edit` and `admin` roles, and any role that can
read Secrets or create Pods, are equivalent to cluster administration.
Put every catalog item that can grant any of those roles in the privileged
approval class.

The separate cluster role permits `get`, `list`, `create` and `delete` for
ClusterRoleBindings. Apply the mandatory cluster admission policy and its
binding before granting those permissions. The RBAC example defines the role.
Create the binding to the connector ServiceAccount explicitly once the policy
is in place.

```sh
kubectl create clusterrolebinding dopusk-connector-clusterbindings \
  --clusterrole=dopusk-connector-clusterbindings \
  --serviceaccount=dopusk:dopusk-connector
```

The connection check verifies that a valid dry-run create succeeds and that the
cluster policy rejects a binding with a foreign name. Run the
[live verification](#verifying-kubernetes) on a test cluster before the pilot.

For Kubernetes RBAC and admission details, see the [Kubernetes RBAC reference](https://kubernetes.io/docs/reference/access-authn-authz/rbac/) and the [ValidatingAdmissionPolicy reference](https://kubernetes.io/docs/reference/access-authn-authz/validating-admission-policy/).

## Connecting an SSH certificate authority

Generate a separate Ed25519 CA key pair for each trust zone and store the private key in the installation's secret store. Inject its complete unencrypted OpenSSH or PKCS#8 PEM value into the `worker` environment only.

This release signs with Ed25519. The planned hybrid option, `ssh-mldsa44-ed25519`, is unavailable. Use the default and leave `caAlgorithm` unset.

```bash
ssh-keygen -t ed25519 -N '' -f dopusk_user_ca
```

Add the system to `systems` in the Helm values or the application configuration. Paste the contents of `dopusk_user_ca.pub` into `caPublicKey`. With Helm, add the private key to the Secret named by `secrets.worker.existingSecret` under the name from `caPrivateKeyEnv`.

```yaml
systems:
  - code: ssh-prod
    name: Production servers
    type: ssh-ca
    reconcileCeiling: "off"
    connection:
      caPublicKey: "<contents of dopusk_user_ca.pub>"
      additionalTrustedKeys: []
      certTtl: 8h
      hostGroups:
        web-prod: [deploy, audit]
    secrets:
      caPrivateKeyEnv: DOPUSK_SSH_PROD_CA_KEY
```

The certificate lifetime defaults to `8h` and accepts whole hours up to `24h`. Trusted public keys, including rotation keys in `additionalTrustedKeys`, are unique to each SSH system. `forbiddenLogins` defaults to `[root]`.

`connection.extensions` defaults to `[permit-pty]` so SSH sessions can allocate a terminal. An explicit list replaces the default. Use `extensions: []` for automation that needs no certificate extensions. Allowed values are `permit-pty`, `permit-agent-forwarding`, `permit-port-forwarding`, `permit-X11-forwarding`, `permit-user-rc`, and `no-touch-required`.

Agent, port, and X11 forwarding are disabled by default. Agent forwarding lets processes with access to the agent socket on the remote host authenticate with identities loaded in your local agent. Port forwarding can expose services reachable from the client or server to other networks. For SSH jump hosts, prefer `ssh -J` over agent forwarding. [OpenSSH client manual](https://man.openbsd.org/ssh.1)

For a tunnel-only zone, use a separate `ssh-ca` system with its own CA and set `extensions: [permit-port-forwarding]`. To allow only local forwarding to specific destinations, set `AllowTcpForwarding local` on the zone's hosts and add `permitopen` before each principal in `AuthorizedPrincipalsFile`, for example `permitopen="192.0.2.10:5432" web-prod.deploy`. [OpenSSH server configuration](https://man.openbsd.org/sshd_config.5) and [key options](https://man.openbsd.org/sshd.8#AUTHORIZED_KEYS_FILE_FORMAT)

`connection.sourceAddresses` is an optional list of IPv4 or IPv6 addresses and CIDR ranges. It becomes a `source-address` critical option, which requires the client address seen by `sshd` to match a list entry. The default empty list adds no source-address restriction.

Run the normal migration step to register the system. In **Systems**, open it, run **Test connection**, and refresh the snapshot. The connection check verifies that the worker's Ed25519 private key matches `caPublicKey`. Import the snapshot into the catalog to create one draft for each group and local login in `hostGroups`. In this example the drafts have principals `web-prod.deploy` and `web-prod.audit`. Manage which hosts belong to each group in your infrastructure configuration.

Use the **Server setup** section on the system page when configuring OpenSSH. The example files in `deploy/examples/ssh/` show the drop-in and principals file. Install them through your infrastructure tooling on hosts in the trust zone where `sshd` includes `/etc/ssh/sshd_config.d/*.conf`.

```text
# /etc/ssh/sshd_config.d/40-dopusk.conf
TrustedUserCAKeys /etc/ssh/dopusk_user_ca.pub
AuthorizedPrincipalsFile /etc/ssh/auth_principals/%u
```

Put `caPublicKey` and any `additionalTrustedKeys` into `/etc/ssh/dopusk_user_ca.pub`, one key per line. Create one principals file per local account, owned by `root:root` with mode `0644`. For example, on hosts in `web-prod`, put `web-prod.deploy` in `/etc/ssh/auth_principals/deploy`. Provision local accounts and their `sudo` rules with your infrastructure tooling. Before reloading `sshd`, validate its syntax with `sshd -t` and confirm both settings in `sshd -T`. Keep an emergency SSH account or key managed outside dopusk so operators can still connect if issuance is unavailable.

With an active grant, the holder opens **My access → Get SSH certificate**,
provides their public key and downloads the signed certificate. Administrators
can inspect a person's certificates under **People**. See [SSH access items](./ADMIN.md#ssh-access-items)
for catalog and audit details.

For rotation and emergency removal of trust, see [ADR-0008](./adr/0008-ssh-certificate-authority.md) and the [credential compromise runbook](./runbooks/credential-compromise.md#compromised-ssh-certificate-authority).

## Connecting Tailscale and Headscale

Follow [the administrator setup](./ADMIN.md#tailscale-and-headscale) to create the
credentials and declare the groups. Add the relevant entries to `systems`.

```yaml
systems:
  - code: tailscale
    name: Tailscale
    type: tailscale
    connection:
      tailnet: "-"
      oauthClientId: example-client
      scope:
        groups: [staff]
    secrets:
      oauthClientSecretEnv: DOPUSK_TAILSCALE_OAUTH_CLIENT_SECRET
    reconcileCeiling: observe
  - code: headscale
    name: Headscale
    type: headscale
    connection:
      baseUrl: https://headscale.example.com
      scope:
        groups: [staff]
    secrets:
      apiKeyEnv: DOPUSK_HEADSCALE_API_KEY
    reconcileCeiling: observe
```

`tailnet: "-"` uses the tailnet associated with the Tailscale OAuth client.
Give the worker HTTPS egress to `api.tailscale.com` and the configured
Headscale URL as applicable. Use HTTPS for Headscale. An HTTP loopback
address is allowed for local verification.

With Helm, store each credential in `secrets.worker.existingSecret` under
the key named by its environment variable in `systems[].secrets`. Use
`secrets.worker.connectorKeys` if a credential has a different Secret or key
name. When running without Helm, set the variables in the worker's
environment. Run the normal migration step to register the systems, then
check each connection and refresh its snapshot in the panel.

## Connecting Sentry

dopusk connects to one organization of a self-hosted Sentry (24.10 or newer) through the REST API. Under SAML or OIDC sign-in, Sentry adds a `member` at first login; dopusk manages the organization role and the team memberships of these members from there.

**Team memberships only:** create a **Custom Internal Integration** of the organization (**Settings → Developer Settings → Custom Integrations**) and copy its token ([Sentry documentation](https://docs.sentry.io/integrations/integration-platform/internal-integration/)). Give it these permissions:

| Permission | Scope | Used for |
| --- | --- | --- |
| **Organization: Read** | `org:read` | Connection check and the link to the organization |
| **Team: Read** | `team:read` | Snapshot of the teams and their members |
| **Team: Write** | `team:write` | Adding and removing team members |
| **Member: Read** | `member:read` | Snapshot of the members and their pending invitations |
| **Member: Write** | `member:write` | Inviting members and changing the organization role |
| **Member: Admin** | `member:admin` | Removing members from the organization |

**Organization roles (`orgRole`) and organization member removal (revoke of a standalone `orgRole` or offboarding):** on Sentry 24.10+, an Internal Integration's service user is not an `OrganizationMember`, so `PUT /members/:id/` and `DELETE /members/:id/` can be rejected with `system_denied` ("You do not have permission to set that org-level role"). Use a **User Auth Token** of a dedicated service account holding the `owner` role instead, and list that account in `connection.protectedAccounts` and in `connection.import.excludeAccounts`, because its role stays outside dopusk.

- An **Organization Auth Token** carries `org:ci` for CI and cannot manage members. A Custom Internal Integration token covers team memberships only. When Sentry refuses a role with `system_denied` ("You do not have permission to set that org-level role"), the token cannot grant it: for organization roles and organization member removal use the **User Auth Token** of a dedicated service account that holds the `owner` role, and list that account in `connection.protectedAccounts` and in `connection.import.excludeAccounts`, because its role stays outside dopusk.
- `connection.baseUrl` is the root of the instance over HTTPS; an HTTP loopback address is allowed for a local check. The connector does not follow redirects. For Sentry SaaS, set the regional host (`https://us.sentry.io` or `https://de.sentry.io`). `connection.caCert` holds the PEM bundle of a private certificate authority.
- A catalog item names the organization role (`object: "orgRole"`) or one team (`object: "team:<slug>"`). `orgRole` takes a default `level` and an optional `maxLevel`, from `member` through `admin` and `manager` to `owner`; without a role it grants `member`. Keep one catalog item per object, as for a GitLab group.
- A team membership needs the base organization role. A grant of a team to a person outside the organization first adds them as `member`: with `connection.createAccounts: true` by invitation (`connection.sendInvite: false` creates the invitation without an email), otherwise the grant fails with `account_missing`. dopusk links people and members by their lowercased email. An invitation that is still pending is linked by its email too and is never invited again.
- **Release and offboarding**: revoking an `orgRole` grant demotes the member to `member` while they keep a team, and removes them from the organization otherwise. Revoking the last team leaves the base role in place; the `orgRole` item removes it under `enforce` or after **Enforce** on the reported extra access. If `orgRole` is not added to the catalog, that residual `member` role is neither visible nor tracked by reconciliation. Offboarding removes the member from the organization together with every team, including teams without a catalog item; `offboardingUnmanagedAccess: keep` does not keep them.
- **Protected accounts**: active dopusk administrators and `connection.protectedAccounts` (emails or member IDs) cannot be disabled through dopusk, and for `connection.protectedAccounts` the connector also refuses every change or removal of the organization role with `protected_account`; their team memberships stay grantable. Reconciliation does not skip these accounts. List in `connection.import.excludeAccounts` every account whose role is managed outside dopusk, such as the service account of a user token or an administrator without a grant: otherwise the `orgRole` item reports the account as extra access, and `enforce` on that item demotes or removes every reported account except those in `connection.protectedAccounts`, whose item stays open with `protected_account`. The connector never demotes or removes the last owner who accepted the invitation under an active user, in every reconciliation mode; such a change ends with `protected_account`.
- `connection.import.excludeGroups` takes objects such as `team:backend-core`; `excludeAccounts`, `serviceAccounts`, `legacyAccounts` and `externalAccounts` work as for GitLab.
- Internal integration tokens do not expire by themselves. Put the rotation date into `secretExpiresAt`.

```yaml
systems:
  - code: sentry
    name: Sentry
    type: sentry
    connection:
      baseUrl: https://sentry.example.com
      organizationSlug: example-org
      createAccounts: true
      protectedAccounts:
        - dopusk-sentry@example.com
      import:
        excludeGroups: [team:backend-core]
        excludeAccounts: [dopusk-sentry@example.com]
    secrets:
      tokenEnv: DOPUSK_SENTRY_TOKEN
    secretExpiresAt: "2027-06-01"
    reconcileCeiling: observe
```

Secret key in `dopusk-worker-secrets` (`secrets.worker.existingSecret`, passed to `worker` only): `DOPUSK_SENTRY_TOKEN` (`secrets.tokenEnv`). Give `worker` HTTPS egress to the host of `connection.baseUrl` in `networkPolicy.worker.egress`.

In the panel, run **Check connection**: it names a missing scope. Refresh the snapshot and open **Import**. The group import lists the teams and the organization role; an imported `orgRole` item starts with the role `member`. Set `level` and `maxLevel` through the admin API (`PATCH /api/admin/entitlements/:id`) before the membership import: the import stores the role of a member only when it lies within that range and lists the others as orphans. The catalog form does not offer the roles of Sentry yet. See [ADOPTION.md §5 (Sentry)](./ADOPTION.md#sentry) for the access paths outside dopusk to review before enabling `enforce`.

## Connecting systems from the panel

Administrators can connect a second GitLab, a GitHub App, a Google Workspace domain, a tailnet or a Headscale server from the panel without a redeploy. Keycloak, the SSH CA, the VPN gateway, Kubernetes, PostgreSQL and Sentry stay in `systems[]`. When both use one `code`, the configuration wins. See [ADR-0016](./adr/0016-panel-systems.md).

1. **Switch the panel path on.** With the chart, set `panelSystems` in the values and upgrade the release. The chart writes the block into the configuration that `api`, `worker` and `migrate` read, and both Deployments roll. Without the chart, add the same block to the configuration of `api` and `worker` and restart both:

```yaml
panelSystems:
  enabled: true
  secretsDir: /run/dopusk/panel-secrets
  allowedHosts:
    - gitlab.example.com
    - "*.example.com"
```

   The chart writes the block only while `enabled` is `true` (the default is `false`). It refuses `enabled: true` without a `secretsDir` or without a host, a relative `secretsDir`, and a host that has a scheme, a port, a path, one label or an IP address.

   `allowedHosts` is the trust boundary for panel credentials: host names or `*.` suffixes with at least two labels. The API refuses to save a system with an address outside the list, and the worker sends a credential only to a listed host. Only HTTPS addresses without user information count; IP addresses and single-label names are refused. The port is not checked: any port of a listed host is accepted. The worker does not follow a redirect from a listed host to another one. An empty list allows no host. List the fixed API hosts of the connectors that have no address of their own: `*.googleapis.com` for Google Workspace and `api.tailscale.com` for Tailscale. A GitHub App connection that leaves `baseUrl` out uses `https://api.github.com`, so list `api.github.com` for it.
2. **Mount the credential directory into `worker`.** `secretsDir` is an absolute path inside the container of `worker`; `api` does not mount it. Put one file per credential: the file name uses lowercase letters, digits, `.`, `_` or `-` and up to 64 characters; the content is the credential without trailing line breaks. The worker reads a file at the moment a job needs it and answers a file name only with `found` or `missing`.

   With the chart, keep the credentials in a Secret of the release namespace, one key per file, and mount each key as its own file through `worker.extraVolumes` and `worker.extraVolumeMounts` ([Extra environment and volumes](#extra-environment-and-volumes)). The key is the file name:

```yaml
worker:
  extraVolumes:
    - name: panel-secrets
      secret:
        secretName: dopusk-panel-secrets
  extraVolumeMounts:
    - name: panel-secrets
      mountPath: /run/dopusk/panel-secrets/gitlab-admin-token
      subPath: gitlab-admin-token
      readOnly: true
```

   Mount every file with `subPath`; do not mount the whole Secret on `secretsDir`. Kubernetes exposes the files of a mounted Secret as symbolic links, and `worker` refuses a symbolic link as a credential file. A credential added later is one more entry in `worker.extraVolumeMounts` and a rollout of `worker`. A file mounted with `subPath` does not follow a later change of the Secret: restart `worker` after rotating a credential.

| System type | The credential file holds |
|---|---|
| `gitlab` | Admin token |
| `github` | Private key of the GitHub App (PEM) |
| `google-workspace` | Service account key (JSON) with domain-wide delegation |
| `tailscale` | OAuth client secret |
| `headscale` | API key |

3. **Connect the system in the panel.** Open **Systems → Connect a system** and follow [Connecting a system from the panel](./ADMIN.md#connecting-a-system-from-the-panel): type, connection, scope, connection check, then enabling with `observe` or `off`. The panel asks for the file names only; a credential value has no field.

With `enabled: false` the panel refuses to connect, change or enable a system; reading and disabling stay available. A system that later appears in `systems[]` under the code of a panel system becomes a configuration system at the next `dopusk migrate`.

## Connecting a VPN gateway (Compose)

The Helm chart does not include VPN support: `systems[].type` in `deploy/chart/values.schema.json` still rejects `vpn`. Install VPN gateways (WireGuard, AmneziaWG, and OpenVPN) with Docker Compose using `deploy/compose/minimal/compose.vpn.yaml` and `deploy/compose/minimal/config.vpn.example.yaml`, or another deployment that passes `config.yaml` and `worker` environment variables directly.

From `deploy/compose/minimal/`:

```sh
install -m 644 config.vpn.example.yaml config.yaml
# Set DOPUSK_VPN_CLIENT_KEY, DOPUSK_SMTP_USER, DOPUSK_SMTP_PASSWORD, and
# for OpenVPN DOPUSK_VPN_OPENVPN_CA_KEY and DOPUSK_VPN_OPENVPN_TLS_CRYPT_KEY in .env
docker compose -f compose.yaml -f compose.vpn.yaml config -q
docker compose -f compose.yaml -f compose.vpn.yaml up -d
```

`compose.vpn.yaml` injects VPN and SMTP variables into `worker` alone (`api` and `migrate` receive none):

```yaml
systems:
  - code: vpn-eu
    name: VPN EU
    type: vpn
    reconcileCeiling: observe
    connection:
      agentUrl: https://vpn-eu.example.com:7443
      agentServerCertificates: |
        -----BEGIN CERTIFICATE-----
        <gateway agent certificate PEM>
        -----END CERTIFICATE-----
      agentClientCertificate: |
        -----BEGIN CERTIFICATE-----
        <worker client certificate PEM>
        -----END CERTIFICATE-----
      endpoints:
        wg:
          protocol: wireguard
          addressPool: 198.51.100.0/24
          publicAddress: vpn-eu.example.com:51820
          routes: [203.0.113.0/24]
    secrets:
      agentClientKeyEnv: DOPUSK_VPN_CLIENT_KEY
      # Required when an openvpn endpoint is configured:
      # openvpnCaKeyEnv: DOPUSK_VPN_OPENVPN_CA_KEY
      # openvpnTlsCryptKeyEnv: DOPUSK_VPN_OPENVPN_TLS_CRYPT_KEY
      # openvpnCaKeyPassphraseEnv: DOPUSK_VPN_OPENVPN_CA_PASSPHRASE
```

| Environment variable | `systems[].secrets` key | Required | Content |
|---|---|---|---|
| `DOPUSK_VPN_CLIENT_KEY` | `agentClientKeyEnv` | Always (`type: vpn`) | Worker's pinned self-signed mTLS client private key PEM |
| `DOPUSK_VPN_OPENVPN_CA_KEY` | `openvpnCaKeyEnv` | When an `openvpn` endpoint is configured | OpenVPN client CA private key PEM (`PKCS#1`, `PKCS#8`, or `SEC1`; RSA, P-256, or P-384) |
| `DOPUSK_VPN_OPENVPN_TLS_CRYPT_KEY` | `openvpnTlsCryptKeyEnv` | When an `openvpn` endpoint is configured | OpenVPN static control-channel key PEM (`tls-crypt` or `tls-auth`) |
| `DOPUSK_VPN_OPENVPN_CA_PASSPHRASE` | `openvpnCaKeyPassphraseEnv` | Only for an encrypted adopted CA key | Passphrase for `openvpnCaKeyEnv` |
| `DOPUSK_SMTP_USER`, `DOPUSK_SMTP_PASSWORD` | — | Always with the stock `compose.vpn.yaml` (`:?`), see below | SMTP relay credentials for profile emails |

Format multiline PEM keys in `.env` as a single double-quoted line with `\n` escapes (for example `printf 'DOPUSK_VPN_CLIENT_KEY="%s"\n' "$(awk '{printf "%s\\n", $0}' worker-client.key)" >> .env`). Keep `openvpnCaKeyPassphraseEnv` commented out in `config.yaml` unless `openvpnCaKeyEnv` is encrypted and `DOPUSK_VPN_OPENVPN_CA_PASSPHRASE` is non-empty: `worker` requires every variable listed in `systems[].secrets` to be set and non-empty at startup. In `compose.vpn.yaml`, the three OpenVPN variables default to empty (`:-`) so WireGuard/AmneziaWG-only Compose deployments can omit them. The stock `compose.vpn.yaml` requires `DOPUSK_SMTP_USER` and `DOPUSK_SMTP_PASSWORD` through `:?`, so Compose fails on variable substitution when they are unset or empty. For an SMTP relay without authentication, remove `userEnv` and `passwordEnv` from `config.yaml` and these two lines from `compose.vpn.yaml`.

For downloading, verifying and installing `dopusk-vpn-agent`, generating a dedicated OpenVPN client CA (`dopusk vpn-ca init`), configuring `server.conf`, and verifying issuance and revocation, see [Connecting a VPN gateway](./ADMIN.md#connecting-a-vpn-gateway). To adopt an existing OpenVPN PKI, see [Adopt Existing VPN Gateways](./ADOPTION.md#4-adopt-existing-vpn-gateways).

## Exposing the panel

The chart publishes the `api` Service (`service.port`, 80 by default). Two ways are built in, both off by default and independent of each other: turn on the one the cluster has, or neither when the installation brings its own object.

**Ingress** (`ingress.enabled: true`): `ingress.className`, `ingress.hosts[]`, `ingress.tls[]`. The TLS Secret lives in the release namespace.

**Gateway API** (`httpRoute.enabled: true`): the chart renders one `HTTPRoute` (`gateway.networking.k8s.io/v1`) in the release namespace that sends `httpRoute.pathPrefix` (default `/`) to the `api` Service.

```yaml
httpRoute:
  enabled: true
  parentRefs:
    - name: shared-gateway
      namespace: gateway-system
      sectionName: https
  hostnames:
    - dopusk.example.com
```

- The chart does not create the Gateway, the GatewayClass or a certificate. `parentRefs` (required) names a Gateway that exists; the listener, its TLS and the certificate belong to that Gateway.
- The Gateway API CRDs must be installed, and the listener must admit routes from the release namespace (`allowedRoutes.namespaces`: the default `Same` admits only the namespace of the Gateway) and the hostname of the route.
- The Gateway terminates TLS and talks plain HTTP to `api`. `app.baseUrl` stays the public `https://` address: links in notifications and the OIDC redirect URI are built from it.
- The NetworkPolicy of `api` must admit the pods of the Gateway data plane, which are the ones that open the connections to `api`: put the namespace where they run into `networkPolicy.api.ingress.from`. For Envoy Gateway that is `envoy-gateway-system` unless the installation runs the proxies elsewhere:

```yaml
networkPolicy:
  api:
    ingress:
      from:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: envoy-gateway-system
```

`api` compresses text static assets of the web panel (`br` and `gzip`) according to `Accept-Encoding`. A reverse proxy, Ingress, or Gateway in front of `api` does not need to configure static compression.

### Client address behind a proxy

`api` uses one client address for the rate limits of sign-in, sign-in links and `/mcp`, and records it on sessions and sign-in audit events. Only the designated nearest reverse proxy should reach `api`. In Kubernetes, enforce the NetworkPolicy of `api` and admit only that proxy in `networkPolicy.api.ingress.from`. In Compose, bind the port of `api` to loopback.

Without `http.trustedProxies`, or with an empty list (the default), `api` ignores the proxy headers only when the address of the connection is known and public, that is, outside the loopback, private and link-local ranges. Otherwise, including when the connection address is missing or cannot be parsed, the client address is the rightmost entry of `X-Forwarded-For` if it is a valid IP address, else `X-Real-IP` if it is valid, else the connection address. A peer on a private network that can reach `api` can therefore claim any client address. In this mode:

- The nearest proxy must overwrite `X-Forwarded-For` with the single verified client address, or make sure that address is the rightmost entry. It must also overwrite or strip any incoming `X-Real-IP`.
- In a chain of proxies, the nearest one must derive the client address from a trusted upstream hop. If it appends the address of the upstream proxy to the right instead, all users behind that proxy share one sign-in rate limit and that address is recorded on their sessions.

For a chain of proxies that each append the address they received the request from to `X-Forwarded-For`, list the proxies under `http.trustedProxies`, in `config.yaml` or, with the Helm chart, in the values:

```yaml
http:
  trustedProxies:
    - 192.0.2.0/28 # reverse proxies that connect to api
    - 198.51.100.10 # load balancer in front of them
```

Entries are IPv4 or IPv6 addresses and CIDR ranges, and an IPv4-mapped address such as `::ffff:192.0.2.1` matches IPv4 entries. A malformed entry makes the configuration invalid. The chart schema refuses an empty entry and an unknown key under `http`; a malformed address passes the schema and fails the `migrate` Job, so an install or upgrade stops before `api` and `worker` roll out. With a non-empty list:

- The list replaces the default ranges: a connection from an unlisted address, private ones included, is taken as the client and its proxy headers are ignored. List every proxy, including the one that connects to `api`. When the connection address is missing or cannot be parsed, the headers are still read.
- `api` reads `X-Forwarded-For` from right to left and takes the first address outside the list. Entries to the left of it, which the client can forge, are ignored. If every entry is listed, it takes the leftmost one.
- An entry that is not a bare IP address, for example one with a port or an IPv6 zone ID, ends the walk: the client address is the last listed entry passed, or else the connection address.
- `X-Real-IP` is read only when the request has no `X-Forwarded-For`, and counts only as a bare IP address. The proxy that connects to `api` must still overwrite or strip it.
- Keep the ranges as narrow as you can. A client whose own address is inside a listed range can choose the address `api` sees by sending `X-Forwarded-For`.

## Notification channels

Channels are values (`notify.channels`, `notify.routes`): the chart renders them into the `notify` section of the config and adds, for every channel with `webhookUrlEnv`, that variable to `worker` only. By default there are no channels: nothing is sent, and the Secret of `worker` needs no webhook.

```yaml
notify:
  channels:
    - name: team-chat
      adapter: pachka            # pachka, webhook (generic JSON), log or none
      webhookUrlEnv: DOPUSK_NOTIFY_WEBHOOK_URL
  routes:
    "*": team-chat               # default route; an event name routes that event
    "drift.detected": team-chat
```

- The webhook URL is a secret: put it under the key `webhookUrlEnv` in the Secret of `worker` (or point `secrets.worker.connectorKeys.<VARIABLE>` at another Secret and key). `api` and `migrate` never receive it.
- With exactly one channel and no routes, every event goes to that channel; with routes, an event without a route (and without `"*"`) is not sent. Helm checks each channel reference when it renders the chart. Set an inherited route to `null` in an overlay to remove it. An unknown event name in `routes` stops `worker` at start.
- `log` and `none` need no webhook. Adding or removing a channel changes the config, and the pods restart on the next upgrade; a changed webhook URL needs a restart of `worker` ([Operations](#operations)).

Valid event names for `notify.routes` (in addition to `"*"`):

| Event | Description |
|---|---|
| `request.awaiting_approval` | Request item is waiting for an approver's decision |
| `item.approved` | Request item approved |
| `item.rejected` | Request item rejected |
| `grant.active` | Grant provisioned and active in the target system |
| `grant.level_change_failed` | A requested change of the grant's access level failed |
| `grant.failed` | Grant provisioning failed |
| `revoke.failed` | Grant revocation failed |
| `grant.expiry_reminder` | Grant is approaching expiry |
| `grant.revoked` | Grant revoked |
| `request.auto_cancelled` | Pending request automatically cancelled after timeout |
| `offboarding.completed` | Person offboarding completed |
| `drift.detected` | Drift detected between expected and actual access |
| `drift.extra_removed` | Extra external access removed by drift enforcement |
| `drift.regrant_failed` | Failed to restore missing expected access during drift enforcement |
| `drift.account_enabled` | Linked account re-enabled from an account-state drift item |
| `drift.account_disabled` | Linked account disabled from an account-state drift item |
| `drift.account_failed` | Enabling or disabling a linked account from an account-state drift item failed permanently or ran out of retries |
| `secret.expiring` | System connector secret is approaching expiry |
| `secret.rejected` | System connector secret rejected by the target system |
| `vpn.device_created` | VPN device created for a browser profile order (email-only; never routed to a notification channel) |
| `vpn.profile_failed` | A VPN profile could not be delivered by email; the undelivered device is revoked |
| `role.granted` | Administrator role granted in the panel |
| `role.removed` | Administrator role removed in the panel |
| `role.first_admin` | First administrator bootstrapped at sign-in |
| `cli.role_changed` | User role changed via CLI |
| `cli.person_reactivated` | Person reactivated via CLI |
| `account.linked` | External account linked to a person |
| `account.failed` | Onboarding account creation failed |
| `drift.accepted` | Drift accepted as expected state |
| `entitlement.apply_failed` | Applying entitlement changes to existing grants failed |
| `entitlement.roles_changed` | Entitlement external roles updated |
| `settings.changed` | Admin settings updated |
| `request.for_recipient` | Access request submitted on behalf of another person |
| `item.cancelled_by_requester` | Request item cancelled by requester |
| `item.cancelled_retired` | Pending request item cancelled because the entitlement was retired |
| `extension.cancelled_retired` | Pending extension cancelled because the entitlement was retired |
| `extension.cancelled_grant_revoked` | Pending extension cancelled because the grant was revoked |
| `item.cancelled_grant_revoked` | Pending request item cancelled because the grant was revoked |
| `request.submitted` | Request submitted confirmation (email-only; never routed to a notification channel) |

## Email

Participants (the author, the recipient, approvers) get service emails in their own language next to the channel notifications. Email is off by default: with `notify.email.enabled: false` the chart renders nothing SMTP-related. `api` never talks to the relay; `worker` sends the mail.

```yaml
notify:
  email:
    enabled: true
    from: "dopusk <noreply@example.com>"
    smtp:
      host: smtp.example.com
      port: 587
      security: starttls         # starttls, tls or none
      user: dopusk               # omit for a relay without authentication
secrets:
  worker:
    smtp:
      enabled: true              # passes the password to worker only
networkPolicy:
  worker:
    egress:
      - ports:
          - 443
        ipBlock:
          cidr: 198.51.100.0/24
      - ports:                   # the SMTP relay
          - 587
        ipBlock:
          cidr: 203.0.113.25/32
```

- **Relay, port and TLS mode.** Use a relay of the installation (or a corporate one) that accepts mail from the cluster. The mode follows the port: `starttls` on 587, `tls` (implicit TLS) on 465, `none` only for a trusted relay inside the network on 25 or a local port. The relay certificate must be trusted by the image; for a private CA mount it through `worker.extraVolumes` and set `NODE_EXTRA_CA_CERTS` through `worker.extraEnv`, as in [Extra environment and volumes](#extra-environment-and-volumes).
- **SMTP account and password.** Set `notify.email.smtp.user` for a literal account name or set `notify.email.smtp.userEnv: DOPUSK_SMTP_USER` when the account name is stored in a Secret. Enable `secrets.worker.smtp.enabled` to pass the password. Both credentials are read from `secrets.worker.smtp.existingSecret`, which defaults to `secrets.worker.existingSecret`. The user key defaults to the variable name and can be overridden with `secrets.worker.smtp.userKey`. The password key and variable default to `DOPUSK_SMTP_PASSWORD` and can be overridden with `key` and `envName` in the same section. If a configured credential is missing, `worker` stops at startup and reports the variable name. For a relay without authentication, omit `user` and `userEnv` and leave the password mapping disabled.
- **Sender.** `from` is an address with an optional display name. The installation owns the domain of the address: publish an SPF record that allows the relay, sign the mail with DKIM at the relay, and add a DMARC policy; without them mail clients move the emails to junk. dopusk sends from the address as is and sets `Auto-Submitted: auto-generated` and a `Message-ID` of the form `<notification.<id>@<domain of from>>`.
- **Egress.** The NetworkPolicy of `worker` allows only the listed peers: add the address and port of the relay to `networkPolicy.worker.egress`. Without the rule the emails stay `failed` after the retry window. NetworkPolicy knows no host names: give the CIDR of the relay address.
- **Language.** The email follows the language of the recipient, falling back to the default language (**Settings**).
- **Check.** After the upgrade submit a request as a test user; the author receives "request submitted". If it does not arrive, follow [emails do not arrive](./runbooks/emails-do-not-arrive.md).

## Extra environment and volumes

`api`, `worker` and `migrate` each accept `extraEnv`, `extraEnvFrom`, `extraVolumes` and `extraVolumeMounts` in the Kubernetes shape (`EnvVar`, `EnvFromSource`, `Volume`, `VolumeMount`). What is set for one process reaches only that process: `extraEnvFrom` of `api` never reaches `worker` or `migrate`, which keeps the secrets of the processes apart.

```yaml
worker:
  extraEnv:
    - name: HTTPS_PROXY
      value: "http://proxy.example.com:3128"
    - name: NODE_EXTRA_CA_CERTS
      value: /etc/ssl/extra/ca.crt
  extraVolumes:
    - name: extra-ca
      configMap:
        name: corporate-ca
  extraVolumeMounts:
    - name: extra-ca
      mountPath: /etc/ssl/extra
      readOnly: true
```

- `extraEnvFrom` exposes every key of the named Secret or ConfigMap to that process as a variable. Name only objects whose keys the process may see: a Secret with connector tokens never belongs to `api`.
- The chart renders `DOPUSK_ENV`, `DOPUSK_CONFIG` and `DOPUSK_CLOCK_FILE` itself and refuses them in `extraEnv`: the installation always runs in production without a clock offset. The chart cannot see the keys behind `extraEnvFrom`; keep these three out of there as well.
- The volume names `config` and `tmp` are taken by the chart.
- A `DOPUSK_*` variable overrides the same setting of the config file for the process that gets it. Only scalar settings have one; the `systems` list has none. Set the variable for every process that reads the setting: `DOPUSK_APP_BASE_URL`, `DOPUSK_DB_MAX_CONNECTIONS`, `DOPUSK_AUTH_IDENTITY_SYSTEM`, `DOPUSK_AUTH_SESSION_LIFETIME`, `DOPUSK_LIFECYCLE_EXPIRY_EVERY`, `DOPUSK_SNAPSHOT_INTERVAL`, `DOPUSK_OTLP_ENDPOINT`, `DOPUSK_METRICS_PORT`, `DOPUSK_BOOTSTRAP_ADMIN`, `DOPUSK_RECONCILE_CEILING`. Most of them have a chart value; prefer the value.
- Four process runtime variables configure HTTP binding and static assets outside the YAML config: `DOPUSK_HOST` (bind address, default `0.0.0.0`, falls back to `HOST`), `DOPUSK_PORT` (HTTP port of `api`, default `3000`, falls back to `PORT`; the container image sets `DOPUSK_PORT=3000`), `DOPUSK_WORKER_PORT` (HTTP probe port of `worker`, default `3001`, falls back to `DOPUSK_PORT` then `PORT` — set `DOPUSK_WORKER_PORT` explicitly when running `worker` from the container image so it does not bind `3000`), and `DOPUSK_STATIC_DIR` (directory with built web assets served by `api`, set to `/app/apps/web/dist` in the container image).
- `extraVolumes` and `extraVolumeMounts` are not checked beyond their names; a mistake in a volume source shows when Kubernetes admits the pod.

## Verifying the connectors

Before the pilot, confirm once that the Keycloak service client and the GitLab token do what dopusk needs and nothing more: `bun run verify:connectors` runs the connectors against the **test realm** of Keycloak and the **test group** of GitLab and prints a "check → result" table. A deployed dopusk is not needed; the command runs from a checkout of the repository. It refuses to run, and makes no call at all, unless the realm is marked as a test one and GitLab has a test group and a login prefix.

1. Install the dependencies of the checkout: `bun install`.
2. Write the verification configuration, for example `verify-connectors.yaml`, and keep it outside the checkout: the default file is looked up in the current directory, and Git does not ignore it. It holds names only; addresses and secrets come from the environment.

   ```yaml
   keycloak:
     realm: test          # name only; the address comes from the environment
     clientId: dopusk-service
     testRealm: true      # the suite refuses anything else
     group: dopusk-verify # top-level group: created when missing; an existing one must be dedicated to the run
     role: app-viewer     # existing realm role, assigned to the test group
     checkPerms:
       protectedUsers: [dopusk-verify-protected] # disabled fixture account only
       unprotectedUser: dopusk-verify-unprotected # disabled fixture account, not protected
       privilegedGroup: dopusk-verify-privileged  # separate group holding a forbidden role
       forbiddenRealmRoles: [app-admin]            # privileged realm roles that must stay unassignable
       forbiddenCompositeRoles: [ops-lead]         # composite roles that include one of them
       benignCompositeRoles: [app-reader]          # composite roles without privileges
   gitlab:
     testGroup: sandbox/dopusk-verify # existing group: the only one the run changes
     usernamePrefix: dopusk-verify-   # the only users the run creates or blocks
     oidcProvider: keycloak           # the identity provider of the GitLab system in values
   emailDomain: example.com           # test accounts get their "set password" email at <login>@<domain>
   ```

   Every name under `checkPerms` must exist in the test realm; the probe fails on a missing one.
3. Export the four variables: `DOPUSK_VERIFY_KEYCLOAK_BASE_URL`, `DOPUSK_VERIFY_KEYCLOAK_CLIENT_SECRET`, `DOPUSK_VERIFY_GITLAB_BASE_URL`, `DOPUSK_VERIFY_GITLAB_TOKEN`. The configuration file is named by `DOPUSK_VERIFY_CONFIG` (default: `verify-connectors.yaml` in the current directory).
4. Look at the plan first: `bun run verify:connectors --dry-run` prints the calls and changes nothing. Then run `bun run verify:connectors`.

Name a Keycloak group dedicated to the run: the run leaves the group with exactly one role, `keycloak.role`, replacing the others, and `kc:check-perms` assigns roles on it. An existing group is refused, with nothing changed, when it has members, subgroups or a role other than `keycloak.role`.

Before running, create a disabled fictional account with the `dopusk-verify-` prefix in the separate `privilegedGroup`, assign a forbidden role to that group, and re-run `keycloak-setup`. The ordinary test group must not contain the account. `kc:check-perms` refuses other account names and enabled accounts. It checks ordinary membership can be added and removed, privileged group membership is denied, and account changes are denied using invalid inputs. Use only a test realm.

Create one more disabled account with the prefix for `unprotectedUser`, outside the privileged group and holding none of `benignCompositeRoles`. `kc:check-perms` assigns each of these roles to it and removes it again, and refuses to run while the account already holds one. Forbidden role mappings go to a `dopusk-verify-probe-<id>` account that the probe creates and deletes; if the `allow-delete-probe-account` row fails, delete that account by hand.

What a run leaves behind: the Keycloak test group with its role, one disabled Keycloak account and one blocked GitLab user per run, named `<prefix>kc-<id>` and `<prefix>gl-<id>`; the memberships are revoked and GitLab users are never deleted. Only a failed `check` of a system stops its changing steps: when `read objects` fails, the test account of that system is still created. The output carries no address and no secret value, but it names the realm, the client, the roles, the groups and the login prefix: check it before pasting it into a task. The exit code is `0` when every check passed, `1` when one failed and `2` when the suite refused.

### Verifying Kubernetes

Run this target manually from a checkout against a dedicated test cluster. CI
uses an API stub. Prepare one test namespace and a connector ServiceAccount
with the RBAC and both admission policies from the
[installation steps](#connecting-a-kubernetes-cluster). Set the test prefix
in both admission policies. Reserve it for the verification fixture users.

```yaml
kubernetes:
  testNamespace: team-a
  prefix: dopusk-verify-
  levels: [view, edit, admin]
  clusterLevels: [view]
```

Set `DOPUSK_VERIFY_CONFIG` to the configuration file and supply the test
API server and ServiceAccount token through `DOPUSK_VERIFY_KUBERNETES_SERVER`
and `DOPUSK_VERIFY_KUBERNETES_TOKEN`. Set `kubernetes.caCert` to the cluster's
PEM CA bundle if needed. The namespace ladder must include `view`. Use the
ladders from the test manifests.

```sh
bun run verify:connectors kubernetes --dry-run
bun run verify:connectors kubernetes
```

The target requires a test namespace and a prefix beginning with
`dopusk-verify-` before it calls the API. It verifies required permissions
and denial probes, then sends allowed and denied `dryRun=All` creates to
both binding endpoints. After the checks pass, it creates and removes one
`view` RoleBinding in the test namespace for the fictional
`<prefix>verify-<runId>` user. The report names the fixture for inspection
if cleanup fails.

## Emergency commands

The commands run in a pod of the `api` Deployment (release `dopusk`) and each writes an audit event:

```sh
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin list
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin set-role <email> admin
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin set-role <email> user
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin reactivate <login>
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin login-link <email-or-login> [--ttl <minutes>] [--origin <url>]
```

- `set-role` grants or removes the administrator role when nobody can do it in the panel: the first administrator when sign-in is impossible, or when no administrator is left.
- `reactivate` returns a person who was offboarded by mistake: the person is active again, sign-in is unblocked, and a task enables each account dopusk disabled in Keycloak and GitLab. Systems whose connector cannot enable accounts only have the disabled mark cleared. Grants are not restored: request the access anew.
- `login-link` issues a short-lived, single-use sign-in URL for an active, unblocked `admin` when the OIDC provider is unavailable: run the command, open the printed `/login#login-link=...` URL, and click **Sign in**. See [First administrator and emergency CLI](./ADMIN.md#first-administrator-and-emergency-cli) for `--ttl`, `--origin` and the audit records.

## Settings reference

For VPN gateway connection and the current agent's scope, see
[Connecting a VPN gateway (Compose)](#connecting-a-vpn-gateway-compose),
[Connecting a VPN gateway](./ADMIN.md#connecting-a-vpn-gateway), and
[Adopt Existing VPN Gateways](./ADOPTION.md#4-adopt-existing-vpn-gateways).

The behavior and the secrets keys of `deploy/chart/values.yaml` with their defaults; every other key is in the **Values** section of `deploy/chart/README.md`. Durations are written as `30s`, `10m`, `12h`, `14d`.

### Behavior

| Key | Default | Sets |
|---|---|---|
| `app.baseUrl` | `https://dopusk.example.com` | Public URL of the panel, used for links in notifications and the OIDC redirect URI `{app.baseUrl}/api/auth/callback/{auth.providers[].id}` |
| `bootstrapAdmin` | empty | Email of the first administrator; empty or an email address |
| `reconcileCeiling` | empty | Emergency switch of reconciliation: lowers every system to at most this mode. `observe` or `off`; empty keeps the ceilings of the systems. `enforce` is rejected: it is set per system |
| `telemetry.enabled` | `true` | Allows the worker to send [anonymous usage reports](./TELEMETRY.md) once an administrator chooses **Send anonymous usage reports** in the panel (nothing is sent while unanswered). Set it to `false` to disable reporting for the installation without asking |
| `auth.providers[].issuer` | `https://idp.example.com/realms/main` | `type: oidc`: issuer for sign-in |
| `auth.providers[].baseUrl` | `https://api.github.com` | `type: github`: API address of a GitHub Enterprise Server |
| `auth.providers[].id` | `keycloak` | Stable ID of the sign-in provider, used in the callback URL and as part of the stored account identity |
| `auth.providers[].name` | `Keycloak` | Display name of the sign-in provider |
| `auth.providers[].type` | `oidc` | Sign-in protocol: `oidc` or `github` (GitHub OAuth) |
| `auth.providers[].system` | unset | Optional system whose external accounts match the provider's subject identifiers |
| `auth.providers[].hostedDomain` | unset | Required hosted domain for sign-in when set. The verified ID token must include a matching `hd` claim |
| `auth.providers[].require` | unset | Sign-in condition checked on every sign-in. `type: oidc`: `claim` (a claim name in the verified ID token) and `anyOf` (the accepted string values). `type: github`: `org` and `teams`. Without a match sign-in is refused with `membership_required` (see [step 2](#2-keycloak-realm)) |
| `auth.providers[].scopes` | `[openid, profile, email]` | Scopes requested for sign-in; a `github` provider defaults to `[read:org, user:email]` |
| `auth.providers[].clientId` | `dopusk-web` | Client of the sign-in provider |
| `auth.providers[].clientSecretEnv` | `DOPUSK_OIDC_CLIENT_SECRET` | Name of the variable that holds the secret of the sign-in client |
| `auth.providers[].emailTrust` | `claim` | Whether the provider's email addresses count as verified: `claim` (only with `email_verified: true`), `always`, or `never` (see [step 2](#2-keycloak-realm)). A `github` provider accepts only `never` |
| `auth.sessionSecretEnv` | `DOPUSK_AUTH_SECRET` | Name of the variable that holds the session secret |
| `auth.identitySystem` | `keycloak` | Primary identity system used for onboarding; must match a `systems[].code` |
| `auth.sessionLifetime` | `12h` | Lifetime of a session |
| `systems[].code` | — | Code of the system, unique among the systems; must not be `.` or `..` |
| `systems[].name` | — | Name of the system in the panel |
| `systems[].type` | — | Chart accepts `keycloak`, `gitlab`, `google-workspace`, `github`, `postgres`, `tailscale`, `headscale`, `sentry`, and `ssh-ca`. The chart does not include `vpn`; configure `kubernetes` and `vpn` only in `config.yaml` outside this chart (for VPN via Compose, see `deploy/compose/minimal/compose.vpn.yaml` and `deploy/compose/minimal/config.vpn.example.yaml`) |
| `systems[].connection` | — | Address and settings of the system, without secrets. Keycloak and GitLab accept `protectedAccounts` (logins, emails, or external IDs protected from account disabling and password emails; ordinary membership is still reconciled). Keycloak: `baseUrl`, `realm`, `clientId` of the service client, `forbiddenRoles` (`realm`, `clients`) with the roles the connector never assigns on top of its built-in denylist (composite roles that contain them are recognised from the snapshot, see section 2), `personAttributes` (`title`, `team`) with the user attributes copied into the position and the team of a person, `personAttributes.yandexIamSubjectId` (no default) with the protected attribute that holds the [Yandex IAM subject ID](#yandex-iam-subject-id-of-a-person), and `personAttributes.federationNameId` (no default) with the attribute that holds the NameID of the [Yandex Cloud federation](#through-the-identity-federation), `actionLifespanSeconds` (lifetime in seconds of the "set password" email link, default `86400`), `nameFormat` (`lastFirst` default, or `firstLast`), `directRoles` (`mode`: `remove` default or `ignore`; `keep`: role identifiers `realm:<name>`, `client:<client>:<name>` to leave untouched), `import` (`excludeGroups`, `excludeAccounts`, `serviceAccounts`, `legacyAccounts`, `externalAccounts`). GitLab: `baseUrl`, `oidcProvider` (identity provider name on GitLab accounts; required when `createAccounts` is `true` or `oidcUidField` is set), `oidcUidField` (`sub` by default or `login`: the Keycloak account field GitLab keeps as the identity `extern_uid`), `createAccounts` (`true` to create missing GitLab accounts), `scope` (`groups`, `projects`, `usernamePrefix`), `import` (`excludeGroups`, `excludeAccounts`, `serviceAccounts`, `legacyAccounts`, `externalAccounts`). Sentry: `baseUrl`, `organizationSlug`, `createAccounts`, `sendInvite`, `caCert`, `protectedAccounts` (the connector refuses a change or removal of the organization role for these accounts; reconciliation still lists them, `import.excludeAccounts` skips an account), `import` (`excludeGroups`, `excludeAccounts`, `serviceAccounts`, `legacyAccounts`, `externalAccounts`) |
| `systems[].secrets` | — | Worker environment variable names: Keycloak `clientSecretEnv`, GitLab `tokenEnv`, Google Workspace `serviceAccountKeyEnv`, GitHub `privateKeyEnv`, PostgreSQL `urlEnv` (plus `awsAccessKeyIdEnv`, `awsSecretAccessKeyEnv`, and optional `awsSessionTokenEnv` when `connection.auth.provider` is `aws_rds_iam`; or `yandexSaKeyJsonEnv` when `connection.auth.provider` is `yandex_mdb`), Tailscale `oauthClientSecretEnv`, Headscale `apiKeyEnv`, Sentry `tokenEnv`, SSH CA `caPrivateKeyEnv`, and (outside the chart) VPN `agentClientKeyEnv`, plus for OpenVPN `openvpnCaKeyEnv`, `openvpnTlsCryptKeyEnv`, and optional `openvpnCaKeyPassphraseEnv` |
| `systems[].secretExpiresAt` | — | Day the secrets expire; warnings 30 and 7 days before |
| `systems[].mark` | — | Number of the glyph of the system, 0 to 11; chosen when omitted |
| `systems[].reconcileCeiling` | `observe` | Reconciliation mode ceiling of the system: `off`, `observe` or `enforce` |
| `systems[].offboardingUnmanagedAccess` | `remove` | Whether offboarding also removes unmanaged access after disabling an account: snapshot memberships within system scope and, in Keycloak, direct roles except the realm default role and `connection.directRoles.keep`: `remove` or `keep` |
| `systems[].reconcileRestoreDeletedAccounts` | `true` | Under effective `enforce` on non-identity systems whose connector supports account creation (`createAccounts` not `false`), automatically unlink deleted accounts of active non-merged people with active `enforce` grants and recreate them via `sync_grant` → `ensure_account`; set to `false` to opt out per system |
| `panelSystems.enabled` | `false` | Lets administrators connect systems from the panel; see [Connecting systems from the panel](#connecting-systems-from-the-panel). Off renders nothing |
| `panelSystems.secretsDir` | empty | Absolute path of the credential directory inside the container of `worker`; required when enabled. Mount it into `worker` only |
| `panelSystems.allowedHosts` | `[]` | Host names or `*.` suffixes with at least two labels that panel credentials may be sent to; at least one when enabled |
| `mcp.allowedOrigins` | `[]` | Exact origins (scheme, host and optional port, no path) that may send an `Origin` header to the MCP endpoint `POST /mcp`. Agents send none: a request that carries an `Origin` outside the list is refused, and the origin of the panel is not implied. Empty renders nothing. See [MCP endpoint](./MCP.md#connect-an-agent) |
| `http.trustedProxies` | `[]` | Reverse proxies in front of `api`, as IPv4 or IPv6 addresses or CIDR ranges, including the one that connects to `api`. Decides whose proxy headers give the client address. Empty renders nothing and keeps the default. See [Client address behind a proxy](#client-address-behind-a-proxy) |
| `lifecycle.expiryEvery` | `5m` | How often grants past their expiry are revoked; must divide a minute, hour or day evenly (`1s`–`30s`, `1m`–`30m`, `1h`–`12h`, `1d`) |
| `snapshot.interval` | `15m` | How often the snapshot of the external systems refreshes; reconciliation runs after it. Must divide a minute, hour or day evenly (`1s`–`30s`, `1m`–`30m`, `1h`–`12h`, `1d`) |
| `outbox.retryLimit` | `10` | Maximum number of attempts |
| `outbox.retryDelay` | `30s` | Delay before the first retry |
| `outbox.retryDelayMax` | `10m` | Upper limit of the growing retry delay |
| `notify.channels[]` | `[]` | Notification channels: `name`, `adapter` (`pachka`, `webhook`, `log`, `none`) and `webhookUrlEnv`, the name of the variable that holds the webhook URL (required for `pachka` and `webhook`); see [Notification channels](#notification-channels) |
| `notify.routes` | `{}` | Event to channel name; `"*"` is the default route |
| `notify.email.enabled` | `false` | Participant emails; see [Email](#email). Off renders nothing SMTP-related |
| `notify.email.from` | empty | Sender with an optional display name; required when enabled |
| `notify.email.smtp.host`, `.port`, `.security`, `.user`, `.userEnv` | empty, `587`, `starttls`, empty, empty | SMTP relay host (required when enabled), port, TLS mode (`starttls`, `tls` or `none`), literal account name or account variable name. Omit both account settings for a relay without authentication |
| `observability.otlpEndpoint` | empty | OTLP endpoint for traces; empty turns the export off |
| `observability.metricsPort` | `9464` | Port of `/metrics` on `api` and `worker` |

### Secrets

| Key | Default | Sets |
|---|---|---|
| `db.urlEnv` | `DOPUSK_DATABASE_URL` | Name of the variable that holds the connection string |
| `db.maxConnections` | `10` | Application pool size per process (`api` and `worker` also open a separate `pg-boss` pool of up to 10 connections) |
| `secrets.create` | `false` | The chart creates the three Secrets from `stringData`, for a trial only (step 4, way B) |
| `secrets.api.existingSecret` | `dopusk-api-secrets` | Secret of `api`; the name of the Secret the chart creates with `secrets.create` |
| `secrets.api.databaseUrlKey` | `DOPUSK_DATABASE_URL` | Key with the connection string of the application role |
| `secrets.api.sessionSecretKey` | `DOPUSK_AUTH_SECRET` | Key with the session secret |
| API Secret keys | provider `clientSecretEnv` | Each provider secret uses its environment variable name as the Secret key |
| `secrets.api.stringData` | `{}` | Key to value of the Secret of `api`; only with `secrets.create: true` |
| `secrets.worker.existingSecret` | `dopusk-worker-secrets` | Secret of `worker` |
| `secrets.worker.databaseUrlKey` | `DOPUSK_DATABASE_URL` | Key with the connection string of the application role |
| `secrets.worker.stringData` | `{}` | Key to value of the Secret of `worker`; only with `secrets.create: true` |
| `secrets.worker.connectorKeys` | `{}` | Per variable (`existingSecret`, `key`) when a connector secret or a channel webhook lives in another Secret or under another key |
| `secrets.worker.smtp` | disabled | `existingSecret` supplies both credentials when configured and defaults to the Secret of `worker`. `userKey` defaults to the account variable name. `enabled` passes the password, and its `key` and `envName` both default to `DOPUSK_SMTP_PASSWORD` |
| `secrets.migrate.existingSecret` | `dopusk-migrate-secrets` | Secret of `migrate` |
| `secrets.migrate.databaseUrlKey` | `DOPUSK_DATABASE_URL` | Key with the connection string of the schema owner |
| `secrets.migrate.stringData` | `{}` | Key to value of the Secret of `migrate`; only with `secrets.create: true` |

### Image, workloads, network and metrics

The keys of the image, the ServiceAccounts, the workloads (replicas, ports, probes, resources, scheduling, `extraEnv`), publishing (Service, Ingress, `HTTPRoute`), the PodDisruptionBudget, the NetworkPolicies and the metrics objects are listed with their defaults in the **Values** section of `deploy/chart/README.md`. The behavior of the notable ones is described in [Exposing the panel](#exposing-the-panel) and [Extra environment and volumes](#extra-environment-and-volumes).

### Names

| Key | Default | Sets |
|---|---|---|
| `nameOverride` | empty | Replaces the name of the chart in the names of resources |
| `fullnameOverride` | empty | Replaces the full name of the resources |

## Operations

### Upgrade

For 2026.12.3 → 2026.12.4, follow the [maintenance procedure](#upgrade-from-2026123-to-2026124). Check the target release notes for upgrade and rollback requirements on every version change.

1. **Back up the database first.** Take a PostgreSQL backup before every upgrade; daily backups and a verified restore are required ([runbooks](./runbooks/index.md#requirements)).
2. **Validate the values.** Check the release notes for removed or renamed keys (step 8) and render locally with the target chart version (`helm template ... -f values.yaml`, step 5).
3. **Upgrade the chart.** Raise the chart version (`helm upgrade dopusk oci://ghcr.io/nottoad/charts/dopusk --version <chart version> --namespace dopusk -f values.yaml`, or update `targetRevision` in Argo CD and sync). The `migrate` Job runs first as a `pre-upgrade` hook; new `api` and `worker` pods roll out only after `migrate` succeeds. Check the release-specific instructions before leaving old pods running during that hook. A `worker` pod started against a schema older than its migrations exits before serving probes, and `api` `/readyz` returns `503`. On a running `worker`, `/healthz` returns `503` if the `pg-boss` queue stops.
4. **Verify.** Confirm the `migrate` Job completed, `kubectl -n dopusk rollout status deploy/dopusk-api deploy/dopusk-worker` succeeds, and `GET /readyz` returns `200`.

#### Docker Compose

For a single-host installation (`deploy/compose/minimal/README.md`):

1. **Back up the database first.** Take a PostgreSQL backup (`pg_dump --no-unlogged-table-data`) and verify a restore before upgrading.
2. **Update `DOPUSK_VERSION` and `config.yaml`.** Set the new `DOPUSK_VERSION` in `.env` and apply any new configuration keys in `config.yaml`.
3. **Pull and restart.** Run `docker compose pull && docker compose up -d` (with `-f compose.yaml -f compose.vpn.yaml` when the VPN overlay is active). Compose stops `api` and `worker`, validates `config.yaml` and runs `migrate` on the new image first, and restarts `api` and `worker` once `migrate` exits `0`.
4. **Verify.** Confirm `docker compose ps -a` shows `postgres`, `api` and `worker` as `healthy` and `migrate` as `Exited (0)`, and that `GET /readyz` returns `200`.

### Rollback

- **Restore the database before rolling back.** Follow [database-restore.md](./runbooks/database-restore.md) with the pre-upgrade backup. Set `worker.replicas: 0` and `reconcileCeiling: observe`, restore PostgreSQL, and roll back the chart to the version matching the backup's schema with the worker still stopped. Inspect unfinished `outbox_task` rows and expired grants before starting `worker` in `observe` mode. Review drift before removing the override.
- **Skip the restore only if the release notes explicitly say `Rollback without restore: yes` for the previous release.** This requires that the upgrade added no dopusk migrations and left the pg-boss schema unchanged. Run `helm rollback dopusk <revision> --namespace dopusk`, or revert `targetRevision` in Argo CD and sync. A Helm rollback does not revert database or queue migrations.

### Upgrade from 2026.12.3 to 2026.12.4

This upgrade applies migrations 007–019. Schedule downtime for installations with GitLab. Migration 010 renames the GitLab catalog and membership JSON field `accessLevel` to `level`. The old API and worker expect the old field name. For a single-host deployment, follow the 2026.12.3 to 2026.12.4 upgrade procedure in `deploy/compose/README.md`.

Run the PostgreSQL checks in this procedure as the schema owner, using the database credentials configured for `migrate`.

1. **Prepare the window.** Keep the 2026.12.3 chart, image (including its digest), values and Secret references available for recovery. Render the 2026.12.4 chart with your values and use the matching 2026.12.4 image. Set the global `reconcileCeiling: observe` for the window and lower any per-system `enforce` ceilings to `observe`. The ceiling limits automatic reconciliation. Pause API clients and operator changes during the window because explicit actions and queued jobs can still change access. Prepare GitLab API clients to send `externalRef.level` (and optional `maxLevel`) and read `level` on individual grants.
2. **Rehearse on a copy.** Take a PostgreSQL backup that includes the application and `pgboss` schemas. Restore it to an isolated database with the required roles and verify that the 2026.12.3 migration history, audit records and queued tasks are present. Run the preflight query below before rehearsing the upgrade. Allow time for migration 007 to lock `audit_event` while it backfills the hash chain. If a development build has already recorded migration 016 in `kysely_migration`, compare its actual VPN constraints and indexes with the release `packages/db/schema.dump.sql` before proceeding. Resolve any differences before upgrading that database.
3. **Stop the old processes and take the rollback backup.** For GitLab, scale both deployments to zero before starting the migration Job. Pause automated sync and any controllers that would restart the old pods. With the default namespace and release name:

   ```sh
   kubectl -n dopusk scale deploy/dopusk-api deploy/dopusk-worker --replicas=0
   kubectl -n dopusk get pods -l 'app.kubernetes.io/instance=dopusk,app.kubernetes.io/component in (api,worker)'
   ```

   Wait until all old pods, including terminating pods, have gone. For other installations, stop writes while taking the rollback backup. Record queued tasks and, if applicable, observed GitLab membership levels. Take the final PostgreSQL backup before migration and verify that this backup restores.
4. **Run migration 014 preflight.** Repeat this query on the quiesced database. It must return zero rows. Each result identifies a grant with more than one open request item. Resolve the affected requests and their queued work before proceeding.

   ```sql
   SELECT grant_id, count(*)
   FROM request_item
   WHERE grant_id IS NOT NULL AND status IN ('pending', 'approved')
   GROUP BY grant_id
   HAVING count(*) > 1;
   ```

5. **Upgrade.** Run `helm upgrade dopusk oci://ghcr.io/nottoad/charts/dopusk --version 2026.12.4 --namespace dopusk -f values.yaml`, or manually sync the 2026.12.4 Argo CD revision after stopping the old deployments. Confirm the pre-upgrade `migrate` Job completes before the new processes start. If it fails, keep the old GitLab processes stopped while you diagnose the Job and decide whether to retry or restore.
6. **Verify before resuming changes.** Check the Deployment rollouts, `GET /readyz` on `api` and `GET /healthz` on `worker` (both `200`). Check existing sign-in. From an operator environment that can reach PostgreSQL, run `dopusk audit verify` using the 2026.12.4 CLI, the `migrate` configuration and the schema-owner database credentials referenced by `secrets.migrate`. Require exit status `0`. See [Verifying the audit log](./ADMIN.md#verifying-the-audit-log). Compare `queued` and `failed` tasks with the saved state and confirm the queue is processing and returning to its usual level. See the [queue runbook](./runbooks/connector-failure-queue-backlog.md#2-inspect-the-outbox-queue-and-unrevoked-expired-grants). Test the GitLab and Keycloak connections and refresh their snapshots in `observe`. Check GitLab direct and inherited levels, scope and protected roles before restoring the usual ceilings and resuming automated sync and writes.

**Rollback without restore: no.** Stop both API and worker, then restore the final pre-upgrade PostgreSQL backup. Redeploy the matching 2026.12.3 chart and image with `worker.replicas: 0` and `reconcileCeiling: observe`. Review queued tasks, expired grants and changes made to connected systems since the backup before restarting the worker in `observe`. External grants, SSH certificates and VPN peers must be reviewed separately from the database restore. Check health and drift before restoring the usual ceilings. Follow the [database restore runbook](./runbooks/database-restore.md).

### Routine maintenance

- **Rotate a secret**: change the value in the secret store and restart `api` and `worker`, for example through a change in `podAnnotations`: running pods keep the environment they started with. With `secrets.create` a changed `stringData` restarts them by itself on the upgrade. Put the new expiry day into `secretExpiresAt`.
- **Backups**: daily database backups and a verified restore are required; see [runbooks](./runbooks/index.md#requirements).
- **Restore from a backup**: follow [database-restore.md](./runbooks/database-restore.md).
