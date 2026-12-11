import { httpBaseUrlSchema } from "@dopusk/config";
import type { ConnectorSchema } from "@dopusk/connector-kit";
import { z } from "zod";

const GITLAB_ACCESS_LEVELS = {
  guest: 10,
  reporter: 20,
  developer: 30,
  maintainer: 40,
  owner: 50,
} as const;

const GITLAB_ACCESS_LEVEL_NAMES = [
  "guest",
  "reporter",
  "developer",
  "maintainer",
  "owner",
] as const;

export type GitLabAccessLevel = (typeof GITLAB_ACCESS_LEVEL_NAMES)[number];

const LEVEL_CODE_TO_NAME: Readonly<Record<number, GitLabAccessLevel>> = {
  10: "guest",
  20: "reporter",
  30: "developer",
  40: "maintainer",
  50: "owner",
};

export function gitlabAccessLevelToNumber(level: GitLabAccessLevel): number {
  return GITLAB_ACCESS_LEVELS[level];
}

export function formatGitLabAccessLevel(code: number): string {
  return LEVEL_CODE_TO_NAME[code] ?? String(code);
}

export type GitLabObjectKind = "group" | "project";

export interface ParsedGitLabObject {
  readonly kind: GitLabObjectKind;
  readonly path: string;
  readonly canonical: string;
}

function isValidGitLabPath(path: string): boolean {
  return path
    .split("/")
    .every((segment) => /^[\w.-]+$/.test(segment) && segment !== "." && segment !== "..");
}

export function parseGitLabObject(raw: string): ParsedGitLabObject | null {
  const colonIdx = raw.indexOf(":");
  if (colonIdx === -1) {
    return null;
  }
  const kind = raw.slice(0, colonIdx);
  const path = raw.slice(colonIdx + 1);
  if (kind !== "group" && kind !== "project") {
    return null;
  }
  if (!isValidGitLabPath(path)) {
    return null;
  }
  return { kind, path, canonical: `${kind}:${path}` };
}

const gitlabObjectRefSchema = z
  .string()
  .min(1, "GitLab object is required")
  .refine((value) => parseGitLabObject(value) !== null, {
    message: "Expected 'group:<path>' or 'project:<path>' without leading/trailing slashes",
  });

const gitlabLevelSchema = z.enum(GITLAB_ACCESS_LEVEL_NAMES);

export const gitlabExternalRefSchema = z
  .object({
    object: gitlabObjectRefSchema,
    level: gitlabLevelSchema,
    maxLevel: gitlabLevelSchema.optional(),
  })
  .refine(
    ({ level, maxLevel }) =>
      maxLevel === undefined ||
      gitlabAccessLevelToNumber(level) <= gitlabAccessLevelToNumber(maxLevel),
    { path: ["maxLevel"], message: "Maximum level must be at least the default level" },
  );

export type GitLabExternalRef = z.output<typeof gitlabExternalRefSchema>;

export const GITLAB_CONNECTOR_TYPE = "gitlab";

const GITLAB_CONNECTOR_CAPABILITIES = ["ensureAccount", "disableAccount", "enableAccount"] as const;

export const DEFAULT_GITLAB_PROTECTED_ACCOUNTS = ["root"] as const;

function stripKindPrefix(kind: GitLabObjectKind, value: string): string | null {
  const ownPrefix = `${kind}:`;
  const otherPrefix = kind === "group" ? "project:" : "group:";
  if (value.startsWith(otherPrefix)) {
    return null;
  }
  const stripped = value.startsWith(ownPrefix) ? value.slice(ownPrefix.length) : value;
  return isValidGitLabPath(stripped) ? stripped : null;
}

function makeScopePathSchema(kind: GitLabObjectKind) {
  return z
    .string()
    .trim()
    .min(1, "Scope path cannot be empty")
    .refine((value) => stripKindPrefix(kind, value) !== null, {
      message: `Expected a valid GitLab ${kind} path`,
    });
}

const gitlabScopeSchema = z
  .object({
    groups: z.array(makeScopePathSchema("group")).optional(),
    projects: z.array(makeScopePathSchema("project")).optional(),
    groupTrees: z.array(makeScopePathSchema("group")).optional(),
    treeProjects: z.boolean().optional(),
    // Enforced on user creation and disabling; not enforced on membership grant/revoke.
    usernamePrefix: z.string().trim().min(1).optional(),
  })
  .strict();

