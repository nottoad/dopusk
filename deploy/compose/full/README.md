# dopusk full-stack deployment (a demo, not for production)

**Not for production.** This Docker Compose project runs the whole of dopusk on one host for a trial: PostgreSQL 18, Keycloak 26.8.4-1 with an imported demo realm, Mailpit, a one-shot `keycloak-setup`, a one-shot `migrate`, `api`, `worker`, Prometheus and Grafana. Every password is a demo value from [`.env.example`](.env.example), everything is served over plain HTTP on the loopback of the host, and GitLab is not part of the stack. To run dopusk for real use [`../minimal`](../minimal/README.md) or the [Helm chart](../../../docs/INSTALL.md); the processes and their secrets are the same there.

## What runs

| Service | Image | Role |
|---|---|---|
| `postgres` | PostgreSQL 18.7 | the database; roles `dopusk` (schema owner) and `dopusk_app` |
| `mailpit` | Mailpit | SMTP catcher: the emails of Keycloak and of dopusk, with a web UI |
| `keycloak` | Keycloak 26.8.4-1 | the identity provider; imports the demo realm on the first start |
| `migrate` | dopusk | schema, queues, the first administrator |
| `keycloak-setup` | dopusk | the one-shot `dopusk keycloak-setup`: restricts the service client of the connector as [ADR-0002](../../../docs/adr/0002-keycloak-service-client.md) requires |
| `api`, `worker` | dopusk | the panel with the API; the jobs and the Keycloak connector |
| `prometheus`, `grafana` | Prometheus 3.17.0, Grafana 13.4.0 | the metrics of `api` and `worker`; the dashboard *dopusk Operations* |

The image is published for `linux/amd64` and `linux/arm64`; the stack runs on Apple Silicon without emulation.

## Prerequisites

- Docker with Compose v2.23.1 or newer (the project uses inline `configs.content`). Allow about 4 GiB of RAM for the demo.
- Access to `ghcr.io`: the image is public, no login is needed.
- Free ports on the loopback, by default `3000` panel, `8080` Keycloak, `8025` Mailpit, `9090` Prometheus, `3001` Grafana.

## Start

1. Copy `.env.example` to `.env`, run `chmod 600 .env` and set `DOPUSK_VERSION` to a release tag. The other values are demo values: keep them for a trial. If a port is taken, change it; the panel port `DOPUSK_HTTP_PORT` and the address `DOPUSK_APP_URL` change together.
2. Validate: `docker compose config -q` exits with `0` when every variable is set; a missing or empty one fails it with its name.
3. Start: `docker compose up -d`. Compose starts PostgreSQL and runs `migrate`; starts Mailpit, then Keycloak, which imports the realm; runs `keycloak-setup` once Keycloak is healthy; starts `api` after `migrate` succeeds and Keycloak is healthy, and starts `worker` after `migrate` and `keycloak-setup` have succeeded. Grafana starts once Prometheus is healthy. The first start takes about a minute.

Run the commands in this directory. Keep `.env` out of git.

The dopusk containers have read-only root filesystems. They write their generated configuration to `tmpfs` at start. The `mem_limit` values in [compose.yaml](compose.yaml) cap memory per container (512 MiB for each dopusk process and 1,536 MiB for Keycloak).

## Open from another machine

Run this on the machine with the browser and keep the SSH session open:

```sh
ssh -N -o ExitOnForwardFailure=yes -l user \
  -L 127.0.0.1:3000:127.0.0.1:3000 \
  -L 127.0.0.1:8080:127.0.0.1:8080 \
  -L 127.0.0.1:8025:127.0.0.1:8025 \
  -L 127.0.0.1:9090:127.0.0.1:9090 \
  -L 127.0.0.1:3001:127.0.0.1:3001 demo.example.com
```

Open <http://localhost:3000>. The panel and Keycloak must appear at the exact addresses configured on the demo host. If you changed their ports, use the configured ports on both sides of each `-L` and open `DOPUSK_APP_URL`. Forwarding Mailpit (8025), Prometheus (9090) and Grafana (3001) is optional.

## Check

