import type { ConnectorSchema } from "@dopusk/connector-kit";
import { z } from "zod";

export const POSTGRES_CONNECTOR_TYPE = "postgres";

const RDS_ENDPOINT_MAX_PORT = 65535;
const RDS_HOSTNAME_RE =
  /^(?:\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)$/;
const PLAIN_SECRET_KEYS = ["urlEnv"] as const;
const AWS_RDS_IAM_SECRET_KEYS = ["urlEnv", "awsAccessKeyIdEnv", "awsSecretAccessKeyEnv"] as const;
const AWS_RDS_IAM_OPTIONAL_SECRET_KEYS = ["awsSessionTokenEnv"] as const;

export function parseRdsEndpoint(
  raw: string,
): { readonly hostname: string; readonly port?: number } | null {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    /\s/.test(trimmed) ||
    trimmed.includes("://") ||
    trimmed.includes("/") ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    trimmed.includes("@") ||
    trimmed.includes("%") ||
    trimmed.endsWith(":")
  ) {
    return null;
  }
  try {
    // Non-HTTP scheme preserves explicit :80 and :443 ports during WHATWG URL parsing.
    const parsed = new URL(`postgres://${trimmed}`);
    if (!parsed.hostname || parsed.pathname !== "" || parsed.search || parsed.hash) {
      return null;
    }
    const hostname = parsed.hostname.toLowerCase();
    if (!RDS_HOSTNAME_RE.test(hostname) || (!hostname.startsWith("[") && hostname.length > 253)) {
      return null;
    }
    if (parsed.port === "") {
      return { hostname };
    }
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > RDS_ENDPOINT_MAX_PORT) {
      return null;
    }
    return { hostname, port };
  } catch {
    return null;
  }
}

export const awsRdsIamAuthSchema = z.strictObject({
  provider: z.literal("aws_rds_iam"),
  region: z
    .string()
    .trim()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)+$/, "Expected an AWS region identifier (e.g. us-east-1)"),
  endpoint: z
    .string()
    .trim()
    .min(1)
    .refine((value) => parseRdsEndpoint(value) !== null, {
      message: "Expected an RDS endpoint hostname or host:port",
    })
    .optional(),
});

export const postgresAuthSchema = z.discriminatedUnion("provider", [awsRdsIamAuthSchema]);

export const postgresRoleName = z
  .string()
  .regex(
    /^[A-Za-z_][A-Za-z0-9_.-]{0,62}$/,
    "Expected a PostgreSQL role name of up to 63 ASCII characters",
  );

const postgresExternalRef = z
  .strictObject({ object: postgresRoleName })
  .meta({ linkedMemberImportScope: [] });

export const postgresConnectionSchema = z
  .strictObject({
    accounts: z.enum(["personal", "jit"]).default("personal"),
    roles: z.array(postgresRoleName).min(1),
    accountRoles: z.array(postgresRoleName).default([]),
    adoptExisting: z.boolean().default(false),
    protectedAccounts: z.array(postgresRoleName).default([]),
    auth: postgresAuthSchema.optional(),
  })
  .refine(({ roles, accountRoles }) => accountRoles.every((role) => !roles.includes(role)), {
    path: ["accountRoles"],
    message: "Account roles must be separate from requestable roles",
  });

export type PostgresConnectionConfig = z.output<typeof postgresConnectionSchema>;
export type PostgresAuthConfig = z.output<typeof postgresAuthSchema>;
type PostgresExternalRef = z.output<typeof postgresExternalRef>;

export const POSTGRES_CONNECTOR_SCHEMA: ConnectorSchema<PostgresExternalRef> = {
  type: POSTGRES_CONNECTOR_TYPE,
  externalRef: postgresExternalRef,
  namingPath: (object) => (postgresRoleName.safeParse(object).success ? object : null),
  capabilities: ["ensureAccount", "disableAccount"],
  accountDirectory: "external",
  credentialName: "PostgreSQL connection",
  secretKeys: PLAIN_SECRET_KEYS,
  connectionSchema: postgresConnectionSchema,
};

export function createPostgresConnectorSchema(
  connection: Readonly<Record<string, unknown>>,
): ConnectorSchema<PostgresExternalRef> {
  const parsed = postgresConnectionSchema.safeParse(connection);
  if (!parsed.success) return POSTGRES_CONNECTOR_SCHEMA;
  const roles = new Set(parsed.data.roles);
  const personal = parsed.data.accounts === "personal";
  const awsRdsIam = parsed.data.auth?.provider === "aws_rds_iam";
  return {
    ...POSTGRES_CONNECTOR_SCHEMA,
    secretKeys: awsRdsIam ? AWS_RDS_IAM_SECRET_KEYS : PLAIN_SECRET_KEYS,
    ...(awsRdsIam ? { optionalSecretKeys: AWS_RDS_IAM_OPTIONAL_SECRET_KEYS } : {}),
    externalRef: postgresExternalRef
      .refine(({ object }) => roles.has(object), {
        path: ["object"],
        message: "Role is outside the configured PostgreSQL role list",
      })
      .meta({ linkedMemberImportScope: personal ? [...roles] : [] }),
    supportsGroupImport: personal,
    memberImportRequiresLoginRole: personal,
    membershipProtectedAccounts: [
      ...parsed.data.protectedAccounts,
      ...roles,
      ...parsed.data.accountRoles,
    ],
  };
}
