<div align="center">

<img alt="dopusk" src="docs/design/logo/wordmark.svg#gh-light-mode-only" width="190">
<img alt="dopusk" src="docs/design/logo/wordmark-dark.svg#gh-dark-mode-only" width="190">

**Access granted and revoked on time.**

Self-hosted access lifecycle management for engineering teams:
request → approval → automatic grant → expiry or extension → revocation → offboarding, with an append-only audit log.

<img alt="The dopusk access lifecycle as a dial: request, approval, grant, a term that ends on time, reconciliation" src="docs/screens/readme/dial-en-light.svg#gh-light-mode-only" width="560">
<img alt="The dopusk access lifecycle as a dial: request, approval, grant, a term that ends on time, reconciliation" src="docs/screens/readme/dial-en-dark.svg#gh-dark-mode-only" width="560">

English · [Русский](README.ru.md) · [简体中文](README.zh.md) · [日本語](README.ja.md)

[![CI](https://github.com/nottoad/dopusk/actions/workflows/ci.yml/badge.svg)](https://github.com/nottoad/dopusk/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/nottoad/dopusk/badge)](https://scorecard.dev/viewer/?uri=github.com/nottoad/dopusk)
[![OpenSSF Best Practices](https://www.bestpractices.dev/projects/18195/badge)](https://www.bestpractices.dev/projects/18195)
[![Release](https://img.shields.io/github/v/release/nottoad/dopusk)](https://github.com/nottoad/dopusk/releases)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![DCO](https://img.shields.io/badge/DCO-required-brightgreen.svg)](https://developercertificate.org/)
[![Conventional Commits](https://img.shields.io/badge/Conventional%20Commits-1.0.0-fe5196.svg?logo=conventionalcommits&logoColor=white)](https://www.conventionalcommits.org/)
<br>
[![Bun](https://img.shields.io/badge/Bun-000000.svg?logo=bun&logoColor=white)](https://bun.sh/)
[![TypeScript](https://img.shields.io/badge/TypeScript-3178c6.svg?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-4169e1.svg?logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![React](https://img.shields.io/badge/React-61dafb.svg?logo=react&logoColor=black)](https://react.dev/)

[Features](#features) · [Connectors](#connectors) · [Architecture](#architecture) · [Quick start](#quick-start) · [Documentation](#documentation) · [Contributing](#contributing)

[![Try the live demo](https://img.shields.io/badge/Try_the_live_demo-dopusk.dev%2Fdemo-0969da?style=for-the-badge)](https://dopusk.dev/demo/)
[![Open in GitHub Codespaces](https://github.com/codespaces/badge.svg)](https://codespaces.new/nottoad/dopusk?quickstart=1)

<img alt="dopusk web panel: an access request awaiting approval, the access catalog and the reconciliation report" src="docs/screens/readme/hero-light.png#gh-light-mode-only" width="100%">
<img alt="dopusk web panel: an access request awaiting approval, the access catalog and the reconciliation report" src="docs/screens/readme/hero-dark.png#gh-dark-mode-only" width="100%">

<sub>Browse the <a href="docs/screens/en/light/">English light</a>, <a href="docs/screens/en/dark/">English dark</a>, <a href="docs/screens/ru/light/">Russian light</a>, and <a href="docs/screens/ru/dark/">Russian dark</a> screenshots. Rebuild the panel picture with <code>bun run screens:readme</code>, the dial with <code>bun run --cwd apps/site readme-dial</code>.</sub>

</div>

---

## Why

In teams of a few dozen people, access is usually handed out by hand: a chat message, a group in an identity provider, a member added to a project — and nobody remembers to take it back. dopusk keeps one source of truth for who should have which access, until when and who approved it, and brings target systems to that state through connectors.

dopusk is never in the sign-in path of your tools: if it is down, granted access keeps working.

## Features

- **Home** — open work tools from active grants with links in one launcher, pin frequent tiles in the browser and jump to waiting approvals or expiring access from **Now**.
- **Access catalog & requests** — systems, owners, applications, access packages, tags, approval classes, coverage links and expiry rules in one place; add multiple items or request a composite package in one step, for yourself or someone else.
- **Approvals & auto-approval** — one or two steps with separation of duties and email or messenger notifications; optionally auto-approve step one when an owner requests their standard item for someone else.
- **Expiry & revocation** — extension reminders, early give-up and grant level changes; expiry queues external revocation in effective `enforce` and closes the grant locally in `observe` or `off`, while onboarding and offboarding run in one flow.
- **Drift reconciliation** — dopusk is the source of truth; scheduled checks detect extra and missing access, plus Keycloak group settings, recording drift in `observe` or fixing it in `enforce`.
- **Access reviews** — owners confirm or revoke access in campaigns over everything, one system or one catalog item; a periodic campaign over everything can be turned on in settings.
- **Catalog & member import** — import existing groups, teams and roles from snapshots as catalog drafts, and record current members as active grants without disrupting live access, then roll out from `observe` to `enforce`.
- **Hash-chained audit log** — each request, decision, grant or revocation writes its audit record in the same transaction as the state change; database roles and a trigger enforce append-only storage, and `dopusk audit verify` checks hash-chain integrity.
- **Service identities & agent keys** — create owned non-human identities for pipelines and bots with normal approval, expiry, retirement and audit, and issue one-time scoped MCP keys for agents from your profile.
- **MCP endpoint** — `POST /mcp` on the panel address, with scoped credentials for agents to read grants, find people, submit requests, decide standard items, resolve drift and, on behalf of an administrator, offboard a person after a preview, under the same rules and audit ([MCP endpoint](docs/MCP.md)).
- **Out of the SSO path** — if dopusk is down, granted access keeps working; connector secrets stay isolated in `worker` and never enter the database.

## Connectors

Connectors are idempotent and isolated inside `worker`, so new target systems can be added through the connector kit without changing request, approval or audit logic. Sign-in works with a configurable list of providers: Keycloak, Google Workspace or another OIDC issuer, and GitHub through OAuth ([ADR-0013](docs/adr/0013-oidc-provider-list.md), [ADR-0014](docs/adr/0014-oidc-email-trust-and-linking.md), [Installation](docs/INSTALL.md)). A person links a further sign-in method from the profile; the last one is never unlinked.

- **Keycloak** — groups, realm and client role mappings, membership, accounts, group-setting drift and OIDC sign-in.
- **GitHub** — scoped team and optional direct organization memberships via a GitHub App, with team levels and catalog import; OAuth sign-in for teams that live in GitHub.
- **GitLab** — scoped group and project memberships with per-grant access levels and expiry, group-tree import and optional account provisioning.
- **Kubernetes** — scoped namespace `RoleBinding` grants along a configured `ClusterRole` ladder for OIDC users, fenced by RBAC and a `ValidatingAdmissionPolicy`.
- **Tailscale** — scoped membership in existing tailnet policy groups via OAuth, with ETag-safe updates and linked-user import.
- **Headscale** — scoped membership in self-hosted Headscale policy groups via API key, with version checks and linked-user import.
- **PostgreSQL** — SQL membership in configured group roles with passwordless personal or JIT accounts; JIT disables sign-in and ends sessions after the last managed grant is revoked. With a Keycloak SAML federation, dopusk also manages people's Yandex Cloud accounts for temporary Managed PostgreSQL access, and **My access** shows each holder a **How to connect** button that opens a dialog with the host, TLS, databases and `yc` commands. For Yandex Managed PostgreSQL, a `yandex_mdb` system can also use the password method: dopusk creates cluster users as `dopusk_<lowercased login>`, delivers a generated password once in the browser on request with a five-minute pickup, and replaces it and disables sign-in when access ends, so people need no Yandex Cloud account or IAM binding.
- **SSH certificates** — short-lived OpenSSH user certificates signed by a worker-only Ed25519 CA for active host-group grants.
- **WireGuard / AmneziaWG** — peer management through a standalone gateway agent; sends a `.conf` file and QR code by email, or lets holders claim once in the browser to download `.conf` or display the QR code.
- **Google Workspace** — Google OIDC sign-in and direct membership in scoped Google Groups via the Directory API.
- **Sentry** — organization role and team membership through an internal integration, with invitations and removal at offboarding; self-hosted Sentry 24.10 or newer, or sentry.io.
- **Connector kit** — extensible interface (`packages/connector-kit`) for adding more systems.

## How dopusk compares

dopusk is for small and mid-size engineering teams that want requests, time-bound grants, access reviews and offboarding across their own tools, self-hosted as one image with PostgreSQL. Facts about other products come from their official pages as of December 2026; corrections are welcome.

| Product | License | Self-hosted | Requests with approval | Time-bound, auto-revoked | Access reviews | Offboarding |
|---|---|---|---|---|---|---|
| **dopusk**<br><sub>Access lifecycle</sub> | Apache-2.0 | ✅ one image + PostgreSQL | ✅ | ✅ | ✅ | ✅ |
| midPoint<br><sub>Open-source IGA</sub> | EUPL-1.2 | ✅ | ✅ | ✅ via validity dates | ✅ | ✅ |
| Teleport Community<br><sub>Infrastructure access</sub> | AGPL-3.0 ⚠️ free binaries for small companies | ✅ | ⚠️ CLI, admin reviews | ➖ not stated | ❌ | ❌ no SCIM |
| Teleport Enterprise<br><sub>Infrastructure access</sub> | Commercial | ✅ or cloud | ✅ | ✅ | ✅ | ✅ |
| Opal<br><sub>SaaS access management</sub> | ➖ not stated | ✅ licensed, or cloud | ✅ | ✅ | ✅ | ✅ |
| C1 (ConductorOne)<br><sub>SaaS access management</sub> | ➖ not stated, SDK Apache-2.0 | ⚠️ connectors only | ✅ | ✅ | ✅ | ✅ |
| Tickets or chat<br><sub>By hand</sub> | — | — | ⚠️ as messages | ❌ someone must remember | ⚠️ by hand | ⚠️ checklist |
| Terraform or Git + PR review<br><sub>As code</sub> | — | ✅ | ⚠️ PR review | ⚠️ separate scheduled change | ⚠️ Git history | ⚠️ change in every system |

## Architecture

One image, one PostgreSQL database, one entry point `dopusk <command>`:

| Process | Responsibility |
|---|---|
| `dopusk api` | HTTP API, OIDC and GitHub sign-in, serves the web panel |
| `dopusk worker` | job queue, schedules, reconciler, notifications, connector calls |
| `dopusk migrate` | migrations, queues, first administrator |
| `dopusk admin` | break-glass commands |

```
 browser ──HTTPS──> api ──SQL──> PostgreSQL <──SQL── worker ──> target systems (via connectors)
                     │                                 └──────> notifications (email, messenger)
                     └─sign-in──> IdP, GitHub (sign-in only)
```

- `api` and `worker` talk only through the database.
- Only `worker` reaches external systems and holds connector secrets; the database stores no secrets.
- State change, audit record and job are written in one transaction (transactional outbox on pg-boss).

Details: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

Anonymous usage statistics stay off until an administrator chooses to send them in the setup wizard ([Usage statistics](docs/TELEMETRY.md)).

## Tech stack

| Layer | Choice |
|---|---|
| Runtime | Bun, TypeScript, Bun workspaces |
| API | Elysia + Eden Treaty, zod |
| Data | PostgreSQL, Kysely, pg-boss |
| Auth | better-auth (OIDC and GitHub OAuth, admin plugin) |
| Web | React, Vite, TanStack Router / Query / Form / Table, Base UI, Tailwind CSS |
| Observability | LogTape, OpenTelemetry, Prometheus metrics |
| Delivery | container image on GHCR, Helm chart, Docker Compose |

Exact pins: [docs/STACK.md](docs/STACK.md).

## Status

dopusk is ready for production use by small and mid-size engineering teams; one installation already runs it in production. It publishes regular CalVer releases (`YYYY.M.MICRO`); find versions and release notes in [GitHub Releases](https://github.com/nottoad/dopusk/releases).

- **Upgrades.** You can skip releases: `migrate` applies every pending database migration in order. Read the notes of each release you skip, and back up the database before every upgrade ([Upgrade](docs/INSTALL.md#upgrade)).
- **Support.** Fixes, including security fixes, land in the latest release only.
- **Maintenance.** One maintainer reviews and merges every change.

## Quick start

Try the [live demo](https://dopusk.dev/demo/) in your browser first: the web panel on fictional data, with nothing to install and nothing saved. [Open in Codespaces](https://codespaces.new/nottoad/dopusk?quickstart=1) to run the latest release with sample data. Once the panel opens, follow the sign-in and request steps below using the [forwarded addresses](docs/INSTALL.md#try-it-in-github-codespaces).

The local stand runs PostgreSQL, a Keycloak fixture realm, Mailpit, a GitLab stub, `api` and `worker` in Docker Compose. The steps below take you from a clone to an access that dopusk requested, approved and granted.

**Before you start**

- Bun and Docker with Compose (`docker compose version`); the Docker daemon is running.
- Free ports on `127.0.0.1` (the stand is not published to other machines): `3000` panel, `8080` Keycloak, `8025` Mailpit, `1025` SMTP, `5432` PostgreSQL, `8089` GitLab stub, `9464` metrics. If one is taken, set its `DOPUSK_STAND_*_PORT` variable ([list](deploy/compose/README.md#urls)).
- A browser that opens private windows.

```sh
git clone https://github.com/nottoad/dopusk.git && cd dopusk
bun install
bun run stand:up     # builds the image, starts the services, configures Keycloak; ends with the URLs and test accounts
bun run stand:seed   # sample catalog, system owners and sign-up for @example.com
```

The first `stand:up` builds the image and takes the longest. Run `stand:seed` too: before it only the administrator can sign in.

### Try it: `carol` gets access to Dev Team

Every test account has the password `test-user-password`. Signing out of dopusk keeps the Keycloak session, and private windows of one browser profile usually share cookies, so a second window would sign in as `carol` again. Give each account its own session: a different browser, a separate browser profile, or end the Keycloak session between accounts at <http://localhost:8080/realms/dopusk-test/protocol/openid-connect/logout> (confirm the sign-out). The addresses below use the default ports; if you overrode them, use the ones `stand:up` printed.

1. In a private window of your first browser open <http://localhost:3000>, choose **Sign in with SSO** and sign in as `carol`.
2. Open **Catalog**, click **Request** on *Dev Team*, choose the duration, add a justification and click **Send request**.
3. In your second browser (or profile) sign in as `alice`, the system owner. Open **Approvals** (*Awaiting me*) and approve the request.
4. Back in `carol`'s window open **My access**: *Dev Team* is listed as active once the worker has granted it. Mailpit at <http://localhost:8025> holds the emails dopusk sent along the way.
5. Open the Keycloak console at <http://localhost:8080/admin/master/console/#/dopusk-test/groups> and sign in as `admin` with `test-bootstrap-admin-password` (the Keycloak administrator of the stand, not a dopusk account). **dev-team** → **Members** now lists `carol`, who started in `/qa-team` only.

Stop the stand with `bun run stand:down`; `bun run stand:reset` recreates it from the fixture. Ports, accounts, Mailpit and the clock shift: [deploy/compose/README.md](deploy/compose/README.md). Using the panel: [User guide](docs/USER.md).

Requirements: Bun and Docker. For deployment, see [docs/INSTALL.md](docs/INSTALL.md) (Kubernetes, Helm chart), [deploy/compose/minimal/README.md](deploy/compose/minimal/README.md) (Docker Compose on one host) or [deploy/compose/full/README.md](deploy/compose/full/README.md) (the whole stack with Keycloak, Mailpit, Prometheus and Grafana on one host: a demo, not for production).

## Documentation

Full documentation index by audience: [docs/index.md](docs/index.md).

**Use and operate**

| Document | For |
|---|---|
| [User guide](docs/USER.md) | requesting, extending and approving access; my access; people |
| [Administrator guide](docs/ADMIN.md) | roles, settings, catalog, import, drift, secret rotation |
| [Adoption](docs/ADOPTION.md) | Terraform `removed` blocks, import, and `observe`-to-`enforce` rollout |
| [Installation](docs/INSTALL.md) | Kubernetes, Helm values, secrets, connector verification; [Docker Compose on one host](deploy/compose/minimal/README.md); [the whole stack on one host](deploy/compose/full/README.md) (a demo) |
| [Runbooks](docs/runbooks/index.md) | outages, connector failures, credential compromise, restore |
| [Local stand](deploy/compose/README.md) | Docker Compose stand, test accounts, clock shift |

**Develop**

| Document | Contents |
|---|---|
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | system architecture, data model, state machines, reliability, connectors, risks |
| [adr/](docs/adr/) | architecture decision records |
| [API.md](docs/API.md) | canonical HTTP routes and error envelope |
| [MCP.md](docs/MCP.md) | MCP endpoint at `/mcp`, scoped credentials and tools |
| [STACK.md](docs/STACK.md) | stack and pinned versions |
| [TESTING.md](docs/TESTING.md) | test policy and minimum automated test scope |
| [UI.md](docs/UI.md) | web panel tokens, surfaces, components, page templates, screen behavior, graphics |
| [apps/site/](apps/site/README.md) | landing page `dopusk.dev`: static English, Russian, Simplified Chinese and Japanese pages on the panel styles |
| [apps/telemetry/](apps/telemetry/README.md) | usage report receiver, retention, local tests and deployment |
| [WRITING.md](docs/WRITING.md) | interface copy rules, templates, reason catalog, and RU → EN term table |
| [design/logo/](docs/design/logo/index.md) | dopusk wordmark and sign assets |

**Run the stand:** [Quick start](#quick-start) · **Contribute:** [CONTRIBUTING.md](CONTRIBUTING.md) · [AGENTS.md](AGENTS.md)

## Contributing

Issues and pull requests are welcome; the maintainer reviews and merges every change.
Ask questions and share ideas in [GitHub Discussions](https://github.com/nottoad/dopusk/discussions).
Start with [CONTRIBUTING.md](CONTRIBUTING.md): rules, local checks, Conventional Commits and the
DCO sign-off (`git commit -s`, no CLA). To run the working environment, follow [Quick start](#quick-start).
Rules for humans and AI agents: [AGENTS.md](AGENTS.md).

Participation is governed by the [Code of Conduct](CODE_OF_CONDUCT.md). Report security
vulnerabilities privately through GitHub private vulnerability reporting, as described in
[SECURITY.md](SECURITY.md); do not open a public issue for them.

[![Repobeats analytics: commits, pull requests, issues and top contributors](https://repobeats.axiom.co/api/embed/d7613c73c35ed3085cf35b680bf7a6579d380e44.svg "Repobeats analytics image")](https://github.com/nottoad/dopusk/graphs/contributors)

## License

[Apache License 2.0](LICENSE).
