import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type KubernetesConnection,
  kubernetesConnectionSchema,
} from "../../packages/connector-kubernetes/src/schema";

export const VERIFY_CONFIG_FILE_ENV = "DOPUSK_VERIFY_CONFIG";
export const KEYCLOAK_BASE_URL_ENV = "DOPUSK_VERIFY_KEYCLOAK_BASE_URL";
export const KEYCLOAK_CLIENT_SECRET_ENV = "DOPUSK_VERIFY_KEYCLOAK_CLIENT_SECRET";
export const GITLAB_BASE_URL_ENV = "DOPUSK_VERIFY_GITLAB_BASE_URL";
export const GITLAB_TOKEN_ENV = "DOPUSK_VERIFY_GITLAB_TOKEN";
const KUBERNETES_SERVER_ENV = "DOPUSK_VERIFY_KUBERNETES_SERVER";
const KUBERNETES_TOKEN_ENV = "DOPUSK_VERIFY_KUBERNETES_TOKEN";
export const DEFAULT_VERIFY_CONFIG_FILE = "verify-connectors.yaml";

export type Env = Readonly<Record<string, string | undefined>>;

export interface CheckPermsConfig {
  readonly protectedUsers: readonly string[];
  readonly unprotectedUser: string;
  readonly privilegedGroup: string;
  readonly forbiddenRealmRoles: readonly string[];
  readonly forbiddenCompositeRoles: readonly string[];
  readonly benignCompositeRoles: readonly string[];
}

export interface KeycloakVerifyConfig {
  readonly baseUrl: string;
  readonly realm: string;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly testRealm: true;
  // A single path segment: the suite creates this top-level group and points every probe at it.
  readonly group: string;
  readonly role: string;
  readonly checkPerms: CheckPermsConfig;
}

export interface GitLabVerifyConfig {
  readonly baseUrl: string;
  readonly token: string;
  readonly testGroup: string;
  readonly usernamePrefix: string;
  readonly oidcProvider: string;
}

export interface VerifyConfig {
  readonly keycloak: KeycloakVerifyConfig;
  readonly gitlab: GitLabVerifyConfig;
  readonly emailDomain: string;
}

export interface KubernetesVerifyConfig {
  readonly connection: KubernetesConnection;
  readonly token: string;
  readonly testNamespace: string;
}

// Anything that stops the suite before its first call.
export class VerifyRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VerifyRefusedError";
  }
}

const SECRET_ENV = [
  [KEYCLOAK_CLIENT_SECRET_ENV, "secret"],
  [GITLAB_TOKEN_ENV, "secret"],
  [KEYCLOAK_BASE_URL_ENV, "address"],
  [GITLAB_BASE_URL_ENV, "address"],
  [KUBERNETES_TOKEN_ENV, "secret"],
  [KUBERNETES_SERVER_ENV, "address"],
] as const;

