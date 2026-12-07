# dopusk Testing Policy

`dopusk` aims to keep automated tests focused on what is expensive to break rather than chasing coverage thresholds. This document is the canonical testing policy and scope ("Tests — minimum").

Related docs: [ARCHITECTURE.md](ARCHITECTURE.md), [API.md](API.md), [STACK.md](STACK.md), and [AGENTS.md](../AGENTS.md).

---

## Tests — minimum

Goal — finish the MVP quickly rather than chase coverage. Test only what is expensive to break. This list is canonical: the "— test" marker appears only on criteria from it.

- **`bun test`** (PostgreSQL in testcontainers) — critical rules only:
  - who can approve: own request, privileged access, two approvals by different people;
  - durations and revocation on expiry;
  - `sync_grant`: granting, revocation, race "revoked while grant is in flight";
  - `sync_grant`: a level outside the item's current range fails before the connector call — test;
  - VPN devices — test the active device set sent to capable connectors, atomic revocation through the connector and on local expiry, the grant-only subject of `issue_vpn_profile`, OpenVPN imports without a public key or certificate PEM, the serial requirement for emailed and browser OpenVPN devices, and the origin and public-key constraints for WireGuard and AmneziaWG. Test that browser peers can be recorded as delivered and that the pickup table is unlogged with zero table and TOAST autovacuum thresholds.
  - VPN profile issuance — test that the private key and PSK stay out of PostgreSQL, logs, and audit; the worker applies the device before sending email; an SMTP retry revokes the undelivered device and generates fresh keys; disabled holders receive neither a device nor email; WireGuard and AmneziaWG 1.0 profiles match their expected configuration. For OpenVPN email issuance — test that the device private key, CA private key, CA passphrase, and `tls-crypt` key stay out of PostgreSQL, logs, and audit; the device is applied before sending email without a QR code and an SMTP retry revokes the serial and issues a new one; incompatible VPN accounts (colons or over-length for CN) fail permanently with `vpn_account_unsupported` before reserving a device or signing while keeping the grant active; and the `.ovpn` profile matches the reference.
  - VPN profile delivery — test that WireGuard and AmneziaWG browser issuance uses the submitted X25519 public key and stores a five-minute sealed profile with a private-key placeholder. Only the intended recipient can open it. Check that the PSK stays out of database tables and logs, a secret-free email notification is enqueued for the holder, and a retry reuses the device with a fresh PSK. Reject invalid device keys and stored tasks without a delivery mode. OpenVPN browser issuance signs the submitted P-384 public key and stores a five-minute sealed `.ovpn` with a private-key placeholder; the `tls-crypt` key stays out of plaintext tables and logs.
  - VPN pickup cleanup — test that an expired pickup is deleted and its unclaimed browser device is revoked with a `sync_grant` job. Check that cleanup also revokes stale unclaimed devices when the pickup table is empty, while claimed and recent devices stay active.
  - VPN reservation sync — test that a grant can revoke other devices while a browser reservation exists. The gateway preserves previously installed peers of the same account with their PSKs, skips unapplied reservations, and accepts a fresh PSK on retry. An invalid recipient key fails before reserving a device.
  - VPN device adoption — after an OpenVPN grant is imported, extending it and issuing a new device send the imported serials to the agent and revoke nothing; member import creates `imported` devices (OpenVPN serial/expiry/issuer and WireGuard/AmneziaWG key/address) in the same transaction as the grant; `dopusk-vpn-agent import` parses easy-rsa `index.txt` (`V`/`R`/`E`, hex serials, DN CN, expiry, and malformed lines) and `dopusk-vpn-agent revoke --endpoint --serial` revokes an unmanaged serial locally — test.
  - VPN profile email — test MIME attachments for the profile and tunnel QR, preservation of `notification` rows, and rejection of insecure production SMTP with `smtp_insecure` before connecting ([secret-email.test.ts](../packages/notify/test/secret-email.test.ts)).
  - VPN device API — test atomic profile enqueue on first grant activation without devices (including OpenVPN), distinct addresses and retained devices after parallel profile requests, valid public WireGuard, AmneziaWG, and OpenVPN metadata, OpenVPN email and P-384 browser-download acceptance alongside invalid-key rejection, rejection of extra body fields and key uploads outside the browser order, the route access matrix, Keycloak invitation eligibility, and API startup without VPN connector secrets.
  - VPN browser profile API — test that a holder's order queues only the submitted public keys, that invalid recipient and device key lengths return `validation`, and that a non-holder admin cannot order a download or claim a foreign pickup. Test concurrent pickup calls, expiry, `Cache-Control: no-store`, and that only a successful pickup records the delivery timestamp and audit event. The worker's profile delivery test verifies that the notice reaches the holder's email queue without secrets in `notification.payload`.
  - SSH certificates: only active people with their own active grants receive certificates; revoking a grant or disabling the holder while issuance is queued prevents issuance; certificate validity never exceeds grant expiry or system TTL, and principals are nonempty;
  - outbox: a job from a rolled-back transaction does not run, handler failure retries, idempotency key;
  - offboarding and its race with granting; an account already deleted in the system closes its offboarding step; reactivating a person queues `enable_account` for each account dopusk disabled, in the same transaction as the status change, and none for systems that cannot enable accounts;
  - offboarding unmanaged membership removal — test: after disabling an account, `disable_account` removes all its snapshot memberships within system scope (including unmanaged ones) and records the removed list in the task result, audit log, and offboarding progress; memberships of protected accounts, the connector's own account, import-excluded accounts, and out-of-scope objects remain untouched; `systems[].offboardingUnmanagedAccess: keep` preserves prior behavior and invalid values fail config loading at startup; one group failure does not block the rest and appears on the offboarding step as remaining with its reason; retrying an already-disabled account removes remaining memberships and returns `already` when nothing remains;
  - offboarding direct role removal (Keycloak) — test (Keycloak in testcontainers and unit stub): after disabling an account, the `disable_account` step removes every direct realm and client role of the account except the realm default role (`default-roles-<realm>` and its composition) and `connection.directRoles.keep` entries, and records the removed list in the task result, audit log, offboarding progress, and worker log; a role Keycloak refuses (HTTP 403) or whose request fails (HTTP 503) does not stop the removal of the others and appears on the offboarding step as remaining with its reason, a failed request as retryable; `systems[].offboardingUnmanagedAccess: keep` and `connection.directRoles.mode: ignore` send no role request and leave the roles in place; retrying an already-disabled account removes the roles that remained and returns `already` when nothing is left; the service account, a user holding `realm-management` roles, and a realm that reports no default role cause no role deletion;
  - profile sync from the identity account: a verified address that appears later is written with one `person.updated` event from `system`; an unverified or empty address changes nothing and matches nobody; an address held by another person is skipped without failing the snapshot or sign-in; a repeated snapshot or unchanged sign-in writes no audit; the full name follows the connection `nameFormat` (falling back to normalized `name` when `given_name` and `family_name` are absent on OIDC sign-in); filling title and team is audited; a disabled or merged person (including `auth_user`) is not touched; on OIDC sign-in (`source: oidc_sign_in`), only a provider bound to `auth.identitySystem` whose `(identitySystem, sub)` account belongs to the signing-in person syncs, `auth_user` and `/api/me` stay aligned under `auth_user_email_key` savepoint protection without raising `email_verified` from an unverified or `emailTrust: never` claim, and secondary providers never modify the profile;
  - person merge — test: merging B into A moves accounts, grants, requests, approvals, and ownerships to A in one transaction, queues no task and calls no connector, and the next reconcile reports no drift; an empty address on A is never filled from a `legacy` or `service` source; B stays as `disabled` with `merged_into` and reactivation from the panel and from the CLI refuses it with `person_merged`; each refusal rule (including an account row of B without open grants in a derived-directory system, `merge_derived_account_row`, and an untrusted identity link that would gain trust, `merge_identity_link_untrusted`) refuses the merge as a whole with the full list of broken rules and changes nothing; the preview shows the same moves and the same blockers as the merge; one `person.merged` event carries the actor, A, B, and the moved counts; an identity account trusted through the absent address or the mark of its holder keeps signing in to the kept person after the merge (with `synced_email` updated even when the snapshot also confirmed it), and a link untrusted before the merge stays untrusted;
  - member import matching: a member matched by neither account link nor email, whose new person would need a taken login, gets neither a person nor a grant and is reported as `possible_duplicate` with the login owner; only `createPossibleDuplicates` creates a separate person; the preview counts the people to create; the members step shows the candidate and sends the confirmation only after the admin selects it — test;
  - reconciler: extra and missing access, in-flight operations excluded, stale snapshot yields no conclusions; enforcement in `enforce` mode (extra and missing) and system ceiling `observe`;
  - reconciler excluded accounts: accounts in `connection.import.excludeAccounts` (by login and external ID) skip extra and missing drift and enqueue no enforcement tasks in `enforce` mode — test; open drift rows for excluded accounts close as `disappeared` on the next reconcile run — test; manual **Enforce** on an open drift row for an excluded account rejects with `protected_account` (`409` in core and permanent failure in worker `resolve_drift`) — test;
  - drift account source state and bulk removal: drift items report `account.sourceState` for `disabled_in_source` (snapshot `enabled: false` without dopusk disable; PostgreSQL `NOLOGIN` without `disabled_at` stays unset), `disabled_by_dopusk` (`disabled_at` set unless a snapshot read after `disabled_at` reports the account enabled again across Keycloak/GitLab/GitHub/PostgreSQL/Tailscale; Headscale keeps the badge), and `not_in_system` (absent from latest account-directory snapshot and memberships; omitted on derived-directory systems such as VPN or Kubernetes), omitting it otherwise — test; **Remove all access** (`POST /api/drift/accounts/:id/enforce`) queues `resolve_drift` for every open `extra` row of an account in that system without requiring a person link in any reconciliation mode, writes one summary audit event with the row count, refuses protected/excluded accounts (`409 protected_account`) and the caller's own account (`403 own_account`), rolls back atomically on failure, and reuses queued tasks idempotently without duplicates — test;
  - object drift: group existence and direct roles, no duplicate rows or notifications, and closure on a matching snapshot. Observation skips off or retired items and in-flight or newer applies. Observe queues no apply. Missing or forbidden catalog roles record an apply error.
  - reconciler account state — test: after each snapshot, linked account enabled state mismatches against person status (active person with `enabled: false`; disabled person with `enabled: true`) open one `kind: account` drift row, repeat runs neither create duplicates nor re-notify, and matching snapshots close it as `disappeared`; no row is opened when system ceiling is `off`, account is unlinked, protected (`connection.protectedAccounts` or active dopusk admin), bot, token account, in `connection.import.excludeAccounts`, when `enable_account` / `disable_account` is already queued or completed after snapshot start, or when the connector reports no enabled state (or uses a derived directory); manual `POST /api/drift/:id/enforce` (available in `observe` too) enqueues `enable_account` / `disable_account` and writes an audit event, rejects the caller's own account with `403 own_account`, and `disable_account` reaches the connector even when `disabled_at` is already populated; under effective `enforce` (`min(systems[].reconcileCeiling, DOPUSK_RECONCILE_CEILING)`), reconciliation automatically enqueues `enable_account` (A2) and `disable_account` (B2) with `payload.driftEventId`, audit, and `enforced` count on capable connectors, enqueues zero tasks under `observe` or global `DOPUSK_RECONCILE_CEILING=observe` override, and pauses automatic retries while `last_error` is set on unchanged observations; worker completion closes the drift row as `enforced` with audit and notification (`drift.account_enabled` / `drift.account_disabled`), permanent failure records `last_error` with `drift.account_failed`, and automatic tasks re-check the effective ceiling in the worker.
  - roles: cannot elevate self, cannot remove the last admin, closed plugin routes;
  - sign-in registration from admin settings: unknown person rejected by default, exact email-domain match, change applies on the next sign-in, existing users unaffected;
  - initial setup state: open steps computed from data, idempotent completion with one audit event, settings revision unaffected;
  - visibility of other people's access and requests per settings;
  - leads management mode — test: `leadsManagementEnabled` is off on a fresh installation and after an update that does not set it, and persists when an administrator turns it on and off; while it is off, create and update with `managedBy: leads` return `409` (`leads_management_disabled`); it cannot be turned off while catalog items use the mode: `409` (`leads_management_in_use`) with the number of items and no setting changed ([catalog.test.ts](../apps/api/test/catalog.test.ts));
  - Resource links — test that only valid HTTP(S) addresses without credentials reach the API from either source, the configured mode selects the link, and unusable snapshot URLs are omitted. Keycloak derivation prefers the Home URL and skips built-in and bearer-only clients, unrestricted wildcard redirects, and loopback redirect addresses. Ambiguous candidates produce no automatic link.
  - Manual external account links and deleted accounts — test system-scoped login lookup, admin-only link and unlink, audit attribution, conflict on reassignment, preservation of automatic links, and that linking a GitHub account without email attributes drift and allows importing its grants. Lookup, linking, and unlinking refuse the configured sign-in system (`403 identity_system_manual_link`). Lookup also refuses ambiguous logins, and linking/unlinking refuse the administrator’s own person. Accounts missing from the latest account-directory snapshot (`missingInSnapshot: true`, absent from both snapshot accounts and memberships, omitted when no snapshot exists yet or on derived-directory systems) can be manually unlinked on non-identity systems with actor-attributed audit (`method: "manual_missing"`), while in-snapshot non-manual links stay forbidden (`409 account_link_not_manual`), and `sync_grant` after unlink enqueues `ensure_account`. Under effective `enforce` on non-identity systems with `ensureAccount` and `systems[].reconcileRestoreDeletedAccounts` enabled (default `true`; invalid config values rejected), reconciliation automatically unlinks stale missing accounts of active non-merged people with active `enforce` grants (skipping protected, admin, excluded, disabled, merged, observe-only, and in-flight accounts), closes open account drift as `disappeared`, writes `external_account.unlinked` (`method: "reconcile_deleted_restore"`), and restores the account and membership via `sync_grant` → `ensure_account`, while performing zero auto-unlinks under `observe`, `DOPUSK_RECONCILE_CEILING=observe`, `reconcileRestoreDeletedAccounts: false`, or `auth.identitySystem`.
  - audit log is append-only;
  - The audit hash chain stays intact through concurrent inserts and upgrades of populated journals. `dopusk audit verify` reports altered or missing events and exits with a nonzero status.
  - Schema upgrades — test that migrations applied to the latest reachable published release's schema and migration history produce the current schema dump. The CI checkout includes release tags for this test ([upgrade-schema.test.ts](../packages/db/test/upgrade-schema.test.ts)).
  - Release planner — test that a plan with migrations added since the previous release reports `Rollback without restore: no` in the generated notes ([plan.test.ts](../scripts/release/plan.test.ts)).
  - Site and layer checks — test: `site:check` accepts any number of inline scripts on a page when each has its hash in that page's CSP `script-src` and `script-src` holds nothing else but those hashes (plus `'self'` when the page loads a local script); it rejects an inline script without a hash, a hash without a script, a script from another origin, and an unused `'self'`, and requires every `.js` file outside `/demo/` to be loaded by a page ([check-site.test.ts](../apps/site/test/check-site.test.ts)). `layers:check` reads imports from the frontmatter of `.astro` files: a deep import from an `.astro` file is a violation, and markup outside the frontmatter is not scanned ([check-layers.test.ts](../scripts/check-layers.test.ts)).
  - email delivery over SMTP against a local SMTP stub: one message with a text and an HTML part, subject and body in the recipient's language (RU and EN) with the default language as fallback, no external resources and escaped slots in the HTML;
  - emails to request participants, through the worker to the SMTP stub: every event of the recipients table reaches exactly its people; a request for oneself gives one email; people without an email or not `active` get none; a shared address gets one email while anyone there may still see the event; a repeated event creates no second email and a worker restart does not resend an email already marked sent (an SMTP transfer cut off before that mark may arrive twice with the same `Message-ID`, at-least-once — [ARCHITECTURE.md](ARCHITECTURE.md) §4);
  - `api` has no connector secrets, route permissions match [API.md](API.md).
