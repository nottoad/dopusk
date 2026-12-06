import type { ConnectorSchema } from "@dopusk/connector-kit";
import { z } from "zod";
import { parseCertificateBundle } from "./certificate-bundle";

export const vpnEndpointIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/);
export const vpnAccountSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .regex(/^[^\s\p{Cc}]+$/u)
  .refine((value) => value !== "." && value !== "..");

// PostgreSQL bigint identity (vpn_device.id) reaches 19 digits (9223372036854775807).
export const MAX_VPN_DEVICE_ID_LENGTH = 19;
export const OPENVPN_COMMON_NAME_MAX_LENGTH = 64;

export const vpnEndpointModeSchema = z.enum(["readOnly", "enforce"]);
export const tunnelProtocolSchema = z.enum(["wireguard", "amneziawg"]);

export const VPN_CONNECTOR_TYPE = "vpn";
export const vpnExternalRefSchema = z.strictObject({ object: vpnEndpointIdSchema });
export type VpnExternalRef = z.output<typeof vpnExternalRefSchema>;

const publicCertificate = z
  .string()
  .trim()
  .refine((value) => parseCertificateBundle(value)?.length === 1, "Expected one PEM block");
export const publicCertificateBundleSchema = z
  .string()
  .trim()
  .refine(
    (value) => parseCertificateBundle(value) !== undefined,
    "Expected PEM certificate blocks",
  );
const publicAddressSchema = z.string().refine((value) => {
  const match = /^(?:[a-zA-Z0-9._-]+|\[[a-fA-F0-9:.]+\]):([0-9]{1,5})$/.exec(value);
  const port = Number(match?.[1]);
  return port > 0 && port <= 65535;
}, "Expected a host and port");

export const openVpnProtoSchema = z.enum([
  "udp",
  "udp4",
  "udp6",
  "tcp",
  "tcp4",
  "tcp6",
  "tcp-client",
  "tcp4-client",
  "tcp6-client",
]);
export const openVpnControlChannelSchema = z.enum(["tls-crypt", "tls-auth"]);

const openVpnServerNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[^\s\p{Cc}"'\\<>#;]+$/u, "Expected a valid OpenVPN server certificate name");

const ALLOWED_OPENVPN_CLIENT_OPTIONS = new Set([
  "auth",
  "auth-nocache",
  "block-outside-dns",
  "cipher",
  "connect-retry",
  "connect-retry-max",
  "connect-timeout",
  "data-ciphers",
  "data-ciphers-fallback",
  "dhcp-option",
  "explicit-exit-notify",
  "float",
  "hand-window",
  "keepalive",
  "link-mtu",
  "mssfix",
  "mute",
  "mute-replay-warnings",
  "persist-key",
  "persist-tun",
  "ping",
  "ping-exit",
  "ping-restart",
  "ping-timer-rem",
  "pull-filter",
  "rcvbuf",
  "redirect-gateway",
  "reneg-sec",
  "resolv-retry",
  "route",
  "route-nopull",
  "server-poll-timeout",
  "sndbuf",
  "tls-cert-profile",
  "tls-cipher",
  "tls-ciphersuites",
  "tls-groups",
  "tls-version-min",
  "tun-mtu",
  "verb",
]);

const openVpnClientOptionSchema = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9-]*(?: [A-Za-z0-9._:/+-]+)*$/, "Expected an allowed OpenVPN client option")
  .refine((value) => {
    const space = value.indexOf(" ");
    const directive = space === -1 ? value : value.slice(0, space);
    return ALLOWED_OPENVPN_CLIENT_OPTIONS.has(directive);
  }, "OpenVPN client option is not allowed");

const tunnelEndpointSchema = z.strictObject({ protocol: tunnelProtocolSchema });
export const tunnelProfileEndpointSchema = tunnelEndpointSchema.extend({
  addressPool: z.cidrv4(),
  publicAddress: publicAddressSchema,
  routes: z.array(z.union([z.cidrv4(), z.cidrv6()])).min(1),
  dns: z.array(z.union([z.ipv4(), z.ipv6()])).optional(),
  keepalive: z.int().min(0).max(65535).optional(),
  maxDevicesPerPerson: z.int().min(1).default(3),
});

const openVpnEndpointSchema = z.strictObject({
  protocol: z.literal("openvpn"),
  caCertificate: publicCertificate,
});
export const openVpnProfileEndpointSchema = openVpnEndpointSchema.extend({
  publicAddress: publicAddressSchema,
  proto: openVpnProtoSchema.default("udp"),
  maxDevicesPerPerson: z.int().min(1).default(3),
  certLifetimeDays: z.int().min(1).max(3650).default(365),
  serverName: openVpnServerNameSchema.optional(),
  clientOptions: z.array(openVpnClientOptionSchema).default([]),
  controlChannel: openVpnControlChannelSchema.default("tls-crypt"),
});