- `docker compose ps`: `postgres`, `mailpit`, `keycloak`, `api`, `worker`, `prometheus` and `grafana` are `healthy`, `migrate` and `keycloak-setup` have exited with `0`. `docker compose logs migrate` and `docker compose logs keycloak-setup` show a failure.
- `docker compose logs keycloak-setup` ends with `Verified: the service client can do what dopusk needs and none of what the setup denies.`
- `curl -fsS http://127.0.0.1:3000/readyz` returns `200`.
- `curl -fsS http://127.0.0.1:9090/api/v1/targets` lists `dopusk-api` and `dopusk-worker` with `"health":"up"`.
- Grafana at `http://127.0.0.1:3001` as `admin` with `GRAFANA_ADMIN_PASSWORD`: the folder **dopusk** holds the dashboard *dopusk Operations*.
- In **Systems**, run **Test connection** for Keycloak. Once it shows **Connected**, select **Refresh snapshot** and wait for the snapshot time to appear.

## First sign-in

1. Open `DOPUSK_APP_URL` (`http://localhost:3000`) and choose **Sign in with SSO**. Open exactly this address, host and port: the sign-in client allows the redirect for it only, so Keycloak refuses `http://127.0.0.1:3000` in its place.
2. Sign in as `dopusk-admin` with `DOPUSK_DEMO_USERS_PASSWORD`. The verified email of this user is `DOPUSK_BOOTSTRAP_ADMIN`, so this user receives the `admin` role while the system has no administrator.
3. Continue with [docs/INSTALL.md, step 8](../../../docs/INSTALL.md#8-first-sign-in): the second administrator, the protected accounts ([keycloak-setup](#keycloak-setup)) and the sign-in mode. Until the mode is changed, only `dopusk-admin` enters the panel: to let the other demo users in, open **Settings → Sign-in** and choose *Invited people and email domains* with `example.com`.

No `/etc/hosts` edit is needed. Keycloak runs with `KC_HOSTNAME=http://localhost:<DOPUSK_KEYCLOAK_PORT>`, so the issuer and the sign-in page use the port the browser reaches, and with `KC_HOSTNAME_BACKCHANNEL_DYNAMIC=true`, so the token, JWKS and admin endpoints resolve from the request host: `api` and `worker` reach Keycloak at `http://keycloak:8080` inside the network while the ID tokens carry the issuer the browser sees.

### Demo accounts

| Where | Login | Password | Notes |
|---|---|---|---|
| Panel | `dopusk-admin` | `DOPUSK_DEMO_USERS_PASSWORD` | `admin@example.com`, the first administrator |
| Panel | `alice`, `bob`, `carol` | `DOPUSK_DEMO_USERS_PASSWORD` | members of `/dev-team`, `/ops-team`, `/qa-team`; enter the panel after the sign-in mode allows `example.com` |
| Panel | `break-glass` | `DOPUSK_DEMO_USERS_PASSWORD` | `break-glass@example.org`; protected account |
| Keycloak console (`http://localhost:8080/admin/master/console`) | `KEYCLOAK_ADMIN_USER` | `KEYCLOAK_ADMIN_PASSWORD` | the administrator of Keycloak, not a dopusk account |
| Grafana | `admin` | `GRAFANA_ADMIN_PASSWORD` | |

The emergency commands run with `docker compose exec api dopusk admin <command>` ([docs/INSTALL.md](../../../docs/INSTALL.md#emergency-commands)).

## keycloak-setup

`keycloak-setup` is a one-shot container from the dopusk image that runs `dopusk keycloak-setup` (the same command as `bun run keycloak:setup` in a checkout) against the imported realm: it grants the service client of the connector exactly what dopusk needs (the users, the groups, the roles, `realm-management:view-realm`), denies it the protected accounts `dopusk-admin` and `break-glass` and the forbidden roles, and verifies itself with probes as the service client. It exits with `0` only when every probe passes. `worker` starts after it; without it the connector could change the administrator accounts of the realm.

- It runs on every `docker compose up -d` and changes nothing on a second run (`Nothing changed: the realm already matches the configuration.`).
- Exit `1`: a call to Keycloak failed; the log names the step. Run `docker compose up -d` again once Keycloak answers.
- Exit `2`: the realm is in a state the setup refuses, for example the service account holds a `realm-management` role beyond `view-realm`. The log names the reason; `docker compose up -d` fails and `worker` stays stopped until the realm is fixed and the command is run again.
- Exit `3`: the configuration is written but a probe found the service client less restricted than required; the log marks the probe `FAIL`.
- After a dopusk administrator is added or removed, add or remove the account in `protectedUsernames` of `x-keycloak-setup-config` in [`compose.yaml`](compose.yaml) and run `docker compose up -d`. The plan without changes: `docker compose run --rm keycloak-setup --dry-run`.

## Observability

Prometheus scrapes `/metrics` of `api` and `worker` every 15 seconds (port `9464`, not published) and loads the alert rules of [`prometheus/dopusk.rules.yaml`](prometheus/dopusk.rules.yaml). Grafana gets the Prometheus data source and the dashboard *dopusk Operations* ([`grafana/dashboards/dopusk.json`](grafana/dashboards/dopusk.json)) provisioned in the folder **dopusk**. The rules and the dashboard are copies of [`deploy/rules`](../../rules/dopusk.rules.yaml) and [`deploy/dashboards`](../../dashboards/dopusk.json), which the Helm chart carries as well: change them together. No Alertmanager and no notification channel is configured; the alerts are visible in Prometheus under **Alerts**.

## Applied on the first start only

- The two database passwords, as in [`../minimal`](../minimal/README.md#start).
- The realm: Keycloak imports `keycloak-realm` once into the volume `keycloak_data`. Changing `DOPUSK_KEYCLOAK_REALM`, the client IDs, their secrets, `DOPUSK_DEMO_USERS_PASSWORD` or `DOPUSK_APP_URL` in `.env` later changes what `api` and `worker` use, not the realm, and sign-in fails. To apply new values, `docker compose down -v` and start again, or change them in the Keycloak console as well.
- `GRAFANA_ADMIN_PASSWORD`: Grafana sets the password of `admin` on its first start only.

## Upgrade

1. Take a backup ([Backup](#backup)).
2. Set the new `DOPUSK_VERSION` in `.env`.
3. `docker compose up -d`: `migrate` and `keycloak-setup` run again on the new image before `api` and `worker` are recreated; the panel is down until then. `migrate` validates the configuration (including `systems[].connection`) before running migrations, so a refused configuration leaves the database untouched. If `migrate` fails, they stay stopped (`docker compose logs migrate`; `worker` also refuses to start and exits on a schema older than its migrations, and its `/healthz` returns `503` if the queue stops while running).

## Rollback

Stop `api` and `worker` with `docker compose stop api worker`. Restore the pre-upgrade database backup by following [database-restore.md](../../../docs/runbooks/database-restore.md), including inspection of unfinished jobs and expired grants before starting the worker. Set the previous `DOPUSK_VERSION` and run `docker compose up -d` with the configuration for that release.

Skip the restore only if the release notes explicitly say `Rollback without restore: yes` for the previous release. This requires that the upgrade added no dopusk migrations and left the pg-boss schema unchanged.

## Backup

The database lives in the volume `postgres_data`; `docker compose down -v` deletes it together with the realm (`keycloak_data`) and Grafana (`grafana_data`). For a trial, recreating the stack is faster than a restore:

```sh
docker compose exec -T postgres pg_dump --no-unlogged-table-data -U dopusk -Fc dopusk > "dopusk-$(date +%F).dump"
```

VPN browser download stores sealed profile remainders awaiting pickup in `vpn_profile_pickup`, and service-credential rotation stores sealed tokens awaiting pickup in `credential_pickup`. Both are `UNLOGGED` tables, so they are empty after restoring a dump made with the command above or after PostgreSQL crash recovery. Their rows are also absent on replicas. Losing pending pickups is expected. [Backup requirements](../../../docs/runbooks/index.md#requirements)

Restore as in [database-restore.md](../../../docs/runbooks/database-restore.md): `docker compose stop worker api` stands in for `worker.replicas: 0`, then `pg_restore`, then `docker compose up -d`.

## Stop and reset

`docker compose down` stops the stack and keeps the volumes; `docker compose up -d` starts it again with the realm, the database and the dashboard as they were. `docker compose down -v` deletes everything, and the next start imports the realm anew from the current `.env`.

## TLS and exposure

There is none: this demo serves the panel, Keycloak, Mailpit, Prometheus and Grafana over plain HTTP, published on `127.0.0.1` only. Do not publish these ports on other interfaces and do not put this stack behind a public address: for that, [`../minimal`](../minimal/README.md#tls) in front of a reverse proxy with the Keycloak of the installation. Keycloak runs in development mode (`start-dev`), which is one more reason this stack is not for production.

## Configuration

Edit the dopusk configuration in `x-dopusk-config` and the Keycloak setup configuration in `x-keycloak-setup-config` in [`compose.yaml`](compose.yaml). When upgrading from a version that used `configs.dopusk-config` and `configs.keycloak-setup-config`, move your edits to those blocks and update any custom entrypoints to write the files on the `/tmp` tmpfs. The dopusk configuration is now read from `/tmp/config.yaml`; see the [settings reference](../../../docs/INSTALL.md#settings-reference) for its keys.

The stack has one system, Keycloak, in `observe`. Participant emails go to Mailpit. By default no notification channel is configured and GitLab is not connected.
