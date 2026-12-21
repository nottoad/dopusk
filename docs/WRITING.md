---
title: "Copy and terminology guide"
sidebarTitle: "Copy and terminology"
description: "Rules, templates and the reason catalog for system-generated copy, the RU to EN term table, and the link and frontmatter rules for these docs."
---

Rules, templates, system reason catalog, and RU → EN term table for all system-generated copy: cancellation/rejection/revocation/failure reasons, notifications, emails, toasts, banners, status lines, audit entries, confirmation dialogs, field hints, and validation errors. User-authored text (justifications, comments, entitlement names and descriptions) is displayed verbatim and never translated.

Related docs: [UI.md](./UI.md) (tokens, layout, screen behaviour), [API.md](./API.md) (routes and error envelopes), [ARCHITECTURE.md](./ARCHITECTURE.md) (notification recipients and visibility rules). Live catalogs live in `packages/i18n/src/index.ts`; any new system string or reason code must update this file and `packages/i18n` in the same PR.

For documentation and landing-page translations (Russian under `docs/ru/` and `/ru/`, Simplified Chinese under `README.zh.md`, `docs/zh/`, and `/zh/`), see the **Translations** section in `CONTRIBUTING.md` and the canonical Simplified Chinese glossary in [docs/zh/GLOSSARY.md](./zh/GLOSSARY.md).

The landing page of a directory under `docs/` is a regular `index.md` and nothing else: no `README.md` and no symlinks, because Mintlify ignores both. Link to `index.md` directly; opening a `docs/` subdirectory on GitHub shows the file list, not a rendered page.

---

## 1. Principles

1. **Fact first, action second.** Sentence one states what happened; sentence two states what the reader can do next (omit sentence two if there is no action).
2. **Neutral facts without blame or apology.** Never use `"sorry"`, `"please"`, `"oops"`, `"successfully"`, or exclamation marks. State constraints without blaming the user (`"Expiry must be no later than 25 February"`, not `"You entered an invalid date"`).
3. **Who and when from data.** Substitute `{person}`, `{date}`, `{count}` slots instead of vague words (`"recently"`, `"several"`). Actions without a human actor are labeled `"automatically"`.
4. **One thesis per line.** Join parts with `" · "`. Single-line copy has no trailing period. Keep regular lines `<= 80` chars and dialog titles / toasts `<= 60` chars.
5. **Use only glossary terms.** One concept uses one word everywhere (§5). Name the object (`{resource}`) rather than `"this access"`.
6. **Verb for actions, status for outcomes.** Buttons and confirmation titles use `Verb + object` (`"Revoke access"`). Keep button labels complete on a single line without ellipsis (§3.9). Outcomes use past/participle status words (`"Revoked"`, `"Granted"`); named actors use active voice (`"Elena Sokolova revoked access"`).
7. **No legalese or filler.** Avoid stop-words (§2).
8. **Format numbers, dates, and plurals with `Intl`.** Never hardcode plural concatenation or date strings; use `packages/i18n` `Intl` helpers and ICU-style slots.
9. **Consistent tone.** EN uses lowercase `"you"` (omit pronouns where natural, e.g. `"For: me"`); RU uses formal capitalized second-person pronoun. See §5 for full tone rules.
10. **Separate codes from copy.** Backend and API transmit reason codes (§4); `packages/i18n` and notification templates resolve user-facing text. HTTP status codes, IDs, table names, stack traces, and secrets never appear in UI copy.

One event uses the same wording across toasts, notifications, request timelines, and audit entries by reading from the same catalog key.

---

## 2. Verification and Stop-Words

- Run `bun run i18n:check` (`packages/i18n/scripts/check.ts`): verifies no untranslated literals in UI/notify code, RU/EN key parity, placeholder parity, all §4 reason codes present in both catalogs, no stop-words, and RU typography rules.
- **EN stop-words:** `"please"`, `"sorry"`, `"oops"`, `"successfully"`, `"invalid"`, `"an error occurred"`, `"has been"`, `"in order to"`, `"kindly"`.
- **RU stop-words and RU typography checks:** enforced in `packages/i18n/scripts/check.ts` (officialese phrases, non-breaking spaces after 1–2 letter prepositions/particles, between numbers and words, after the number sign, and before em-dashes).
- **Review checklist:** copy follows §3 templates, words match §5, and every error states an action or makes clear none exists.

---

## 3. Templates

Slots: `{resource}` (entitlement name as configured), `{system}` (system name), `{person}` (display name), `{date}` / `{datetime}` (`Intl`), `{count}` / `{days}` (`Intl`), `{reason}` (text from §4 by code), `{comment}` (user-entered text verbatim), `{request}` (request number), `{link}` (panel URL).

### 3.1. Thesis Line

Used in activity feeds, timelines, and status lines:

```text
{Event} · {object} · {actor}, {when}
```

Omit empty parts. `{actor}` is `{person}` or `"automatically"`.

- `Access revoked · Grafana Editor · Elena Sokolova, 27 Nov, 12:40`
- `Item cancelled · Grafana Editor · automatically, 27 Nov`

Two-part status line (`{Status} · {detail}`): `Granting · GitLab`.

### 3.2. Reason

Every system reason (§4) has a short form and, where needed, a full form:

- **Short:** 2–5 lowercase words, no period, placed after status (`{Status}: {reason}`):
  - `Cancelled: no decision in 14 days`
  - `Not granted: group not found in the system`
- **Full:** fact sentence + optional action sentence:
  - `Item cancelled: no decision on the request in 14 days. Send the request again.`
  - `Access not granted: group not found in GitLab. Fix the resource in the catalog, then retry.`

User comments (on rejection, revocation, or cancellation) follow in quotes verbatim: `Rejected · Elena Sokolova: “{comment}”`.

In table status cells, show the short reason on a separate line below the label.

### 3.3. Channel Notification and Email

```text
{Event}: {object}
{Fact: who, when, reason}. {Action if any.}
{Link label}: {link}
```

Titles are a single line without a trailing period, always `{Event}: {object}` (e.g. `Access granted: {resource}`, `Item rejected: {resource}`, `Request awaits approval: Grafana Editor`). Keep body to 1–2 lines and include one action-labeled link. Channel messages use the installation `defaultLanguage`; emails use the recipient's `auth_user.locale` (or `defaultLanguage` before first sign-in) and share the same `notify.*` keys plus `notify.email.footer`:

```text
--
Sent automatically: you take part in a request or hold access in dopusk. No reply is needed.
```

`request.submitted` is email-only (sent to the requester, never to channels). See [ARCHITECTURE.md](./ARCHITECTURE.md) §4 for recipient rules per event.

The access-granted email for GitHub includes a reminder for the holder to accept any pending invitation in GitHub. The active grant in **My access** includes the same instruction.

`vpn.device_created` is email-only. The email names the new device and links the grant holder to My access to review or revoke it.

A VPN profile email uses the recipient's language. Its title is `VPN profile: {protocol}`.
The body says `Import the attached profile into {protocol} and use it on one device.`
The final line says `Keep the profile private.` The profile is a `.conf` attachment for
WireGuard and AmneziaWG or an `.ovpn` attachment for OpenVPN. The recipient can import it before
signing in to dopusk.

### 3.4. Toast

Outcome of a completed action only; never use toasts for errors (except queue conflict `"Already decided by {person}"`, which stays open until dismissed):

```text
{Outcome} · {object or count} [· {action link}]
```

- `Request #214 sent · Open`
- `Retired · items cancelled: 2`

### 3.5. Banner

Persistent page-level condition (`warn` or `err`), max two sentences and one action:

