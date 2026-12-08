import { httpBaseUrlSchema, normalizeEmail } from "@dopusk/config";
import type { ConnectorSchema, ExternalRef } from "@dopusk/connector-kit";
import { z } from "zod";

export const SENTRY_CONNECTOR_TYPE = "sentry";
export const SENTRY_ORG_ROLE_OBJECT = "orgRole";
export const SENTRY_ORG_ROLES = ["member", "admin", "manager", "owner"] as const;
export type SentryOrgRole = (typeof SENTRY_ORG_ROLES)[number];

const slug = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9][a-z0-9_-]*$/, "Expected a slug");
const teamObject = /^team:([a-z0-9][a-z0-9_-]*)$/;

export type SentryObject =
  | { readonly kind: "orgRole" }
  | { readonly kind: "team"; readonly slug: string };

export function parseSentryObject(value: string): SentryObject | undefined {
  const normalized = value.trim().toLowerCase();
  if (normalized === SENTRY_ORG_ROLE_OBJECT.toLowerCase()) return { kind: "orgRole" };
  const team = teamObject.exec(normalized)?.[1];
  return team ? { kind: "team", slug: team } : undefined;
}

const object = z
  .string()
  .transform((value) => parseSentryObject(value))
  .refine(
    (parsed): parsed is SentryObject => parsed !== undefined,
    'Expected "orgRole" or "team:<slug>"',
  )
  .transform((parsed) => (parsed.kind === "orgRole" ? parsed.kind : `team:${parsed.slug}`));
const orgRole = z.enum(SENTRY_ORG_ROLES);

// An `orgRole` reference without a role grants the base role `member`; a team membership has none.
export const sentryExternalRefSchema = z
  .strictObject({ object, level: orgRole.optional(), maxLevel: orgRole.optional() })
  .superRefine(({ object, level, maxLevel }, ctx) => {
    if (object === SENTRY_ORG_ROLE_OBJECT) {
      if (level !== undefined && maxLevel !== undefined && rank(maxLevel) < rank(level)) {
        ctx.addIssue({
          code: "custom",
          path: ["maxLevel"],
          message: "Maximum role must not be below the role",
        });
      }
      return;
    }
    for (const path of ["level", "maxLevel"] as const) {
      if (path === "level" ? level !== undefined : maxLevel !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: [path],
          message: "A team membership carries no organization role",
        });
      }
    }
  })
  .transform(
    ({ object, level, maxLevel }): SentryExternalRef =>
      object === SENTRY_ORG_ROLE_OBJECT
        ? { object, level: level ?? "member", ...(maxLevel === undefined ? {} : { maxLevel }) }
        : { object },
  );

export interface SentryExternalRef extends ExternalRef {
  // Set for `orgRole`; absent for a team membership.
  readonly level?: SentryOrgRole;
  readonly maxLevel?: SentryOrgRole;
}

export function rank(role: string): number {
  return SENTRY_ORG_ROLES.indexOf(role as SentryOrgRole);
}

const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
const baseUrl = httpBaseUrlSchema.refine((value) => {
  const url = new URL(value);
  return (
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    (url.protocol === "https:" || LOOPBACK_HOSTS.includes(url.hostname))
  );
}, "Expected an HTTPS Sentry URL without credentials, query, or fragment, or a loopback HTTP URL");
const caCert = z
  .string()
  .trim()
  .regex(
    /^(?:-----BEGIN CERTIFICATE-----\r?\n(?:[A-Za-z0-9+/]+={0,2}\r?\n)+-----END CERTIFICATE-----\s*)+$/,
    "Expected PEM certificate blocks",
  );
const accountKey = z
  .string()
  .transform(normalizeEmail)
  .refine((value) => value.length > 0, "Expected an account");
const importName = z.string().trim().min(1);

export const sentryConnectionSchema = z.strictObject({
  baseUrl,
  organizationSlug: slug,
  createAccounts: z.boolean().optional(),
  sendInvite: z.boolean().optional(),
  caCert: caCert.optional(),
  protectedAccounts: z.array(accountKey).optional(),
  import: z
    .strictObject({
      excludeGroups: z.array(importName).optional(),
      excludeAccounts: z.array(importName).optional(),
      serviceAccounts: z.array(importName).optional(),
      legacyAccounts: z.array(importName).optional(),
      externalAccounts: z.array(importName).optional(),
    })
    .optional(),
});

export type SentryConnection = z.output<typeof sentryConnectionSchema>;

export const SENTRY_CONNECTOR_SCHEMA: ConnectorSchema<SentryExternalRef> = {
  type: SENTRY_CONNECTOR_TYPE,
  capabilities: ["disableAccount"],
  externalRef: sentryExternalRefSchema,
  levels: (object) => (object === SENTRY_ORG_ROLE_OBJECT ? SENTRY_ORG_ROLES : null),
  accountDirectory: "external",
  credentialLabel: "auth_token",
  credentialName: "Sentry auth token",
  connectionSchema: sentryConnectionSchema,
  secretKeys: ["tokenEnv"],
};

export function createSentryConnectorSchema(
  connection: Readonly<Record<string, unknown>>,
): ConnectorSchema<SentryExternalRef> {
  const parsed = sentryConnectionSchema.safeParse(connection);
  if (!parsed.success) return SENTRY_CONNECTOR_SCHEMA;
  const excluded = new Set(parsed.data.import?.excludeGroups);
  return {
    ...SENTRY_CONNECTOR_SCHEMA,
    capabilities:
      parsed.data.createAccounts === true
        ? ["ensureAccount", "disableAccount"]
        : ["disableAccount"],
    supportsGroupImport: true,
    inScope: (_connection, object) =>
      object === undefined || parseSentryObject(object) !== undefined,
    groupImportExcluded: (object) => excluded.has(object),
  };
}
