import { expect, test } from "bun:test";
import { loadConfig, systemClock } from "@dopusk/config";
import { createKysely, createServicePool } from "@dopusk/db";
import { createWorker } from "../src";

test("refuses to create a worker for an OpenVPN endpoint without a CA key reference", async () => {
  const certificate = "-----BEGIN CERTIFICATE-----\nZml4dHVyZQ==\n-----END CERTIFICATE-----";
  const dbUrl = "postgres://localhost/dopusk";
  const config = loadConfig(
    {
      DOPUSK_DATABASE_URL: dbUrl,
      VPN_AGENT_KEY: "test fixture",
      VPN_TLS_CRYPT: "test fixture",
    },
    {
      profile: "worker",
      yaml: JSON.stringify({
        app: { baseUrl: "https://dopusk.example.com" },
        auth: {
          providers: [
            {
              id: "keycloak",
              name: "Keycloak",
              type: "oidc",
              issuer: "https://idp.example.com/realms/main",
              clientId: "dopusk",
              clientSecretEnv: "DOPUSK_OIDC_CLIENT_SECRET",
            },
          ],
          identitySystem: "identity",
        },
        systems: [
          {
            code: "identity",
            name: "Identity",
            type: "keycloak",
            connection: { baseUrl: "https://idp.example.com", realm: "main", clientId: "worker" },
            secrets: { clientSecretEnv: "VPN_AGENT_KEY" },
          },
          {
            code: "gateway",
            name: "Gateway",
            type: "vpn",
            connection: {
              agentUrl: "https://gateway.example.com",
              agentServerCertificates: certificate,
              agentClientCertificate: certificate,
              endpoints: { ovpn: { protocol: "openvpn", caCertificate: certificate } },
            },
            secrets: { agentClientKeyEnv: "VPN_AGENT_KEY", openvpnTlsCryptKeyEnv: "VPN_TLS_CRYPT" },
          },
        ],
      }),
    },
  );
  const db = createKysely(createServicePool({ connectionString: dbUrl }));
  try {
    expect(() => createWorker({ config, db, clock: systemClock })).toThrow(
      'systems.1.secrets: Missing required secret key "openvpnCaKeyEnv"',
    );
  } finally {
    await db.destroy();
  }
});