```text
{Condition}. {Impact for reader}. [{Action}]
```

- `Reconciliation is limited: all systems are in observe mode. Drift is recorded, nothing is enforced automatically.`
- `There is only one admin. Add a second one so that someone can approve your requests. · Users`

### 3.6. Field Hint and Error

- **Hint:** one line below the field label explaining what to enter and any limit, without repeating the label (`Why this access is needed. Approvers will see it`).
- **Error:** below the field, naming the field the same way as the label (`Enter a justification`, `Expiry must be no later than 25 February 2027`). Match the exact text in the top error summary.

### 3.7. Confirmation Dialog

```text
Title:   {Verb} {object}?
Body:    {Consequence in one line with counts from data}
Buttons: [{Verb} {object}]  [Keep | Back]
```

The primary button repeats the title verb and names the object. Reversible actions need no dialog. Second button rules (never use `"Cancel"` as the second button or add objects like `"Keep request"`):

- **`Keep`** — when the dialog revokes, removes, cancels, deletes, blocks, offboards, or retires (`Revoke 3 access items` / `Keep`, `Retire “Grafana Editor”?` / `Keep`).
- **`Back`** — all other dialogs (`Approve`, `Reject`, `Extend`, `Accept`, `Grant again`, `Make admin`, `Unblock`, `Enforce`, `Save settings`, leave unsaved page).

### 3.8. Audit Log Entry

Audit events store structured `action`, actor, timestamp, and `details` (`reason` code from §4, `comment`, `before`/`after`). The panel formats rows as:

```text
{Event} · {object} · {actor}, {datetime} [· reason: {reason}] [· was: {before} → now: {after}]
```

Always show full date and time with seconds (e.g. `Item cancelled · Grafana Editor, request #214 · automatically, 27/11/2026, 12:40:05 · reason: access retired`).

### 3.9. Buttons, Menu Items, and Tabs

- **No ellipsis on resting labels.** Never add `…` to buttons, menus, tabs, or pills even when they open a dialog (`Extend`, `Reject`, `Remove role`). The only button ellipsis is an in-flight busy label (`Sending…`, `Sending 1 of 3…`).
- **Complete, single-line labels.** Never abbreviate or truncate UI labels (`Extend both access items`, `End all 3 sessions`, `Max: 180 days`). Omit the object only when the row or dialog title already names it (`Extend` in a grant row, `Remove` in an owner row). Keep buttons `<= 4` words (`<= 28` chars in RU); if a label does not fit, adapt layout ([UI.md](./UI.md) §3).
- **Sentence case.** Capitalize only the first word and proper nouns / GitLab role names (`Request access`, `Audit log`, `My access`).
- **Data truncation only.** Only data values (resource names, person names, logins, paths) may truncate with `…` via `.cut` and a full `title`.

### 3.10. Typesetting

- **Non-breaking space (`U+00A0`):** place in source strings (`\u00a0` in TS/JSON, `&nbsp;` in HTML) in RU after 1–2 letter prepositions/conjunctions/particles, between numbers and units/words, after the number sign, in spelled-out dates, between initials and surname, and before em-dashes and `" · "` separators.
- **Dashes and minus:** em-dash `"—"` with spaces (`U+00A0` before it); en-dash `"–"` with no spaces for ranges (`2–3 days`, `1–12 of 87`); minus `"−"` (`U+2212`). Never substitute a hyphen for a dash.
- **Quotes:** EN uses `“double”` and `‘single’`; RU uses chevron quotes with inner low/high quotes. Never use straight quotes in copy.
- **RU specifics:** always use `yo` (`U+0451`) in Russian strings. Use single ellipsis character `"…"` (`U+2026`), never three dots.

---

## 4. System Reason Catalog

Codes are closed enumerations stored by the backend and mapped to `reason.<group>.<code>` keys in `packages/i18n` (`packages/i18n/src/reasons.ts`). Adding a code requires updating this section and the `en`, `ru`, `zh` and `ja` catalogs in the same PR. For the Russian catalog, see `packages/i18n/src/catalog/ru/reason.ts`.

Approval reasons (`reason.approval.<code>`): `no_other_owner` — no other resource owner can decide; the request is escalated to admins. `owner_request_auto_approved` — approved automatically: owner request (`request_item.decided` audit `details.reason` when `settings.approvals.autoApproveOwnerRequests` approves step 1).

### 4.1. Request Item Cancellation

Source: `request_item.cancel_reason` (exposed on `GET /api/requests/:id` `timeline` `cancelled` step and audit `details.reason`). Status: `Cancelled`.

| Code | EN text | Action (EN) | Where shown |
|---|---|---|---|
| `author_cancelled` | cancelled by requester | — | Request progress, person activity, audit, recipient/approver notification |
| `retired` | access retired | — | Request progress, cart, audit, requester notification (§4.2) |
| `auto_cancel_timeout` | no decision in {days} | Send the request again | Request progress, audit, requester notification |
| `offboarding` | person offboarded | — | Request progress, audit |
| `term_passed` | requested expiry date has passed | Send a request with a new expiry date | Request progress, approver reply, audit |
| `already_granted` | access already granted | — | Request progress, cart, approver reply, audit |
| `grant_revoked` | access already revoked | Request access again | Request progress (grant revoked before sync or extension), audit, requester notification (extension) |
| `bundle_closed` | access package request closed | — | Request progress (the other items of an access package request after one is rejected or its access retired), audit |

### 4.2. Access Retirement

Fixed reason `retired` with no admin comment:

| Form | EN text |
|---|---|
| Short reason | `access retired` |
| Full reason (timeline) | `Item cancelled: “{resource}” was retired on {date}. It can no longer be requested.` |
| Requester notification (grant item) | `Item cancelled: {resource}` / `Access retired on {date}, it can no longer be requested. Request #{request}: other items continue as usual.` |
| Requester notification (extension) | `Extension cancelled: {resource}` / `Access retired on {date}. The current access stays until {expires} and cannot be extended.` |
| Resource status | `Retired · {date}` |
| Cart row | `access retired · Remove` |

### 4.3. Access Revocation

Source: `access_grant.revoke_reason` (API `revokeReason`). Status: `Revoked`.

| Code | EN text | Where shown |
|---|---|---|
| `expired` | expired | My access history, person card, audit, holder notification |
| `manual` | revoked manually | Same + actor (admin or owner) and comment |
| `given_up` | given up by holder | My access history, person card, audit (+ optional comment). Shown to the holder in second person: `You gave it up` |
| `offboarding` | person offboarded | Person card, audit |

### 4.4. External System Operation Failure

Source: connector error code (`permanent` or retries exhausted) in `drift_event.last_error` (`lastError`, `lastApplyError`, failed timeline step, task `error`) and in the failed connection check of a system (`lastCheck.error.code`). Technical error text stays in `outbox_task.last_error` and logs.

Prefixed by operation outcome: `Not granted`, `Not revoked`, `Not applied`, `Account not created`, `Account not disabled`. Non-admins see only the outcome and short reason (no admin action).

