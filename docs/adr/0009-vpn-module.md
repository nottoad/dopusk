# ADR-0009: VPN Module — Gateway Agent and Worker Connector

- **Status:** Accepted (owner decisions, 2026-12-03)
- **Date:** 2026-12-03
- **Tracking issue:** #17

## Context

Self-hosted installations need `dopusk` to manage the full VPN access lifecycle across WireGuard, AmneziaWG, and OpenVPN gateways alongside IdP and Git systems: requests and approvals, onboarding delivery, device inventory, expiry, revocation, offboarding, and drift reconciliation.

Four constraints shape the design:

1. **Out of the data and sign-in path ([`docs/ARCHITECTURE.md`](../ARCHITECTURE.md)).** VPN tunnels must keep forwarding traffic and accepting valid peers or certificates when `dopusk` (`api`, `worker`, PostgreSQL) or the gateway agent is down, and gateways must recover their peer set after a host reboot without network access to `dopusk`.
2. **Secret isolation and zero plaintext profile secrets in PostgreSQL.** Only `worker` holds connector secrets (mTLS client key, OpenVPN CA key, `tls-crypt` key). The worker applies VPN devices through the agent. The API handles browser profile data as ciphertext during pickup. PostgreSQL stores public device attributes (public keys, tunnel addresses, certificate serials, certificates, expiry timestamps, and issuer fingerprints). The `UNLOGGED` table `vpn_profile_pickup` holds the profile remainder sealed to the client's one-time recipient key for a five-minute pickup window. The client keeps the device private key.
3. **`dopusk` behind VPN during onboarding.** When the web panel is reachable only over VPN, a newly onboarded person cannot sign in to download a profile before connecting to VPN. Profile delivery must work before first sign-in.
4. **Adoption of existing gateways ([`docs/ADOPTION.md`](../ADOPTION.md)).** Existing installations run gateways provisioned by infrastructure-as-code (IaC) with active peers and OpenVPN certificates. Adoption preserves existing OpenVPN profiles and WireGuard and AmneziaWG profiles whose preshared keys (PSKs) pass the per-gateway checks in section 6. Operators resolve any known PSK reuse across gateways before switching ownership. IaC owns gateway infrastructure, including interfaces, server private keys, listening ports, AmneziaWG obfuscation parameters, `server.conf`, firewall, and NAT. `dopusk` owns who is permitted.

