import {
  type AgentErrorCode,
  type AgentInfo,
  type AgentMembers,
  type AgentMutation,
  agentOpenVpnPutSchema,
  agentTunnelPutSchema,
  type OpenVpnCredential,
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
  type OpenVpnState,
  type PrivateCredential,
  type StateStore,
  type TunnelState,
  withEndpointState,
} from "./state";

type EndpointDriver =
  | { protocol: "openvpn"; endpoint: OpenVpnEndpoint; driver: OpenVpnDriver }
  | { protocol: TunnelEndpoint["protocol"]; endpoint: TunnelEndpoint; driver: TunnelDriver };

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
          current.presharedKey !== peer.presharedKey)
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
        return saved.members.map(({ account, credentials }) => ({
          account,
          credentials: credentials.map((credential) => {
            const time = clients.get(credential.commonName);
            return {
              ...credential,
              lastSeenAt: time === undefined ? undefined : new Date(time * 1000).toISOString(),
            };
          }),
        }));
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
        const presharedKey = peer.presharedKey ?? old?.presharedKey ?? current?.presharedKey;
        if (!presharedKey) throw new AgentError("preshared_key_required");
        if (
          !old &&
          current &&
          (current.allowedIps.length !== 1 ||
            current.allowedIps[0] !== `${peer.address}/32` ||
            current.presharedKey !== presharedKey)
        ) {
          throw new AgentError("credential_in_use");
        }
        const resolved = { ...peer, presharedKey };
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
        others.some(({ credentials }) => credentials.some(({ serial }) => requested.has(serial)))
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

  return {
    members,
    replace,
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
