import { httpBaseUrlSchema } from "@dopusk/config";
import type {
  ConnectorSchema,
  ExternalObject,
  ExternalRef,
  ObjectDiff,
} from "@dopusk/connector-kit";
import { z } from "zod";

export const KEYCLOAK_CONNECTOR_TYPE = "keycloak";

const KEYCLOAK_NAME_FORMATS = ["lastFirst", "firstLast"] as const;
export type KeycloakNameFormat = (typeof KEYCLOAK_NAME_FORMATS)[number];

const KEYCLOAK_DIRECT_ROLES_MODES = ["remove", "ignore"] as const;
export type KeycloakDirectRolesMode = (typeof KEYCLOAK_DIRECT_ROLES_MODES)[number];

export const DEFAULT_ACTION_LIFESPAN_SECONDS = 86_400;

export interface ParsedFullName {
  readonly firstName: string;
  readonly lastName: string;
}

export function parseFullName(
  fullName: string,
  format: KeycloakNameFormat = "lastFirst",
): ParsedFullName {
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) {
    return { firstName: "", lastName: "" };
  }
  if (parts.length === 1) {
    const single = parts[0] ?? "";
    return { firstName: single, lastName: "" };
  }
  const first = parts[0] ?? "";
  const rest = parts.slice(1).join(" ");
  if (format === "firstLast") {
    return { firstName: first, lastName: rest };
  }
  return { firstName: rest, lastName: first };
}

const DEFAULT_FORBIDDEN_REALM_ROLES = [
  "admin",
  "create-realm",
  "manage-realm",
  "realm-admin",
] as const;

const DEFAULT_FORBIDDEN_CLIENTS = ["realm-management"] as const;

export const DEFAULT_PERSON_ATTRIBUTES = {
  title: "jobTitle",
  team: "department",
} as const;

// Keys of a snapshot account that never leave the server: the admin snapshot API strips them.
export const IAM_SUBJECT_ID_SNAPSHOT_KEY = "yandexIamSubjectId";
export const IAM_SUBJECT_AMBIGUOUS_SNAPSHOT_KEY = "yandexIamSubjectIdAmbiguous";

// Keycloak keeps the spaces around a role or client name, but dopusk stores and grants the trimmed
// name: roles that differ only by those spaces are one role here, and every forbidden-role check
// compares this form.
export function canonicalRoleName(name: string): string {
  return name.trim();
}

function roleNameSchema(message?: string) {
  return z.string().overwrite(canonicalRoleName).min(1, message);
}

const keycloakForbiddenRolesSchema = z
  .object({
    realm: z.array(roleNameSchema()).default([]),
    clients: z.record(roleNameSchema(), z.array(roleNameSchema())).default({}),
  })
  .strict();

export type KeycloakForbiddenRolesConfig = z.input<typeof keycloakForbiddenRolesSchema>;
export type ParsedKeycloakForbiddenRoles = z.output<typeof keycloakForbiddenRolesSchema>;

const keycloakPersonAttributesSchema = z
  .object({
    title: z.string().trim().min(1).default(DEFAULT_PERSON_ATTRIBUTES.title),
    team: z.string().trim().min(1).default(DEFAULT_PERSON_ATTRIBUTES.team),
    yandexIamSubjectId: z.string().trim().min(1).optional(),
    federationNameId: z.string().trim().min(1).optional(),
  })
  .strict();

export type ParsedKeycloakPersonAttributes = z.output<typeof keycloakPersonAttributesSchema>;

const keycloakImportSchema = z
  .object({
    excludeGroups: z.array(z.string().trim().min(1)).optional(),
    excludeAccounts: z.array(z.string().trim().min(1)).optional(),
    serviceAccounts: z.array(z.string().trim().min(1)).optional(),
    legacyAccounts: z.array(z.string().trim().min(1)).optional(),
    externalAccounts: z.array(z.string().trim().min(1)).optional(),
  })
  .strict();

