# Administering dopusk

Operational guide for dopusk administrators and operators. For initial Kubernetes installation, Helm chart values, and connector verification, see [INSTALL.md](INSTALL.md).

## Governance approvals

In **Settings → Governance**, require a second active administrator for reconciliation mode changes and choose whether member imports need approval: off, only when the request includes the requester's own account, or every import. Both controls start off. Add a second active administrator before enabling a control. Changes of an access item's mode or a panel system's ceiling, and imports covered by the policy, remain pending without changing the mode or creating grants. An import that would automatically change a mode also requires approval when mode approval is enabled.

The pending list in Settings shows the target, mode change or import summary, and whether the request contains the requester's account. A different active administrator may approve or reject it; an administrator may cancel it. Approval rechecks the previous mode or ceiling, the target binding (the resource system and external reference, or the panel system connection fields `baseUrl`, `org`, `installationId`, `domain`, `customerId`, `tailnet`, `oauthClientId` and scope), and the result of an import plan. A change to these leaves the request pending; other target edits do not make the request stale. Approval also validates that the transition is still allowed, for example when management changes to leads. The requester can cancel it and submit a fresh request. The audit log records the requester, decision, target and before/after mode. Installation configuration still limits the effective reconciliation ceiling.

The `own_account` policy uses normal import matching, including linked accounts and matching by verified email or login where applicable. Use `all` to protect accounts that cannot be matched to the requester. Creating an access item in any mode, deleting and recreating an item, and disabling a panel system do not require governance approval. When mode approval is enabled, a combined change of mode or ceiling and other fields is refused. Change the mode of an existing item or panel system in a separate dialog. An access item cannot be deleted while a pending governance request or member import includes it.

An administrator can disable or weaken these settings without a second approval; the change takes effect immediately and is recorded in the audit log. Existing pending requests remain open and can still be approved, rejected or cancelled.

## Roles and access control

dopusk manages its own authorization independently of identity provider (IdP) groups or claims:

| Role | Scope | How assigned |
|---|---|---|
| `admin` | Full administration: users and roles, settings, catalog management, import, onboarding, offboarding, reconciliation, audit log, systems, and privileged approvals | Bootstrap config, **Users and roles**, or emergency CLI |
| `user` | Self-service: **My access**, **Catalog**, **Requests**, **People** (subject to visibility settings) | Automatic on first sign-in or via onboarding |

**Resource owners** are not a role. Ownership is catalog data configured on a system (**Settings** or `/systems/:code`) or on an individual access item (**Catalog management**). Owners see **Approvals** in navigation and a read-only **My resources** tab in **Catalog**, and can approve or revoke access they own.

### Assigning and removing roles

In the web panel, open **Users and roles** (`/admin/users`):

- **Make admin** / **Remove role** — grants or removes the `admin` role immediately with no expiry. Every change is recorded in the audit log.
- **Block sign-in** / **Unblock sign-in** — blocks or restores sign-in to dopusk without changing access in external systems. To disable a person completely and revoke all access, use **Offboard person** on their person page.
- **Sessions** — opens the active sessions panel for a user with **End all** to revoke every session.

Server-side safeguards prevent locking out administration:

- You cannot change your own role or block yourself.
- You cannot remove the `admin` role from or block the last remaining administrator. When only one administrator exists, dopusk shows a warning banner in the header and in **Users and roles**.

> [!IMPORTANT]
> Whenever a dopusk administrator is assigned or removed, update the `dopusk-users-deny-protected` permission on the Keycloak service client so the new administrator account is protected and a former administrator is handled per your realm policy. See [ADR-0002](adr/0002-keycloak-service-client.md).

### First administrator and emergency CLI

The first administrator is bootstrapped via `bootstrapAdmin` (`DOPUSK_BOOTSTRAP_ADMIN` environment variable):

1. While no `admin` user exists in PostgreSQL, the verified email matching `bootstrapAdmin` is allowed to sign in regardless of the registration mode and receives the `admin` role.
2. `dopusk migrate` also grants `admin` to that email if the user record already exists.
3. Once at least one administrator exists, `bootstrapAdmin` has no effect. Sign in as a second user and promote them in **Users and roles** so that privileged requests can be approved (you cannot approve your own request).

If no administrator can sign in or an admin was offboarded by mistake, run emergency commands inside an `api` container or pod (each command writes an audit event):

```sh
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin list
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin set-role <email> admin
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin set-role <email> user
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin reactivate <login>
kubectl -n dopusk exec deploy/dopusk-api -- dopusk admin login-link <email-or-login> [--ttl <minutes>] [--origin <url>]
```

- `set-role` assigns or removes `admin` when the web panel cannot be used (for example, when no administrator is left).
- `reactivate` restores a mistakenly offboarded person to `active`, unblocks dopusk sign-in, and queues a task that enables each external account dopusk disabled in Keycloak and GitLab (the same transaction as the status change; the disabled flag clears when the task succeeds). Systems whose connector cannot enable accounts only have the flag cleared in dopusk. A GitLab account blocked by LDAP or banned is not unblocked and its task fails with a reason. It does **not** restore revoked grants: submit new access requests.
- `login-link` issues a short-lived, single-use emergency sign-in URL for an active, unblocked `admin` user when the only configured OIDC sign-in provider is unavailable (no local passwords are stored or used):
  1. Run `dopusk admin login-link <email-or-login>` (optional `--ttl` from `1` to `60` minutes, default `10`; optional `--origin` to override `app.baseUrl`).
  2. Open the printed `/login#login-link=...` URL in your browser (the token travels in the URL fragment so it stays out of HTTP server/proxy logs and `Referer` headers) and click **Sign in** to exchange the token via `POST /api/auth/login-link` for a regular panel session.
  3. Issuing a new link invalidates any prior unused links for the same administrator. Both issuance (`admin.login_link_issued` + `cli.command`) and redemption or failure (`admin.login_link_used` + `admin.sign_in` or `admin.login_link_failed`) are recorded in the audit log without storing or logging the plaintext token.

### Archiving finished requests

Administrators can archive any finished request — one whose items are all final (including completed, rejected, cancelled, and failed requests) or a completed offboarding (the requester and recipient can also archive it from **Requests**). Unfinished offboardings (`in_progress` or `failed`) stay in working lists until completed. A comment is required when the request has a failed item or onboarding account step, and optional otherwise; the action records `request.archived` without sending notifications. A retry that starts work restores the request to working lists.

## Initial setup

The setup wizard at `/admin/setup` (menu item **Initial setup**, admins only) walks through the first configuration in order: sign-in rule, default language and usage statistics choice, connection checks and the first snapshot, import, second admin and owners, and a summary of what is still open. Every action calls the same routes as the regular pages, so confirmations, audit events and notifications are the same.

- **When it opens.** An admin who lands on a bare `/` while setup is not finished is taken to the wizard, at most once per browser session. Reminder links open **My access** at `/access?extend=<id>`, including legacy links that redirect from `/?extend=<id>`. **Not now** sets the same once-per-session mark and opens **My access**.
- **Menu counter.** Until setup is finished the menu item shows the number of open steps (0–3) among systems, import and people. Systems are done when every configured system has a successful check and a snapshot; import is done when the catalog has at least one active access item; people are done when there are two admins and every access item has an owner.
- **Skipping.** **Continue** moves on whether a step is done or not, except on the sign-in step while usage statistics are unanswered (neither **Send anonymous usage reports** nor **Don’t send** is chosen, and reporting is not locked off by configuration or on a stand): an administrator must choose before continuing. Nothing is stored for a skipped step. Steps are addressed by `?step=` and can be revisited at any time.
- **Checking systems.** **Check** on a system row runs the connection check and, if it succeeds, refreshes the snapshot. If the job is still queued with no attempts after a minute, the row says that no worker picked it up: check that the worker is running and has the connector secrets.
- **Import.** Each system row shows how many groups of its snapshot are new and how many access items are already in the catalog. **Import** opens the regular import wizard with a link back to the setup at its end. Members imported there become people who can sign in by invitation.
- **People and owners.** Lists the admins and the users who have signed in, with **Make admin** and **Remove role** (the same dialogs as **Users and roles**). While nobody else has signed in, the step shows who may sign in under the current rule and the panel address to send. System owners are edited in place and saved immediately; removing the last owner asks for confirmation. After a role change, when a Keycloak system is configured, a note reminds you to update the protected accounts of the Keycloak service client (`keycloak:setup --protect-only`); **Users and roles** shows the same note.
- **Finishing.** **Finish setup** on the summary stores who finished and when (audit event `setup.completed`). With open steps it asks for confirmation. After that the wizard no longer opens by itself for any admin; it stays reachable from **Settings** and at `/admin/setup`.

On the local stand, `bun run stand:seed` finishes setup after seeding so E2E scenarios and screenshots start on **My access**; `bun run stand:up` alone leaves it open.

## Registration modes

Who can create a dopusk account on first sign-in is an admin setting: **Settings → Sign-in → Who can sign in for the first time**. It is stored in PostgreSQL, applies from the next sign-in attempt without a restart, and each change is recorded in the audit log.

| Mode | Who can sign in for the first time | Typical use |
|---|---|---|
| **Invite only** (`closed`, default) | Only people already created in dopusk by onboarding, catalog import, or people import | Strict control over who enters the panel |
| **Invited people and email domains** (`domain`) | Also anyone with a verified email from **Email domains**; dopusk creates an active employee record with no access | Organizations with a corporate email domain |
| **Everyone the sign-in service lets in** (`open`) | Anyone allowed by the IdP, including an unverified email (the person is created without an email, though `auth_user.email` still stores the normalized incoming address) | Test environments |

**Email domains** hold from one to 50 domains such as `example.com`. A domain is matched exactly: `sub.example.com` is not covered by `example.com` and must be listed on its own. Wildcards, `@`, spaces and a trailing dot are rejected; domains are saved in lower case. The list is kept when you switch to another mode, but only the mode **Invited people and email domains** needs it: saving that mode with an empty list is rejected.

The setting applies to the first sign-in only. Someone who already signed in keeps signing in after you tighten it; to stop them, offboard the person or use **Block sign-in**. Adding a domain of a mass mail provider lets in everyone with a verified address there, so the confirmation dialog states the consequence before saving.

On sign-in, dopusk evaluates each provider's `emailTrust` policy (`claim` by default, `always`, or `never`) before matching or linking:

- `claim`: trusts the email address only when the provider verifies it (`email_verified: true`).
- `always`: treats the email address from this provider as verified even when the `email_verified` claim is absent or `false` (for corporate directories that omit the claim).
- `never`: never trusts the email address for matching an existing person, domain registration, account linking, or `bootstrapAdmin`.

dopusk matches the user in this order: `(provider, sub)` -> linking a new provider to an existing `auth_user` when both the existing user and the incoming provider have a trusted verified email for the same address (writes a second `auth_account` row and an `auth_account.linked` audit event; blocked users and disabled people are denied, and a second `sub` for an already linked `provider` ID is rejected with `account_not_linked`) -> an `external_account` created or imported by dopusk in the provider's `system` -> a trusted email matching an existing `person` without a sign-in user -> the registration mode. Disabled people (`person_disabled`), blocked users (`sign_in_blocked`), uninvited users in `closed` mode (`registration_closed`), unverified, untrusted, or unlisted domains in `domain` mode (`domain_not_allowed`), untrusted or unverified email collisions (`account_not_linked`), and tokens missing a provider's required claim value (`membership_required`) are denied at sign-in with distinct messages. The first administrator from `bootstrapAdmin` signs in in any mode while no administrator exists, provided the provider's `emailTrust` is not `never` and the provider's `hostedDomain` and `require` checks pass.

A provider's `require` condition (`claim` and `anyOf` for an OIDC provider, `org` and `teams` for a GitHub provider) is only a sign-in gate, not access granting: groups or claims from an identity provider never grant `admin` or other roles in dopusk, and do not replace the registration mode on first sign-in. dopusk evaluates `require` from the verified ID token on every sign-in (first and repeat), so removing someone from the required group stops their next sign-in through that provider even if an existing `auth_account` link is present; other linked providers apply their own `require` condition. An already open session stays valid until `auth.sessionLifetime` expires (12 hours by default); to end access to the panel immediately across all providers, offboard the person or use **Block sign-in**.

A GitHub provider (`type: github`) matches people by the numeric GitHub user ID alone: its login and email address are never used for matching, registration or linking, and `emailTrust` is always `never`. Without a trusted `external_account` for that ID in the provider's `system`, a first sign-in through GitHub needs the mode **Everyone the sign-in service lets in**. In `open` mode with `emailTrust: never`, `person.email` stays `null`, but the incoming primary or fallback address from GitHub is still written to `auth_user.email` (`email_verified: false`), which can block a colleague's first OIDC sign-in with the same email (`account_not_linked` via `auth_user_email_key`).

### Moving between sign-in providers

To migrate users from one OIDC provider or Keycloak realm to another without deleting `auth_*` rows (preserving administrator roles, UI language, theme, and active sessions):

1. Keep the old provider in `auth.providers[]` with its existing `id` and add the new provider alongside it with a distinct `id` and `emailTrust: claim` (with `email_verified: true`) or `emailTrust: always`.
2. Let users sign in through the new provider while both entries are active. Matching trusted emails link a new `auth_account` row to each existing `auth_user` and record `auth_account.linked` in the audit log.
3. After users have moved over, remove the old provider from `auth.providers[]`. Existing `auth_account` rows for the removed provider stay in PostgreSQL (the API logs a startup warning for unconfigured provider IDs without affecting sign-in). See [the realm-change runbook](runbooks/realm-change.md) for full cutover steps and fallback recovery if someone did not sign in during the overlap window.

### Sign-in methods

**My sessions** (the account menu) lists the methods linked to the sign-in account of the person, oldest first, with the date each was linked.