export const vpnProfileEndpointSchema = z.union([
  tunnelProfileEndpointSchema,
  openVpnProfileEndpointSchema,
]);
export type TunnelProfileEndpoint = z.output<typeof tunnelProfileEndpointSchema>;
export type OpenVpnProfileEndpoint = z.output<typeof openVpnProfileEndpointSchema>;
export type VpnProfileEndpoint = z.output<typeof vpnProfileEndpointSchema>;

const vpnEndpointSchema = z.union([
  tunnelProfileEndpointSchema,
  openVpnProfileEndpointSchema,
  tunnelEndpointSchema,
  openVpnEndpointSchema,
]);

export const vpnConnectionSchema = z.strictObject({
  agentUrl: z.url({ protocol: /^https$/ }).refine((value) => {
    const url = new URL(value);
    return !url.username && !url.password && url.href === `${url.origin}/`;
  }, "Expected an HTTPS origin without credentials"),
  agentServerCertificates: publicCertificateBundleSchema,
  agentClientCertificate: publicCertificate,
  endpoints: z
    .record(vpnEndpointIdSchema, vpnEndpointSchema)
    .refine(
      (endpoints) => Object.keys(endpoints).length > 0,
      "Configure at least one VPN endpoint",
    ),
});
export type VpnConnectionConfig = z.output<typeof vpnConnectionSchema>;

export const VPN_CONNECTOR_SCHEMA: ConnectorSchema<VpnExternalRef> = {
  type: VPN_CONNECTOR_TYPE,
  capabilities: ["devices"],
  externalRef: vpnExternalRefSchema,
  accountDirectory: "derived",
  inScope: (connection, object) => {
    const parsed = vpnConnectionSchema.safeParse(connection);
    return parsed.success && (object === undefined || Object.hasOwn(parsed.data.endpoints, object));
  },
  connectionSchema: vpnConnectionSchema,
  secretKeys: ["agentClientKeyEnv"],
};

export function createVpnConnectorSchema(connection: unknown): ConnectorSchema<VpnExternalRef> {
  const parsed = vpnConnectionSchema.safeParse(connection);
  if (
    !parsed.success ||
    !Object.values(parsed.data.endpoints).some(({ protocol }) => protocol === "openvpn")
  ) {
    return VPN_CONNECTOR_SCHEMA;
  }
  return {
    ...VPN_CONNECTOR_SCHEMA,
    secretKeys: ["agentClientKeyEnv", "openvpnCaKeyEnv", "openvpnTlsCryptKeyEnv"],
    optionalSecretKeys: ["openvpnCaKeyPassphraseEnv"],
  };
}
const tunnelKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/)
  .refine((value) => value !== `${"A".repeat(43)}=`);

export const tunnelPublicKeySchema = tunnelKeySchema;
export const tunnelPresharedKeySchema = tunnelKeySchema;
// Uncompressed ECDSA P-384 SubjectPublicKeyInfo (24-byte DER prefix + 96-byte X/Y point = 120 bytes = 160 Base64 chars).
export const openVpnPublicKeySchema = z
  .string()
  .regex(/^MHYwEAYHKoZIzj0CAQYFK4EEACIDYgAE[A-Za-z0-9+/]{128}$/);

const tunnelCredentialFields = { publicKey: tunnelPublicKeySchema, address: z.ipv4() };
export const openVpnSerialSchema = z
  .string()
  .regex(/^[0-9A-Fa-f]{1,40}$/)
  .transform((value) => BigInt(`0x${value}`).toString(16));
export const openVpnCommonNameSchema = z
  .string()
  .regex(/^[^:\p{Cc}]+$/u)
  .refine((value) => new TextEncoder().encode(value).length < 128);

export function isValidOpenVpnAccount(account: string): boolean {
  const parsedAccount = vpnAccountSchema.safeParse(account);
  if (!parsedAccount.success || parsedAccount.data !== account) return false;
  const maxCommonName = `${account}.${"9".repeat(MAX_VPN_DEVICE_ID_LENGTH)}`;
  return (
    [...maxCommonName].length <= OPENVPN_COMMON_NAME_MAX_LENGTH &&
    openVpnCommonNameSchema.safeParse(maxCommonName).success
  );
}
const openVpnCredentialFields = {
  serial: openVpnSerialSchema,
  commonName: openVpnCommonNameSchema,
  notAfter: z.iso.datetime(),
  issuer: z.string().trim().min(1).optional(),
};