| Code | EN text | Action (EN) |
|---|---|---|
| `grant_not_active` | the access is no longer active | — |
| `account_missing` | no account in the system | Create an account or link an existing one, then retry |
| `group_missing` | group not found in the system | Fix the resource in the catalog, then retry |
| `role_missing` | role or client not found in the system | Fix the resource roles in the catalog, then retry |
| `level_not_allowed` | level outside the allowed range | Review the catalog item's level range, then retry |
| `system_denied` | the system denied the operation | Check the service account permissions, then retry |
| `last_group_owner` | the account is the only owner of the top-level group | Add another owner in GitLab and refresh the snapshot, then retry |
| `protected_account` | account is protected | — |
| `unmanaged_access` | access is also granted outside dopusk | Remove the access in the system, then retry |
| `email_missing` | person has no email | Add the person's email, then retry |
| `email_mismatch` | account with this login has a different email | Check the login and the email |
| `mail_not_configured` | email is not set up in the sign-in system | Set up email delivery, then retry |
| `account_ldap_blocked` | the account is blocked by LDAP | Unblock it in the directory, then retry |
| `account_banned` | the account is banned in the system | Lift the ban in the system, then retry |
| `smtp_insecure` | VPN profile delivery requires secure SMTP | Configure SMTP with TLS or STARTTLS, then retry |
| `smtp_unavailable` | the SMTP relay is unavailable | — |
| `smtp_rejected` | the SMTP relay rejected the email | — |
| `smtp_auth_failed` | the SMTP relay rejected the credentials | — |
| `smtp_not_configured` | SMTP delivery is disabled or misconfigured | — |
| `recipient_unavailable` | the recipient has no valid email address | — |
| `vpn_endpoint_unknown` | the VPN endpoint is missing or incomplete | — |
| `vpn_address_pool_exhausted` | the VPN address pool has no free addresses | — |
| `vpn_device_limit` | too many VPN devices | Remove a VPN device before sending a new profile |
| `vpn_key_in_use` | the VPN public key is already in use | — |
| `vpn_account_unsupported` | the VPN account cannot be used for OpenVPN | Use 1–44 Latin letters, digits, dots, hyphens, or underscores, starting with a letter or digit, then retry |
| `yandex_mdb_connection_budget_exceeded` | connection limit exhausted | Check the sum of user connection limits against max_connections, free reserved connections or lower connLimit, then retry |
| `yandex_mdb_iam_subject_missing` | no IAM subject ID | Set the person's IAM subject ID or, with a federation, enable their account in the sign-in system, refresh its snapshot, then retry |
| `yandex_mdb_iam_subject_conflict` | IAM subject ID conflict | Check the owner of the IAM subject ID and the cluster user of that name, move the old account, then retry |
| `yandex_mdb_user_conflict` | cluster user ownership cannot be confirmed | Ask a cluster administrator to inspect the user before retrying |
| `yandex_mdb_auth_method_mismatch` | cluster user has a different sign-in method | Move the person to a system with the matching sign-in method |
| `yandex_mdb_user_name_invalid` | the login cannot name a cluster user | Use up to 56 Latin letters, digits, dots, hyphens, underscores, or @ in the login, then retry |
| `system_unavailable` | the system is unavailable | Retry later |
| `ssh_grant_inactive` | the selected SSH access is no longer active | Select active SSH access and try again |
| `ssh_key_unsupported` | this SSH public key cannot be used | Choose a supported SSH public key and try again |
| `ssh_ca_algorithm_unavailable` | the SSH CA signing algorithm is unavailable | Check the SSH CA configuration |
| `credential_inactive` | the access token is no longer active in the system | — |
| `service_credential_exists` | this service identity already has an active access token in the system | — |
| `owner_changed` | the owner of the service identity changed before token rotation | — |
| `unknown` | cause not identified | See the audit log for details |

A connection check (`GET /api/admin/systems`, `lastCheck`) reports a failed check with the same failure codes in `error.code` and adds two closed lists that the panel shows by code: the permissions the service account lacks (`missingPermissions[]`, keys `reason.checkPermission.<code>`) and the notices of the check (`warnings[]`, keys `reason.checkWarning.<code>`), also present on a passed check. The check carries no free text. A warning code outside the list below is dropped when a stored check is read.

When polling a connection check, the systems list, system detail and setup show the localized outcome as soon as the task returns it. The success notice and setup snapshot refresh require `result.ok: true`.

| Permission | EN text |
|---|---|
| `authentication` | valid credentials for the service account |
| `api` | API scope of the token |
| `admin_mode` | Admin Mode scope of the token |
| `admin` | administrator privileges of the token account |
| `realm_view` | view realm settings |
| `groups_view` | view groups |
| `groups_view_members` | view group members |
| `groups_manage_memberships` | manage group members |
| `roles_view` | view roles |
| `roles_bind` | bind roles |
| `clients_view` | view clients |
| `users_view` | view users |
| `delegated_admin` | use a dedicated admin account with a custom role |
| `postgres_create_role` | dedicated PostgreSQL role with CREATEROLE and no SUPERUSER |
| `postgres_signal_backend` | inherited membership in pg_signal_backend |
| `postgres_sql_role_management` | SQL role management in PostgreSQL |
| `postgres_group_role` | existing unprivileged NOLOGIN roles for all configured groups |
| `postgres_role_admin_option` | ADMIN OPTION on all configured PostgreSQL group roles |
| `postgres_role_isolation` | INHERIT FALSE and SET FALSE on all configured PostgreSQL group roles |
| `policy_view` | view the network policy |
| `policy_manage` | edit the network policy |
| `users_manage` | manage users |
| `users_map_roles` | manage user role mappings |

| Warning | EN text |
|---|---|
| `server_error` | the system did not process the request |
| `response_forbidden` | the system refused a service account request |
| `unexpected_response` | the system returned an unexpected response |
| `credentials_rejected` | the system did not accept the service account credentials |
| `no_response` | the system did not respond |
| `realm_not_found` | the realm was not found in the sign-in system |
| `version_unsupported` | the system version is below the minimum supported one |
| `fine_grained_permissions_disabled` | fine-grained admin permissions are disabled in the sign-in system |
| `admin_permissions_disabled` | admin permissions are not enabled on the realm |
| `token_details_unavailable` | the system does not expose token details |
| `delegated_admin_unsafe` | use a delegated account without Super Admin privileges |
| `nested_groups` | some groups have indirect members |
| `permissions_excessive` | the service account has more permissions than needed |
| `level_roles_missing` | some level roles are missing in the system |
| `postgres_provider_connector_required` | Yandex Managed PostgreSQL requires its provider connector |
| `postgres_role_writable` | some configured PostgreSQL roles have write privileges in this database |
| `policy_read_only` | the network policy is read-only |
| `policy_externally_managed` | the network policy is managed externally |
| `policy_group_missing` | some configured groups are missing from the network policy |
| `vpn_endpoint_missing` | a configured VPN endpoint is missing or uses a different protocol |
| `vpn_endpoint_read_only` | a VPN endpoint is in read-only mode |
| `vpn_revocation_dir_missing` | the OpenVPN revocation directory is missing |
| `vpn_management_unavailable` | the OpenVPN management socket is unavailable |
| `vpn_agent_version_mismatch` | the VPN gateway agent version differs from the supported releases |

### 4.5. Reconciliation

Source: `drift_event.kind`, `details`, `resolution`.