- **Connectors.** Run the shared contract suite against a fake connector, Keycloak in testcontainers (one integration test covering group, membership, account), a GitLab stub, and PostgreSQL in testcontainers. GitLab scope guards — test, because a mistake is costly on a live instance. Enabling an account — test: `changed` once then `already`; GitLab unblocks only from `blocked` and refuses `ldap_blocked` and `banned` with a reason code; protected and token accounts are refused with no mutating request. PostgreSQL guards — test that the connector refuses an unlisted role, a protected or privileged account and a malformed name before writing, rejects an unmarked role collision by default, and reports a permanent error while another grantor's membership remains.
  - Keycloak direct role removal on revoke — test (Keycloak in testcontainers and unit stub): revoking a grant with both group membership and direct item roles removes both and records the removed roles in the result and log; revoking when only direct item roles are present returns `changed` once and `already` on repeat; the realm default role (`default-roles-<realm>` and its composition), `connection.directRoles.keep` entries, and roles of other items remain untouched; missing `Users:map-roles` (HTTP 403) removes group membership and fails permanently with `unmanaged_access`; `connection.directRoles.mode: ignore` makes zero user role requests and preserves prior responses; direct roles are read before removing group membership so a retry after a 503 role-read failure still returns `changed`; already removed direct roles are logged even when a subsequent role deletion fails.
  - PostgreSQL JIT — test that the last revoke sets `NOLOGIN` and ends sessions, and a concurrent grant and revoke for two different roles on the same account preserve sign-in.
  - GitHub runs the shared contract suite against a stub. GitHub scope guards — test: out-of-scope reads, grants, and revocations make zero HTTP requests.
  - Kubernetes read scope guards — test: member reads outside the namespace allowlist or in denied namespaces make zero HTTP requests.
  - Kubernetes binding lifecycle — test: with `scope.cluster` omitted or set to `false`, the connector makes zero requests to the ClusterRoleBinding endpoint. Foreign and system ClusterRoleBindings are preserved. Revocation removes dopusk-owned bindings at retired levels in both scopes and reports failures when deletion is denied or a binding remains. The connection check reports missing required cluster permissions and warns about excessive cluster permissions.
  - Kubernetes catalog import — test: the wizard uses the interface language for the whole-cluster row and imports the cluster draft under the stable object name, including from an older snapshot.
  - Tailscale and Headscale policy membership — test against stub APIs: edits preserve comments and bytes outside the selected array, invalid groups fail, repeated changes are idempotent, out-of-scope operations make zero requests, and concurrent edits trigger a reread or a retryable error.
  - Tailscale and Headscale lifecycle — test against stub APIs: a rejected policy check leaves the original policy in place, limited credentials or read-only policies prevent policy writes, and offboarding is idempotent and preserves protected accounts. Headscale retries offboarding after an unconfirmed node expiry and skips pre-auth keys already expired on the previous attempt.
  - GitHub membership behavior — test: owner team grants are idempotent, role mismatches for regular members are rejected, snapshots tolerate missing team metadata and unknown invitation roles, and organization mutations reject billing managers.
  - SSH CA — test with OpenSSH in testcontainers: `ssh-keygen` decodes the issued certificate and `sshd` accepts a valid certificate, while refusing an unauthorized principal, an expired certificate, and a certificate from another CA. Public-key parsing rejects private and unsupported keys without echoing their contents. An invalid or mismatched CA key prevents signing.
  - SSH CA extensions — test in the same fixture: unconfigured extensions issue only `permit-pty`, with no critical options, and support interactive sign-in. An explicit list replaces the default, and an empty list issues no extensions and supports non-interactive sign-in.
  - VPN gateway agent — test pinned mTLS and duplicate subjects, peer-only command batches, idempotent writes, the read-only guard, atomic state and local restore, reconciliation that preserves unmanaged peers and removes revoked keys, rejection of revoked keys on reissue, and AWG snapshots with unknown fields and recorded handshakes.
  - VPN connector — run the shared contract suite against the in-process gateway agent with a fake tunnel driver. Test rejection of an unpinned server certificate, retry on unavailability, public-only snapshots, connection warnings, startup rejection of OpenVPN without a CA key reference, rejection of raw VPN keys in system connection settings, and OpenVPN CN boundary handling (colons, 64-character CN limit at max device ID length, and revocation) through the real connector and agent.
  - OpenVPN CA — test: OpenVPN client certificates verify against an RSA and a P-384 CA and fail against another CA; issuer equals the CA subject byte for byte; `clientAuth`, not a CA, positive 128-bit serial; a mismatched CA key is rejected; `vpn-ca init` never prints the key and writes it `0600`.
  - VPN profile seal — test WireGuard and OpenVPN profile round trips and rejection of changed ML-KEM ciphertext, a changed AES-GCM tag, a different recipient, mismatched recipient keys, a different task context, and an unknown envelope version.
  - VPN tunnel QR — decode the PNG QR code back to the original WireGuard and AmneziaWG profiles ([qr-png.test.ts](../packages/connector-vpn/qr-png.test.ts)).
