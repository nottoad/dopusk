import {
  type AgentErrorCode,
  type AgentInfo,
  type AgentMembers,
  type AgentMutation,
  agentOpenVpnPutSchema,
  agentTunnelPutSchema,
  type OpenVpnCredential,
  openVpnSerialSchema,
  type TunnelCredential,
  type TunnelServer,
} from "@dopusk/connector-vpn/schema";
import type { Endpoint, OpenVpnEndpoint, TunnelEndpoint } from "./config";
import { createOpenVpnDriver, type OpenVpnDriver } from "./drivers/openvpn";
import {
  createTunnelDriver,
  type LivePeer,
  type RunTunnelCommand,
  type TunnelDriver,
} from "./drivers/tunnel";
import {
  parseAccountsCsv,
  parseCaIssuer,
  parseIndexTxt,
  parsePeersCsv,
  parseRevokedSerials,
  peerIpv4Address,
} from "./import";
import {
  type OpenVpnState,
  type PrivateCredential,
  type StateStore,
  type TunnelState,
  withEndpointState,
} from "./state";

type EndpointDriver =
  | { protocol: "openvpn"; endpoint: OpenVpnEndpoint; driver: OpenVpnDriver }
  | { protocol: TunnelEndpoint["protocol"]; endpoint: TunnelEndpoint; driver: TunnelDriver };

export interface TunnelPeersImport {
  readonly managed: number;
  readonly unmanaged: number;
  readonly rejected: number;
  readonly withoutPsk: number;
  readonly withoutPskPeers: readonly string[];
  readonly rejectedPeers: readonly {
    readonly publicKey: string;
    readonly reason: string;
  }[];
}

export class AgentError extends Error {
  readonly code: AgentErrorCode;

  constructor(code: AgentErrorCode) {
    super(code);
    this.code = code;
  }
}

function credentialConflict(peers: readonly LivePeer[], peer: PrivateCredential) {
  return peers.some(
    ({ publicKey, allowedIps }) =>
      publicKey !== peer.publicKey && allowedIps.includes(`${peer.address}/32`),
  );
}

function tunnelState(
  endpoints: readonly (TunnelState | OpenVpnState)[],
  endpoint: TunnelEndpoint,
): TunnelState {
  const saved = endpoints.find(
    (saved): saved is TunnelState =>
      saved.protocol !== "openvpn" && saved.interface === endpoint.interface,
  );
  if (!saved) {
    return { interface: endpoint.interface, protocol: endpoint.protocol, members: [], revoked: [] };
  }
  if (saved.protocol !== endpoint.protocol) throw new Error("Tunnel protocol differs from state");
  return saved;
}

function openVpnState(
  endpoints: readonly (TunnelState | OpenVpnState)[],
  endpoint: OpenVpnEndpoint,
): OpenVpnState {
  return (
    endpoints.find(
      (saved): saved is OpenVpnState => saved.protocol === "openvpn" && saved.id === endpoint.id,
    ) ?? { id: endpoint.id, protocol: endpoint.protocol, members: [], revoked: [] }
  );
}

function reconcileTunnel(driver: TunnelDriver, state: TunnelState, live: readonly LivePeer[]) {
  const previous = new Map(live.map((peer) => [peer.publicKey, peer]));
  const revoked = new Set(state.revoked);
  const remaining = live.filter(({ publicKey }) => !revoked.has(publicKey));
  const remove = live
    .filter(({ publicKey }) => revoked.has(publicKey))
    .map(({ publicKey }) => publicKey);
  const upsert = state.members
    .flatMap(({ credentials }) => credentials)
    .filter((peer) => {
      const current = previous.get(peer.publicKey);
      return (
        !credentialConflict(remaining, peer) &&
        (current?.allowedIps.length !== 1 ||
          current.allowedIps[0] !== `${peer.address}/32` ||
          (peer.presharedKey !== undefined && current.presharedKey !== peer.presharedKey))
      );
    });
  return driver.apply(upsert, remove);
}

