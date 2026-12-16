# Security Policy

## Supported versions

dopusk publishes regular CalVer releases (`YYYY.M.MICRO`) listed in [GitHub Releases](https://github.com/nottoad/dopusk/releases). Security fixes are applied to the `main` branch and to the latest release series.

| Version | Supported |
|---|---|
| `main` | Yes |
| Latest release series (`YYYY.M`) | Yes |
| Older release series, older commits, snapshots | No |

A fix to an older release series is the maintainer's decision ([docs/RELEASING.md](docs/RELEASING.md#fixing-a-past-series)).

## Deployment hardening

dopusk offers hybrid post-quantum TLS key exchange through its Bun runtime. Each TLS endpoint must support the group, and certificate and software signatures have their own migration paths. See the [security hardening guide](docs/SECURITY-HARDENING.md) for configuration and verification.

## Automated security checks

- **GitHub CodeQL** default setup scans `javascript-typescript` and `actions` on every pull request and every push to `main`.
- **Static analysis** runs Biome and strict TypeScript checks through `bun run check` and `bun run typecheck` in CI.
- **Container image scan** uses Trivy in [.github/workflows/image.yml](.github/workflows/image.yml) on pull requests and in [.github/workflows/scan.yml](.github/workflows/scan.yml) on published images; both fail on high or critical vulnerabilities with a fix.
- **OpenSSF Scorecard** runs in [.github/workflows/scorecard.yml](.github/workflows/scorecard.yml) on every push to `main` and on a weekly schedule.

## Reporting a vulnerability

**Please do not report security vulnerabilities through public GitHub issues, pull requests or discussions.**

Report vulnerabilities privately through GitHub private vulnerability reporting:

- Open a private advisory directly at <https://github.com/nottoad/dopusk/security/advisories/new>, or
- Go to the repository's **Security** tab → **Advisories** → **Report a vulnerability**.

This is the only channel for security reports; no email address is used.

## What to include

To help reproduce and assess the report quickly, please include as much of the following as possible:

- Affected component or area (`api`, `worker`, `web`, `cli`, connector, Helm chart, Docker Compose or CI/container build)
- Commit SHA or deployment configuration involved
- Clear steps to reproduce or a minimal proof of concept
- Expected behavior vs. observed behavior and potential security impact (for example privilege escalation, broken approval/revocation invariant, secret exposure or tenant/account boundary bypass)
- Any suggested remediation, if known

## Response expectations

This project is maintained by a single maintainer, so response times are best-effort:

- **Acknowledgement:** within 3 business days (72 hours)
- **Initial triage and severity assessment:** within 7 days
- **Fix and disclosure:** coordinated through the GitHub security advisory; public disclosure happens only after a fix is available or a mutually agreed timeline is reached

## Scope

### In scope

- The `dopusk` application code (`apps/*`, `packages/*`)
- Authentication, authorization, approval and grant/revocation invariants
- Secrets handling and boundary between `api`, `worker` and the database
- Deployment artifacts in `deploy/` (Helm chart, Docker Compose manifests) and `Dockerfile`

### Out of scope

- Vulnerabilities purely within upstream third-party dependencies (Keycloak, PostgreSQL, GitLab, Node/Bun) unless `dopusk` introduces an insecure configuration or exposure
- Denial-of-service or social engineering against GitHub infrastructure or maintainers
- Issues that require physical access or already-compromised cluster/host administrator privileges without crossing a `dopusk` security boundary
