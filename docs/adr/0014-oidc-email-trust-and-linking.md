---
title: "ADR-0014: OIDC email trust policy and trusted-email account linking"
sidebarTitle: "ADR-0014: OIDC email trust and linking"
description: "When dopusk trusts an email from an OIDC provider and links a sign-in account to an existing person."
---

## Status

Accepted (amends [ADR-0001](./0001-better-auth-and-pg-boss.md) item 2 and [ADR-0013](./0013-oidc-provider-list.md)).

Amended by [#275](https://github.com/nottoad/dopusk/issues/275): decision 6 adds linking from the profile by the live session and decision 7 adds dopusk's own unlinking. Decisions 1 to 5 are unchanged for linking at sign-in.

## Context

With multiple OIDC sign-in providers (`auth.providers[]`), a user signing in through a second corporate provider with the same email previously received `account_not_linked` because implicit account linking was disabled globally. At the same time, providers differ in how reliable their email claims are: some verify emails (`email_verified: true`), some corporate directories omit `email_verified`, and public providers allow users to set arbitrary emails. Relying on `better-auth`'s static `trustedProviders` list would delegate account-linking security to library defaults rather than enforcing dopusk's blocked-user, disabled-person, and per-provider rules.

A provider whose email is never trusted (every GitHub provider, or an OIDC provider with `emailTrust: never`) cannot be linked by email at all. A person who signs in through Keycloak has no way to attach a GitHub account, and a GitHub-only installation has no second method to offer.

## Decision

1. **Per-provider `emailTrust` policy:** Add `emailTrust` (`claim` | `always` | `never`, defaulting to `claim` for `type: oidc`) to every `auth.providers[]` entry in `packages/config` (and `deploy/chart/values.schema.json`).
    - `claim`: trusts the email only when `email_verified: true`.
    - `always`: treats the provider's email as verified even without `email_verified`.
    - `never`: never trusts the provider's email for `person` matching, `domain` registration, `bootstrapAdmin`, or account linking; in `open` mode, `person.email` is stored as `null`, while `auth_user.email` still receives the normalized incoming address (with `auth_user.email_verified` set to `false`), which can block a colleague's first OIDC sign-in under the same address with `account_not_linked` because `auth_user_email_key` enforces uniqueness. A `type: github` provider accepts only this value.
2. **dopusk-gated linking without `trustedProviders`:** Enable `accountLinking: { enabled: true, disableImplicitLinking: false, requireLocalEmailVerified: true }` in `better-auth` with `trustedProviders` left empty, canonicalize provider `email` with Unicode NFC, JavaScript `trim()` (Unicode edge whitespace), `toLowerCase()`, and NFC again in that order (lowercasing can produce a pair that only then has a precomposed form) and `emailVerified` per `emailTrust` in `mapProfileToUser` before any user/person lookup, and gate every `link-account` attempt in `user.validateUserInfo` (`evaluateOidcSignIn`).
3. **Linking invariants at sign-in:** Linking succeeds only when both the incoming provider's email (per `emailTrust`) and the existing `auth_user.email_verified` are verified for the same canonical address, the `auth_user` is not banned (`sign_in_blocked`), the linked `person` is not disabled (`person_disabled`), and the `auth_user` does not already hold an `auth_account` for the same `provider_id` (preventing silent `sub` replacement within a single provider).
4. **Closed direct linking/unlinking endpoints:** Disable `/link-social` and `/unlink-account` in `DISABLED_ADMIN_PATHS` so explicit linking/unlinking endpoints (including `link-social` with an ID token, which bypasses `validateUserInfo`) cannot be used outside the gated OIDC flow. The routes of decisions 6 and 7 are the only way to link or unlink outside the sign-in flow.
5. **Audit and zero-token invariant:** Linking a second `auth_account` executes the `auth_account` insert and the `auth_account.linked` audit event (`AUTH_USER` object) in a single transaction via `recordAuthAccountLinked` (rolling back the link if auditing fails), while `account.create.before` continues clearing all token and password columns to `null`.
6. **Explicit linking from a live session:** A signed-in person links a further provider from the profile.
    - `POST /api/me/sign-in-methods/:providerId/connect` starts the link by calling `linkSocialAccount` of `better-auth` server-side; the HTTP route stays disabled. The library ties its one-time state (ten minutes, deleted when read) to the calling session and its user, and its callback refuses when that session is gone.
    - The callback passes `user.validateUserInfo`, as every link does, there through `evaluateSignInMethodLink`: the live session that started the link proves who is linking. No email is trusted or compared, which is what lets a provider with `emailTrust: never` be linked at all.
    - The link is refused with `sign_in_method_in_use` when the external `(provider_id, account_id)` belongs to another user or the caller already holds a method of that provider, with `membership_required` when the provider's `require` is not met, with `domain_not_allowed` when the hosted domain of an OIDC provider does not match, and with `sign_in_blocked` or `person_disabled` for a blocked user or a disabled person. Nothing is merged or moved between users. `UNIQUE (provider_id, account_id)` on `auth_account` backs the refusal under a race: the insert that loses is refused in the transaction of its audit event, so both are rolled back, and the losing link returns with `sign_in_method_in_use` like any other refusal.
    - To let that callback past the library's own address checks, `accountLinking.allowDifferentEmails` is enabled and the provider profile is reported as verified for the length of the link callback alone (`getOAuthState().link` of `better-auth/api`). Both reach the explicit path only: `trustedProviders` stays empty, a sign-in never reports a `never` address as verified, and linking at sign-in keeps the rules of decisions 2 and 3.
7. **Unlinking with a last-method guard:** `DELETE /api/me/sign-in-methods/:id` (the person) and `DELETE /api/people/:id/sign-in-methods/:accountId` (an administrator) lock the user row and then its `auth_account` rows with `FOR UPDATE`, refuse unlinking the last method of a configured provider (`auth.providers[]`)—or any method when no configured-provider method remains—with `last_sign_in_method`, and write `auth_account.unlinked` in the same transaction as the delete. Only the person links new methods.

## Consequences

- Migration 022 canonicalizes stored `auth_user.email` values in application code and refuses the upgrade when multiple users have the same canonical email, reporting their IDs. The unique constraint `auth_user_email_key` from migration 002 covers the stored value; lookups compare it directly with canonicalized input.
- Migration 025 canonicalizes stored `person.email` and `external_account.synced_email` values with `normalizeEmail` in application code (turning empty/whitespace-only addresses into `null`), refuses the upgrade when multiple `employee` or `guest` rows share a canonical email (reporting their count and numeric IDs), and replaces the `lower(email)` index `person_email_uq` with a direct unique index on `email`; writes to `person.email` and `external_account.synced_email` canonicalize input and lookups compare directly against `normalizeEmail(...)`.

- Seamless provider/realm migration works without deleting `auth_*` rows when both providers are configured side by side with trusted email.
- `bootstrapAdmin` is blocked when `emailTrust` is `never` and allowed when `emailTrust` is `always`.
- Library upgrades of `better-auth` must be verified against the linking and rejection test suite because `handleOAuthUserInfo`'s `validateUserInfo` hook (`action: "link-account"`) is part of the security boundary. The same holds for the explicit link: `getOAuthState().link`, the session binding of `linkSocialAccount`, and the order in which the callback parses the state before it reads the provider profile are part of that boundary too.
- A person can add a method whose provider account carries another address, or none. The risk is bounded by the session: whoever can start the link already acts as that user, and the link cannot be steered onto another user because its state names the user who started it and dies with their session.
- One method per provider per user: a second account of a provider the user already holds is refused with `sign_in_method_in_use`.
- Removing a provider from the configuration leaves its methods listed (without a type) and unlinkable while at least one method of a configured provider remains, so a person is never left with a method they cannot see.
