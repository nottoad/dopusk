import { afterEach, expect, test } from "bun:test";
import { runConnectorContract } from "@dopusk/connector-kit/testing";
import { createOpenVpnCa, createVpnConnector } from "@dopusk/connector-vpn";
import type { AgentInfo } from "@dopusk/connector-vpn/schema";
import { vpnConnectorContext } from "@dopusk/connector-vpn/testing";
import { createAgentServer } from "../src/server";
import { certificate, fixture, listen, peer, stop } from "./fixture";

const gateway = certificate("gateway");
const client = certificate("client");
const unrelated = certificate("unrelated");
const ref = { object: "wg" };
const account = { externalId: "participant@example.com" };
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(info?: () => Promise<AgentInfo>) {
  const f = await fixture();
  cleanups.push(f.close);
  const server = createAgentServer(
    info ? { ...f.agent, info } : f.agent,
    { ...gateway, trustedClients: client.cert },
    () => {},
  );
  const url = await listen(server);
  cleanups.push(() => stop(server));
  return { f, server, url };
}

runConnectorContract(
  async () => {
    const { url } = await setup();
    const connector = createVpnConnector(vpnConnectorContext(url, gateway.cert, client));
    const devices = [{ id: "fixture-device", protocol: "wireguard" as const, ...peer() }];
    return {
      connector: {
        ...connector,
        grant: (account, ref, options) => connector.grant(account, ref, { ...options, devices }),
      },
      ref,
      account,
      missingRef: { object: "not-configured" },
      missingAccount: { externalId: "" },
    };
  },
  { paginated: false, unlistedObjectReason: "group_missing" },
);

test("refuses a gateway outside the server pin bundle", async () => {
  const { f, url } = await setup();
  const connector = createVpnConnector(vpnConnectorContext(url, unrelated.cert, client));
  await expect(connector.listObjects()).rejects.toMatchObject({
    kind: "permanent",
    reason: "system_denied",
  });
  expect(f.calls).toEqual([]);
});

test("treats a closed agent listener as retryable", async () => {
  const { server, url } = await setup();
  await stop(server);
  const connector = createVpnConnector(vpnConnectorContext(url, gateway.cert, client));
  await expect(connector.listObjects()).rejects.toMatchObject({
    kind: "retryable",
    reason: "system_unavailable",
  });
});

test("exposes VPN health warnings and reports the gateway version", async () => {
  const { url } = await setup(async () => ({
    version: "2026.12.1",
    endpoints: [
      {
        id: "ovpn",
        protocol: "openvpn",
        mode: "readOnly",
        server: null,
        health: { revocationDir: "missing", management: "unavailable" },
      },
    ],
  }));
  const ovpnCa = createOpenVpnCa({ commonName: "Fixture OpenVPN CA", now: new Date() });
  const connector = createVpnConnector(
    vpnConnectorContext(
      url,
      gateway.cert,
      client,
      {
        wg: { protocol: "wireguard" },
        ovpn: { protocol: "openvpn", caCertificate: ovpnCa.certificate },
      },
      {
        openvpnCaKeyEnv: ovpnCa.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
        openvpnTlsCryptKeyEnv: "fixture-tls-crypt-key",
      },
    ),
    "2026.12.3",
  );
  expect(await connector.check()).toEqual({
    reachable: true,
    missingPermissions: [],
    warnings: [
      "vpn_endpoint_missing",
      "vpn_endpoint_read_only",
      "vpn_revocation_dir_missing",
      "vpn_management_unavailable",
      "vpn_agent_version_mismatch",
    ],
    version: "2026.12.1",
  });
});

test("keeps installed PSKs, exposes only public attributes, and rejects revoked credentials", async () => {
  const { f, url } = await setup();
  const connector = createVpnConnector(vpnConnectorContext(url, gateway.cert, client));
  const device = { ...peer(), id: "fixture-device", protocol: "wireguard" as const };
  const { presharedKey, ...publicDevice } = device;
  expect(await connector.grant(account, ref, { devices: [device] })).toEqual({ result: "changed" });
  expect(await connector.grant(account, ref, { devices: [publicDevice] })).toEqual({
    result: "already",
  });
  expect(f.peers.get(device.publicKey)?.presharedKey === presharedKey).toBe(true);
  const members = await connector.listMembers(ref.object);
  expect(JSON.stringify(members).includes(presharedKey)).toBe(false);
  expect(members).toEqual([
    {
      account: { ...account, login: account.externalId },
      attrs: { devices: [{ publicKey: device.publicKey, address: device.address, hasPsk: true }] },
    },
  ]);
  expect(await connector.revoke(account, ref)).toEqual({ result: "changed" });
  await expect(connector.grant(account, ref, { devices: [device] })).rejects.toMatchObject({
    kind: "permanent",
    reason: "system_denied",
  });
});

test("preserves reserved installed peers while skipping reservations without a peer", async () => {
  const { f, url } = await setup();
  const connector = createVpnConnector(vpnConnectorContext(url, gateway.cert, client));
  const otherAccount = { externalId: "another@example.com" };
  const protocol = "wireguard" as const;
  const installed = { ...peer(), id: "installed", protocol };
  const obsolete = { ...peer("192.0.2.11"), id: "obsolete", protocol };
  const unrelatedDevice = { ...peer("192.0.2.12"), id: "unrelated", protocol };
  const unknown = { ...peer("192.0.2.13"), id: "unknown", protocol };
  await connector.grant(account, ref, { devices: [installed, obsolete] });
  await connector.grant(otherAccount, ref, { devices: [unrelatedDevice] });

  const preserve = [installed, unrelatedDevice, unknown].map(({ id, publicKey, address }) => ({
    id,
    protocol,
    publicKey,
    address,
    reserved: true as const,
  }));
  expect(await connector.grant(account, ref, { devices: preserve })).toEqual({ result: "changed" });
  expect([...f.peers.keys()].sort()).toEqual(
    [installed.publicKey, unrelatedDevice.publicKey].sort(),
  );
  expect(f.peers.get(installed.publicKey)?.presharedKey === installed.presharedKey).toBe(true);
  const members = await connector.listMembers(ref.object);
  expect(
    members.find((member) => member.account.externalId === account.externalId)?.attrs.devices,
  ).toEqual([{ publicKey: installed.publicKey, address: installed.address, hasPsk: true }]);

  const rotatedPsk = peer().presharedKey;
  expect(
    await connector.grant(account, ref, {
      devices: [{ ...installed, presharedKey: rotatedPsk }],
    }),
  ).toEqual({ result: "changed" });
  expect(f.peers.get(installed.publicKey)?.presharedKey === rotatedPsk).toBe(true);

  await connector.revoke(account, ref);
  expect(await connector.grant(account, ref, { devices: preserve })).toEqual({ result: "already" });
  expect([...f.peers.keys()]).toEqual([unrelatedDevice.publicKey]);
});
