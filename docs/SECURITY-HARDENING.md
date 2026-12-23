---
title: "Security hardening"
description: "Enable hybrid TLS 1.3 key exchange for PostgreSQL, ingress, Keycloak and the SMTP relay, and verify each endpoint."
---

## Hybrid TLS 1.3

Guidance checked on 2026-12-03. `X25519MLKEM768` combines X25519 with ML-KEM-768 to protect recorded traffic against later decryption. Each TLS connection negotiates its own group. Certificates still authenticate the peers, and a hybrid key exchange can use classical certificate signatures. [RFC 10024](https://www.rfc-editor.org/rfc/rfc10024)

The pinned Bun 1.5.0 runtime offers `X25519MLKEM768` by default in `fetch` and `node:tls`. Outbound HTTPS requests from dopusk and its TLS connections to PostgreSQL and SMTP use the hybrid group when the peer negotiates it. Leave outbound group selection to the runtime so it can pick up updates to the defaults. Without peer support the default negotiation can use a classical group. [Bun TLS documentation](https://bun.com/docs/runtime/http/tls)

The WireGuard and AmneziaWG browser profile API uses hybrid sealing at the application layer. The holder supplies the device and one-time recipient public keys. The worker seals the profile remainder, including its PSK, to the recipient key with ML-KEM-768 + X25519. The device private key stays with the client. The holder can claim the ciphertext once with `Cache-Control: no-store`. The worker deletes expired pickups and revokes stale unclaimed devices. The panel generates the keys and opens the sealed profile in the tab. Database passwords and service identity tokens use the same hybrid sealing. Where the browser has no ML-KEM-768 in WebCrypto, such as Safari, the panel lazily loads `@noble/post-quantum` for ML-KEM-768 only: the sealed format does not change and X25519 stays a non-extractable WebCrypto key. In that case the ML-KEM secret key is held as bytes in the tab until it is used once or the order is closed, and the library makes no constant-time claim. Email delivery of VPN profiles is available in every browser, including one that cannot open a sealed pickup. [VPN design](./adr/0009-vpn-module.md#8-post-quantum)

### PostgreSQL

Use PostgreSQL 18 or newer with a TLS library that supports the group, such as OpenSSL 3.5 or newer. With server TLS already enabled, set this in `postgresql.conf` or in the managed service's parameter group and apply the configuration. PostgreSQL 18 defaults to `X25519:prime256v1`. The two classical groups in the example preserve compatibility with clients that do not offer the hybrid group. [PostgreSQL `ssl_groups`](https://www.postgresql.org/docs/18/runtime-config-connection.html#GUC-SSL-GROUPS)

```conf
ssl_groups = 'X25519MLKEM768:X25519:prime256v1'
```

Keep certificate and hostname verification enabled. If a pooler terminates TLS, configure and verify the client-to-pooler and pooler-to-database connections independently. [Database TLS setup](./INSTALL.md#1-database)

### Ingress, Gateway and Keycloak

Enable TLS 1.3 and allow `X25519MLKEM768` on the HTTPS listener that terminates the connection. For an NGINX TLS terminator built with OpenSSL 3.5 or newer, prefer the library defaults when they already negotiate the group. Where a custom group list is needed, use `ssl_conf_command Groups X25519MLKEM768:X25519:prime256v1;` in the relevant server block. On a compatible Envoy Gateway, the corresponding setting is `spec.tls.ecdhCurves` on the listener's `ClientTrafficPolicy`, with entries `X25519MLKEM768`, `X25519`, and `P-256`. Check the deployed proxy build and listener after applying the policy. [NGINX directives](https://nginx.org/en/docs/http/ngx_http_ssl_module.html#ssl_conf_command) · [Envoy TLS groups](https://www.envoyproxy.io/docs/envoy/latest/intro/arch_overview/security/ssl.html#post-quantum-cryptography-pqc) · [Envoy Gateway TLS policy](https://gateway.envoyproxy.io/docs/tasks/security/secure-gateways/#customize-gateway-tls-parameters)

Use the same approach on the HTTPS listener in front of Keycloak when its runtime lacks hybrid TLS, as with the stock JDK 21 TLS provider. Point the browser and dopusk at the hybrid-capable listener and verify that the issuer URL still matches OIDC discovery. A proxy covers the TLS connection it terminates. Its separate link to Keycloak needs its own protection, and Keycloak continues to sign OIDC tokens with the configured realm key. [OpenJDK hybrid TLS](https://openjdk.org/jeps/527) · [Exposing the panel](./INSTALL.md#exposing-the-panel)

### SMTP relay

Use STARTTLS on port 587 or implicit TLS on port 465 with a trusted relay certificate. Enable TLS 1.3 and the hybrid group on the relay's submission listener. For example, Postfix 3.10 with OpenSSL 3.5 or newer can leave `tls_eecdh_auto_curves` and `tls_ffdhe_auto_groups` both empty to use OpenSSL's group configuration. Verify the mode and port used by `worker`. This protects the connection to the relay. Each subsequent mail hop has its own TLS policy, and stored mail retains the message contents. [Email setup](./INSTALL.md#email) · [Postfix 3.10 TLS changes](https://www.postfix.org/announcements/postfix-3.10.0.html) · [OpenSSL group defaults](https://docs.openssl.org/3.5/man3/SSL_CONF_cmd/)

### Verify each endpoint

Run the matching command with OpenSSL 3.5 or newer from the network path used by the client. Replace the example hostname and port with those of the endpoint. For a private CA, add `-CAfile /path/to/ca.pem`.

```sh
openssl s_client -connect access.example.com:443 -servername access.example.com \
  -verify_hostname access.example.com -verify_return_error -tls1_3 \
  -groups X25519MLKEM768 -brief </dev/null

openssl s_client -connect db.example.com:5432 -starttls postgres \
  -servername db.example.com -verify_hostname db.example.com -verify_return_error \
  -tls1_3 -groups X25519MLKEM768 -brief </dev/null

openssl s_client -connect smtp.example.com:587 -starttls smtp \
  -servername smtp.example.com -verify_hostname smtp.example.com -verify_return_error \
  -tls1_3 -groups X25519MLKEM768 -brief </dev/null
```

For implicit SMTP TLS use port 465 without `-starttls smtp`. Look for a completed TLS 1.3 handshake, successful certificate verification and `X25519MLKEM768` as the negotiated group. The restricted offer tests whether the endpoint can negotiate the group. Repeat without `-groups` to see what the OpenSSL client negotiates under its defaults, and verify the group in the actual client or server when its policy differs. [OpenSSL `s_client`](https://docs.openssl.org/3.5/man1/openssl-s_client/)

## Upstream dependencies

- **External HTTPS endpoints.** The server must support the group. Checks on 2026-12-03 negotiated it with the Google OAuth and Admin APIs and GitLab.com. GitHub's API and GHCR did not negotiate it with a hybrid-only offer. Check the hostname used by your installation, including any proxy or self-hosted GitLab instance.
- **OIDC, GitHub App authentication and release attestations.** Hybrid TLS leaves token and artifact signing algorithms unchanged. OIDC signing depends on the IdP, GitHub App JWTs use RS256, and migration of GitHub artifact attestations depends on signing and verification support in GitHub and Sigstore. [Keycloak OIDC ML-DSA work](https://github.com/keycloak/keycloak/pull/50358) · [GitHub App JWTs](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-json-web-token-jwt-for-a-github-app) · [Sigstore ML-DSA tracking](https://github.com/sigstore/cosign/issues/5269)
- **SSH and VPN authentication.** Keep signing algorithms configurable and rotate long-lived CA keys and certificate pins using `secretExpiresAt`. The SSH hybrid signature requires compatible OpenSSH clients and hosts. The VPN agent's hybrid TLS protects transport while its P-384 certificate authentication remains classical. Migration of agent authentication depends on Bun TLS client support for ML-DSA certificates. OpenVPN support depends on both peers' TLS libraries and on client support for new certificate algorithms. [SSH design](./adr/0008-ssh-certificate-authority.md) · [VPN design](./adr/0009-vpn-module.md#8-post-quantum)

## Break-glass admin sign-in links

When the only configured OIDC sign-in provider is unavailable, an operator with server/pod access can issue a one-time emergency sign-in link via `dopusk admin login-link <email-or-login>` without enabling local passwords:

- **Storage and entropy.** Each link carries 256 bits of CSPRNG entropy (`dpsk_ll_...`) and is stored in PostgreSQL (`admin_login_token`) solely as its SHA-256 hex digest. Plaintext tokens are never written to the database, logs, or `audit_event`.
- **Scope and lifetime.** Issuance succeeds only for an active, non-merged, unblocked `admin` account and fails closed otherwise. Lifetime is bounded to `1–60` minutes (`10` minutes default) and enforced by database `CHECK` constraints. Issuing a new link revokes any prior unused link for that administrator.
- **Safe redemption.** The URL passes the token in the fragment (`/login#login-link=...`) so it stays out of reverse-proxy access logs and `Referer` headers, and the browser strips the fragment from history immediately on load. Redemption requires an explicit `POST /api/auth/login-link` (never `GET`), preventing link previews or prefetchers from consuming the token. The endpoint enforces cross-origin checks, `Cache-Control: no-store`, and per-client rate limiting.
- **Atomic single-use and audit.** Redemption locks the token row (`FOR UPDATE`), re-checks expiry, single-use status, active person state, ban state, and `admin` role, marks `used_at`, creates a signed `better-auth` session, and appends `admin.login_link_used` + `admin.sign_in` in one transaction. Rejected attempts record `admin.login_link_failed` without leaking token material. Treat access to `kubectl exec` / server shell as equivalent to panel administrator access and review `admin.login_link_*` events in the audit log after every incident. [Emergency CLI](./ADMIN.md#first-administrator-and-emergency-cli)
