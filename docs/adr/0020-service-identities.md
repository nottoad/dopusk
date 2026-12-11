---
title: "ADR-0020: Service Identities"
sidebarTitle: "ADR-0020: Service identities"
description: "How dopusk models non-human service identities as owned service people with separation of duties and sign-in denial."
---

- **Status:** Accepted
- **Date:** 2026-12-12

## Context

Non-human identities — CI pipelines, deployment bots, and scheduled scripts — need bounded, auditable access to target systems through the same approval, expiry, revocation, and reconciliation rules as human access. Previously `person.kind = 'service'` existed in the schema only as an imported or legacy label with no accountable human owner, no self-service lifecycle, no separation-of-duties guard on the owner, and no sign-in block.

## Decision

1. **Data model — Model A (`person` with `kind = 'service'`, `owner_id`, and `purpose`).** A service identity is a row in `person` with `kind = 'service'`, a nullable `owner_id` referencing `person(id)` (`ON DELETE RESTRICT`), and a nullable `purpose` (trimmed, 1–500 characters). Database `CHECK` constraints enforce that only `kind = 'service'` rows may hold `owner_id` or `purpose`, and `owner_id` cannot reference the row itself. A partial index covers `owner_id WHERE owner_id IS NOT NULL`. Reusing `person` lets `external_account`, `request`, `approval`, `access_grant`, reconciliation, offboarding, and `audit_event` work uniformly without polymorphic foreign keys or parallel tables.
2. **Feature gate and creation.** The administrator setting `serviceIdentitiesEnabled` defaults to `false` (an unreadable stored value counts as `false`). While it is off, `POST /api/me/service-identities` returns `403 service_identities_disabled` before writing. When it is on, any active `employee` or `guest` with a sign-in user (`auth_user`) may create a service identity (`status = 'active'`, `kind = 'service'`, `owner_id = caller`, no email, no `auth_user`, audited atomically as `service_identity.created`). Control stays on every access grant rather than gating creation to administrators alone.
3. **Owner eligibility and sign-in exclusion.** An owner must be an active, non-merged `employee` or `guest` (`owner_not_eligible` otherwise; `service`, `disabled`, and merged people cannot own a service identity). Assigning an owner (`PUT /api/admin/service-identities/:id/owner`) to a `service` person that already holds an `auth_user` is refused with `409 service_identity_has_sign_in`. Existing ownerless `kind = 'service'` records stay valid and appear in `GET /api/admin/service-identities`; an administrator can assign an owner later once they have no sign-in user.
4. **Sign-in denial.** Any OIDC or GitHub sign-in attempt that resolves to a `service` person with `owner_id IS NOT NULL` is refused with `service_identity` before creating an `auth_user` or `auth_account` row. Ownerless `service` records without `owner_id` keep their existing sign-in behavior so pre-existing records do not break on upgrade.
5. **Requests, separation of duties, visibility, and retirement.**
   - Owner `O` may submit access requests for their own service identity `S` without requiring `requestForOthers` and even under `requestVisibility = participants`. Items targeting a system where `S` has no linked `external_account` and the connector has no `credentials` capability (including `derived` account directories) are refused with `409 service_account_missing` before acquiring row locks or writing.
   - `O` is excluded from every approval pool for items whose beneficiary is `S` and is refused with `403 own_request` on any manual decision via HTTP or MCP; `autoApproveOwnerRequests` never auto-approves `O`'s requests for `S`.
   - `O` sees `S`'s grants in `GET /api/grants/mine` (tagged with `holder`) and on `S`'s person card and requests under strict visibility, and may give them up (`giveUp: true` → `given_up`). Callers other than `O` and admins receive unchanged responses.
   - `O` (`POST /api/me/service-identities/:id/retire`; non-owned or unknown returns `404`) or an administrator (`POST /api/admin/service-identities/:id/retire`) retires `S` through the offboarding path: `S` becomes `disabled`, active grants move to `revoking`, an `offboarding` request is created, and `service_identity.retired` is recorded in the same transaction.
6. **Keycloak is out of release.** Creating Keycloak clients, managing client secrets, and binding Keycloak client service accounts are explicitly out of scope for this release. [ADR-0002](./0002-keycloak-service-client.md) is unchanged.
7. **Follow-up phases (context).** Owner offboarding without a successor retires owned service identities alongside the owner (phase R2); GitLab bot-token permissions are configured on the system connection (phase R4); browser panels and sealed one-time token pickup follow in phases R3 and R5.

## Rejected options

- **Model B — Separate `service_identity` table with polymorphic foreign keys or parallel grant/request/drift tables.** Every grant, request, approval, external account, drift event, and offboarding flow already keys on `person_id`. Duplicating those tables or replacing `person_id` with polymorphic `(holder_kind, holder_id)` columns would lose PostgreSQL foreign-key integrity, split unique open-grant and conflict indexes, and double the surface of reconciliation and approvals for no security gain.
- **Model C — Separate `service_identity` table backed by a 1:1 shadow `person` row.** Keeping two tables synchronized across creation, status changes, retirement, audit, and queries introduces drift between `service_identity` and `person` while still storing the holder in `person`. Two columns (`owner_id`, `purpose`) and two `CHECK` constraints on `person` express the same invariants directly at the database level.
- **Keycloak client provisioning in this release.** Managing confidential OIDC clients and secrets in Keycloak requires widening the service client permissions in [ADR-0002](./0002-keycloak-service-client.md) and adding dedicated FGAP denial probes on Keycloak 26.8.2; it stays a separate future ADR and release.

## Consequences

- `person` gains nullable `owner_id` and `purpose` (migration `039_service_identities.ts`), and `agent_token` gains an optional `label` (1–64 characters) for human-managed MCP credentials.
- Every sign-in path checks `kind === 'service' && owner_id !== null` before creating `auth_user`, preventing owned bots from entering the panel.
- Approval pools, HTTP decisions, MCP decisions, and automatic owner approval all enforce separation of duties for `O` on `S`'s items, matching the rules for human requesters and beneficiaries.
- See [Architecture](../ARCHITECTURE.md) and [API](../API.md) for the schema invariants and route table.
