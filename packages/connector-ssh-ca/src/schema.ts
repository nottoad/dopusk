import type { ConnectorSchema } from "@dopusk/connector-kit";
import { z } from "zod";
import { parseSshPublicKey } from "./public-key";

export { fingerprintSshPublicKey, type ParsedSshPublicKey, parseSshPublicKey } from "./public-key";

export const SSH_CA_CONNECTOR_TYPE = "ssh-ca";

const hostGroupPattern = "[a-z0-9][a-z0-9-]{0,62}";
const localLoginPattern = "[a-z_][a-z0-9_-]{0,31}";
const hostGroup = z.string().regex(new RegExp(`^${hostGroupPattern}$`));
const localLogin = z.string().regex(new RegExp(`^${localLoginPattern}$`));
export const sshPrincipalSchema = z
  .string()
  .regex(new RegExp(`^${hostGroupPattern}\\.${localLoginPattern}$`));

const sshCaPublicKeySchema = z.string().transform((value, ctx) => {
  try {
    const parsed = parseSshPublicKey(value);
    if (parsed.type === "ssh-ed25519") {
      return parsed.canonical;
    }
  } catch {
    // Use the same error for every rejected key.
  }
  ctx.issues.push({
    code: "custom",
    message: "Expected an Ed25519 SSH public key",
    input: undefined,
  });
  return z.NEVER;
});

const certificateExtension = z.enum([
  "no-touch-required",
  "permit-X11-forwarding",
  "permit-agent-forwarding",
  "permit-port-forwarding",
  "permit-pty",
  "permit-user-rc",
]);

export const sshCaConnectionSchema = z
  .strictObject({
    caPublicKey: sshCaPublicKeySchema,
    additionalTrustedKeys: z.array(sshCaPublicKeySchema).default([]),
    certTtl: z
      .string()
      .regex(/^(?:[1-9]|1[0-9]|2[0-4])h$/)
      .default("8h"),
    extensions: z.array(certificateExtension).default(["permit-pty"]),
    sourceAddresses: z.array(z.union([z.ipv4(), z.ipv6(), z.cidrv4(), z.cidrv6()])).default([]),
    forbiddenLogins: z.array(localLogin).default(["root"]),
    hostGroups: z.record(hostGroup, z.array(localLogin).min(1)).default({}),
  })
  .superRefine(({ hostGroups, forbiddenLogins }, ctx) => {
    const forbidden = new Set(forbiddenLogins);
    for (const [group, logins] of Object.entries(hostGroups)) {
      for (const [index, login] of logins.entries()) {
        if (forbidden.has(login)) {
          ctx.addIssue({
            code: "custom",
            path: ["hostGroups", group, index],
            message: "SSH host group contains a forbidden login",
          });
        }
      }
    }
  });

export type SshCaConnectionConfig = z.output<typeof sshCaConnectionSchema>;
export interface SshCaExternalRef {
  readonly object: string;
}

export function configuredSshPrincipals({ hostGroups }: SshCaConnectionConfig): string[] {
  return Object.entries(hostGroups).flatMap(([group, logins]) =>
    [...new Set(logins)].map((login) => `${group}.${login}`),
  );
}

export function createSshCaExternalRefSchema(forbiddenLogins: readonly string[] = ["root"]) {
  const forbidden = new Set(forbiddenLogins);
  return z.strictObject({
    object: sshPrincipalSchema.refine(
      (principal) => !forbidden.has(principal.slice(principal.indexOf(".") + 1)),
      "SSH principal uses a forbidden login",
    ),
  });
}

export const SSH_CA_CONNECTOR_SCHEMA: ConnectorSchema<SshCaExternalRef> = {
  type: SSH_CA_CONNECTOR_TYPE,
  capabilities: ["ensureAccount"],
  externalRef: createSshCaExternalRefSchema(),
  accountDirectory: "derived",
  credentialLabel: "ca_private_key",
  credentialName: "SSH CA private key",
  connectionSchema: sshCaConnectionSchema,
  secretKeys: ["caPrivateKeyEnv"],
};

export function createSshCaConnectorSchema(
  connection?: unknown,
): ConnectorSchema<SshCaExternalRef> {
  if (connection === undefined) {
    return SSH_CA_CONNECTOR_SCHEMA;
  }
  const config = sshCaConnectionSchema.parse(connection);
  const principals = configuredSshPrincipals(config);
  return {
    ...SSH_CA_CONNECTOR_SCHEMA,
    externalRef: createSshCaExternalRefSchema(config.forbiddenLogins).meta({
      linkedMemberImportScope: principals,
    }),
    supportsGroupImport: principals.length > 0,
  };
}