export const tunnelCredentialSchema = z.strictObject({
  ...tunnelCredentialFields,
  presharedKey: tunnelPresharedKeySchema.optional(),
});
export const openVpnCredentialSchema = z.strictObject(openVpnCredentialFields);

export const agentTunnelPutSchema = z.strictObject({
  credentials: z.array(tunnelCredentialSchema),
  preservePublicKeys: z.array(tunnelPublicKeySchema),
});
export const agentOpenVpnPutSchema = z.strictObject({
  credentials: z.array(openVpnCredentialSchema),
});

const tunnelMemberCredentialSchema = z.object({
  publicKey: tunnelPublicKeySchema,
  address: z.string().nullable(),
  hasPsk: z.boolean(),
  lastSeenAt: z.iso.datetime().optional(),
});

const openVpnMemberCredentialSchema = z.object({
  ...openVpnCredentialFields,
  lastSeenAt: z.iso.datetime().optional(),
});

export const agentMembersSchema = z.array(
  z.object({
    account: vpnAccountSchema.nullable(),
    credentials: z.array(z.union([tunnelMemberCredentialSchema, openVpnMemberCredentialSchema])),
  }),
);

export const awgParameterNames = [
  "jc",
  "jmin",
  "jmax",
  "s1",
  "s2",
  "h1",
  "h2",
  "h3",
  "h4",
] as const;
const awgParametersSchema = z.partialRecord(
  z.enum(awgParameterNames),
  z.int().min(0).max(0xffffffff),
);

const endpointFields = { id: vpnEndpointIdSchema, mode: vpnEndpointModeSchema };
const tunnelHealthSchema = z.object({
  interface: z.enum(["ok", "unavailable"]),
  lastAppliedAt: z.iso.datetime().optional(),
});
export const tunnelServerSchema = z.object({
  publicKey: tunnelPublicKeySchema,
  listenPort: z.int().min(1).max(65535),
  awg: awgParametersSchema.optional(),
});

const tunnelInfoSchema = z.object({
  ...endpointFields,
  protocol: tunnelProtocolSchema,
  server: tunnelServerSchema.nullable(),
  health: tunnelHealthSchema,
});
const openVpnInfoSchema = z.object({
  ...endpointFields,
  protocol: z.literal("openvpn"),
  server: z.object({ serverCa: z.string() }).nullable(),
  health: z.object({
    revocationDir: z.enum(["ok", "missing"]),
    management: z.enum(["ok", "unavailable"]),
    lastAppliedAt: z.iso.datetime().optional(),
  }),
});

export const agentInfoSchema = z.object({
  version: z.string().min(1),
  endpoints: z.array(z.discriminatedUnion("protocol", [tunnelInfoSchema, openVpnInfoSchema])),
});

export const agentMutationSchema = z.object({ result: z.enum(["changed", "already"]) });
export const agentErrorSchema = z.object({
  code: z.enum([
    "endpoint_unknown",
    "method_not_allowed",
    "read_only",
    "invalid_request",
    "credential_revoked",
    "credential_in_use",
    "preshared_key_required",
    "endpoint_unavailable",
  ]),
});

export type TunnelCredential = z.output<typeof tunnelCredentialSchema>;
export type OpenVpnCredential = z.output<typeof openVpnCredentialSchema>;
export type TunnelMemberCredential = z.output<typeof tunnelMemberCredentialSchema>;
export type TunnelServer = z.output<typeof tunnelServerSchema>;
export const openVpnServerSchema = z.object({
  serverCa: publicCertificateBundleSchema,
});
export type OpenVpnServer = z.output<typeof openVpnServerSchema>;
export const tunnelProfileSnapshotSchema = z.object({
  protocol: tunnelProtocolSchema,
  server: tunnelServerSchema,
});
export const openVpnProfileSnapshotSchema = z.object({
  protocol: z.literal("openvpn"),
  server: openVpnServerSchema,
});
export const vpnProfileSnapshotSchema = z.union([
  tunnelProfileSnapshotSchema,
  openVpnProfileSnapshotSchema,
]);

export {
  type OpenVpnProfileInput,
  renderOpenVpnProfile,
  renderTunnelProfile,
  type TunnelProfileInput,
} from "./profile";
export {
  openProfile,
  sealProfile,
  VPN_PRIVATE_KEY_PLACEHOLDER,
  type VpnProfileRecipient,
  type VpnProfileSealContext,
} from "./seal";
export type AgentInfo = z.output<typeof agentInfoSchema>;
export type AgentMembers = z.output<typeof agentMembersSchema>;
export type AgentMutation = z.output<typeof agentMutationSchema>;
export type AgentErrorCode = z.output<typeof agentErrorSchema>["code"];