- **Frontend.** Vitest — only for non-trivial logic (role-based navigation in the app shell) and for the browser mocks shipped in the static demo: every GET route answers each demo persona with data that passes the contract's zod schema. No visual snapshots, no axe, no per-page test suites.
  - — test: WireGuard, AmneziaWG, and OpenVPN browser orders send only the device and recipient public keys. Captured panel requests through profile presentation contain neither the device private key nor the assembled profile in URLs, headers, or bodies, and OpenVPN downloads produce `.ovpn` without a QR code.
  - — test: The panel replaces exactly one private-key marker and rejects sealed profiles with zero or multiple markers.
  - — test: The displayed VPN QR SVG decodes with `qr/decode.js` to the exact text of the `.conf` download.
  - — test: When ML-KEM-768 is unavailable, the panel hides browser download and keeps email delivery available.
  - — test: The demo VPN order, task polling, and one-time pickup responses match the API schemas.
  - — test: Offboarding account steps display removed membership counts and remaining memberships with localized connector reasons.
  - — test: Offboarding account steps display removed direct role counts and remaining direct roles with localized connector reasons, next to the memberships.
  - — test: The catalog form offers **Leads manage** only while the setting is on, and an administrator can still switch a leads-managed item back to dopusk ([catalog-admin.test.tsx](../apps/web/test/catalog-admin.test.tsx)).