- **Connect.** Every configured provider the person does not hold yet is offered with **Connect**. The browser goes to the provider, the person confirms the account there, and dopusk returns to the panel. The link is bound to the session that started it: it lives for ten minutes, works once, and ends with that session. The address of the provider account is neither trusted nor compared. This is the way to add a GitHub account or any other provider with `emailTrust: never`; linking at sign-in by trusted email is unchanged (see [Registration modes](#registration-modes)).
- **Refusals.** The `require` condition of the provider is checked at the link and on every later sign-in (`membership_required`), and so is the hosted domain of an OIDC provider (`domain_not_allowed`). A blocked user (`sign_in_blocked`) and a disabled person (`person_disabled`) cannot link. A GitHub account that is already linked to another user is refused with `sign_in_method_in_use`, and nothing is moved between users. A provider the person already holds a method of is refused the same way: one method per provider.
- **Unlink.** The person unlinks a method after a confirmation. The last method of a configured provider (`auth.providers[]`) cannot be unlinked (`last_sign_in_method`), because without a working method the person could never sign in again; any method of a configured provider counts as working even if `require` or `hostedDomain` currently refuses sign-in. Methods of removed providers cannot be unlinked when no working method remains. Two unlinks sent in parallel leave at least one working method.
- **Administrators.** The **Sign-in** tab of a person and the sessions panel of a user in **Users and roles** list the methods of that person. An administrator unlinks one with the same last-working-method rule; only the person links new methods.
- **Audit.** `auth_account.linked` and `auth_account.unlinked` record the user, the provider and the external account ID; an unlink also records whether the person or an administrator did it.

When a provider is removed from the configuration, its methods stay listed (without a provider type) and can be unlinked while at least one method of a configured provider remains.

## Admin settings

Open **Settings** (`/admin/settings`) to manage working rules stored in PostgreSQL. Changes apply immediately after confirmation ("Was → Will be") and are logged in the audit log. Concurrent edits are guarded by `revision`: if another administrator saves first, reload settings before retrying. The same applies when the page re-reads the settings in the background, for example after you decide a request in the approvals block beside the form, and the server returns a newer revision while the form holds unsaved edits: the form keeps your edits, shows the conflict notice and replaces **Save** with **Reload**, which takes the new server values for the fields you did not edit. A form without edits takes the new values at once.

| Section | Setting | Default | Options / notes |
|---|---|---|---|
| **Visibility** | Visibility of other people's access | `All employees` | `All employees`, `Owners and admins`, or `Admins only` (controls active access on person pages and holders in the catalog) |
| **Visibility** | Request visibility | `All employees` | `All employees` or `Request participants and admins` (controls request progress, justification, decisions, and history; users always see their own; when set to `Request participants and admins`, submitting requests for someone else is closed to non-admins with `request_for_others_closed`) |
| **Approval and justification** | Approvals for standard access | `1` approval (`Owner or admin`) | Who approves: `Owner or admin`, `Owner only`, or `Owner, then admin` (two steps) |
| **Approval and justification** | Approvals for privileged access | `1` approval | `1` or `2 different people` for administrator approval |
| **Approval and justification** | Automatic approval of owner requests | `Off` | Counts as the first approval when a primary owner (access-specific owner, or system owner when the item has none) submits a new standard access request for someone else |
| **Approval and justification** | Required justification | `Always` | `Always` or `Privileged only` |
| **Durations by class** | Standard class | `No expiry` | Default duration (or `No expiry`), maximum duration, reminder days (default `14, 7, 1`) |
| **Durations by class** | Privileged class | `30` days (max `90` days) | Default duration, maximum duration, reminder days (default `14, 7, 1`) |
| **Durations by class** | Extension window | `14` days | From `1` to `365`. How long before its expiry an access can be extended: **Extend** appears, and an extension request is accepted, only inside the window. Applies to the next request, no restart |
| **Requests and auto-cancel** | Who can request for someone else | `All employees` | `All employees`, `Owners and admins`, or `Admins only` (closed to non-admins with `request_for_others_closed` while `Request visibility` is `Request participants and admins`) |
| **Requests and auto-cancel** | Auto-cancel undecided requests | `14` days | Number of days without a decision before pending items cancel automatically (`0` disables) |
| **Catalog** | Access managed by leads | `Off` | Lets administrators select **Leads manage** for catalog items. Keep it off to manage all access through dopusk. |
| **Service identities** | Allow service identities (`serviceIdentitiesEnabled`) | `Off` | Lets active employees and guests with a sign-in create service identities via `POST /api/me/service-identities`; listing, retiring, and admin ownership changes remain available while off |
| **Agent access** | Allow agents (`agentsEnabled`) | `Off` | Lets MCP agents act for people with the credentials they issue for themselves (see [Agent access](#agent-access)) |
| **Recertification** | Periodic recertification | `Off` | Optional. Turns on scheduled all-access campaigns and lets administrators create campaigns (`recertificationEnabled`, `recertificationPeriodDays` default `90`, `recertificationDueDays` default `14`); turning it off stops only new periodic and manual campaigns while open campaigns stay open until completed or cancelled manually. |
| **Sign-in** | Who can sign in for the first time | `Invite only` | `Invite only`, `Invited people and email domains` or `Everyone the sign-in service lets in` (see [Registration modes](#registration-modes)) |
| **Sign-in** | Email domains | none | Up to 50 domains; used by the mode `Invited people and email domains` |
| **People import** | Automatic people import | `Off` | Stored as `peopleImportAuto`. When on, each snapshot refresh of the sign-in system (`auth.identitySystem`) automatically imports new `employee` and `guest` accounts as active people without email or access (leaving possible duplicates, service and legacy accounts for manual review) |
| **Language** | Default language | `English` | `English`, `Russian`, `Simplified Chinese` or `Japanese` (see [Default language](#default-language)) |
| **Usage statistics** | Send anonymous usage reports / Don’t send | `Not chosen` (`null`) | Stored as `telemetry.enabled`. While unanswered, the worker creates no installation ID and sends nothing, and admin pages show a reminder banner until an administrator chooses. Choosing **Send anonymous usage reports** lets the worker send the daily anonymous [usage report](TELEMETRY.md); choosing **Don’t send** creates no ID and sends nothing (turning it off later deletes any stored installation ID). The panel also shows the report preview, the first send date and the last attempt. Locked off without prompting on test and demo installations (`DOPUSK_ENV` other than `production`) and when reports are disabled in the installation configuration (`DOPUSK_TELEMETRY=off` or `telemetry.enabled: false`). Migration `042_telemetry_consent` resets saved choices so existing installations ask again |

When either visibility setting is restricted, people see links to their own card, and admins see links to all cards. The request and its approval rows also link to the requester's and recipient's cards for someone who can decide a current step or has already decided a step manually. Automatic owner approval leaves the names subject to the standard link rules. Every signed-in person can open a card directly. Grants and history follow their respective visibility settings.

For standard access, when an item has active access-specific owners, only those eligible item owners form its primary owner pool—system owners are not included. When an item has no access-specific owners, eligible system owners form its primary owner pool. In owner-or-admin mode, eligible primary owners and admins can approve, falling back to eligible system owners alongside admins when all primary item owners are unavailable or excluded. In owner-only and owner-then-admin modes, when no primary item owner is eligible (unavailable or excluded), the step falls back to eligible system owners, and then to eligible admins if no owner remains eligible. In owner-only mode, the second step likewise falls back from item owners to eligible system owners and then eligible admins. Manual decisions exclude the requester, recipient and previous approver. Two steps require two different people. Administrators approve requests to grant or increase privileged access. An eligible third owner or an administrator can approve a downgrade or revocation that one owner requests for another owner, including for privileged access. If no eligible person remains, the item waits for an administrator to resolve the missing coverage.

When automatic approval is on, an access owner can request the standard items they own for another person, and a system owner can request standard items in their system that have no access-specific owners for another person. The rule applies to each item in new requests submitted by signed-in users. The audit log records **Approved automatically: owner request**. A one-step item enters the provisioning queue, and a two-step item waits for another approver. The automatic decision counts as the first decision for cancellation, so the requester loses the ability to cancel that item or the whole request as soon as they submit it. Requests for the owner's own access and privileged items follow the regular rules.

**System owners** are configured on each system's detail page (`/systems/:code`, linked from **Settings** and **Systems**). System owners are saved immediately, recorded in the audit log, keep read and oversight visibility across all items and requests in that system, serve as primary approvers for items without access-specific owners, and act as fallback approvers when all item-specific owners are unavailable or excluded.

The **From configuration** section at the bottom of **Settings** displays installation values read-only (systems and their reconciliation ceilings, global reconciliation override, and notification channels). These require updating the installation configuration and restarting processes.

> [!WARNING]
> Turning on **Automatic people import** (`peopleImportAuto`) lets eligible new employee and guest accounts in the sign-in system (`auth.identitySystem`) become active people who can sign in to dopusk, even under **Invite only** (`closed`). If self-registration or external identity-provider brokering with automatic account creation is enabled in the IdP, anyone who creates an account there will be able to sign in to the panel; keep `peopleImportAuto` off or disable self-registration and brokering in the IdP first.

## Agent access

Agents connect to `https://<panel>/mcp` with a credential that a person issues for themselves ([MCP.md](MCP.md)). The setting **Allow agents** (`agentsEnabled`) is `Off` on every installation until an administrator turns it on in **Settings → Agent access** (`/admin/settings`), with the **Allow agents** row, or via `PUT /api/admin/settings` (`{ "settings": { "agentsEnabled": true }, "revision": <current revision> }`), as in [Admin settings](#admin-settings).

While it is off, `/mcp` refuses every request, issuing a credential is refused (`agents_disabled`) and credentials that already exist do not work. Listing and revoking credentials keep working. Turning it on again restores only the credentials that still pass the other checks made on every call (revocation, expiry, the person's active status and sign-in ban, with scopes limited to their current role), so revoke the ones you do not want back before switching it on.

An administrator sees the credentials of every person with `GET /api/admin/agent-credentials` and revokes any of them with `DELETE /api/admin/agent-credentials/:id`. Users manage their own keys from the **Agent keys** panel in the header account menu (`?panel=agent-credentials`). Credentials can carry an optional `label` (1–64 characters); a last-use time is not recorded yet. The audit log records each issue (`agent_credential.issued`) and revocation (`agent_credential.revoked`), never the token. A sign-in ban or the deactivation of a person revokes their credentials permanently.

## Service identities

Service identities represent non-human identities (CI jobs, bots, scripts) owned by an active employee or guest ([ADR-0020](./adr/0020-service-identities.md)). The setting `serviceIdentitiesEnabled` is `Off` on every installation until an administrator enables it in **Settings → Service identities** (`/admin/settings`) or via `PUT /api/admin/settings` (`{ "settings": { "serviceIdentitiesEnabled": true }, "revision": <current revision> }`).

While `serviceIdentitiesEnabled` is off, `POST /api/me/service-identities` returns `403 service_identities_disabled` before writing; listing, retiring, and administrator ownership changes stay available. In the panel, filter **People** (`/people`) by type **Service account** to see service identities and their **Owner** column, or inspect a person's card (`/people/:id`) to see the service identities they own. On a service identity's card, an administrator can click **Change owner** (or **Assign owner** for an ownerless record without a sign-in user) to pick an active employee or guest, or click **Retire** to disable the identity and revoke its active grants. The same operations are available via `GET /api/admin/service-identities`, `PUT /api/admin/service-identities/:id/owner`, and `POST /api/admin/service-identities/:id/retire`. Creation, ownership change, and retirement write `service_identity.created`, `service_identity.owner_changed`, and `service_identity.retired` audit events in the same transaction. When an owner is offboarded, the offboarding dialog lets an administrator transfer each active service identity to an eligible employee or guest (individually or via the bulk selector) or leave it to retire alongside the owner in the same offboarding run; merging two people transfers owned service identities to the kept person, while merging an owned service identity itself is refused (`merge_service_identity`). Notifications addressed to a service identity holder (active grant, expiry reminders, rejections, revocations) are delivered to its owner.

For GitLab project and group access tokens, configure `connection.serviceCredentials` on the GitLab system entry (never per request): `enabled: true`, `scopes` (the exact set of GitLab resource access token scopes granted to every issued token, not a per-request allowlist; default `["read_api"]`), `maxLevel` (ceiling from `guest` to `owner`, default `developer`), and `maxDays` (`1`–`365`, default `365`). Targets outside `connection.scope` and levels above `maxLevel` fail permanently before any request is sent to GitLab. Token expiry is capped at `min(grant expiry, maxDays)`; dopusk stores only token metadata (`service_credential`) and never stores or logs raw token secrets. A service identity holds at most one active token bot per GitLab system: for a second resource, grant access to a parent group or create another service identity; after revocation or expiry, a new grant issues a new token and bot. When `maxDays` is shorter than the grant duration and the token expires before the grant, `listMembers` hides the bot and reconciliation raises `missing` drift; `listMembers` also hides any resource member whose username matches `^(?:project|group)_\d+_bot_[a-z0-9]+$` and has no active token on that resource without checking `bot: true`.

## Recertification

Access recertification is optional and starts `Off` on every installation. To enable it, open **Settings → Recertification** (`/admin/settings`), select **Enable recertification**, and set the **Campaign interval** (`1`–`3650` days, default `90`) and **Review deadline** (`1`–`365` days, default `14`). Turning recertification off stops only new periodic and manual campaigns; already open campaigns stay open until completed or cancelled manually.

Once recertification is turned on:

- **Scheduled campaigns.** The daily worker check (`recertification.check`) opens an **All access** campaign automatically every **Campaign interval** days unless an open all-access campaign already exists.
- **Manual campaigns.** Open **Recertification** in the **Administration** menu (`/admin/recertification`) and click **Create campaign**. Enter a title, choose a scope (**All access**, a single **System**, or a single **Access item**), and optionally set a future **Deadline** (defaults to creation time plus **Review deadline**). If the scope has no active grants, the campaign completes immediately.
- **Monitoring and cancelling.** The table shows each campaign's scope, status (`Open`, `Completed`, or `Cancelled`), deadline, and confirmed/revoked/skipped/pending counts. For an open campaign, click **Cancel campaign** to move all remaining pending tasks to `Skipped` while preserving decided tasks.
- **What owners see.** When tasks exist for a resource they own, **Recertification** appears in the owner's **For owners** menu (`/recertification`) with a counter of pending tasks. Access-item owners decide tasks for their items; system owners decide tasks for items without other active item owners; administrators can decide any pending task except their own access. Confirming keeps the grant active; revoking moves it to `Revoking` (`manual` reason), queues revocation, and records `recertification.item_decided` and `grant.revoked` in the audit log. A non-admin owner cannot revoke a co-owner's access through recertification and must use a peer revocation request instead.

## Default language

The default language is the admin setting **Settings → Language → Default language** (`English` whenever no `defaultLanguage` value has been explicitly saved; installations that explicitly saved a language in **Settings → Language** keep theirs). It applies from the next use, without a restart:

- **Before sign-in**, the web panel picks Russian, Simplified Chinese or Japanese when the browser requests `ru`, `zh` or `ja` (with any region or script, such as `zh-CN` or `ja-JP`) and falls back to English for English or any unsupported browser language.
- **Channel notifications** (messenger/webhook) are sent in the configured default language for the entire installation.
- **Web panel UI language** is stored per user in their profile (`locale`): on first sign-in dopusk picks the language from the browser's `Accept-Language` header, falling back to the default language if unsupported. Users switch their own language anytime in the menu at the bottom of the sidebar (`PATCH /api/me`), which lists English, Russian, Simplified Chinese and Japanese; changing the setting does not touch people who already signed in.
- **Email notifications** use the language of the recipient's profile, or the default language for a person who has not signed in yet.
- Access names and descriptions in the catalog are single-value strings entered by administrators and are not translated.

## Maintaining the catalog

Open **Catalog management**, the **Management** tab of **Catalog** (`/catalog?tab=manage`), to create, edit, retire, restore, or delete access items (resources).

### Access items and durations

When creating (`/admin/catalog/new`) or editing (`/admin/catalog/:id`) a resource:

- **Properties:** target system, unique `code`, display `name`, `description`, and **Can be requested in the catalog** (`isRequestable`).
- **Approval and duration:**
  - **Approval class:** `standard` or `privileged`.
  - **Number of approvals:** class default, `1`, or `2` different approvers.
  - **Duration:** `Class default`, `Custom duration` (specify default days and maximum days), or **No expiry** (`perpetual`). Reminders and extensions apply only to access with an expiry date. The effective reconciliation mode determines what happens at expiry.
- **Owners:** **System owners** are inherited from the system for read and oversight visibility, primary approval when no item-specific owners exist, and fallback approval; **Access-specific owners** can be added or removed per item and override system owners in the primary approval pool so that only eligible item owners decide when configured (any owner can still view and revoke grants for the item).
- **Reconciliation mode:** `Off`, `Observe`, or `Enforce` (capped by the system ceiling and any global override).

### Applications

An application groups access items under one name in the catalog. It takes no part in approval and has no owners. Open the **Applications** tab of **Catalog** (`/catalog?tab=applications`) to manage the directory:

- **Add application:** a unique **Slug** (lowercase letters, digits, and hyphens), a **Name**, an optional built-in **Mark** (one of the 12 built-in marks `0`–`11` or automatic from the name; custom PNG or ICO uploads are not supported), and a **Description**. The number of access items opens the management tab filtered by that application.
- **Edit application** changes the same fields; access items keep their link.
- **Delete application** asks for confirmation and names how many access items lose the application. The access items stay.

To link access items to an application:

- **One access item:** on its access card, click **Change** (or **Assign application**) next to **Application** in the properties, or use **Assign application** in the row menu of the management tab.
- **Several access items:** in the management tab, select the access items and click **Assign application** on the selection bar. Any current access item can be selected; **Open for requests** applies to the selected items that are closed to requests.

The **Application** filter of **Catalog** and of the management tab shows the access items of one application. An import does not link applications on its own; the API can match an imported group to one application by its name and path ([API.md](API.md#applications)).

### Resource links

The **Link** field in the resource properties controls the address on the resource card and on Home.

- **Automatic** uses the address from the latest system snapshot. The form shows the source or explains why the address is missing. If several addresses are available, selecting one switches to **Custom link** and fills in the address. Save a new resource or a changed target object to see its automatic address.
- **Custom link** uses an HTTP or HTTPS address you enter. The form still shows the automatic address or why it is missing. Anyone who can see the resource can see its link. Keep passwords, tokens, and other secrets out of the address, including its query parameters.
- **Hide link** hides the address on the resource card and removes the resource from Home. Grants remain visible in **My access**.

### Groups, roles, and target objects

- **Keycloak:** specify the **Group path** (e.g. `/dev-team/backend`) and select **Realm roles** and **Client roles** from the latest system snapshot (use **Refresh** if the snapshot is missing or stale). Roles on the connector's built-in or configured `forbiddenRoles` denylist are disabled. Keycloak catalog items always target groups; direct realm or client roles cannot be requested or granted as standalone catalog items, only through groups.
  - If the group does not exist in Keycloak yet, saving creates an `apply_entitlement` job (`Applying` -> `Applied`) to create it and assign its roles.
  - Once a resource has active grants, its group path is locked, while roles can still be edited. Removing roles from a group with active members requires confirmation showing how many people are affected.
  - To provide an automatic application link, open **Clients** in the Keycloak realm, select the client whose roles the group assigns, and set its **Home URL** under **Settings**. Use an absolute HTTP(S) URL such as `https://tools.example.com/dashboard`, or a path starting with `/` and an absolute **Root URL**. dopusk picks up changes on the next snapshot refresh. A group without direct client roles uses the nearest ancestor with client roles. If there are no client roles in the group or its ancestors, or the best candidates point to different addresses, set a link manually.
- **GitLab:** specify the existing target (`group:<path>` or `project:<path>`) and **Access level** (`guest`, `reporter`, `developer`, `maintainer`, `owner`). One group or project corresponds to one catalog item. Set `externalRef.maxLevel` through the admin API to allow requests from the lowest supported level up to that maximum. Otherwise the catalog level is the only choice.
- **PostgreSQL:** register an existing read-only group role from the system's `connection.roles` using the catalog API with `externalRef: { "object": "app_ro" }`. The worker provisions the personal role at the first grant if the account is missing. With `connection.auth.provider: yandex_mdb`, the role is named by the person's [IAM subject ID](./INSTALL.md#yandex-iam-subject-id-of-a-person) under the IAM method, or `dopusk_` followed by the lowercased login with `method: password` ([password sign-in](./INSTALL.md#yandex-managed-postgresql-password-sign-in)); provisioning fails with `yandex_mdb_iam_subject_missing` only under the IAM method when there is no usable IAM subject ID. On the attribute path, a usable value has 1 to 63 visible ASCII characters without `:` and is unique in the realm. Keep `adoptExisting` off unless the installation has verified that each matching PostgreSQL login belongs to the corresponding person. See [Connecting a PostgreSQL target](./INSTALL.md#connecting-a-postgresql-target).

For PostgreSQL targets in `jit` mode, set a fixed duration in days. The first grant enables sign-in. Revoking the last direct membership in the access group list disables sign-in and terminates the open sessions. The account and its `accountRoles` authentication memberships persist for the next grant.

### Yandex Managed PostgreSQL: moving old accounts to IAM subject IDs

An account that dopusk created for `yandex_mdb` before it used IAM subject IDs is named by the lowercased login, so its owner cannot sign in with an IAM token. Until you move it, a new grant or re-enabling for that person fails, and extending an existing grant refuses at submission: with `yandex_mdb_iam_subject_missing` while the person's attribute has no usable value, and with `yandex_mdb_iam_subject_conflict` once it holds an ID that differs from the stored name. Existing access stays in place, and revocation and disabling keep working on the stored name. dopusk does not rename or move accounts by itself. For each person:

1. Find the person: on the card, **Accounts** tab, the account of the system is named by the login instead of the IAM subject ID.
2. Fill the person's attribute in the sign-in system and refresh its snapshot, as in [Yandex IAM subject ID of a person](INSTALL.md#yandex-iam-subject-id-of-a-person).
3. Revoke the person's active grants on the system. The revocation removes the group roles from the old cluster user.
4. Delete the old user in the Yandex Cloud console, then refresh the snapshot of the system. The account is now marked **Not in system**: click **Unlink account** on the person's card (an active non-merged administrator can also unlink their own **Not in system** account once no open grants or queued account tasks remain in that system).
5. Grant the access again with a new request. The worker creates the user under the ID and links it.

Delete the old user only after step 3: from then until step 5 is done the person has no database sign-in.

### Yandex Managed PostgreSQL: moving to the identity federation

On an installation that takes IAM subject IDs from the protected attribute, the cluster users are named by those IDs. With `connection.auth.federationId`, dopusk names a cluster user with the ID of the person's federated user instead, and does not rename or move the existing accounts.

1. Set up the federation, its Keycloak SAML client, the roles, and the configuration keys as in [Through the identity federation](INSTALL.md#through-the-identity-federation), then apply the configuration.
2. For each person who already has a cluster user on the system, first [set the NameID attribute by hand](INSTALL.md#through-the-identity-federation) if their Keycloak account is protected, then follow steps 3 to 5 of [moving old accounts](#yandex-managed-postgresql-moving-old-accounts-to-iam-subject-ids): revoke the active grants, delete the old cluster user and unlink the account, then grant the access again. The worker writes the NameID attribute, adds the federated user, and creates the cluster user under its ID. Step 2 of that procedure, filling in the IAM subject ID, is not needed.
3. Ask the person to sign in with `yc init --federation-id=<federation-id>`.

The binding of `managed-postgresql.clusters.connector` to the system group of the federation covers the new cluster users, so you can remove the bindings of the old accounts. Keep `personAttributes.yandexIamSubjectId` while any `yandex_mdb` system has no `federationId`.

Until an account created under the attribute path is moved, the person keeps the access they already have, and revocation and disabling keep working on the stored name. A new grant and re-enabling the account fail with `yandex_mdb_iam_subject_conflict`: the stored ID comes from the attribute and names no federated user. A failed attempt changes nothing in the cluster: no second cluster user is created next to the linked one.

### Yandex Managed PostgreSQL: password sign-in

A `yandex_mdb` system with `connection.auth.method: password` creates each cluster user as `dopusk_<lowercased login>` and manages a password that dopusk generates; people need no Yandex Cloud account and no IAM binding. Configure the system, its accounts, roles and service account rights as in [Yandex Managed PostgreSQL password sign-in](./INSTALL.md#yandex-managed-postgresql-password-sign-in).

**Password reissue (`connection.auth.reissue`).** The per-system setting applies only with the password method. `repeatable` (default) lets the holder order a new password at any time while a grant on the system is effective, one open order at a time: a second order on the account through the same or another grant answers `409 password_order_pending`. `once` gives one delivered password per access period: after a pickup is committed, further orders in the same period answer `409 password_reissue_off`, and the holder gets a new password only after the access ends and is granted again. An issuance whose pickup expires unclaimed does not count under either setting. An order requires email delivery to be enabled ([Email](./INSTALL.md#email)) and the holder to have one usable email address; otherwise it is refused with `409 mail_not_configured` or `409 email_missing`. The task checks the same conditions before the password write. After the write succeeds, saving the sealed pickup and enqueuing the notification to the holder (a `pending` notification row and its `notify` task) happen in one transaction; if the email notification cannot be enqueued, no pickup is stored. The notification task sends the email later, so when SMTP becomes unavailable after the notification is enqueued, the issuance and pickup can still succeed while the email has not been sent. The connection details show whether a new password may be ordered now (`canOrder`). Each issuance and pickup writes a `database_password.issued` or `database_password.delivered` audit event, and each refusal writes `database_password.refused` in the transaction that commits before `api` returns the `409`. The password is shown to the holder once, and the email names only the system, the user name and the time of the issuance, never the password.

**Moving between sign-in methods.** Changing `connection.auth.method` on a live system converts nothing. Linked accounts keep their stored names and method and stay in the snapshot; which error appears depends on the direction and order of the checks. On an IAM system that takes the subject ID from the person attribute, a new grant first checks the person's IAM subject ID and can fail there with `yandex_mdb_iam_subject_missing` or `yandex_mdb_iam_subject_conflict`; JIT has no separate enable operation, and granting enables sign-in, while enabling on a personal system fails with `yandex_mdb_auth_method_mismatch` for an account of the other method. On the password side, granting an account of the other method fails with `yandex_mdb_auth_method_mismatch`; ordering a password for a linked IAM account answers `409 yandex_mdb_user_conflict` because that account has no recorded password state, while ordering on a system now using the IAM method fails with `yandex_mdb_auth_method_mismatch`. Revocation and disabling keep working with the stored name. Changing the method closes open orders: worker startup closes the open orders of accounts whose system no longer uses `method: password`. A stored pickup can no longer be claimed: the pickup endpoint answers `404`; when the API configuration no longer uses `method: password`, the endpoint also closes a still-open order and deletes its pickup, and cleanup deletes pickups of closed orders; the result of a task that already completed is not rewritten. An order stays closed if the method is changed back to password. A queued task that runs while the system uses the IAM method fails with `yandex_mdb_auth_method_mismatch`; if the method is changed back to password first, the task finds the closed order and fails with `grant_not_active`. To move people, add a second system with the other method on the same cluster, keep its `roles` apart from the `roles` and `accountRoles` of the first ([role rules](./INSTALL.md#yandex-managed-postgresql-password-sign-in)), grant access there and revoke the old access. A password system cannot use `federationId`, and an IAM system cannot set `reissue`.

**End of access in each reconciliation mode.** When the last grant of a password account ends by revocation, expiry, offboarding or retirement of a service identity, the worker writes `login: false` and a new random password that nobody receives in one `users.update`, then ends the user's sessions with `pg_terminate_backend` on the host reached by `secrets.urlEnv`. Access has ended only when that write finished without an error and session termination succeeded; if session termination fails, the grant stays `revoking` or the offboarding step stays open and the retry only ends the sessions. The orders and pickups of the ended grant close when the grant leaves `active`. In effective `enforce`, expiry moves the grant to `revoking` and runs this end of access. In `observe` and `off`, including the global `observe` ceiling of a [verified restore](./runbooks/database-restore.md), expiry moves the grant to `revoked` locally and changes nothing in the cluster, so sign-in and a delivered password keep working. Recovery after a return to `enforce` has two separate checks. For an expiry deferred in `observe` or `off`, the expiry records the entitlement on the password state, and reconciliation queues a password end recovery task when the system ceiling is `enforce`, every deferred entitlement exists in the system without retirement and in effective `enforce`, no grant of the person on the system is `pending` or `revoking`, no active grant is effective (`valid_from` reached and `expires_at` unset or later), and the end-of-access write has not already succeeded with its sessions ended. For an end of access that had already started, a recorded `end_requested` role is recovered through the saved `end_role` once the system is back in `enforce` and under the same absence of pending, revoking or effective grants. Recovery does not depend on the membership: reconciliation queues `resolve_drift` while the membership is still in the cluster and queues the recovery task independently. Both paths end access only when the confirmed write (`login: false` with a new password that nobody receives) finished without an error and session termination on the host reached by `secrets.urlEnv` succeeded. Whether the connection pooler refuses a new server session for an existing client connection once the server session ends is verified on a live installation after release.

**Deleting a cluster user by hand.** dopusk never deletes a cluster user: the user, its objects and its name stay, so database logs keep one name per person. After the end of access a cluster administrator may delete the user in the Yandex Cloud console. Unlink the account on the person card before granting access again: unlinking clears the recorded instance, and the next grant creates and links a new user under the password naming rule. If the user was deleted while the account is still linked, a new grant fails with `account_missing` and password and sign-in writes fail with `yandex_mdb_user_conflict`; an order may still be accepted (`202`) while the old role OID is recorded, and its task fails with `yandex_mdb_user_conflict`. In that case unlink the account and grant access again so dopusk creates and links a new user. Revocation still removes the access group from a stored password user whose recorded instance is not confirmed; disabling removes the configured `roles` groups from an unconfirmed password user and refuses a protected account before changing anything.

**Ownership conflicts (`yandex_mdb_user_conflict`).** dopusk changes a password or turns sign-in on or off only on the instance it linked: a cluster user in the form dopusk creates, confirmed at the link, and the role OID recorded then. A `dopusk_` name alone is not proof; the prefix is reserved for dopusk on clusters with a password system. An account linked by hand, and an account unlinked and linked again by any path other than a merge, has no recorded role OID: an order answers `409 yandex_mdb_user_conflict`, and password and sign-in writes fail with `yandex_mdb_user_conflict` without changing the user. A same-named user that existed before dopusk created one is not linked. A user that dopusk linked and someone replaced outside dopusk after the link keeps the earlier recorded role OID, so an order can still be accepted (`202`), and the task compares the current role OID and fails with `yandex_mdb_user_conflict` without a cluster write; a new grant fails with `yandex_mdb_user_conflict` too. An immediate `409 yandex_mdb_user_conflict` therefore means no recorded password state or role OID, while a recorded OID is compared with the current role by the task. A cluster administrator resolves the conflict by inspecting and removing the user before the account is unlinked and granted again. The accepted residual risk is limited: a `dopusk_` user in the form dopusk creates after a confirmed creation attempt and the form check, and a user replaced between the role OID check and the write, are taken for dopusk's own, because `users.update` addresses the user by name and takes no OID; do not create or replace `dopusk_` users by hand. A merge of an active person moves the account with its recorded instance and password state; a merge of a disabled source deletes any password pickup the source left, and while a password task of the source is queued the merge is refused with `409 merge_blocked` and a `merge_in_progress` blocker.

**Sessions on other hosts (#629).** The end of access writes `login: false` and ends the sessions with `pg_terminate_backend` on the one host that `secrets.urlEnv` reaches. A session on another host of the cluster, such as a replica that a client reached directly, is not ended and lasts until its client disconnects. Whether `login: false` refuses a new connection on the other hosts and through Odyssey, and whether an Odyssey client connection gets a new server session after its server session ends, is checked on a live installation after release ([ADR-0022 live checks](./adr/0022-yandex-mdb-password-credentials.md#verification-on-a-live-installation)). IAM users have the same limitation; ending sessions on every host for both methods is tracked in [#629](https://github.com/nottoad/dopusk/issues/629).

A password changed outside dopusk in the console, the CLI or another API client goes unnoticed: the user resource carries neither the password nor the time of its change, and dopusk does not read the operation history of the cluster. [ADR-0022](./adr/0022-yandex-mdb-password-credentials.md)

### SSH access items

Each `ssh-ca` system represents one trust zone. In **Catalog management**, create an item for each host group and local account you want people to request. Choose the SSH system and set the target object to the exact principal, such as `web-prod.deploy`. Use the same principal in the host's `AuthorizedPrincipalsFile` for the `deploy` account. Local accounts, host groups and `sudo` rules are managed through infrastructure configuration. See [SSH CA installation](INSTALL.md#connecting-an-ssh-certificate-authority).

Set owners, approvals and grant duration on the catalog item as for other access. Use the privileged approval class for privileged accounts. `forbiddenLogins` defaults to `[root]`. Manual revocation and offboarding stop new issuance immediately. Already-issued certificates can be used until their own expiry.

To investigate a sign-in, take the serial from the host authentication log and use [SSH certificate history](API.md#ssh-certificates). Filter by `serial`, system code or person ID. The record includes the CA and user key fingerprints, principals and validity window. Match the serial to the `ssh_certificate.issued` audit event for the grants used at issuance.

### Coverage between access items

GitLab group grants cover subgroups and projects at the inherited level. For systems with naming patterns, higher roles in the same group of names cover lower roles. An active grant on a retired access item can still provide coverage.

On a supported system's detail page, open **Name-based hierarchy → Edit**. Add up to three naming patterns, using a built-in pattern or a custom one such as `{app}-{env}-{role}`. The first matching pattern applies. Use **Preview changes** to check recognized groups, skipped items and their reasons, added and removed links, and the number of people whose access would cover another item. **Save** is available after previewing the current draft. To turn off name matching, remove all patterns, preview the change, and save. Patterns are tied to the system code in the installation configuration.

Open **Settings → Role levels → Edit** to change the shared role dictionary. Use one line per level, starting with the lowest, and separate equivalent names with commas. **Check impact** shows the change in links for each affected system before you save. Both editors require a fresh preview after editing or reloading a newer revision.

The [administrative entitlement API](API.md#catalog) lists which items an access item includes, which include it, and which inferred links an admin removed. An admin can replace the name-based and manual links between items in the same system without access-level ladders. GitLab ancestry is read-only. Requests for covered access are allowed. A visible grant that covers the whole requested term requires justification, and GitLab requests must meet the inherited level. Other people's coverage markers follow the setting for viewing holders of the covering access item. Saved naming-pattern and manual links affect only catalog/card coverage markers and request justification; they do not change reconciliation, so a membership without its own grant still raises `extra` drift even when another item covers it.

### Lifecycle: apply, retire, restore, delete

- If applying a Keycloak resource fails (`Not applied`), inspect the reason shown on the resource and click **Retry** after fixing the cause.
- **Retire** sets `retired_at`: the access item leaves the employee catalog, and all pending request and extension items for it are cancelled automatically with the fixed reason `access retired` (requesters are notified). Already approved items finish granting, and active grants stay valid until they expire or are revoked.
- **Restore** clears `retired_at` so the resource can be requested again (cancelled items are not restored).
- **Delete** permanently removes a resource only when it has no grants, no requests, no drift items, and no running apply job.

### Access packages

An access package groups several catalog rights so employees can request and renew them together as one unit. Administrators manage packages in **Catalog → Access packages** (`/catalog?tab=bundles`).

- **Composition and levels.** Each package combines one or more active catalog rights, including items whose direct catalog request flag is turned off (`not requestable directly`). For entitlements that have an access-level ladder (such as GitLab or Kubernetes), choose the level the package grants. Two components that map to the same hierarchy cannot require conflicting incompatible levels (`bundle_level_conflict`).
- **Duration.** A package takes its duration bounds (`default`, `max`, or `No expiry`) dynamically from its components: the tightest maximum across all included rights applies. A single duration applies to every item when the package is requested or extended.
- **Approval and fulfillment.** A package request creates one request with an item per component. Each component follows its own approval path (resource owners or admins, including two-step rules), and each reviewer decides their own part with one **Approve** or **Reject** decision across all package items they are responsible for. Provisioning starts all at once only after every component in the package is approved. Rejecting any component cancels the remaining items of the request (`access package request closed`).
- **Combination with direct grants and other packages.** Each active access grant can be backed by multiple live sources (direct requests, imports, and one or more active package grants). An entitlement stays active as long as at least one source holds it, and its active level equals the highest level held across all live sources (for duration, the longest active term wins while package-managed items extend together with the package). When a package grant ends—through admin revocation (**Revoke package** with a required comment on the person's card), employee give-up, or expiry—components that are still held directly or by another package stay granted.
- **Partial failures and retries.** If granting fails on one or more components, the package grant enters **Partially issued** or **Not granted**. Administrators can inspect the per-component state on the person's card (`/people/:id`) and trigger **Retry** on failed components once the underlying target issue is resolved.
- **Editing and lifecycle.** Editing a package's components applies only to new requests; already issued package grants keep the components they were created with. Retiring a package hides it from the catalog and cancels open package requests while leaving active package grants in place; deleting a package is permitted only when it has no request or grant history (`bundle_has_history`).
- **MVP scope.** Access packages do not alter offboarding revocation (all grants still revoke during offboarding), auto-import members as packages, or modify already granted package memberships retroactively when components are edited.

## Link an external account by login

1. Open **People**, select the person, and go to **Accounts** → **Link account**.
2. Select the system and enter the full external login. Choose **Find account** and check the login and external ID. If the account is missing, refresh the system snapshot.
3. Choose **Link account**. Retry the member import for the relevant access items. The drift report immediately attributes the account to the linked person.

The action is available to administrators on another person's card. A login already linked to someone else must be unlinked first. Each person can have one account per system. To correct a manual link or clear a stale link for an account marked **Not in system** (absent from the latest snapshot on a non-identity system), use **Unlink account** next to it in **Accounts**. On their own card, an active non-merged administrator cannot link accounts or unlink live manual links, but may unlink a stale **Not in system** account on a non-identity system when they hold no open grants (`pending`, `active`, or `revoking`) and no queued `ensure_account`, `disable_account`, or `enable_account` tasks in that system. Existing grant records remain with their current holder. Manage target access through the usual grant actions — after unlinking a deleted account, the next grant sync or **Grant again** recreates the account on connectors that support account creation, or the next snapshot links a recreated account by its usual matching rules. If the account has a matching email or identity subject, a later snapshot may link it automatically. Manual linking and unlinking are unavailable for accounts in the configured sign-in system (`auth.identitySystem`). Before switching `auth.identitySystem`, remove any manual links in the new system because its accounts will serve as sign-in identities. Both actions record the administrator in the audit log.

## Merging two people

When one employee or guest has two person records in dopusk (for example, an imported record and a record created by sign-in), open the record you want to keep (`/people/:id`) and click **Merge**. Search for the person being merged by name or login (at least two characters), then review the preview: dopusk lists how many accounts, access items, requests, approvals, and ownerships will move, along with every blocking rule and a link to the object where one exists. When no blockers remain, click **Merge people**: all records move to the kept person in one transaction, without a queued task or a call to a target system, and one `person.merged` audit event records the move. The merged record stays in dopusk as disabled and cannot be reactivated.

- An active person who has a sign-in cannot be the merged one: keep that person and merge the other record into it. If both duplicate records hold accounts in the same system (for example, the sign-in system), offboard the copy first and then merge the disabled copy into the kept person: its disabled external accounts and sign-in user stay attached to the merged disabled record (so they cannot sign in or reactivate on the kept person, and the preview shows `0` accounts moving), while its closed grants, requests, approvals, and history move to the kept person. A disabled source that still has open grants, active access packages, resource or system ownerships, or active owned service identities remains blocked until cleared.
- Owned service identities cannot be merged (`merge_service_identity`). Merging two human people transfers ownership (`owner_id`) of the merged person's service identities to the kept person and writes `service_identity.owner_changed` (`source: "merge"`).
- **Merge** is hidden on your own card, on disabled people, on people during active offboarding, and on a record already merged into another person.
- On **People** (`/people`), administrators also see a **Possible duplicates** panel whenever non-merged, non-service person records share a normalized email (across person profiles and linked system accounts) or the same normalized full name. Each pair shows why it was suggested and a **Merge** link that opens the merge panel pre-filled for that pair. Merging a duplicate copy (including an offboarded disabled copy) removes that pair from **Possible duplicates**.

## Initial population by import

Use **Import groups and memberships** (`/catalog?tab=manage` -> **Import groups**, or `/admin/import`) to populate the catalog from an existing target system without modifying external systems:

1. **Step 1 — Groups:** select a system and refresh the snapshot if needed. Review groups marked `New`, `Already in catalog`, or `Excluded` (groups carrying a `forbidden_role` are skipped automatically). Select groups and click **Import** to create catalog drafts (`isRequestable: false`, `reconcileMode: observe`).
2. **Step 2 — Members:** review the grant preview for each imported resource. Imported grants have no expiry when leads manage the item or when the catalog term is perpetual. Other grants use the default duration. Inspect **Unlinked accounts**. Accounts disabled in the source, missing a required email, or holding a GitLab access level outside the allowed range need review. So do [possible duplicates](#possible-duplicates-during-member-import). Click **Import members** to create active grants with origin `imported`.
3. **Step 3 — Summary:** review counts (`Drafts created`, `Groups skipped`, `Disappeared from snapshot`, `Grants created`, `Grants skipped`, `Unlinked accounts`) and optionally download the CSV report.

For GitLab, configure at least one of `connection.scope.groups`, `connection.scope.projects`, or `connection.scope.groupTrees` before importing. A tree includes its root and all subgroups, including ones discovered on later snapshot refreshes. Set `connection.scope.treeProjects: true` to include the projects in a tree. You can also list individual projects in `connection.scope.projects`.

The preview shows groups and projects beneath their nearest visible ancestor. **Direct** counts direct members. The other columns describe eligible direct memberships: **Covered by parent** means an ancestor grants the same or a higher level, **Above parent** means the member has a higher level here, and **Only here** means the member has no matching ancestor membership. New objects marked **Recommended** are selected by default. You can change the selection before importing.

When selecting a top-level group also selects recommended subgroups beneath it, the preview shows their count next to the group together with **Top level only**, which clears those automatic subgroup selections while keeping any subgroups you selected manually.

The preview suggests the most frequent eligible level that adds access beyond an ancestor as the catalog default. Choose a level for every selected object without a suggestion before importing. When `connection.scope.usernamePrefix` is set, the suggestions, coverage counts, and import use only matching member logins. Planner and Security Manager are not supported.

Member import skips accounts GitLab identifies as bots or internal users, as well as accounts listed in `connection.import.excludeAccounts` (matched by login or external ID). They count toward **Grants skipped**. Reconciliation also skips their memberships.

Import stores each GitLab member’s actual level on the grant when it is within the allowed range. Members outside the range can appear as extra access during reconciliation.

**Accept** records extra GitLab access with its actual level when allowed by the catalog item. If the level is outside the allowed range, dopusk returns `level_not_allowed`.

VPN snapshots hold no account objects and no email, so import matches each member to the person whose login equals the member's login. The comparison is exact, including case, because the gateway account of a person is their login. The import links the account to the person in the same transaction as the grant and its devices. A member whose login belongs to nobody, differs in case, or belongs to a disabled person or a person with another account in the same VPN system appears under **Unlinked accounts** as **No linked person**. A person's login cannot be edited. Add a person who is not in dopusk yet by importing the members of a sign-in system group they belong to, or by their first sign-in to the panel when the [registration mode](#registration-modes) lets them in; reactivate a disabled person. Before importing again, check that the person's login exactly matches the VPN member's login. Certificates without an account (`unmanaged`) stay under **Unlinked accounts** as **No email**.

For PostgreSQL targets in `personal` mode, import uses the current `connection.roles` list and direct memberships from the latest snapshot. It skips `NOLOGIN` roles, protected accounts and the connector account. A linked PostgreSQL account can be imported without email. Accounts without a person link appear under **Unlinked accounts** with the existing missing-email reason. Import requires the existing link even when an account and a person share a login.

The drift **Link to person** action requires an email match. To establish a PostgreSQL account link through the regular grant workflow, verify the existing role belongs to the intended person, enable `adoptExisting` for the target, and submit an approved access request for that person. This does not apply to `yandex_mdb`: its user is named by the IAM subject ID, and a cluster user that does not use IAM authentication is a `yandex_mdb_iam_subject_conflict`, not adopted. The worker links the existing role during account provisioning. Refresh the snapshot and import the remaining memberships after the link exists. Import records access in dopusk. Memberships granted by someone outside dopusk retain their original grantor, who must remove them at the source when that access is revoked.

After importing: open the drafts in **Catalog management**, assign owners and durations, enable **Can be requested in the catalog**, and observe drift in `observe` mode before enabling `enforce`.

To open many imported items at once, use the **Not open for requests** filter in **Catalog management**, tick the rows (or the header checkbox for all of them) and click **Open for requests (N)**. The dialog names how many of the selected items have no owner, because requests for them go to admins. Each item is updated on its own: if one was changed meanwhile and its revision is stale, that row is reported and stays selected while the others are opened. The initial setup summary links to the same filtered list.

### Possible duplicates during member import

Member import finds the person behind a member by the account link, then by email. When neither does, and the new person would need a login that already belongs to someone, the import creates neither a person nor a grant. The account appears under **Unlinked accounts** as **Possible duplicate**, with a link to the person who has the login.

Step 2 shows **People to create** and **Held back as possible duplicates** for the selected access items. For each held-back account, decide whether it belongs to the person shown:

- **The same person.** Open their card, [link the account by login](#link-an-external-account-by-login), and import the members again. The grant goes to that person.
- **The same person, with an account in the sign-in system** (`auth.identitySystem`). Manual linking is unavailable there. Confirm the email address in the identity provider, refresh the snapshot, and import again. The address links the account only when it equals the person's email in dopusk.
- **A different person**, or a second account in a system where the person already has one. Select **Create separate people for possible duplicates**, then import. Each account gets its own person with a numbered login, such as `name-2`.

The checkbox applies to every held-back account of the selected access items, so link the accounts of existing people first.

## Tailscale and Headscale

1. Add the target to dopusk and supply its worker credential. For Tailscale,
   create a dedicated OAuth client with `policy_file` to update policy and
   `users` to suspend users. Add `devices:core:read` and
   `devices:posture_attributes`, the prerequisites for `policy_file`
   listed in the [Tailscale scope reference](https://tailscale.com/docs/reference/trust-credentials).
   For Headscale, use version 0.29.5 or later, set `policy.mode: database`,
   and create a dedicated API key with an expiry using
   `headscale apikeys create --expiration 90d`. The key has server-wide
   admin privileges. See [installation and secret settings](INSTALL.md#connecting-tailscale-and-headscale).
2. Declare each managed group in the HuJSON policy, for example
   `"groups": {"group:staff": []}`. Reference `group:staff` in the
   administrator-maintained `grants` or `acls`. Set
   `connection.scope.groups: [staff]` and use
   `externalRef: { object: "group:staff", level: "member" }` in the catalog.
   The connector changes membership only in the listed groups. Use
   `protectedAccounts` to protect service or emergency accounts from offboarding.
3. Keep policy tests that verify intended reachability and deny unintended
   access. If the control plane rejects a proposed change, inspect the
   failed job and the policy tests, correct the policy or the requested
   access, and retry. A rejected update leaves the previous policy in effect.
4. In **Systems**, run **Test connection**, review warnings, and refresh the
   snapshot. In **Import**, review groups and their direct members. Check
   **Unlinked accounts** before importing members. Set
   `connection.import.excludeAccounts` for addresses to skip during import and
   reconciliation. Tailscale uses the normalized login address. Headscale also
   recognizes `<name>@` for a local user. Automatic account derivation requires
   the person's email.

### Policies owned by GitOps or Terraform

Keep the system ceiling at `observe` and use the connector for snapshots,
import, and drift review. Leave catalog items closed for requests and handle
membership changes in the policy repository. The ceiling applies to
reconciliation and expiry. Explicit grants, revokes, and account offboarding
have their own paths.

For Tailscale observation, give the OAuth client `policy_file:read`,
`users:read`, `devices:core:read`, and `devices:posture_attributes:read`.
**Test connection** reports the missing write permissions while reads remain
available. When Tailscale
marks the policy as externally managed, the connector refuses policy writes.
Headscale file mode also blocks policy writes. Its API key retains full server
privileges, including the ability to expire nodes and pre-auth keys.

### Managing membership through the identity provider

Use an existing identity-provider group as the dopusk access item when the
identity provider should own membership. For Tailscale, enable
[Google Workspace group sync](https://tailscale.com/docs/integrations/google-sync)
or [Microsoft Entra ID SCIM](https://tailscale.com/docs/integrations/identity/entra/entra-id-scim)
and reference the synced group in the tailnet policy. Membership changes take
effect after synchronization. For Headscale, expose the group in the OIDC
`groups` claim and list it in
[`oidc.allowed_groups`](https://headscale.net/stable/ref/oidc/#authorize-users-with-filters).
Headscale checks this filter at sign-in. For urgent revocation, expire existing
nodes and pre-auth keys in Headscale.

## Onboarding and offboarding

### Onboarding

Open **Onboarding** (`/onboarding`) to create a new person (`Employee` or `Guest`) and request their initial access items in one form:

- Enter `login`, `fullName`, `email`, type, justification, and select one or more access items with durations. Live checks verify login and email uniqueness against dopusk and the latest system snapshot.
- Submitting creates an onboarding request. The external account is created (`ensure_account`) and the IdP password-setup email is sent **only after the first access item receives all required approvals** (for example, 2 of 2 when two approvals are required). Remaining items are granted as they are approved; if all items are rejected, no account is created.
- If account creation fails (`Account not created: ...`) or the user missed their onboarding email, use **Retry** or **Send email again** on the onboarding request or person page.

### Offboarding

Open a person's page (`/people/:id`) and click **Offboard person**:

1. Review the affected accounts, active access items, and any owned systems, catalog items, or active service identities. Choose eligible successors individually or use the bulk selector. An active service identity without a successor retires with its owner. Enter a required reason, and type the person's `login` to confirm. You cannot offboard yourself or the last administrator.
2. In a single transaction, dopusk marks the person offboarded, blocks sign-in, deletes all active sessions, cancels pending request items, moves active grants to `revoking`, and enqueues `disable_account` (high priority) and revocation jobs.
3. Track progress on `/people/:id?tab=offboarding` or on the offboarding request card (`/requests/:id`). Both show account steps (including removed and remaining memberships and direct roles) and grant revocation steps. When a step fails, the request card shows the localized reason (such as a read-only VPN endpoint from the failed attempt or last snapshot) and notes when the system's `observe` ceiling prevents automatic retries. **Activity** records step completions, failures, and retries (who retried and when). If one target system is temporarily unavailable or read-only, the other steps still complete; once the system allows changes, click **Retry** on `/requests/:id` (`POST /api/requests/:id/offboarding/retry`) or `/people/:id?tab=offboarding` to re-queue only the failed steps.
4. For accidental offboarding, see [First administrator and emergency CLI](#first-administrator-and-emergency-cli).

#### Approval and scheduled date

By default offboarding starts at once. Two options change that:

- **Second-admin approval.** Turn on **Require a second admin to approve offboarding** in **Settings → Offboarding** (`offboardingRequiresApproval`). The dialog then asks for approval instead of offboarding: the person stays active and keeps every access, and the card shows a banner with **Approve** and **Reject**. The requesting admin cannot approve or reject it, and an admin who rescheduled it cannot approve. If two different admins requested and rescheduled the plan, a third must approve it, or an admin can cancel it and request it again. Approval checks the plan, date and ownership handoff shown on the card. If they changed, review the plan again. **Cancel offboarding** is open to every admin except the person themselves.
- **Scheduled date.** In the dialog choose **Schedule date and time** and pick a moment in your local time zone. The person stays active until then; at that moment dopusk offboards them exactly as in steps 1–3. With approval on, the date starts counting once the offboarding is approved; a date that has passed by then runs it at once.

Use **Reschedule** on the banner of a scheduled or held plan to change its date and, if needed, replace the planned handoff. With approval required, the plan returns to **Awaiting approval** even if the new date has passed. With approval off, a date that has passed runs the offboarding at once. **Cancel offboarding** stops a pending or scheduled plan and leaves the person active.

Right before a scheduled run, dopusk checks the last-admin rule and the chosen successors again. A disabled or merged successor, or a handoff that no longer applies or cannot be read, holds the plan with a reason on the banner and leaves the person active. Fix the cause and reschedule. If the planned handoff no longer applies, choose one new owner for everything the person owns. While a plan is open, **Offboard person** and **Merge** are hidden. Every step is written to the audit log (`person.offboarding.requested`, `approved`, `rejected`, `scheduled`, `cancelled`, `blocked`).

Offboarding is an explicit action and runs regardless of reconciliation ceilings (`systems[].reconcileCeiling` or `DOPUSK_RECONCILE_CEILING`). dopusk never deletes external accounts: Keycloak disables the account and ends its sessions, and GitLab blocks the user so history and audit records stay intact. After disabling an account, dopusk removes all of that account's memberships from the latest snapshot within the system's configured scope, including memberships not granted through dopusk. In Keycloak it then removes every role assigned to the account directly, realm and client roles alike, except the realm default role (`default-roles-<realm>` with its composition) and the roles listed in `connection.directRoles.keep`. The account step on `/people/:id?tab=offboarding` shows how many memberships and direct roles were removed and lists any group or role that could not be removed with its reason; clicking **Retry** on the already-disabled account removes what remains. The removed roles are also recorded in the audit event of the step and in the worker log (`connector-keycloak`, `Removed direct Keycloak roles on offboarding`).

To leave unmanaged memberships and, in Keycloak, direct roles in place during offboarding for a system (for example, where GitOps or Terraform owns policy), set `systems[].offboardingUnmanagedAccess: keep` in the installation configuration. Excluding a group or team from catalog import (`connection.import.excludeGroups` or `connection.import.excludeTeams`) does not protect it from membership removal during offboarding; the switch to keep unmanaged access in place is `systems[].offboardingUnmanagedAccess: keep` per system. When `keep` is set, memberships that had no grant in dopusk remain in the target system until reconciliation removes them (in `enforce` mode) or an administrator clicks **Remove all access (N)** in **Reconciliation**, and direct roles stay on the account, where they apply again once the person is reactivated. Even with the default `remove`, the following remain untouched:

- memberships outside the system's configured scope (such as groups or projects outside `connection.scope` or roles outside PostgreSQL `connection.roles`),
- the realm default role and the roles listed in `connection.directRoles.keep`, and every direct role when `connection.directRoles.mode` is `ignore`,
- memberships and direct roles of protected accounts, the connector's own account, bots, and accounts listed in `connection.import.excludeAccounts`,
- systems whose connector does not disable accounts, and any group or role whose removal failed (visible on the offboarding step until retried).

In Keycloak, revoking grants under the default `connection.directRoles.mode: remove` also removes directly assigned roles of the revoked catalog items (see [ADOPTION.md](ADOPTION.md)), and offboarding removes every other direct role of the account as described above. After offboarding the account keeps only the realm default role and the roles listed in `connection.directRoles.keep`; with `connection.directRoles.mode: ignore` or `systems[].offboardingUnmanagedAccess: keep` it keeps all of its direct roles. They grant no access while the account is disabled, but check them before reactivating the person.

dopusk never disables a Keycloak account that holds a role of the `realm-management` client and leaves its direct roles alone: the account step fails with the reason `account is protected` (`protected_account`), and the account stays enabled with its memberships and roles. Remove the role in Keycloak, then click **Retry**.

For PostgreSQL, offboarding keeps the role and its audit identity, switches it to `NOLOGIN` (or sets `login: false` through the Yandex Managed PostgreSQL API when `connection.auth.provider` is `yandex_mdb`; with the password method it also replaces the password with a random value that is never delivered, see [password sign-in](#yandex-managed-postgresql-password-sign-in)), and ends its sessions. For plain and AWS RDS PostgreSQL, to allow dopusk to disable an adopted role, a database administrator must give the connector `ADMIN OPTION` on that role. In `yandex_mdb` personal-account mode, reactivating a person re-enables sign-in (`login: true`) through the provider API, even while the sign-in account of the person is not restored yet, unless the account is an [old one](#yandex-managed-postgresql-moving-old-accounts-to-iam-subject-ids): then it fails with `yandex_mdb_iam_subject_conflict` (`yandex_mdb_iam_subject_missing` while the attribute has no usable value). With `connection.auth.federationId`, disabling the account also suspends the person's [federated user](./INSTALL.md#through-the-identity-federation) in Yandex Cloud, unless another enabled account of the person is named by the same ID, and a new grant or enabling the account reactivates that user. A failed suspension does not undo the disable and is recorded in the audit log.

The federated user stays active while at least one enabled account of the person names its ID, on any cluster. On a cluster without `federationId`, dopusk names new accounts with the ID from the attribute; when that is the ID of a federated user, disabling the last enabled account named by it suspends the user and enabling such an account reactivates it, through a `yandex_mdb` system with `federationId` where the person has an account under the same ID. If reactivating the federated user answers `yandex_mdb_iam_subject_conflict`, dopusk still enables the cluster account and records the error in the audit log.

For Tailscale, offboarding suspends the user. For Headscale, it expires the
user's personal nodes and pre-auth keys and keeps the user record. Manage
tagged devices separately, and block sign-in in the identity provider to
prevent a Headscale user from registering again. See the
[mistaken offboarding runbook](runbooks/mistaken-offboarding.md) for recovery.

## Reconciliation and drift

dopusk periodically refreshes snapshots from target systems (`snapshot.interval`, default `15m`) and runs reconciliation to compare target system memberships against active dopusk grants. Pairs with a grant in `pending` or `revoking` are excluded while in flight. After a successful refresh, reconciliation also checks that each catalog group exists and compares direct realm and client roles for Keycloak groups. This check skips retired access items, items in `off`, and items with a queued apply or an apply that finished after the snapshot.

### Modes, system ceilings, and `DOPUSK_RECONCILE_CEILING`

The catalog item's `managedBy` field identifies who manages access:

- **dopusk manages (`dopusk`, default).** Reconciliation reports any difference between known membership and grant levels and includes new extra access in drift notifications. The item supports Off, Observe and Enforce.
- **Leads manage (`leads`).** Use this mode for groups or projects where team leads grant access directly. The item supports Off and Observe. A lower level in the connector's rank order is drift. Higher levels and levels outside that order are ignored when comparing membership levels. Extra access remains visible in drift without sending a notification. Member import creates grants with no expiry.

New and upgraded installations start with **Allow leads to manage access** turned off. To make **Leads manage** available when creating or editing catalog items, turn it on under **Settings → Catalog** and save. To turn it off again, switch every item managed by leads to **dopusk manages**, including retired items. Settings reports how many items still need to switch.

When changing an item from Enforce to leads-managed access through the catalog API, send `managedBy: "leads"` and `reconcileMode: "observe"` or `"off"` in the same update. To list drift by mode, use `GET /api/drift?managedBy=leads` or `managedBy=dopusk`.

Effective reconciliation mode for an access item is the lowest of three levels (`off < observe < enforce`):

1. **Access item mode** (`reconcileMode` in **Catalog management**): `Off`, `Observe`, or `Enforce`.
2. **System ceiling** (`systems[].reconcileCeiling` in installation configuration, default `observe`): caps every access item in that system. Keep dopusk-managed GitLab items in `observe` while reviewing members skipped by import. They have no grant and appear as `extra` access.
3. **Global reconciliation override** (`DOPUSK_RECONCILE_CEILING` env var / `reconcileCeiling` in configuration): `observe` or `off` (cannot be `enforce`). Lowers every system to at most this mode without changing individual system or catalog settings. When active, dopusk displays a banner at the top of **Reconciliation**.

> [!WARNING]
> Before switching any group or system to `enforce`, keep it in `observe` first (at least 3 days for initial pilot groups) and resolve every open drift item. `enforce` has no safety brake: on the next reconciliation run it automatically removes extra access in target systems and re-grants missing access.

In effective `enforce`, dopusk recreates deleted Keycloak groups at their catalog paths, adds missing direct realm and client roles, and removes extra direct roles. Reconciliation restores active memberships after the next successful snapshot that contains the group. When applying the group settings fails permanently or exhausts retries, the drift item shows the reason and automatic retries pause until the observed details change. Before upgrading, set `DOPUSK_RECONCILE_CEILING=observe`, wait for a successful snapshot, and review the **Group settings** drift items before removing the override.

When a grant expires, dopusk cancels unapplied level changes and records the expiry in the audit log. In effective `enforce`, dopusk queues a revocation in the target system. In `observe` and `off`, dopusk closes the grant locally and leaves removal of the external membership to the target system or its administrators. Any membership still present in the next snapshot appears as extra access in `observe`. `Off` disables reconciliation for the access item.

### Reviewing drift

Open **Reconciliation** (`/drift`) to inspect system summaries and open drift items (tabs: **Drift**, **Closed**, **Runs**):

- **Extra access (`extra`):** a user has membership in the target system with no active grant in dopusk.
  - **Accept** — keeps the access in the target system and creates an `imported` grant in dopusk with default duration. Unavailable if the account is unlinked (`Unlinked account`): click **Link to person** first (for an unlinked account with a state badge and email, **Link to person** is in the row's actions menu `⋯`; dopusk links only to a person with the exact same email).
  - **Enforce** — removes the membership in the target system (runs as a job and closes the drift item as `enforced`). Available manually even in `observe` mode.
  - **Account state and Remove all access:** drift rows mark accounts that are **Disabled in `<system>`** (`enabled: false` in the snapshot without dopusk offboarding; PostgreSQL `NOLOGIN` without dopusk offboarding is normal in JIT mode and does not set this badge), **Disabled by dopusk** (disabled by offboarding; cleared once a snapshot whose read started after dopusk disabled the account reports the account enabled again — `enabled: true` in Keycloak, GitLab, and GitHub, `canLogin: true` in PostgreSQL, or a non-`suspended` `status` in Tailscale; Headscale snapshots carry no enabled state so the badge stays), or **Not in system** (absent from both accounts and memberships in the latest snapshot of a system with an account directory such as Keycloak or GitLab; omitted on systems without an account directory such as VPN or Kubernetes). For a disabled unlinked account (**Disabled in `<system>`** or **Disabled by dopusk** with no linked person), **Remove all access** (`POST /api/drift/accounts/:id/remove-all-access`) queues one `remove_account_access` job that removes every snapshot membership of that account within the system's configured scope—including memberships outside the catalog—without requiring a link to a person, closes matching open extra drift items as `enforced`, works in every reconciliation mode, writes an audit event, and rejects protected/admin/excluded/bot/token accounts (`409 protected_account`), linked accounts (`409 account_linked`), non-disabled accounts (`409 account_not_disabled`), and your own account (`403 own_account`). For linked accounts, active accounts, and accounts marked **Not in system**, **Remove all access (N)** (`POST /api/drift/accounts/:id/enforce`, the primary row button when a state badge is shown, or in the row's actions menu `⋯` for active accounts, including `N = 1`) queues removal for all open extra access items of that account in that system without requiring a link to a person, works in every reconciliation mode (there is no separate automatic rule; in `observe` mode dopusk does not remove access on its own), writes one summary audit event with the row count, and rejects protected/excluded accounts (`409 protected_account`, including bot accounts from the latest snapshot) and your own account (`403 own_account`). For an unlinked account with a state badge and email, **Link to person** remains available in the row's actions menu `⋯`.
- **Missing access (`missing`):** dopusk has an active grant, but the user lacks that membership or has a level that differs under the item's management mode.
  - **Grant again** — enqueues `sync_grant` to restore the membership (or restore the level recorded on the grant in GitLab, which may promote a lower level or downgrade a higher manual level).
  - **Accept** (in the row's actions menu `⋯`, only when the row shows a level difference such as `level Owner, expected Maintainer`) — keeps the level the person has in the system: dopusk sets the level of the active grant to that level, closes the item as accepted, and writes an audit event with both levels. Another administrator must accept it: your own account returns `403 own_account`. dopusk refuses with `409 level_changed` when the membership or the grant level changed after the item was detected (reload the list), `409 level_not_allowed` when the level is outside the catalog item's range, and `409 grant_not_active` when the grant is no longer active. Items without a level difference (the membership, account, or group is missing) have no **Accept** (`409 missing_not_acceptable`). There is no **Revoke** in Reconciliation: if the access is no longer needed, revoke it from the person or access page.
- **Group settings (`object`):** a group is missing or its direct roles differ from the catalog. Reconciliation records one item per catalog entry and closes it when a later snapshot matches. New items are counted in the drift notification. **Enforce** applies the catalog settings on supported systems. In Keycloak this can recreate a missing group and add or remove direct role assignments. A missing or forbidden catalog role is shown as an apply error.
- **Direct roles (`direct_role`):** in Keycloak (unless `connection.directRoles.mode` is `ignore`), reconciliation records one item per account holding directly assigned catalog roles—including roles nested inside a directly assigned composite role—except `default-roles-<realm>`, `connection.directRoles.keep`, active dopusk admins, and protected/excluded/token/bot accounts. Direct role drift cannot be accepted (`409 direct_role_not_acceptable`). **Enforce** (automatic under effective `enforce`, paused by `DOPUSK_RECONCILE_CEILING=observe`, and available manually in `observe`) removes only those targeted direct roles while leaving unrelated non-catalog roles, `default-roles-<realm>`, and `connection.directRoles.keep` untouched. Newly opened `direct_role` items are not included in `drift.detected` notifications, so a run opening only `direct_role` drift—including automatic removal under `enforce`—sends no `drift.detected` notification. Bulk **Remove all access (N)** (`POST /api/drift/accounts/:id/enforce`) includes open `direct_role` rows alongside `extra` rows, and **Remove all access** (`POST /api/drift/accounts/:id/remove-all-access`) removes direct roles and closes open `direct_role` drift for disabled unlinked Keycloak accounts. When any active catalog role is identical to or nested inside `default-roles-<realm>`, **Reconciliation** displays a warning banner above **Mode by system**.
- **Not granted (`lastError`):** when re-granting fails permanently (or exhausts retries), the grant stays `active` and the drift item remains open with a reason such as `Not granted: group not found in the system` or `Not granted: no account in the system` and a **Retry** button. Automatic retries stop until the snapshot changes. For a missing group, fix the resource in **Catalog management**, then click **Retry**. For a deleted external account on a non-identity system (marked **Not in system** on the person card's **Accounts** tab and on drift rows), click **Unlink account** on the person's card so **Grant again** / **Retry** creates a new account (on connectors with account creation) or the next snapshot links a recreated one — or revoke the grants / offboard the person if the access is no longer needed. On a system other than the sign-in system, a permanent refusal to create an account reports the system's reason, such as `Not granted: the system denied the operation` or `Not granted: connection limit exhausted`. A waiting grant fails, its request timeline shows the reason, and `grant.failed` carries the same code. When an active grant has an open drift item, the reason appears there and the notification is `drift.regrant_failed`. Account creation runs again when a new attempt starts (**Retry** or a changed snapshot for a drift item). A temporary failure keeps a waiting item in **Granting** and is retried. Accounts in the sign-in system (`auth.identitySystem`) cannot be unlinked through this button and require sign-in/identity-provider recovery before retrying.
- **Own account:** drift items on your own account cannot be resolved by you (`another admin decides`).
- **Protected accounts:** active dopusk administrators and accounts in `systems[].connection.protectedAccounts` are protected from account disabling and password emails. Ordinary group membership is still reconciled and may be changed. GitLab `root` and each connector's own service account remain protected from membership changes. Accounts listed in `systems[].connection.import.excludeAccounts` (each entry is compared with the login and the external ID only, ignoring case, exactly as in member import; the snapshot email is never compared; an entry that is a number also matches an account whose external ID has that value) are skipped by both member import and reconciliation: they produce no extra or missing drift, any previously open drift rows close as `disappeared` on the next run, `enforce` does not enqueue removal, and manual **Enforce** rejects with `409 protected_account`. Keycloak service-client permissions also protect users holding privileged roles and the configured accounts, and deny membership changes to privileged groups. Re-run `keycloak-setup` after role, group or administrator changes. Review reconciliation mode for groups needed to sign in to dopusk.

For PostgreSQL, `protectedAccounts` prevents new grants and excludes the accounts from automatic reconciliation. A scheduled or manual revoke can still remove a membership that dopusk issued before an account became protected or privileged. List service roles in `protectedAccounts` before enabling enforcement. The snapshot reports direct memberships, including nested groups as direct members. The connector must be the sole grantor for memberships it manages. If another grantor's membership remains after a revoke, dopusk reports an error and a database administrator must remove the remaining grant at the source. Retire the access item and revoke its outstanding grants before removing its group from `connection.roles`.

If a JIT revoke removes the final dopusk-issued membership and only outside memberships remain in `roles`, the grant stays in `revoking`. The error identifies the remaining roles and grantors. Remove those memberships in PostgreSQL, then retry with `POST /api/grants/:id/retry` to disable sign-in and end the sessions.

If a JIT revoke reports a protection error or insufficient role administration after removing the final membership, a database administrator must set the account to `NOLOGIN` and terminate its sessions. Retry the revoke once both are done. The account can stay on the protected list.

### Account state

After each snapshot on a system whose reconciliation ceiling is not `off` and whose connector reports an account enabled state (`attrs.enabled`, outside derived-directory systems such as VPN or Kubernetes), dopusk compares every linked account against the person's status in dopusk:

- If a person is active (`pending` or `active`) in dopusk while their linked account is disabled in the snapshot (`enabled: false`), or if a person is `disabled` in dopusk while their linked account is enabled in the snapshot (`enabled: true`), reconciliation opens one `account` drift item for that account. Repeated runs keep the single open item without creating duplicates or sending another notification.
- Once a later snapshot reports the matching state, reconciliation closes the open drift item with resolution `disappeared`.
- Account state drift is not recorded for unlinked accounts, active dopusk administrators, accounts matching `systems[].connection.protectedAccounts`, bots (`bot: true`), token accounts (`tokenAccount: true`), accounts listed in `connection.import.excludeAccounts`, accounts with a queued `enable_account` or `disable_account` task (or one completed after the snapshot started), or systems whose snapshots carry no enabled state.
- **Enforcement and manual actions:** under effective `enforce` (the lower of `systems[].reconcileCeiling` and `DOPUSK_RECONCILE_CEILING`), reconciliation automatically enqueues `enable_account` for an active person whose account was disabled externally and `disable_account` for a disabled person whose account was enabled externally, whenever the connector supports that capability. On completion (`changed` or `already`), dopusk closes the drift item as `enforced`, writes an audit event, and sends a notification (`drift.account_enabled` or `drift.account_disabled`). On permanent failure or exhausted retries, dopusk records `last_error` on the drift item, sends `drift.account_failed`, and pauses automatic retries until the observed state changes or an administrator retries manually. Under `observe` (including when global `DOPUSK_RECONCILE_CEILING=observe` overrides system `enforce`), reconciliation enqueues zero automatic account-state tasks. In any mode, an administrator can queue `enable_account` or `disable_account` manually from the drift item via `POST /api/drift/:id/enforce` (except on their own account, `403 own_account`, protected accounts, `409 protected_account`, or unsupported connectors, `409 account_action_not_supported`). When disabling a re-enabled account through drift, dopusk reaches the target system even if `disabled_at` was already set during earlier offboarding.

- **Deleted accounts and automatic restore under `enforce`:** when a linked account disappears from the latest snapshot of a non-identity system with an account directory (absent from both accounts and memberships), dopusk marks it **Not in system** on the person card and on drift rows. On non-identity systems under effective `enforce` whose connector supports account creation (and `connection.createAccounts` is not `false`), when `systems[].reconcileRestoreDeletedAccounts` is enabled (the default, `true`), reconciliation automatically unlinks stale missing accounts of active non-merged people who hold at least one active grant on an `enforce` entitlement in that system (respecting active admin, `protectedAccounts`, `import.excludeAccounts`, `disabled_at`, and in-flight task guards), records `external_account.unlinked` (`method: "reconcile_deleted_restore"`), and restores the account and memberships via `sync_grant` → `ensure_account`. Set `systems[].reconcileRestoreDeletedAccounts: false` to opt a system out of automatic recreation. Under `observe`, global `DOPUSK_RECONCILE_CEILING=observe`, opted-out systems, or `auth.identitySystem`, dopusk never auto-unlinks or recreates deleted accounts; use **Unlink account** on non-identity systems or offboard/revoke grants instead. An active non-merged administrator may also unlink their own **Not in system** account on a non-identity system when they hold no open grants (`pending`, `active`, or `revoking`) and no queued `ensure_account`, `disable_account`, or `enable_account` tasks in that system.

> [!WARNING]
> When `enforce` is active on a system, disabling an account directly in the target system while the person remains active in dopusk is reverted automatically by dopusk on the next reconciliation run (within `snapshot.interval`). To perform an emergency lockout and disable a person's external accounts, offboard the person in dopusk rather than disabling the account directly in the target system.

## Kubernetes access

Each Kubernetes catalog item points to one namespace (`externalRef.object: ns:team-a`) or the entire cluster (`externalRef.object: cluster`). Select **Entire cluster** when `connection.scope.cluster: true` is enabled. Kubernetes authenticates users through the same OIDC issuer that dopusk uses for sign-in. dopusk grants access to the mapped username through a RoleBinding for a namespace or a ClusterRoleBinding for the cluster. Follow [installation](INSTALL.md#connecting-a-kubernetes-cluster) for the ServiceAccount and admission policies.

Choose `level` and optional `maxLevel` from `connection.levels` for namespaces or
`connection.clusterLevels` for the whole cluster. The namespace ladder defaults
to `[view, edit, admin]` and the cluster ladder defaults to `[view]`. The
cluster operator owns the order. Review the effective
permissions, including aggregated rules, and ensure each higher ClusterRole
contains the permissions of the lower roles. dopusk uses the order as declared.
With the built-in namespace ladder, cap ordinary requests at `maxLevel: edit`
and put `admin` behind a catalog item with the privileged approval class.
At cluster scope, the built-in `edit` and `admin` roles, and any role that can
read Secrets or create Pods, are equivalent to cluster administration. Put
every catalog item that can grant any of those roles in the privileged approval class.
Revoke or migrate active grants before removing a level from either ladder or
turning off cluster scope.

Configure the API server's `--authentication-config` with the issuer, audience and username mapping used by the cluster's login client. This example uses the stable configuration API in Kubernetes 1.34 and later.

```yaml
apiVersion: apiserver.config.k8s.io/v1
kind: AuthenticationConfiguration
jwt:
  - issuer:
      url: https://idp.example.com/realms/main
      audiences: [kubernetes]
    claimMappings:
      username:
        claim: sub
        prefix: "oidc:"
    userValidationRules:
      - expression: '!user.username.startsWith("system:")'
        message: Usernames with the system prefix are reserved
```

Use the configuration API version supported by your Kubernetes release. With OIDC flags, set `--oidc-username-claim` and `--oidc-username-prefix` explicitly. Keep `connection.subject.claim` and `connection.subject.prefix` identical to the cluster mapping. Prefer `sub`, which remains stable across email changes. For `email`, require `email_verified: true` in the authenticator and match the exact case of the dopusk address. A changed email maps to a different username. Use `kubectl auth whoami` as a pilot user and compare `Username` with the prefix and claim value before issuing access. See the [Kubernetes authentication reference](https://kubernetes.io/docs/reference/access-authn-authz/authentication/#openid-connect-tokens).

The import wizard lists namespaces in scope and, when enabled, the cluster. It imports direct user memberships for linked people at observed levels allowed by the catalog item and creates dopusk-owned bindings. Verify the replacement bindings before removing the originals at their source.

A dopusk-owned binding at a retired level remains visible in the snapshot.
Grant changes and revocations attempt to remove these bindings. If the
admission policy denies deletion, dopusk reports `system_denied`. Have a cluster
administrator remove the retired binding, then retry the operation. When an
external direct binding still grants a current ladder role after a revoke,
dopusk reports `unmanaged_access`. Have a cluster administrator remove the
external binding at its source, then retry the revoke.

### Access via identity provider groups

You can keep RBAC under cluster administration by creating one IdP group per namespace and level and mapping an OIDC groups claim in the cluster. Create static RoleBindings with a `Group` subject matching the prefixed group name and the chosen ClusterRole. For example, bind `oidc:k8s-example-team-a-view` to `view` in `team-a`. Expose the corresponding IdP group as a regular dopusk catalog item through its existing connector. Reconciliation covers IdP group membership. Kubernetes can continue to accept older tokens carrying the group until those tokens expire.

## Connecting a VPN gateway

The worker connector and the standalone agent manage WireGuard and AmneziaWG
peers and OpenVPN client certificates, revocations, and connected sessions.
Configure the connector in application `config.yaml` on a deployment that
manages the file directly (for example, Docker Compose with
`deploy/compose/minimal/compose.vpn.yaml` and
`deploy/compose/minimal/config.vpn.example.yaml`).
The Helm chart rejects `type: vpn` in `systems`.

### Download and verify `dopusk-vpn-agent`

Choose the release matching the worker and the gateway architecture (`x64` or `arm64`). Releases provide Linux binaries for glibc. Run the following in an empty directory with Git, GitHub CLI and `sha256sum` installed; replace the example version and architecture. Authenticate GitHub CLI first with `gh auth login` or a `GH_TOKEN` provided securely. The annotated tag identifies the expected commit.

```sh
set -eu
version=YYYY.M.MICRO
arch=x64
tag="v${version}"
asset="dopusk-vpn-agent-${version}-linux-${arch}"
sha=$(git ls-remote https://github.com/nottoad/dopusk.git "refs/tags/${tag}^{}" | cut -f1)
test -n "$sha"
gh release download "$tag" -R nottoad/dopusk -p "$asset" -p SHA256SUMS
for file in "$asset" SHA256SUMS; do
  gh attestation verify "$file" -R nottoad/dopusk \
    --signer-workflow nottoad/dopusk/.github/workflows/image.yml --source-digest "$sha"
done
awk -v name="$asset" '$2 == name { print; n++ } END { if (n != 1) exit 1 }' SHA256SUMS > selected.sha256
sha256sum -c selected.sha256
install -m 0755 "$asset" /usr/local/bin/dopusk-vpn-agent
test "$(/usr/local/bin/dopusk-vpn-agent --version)" = "$version"
```

If both binaries were downloaded, `sha256sum -c SHA256SUMS` checks both. Verify each binary's provenance first. For older releases without assets, build from source as described below.

### Build `dopusk-vpn-agent` from a release checkout

Build the gateway binary from the same release tag as the `dopusk` worker image so the worker's version check passes without a `vpn_agent_version_mismatch` warning. Replace `<release tag>` below with that tag: `v` followed by the CalVer version (`YYYY.M.MICRO`) listed in GitHub Releases.

**Option A — build on the gateway (or on another host with the same OS and architecture):**

```sh
git clone --depth 1 --branch <release tag> https://github.com/nottoad/dopusk.git
cd dopusk
bun install --frozen-lockfile
bun run vpn-agent:build
./apps/vpn-agent/dist/dopusk-vpn-agent --version
```

The build compiles the release version (`YYYY.M.MICRO`, without the leading `v`) into `./apps/vpn-agent/dist/dopusk-vpn-agent` with `--no-compile-autoload-dotenv --no-compile-autoload-bunfig`. If you built on a separate host with the same OS and architecture, copy `./apps/vpn-agent/dist/dopusk-vpn-agent` to the gateway before installing it, for example:

```sh
scp -o User=root ./apps/vpn-agent/dist/dopusk-vpn-agent vpn-eu.example.com:/tmp/dopusk-vpn-agent
```

**Option B — cross-compile on another host for a Linux gateway:**

```sh
git clone --depth 1 --branch <release tag> https://github.com/nottoad/dopusk.git
cd dopusk
bun install --frozen-lockfile
bun run vpn-agent:build -- --version <release tag> --target bun-linux-x64 --outfile ./dist/dopusk-vpn-agent-linux-x64
```

Because `vpn-agent:build` runs inside `apps/vpn-agent`, `--outfile ./dist/...` writes `./apps/vpn-agent/dist/dopusk-vpn-agent-linux-x64`. Copy that binary to the gateway host before installing it, for example:

```sh
scp -o User=root ./apps/vpn-agent/dist/dopusk-vpn-agent-linux-x64 vpn-eu.example.com:/tmp/dopusk-vpn-agent
```

### Generate pinned mTLS certificates

Both sides pin self-signed ECDSA P-384 leaf certificates (`CA:FALSE`). Include a date in each certificate's `CN` so two certificates can coexist in a bundle during zero-downtime rotation, and set `subjectAltName` on the gateway certificate to the hostname or IP in `connection.agentUrl`:

```sh
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:secp384r1 -nodes -days 365 \
  -subj "/CN=vpn-eu-agent-2026-12" \
  -addext "basicConstraints=critical,CA:FALSE" \
  -addext "keyUsage=critical,digitalSignature" \
  -addext "extendedKeyUsage=serverAuth" \
  -addext "subjectAltName=DNS:vpn-eu.example.com" \
  -keyout agent.key -out agent.crt

openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:secp384r1 -nodes -days 365 \
  -subj "/CN=dopusk-worker-2026-12" \
  -addext "basicConstraints=critical,CA:FALSE" \
  -addext "keyUsage=critical,digitalSignature" \
  -addext "extendedKeyUsage=clientAuth" \
  -keyout worker-client.key -out worker-client.crt
```

Keep `agent.key` on the gateway host only (`0600`, owned by `root`) and keep `worker-client.key` in the `worker` secret store only (`secrets.agentClientKeyEnv`).

### Initialize the OpenVPN client CA

For an OpenVPN endpoint, either generate a dedicated client CA or adopt an existing one:

- **Dedicated client CA (recommended):** run `dopusk vpn-ca init` once on a secure host with the `dopusk` CLI:

  ```sh
  dopusk vpn-ca init --cn "dopusk-openvpn-ca" --key-out openvpn-ca.key > openvpn-ca.crt
  ```

  The command defaults to `--curve p384` and `--days 3650` (with `--curve p256` also supported), creates `openvpn-ca.key` with mode `0600` (`PKCS#8` PEM), writes only the CA certificate PEM to `stdout`, and deletes the key file if writing fails. Keep `openvpn-ca.key` in `worker`'s environment (`secrets.openvpnCaKeyEnv`) and never place it on the gateway host.
- **Adopted existing CA:** if you reuse an existing CA instead (for example an easy-rsa CA), supply its private key via `secrets.openvpnCaKeyEnv` and the optional passphrase via `secrets.openvpnCaKeyPassphraseEnv`. Signing requires an X.509 v3 CA certificate (`basicConstraints: CA:TRUE`) whose `keyUsage` extension includes `keyCertSign`, paired with a matching RSA, ECDSA P-256, or ECDSA P-384 private key (`PKCS#1`, `PKCS#8`, or `SEC1`). A CA created from OpenSSL `v3_ca` defaults without `keyUsage` is rejected and must be reissued (or replaced with a dedicated client CA).

See [Adopt Existing VPN Gateways](ADOPTION.md#4-adopt-existing-vpn-gateways) before choosing the CA for a gateway with issued profiles.

### Install the agent and systemd unit on the gateway

1. If building from source, install the binary on the gateway host from the path produced above, and verify its compiled version. A verified release binary is already installed by the preceding download procedure:

   ```sh
   # If built directly on the gateway from the repository checkout:
   install -m 0755 ./apps/vpn-agent/dist/dopusk-vpn-agent /usr/local/bin/dopusk-vpn-agent

   # Or if built on another host (Option A or Option B) and copied to /tmp/dopusk-vpn-agent:
   # install -m 0755 /tmp/dopusk-vpn-agent /usr/local/bin/dopusk-vpn-agent && rm -f /tmp/dopusk-vpn-agent

   /usr/local/bin/dopusk-vpn-agent --version
   ```

2. Create the configuration and state directories, the revocation directory of each OpenVPN endpoint, and install the certificates. For this installation, keep `agent.key` at mode `0600` and `/var/lib/dopusk-vpn-agent` at mode `0700`, both owned by `root` (at runtime the agent requires the TLS key and state files to be owned by the service user with no group or world permissions, and the state directory to be owned by the service user and not writable by group or others). For OpenVPN, create the revocation directory with mode `0755` so the OpenVPN daemon can search it and read the `0644` marker files after dropping privileges, and keep the path short enough that `<revocationDir>/<decimal-serial>` fits the 256-byte path buffer of OpenVPN 2.6:

   ```sh
   install -d -m 0755 /etc/dopusk-vpn-agent
   install -d -m 0700 /var/lib/dopusk-vpn-agent
   install -d -m 0755 /var/lib/openvpn/revoked
   install -m 0644 agent.crt /etc/dopusk-vpn-agent/agent.crt
   install -m 0600 agent.key /etc/dopusk-vpn-agent/agent.key
   install -m 0644 worker-client.crt /etc/dopusk-vpn-agent/worker-clients.pem
   ```

3. Write `/etc/dopusk-vpn-agent/config.json` (start with `mode: "readOnly"` when adopting an existing gateway, then switch to `"enforce"` after import and zero-drift verification; use a distinct `revocationDir` and `management` socket per OpenVPN instance and keep endpoint IDs stable):

   ```json
   {
     "listen": "198.51.100.10:7443",
     "tls": {
       "certFile": "/etc/dopusk-vpn-agent/agent.crt",
       "keyFile": "/etc/dopusk-vpn-agent/agent.key"
     },
     "trustedClientsFile": "/etc/dopusk-vpn-agent/worker-clients.pem",
     "stateFile": "/var/lib/dopusk-vpn-agent/state.json",
     "endpoints": [
       { "id": "wg", "protocol": "wireguard", "interface": "wg0", "mode": "readOnly" },
       { "id": "awg", "protocol": "amneziawg", "interface": "awg0", "mode": "readOnly" },
       {
         "id": "ovpn",
         "protocol": "openvpn",
         "mode": "readOnly",
         "revocationDir": "/var/lib/openvpn/revoked",
         "management": "/run/openvpn/management.sock",
         "serverCaFile": "/etc/openvpn/server-ca.pem"
       }
     ]
   }
   ```

   `serverCaFile` holds the public CA bundle that OpenVPN clients use to verify the OpenVPN server certificate.

4. Install `/etc/systemd/system/dopusk-vpn-agent.service` (include every OpenVPN endpoint's `revocationDir` in `ReadWritePaths` so the agent can create and repair revocation markers):

   ```ini
   [Unit]
   Description=dopusk VPN gateway agent
   After=network-online.target
   Wants=network-online.target

   [Service]
   Type=simple
   WorkingDirectory=/var/lib/dopusk-vpn-agent
   ExecStart=/usr/local/bin/dopusk-vpn-agent serve --config /etc/dopusk-vpn-agent/config.json
   Restart=on-failure
   RestartSec=5s
   CapabilityBoundingSet=CAP_NET_ADMIN
   AmbientCapabilities=CAP_NET_ADMIN
   NoNewPrivileges=yes
   ProtectSystem=strict
   ReadWritePaths=/var/lib/dopusk-vpn-agent /var/lib/openvpn/revoked
   ProtectHome=yes
   PrivateTmp=yes
   RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK

   [Install]
   WantedBy=multi-user.target
   ```

5. For WireGuard and AmneziaWG interfaces, add peer restoration to each managed `[Interface]` section (`wg-quick` / `awg-quick`) so the gateway restores peers from `state.json` on reboot without reaching `dopusk`:

   ```ini
   PostUp = /usr/local/bin/dopusk-vpn-agent restore %i
   ```

6. For OpenVPN endpoints, update `server.conf` once and perform one planned restart:
   - In dedicated-CA mode, set `ca` to a PEM bundle containing both the legacy CA and the new `dopusk` client CA (otherwise keep the single adopted CA):
     `ca /etc/openvpn/ca-bundle.pem`
   - Point CRL verification at the revocation directory instead of a single `crl.pem`:
     `crl-verify /var/lib/openvpn/revoked dir`
   - Enable the passwordless management Unix socket restricted to `root` (matching the uid of `dopusk-vpn-agent`):
     ```text
     management /run/openvpn/management.sock unix
     management-client-user root
     ```
   - Ensure `tls-crypt` (or `tls-auth` with direction `0` on the server / `1` on the client) matches the endpoint's `controlChannel` and `secrets.openvpnTlsCryptKeyEnv`.
   - Restart OpenVPN **once**. Active clients reconnect with unchanged profiles, and subsequent dopusk revocations take effect via `revocationDir` markers and `kill` over the management socket without restarting OpenVPN again.
   - If adopting an existing OpenVPN PKI, keep the endpoint in `readOnly` and `dopusk` in `observe`: `dopusk-vpn-agent import` works before the `management` socket is enabled, while **Refresh snapshot** and `dopusk-vpn-agent status` require it, so catalog member import and zero-drift verification run after this `server.conf` switch and before moving to `enforce` (see [Adopt Existing VPN Gateways](ADOPTION.md#4-adopt-existing-vpn-gateways)).

7. Allow TCP port `7443` in the host firewall only from the `dopusk` worker subnet, then start and inspect the service:

   ```sh
   systemctl daemon-reload
   systemctl enable --now dopusk-vpn-agent
   systemctl status dopusk-vpn-agent
   /usr/local/bin/dopusk-vpn-agent status --json
   ```

### Configure the worker connector

Configure one `systems[]` entry with `type: vpn` per gateway. Set
`connection.agentUrl` to the agent's HTTPS origin and
`connection.agentServerCertificates` to its PEM certificate or rotation bundle.
Set `connection.agentClientCertificate` to the worker's public mTLS certificate
and `secrets.agentClientKeyEnv` to the environment variable holding its private
key. See the [VPN gateway agent ADR](adr/0011-vpn-agent-on-gateway.md).

List the managed endpoint IDs under `connection.endpoints`. Each endpoint
specifies `protocol: wireguard`, `protocol: amneziawg`, or `protocol: openvpn`.
The catalog entry uses the endpoint ID as `externalRef.object`.

For WireGuard or AmneziaWG profile delivery, set `addressPool` (an IPv4 CIDR
reserved for client devices), `publicAddress` (the client-reachable host and
port), and `routes` (the CIDRs to route through the tunnel) on the endpoint.
The worker skips addresses assigned to unrevoked devices, including imports. Keep gateway
and other reserved addresses outside the pool. Optionally set `dns` to a list
of resolver IPs and `keepalive` to an interval in seconds.

For OpenVPN profile delivery, set on the endpoint:

- `caCertificate`: one PEM block of the signing client CA (the output of `dopusk vpn-ca init`, or an adopted CA whose certificate has `keyUsage: keyCertSign`).
- `publicAddress`: the client-reachable `host:port`.
- `proto`: transport protocol (`udp` by default; also `udp4`, `udp6`, `tcp`, `tcp4`, `tcp6`, `tcp-client`, `tcp4-client`, `tcp6-client`).
- `controlChannel`: `tls-crypt` (default) or `tls-auth` (renders `<tls-auth>` with `key-direction 1`).
- `certLifetimeDays`: client certificate lifetime in days (`1`–`3650`, default `365`), capped at the CA's own expiry; the grant still ends by revocation.
- `maxDevicesPerPerson`: active devices per person on the endpoint (default `3`; the same option exists for WireGuard and AmneziaWG endpoints).
- Optional `serverName` (renders `verify-x509-name <serverName> name`) and `clientOptions` (allowlisted client directives such as `persist-key`, `persist-tun`).
- Under `secrets`: `openvpnCaKeyEnv` (for example `DOPUSK_VPN_OPENVPN_CA_KEY`) and `openvpnTlsCryptKeyEnv` (for example `DOPUSK_VPN_OPENVPN_TLS_CRYPT_KEY`), plus `openvpnCaKeyPassphraseEnv` (for example `DOPUSK_VPN_OPENVPN_CA_PASSPHRASE`) only for an encrypted adopted CA key.

Profile delivery by email requires `notify.email`; in production the relay must use TLS or STARTTLS. Route `vpn.profile_failed` to the administrators' channel in `notify.routes` to receive alerts after a terminal issuance failure.

### Configure Compose and run the first sync

For Docker Compose installations, run all Compose steps from `deploy/compose/minimal/` so `config.yaml`, `.env`, `compose.yaml` and `compose.vpn.yaml` stay in the same directory:

1. Change into `deploy/compose/minimal` and create `config.yaml` from the VPN example:

   ```sh
   cd deploy/compose/minimal
   install -m 644 config.vpn.example.yaml config.yaml
   ```

   Paste `agent.crt` into `agentServerCertificates` and `worker-client.crt` into `agentClientCertificate`, and set the endpoints, CIDRs and SMTP relay in `config.yaml` (for OpenVPN, uncomment the `ovpn` endpoint and `openvpnCaKeyEnv` / `openvpnTlsCryptKeyEnv`).
2. In the same `deploy/compose/minimal` directory, copy `.env.example` to `.env` (`chmod 600 .env`) if you have not already done so, and add `DOPUSK_VPN_CLIENT_KEY` (the PEM from `worker-client.key` formatted as one double-quoted line with `\n` escapes), `DOPUSK_SMTP_USER` and `DOPUSK_SMTP_PASSWORD` to `.env`; for OpenVPN also add `DOPUSK_VPN_OPENVPN_CA_KEY` and `DOPUSK_VPN_OPENVPN_TLS_CRYPT_KEY` (formatted the same way), plus `DOPUSK_VPN_OPENVPN_CA_PASSPHRASE` only when `openvpnCaKeyPassphraseEnv` is configured. The overlay `compose.vpn.yaml` passes these variables to `worker` alone; `api` and `migrate` receive no connector or SMTP secrets.
3. Still in `deploy/compose/minimal`, validate and apply the stack:

   ```sh
   docker compose -f compose.yaml -f compose.vpn.yaml config -q
   docker compose -f compose.yaml -f compose.vpn.yaml up -d
   ```

4. Verify the first sync and, for OpenVPN, the full lifecycle:
   - Confirm the installed binary version on the gateway matches the `worker` release using `/usr/local/bin/dopusk-vpn-agent --version`.
   - Open **Systems** in the panel and run **Test connection** on the VPN system. Confirm status **Connected** and check the warnings list: no `vpn_agent_version_mismatch`, `vpn_endpoint_missing`, `vpn_revocation_dir_missing` or `vpn_management_unavailable` warning should appear (a `vpn_endpoint_read_only` warning is expected while an endpoint is in `readOnly`).
   - Run **Refresh snapshot** and wait for the snapshot timestamp to update; this loads each tunnel endpoint's server public key, listen port and AmneziaWG parameters, and each OpenVPN endpoint's `serverCa` bundle.
   - Import the endpoints into the catalog, switch each managed endpoint in `/etc/dopusk-vpn-agent/config.json` from `readOnly` to `enforce`, and restart the agent with `systemctl restart dopusk-vpn-agent`.
   - Run **Test connection** again and wait for the result: confirm status **Connected** with no warnings (including no `vpn_endpoint_read_only`, `vpn_endpoint_missing`, `vpn_agent_version_mismatch` or `no_response`), then verify a pilot grant delivers a working profile and removes the peer or certificate on revoke.
   - For OpenVPN, check the whole path on the pilot grant:
     - **Email issuance:** activating the grant (or requesting email delivery) sends a `.conf` file with a QR code for WireGuard and AmneziaWG, or an `.ovpn` attachment without a QR code for OpenVPN.
     - **Browser pickup:** the signed-in holder uses **My access → VPN profile** to download a `.conf` file with its SVG QR code (WireGuard and AmneziaWG) or an `.ovpn` file without QR code (OpenVPN), and connects to the gateway.
     - **Revocation:** revoking the device or grant creates `<revocationDir>/<decimal-serial>` (`0644`) and disconnects the active session with `kill` on the management Unix socket without restarting OpenVPN; a reconnect attempt with the revoked `.ovpn` fails, and the OpenVPN log shows `VERIFY CRL: ... is revoked`.
     - **Reconciliation:** after the sync, **Refresh snapshot** and **Reconciliation** show zero drift. An unmapped certificate left on the gateway appears as `extra` drift in **Reconciliation**; reconciliation does not revoke it automatically (`unmanaged_access`), so revoke it on the gateway with `dopusk-vpn-agent revoke`. A removed revocation marker in `revocationDir` is not reported by reconciliation: on an endpoint in `enforce`, the agent's own 60-second loop recreates the marker.

### Deliver VPN profiles

The worker configures WireGuard and AmneziaWG peers, issues OpenVPN client
certificates, and can send the profile to the holder's email address (`.conf`
and QR code for WireGuard and AmneziaWG; `.ovpn` attachment without QR code for
OpenVPN). The VPN devices API lists and revokes devices and accepts orders for
another profile by email. In **My access**, a signed-in holder can use **VPN
profile** to download a `.conf` file and show its SVG QR code (WireGuard and
AmneziaWG) or download an `.ovpn` file without QR code (OpenVPN). The panel
generates keys in the tab (X25519 for WireGuard and AmneziaWG; ECDSA P-384 for
OpenVPN), claims the sealed remainder once with `Cache-Control: no-store`, and
assembles the profile in the tab. Email delivery is available in every browser,
including one that cannot open a sealed pickup. The worker queues a notice to
the holder when it creates the device, deletes expired pickups, and revokes
stale unclaimed devices. The agent requires `preservePublicKeys` in tunnel
updates to retain any already installed peers for in-progress reservations.

To revoke a single legacy certificate that `dopusk` does not manage, use `dopusk-vpn-agent revoke --endpoint <id> --serial <hex>` on the gateway; it is refused while the endpoint is in `readOnly` (see [Adopt Existing VPN Gateways](ADOPTION.md#4-adopt-existing-vpn-gateways)).
[VPN devices API](API.md#vpn-devices) ·
[OpenVPN CA adoption](adr/0009-vpn-module.md#7-openvpn-pki-revocation-and-one-restart-migration)
· [Profile delivery](adr/0009-vpn-module.md#5-profile-delivery-by-email-and-browser-download)

## Connecting a system from the panel

**Systems** lists every target system with its source: **Configuration** for a system of the installation configuration and **Panel** for a system an administrator connected here. GitLab, GitHub App, Google Workspace, Tailscale and Headscale can be connected from the panel. The other types stay in the configuration and keep their guide link on the screen. The operator switches the path on and mounts the credential directory first ([INSTALL.md](INSTALL.md#connecting-systems-from-the-panel)).

**Connect a system** opens five steps:

1. **Type.** Pick the system type.
2. **Connection.** Choose a `code` (lowercase letters, digits, `-` or `_`) and a name. A code that another system uses is refused. Enter the address and the settings of the system and, for the credential, the **name of its file** in the credential directory of the worker. The credential value has no field in the panel and never reaches the database.
3. **Scope.** Limit the system to groups, projects or teams, one per line; an empty field takes the whole system. Choose the mode ceiling, `Observe` or `Off`. Automatic enforcement stays in the configuration.
4. **Connection check.** **Check connection** saves the system as a draft and runs the check in the worker. The screen shows each credential file as **Found** or **Missing** and the result of the check; a file you renamed reads **Not checked yet** until a check has looked at the new name. For a missing file, create it in the directory on the worker host and check again.
5. **Enable.** **Enable system** turns the draft on once its check passed. A failed check keeps the system a draft.

- A panel system is a **Draft**, **Enabled** or **Disabled**. Changing the connection, the scope or a credential file name returns it to a draft and discards the check result: check again before enabling.
- **Edit** returns to step 2 with the stored values. To roll back a change, enter the previous values again.
- To disconnect a system, open it and choose **Disable**. The system keeps its row and its history and can be enabled again later; systems are never deleted from the panel.
- A check that started before the system changed is discarded: run it again.
- While `panelSystems.enabled` is `false` in the configuration, the panel refuses to connect, change or enable a system; reading and disabling stay available.
- Connecting, changing, enabling and disabling write `panel_system.created`, `panel_system.changed`, `panel_system.enabled` and `panel_system.disabled` to the audit log with the values before and after, without credentials.

A panel system that later appears in `systems[]` of the configuration under the same code becomes a configuration system at the next `dopusk migrate`. In this release a panel system is connected, checked, enabled and disabled from the panel; its snapshot, catalog and grants are not wired yet.

## Rotating connector secrets

Connector secrets live in the installation's secret store and are injected **only** into `worker` (`api` and PostgreSQL never hold connector secrets). Configure `systems[].secretExpiresAt` (`YYYY-MM-DD`) so dopusk emits warnings 30 and 7 days before expiry.

### GitLab admin token

GitLab prevents removing or changing the sole owner of a top-level group, including an expiry-only change. dopusk checks its latest snapshot before level changes, revocations and extensions and returns `last_group_owner` when it identifies that case. Add another human owner in GitLab and refresh the snapshot before retrying. The snapshot can be stale; operations outside these request paths remain subject to GitLab's own enforcement.

Follow the dedicated administrator account and scope policy in [ADR-0003](adr/0003-gitlab-admin-token.md):

1. Sign in to GitLab as the dedicated service administrator account (never a personal human account) and create a new personal access token with scope `api` (plus `admin_mode` if Admin Mode is enabled) and expiry at most **1 year**.
2. Store the new token in your secret store under the key mapped to `GITLAB_ADMIN_TOKEN` (or `systems[].secrets.tokenEnv`).
3. Restart `worker` so pods pick up the updated Secret (running pods keep their startup environment).
4. Update `systems[].secretExpiresAt` in your installation values and apply.
5. In dopusk **Systems** (`/admin/systems`), click **Test connection** on GitLab and confirm it reports **Connected**.
6. Revoke the previous token in GitLab.

### Keycloak service client secret

Follow the service client setup in [ADR-0002](adr/0002-keycloak-service-client.md):

1. In the target Keycloak realm, open the confidential service client (for example `dopusk-service`) -> **Credentials** and regenerate (or add a new) client secret.
2. Store the new secret in your secret store under the key mapped to `DOPUSK_KEYCLOAK_CLIENT_SECRET` (or `systems[].secrets.clientSecretEnv`).
3. Restart `worker` so pods pick up the updated Secret.
4. Update `systems[].secretExpiresAt` in your installation values and apply.
5. In dopusk **Systems** (`/admin/systems`), click **Test connection** on Keycloak and confirm it reports **Connected**.

> [!NOTE]
> Rotating the OIDC sign-in client secret (`DOPUSK_OIDC_CLIENT_SECRET`) or session secret (`DOPUSK_AUTH_SECRET`) affects `api`, not `worker`: update the Secret and restart `api`.

### Setup credentials of `keycloak-setup`

`dopusk keycloak-setup` signs in to the `master` realm as an administrator (`DOPUSK_KC_SETUP_ADMIN_USER`, `DOPUSK_KC_SETUP_ADMIN_PASSWORD`) or as a client created for it (`DOPUSK_KC_SETUP_CLIENT_ID`, `DOPUSK_KC_SETUP_CLIENT_SECRET`), never both; the client and its rights are described in [Installing dopusk, step 2](INSTALL.md#2-keycloak-realm). These credentials go to the Secret of the Job alone, never to the Secrets of `api`, `worker` or `migrate`. To rotate the secret of the setup client:

1. In the `master` realm of Keycloak, open the setup client -> **Credentials** and regenerate (or add a new) client secret. The client keeps the `admin` role on its service account and the `kc-admin-api` client scope; a new client needs both.
2. Store the new secret under the key mapped to `DOPUSK_KC_SETUP_CLIENT_SECRET` and update the Secret of the Job.
3. Delete the Job and apply it again with `--dry-run`: the plan prints only when the sign-in succeeded, and nothing is written.

### SSH CA key rotation

1. Generate a fresh Ed25519 CA key pair for the zone. Store the private key in the installation's secret store.
2. Add the new public key to `additionalTrustedKeys` and deploy both public keys to the zone's `TrustedUserCAKeys` file. Validate and reload each host's `sshd` before switching the signer.
3. Promote the new key to `caPublicKey` and move the old one into `additionalTrustedKeys`. Supply the new private key to the worker through `caPrivateKeyEnv` and redeploy dopusk. Run **Test connection** for the SSH system and confirm a newly issued certificate shows the new CA fingerprint with `ssh-keygen -L`.
4. After the last certificate signed by the old key expires, remove the old public key from both host trust and `additionalTrustedKeys`. If you cannot determine the last expiry, wait 24 hours after the last signature under the old key, the maximum certificate lifetime.

For suspected compromise, remove trust immediately using the [credential compromise runbook](runbooks/credential-compromise.md#compromised-ssh-certificate-authority).

### Sentry internal integration token

Internal integration tokens do not expire by themselves. Rotate the token on the schedule recorded in `systems[].secretExpiresAt`.

1. In Sentry, open the organization's **Settings → Developer Settings → Custom Integrations** and create a new **Custom Internal Integration** with the permissions listed in [Installing dopusk, Connecting Sentry](INSTALL.md#connecting-sentry).
2. Store the new token in your secret store under the key mapped to `DOPUSK_SENTRY_TOKEN` (or `systems[].secrets.tokenEnv`).
3. Restart `worker` so pods pick up the updated Secret.
4. Update `systems[].secretExpiresAt` in your installation values and apply.
5. In dopusk **Systems** (`/admin/systems`), click **Test connection** on Sentry and confirm it reports **Connected**.
6. Revoke the previous token in Sentry.

## Metrics report and editing people

### Metrics report

Open **Metrics** (`/admin/metrics`, administrators only) to compare the [lifecycle metrics](API.md#audit-and-metrics) of a period with your own baseline. Choose the period: the last 7, 30 or 90 days, or custom dates (the default is the last 30 days). The table is grouped by area (request to grant, approval to grant, active access, approver coverage, revocation, drift by week, catalog, import, manual steps). **After** holds the metric of the selected period; type your baseline numbers under **Before**. The baseline is kept in the page address, so the comparison can be shared as a link, and **Download CSV** saves the report as a file.

The same report is available over HTTP for scripts, with an authenticated administrator session cookie (`-b cookies.txt` from signing in via the panel). `GET /api/metrics/report` returns aggregated lifecycle metrics for a period (`from` and `to` as `YYYY-MM-DD` or ISO 8601 datetimes; defaults to the last 30 days). Pass `format=csv` for a `metric,before,after` CSV download and optional `baseline.<metric>=<number>` query parameters to populate the `before` column:

```sh
curl -fsS -b cookies.txt \
  "https://dopusk.example.com/api/metrics/report?from=2026-11-01&to=2026-11-30&format=csv&baseline.manualStepsPerRequest=3" \
  -o metrics-report.csv
```

Omit `format=csv` (or set `format=json`) for the JSON payload. The full list of `<metric>` names is documented in [API.md](API.md#audit-and-metrics).

### Editing a person

On a person's page (`/people/:id`), administrators click **Edit** to open the **Edit person** dialog with **Full name** (required), **Title**, and **Department**. **Save** sends only the changed fields; an emptied **Title** or **Department** clears the value, and each change records a `person.updated` audit event. The dialog is available on every card except a record merged into another person, including the administrator's own card, a disabled person, and a person being offboarded. An edited full name is overwritten again by the next [profile sync](#profile-sync-from-the-identity-account) when it differs.

The same update is available over HTTP as `PATCH /api/admin/people/:id`, which accepts `fullName`, `title`, or `team` (`title` and `team` accept `null` to clear the field):

```sh
curl -fsS -X PATCH -b cookies.txt \
  -H "Content-Type: application/json" \
  -d '{"fullName":"Elena Sokolova","title":"Lead Engineer","team":"Platform"}' \
  "https://dopusk.example.com/api/admin/people/42"
```

### Profile sync from the identity account

After every snapshot of the sign-in system (`auth.identitySystem`) and on every OIDC sign-in through a provider bound to `auth.identitySystem`, dopusk brings the profile of each person linked to an account there in line with that account:

- **Email.** A confirmed address (respecting `provider.emailTrust` on sign-in) replaces the stored one and keeps `auth_user.email` / `/api/me` aligned on sign-in. An unverified or empty address is ignored: the person keeps the current address, `email_verified` is never raised from it, and nobody is matched by it. If another employee or guest already holds the address, it is skipped and the snapshot or sign-in still completes; fix the duplicate, for example by [merging the two people](#merging-two-people). Confirm the address in the identity provider if it never arrives.
- **Full name.** The name is composed from the account's first and last name (`given_name` and `family_name` on sign-in, falling back to normalized `name` when both are absent) by the connection's `nameFormat` (`lastFirst` by default, so "Ivanova Anna"; `firstLast` gives "Anna Ivanova"). An account without a name leaves the stored name alone. A name edited by hand through `PATCH /api/admin/people/:id` is overwritten by the next snapshot or sign-in when it differs.
- **Position and team.** Only an empty value is filled (from snapshots).
- A disabled or merged person is not changed. A person without an account in the sign-in system keeps the profile set at creation; sign-in through a secondary OIDC provider does not change the person's profile.

Each change is one `person.updated` audit event from the `system` actor with `source: identity_account` (from a snapshot) or `source: oidc_sign_in` (from OIDC sign-in) and `before`/`after` of the changed fields. A snapshot or sign-in that changes nothing writes no event.

> [!WARNING]
> The first snapshot after the upgrade renames every linked, enabled person whose stored name differs from the name composed by `nameFormat`, for example people created by an import that wrote "Anna Ivanova" while the connection uses the default `lastFirst`. Set `nameFormat` of the sign-in system to the order your names use before the upgrade, and check the `person.updated` events after the first snapshot. Disabled people keep their name.

## Database backups and restore

An installation **must** run automated **daily PostgreSQL backups** and complete **at least one verified restore test** before production or pilot rollout.

When restoring from a backup, follow the safe restore procedure in [INSTALL.md](INSTALL.md#operations): set `DOPUSK_RECONCILE_CEILING=observe` and `worker.replicas: 0`, inspect queued `outbox_task` jobs and expired grants while only `api` is running, then start `worker`, review drift, and remove the override only after drift is resolved.

## Verifying the audit log

Run the check with the same configuration and schema-owner database credentials as `dopusk migrate`. Migration `007_audit_hash_chain` must already be applied.

```sh
dopusk audit verify
```

Verification reads a consistent snapshot of the audit log and its saved chain head. It exits with code 0 when the chain is intact. On a break it prints an `audit_event` ID to stderr and exits with code 1. For a single missing event, it reports the missing ID. Compare the reported ID against structured audit logs and backups. Someone who can rewrite both the journal and its saved head can replace the chain, so retain the external logs and backups.