export type GitLabScope = z.output<typeof gitlabScopeSchema>;

const gitlabImportSchema = z
  .object({
    excludeGroups: z.array(z.string().trim().min(1)).optional(),
    excludeAccounts: z.array(z.string().trim().min(1)).optional(),
    serviceAccounts: z.array(z.string().trim().min(1)).optional(),
    legacyAccounts: z.array(z.string().trim().min(1)).optional(),
    externalAccounts: z.array(z.string().trim().min(1)).optional(),
  })
  .strict();

export const GITLAB_SERVICE_CREDENTIAL_SCOPES = [
  "api",
  "read_api",
  "read_repository",
  "write_repository",
  "read_registry",
  "write_registry",
  "read_virtual_registry",
  "write_virtual_registry",
  "create_runner",
  "manage_runner",
  "ai_features",
  "k8s_proxy",
  "self_rotate",
  "read_observability",
  "write_observability",
] as const;

export type GitLabServiceCredentialScope = (typeof GITLAB_SERVICE_CREDENTIAL_SCOPES)[number];

export const DEFAULT_GITLAB_SERVICE_CREDENTIAL_SCOPES: readonly GitLabServiceCredentialScope[] = [
  "read_api",
];
export const DEFAULT_GITLAB_SERVICE_CREDENTIAL_MAX_LEVEL: GitLabAccessLevel = "developer";
export const DEFAULT_GITLAB_SERVICE_CREDENTIAL_MAX_DAYS = 365;

const gitlabServiceCredentialsSchema = z
  .object({
    enabled: z.boolean().default(false),
    scopes: z
      .array(z.enum(GITLAB_SERVICE_CREDENTIAL_SCOPES))
      .min(1, "At least one scope is required")
      .refine(
        (scopes) => new Set(scopes).size === scopes.length,
        "Service credential scopes must not contain duplicates",
      )
      .default([...DEFAULT_GITLAB_SERVICE_CREDENTIAL_SCOPES]),
    maxLevel: gitlabLevelSchema.default(DEFAULT_GITLAB_SERVICE_CREDENTIAL_MAX_LEVEL),
    maxDays: z
      .number()
      .int()
      .min(1)
      .max(DEFAULT_GITLAB_SERVICE_CREDENTIAL_MAX_DAYS)
      .default(DEFAULT_GITLAB_SERVICE_CREDENTIAL_MAX_DAYS),
  })
  .strict();

export type GitLabServiceCredentialsConfig = z.output<typeof gitlabServiceCredentialsSchema>;

const GITLAB_OIDC_UID_FIELDS = ["sub", "login"] as const;

export type GitLabOidcUidField = (typeof GITLAB_OIDC_UID_FIELDS)[number];

export const gitlabConnectionSchema = z
  .object({
    baseUrl: httpBaseUrlSchema,
    oidcProvider: z.string().trim().min(1).optional(),
    // Identity account field GitLab keeps as the identity's extern_uid; "sub" when omitted.
    oidcUidField: z.enum(GITLAB_OIDC_UID_FIELDS).optional(),
    createAccounts: z.boolean().optional(),
    scope: gitlabScopeSchema.optional(),
    import: gitlabImportSchema.optional(),
    protectedAccounts: z.array(z.string().trim().min(1)).optional(),
    serviceCredentials: gitlabServiceCredentialsSchema.optional(),
  })
  .strict()
  .superRefine((connection, ctx) => {
    if (connection.createAccounts === true && !connection.oidcProvider) {
      ctx.addIssue({
        code: "custom",
        path: ["oidcProvider"],
        message: "GitLab connection.oidcProvider is required when account creation is enabled",
      });
    }
    if (connection.oidcUidField !== undefined && !connection.oidcProvider) {
      ctx.addIssue({
        code: "custom",
        path: ["oidcUidField"],
        message: "GitLab connection.oidcProvider is required when oidcUidField is set",
      });
    }
  });

export type GitLabConnectionConfig = z.output<typeof gitlabConnectionSchema>;

