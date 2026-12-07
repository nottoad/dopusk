import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { parseCertificateBundle } from "../src/certificate-bundle";
import {
  createVpnConnectorSchema,
  isValidOpenVpnAccount,
  openVpnPublicKeySchema,
  vpnConnectionSchema,
  vpnProfileEndpointSchema,
  vpnProfileSnapshotSchema,
} from "../src/schema";

const beginMarker = "-----BEGIN CERTIFICATE-----";
const certificate = "-----BEGIN CERTIFICATE-----\nZml4dHVyZQ==\n-----END CERTIFICATE-----";
const connection = {
  agentUrl: "https://gateway.example.com",
  agentServerCertificates: certificate,
  agentClientCertificate: certificate,
  endpoints: { wg: { protocol: "wireguard" } },
};

function certificateWithBody(body: string): string {
  return `-----BEGIN CERTIFICATE-----${body}-----END CERTIFICATE-----`;
}

test.each([
  ["one certificate", certificate, certificate],
  ["adjacent certificates", certificate.repeat(2), certificate.repeat(2)],
  [
    "outer and inter-certificate whitespace",
    `\u00a0 ${certificate}\r\n\t${certificate} \r\n`,
    `${certificate}\r\n\t${certificate}`,
  ],
  ["body whitespace and CRLF", certificateWithBody("\r\n Zml4\t\r\ndHVyZQ== \r\n"), true],
  ["whitespace-only body", certificateWithBody(" \t"), true],
  ["empty bundle", " \r\n", false],
  ["missing initial body whitespace", certificateWithBody("Zml4dHVyZQ==\n"), false],
  ["only one body character", certificateWithBody("\n"), false],
  ["invalid body character", certificateWithBody("\nZml4:dHVyZQ==\n"), false],
  ["missing end marker", "-----BEGIN CERTIFICATE-----\nZml4dHVyZQ==\n", false],
  ["text between certificates", `${certificate}\ntext\n${certificate}`, false],
  ["trailing text", `${certificate}\ntext`, false],
] as const)("validates agent certificate bundles with %s", (_label, bundle, expected) => {
  const parsed = vpnConnectionSchema.safeParse({ ...connection, agentServerCertificates: bundle });
  if (typeof expected === "string") {
    expect(parsed.data?.agentServerCertificates).toBe(expected);
  } else {
    expect(parsed.success).toBe(expected);
  }
});

test.each([
  ["one block", certificate, true],
  ["whitespace around one block", `\u00a0 ${certificate}\r\n\t`, true],
  ["whitespace-only body", certificateWithBody("\r\n\t"), true],
  ["adjacent blocks", certificate.repeat(2), false],
  ["whitespace between two blocks", `${certificate}\r\n\t${certificate}`, false],
  ["empty body", certificateWithBody(""), false],
  ["only one body character", certificateWithBody("\n"), false],
  ["invalid body character", certificateWithBody("\nZml4:dHVyZQ==\n"), false],
] as const)("validates single client and OpenVPN CA certificates with %s", (_label, pem, valid) => {
  const parsed = vpnConnectionSchema.safeParse({
    ...connection,
    agentClientCertificate: pem,
  });
  expect(parsed.data?.agentClientCertificate).toBe(valid ? pem.trim() : undefined);

  const openVpn = vpnConnectionSchema.safeParse({
    ...connection,
    endpoints: { ovpn: { protocol: "openvpn", caCertificate: pem } },
  });
  const endpoint = openVpn.data?.endpoints.ovpn;
  expect(endpoint?.protocol === "openvpn" ? endpoint.caCertificate : undefined).toBe(
    valid ? pem.trim() : undefined,
  );
});

test("requires OpenVPN secrets only for connections with an OpenVPN endpoint", () => {
  expect(createVpnConnectorSchema(connection).secretKeys).toEqual(["agentClientKeyEnv"]);
  const schema = createVpnConnectorSchema({
    ...connection,
    endpoints: {
      ...connection.endpoints,
      ovpn: { protocol: "openvpn", caCertificate: certificate },
    },
  });
  expect(schema.secretKeys).toEqual([
    "agentClientKeyEnv",
    "openvpnCaKeyEnv",
    "openvpnTlsCryptKeyEnv",
  ]);
  expect(schema.optionalSecretKeys).toEqual(["openvpnCaKeyPassphraseEnv"]);
});

test.each([
  "http://gateway.example.com",
  "https://gateway.example.com/api",
  "https://gateway.example.com/?arg=1",
])("refuses a non-HTTPS-origin agent URL: %s", (agentUrl) => {
  expect(vpnConnectionSchema.safeParse({ ...connection, agentUrl }).success).toBe(false);
});

test("rejects a malformed single certificate with many tabs in linear time", () => {
  const pem = `${beginMarker} ${"\t".repeat(60_000)}x`;
  const started = performance.now();
  const result = vpnConnectionSchema.shape.agentClientCertificate.safeParse(pem);
  const elapsed = performance.now() - started;
  expect(result.success).toBe(false);
  expect(elapsed).toBeLessThan(200);
}, 60_000);

test("rejects a malformed certificate bundle with many tabs in linear time", () => {
  const bundle = `${beginMarker} ${"\t".repeat(80_000)}x`;
  const started = performance.now();
  const result = vpnConnectionSchema.shape.agentServerCertificates.safeParse(bundle);
  const elapsed = performance.now() - started;
  expect(result.success).toBe(false);
  expect(elapsed).toBeLessThan(200);
}, 60_000);

