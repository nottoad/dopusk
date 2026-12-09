import type { ConnectorSchema } from "@dopusk/connector-kit";
import { z } from "zod";

export const TAILSCALE_CONNECTOR_TYPE = "tailscale";
export const HEADSCALE_CONNECTOR_TYPE = "headscale";

const groupName = /^[a-z0-9][a-z0-9._-]*$/;
const groupObject = /^group:[a-z0-9][a-z0-9._-]*$/;
const account = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[^\s@:/]+@[a-z0-9.-]*$/);

const externalRef = z
  .strictObject({
    object: z.string().regex(groupObject),
    level: z.literal("member").optional(),
  })
  .meta({ linkedMemberImportScope: [] });

type TailnetExternalRef = z.output<typeof externalRef>;

const sharedConnection = {
  scope: z.strictObject({ groups: z.array(z.string().regex(groupName)).default([]) }).prefault({}),
  protectedAccounts: z.array(account).default([]),
  import: z.strictObject({ excludeAccounts: z.array(account).default([]) }).optional(),
};

export const tailscaleConnectionSchema = z.strictObject({
  tailnet: z
    .string()
    .regex(/^(?:-|[a-zA-Z0-9][a-zA-Z0-9_.@-]*)$/)
    .default("-"),
  oauthClientId: z.string().regex(/^[a-zA-Z0-9_.-]+$/),
  ...sharedConnection,
});

export const headscaleConnectionSchema = z.strictObject({
  // z.url reports an unparseable value, and the refinement still runs on it: it inspects only a URL
  // that parses.
  baseUrl: z.url({ protocol: /^https?$/ }).refine((value) => {
    const url = URL.parse(value);
    return (
      url === null ||
      (!url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        (url.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
    );
  }, "Expected an HTTPS Headscale URL without credentials, query, or fragment, or a loopback HTTP URL"),
  ...sharedConnection,
});

export type TailscaleConnection = z.output<typeof tailscaleConnectionSchema>;
export type HeadscaleConnection = z.output<typeof headscaleConnectionSchema>;

const sharedSchema = {
  externalRef,
  levels: (object: string) => (groupObject.test(object) ? ["member"] : null),
  capabilities: ["ensureAccount", "disableAccount"],
  accountDirectory: "derived",
} as const;

export const TAILSCALE_CONNECTOR_SCHEMA: ConnectorSchema<TailnetExternalRef> = {
  ...sharedSchema,
  type: TAILSCALE_CONNECTOR_TYPE,
  credentialName: "Tailscale OAuth client secret",
  credentialExpires: false,
  connectionSchema: tailscaleConnectionSchema,
  secretKeys: ["oauthClientSecretEnv"],
};

export const HEADSCALE_CONNECTOR_SCHEMA: ConnectorSchema<TailnetExternalRef> = {
  ...sharedSchema,
  type: HEADSCALE_CONNECTOR_TYPE,
  credentialName: "Headscale API key",
  credentialExpires: true,
  supportsCredentialExpiryLookup: true,
  connectionSchema: headscaleConnectionSchema,
  secretKeys: ["apiKeyEnv"],
};

function schemaForConnection(
  schema: ConnectorSchema<TailnetExternalRef>,
  connection: TailscaleConnection | HeadscaleConnection,
): ConnectorSchema<TailnetExternalRef> {
  const groups = new Set(connection.scope.groups.map((group) => `group:${group}`));
  return {
    ...schema,
    externalRef: externalRef
      .refine(({ object }) => groups.has(object), {
        path: ["object"],
        message: "Group is outside the configured policy scope",
      })
      .meta({ linkedMemberImportScope: [...groups] }),
    inScope: (_connection, object) => (object === undefined ? groups.size > 0 : groups.has(object)),
    supportsGroupImport: groups.size > 0,
    membershipProtectedAccounts: connection.protectedAccounts,
  };
}

export function createTailscaleConnectorSchema(connection: Readonly<Record<string, unknown>>) {
  const parsed = tailscaleConnectionSchema.safeParse(connection);
  return parsed.success
    ? schemaForConnection(TAILSCALE_CONNECTOR_SCHEMA, parsed.data)
    : TAILSCALE_CONNECTOR_SCHEMA;
}

export function createHeadscaleConnectorSchema(connection: Readonly<Record<string, unknown>>) {
  const parsed = headscaleConnectionSchema.safeParse(connection);
  return parsed.success
    ? schemaForConnection(HEADSCALE_CONNECTOR_SCHEMA, parsed.data)
    : HEADSCALE_CONNECTOR_SCHEMA;
}
