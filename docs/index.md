---
title: "dopusk documentation"
description: "Documentation map by audience: users and resource owners, administrators and operators, and contributors."
---

Documentation map by audience: users and resource owners, administrators and operators, and contributors.

---

## Users and Resource Owners

| Document | Covers |
|---|---|
| [USER.md](./USER.md) | Signing in, UI language and theme, **My access** (expiry, extension, giving up access), requesting access, tracking and cancelling requests, **People**, and approving requests as a resource owner |

---

## Administrators and Operators

| Document | Covers |
|---|---|
| [ADMIN.md](./ADMIN.md) | Roles and access control, initial setup wizard, registration modes, admin settings, catalog management, import, onboarding, offboarding, reconciliation and drift, rotating connector secrets, and backups |
| [ADOPTION.md](./ADOPTION.md) | Infrastructure-as-code boundary (Terraform `removed` blocks) and `import` → `observe` → `enforce` rollout |
| [INSTALL.md](./INSTALL.md) | Helm and Compose installation, connector setup, secrets, notifications, usage statistics, connector verification, and emergency CLI |
| [SECURITY-HARDENING.md](./SECURITY-HARDENING.md) | Hybrid TLS 1.3 key exchange for PostgreSQL, ingress, Keycloak, and the SMTP relay; per-endpoint verification; and upstream dependencies |
| [MCP.md](./MCP.md) | MCP transports, delegated credentials, available tools, and audit attribution |
| [TELEMETRY.md](./TELEMETRY.md) | Anonymous usage reporting, report fields, preview, and opt-out |
| [Runbooks](./runbooks/index.md) | Procedures for incidents, database restore, connector credential and SSH CA compromise, and service recovery |
| [Local stand](https://github.com/nottoad/dopusk/blob/main/deploy/compose/README.md) | Docker Compose stand for local testing, test accounts, Mailpit, and clock shifts; single-host [minimal compose](https://github.com/nottoad/dopusk/blob/main/deploy/compose/minimal/README.md) and [full demo stack](https://github.com/nottoad/dopusk/blob/main/deploy/compose/full/README.md) |

---

## Contributors

| Document | Covers |
|---|---|
| [ARCHITECTURE.md](./ARCHITECTURE.md) | Processes, trust boundaries, package layering, data model, state machines, reliability guarantees, connectors, sizing defaults, and residual risks |
| [adr/](adr/) | [Auth and transactional outbox](./adr/0001-better-auth-and-pg-boss.md), [Keycloak service client](./adr/0002-keycloak-service-client.md), [GitLab admin token](./adr/0003-gitlab-admin-token.md), [PostgreSQL targets](./adr/0004-database-access.md), [Google Workspace](./adr/0005-google-workspace-service-account.md), [GitHub App](./adr/0006-github-app.md), [Kubernetes RBAC](./adr/0007-kubernetes-rbac.md), [SSH CA](./adr/0008-ssh-certificate-authority.md), [VPN module and profile delivery](./adr/0009-vpn-module.md), [Tailscale and Headscale](./adr/0010-tailscale-connector.md), [VPN gateway agent](./adr/0011-vpn-agent-on-gateway.md), [Static Astro landing page](./adr/0012-static-landing-page.md), [OIDC provider list](./adr/0013-oidc-provider-list.md), [OIDC email trust and account linking](./adr/0014-oidc-email-trust-and-linking.md), [Account enabled state](./adr/0015-account-state.md), [Panel-configured target systems](./adr/0016-panel-systems.md), [MCP endpoint in `api`](./adr/0017-mcp-endpoint-in-api.md), [People import from account snapshots](./adr/0018-people-import.md), [Yandex Cloud accounts through the identity federation](./adr/0019-yandex-identity-federation.md), [Access packages and grant sources](./adr/0021-access-packages-and-grant-sources.md) |
| [API.md](./API.md) | Canonical HTTP route table, access rules, cross-origin guard, and error envelope |
| [STACK.md](./STACK.md) | Pinned runtime, database, and library versions and one-job–one-library rules |
| [TESTING.md](./TESTING.md) | Canonical "Tests — minimum" policy, test levels, local check commands, and non-goals |
| [UI.md](./UI.md) | Web panel color tokens, surfaces, typography, `@dopusk/ui` components, page templates, screen behaviour, and `dopusk-art` graphics |
| [apps/site/](https://github.com/nottoad/dopusk/blob/main/apps/site/README.md) | Landing page `dopusk.dev` in English, Russian, Simplified Chinese, and Japanese: build, copy, styles from `@dopusk/ui`, and the link check |
| [apps/telemetry/](https://github.com/nottoad/dopusk/blob/main/apps/telemetry/README.md) | Usage report receiver, retention, local tests, and deployment |
| [WRITING.md](./WRITING.md) | Interface copy principles, templates, system reason catalog, and RU → EN term table |
| [design/logo/](./design/logo/index.md) | Brand wordmark, sign SVGs, app icons, and PNG exports |
| [screens/](https://github.com/nottoad/dopusk/tree/main/docs/screens) | Reference web panel screenshots used in documentation |
| [RELEASING.md](./RELEASING.md) | CalVer versions, the **Release** workflow, release notes, fixing a past series, publishing the site, Mintlify (`docs.dopusk.dev`) setup, and release verification |

The documentation site at `https://docs.dopusk.dev` is configured via [`docs.json`](https://github.com/nottoad/dopusk/blob/main/docs/docs.json) (`docs/` as the Mintlify root directory, publishing `main` without versioned Markdown copies; connecting the Mintlify GitHub App and `docs` DNS record is `maintainer-only`, see [RELEASING.md](./RELEASING.md#documentation-site-docs-dopusk-dev)). Repository contributor workflow and agent rules live at the root in [CONTRIBUTING.md](https://github.com/nottoad/dopusk/blob/main/CONTRIBUTING.md) and [AGENTS.md](https://github.com/nottoad/dopusk/blob/main/AGENTS.md).