| Code | Source | EN text | Where shown |
|---|---|---|---|
| `extra` | `kind = extra` | extra access | Reconciliation, summary, run notification |
| `missing` | `kind = missing` | missing access | Same |
| `object` | `kind = object` | group settings | Reconciliation, resource card |
| `account` | `kind = account` | account state | Reconciliation, summary, run notification |
| `level_differs` | `details.level` | level {actual}, expected {expected} | Drift row, `"Grant again"` dialog |
| `account_missing`, `group_missing` | `details` | Same as §4.4 | Drift row |
| `roles_differ` | `details.roles` | Roles differ from the catalog. Missing: {missing}. Extra: {extra}. | Drift row, resource card |
| `will_remove` | `extra`, `enforce` mode | will be removed on the next run | Drift row |
| `will_grant` | `missing`, `enforce` mode | will be granted on the next run | Drift row |
| `will_restore` | `object`, `enforce` mode | will be restored on the next run | Drift row |
| `reconcile_enforced` | `resolution = enforced`, `extra` | removed by reconciliation | Closed tab, audit, notification |
| `reconcile_regranted` | `resolution = enforced`, `missing` | granted again | Closed tab, audit |
| `settings_restored` | `resolution = enforced`, `object` | group restored to the catalog settings | Closed tab |
| `level_restored` | `resolution = enforced`, `details.level` | level restored to {expected} | Closed tab, audit |
| `accepted` | `resolution = accepted`, `extra` | accepted: imported access record created | Closed tab, audit, notification |
| `level_accepted` | `resolution = accepted`, `missing` | accepted: access level set to {level} | Closed tab, audit |
| `disappeared` | `resolution = disappeared` | resolved on its own | Closed tab |

Mode status lines: `Observe: drift is recorded, actions are manual`; `Enforce: extra access is removed, missing access is granted again`; `Reconciliation is off`.

### 4.6. Sign-in Denial and Action Rejection

Source: `details.reason` on `forbidden`, `conflict`, and `unauthenticated` responses, or `details.issues[].message` for coded `validation` issues ([API.md](./API.md)). `message` is for logs/developers only and never shown in the UI. Conflict items that the caller is not allowed to inspect are masked behind `request_unavailable` (and non-admin requests for others under `participants` visibility return `403 request_for_others_closed` before checking items; [ARCHITECTURE.md](./ARCHITECTURE.md) §1).

