import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ForbiddenClientRole } from "./setup-permissions";

const SETUP_CONFIG_FILE_ENV = "DOPUSK_KC_SETUP_CONFIG";
export const BASE_URL_ENV = "DOPUSK_KC_SETUP_BASE_URL";
export const ADMIN_USER_ENV = "DOPUSK_KC_SETUP_ADMIN_USER";
export const ADMIN_PASSWORD_ENV = "DOPUSK_KC_SETUP_ADMIN_PASSWORD";
export const CLIENT_ID_ENV = "DOPUSK_KC_SETUP_CLIENT_ID";
export const CLIENT_SECRET_ENV = "DOPUSK_KC_SETUP_CLIENT_SECRET";
const DEFAULT_SETUP_CONFIG_FILE = "keycloak-setup.yaml";

export type Env = Readonly<Record<string, string | undefined>>;

export type SetupAuth =
  | { readonly kind: "password"; readonly username: string; readonly password: string }
  | {
      readonly kind: "clientCredentials";
      readonly clientId: string;
      readonly clientSecret: string;
    };

export interface SetupConfig {
  readonly baseUrl: string;
  readonly auth: SetupAuth;
  readonly realm: string;
  readonly serviceClientId: string;
  readonly protectedUsernames: readonly string[];
  readonly protectedGroups: readonly string[];
  readonly forbiddenRealmRoles: readonly string[];
  readonly forbiddenClientRoles: readonly ForbiddenClientRole[];
}

// Anything that stops the command before its first call.
export class SetupRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SetupRefusedError";
  }
}

const KEYS = new Set([
  "realm",
  "serviceClientId",
  "protectedUsernames",
  "protectedGroups",
  "forbiddenRealmRoles",
  "forbiddenClientRoles",
]);

// The password, the client secret and the address must never reach the output.
export function sensitiveValues(env: Env): string[] {
  const values = new Set<string>();
  const password = env[ADMIN_PASSWORD_ENV]?.trim();
  if (password) values.add(password);
  const clientSecret = env[CLIENT_SECRET_ENV]?.trim();
  if (clientSecret) values.add(clientSecret);
  const baseUrl = env[BASE_URL_ENV]?.trim();
  if (baseUrl) {
    values.add(baseUrl);
    try {
      const { host, hostname } = new URL(baseUrl);
      values.add(host).add(hostname);
    } catch {
      // Refused later; the raw value is redacted all the same.
    }
  }
  return [...values].sort((a, b) => b.length - a.length);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalid(detail: string): SetupRefusedError {
  return new SetupRefusedError(`invalid configuration: ${detail}`);
}

function text(value: unknown, path: string): string {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (trimmed.length === 0) throw invalid(`${path} must be a non-empty string`);
  return trimmed;
}

function names(parent: Record<string, unknown>, key: string, minimum: number): string[] {
  const raw = parent[key];
  if (!Array.isArray(raw)) throw invalid(`${key} must be a list of names`);
  const list = raw.map((item, index) => text(item, `${key}[${index}]`));
  if (list.length < minimum) throw invalid(`${key} must name at least ${minimum}`);
  return list;
}

function clientRoles(parent: Record<string, unknown>): ForbiddenClientRole[] {
  const raw = parent.forbiddenClientRoles ?? [];
  if (!Array.isArray(raw)) throw invalid("forbiddenClientRoles must be a list");
  return raw.map((item, index) => {
    const path = `forbiddenClientRoles[${index}]`;
    if (!isRecord(item)) throw invalid(`${path} must be a mapping with client and role`);
    return { client: text(item.client, `${path}.client`), role: text(item.role, `${path}.role`) };
  });
}

function readAddress(env: Env): string {
  const value = env[BASE_URL_ENV]?.trim();
  if (!value) throw new SetupRefusedError(`${BASE_URL_ENV} is not set`);
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new SetupRefusedError(`${BASE_URL_ENV} is not a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SetupRefusedError(`${BASE_URL_ENV} must be an http or https URL`);
  }
  return value;
}

function readRequired(env: Env, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new SetupRefusedError(`${name} is not set`);
  return value;
}

// Exactly one complete pair: leftovers of the other way to sign in must refuse, not pick a mode.
function readAuth(env: Env): SetupAuth {
  const administrator = Boolean(env[ADMIN_USER_ENV]?.trim() || env[ADMIN_PASSWORD_ENV]?.trim());
  const client = Boolean(env[CLIENT_ID_ENV]?.trim() || env[CLIENT_SECRET_ENV]?.trim());
  if (administrator && client) {
    throw new SetupRefusedError(
      `${ADMIN_USER_ENV} or ${ADMIN_PASSWORD_ENV} is set together with ` +
        `${CLIENT_ID_ENV} or ${CLIENT_SECRET_ENV}: name one way to sign in`,
    );
  }
  if (!administrator && !client) {
    throw new SetupRefusedError(
      `set ${ADMIN_USER_ENV} with ${ADMIN_PASSWORD_ENV}, or ${CLIENT_ID_ENV} with ${CLIENT_SECRET_ENV}`,
    );
  }
  return administrator
    ? {
        kind: "password",
        username: readRequired(env, ADMIN_USER_ENV),
        password: readRequired(env, ADMIN_PASSWORD_ENV),
      }
    : {
        kind: "clientCredentials",
        clientId: readRequired(env, CLIENT_ID_ENV),
        clientSecret: readRequired(env, CLIENT_SECRET_ENV),
      };
}

export function loadSetupConfig(env: Env, options: { yaml?: string } = {}): SetupConfig {
  let yaml = options.yaml;
  if (yaml === undefined) {
    const file = resolve(env[SETUP_CONFIG_FILE_ENV]?.trim() || DEFAULT_SETUP_CONFIG_FILE);
    try {
      yaml = readFileSync(file, "utf8");
    } catch (error) {
      const reason = error instanceof Error ? error.message : "unable to read";
      throw new SetupRefusedError(`cannot read the configuration ${file} (${reason})`);
    }
  }

  let root: unknown;
  try {
    root = Bun.YAML.parse(yaml);
  } catch (error) {
    throw invalid(error instanceof Error ? error.message : "invalid YAML");
  }
  if (!isRecord(root)) throw invalid("expected a mapping");
  const unknown = Object.keys(root).filter((key) => !KEYS.has(key));
  if (unknown.length > 0) throw invalid(`unknown keys: ${unknown.join(", ")}`);

  const realm = text(root.realm, "realm");
  if (realm.toLowerCase() === "master") {
    throw new SetupRefusedError("the master realm is not a target: name the realm of dopusk");
  }

  return {
    baseUrl: readAddress(env),
    auth: readAuth(env),
    realm,
    serviceClientId: text(root.serviceClientId, "serviceClientId"),
    // At least one: an empty list would leave every account, the break-glass one too, unprotected.
    protectedUsernames: names(root, "protectedUsernames", 1),
    protectedGroups: names({ protectedGroups: root.protectedGroups ?? [] }, "protectedGroups", 0),
    forbiddenRealmRoles: names(root, "forbiddenRealmRoles", 0),
    forbiddenClientRoles: clientRoles(root),
  };
}
