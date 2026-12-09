---
title: "Credential compromise"
description: "Contain the exposure, rotate secrets and certificate authorities, and audit the exposure window after a leak."
---

## Symptoms

- Confirmed or suspected exposure of:
  - Keycloak service client secret (`DOPUSK_KEYCLOAK_CLIENT_SECRET`),
  - GitLab admin token (`GITLAB_ADMIN_TOKEN`),
  - OIDC sign-in client secret (`DOPUSK_OIDC_CLIENT_SECRET`), or
  - Session secret (`DOPUSK_AUTH_SECRET`).
- Or a `secret.rejected` (`401`) notification or `DopuskSecretRejected` alert arrives (which can indicate either expiry or external revocation after compromise; `DopuskSecretRejected` evaluates `increase(dopusk_connector_secret_rejected_total[15m]) > 0` and clears 15 minutes after rejections stop).

## Steps

### 1. Contain the exposure immediately

Revoke or regenerate the compromised credential at the external source first so the leaked value stops working right away:

- **Keycloak service client** (`systems[].connection.clientId`, e.g. `dopusk-service`): in Keycloak Realm -> **Clients** -> `<clientId>` -> **Credentials** -> **Regenerate** client secret. Also check that `dopusk-users-deny-protected` and `dopusk-roles-deny-forbidden` in `admin-permissions` were not altered ([ADR-0002](../adr/0002-keycloak-service-client.md)).
- **GitLab admin token**: sign in as the dedicated GitLab administrator account (e.g. `dopusk-admin`), open **Preferences -> Access Tokens**, revoke the compromised token, and create a new personal access token with scope `api` (plus `admin_mode` if Admin Mode is enabled on the instance) and expiry at most 1 year ([ADR-0003](../adr/0003-gitlab-admin-token.md)).
- **Keycloak OIDC sign-in client** (`auth.providers[].clientId`, e.g. `dopusk-web`): regenerate the client secret in Keycloak Realm -> **Clients** -> `<clientId>` -> **Credentials**.
- **Session secret** (`DOPUSK_AUTH_SECRET`): generate a new random secret of 32+ characters (`openssl rand -base64 32`). Note that rotating `DOPUSK_AUTH_SECRET` invalidates existing user sessions in dopusk and forces users to sign in again via SSO.

If needed while rotating connector credentials, pause `worker`:

```sh
kubectl -n dopusk scale deploy/dopusk-worker --replicas=0
```

### 2. Update the secret store and Kubernetes Secrets

Write the new secret value(s) into the installation's secret store (never into Git, Helm values, or logs). Wait for External Secrets Operator (or your secret delivery mechanism) to sync `dopusk-worker-secrets` and/or `dopusk-api-secrets`:

```sh
kubectl -n dopusk get externalsecret,secret
```

### 3. Update `secretExpiresAt` and restart affected pods

For Keycloak service client or GitLab admin token rotation, update `systems[].secretExpiresAt` (`YYYY-MM-DD`) in the installation Helm values so dopusk warns 30 and 7 days before the new expiry date, then deploy.

Running pods keep the environment variables from startup, so restart the affected Deployments:

```sh
kubectl -n dopusk scale deploy/dopusk-worker --replicas=1
kubectl -n dopusk rollout restart deploy/dopusk-worker deploy/dopusk-api
kubectl -n dopusk rollout status deploy/dopusk-worker deploy/dopusk-api
```

### 4. Verify connectivity and audit the exposure window

1. Open **Systems** in dopusk and click **Test connection** for every rotated system (`Keycloak`, `GitLab`). Confirm status is **Connected**.
2. Click **Refresh snapshot** for each system and review **Reconciliation -> Drift** for unexpected memberships or missing access.
3. Inspect **Audit log** in dopusk and the external audit logs (Keycloak **Admin Events** and GitLab **Audit Events**) covering the window between exposure and rotation:
   - Check for unauthorized user creations, group/role changes, account disables, or password resets (`reset-password` / `execute-actions-email`).
   - If unauthorized changes happened in Keycloak or GitLab, revert them in the target system and re-run **Refresh snapshot**.

## Expected result

- The old credential is revoked in Keycloak/GitLab.
- `dopusk-worker` and `dopusk-api` run with the new secret values from the updated Secrets.
- `systems[].secretExpiresAt` reflects the new expiration date.
- **Systems -> Test connection** returns **Connected**, `DopuskSecretRejected` clears within 15 minutes of rotation and restart, and no unexplained changes remain in target systems or **Reconciliation -> Drift**.

## Compromised SSH certificate authority

1. Remove the compromised public key from `TrustedUserCAKeys` on every affected host through infrastructure configuration. Verify with `sshd -t` and reload `sshd`. New sign-ins with certificates signed by that CA fail after trust is removed. Identify and terminate unauthorized active SSH sessions separately.
2. Pause issuance in the affected installation until the CA can be replaced. Generate a fresh Ed25519 CA for the zone. Store the new private key in the secret store and place its public key in the hosts' trust file. Use the emergency SSH access managed outside dopusk if needed.
3. Set the fresh `caPublicKey`, remove the compromised key from `additionalTrustedKeys`, and update the worker's `caPrivateKeyEnv` secret. Redeploy dopusk and check the connection on the SSH system.
4. Ask holders with active grants to obtain fresh certificates. Check host authentication logs for the old CA fingerprint during the exposure window. Compare recorded serials with dopusk's certificate history and `ssh_certificate.issued` audit events. A stolen CA key can produce certificates outside dopusk, so the host logs are essential.

