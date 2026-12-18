import type { ConnectorSchema } from "@dopusk/connector-kit";
import { z } from "zod";

export const POSTGRES_CONNECTOR_TYPE = "postgres";

const RDS_ENDPOINT_MAX_PORT = 65535;
const RDS_HOSTNAME_RE =
  /^(?:\[[0-9a-f:.]+\]|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)$/;
export const YANDEX_CLUSTER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,63}$/;
export const YANDEX_DATABASE_NAME_RE = /^[A-Za-z0-9_-]{1,63}$/;
const YANDEX_PASSWORD_LOGIN_RE = /^[a-z0-9_.@-]{1,56}$/;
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
export const DEFAULT_YANDEX_ORGANIZATION_ENDPOINT =
  "https://organization-manager.api.cloud.yandex.net";
export const DEFAULT_YANDEX_OPERATION_ENDPOINT = "https://operation.api.cloud.yandex.net";
export const YANDEX_MDB_CLIENT_PORT = 6432;
export const YANDEX_MDB_CA_URL = "https://storage.yandexcloud.net/cloud-certs/CA.pem";

export function yandexMdbPrimaryHost(clusterId: string): string {
  return `c-${clusterId}.rw.mdb.yandexcloud.net`;
}

export function yandexMdbPasswordUserName(login: string): string | null {
  const normalized = login.toLowerCase();
  return YANDEX_PASSWORD_LOGIN_RE.test(normalized) ? `dopusk_${normalized}` : null;
}

function isForbiddenIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  return (
    a === 0 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 100 && b === 100 && c === 100 && d === 200)
  );
}

function parseIpv6Groups(inner: string): readonly number[] | null {
  const doubleColonParts = inner.split("::");
  if (doubleColonParts.length > 2) return null;
  if (doubleColonParts.length === 2 && (doubleColonParts[0] ?? "").includes(".")) {
    return null;
  }

  const parseSegment = (segment: string): number[] | null => {
    if (segment === "") return [];
    const tokens = segment.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i] ?? "";
      if (token.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const ipv4 = IPV4_RE.exec(token);
        if (!ipv4) return null;
        const octets = ipv4.slice(1).map(Number);
        if (octets.some((octet) => octet > 255)) return null;
        const [a = 0, b = 0, c = 0, d = 0] = octets;
        groups.push((a << 8) | b, (c << 8) | d);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        groups.push(Number.parseInt(token, 16));
      }
    }
    return groups;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSegment(doubleColonParts[0] ?? "");
    return groups && groups.length === 8 ? groups : null;
  }

  const head = parseSegment(doubleColonParts[0] ?? "");
  const tail = parseSegment(doubleColonParts[1] ?? "");
  if (!head || !tail) return null;
  const missing = 8 - head.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

function isForbiddenIpv6Groups(groups: readonly number[]): boolean {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  const zero0To3 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0;
  // Unspecified (::) and loopback (::1).
  if (zero0To3 && g4 === 0 && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) {
    return true;
  }
  // Link-local (fe80::/10).
  if ((g0 & 0xffc0) === 0xfe80) {
    return true;
  }
  // AWS IPv6 IMDS (fd00:ec2::254).
  if (
    g0 === 0xfd00 &&
    g1 === 0x0ec2 &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0 &&
    g6 === 0 &&
    g7 === 0x0254
  ) {
    return true;
  }
  // Embedded IPv4 in IPv4-mapped (::ffff:0:0/96), IPv4-compatible (::/96),
  // SIIT (::ffff:0:0:0/96), NAT64 well-known (64:ff9b::/96), and local-use (64:ff9b:1::/48).
  const hasEmbeddedIpv4 =
    (zero0To3 && g4 === 0 && (g5 === 0xffff || g5 === 0)) ||
    (zero0To3 && g4 === 0xffff && g5 === 0) ||
    (g0 === 0x0064 && g1 === 0xff9b && (g2 === 0 || g2 === 1) && g3 === 0 && g4 === 0 && g5 === 0);
  if (hasEmbeddedIpv4) {
    return isForbiddenIpv4Octets((g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff);
  }
  return false;
}

function isForbiddenYandexHost(hostname: string): boolean {
  if (FORBIDDEN_YANDEX_HOSTNAMES.has(hostname) || hostname.endsWith(".localhost")) {
    return true;
  }
  const ipv4 = IPV4_RE.exec(hostname);
  if (ipv4) {
    const octets = ipv4.slice(1).map(Number);
    if (octets.some((octet) => octet > 255)) return true;
    const [a = 0, b = 0, c = 0, d = 0] = octets;
    return isForbiddenIpv4Octets(a, b, c, d);
  }
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    const inner = hostname.slice(1, -1).toLowerCase();
    const groups = parseIpv6Groups(inner);
    return groups === null || isForbiddenIpv6Groups(groups);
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

const yandexDatabaseNameSchema = z
  .string()
  .regex(YANDEX_DATABASE_NAME_RE, "Expected 1 to 63 Latin letters, digits, underscores, or hyphens")
  .refine((name) => !["postgres", "template0", "template1"].includes(name), {
    message: "Database name is reserved by Yandex Managed PostgreSQL",
  });

export const yandexMdbAuthSchema = z
  .strictObject({
    provider: z.literal("yandex_mdb"),
    clusterId: z
      .string()
      .trim()
      .regex(YANDEX_CLUSTER_ID_RE, "Expected a Yandex Managed PostgreSQL cluster ID"),
    federationId: z
      .string()
      .trim()
      .regex(YANDEX_CLUSTER_ID_RE, "Expected a Yandex Cloud federation ID")
      .optional(),
    connLimit: z.number().int().positive().default(10),
    databases: z
      .array(yandexDatabaseNameSchema)
      .min(1, "Expected at least one database name")
      .refine((names) => new Set(names).size === names.length, {
        message: "Database names must be unique",
      })
      .optional(),
    iamEndpoint: yandexEndpointSchema.optional(),
    mdbEndpoint: yandexEndpointSchema.optional(),
    organizationEndpoint: yandexEndpointSchema.optional(),
    operationEndpoint: yandexEndpointSchema.optional(),
    method: z.enum(["iam", "password"]).default("iam"),
    reissue: z.enum(["repeatable", "once"]).optional(),
  })
  .superRefine((auth, ctx) => {
    if (auth.method !== "password" && auth.reissue !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["reissue"],
        message: "Reissue requires password authentication",
      });
    }
    if (auth.method === "password" && auth.federationId !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["federationId"],
        message: "Federation requires IAM authentication",
      });
    }
  })
  .transform((auth) =>
    auth.method === "password"
      ? { ...auth, reissue: auth.reissue ?? ("repeatable" as const) }
      : auth,
  );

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

// 1 to 63 bytes of visible ASCII without ":"; "." and ".." cannot be a segment of an API path.
export const IAM_SUBJECT_ID_PATTERN = /^(?!\.\.?$)[!-9;-~]{1,63}$/;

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
  const yandexMdbAuth = parsed.data.auth?.provider === "yandex_mdb" ? parsed.data.auth : undefined;
  const yandexMdb = yandexMdbAuth !== undefined;
  const federation = yandexMdbAuth?.federationId !== undefined;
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
    ...(yandexMdbAuth?.method === "iam" ? { namesAccountsByIamSubject: true } : {}),
    ...(federation ? { iamSubjectFromFederation: true } : {}),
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
