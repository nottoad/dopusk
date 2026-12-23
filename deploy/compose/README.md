# dopusk local stand

For a deployment on one host see [`minimal/`](minimal/README.md) and the [2026.12.4 upgrade procedure](#upgrade-from-2026123-to-2026124-with-compose). To try dopusk with everything included on one host, see [`full/`](full/README.md) (a demo, not for production). This stand is for development only.

Docker Compose stand for local development, manual acceptance checks, and E2E runs:

- **PostgreSQL 18** (`postgres`) — schema owner `dopusk` and application role `dopusk_app`
- **Keycloak 26.8.4-1** (`keycloak`) — imported `dopusk-test` realm from `deploy/compose/keycloak/realm-fixture.json` with FGAP v2 permissions
- **Mailpit** (`mailpit`) — local SMTP catcher (`mailpit:1025`) for Keycloak emails and the participant emails of dopusk
- **GitLab stub** (`gitlab-stub`) — in-memory GitLab REST v4 stub (`packages/connector-gitlab/testing/server.ts`)
- **dopusk (`app` profile)** — `migrate` (`dopusk migrate`), `api` (`dopusk api`), and `worker` (`dopusk worker`) built from `Dockerfile` (`dopusk:stand`)
- **Observability (`observability` profile)** — `prometheus` (scraping `/metrics` and loading `deploy/rules/dopusk.rules.yaml`) and `grafana` (provisioned with `deploy/dashboards/dopusk.json`)

All credentials in this stand are for local development only.

GitLab stub: `http://localhost:8089` (inside compose network: `http://gitlab-stub:8089`), token `stand-gitlab-stub-token`.

## Commands

Run from the repository root:

```sh
bun run stand:up           # build dopusk:stand, start postgres/keycloak/mailpit + app profile, configure Keycloak FGAP v2; prints URLs and test accounts
bun run stand:seed         # sample catalog, system owners and sign-up for @example.com (idempotent); needed before alice, bob and carol can sign in
bun run stand:down         # stop containers (keeps named volumes)
bun run stand:reset        # wipe named volumes and re-create the stand from the initial fixture
bun run stand:clock +30d   # shift stand clock on the shared volume without restarting api
bun run stand:clock reset  # restore stand clock offset to 0
bun run stand:verify       # verify /readyz, zero connector secrets in api, Keycloak login + email, dopusk email, and clock shift
```

To also start Prometheus and Grafana (after `bun run stand:up`, or alongside `--profile app`):

```sh
docker compose -f deploy/compose/docker-compose.dev.yml -p dopusk-stand --profile app --profile observability up -d
```

Stop both profiles with:

```sh
docker compose -f deploy/compose/docker-compose.dev.yml -p dopusk-stand --profile app --profile observability down --remove-orphans
```

## URLs

| Service | Default URL | Port override env |
|---|---|---|
| dopusk API & web | `http://localhost:3000` | `DOPUSK_STAND_API_PORT` |
| dopusk API `/metrics` | `http://localhost:9464/metrics` | `DOPUSK_STAND_API_METRICS_PORT` |
| Readiness probe | `http://localhost:3000/readyz` | `DOPUSK_STAND_API_PORT` |
| Prometheus | `http://localhost:9090` | `DOPUSK_STAND_PROMETHEUS_PORT` |
| Grafana (`dopusk Operations`) | `http://localhost:3002` | `DOPUSK_STAND_GRAFANA_PORT` |
| Keycloak (`dopusk-test` realm) | `http://localhost:8080/realms/dopusk-test` | `DOPUSK_STAND_KC_PORT` |
| Mailpit web UI | `http://localhost:8025` | `DOPUSK_STAND_MAILPIT_PORT` |
| Mailpit SMTP | `localhost:1025` | `DOPUSK_STAND_SMTP_PORT` |
| GitLab stub | `http://localhost:8089` | `DOPUSK_STAND_GITLAB_PORT` |
| PostgreSQL | `postgres://dopusk:dopusk-stand-owner-password@localhost:5432/dopusk` | `DOPUSK_STAND_PG_PORT` |

Every port is published on `127.0.0.1` only: the stand carries public demo credentials, so it is not reachable from other machines. The `DOPUSK_STAND_*_PORT` variables change the port number, not the address.

`DOPUSK_STAND_API_PORT` also sets `DOPUSK_APP_BASE_URL` of the API and worker, and `stand:up` adds the port to the redirect URIs and web origins of the `dopusk-web` Keycloak client, so sign-in and `stand:seed` work on a non-default API port. The stand owns the client's `localhost` and `127.0.0.1` entries: each `stand:up` leaves the fixture port `3000` and the current port and drops those of a port used before; other entries stay.

Inside GitHub Codespaces (`CODESPACE_NAME` and `GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN` are set) the browser reaches these ports at `https://<codespace>-<port>.<domain>` instead of `localhost`. `stand:up` then hands those addresses to Compose as `DOPUSK_STAND_APP_URL` (`DOPUSK_APP_BASE_URL` of the API and worker) and `DOPUSK_STAND_KC_URL` (`KC_HOSTNAME`), allows the `dopusk-web` client to redirect to the exact sign-in callback at the panel address (no wildcard path, unlike `localhost`) with the panel origin as a web origin, replacing whatever an earlier run left on the forwarding domain like the loopback entries, and prints the addresses; `stand:seed` and `stand:verify` reach the same ports on loopback. See [Try it in GitHub Codespaces](../../docs/INSTALL.md#try-it-in-github-codespaces).

Additional stand variables:

| Variable | Default | Description |
|---|---|---|
| `DOPUSK_STAND_IMAGE` | `dopusk:stand` | Docker image tag built and used by `stand:up` |
| `DOPUSK_STAND_PROJECT` | `COMPOSE_PROJECT_NAME` or `dopusk-stand` | Docker Compose project name |
| `DOPUSK_STAND_SKIP_BUILD` | unset | Set to `1` to skip rebuilding the `dopusk:stand` image during `stand:up` |

## Signing in from a browser

Open `http://localhost:3000` (or your `DOPUSK_STAND_API_PORT`) in any browser and sign in as `dopusk-admin`; no hosts-file edits or browser flags are needed.

Signing out of dopusk keeps the Keycloak session, so the next sign-in in the same window returns the same person without asking for a password. Private windows of one browser profile usually share cookies, so use a different browser or profile per account, or end the Keycloak session between accounts at `http://localhost:8080/realms/dopusk-test/protocol/openid-connect/logout` (confirm the sign-out; your `DOPUSK_STAND_KC_PORT` replaces `8080`).

Keycloak runs with `KC_HOSTNAME=http://localhost:${DOPUSK_STAND_KC_PORT}`, so the issuer and the sign-in redirect use the published Keycloak port, which the browser can reach. `KC_HOSTNAME_BACKCHANNEL_DYNAMIC=true` keeps token, JWKS and admin endpoints resolved from the request host: `api` and `worker` still reach Keycloak at `http://keycloak:8080` inside the compose network, and `api` discovers the realm there (the API provider issuer in `config.stand-container.yaml`) while verifying ID tokens against the browser-facing issuer Keycloak reports.

A stand created before this change picks it up on the next `bun run stand:up`, which recreates the `keycloak` container; the realm in the `keycloak_data` volume is untouched.

## Test accounts (local stand only)

All fixture users in the `dopusk-test` realm share the local stand password `test-user-password`:

| Username | Email | Notes |
|---|---|---|
| `dopusk-admin` | `admin@example.com` | Protected user; configured as `DOPUSK_BOOTSTRAP_ADMIN` |
| `break-glass` | `break-glass@example.org` | Protected break-glass account |
| `alice` | `alice@example.com` | Member of `/dev-team` |
| `bob` | `bob@example.com` | Member of `/ops-team` |
| `carol` | `carol@example.com` | Member of `/qa-team` |

Keycloak bootstrap admin (realm `master` console): username `admin`, password `test-bootstrap-admin-password`. The group memberships a grant creates are visible at `http://localhost:8080/admin/master/console/#/dopusk-test/groups` (your `DOPUSK_STAND_KC_PORT` replaces `8080`).

The path from a clone to the first granted access (`carol` requests Dev Team, `alice` approves) is the "Try it" scenario in the [root README](../../README.md#try-it-carol-gets-access-to-dev-team).

## Checking mail

Open Mailpit at `http://localhost:8025` (or query `http://localhost:8025/api/v1/messages`).
Keycloak and dopusk (`notify.email` in `config.stand.yaml`) are preconfigured to send mail to `mailpit:1025` from `noreply@example.com`; dopusk mail carries a `notification.<id>@example.com` Message-ID.
`bun run stand:verify` submits a request as `alice`, waits for the dopusk email in Mailpit and cancels the request (it runs the seed first).

## Shifting the clock

The stand runs with `DOPUSK_ENV=stand` and `DOPUSK_CLOCK_FILE=/var/lib/dopusk/clock/offset` on the shared `clock_data` volume, and `lifecycle.expiryEvery` is set to `1m`.

```sh
bun run stand:clock +1d
bun run stand:clock +30d
bun run stand:clock reset
```

The offset takes effect within 1 second without restarting `api`.

## Upgrade from 2026.12.3 to 2026.12.4 with Compose

Use the installation's existing Compose project and PostgreSQL volume. The upgrade applies migrations 007–019. In installations with GitLab, both old processes must be stopped before migration 010 renames `accessLevel` to `level` in stored GitLab catalog entries and memberships.

Run the PostgreSQL checks in this procedure as the schema owner, using the database credentials configured for `migrate`.

1. **Prepare and rehearse.** Save the 2026.12.3 Compose files, configuration, `.env` and image reference for recovery. Set `reconcileCeiling: observe` in `config.yaml` for the window and lower any per-system `enforce` ceilings to `observe`. Pause clients and operator changes. Follow the [backup instructions](minimal/README.md#backup), verify a restore to an isolated database and run the [migration 014 query](../../docs/INSTALL.md#upgrade-from-2026123-to-2026124) on that copy before rehearsing the upgrade. The query must return zero rows.
2. **Stop `api` and `worker`.** Run `docker compose stop api worker`, then `docker compose ps api worker` to confirm that neither is running. Leave PostgreSQL running. Record the queued tasks and observed GitLab membership levels, take the final pre-upgrade backup and verify that it restores. Repeat the migration 014 query against the stopped installation's database before migrating, and resolve any duplicate open items and their queued work before proceeding.
3. **Migrate with the new image.** Use the 2026.12.4 Compose configuration with `DOPUSK_VERSION=2026.12.4`, preserving the installation's project and volume. Run these commands from the installation directory:

   ```sh
   docker compose config --quiet
   docker compose pull migrate api worker
   docker compose up --force-recreate --no-deps --exit-code-from migrate migrate
   ```

   Check for exit status `0` before starting the new processes. If migration fails, inspect `docker compose logs migrate` with `api` and `worker` stopped.
4. **Start and verify.** Wait for the API `/readyz` and worker `/healthz` probes, then verify the audit chain in a one-off container with the `migrate` service's schema-owner credentials. Require exit status `0` from both commands.

   ```sh
   docker compose up -d --no-deps --wait api worker
   docker compose run --rm --no-deps migrate audit verify
   ```

   Test existing sign-in, and compare `queued` and `failed` tasks with the saved state. Confirm the [queue returns to its usual level](../../docs/runbooks/connector-failure-queue-backlog.md#5-verify-queue-and-metrics-clear). In **Systems**, test connections and refresh snapshots in `observe` before restoring the usual ceilings and resuming writes. Update GitLab clients to send `externalRef.level` and read each grant's `level`.

**Rollback without restore: no.** Stop `api` and `worker`, restore the final pre-upgrade backup as described in the [database restore runbook](../../docs/runbooks/database-restore.md), then switch back to the saved Compose files, configuration and 2026.12.3 image. Keep the ceiling at `observe`. Start `api` alone with `docker compose up -d --no-deps --wait api`. Review queued tasks, expired grants and external access changes since the backup before starting `worker` in `observe` with `docker compose up -d --no-deps --wait worker`. Check health and drift before restoring the usual ceilings.
