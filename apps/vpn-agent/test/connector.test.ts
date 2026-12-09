import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync, X509Certificate } from "node:crypto";
import { statSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runConnectorContract } from "@dopusk/connector-kit/testing";
import { createOpenVpnCa, createVpnConnector } from "@dopusk/connector-vpn";
import {
  type AgentInfo,
  isValidOpenVpnAccount,
  MAX_VPN_DEVICE_ID_LENGTH,
} from "@dopusk/connector-vpn/schema";
import { vpnConnectorContext } from "@dopusk/connector-vpn/testing";
import { createAgent } from "../src/agent";
import { createAgentServer } from "../src/server";
import { createStateStore } from "../src/state";
import { certificate, fixture, legacyPeer, listen, peer, stop } from "./fixture";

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

test("keeps a legacy peer without a PSK and refuses a new device without one", async () => {
  const { f, url } = await setup();
  const connector = createVpnConnector(vpnConnectorContext(url, gateway.cert, client));
  const protocol = "wireguard" as const;
  const legacy = { ...legacyPeer(f, "192.0.2.10"), id: "legacy", protocol };
  await f.agent.importTunnelPeers("wg", {
    peersContent: `${account.externalId},${legacy.publicKey}\n`,
  });

  expect(await connector.grant(account, ref, { devices: [legacy] })).toEqual({
    result: "already",
  });
  expect(f.peers.get(legacy.publicKey)?.presharedKey).toBeUndefined();
  const members = await connector.listMembers(ref.object);
  expect(members).toEqual([
    {
      account: { ...account, login: account.externalId },
      attrs: { devices: [{ publicKey: legacy.publicKey, address: legacy.address, hasPsk: false }] },
    },
  ]);

  const withoutPsk = { ...peer("192.0.2.11"), id: "new", protocol, presharedKey: undefined };
  await expect(
    connector.grant(account, ref, { devices: [legacy, withoutPsk] }),
  ).rejects.toMatchObject({ kind: "permanent", reason: "system_denied" });
  expect(f.peers.has(withoutPsk.publicKey)).toBe(false);

  const issued = { ...peer("192.0.2.11"), id: "issued", protocol };
  expect(await connector.grant(account, ref, { devices: [legacy, issued] })).toEqual({
    result: "changed",
  });
  expect(f.peers.get(issued.publicKey)?.presharedKey === issued.presharedKey).toBe(true);
  expect(f.peers.get(legacy.publicKey)?.presharedKey).toBeUndefined();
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

test("enforces OpenVPN CN colon and length boundaries and revokes through the real agent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ovpn-connector-test-"));
  const revocationDir = join(dir, "revoked");
  const managementPath = join(dir, "management");
  const serverCaFile = join(dir, "server-ca.pem");
  const stateFile = join(dir, "state.json");
  await mkdir(revocationDir);
  await writeFile(serverCaFile, gateway.cert);

  const killed: string[] = [];
  const management = createServer((socket) => {
    socket.setEncoding("utf8");
    socket.write(">INFO:OpenVPN Management Interface Version 5\r\n");
    let input = "";
    socket.on("data", (chunk: string) => {
      input += chunk;
      const newline = input.indexOf("\n");
      if (newline < 0) return;
      const command = input.slice(0, newline);
      input = input.slice(newline + 1);
      if (command === "status 3") {
        socket.write(
          "TITLE\tOpenVPN\r\nHEADER\tCLIENT_LIST\tCommon Name\tConnected Since (time_t)\r\nEND\r\n",
        );
        return;
      }
      if (command.startsWith("kill ")) {
        const name: string = JSON.parse(command.slice(5));
        killed.push(name);
        socket.write(`ERROR: common name '${name}' not found\r\n`);
      }
    });
  });
  await new Promise<void>((resolve, reject) => {
    management.once("error", reject);
    management.listen(managementPath, resolve);
  });
  cleanups.push(async () => {
    await new Promise<void>((resolve) => management.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });

  const agent = createAgent(
    "0.0.0",
    [
      {
        id: "ovpn",
        protocol: "openvpn",
        mode: "enforce",
        revocationDir,
        management: managementPath,
        serverCaFile,
      },
    ],
    createStateStore(stateFile),
    async () => {
      throw new Error("Unexpected tunnel command");
    },
  );
  const server = createAgentServer(agent, { ...gateway, trustedClients: client.cert }, () => {});
  const url = await listen(server);
  cleanups.push(() => stop(server));

  const now = new Date();
  const ovpnCa = createOpenVpnCa({ commonName: "Fixture OpenVPN CA", now });
  const connector = createVpnConnector(
    vpnConnectorContext(
      url,
      gateway.cert,
      client,
      {
        ovpn: {
          protocol: "openvpn",
          caCertificate: ovpnCa.certificate,
          publicAddress: "vpn.example.test:1194",
          proto: "udp",
          controlChannel: "tls-crypt",
          certLifetimeDays: 30,
          maxDevicesPerPerson: 3,
          clientOptions: [],
        },
      },
      {
        openvpnCaKeyEnv: ovpnCa.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
        openvpnTlsCryptKeyEnv: "fixture-tls-crypt-key",
      },
    ),
  );
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
  const spki = publicKey.export({ format: "der", type: "spki" });
  const maxId = "9".repeat(MAX_VPN_DEVICE_ID_LENGTH);
  const maxAccount = "a".repeat(44);
  const maxCn = `${maxAccount}.${maxId}`;
  expect(maxCn.length).toBe(64);
  expect(isValidOpenVpnAccount(maxAccount)).toBe(true);

  const issued = connector.issueOpenVpnCertificate({
    endpoint: "ovpn",
    commonName: maxCn,
    publicKey: spki,
    now,
    days: 30,
  });
  expect(new X509Certificate(issued.certificate).subject).toBe(`CN=${maxCn}`);

  const device = {
    id: maxId,
    protocol: "openvpn" as const,
    certificate: { serial: issued.serial, notAfter: issued.notAfter },
  };
  expect(
    await connector.grant({ externalId: maxAccount }, { object: "ovpn" }, { devices: [device] }),
  ).toEqual({ result: "changed" });
  expect(await connector.listMembers("ovpn")).toEqual([
    {
      account: { externalId: maxAccount, login: maxAccount },
      attrs: {
        devices: [
          {
            serial: issued.serial,
            commonName: maxCn,
            notAfter: issued.notAfter.toISOString(),
          },
        ],
      },
    },
  ]);

  expect(await connector.revoke({ externalId: maxAccount }, { object: "ovpn" })).toEqual({
    result: "changed",
  });
  expect(await connector.revoke({ externalId: maxAccount }, { object: "ovpn" })).toEqual({
    result: "already",
  });
  const marker = join(revocationDir, BigInt(`0x${issued.serial}`).toString(10));
  expect(statSync(marker).isFile()).toBe(true);
  expect(killed).toEqual([maxCn]);
  await expect(
    connector.grant({ externalId: maxAccount }, { object: "ovpn" }, { devices: [device] }),
  ).rejects.toMatchObject({ kind: "permanent", reason: "system_denied" });

  for (const [badAccount, badId] of [
    ["alice:engineering", "1"],
    ["a".repeat(45), maxId],
    ["a".repeat(63), "1"],
  ] as const) {
    expect(isValidOpenVpnAccount(badAccount)).toBe(false);
    expect(
      await connector.grant({ externalId: badAccount }, { object: "ovpn" }, { devices: [] }),
    ).toEqual({ result: "already" });
    expect(() =>
      connector.issueOpenVpnCertificate({
        endpoint: "ovpn",
        commonName: `${badAccount}.${badId}`,
        publicKey: spki,
        now,
        days: 30,
      }),
    ).toThrow(/common name/i);
  }
  await expect(
    connector.grant({ externalId: "alice:engineering" }, { object: "ovpn" }, { devices: [device] }),
  ).rejects.toMatchObject({ kind: "permanent", reason: "system_denied" });
});
