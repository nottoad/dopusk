---
title: "ADR-0022: Managed Passwords for Yandex Managed PostgreSQL"
sidebarTitle: "ADR-0022: Database passwords"
description: "How dopusk could create Yandex Managed PostgreSQL users with passwords it generates, deliver each password once through a sealed pickup, and issue a new one on request."
---

- **Status:** Proposed. Sections 1, 2 and 4 and the release scope were agreed on 2026-12-18. Section 3.2 (end of access) is pending a separate lifecycle analysis. Sections 3.1, 5 and 6 and the implementation plan are recommendations.
- **Date:** 2026-12-18
- **Issues:** [#609](https://github.com/nottoad/dopusk/issues/609), [#611](https://github.com/nottoad/dopusk/issues/611), split from [#603](https://github.com/nottoad/dopusk/issues/603)
- **Would amend:** [ADR-0004](./0004-database-access.md) (dopusk handles no credentials of the people who use the database) and the rejected option "A password issued by dopusk" in [ADR-0019](./0019-yandex-identity-federation.md), for systems that choose the password method only.

## Context

With `connection.auth.provider: yandex_mdb`, dopusk creates cluster users with `AUTH_METHOD_IAM`, named by the IAM subject ID of the person ([ADR-0004](./0004-database-access.md), [ADR-0019](./0019-yandex-identity-federation.md)). Each person then installs the `yc` CLI, signs in through the browser and refreshes short-lived IAM tokens. #609 asks for a second method: dopusk creates a user with a password it generates, delivers the password to the person, and changes, disables or removes it on expiry and revocation. #611 asks to get issued credentials again during an active grant, with every view recorded in the audit log and a per-system choice between one-time and repeatable.

Two rules bound the design. Only `worker` holds connector secrets, and PostgreSQL holds no plaintext secret or digest: a secret appears there only sealed to a one-time browser key, for a five-minute pickup ([Architecture](../ARCHITECTURE.md#trust-and-isolation-boundaries)). The precedent for delivering a secret within these rules is the service identity token of [ADR-0020](./0020-service-identities.md) §9: the owner orders a rotation with a one-time recipient key from the browser tab, `worker` rotates the token and seals it with ML-KEM-768 + X25519 (`sealForRecipient` in `@dopusk/connector-kit`), the ciphertext waits in `UNLOGGED credential_pickup` for five minutes, and one atomic `DELETE … RETURNING` hands it to the tab.

### Facts from Yandex Cloud

- `users.create` and `users.update` take `authMethod` (`AUTH_METHOD_PASSWORD` or `AUTH_METHOD_IAM`), `password` (8 to 128 characters), `login`, `grants`, `permissions` (databases), `connLimit`, `deletionProtection`, `userPasswordEncryption` (MD5 or SCRAM-SHA-256, the cluster setting by default) and `generatePassword` (Connection Manager). An update changes only the fields in `updateMask` and returns an operation. ([users.create](https://yandex.cloud/en/docs/managed-postgresql/api-ref/User/create), [users.update](https://yandex.cloud/en/docs/managed-postgresql/api-ref/User/update))
- A user name has up to 63 characters from `[a-zA-Z0-9_@.-]`, cannot start with `pg_`, and cannot be one of the reserved names (`admin`, `repl`, `monitor`, `postgres`, `mdb_admin`, `mdb_monitor`, `mdb_replication`, `mdb_superuser`). A password generated through Connection Manager is kept in a Lockbox secret that a reader opens with `lockbox.payloadViewer`. A user with deletion protection must have it lifted before deletion; the user setting inherits the cluster setting by default. ([Managing users](https://yandex.cloud/en/docs/managed-postgresql/operations/cluster-users), [users.create](https://yandex.cloud/en/docs/managed-postgresql/api-ref/User/create))
- The `User` resource returned by `users.get` has no password, description, label or comment field, so a cluster user carries no mark of who created it. ([users.get](https://yandex.cloud/en/docs/managed-postgresql/api-ref/User/get))
- Only `managed-postgresql.editor` and wider roles create, update and delete users; no role is limited to users. ([Access management](https://yandex.cloud/en/docs/managed-postgresql/security/))

## Scope

Agreed on 2026-12-18:

- **In release 2026.12.15:** the password method of `yandex_mdb` (#609) and getting its password again (#611) for that method only.
- **VPN profiles:** a separate issue. Within the current rules, getting a profile again means issuing a profile for another device, which `POST /api/grants/:id/vpn-profile` already does and audits; the same profile cannot be shown again, because the device private key of a browser profile never leaves the tab ([ADR-0009](./0009-vpn-module.md#5-profile-delivery-by-email-and-browser-download)).
- **Service identity tokens:** out of the release. Issuing a token again is already a rotation ([ADR-0020](./0020-service-identities.md) §9).
- **Service identities with the password method:** out of the release. `ensure_account` is never queued for a service identity ([ADR-0020](./0020-service-identities.md) §7), and delivery to its owner would need its own rules.

## Decision

### 1. The password lives only in `worker` memory and in a five-minute sealed pickup (agreed)

- **Generation.** `worker` generates every password with the operating system CSPRNG (`crypto.getRandomValues`): 32 characters from the 62 Latin letters and digits by rejection sampling, about 190 bits. The length fits the 8–128 range, and the alphabet needs no escaping in connection URIs, `.pgpass` files or client dialogs. Every password write sends `userPasswordEncryption: USER_PASSWORD_ENCRYPTION_SCRAM_SHA_256`, so a cluster still on MD5 does not store an MD5 hash.
- **Order.** The holder opens **Get password** on an active grant of a system with the password method. The tab creates a one-time ML-KEM-768 + X25519 recipient key and `api` queues a task with that public key as its only payload, in the same transaction as the checks. Only the holder may order; other callers, administrators included, get `404`, as in ADR-0020.
- **Issuance.** Under the existing advisory lock on cluster ID and user name, `worker` sets a fresh password with `users.update` (`updateMask: password`), adds it to the task's secret values before the call, and seals it with `sealForRecipient` under the label `dopusk/database-password/v1` and context `[credentialId, grantId, taskId, personId]`. In one transaction it marks the previous password of the account superseded, writes the metadata of the new one, stores the ciphertext with a five-minute expiry, writes the audit event and finishes the task.
- **Pickup.** The tab polls the task and claims the ciphertext once. `api` locks the person and the grant, checks that the person is active and holds an active, currently valid grant on that system, deletes the row with `DELETE … RETURNING` scoped to the holder and the expiry, sets `delivered_at`, writes the audit event and answers with `Cache-Control: no-store`. The tab opens the password, shows it once with a copy action, and drops it from the page when the dialog closes.
- **Storage.** A metadata table keyed by the external account (issued, delivered and superseded times, the ordering person, the reason) and an `UNLOGGED` pickup table shaped like `credential_pickup`: same size bounds, autovacuum thresholds of `0`, cleanup every minute. The password belongs to the cluster user, not to one grant: a person with two grants on the system has one user and one password.
- **Never stored.** No plaintext password or digest reaches PostgreSQL (`outbox_task`, `audit_event`, `notification`, the metadata table), `api`, pg-boss job data, logs or email. The Yandex client never logs request bodies, and errors carry status codes only.

### 2. Getting the password again issues a new password (agreed)

Every **Get password** sets a new password through `worker` and delivers it once as in section 1. The previous password stops working at once, so every client that used it needs the new one. Nothing is kept for a later view, so PostgreSQL holds no secret beyond the five-minute pickup.

The per-system setting of #611 decides whether the holder may order a new password within an active grant:

- `repeatable` (recommended default): the holder may order a new password at any time while a grant on the system is active.
- `once`: one delivered password per access period. An issuance whose pickup expired does not count, so the holder can order again until one is delivered. Another order is refused with `password_reissue_off`; the holder gets a new password only after the access ends and is granted again.

The setting is `connection.auth.passwordReissue` and applies only with the password method. Every issuance and every pickup writes an audit event (section 5).

### 3. Lifecycle of the cluster user

#### 3.1. Name, creation and drift (recommended)

- **Name.** `dopusk_` followed by the lowercased login of the person, for example `dopusk_jdoe`, checked against the Yandex pattern and the 63-character limit. A login that does not give a valid name fails with `yandex_mdb_user_name_invalid` before any cluster call. The name is stored in `external_account` and kept for the life of the account; a later login change does not rename it. IAM users keep their names (IAM subject IDs). The `dopusk_` prefix is reserved for dopusk on clusters with a password system.
- **Creation without capturing a foreign user.** A cluster user carries no creator mark, so dopusk records its claim before it creates the user. `ensure_account` reads the user by name; when the name is free, it commits the `external_account` row of the person (`created_by_dopusk = true`), and only then calls `users.create` with `AUTH_METHOD_PASSWORD`, a random password that is never stored or delivered, `login` per the accounts mode, `grants` from `accountRoles`, `permissions` from `connection.auth.databases` (or the database of `urlEnv`), and `connLimit`. A retry that finds the user under a claim that existed before the attempt answers `already`. A user found without a prior claim is not dopusk's: the task fails with `yandex_mdb_user_conflict` and nothing is written or linked. `adoptExisting` does not apply to the password method.
- **Grants.** Granting and revoking roles, merging `permissions`, `connLimit` at creation only, the cluster-user lock and session termination work as for IAM users. Each operation first checks that the stored user uses `AUTH_METHOD_PASSWORD`; a user of the other method fails with `yandex_mdb_auth_method_mismatch`, except revocation and disabling, which keep working on the stored name.
- **Drift.** Membership drift and the account snapshot are unchanged. A password changed outside dopusk (console, CLI, another API client) goes unnoticed: the user resource carries neither the password nor the time of its change, and this ADR does not propose reading the operation history of the cluster.

#### 3.2. End of access: expiry, revocation, offboarding

**Pending: lifecycle analysis.** The behavior when a grant expires or is revoked and when a person is offboarded is not decided. A separate analysis covers it, including active connections and connection pools. The options under review:

| Option | What happens at the end of access | Known costs and questions |
|---|---|---|
| A. Disable and change the password | `login: false`, a new random password nobody receives, sessions ended; the user stays for the next grant | Close to the IAM JIT path in code. The `personal` accounts mode keeps sign-in after the last revoke, so the password would outlive the access unless the password method requires `jit` or resets the password at the last revoke |
| B. Delete the user | `users.delete` after ending sessions; the next grant creates the user again | The provider documents no outcome when the user owns objects ([users.delete](https://yandex.cloud/en/docs/managed-postgresql/api-ref/User/delete)). Deletion protection inherited from the cluster blocks it. Database logs lose the name between grants; creation reserves `connLimit` again |
| C. Disable at expiry and revocation, delete at offboarding | A at the end of a grant, B at offboarding | Both sets of costs, each on a rarer path |
| D. Pool of cluster users issued in turn | dopusk keeps prepared users per role and lends one to a person for the grant; at the end it changes the password, ends sessions and returns the user to the pool | Database logs and owned objects follow the pooled user, not the person, and objects left by one holder reach the next. A pool can run out. One person would hold different users over time against one `external_account` row per system and person |

Questions for the analysis, from the current code: sessions are ended with `pg_terminate_backend` through the SQL connection of `urlEnv`, which reaches one host, so sessions on replica hosts may survive; how Odyssey on port 6432 treats a client that authenticated before `login: false` or a password change, in session and in transaction pooling, has not been verified; client-side pools (application pools, GUI clients) reconnect with the password they hold.

### 4. One sign-in method per system (agreed)

- `connection.auth.method` is `iam` (default, current behavior) or `password` on each `yandex_mdb` system. `federationId` applies only to `iam`.
- Both methods on one cluster are two systems with the same `clusterId` and different codes. The catalog item selects the system and so the method; a person chooses the method by requesting the item of that system.
- **Disjoint roles (recommended).** Each system lists every user of the cluster, so a role managed by both systems would show the users of one system as extra access in the other, and `enforce` would remove it. Two `yandex_mdb` systems with different methods on one cluster must therefore list disjoint `roles`; an overlap is a configuration error at startup. Installations duplicate the privileges into a separate group role for the password system.
- **How to connect.** The card of an active grant ([`databaseConnection`](../API.md#grants)) keeps host, port, TLS mode, CA, databases and role. With the password method it adds `auth.method: password`, the user name, the time of the last delivery and whether a new password may be ordered, and shows **Get password**. No secret is part of the card.
- **Changing the method of a live system.** dopusk converts nothing. Linked accounts keep their stored names and method and stay in the snapshot. Granting, enabling and ordering a password on an account of the other method fail with `yandex_mdb_auth_method_mismatch`; revocation and disabling keep working. To move people, add a system with the other method on the same cluster, grant access there and revoke the old access.

### 5. Audit events and reason codes (recommended)

| Event | Actor | Details (never a password, digest or ciphertext) |
|---|---|---|
| `connector.service_account` with `operation: ensure_account` (existing) | system | `systemCode`, `personId`, `externalId`, `result`, `createdByDopusk`, `authMethod: password` |
| `database_password.issued` | system | `credentialId`, `accountId`, `systemCode`, `externalId`, `personId`, `grantId`, `taskId`, `requestedBy`, `reason`, `supersedes` |
| `database_password.delivered` | holder | `credentialId`, `grantId`, `systemCode`, `externalId`, `reason` |
| `database_password.refused` | holder | `grantId`, `systemCode`, `reason`; written in its own committed transaction, as `admin.login_link_failed` is |
| End of access | system | Per section 3.2 |

New reason codes, translated in every supported locale and listed in [WRITING.md](../WRITING.md) at implementation:

- external system operation failures: `yandex_mdb_user_conflict`, `yandex_mdb_auth_method_mismatch`, `yandex_mdb_user_name_invalid`;
- action rejection: `password_reissue_off`; an order after the access ends reuses `grant_not_active`;
- password delivery (`reason` of the issued and delivered events): `password_first` (the first password of the account in this access period) and `password_reissue` (a new password replacing a previous one).

A missing, foreign, expired or already claimed pickup answers `404` and writes no event, as in ADR-0020.

### 6. Service account rights and trust boundary (recommended)

- The service account keeps `managed-postgresql.editor` on the cluster, the narrowest role that manages users. The password method needs no organization role (those are for the federation) and no Lockbox role (Connection Manager is not used).
- That role can already set the password of any cluster user. The method gives the key no new power; what changes is that `worker` memory holds the passwords of people for the length of a task.
- The API hosts are the existing `iamEndpoint`, `mdbEndpoint` and `operationEndpoint`, validated as HTTPS origins without loopback or metadata hosts. `panelSystems.allowedHosts` does not apply: `yandex_mdb` is configured in `systems[]`, not from the panel ([ADR-0016](./0016-panel-systems.md)).
- The installation sets the method and `passwordReissue`, creates the group roles of the password system, reserves the `dopusk_` prefix, and lets clients reach the cluster host on port 6432 with `sslmode=verify-full`. People need no Yandex Cloud account and no IAM binding.

## Edge cases

| # | Situation | Behavior |
|---|---|---|
| 1 | `worker` stops after `users.create`, before the commit | The claim was committed before the call, so the retry finds the user under it and answers `already`: no second user. The creation password was never meant for delivery, so nothing is lost. A stop after a password change and before the commit leaves the task queued; the retry sets another password and seals it to the same recipient key, which the waiting tab still holds. The lost password was overwritten |
| 2 | The pickup window ends unclaimed | Cleanup deletes the ciphertext within a minute. The password in the cluster is known to nobody. The holder orders again; with `once` an unclaimed issuance does not count. Nothing is left anywhere |
| 3 | The grant is revoked or expires during the window | The transaction that ends the last active grant of the person on the system deletes the pending pickup. A pickup checks the person and an active grant under lock and answers `404`; an order answers `409 grant_not_active` with `database_password.refused`. The cluster user is handled per section 3.2 (pending) |
| 4 | A user of the same name exists that dopusk did not create | No claim preceded it, so the task fails with `yandex_mdb_user_conflict` before any write; the user is neither changed nor linked |
| 5 | The method of a system changes while grants are live | Accounts keep their method and name. Grants, enabling and orders on them fail with `yandex_mdb_auth_method_mismatch`; revocation and disabling work. People move through a second system on the same cluster (section 4) |
| 6 | A new password is ordered after the access ended | `409 grant_not_active` and a `database_password.refused` event |
| 7 | The person is offboarded or merged | Offboarding disables the person, so orders and pickups are refused, and its transaction deletes pending pickups; the cluster user is handled per section 3.2 (pending). A merge moves the account of an active source person with its grants under the merge rules; its pending pickups are deleted in the merge transaction, since they are sealed to the source person's tab. A disabled source keeps its accounts |

## Rejected options

- **Ciphertext under a key that only `worker` holds, kept for a later view.** It would show the same password again, but every backup taken during a grant would hold the ciphertext of a live password, and one later leak of the key would open all of them; the rule that the database holds no secret would need an exception and a key rotation procedure. #611 itself rules out storing the secret in PostgreSQL. Rejected on 2026-12-18.
- **Ciphertext under a long-lived key on the person's device.** dopusk could not read it, but a second device, the main case of #611, has no such key, and a cleared browser loses it. It would need registration and revocation of device keys. Rejected on 2026-12-18.
- **A password derived from a key that only `worker` holds** (for example HMAC over the user name and a counter). Nothing would be stored, but the key alone, without any database copy, would give every current password, and rotating the key would change all of them.
- **Yandex Connection Manager (`generatePassword`).** The password goes to a Lockbox secret that the person reads with `lockbox.payloadViewer`, so each person needs a Yandex Cloud account and an access binding: the burden the password method is meant to remove.
- **Delivery by email.** Every issuance would leave a working password in mail storage. ADR-0020 §9 rules out email for tokens for the same reason.
- **A password chosen in the tab and sealed to a `worker` key.** The ciphertext would sit in `outbox_task` and its backups under a long-lived key, as in the rejected PSK option of [ADR-0009](./0009-vpn-module.md) (Rejected alternatives §4), and people would choose weak passwords.
- **The method per catalog item, or chosen by the person at the request.** One person would need a cluster user of each method on one system, against one `external_account` row per system and person; the approver would not see the method in the item, and the request flow would carry a new field. Rejected on 2026-12-18.
- **The `dopusk_` prefix alone as proof of ownership.** It would capture a user of the same name created outside dopusk (edge case 4).
- **Reusing the `credentials` capability and `service_credential`.** Those rows belong to a grant and to the owner of a service identity (`service_account_missing`, owner-only pickup, merge of `issued_by`), while a password belongs to the cluster user of a person, shared by all of their grants on the system.

## Consequences

- If accepted, [ADR-0004](./0004-database-access.md) no longer holds for `yandex_mdb` systems with the password method: dopusk generates and delivers their passwords and keeps them only in `worker` memory and the sealed pickup. The rejected option "A password issued by dopusk" of [ADR-0019](./0019-yandex-identity-federation.md) is overruled for that method only; the IAM method is unchanged.
- [Architecture](../ARCHITECTURE.md) gains the password pickup in "Zero plaintext secrets in PostgreSQL", the new tables in the entity list, a new `outbox_task` operation whose subject is the grant, the method in "PostgreSQL targets", the deletion of pending password pickups in the merge rules, and the residual risks below in "Known Limitations".
- Residual risks: a password changed outside dopusk is not detected; clients keep passwords in their own storage; a stolen panel session can order a new password, which is audited and breaks the holder's clients, so it does not go unnoticed; between the check and the creation of a user (edge case 4) a user of the same name created outside dopusk would be taken as dopusk's on a retry, which the reserved prefix makes unlikely; the expiry limitation of PostgreSQL targets applies (access lasts until `worker` processes the revocation).

## Implementation plan

Issues to file once this ADR is accepted; section 3.2 blocks only the criteria named below. Each criterion marked "— test" follows [TESTING.md](../TESTING.md).

| # | Issue | What becomes true | Criteria |
|---|---|---|---|
| 1 | `connector-postgres`: password method for `yandex_mdb` | `connection.auth.method` and `passwordReissue`; naming; claim before creation; method checks; a capability that sets a fresh password under the cluster-user lock; the end-of-access behavior chosen in section 3.2; the disjoint-roles check | A retry after a stop following `users.create` creates no second user and answers `already` — test. A same-named user without a claim fails with `yandex_mdb_user_conflict` and changes nothing — test. An account of the other method fails grant, enabling and orders with `yandex_mdb_auth_method_mismatch` while revocation and disabling work — test. Two systems with different methods on one cluster sharing a role fail at startup — test. End of access per section 3.2 — test |
| 2 | Password issuance and one-time sealed pickup | Order and pickup routes, the outbox operation, metadata and `UNLOGGED` pickup tables with cleanup, audit events, `once` and `repeatable`, the refusal event, pickup deletion on the end of access, offboarding and merge | Only the holder orders and claims; a pickup succeeds once with `Cache-Control: no-store` and concurrent claims give one success — test. The password stays out of tables (except the sealed pickup), audit, notifications, task data and logs — test. An order after the access ends answers `409 grant_not_active` and writes `database_password.refused` — test. `once` refuses a second delivered password with `password_reissue_off` — test. A retry after a stop following the password change seals a fresh password to the same recipient key — test. Ending the last grant deletes the pending pickup and a later claim answers `404`; cleanup deletes expired pickups — test |
| 3 | Web: How to connect with the password method | The card shows the user name, the last delivery and **Get password**; the dialog generates the recipient key in the tab, reveals the password once with a copy action and removes it on close; texts in every locale | Verified on the stand |
| 4 | Documentation | `INSTALL.md` (method, roles, reserved prefix, network), `ADMIN.md` (the per-system setting of #611, moving between methods), `API.md`, `WRITING.md` (reason codes), `USER.md`, `README.md` and the landing page, `ARCHITECTURE.md`; status of this ADR | Verified in review |

Order: 1, then 2, then 3; 4 goes with each. Section 3.2 blocks the end-of-access criteria of issue 1 and the pickup deletion criterion of issue 2. The repeated delivery of VPN profiles is a separate issue outside this plan.
