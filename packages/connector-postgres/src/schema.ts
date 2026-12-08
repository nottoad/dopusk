import type { ConnectorSchema } from "@dopusk/connector-kit";
import { z } from "zod";

export const POSTGRES_CONNECTOR_TYPE = "postgres";

const RDS_ENDPOINT_MAX_PORT = 65535;
const RDS_HOSTNAME_RE =
  /^(?:\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)$/;
const YANDEX_CLUSTER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,63}$/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const FORBIDDEN_YANDEX_HOSTNAMES = new Set([
  "localhost",
  ["metadata", "google", "internal"].join("."),
  ["metadata", "azure", "internal"].join("."),
  "instance-data",
]);
const PLAIN_SECRET_KEYS = ["urlEnv"] as const;
const AWS_RDS_IAM_SECRET_KEYS = ["urlEnv", "awsAccessKeyIdEnv", "awsSecretAccessKeyEnv"] as const;
const AWS_RDS_IAM_OPTIONAL_SECRET_KEYS = ["awsSessionTokenEnv"] as const;
const YANDEX_MDB_SECRET_KEYS = ["urlEnv", "yandexSaKeyJsonEnv"] as const;

export const DEFAULT_YANDEX_IAM_ENDPOINT = "https://iam.api.cloud.yandex.net";
export const DEFAULT_YANDEX_MDB_ENDPOINT = "https://mdb.api.cloud.yandex.net";
export const DEFAULT_YANDEX_OPERATION_ENDPOINT = "https://operation.api.cloud.yandex.net";

function isForbiddenIpv4Octets(a: number, b: number): boolean {
  return a === 0 || a === 127 || (a === 169 && b === 254);
}

function isForbiddenYandexHost(hostname: string): boolean {
  if (FORBIDDEN_YANDEX_HOSTNAMES.has(hostname) || hostname.endsWith(".localhost")) {
    return true;
  }
  const ipv4 = IPV4_RE.exec(hostname);
  if (ipv4) {
    const octets = ipv4.slice(1).map(Number);
    if (octets.some((octet) => octet > 255)) return true;
    const [a = 0, b = 0] = octets;
    return isForbiddenIpv4Octets(a, b);
  }
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    const inner = hostname.slice(1, -1).toLowerCase();
    if (
      inner === "::" ||
      inner === "::1" ||
      /^0(?::0){7}$/.test(inner) ||
      /^0(?::0){6}:1$/.test(inner)
    ) {
      return true;
    }
    if (/^fe[89ab][0-9a-f]:/.test(inner)) {
      return true;
    }
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(inner);
    if (mappedHex) {
      const high = Number.parseInt(mappedHex[1] ?? "0", 16);
      const a = (high >> 8) & 0xff;
      const b = high & 0xff;
      return isForbiddenIpv4Octets(a, b);
    }
    const mappedDotted = /^::ffff:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(inner);
    if (mappedDotted) {
      return isForbiddenIpv4Octets(Number(mappedDotted[1]), Number(mappedDotted[2]));
    }
  }
  return false;
}

export function parseYandexEndpoint(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || /\s/.test(trimmed)) {
    return null;
  }
  try {
    const url = new URL(trimmed);
    if (
      url.protocol !== "https:" ||
      !url.hostname ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      (url.pathname !== "" && url.pathname !== "/")
    ) {
      return null;
    }
    const hostname = url.hostname.toLowerCase();
    if (
      !RDS_HOSTNAME_RE.test(hostname) ||
      (!hostname.startsWith("[") && hostname.length > 253) ||
      isForbiddenYandexHost(hostname)
    ) {
      return null;
    }
    if (url.port !== "") {
      const port = Number(url.port);
      if (!Number.isInteger(port) || port < 1 || port > RDS_ENDPOINT_MAX_PORT) {
        return null;
      }
    }
    return url.origin;
  } catch {
    return null;
  }
}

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

const yandexEndpointSchema = z
  .string()
  .trim()
  .min(1)
  .refine((value) => parseYandexEndpoint(value) !== null, {
    message:
      "Expected a safe HTTPS Yandex Cloud API origin without credentials, path, or loopback/metadata host",
  });

export const yandexMdbAuthSchema = z.strictObject({
  provider: z.literal("yandex_mdb"),
  clusterId: z
    .string()
    .trim()
    .regex(YANDEX_CLUSTER_ID_RE, "Expected a Yandex Managed PostgreSQL cluster ID"),
  iamEndpoint: yandexEndpointSchema.optional(),
  mdbEndpoint: yandexEndpointSchema.optional(),
  operationEndpoint: yandexEndpointSchema.optional(),
});

export const postgresAuthSchema = z.discriminatedUnion("provider", [
  awsRdsIamAuthSchema,
  yandexMdbAuthSchema,
]);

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
export type YandexMdbAuthConfig = z.output<typeof yandexMdbAuthSchema>;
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
  const yandexMdb = parsed.data.auth?.provider === "yandex_mdb";
  const secretKeys = awsRdsIam
    ? AWS_RDS_IAM_SECRET_KEYS
    : yandexMdb
      ? YANDEX_MDB_SECRET_KEYS
      : PLAIN_SECRET_KEYS;
  const capabilities =
    yandexMdb && personal
      ? (["ensureAccount", "disableAccount", "enableAccount"] as const)
      : POSTGRES_CONNECTOR_SCHEMA.capabilities;
  return {
    ...POSTGRES_CONNECTOR_SCHEMA,
    capabilities,
    secretKeys,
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
