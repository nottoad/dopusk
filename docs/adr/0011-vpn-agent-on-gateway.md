# ADR-0011: VPN Agent on the Gateway Host

- **Status:** Accepted
- **Date:** 2026-12-04
- **Tracking issue:** #17

## Context

[ADR-0009](0009-vpn-module.md) puts access management on the VPN gateway and
keeps tunnel traffic independent of dopusk. WireGuard and AmneziaWG keep
their live peer lists in the kernel. A reboot or interface reload requires
the gateway to reconstruct the peer list without reaching the worker.

## Decision

- **Host executable.** Build `apps/vpn-agent` as one Bun executable for systemd.
  The build disables working-directory dotenv and Bun configuration loading.
  `serve` uses a local JSON configuration and the gateway's installed `wg` and
  `awg` tools. `restore <interface>` reads the same configuration and state
  without loading TLS files or contacting the worker. When configured as
  `PostUp`, it runs with the interface manager's privileges, typically root
  outside the `serve` service sandbox. It validates `state.json` before using
  it and applies peer-scoped changes with argument arrays.
- **Pinned mTLS.** The server accepts TLS 1.3 with `X25519MLKEM768`. The client
  trust bundle contains self-signed leaf certificates with distinct subjects
  and `CA:FALSE`. This prevents a pinned certificate from authorizing a
  certificate it signs. Generate dopusk-owned TLS credentials with ECDSA
  P-384. Use a distinct subject for each certificate during rotation.
- **Local desired state.** The state file contains active peer keys,
  IPv4 addresses and PSKs, revoked public keys, and the last successful
  kernel update time. It is owner-only and is replaced atomically. An
  advisory lock serializes service updates, reconciliation and PostUp
  restoration on the same state file. Persist revocations before writing
  to the kernel so a failed update can be retried after a restart.
- **Peer-scoped updates.** Apply deltas only with `wg set` or `awg set`.
  Pass PSKs through descriptors backed by unlinked owner-only files in the
  state directory. Public snapshots and `status --json` expose the `hasPsk`
  flag. The text view lists the endpoint, account, public key, address and last
  seen time.
  A new managed peer requires a PSK. Updates that omit it reuse the recorded
  PSK, and a recorded legacy peer without a PSK stays without one even when
  an operator adds a PSK on the interface. Following state loss, a worker can
  re-adopt an existing peer when its address and PSK match. A `PUT` that
  carries an explicit PSK for a recorded legacy peer sets that PSK on the
  interface; `dopusk` sends a PSK only for a newly issued device, so its
  flows never reach this case.
- **Browser reservations.** Each tunnel member `PUT` carries `credentials`
  and `preservePublicKeys`. The second list holds public keys of devices with
  issuance in progress. Under the state lock, the agent keeps a listed peer
  and its recorded PSK if the peer already belongs to that account. A key
  absent from that account's state does not create a peer.
- **Recovery and adoption.** Reconcile managed peers at startup and every
  60 seconds. Restore missing managed peers and remove revived revoked
  peers. A peer with no recorded owner is visible as an unmanaged member.
  Its address is reserved while it remains present on the interface.
  Endpoints in `readOnly` serve snapshots, reject writes and skip restoration.
- **Live peer import.** `import --endpoint <id> --peers <csv>` adopts the
  existing WireGuard and AmneziaWG peers of one endpoint. The CSV maps
  `account,publicKey`. The agent reads the live peers with `wg show` or
  `awg show` (`allowed-ips`, `latest-handshakes`, `preshared-keys`; never
  `dump`) and records each mapped peer as a managed member with its public
  key, IPv4 address and, when it has one, PSK taken from the interface. It runs no `set` and
  no `remove`, so the interface is unchanged and the command works while
  the endpoint is in `readOnly`. Repeating the import with the same file
  against an unchanged interface changes nothing; a listed peer is read
  from the interface again, so an address or PSK changed there replaces
  the recorded value, except that a PSK recorded for a peer the interface
  now shows without one is refused. Unmapped peers stay unmanaged and surface
  as `extra` drift.
- **Peer import refusals.** The import refuses the whole file and leaves
  `state.json` unchanged when a listed key is revoked, already assigned to
  another account, absent from the interface, recorded with a PSK that the
  interface no longer shows, sharing a PSK
  with another peer listed in the file or recorded on any tunnel endpoint
  of the agent ([ADR-0009](0009-vpn-module.md#8-post-quantum)), or without
  exactly one IPv4 `/32` in `allowed-ips` that no other managed peer of
  the endpoint uses. A peer is identified by its public key: the same key
  recorded on another endpoint is the same peer, not a collision. It
  prints the numbers of managed, unmanaged and refused peers and of listed
  peers without a PSK that passed the per-peer checks (`withoutPsk`), and
  one line per refused peer with its public key and the reason, then exits with an
  error. The output never contains a PSK.
- **A peer without a PSK is adopted as a legacy peer, not refused.** This
  revises the first version of this decision (#454). Refusing such peers
  blocked adopting live gateways: a PSK added on the gateway alone breaks
  the client profile, so every holder would need a profile update first.
  The agent records the peer without a PSK, never adds one and restores it
  as it is; only new peers that `dopusk` issues are required to carry a
  fresh PSK. See [ADR-0009](0009-vpn-module.md#6-wireguard-and-amneziawg-adoption-full-import-single-writer-thereafter).

## Consequences

The gateway can recover a live peer list while the worker is down. Loss of
both the state file and the live interface loses the PSKs needed for automatic
recovery. Operators protect the agent state and the gateway TLS key as
secrets. Infrastructure automation retains control of the interface, server
private key and listen port.

The agent supports WireGuard, AmneziaWG and OpenVPN with `serve` and
`status [--json]`. Tunnel interfaces also support `restore <interface>`.
OpenVPN endpoints report the server CA and live session start times, persist
serial revocations in the directory configured for `crl-verify`, and
disconnect the matching common names through a local management socket.
Reconciliation restores missing markers, repairs unreadable marker permissions, and retries unconfirmed disconnections; a confirmed disconnection is retried only when its marker must be recreated or repaired. A
marker on disk rejects reissue even after a loss of agent state. If a marker appears for an active serial, updates that include it are rejected; an importer must exclude locally revoked serials from the desired set so other revocations can proceed. Certificate serials are stored and compared in normalized lowercase hexadecimal without leading zeros; import must normalize them before storage to preserve issuer and serial uniqueness. OpenVPN can
continue accepting clients while the agent is down.

Build the agent from the checkout with `bun run --cwd apps/vpn-agent build`.
OpenVPN endpoints also support `import` for easy-rsa `index.txt` adoption and
`revoke --endpoint <id> --serial <hex>` for local revocation of an unmanaged serial,
which is refused in `readOnly`. Tunnel endpoints also support
`import --peers <csv>` for live peer adoption. Packaging the service unit
remains planned.
[OpenVPN adoption design](0009-vpn-module.md#7-openvpn-pki-revocation-and-one-restart-migration)