// Values and hosts that must never reach the output.
export function sensitiveValues(env: Env): string[] {
  const values = new Set<string>();
  for (const [name, kind] of SECRET_ENV) {
    const value = env[name]?.trim();
    if (!value) continue;
    values.add(value);
    if (kind === "address") {
      try {
        const { host, hostname } = new URL(value);
        values.add(host).add(hostname);
      } catch {
        // Refused later; the raw value is redacted all the same.
      }
    }
  }
  return [...values].sort((a, b) => b.length - a.length);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(detail: string): VerifyRefusedError {
  return new VerifyRefusedError(`invalid verification configuration: ${detail}`);
}

function mapping(
  parent: Record<string, unknown>,
  key: string,
  path: string,
): Record<string, unknown> {
  const value = parent[key];
  if (!isRecord(value)) throw invalid(`${path}.${key} must be a mapping`);
  return value;
}

function optionalText(parent: Record<string, unknown>, key: string): string | undefined {
  const value = parent[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function requiredText(parent: Record<string, unknown>, key: string, path: string): string {
  const value = optionalText(parent, key);
  if (value === undefined) throw invalid(`${path}.${key} must be a non-empty string`);
  return value;
}

function requiredList(parent: Record<string, unknown>, key: string, path: string): string[] {
  const raw = parent[key];
  if (!Array.isArray(raw) || raw.length === 0 || raw.some((item) => typeof item !== "string")) {
    throw invalid(`${path}.${key} must be a non-empty list of names`);
  }
  return raw.map((item) => requiredText({ [key]: item }, key, path));
}

function readAddress(env: Env, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new VerifyRefusedError(`${name} is not set`);
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new VerifyRefusedError(`${name} is not a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new VerifyRefusedError(`${name} must be an http or https URL`);
  }
  return value;
}

function readSecret(env: Env, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new VerifyRefusedError(`${name} is not set`);
  return value;
}

function readVerifyRoot(env: Env, yaml: string | undefined): Record<string, unknown> {
  if (yaml === undefined) {
    const file = resolve(env[VERIFY_CONFIG_FILE_ENV]?.trim() || DEFAULT_VERIFY_CONFIG_FILE);
    try {
      yaml = readFileSync(file, "utf8");
    } catch (error) {
      const reason = error instanceof Error ? error.message : "unable to read";
      throw new VerifyRefusedError(
        `cannot read the verification configuration ${file} (${reason})`,
      );
    }
  }

  let root: unknown;
  try {
    root = Bun.YAML.parse(yaml);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "invalid YAML";
    throw invalid(reason);
  }
  if (!isRecord(root)) throw invalid("expected a mapping");
  return root;
}

export function loadKubernetesVerifyConfig(
  env: Env,
  yaml: string | undefined,
): KubernetesVerifyConfig {
  const kubernetes = mapping(readVerifyRoot(env, yaml), "kubernetes", "the root");
  const testNamespace = requiredText(kubernetes, "testNamespace", "kubernetes");
  const prefix = requiredText(kubernetes, "prefix", "kubernetes");
  if (!prefix.startsWith("dopusk-verify-")) {
    throw new VerifyRefusedError("kubernetes.prefix must start with dopusk-verify-");
  }
  const connection = kubernetesConnectionSchema.safeParse({
    server: readAddress(env, KUBERNETES_SERVER_ENV),
    subject: { prefix },
    scope: { namespaces: [testNamespace], cluster: true },
    caCert: kubernetes.caCert,
    levels: kubernetes.levels,
    clusterLevels: kubernetes.clusterLevels,
  });
  if (!connection.success) {
    throw invalid("check the Kubernetes testNamespace, server, CA and ladders");
  }
  if (!connection.data.levels.includes("view")) {
    throw new VerifyRefusedError("kubernetes.levels must include view");
  }
  return {
    connection: connection.data,
    token: readSecret(env, KUBERNETES_TOKEN_ENV),
    testNamespace,
  };
}

export function loadVerifyConfig(env: Env, options: { yaml?: string } = {}): VerifyConfig {
  const root = readVerifyRoot(env, options.yaml);
  const keycloak = mapping(root, "keycloak", "the root");
  const gitlab = mapping(root, "gitlab", "the root");

  // Each refusal fires before the suite constructs a connector.
  if (keycloak.testRealm !== true) {
    throw new VerifyRefusedError(
      "the realm is not marked as a test one: set keycloak.testRealm to true",
    );
  }
  const testGroup = optionalText(gitlab, "testGroup");
  if (testGroup === undefined) {
    throw new VerifyRefusedError("no test group is set for GitLab: set gitlab.testGroup");
  }
  const usernamePrefix = optionalText(gitlab, "usernamePrefix");
  if (usernamePrefix === undefined) {
    throw new VerifyRefusedError("no login prefix is set for GitLab: set gitlab.usernamePrefix");
  }

  const emailDomain = requiredText(root, "emailDomain", "the root");
  if (emailDomain.includes("@") || /\s/.test(emailDomain)) {
    throw invalid("emailDomain must be a domain, not an address");
  }
  const group = requiredText(keycloak, "group", "keycloak");
  if (group === "." || group === ".." || /[/\s]/.test(group)) {
    throw invalid("keycloak.group must be a single top-level group name");
  }
  const checkPerms = mapping(keycloak, "checkPerms", "keycloak");
  const protectedUsers = requiredList(checkPerms, "protectedUsers", "keycloak.checkPerms");
  const unprotectedUser = requiredText(checkPerms, "unprotectedUser", "keycloak.checkPerms");
  if ([...protectedUsers, unprotectedUser].some((name) => !name.startsWith("dopusk-verify-"))) {
    throw new VerifyRefusedError("verification accounts must use the dopusk-verify- prefix");
  }
  if (protectedUsers.includes(unprotectedUser)) {
    throw invalid("keycloak.checkPerms.unprotectedUser must not be a protected account");
  }
  const privilegedGroup = requiredText(checkPerms, "privilegedGroup", "keycloak.checkPerms");
  if (privilegedGroup === group || privilegedGroup.includes("/")) {
    throw invalid("keycloak.checkPerms.privilegedGroup must name a distinct top-level group");
  }

  return {
    emailDomain,
    keycloak: {
      baseUrl: readAddress(env, KEYCLOAK_BASE_URL_ENV),
      realm: requiredText(keycloak, "realm", "keycloak"),
      clientId: requiredText(keycloak, "clientId", "keycloak"),
      clientSecret: readSecret(env, KEYCLOAK_CLIENT_SECRET_ENV),
      testRealm: true,
      group,
      role: requiredText(keycloak, "role", "keycloak"),
      checkPerms: {
        protectedUsers,
        unprotectedUser,
        privilegedGroup,
        forbiddenRealmRoles: requiredList(checkPerms, "forbiddenRealmRoles", "keycloak.checkPerms"),
        forbiddenCompositeRoles: requiredList(
          checkPerms,
          "forbiddenCompositeRoles",
          "keycloak.checkPerms",
        ),
        benignCompositeRoles: requiredList(
          checkPerms,
          "benignCompositeRoles",
          "keycloak.checkPerms",
        ),
      },
    },
    gitlab: {
      baseUrl: readAddress(env, GITLAB_BASE_URL_ENV),
      token: readSecret(env, GITLAB_TOKEN_ENV),
      testGroup,
      usernamePrefix,
      oidcProvider: requiredText(gitlab, "oidcProvider", "gitlab"),
    },
  };
}