test("returns undefined for repeated unclosed PEM headers in linear time", () => {
  const bundle = beginMarker.repeat(15_000);
  const started = performance.now();
  const result = parseCertificateBundle(bundle);
  const elapsed = performance.now() - started;
  expect(result).toBeUndefined();
  expect(elapsed).toBeLessThan(200);
}, 60_000);

test("validates OpenVPN profile endpoint options, defaults, and disallowed directives", () => {
  const parsed = vpnProfileEndpointSchema.parse({
    protocol: "openvpn",
    caCertificate: certificate,
    publicAddress: "vpn.example.com:1194",
    proto: "udp",
    serverName: "vpn-server.example.com",
    clientOptions: ["persist-key", "tls-groups X25519MLKEM768:X25519", "data-ciphers AES-256-GCM"],
    controlChannel: "tls-auth",
    certLifetimeDays: 180,
    maxDevicesPerPerson: 5,
  });
  expect(parsed).toMatchObject({
    protocol: "openvpn",
    publicAddress: "vpn.example.com:1194",
    proto: "udp",
    serverName: "vpn-server.example.com",
    controlChannel: "tls-auth",
    certLifetimeDays: 180,
    maxDevicesPerPerson: 5,
  });

  const defaults = vpnProfileEndpointSchema.parse({
    protocol: "openvpn",
    caCertificate: certificate,
    publicAddress: "vpn.example.com:1194",
  });
  expect(defaults).toMatchObject({
    proto: "udp",
    maxDevicesPerPerson: 3,
    certLifetimeDays: 365,
    clientOptions: [],
    controlChannel: "tls-crypt",
  });

  expect(
    vpnProfileEndpointSchema.safeParse({ protocol: "openvpn", caCertificate: certificate }).success,
  ).toBe(false);

  for (const forbidden of [
    "up /bin/sh",
    "down /bin/sh",
    "script-security 2",
    "plugin /usr/lib/evil.so",
    "management 127.0.0.1 7505",
    "fragment 1400",
    "persist-key\nup /bin/sh",
    "<ca>",
    "remote evil.example.com 1194",
  ]) {
    expect(
      vpnConnectionSchema.safeParse({
        ...connection,
        endpoints: {
          ovpn: {
            protocol: "openvpn",
            caCertificate: certificate,
            publicAddress: "vpn.example.com:1194",
            clientOptions: [forbidden],
          },
        },
      }).success,
    ).toBe(false);
  }
});

test("distinguishes WireGuard, AmneziaWG, and OpenVPN profile snapshots", () => {
  expect(
    vpnProfileSnapshotSchema.safeParse({
      protocol: "openvpn",
      mode: "enforce",
      server: { serverCa: certificate },
      health: { revocationDir: "ok", management: "ok" },
    }).success,
  ).toBe(true);
  expect(
    vpnProfileSnapshotSchema.safeParse({
      protocol: "openvpn",
      server: { serverCa: "not-a-pem" },
    }).success,
  ).toBe(false);
  expect(
    vpnProfileSnapshotSchema.safeParse({
      protocol: "wireguard",
      server: { publicKey: `${"A".repeat(42)}E=`, listenPort: 51820 },
    }).success,
  ).toBe(true);
});

test.each([
  ["valid short login", "alice", true],
  ["valid login with dot", "alice.smith", true],
  ["exact 44-char ASCII boundary (64 with max 19-digit id)", "a".repeat(44), true],
  ["44-char 2-byte UTF-8 within 127 bytes", "я".repeat(44), true],
  ["35-char 3-byte UTF-8 within 127 bytes", "あ".repeat(35), true],
  ["colon disallowed by OpenVPN CN schema", "alice:engineering", false],
  ["45-char ASCII exceeds 64 with max 19-digit id", "a".repeat(45), false],
  ["63-char ASCII exceeds 64 with any id", "a".repeat(63), false],
  ["36-char 3-byte UTF-8 hits 128-byte CN limit", "あ".repeat(36), false],
  ["leading space", " alice", false],
  ["dot segment", ".", false],
  ["double-dot segment", "..", false],
  ["control char", "alice\n", false],
] as const)("validates OpenVPN account compatibility: %s", (_label, account, expected) => {
  expect(isValidOpenVpnAccount(account)).toBe(expected);
});

test("validates OpenVPN P-384 SPKI DER prefix and length", () => {
  const p384 = generateKeyPairSync("ec", { namedCurve: "secp384r1" }).publicKey.export({
    format: "der",
    type: "spki",
  });
  const p256 = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey.export({
    format: "der",
    type: "spki",
  });
  const alteredPrefix = Buffer.from(p384);
  alteredPrefix[0] = 0x31;

  expect(openVpnPublicKeySchema.safeParse(p384.toString("base64")).success).toBe(true);
  expect(openVpnPublicKeySchema.safeParse(p256.toString("base64")).success).toBe(false);
  expect(openVpnPublicKeySchema.safeParse(alteredPrefix.toString("base64")).success).toBe(false);
  expect(openVpnPublicKeySchema.safeParse(Buffer.alloc(32, 5).toString("base64")).success).toBe(
    false,
  );
  expect(
    openVpnPublicKeySchema.safeParse(Buffer.concat([p384, Buffer.of(0)]).toString("base64"))
      .success,
  ).toBe(false);
});