async function reconcileOpenVpn(
  driver: OpenVpnDriver,
  state: OpenVpnState,
  persist: () => Promise<void>,
) {
  let changed = false;
  let failure: unknown;
  for (const revoked of state.revoked) {
    try {
      if (revoked.disconnectConfirmed && !(await driver.hasReadableRevocation(revoked.serial))) {
        revoked.disconnectConfirmed = false;
        await persist();
      }
      changed = (await driver.ensureRevocations([revoked.serial])) || changed;
      if (revoked.commonName && !revoked.disconnectConfirmed) {
        await driver.kill(revoked.commonName);
        revoked.disconnectConfirmed = true;
        await persist();
        changed = true;
      }
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
  return changed;
}

export function createAgent(
  version: string,
  endpoints: readonly Endpoint[],
  store: StateStore,
  run: RunTunnelCommand,
) {
  const drivers = new Map<string, EndpointDriver>();
  for (const endpoint of endpoints) {
    const protocol = endpoint.protocol;
    drivers.set(
      endpoint.id,
      protocol === "openvpn"
        ? { protocol, endpoint, driver: createOpenVpnDriver(endpoint) }
        : { protocol, endpoint, driver: createTunnelDriver(endpoint, run) },
    );
  }

  function findEndpoint(id: string) {
    const entry = drivers.get(id);
    if (!entry) throw new AgentError("endpoint_unknown");
    return entry;
  }

  async function members(id: string): Promise<AgentMembers> {
    const entry = findEndpoint(id);
    return store.use(async (state) => {
      if (entry.protocol === "openvpn") {
        const saved = openVpnState(state.endpoints, entry.endpoint);
        const clients = await entry.driver.status();
        const withLastSeen = (credential: OpenVpnCredential) => {
          const time = clients.get(credential.commonName);
          return {
            ...credential,
            lastSeenAt: time === undefined ? undefined : new Date(time * 1000).toISOString(),
          };
        };
        return [
          ...saved.members.map(({ account, credentials }) => ({
            account,
            credentials: credentials.map(withLastSeen),
          })),
          ...(saved.unmanaged ?? []).map((credential) => ({
            account: null,
            credentials: [withLastSeen(credential)],
          })),
        ];
      }
      const { endpoint, driver } = entry;
      const saved = tunnelState(state.endpoints, endpoint);
      const accounts = new Map(
        saved.members.flatMap(({ account, credentials }) =>
          credentials.map(({ publicKey }) => [publicKey, account] as const),
        ),
      );
      const result: AgentMembers = [];
      const managed = new Map<string, AgentMembers[number]>();
      for (const peer of await driver.peers()) {
        const account = accounts.get(peer.publicKey);
        const credential = driver.publicPeer(peer);
        if (account === undefined) {
          result.push({ account: null, credentials: [credential] });
          continue;
        }
        let member = managed.get(account);
        if (!member) {
          member = { account, credentials: [] };
          managed.set(account, member);
          result.push(member);
        }
        member.credentials.push(credential);
      }
      return result;
    });
  }

  async function replaceTunnel(
    { endpoint, driver }: Extract<EndpointDriver, { protocol: TunnelEndpoint["protocol"] }>,
    account: string,
    desired: readonly TunnelCredential[],
    preservePublicKeys: readonly string[],
  ): Promise<AgentMutation> {
    return store.use(async (state, persist) => {
      const saved = tunnelState(state.endpoints, endpoint);
      const revoked = new Set(saved.revoked);
      if (desired.some(({ publicKey }) => revoked.has(publicKey))) {
        throw new AgentError("credential_revoked");
      }
      const previous =
        saved.members.find((member) => member.account === account)?.credentials ?? [];
      const others = saved.members.filter((member) => member.account !== account);
      const preserve = new Set(preservePublicKeys);
      if (desired.some(({ publicKey }) => preserve.has(publicKey))) {
        throw new AgentError("invalid_request");
      }
      const requested = [
        ...desired,
        ...previous.filter(({ publicKey }) => preserve.has(publicKey)),
      ];
      const requestedKeys = new Set(requested.map(({ publicKey }) => publicKey));
      const requestedAddresses = new Set(requested.map(({ address }) => address));
      if (requested.length !== requestedKeys.size || requested.length !== requestedAddresses.size) {
        throw new AgentError("invalid_request");
      }
      if (
        others.some(({ credentials }) =>
          credentials.some(
            ({ publicKey, address }) =>
              requestedKeys.has(publicKey) || requestedAddresses.has(address),
          ),
        )
      ) {
        throw new AgentError("credential_in_use");
      }

      const live = await driver.peers();
      for (const { publicKey } of previous) {
        if (!requestedKeys.has(publicKey)) revoked.add(publicKey);
      }
      const remaining = live.filter(({ publicKey }) => !revoked.has(publicKey));
      const previousByKey = new Map(previous.map((peer) => [peer.publicKey, peer]));
      const liveByKey = new Map(remaining.map((peer) => [peer.publicKey, peer]));
      const credentials = requested.map((peer) => {
        const old = previousByKey.get(peer.publicKey);
        const current = liveByKey.get(peer.publicKey);
        // A peer already recorded or live keeps what it has, including no PSK; a new one needs a PSK.
        const presharedKey = peer.presharedKey ?? (old ? old.presharedKey : current?.presharedKey);
        if (presharedKey === undefined && !old && !current) {
          throw new AgentError("preshared_key_required");
        }
        if (
          !old &&
          current &&
          (current.allowedIps.length !== 1 ||
            current.allowedIps[0] !== `${peer.address}/32` ||
            current.presharedKey !== presharedKey)
        ) {
          throw new AgentError("credential_in_use");
        }
        const resolved = {
          publicKey: peer.publicKey,
          address: peer.address,
          ...(presharedKey !== undefined ? { presharedKey } : {}),
        };
        if (credentialConflict(remaining, resolved)) throw new AgentError("credential_in_use");
        return resolved;
      });
      const changed =
        previous.length !== credentials.length ||
        credentials.some((peer) => {
          const old = previousByKey.get(peer.publicKey);
          return old?.address !== peer.address || old.presharedKey !== peer.presharedKey;
        });
      const next = {
        ...saved,
        members: credentials.length ? [...others, { account, credentials }] : others,
        revoked: [...revoked],
      };
      // Persist tombstones before touching the interface, including when a set fails partway.
      if (changed) await persist(withEndpointState(state, next));
      if (await reconcileTunnel(driver, next, live)) {
        await persist(
          withEndpointState(state, { ...next, lastAppliedAt: new Date().toISOString() }),
        );
      }
      return { result: changed ? "changed" : "already" };
    });
  }

  async function replaceOpenVpn(
    { endpoint, driver }: Extract<EndpointDriver, { protocol: "openvpn" }>,
    account: string,
    desired: readonly OpenVpnCredential[],
  ): Promise<AgentMutation> {
    return store.use(async (state, persist) => {
      const saved = openVpnState(state.endpoints, endpoint);
      const requested = new Set(desired.map(({ serial }) => serial));
      if (requested.size !== desired.length) throw new AgentError("invalid_request");
      if (saved.revoked.some(({ serial }) => requested.has(serial))) {
        throw new AgentError("credential_revoked");
      }
      const previous =
        saved.members.find((member) => member.account === account)?.credentials ?? [];
      const previousBySerial = new Map(
        previous.map((credential) => [credential.serial, credential]),
      );
      if (desired.some(({ serial }) => !previousBySerial.has(serial))) {
        await driver.checkDirectory();
      }
      for (const serial of requested) {
        if (await driver.hasRevocation(serial)) throw new AgentError("credential_revoked");
      }

      const others = saved.members.filter((member) => member.account !== account);
      if (
        others.some(({ credentials }) => credentials.some(({ serial }) => requested.has(serial))) ||
        (saved.unmanaged ?? []).some(({ serial }) => requested.has(serial))
      ) {
        throw new AgentError("credential_in_use");
      }
      const credentials = desired.map((credential) => {
        const known = previousBySerial.get(credential.serial);
        return known
          ? {
              ...credential,
              commonName: known.commonName,
              issuer: credential.issuer ?? known.issuer,
            }
          : credential;
      });
      const removed = previous
        .filter(({ serial }) => !requested.has(serial))
        .map(({ serial, commonName }) => ({ serial, commonName }));
      const changed =
        previous.length !== credentials.length ||
        credentials.some((credential) => {
          const known = previousBySerial.get(credential.serial);
          return known?.notAfter !== credential.notAfter || known.issuer !== credential.issuer;
        });
      const next = {
        ...saved,
        members: credentials.length ? [...others, { account, credentials }] : others,
        revoked: [...saved.revoked, ...removed],
      };
      // Keep both the serial and its original CN across an interrupted revoke.
      if (changed) await persist(withEndpointState(state, next));
      if (await reconcileOpenVpn(driver, next, () => persist(withEndpointState(state, next)))) {
        await persist(
          withEndpointState(state, { ...next, lastAppliedAt: new Date().toISOString() }),
        );
      }
      return { result: changed ? "changed" : "already" };
    });
  }

  async function replace(id: string, account: string, body?: unknown): Promise<AgentMutation> {
    const entry = findEndpoint(id);
    if (entry.endpoint.mode === "readOnly") throw new AgentError("read_only");
    if (entry.protocol === "openvpn") {
      if (body === undefined) return replaceOpenVpn(entry, account, []);
      const parsed = agentOpenVpnPutSchema.safeParse(body);
      if (!parsed.success) throw new AgentError("invalid_request");
      return replaceOpenVpn(entry, account, parsed.data.credentials);
    }
    if (body === undefined) return replaceTunnel(entry, account, [], []);
    const parsed = agentTunnelPutSchema.safeParse(body);
    if (!parsed.success) throw new AgentError("invalid_request");
    return replaceTunnel(entry, account, parsed.data.credentials, parsed.data.preservePublicKeys);
  }

  async function reconcileEndpoint(entry: EndpointDriver) {
    const { endpoint } = entry;
    if (endpoint.mode === "readOnly") return;
    await store.use(async (state, persist) => {
      if (entry.protocol === "openvpn") {
        const saved = openVpnState(state.endpoints, entry.endpoint);
        if (
          await reconcileOpenVpn(entry.driver, saved, () =>
            persist(withEndpointState(state, saved)),
          )
        ) {
          await persist(
            withEndpointState(state, { ...saved, lastAppliedAt: new Date().toISOString() }),
          );
        }
        return;
      }
      const { driver } = entry;
      const saved = tunnelState(state.endpoints, entry.endpoint);
      if (saved.members.length === 0 && saved.revoked.length === 0) return;
      if (await reconcileTunnel(driver, saved, await driver.peers())) {
        await persist(
          withEndpointState(state, { ...saved, lastAppliedAt: new Date().toISOString() }),
        );
      }
    });
  }

  async function importOpenVpn(
    id: string,
    input: {
      indexContent: string;
      caPem: string;
      accountsContent?: string;
      revokedContent?: string;
    },
  ): Promise<{ managed: number; unmanaged: number; revoked: number; expired: number }> {
    const entry = findEndpoint(id);
    if (entry.protocol !== "openvpn") {
      throw new Error(`Endpoint "${id}" is not an OpenVPN endpoint`);
    }
    const issuer = parseCaIssuer(input.caPem);
    const parsed = parseIndexTxt(input.indexContent);
    const accounts =
      input.accountsContent === undefined
        ? new Map<string, string>()
        : parseAccountsCsv(input.accountsContent);
    const extraRevoked =
      input.revokedContent === undefined ? [] : parseRevokedSerials(input.revokedContent);
    const validBySerial = new Map(parsed.valid.map((item) => [item.serial, item]));
    const incomingRevoked = new Set([...parsed.revoked, ...extraRevoked]);

    for (const [serial] of accounts) {
      if (incomingRevoked.has(serial)) {
        throw new Error(`Cannot assign revoked OpenVPN serial "${serial}" to an account`);
      }
      if (!validBySerial.has(serial)) {
        throw new Error(`Account mapping references unknown or expired OpenVPN serial "${serial}"`);
      }
    }

    return store.use(async (state, persist) => {
      await entry.driver.checkDirectory();
      const saved = openVpnState(state.endpoints, entry.endpoint);
      const revokedBySerial = new Map(saved.revoked.map((item) => [item.serial, item]));

      for (const cert of parsed.valid) {
        const alreadyRevoked =
          incomingRevoked.has(cert.serial) ||
          revokedBySerial.has(cert.serial) ||
          (await entry.driver.hasRevocation(cert.serial));
        if (alreadyRevoked) {
          if (accounts.has(cert.serial)) {
            throw new Error(`Cannot import revoked OpenVPN serial "${cert.serial}"`);
          }
          incomingRevoked.add(cert.serial);
        }
      }

      const existingOwner = new Map<string, string>();
      for (const member of saved.members) {
        for (const credential of member.credentials) {
          existingOwner.set(credential.serial, member.account);
        }
      }
      for (const serial of incomingRevoked) {
        if (existingOwner.has(serial)) {
          throw new Error(`Cannot revoke managed OpenVPN serial "${serial}" during import`);
        }
      }
      for (const [serial, account] of accounts) {
        const owner = existingOwner.get(serial);
        if (owner !== undefined && owner !== account) {
          throw new Error(`OpenVPN serial "${serial}" is already assigned to another account`);
        }
      }

      const membersByAccount = new Map<string, Map<string, OpenVpnCredential>>();
      for (const member of saved.members) {
        membersByAccount.set(
          member.account,
          new Map(member.credentials.map((credential) => [credential.serial, credential])),
        );
      }
      const managedSerials = new Set(existingOwner.keys());
      let managedCount = 0;
      for (const cert of parsed.valid) {
        if (incomingRevoked.has(cert.serial)) continue;
        const account = accounts.get(cert.serial);
        if (account === undefined) continue;
        let credentials = membersByAccount.get(account);
        if (!credentials) {
          credentials = new Map();
          membersByAccount.set(account, credentials);
        }
        credentials.set(cert.serial, {
          serial: cert.serial,
          commonName: cert.commonName,
          notAfter: cert.notAfter,
          issuer,
        });
        managedSerials.add(cert.serial);
        managedCount += 1;
      }

      const unmanagedBySerial = new Map<string, OpenVpnCredential>();
      for (const credential of saved.unmanaged ?? []) {
        if (
          !managedSerials.has(credential.serial) &&
          !incomingRevoked.has(credential.serial) &&
          !revokedBySerial.has(credential.serial)
        ) {
          unmanagedBySerial.set(credential.serial, credential);
        }
      }
      let unmanagedCount = 0;
      for (const cert of parsed.valid) {
        if (incomingRevoked.has(cert.serial) || managedSerials.has(cert.serial)) continue;
        unmanagedBySerial.set(cert.serial, {
          serial: cert.serial,
          commonName: cert.commonName,
          notAfter: cert.notAfter,
          issuer,
        });
        unmanagedCount += 1;
      }

      const nextRevoked = [...saved.revoked];
      for (const serial of incomingRevoked) {
        if (!revokedBySerial.has(serial)) {
          const record = { serial };
          revokedBySerial.set(serial, record);
          nextRevoked.push(record);
        }
      }

      const next: OpenVpnState = {
        id: saved.id,
        protocol: saved.protocol,
        members: [...membersByAccount.entries()]
          .filter(([, credentials]) => credentials.size > 0)
          .map(([account, credentials]) => ({ account, credentials: [...credentials.values()] })),
        ...(unmanagedBySerial.size > 0 ? { unmanaged: [...unmanagedBySerial.values()] } : {}),
        revoked: nextRevoked,
        ...(saved.lastAppliedAt !== undefined ? { lastAppliedAt: saved.lastAppliedAt } : {}),
      };

      // Persist state before touching revocation markers.
      await persist(withEndpointState(state, next));
      const markers = [...incomingRevoked];
      if (markers.length > 0) {
        await entry.driver.ensureRevocations(markers);
      }
      return {
        managed: managedCount,
        unmanaged: unmanagedCount,
        revoked: markers.length,
        expired: parsed.expired,
      };
    });
  }

  async function importTunnelPeers(
    id: string,
    input: { peersContent: string },
  ): Promise<TunnelPeersImport> {
    const entry = findEndpoint(id);
    if (entry.protocol === "openvpn") {
      throw new Error(`Endpoint "${id}" is not a WireGuard or AmneziaWG endpoint`);
    }
    const accounts = parsePeersCsv(input.peersContent);
    const { endpoint, driver } = entry;
    return store.use(async (state, persist) => {
      const saved = tunnelState(state.endpoints, endpoint);
      const live = await driver.peers();
      const liveByKey = new Map(live.map((peer) => [peer.publicKey, peer]));
      const membersByAccount = new Map<string, Map<string, PrivateCredential>>(
        saved.members.map((member) => [
          member.account,
          new Map(member.credentials.map((credential) => [credential.publicKey, credential])),
        ]),
      );
      const ownerByKey = new Map<string, string>();
      for (const [account, credentials] of membersByAccount) {
        for (const publicKey of credentials.keys()) ownerByKey.set(publicKey, account);
      }

      const rejectedPeers: { publicKey: string; reason: string }[] = [];
      const adopted: (PrivateCredential & { account: string })[] = [];
      for (const [publicKey, account] of accounts) {
        const peer = liveByKey.get(publicKey);
        const owner = ownerByKey.get(publicKey);
        const address = peer && peerIpv4Address(peer.allowedIps);
        if (owner !== undefined && owner !== account) {
          rejectedPeers.push({ publicKey, reason: `already assigned to account "${owner}"` });
        } else if (saved.revoked.includes(publicKey)) {
          rejectedPeers.push({ publicKey, reason: "its public key is revoked" });
        } else if (!peer) {
          rejectedPeers.push({
            publicKey,
            reason: `not present on interface "${endpoint.interface}"`,
          });
        } else if (
          peer.presharedKey === undefined &&
          membersByAccount.get(account)?.get(publicKey)?.presharedKey !== undefined
        ) {
          rejectedPeers.push({
            publicKey,
            reason: "recorded with a preshared key that is missing on the interface",
          });
        } else if (!address) {
          rejectedPeers.push({
            publicKey,
            reason: `allowed-ips must be exactly one IPv4 /32 (got ${
              peer.allowedIps.join(", ") || "none"
            })`,
          });
        } else {
          adopted.push({
            publicKey,
            address,
            ...(peer.presharedKey !== undefined ? { presharedKey: peer.presharedKey } : {}),
            account,
          });
        }
      }

      // ADR-0009: one PSK belongs to one peer among those listed now and every peer
      // recorded in the agent state, on any tunnel endpoint. A peer without a PSK
      // takes part in no PSK comparison.
      const listed = [...accounts.keys()].flatMap((publicKey) => {
        const peer = liveByKey.get(publicKey);
        return peer
          ? [
              {
                publicKey,
                presharedKey: peer.presharedKey,
                address: peerIpv4Address(peer.allowedIps),
              },
            ]
          : [];
      });
      // A listed peer that is no longer live is compared by its recorded values.
      const recordedHere = saved.members
        .flatMap(({ credentials }) => credentials)
        .filter(({ publicKey }) => !accounts.has(publicKey) || !liveByKey.has(publicKey));
      const recordedElsewhere = state.endpoints.flatMap((other) =>
        other.protocol === "openvpn" || other.interface === endpoint.interface
          ? []
          : other.members.flatMap(({ credentials }) => credentials),
      );
      const sharing = (
        peers: readonly { publicKey: string; presharedKey?: string; address?: string }[],
        field: "presharedKey" | "address",
        peer: PrivateCredential,
      ) =>
        peers
          .filter((other) => other.publicKey !== peer.publicKey && other[field] === peer[field])
          .map(({ publicKey }) => publicKey);
      const uniquePsk: typeof adopted = [];
      for (const peer of adopted) {
        const others =
          peer.presharedKey === undefined
            ? []
            : sharing([...recordedElsewhere, ...recordedHere, ...listed], "presharedKey", peer);
        if (others.length > 0) {
          rejectedPeers.push({
            publicKey: peer.publicKey,
            reason: `preshared key is shared with peer ${others.join(", ")}`,
          });
        } else {
          uniquePsk.push(peer);
        }
      }
      for (const peer of uniquePsk) {
        const others = sharing([...recordedHere, ...listed], "address", peer);
        if (others.length > 0) {
          rejectedPeers.push({
            publicKey: peer.publicKey,
            reason: `address ${peer.address} is already used by peer ${others.join(", ")}`,
          });
        }
      }

      let changed = false;
      if (rejectedPeers.length === 0) {
        for (const { account, ...credential } of adopted) {
          let credentials = membersByAccount.get(account);
          if (!credentials) {
            credentials = new Map();
            membersByAccount.set(account, credentials);
          }
          const known = credentials.get(credential.publicKey);
          if (
            !known ||
            known.address !== credential.address ||
            known.presharedKey !== credential.presharedKey
          ) {
            changed = true;
          }
          credentials.set(credential.publicKey, credential);
        }
        if (changed) {
          await persist(
            withEndpointState(state, {
              ...saved,
              members: [...membersByAccount].map(([account, credentials]) => ({
                account,
                credentials: [...credentials.values()],
              })),
            }),
          );
        }
      }
      const managed = new Set(
        [...membersByAccount.values()].flatMap((credentials) => [...credentials.keys()]),
      );
      const managedCount = live.filter(({ publicKey }) => managed.has(publicKey)).length;
      const rejectedKeys = new Set(rejectedPeers.map(({ publicKey }) => publicKey));
      const withoutPskPeers = adopted
        .filter(
          ({ presharedKey, publicKey }) =>
            presharedKey === undefined && !rejectedKeys.has(publicKey),
        )
        .map(({ publicKey }) => publicKey);
      return {
        managed: managedCount,
        unmanaged: live.length - managedCount,
        rejected: rejectedPeers.length,
        withoutPsk: withoutPskPeers.length,
        withoutPskPeers,
        rejectedPeers,
      };
    });
  }

  async function revokeSerial(
    id: string,
    rawSerial: string,
  ): Promise<{ result: "changed" | "already"; serial: string }> {
    const entry = findEndpoint(id);
    if (entry.protocol !== "openvpn") {
      throw new Error(`Endpoint "${id}" is not an OpenVPN endpoint`);
    }
    if (entry.endpoint.mode === "readOnly") {
      throw new Error(
        `Cannot revoke on OpenVPN endpoint "${id}" in readOnly mode: the marker takes effect only once OpenVPN reads the revocation directory`,
      );
    }
    const parsed = openVpnSerialSchema.safeParse(rawSerial);
    if (!parsed.success || BigInt(`0x${parsed.data}`) <= 0n) {
      throw new Error(`Invalid OpenVPN serial "${rawSerial}"`);
    }
    const serial = parsed.data;

    return store.use(async (state, persist) => {
      await entry.driver.checkDirectory();
      const saved = openVpnState(state.endpoints, entry.endpoint);
      if (
        saved.members.some(({ credentials }) =>
          credentials.some((credential) => credential.serial === serial),
        )
      ) {
        throw new Error(
          `Cannot locally revoke managed OpenVPN serial "${serial}"; revoke the device or grant in dopusk instead`,
        );
      }

      const unmanagedEntry = (saved.unmanaged ?? []).find(
        (credential) => credential.serial === serial,
      );
      const nextUnmanaged = (saved.unmanaged ?? []).filter(
        (credential) => credential.serial !== serial,
      );
      const existingRevoked = saved.revoked.find((item) => item.serial === serial);
      const revokedEntry: OpenVpnState["revoked"][number] = existingRevoked
        ? { ...existingRevoked }
        : {
            serial,
            ...(unmanagedEntry !== undefined ? { commonName: unmanagedEntry.commonName } : {}),
          };
      const nextRevoked = existingRevoked
        ? saved.revoked.map((item) => (item.serial === serial ? revokedEntry : item))
        : [...saved.revoked, revokedEntry];

      const next: OpenVpnState = {
        id: saved.id,
        protocol: saved.protocol,
        members: saved.members,
        ...(nextUnmanaged.length > 0 ? { unmanaged: nextUnmanaged } : {}),
        revoked: nextRevoked,
        ...(saved.lastAppliedAt !== undefined ? { lastAppliedAt: saved.lastAppliedAt } : {}),
      };

      let changed = !existingRevoked || unmanagedEntry !== undefined;
      if (changed) {
        await persist(withEndpointState(state, next));
      }
      if (revokedEntry.disconnectConfirmed && !(await entry.driver.hasReadableRevocation(serial))) {
        revokedEntry.disconnectConfirmed = false;
        await persist(withEndpointState(state, next));
      }
      if (await entry.driver.ensureRevocations([serial])) {
        changed = true;
      }
      if (revokedEntry.commonName && !revokedEntry.disconnectConfirmed) {
        await entry.driver.kill(revokedEntry.commonName);
        revokedEntry.disconnectConfirmed = true;
        await persist(withEndpointState(state, next));
        changed = true;
      }
      if (changed) {
        await persist(
          withEndpointState(state, { ...next, lastAppliedAt: new Date().toISOString() }),
        );
      }
      return { result: changed ? "changed" : "already", serial };
    });
  }

  return {
    members,
    replace,
    importOpenVpn,
    importTunnelPeers,
    revokeSerial,
    async info(): Promise<AgentInfo> {
      const state = await store.use(async (saved) => saved);
      const result: AgentInfo["endpoints"] = await Promise.all(
        Array.from(drivers.values(), async (entry) => {
          const { endpoint } = entry;
          const { id, mode } = endpoint;
          const protocol = entry.protocol;
          if (protocol === "openvpn") {
            const { lastAppliedAt } = openVpnState(state.endpoints, entry.endpoint);
            const { server, health } = await entry.driver.info();
            return { id, protocol, mode, server, health: { ...health, lastAppliedAt } };
          }
          const { lastAppliedAt } = tunnelState(state.endpoints, entry.endpoint);
          let server: TunnelServer | null = null;
          try {
            server = await entry.driver.info();
          } catch {
            // Report the other endpoints even when this interface is down.
          }
          return {
            id,
            protocol,
            mode,
            server,
            health: { interface: server ? "ok" : "unavailable", lastAppliedAt },
          };
        }),
      );
      return { version, endpoints: result };
    },
    async restore(name: string) {
      for (const entry of drivers.values()) {
        if (entry.protocol !== "openvpn" && entry.endpoint.interface === name) {
          await reconcileEndpoint(entry);
          return;
        }
      }
      throw new AgentError("endpoint_unknown");
    },
    async reconcileAll(onFailure: () => void) {
      for (const entry of drivers.values()) {
        try {
          await reconcileEndpoint(entry);
        } catch {
          onFailure();
        }
      }
    },
  };
}

export type Agent = ReturnType<typeof createAgent>;
