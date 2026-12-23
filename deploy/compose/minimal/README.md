# dopusk minimal deployment

Docker Compose project for one host with PostgreSQL 18 and one dopusk image for `migrate`, `api` and `worker`. Set the image version, host port, bootstrap administrator and secrets in `.env`. Set public URLs and client IDs in `config.yaml`. The processes and their secrets are the ones of the Helm chart ([docs/INSTALL.md](../../../docs/INSTALL.md)). Keycloak is the only system the example declares; GitLab is optional ([Add GitLab](#add-gitlab)).

## Prerequisites

- Docker with Compose v2.23.1 or newer (the project uses inline `configs.content`).
- **Keycloak 26.8.2 or newer**: the realm, the sign-in client and the service client of the connector, see [docs/INSTALL.md, step 2](../../../docs/INSTALL.md#2-keycloak-realm). You need the address of Keycloak, the realm, the two client IDs and their secrets.
- **GitLab, if used**: a dedicated administrator account and its token, see [docs/INSTALL.md, step 3](../../../docs/INSTALL.md#3-gitlab-token). [Add GitLab](#add-gitlab) connects it after the first start.
- **A reverse proxy on the same host** that terminates TLS and forwards to the port of `api` (see [TLS](#tls)).

## Start

1. Copy `.env.example` to `.env`, run `chmod 600 .env` and replace every placeholder. Generate the secrets with the `openssl rand` commands named there.
2. Run `install -m 644 config.example.yaml config.yaml`. Set the panel URL and the Keycloak issuer, realm and client IDs in `config.yaml`. Keep secret values in `.env`.
3. Run `docker compose config -q` to check the Compose model and required variables.
4. Run `docker compose up -d`. Compose pulls the images, starts PostgreSQL and runs `migrate`, which validates `config.yaml` and prepares the schema, queues and first administrator. Once `migrate` exits with `0`, Compose starts `api` and `worker`.

`migrate`, `api` and `worker` run with a read-only root filesystem, a `tmpfs` at `/tmp`, no Linux capabilities and `no-new-privileges`, like the pods of the chart. The three processes and PostgreSQL each have a 512 MiB memory limit (`mem_limit` in [compose.yaml](compose.yaml)).

Run the commands in this directory. `DOPUSK_HTTP_PORT` in `.env` sets the host port of the panel (default `3000`). An installation started with the VPN overlay ([`compose.vpn.yaml`](compose.vpn.yaml)) gives every `docker compose` command in this README `-f compose.yaml -f compose.vpn.yaml`: `up` without the overlay recreates `worker` without the VPN and SMTP secrets, and it cannot start.

The two database passwords are applied on the first start only. Changing one in `.env` later does not change the role in PostgreSQL and the services using it cannot connect: change the role password in PostgreSQL as well, or recreate the database volume with `docker compose down -v` and restore a backup.

## Check

- `docker compose ps -a` shows `postgres`, `api` and `worker` as `healthy` and `migrate` as `Exited (0)`. `docker compose logs migrate` shows a failed migration.
- `curl -fsS http://127.0.0.1:3000/readyz` returns HTTP `200`. Use the value of `DOPUSK_HTTP_PORT` if you changed it.
- In **Systems**, run **Test connection** for each system. Once a system shows **Connected**, select **Refresh snapshot** and wait for the snapshot time to appear.

## First sign-in

1. Open the public address set in `app.baseUrl` and sign in through Keycloak as the user whose verified email equals `DOPUSK_BOOTSTRAP_ADMIN`: while the system has no administrator, this user receives the `admin` role.
2. Continue with [docs/INSTALL.md, step 8](../../../docs/INSTALL.md#8-first-sign-in): the second administrator, the deny permission of the service client and the sign-in mode.

The emergency commands run with `docker compose exec api dopusk admin <command>` ([docs/INSTALL.md](../../../docs/INSTALL.md#emergency-commands)).

## Add GitLab

GitLab is optional: the stack runs with Keycloak alone. To connect a GitLab instance to a running stack:

1. Create the token of a dedicated administrator account ([docs/INSTALL.md, step 3](../../../docs/INSTALL.md#3-gitlab-token)).
2. Add the GitLab system to `systems` in `config.yaml` (the commented block at the end of `config.example.yaml`) and set its `baseUrl`:

   ```yaml
   - code: gitlab
     name: GitLab
     type: gitlab
     connection:
       baseUrl: https://git.example.com
     secrets:
       tokenEnv: GITLAB_ADMIN_TOKEN
   ```

3. Add the token to `.env`:

   ```
   GITLAB_ADMIN_TOKEN=<token>
   ```

4. Run `docker compose config -q`, then `docker compose up -d --force-recreate api worker` (with `-f compose.yaml -f compose.vpn.yaml` on an installation with the VPN overlay). The two processes start again and read the new `config.yaml`, and `worker` receives the token from `.env`.
5. In **Systems**, run **Test connection** on GitLab.

With the GitLab system in `config.yaml` and no token in `.env`, `worker` exits at start and restarts until the token is set: `docker compose logs worker` shows `Missing required connector secret in env var GITLAB_ADMIN_TOKEN`. Add the token and repeat step 4.

## TLS

The reverse proxy on the host holds the TLS certificate and forwards requests to `api` over plain HTTP at `127.0.0.1:3000` (or `DOPUSK_HTTP_PORT`). Set `app.baseUrl` to the public `https://` address in `config.yaml`. dopusk uses that address for notification links and the sign-in redirect URI (`{app.baseUrl}/api/auth/callback/keycloak`). Keep the port of `api` bound to loopback.

By default `api` ignores the proxy headers only when the connection comes from a known public address, one outside the loopback, private and link-local ranges. Otherwise, including when the connection address is missing or cannot be parsed, the client address for its rate limits and session records is the rightmost entry of `X-Forwarded-For` if it is a valid IP address, else `X-Real-IP` if it is valid, else the connection address. So:

- Only the designated nearest reverse proxy should reach `api`.
- That proxy must overwrite `X-Forwarded-For` with the single verified client address, or make sure that address is the rightmost entry. It must also overwrite or strip any incoming `X-Real-IP`.
- In a chain of proxies, the nearest one must derive the client address from a trusted upstream hop. If it appends the address of the upstream proxy to the right instead, all users behind that proxy share one sign-in rate limit and that address is recorded on their sessions.

With a load balancer or another proxy in front of the one on the host, you can instead let each proxy append to `X-Forwarded-For` and list them all in `config.yaml`:

```yaml
http:
  trustedProxies:
    - 192.0.2.1 # replace with the gateway of the Compose network: the proxy on the host
    - 198.51.100.10 # the load balancer in front of it
```

`api` does not see the proxy on the host as `127.0.0.1`: a connection to the published port arrives from an address of the Compose network, normally its gateway. Print the gateway with `docker network inspect dopusk_default -f '{{range .IPAM.Config}}{{.Gateway}}{{end}}'`, and check it again after the network is recreated. With a non-empty list `api` ignores the proxy headers of a connection whose address is known and not listed; when the address is missing or cannot be parsed, the headers are still read. Apply the change with `docker compose up -d --force-recreate api`.

More in [Client address behind a proxy](../../../docs/INSTALL.md#client-address-behind-a-proxy).

## Upgrade

1. Take a backup ([Backup](#backup)).
2. Set the new `DOPUSK_VERSION` in `.env`. When upgrading from a Compose file with inline dopusk configuration, create `config.yaml` as described in [Start](#start) and copy the corresponding URLs, realm and client IDs from the old `.env` into it.
3. `docker compose up -d`: `api` and `worker` are stopped and recreated on the new image, and `migrate` runs on it before they start; the panel is down until then. `migrate` validates the configuration (including `systems[].connection`) before running migrations, so a refused configuration leaves the database untouched. If `migrate` fails, they stay stopped (`created` in `docker compose ps`, the reason in `docker compose logs migrate`; `worker` also refuses to start and exits on a schema older than its migrations, and its `/healthz` returns `503` if the queue stops while running).

## Rollback

Set the previous `DOPUSK_VERSION` in `.env` and use the configuration for that release. Follow the restore steps in [Backup](#backup) with the backup taken before the upgrade.

Run `docker compose up -d` without restoring the database only if the release notes explicitly say `Rollback without restore: yes` for the previous release. This requires that the upgrade added no dopusk migrations and left the pg-boss schema unchanged.

## Backup

The database lives in the volume `postgres_data`; `docker compose down -v` deletes it. Backups are on the side of the installation, daily with one tested restore ([runbooks](../../../docs/runbooks/index.md#requirements)):

```sh
docker compose exec -T postgres pg_dump --no-unlogged-table-data -U dopusk -Fc dopusk > "dopusk-$(date +%F).dump"
```

VPN browser download stores sealed profile remainders awaiting pickup in `vpn_profile_pickup`, and service-credential rotation stores sealed tokens awaiting pickup in `credential_pickup`. Both are `UNLOGGED` tables, so they are empty after restoring a dump made with the command above or after PostgreSQL crash recovery. Their rows are also absent on replicas. Losing pending pickups is expected. [Backup requirements](../../../docs/runbooks/index.md#requirements)

Restore by following [database-restore.md](../../../docs/runbooks/database-restore.md): `docker compose stop api worker` stands in for `worker.replicas: 0`, then restore the dump with `pg_restore`, inspect the unfinished jobs and the grants past their expiry, and `docker compose up -d`. If a system reconciles in `enforce`, add `reconcileCeiling: observe` to the configuration for that first start.

## Configuration

Edit `config.yaml` beside `compose.yaml`. See the [settings reference](../../../docs/INSTALL.md#settings-reference) for the available keys. By default no notification channel is configured and every system reconciles in `observe`; add `notify`, `secretExpiresAt`, `forbiddenRoles` or the GitLab `scope` there.