- **Telemetry receiver.** Wrangler's local Workers and D1 harness covers report validation, byte limits, rate limiting, daily upserts, persisted fields, and scheduled aggregation and retention. The suite requires Node.js and uses its built-in test runner. It runs without Internet access or a Cloudflare account.
- **E2E.** Three Playwright scenarios in [`apps/web/e2e/`](../apps/web/e2e/):
  1. request → approval → grant;
  2. revocation on expiry;
  3. offboarding.

  For other scenarios and heavy checks (chart install, restore from backup, dark theme and widths, page load times, notification copy, alert rules), use the stand when relevant to the change.
- **Not doing:** mutation testing, coverage thresholds (the coverage number from `bun test --coverage` is printed in the CI summary with no threshold), visual snapshots, load tests, repeated "three times in a row" runs, `kind` cluster installs in CI.
- **How to read acceptance criteria.** A criterion marked "— test" requires an automated test. Verify other criteria during review. Use the stand for checks that need manual inspection or interaction.

---

## Test rules and commands

- Tests live outside `src/` (`<pkg>/test/*.test.ts` or `<pkg>/*.test.ts`); `@dopusk/testing` is a `devDependency` imported only from tests, never from `src/`.
- A new test counts only if it fails on its own defect; an import error or a timeout is not a failure.
- Tests never hit the network. PostgreSQL and Keycloak run in testcontainers. GitLab, GitHub, Kubernetes, Tailscale, and Headscale use stubs.

