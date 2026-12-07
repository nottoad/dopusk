import { z } from "zod";
import { isoDatetimeSchema, positiveIdSchema } from "../common";

const emailVpnProfileSchema = z.strictObject({ delivery: z.literal("email") });
const downloadVpnProfileSchema = z.strictObject({
  delivery: z.literal("download"),
  deviceName: z.string().trim().min(1).max(64),
  devicePublicKey: z.base64().min(44).max(160),
  recipientKey: z.base64url().length(1622),
});

export const sendVpnProfileBodySchema = z
  .discriminatedUnion("delivery", [emailVpnProfileSchema.partial(), downloadVpnProfileSchema])
  .optional();
export type SendVpnProfileBody = z.output<typeof sendVpnProfileBodySchema>;

export const issueVpnProfilePayloadSchema = z.discriminatedUnion("delivery", [
  emailVpnProfileSchema,
  downloadVpnProfileSchema,
]);
export type IssueVpnProfilePayload = z.output<typeof issueVpnProfilePayloadSchema>;

export const vpnProfilePickupResponseSchema = z.strictObject({ sealed: z.base64url() });
export type VpnProfilePickupResponse = z.output<typeof vpnProfilePickupResponseSchema>;

export const vpnDeviceSchema = z.object({
  id: positiveIdSchema,
  grantId: positiveIdSchema,
  systemCode: z.string(),
  endpoint: z.string(),
  protocol: z.enum(["wireguard", "amneziawg", "openvpn"]),
  name: z.string(),
  origin: z.enum(["browser", "own_key", "emailed", "imported"]),
  publicKey: z.string().optional(),
  address: z.ipv4().optional(),
  hasPsk: z.boolean().optional(),
  lastSeenAt: isoDatetimeSchema.optional(),
  certNotAfter: isoDatetimeSchema.optional(),
  createdAt: isoDatetimeSchema,
  deliveredAt: isoDatetimeSchema.optional(),
});
export type VpnDevice = z.infer<typeof vpnDeviceSchema>;

const tunnelVpnEndpointSchema = z.object({
  protocol: z.enum(["wireguard", "amneziawg"]),
  publicKey: z.string(),
  listenPort: z.int().min(1).max(65535),
  awg: z
    .partialRecord(
      z.enum(["jc", "jmin", "jmax", "s1", "s2", "h1", "h2", "h3", "h4"]),
      z.int().min(0).max(0xffffffff),
    )
    .optional(),
  publicAddress: z.string(),
  routes: z.array(z.union([z.cidrv4(), z.cidrv6()])),
  dns: z.array(z.union([z.ipv4(), z.ipv6()])).optional(),
  keepalive: z.int().min(0).max(65535).optional(),
});

const openVpnEndpointSchema = z.object({
  protocol: z.literal("openvpn"),
  publicAddress: z.string(),
  proto: z.enum([
    "udp",
    "udp4",
    "udp6",
    "tcp",
    "tcp4",
    "tcp6",
    "tcp-client",
    "tcp4-client",
    "tcp6-client",
  ]),
  serverCa: z.string(),
  serverName: z.string().optional(),
  clientOptions: z.array(z.string()).optional(),
  controlChannel: z.enum(["tls-crypt", "tls-auth"]),
});

const vpnEndpointSchema = z.discriminatedUnion("protocol", [
  tunnelVpnEndpointSchema,
  openVpnEndpointSchema,
]);

export const vpnDevicesResponseSchema = z.object({ items: z.array(vpnDeviceSchema) });
export type VpnDevicesResponse = z.infer<typeof vpnDevicesResponseSchema>;

export const vpnGrantDevicesResponseSchema = vpnDevicesResponseSchema.extend({
  endpoint: vpnEndpointSchema.optional(),
});
export type VpnGrantDevicesResponse = z.infer<typeof vpnGrantDevicesResponseSchema>;