| Code | EN text | Where shown |
|---|---|---|
| `person_disabled` | Account is disabled. Contact an admin. | Sign-in denial page, audit (offboarding plan cancelled) |
| `sign_in_blocked` | Sign-in is blocked. Contact an admin. | Same |
| `registration_closed` | Sign-in is open only to registered employees. Contact an admin. | Same |
| `domain_not_allowed` | Email is not from an allowed domain or is not verified. | Sign-in denial page when the registration domain check fails or the verified ID token lacks the configured hosted domain (`hd`) |
| `account_not_linked` | Your sign-in account is not linked to your profile. Contact an admin. | Same |
| `membership_required` | Your sign-in account does not have the required membership. Contact an admin. | Sign-in denial page when the verified ID token lacks a value required by `auth.providers[].require` |
| `login_link_invalid` | This sign-in link expired or was already used. Issue a new link from the server CLI. | One-time admin sign-in confirmation on `/login` |
| `rate_limited` | Too many attempts. Wait a minute and try again. | One-time admin sign-in confirmation on `/login` |
| `own_request` | You cannot approve or reject your own request: another approver decides | Approval queue, request progress, offboarding approval |
| `own_role` | You cannot change your own role | Users and roles |
| `last_admin` | There is only one admin: add a second one | Users and roles, person card, governance settings |
| `last_group_owner` | This is the only owner of the top-level group: add another owner in GitLab first | Level change, revocation, extension |
| `yandex_mdb_iam_subject_missing` | The holder has no usable IAM subject ID: set it in the sign-in system, refresh its snapshot, then retry | Extension |
| `yandex_mdb_iam_subject_conflict` | The holder's IAM subject ID differs from the linked cluster account, or the same ID is set on another account in the sign-in system snapshot: check the owner of the IAM subject ID and the cluster user of that name, move the old account, then retry | Extension |
| `own_account` | Your own account: another admin decides | Reconciliation, governance approvals |
| `author_only` | Only the requester can cancel | Request progress |
| `already_decided` | Already decided by {person}; governance: This governance request has already been decided. | Approval queue; governance decision |
| `stale_revision` | Another admin changed this record. Reload and repeat the edit; governance: The request is stale. Cancel it and submit a new request. | Catalog, settings, governance decision |
| `visibility` | No access: hidden by the visibility setting | No-access page |
| `account_missing` | Same as §4.4 | Person card — resend password-setup email; database password order |
| `admin_required` | Available to admins only | No-access page, action toast |
| `owner_required` | Available to the resource owner only | Same |
| `owner_or_admin_required` | Available to resource owners and admins only | Same |
| `session_required` | Available only in a person's session | Same |
| `current_session` | Use sign out to end the current session | My sessions |
| `sign_in_method_in_use` | This sign-in method is already in use | My sessions (connect a method), person card, Users and roles |
| `last_sign_in_method` | Keep at least one sign-in method | My sessions (unlink a method), person card, Users and roles |
| `panel_systems_disabled` | Panel systems are disabled in the installation configuration | Systems (connect a system from the panel) |
| `panel_system_unchecked` | Run the connection check before enabling | Systems (enable a panel system) |
| `system_code_taken` | This system code is already taken | Systems (connect a system from the panel) |
| `recertification_disabled` | Recertification is turned off in the settings | Recertification (create a campaign) |
| `recertification_own_access` | Your own access: another owner decides | Recertification (review task) |
| `recertification_campaign_not_open` | The campaign is already closed | Recertification (review task, cancel a campaign) |
| `recertification_peer_approval_required` | A co-owner's access is revoked through a request to another owner or an admin | Recertification (review task) |
| `agents_disabled` | Agent access is turned off in the settings | Issuing an agent credential (the profile screen follows) |
| `scope_beyond_role` | A scope goes beyond your role | Issuing an agent credential (the profile screen follows) |
| `service_identities_disabled` | Service identities are turned off in the settings | Creating a service identity |
| `service_identity_has_sign_in` | This service identity has a sign-in account and cannot take an owner | Assigning an owner to a service identity |
| `owner_not_eligible` | Owner must be an active employee or guest | Creating a service identity or assigning its owner |
| `service_account_missing` | The service identity has no linked account in this system | Submitting an access request for a service identity |
| `service_identity` | A service identity cannot sign in to the panel | Sign-in denial page (OIDC or GitHub sign-in to an owned service identity) |
| `session_user_changed` | Another user signed in. Reload the page. | Sidebar language switcher (the save is dropped silently) |
| `previous_step_approver` | You already decided an earlier step: another approver decides | Approval queue, request progress |
| `not_eligible` | Other approvers decide this item | Same |
| `level_change_pending` | An access level change is already pending | My access (change level or extend) |
| `level_unchanged` | Choose a different access level | My access (change level) |
| `holder_only` | Only the holder can extend access | My access (extend) |
| `vpn_download_holder_only` | Only the VPN grant holder can download a profile | My access (VPN profile) |
| `revoke_not_allowed` | Only the holder, an owner or an admin can revoke this access | Revoke dialog |
| `give_up_only` | You can revoke your own access only with “Give up access” | Same |
| `request_for_others_off` | Requests for someone else are turned off in settings | Request step 3 |
| `request_for_others_closed` | While requests are visible only to participants, you can request access only for yourself | Request step 3; cart hint |
| `task_requester_only` | Only an admin or the person who started the action can see its status | Task polling |
| `item_not_pending` | The item no longer awaits a decision | Approval queue (toast) |
| `no_pending_step` | The approval step for this item is already closed | Same |
| `snapshot_missing` | The system has no snapshot yet: refresh it, then retry | Catalog import |
| `external_object_taken` | Another access item already uses this object | Resource edit, object field |
| `external_object_locked` | The object cannot be changed once access is granted | Same |
| `nested_groups` | This group has indirect members. Choose Observe. | Catalog edit |
| `group_membership_unverified` | Refresh the snapshot to verify group membership before enabling Enforce. | Catalog edit |
| `managed_by_leads` | Leads manage this access. Choose Observe or Off. | Catalog edit |
| `leads_management_disabled` | Allow leads to manage access in Settings first. | Catalog create and edit |
| `leads_management_in_use` | Switch the remaining catalog items ({count}) to dopusk before turning this off. | Settings save |
| `invalid_catalog_tag` | Use 1–32 characters per tag. Start with a letter or digit and use only letters, digits, hyphens, and underscores. | Catalog tag field (`validation` issue) |
| `too_many_catalog_tags` | Use up to 10 tags. | Catalog tag field (`validation` issue) |
| `invalid_link` | Enter an HTTP or HTTPS link without credentials, up to 2048 characters. | Resource link field (`validation` issue) |
| `link_required` | Enter a link. | Resource link field (`validation` issue) |
| `invalid_application_slug` | Use 1–64 lowercase letters, digits, and hyphens. Start and end with a letter or digit. | Application form, slug field (`validation` issue) |
| `invalid_application_name` | Enter a name of 1–120 characters on one line. | Application form, name field (`validation` issue) |
| `invalid_application_mark` | Use 1–32 lowercase letters, digits, and hyphens. | Application form, mark field (`validation` issue) |
| `invalid_application_description` | Use up to 1000 characters without control characters. | Application form, description field (`validation` issue) |
| `application_update_empty` | Change at least one field. | Application form (`validation` issue) |
| `entitlements_required` | Select at least one access item. | Assign application (`validation` issue) |
| `application_slug_taken` | This slug is already taken. | Application form, slug field (`validation` issue) |
| `invalid_application_id` | Choose an application from the list. | Catalog application filter, assign application (`validation` issue) |
| `confirmation_required` | Confirm removing the group roles: the access has holders | Resource edit (opens confirmation dialog) |
| `already_retired` | The access is already retired | Catalog management |
| `not_retired` | The access is not retired | Same |
| `governance_separate_change` | Submit the reconciliation change for approval first, then save other changes. | Reconciliation mode and ceiling edits |
| `governance_pending` | Cannot delete while a governance request is pending. Resolve it first. | Delete access dialog |
| `has_history` | Cannot delete: the access has grants, requests or drift. Retire it instead. | Delete access dialog |
| `apply_running` | Cannot delete: changes to the access are still being applied. Retry later. | Same |
| `already_resolved` | The drift item is already closed | Reconciliation |
| `object_not_acceptable` | Restore group settings or edit them in the catalog. | Reconciliation |
| `account_not_acceptable` | Account state drift cannot be accepted. | Reconciliation |
| `direct_role_not_acceptable` | Direct role drift cannot be accepted. | Reconciliation |
| `account_action_not_supported` | The system does not support this account action. | Reconciliation |
| `apply_not_supported` | The system does not support applying catalog settings. | Reconciliation |
| `missing_not_acceptable` | Only extra access or a level difference can be accepted | Same |
| `level_not_allowed` | This access level is outside the allowed range. | Request, reconciliation |
| `level_changed` | The access level changed after this item was detected. Reload the list. | Reconciliation (accept) |
| `open_grant_exists` | The person already has this access | Request step 3, reconciliation, retry |
| `archive_not_allowed` | Only the requester, recipient or an administrator can archive | Request detail |
| `not_archivable` | This request cannot be archived | Request detail |
| `protected_account` | A protected account cannot be changed | Reconciliation |
| `no_external_account` | The drift item has no account in the system | Same |
| `grant_not_active` | The access is no longer active | Reconciliation, revoke dialog, extension approval, database password order |
| `password_reissue_off` | A password has already been delivered during this access period | Database password order |
| `password_order_pending` | A password order is already in progress | Database password order |
| `mail_not_configured` | Email delivery is not configured | Database password order |
| `email_missing` | Your account has no usable email address | Database password order |
| `yandex_mdb_user_conflict` | The database account cannot be confirmed | Database password order |
| `yandex_mdb_auth_method_mismatch` | The database uses a different sign-in method | Database password order |
| `password_first` | First password in this access period | Database password audit |
| `password_reissue` | Replacement password | Database password audit |
| `vpn_endpoint_unknown` | Profile delivery is unavailable for this VPN endpoint | My access, person card |
| `vpn_device_limit` | Remove a VPN device before sending a new profile | Same |
| `account_linked` | The account is already linked to a person | Reconciliation |
| `account_not_disabled` | The account is not disabled | Reconciliation |
| `account_login_ambiguous` | More than one account has this login in the system | Manual account links |
| `account_link_not_manual` | This person has no manual link to the account | Manual account links |
| `identity_system_manual_link` | Manual account linking is unavailable for the sign-in system | Manual account links |
| `email_mismatch` | The account email does not match the person's email | Same |
| `person_has_account` | The person already has an account in this system | Same |
| `extension_pending` | An extension is already pending | My access (extend) |
| `bundle_managed` | Managed by an access package: change the package instead | My access (extend, change level, give up), Revoke dialog, Reconciliation (accept level) |
| `bundle_component_busy` | Another change of this access is in progress. Retry later. | Approval queue (access package) |
| `bundle_already_granted` | The person already has this access package | Approval queue (access package) |
| `bundle_grant_not_active` | The access package is no longer active | My access (give up a package), Revoke dialog (package) |
| `bundle_has_history` | Cannot delete: the access package has requests or grants. Retire it instead. | Access packages admin (delete) |
| `bundle_level_conflict` | The level is below the level of a parent group in the same package. | Access packages admin (item level) |
| `bundle_not_requestable` | This access package cannot be requested | Request step 3 (access package) |
| `bundle_request_item` | An access package request is cancelled as a whole | Request progress (cancel item) |
| `entitlement_in_bundle` | Cannot delete: the access is part of an access package. Remove it from the package first. | Catalog admin (delete) |
| `not_retryable` | Only access that failed to be granted or revoked can be retried | Request progress (retry) |
| `not_failed` | Only access that failed to be granted can be closed | Request progress (close item) |
| `not_offboarded` | The person is not offboarded | Person card (retry offboarding) |
| `offboarding_already_open` | An offboarding of this person already waits for approval or its date | Offboard dialog |
| `offboarding_not_open` | No offboarding of this person waits for approval or its date | Person card (offboarding banner) |
| `offboarding_not_pending` | The offboarding is already approved | Person card (offboarding banner) |
| `offboarding_not_scheduled` | The offboarding is not approved yet | Person card (offboarding banner) |
| `admin_target` | An admin is offboarded only in the panel | MCP `execute_offboarding` |
| `service_identity_target` | A service identity is retired, not offboarded | MCP `execute_offboarding` |
| `idempotency_conflict` | This repeat key was already used with other values: use a new key | MCP `execute_offboarding` |
| `account_exists` | The person already has an account | Onboarding (retry account creation) |
| `no_approved_item` | No item is approved yet | Same |
| `account_not_failed` | Account creation can be retried only after it fails | Same |
| `already_requested` | This access is already requested for the recipient; governance: A governance request is already pending for this change. | Request step 3; governance submission |
| `not_requestable` | This access can no longer be requested. Remove it from the request. | Onboarding (access list), Request step 3 |
| `nothing_to_cancel` | Nothing to cancel: the items no longer await a decision | Request progress (toast) |
| `login_taken` | The login is already taken | Onboarding form field |
| `email_taken` | The email is already taken | Same |
| `enqueue_failed` | Could not queue the action. Retry later. | Action toast |
| `request_unavailable` | The request cannot be sent for this person | Request step 3 |
| `level_below_inherited` | The level is below the one inherited from a parent group. | Request step 3, grant level change |
| `cover_self` | An access item cannot include itself. | Coverage editor |
| `cover_other_system` | Choose an access item from the same system. | Coverage editor |
| `cover_has_levels` | Access items with levels cannot be linked manually. | Coverage editor |
| `cover_reverse_link` | The selected access item already includes this one. | Coverage editor |
| `cross_origin_request` | The request did not come from the panel. Open the panel at its address and retry. | Action toast, no-access page |
| `merge_blocked` | The two people cannot be merged. Fix the listed reasons and retry. | Person merge (confirm) |
| `merge_same_system_account` | Both people have an account in the same system | Person merge (preview, confirm) |
| `merge_open_grant_conflict` | Both people have the same access | Same |
| `merge_open_bundle_conflict` | Both people have the same access package | Same |
| `merge_source_has_sign_in` | The person being merged has a sign-in. Keep that person instead | Same |
| `merge_in_progress` | Access changes of the person being merged are still running. Retry later. | Same |
| `merge_open_request` | The person being merged has an open request | Same |
| `merge_open_offboarding` | One of the two people has an offboarding that waits for approval or its date | Same |
| `merge_same_item_decision` | Both people decided the same request item | Same |
| `merge_derived_account_grant` | The person being merged has access named after the person rather than an account | Same |
| `merge_derived_account_row` | The person being merged has an account in a system named after the person | Same |
| `merge_owner_request_conflict` | The person being merged owns a resource requested by the kept person | Same |
| `merge_identity_link_untrusted` | The merge would trust an unverified sign-in account link | Same |
| `merge_person_disabled` | One of the two people is disabled | Same |
| `merge_service_identity` | A service identity with an owner cannot be merged | Same |
| `person_merged` | The person is merged into another person and cannot be restored | Person card (reactivate), audit (offboarding plan cancelled) |

