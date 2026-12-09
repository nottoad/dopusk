---
title: "ADR-0006: GitHub App for Organization and Team Membership"
sidebarTitle: "ADR-0006: GitHub App"
description: "Why dopusk manages GitHub organization and team membership through a GitHub App instead of a personal access token."
---

- **Status:** Accepted
- **Date:** 2026-12-03

## Context

dopusk needs to observe and manage direct GitHub organization and team
membership, including pending invitations. A personal access token ties the
connection to a GitHub user and inherits that user's organization access.

## Decision

1. **One GitHub App installation per configured organization.** Create a GitHub App
   with the organization **Members: read** permission for snapshots or
   **Members: write** for grants and revocations, and install it on the target
   organization. Set the organization login and the app's client ID (or numeric
   app ID) in the connection. The worker discovers the installation for that
   organization and checks an explicitly configured installation ID against it.
   The connection check verifies read access. Membership changes require a
   separate write token.
   [Finding the installation ID](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation)
2. **Worker-only signing key.** Store the GitHub-generated RSA private key (PEM)
   in the installation's secret store and expose it to the worker through
   `privateKeyEnv`. The worker signs an RS256 JWT with WebCrypto and requests an
   installation token limited to **Members: read** for reads. The worker requests
   a separate **Members: write** token for membership changes. It caches both in
   memory and refreshes them before expiry. The private key has no expiry date.
   The worker monitors key rejection and excludes the key from expiry checks.
   Rotate the key by replacing the worker secret, restarting the worker,
   checking the connection and retiring the previous key.
   [Signing GitHub App JWTs](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app)
3. **Scoped direct snapshots.** The connector reads organization members, including
   owners, and direct members of the configured teams. Omit `scope.teams` to
   include all teams or set it to an empty list to include none. Set `scope.org`
   to `false` to exclude the organization membership object while keeping the
   organization's account directory. The worker rejects member reads outside
   this scope before obtaining an installation token. When GitHub omits
   `inherited`, the entry is excluded from the direct snapshot and membership
   changes for that entry are rejected. Direct entries without a role and
   invitations with unknown roles are recorded without a level. The invitation
   ID is used in the snapshot when the user ID is unavailable.
   [Team member REST API](https://docs.github.com/en/rest/teams/members)
4. **Scoped membership changes.** Teams use the same allowlist for reads and
   writes. The connector grants team member and maintainer roles. GitHub gives
   organization owners the team maintainer role, which also satisfies their
   requests for team member. If the person is outside the organization, GitHub
   sends an organization invitation as part of the team grant. Enable
   `scope.org: true` explicitly to grant or revoke direct organization membership
   and to offboard accounts from the organization. The organization role granted
   by dopusk is member. Organization removal revokes access to its teams, including
   teams outside the allowlist. Organization owners and configured
   `protectedAccounts` are protected from organization membership changes.
   Billing managers are outside organization membership management.
   Revocation targets the corresponding team or organization membership endpoint,
   including for pending memberships.
   [Organization member REST API](https://docs.github.com/en/rest/orgs/members)
5. **Retry transient errors.** GitHub rate limits, server errors and transport
   failures are retryable. The rate-limit error carries the wait based on
   `Retry-After` or the primary limit's reset time when provided.
   [GitHub REST API rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)
6. **Import organization and team memberships.** The import API uses the
   configured snapshot scope and the connector's level list for each object.
   It imports active memberships for linked accounts even when their snapshot
   has no email. For organization-level SAML SSO, the read installation token
   reads external identities through GraphQL and the snapshot takes an email
   address from SAML `nameId`. The usual unique email match links existing
   people and GitHub accounts.
   [GitHub external identities](https://docs.github.com/en/enterprise-cloud@latest/organizations/managing-membership-in-your-organization/exporting-member-information-for-your-organization)

## Consequences

Start with the system's reconciliation ceiling set to `observe`. GitHub
memberships have no expiry field. dopusk revokes time-limited grants when they
expire, so a stopped worker delays revocation until it resumes. A team synchronized
from an identity provider must be managed through that provider. Enterprise team
membership can continue to grant organization access after direct membership ends.

Repository import and collaborator management are follow-up work. Repository
Administration permission would allow deleting repositories. This connector
uses only organization membership permissions.