The [CI workflow](../.github/workflows/ci.yml) runs four independent jobs:

- **Static checks and database schema** runs lint, layer and neutrality checks, dashboard and alert rule consistency, TypeScript, and schema dump validation.
- **Backend tests** runs Bun test files in parallel across the same directories as `bun run test`, including `apps/mcp`. Files assigned to the Keycloak job are excluded.
- **Backend tests (Keycloak)** runs files that start Keycloak sequentially on its own runner. Update the Keycloak file list in the CI workflow when adding or removing a Keycloak fixture from a backend test file. CI checks the list against fixture references before starting either suite. Each backend job reports its own totals by package and coverage.
- **Web and telemetry tests** runs the Node.js telemetry suite and the Vitest suite in separate steps. These steps can run even if the backend job fails.

The required **Check, typecheck, and test** check passes only when all four jobs succeed.

Run these checks and the tests affected by your change before opening or updating a pull request. For backend tests, pass the affected files to `bun test`. For web tests, pass them to `bun run --cwd apps/web test`. A bare `bun test` also discovers the Vitest and telemetry receiver files.

```sh
bun run check          # Biome, layer boundaries, i18n checks, and web token lint
bun run neutral:check  # verify no installation-specific names, addresses, or paths
bun run typecheck      # TypeScript checks across workspaces
```