export function parseDirectRoleId(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.startsWith("realm:")) {
    const role = canonicalRoleName(trimmed.slice("realm:".length));
    return role.length > 0 ? `realm:${role}` : null;
  }
  if (trimmed.startsWith("client:")) {
    const rest = trimmed.slice("client:".length);
    const sep = rest.indexOf(":");
    if (sep <= 0) return null;
    const client = canonicalRoleName(rest.slice(0, sep));
    const role = canonicalRoleName(rest.slice(sep + 1));
    return client.length > 0 && role.length > 0 ? `client:${client}:${role}` : null;
  }
  return null;
}

const directRoleIdSchema = z
  .string()
  .refine(
    (value) => parseDirectRoleId(value) !== null,
    "Role identifier must be realm:<name> or client:<client>:<name>",
  )
  .overwrite((value) => parseDirectRoleId(value) ?? value);

export const keycloakDirectRolesSchema = z
  .object({
    mode: z.enum(KEYCLOAK_DIRECT_ROLES_MODES).default("remove"),
    keep: z.array(directRoleIdSchema).default([]),
  })
  .strict();

export type KeycloakDirectRolesConfig = z.output<typeof keycloakDirectRolesSchema>;

export const keycloakConnectionSchema = z
  .object({
    baseUrl: httpBaseUrlSchema,
    realm: z.string().trim().min(1, "Keycloak realm is required"),
    clientId: z.string().trim().min(1, "Keycloak clientId is required"),
    forbiddenRoles: keycloakForbiddenRolesSchema.optional(),
    personAttributes: keycloakPersonAttributesSchema.optional(),
    import: keycloakImportSchema.optional(),
    protectedAccounts: z.array(z.string().trim().min(1)).optional(),
    actionLifespanSeconds: z.number().int().positive().optional(),
    nameFormat: z.enum(KEYCLOAK_NAME_FORMATS).optional(),
    directRoles: keycloakDirectRolesSchema.optional(),
  })
  .strict();

export type KeycloakConnectionConfig = z.output<typeof keycloakConnectionSchema>;

const keycloakClientRoleRefSchema = z.object({
  client: roleNameSchema("Client ID is required"),
  role: roleNameSchema("Role name is required"),
});

export type KeycloakClientRoleRef = z.output<typeof keycloakClientRoleRefSchema>;

export interface KeycloakExternalRef extends ExternalRef {
  readonly object: string;
  readonly realmRoles?: readonly string[];
  readonly clientRoles?: readonly KeycloakClientRoleRef[];
}

const groupSnapshotRolesSchema = z.object({
  realmRoles: z.array(roleNameSchema()).catch([]),
  clientRoles: z.array(keycloakClientRoleRefSchema).catch([]),
});

function roleKeys(roles: Pick<KeycloakExternalRef, "realmRoles" | "clientRoles">): Set<string> {
  return new Set([
    ...(roles.realmRoles ?? []).map((role) => `realm:${canonicalRoleName(role)}`),
    ...(roles.clientRoles ?? []).map(
      ({ client, role }) => `client:${canonicalRoleName(client)}:${canonicalRoleName(role)}`,
    ),
  ]);
}

function diffObject(
  ref: KeycloakExternalRef,
  attrs: ExternalObject["attrs"] | undefined,
): ObjectDiff {
  const expected = roleKeys(ref);
  const actual = roleKeys(groupSnapshotRolesSchema.parse(attrs ?? {}));
  return {
    expectedRoles: [...expected],
    missing: [...expected].filter((role) => !actual.has(role)).sort(),
    extra: [...actual].filter((role) => !expected.has(role)).sort(),
  };
}

export type KeycloakRoleTarget =
  | { readonly kind: "realm"; readonly name: string }
  | { readonly kind: "client"; readonly client: string; readonly name: string };

const defaultForbiddenRealmSet = new Set<string>(DEFAULT_FORBIDDEN_REALM_ROLES);
const defaultForbiddenClientSet = new Set<string>(DEFAULT_FORBIDDEN_CLIENTS);

function normalizeForbiddenRoles(
  config?: KeycloakForbiddenRolesConfig,
): ParsedKeycloakForbiddenRoles {
  if (!config) {
    return { realm: [], clients: {} };
  }
  return keycloakForbiddenRolesSchema.parse(config);
}