Approver rejections carry user comments verbatim rather than system reason codes (§3.2).

### 4.7. Import

Sources are `skipReason`, `suggestionReason`, and `warnings` on `GET /api/admin/catalog/import/preview` and `orphans[].reason` on member import.

| Code | EN text | Where shown |
|---|---|---|
| `forbidden_role` | Not imported: the group has a forbidden role. Remove the role in the system or add the group to the exclusion list. | Import · Groups step |
| `owner_only` | Owner level is chosen manually | Import · Groups step |
| `nested_groups` | Indirect members · Observe only | Import · Group warning |
| `external_members` | External members · Review in Reconciliation | Import · Group warning |
| `external_member` | External member | Import · Unlinked account reason |
| `unlinked_account` | No linked person | Import · Unlinked Kubernetes account |
| `level_not_allowed` | Access level not allowed | Import · Unlinked account reason |
| `possible_duplicate` | Possible duplicate | Import · Unlinked account reason |

---

### 4.8. Name-based hierarchy

The hierarchy preview and field validation use `reason.hierarchy.<code>`. Validation issues use the code as their `message`. The form identifies the field from the issue path.

| Code | EN |
|---|---|
| `no_match` | No naming pattern matched |
| `unknown_role` | The role is missing from the dictionary |
| `has_levels` | The system supplies access levels for this item |
| `no_naming` | Name matching is unavailable |
| `app_and_role_required` | Use the application and role parts once each |
| `part_repeated` | Use each part at most once |
| `unknown_part` | Use only the supported parts |
| `parts_need_separator` | Add a separator between the parts |
| `empty_segment` | Add text or a part between slashes |
| `invalid_literal` | Remove control characters from the pattern |
| `too_short` | Use at least three characters |
| `too_long` | Use up to 64 characters |
| `too_few` | Add the required values |
| `too_many` | Remove some values |
| `duplicate` | This value is already listed |
| `invalid_word` | Use 1–32 letters or digits |
| `unknown_system` | The system is missing from the configuration |

## 5. RU → EN Term Table and Tone

Canonical equivalents for UI, notifications, and docs. Only UI copy is translated; catalog resource names and descriptions are shown verbatim. Internal code/API names (`entitlement`, `beneficiary`, `provisioned`) stay unchanged and are noted below where they differ from UI terms.

### Request and Approval

| RU | EN | Where | Notes |
|---|---|---|---|
| заявка | request | API, Request form, Requests | Kinds: access request, onboarding request, offboarding request |
| позиция (заявки) | item | API `request-items`, Requests | Full: request item; never `"position"` |
| получатель | recipient | Catalog, Requests | Code/API: `beneficiary` |
| автор (заявки) | requester | Requests | Code: `author`; `"Requested by"` on cards |
| «Для кого» | Request for | Catalog cart | Options: `"For me"` / `"For someone else"` |
| корзина | cart | Catalog | Row actions `"Add"` and `"In request"`. Selection bar action `"Continue to request"`. |
| черновик | draft | Catalog | `"Draft is saved in this browser"` |
| обоснование | justification | API, Request form, Settings | Field label: `"Justification"`; hint: `"Why is this access needed?"` |
| согласование | approval | Approvals | Nav section: `"Approvals"` |
| согласование изменений | governance approval | Settings, audit | A second administrator approves a reconciliation change or member import. |
| согласующий | approver | Approvals, Request form | Column: `"Approver"` |
| согласовать / отклонить | Approve / Reject | Approvals, API `decision` | Statuses: `approved` / `rejected` |
| ход заявки | request progress | Request detail | API: `timeline` |
| «Что сейчас» | Now | Request detail, Offboarding | First section on object pages; never `"Current status"` |
| «Нужно Ваше решение» | Needs your decision | Request detail, Approvals | Tag in `"Now"`; row status: `"Awaits your decision"` |
| журнал (на странице объекта) | Activity | Object pages | Single-object history; `"Log"` is reserved for audit log |
| отменить (заявку, позицию) | Cancel request / Cancel item | Request detail | Requester action before decision (`POST /api/request-items/:id/cancel`); dialog second button: `"Keep"` |
| «Закрыть позицию» | Close item | Request detail | Admin action after grant failure (`POST /api/grants/:id/close`), distinct from `"Cancel item"` |
| «Повторить выдачу» / «Повторить сейчас» | Retry / Retry now | Request detail, Drift | Admin retry after failure; counter: `"attempt 2 of 5"` |
| «Подать такую же» | Request again | Request detail | Re-fills cart; variant: `"Request again for someone else"` |
| «Напомнить» | Send reminder | Request detail | Requester action to re-notify approvers |
| отклонение | rejection | Approvals | Approver decision (`"reason for rejection"`); `"give up"` is holder revocation |
| класс согласования | approval class | Catalog admin, Settings | Values: `standard`, `privileged` |

### Access and Duration

| RU | EN | Where | Notes |
|---|---|---|---|
| доступ (в каталоге) | access | Catalog, Resource card | Code/API: `entitlement`; plural is uncountable `"access"` or `"3 access items"` |
| ресурс | resource | Catalog admin, Resource card | Same entity in catalog administration context |
| каталог | catalog | Catalog, Catalog management | Page title of the `"Management"` tab: `"Catalog management"` |
| грант | grant | Docs, API | Technical/API term; shown to users as `"access"` |
| «Мои доступы» / «Заявки» | My access / Requests | Shell, Routes | |
| «Главная» | Home | Shell, Routes | Resource launcher |
| ссылка | link | Catalog admin, Resource card, Home | Sources are a manual address or the system snapshot. Keycloak can identify the home, root, or redirect address. |
| держатель | holder | Resource card | `"Holders"` tab/panel |
| уже есть через ‹A› | Already granted via ‹A› | Catalog, Request | API: `covered` |
| входит в / включает | Included in / Includes | Resource card | Catalog links |
| связь | link | Resource card | Sources: GitLab inheritance, naming pattern, or admin |
| владелец (ресурса, системы) | owner | Catalog admin, Settings | `"Resource owner"`, `"System owner"`, `"inherited from system"` |
| выдать / выдача | grant / granting | API, UI | `provisioned` item status is shown as `"Granted"` |
| отозвать / отзыв | Revoke / revocation | My access, Cards | In-progress status: `"Revoking"` |
| «Отказаться» (от доступа) | Give up access | My access | Holder self-revocation; never `"Refuse"` or `"Decline"` |
| продлить / продление | Extend / extension | My access | Status: `"Extension pending"` |
| срок | duration; expiry | Request form, My access, Settings | Input label: `"Duration"`; end date: `"Expires"`; API: `term` |
| бессрочно | No expiry | Request form, My access | API: `perpetual` |
| «До даты» | Until date | Request form, My access | Native date field; hint: `"No later than …"` |

