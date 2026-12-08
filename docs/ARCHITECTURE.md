# dopusk Architecture

`dopusk` is a self-hosted access lifecycle service with a single container image, a single CLI entry point (`dopusk <command>`), and a single PostgreSQL 18 database. It tracks who should hold which access, until when, and who approved it, then reconciles target systems to that state.

Core design principles:

- **Single source of truth.** Catalog items, resource owners, grants, durations, approval rules, and managed IdP groups and roles live in `dopusk` (PostgreSQL with append-only audit), not in Git or Terraform. See [ADOPTION.md](ADOPTION.md) for the boundary with infrastructure-as-code.
- **Out of the sign-in path.** `dopusk` never sits in the authentication path of target tools. If `dopusk` is down, already-granted access keeps working.
- **No installation-specific code.** System connections, domains, notification channels, and thresholds live in configuration; operational rules live in database settings; secrets live in environment variables.
- **Simplicity.** Avoid speculative abstractions or extra gates beyond the core lifecycle.

---

## 1. Processes, Layers, and Trust Boundaries

One image (`dopusk`) provides these commands:

| Process | Responsibility | Secrets received | Replicas |
|---|---|---|---|
| `dopusk api` | HTTP API, OIDC sign-in (`better-auth`), serves the React SPA | DB URL (`dopusk_app`), session secret, OIDC sign-in client secret | 1–2 |
| `dopusk worker` | Job queue (`pg-boss`), schedules, snapshots, reconciler, notifications, email, connector calls | DB URL (`dopusk_app`), connector secrets, messenger webhooks, SMTP password | 1 |
| `dopusk migrate` | Schema migrations, `pgboss` schema/queues, `target_system` sync from config, bootstrap admin grant | DB URL (schema owner role) | 1 (one-shot job) |
| `dopusk admin` | Break-glass CLI commands (`set-role`, `reactivate`, `list`) | DB URL (`dopusk_app`) | On demand |
| `dopusk keycloak-setup` | Sets up the fine-grained permissions of the service client in the Keycloak realm (`--protect-only` re-syncs protected accounts and privileged groups) and verifies them with denial probes ([ADR-0002](adr/0002-keycloak-service-client.md)); reads neither the configuration nor the database of dopusk | Credentials of the Keycloak setup administrator | On demand (one-shot job) |

