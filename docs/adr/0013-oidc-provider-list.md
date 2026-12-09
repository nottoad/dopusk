---
title: "ADR-0013: OIDC provider list"
description: "How an installation configures several OIDC sign-in providers, each with its own issuer, client and secret reference."
---

## Status

Accepted.

## Context

An installation can need more than one issuer for panel sign-in, while subject identifiers are scoped to their issuer. Matching an issuer's subject against an unrelated system can attach the wrong external account.

## Decision

Configure one or more OIDC providers in `auth.providers[]`, each with a stable ID, display name, issuer, client and API-only secret reference. A provider may name the system whose external accounts share its subject identifiers. Matching and external-account creation use only that system; without a system neither operation is performed. Hosted-domain restrictions belong to the individual provider. `auth.identitySystem` retains its existing role in onboarding.

The API publishes provider IDs and names to the sign-in screen. Implicit linking of existing sign-in accounts by email was initially disabled here and is now governed by `emailTrust` per [ADR-0014](./0014-oidc-email-trust-and-linking.md). Provider IDs are part of stored account identity and must remain stable during upgrades.

## Consequences

Operators register a callback and supply an API secret and egress for every issuer. Existing single-provider configuration must be migrated to the list form. The API warns about stored provider IDs missing from configuration. Policy for trust in email is decided in [ADR-0014](./0014-oidc-email-trust-and-linking.md); per-provider token-claim membership policy is enforced via optional `require` (`claim` and `anyOf`) against the verified ID token (see [INSTALL.md](../INSTALL.md) and [ADMIN.md](../ADMIN.md)).
