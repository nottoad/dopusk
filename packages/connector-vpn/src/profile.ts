import type { z } from "zod";
import {
  awgParameterNames,
  type OpenVpnServer,
  type openVpnControlChannelSchema,
  type openVpnProtoSchema,
  type TunnelServer,
  type tunnelProtocolSchema,
} from "./schema";

export interface TunnelProfileInput {
  protocol: z.output<typeof tunnelProtocolSchema>;
  privateKey: string;
  presharedKey: string;
  address: string;
  server: TunnelServer;
  publicAddress: string;
  routes: readonly string[];
  dns?: readonly string[];
  keepalive?: number;
}

export interface OpenVpnProfileInput {
  proto: z.output<typeof openVpnProtoSchema>;
  publicAddress: string;
  serverName?: string;
  clientOptions?: readonly string[];
  controlChannel: z.output<typeof openVpnControlChannelSchema>;
  server: OpenVpnServer;
  certificate: string;
  privateKey: string;
  controlChannelKey: string;
}

function splitHostPort(publicAddress: string): { host: string; port: string } {
  const separator = publicAddress.lastIndexOf(":");
  const rawHost = publicAddress.slice(0, separator);
  const host = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  return { host, port: publicAddress.slice(separator + 1) };
}

export function renderOpenVpnProfile(input: OpenVpnProfileInput): string {
  const { host, port } = splitHostPort(input.publicAddress);
  const lines = [
    "client",
    "dev tun",
    `proto ${input.proto}`,
    `remote ${host} ${port}`,
    "nobind",
    "remote-cert-tls server",
  ];
  if (input.serverName !== undefined) {
    lines.push(`verify-x509-name ${input.serverName} name`);
  }
  for (const option of input.clientOptions ?? []) {
    lines.push(option);
  }
  lines.push(
    "<ca>",
    input.server.serverCa.trim(),
    "</ca>",
    "<cert>",
    input.certificate.trim(),
    "</cert>",
    "<key>",
    input.privateKey.trim(),
    "</key>",
  );
  if (input.controlChannel === "tls-auth") {
    lines.push("<tls-auth>", input.controlChannelKey.trim(), "</tls-auth>", "key-direction 1");
  } else {
    lines.push("<tls-crypt>", input.controlChannelKey.trim(), "</tls-crypt>");
  }
  return `${lines.join("\n")}\n`;
}

export function renderTunnelProfile(input: TunnelProfileInput): string {
  const {
    address,
    dns,
    keepalive,
    privateKey,
    protocol,
    presharedKey,
    publicAddress,
    routes,
    server,
  } = input;
  const lines = ["[Interface]", `PrivateKey = ${privateKey}`, `Address = ${address}/32`];
  if (dns?.length) lines.push(`DNS = ${dns.join(", ")}`);
  if (protocol === "amneziawg") {
    for (const name of awgParameterNames) {
      const value = server.awg?.[name];
      if (value !== undefined) {
        lines.push(`${name.charAt(0).toUpperCase()}${name.slice(1)} = ${value}`);
      }
    }
  }

  lines.push(
    "",
    "[Peer]",
    `PublicKey = ${server.publicKey}`,
    `PresharedKey = ${presharedKey}`,
    `AllowedIPs = ${routes.join(", ")}`,
    `Endpoint = ${publicAddress}`,
  );
  if (keepalive !== undefined) lines.push(`PersistentKeepalive = ${keepalive}`);
  return `${lines.join("\n")}\n`;
}
