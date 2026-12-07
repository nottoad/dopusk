import type { ConnectorContext } from "@dopusk/connector-kit";
import type { VpnConnectionConfig } from "../src/schema";

export function vpnConnectorContext(
  agentUrl: string,
  agentServerCertificates: string,
  client: { cert: string; key: string },
  endpoints: VpnConnectionConfig["endpoints"] = { wg: { protocol: "wireguard" } },
  extraSecrets: Record<string, string> = {},
): ConnectorContext {
  return {
    connection: {
      agentUrl,
      agentServerCertificates,
      agentClientCertificate: client.cert,
      endpoints,
    },
    secrets: { agentClientKeyEnv: client.key, ...extraSecrets },
  };
}
