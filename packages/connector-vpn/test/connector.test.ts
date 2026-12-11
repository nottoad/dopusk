import { expect, spyOn, test } from "bun:test";
import { generateKeyPairSync, X509Certificate } from "node:crypto";
import { ConnectorError, ConnectorSecretRejectedError } from "@dopusk/connector-kit";
import { createOpenVpnCa, createVpnConnector } from "../src/index";
import { MAX_VPN_DEVICE_ID_LENGTH } from "../src/schema";
import { vpnConnectorContext } from "../testing/index";

function selfSignedLeafCert(): string {
  const { exitCode, stdout } = Bun.spawnSync([
    "openssl",
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:secp384r1",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=gateway.example.test",
    "-addext",
    "basicConstraints=critical,CA:FALSE",
    "-addext",
    "keyUsage=digitalSignature",
    "-keyout",
    "/dev/null",
  ]);
  if (exitCode !== 0) throw new Error("Unable to create leaf certificate fixture");
  return stdout.toString();
}

test("builds OpenVPN CA signer on connector creation and validates required secrets", () => {
  const now = new Date();
  const ca = createOpenVpnCa({ commonName: "Fixture OpenVPN CA", now });
  const otherCa = createOpenVpnCa({ commonName: "Other OpenVPN CA", now });
  const passphrase = "fixture-passphrase";
  const caKeyPem = ca.privateKey
    .export({ format: "pem", type: "pkcs8", cipher: "aes-256-cbc", passphrase })
    .toString();
  const agentPin = selfSignedLeafCert();
  const clientTlsContext = { cert: agentPin, key: "client-key" };

  const endpoints = {
    ovpn: {
      protocol: "openvpn" as const,
      caCertificate: ca.certificate,
      publicAddress: "vpn.example.test:1194",
      proto: "udp" as const,
      controlChannel: "tls-crypt" as const,
      certLifetimeDays: 90,
      maxDevicesPerPerson: 3,
      clientOptions: [],
    },
  };

  expect(() =>
    createVpnConnector(
      vpnConnectorContext("https://gateway.example.test", agentPin, clientTlsContext, endpoints, {
        openvpnCaKeyEnv: caKeyPem,
        openvpnCaKeyPassphraseEnv: passphrase,
      }),
    ),
  ).toThrow(ConnectorSecretRejectedError);

  expect(() =>
    createVpnConnector(
      vpnConnectorContext("https://gateway.example.test", agentPin, clientTlsContext, endpoints, {
        openvpnTlsCryptKeyEnv: "tls-crypt-fixture",
      }),
    ),
  ).toThrow(ConnectorSecretRejectedError);

  expect(() =>
    createVpnConnector(
      vpnConnectorContext("https://gateway.example.test", agentPin, clientTlsContext, endpoints, {
        openvpnCaKeyEnv: otherCa.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
        openvpnTlsCryptKeyEnv: "tls-crypt-fixture",
      }),
    ),
  ).toThrow(ConnectorSecretRejectedError);

  expect(() =>
    createVpnConnector(
      vpnConnectorContext(
        "https://gateway.example.test",
        agentPin,
        clientTlsContext,
        {
          ovpn: {
            ...endpoints.ovpn,
            caCertificate: agentPin,
          },
        },
        {
          openvpnCaKeyEnv: caKeyPem,
          openvpnCaKeyPassphraseEnv: passphrase,
          openvpnTlsCryptKeyEnv: "tls-crypt-fixture",
        },
      ),
    ),
  ).toThrow(ConnectorSecretRejectedError);

  const connector = createVpnConnector(
    vpnConnectorContext("https://gateway.example.test", agentPin, clientTlsContext, endpoints, {
      openvpnCaKeyEnv: caKeyPem,
      openvpnCaKeyPassphraseEnv: passphrase,
      openvpnTlsCryptKeyEnv: "tls-crypt-fixture",
    }),
  );
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
  const spki = publicKey.export({ format: "der", type: "spki" });
  const issued = connector.issueOpenVpnCertificate({
    endpoint: "ovpn",
    commonName: "alice.42",
    publicKey: spki,
    now,
    days: 90,
  });
  expect(issued.controlChannelKey).toBe("tls-crypt-fixture");
  expect(connector.openVpnControlChannelKey("ovpn")).toBe("tls-crypt-fixture");
  expect(() => connector.openVpnControlChannelKey("missing")).toThrow(ConnectorError);
  const cert = new X509Certificate(issued.certificate);
  expect(cert.verify(new X509Certificate(ca.certificate).publicKey)).toBe(true);
  expect(cert.subject).toBe("CN=alice.42");

  const maxId = "9".repeat(MAX_VPN_DEVICE_ID_LENGTH);
  const boundaryCn = `${"a".repeat(44)}.${maxId}`;
  const boundaryIssued = connector.issueOpenVpnCertificate({
    endpoint: "ovpn",
    commonName: boundaryCn,
    publicKey: spki,
    now,
    days: 90,
  });
  expect(new X509Certificate(boundaryIssued.certificate).subject).toBe(`CN=${boundaryCn}`);

  for (const rejectedCn of ["alice:engineering.1", `${"a".repeat(45)}.${maxId}`]) {
    expect(() =>
      connector.issueOpenVpnCertificate({
        endpoint: "ovpn",
        commonName: rejectedCn,
        publicKey: spki,
        now,
        days: 90,
      }),
    ).toThrow(ConnectorError);
  }
});

test("keeps the agent's read-only refusal apart from its other refusals on revoke", async () => {
  const pin = selfSignedLeafCert();
  const connector = createVpnConnector(
    vpnConnectorContext("https://gateway.example.test", pin, { cert: pin, key: "client-key" }),
  );
  const info = {
    version: "2026.1.1",
    endpoints: [
      {
        id: "wg",
        protocol: "wireguard",
        mode: "readOnly",
        server: null,
        health: { interface: "ok" },
      },
    ],
  };
  let refusal = { status: 403, code: "read_only" };
  const agent = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (_url: string | URL | Request, init?: RequestInit) =>
        init?.method === "DELETE"
          ? Response.json({ code: refusal.code }, { status: refusal.status })
          : Response.json(info),
      { preconnect: () => {} },
    ),
  );
  try {
    const revoke = () => connector.revoke({ externalId: "alice" }, { object: "wg" });
    await expect(revoke()).rejects.toMatchObject({
      kind: "permanent",
      reason: "system_denied",
      detail: "read_only",
    });
    refusal = { status: 409, code: "credential_in_use" };
    await expect(revoke()).rejects.toMatchObject({
      reason: "system_denied",
      detail: "other_refusal",
    });
  } finally {
    agent.mockRestore();
  }
});
