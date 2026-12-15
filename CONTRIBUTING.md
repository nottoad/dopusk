# Contributing to dopusk

Thank you for your interest in contributing to dopusk.

Before writing code, read [AGENTS.md](AGENTS.md) for architecture boundaries, stack rules, coding conventions and testing expectations. Participation in this repository is governed by our [Code of Conduct](CODE_OF_CONDUCT.md).

Do **not** open a public issue or pull request for security vulnerabilities; report them privately as described in [SECURITY.md](SECURITY.md).

## Before you start

- **Your branches.** Create branches in your fork. If you enable **Allow edits by maintainers**, anyone with push access to the upstream repository can also push to your pull request branch.
- **Repository branches.** Only the repository owner (the maintainer) and automation acting on the owner's behalf can write to upstream branches. Changes to `main` go through pull requests. The maintainer retargets contributions aimed at other branches to `main` or closes them.
- **Open an issue first for larger changes.** Before starting work on a new feature, architectural change or multi-step refactor, open an issue to align on scope and approach. Small bug fixes and documentation fixes need no prior discussion.
- **Where to discuss.** Ask questions and share ideas in [GitHub Discussions](https://github.com/nottoad/dopusk/discussions). Use the matching template in [GitHub Issues](https://github.com/nottoad/dopusk/issues) to report a bug or propose a feature. Discuss changes under review in their pull requests.
- **Language.** Code, identifiers, comments, commits, branches, issues and pull requests are written in English.
- **No organization-specific data.** Never commit secrets, credentials, internal hostnames or real organization names, addresses or paths (`bun run neutral:check`).

## Translations

English is the source of truth for documentation, READMEs and landing-page copy. Feature and fix pull requests have no requirement to update translations in the same PR.

- **Supported languages and naming:**
  - **Russian:** `README.ru.md`, `docs/ru/`, and `/ru/` on `dopusk.dev` (`lang="ru"`).
  - **Simplified Chinese:** `README.zh.md`, `docs/zh/`, and `/zh/` on `dopusk.dev` (`lang="zh-Hans"`). Traditional Chinese is out of scope.
  - **Japanese:** `README.ja.md`, `docs/ja/` (`index.md`, `USER.md`, and `GLOSSARY.md`), and `/ja/` on `dopusk.dev` (`lang="ja"`).
- **Tracking English revisions:** Translated documents record the English revision they follow on a trailing Markdown comment line `[//]: # (dopusk-en-source: <git-blob-sha>)`, where `<git-blob-sha>` is the 64-character Git SHA-256 blob hash of the English source file (`git hash-object <english-file>`). Using a Markdown link reference definition rather than an HTML comment keeps the marker invisible on GitHub while remaining valid MDX for Mintlify. Run `bun run docs:translations` before cutting a release to report translations that have fallen behind their English source.
- **Glossaries and conventions:** Simplified Chinese translations follow [docs/zh/GLOSSARY.md](docs/zh/GLOSSARY.md), Japanese translations follow [docs/ja/GLOSSARY.md](docs/ja/GLOSSARY.md), and Russian and English UI/doc terms follow [docs/WRITING.md](docs/WRITING.md). All translated files must pass `bun run neutral:check`.

## Local setup

Requirements:

- [Bun](https://bun.sh/) and [Node.js](https://nodejs.org/) matching [.tool-versions](.tool-versions)
- Docker with Compose v2 (`docker compose version`) for the local stand or tests that use containers

Clone your fork and install dependencies.

```sh
git clone https://github.com/<your-account>/dopusk.git
cd dopusk
git remote add upstream https://github.com/nottoad/dopusk.git
bun install
```

Start the local stand (PostgreSQL, Keycloak fixture realm, Mailpit, GitLab stub, `api` and `worker`) only when you need to inspect or try a change by hand.

```sh
bun run stand:up
bun run stand:seed
```

The first `bun run stand:up` builds the container image and configures the Keycloak fixture realm. `bun run stand:seed` loads sample catalog items and test accounts. Stop the stand with `bun run stand:down` when done. See [deploy/compose/README.md](deploy/compose/README.md) and [README.md](README.md#quick-start) for ports, test accounts and `bun run stand:reset`.

## Local checks

Before opening or updating a pull request, run these checks and the tests affected by your change.

```sh
bun run check          # Biome lint/format, layer boundaries, i18n keys, web lint
bun run neutral:check  # no secrets, personal emails or org-specific data in tracked files
bun run typecheck      # TypeScript checks across workspace packages
```

The [CI workflow](.github/workflows/ci.yml) runs static checks and schema
validation, two backend test groups, and web and telemetry tests in independent
jobs. The backend jobs cover the same Bun test directories as `bun run test`,
with a 60-second timeout per test and a coverage report for
each group. The Keycloak job runs its files sequentially on a separate runner.
The other backend job runs files in parallel. The web and telemetry job runs
both suites even if either backend job fails. A bare `bun test` collects both
suites. Use
`bun run test:telemetry` for the Node.js Worker and D1 harness, and
`bun run test:web` for Vitest.

Optionally set `DOPUSK_NEUTRAL_WORDS_FILE` to a file outside the repository (one word per line) to also check for organization-specific words during `bun run neutral:check`.

Run `bun run db:schema:check` if your change affects the database schema.

CI runs the full backend suite with testcontainers, telemetry tests, web tests, and E2E on the pull request. You can also run the suites locally for debugging with `bun run test` (backend suites and the telemetry receiver), `bun run test:telemetry` (only the telemetry receiver, through Node.js and Wrangler), `bun run test:web` (web), and `bun run e2e` (Playwright). See [docs/TESTING.md](docs/TESTING.md) for test commands.

## Commit format and DCO

- **Conventional Commits:** Every commit message must follow [Conventional Commits](https://www.conventionalcommits.org/) (for example `feat(core): ...`, `fix(web): ...`, `docs: ...`).
- **Developer Certificate of Origin (DCO):** Every commit must carry a [DCO](https://developercertificate.org/) sign-off matching the commit author's email address:

  ```text
  Signed-off-by: Your Name <your-email@example.com>
  ```

  GitHub `users.noreply.github.com` addresses are accepted. No CLA is required.
- Use `git commit -S -s` to sign the commit and add the `Signed-off-by` trailer. Register your signing key with GitHub so that the commit shows as **Verified**.
- `main` accepts only signed commits: a pull request that contains an unsigned commit cannot be merged, even with squash.
- Local `commit-msg` hooks (`lefthook` + `commitlint`, installed by `bun install`) validate both Conventional Commits and `Signed-off-by`.
- CI verifies DCO sign-off on every non-merge commit in a pull request (automated `dependabot[bot]` updates are exempt).

## Fork and pull request workflow

1. Fork `Nottoad/dopusk` on GitHub and create a branch from `main` in your fork using `<type>/<issue>-<slug>`, for example `feat/12-config` or `fix/42-expiry-check`.
2. Keep each pull request focused on a single issue and include `Closes #N` in the PR description.
3. Run the local checks listed above and confirm `git status` has no unintended edits.
4. Push your branch to your fork and open a pull request against `main` in `Nottoad/dopusk` using the pull request template.
5. If you have never had a pull request merged into this repository, the maintainer approves GitHub Actions runs on your fork pull request before CI starts; after your first merged pull request, CI starts on its own. Address feedback with new commits in your fork.
6. The maintainer merges your change once the four required checks pass and the code owner (the repository owner) has approved it. One approval is required, and the last person to push cannot give it. A new push dismisses the approval.

### Required checks

A pull request merges only after these four checks pass for its latest revision:

| Check | What it runs |
|---|---|
| **Check, typecheck, and test** | Requires success from **Static checks and database schema**, **Backend tests**, **Backend tests (Keycloak)**, and **Web and telemetry tests**. A failed, cancelled, or skipped job blocks this check. |
| **Verify DCO sign-off** | A correctly formatted `Signed-off-by` trailer on every non-merge commit, with an exception for Dependabot’s own pull requests |
| **Lint and validate Helm chart** | Helm lint and render tests, Kubernetes schema validation, Prometheus alert rule tests, and validation of the minimal and full Compose deployments |
| **Build, scan, and verify image** | The image built from the pull request: a vulnerability scan that fails on high or critical findings with a fix, no test code or development packages inside, and `migrate`, `api` and `worker` running as non-root on a read-only filesystem |

The E2E smoke scenarios, the arm64 image build and the site build run on every pull request as well. GitHub CodeQL (JavaScript/TypeScript and GitHub Actions) also runs on every pull request and every push to `main`.

## AI-assisted contributions

AI tools may be used to assist with research, coding, tests or documentation, subject to the following rules:

- You must read, understand, test and take full responsibility for every line in your pull request.
- Do not submit unreviewed generated code or changes outside the scope of the issue.
- The human contributor who authors the commits and opens the pull request signs the DCO (`git commit -s`); AI tools must not be listed as DCO signers or co-authors.

## License

By contributing to dopusk, you agree that your contributions will be licensed under the [Apache License 2.0](LICENSE), in accordance with the [Developer Certificate of Origin](https://developercertificate.org/).