## Compromised or rotating OpenVPN CA

Use the immediate path when the OpenVPN CA key (`secrets.openvpnCaKeyEnv`, for example `DOPUSK_VPN_OPENVPN_CA_KEY`) is exposed, or the two-CA bundle path for planned rotation before expiry. Because `connection.endpoints.<id>.caCertificate` holds one signing CA certificate (`parseCertificateBundle` length 1), `dopusk` always signs with one active CA at a time, while OpenVPN `server.conf` `ca` accepts a PEM bundle.

### Immediate containment after compromise

1. **Generate a replacement client CA on a trusted host:**

   ```sh
   dopusk vpn-ca init --cn "<new-ca-name>" --key-out openvpn-ca-new.key
   ```

   If using an external CA instead, ensure the certificate has `basicConstraints: CA:TRUE` and `keyUsage: keyCertSign` with a matching RSA, P-256, or P-384 key.
2. **Update the server `ca` bundle and restart OpenVPN once.** On the gateway, replace the OpenVPN server's `ca` PEM bundle to **remove the compromised CA certificate** and **add the new CA certificate** (keeping any separate, uncompromised legacy/server CA). If the compromised CA also signed the OpenVPN server certificate, reissue the server certificate under a new server CA and update `serverCaFile` on the gateway. Restart OpenVPN once so it reloads the `ca` bundle and drops active sessions authenticated by the removed CA. If the entire `worker` environment was exposed, also rotate `DOPUSK_VPN_CLIENT_KEY` (`agentClientKeyEnv`) and the `tls-crypt` or `tls-auth` static key (`secrets.openvpnTlsCryptKeyEnv` and `server.conf`).
3. **Update `dopusk` config and worker secrets:**
   - Replace `connection.endpoints.<id>.caCertificate` in `config.yaml` with the new CA certificate PEM.
   - Store the new private key in `.env` or the worker secret store under the variable named in `secrets.openvpnCaKeyEnv` (`DOPUSK_VPN_OPENVPN_CA_KEY`). Remove `secrets.openvpnCaKeyPassphraseEnv` from `config.yaml` if the new key is unencrypted, because `worker` requires every variable listed in `systems[].secrets` to be non-empty.
   - Update `systems[].secretExpiresAt` if tracked, restart `worker`, and run **Systems → Test connection** and **Refresh snapshot** (required when `serverCaFile` changed so new `.ovpn` profiles embed the updated server CA bundle).
4. **Revoke old devices and reissue `.ovpn` profiles.** Certificates signed by the removed CA fail TLS verification on OpenVPN. Revoke each affected device on active grants through `DELETE /api/vpn/devices/:id` (the only way to revoke a single device: the person's card in **People** revokes the whole grant and lists no VPN devices) to clear `maxDevicesPerPerson` slots and write revocation markers, then reissue profiles: holders download a fresh `.ovpn` file in **My access → VPN profile**, or an administrator/holder requests email delivery (`POST /api/grants/:id/vpn-profile`).
5. **Audit the exposure window.** Inspect OpenVPN server logs for client certificate serials and common names authenticated during the exposure window, since a stolen CA key can sign client certificates outside `dopusk`. Compare them with the `vpn_device` table in PostgreSQL (`cert_serial`, `cert_issuer`, `created_at`, `revoked_at`; it also keeps revoked devices), with `audit_event` records of `vpn_profile.issued` by `object_id` (the `<deviceId>` suffix of `CN=<account>.<deviceId>`), and with `dopusk-vpn-agent status --json` on the gateway (the serials and common names active there now). `GET /api/people/:id/vpn-devices` returns no serial or issuer and omits revoked devices, so it does not cover this audit.

### Planned CA rotation (before expiry)

1. Generate the new CA with `dopusk vpn-ca init`, add the new CA certificate **alongside** the existing CA in the OpenVPN server's `ca` PEM bundle, and restart OpenVPN once. Existing client profiles stay connected.
2. Replace `connection.endpoints.<id>.caCertificate` and the `secrets.openvpnCaKeyEnv` value in `dopusk` (updating `systems[].secretExpiresAt` if set), restart `worker`, and confirm **Systems → Test connection** reports **Connected**.
3. Reissue `.ovpn` profiles for active grants (via **My access → VPN profile** or `POST /api/grants/:id/vpn-profile`) and revoke devices under the old CA once holders switch.
4. Confirm no active devices remain under the old CA, then remove the old CA from the OpenVPN server's `ca` bundle and restart OpenVPN once. In PostgreSQL, select `vpn_device` rows with `revoked_at IS NULL` and `cert_issuer` equal to the SHA-256 fingerprint of the old CA (lowercase hex without colons), or compare `createdAt` in `GET /api/people/:id/vpn-devices` with the time the CA was switched in `dopusk`. On the gateway, `dopusk-vpn-agent status --json` lists the active serials and reports `issuer` only for credentials imported from a legacy CA; the plain output of `dopusk-vpn-agent status` and `GET /api/people/:id/vpn-devices` do not report `cert_issuer`.