### People and Accounts

| RU | EN | Where | Notes |
|---|---|---|---|
| сотрудник | employee; person | People | Nav section: `"People"`. Labels/columns/actions use `"person"` (`"Offboard person"`); `"employee"` contrasts with `"guest"` |
| «Мой профиль» | My profile | Account menu | Opens your person card |
| внешний участник (гость) | guest | Onboarding | |
| учётная запись, учётка | account | Onboarding, Drift | Always `"account"` in EN |
| учётка без человека | Unlinked account | Drift, Import | External account without a linked person |
| не привязан | Not linked | Users and roles | User without a linked person record |
| ждёт учётку | Awaiting account | Onboarding, People | Status before account creation; step label: `"After the account"` |
| не создана (учётная запись) | Not created | Onboarding | Full text: `"Account not created"` |
| участники (группы) | members | Import | Button: `"Import members"` |
| возможный дубль | possible duplicate | Import | Member held back because another person has the login |
| подразделение | department | People | Column and filter |
| привязать к сотруднику | Link to person | Drift | |
| онбординг | onboarding | Onboarding | Button: `"Onboard"` |
| оффбординг | offboarding | Offboarding | Button: `"Offboard person"`; field: `"reason"` |
| ждёт согласования | Awaiting approval | Person card (offboarding banner) | Offboarding that a second admin must approve; actions `"Approve"`, `"Reject"` |
| назначено | Scheduled | Person card (offboarding banner), audit | Offboarding with a date that has not come; actions `"Reschedule"`, `"Cancel offboarding"`; never `"Planned"` |
| приостановлено | On hold | Person card (offboarding banner), audit | Scheduled offboarding that failed its last check; the banner names the cause; never `"Blocked"`, which belongs to sign-in |
| администратор | admin | Users and roles | `"Make admin"`, `"Remove role"` |
| заблокировать вход | Block sign-in | Users and roles, API `ban` | Reverse: `"Unblock sign-in"`; status: `"Blocked"` |
| сессия | session | Users and roles | `"End sessions"` |
| вход | sign-in | Login, Settings | `"Sign in with SSO"`; never `"login"` as a verb/noun for auth |
| объединяемый сотрудник | person being merged | Person merge | The person that disappears into the kept one; audit action: `"Person merged"` |
| оставляемый сотрудник | kept person | Person merge | The person that remains; it receives the accounts, access, and history |

### Reconciliation

| RU | EN | Where | Notes |
|---|---|---|---|
| сверка | reconciliation | Drift, API `reconcile` | Nav item: `"Reconciliation"`; tabs: `"Drift"`, `"Closed"`, `"Runs"` |
| расхождение | drift | Drift | Single row: `"drift item"`, plural: `"drift"` / `"drift items"`; column: `"Detected"` |
| лишнее право | extra access | Drift | API: `extra` |
| отсутствующее право | missing access | Drift | API: `missing`; `"different level"` |
| настройки группы | group settings | Drift, resource card | API `object` |
| наблюдение | observe mode | Drift, Catalog admin | `observe`: `"Observe: drift is recorded"` |
| приведение | enforce mode | Drift, Catalog admin | `enforce`; button: `"Enforce"` |
| ведёт dopusk | dopusk manages | Drift, Catalog admin | `managedBy: dopusk` |
| ведут руководители | Leads manage | Drift, Catalog admin | `managedBy: leads` |
| потолок режима | mode ceiling | Drift, Settings | `"System ceiling: observe"` |
| «Принять» (лишнее право) | Accept | Drift | `"Access stays. An imported access record is created"` |
| «Выдать снова» | Grant again | Drift | After failure: `"Retry"`; outcome: `"granted again"` |
| снять право | Remove access | Drift | Removes external membership (`"removed"`); `"revoke"` is for dopusk grants |
| «Снять все доступы (N)» | Remove all access (N) | Drift | Bulk removal of all open extra drift items for one external account in a system without linking |
| отключена в ‹системе› | Disabled in ‹system› | Drift | Account has `enabled: false` in the latest snapshot without dopusk offboarding (`sourceState: disabled_in_source`) |
| отключена dopusk | Disabled by dopusk | Drift | Account was disabled by dopusk offboarding (`sourceState: disabled_by_dopusk`; cleared once a snapshot read after `disabled_at` reports the account enabled again in Keycloak, GitLab, GitHub, PostgreSQL, or Tailscale; stays on Headscale) |
| нет в системе | Not in system | Drift | Account is absent from the latest account-directory snapshot and memberships (`sourceState: not_in_system`; omitted on derived-directory systems such as VPN or Kubernetes) |
| «не выдано: …» | Not granted: … | Drift | Text from §4.4 by code; never expose raw code |
| прогон | run | Drift, API `reconcile/runs` | `"Last run 12:40"` |
| снимок | snapshot | Shell, Systems | `"Data as of 12:40"`, `"Refresh"` |

### Administration

| RU | EN | Where | Notes |
|---|---|---|---|
| целевая система | system | Shell, Settings | Full: `target system` |
| вывести из оборота | Retire | Catalog admin | `"Retired"`, `"Restore"`, cancel reason: `"access retired"` (§4.2) |
| журнал аудита | audit log | Audit | Entry: `event`; never `"journal"` |
| цепочка событий | event chain | Audit | Events sharing `correlation_id` |
| «Кто выполнил» | Performed by | Audit | Event detail |
| черновик импорта | import draft | Import | Status of imported resource |
| применён / применяется | Applied / Applying | Catalog admin | Failure prefix: `"Not applied"` |
| перечитать | Reload | Catalog admin, Settings | After `stale_revision` conflict (`"Refresh"` is for snapshots) |
| импорт (пометка доступа) | imported | My access, Drift | Origin `import` |
| «Ещё действия» | More actions | Shell, Tables | `aria-label` for `⋯` |
| пункты меню | Users and roles · For owners | Shell | Navigation items |
| настройки | Settings | Settings | `"Rules"`, `"Configuration"`, `"from configuration"`, `"unsaved changes"`, `"Reset"` |
| видимость | visibility | Settings | `"Request visibility"` |
| по приглашению | invite only | Settings | `closed` registration mode |
| домен почты | email domain | Settings | Domain after `@` (list omits `@`) |
| окно продления | extension window | Settings | Days before expiry when extension opens; dialog title is `"Extend"` |
| язык по умолчанию | default language | Settings | Default user locale and channel notification language |
| «Иерархия по названию» | Name-based hierarchy | System detail | Settings for deriving coverage from item names |
| «Шаблон именования» | Naming pattern | System detail | Ordered pattern, selected from presets or entered by the admin |
| «Уровни ролей» | Role levels | Settings | Shared dictionary of role names by rank |
| «Не распознано» | Not recognized | Hierarchy preview | List of skipped catalog items with reasons |
| приложение | application | Catalog, Applications tab | Directory of applications that access items belong to; an application has no owners |
| пакет доступа | access package | Catalog, My access, Approvals, Requests, People | Reusable set of access items requested, approved and held together (`bundle` in API IDs; short label in panel tabs/headings: `"Access packages"` / `"Пакеты"`) |
| «Назначить приложение» | Assign application | Catalog management, access card | Links one or several access items to an application |
| «Проверить влияние» | Check impact | Role levels | Preview of changes grouped by system |