Access recertification (#19) is deferred to Later and stays outside this module.

## Decision

The release includes the WireGuard and AmneziaWG agent and connector,
OpenVPN gateway agent handling, profile issuance by email (with QR codes for
WireGuard and AmneziaWG, and `.ovpn` profiles without QR codes for OpenVPN),
holder-only browser profile ordering and one-time pickup for WireGuard,
AmneziaWG, and OpenVPN through the VPN devices API, `dopusk vpn-ca init` for
OpenVPN CA initialization, OpenVPN `index.txt` adoption (`dopusk-vpn-agent
import`) and local unmanaged serial revocation (`dopusk-vpn-agent revoke`), and
transactional `imported` device creation during catalog member import for
OpenVPN, WireGuard, and AmneziaWG. The browser panel supports `.conf` downloads
with QR display for WireGuard and AmneziaWG, and `.ovpn` downloads without QR
display for OpenVPN. WireGuard and AmneziaWG live peer import
(`dopusk-vpn-agent import --peers`) remains planned.
[VPN devices API](../API.md#vpn-devices) · [Agent commands and state recovery](0011-vpn-agent-on-gateway.md)

### 1. Single Native VPN Module and `gateway × protocol` Catalog Model

Implement one native VPN module covering WireGuard, AmneziaWG, and OpenVPN:

- **Worker connector (`@dopusk/connector-vpn`, tier 4):** implements `Connector` against the gateway agent over mTLS. Its network-free `/schema` subpath exposes validation and profile helpers, including WebCrypto sealing. `core`, `apps/api`, and `apps/web` may import from the connector only through this subpath.
- **Gateway agent (`apps/vpn-agent`, binary `dopusk-vpn-agent`):** runs on the gateway host with the `tunnel` driver for WireGuard via `wg` and AmneziaWG via `awg`, and the `openvpn` driver using a revocation directory and management Unix socket.
- **Catalog model (`gateway × protocol`):** each gateway host is one `target_system` of `type: vpn`. Each configured endpoint (`wg`, `awg`, `ovpn`) is a separate catalog entitlement with its own approval class, owners, duration policy, and reconciliation mode. One grant maps to one endpoint, preserving the standard grant model without cross-endpoint fan-out.
- **Snapshot-sourced server parameters:** server public keys, listening ports, AmneziaWG server-side obfuscation parameters, and the OpenVPN server CA certificate are reported by the agent via `GET /v1/info` and stored in snapshot `external_object.attrs` rather than duplicated in `config.yaml`.
- **Exception to [`docs/ARCHITECTURE.md`](../ARCHITECTURE.md) §5 ("no schema changes for a new connector"):** VPN extends the database schema with `vpn_device` and adds the `issue_vpn_profile` outbox operation, which requires `grant_id`. Device rows store per-grant public keys, tunnel addresses, certificate metadata, origin, and delivery and revocation timestamps. The schema accepts `emailed`, `browser`, and `imported` as peer device origins. Email key generation, gateway application, and SMTP delivery run in one worker job. For browser delivery the worker stores the sealed remainder in `vpn_profile_pickup`, and the completed task result carries only `deviceId`.

### 2. Gateway Agent: Standalone Compiled Binary and Hardened systemd Unit

Deliver `dopusk-vpn-agent` as a standalone Linux executable (`dopusk-vpn-agent-<version>-linux-x64` and `-linux-arm64`) built from the same commit and version as the container image, published with `SHA256SUMS` and build provenance attestation:

- **Exception to [`docs/STACK.md`](../STACK.md) §1 ("no `bun build --compile`"):** `bun build --compile` is permitted exclusively for `dopusk-vpn-agent`. Core `dopusk` processes (`api`, `worker`, `migrate`, `admin`, `keycloak-setup`) remain in the single container image running on the Bun runtime.
- **Build hardening:** compile with `--compile --minify --no-compile-autoload-dotenv --no-compile-autoload-bunfig` so the binary never auto-loads `.env` or `bunfig.toml` from its working directory.
- **Host footprint and systemd sandbox:** the host holds the binary (`/usr/local/bin/dopusk-vpn-agent`), one systemd unit, a secret-free JSON config (`/etc/dopusk-vpn-agent/config.json`), the agent's own TLS key pair (`0600`), a public PEM bundle of trusted worker client certificates (`worker-clients.pem`), and atomic state (`/var/lib/dopusk-vpn-agent/state.json`). The root-owned state file has mode `0600` because it contains peer PSKs needed for restore. The unit runs as uid 0 inside a restricted sandbox (`WorkingDirectory=/var/lib/dopusk-vpn-agent`, `CapabilityBoundingSet=CAP_NET_ADMIN`, `NoNewPrivileges=yes`, `ProtectSystem=strict`, `ReadWritePaths=/var/lib/dopusk-vpn-agent <revocationDir>`, `ProtectHome=yes`, `PrivateTmp=yes`, `RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK`) so it can invoke the host's `wg`/`awg` binaries (matching the host kernel modules) and connect to the root-owned OpenVPN management unix socket.
- **Gateway secret boundary:** the agent holds per-peer PSKs and its own TLS key. Database credentials, the OpenVPN CA key, and VPN server private keys stay outside the agent.
- **Subcommands:** `serve` (mTLS HTTP API), `restore <interface>` (invoked by `wg-quick`/`awg-quick` `PostUp` to restore peers from `state.json`), `status` (local inspection and rollback export without PSK values), `import` (OpenVPN `index.txt` adoption into `state.json` and `revocationDir`), `revoke --endpoint <id> --serial <hex>` (local revocation of an unmanaged OpenVPN serial, refused in `readOnly`), and `--version`; WireGuard and AmneziaWG live peer import (`import --peers`) remains planned.

### 3. Worker ↔ Agent Channel: Unidirectional mTLS with Pinned Certificates

- **Direction and network boundary:** `worker` initiates HTTPS connections to the agent's TCP port on an internal gateway address. Host firewall / security group rules allow that port only from cluster node subnets, paired with `worker` `NetworkPolicy` egress to the gateway `/32`. The agent never opens connections back to `dopusk`.
- **Mutual pinning without a shared CA:** both sides pin self-signed certificates. The agent verifies `worker` against `trustedClientsFile` (public PEM bundle); `worker` verifies the agent against its pinned certificate in `connection` while keeping only the worker mTLS client private key in `worker` environment (`secrets.agentClientKeyEnv`).
- **Key exchange and certificate keys:** the agent accepts only TLS 1.3 with the `X25519MLKEM768` hybrid group. The generated worker and agent mTLS keys use ECDSA P-384 and their certificates are valid for one year. Pinning works independently of the certificate key algorithm.
- **Rotation guard:** either side rotates without downtime by loading a two-certificate bundle. Because Bun's TLS verification drops one entry when two certificates in a bundle share the same subject, worker client certificates carry a date in `CN` (for example, `dopusk-worker-2026-12`), and the agent refuses to start if `trustedClientsFile` contains duplicate subjects. Certificate expiry is tracked through `secretExpiresAt`.
- **Convergent API:** `GET /v1/info` and `GET /v1/endpoints/:id/members` report public metadata only, including PSK presence where applicable. `PUT /v1/endpoints/:id/members/:account` requires both `credentials` and `preservePublicKeys`, including an empty preservation list when applicable. It receives any new per-device PSK in `credentials` over mTLS and treats it as a secret for redaction. Under the state lock the agent retains listed peers and their recorded PSKs for the same account. A preservation key absent from that account's state creates no peer. `PUT` and `DELETE /v1/endpoints/:id/members/:account` return idempotent `changed | already` outcomes. Deploy the worker and agent with the same tunnel update format. The connector's `check` warns about unexpected versions. [ADR-0011](0011-vpn-agent-on-gateway.md)

### 4. Data-Plane Independence and Monotonic Revocation

- **VPN operates without `dopusk`:** active WireGuard and AmneziaWG peers stay in the kernel, and OpenVPN revocations persist as files in the revocation directory. On host reboot or interface restart, `PostUp = /usr/local/bin/dopusk-vpn-agent restore %i` restores peers from `state.json` before `dopusk-vpn-agent.service` starts and without reaching `dopusk`. Pending grants and revocations retry in the outbox (up to 10 retries, 30s to 10m backoff).
- **Safe tunnel updates:** the `tunnel` driver invokes `wg` or `awg` via `Bun.spawn` with explicit argument arrays (never a shell) and applies deltas exclusively via `set <if> peer … allowed-ips <addr>/32 … preshared-key <file> … peer … remove`. The PSK is passed through standard input or a root-only `0600` file, never as a literal argument. The driver never calls `setconf`, `syncconf`, `addconf`, or `private-key` (which would risk erasing the server private key or listening port) and never reads `dump` (whose first line exposes the server private key).
- **Self-healing and monotonicity:** a 60-second loop restores managed peers and their PSKs after an accidental interface reload and removes any revoked key that reappears. Revocation is monotonic across all protocols: `PUT` carrying a previously revoked public key or OpenVPN serial returns `409 credential_revoked` (`permanent` error in `worker`). Unmanaged peers (`account: null`) are reported as `extra` drift for reconciliation rather than silently removed.
- **Staged `readOnly` mode:** each endpoint can run in `readOnly` mode during adoption, rejecting mutations while serving `info` and `members`.

### 5. Profile Delivery by Email and Browser Download

- **Email to the person card address:** when a WireGuard, AmneziaWG, or OpenVPN grant with profile delivery configured becomes `active` with no active devices, dopusk enqueues `issue_vpn_profile` in the same transaction. This also applies during onboarding while `person.status = pending`. For WireGuard and AmneziaWG, the task generates an X25519 key pair and an independent 32-byte random PSK per device; the `.conf` profile includes `PresharedKey`, and the agent receives the same PSK. For OpenVPN, the task generates an ECDSA P-384 key pair, signs a client certificate, and renders an `.ovpn` profile. The task inserts the public `vpn_device` row, applies the device through the agent, sends the profile directly over SMTP to `person.email`, and records `delivered_at` and an audit event (device, endpoint, key fingerprint, recipient email domain). Email works before first sign-in and lets administrators issue a profile on a holder's behalf. Holders can choose email, including when their browser lacks `ML-KEM-768` in WebCrypto.
- **Email secret handling:** the worker holds the private key and PSK only in `issue_vpn_profile` task memory and redacts both via `secretValues`. Neither enters PostgreSQL (`vpn_device`, `outbox_task`, `notification`, or `audit_event`), the panel API, or logs. The PSK is kept in the emailed profile and in protected gateway state. After an SMTP failure the retry revokes the undelivered device and generates fresh key material. When `env: production`, SMTP without TLS or STARTTLS fails as `permanent smtp_insecure`.
- **Browser profile order.** The signed-in grant holder submits a device name, a device public key (X25519 for WireGuard or AmneziaWG; DER SPKI ECDSA P-384 for OpenVPN), and a separate one-time ML-KEM-768 + X25519 recipient public key. The worker validates the keys (including verifying the P-384 curve point for OpenVPN) before reserving a device. For WireGuard and AmneziaWG it reserves a device, generates a PSK, builds the `.conf` profile with a private-key placeholder, seals the remainder to the recipient key, and applies the peer through the agent. For OpenVPN it reserves a device ID in the reservation transaction, signs a client certificate (`CN=<account>.<deviceId>`) against the submitted P-384 public key, builds the `.ovpn` profile with a private-key placeholder (including the `tls-crypt` or `tls-auth` key from worker secrets), seals the remainder to the recipient key, and applies the device through the agent. In the task completion transaction it stores the sealed remainder with a five-minute expiry and queues the holder's `vpn.device_created` email notice with the device name and a link to My access.
- **Pickup storage.** DL1 creates `vpn_profile_pickup` as an `UNLOGGED` table and sets `autovacuum_vacuum_threshold`, `autovacuum_vacuum_scale_factor`, `toast.autovacuum_vacuum_threshold`, and `toast.autovacuum_vacuum_scale_factor` to `0`. This makes the table and its TOAST storage eligible for vacuuming as soon as they have dead tuples. Autovacuum can reclaim deleted rows on its next pass and truncate trailing empty pages when it can acquire the required lock. [PostgreSQL table storage parameters](https://www.postgresql.org/docs/18/sql-createtable.html#SQL-CREATETABLE-STORAGE-PARAMETERS) · [Routine vacuuming](https://www.postgresql.org/docs/18/routine-vacuuming.html)
- **One-time pickup.** The holder polls the task and uses `result.deviceId` to claim the profile. The API deletes the unexpired pickup row, sets `delivered_at` and records an audit event in one transaction. It returns `{ sealed }` with `Cache-Control: no-store`. [VPN devices API](../API.md#vpn-devices)
- **QR codes via `qr` 0.7.2.** WireGuard and AmneziaWG emails include an inline PNG QR code of the same profile, including its PSK. The worker renders the PNG with `node:zlib` and attaches it via `cid:`. On request the panel renders an SVG QR code from the same profile text as the `.conf` download. Round-trip tests use `qr/decode.js`. The version is pinned in [`docs/STACK.md`](../STACK.md). OpenVPN email and browser issuance provide `.ovpn` files without QR codes, since OpenVPN profiles exceed QR capacity at 3–4 KiB.
- **Onboarding coordination:** the worker can derive the VPN account identity locally from `person.login` (`accountDirectory: "derived"`), so issuance can proceed before Keycloak account creation. After profile delivery, the worker queues a fresh password-setup email when the holder has an enabled account on the configured Keycloak identity system and no `auth_user`.
- **Device lifetime:** a delivered profile stays active until the device is deleted, the grant expires or is revoked (`manual`, `given_up`, `expired`), or the person is offboarded. Issuing another profile creates an additional device (subject to `maxDevicesPerPerson`) and preserves existing devices. The worker runs cleanup every minute. It deletes expired pickups and revokes stale unclaimed browser devices, enqueuing a `sync_grant` job for each revocation in the same transaction. The scan of `vpn_device` also finds stale reservations after a crash empties the pickup table.

The email issuance job rechecks the holder's status under lock and stops if
offboarding has set it to `disabled`. The grant holder or an administrator can
[request another profile by email](../API.md#vpn-devices).

DL0 records this decision. DL1 provides WebCrypto sealing and the pickup model. DL2 implements browser profile issuance, the device-creation notice and cleanup in the worker, and adds the agent's preservation list. DL3 exposes the holder-only order and pickup API. DL4 generates keys in the tab, opens the sealed profile, replaces the placeholder with the device private key, and offers a `.conf` download and an SVG QR code. OpenVPN browser downloads extend this flow with in-tab P-384 key generation, PKCS#8 private key assembly into `.ovpn`, and no QR code. The panel keeps recipient private keys non-exportable and holds the keys and profile in tab memory.

### 6. WireGuard and AmneziaWG Adoption: Full Import, Single Writer Thereafter

1. Deploy `dopusk-vpn-agent` with all endpoints in `readOnly` mode; configure the `vpn` system in `dopusk` and verify `check`.
2. Run `dopusk-vpn-agent import --endpoint <id> --peers <csv>` on the host using a neutral `account,publicKey` CSV (planned separately; the agent currently implements `import` for OpenVPN). The agent reads each peer's `allowed-ips` and existing PSK from the live interface, using `wg show <if> preshared-keys` or the `awg` equivalent for the PSK. It checks for missing and repeated PSKs in memory across the gateway's peers being adopted, including previously imported peers, and identifies affected peers by public key only. Before completing adoption, provision a fresh PSK on the gateway and in the profile of each affected device through the existing management process, then repeat the import. Resolve any known PSK reuse across gateways before switching ownership. The agent preserves valid values in protected state without modifying the live interface or printing the PSK.
3. Run catalog member import in `dopusk` to import all existing peers from snapshot `attrs.devices` as `origin: import` grants and `origin: 'imported'` devices (public key and IPv4 address) in the same database transaction (linking any unmatched logins via `linkExternalAccount`). Address allocation skips imported addresses.
4. Verify zero drift in `observe` mode.
5. Switch ownership in a single IaC rollout: stop generating `[Peer]` blocks and stop invoking `syncconf` on `wg0`/`awg0`, add `PostUp = /usr/local/bin/dopusk-vpn-agent restore %i` to `[Interface]`, and switch the agent endpoints out of `readOnly`. From that point forward, `dopusk` is the sole writer of peers while IaC keeps owning `[Interface]` and routing.

### 7. OpenVPN PKI, Revocation, and One-Restart Migration

CA initialization, gateway agent handling, email profile issuance, holder-only browser download/pickup (in-tab P-384 key generation, signed client certificate, sealed `.ovpn` pickup), OpenVPN `index.txt` adoption, local unmanaged serial revocation, and transactional member-import device adoption are available.

- **Dedicated client CA by default:** the operator generates it once with `dopusk vpn-ca init --cn "<name>" --key-out <path>`. The command creates a new key file with mode `0600` and writes only the CA certificate to stdout (removing the created key file if writing fails). It defaults to `--curve p384` and `--days 3650`, with `--curve p256` also supported. In both modes (a dedicated CA and an adopted easy-rsa CA), the CA certificate is configured in `connection.endpoints.<id>.caCertificate` and the CA private key lives in the worker environment via `secrets.openvpnCaKeyEnv`.
  - An installation can adopt an existing easy-rsa CA, supplying an optional passphrase via `secrets.openvpnCaKeyPassphraseEnv`. Signing requires the key to match an X.509 v3 CA certificate (`basicConstraints` `CA:TRUE`) whose `keyUsage` extension includes `keyCertSign`; a CA created from OpenSSL `v3_ca` defaults without `keyUsage` is rejected and must be reissued.
  - The worker issues client certificates with ECDSA P-384 public keys, a random positive 128-bit serial, `clientAuth` EKU and the CA subject DN copied byte for byte as the issuer DN. It reserves the device ID with `nextval` before signing so the subject can use `CN=<account>.<deviceId>`. The CA key determines the signature algorithm. Issuance uses `node:crypto` with PKCS#1, PKCS#8 or SEC1 keys and in-house DER encoding.
  - Client certificates default to 365 days. The endpoint can configure the lifetime, which is capped at the CA's expiry and independent of the grant's end. Revocation enforces the end of the grant.
  - The control channel defaults to `tls-crypt` and supports `tls-auth` with client `key-direction 1`. Both modes obtain the shared key from the worker environment via `secrets.openvpnTlsCryptKeyEnv`.
- **Preserve active profiles:** keep the existing server certificate and `tls-crypt` key. If the worker uses a dedicated client CA, set the OpenVPN server's `ca` to a PEM bundle containing both the existing CA and the new dopusk CA. Existing clients continue to trust the server through their original CA. New profiles use the existing server CA to verify the server and carry a client certificate signed by the dedicated CA. Automated bulk reissuance and automatic certificate renewal are deferred.
- **Revocation directory, adoption, and one planned restart:** While the endpoint remains in `readOnly` mode (and `dopusk` in `observe`), `dopusk-vpn-agent import --endpoint <id> --index index.txt --ca <old-ca.crt> [--accounts accounts.csv] [--revoked serials.txt]` parses easy-rsa `index.txt` (`V`/`R`/`E`), records mapped valid certificates in `state.json` (with the legacy CA SHA-256 fingerprint as `issuer`) and unmapped valid certificates as unmanaged entries, and writes `R` and `--revoked` serials as `0644` decimal marker files in `revocationDir` and tombstones in `state.json`. Next, one planned IaC rollout switches `server.conf` from `crl.pem` to `crl-verify <revocationDir> dir`, enables `management <unix-socket> unix` (restricted via `management-client-user`), installs the server-side `ca` bundle in the dedicated-CA case, and restarts OpenVPN once (clients reconnect automatically with unchanged profiles). With the `management` socket enabled while the endpoint stays in `readOnly`, catalog member import in `dopusk` creates `origin: import` grants and `origin: 'imported'` `vpn_device` rows (serial, expiry, and issuer) in one transaction, so subsequent grant extensions and new device issuances include the imported serials without revoking them; running the member import again adds the devices that an open `origin: import` grant does not store yet and leaves stored devices as they are, so serials assigned in `accounts.csv` after the first import are adopted as well. After verifying zero drift in `observe` mode, switch the endpoint to `enforce` (and raise `reconcileCeiling` to `enforce`). Once in `enforce`, managed revocations write `<revocationDir>/<decimal-serial>` and run `kill <CN>` on the management socket without restarting OpenVPN again — avoiding both the OpenVPN 2.6.x–2.7.1 multi-CRL hot-reload bug and `nextUpdate` CRL expiration outages — while `dopusk-vpn-agent revoke --endpoint <id> --serial <hex>` revokes unmanaged legacy serials locally through the same mechanism. The command refuses while the endpoint is in `readOnly`, even after OpenVPN reads the directory; until then, add the serial to `--revoked` and run `import` again. The step-by-step procedure is in [`docs/ADOPTION.md` §4](../ADOPTION.md#4-adopt-existing-vpn-gateways).

### 8. Post-quantum

- **WireGuard and AmneziaWG:** every device provisioned by `dopusk` gets a fresh PSK shared by the client and gateway. During adoption the agent verifies PSK uniqueness among the peers being adopted on the same gateway, including previously imported peers. Operators resolve known reuse across gateways as described in section 6. The tunnel handshake mixes the PSK into the session keys, protecting recorded traffic against later decryption while the PSK stays secret. [WireGuard protocol](https://www.wireguard.com/protocol/)
- **Worker to agent:** the agent's hybrid-only TLS policy protects the transport, including the PSK in device updates. P-384 remains classical authentication. Revisit certificate signatures when the Bun TLS client can use ML-DSA certificates on both sides. [Security hardening](../SECURITY-HARDENING.md)
- **Worker to browser:** the pickup API carries the PSK (or OpenVPN `tls-crypt`/`tls-auth` key) inside the profile remainder sealed with ML-KEM-768 + X25519 to the client's one-time recipient key. The two components protect against later decryption if either key exchange remains secure. The DL1 sealing helpers use native WebCrypto primitives without a separate cryptography dependency. Revisit the combined `MLKEM768-X25519` algorithm when Bun and supported browsers can use it. [Security hardening](../SECURITY-HARDENING.md)
- **OpenVPN:** hybrid exchange on the control channel is available when both peers support the group, for example OpenVPN 2.7 with OpenSSL 3.5 or newer on both sides. Verify the deployed OpenVPN and OpenSSL versions and the group negotiation directly on the gateway and the clients; the agent reports neither version. The installation can opt in to a `tls-groups` list in `clientOptions` when client builds support it. Generated profiles leave the setting to the client by default. [OpenVPN 2.7 manual](https://openvpn.net/community-docs/community-articles/openvpn-2-7-manual/) · [OpenVPN client compatibility](https://openvpn.net/as-docs/v3/tutorials/tutorial--post-quantum-cryptography/)

## Rejected Alternatives

### 1. SSH-Based Management from `worker` (No Agent)

Connecting from `worker` to the VPN host over SSH with `sudo` to invoke `wg`/`awg` and write OpenVPN revocation files was rejected:

- Granting `worker` `sudo` rights to write configs or run privileged commands (`sudo tee` is equivalent to full root, and argument-pattern `sudoers` rules are brittle) turns any `worker` compromise into full root access on an internet-facing router and full traffic interception.
- Surviving host reboots still requires a local peer state file and a `PostUp` restore script on the gateway — an ad-hoc shell agent without typed schemas, health checks, or monotonic revocation.
- Adds an SSH client outside [`docs/STACK.md`](../STACK.md) and couples `worker` directly to host CLI output parsing.

### 2. Docker on the Gateway (Agent Container or VPN Servers in a `dopusk` Container)

Running `dopusk vpn-agent` as a subcommand of the main `dopusk` container image on the gateway — or hosting the VPN servers inside a `dopusk`-managed container — was rejected:

- Requires installing and maintaining Docker Engine (`dockerd`/`containerd`) on a dedicated VPN router host and pulling the full ~500 MiB `dopusk` image (`api`, `web`, `worker`) per gateway.
- On a routing host, `dockerd` sets the `FORWARD` chain policy to `DROP` when enabling IP forwarding unless configured with `ip-forward-no-drop`, creating a second firewall writer alongside IaC.
- Shipping `amneziawg-tools` (`awg`) inside a container risks userland/kernel module version drift, whereas the host binary invokes the host's own `wg`/`awg` utilities.
- `PostUp` peer restoration on reboot would depend on `dockerd` startup instead of running directly when `wg-quick`/`awg-quick` brings up the interface.
- Running OpenVPN or WireGuard servers inside a `dopusk` container would place `dopusk` directly in the data path (breaking [`docs/ARCHITECTURE.md`](../ARCHITECTURE.md) during upgrades or outages) and require handing server private keys to `dopusk`.

### 3. External VPN Control Planes and Panels

Integrating with third-party VPN panels or control planes (such as Headscale, NetBird, Tailscale, wg-easy, Pritunl, or cloud-managed client VPNs) or wrapping external PKI scripts (`easy-rsa`) was rejected:

- Forces installations running standard WireGuard, AmneziaWG, and OpenVPN gateways to deploy and operate a separate control plane and migrate every user (and SaaS offerings conflict with self-hosted operation).
- Does not cover AmneziaWG alongside WireGuard and OpenVPN in one unified model.
- External control planes own key issuance and policy state differently: Headscale manages ACLs as a single policy document rather than a group API, and IdP-group-authorized VPNs defer revocation until the next OIDC/SAML sign-in instead of dropping sessions promptly on offboarding.
- Wrapping host `easy-rsa` scripts leaves two writers competing over `index.txt` and CRL files.

### 4. Browser Profile Delivery Alternatives

| Alternative | Reason for rejection |
|---|---|
| Generate the device key in the worker and seal the entire profile | The server would handle the private key, and a flaw in sealing could expose a complete working profile from a database copy. |
| Use `LISTEN`/`NOTIFY` to deliver the sealed remainder to memory in `api` | Some sealed OpenVPN profiles exceed the default payload limit of just under 8,000 bytes. Notification payloads can reach disk, and a listener that disconnects can miss a notification. [PostgreSQL `NOTIFY`](https://www.postgresql.org/docs/18/sql-notify.html) |
| Generate the PSK in the tab and seal it to the agent | A long-lived agent key could expose historical PSKs from outbox backups if compromised. OpenVPN would still require a path from the worker to the tab for `tls-crypt`. |
| Call the worker from `api` or keep a pickup buffer in the worker | This requires a direct service path and changes to network and service authentication. Process coordination goes through PostgreSQL. |
| Put a decryption key in a URL fragment | The worker would need a separate channel to send the link to the holder. An email link would require a public pickup page. |
| Use a server key for sealed pickup | Giving `api` the decryption key would expose the plaintext profile to `api`. |
| Derive the sealing key with WebAuthn PRF | The resulting symmetric key is available only to the client, so the worker cannot use it to seal the profile. |
| Seal with X25519 alone | Recorded ciphertext would expose the PSK if X25519 were broken in the future. |
| Agree on the PSK with a key exchange | The recorded public exchange could still expose the PSK if its algorithm were broken. It would also require hybrid protection. |
| Issue a browser-generated device without a PSK | Each WireGuard and AmneziaWG device requires a PSK. |
| Deliver profiles only by email | Every issuance leaves a complete profile in mail storage, where later compromise can expose usable credentials. |

## Consequences

### Positive

- One connector, one device model, and one host agent serve WireGuard, AmneziaWG, and OpenVPN.
- VPN traffic continues during `dopusk` outages and agent restarts. On a gateway reboot, peer restoration uses local state.
- Gateway hosts need no container runtime and keep using their native `wg`/`awg` packages. Peer PSKs stay in root-only state so peers can be restored locally.
- Existing OpenVPN profiles and WireGuard and AmneziaWG profiles with unique PSKs survive adoption unchanged. Peers with missing or shared PSKs need a profile update before adoption. OpenVPN stops restarting on every revocation after the single migration restart.
- Device private keys and plaintext PSKs stay outside PostgreSQL, `api`, `notification`, and `audit_event`. The download uses ciphertext for the profile remainder and keeps the device private key in the tab until the holder exports the profile.

### Costs and Explicit Exceptions

- **Second release artifact and `STACK.md` exception:** The agent build uses `bun build --compile` (exception documented in [`docs/STACK.md`](../STACK.md) §1). Release publication and attestation of `dopusk-vpn-agent-<version>-linux-{x64,arm64}` are planned. Linux builds link against glibc; musl or baseline-CPU targets require additional build targets if needed later.
- **QR dependency.** The workspace catalog pins `qr` **0.7.2** for profile QR codes in email and in the panel. [Stack](../STACK.md)
- **Schema and outbox extension:** [Architecture §5](../ARCHITECTURE.md#5-connectors-and-the-connector-kit) records the VPN device model and the `issue_vpn_profile` outbox operation.
- **CLI and email exceptions:** [Architecture §1](../ARCHITECTURE.md#1-processes-layers-and-trust-boundaries) provides `dopusk vpn-ca init` for OpenVPN CA initialization. [Architecture §4](../ARCHITECTURE.md#4-reliability-guarantees) describes direct SMTP delivery to a `pending` holder without a `notification` row.
- **Database secret boundary.** The `UNLOGGED` `vpn_profile_pickup` table stores sealed profile remainders temporarily for the five-minute pickup window. [Architecture trust and isolation boundaries](../ARCHITECTURE.md#trust-and-isolation-boundaries)
- **One-time IaC work:** operators open the agent TCP port from cluster node subnets, configure `worker` `NetworkPolicy` egress, add `PostUp restore %i` and hand WG/AWG peer management to `dopusk`, and run one planned OpenVPN restart for `crl-verify … dir` and unix `management`.

### Residual Risks and Mitigations

1. **Email delivery exposes the profile to the recipient's mailbox:** a compromised mailbox grants network-level VPN access until revoked. The same mailbox also receives IdP password-reset links. Production requires TLS or STARTTLS up to the configured relay. A message captured on a later hop and decrypted in the future can still expose usable profile secrets while the device remains active. The installation controls the first relay, and subsequent hops follow the mail providers' policies. QR images use `cid:` attachments, client configs disallow scripts, and second-factor authentication in Keycloak remains the application barrier. Grant expiry and device or grant revocation limit exposure.
2. **Imported OpenVPN CA shared with the server certificate:** when an installation imports an existing CA that also signed the OpenVPN server certificate, a compromised `worker` could sign a rogue server certificate (profile issuance restricts signatures to `clientAuth`; direct key theft bypasses the restriction). Mitigations: `worker` secret isolation and audit logging; the dedicated client CA and server trust bundle in [section 7](#7-openvpn-pki-revocation-and-one-restart-migration) preserve separate signing keys.
3. **Agent privileges on the gateway:** `dopusk-vpn-agent` runs as uid 0 inside a systemd sandbox with `CAP_NET_ADMIN` and write access to its state directory and OpenVPN revocation directory. A compromised agent could modify WG/AWG peers or revoke OpenVPN serials, though it cannot read server private keys or the OpenVPN CA key; reconciliation surfaces unmanaged peers as `extra` drift within one snapshot interval. `PostUp` invokes `restore` with the privileges of `wg-quick` or `awg-quick`, normally root outside the agent service sandbox. It reads schema-validated state that the service can write and uses explicit argument arrays for peer-scoped `wg set` or `awg set` updates.
4. **Missing OpenVPN revocation directory:** deleting `revocationDir` silently disables revocations. Mitigation: the agent's 60-second check reports `revocationDir: missing` in `GET /v1/info`, surfaced as a `check` warning in the panel.
5. **Duplicate subjects in the mTLS client bundle:** break dual-certificate rotation in Bun TLS. Mitigation: worker client certificates include a date in `CN`, and the agent rejects duplicate subjects at startup.
6. **Classical certificate signatures:** P-384 increases the classical security margin for keys generated by dopusk. OpenVPN and agent mTLS still rely on classical signatures. A future quantum-capable attacker could forge authentication even where the key exchange is hybrid. Migration depends on OpenVPN client and server certificate support and on ML-DSA interoperability in Bun TLS.
7. **Stolen panel session:** an attacker with the holder's active session could issue and pick up a browser profile for a new device. Issuance queues a device-creation email for the holder, and issuance and pickup record audit events. The device limit bounds issuance, and installations can restrict panel access to VPN clients.
