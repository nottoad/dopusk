import type { ConnectorSchema } from "@dopusk/connector-kit";
import { z } from "zod";

export const githubOrgSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .max(39);

export const githubTeamSlugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9_-]+$/);

const objectSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^(?:org:[a-z0-9-]+|team:[a-z0-9-]+\/[a-z0-9_-]+|repo:[a-z0-9-]+\/[a-z0-9_.-]+)$/);

export function parseGitHubObject(value: string) {
  const parsed = objectSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const [kind, path] = parsed.data.split(":");
  if (!path) return undefined;
  const [org, slug] = path.split("/");
  if (!githubOrgSchema.safeParse(org).success || org === undefined) return undefined;
  if (kind === "org") return { kind, org } as const;
  if (kind === "team" && slug) return { kind, org, slug } as const;
  if (kind === "repo" && slug && slug !== "." && slug !== "..") return { kind, org, slug } as const;
  return undefined;
}

function levels(object: string): readonly string[] | null {
  switch (parseGitHubObject(object)?.kind) {
    case "org":
      return ["member"];
    case "team":
      return ["member", "maintainer"];
    case "repo":
      return ["read", "triage", "moderate", "write", "maintain", "admin"];
    default:
      return null;
  }
}

export const githubExternalRefSchema = z
  .strictObject({
    object: objectSchema,
    level: z.string(),
    maxLevel: z.string().optional(),
  })
  .superRefine(({ object, level, maxLevel }, ctx) => {
    const available = levels(object);
    if (!available) {
      ctx.addIssue({ code: "custom", path: ["object"], message: "Invalid GitHub object" });
      return;
    }
    const minimum = available.indexOf(level);
    if (minimum === -1) {
      ctx.addIssue({ code: "custom", path: ["level"], message: "Invalid GitHub access level" });
    }
    if (maxLevel !== undefined && available.indexOf(maxLevel) < Math.max(0, minimum)) {
      ctx.addIssue({ code: "custom", path: ["maxLevel"], message: "Invalid GitHub maximum level" });
    }
  });

export type GitHubExternalRef = z.output<typeof githubExternalRefSchema>;

const idSchema = z.number().int().positive();
// z.url reports an unparseable value, and the refinement still runs on it: it inspects only a URL
// that parses.
const baseUrlSchema = z.url({ protocol: /^https?$/ }).refine((value) => {
  const url = URL.parse(value);
  return url === null || (!url.username && !url.password && !url.search && !url.hash);
}, "Expected a GitHub API URL without credentials, query, or fragment");
const accountKey = z.string().trim().min(1).toLowerCase();

export const githubConnectionSchema = z
  .strictObject({
    baseUrl: baseUrlSchema.default("https://api.github.com"),
    org: githubOrgSchema,
    appId: idSchema.optional(),
    clientId: z
      .string()
      .regex(/^[a-zA-Z0-9]+(?:\.[a-zA-Z0-9]+)*$/)
      .optional(),
    installationId: idSchema.optional(),
    scope: z
      .strictObject({
        teams: z.array(githubTeamSlugSchema).optional(),
        org: z.boolean().optional(),
        repos: z.literal(false).optional(),
      })
      .optional(),
    protectedAccounts: z.array(accountKey).optional(),
    import: z
      .strictObject({
        excludeTeams: z.array(githubTeamSlugSchema).optional(),
        excludeAccounts: z.array(accountKey).optional(),
      })
      .optional(),
  })
  .refine(({ appId, clientId }) => (appId === undefined) !== (clientId === undefined), {
    path: ["clientId"],
    message: "Set either appId or clientId",
  });

export type GitHubConnection = z.output<typeof githubConnectionSchema>;

export const GITHUB_CONNECTOR_TYPE = "github";

export const GITHUB_CONNECTOR_SCHEMA: ConnectorSchema<GitHubExternalRef> = {
  type: GITHUB_CONNECTOR_TYPE,
  capabilities: [],
  externalRef: githubExternalRefSchema,
  levels,
  accountDirectory: "external",
  credentialLabel: "app_private_key",
  credentialName: "GitHub App private key",
  credentialExpires: false,
  connectionSchema: githubConnectionSchema,
  secretKeys: ["privateKeyEnv"],
};

export function createGitHubConnectorSchema(
  connection: Readonly<Record<string, unknown>>,
): ConnectorSchema<GitHubExternalRef> {
  const parsed = githubConnectionSchema.safeParse(connection);
  if (!parsed.success) return GITHUB_CONNECTOR_SCHEMA;
  const { org, scope } = parsed.data;
  const teams = scope?.teams === undefined ? undefined : new Set(scope.teams);
  const excludedTeams = new Set(parsed.data.import?.excludeTeams);
  return {
    ...GITHUB_CONNECTOR_SCHEMA,
    supportsGroupImport: true,
    groupImportRequiresAccessLevel: true,
    capabilities:
      scope?.org === true ? (["disableAccount"] as const) : GITHUB_CONNECTOR_SCHEMA.capabilities,
    inScope: (_connection, object) => {
      if (object === undefined) return true;
      const ref = parseGitHubObject(object);
      if (ref?.org !== org) return false;
      if (ref.kind === "org") return scope?.org !== false;
      return ref.kind === "team" && (teams?.has(ref.slug) ?? true);
    },
    groupImportExcluded: (object) => {
      const ref = parseGitHubObject(object);
      return ref?.kind === "team" && excludedTeams.has(ref.slug);
    },
  };
}