export const GITLAB_CONNECTOR_SCHEMA: ConnectorSchema<GitLabExternalRef> = {
  type: GITLAB_CONNECTOR_TYPE,
  capabilities: GITLAB_CONNECTOR_CAPABILITIES,
  externalRef: gitlabExternalRefSchema,
  levels: (object) => (parseGitLabObject(object) ? GITLAB_ACCESS_LEVEL_NAMES : null),
  ancestors: (object) => {
    const parsed = parseGitLabObject(object);
    if (!parsed) return [];
    const segments = parsed.path.split("/");
    const ancestors: string[] = [];
    while (segments.length > 1) {
      segments.pop();
      ancestors.push(`group:${segments.join("/")}`);
    }
    return ancestors;
  },
  inScope: (connection, object) => {
    const scope = resolveGitLabAllowedScope(connection?.scope);
    return object === undefined ? scope.restricted : isObjectAllowedByScope(object, scope);
  },
  importLoginAllowed: (connection, login) => {
    const prefix = scopeRecord(connection?.scope)?.usernamePrefix;
    return (
      typeof prefix !== "string" || isLoginAllowedByScope(login ?? "", { usernamePrefix: prefix })
    );
  },
  accountDirectory: "external",
  credentialLabel: "admin_token",
  credentialName: "GitLab admin token",
  supportsCredentialExpiryLookup: true,
  supportsGroupImport: true,
  groupImportRequiresAccessLevel: true,
  membershipProtectedAccounts: DEFAULT_GITLAB_PROTECTED_ACCOUNTS,
  connectionSchema: gitlabConnectionSchema,
  secretKeys: ["tokenEnv"],
};

export function createGitLabConnectorSchema(
  connection: Readonly<Record<string, unknown>>,
): ConnectorSchema<GitLabExternalRef> {
  const parsed = gitlabConnectionSchema.safeParse(connection);
  if (!parsed.success || parsed.data.serviceCredentials?.enabled !== true) {
    return GITLAB_CONNECTOR_SCHEMA;
  }
  return {
    ...GITLAB_CONNECTOR_SCHEMA,
    capabilities: [...GITLAB_CONNECTOR_CAPABILITIES, "credentials"] as const,
  };
}

export interface GitLabAllowedScope {
  readonly restricted: boolean;
  readonly groups: readonly string[];
  readonly projects: readonly string[];
  readonly groupTrees: readonly string[];
  readonly treeProjects: boolean;
  readonly allowedObjects: ReadonlySet<string>;
}

function scopeRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Readonly<Record<string, unknown>>;
}

function scopePaths(entries: unknown, kind: GitLabObjectKind): string[] {
  if (!Array.isArray(entries)) return [];
  const paths = new Set<string>();
  for (const entry of entries) {
    const path = typeof entry === "string" ? stripKindPrefix(kind, entry.trim()) : null;
    if (path !== null) paths.add(path);
  }
  return [...paths];
}

export function resolveGitLabAllowedScope(value?: unknown): GitLabAllowedScope {
  const scope = scopeRecord(value);
  const groups = scopePaths(scope?.groups, "group");
  const projects = scopePaths(scope?.projects, "project");
  return {
    restricted:
      Array.isArray(scope?.groups) ||
      Array.isArray(scope?.projects) ||
      Array.isArray(scope?.groupTrees),
    groups,
    projects,
    groupTrees: scopePaths(scope?.groupTrees, "group"),
    treeProjects: scope?.treeProjects === true,
    allowedObjects: new Set([
      ...groups.map((path) => `group:${path}`),
      ...projects.map((path) => `project:${path}`),
    ]),
  };
}

export function isObjectAllowedByScope(object: string, scope: GitLabAllowedScope): boolean {
  if (!scope.restricted || scope.allowedObjects.has(object)) {
    return true;
  }
  const parsed = parseGitLabObject(object);
  if (!parsed || (parsed.kind === "project" && !scope.treeProjects)) {
    return false;
  }
  return scope.groupTrees.some(
    (root) =>
      (parsed.kind === "group" && parsed.path === root) || parsed.path.startsWith(`${root}/`),
  );
}

export function isLoginAllowedByScope(login: string, scope?: GitLabScope): boolean {
  const prefix = scope?.usernamePrefix?.trim();
  if (!prefix) {
    return true;
  }
  return login.startsWith(prefix);
}

export function resolveGitLabProtectedAccounts(
  configured?: readonly string[],
): ReadonlySet<string> {
  const protectedSet = new Set<string>();
  for (const entry of [...DEFAULT_GITLAB_PROTECTED_ACCOUNTS, ...(configured ?? [])]) {
    const normalized = entry.trim().toLowerCase();
    if (normalized.length > 0) {
      protectedSet.add(normalized);
    }
  }
  return protectedSet;
}
