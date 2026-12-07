import type { ConnectorSchema } from "@dopusk/connector-kit";
import { z } from "zod";

export const POSTGRES_CONNECTOR_TYPE = "postgres";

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
  })
  .refine(({ roles, accountRoles }) => accountRoles.every((role) => !roles.includes(role)), {
    path: ["accountRoles"],
    message: "Account roles must be separate from requestable roles",
  });

export type PostgresConnectionConfig = z.output<typeof postgresConnectionSchema>;
type PostgresExternalRef = z.output<typeof postgresExternalRef>;

export const POSTGRES_CONNECTOR_SCHEMA: ConnectorSchema<PostgresExternalRef> = {
  type: POSTGRES_CONNECTOR_TYPE,
  externalRef: postgresExternalRef,
  namingPath: (object) => (postgresRoleName.safeParse(object).success ? object : null),
  capabilities: ["ensureAccount", "disableAccount"],
  accountDirectory: "external",
  credentialName: "PostgreSQL connection",
  secretKeys: ["urlEnv"],
  connectionSchema: postgresConnectionSchema,
};

export function createPostgresConnectorSchema(
  connection: Readonly<Record<string, unknown>>,
): ConnectorSchema<PostgresExternalRef> {
  const parsed = postgresConnectionSchema.safeParse(connection);
  if (!parsed.success) return POSTGRES_CONNECTOR_SCHEMA;
  const roles = new Set(parsed.data.roles);
  const personal = parsed.data.accounts === "personal";
  return {
    ...POSTGRES_CONNECTOR_SCHEMA,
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