CI runs the full backend suite with testcontainers, telemetry tests, web tests, and E2E on the pull request. Use these commands for local debugging as needed.

```sh
bun run test           # backend, package, and telemetry suites (Docker and Node.js required)
bun run test:telemetry # local Worker and D1 integration suite (Node.js)
bun run test:web       # Vitest suite for apps/web
bun run e2e            # three Playwright scenarios against the local stand
```

For manual review, start the stand with `bun run stand:up` only when you need to inspect or try a change. Stop it with `bun run stand:down` when done.

## Headscale local stand

Start the Headscale 0.29.8 API fixture in its own local Compose project.

```sh
docker compose -p dopusk-headscale-check -f deploy/compose/docker-compose.dev.yml --profile headscale up -d --wait headscale
```

Use the optional Headscale system example in
[`config.stand.yaml`](../deploy/compose/config.stand.yaml) in the configuration
for a locally running dopusk worker. Set `DOPUSK_STAND_HEADSCALE_PORT` and
update the example's `baseUrl` together if port 8090 is in use. Create a
short-lived API key in the local container and supply its value in the
worker environment.

1. Declare two policy groups, add only one to `connection.scope.groups`,
   and seed a direct member linked to a local dopusk person. Refresh the
   snapshot, import the group and import its member. Confirm that the group
   outside scope is absent and that the policy is unchanged.