export function isKeycloakRoleForbidden(
  role: KeycloakRoleTarget,
  extra?: KeycloakForbiddenRolesConfig,
): boolean {
  const parsed = normalizeForbiddenRoles(extra);
  const name = canonicalRoleName(role.name);
  if (role.kind === "realm") {
    return defaultForbiddenRealmSet.has(name) || parsed.realm.includes(name);
  }
  const client = canonicalRoleName(role.client);
  if (defaultForbiddenClientSet.has(client)) {
    return true;
  }
  const clientRoles = Object.hasOwn(parsed.clients, client) ? parsed.clients[client] : undefined;
  return clientRoles ? clientRoles.includes(name) : false;
}

const groupPathSchema = z
  .string()
  .trim()
  .min(2, "Group path must start with '/' and name a group")
  .refine(
    (value) => value.startsWith("/") && !value.endsWith("/") && !value.includes("//"),
    "Group path must start with '/' without trailing or empty segments",
  )
  .refine(
    (value) =>
      value
        .slice(1)
        .split("/")
        .every((segment) => segment !== "." && segment !== ".."),
    "Group path must not contain '.' or '..' segments",
  );

function createKeycloakExternalRefSchema(
  forbiddenRoles?: KeycloakForbiddenRolesConfig,
): z.ZodType<KeycloakExternalRef> {
  const normalized = normalizeForbiddenRoles(forbiddenRoles);
  return z
    .object({
      object: groupPathSchema,
      realmRoles: z.array(roleNameSchema()).optional(),
      clientRoles: z.array(keycloakClientRoleRefSchema).optional(),
    })
    .superRefine((ref, ctx) => {
      if (ref.realmRoles) {
        for (let i = 0; i < ref.realmRoles.length; i += 1) {
          const roleName = ref.realmRoles[i];
          if (roleName && isKeycloakRoleForbidden({ kind: "realm", name: roleName }, normalized)) {
            ctx.addIssue({
              code: "custom",
              path: ["realmRoles", i],
              message: `Realm role "${roleName}" is forbidden`,
            });
          }
        }
      }
      if (ref.clientRoles) {
        for (let i = 0; i < ref.clientRoles.length; i += 1) {
          const entry = ref.clientRoles[i];
          if (
            entry &&
            isKeycloakRoleForbidden(
              { kind: "client", client: entry.client, name: entry.role },
              normalized,
            )
          ) {
            ctx.addIssue({
              code: "custom",
              path: ["clientRoles", i],
              message: `Client role "${entry.client}:${entry.role}" is forbidden`,
            });
          }
        }
      }
    });
}

const keycloakExternalRefSchema: z.ZodType<KeycloakExternalRef> = createKeycloakExternalRefSchema();

const KEYCLOAK_CONNECTOR_CAPABILITIES = [
  "ensureAccount",
  "disableAccount",
  "enableAccount",
  "ensureEntitlement",
] as const;

export const KEYCLOAK_CONNECTOR_SCHEMA: ConnectorSchema<KeycloakExternalRef> = {
  type: KEYCLOAK_CONNECTOR_TYPE,
  capabilities: KEYCLOAK_CONNECTOR_CAPABILITIES,
  externalRef: keycloakExternalRefSchema,
  namingPath(object) {
    const path = groupPathSchema.safeParse(object);
    return path.success ? path.data.slice(1) : null;
  },
  diffObject,
  accountDirectory: "external",
  credentialLabel: "client_secret",
  credentialName: "Keycloak client secret",
  supportsGroupImport: true,
  connectionSchema: keycloakConnectionSchema,
  secretKeys: ["clientSecretEnv"],
};

function extractForbiddenRolesFromConnection(connection: unknown): ParsedKeycloakForbiddenRoles {
  if (connection && typeof connection === "object" && "forbiddenRoles" in connection) {
    const raw = (connection as { forbiddenRoles?: unknown }).forbiddenRoles;
    if (raw !== undefined) {
      return keycloakForbiddenRolesSchema.parse(raw);
    }
  }
  return { realm: [], clients: {} };
}

export function createKeycloakConnectorSchema(
  connection?: unknown,
): ConnectorSchema<KeycloakExternalRef> {
  const forbiddenRoles = extractForbiddenRolesFromConnection(connection);
  return {
    ...KEYCLOAK_CONNECTOR_SCHEMA,
    externalRef: createKeycloakExternalRefSchema(forbiddenRoles),
  };
}
