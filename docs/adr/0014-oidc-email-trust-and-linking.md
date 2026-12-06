# 14. OIDC email trust policy and trusted-email account linking

## Status

Accepted (amends [ADR-0001](0001-better-auth-and-pg-boss.md) item 2 and [ADR-0013](0013-oidc-provider-list.md)).

## Context

With multiple OIDC sign-in providers (`auth.providers[]`), a user signing in through a second corporate provider with the same email previously received `account_not_linked` because implicit account linking was disabled globally. At the same time, providers differ in how reliable their email claims are: some verify emails (`email_verified: true`), some corporate directories omit `email_verified`, and public providers allow users to set arbitrary emails. Relying on `better-auth`'s static `trustedProviders` list would delegate account-linking security to library defaults rather than enforcing dopusk's blocked-user, disabled-person, and per-provider rules.

## Decision

1. **Per-provider `emailTrust` policy:** Add `emailTrust` (`claim` | `always` | `never`, defaulting to `claim` for `type: oidc`) to every `auth.providers[]` entry in `packages/config` (and `deploy/chart/values.schema.json`).
   - `claim`: trusts the email only when `email_verified: true`.
   - `always`: treats the provider's email as verified even without `email_verified`.
   - `never`: never trusts the provider's email for `person` matching, `domain` registration, `bootstrapAdmin`, or account linking; in `open` mode, `person.email` is stored as `null` and `auth_user.email_verified` as `false`.
2. **dopusk-gated linking without `trustedProviders`:** Enable `accountLinking: { enabled: true, disableImplicitLinking: false, requireLocalEmailVerified: true }` in `better-auth` with `trustedProviders` left empty, canonicalize provider `email` with Unicode NFC, JavaScript `trim()` (Unicode edge whitespace), `toLowerCase()`, and NFC again in that order (lowercasing can produce a pair that only then has a precomposed form) and `emailVerified` per `emailTrust` in `mapProfileToUser` before any user/person lookup, and gate every `link-account` attempt in `user.validateUserInfo` (`evaluateOidcSignIn`).
3. **Linking invariants:** Linking succeeds only when both the incoming provider's email (per `emailTrust`) and the existing `auth_user.email_verified` are verified for the same canonical address, the `auth_user` is not banned (`sign_in_blocked`), the linked `person` is not disabled (`person_disabled`), and the `auth_user` does not already hold an `auth_account` for the same `provider_id` (preventing silent `sub` replacement within a single provider).
4. **Closed direct linking/unlinking endpoints:** Disable `/link-social` and `/unlink-account` in `DISABLED_ADMIN_PATHS` so explicit linking/unlinking endpoints (including `link-social` with an ID token, which bypasses `validateUserInfo`) cannot be used outside the gated OIDC flow.
5. **Audit and zero-token invariant:** Linking a second `auth_account` executes the `auth_account` insert and the `auth_account.linked` audit event (`AUTH_USER` object) in a single transaction via `recordAuthAccountLinked` (rolling back the link if auditing fails), while `account.create.before` continues clearing all token and password columns to `null`.

## Consequences

- Migration 022 canonicalizes stored `auth_user.email` values in application code and refuses the upgrade when multiple users have the same canonical email, reporting their IDs. The unique constraint `auth_user_email_key` from migration 002 covers the stored value; lookups compare it directly with canonicalized input.
- Known limit: `person.email` is not canonicalized this way. Its matching and its unique index `person_email_uq` (migration 001) apply PostgreSQL `lower()` to the stored address, while the incoming address goes through `normalizeEmail`. For letters outside ASCII, where PostgreSQL case mapping can differ from JavaScript, and for addresses stored in decomposed (NFD) form or with surrounding whitespace, the two may not match: sign-in then continues as if no such `person` existed, and `domain` or `open` registration can create a second one. Migration 022 does not rewrite `person.email`; closing this gap is a separate change.

- Seamless provider/realm migration works without deleting `auth_*` rows when both providers are configured side by side with trusted email.
- `bootstrapAdmin` is blocked when `emailTrust` is `never` and allowed when `emailTrust` is `always`.
- Library upgrades of `better-auth` must be verified against the linking and rejection test suite because `handleOAuthUserInfo`'s `validateUserInfo` hook (`action: "link-account"`) is part of the security boundary.