2. Open the managed item for requests. Approve a request from a different
   person and verify their address appears in the managed group. Revoke
   the grant and verify that the address disappears. Compare the rest of the
   policy with the original.
3. Give the imported member a personal node and a reusable pre-auth key
   in this Headscale instance. Offboard the person and verify that their
   membership is removed, the node and key are expired, and their Headscale
   user record still exists.

Record the observed outcomes in the review. Run Tailscale checks against
the [stub](../packages/connector-tailscale/test/tailscale.test.ts).
Remove the isolated Compose project and its fixture data after checking.

```sh
docker compose -p dopusk-headscale-check -f deploy/compose/docker-compose.dev.yml --profile headscale down -v
```

## OIDC provider tests — minimum

- OIDC provider list: sign-in creates a session through each of two Keycloak realms; provider subjects are matched and written only in their configured system; hosted-domain checks apply only to their provider; offboarded people are refused through either provider; a provider without a system creates no external account;
- OIDC required token claim: invalid `require` config shapes are rejected at startup; first sign-in without a required value is refused with `membership_required` and creates no `auth_user`, `auth_account`, `person`, or sign-in audit rows; repeat sign-in after losing the value is refused; one provider's `require` does not apply to another provider (second Keycloak realm); the claim is read only from the verified ID token (never `userinfo`, access token, or request data).
