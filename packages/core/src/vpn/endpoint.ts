import {
  type VpnProfileEndpoint,
  vpnConnectionSchema,
  vpnProfileEndpointSchema,
} from "@dopusk/connector-vpn/schema";

export function findVpnProfileEndpoint(
  connection: unknown,
  endpoint: string,
): VpnProfileEndpoint | undefined {
  const parsed = vpnConnectionSchema.safeParse(connection);
  if (!parsed.success || !Object.hasOwn(parsed.data.endpoints, endpoint)) return undefined;
  return vpnProfileEndpointSchema.safeParse(parsed.data.endpoints[endpoint]).data;
}
