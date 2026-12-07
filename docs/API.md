# dopusk — API routes

Canonical route table for the MVP. The contract in `packages/contract` (zod DTOs, route constants, `createApp`) and the route-access tests verify endpoints and permissions against this table. A new route or caller change updates this table in the same PR.

Machine-readable OpenAPI reference: [`packages/contract/openapi.json`](../packages/contract/openapi.json).

## General rules

- Prefix `/api`; paths outside `/api` serve the web panel (SPA) falling back to `index.html`.
- Errors use `{ code, message, details? }`, codes: `unauthenticated`, `forbidden`, `not_found`, `conflict`, `validation`, `internal`. Item- and field-level errors go in `details` with a path.
- Cross-origin requests: at the very start of request handling, before body parsing and session lookup, `api` checks `Sec-Fetch-Site` and `Origin` to decide whether to let the request proceed. The panel's origin is the origin of `app.baseUrl` (scheme, host, and non-default port); comparison is an exact string match. Refusal is `403` `forbidden` with reason `cross_origin_request`, identical at steps 1, 5, and 7; `api` never emits `Access-Control-Allow-*` headers. Refusal happens before session check, and passing this check does not replace sign-in: any request to `/api/*`, except `/api/auth/*`, without a session receives `unauthenticated`. Details: `ARCHITECTURE.md`, section 1, cross-origin request guard. Steps run in order; the first matching step decides:
  1. `OPTIONS` with `Origin` on any path, including `/api/auth/*` and panel pages, for any `Origin` value including the panel's own origin — refuse.
  2. Path outside `/api` or under `/api/auth/*` (handled by better-auth's own checks), any method — steps 3–8 do not run.
  3. `GET`, `HEAD`, and `OPTIONS` without `Origin` — allow.
  4. Any other method with `Sec-Fetch-Site` equal to `same-origin` or `none` — allow; `Origin` is not read, so `same-origin` with a foreign `Origin` passes.
  5. Any other method with any other `Sec-Fetch-Site` value, including empty — refuse.
  6. Any other method without `Sec-Fetch-Site` and with `Origin` equal to the panel origin — allow.
  7. Any other method without `Sec-Fetch-Site` and with another `Origin`, including `null` — refuse.
  8. Any other method without either header — allow: such a request does not indicate which page sent it. This covers `curl` and scripts, though a cross-origin browser request that omits both headers also passes this step; the check targets browsers that send at least one of the two headers.
- Lists: `?limit=&cursor=`, response `{ items, nextCursor }`; filters are query parameters, using one shared schema across all lists. Element order is fixed per route; there is no sort parameter. Short unpaginated lists — `/api/systems`, `/api/admin/systems`, user sessions — return `{ items }` without `nextCursor`.
- Dates are ISO 8601 with timezone; the panel formats dates and numbers using `Intl` for the UI language. IDs are integers (`person`, `entitlement`, etc.), except the auth user ID which is a string.
- "Task + poll": response `202 { taskId }`, result via `GET /api/tasks/:id`.
- Any response reading a snapshot of external objects always includes `snapshotAt`; when no snapshot exists yet, `snapshotAt: null` and `snapshotMissing: true`, rather than an empty list.
- System-generated reasons are returned as codes rather than prose: item cancellation, grant revocation, provisioning failure, connection check failure, sign-in refusal, and action denial. Text for a code comes from the panel i18n catalog and notification templates; RU and EN codes and texts are listed in `WRITING.md`, section 4. Errors with code `forbidden`, `conflict`, or `unauthenticated` always carry the reason code in `details.reason`, with no exceptions: a refusal without a reason code is a bug, and any new code is added to `WRITING.md`, section 4.6, in the same PR; the code list is published in [`openapi.json`](../packages/contract/openapi.json) as the `ErrorEnvelope.details.reason` enum, and extra fields in `details` are allowed; `message` is for logs and developers and is never shown by the panel. User-entered text (justification, comment) is returned verbatim.
- DTO fields listed here are an overview; exact screen layout and states are covered by `docs/UI.md`, section 6.

Caller: **all** — any signed-in user; **visibility** — per the "other people's access visibility" setting (`all` / `owners_admins` / `admins`); **request visibility** — per setting: `all` (default) / `participants` (participants and admin), where **participant** is the author, beneficiary, or an approver of a request item (viewing does not grant action rights); **owner** — resource owner for their own resources; **admin** — `admin` role; **holder**, **author** — for their own record. **not self** — the action is forbidden when the target person of the drift, account, or request is the caller themselves.

## Sign-in, profile, service

| Method | Path | Caller | DTO |
|---|---|---|---|
| GET | `/healthz`, `/readyz` | public | `200` / `503` |
| GET | `/api/auth/providers` | public | `{ providers: [{ id, name }] }` lists the configured sign-in choices |
| * | `/api/auth/*` | public | better-auth routes: OIDC sign-in, callback, sign-out, session. When a provider's `hostedDomain` is set, a verified ID token with an absent or different `hd` claim redirects to the sign-in error page with `error=domain_not_allowed`. Session listing and revocation routes and admin plugin mutation routes are closed |
| GET | `/api/me` | all | `{ person, email, role, locale: ru|en, theme: light|dark|system, owns: entitlementId[], adminCount? }` (`email` is the sign-in email, `adminCount` for admin only); `locale` is the UI language from the profile (on first sign-in from `Accept-Language`, or `defaultLanguage` if unsupported); theme defaults to `system` |
| PATCH | `/api/me` | all | `{ locale?: ru|en, theme?: light|dark|system, expectedPersonId? }` → profile; `locale` or `theme` is required; sidebar language switcher; `expectedPersonId` other than the session's `person.id` → `conflict` (`session_user_changed`), profile unchanged |
| GET | `/api/me/sessions` | all | `{ items: [{ id, createdAt, expiresAt, ipAddress?, userAgent?, current }] }`; own unexpired sessions only, current first |
| POST | `/api/me/sessions/:id/revoke` | all | Revoke one other session → `{ revoked }`; foreign or missing session → `not_found`, current → `conflict` (`current_session`) |
| POST | `/api/me/sessions/revoke-others` | all | Revoke all own unexpired sessions except the current one → `{ revoked }` |
| GET | `/api/tasks/:id` | requester, admin | `{ id, operation, status, attempts, result?, error?, createdAt, finishedAt? }`. A completed `issue_vpn_profile` task returns `result.deviceId` as a string. |

## SSH certificates

| Method | Path | Caller | DTO |
|---|---|---|---|
| POST | `/api/ssh/certificates` | all | `{ system, publicKey, grantIds? }` → `202 { taskId }`; `system` is the SSH CA system code and `publicKey` is an OpenSSH public key |
| GET | `/api/ssh/certificates` | all | `?person=&system=&serial=&limit=&cursor=` → `{ items: [{ serial, personId, system, keyFingerprint, caFingerprint, principals, validAfter, validBefore, issuedAt }], nextCursor }`; ordered by descending serial |

Issuance uses the caller's own active, unexpired grants on the requested system. Omit `grantIds` to use all eligible grants on that system, or provide a non-empty list of at most 256 grant IDs. A selected grant that is foreign, inactive, expired, missing, or on another system returns `forbidden` with `holder_only`. When no grants are selected and there are no eligible grants, the reason is `grant_not_active`.

Poll `GET /api/tasks/:id`. A completed `issue_ssh_certificate` task returns `{ serial, certificate, validAfter, validBefore, principals }` in `result`, where `certificate` is an OpenSSH user certificate. A failed task returns the reason code in `error`, for example `ssh_grant_inactive` if a selected grant became invalid while issuance was queued.

History without filters shows only the caller's certificates, including for administrators. Providing any of `person` (person ID), `system` (system code), or `serial` requires the admin role. These filters can be combined. Serial numbers and history cursors are decimal strings.

## Catalog

| Method | Path | Caller | DTO |
|---|---|---|---|
| GET | `/api/catalog` | all | `?q=&system=&for=<personId>&tag=` → requestable entitlements; `q` searches name, code, description, external object, and each tag; `mine`, `pendingItemId`, and `pendingRequestId` markers reflect the `for` recipient (defaults to caller); for another recipient each marker follows its own visibility setting: `mine` only when access visibility permits, `pendingItemId` and `pendingRequestId` (the request ID for `/requests/<id>`) only when the caller may read that request under request visibility (participants and admins, or everyone under `all`); otherwise omitted: `{ id, system, code, name, description, details?, tags[], owners[] (system and own), term: { perpetual, defaultDays?, maxDays? }, managedBy, levels?, defaultLevel?, approvalClass, approvalsRequired, holdersCount?, mine?: { grantId, expiresAt? }, pendingItemId?, pendingRequestId? }` |
| GET | `/api/catalog/tags` | all | `?system=` → `{ items: { tag, count }[] }` for requestable, non-retired entitlements, ordered by count descending and tag ascending |
| GET | `/api/catalog/:id` | all | entitlement card: properties, owners, `holdersCount`, `tags[]`, and `link?`; a draft returns an empty tag list to callers other than admins and its owners; for admin and owner — also configured and effective reconcile mode and apply state |
| GET | `/api/entitlements/:id/holders` | visibility | `{ items: { person, grantId, origin, status, level?, validFrom, expiresAt?, lastRevokeError? }[], nextCursor }` — active and revoking grants; `forbidden` if the visibility setting disallows viewing |
| GET | `/api/admin/catalog` | admin, owner | `?q=&system=&draft=&requestable=&noOwners=&noDescription=&notApplied=&retired=&tag=&noTags=` → all entitlements (owner sees only their own); `q` searches name, code, description, external object, and each tag; `noTags=true` selects untagged entitlements and `noTags=false` selects tagged entitlements; `noDescription` selects missing or blank descriptions; `requestable=false` — entitlements closed to requests, including non-drafts; `draft` (the filter and the field) is the stored `is_requestable=false` with the configured `reconcile_mode=off`, so a retired entitlement with the stored flag `true` reads `isRequestable: false, draft: false`; `isRequestable` reads `false` for a retired entitlement and both `requestable` values follow that rule: + `tags[]`, `externalObject`, `termPolicy`, `isRequestable`, `draft`, `managedBy`, `reconcileMode`, `effectiveMode`, `ceiling` (effective system ceiling), `applyState` (`imported`, `pending`, `retrying`, `applied`, `not_needed`, `failed`), `lastApplyError?`, `revision`, `retired`, `retiredAt?` (from `entitlement.retired_at`); `notApplied` selects failed apply tasks |
| GET | `/api/admin/catalog/tags` | admin | `?system=&retired=` → `{ items: { tag, count }[] }` across entitlements, including drafts, ordered by count descending and tag ascending; omit `retired` to count both current and retired entitlements |
| GET | `/api/admin/entitlements/:id` | admin, owner | full record with `externalRef`, `description?`, `details?`, `tags[]`, `revision`, `applyState`, `lastApplyError?`, `activeGrantsCount?`, `pendingItemsCount?`, `covers`, `linkMode`, `link?`, `autoLink?`, `autoLinkMissing?`, and `linkCandidates?` |
| POST | `/api/admin/entitlements` | admin | `{ system, code, name, description?, details?, tags?, linkMode?, link?, externalRef, approvalClass, termPolicy: class|fixed|perpetual, defaultTermDays?, maxTermDays?, approvalsRequired?: 1|2, isRequestable, managedBy?, reconcileMode }` → record; `description` is single-line text up to 200 characters, `details` is Markdown text up to 4000 characters; `externalRef` is validated by the system connector schema (`object` is the canonical identifier; for Keycloak `clientRoles` is a `client -> roles[]` map, and forbidden roles are rejected); unknown system, type without a connector schema, invalid `externalRef`, `fixed` policy without term values, or duplicate `code` returns `validation` with field path; duplicate external object in the same system returns `conflict`; creation enqueues an `apply_entitlement` task |
| PATCH | `/api/admin/entitlements/:id` | admin | partial record + `revision`; omit `tags` to keep them or pass `[]` to clear them; changes to tags are audited and do not enqueue `apply_entitlement`; removing roles from a group that has members requires `confirm: true`, otherwise `conflict` with `details.affected`. Google Workspace create and update return `conflict` with `nested_groups` or `group_membership_unverified` when the snapshot cannot establish that the group is safe for automatic enforcement. |
| POST | `/api/admin/entitlements/:id/retire`, `/restore` | admin | `{ revision }` → record; `retire` sets `retired_at` and cancels pending items for the entitlement including extensions (`cancelledItems` in response); reason is fixed code `retired` with no comment; requesters receive a notification; already-approved items still provision and active grants remain; `restore` clears `retired_at` without restoring cancelled items; a retired entitlement reads `isRequestable: false` and keeps its stored flag, which applies again after `restore`, so `isRequestable` in `PATCH` is ignored while retired |
| DELETE | `/api/admin/entitlements/:id` | admin | only an entitlement with no grants, requests, membership drift, or running `apply_entitlement` tasks, otherwise `conflict`; object drift and pending and completed tasks are deleted with the entitlement in one transaction |
| POST | `/api/admin/entitlements/:id/apply` | admin | retry apply → `202 { taskId }` |
| PUT | `/api/admin/entitlements/:id/owners` | admin | `{ personIds[] }` → entitlement-specific owners (in addition to system owners) |
| PUT | `/api/admin/entitlements/:id/covers` | admin | `{ entitlementIds[] }` replaces the full list of name-based and manual outgoing links, leaving structural links in place → `{ entitlementId, covers }` |
| PUT | `/api/admin/systems/:code/owners` | admin | `{ personIds[] }` → system owners, inherited by the system's entitlements |
| GET | `/api/systems` | all | `{ items: { code, name, mark, iconAt? }[] }` — `mark` is the glyph variant index (0–11), `iconAt` is the timestamp of the last successful favicon fetch; a failed fetch keeps the previous favicon (when absent, no favicon has been fetched yet and the panel draws the mark) |
| GET | `/api/systems/:code/icon` | all | system favicon from DB (`target_system.icon`): PNG or ICO body, stored `Content-Type`, `X-Content-Type-Options: nosniff`, `Cache-Control: private, max-age=86400`, `ETag` from `icon_at` (`If-None-Match` → `304`); `not_found` when absent. `api` never calls the external system: `worker` discovers the favicon from `<link rel="icon">` on the system's home page or falls back to `/favicon.ico` |

Catalog responses include `managedBy` (`dopusk` or `leads`). It defaults to `dopusk` on creation. When `leadsManagementEnabled` is false, create and update requests specifying `managedBy: leads` return `409 conflict` with `details.reason: leads_management_disabled`. Create and update also return `409 conflict` with `details.reason: managed_by_leads` if the resulting item combines `leads` with `reconcileMode: enforce`.

Catalog lists and the catalog item card can include `nameParts: { app, role, rank, env?, team? }` for grouping. They can also include `covered: { by: { id, name }, source, until?, level? }` when the selected recipient has a covering grant. The catalog item card and administrative list use the caller as the recipient. `until` is absent for grants without expiry. Only structural coverage carries a `level`. For another recipient, coverage appears only when the caller can see the holders of the covering entitlement. Self and admins always see coverage.

The administrative entitlement record returns `covers: { includes[], includedIn[], removed[] }`. Each link carries `{ id, name, source: structure|name|admin }`. `removed` lists name-based links that are currently inferred and suppressed by an admin. The replacement accepts eligible links within the same system and between entitlements without a level ladder. A validation issue at `entitlementIds.<index>` carries `cover_self`, `cover_other_system`, `cover_has_levels`, or `cover_reverse_link`.

Tags use NFC normalization, trimmed whitespace, lowercase, deduplication, and lexical sorting.
Supply up to 10 tags of 1–32 characters each, starting with a Unicode letter or digit and using letters, numbers, hyphens, and underscores.
Both catalog lists accept up to 10 repeated `tag` parameters (for example, `?tag=prod&tag=db`) and require every supplied tag.
A `validation` response uses `details.issues[].message` code `invalid_catalog_tag` for invalid input or `too_many_catalog_tags` for exceeding the limit.

Resource links on the catalog item card and in `/api/grants/mine` have the shape `{ url, source: manual|snapshot, label? }`. The API omits `link` when no address is usable.

On create, `linkMode` defaults to `auto`. On update, omit `linkMode` and `link` to retain the current values. `manual` uses the supplied link or the existing manual link. `auto` uses the snapshot and `none` hides the link. Both clear the stored manual address. A non-null input `link` must be an absolute HTTP or HTTPS URL of up to 2048 characters without credentials, whitespace, control characters, wildcards, or unresolved placeholders. Validation issues at `link` use `invalid_link` for a malformed address and `link_required` for a missing or null address in manual mode. Link-only updates record `catalog.changed` and enqueue no `apply_entitlement` task.

In the administrative record, `link` is the stored manual address. `autoLink: { url, source: "snapshot", from? }` previews the snapshot address in any mode. `from` carries `{ client, field: home|root|redirect }` when the snapshot identifies a client and its address field. When the preview is unavailable, `autoLinkMissing` is `no_snapshot` for a missing snapshot object, `no_client`, `no_url`, or `ambiguous`. `linkCandidates` carries up to five usable `{ url, client }` entries for the administrator to choose from.

For GitLab, a catalog `externalRef` includes the canonical `object`, a default `level`, and an optional `maxLevel` at or above the default.

## Requests and approvals

| Method | Path | Caller | DTO |
|---|---|---|---|
| POST | `/api/requests` | all; for others per setting | `{ beneficiaryId?, justification?, items: { entitlementId, level?, requestedUntil? | perpetual }[] }`; one beneficiary per request, defaulting to caller; when request visibility is `participants`, only an admin may submit for someone else — others receive `forbidden` with `request_for_others_closed` before beneficiary lock or item validation; justification is required per setting; items the beneficiary already holds or has pending return `conflict`; for the beneficiary themselves, an admin, and everyone when both access visibility and request visibility are `all`, `details.reason` is the code of the first conflicting item, each item's code is in `details.issues[].message` (`open_grant_exists`, `already_requested`), and references are in `details.items`; for everyone else any such conflict — one or multiple items, visible or not — returns the same response: `conflict` with code `request_unavailable` and no `issues`, items, or IDs; a retired or closed item returns `validation` with `not_requestable` in `details.issues[].message`; there is no server-side draft (the browser holds the cart) |
| GET | `/api/requests` | all (mine); others per request visibility | `?scope=mine|all&person=&entitlement=&status=&kind=&q=` → `{ id, kind, hasExtensions, author, beneficiary, itemsCount, grantedCount, systems?, systemsCount?, status, createdAt, closedAt? }`; under `participants`, `scope=all`, foreign `person=`, and `entitlement=` are admin-only |
| GET | `/api/requests/:id` | request visibility (participant and admin always) | request, items with status, selected `level?` and `currentLevel?` for an open level change, step decisions (who, when, comment), item `timeline`, and current step with approvers; a `cancelled` step carries `reason` (from `request_item.cancel_reason`) and `comment?`, and a `failed` step carries `reason` (failure code) |
| POST | `/api/requests/:id/cancel` | author | `{ comment? }`; before the first decision → request |
| POST | `/api/request-items/:id/cancel` | author (before decision on item) | `{ comment? }` → item `cancelled` (reason code `author_cancelled`); the beneficiary cannot cancel on the author's behalf and gives up granted access via `POST /api/grants/:id/revoke` |
| GET | `/api/approvals` | owner, admin | pending items the caller is allowed to decide at the current step (`step`, `stepsTotal`), with `level?` and the grant's `currentLevel?` for a level change, grouped by request; for admin — `noApprover[]` block |
| GET | `/api/approvals/decided` | owner, admin | decided by me: `{ item, decision, comment, decidedAt }` |
| POST | `/api/request-items/:id/decision` | current step approver (not author, not beneficiary, not prior step) | `{ decision: approved|rejected, comment? }` (`comment` required on rejection) → item, `step` |

When either visibility setting is restricted, request detail and approval rows carry `canOpenCard: true` on `author` and `beneficiary` for a non-admin caller who can decide a current step of that request or has already decided one manually. Automatic owner approval leaves the names subject to the standard link rules. Signed-in callers can read `GET /api/people/:id`, with grants and history filtered by their respective visibility settings.

When `settings.approvals.autoApproveOwnerRequests` is enabled, `POST /api/requests` records step 1 as approved for each standard access item that the signed-in requester owns directly or through its system and requests for another person. One-step items enter provisioning in the same transaction. Two-step items remain pending for a different approver. The `request_item.decided` audit event has a system actor and `details.reason: owner_request_auto_approved`. Privileged items, requests for oneself, and delegated agent requests use the regular approval rules.

Catalog items for systems with access levels include `levels` in ascending privilege order and `defaultLevel`. An omitted request item level uses the default. With `externalRef.maxLevel` configured, the range runs from the lowest supported level through that maximum. Without a maximum, the default is the only allowed level. A level outside the range, or one supplied for a system without levels, returns `422 validation` with `level_not_allowed` at `items.<index>.level`. Onboarding uses the same item input. Final approval stores the selected level on the grant. Before applying a grant or level change, the worker rechecks the target level against the item's current range. A level outside the range fails with `level_not_allowed` before the worker calls the connector.

A covered item can still be requested. Justification is required when the author can see a covering grant that lasts through the requested term. For GitLab this also requires an equal selected level. A request at a GitLab level below the inherited level returns `409 conflict` with `level_below_inherited` at `items.<index>.level`, subject to the same `request_unavailable` masking as other request conflicts. A grant level change below the inherited level returns `422 validation` with `level_below_inherited` at `level`, or `409 request_unavailable` when the actor cannot see the covering grant. Pending grant items in the create and detail responses include visible coverage when it applies to the selected level.

On the request list, `systems` contains the first two distinct system summaries in request-item order. Each summary has `code`, `name`, `mark`, and optional `iconAt`. `systemsCount` counts all distinct systems. A request without items returns an empty list and a count of zero.

On request detail, `currentApprovers` and `awaiting_approval.approvers` include `escalation: "no_other_owner"` when the current step is escalated. The existing `escalationReason` field carries the same value. Historical `approved` and `rejected` steps include `escalation` when the decision audit records it. The contract accepts `role` (`owner`, `systemOwner`, or `admin`) on those steps. The server omits it because the decision records do not store the approver's role at the time of the decision.

When a decision advances an item to an escalated step, `POST /api/request-items/:id/decision` returns the same `item.currentApprovers` as `GET /api/requests/:id`, including `escalation` and `escalationReason`.

The `provisioning` and `failed` steps include `attempts` when the associated outbox task is available. The count belongs to that task and starts at zero on a newly queued task. `provisioning` includes the recorded connector error code as `reason` when a queued task is retrying and the code is known. `provisioned` includes `outcome` (`changed` or `already`) when the task result or the grant activation audit records it.

## Grants

| Method | Path | Caller | DTO |
|---|---|---|---|
| GET | `/api/grants/mine` | all | `?history=` → `{ items: { id, entitlement, system, link?, status, level?, covered?, kubernetesUsername?, validFrom, expiresAt? (omitted when perpetual), approvedBy[], origin, revokeReason?: expired|manual|given_up|offboarding, lastRevokeError?, revokedAt?, pendingExtensionItemId?, pendingExtensionRequestId?, canExtend, pendingLevelItemId?, pendingLevelRequestId?, canChangeLevel }[], nextCursor, serverTime? }`; `covered` identifies an active covering grant that meets the current level and lasts through the entire term of the listed active grant. `kubernetesUsername` is the linked cluster username on an active Kubernetes grant when available. `system.connectorType` is the optional connector type for the grant's system. `lastRevokeError` is the latest failed revocation reason while the grant is revoking, also returned on person grants and entitlement holders. |
| POST | `/api/grants/:id/revoke` | admin, owner, holder | `{ comment?, giveUp? }` → grant `revoking`; reason is `given_up` only when the grant holder calls with `giveUp: true` ("Give up access" in "My access"; comment optional); otherwise `manual` with required comment — including when an admin or owner revokes their own grant. A holder without those roles may revoke only with `giveUp: true`; `giveUp` from a non-holder returns `validation`. When an owner revokes a different owner's access to the same resource, the grant remains unchanged and the response includes `requestId` for the pending revocation |
| POST | `/api/grants/:id/level` | admin, owner, holder | `{ level, justification? }` → request (`201`). The holder may request a new level on their active grant. Owners and admins can also request it for holders of the resource they manage. |
| POST | `/api/grants/:id/extend` | holder of term grant | `{ requestedUntil, justification? }` → request |
| POST | `/api/grants/:id/retry` | admin | grant `failed` or `revoking` → new `sync_grant`, `202 { taskId }` |
| POST | `/api/grants/:id/close` | admin | grant `failed` → `revoking` and revoke, `202 { taskId }` |

Owners and admins can revoke or lower access directly. An owner who revokes or lowers another owner's access to the same resource needs one approval from an admin or a third owner of that resource. The applicant and the holder cannot decide the request. The holder's own revocation remains immediate. A downgrade requested by a holder without ownership and every increase follow the catalog item's approval policy.

The level must be allowed by the catalog and differ from the current level (`level_not_allowed`, `level_unchanged`). The existing justification rule applies. A grant can have one open extension, level change, or peer revocation at a time. A conflicting request returns `extension_pending`, `level_change_pending`, or `already_requested` with the pending item ID. A level change keeps the grant's current level until the connector confirms the update. The history's `provisioned` step includes `previousLevel?` and `level` for a completed level change.

## VPN devices

| Method | Path | Caller | DTO |
|---|---|---|---|
| POST | `/api/grants/:id/vpn-profile` | holder, admin | Queue a new device for an active WireGuard or AmneziaWG grant → `202 { taskId }`. No body, `{}`, or `{ delivery: "email" }` sends the profile to the holder by email. `{ delivery: "download", deviceName, devicePublicKey, recipientKey }` prepares a browser pickup and is restricted to the holder. A foreign download order returns `403 forbidden` with reason `vpn_download_holder_only`. Invalid keys or unexpected fields return `422 validation`. A malformed JSON body returns `400 validation`. |
| POST | `/api/vpn/devices/:id/pickup` | holder | Claim a browser profile once → `200 { sealed }` with `Cache-Control: no-store`. A missing, foreign, expired, or previously claimed pickup returns `404 not_found`. |
| GET | `/api/grants/:id/devices` | holder, admin | `{ items: Device[], endpoint? }`. When VPN configuration and the public snapshot are available, `endpoint` contains `{ protocol, publicKey, listenPort, awg?, publicAddress, routes[], dns?, keepalive? }`. |
| GET | `/api/people/:id/vpn-devices` | admin | `{ items: Device[] }` for the person, including imported devices. |
| DELETE | `/api/vpn/devices/:id` | holder, admin | Mark the device revoked and enqueue a gateway update → `202 { taskId }`. Poll the task to confirm gateway removal. |

For browser delivery, `deviceName` is 1–64 characters after trimming. `devicePublicKey` is a 32-byte X25519 public key encoded in padded Base64 for WireGuard and AmneziaWG. `recipientKey` is the concatenated ML-KEM-768 and X25519 public keys (1,216 bytes total), encoded in unpadded Base64url. Poll the order with `GET /api/tasks/:id`, then use `result.deviceId` to claim the sealed profile. The pickup expires five minutes after the worker finishes preparing it. The response field `sealed` is unpadded Base64url. The worker emails the holder a `vpn.device_created` notice with the new device's name and a link to My access.

`Device` is `{ id, grantId, systemCode, endpoint, protocol, name, origin, publicKey?, address?, hasPsk?, lastSeenAt?, certNotAfter?, createdAt, deliveredAt? }`. The lists show devices whose revocation has not been recorded. `lastSeenAt` and `hasPsk` depend on the latest membership snapshot. WireGuard and AmneziaWG profiles are delivered by email as soon as the grant first becomes active without devices, subject to the per-person limit for that endpoint (`maxDevicesPerPerson`, default 3). The API returns `409 grant_not_active` for inactive grants, `409 vpn_endpoint_unknown` when profile delivery is unavailable, and `409 vpn_device_limit` when the endpoint has reached its limit. A queued issuance rechecks the limit at execution and may report `vpn_device_limit`, `vpn_address_pool_exhausted`, or `vpn_key_in_use` via task polling.

## People, onboarding, offboarding

| Method | Path | Caller | DTO |
|---|---|---|---|
| GET | `/api/people` | all | `?q=&status=&kind=&email=` → `{ id, login, fullName, kind, status, title?, team? }`; admin also receives `email` |
| PATCH | `/api/admin/people/:id` | admin | `{ title?, team?, fullName? }` → person |
| GET | `/api/people/:id` | all (grants/history per visibility settings; self and admin always) | person card: profile, owned resources; active and revoking grants with `level?`, expiry and `lastRevokeError?`; history (requests, grants, revocations — who, when, approved by; under `participants`, a caller sees only requests where they are a participant plus related grants and revocations, or `historyVisible: false` if none); admin also sees auth user, target system accounts, and offboarding progress, whose grant rows include an optional `entitlementId` for the catalog resource |
| POST | `/api/onboarding` | admin | `{ login, fullName, email, kind: employee|guest, justification, items[] (≥ 1) }` → request; a retired or closed item returns `validation` with `not_requestable` in `details.issues[].message` |
| GET | `/api/onboarding/check` | admin | `?login=&email=` → `{ takenInDopusk, takenInSnapshot, snapshotAt, snapshotMissing }` |
| POST | `/api/onboarding/:requestId/retry-account` | admin | retry `ensure_account` → `202 { taskId }` |
| POST | `/api/people/:id/resend-invite` | admin | → `202 { taskId }` |
| POST | `/api/people/:id/reactivate` | admin (not self) | Reactivate a disabled person, unblock sign-in and queue `enable_account` for each account dopusk disabled where the connector can enable accounts → `{ personId, login, previousStatus, userUnblocked, accountsReenabled }`; other statuses → `conflict` |
| POST | `/api/people/:id/offboard` | admin (not self, not last admin) | `{ justification }` → `offboarding` request |
| POST | `/api/people/:id/offboard/retry` | admin | retry failed `disable_account` and revocations → `202 { tasks: taskId[] }` |

## Users and roles

| Method | Path | Caller | DTO |
|---|---|---|---|
| GET | `/api/admin/users` | admin | `?q=&role=` → `{ id, name, email, person?, role, banned, banReason?, lastSignInAt? }` |
| GET | `/api/admin/users/:id/sessions` | admin | `{ items: { id, createdAt, expiresAt, ipAddress?, userAgent? }[] }` |
| POST | `/api/admin/users/:id/grant-admin` | admin (not self) | → user |
| POST | `/api/admin/users/:id/revoke-admin` | admin (not self, not last admin) | → user |
| POST | `/api/admin/users/:id/ban`, `/unban` | admin (not self, not last admin) | "Block / Unblock sign-in" — dopusk's own routes, not the auth plugin's: `{ reason }` → user |
| POST | `/api/admin/users/:id/sessions/revoke` | admin | end all sessions → `{ revoked }` |

## Systems and snapshot

| Method | Path | Caller | DTO |
|---|---|---|---|
| GET | `/api/admin/systems` | admin | systems from configuration without secrets: `{ items: { code, name, type, connection, reconcileCeiling, effectiveCeiling, snapshotAt, snapshotMissing, lastCheck?, mark, iconAt?, owners?[] }[] }`; `lastCheck` is the latest connection check: `{ ok, checkedAt, warnings[] }` when it passed and `{ ok: false, checkedAt, error: { code }, missingPermissions[], warnings[] }` when it failed, where `error.code` is the failure reason code, `missingPermissions` the permissions the service account lacks, and `warnings` the notices of the check (`WRITING.md`, 4.4); the panel shows them by code and never shows free text |
| GET | `/api/systems/:code/ssh-ca` | admin | `{ caPublicKey, additionalTrustedKeys[] }`; `:code` is the public system code for an SSH CA trust zone |
| POST | `/api/admin/systems/:code/refresh` | admin | → `202 { taskId }` |
| POST | `/api/admin/systems/:code/check` | admin | → `202 { taskId }` |
| GET | `/api/admin/systems/:code/objects` | admin | `?kind=group|role|account&q=` → `{ items, nextCursor, snapshotAt, snapshotMissing }`: snapshot objects, roles include `forbidden` |

A `check_connection` task with `status: done` returns the check in `result`, including `ok`, `checkedAt`, `warnings`, and `missingPermissions`. The result includes `reachable` when the connector recorded it and `version` when known. A completed check that did not pass has `ok: false` and includes `result.error.code`. A task that could not complete has `status: failed` and returns the reason code in the task's top-level `error` field. An expired check reports `system_unavailable`.

PostgreSQL connection checks report role, permission and provider conditions using the codes in [WRITING.md, section 4.4](WRITING.md#44-external-system-operation-failure).

## Import

| Method | Path | Caller | DTO |
|---|---|---|---|
| GET | `/api/admin/catalog/import/preview` | admin | `?system=` → `{ system, snapshotAt, snapshotMissing, groups }`, each group is `{ path, name, state: new\|exists\|excluded, skipReason?, roles[], members, suggestedAccessLevel?, accessLevels?, warnings? }`. Apply skips groups marked `forbidden_role`. Google Workspace reports `nested_groups` and `external_members` warnings. GitLab, GitHub and Kubernetes list the supported levels from least to most privileged in `accessLevels`. GitLab adds `{ parentPath, covered, elevated, onlyHere, recommended, suggestedAccessLevel, suggestedMaxLevel, suggestionReason? }`. The nearest visible ancestor gives `parentPath`, or `null` for a root. The suggested levels are the most common and highest uncovered levels for eligible direct members, excluding `owner`. When uncovered eligible GitLab members exist for a new group and all hold `owner`, `suggestionReason` is `owner_only`. Kubernetes lists namespaces within the configured scope and the `cluster` object when `scope.cluster: true`. Each uses its scope-specific ladder and suggests the most common supported direct membership level. GitHub suggests the most common supported level among active direct members. Each suggestion is `null` when no level is available. |
| POST | `/api/admin/catalog/import/apply` | admin | `{ system, paths[], accessLevels?, maxAccessLevels? }` → `{ created, skipped, disappeared }`. Both level maps are keyed by path, and the connector schema validates the resulting range. GitLab uses `guest\|reporter\|developer\|maintainer\|owner`. A path without a default-level choice uses the suggestion from the current snapshot and selected tree, or is skipped if no level is suggested. An inferred level uses the suggested maximum when it differs from the default. An explicit level is fixed unless the caller also supplies a maximum. GitHub and Kubernetes accept a supported default and optional maximum for the object. Without a default-level choice, they use the current snapshot suggestion. Google Workspace excludes configured forbidden groups. |
| GET | `/api/admin/catalog/import/members/preview` | admin | `?entitlement=` (repeatable) → `{ snapshotAt, snapshotMissing, grants, orphans[], termRange }`. Imported grants for items managed by leads have no expiry. Pending invitations are omitted. An existing account link allows import when the snapshot has no email. GitLab memberships at or below an active ancestor grant contribute to the row's optional `covered` count. This includes a qualifying ancestor grant planned in the same batch. Direct grants store the observed level if the catalog range allows it. Kubernetes grants also retain the observed level if the catalog range allows it. Missing or disallowed levels, including retired Kubernetes levels, are reported as `level_not_allowed` for candidate grants. Kubernetes imports only linked accounts and reports the others as `unlinked_account` orphans. Google Workspace reports external users as `external_member` orphans and leaves them out of imported grants. |
| POST | `/api/admin/catalog/import/members/apply` | admin | `{ entitlementIds[] }` → report `{ created, skipped, byEntitlement, orphans, emptyEntitlements }`. GitLab imports ancestors before descendants. Each row in `byEntitlement` includes `covered` when the count is positive. Use `?format=csv` for the same per-item rows. CSV includes the `covered` column when any row has a positive count. For Kubernetes, applying also queues creation of a dopusk RoleBinding for a namespace grant or ClusterRoleBinding for a cluster grant at the observed level. |

## Reconciliation

| Method | Path | Caller | DTO |
|---|---|---|---|
| GET | `/api/drift` | admin | `?system=&entitlement=&kind=&managedBy=&open=` → `{ id, kind: extra\|missing\|object, entitlement, effectiveMode, managedBy, account?, person?, grantId?, actualLevel?, level?: { actual, expected }, object?: { groupMissing?: true, missingRoles?: string[], extraRoles?: string[] }, lastError?, runId, detectedAt, resolvedAt?, resolution?, isOwnAccount }`; `managedBy` is the item's current management mode (`dopusk` or `leads`). `account` carries `sourceState?: disabled_in_source\|disabled_by_dopusk\|not_in_system` when the account is disabled in the snapshot (`enabled: false`; PostgreSQL `NOLOGIN` without `disabled_at` does not set `disabled_in_source`), disabled by dopusk (`disabled_at` set and not superseded by a snapshot whose read started after `disabled_at` reporting the account enabled again: `enabled: true` for Keycloak/GitLab/GitHub, `canLogin: true` for PostgreSQL, or non-`suspended` `status` for Tailscale; Headscale carries no enabled state so `disabled_by_dopusk` stays), or absent from the latest account-directory snapshot and memberships (only on systems with an account directory; omitted on derived-directory systems such as VPN or Kubernetes, and omitted otherwise), plus `openExtraCount?` with the total open `extra` drift rows for that account in its system. `actualLevel` is the observed membership level when available. `level` describes a `missing` membership with a level different from the grant; `object` describes group settings drift, which has no account, person or grant; role identifiers use `realm:<role>` or `client:<client>:<role>`; `lastError` is the failure reason code (`account_missing`, `group_missing`, etc., `WRITING.md`, 4.4) after final retry exhaustion |
| GET | `/api/reconcile/runs` | admin | `?system=` → runs with counters (including `objectFound`) and error |
| GET | `/api/reconcile/summary` | admin | `{ systems: { system, ceiling, lastRun?, snapshotAt, snapshotMissing, openDriftCount }[], globalCeiling? }`: latest run and snapshot per system, open drift count, `ceiling` is the system's effective ceiling; `globalCeiling?: observe|off` is the reconciliation override when set |
| POST | `/api/drift/:id/accept` | admin (not self) | `extra` only: creates an `import` grant for the account's person → `{ drift, grantId }`, drift marked `accepted`. Missing access and group settings drift return `409 missing_not_acceptable` and `409 object_not_acceptable` respectively. For items with a level range the grant stores the observed membership level. A missing, unsupported or out-of-range level returns `409 level_not_allowed`. |
| POST | `/api/drift/:id/enforce` | admin (not self) | manual enforcement, works even in `observe`: `extra` removes access; `missing` triggers "Grant again" / "Retry" (`sync_grant`); `object` applies catalog settings (`apply_entitlement`), reusing a queued task for the entitlement revision, or returns `conflict` with `apply_not_supported` if the connector lacks that capability → `202 { taskId }` on acceptance |
| POST | `/api/drift/accounts/:id/enforce` | admin (not self) | manual bulk removal of all open `extra` drift items for the external account in its system, without requiring a link to a person, in any reconciliation mode; idempotent over queued `resolve_drift` tasks and writes one summary `drift.enforce_enqueued` audit event with the row count; rejects the caller's own account (`403 own_account`), protected/excluded accounts (`409 protected_account`), and accounts with no open `extra` drift (`409 already_resolved`) → `202 { tasks: [{ driftId, taskId }] }` |
| POST | `/api/external-accounts/:id/link` | admin (not self, matching email) | `{ personId }` → account |

## Manual external account links

| Method | Path | Caller | DTO |
|---|---|---|---|
| GET | `/api/admin/external-accounts` | admin | `?system=&login=` → `{ account: { id, login, externalId } \| null }`. Matches the full login in the system's latest account snapshot, ignoring case. Returns `null` in `account` if no available account matches, or `409` for ambiguous or already linked logins. |
| POST | `/api/admin/external-accounts/:id/link` | admin (not self) | `{ personId }` → `{ id }`. Links an unlinked account in the snapshot. Returns `409` if the account is already linked, the person already has an account in this system, or the person is disabled. |
| DELETE | `/api/admin/external-accounts/:id/link` | admin (not self) | `?personId=` → `{ id }`. Removes the manual link to that person. Returns `409` if that manual link no longer exists. |

Lookup and link return `403 identity_system_manual_link` for the configured sign-in system. The administrator's person card response includes `manualLink: true` on accounts linked through this flow. The audit log records `external_account.linked` and `external_account.unlinked` with the administrator and the person.

## Settings

Admin settings include the boolean `approvals.autoApproveOwnerRequests`, which defaults to `false`. Update it with `PUT /api/admin/settings` using the current `revision` and `settings: { approvals: { autoApproveOwnerRequests: true } }`.

The `telemetry.enabled` setting defaults to `true`. Set it to `false` in
the same revisioned update to turn off reports and clear the stored
installation ID. The top-level `telemetry` response describes the effective
status and includes the report preview and receiver. It also includes the
first eligible send time and the last attempt and outcome when available.
See [Usage statistics](TELEMETRY.md) for the report fields and the deployment
options that take precedence over the stored setting.

| Method | Path | Caller | DTO |
|---|---|---|---|
| GET | `/api/settings/effective` | all | values needed by forms: `{ requestForOthers: boolean, justificationRequired: { standard, privileged }, terms: { standard, privileged }: { perpetualDefault, defaultDays?, maxDays? }, accessVisibility, requestVisibility }`; `requestForOthers` reflects the "who can request for others" setting only: when `requestVisibility = participants`, the form hides "for someone else" from non-admins and the server enforces the denial regardless |
| GET | `/api/admin/settings` | admin | `{ settings: { accessVisibility, requestVisibility: all|participants, approvals, justification, terms, requestForOthers, leadsManagementEnabled: boolean, autoCancelDays, registration: { mode: closed|domain|open, allowedDomains: string[] }, extensionWindowDays: 1..365, defaultLanguage: ru|en, telemetry: { enabled } }, revision, telemetry, config: { systems[], notifyChannels[], reconcileCeiling?: observe|off }, updatedAt?, updatedBy? }` — `config` is read-only; each system has its own `reconcileCeiling`, and `config.reconcileCeiling` is the global override (`DOPUSK_RECONCILE_CEILING`) when set |
| PUT | `/api/admin/settings` | admin | partial `settings` + `revision` (`terms.*.maxDays: null` clears the maximum; `registration: { mode?, allowedDomains? }` replaces the domain list in full and lowercases domains; `leadsManagementEnabled`, `extensionWindowDays`, `defaultLanguage`, `telemetry: { enabled }`) → `{ settings, revision, updatedAt?, updatedBy? }`; errors return `validation` with field path (`settings.registration.allowedDomains`, `settings.registration.allowedDomains.<i>`: `domain` mode with no domains, domain with `@`, `*`, space, without a dot, duplicate, or more than 50); stale `revision` returns `conflict`; changes write one `settings.changed` audit event with `before`/`after` and notify admins |
| GET | `/api/admin/setup` | admin | `{ completedAt?, completedBy?: { id, login, fullName }, openSteps: 0..3, systems: { total, ready }, catalog: { entitlements, notRequestable, withoutOwners, bySystem: { system, entitlements }[] }, admins }` — initial setup state; reads the database only and never calls external systems. The "Systems" step is ready when at least one system is configured and every system has a successful last connection check and snapshot (`ready` is the count of such systems); "Import" is ready when at least one non-retired entitlement exists in the catalog; "People and owners" is ready when at least two active admins exist and every non-retired entitlement has an owner (own or inherited from system). `openSteps` is the count of unready steps among these three (0–3); the "Sign-in and language" step has no state. Retired entitlements are excluded from counts; `notRequestable` counts entitlements with `isRequestable: false`; `bySystem` is keyed by system code for systems that have entitlements. Absent `completedAt` means setup is incomplete |
| POST | `/api/admin/setup/complete` | admin | empty body → `{ completedAt, completedBy }`: writes the `setup` key in `setting` and one `setup.completed` audit event (`details.openSteps`) in a single transaction; the key is excluded from `GET`/`PUT /api/admin/settings` and does not change their `revision`, `updatedAt`, or `updatedBy`, and emits no `settings.changed` notification; repeated calls return the saved state without writing; the flag cannot be unset |

`leadsManagementEnabled` defaults to `false` when no value is stored. Setting it to `false` while catalog items use `managedBy: leads` returns `409 conflict` with `details.reason: leads_management_in_use` and `details.count` equal to the number of items using the mode, including retired items.

### Name-based hierarchy

| Method | Path | Caller | DTO |
|---|---|---|---|
| GET | `/api/admin/hierarchy` | admin | `{ levels, systems: [{ code, patterns, supportsNaming }], presets, revision, updatedAt?, updatedBy? }` |
| PUT | `/api/admin/hierarchy` | admin | `{ levels?, systems?: { [code]: { patterns } }, revision }` → same DTO as GET. Supplied keys replace the dictionary or the affected systems' entire pattern lists. An empty list turns name matching off for that system. A stale revision returns `409 stale_revision`. |
| POST | `/api/admin/hierarchy/preview` | admin | `{ levels?, systems?: { [code]: { patterns } } }` → `{ systems: [{ code, positions, groups, diff: { added, removed }, affectedPeople }] }` |

The hierarchy has its own revision, starting at `1`. Every save writes a `settings.changed` audit event with `details.key = 'hierarchy'`, `before` and `after`. The update and preview validate naming patterns, role levels, and system support. Validation issues carry a dotted `path` such as `systems.<code>.patterns.<i>` or `levels.<i>.<j>` and a code in `message`. The dictionary has 2–12 nonempty ranks and up to 200 words. Words contain 1–32 Unicode letters or numbers and are stored in lowercase. Each system supports up to three distinct naming patterns.

Preview includes the explicitly supplied systems plus systems with enabled patterns when a dictionary is supplied. It reads a consistent database snapshot, including retired positions. A position has `{ id, code, name, match: { pattern, app, role, rank, env?, team? } }` or `{ id, code, name, skip }`. The skip codes are `no_match`, `unknown_role`, `has_levels` and `no_naming`. The pattern index starts at `0` and rank starts at `1` for the lowest level. A group has `{ key: { pattern, context, app, env?, team? }, positions: id[] }`, with position IDs ordered from highest to lowest rank. The diff lists added and removed `{ entitlementId, coveredId }` pairs relative to saved settings. `affectedPeople` is the distinct count of people holding an active, unexpired grant for a covering position in an added pair, per system.

## Audit and metrics

| Method | Path | Caller | DTO |
|---|---|---|---|
| GET | `/api/audit` | admin | `?from=&to=&actor=&actorKind=&action=&objectType=&objectId=&correlationId=` → events in reverse chronological order. VPN profile issuance records `action=vpn_profile.issued` with `objectType=vpn_device`. Browser pickup records `action=connector.service_account` with `objectType=vpn_device` and `details.operation=pickup_vpn_profile`. |
| GET | `/api/metrics/report` | admin | `?from=&to=&format=json|csv&baseline.<metric>=` → before/after metrics report (JSON with `baseline?` or CSV `metric,before,after`; defaults to the last 30 days) |

Report metrics for `/api/metrics/report` (names in CSV and `baseline.<metric>` keys):
`requestToGrantDuration.medianMs`, `requestToGrantDuration.p90Ms`, `requestToGrantDuration.maxMs`, `approvalToGrantDuration.medianMs`, `approvalToGrantDuration.p90Ms`, `approvalToGrantDuration.maxMs`, `activeGrants.total`, `activeGrants.withExpiry`, `activeGrants.perpetual`, `approverCoverage.requestTotal`, `approverCoverage.requestWithApprover`, `approverCoverage.importedTotal`, `revocationDuration.expiryMedianMs`, `revocationDuration.offboardingMedianMs`, `driftByWeek.<YYYY-MM-DD>.extra`, `driftByWeek.<YYYY-MM-DD>.missing`, `driftByWeek.<YYYY-MM-DD>.object`, `catalogChangesCount`, `importCounts.orphans`, `importCounts.extra`, `manualStepsPerRequest`.

Prometheus metrics are exposed at `/metrics` on a separate port of `api` and `worker` and are not part of the HTTP API contract.