The same CLI exposes `dopusk config print` for configuration validation,
`dopusk audit verify` for audit verification, and
`dopusk vpn-ca init --cn <name> --key-out <path>` to initialize a dedicated
OpenVPN client CA (writing the private key with mode `0600` to `--key-out`
and only the CA certificate PEM to stdout).
[OpenVPN PKI design](adr/0009-vpn-module.md#7-openvpn-pki-revocation-and-one-restart-migration)

The standalone `dopusk-vpn-agent` runs on a gateway host without access to
PostgreSQL or dopusk (and without holding the OpenVPN CA key or server private
keys). It accepts TLS 1.3 (`X25519MLKEM768`) mTLS from the worker and keeps
protected local state (`state.json`): peer PSKs and addresses for WireGuard and
AmneziaWG recovery, and OpenVPN managed serials and monotonic revocation
tombstones. For OpenVPN endpoints, the agent writes `0644` decimal-serial
marker files into the server's `crl-verify … dir` revocation directory and
connects to the OpenVPN management Unix socket (`status 3` for session status
and `kill` for immediate disconnect), reconciling markers and pending
disconnections every 60 seconds. It can be built from the checkout. The release
workflow publishes the application image and Helm chart.
[VPN gateway agent](adr/0011-vpn-agent-on-gateway.md)

```text
Browser ──HTTPS──> api ──SQL──> PostgreSQL <──SQL── worker ──> Keycloak (groups, roles, accounts)
                    │          (state, sessions,      ├──────> GitLab (members, accounts)
                    │           outbox, pg-boss,      ├──────> Kubernetes API (RoleBindings and ClusterRoleBindings)
                    └─OIDC──> IdP   snapshot, audit)  └──────> Messenger / SMTP
                    (sign-in only)
```

### Trust and Isolation Boundaries

- **Process communication.** `api` and `worker` never call each other directly; all coordination goes through PostgreSQL.
- **Secret isolation.** Only `worker` receives connector tokens, client secrets, notification webhooks, and SMTP passwords. `api` calls no external systems except the OIDC IdP for sign-in, and reads external object data (groups, roles, existing logins) from the local snapshot in PostgreSQL.
- **Resource links.** The browser opens resource links directly. dopusk never requests their addresses for previews, icons, availability checks, or redirects.
- **Zero plaintext secrets in PostgreSQL.** User passwords and IdP tokens are never stored. The `auth_account` columns populated by `better-auth` are cleared in `account.create.before` / `account.update.before` hooks (`updateAccountOnSignIn: false`) and enforced empty by a database `CHECK` constraint (`num_nonnulls(access_token, refresh_token, id_token, password) = 0`). For a browser order, the worker seals the VPN profile remainder to the client's one-time ML-KEM-768 + X25519 recipient key and stores the ciphertext in the `UNLOGGED` table `vpn_profile_pickup` for a five-minute pickup window. [ADR-0009](adr/0009-vpn-module.md#5-profile-delivery-by-email-and-browser-download)
- **MCP delegation.** The standalone `apps/mcp` process exposes Streamable HTTP and stdio. PostgreSQL stores credential digests, scopes, delegated identities and expiration and revocation timestamps. The adapter intersects each credential's scopes with the person's current role and calls the same core use cases as the HTTP API. The person's identity determines visibility, approval eligibility and separation of duties. MCP mutations use the transactional audit and outbox with `actor_kind = 'agent'` and the credential ID in audit details. [MCP.md](MCP.md)
- **Database roles.** `api` and `worker` share the least-privilege `dopusk_app` role; the `api` zero-secrets boundary protects connector credentials rather than row-level isolation between `api` and `worker`. `dopusk migrate` connects as the schema owner and grants `dopusk_app` privileges (including `INSERT, SELECT` only on `audit_event` and usage on `pgboss`).
- **Authentication and authorization.** Sign-in uses OIDC only (`better-auth` + `admin` plugin); password login, impersonation, and direct `/link-social` / `/unlink-account` endpoints are disabled. Each provider declares `emailTrust` (`claim` default, `always`, or `never`). Email-based linking across distinct providers is gated by dopusk in `user.validateUserInfo` (`action: "link-account"`) without using `better-auth`'s `trustedProviders`: linking requires trusted verified email on both sides, an active person, an unblocked user, and no existing `auth_account` for the same `provider_id`, and writes an `auth_account.linked` audit event. Mutating admin plugin paths and `/admin/list-user-sessions`, `/list-sessions`, `/revoke-session`, `/revoke-sessions`, `/revoke-other-sessions`, `/link-social`, and `/unlink-account` are disabled via `disabledPaths`; role changes (`admin` / `user`), sign-in blocking, and session revocation run through custom `api` routes inside Kysely transactions with audit logging and server-side `FOR UPDATE` guards (cannot change own role, block self, or remove/block the last admin). Cookie role caching is disabled so role revocation takes effect on the next request.
- **First-admin bootstrap and registration modes.** `bootstrapAdmin` (`DOPUSK_BOOTSTRAP_ADMIN`) grants `admin` on sign-in with a trusted email (`emailTrust` not `never`) only while zero admins exist. Otherwise, sign-in matching runs in order: `(provider, sub)` -> trusted-email linking to an existing `auth_user` (`account_link`) -> `dopusk`-managed `external_account` -> trusted email matching `person.email` -> admin setting `registration` (`closed` default, `domain` exact domain match with trusted email, or `open`). Rejection runs in `user.validateUserInfo` before creating `auth_user` or `auth_account` rows.
- **Profile sync from the identity account.** The account of a person in the `auth.identitySystem` system is the source for the person's email and full name; `syncPersonProfiles` (`packages/core/src/people/sync.ts`) holds the rules and runs both inside the snapshot transaction (`source: identity_account`) and during OIDC sign-in via `syncSignInPersonProfile` (`packages/core/src/auth.ts`, `source: oidc_sign_in`) when `provider.system === auth.identitySystem` and `(identitySystem, sub)` is linked to the signing-in person. The sync writes `person.email` only from a trusted verified address (the IdP `emailVerified` flag on snapshots, or `resolveTrustedEmailVerified(provider.emailTrust, emailVerified)` on sign-in); an unverified, empty, or `emailTrust: never` address is neither written nor used for matching, and the sync never clears a previous address. Other paths write the column too: an admin entering it, and an import from another system's snapshot, which takes the address without an identity provider check. A verified address that differs from the stored one replaces it, unless another employee or guest already holds it (checked under a transaction-scoped advisory lock; a writer that takes the address after the check is caught by `person_email_uq` and rolled back to a savepoint), in which case the address is skipped and the snapshot or sign-in still completes with the other fields saved. The snapshot locks all candidate people in ID order before locking the system account rows in ID order; sign-in locks the person row before checking the linked identity account and updating `auth_user` (`person -> external_account -> auth_user`); profile changes are decided from the locked person rows. The full name is composed from the account's first and last name (`given_name`/`family_name` on sign-in, falling back to normalized `name` when both are absent) by the connection's `nameFormat` (`lastFirst` by default), the inverse of how the Keycloak connector splits it, and is left alone when the account has no name. `title` and `team` only fill an empty value on snapshots. A `disabled` or merged (`merged_into IS NOT NULL`) person is not touched. Every change is one `person.updated` event from the `system` actor with `source` (`identity_account` or `oidc_sign_in`), the system code, the account's external ID and `before`/`after` of the changed fields; a snapshot or sign-in that changes nothing writes no audit event. On sign-in, `auth_user` (`email`, `email_verified`, `name`) is aligned with the post-sync person row under an `auth_user_email_key` check and savepoint guard so `/api/me` stays consistent without failing sign-in and without raising `email_verified` from an unverified claim. No column on `person` marks the email as confirmed. The sync records only an internal provenance mark, `external_account.synced_email`: the address it wrote to the linked person from that account's confirmed snapshot or trusted sign-in. Sign-in trusts an imported link of a person with no stored address, or whose stored address equals the mark, so the first sign-in of a linked imported account survives the identity provider changing the address and awaiting confirmation; an address set another way never matches the mark, except when merging two people rewrites an already-trusted mark to the kept person's final address (see **Merging two people**), which does not increase trust. The mark is not exposed in the UI or API.
- **Merging two people.** An admin merges a source person B into a kept person A in one transaction (`mergePersons`, `packages/core/src/people/merge.ts`). Every reference to B moves to A: accounts, grants with their status and term unchanged, requests where B is the author or the beneficiary, approvals, ownerships (a row A already holds is dropped instead), and the history rows of notifications, outbox tasks, settings, access covers, VPN devices, and profile pickups. `audit_event` and `ssh_certificate` are not rewritten (the application database role intentionally has no update privilege on those append-only logs): old events and issued SSH certificates keep naming B. When A has no email and B is an `employee` or `guest` with one, the merge takes the same `person.email:<email>` advisory lock as `syncPersonProfiles` before checking whether another employee or guest holds it; an empty `email` of A is filled only from an `employee` or `guest` B (never from `legacy` or `service`), while empty `title` or `team` is filled from any B. B's address is cleared to free the unique index, and B stays in the table as `disabled` with `merged_into = A`, so every rule for a disabled person applies to B and B has no way to sign in. Using `identityLinkTrustedFor` (the predicate sign-in uses), the merge refuses with `merge_identity_link_untrusted` whenever an identity account of A or B would become more trusted after the merge than before; otherwise, for any identity link trusted through its holder's address or `synced_email` mark before the merge (`addressKeepsIdentityLinkTrusted`), the merge writes A's final address into `synced_email` in the same transaction, so a sign-in by that account keeps landing on the same person and a link untrusted before the merge stays untrusted. Reactivation from the panel and from the CLI refuses a merged person with `person_merged`; there is no undo. No connector is called and no task is queued: memberships in target systems belong to accounts, the accounts move with their grants, and the next reconcile sees the same picture. `previewPersonMerge` and the merge run the same evaluation; the preview reads a consistent snapshot, the merge repeats the evaluation under row locks. A merge is refused as a whole with the full list of broken rules (`409 merge_blocked`, the list in `details.blockers`) and changes nothing: A and B have accounts in one system; both hold an open grant for one entitlement; B has a sign-in user; B has a grant in `pending` or `revoking` or a queued task on B or on a grant of B; B has an open request as author or beneficiary; both decided one request item; B has an open grant or (when it holds no open grant) an account row in a system whose connector derives the account from the person instead of an account row (`accountDirectory: derived` — VPN, SSH CA, Tailscale, Kubernetes), because the moved grant or account row would act under A's name; B owns a resource with a pending item of an open request where A is the author or the beneficiary, because A would become the approver of A's own request; an identity account of A or B would gain sign-in trust (`merge_identity_link_untrusted`); either person is disabled; either person is the admin. One `person.merged` event on A carries the actor, the ID and login of B, and the moved counts.
- **Cross-origin request guard.** Before parsing request bodies or reading sessions, `api` enforces cross-origin rules against `app.baseUrl`: `OPTIONS` requests carrying `Origin` are rejected on every path (including `/api/auth/*` and SPA pages); paths outside `/api` or under `/api/auth/*` bypass the remaining checks (`better-auth` handles its own origin validation); safe methods (`GET`, `HEAD`, `OPTIONS` without `Origin`) pass; unsafe `/api/*` methods require `Sec-Fetch-Site` in `{"same-origin", "none"}` or (when `Sec-Fetch-Site` is absent) an exact `Origin` match; requests omitting both headers pass (non-browser clients). Failures return `403 forbidden` (`cross_origin_request`) with no `Access-Control-Allow-*` headers.
- **Visibility controls.** `accessVisibility` (`all`, `owners_admins`, `admins`) and `requestVisibility` (`all`, `participants`) restrict read views and catalog duplicate/pending markers independently; conflict responses mask hidden items behind `request_unavailable` and block non-admin requests for others with `request_for_others_closed` when `requestVisibility` is `participants`.

### Package Layering

Dependency direction is enforced bottom-up by `bun run layers:check` ([`scripts/check-layers.ts`](../scripts/check-layers.ts), [`scripts/package-layers.json`](../scripts/package-layers.json)):

1. **Tier 0:** `@dopusk/config`, `@dopusk/i18n` (only `@dopusk/config` reads `process.env` / `Bun.env`, alongside `apps/*/src/main.ts` composition roots).
2. **Tier 1:** `@dopusk/observability`, `@dopusk/connector-kit`, `@dopusk/contract` (`createApp(handlers)`, zod DTOs, OpenAPI, `App` type for Eden Treaty).
3. **Tier 2:** `@dopusk/db` (Kysely client, migrations, `pg-boss` setup, role grants).
4. **Tier 3:** `@dopusk/core` (domain use cases and state machines; pure runtime: forbids `Bun.*`, runtime `node:*`, `fetch`, and `elysia`; uses `Clock` rather than `Date.now()`).
5. **Tier 4:** `@dopusk/connector-keycloak`, `@dopusk/connector-github`, `@dopusk/connector-gitlab`, `@dopusk/connector-google-workspace`, `@dopusk/connector-kubernetes`, `@dopusk/connector-postgres`, `@dopusk/connector-ssh-ca`, `@dopusk/connector-tailscale` (Tailscale and Headscale), `@dopusk/connector-vpn`, `@dopusk/notify`, `@dopusk/ui`.
6. **Apps:** `apps/api`, `apps/worker`, `apps/cli`, `apps/web`, `apps/mcp` (thin adapters over `core` and `contract`), `apps/site` (static landing page), `apps/telemetry` (separately deployed Cloudflare Worker for usage reports), and the standalone `apps/vpn-agent`.

`core`, `apps/api`, and `apps/web` may import from `connector-*` only through the network-free `/schema` subpath. The VPN connector exposes its WebCrypto profile sealing helpers through this subpath. [ADR-0009](adr/0009-vpn-module.md#5-profile-delivery-by-email-and-browser-download)

---

## 2. Data Model

The canonical PostgreSQL 18 schema is defined by the TypeScript migrations in [`packages/db/src/migrations/`](../packages/db/src/migrations/) and verified against [`packages/db/schema.dump.sql`](../packages/db/schema.dump.sql) via `bun run db:schema:check`:

- [`001_domain_schema.ts`](../packages/db/src/migrations/001_domain_schema.ts) — 17 domain tables, constraints, indexes, and append-only audit triggers.
- [`002_auth_schema.ts`](../packages/db/src/migrations/002_auth_schema.ts) — 4 `better-auth` tables (`auth_*`).
- [`003_app_role_grants.ts`](../packages/db/src/migrations/003_app_role_grants.ts) — least-privilege grants for `dopusk_app`.
- [`012_entitlement_managed_by.ts`](../packages/db/src/migrations/012_entitlement_managed_by.ts) — who manages each access item (`entitlement.managed_by` defaults to `dopusk`). PostgreSQL permits only `off` and `observe` reconciliation for items managed by `leads`.
- [`013_entitlement_tags.ts`](../packages/db/src/migrations/013_entitlement_tags.ts) — bounded `entitlement.tags` array with an empty default and GIN index for containment queries.

- [`014_grant_level_change.ts`](../packages/db/src/migrations/014_grant_level_change.ts) adds level-change and peer revocation items. The partial unique index allows one `pending` or `approved` change per grant.
- [`016_vpn_device.ts`](../packages/db/src/migrations/016_vpn_device.ts) adds VPN devices and accepts `issue_vpn_profile` in the outbox with `grant_id` as its sole subject.
- [`018_entitlement_link.ts`](../packages/db/src/migrations/018_entitlement_link.ts) adds `entitlement.link_mode` with default `auto` and the nullable manual address `entitlement.link`.
- [`019_vpn_profile_pickup.ts`](../packages/db/src/migrations/019_vpn_profile_pickup.ts) allows `browser` as a peer device origin and creates the `UNLOGGED` pickup table.
- [`020_enable_account_operation.ts`](../packages/db/src/migrations/020_enable_account_operation.ts) accepts `enable_account` in the outbox with `person_id` and `system_id` as its subject.
- [`021_external_account_synced_email.ts`](../packages/db/src/migrations/021_external_account_synced_email.ts) adds the nullable `external_account.synced_email`, the address the profile sync wrote to the linked person.
- [`022_auth_user_email_identity.ts`](../packages/db/src/migrations/022_auth_user_email_identity.ts) canonicalizes `auth_user.email` in code using Unicode NFC, JavaScript edge whitespace trimming, lowercasing, and NFC again; it refuses canonical duplicates and adds no index, as `auth_user_email_key` from migration 002 already keeps the stored value unique.
- [`023_person_merged_into.ts`](../packages/db/src/migrations/023_person_merged_into.ts) adds the nullable `person.merged_into`, the person a merged person was merged into; a check constraint allows the mark only on a disabled person and never on the person itself.
- [`025_person_canonical_email.ts`](../packages/db/src/migrations/025_person_canonical_email.ts) canonicalizes stored `person.email` and `external_account.synced_email` values in code with `normalizeEmail` (mapping empty/whitespace-only addresses to `null`), refuses canonical duplicates among `employee` and `guest` rows, and replaces the `lower(email)` unique index `person_email_uq` with a direct index on `email`.

Assign each new migration its number when merging it into the delivery branch. Leave gaps below the latest applied migration unused.

### Entities

| Group | Tables | Purpose and key invariants |
|---|---|---|
| **People & Auth** | `person`, `external_account`, `auth_user`, `auth_session`, `auth_account`, `auth_verification` | `person` holds `login`, `kind` (`employee`, `guest`, `legacy`, `service`), and `status` (`pending`, `active`, `disabled`); email is canonicalized and unique for `employee` and `guest`. `external_account` maps `(system_id, external_id)` and at most one account per `(system_id, person_id)`. `auth_user` links `person_id UNIQUE` and `locale` (`ru`, `en`). A person merged into another stays in the table as `disabled` with `merged_into` set to that other person. `auth_account` enforces zero stored tokens/passwords. |
| **Catalog & Settings** | `target_system`, `entitlement`, `system_owner`, `entitlement_owner`, `setting` | `target_system` rows are synced from `systems[]` config by `dopusk migrate` and store system `mark` (0–11) and cached favicon (`<= 64 KiB` PNG/ICO). `entitlement` enforces one item per `(system_id, external_ref->>'object')`, `approval_class` (`standard`, `privileged`), `term_policy` (`class`, `fixed`, `perpetual`), `reconcile_mode`, `revision`, and `retired_at`. Admins set canonical catalog tags on `entitlement.tags`. Edits increment the revision and record tags in the catalog audit snapshots. Tag counts are derived from entitlements in the caller's catalog view. Owners on `system_owner` keep read/oversight visibility across the system and serve as primary owners where no `entitlement_owner` is configured; `entitlement_owner` defines item-level owners that override `system_owner` in the primary approval pool while leaving `system_owner` as fallback. `setting` stores admin working rules in `jsonb` with optimistic `revision`. |
| **Requests & Grants** | `request`, `request_item`, `approval`, `access_grant` | `request` (`access`, `onboarding`, `offboarding`) status is derived by `core`, never set manually. `request_item` (`grant`, `extension`, `level`, `revocation`) stores the selected `level` when the connector supports levels and enforces unique `(request_id, entitlement_id)` and `cancel_reason`. `approval` enforces one decision per `(request_item_id, step)` (`1` or `2`) and one per `(request_item_id, approver_id)` (distinct approvers). `access_grant` (`request`, `import`, `bootstrap`) stores the issued `level` and enforces at most one open grant (`pending`, `active`, `revoking`) per `(person_id, entitlement_id)` via `access_grant_open_uq`, and `revoke_reason` (`expired`, `manual`, `given_up`, `offboarding`). |
| **VPN devices** | `vpn_device` | Each device belongs to one grant for one endpoint. Rows hold public credentials, addresses, certificate metadata, `origin` (`browser`, `own_key`, `emailed`, `imported`), and delivery and revocation timestamps. Addresses and public keys are unique among active devices on an endpoint. Certificate issuer and serial pairs are unique across device history. |
| **VPN profile pickup** | `vpn_profile_pickup` | The `UNLOGGED` table defines one row per device, with a recipient, sealed profile remainder, and expiry for one-time browser pickup. |
| **Snapshot, Drift & Outbox** | `external_object`, `reconcile_run`, `drift_event`, `notification`, `outbox_task` | `external_object` caches `group`, `role`, `account`, and `membership` snapshots. `reconcile_run` records effective system `ceiling` and counts, including `object_found` and `account_found`. `drift_event` stores `details` and `last_error` (with nullable `entitlement_id` for `account` rows) and enforces at most one open `extra` per `(entitlement_id, external_account_id)`, one open `missing` per `grant_id`, one open `object` per entitlement, and one open `account` per `external_account_id`. Object drift has no account or grant and records `group_missing` or `roles.missing` and `roles.extra`. `notification` enforces unique `dedupe_key`. `outbox_task` accepts `sync_grant`, `issue_vpn_profile`, `ensure_account`, `disable_account`, `enable_account`, `issue_ssh_certificate`, `apply_entitlement`, `refresh_snapshot`, `check_connection`, `notify`, and `resolve_drift`, with partial uniqueness on `idempotency_key` where `status = 'queued'`. |
| **Audit** | `audit_event` | Append-only log (`actor_kind`: `user`, `system`, `agent`, `action`, `object_type`, `object_id`, `correlation_id`, `details`). No foreign keys so history outlives deleted rows. |

WireGuard and AmneziaWG profiles are issued by email or prepared for browser pickup through the API. Their devices require a public key and tunnel address. The schema accepts `emailed`, `imported`, and `browser` as peer device origins. Every WireGuard and AmneziaWG device uses a preshared key (PSK). For browser delivery, PostgreSQL holds the PSK inside the sealed profile remainder in `vpn_profile_pickup`. Active imported OpenVPN devices require the certificate serial, expiration, and issuer. They can omit the public key and certificate PEM. Device writers derive the holder, system, and endpoint from the grant and its entitlement.

Resource links resolve when core reads a catalog card or a person's own grants. Mode `none` omits the link, `manual` reads `entitlement.link`, and `auto` reads `external_object.attrs.webUrl` from the matching top-level group in the same system. Core validates and normalizes both sources as HTTP or HTTPS without credentials and drops invalid addresses. Snapshot addresses also exclude loopback, unspecified, and link-local hosts. GitLab already records `webUrl` in its snapshot. Manual link changes are recorded with the other catalog settings in `catalog.changed` and enqueue no apply task.

For standard access, when an entitlement has active `entitlement_owner` rows, only eligible item owners enter its primary owner pool (`system_owner` rows are not included in the primary pool); when an entitlement has no active `entitlement_owner` rows, eligible `system_owner` rows form its primary owner pool. Whenever no primary item owner is eligible (unavailable or excluded), the owner pool falls back to eligible `system_owner` rows and then to eligible admins (recording `escalationReason: "no_other_owner"` in owner-only and owner-then-admin modes). In owner-or-admin mode, the pool combines effective owners (primary, or fallback system owners when all primary item owners are excluded) with eligible admins. In owner-only mode, both step 1 and step 2 follow the same primary -> system owner -> admin fallback chain. In owner-then-admin mode, step 1 follows that chain and step 2 is admins only. The author, beneficiary and previous approvers are excluded from every pool, while system owners retain read/oversight visibility over items and requests of their system. Privileged access increases remain admin-only, and a two-step item requires different approvers. An owner's downgrade or revocation of a co-owner's access has one step with a third owner or an admin. The holder and applicant are excluded. The decision audit records the escalation reason.

---

## 3. State Machines

### Request (`request.status`)

`request.status` is computed by `core`, never set manually:

- For `access` and `onboarding`: `recalculateRequestStatuses` ([`packages/core/src/catalog/request-status.ts`](../packages/core/src/catalog/request-status.ts)) derives status from item statuses (`pending` -> `in_progress` -> `completed` / `rejected` / `cancelled` / `failed`, or directly `pending` -> `completed` when all decided items provision immediately such as an approved extension), except `onboarding` stays `in_progress` (or enters `failed`) until `ensure_account` completes and `person.status` becomes `active`.
- For `offboarding`: `recalculateOffboardingStatus` ([`packages/core/src/offboarding/service.ts`](../packages/core/src/offboarding/service.ts)) tracks requests without items. An `offboarding` request starts in `in_progress` (or `completed` directly if there are no open grants to revoke and no `disable_account` tasks to run), remains `in_progress` while any grant is in `revoking` or any `disable_account` task is not `done`, enters `failed` when no queued tasks remain (`queuedCount === 0`) and at least one `disable_account` or revocation `sync_grant` task has `failed`, and becomes `completed` once all revocations and `disable_account` tasks finish.

```mermaid
stateDiagram-v2
    [*] --> pending : access or onboarding submitted
    [*] --> in_progress : offboarding submitted (with revocations or disable_account tasks)
    [*] --> completed : offboarding submitted (no revocations or accounts to disable)
    pending --> in_progress : all items decided, >=1 approved
    pending --> completed : all decided items provisioned immediately (e.g. extension)
    pending --> rejected : all items rejected
    pending --> cancelled : author cancelled or auto-cancel timeout
    in_progress --> completed : all approved items provisioned (and account active for onboarding), or offboarding finished
    in_progress --> cancelled : approved grant revoked before provisioning, 0 provisioned items
    in_progress --> failed : item, onboarding ensure_account, or offboarding disable_account/sync_grant failed
    failed --> in_progress : admin retry
    failed --> cancelled : offboarding cancelled remaining items, 0 provisioned items
    completed --> [*]
    rejected --> [*]
    cancelled --> [*]
```

### Request Item (`request_item.status`)

An `extension` item targets an existing `active` grant. Final approval updates its `expires_at` and marks the item `provisioned`. A `level` item stays `approved` until the connector confirms the selected level, then the worker updates the grant, marks the item `provisioned`, and records `grant.level_changed` in one transaction. Permanent failure or exhausted retries leave the old level and close the item as `failed`. A peer `revocation` item is `provisioned` when its approval puts the grant in `revoking` and queues the connector job.

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> approved : final approval step passed / queue new grant or level change
    [*] --> approved : direct downgrade by an owner or admin
    pending --> provisioned : extension or peer revocation approved
    pending --> rejected : approver rejected (comment required)
    pending --> cancelled : author_cancelled, retired, auto_cancel_timeout, offboarding, term_passed, already_granted, or grant_revoked
    approved --> provisioned : worker sync_grant succeeded
    approved --> cancelled : grant revoked before sync (grant_revoked, offboarding, term_passed)
    approved --> failed : sync_grant retries exhausted or permanent error
    failed --> approved : admin retry of an initial grant
    failed --> cancelled : offboarding of an undelivered initial grant
    provisioned --> [*]
    rejected --> [*]
    cancelled --> [*]
```

### Access Grant (`access_grant.status`)

At most one grant per `(person_id, entitlement_id)` can be in `pending`, `active`, or `revoking` at any time.

```mermaid
stateDiagram-v2
    [*] --> pending : item approved / enqueue sync_grant
    [*] --> active : imported or bootstrapped

    pending --> active : sync_grant provisioned membership
    pending --> failed : retries exhausted or permanent error
    pending --> revoking : early revoke, offboarding, or expired before sync in enforce / enqueue revoke
    pending --> revoked : expired before sync in observe or off / close locally

    failed --> pending : admin retry / enqueue sync_grant
    failed --> revoking : admin close or offboarding / enqueue revoke

    active --> active : extension approved (expires_at updated), level changed by connector, expiry reminder, or missing-drift re-grant
    active --> revoking : expired in enforce, manual revoke, holder giveUp, or offboarding / enqueue revoke
    active --> revoked : expired in observe or off / close locally

    revoking --> revoking : connector retryable error / retry with backoff
    revoking --> revoked : connector revoked membership or account absent
    revoking --> revoked : queued expiry revocation executes in observe or off / close locally

    revoked --> [*]
```

---

## 4. Reliability Guarantees

- **Transactional outbox.** State mutations, `audit_event`, `notification`, and `pg-boss` job enqueue (`apiBoss.send(name, data, { db: fromKysely(trx) })`) execute in one Kysely transaction ([ADR-0001](adr/0001-better-auth-and-pg-boss.md)). `outbox_task` is the durable log and result table for `202 { taskId }` -> `GET /api/tasks/:id` polling. Uniqueness on `idempotency_key` applies only while `status = 'queued'`, so completed or failed tasks can be retried cleanly.
- **Convergent `sync_grant` and lock-guarded `ensure_account`.** `sync_grant` locks the `access_grant` row (`FOR UPDATE`) and converges external state to the DB status (`pending` -> grant; `active` -> re-grant / update expiry; `revoking` -> revoke, or mark `revoked` if the external account does not exist). If the holder is disabled, `pending`/`active` grants switch to `revoking` (`offboarding`) instead of granting. If a `pending` grant expires before execution, `sync_grant` applies the expiry rules below and cancels the item (`term_passed`). `ensure_account` checks `person.status` under lock so an in-flight onboarding never creates an account after offboarding.
- **Level changes and withdrawal.** A per-grant advisory lock orders connector writes. The level worker releases its initial grant row lock before connector I/O so a concurrent revocation can commit. It rechecks the grant and item under the row lock before writing the new level. Revocation, expiry and offboarding cancel open changes. An expiry detected by the level worker follows the same effective-mode rules as scheduled expiry.
- When a grant becomes `revoked`, the same transaction stamps its active devices with the grant's `revoked_at`. This includes local closure on expiry in `observe` and `off`. Previously revoked devices retain their original timestamps.
- **Retries and error classification.** `retryable` connector errors retry with exponential backoff (up to 10 retries, `outbox.retryLimit`; delay from 30s to 10m, `outbox.retryDelay` and `outbox.retryDelayMax`) before marking `failed` and notifying admins; `permanent` errors fail immediately without retries.
- **Strict expiry.** Scheduled expiry checks run every 5 minutes (configurable). Expiry revokes membership through the connector only in effective `enforce` mode. In `observe` and `off`, dopusk closes expired grants locally. The same rule applies when a pending grant expires before sync or a queued expiry revocation executes. In `observe`, the next reconciliation reports any remaining membership as extra access. In `off`, reconciliation is disabled for the entitlement. Perpetual grants (`expires_at IS NULL`) are revoked only manually, by holder `giveUp`, or by offboarding (reconciliation never revokes grants in `dopusk`).
- **At-least-once email and deduped notifications.** `notification.dedupe_key` prevents duplicate notifications after restarts. When `notify.email.enabled` is true, participant emails are written in the same transaction as the domain change and sent by `worker`: people without an email or not `active` receive none, shared lowercase mailboxes collapse to one email, panel visibility (`canPersonSee`) is re-checked at send time, and SMTP delivery is at-least-once (preserving `Message-ID` on crash recovery). SMTP `4xx`/network/timeout errors retry; `5xx`/auth errors fail as `permanent`, recording only the error class and reply code (never raw server responses).
  - `request.submitted` -> `author` only (email-only event; never sent to a channel)
  - `vpn.device_created` -> `holder` only (email-only event)
  - `request.for_recipient` -> `beneficiary` (when submitted for another person)
  - `request.awaiting_approval` -> eligible approvers of the current step (excluding author, beneficiary, and previous-step approver; one email per item)
  - `item.approved` / `item.rejected` -> `author` and `beneficiary` (`beneficiary` for approved extensions)
  - `grant.active` -> `holder` and `author` (holder first for shared-mailbox locale)
  - `grant.expiry_reminder` / `grant.revoked` -> `holder`
  - `grant.level_change_failed` / `item.cancelled_grant_revoked` -> `holder` and `author`
  - `item.cancelled_by_requester` -> `beneficiary` only when `author != beneficiary`
  - `request.auto_cancelled`, `item.cancelled_retired`, `extension.cancelled_retired`, `extension.cancelled_grant_revoked` -> `author`
  - Admin/operational events (`grant.failed`, `revoke.failed`, `drift.*`, `secret.*`, `role.*`, `settings.changed`, `offboarding.completed`, `account.*`, `entitlement.*`, `cli.*`) -> notification channel only (no participant emails)
- **VPN profile email.** The VPN issuance job (`issue_vpn_profile`) sends WireGuard and AmneziaWG `.conf` profiles with QR codes, and OpenVPN `.ovpn` profiles without QR codes, directly through the worker's SMTP relay. The job uses no `notification` row for the profile email, which permits delivery to a holder in `pending` during onboarding. It checks the holder under lock and stops on `disabled`. [ADR-0009](adr/0009-vpn-module.md#5-profile-delivery-by-email-and-browser-download)
- **VPN browser pickup.** The grant holder orders a profile using the device and recipient public keys. The worker applies the peer, stores the sealed remainder and queues a device-creation email. The holder claims the remainder once with `Cache-Control: no-store`. The pickup transaction deletes the row, marks delivery and records an audit event. The worker's cleanup deletes expired pickups, revokes stale unclaimed browser devices, and queues grant synchronization every minute. It also finds stale reservations after the pickup table has been truncated. [VPN devices API](API.md#vpn-devices)
- **Reconciliation guarantees.** Effective mode for an entitlement is `min(entitlement.reconcile_mode, system.reconcileCeiling, global DOPUSK_RECONCILE_CEILING)`. Setting `DOPUSK_RECONCILE_CEILING=enforce` is rejected at startup; valid overrides are `observe` and `off` (logged as an audit event on worker start and surfaced as a banner in the panel). `enforce` has no circuit breaker or batch threshold: it removes all `extra` access and re-grants all `missing` access. Incomplete connector responses fail as errors rather than empty snapshots. Pairs with an open `pending` or `revoking` grant or an approved level change are excluded from drift comparison; `resolve_drift` re-checks grant state under lock (`disappeared` if an open grant appeared). Failed missing-drift re-grants leave the grant `active` and record `last_error`; automatic re-grant pauses while `last_error` is set and snapshot `details` remain unchanged. Manual enforcement of object drift queues `apply_entitlement` for the current entitlement revision, reusing a queued apply for the same revision. After each successful snapshot, reconciliation also records one open object drift item per catalog entitlement when the group is absent or its direct roles differ. A matching snapshot closes the item as `disappeared`. Object observation skips entitlements in `off`, retired entitlements, invalid connector references, and entitlements with a queued apply or an apply that finished after the snapshot. Runs count observed objects, and drift notifications count newly opened items. For linked accounts on systems with external account directories reporting `attrs.enabled`, reconciliation compares enabled state against person status under the effective system ceiling (`min(system.reconcileCeiling, global DOPUSK_RECONCILE_CEILING)`): under `enforce`, it automatically enqueues `enable_account` (active person, externally disabled) and `disable_account` (disabled person, externally enabled) on capable connectors, pauses retries while `last_error` is set on unchanged observations, re-checks the ceiling in the worker for automatic tasks, and closes drift as `enforced` on completion with audit and notifications (`drift.account_enabled`, `drift.account_disabled`, or `drift.account_failed` on failure); under `observe` (including global override), it enqueues zero account-state tasks ([ADR-0015](adr/0015-account-state.md)).
- **Append-only audit log.** `dopusk_app` holds only `INSERT` and `SELECT` on `audit_event`, backed by `BEFORE UPDATE OR DELETE` and `BEFORE TRUNCATE` triggers that raise an exception for all roles. Every event is also emitted to structured logs.
- **Audit hash chain.** Migration `007_audit_hash_chain` backfills `audit_event` in ID order under an exclusive table lock. New inserts take a transaction-scoped row lock on the chain head in the private `dopusk_audit` schema, assign a chain position, and store the predecessor ID and hash and a SHA-256 hash of the event. An after-insert trigger advances the head for rows that were inserted. The row, head and business changes commit together. The application role can append events through the triggers and has no direct access to the head or to the definer functions. `dopusk audit verify` uses the schema owner to check the event hashes, links and saved head in one snapshot, which also detects deletion of the last event. Acquire business row locks before the first audit insert, because the head lock is held until commit. PostgreSQL may abort one transaction with `40P01` if concurrent transactions acquire the locks in opposite order.
- **Backup restore and clock safety.** Restores follow the backup-restore runbook: start with `DOPUSK_RECONCILE_CEILING=observe` and `worker` at `0` replicas, inspect queued tasks and expired grants, then start `worker` and resolve drift before removing the ceiling override. `DOPUSK_CLOCK_FILE` is rejected at startup when `DOPUSK_ENV=production`.

---

## 5. Connectors and the Connector Kit

[`@dopusk/connector-kit`](../packages/connector-kit/src/index.ts) defines the shared contract between `core`/`worker` and external systems:

- **Interface (`Connector`):**
  - Required: `describe`, `check`, `listObjects`, `listMembers`, `grant`, `revoke`.
  - Optional capabilities: `ensureAccount`, `disableAccount`, `enableAccount`, `ensureEntitlement`, `devices`.
  - Idempotent outcomes: `changed` or `already` (plus `passwordSetupPending` on `ensureAccount` `already` when an invite email is still pending).
  - Error model: `ConnectorError` with `kind` (`retryable` | `permanent`), a closed `ConnectorErrorReason` code (`account_missing`, `group_missing`, `role_missing`, `level_not_allowed`, `system_denied`, `protected_account`, `email_missing`, `email_mismatch`, `mail_not_configured`, `system_unavailable`, `unknown`), optional `retryAfterMs`, and technical text kept out of UI responses.
- **Split `/schema` entry.** Each connector exposes `@dopusk/connector-<type>/schema` containing `ConnectorSchema` (`type`, `capabilities`, and `externalRef` zod schema with canonical `object: string`) with zero network dependencies, allowing `core` and `api` to validate catalog entries without importing connector runtime code. A schema can also supply `diffObject` to compare catalog settings with snapshot attributes. Keycloak uses this to compare direct realm and client roles by their canonical role keys.
- **Registry and extensibility.** `@dopusk/core` registers connectors through their `/schema` exports. The API builds an external reference schema for each configured system, and the CLI and worker share connection validation. The schemas describe group import support, the account directory, and credential requirements and labels. The worker registers runtime factories separately. `createConnector(registry, type, context)` passes the connection config and resolved secrets to the selected factory. A new connector adds its schema and factory registrations and passes the shared connector contract test suite.
- **Access levels.** A connector schema can expose `levels(object)`, ordered from least to most privileged. A member snapshot records the direct membership level in `attrs.level`. The catalog default and optional maximum constrain new requests, adoption of observed memberships, and every `sync_grant` that applies a level. An omitted maximum allows only the default. Approval copies the item level to the grant. Before account creation or connector I/O for a grant, the worker checks the target level against the item's current range using the configured ladder. A level outside the range fails permanently with `level_not_allowed`. The worker passes an allowed level through `GrantOptions.level`, and reconciliation compares the snapshot against the grant level. A grant with no stored level uses the catalog default during synchronization and reconciliation.
- `sync_grant` gives connectors with the `devices` capability the complete current set of unrevoked devices in `GrantOptions.devices`, including an empty array when the grant has none. The VPN connector sends in-progress browser reservations in the tunnel agent's required `preservePublicKeys` list. The agent retains listed peers and PSKs for the same account when they are already recorded in gateway state. The VPN module requires its own device storage and profile outbox operation, as specified by [ADR-0009](adr/0009-vpn-module.md).

### Name-based hierarchy

The admin API stores a shared role dictionary and ordered per-system naming patterns under the independent `setting.hierarchy` key. The absence of a setting gives the default dictionary and no configured patterns. An invalid stored value is logged and falls back to those defaults. A save checks the hierarchy revision and appends the audit event in the same transaction. The first save is serialized with other hierarchy writes.

Connector schemas can expose a pure `namingPath(object)` function. Keycloak uses its group path, Google Workspace uses the domain and group email's local part, and PostgreSQL uses the role name. The parser matches the end of the path with literal separators and up to four named parts. The first match wins. A position with a connector-level ladder is skipped. Positions with the same preceding path, pattern, application, environment and team are grouped together. Each higher rank covers every lower rank within that group. Equal ranks have no link.

Coverage combines GitLab ancestry, inferred naming links, and manual links within a system. The `entitlement_cover` table stores manual additions and suppressions, keyed by the covering and covered entitlements. A suppression applies to an inferred naming link. Each endpoint cascades on entitlement deletion. Manual replacement is serialized with hierarchy settings updates and records the change in the audit log in the same transaction. The links describe direct coverage pairs.

Coverage of a recipient is calculated from active, unexpired grants on the covering entitlements, including retired positions with active grants. Catalog and request reads check visibility using owners of the covering entitlement. New requests may include covered access. A visible grant covering the selected level for the full requested term requires justification. GitLab inheritance sets a minimum request and grant-change level. The audit event `request.sent` captures the covering entitlement at submission. Manual and naming links affect catalog and request behavior. Reconciliation follows the connector's own membership data.

The admin preview compares proposed and saved name-based relationships in a read-only database transaction. It includes retired positions because their grants can still be active. Relationships are computed from the current catalog and settings. This preview leaves reconciliation, grants and requests untouched.

### MVP Connectors

- **GitHub (`@dopusk/connector-github`).** A dedicated GitHub App installation manages scoped team membership and, when explicitly enabled, direct organization membership. [ADR-0006](adr/0006-github-app.md)
- **Google Workspace (`@dopusk/connector-google-workspace`).** A service account manages direct membership of scoped Google Groups and reads directory users. Workspace account administration stays in Google. [ADR-0005](adr/0005-google-workspace-service-account.md)
- **SSH CA (`@dopusk/connector-ssh-ca`).** The panel requests a certificate through `POST /api/ssh/certificates` and polls the resulting task. The worker signs with an Ed25519 CA key kept in its environment. Systems exposes the host trust configuration and People exposes certificate history. [ADR-0008](adr/0008-ssh-certificate-authority.md)
- **VPN (`@dopusk/connector-vpn`).** The worker manages WireGuard, AmneziaWG, and OpenVPN devices through the gateway agent (`GET /v1/info`, `GET /v1/endpoints/:id/members`, `PUT`/`DELETE /v1/endpoints/:id/members/:account`) and prepares profiles for email or browser pickup. For OpenVPN, the worker signs ECDSA P-384 client certificates (`CN=<account>.<deviceId>`, random positive 128-bit serial, `clientAuth` EKU) using `secrets.openvpnCaKeyEnv` (and optional `secrets.openvpnCaKeyPassphraseEnv`) against `connection.endpoints.<id>.caCertificate` (requires `basicConstraints` `CA:TRUE` and `keyUsage` `keyCertSign`), attaches the `tls-crypt` or `tls-auth` key from `secrets.openvpnTlsCryptKeyEnv`, and embeds `serverCa` from the agent snapshot to render `.ovpn` profiles (emailed as `.ovpn` attachments without QR, or sealed with ML-KEM-768 + X25519 into `vpn_profile_pickup` for one-time browser pickup and assembly with an in-tab P-384 key without QR). On OpenVPN revocation, `PUT`/`DELETE` removes the serial from the active set; the agent persists a monotonic revocation tombstone, writes an empty `0644` decimal-serial marker file into `revocationDir` (read by OpenVPN `crl-verify <revocationDir> dir` without restarting OpenVPN), disconnects active sessions via `kill` on the OpenVPN management Unix socket, and rejects any later `PUT` of a revoked serial with `409 credential_revoked`. The agent's 60-second loop restores missing markers, repairs marker permissions, and retries unconfirmed disconnections on endpoints in `enforce`. For reconciliation, `GET /v1/info` reports `serverCa` and `revocationDir`/`management` health (surfaced by `check()` as `vpn_revocation_dir_missing` and `vpn_management_unavailable`), and `GET /v1/endpoints/:id/members` reports managed serials (with `lastSeenAt` from management `status 3`) and unmapped serials (`account: null`, `extra` drift). Endpoints in `readOnly` serve snapshots and refuse mutations. In `enforce`, reconciliation re-applies the active device set for a mapped account that is missing on the gateway and revokes mapped extra accounts (`account !== null`); unmapped serials (`account: null`, exposed as `unmanaged <serial>`) are recorded as `extra` drift, but their automatic removal is refused with `unmanaged_access`, so they are revoked locally on the gateway with `dopusk-vpn-agent revoke`. CLI CA initialization (`dopusk vpn-ca init`) is available, `dopusk-vpn-agent import` and `revoke` handle easy-rsa `index.txt` adoption and local unmanaged serial revocation, and catalog member import adopts existing devices, while live peer import for WireGuard and AmneziaWG remains planned. [VPN devices API](API.md#vpn-devices) · [ADR-0011](adr/0011-vpn-agent-on-gateway.md)

- **Tailscale and Headscale (`@dopusk/connector-tailscale`).** Both types validate scoped membership in existing policy groups. The policy clients use Tailscale ETags and Headscale's `updatedAt` to protect edits. A concurrent Headscale edit can still occur after the final version check ([ADR-0010](adr/0010-tailscale-connector.md)).
- **Keycloak (`@dopusk/connector-keycloak`, Keycloak >= 26.8.2).** Manages groups, realm/client role mappings, group membership, account creation (`UPDATE_PASSWORD` action email), and account disable + session logout via a confidential service client under FGAP v2 ([ADR-0002](adr/0002-keycloak-service-client.md)). Enforces built-in and configured `forbiddenRoles` using whitespace-trimmed canonical role names (`canonicalRoleName`), both at catalog validation time and against transitive composite role closures marked during snapshot refresh.
- **GitLab (`@dopusk/connector-gitlab`).** Manages `group:<path>` and `project:<path>` memberships with `expires_at` and a default `level` (`guest`..`owner`) per entitlement and an optional `maxLevel` at or above it, plus optional OIDC-linked account creation and user blocking. Uses a dedicated admin PAT (`api`, plus `admin_mode` when enabled) with defense-in-depth `connection.scope` (`groups`, `projects`, `usernamePrefix`) and `protectedAccounts` for account operations (ordinary memberships of active administrators and configured accounts remain reconcilable; `root` and the token account also remain protected from membership changes) ([ADR-0003](adr/0003-gitlab-admin-token.md)).

- **Kubernetes (`@dopusk/connector-kubernetes`, Kubernetes >= 1.30).** A target system represents a cluster. A catalog item identifies an allowlisted namespace (`ns:<namespace>`) or the cluster (`cluster`). Each scope has its own ClusterRole ladder. Cluster access requires `scope.cluster: true`. The connector derives the Kubernetes username from the person's OIDC `sub` or email and the cluster's prefix. The worker's dedicated ServiceAccount manages its RoleBindings and, when enabled, ClusterRoleBindings. It creates a replacement before deleting previous bindings. Deletion covers all owned bindings in the target scope, including retired levels, with UID and resource version preconditions. The snapshot includes direct users on the relevant ladder and dopusk-owned bindings at retired levels. Reconciliation uses these observations. For an active grant on a lead-managed item, it skips the level comparison when the observed role is outside the ladder. Import accepts levels allowed by the catalog item. RBAC grants `bind` on named roles, and admission policies restrict writes to managed binding shapes and subjects. The cluster policy is mandatory when cluster access is enabled. The connection check verifies it with an allowed and a denied dry-run create. See [ADR-0007](adr/0007-kubernetes-rbac.md).

### PostgreSQL targets

- **PostgreSQL (`@dopusk/connector-postgres`, PostgreSQL >= 16).** Each target is a separate system with a worker-only connection URL and a pool of up to two sessions. A catalog item's `external_ref.object` names a pre-existing, allowlisted group role. The worker creates passwordless roles, sets up configured authentication memberships at creation, and manages direct access group memberships. Personal roles keep sign-in after the last revoke. JIT roles start at `NOLOGIN` and allow sign-in while they hold an access group. A per-account advisory lock serializes changes. The worker commits `NOLOGIN` before terminating sessions and releases the lock after termination, so a concurrent grant cannot re-enable sign-in before cleanup. The snapshot uses the existing account, group and membership kinds, including direct members that cannot sign in. The deployment configures authentication and the privileges of each group role. See [ADR-0004](adr/0004-database-access.md).

---

## 6. Sizing Targets and Operational Defaults

- **Scale target:** ~100 managed users on a single PostgreSQL 18 instance with 1–2 `api` replicas and 1 `worker` replica.
- **Latency targets:** entitlement provisioning within 2 minutes of final approval (when the target system is reachable); web page render within 2 seconds.
- **Database connection budget:** `db.maxConnections` (default `10`) plus `pg-boss`'s internal pool (default `10`) per `api` and `worker` replica (plus transient `migrate` pools during rollouts). Use direct connections or session-mode pooling (not transaction-mode pooling) because `pg-boss` and advisory locks use session state.
- **Default intervals and limits:**
  - Expiry sweep: `5m` (`lifecycle.expiryEvery`)
  - Snapshot & reconciliation: `15m` (`snapshot.interval`)
  - Expiry reminders: daily at `06:00` UTC (default class schedule `14, 7, 1` days)
  - Secret expiry check: daily at `03:00` UTC (`30`, `7`, and `0` day warnings via `secretExpiresAt`)
  - Outbox retries: up to `10` (`outbox.retryLimit`), `30s` initial delay, `10m` max delay (`outbox.retryDelay`, `outbox.retryDelayMax`)
  - Session lifetime: `12h` (`auth.sessionLifetime`)
  - Default DB settings: `autoCancelDays = 14`, `extensionWindowDays = 14`, `registration.mode = closed`, `defaultLanguage = en`
  - System favicon cache: `PNG` or `ICO` up to `64 KiB` (no SVG, no JS execution, no cross-host redirects)

---

## 7. Known Limitations and Residual Risks

1. **Keycloak 26.8.2 FGAP v2 `Users:manage`, `Users:map-roles`, and `Groups:manage` granularity.** FGAP v2 does not separate disabling users (`PUT /users/{id}`) from editing email / triggering `execute-actions-email` or resetting passwords (`PUT /users/{id}/reset-password`) on unprotected accounts, does not split direct role removal from role assignment on `Users:map-roles` (so any non-forbidden role, including `default-roles-<realm>`, can be assigned or removed on unprotected accounts), and `Groups:manage` allows deleting any realm group ([ADR-0002](adr/0002-keycloak-service-client.md)). Mitigations: explicit negative overrides (`dopusk-users-deny-protected`, `dopusk-roles-deny-forbidden`) for `dopusk` admins, break-glass accounts, and privileged roles, read-only user-profile `email`, secret isolation in `worker`, audit logging, `observe` ceiling before `enforce`, and `connection.directRoles.mode: ignore` for installations that do not grant `Users:map-roles`. Revisit when upgrading Keycloak.
2. **Keycloak server version invisibility.** Realm-scoped service clients receive no `systemInfo.version` on `GET /admin/serverinfo`; `check()` emits a version-unknown warning and operators verify `>= 26.8.2` during installation/upgrades.
3. **Static composite-role closure in Keycloak FGAP.** `dopusk-roles-deny-forbidden` stores a setup-time snapshot of forbidden composite role IDs (covering both group and direct user role mappings), and snapshot-based catalog rejection catches new wrappers only after the next successful snapshot refresh. Re-run `bun run keycloak:setup` after any role-hierarchy change ([ADR-0002](adr/0002-keycloak-service-client.md)).
4. **Instance-wide GitLab admin token.** GitLab PATs cannot scope user creation or blocking to specific groups ([ADR-0003](adr/0003-gitlab-admin-token.md)). Mitigations: dedicated service admin account, 1-year expiry with 30/7-day alerts, `connection.scope` guards in the connector, `protectedAccounts`, `redirect: "manual"`, and secret isolation in `worker`.
5. **Shared DB role (`dopusk_app`) between `api` and `worker`.** Isolates connector secrets from `api` rather than preventing DB-level tampering if `api` were compromised.
6. **Non-instantaneous revocation in target tools.** Existing OIDC sessions or PATs in external systems remain valid until their own TTL expires even after membership revocation or account disablement. A Tailscale or Headscale group revoke updates the control-plane policy. Devices must receive the updated policy, and existing connections can outlast the change. Offboarding also suspends the Tailscale user or expires personal Headscale nodes and pre-auth keys.
7. **Manual offboarding trigger.** There is no HRIS integration in MVP; an administrator initiates offboarding manually.
8. **Cross-origin guard scope.** Browsers that send neither `Sec-Fetch-Site` nor `Origin` on unsafe requests pass the cross-origin guard alongside non-browser clients.
9. **PostgreSQL expiry depends on the worker.** PostgreSQL role memberships have no expiry timestamp. If the worker is down at expiry, access and JIT sign-in remain available until it processes the last revoke and terminates sessions. A personal account can still sign in after its last membership is revoked, until offboarding disables it. The `expired_to_revoked_duration_seconds` metric measures completed revocation delay. `DopuskExpiredGrantsUnrevoked` alerts on grants still pending revocation after expiry. See the [connector failure and queue backlog runbook](runbooks/connector-failure-queue-backlog.md).
10. **Tailnet credential privileges.** A Tailscale OAuth secret with `policy_file` can replace the whole tailnet policy, and `users` permits account administration. A Headscale API key has server-wide admin privileges. The worker holds dedicated credentials and applies the configured scope in the connector. See [ADR-0010](adr/0010-tailscale-connector.md).
11. **Kubernetes expiry and delegation.** RoleBindings and ClusterRoleBindings have no expiry and stay in force until the worker removes them. Open `exec`, `attach`, `port-forward` and `watch` streams may continue after removal. The built-in `edit` role can read Secrets and run pods under ServiceAccounts in the granted scope, so credentials obtained before revocation can outlive it. The built-in `admin` role can delegate access through namespaced RBAC. Group membership, namespace Roles, external bindings to roles outside the relevant ladder and bindings at another scope can give independent access. Cluster-scoped delete permission spans ClusterRoleBindings. The mandatory cluster admission policy evaluates the stored binding before deletion to protect external and system bindings.
12. **Account-state reconciliation scope.** Account-state drift and `enforce` cover connectors that report `attrs.enabled` (Keycloak, GitLab, Google Workspace, GitHub — with automatic enforcement on connectors supporting `enableAccount` / `disableAccount`); PostgreSQL (`canLogin`, where JIT `NOLOGIN` between grants is expected) and Tailscale/Headscale are not covered. Direct Keycloak user roles outside the managed group model are not reconciled as drift. Accounts deleted in non-identity systems are marked **Not in system**, can be unlinked manually by administrators, and under effective `enforce` (when `systems[].reconcileRestoreDeletedAccounts` is not `false` and the connector supports `ensureAccount`) are automatically unlinked and restored for active non-merged people with active `enforce` grants; deleted accounts in `auth.identitySystem` are never automatically unlinked or recreated ([ADR-0015](adr/0015-account-state.md)).

---

## Related Documentation

- [ADOPTION.md](ADOPTION.md) — IaC boundary (`removed` blocks) and `import` -> `observe` -> `enforce` rollout.
- [API.md](API.md) — canonical HTTP route table and error envelope.
- [ADMIN.md](ADMIN.md) — operational guide for settings, catalog, import, reconciliation, and secret rotation.
- [INSTALL.md](INSTALL.md) — Kubernetes/Helm deployment, secrets, and connector setup.
- [USER.md](USER.md) — end-user guide.
- [STACK.md](STACK.md) — pinned runtime and library versions.
- [runbooks/](runbooks/) — incident, restore, role-change, and compromise runbooks.
- [adr/](adr/) — architecture decision records ([ADR-0001](adr/0001-better-auth-and-pg-boss.md), [ADR-0002](adr/0002-keycloak-service-client.md), [ADR-0003](adr/0003-gitlab-admin-token.md)).

## OIDC providers

- **OIDC providers.** `auth.providers[]` configures one or more sign-in issuers with stable IDs. Each optional `system` scopes external-account matching and creation to that provider's subjects; without it no external account is matched or created. `hostedDomain` is checked only for its provider. Optional per-provider `require` (`claim` and `anyOf`) is checked only against the verified ID token on every sign-in before any database writes, refusing mismatches with `membership_required`. `auth.identitySystem` still selects the primary identity system for onboarding. Cross-provider account linking is enabled (`disableImplicitLinking: false`), with `trustedProviders` left empty and the linking decision enforced in dopusk (`validateUserInfo` / `evaluateOidcSignInWithBootstrap`) per provider `emailTrust` (`claim` | `always` | `never`) using normalized email matching, verified local email, active unbanned user/person checks, and atomic `auth_account` + `auth_account.linked` audit writes. See [ADR-0013](adr/0013-oidc-provider-list.md) and [ADR-0014](adr/0014-oidc-email-trust-and-linking.md).
