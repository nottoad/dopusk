import {
  tunnelProtocolSchema,
  vpnEndpointIdSchema,
  vpnEndpointModeSchema,
} from "@dopusk/connector-vpn/schema";
import { z } from "zod";

export const interfaceNameSchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,14}$/)
  .refine((value) => value !== "all" && value !== "interfaces");

const tunnelEndpointSchema = z.strictObject({
  id: vpnEndpointIdSchema,
  protocol: tunnelProtocolSchema,
  interface: interfaceNameSchema,
  mode: vpnEndpointModeSchema,
});
export type TunnelEndpoint = z.output<typeof tunnelEndpointSchema>;

const filePath = z.string().regex(/^\//);
const openVpnEndpointSchema = z.strictObject({
  id: vpnEndpointIdSchema,
  protocol: z.literal("openvpn"),
  mode: vpnEndpointModeSchema,
  revocationDir: filePath,
  management: filePath,
  serverCaFile: filePath,
});
export type OpenVpnEndpoint = z.output<typeof openVpnEndpointSchema>;
const endpointSchema = z.discriminatedUnion("protocol", [
  tunnelEndpointSchema,
  openVpnEndpointSchema,
]);
export type Endpoint = z.output<typeof endpointSchema>;

const listenSchema = z
  .string()
  .regex(/^(?:[a-zA-Z0-9.-]+|\[[0-9a-fA-F:]+\]):[0-9]+$/)
  .transform((value, ctx) => {
    const colon = value.lastIndexOf(":");
    const hostname = value.slice(0, colon).replace(/^\[|\]$/g, "");
    const port = Number(value.slice(colon + 1));
    if (port < 1 || port > 65535) {
      ctx.addIssue({ code: "custom", message: "Invalid listen port" });
      return z.NEVER;
    }
    return { hostname, port };
  });

export const configSchema = z
  .strictObject({
    listen: listenSchema,
    tls: z.strictObject({ certFile: filePath, keyFile: filePath }),
    trustedClientsFile: filePath,
    stateFile: filePath,
    endpoints: z.array(endpointSchema).min(1),
  })
  .refine(({ endpoints }) => {
    const tunnels = endpoints.filter((endpoint) => endpoint.protocol !== "openvpn");
    const openVpn = endpoints.filter((endpoint) => endpoint.protocol === "openvpn");
    return (
      new Set(endpoints.map(({ id }) => id)).size === endpoints.length &&
      new Set(tunnels.map(({ interface: name }) => name)).size === tunnels.length &&
      new Set(openVpn.map(({ revocationDir }) => revocationDir)).size === openVpn.length &&
      new Set(openVpn.map(({ management }) => management)).size === openVpn.length
    );
  }, "Endpoint IDs, tunnel interfaces, revocation directories and management sockets must be unique");

export type AgentConfig = z.output<typeof configSchema>;