### Statuses

Use a clock for waiting, a half-filled circle for work in progress, a check for
completion, a cross for failure, and a muted circle for completed work that
required no action or an item that is closed. For an operation failure, show
the localized reason and give admins the corrective action and a retry when
the operation supports it.

| Apply state | English label | Meaning |
|---|---|---|
| `imported` | From system | The group and roles were read from the system. |
| `pending` | Waiting to apply | The catalog change is queued. |
| `retrying` | Retrying | The last attempt failed. dopusk will retry automatically. |
| `applied` | Applied | The group and roles match the catalog. |
| `not_needed` | Not needed | dopusk manages membership only in this system. |
| `failed` | Not applied | The operation stopped. An admin can retry. |

Apply state describes the group and roles. Reconciliation mode describes how
dopusk handles drift. In observe mode, dopusk records drift after each snapshot.
Requests, revocation, expiry and offboarding continue to run.

| RU | EN | Where | Notes |
|---|---|---|---|
| ожидает | Pending | Requests, Approvals | |
| согласовано / отклонено | Approved / Rejected | Requests, Approvals | |
| выдаётся / выдано | Granting / Granted | Requests, My access | API `provisioned` |
| отзывается / отозван | Revoking / Revoked | My access, Offboarding | |
| отменено | Cancelled | Requests | British spelling matching API `cancelled` |

### Access Descriptions

Use a short plain-text description for search and list summaries. In the
detailed description, explain what the access grants, who needs it, and any
limits. The editor and access card support the same Markdown subset: paragraphs,
ordered or unordered lists, emphasis using asterisks, and absolute HTTP or
HTTPS links. HTML and images appear as text. Unsupported link targets appear
as plain link labels.

### System Copy

| RU | EN | Where | Notes |
|---|---|---|---|
| причина | reason | §3.2, §4 | Short text after status (`Cancelled: …`) |
| комментарий | comment | API `comment` | User-entered text shown verbatim |
| уведомление | notification | Notifications | Channel message; never `"alert"` or `"message"` |
| профиль VPN | VPN profile | VPN email | Client configuration supplied as an attachment |
| автоматически | automatically | §3.1, Audit | Non-human actor; never `"system"` |
| автоотмена | auto-cancel | Settings | `"no decision in 14 days"` |
| срок истёк | expired | My access | Revoke reason `expired` |
| отозван вручную | revoked manually | My access | Revoke reason `manual` (admin or owner revocation) |
| держатель отказался | given up by holder | My access | Revoke reason `given_up` (`"You gave it up"` to holder) |
| сотрудник отключён | person offboarded | Requests, My access | Cancel/revoke reason `offboarding` |
| не отозвано / не применён | Not revoked / Not applied | Catalog admin, Offboarding | Failure prefixes |
| служебная учётная запись | service account | Connectors | Connector account in target system |
| служебная идентичность | service identity | Service identities, People, API | Owned non-human identity (`person.kind = 'service'` with `owner_id`) |
| токен доступа | access token | Service identities, target systems | Scoped credential issued for a service identity in a target system |
| аварийный выключатель сверки | reconciliation override | Drift, Settings | `DOPUSK_RECONCILE_CEILING`; banner: `"Reconciliation is limited: …"`. In `observe` and `off`, an expired grant is closed in dopusk only and the system is not written; `off` also disables reconciliation. |

### Tone Rules

- **EN:** lowercase `"you"`, omit pronouns when redundant (`"For: me"`), imperative verb buttons (`Approve`, `Extend`, `Send request`), active voice without filler (`"Access not granted: group not found in GitLab"`), sentence case everywhere except proper nouns and GitLab role names (`Maintainer`, `Developer`), one word per term (`request`, `access`, `drift`, `sign in`), 1–2 sentence error copy (`problem + action`), no RU slang calques (`"account"`, `"admin"`).
- **RU:** formal capitalized second-person pronoun, concise factual phrasing without codes or stack traces, exact term from the RU column above.

---

## 6. References

- [GOV.UK Design System · Error message](https://design-system.service.gov.uk/components/error-message/)
- [GOV.UK · A to Z style guide](https://guidance.publishing.service.gov.uk/writing-to-gov-uk-standards/style-guides/a-to-z-style-guide/)
- [Atlassian Design · Voice and tone](https://atlassian.design/foundations/content/voice-tone)
- [Primer · Content](https://primer.style/product/getting-started/foundations/content/)
- [Nielsen Norman Group · Error-Message Guidelines](https://www.nngroup.com/articles/error-message-guidelines/)

---

## 7. Documentation Pages

Rules for the Markdown files that `docs/docs.json` lists. GitHub and the Mintlify site (`docs.dopusk.dev`) read the same files, so a page must work in both.

### 7.1. Frontmatter and Title

- Every page starts with frontmatter holding `title` and `description` (one sentence, plain text, no Markdown). Add `sidebarTitle` only when the title is too long for the sidebar.
- The body has no `# H1`: Mintlify draws the title from `title`. Sections start at `##`.
- ADR titles read `ADR-NNNN: <decision>`; release notes read `dopusk YYYY.M.MICRO` and carry `title` and a one-sentence `description` (the **Release** workflow drops the frontmatter before it publishes the file as the GitHub Release body).
- Do not add a language selector line (`English | Русский | …`) to a page: the language switcher of the site replaces it.

```md
---
title: "Request and track access"
description: "Request access from the catalog, follow its approval and cancel a request."
---

## Requesting access
```

### 7.2. Links

- A link to another page is relative and starts with `./` or `../`, keeps the `.md` extension and may end with an anchor: `[Install](./INSTALL.md#4-secrets)`, `[ADR-0013](../adr/0013-oidc-provider-list.md)`. GitHub opens the file; Mintlify drops the extension and resolves the path from the current file, so `./USER.md` on a Russian page opens the Russian page. A bare `INSTALL.md` is forbidden: GitHub resolves it, Mintlify does not and opens the raw Markdown file.
- Link to a documentation page when it covers what the reader needs. For a repository file or directory, write its repo-relative path in backticks, for example `deploy/chart/values.yaml`. Documentation pages, including release notes under `docs/releases/`, omit GitHub links to repository files and directories (for GitHub Releases, `scripts/release/body.ts` rewrites relative `.md` links in release notes to `https://docs.dopusk.dev/...`).
- Check before a pull request. `grep -rnE '\]\([A-Za-z0-9][^):#]*\.md' docs` prints nothing. `grep -rnE 'github\.com/nottoad/dopusk/(blob|tree)/' docs --include='*.md'` prints nothing.

### 7.3. Screenshots

- Screenshots live in `docs/screens/<locale>/<theme>/NN-name.png` and are linked relative to the page, for example `![My access](screens/en/light/02-my-access.png)`.
- A page shows screenshots in its own language. English pages and the Chinese and Japanese pages (screenshots exist for the English and Russian panel only) use `screens/en/light/`; Russian pages use the Russian set, which still lives directly in `docs/screens/`.
- Documentation pages use the light theme only.
