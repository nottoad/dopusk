# dopusk-vpn-agent

Standalone WireGuard, AmneziaWG and OpenVPN gateway agent for dopusk. For gateway installation, certificates, systemd unit, configuration, version verification, and first sync, see [Connecting a VPN gateway](../../docs/ADMIN.md#connecting-a-vpn-gateway) and [ADR-0011](../../docs/adr/0011-vpn-agent-on-gateway.md).

Linux x64 and arm64 binaries for glibc, checksums and provenance are provided with releases. Follow the [download and verification procedure](../../docs/ADMIN.md#download-and-verify-dopusk-vpn-agent) before installation.

## Build from a release checkout

Check out the release tag that matches the `dopusk` worker image (`vYYYY.M.MICRO`), install frozen dependencies, and build the standalone binary:

```sh
git checkout v2026.12.4
bun install --frozen-lockfile
bun run vpn-agent:build
```

The build script reads the exact release tag (`vYYYY.M.MICRO`) on `HEAD`, strips the leading `v`, compiles it into `DOPUSK_VERSION` with `--minify --no-compile-autoload-dotenv --no-compile-autoload-bunfig`, and writes `./apps/vpn-agent/dist/dopusk-vpn-agent`.

To cross-compile for a Linux gateway or pass an explicit release version (for example from a source tarball), pass `--version`, `--target`, and `--outfile`. Because `vpn-agent:build` runs inside `apps/vpn-agent`, `--outfile ./dist/...` writes under `./apps/vpn-agent/dist/`:

```sh
bun run vpn-agent:build -- --version 2026.12.4 --target bun-linux-x64 --outfile ./dist/dopusk-vpn-agent-2026.12.4-linux-x64
```

This writes `./apps/vpn-agent/dist/dopusk-vpn-agent-2026.12.4-linux-x64`. You can also pass `DOPUSK_VERSION=2026.12.4 bun run --cwd apps/vpn-agent build`. The script fails closed when neither an explicit CalVer version nor an exact release tag on `HEAD` is present.

## Commands

- `dopusk-vpn-agent serve [--config <file>]` — starts the pinned TLS 1.3 (`X25519MLKEM768`) mTLS server and reconciles peers and certificate revocations every 60 seconds.
- `dopusk-vpn-agent restore <interface> [--config <file>]` — restores managed peers from `state.json` without reading TLS files or contacting `dopusk`.
- `dopusk-vpn-agent status [--json] [--config <file>]` — inspects tunnel peers and managed OpenVPN serials. Output contains no PSKs.
- `dopusk-vpn-agent import --endpoint <id> --index <file> --ca <file> [--accounts <csv>] [--revoked <file>] [--json] [--config <file>]` — adopts an existing OpenVPN PKI into the endpoint state: the valid, revoked, and expired rows of the easy-rsa `index.txt`, an optional `account,serial` mapping, the legacy CA fingerprint as the issuer of each certificate, and optional extra revoked serials. Revoked serials become markers in the revocation directory. The command needs no management socket and works while the endpoint is in `readOnly`.
- `dopusk-vpn-agent import --endpoint <id> --peers <csv> [--json] [--config <file>]` — adopts the existing peers of a WireGuard or AmneziaWG endpoint. The `account,publicKey` CSV maps each peer to a `dopusk` VPN account; the agent reads the live peer set and records the mapped peers as managed members with their IPv4 address and PSK, without running `wg set` or `awg set`. A peer without a PSK is adopted as a legacy peer without one: the agent records no PSK for it and never adds or requires one, and a peer recorded with a PSK that the interface no longer shows is refused. It works in `readOnly`, prints the numbers of managed, unmanaged, and rejected peers and of listed peers without a PSK that passed the per-peer checks (`withoutPsk`, with their public keys in `withoutPskPeers` under `--json`; a refused file adopts nothing), and fails without changing state when a listed peer is refused, naming each by public key with the reason. The output contains no PSKs.
- `dopusk-vpn-agent revoke --endpoint <id> --serial <hex> [--json] [--config <file>]` — revokes an unmanaged OpenVPN serial locally: records the revocation, writes the marker, and disconnects the client by common name. It refuses serials managed by `dopusk` and refuses while the endpoint is in `readOnly`, because OpenVPN closes access only once it reads the revocation directory.
- `dopusk-vpn-agent --version` — prints the compiled release version.

## OpenVPN gateway

Add an endpoint to the agent's `endpoints` array. Use a distinct management socket and revocation directory for each OpenVPN instance and keep the endpoint ID stable because it keys the saved serials.

```json
{
  "id": "ovpn",
  "protocol": "openvpn",
  "mode": "enforce",
  "revocationDir": "/var/lib/openvpn/revoked",
  "management": "/run/openvpn/management.sock",
  "serverCaFile": "/etc/openvpn/server-ca.pem"
}
```

Configure the OpenVPN server with `crl-verify /var/lib/openvpn/revoked dir` and `management /run/openvpn/management.sock unix`. Restrict access to the management socket to the daemon and agent. The agent connects without a management password. Give the agent write access to the revocation directory, including in its systemd sandbox, and give OpenVPN search access to the directory and read access to the markers. Keep the directory name short enough for OpenVPN's revocation path limit. `serverCaFile` contains the public CA bundle clients use to verify the server.

The agent records active serials and revocations under its state lock. Removing a certificate creates its decimal-named revocation file and sends `kill` for the stored common name before acknowledging the update. A revoked serial returns `409 credential_revoked`, including when the marker exists only on disk. Reconciliation rebuilds missing files, repairs unreadable marker permissions, and retries unconfirmed disconnections. A confirmed disconnection is retried if its marker is recreated or repaired. Certificates sharing a common name can disconnect together.

`members` and `status` show managed serials and use the latest connection start for that common name in `status 3` as `lastSeenAt`. `info` reports the server CA, directory health and management health. Use `readOnly` to serve snapshots and refuse mutations. OpenVPN revocations persist across restarts in the directory.

To adopt an existing PKI, keep the endpoint in `readOnly`, run `import` on the host, and import the members in `dopusk` before switching OpenVPN to `crl-verify … dir` and the endpoint to `enforce`. To adopt an existing WireGuard or AmneziaWG interface, keep the endpoint in `readOnly`, run `import --peers` on the host, and import the members in `dopusk` before switching the endpoint to `enforce`. See [Adopt Existing VPN Gateways](../../docs/ADOPTION.md#4-adopt-existing-vpn-gateways).
