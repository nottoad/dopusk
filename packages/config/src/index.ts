export { normalizeEmail } from "./email";
export type { PanelSystemsConfig } from "./panel-systems";
export {
  isHostAllowedByPanelSystems,
  normalizePanelSystemHost,
  panelSystemsConfigSchema,
  parsePanelSystemHostPattern,
} from "./panel-systems";

import { readFileSync } from "node:fs";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { z } from "zod";
import type { ClockLike } from "./clock";
import { createClock, createOffsetFileClock, systemClock } from "./clock";
import {
  CONTAINER_IMAGE,
  DB_APP_ROLE,
  ENV_PREFIX,
  METRICS_PREFIX,
  PRODUCT_NAME,
  TELEMETRY_REPORT_URL,
} from "./name";
import type {
  EmailTrust,
  Mailbox,
  NotifyChannelConfig,
  NotifyConfig,
  OffboardingUnmanagedAccess,
  OidcClaimRequirement,
  ParsedRawConfig,
  ProcessProfile,
  ReconcileMode,
  ReconcileOverride,
  SmtpSecurity,
  SystemConfig,
} from "./schema";
import {
  DEFAULT_METRICS_PORT,
  EMAIL_TRUST_MODES,
  getEffectiveSystemCeiling,
  httpBaseUrlSchema,
  isSecretKeyName,
  NOTIFY_EMAIL_CHANNEL,
  OFFBOARDING_UNMANAGED_ACCESS_MODES,
  parseMailbox,
  rawConfigSchema,
  scheduleIntervalToCron,
  splitKeyWords,
} from "./schema";

export type {
  ClockLike,
  EmailTrust,
  Mailbox,
  NotifyChannelConfig,
  NotifyConfig,
  OffboardingUnmanagedAccess,
  OidcClaimRequirement,
  ReconcileMode,
  ReconcileOverride,
  SmtpSecurity,
  SystemConfig,
};
export {
  CONTAINER_IMAGE,
  createClock,
  createOffsetFileClock,
  DB_APP_ROLE,
  DEFAULT_METRICS_PORT,
  EMAIL_TRUST_MODES,
  ENV_PREFIX,
  getEffectiveSystemCeiling,
  httpBaseUrlSchema,
  isSecretKeyName,
  METRICS_PREFIX,
  NOTIFY_EMAIL_CHANNEL,
  OFFBOARDING_UNMANAGED_ACCESS_MODES,
  PRODUCT_NAME,
  parseMailbox,
  scheduleIntervalToCron,
  splitKeyWords,
  systemClock,
  TELEMETRY_REPORT_URL,
};

export interface ConfigIssue {
  path: string;
  message: string;
  code?: string;
}

export class ConfigError extends Error {
  readonly issues: readonly ConfigIssue[];

  constructor(message: string, issues: readonly ConfigIssue[] = []) {
    super(message);
    this.name = "ConfigError";
    this.issues = issues;
  }
}

interface ProcessSecrets {
  dbUrl?: string;
  sessionSecret?: string;
  oidcClientSecrets?: Record<string, string>;
  connectors: Record<string, Record<string, string>>;
  notifyWebhooks?: Record<string, string>;
  smtpPassword?: string;
}

export function resolveNotifyChannel(
  notify: NotifyConfig,
  event: string,
): NotifyChannelConfig | undefined {
  const routedName = notify.routes[event] ?? notify.routes["*"];
  if (routedName !== undefined) {
    return notify.channels.find((channel) => channel.name === routedName);
  }
  if (Object.keys(notify.routes).length === 0 && notify.channels.length === 1) {
    return notify.channels[0];
  }
  return undefined;
}

export interface AppConfig extends ParsedRawConfig {
  profile: ProcessProfile;
  version: string | null;
  deployment: "helm" | "compose" | "other";
  secretPresence: Record<string, boolean>;
  secrets: ProcessSecrets;
}

export interface LoadConfigOptions {
  profile?: ProcessProfile;
  configPath?: string;
  yaml?: string;
  warn?: (message: string) => void;
}

const configRedactionValues = new WeakMap<AppConfig, readonly string[]>();

function isSensitiveEnvName(name: string): boolean {
  if (isSecretKeyName(name)) {
    return true;
  }
  const words = splitKeyWords(name);
  for (let i = 1; i < words.length; i += 1) {
    if (words[i - 1] === "database" && words[i] === "url") {
      return true;
    }
  }
  return words[words.length - 1] === "key";
}

function getNonEmptyEnv(env: Record<string, string | undefined>, name: string): string | undefined {
  const val = env[name];
  if (val === undefined || val.trim() === "") {
    return undefined;
  }
  return val;
}

function collectCandidateSecretValues(
  env: Record<string, string | undefined>,
  explicitNames: Iterable<string>,
  extraValues: Iterable<string> = [],
): string[] {
  const values = new Set<string>();
  const explicitSet = new Set(explicitNames);

  for (const [key, val] of Object.entries(env)) {
    if (val === undefined || val.trim() === "") continue;
    if (explicitSet.has(key) || isSensitiveEnvName(key)) {
      values.add(val);
    }
  }
  for (const val of extraValues) {
    if (val.trim() !== "") {
      values.add(val);
    }
  }

  return [...values].sort((a, b) => b.length - a.length);
}

export function redactSecrets(text: string, secretValues: readonly string[]): string {
  let out = text;
  for (const secret of secretValues) {
    if (secret.length > 0 && out.includes(secret)) {
      out = out.replaceAll(secret, "***");
    }
  }
  return out;
}

const URL_RE = /https?:\/\/[^\s"'`<>)\]}]+/g;

// Every line of an operator command's output goes through here: no secret value, no address.
export function createSanitizer(sensitive: readonly string[]): (text: string) => string {
  return (text) => redactSecrets(text.replace(URL_RE, "<address>"), sensitive);
}

function collectDeclaredSecretEnvNames(rawObj: Record<string, unknown>): string[] {
  const names = new Set<string>([
    `${ENV_PREFIX}DATABASE_URL`,
    `${ENV_PREFIX}AUTH_SECRET`,
    `${ENV_PREFIX}OIDC_CLIENT_SECRET`,
  ]);

  const db = rawObj.db;
  if (db && typeof db === "object" && "urlEnv" in db && typeof db.urlEnv === "string") {
    names.add(db.urlEnv);
  }

  const auth = rawObj.auth;
  if (auth && typeof auth === "object") {
    if ("providers" in auth && Array.isArray(auth.providers)) {
      for (const provider of auth.providers) {
        if (
          provider &&
          typeof provider === "object" &&
          "clientSecretEnv" in provider &&
          typeof provider.clientSecretEnv === "string"
        )
          names.add(provider.clientSecretEnv);
      }
    }
    if ("sessionSecretEnv" in auth && typeof auth.sessionSecretEnv === "string") {
      names.add(auth.sessionSecretEnv);
    }
  }

  const systems = rawObj.systems;
  if (Array.isArray(systems)) {
    for (const sys of systems) {
      if (
        sys &&
        typeof sys === "object" &&
        "secrets" in sys &&
        sys.secrets &&
        typeof sys.secrets === "object"
      ) {
        for (const envName of Object.values(sys.secrets as Record<string, unknown>)) {
          if (typeof envName === "string" && envName.trim() !== "") {
            names.add(envName);
          }
        }
      }
    }
  }

  const notify = rawObj.notify;
  if (
    notify &&
    typeof notify === "object" &&
    "channels" in notify &&
    Array.isArray(notify.channels)
  ) {
    for (const channel of notify.channels) {
      if (
        channel &&
        typeof channel === "object" &&
        "webhookUrlEnv" in channel &&
        typeof channel.webhookUrlEnv === "string" &&
        channel.webhookUrlEnv.trim() !== ""
      ) {
        names.add(channel.webhookUrlEnv);
      }
    }
  }

  names.add(`${ENV_PREFIX}SMTP_PASSWORD`);
  if (notify && typeof notify === "object" && "email" in notify) {
    const email = notify.email;
    if (email && typeof email === "object" && "smtp" in email) {
      const smtp = email.smtp;
      if (smtp && typeof smtp === "object") {
        const fields = smtp as Record<string, unknown>;
        for (const envName of [fields.userEnv, fields.passwordEnv]) {
          if (typeof envName === "string" && envName.trim() !== "") {
            names.add(envName.trim());
          }
        }
      }
    }
  }

  return [...names];
}

function ensureSection(target: Record<string, unknown>, key: string): Record<string, unknown> {
  const existing = target[key];
  if (existing && typeof existing === "object" && !Array.isArray(existing)) {
    return existing as Record<string, unknown>;
  }
  const fresh: Record<string, unknown> = {};
  target[key] = fresh;
  return fresh;
}

function applyEnvOverrides(
  base: Record<string, unknown>,
  env: Record<string, string | undefined>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = structuredClone(base);

  const envMode = getNonEmptyEnv(env, `${ENV_PREFIX}ENV`);
  if (envMode !== undefined) merged.env = envMode;

  const bootstrapAdmin = getNonEmptyEnv(env, `${ENV_PREFIX}BOOTSTRAP_ADMIN`);
  if (bootstrapAdmin !== undefined) merged.bootstrapAdmin = bootstrapAdmin;

  const reconcileCeiling = getNonEmptyEnv(env, `${ENV_PREFIX}RECONCILE_CEILING`);
  if (reconcileCeiling !== undefined) merged.reconcileCeiling = reconcileCeiling;

  const telemetry = getNonEmptyEnv(env, `${ENV_PREFIX}TELEMETRY`);
  if (telemetry !== undefined && telemetry !== "on" && telemetry !== "off") {
    throw new ConfigError("Expected on or off", [
      { path: `${ENV_PREFIX}TELEMETRY`, message: "Expected on or off" },
    ]);
  }
  if (telemetry === "off") ensureSection(merged, "telemetry").enabled = false;

  const clockFile = getNonEmptyEnv(env, `${ENV_PREFIX}CLOCK_FILE`);
  if (clockFile !== undefined) merged.clockFile = clockFile;

  const appBaseUrl = getNonEmptyEnv(env, `${ENV_PREFIX}APP_BASE_URL`);
  if (appBaseUrl !== undefined) {
    const app = ensureSection(merged, "app");
    app.baseUrl = appBaseUrl;
  }

  const dbMaxConn = getNonEmptyEnv(env, `${ENV_PREFIX}DB_MAX_CONNECTIONS`);
  if (dbMaxConn !== undefined) {
    const db = ensureSection(merged, "db");
    const parsedNum = Number(dbMaxConn);
    db.maxConnections = Number.isNaN(parsedNum) ? dbMaxConn : parsedNum;
  }

  const authIdentitySystem = getNonEmptyEnv(env, `${ENV_PREFIX}AUTH_IDENTITY_SYSTEM`);
  const authSessionLifetime = getNonEmptyEnv(env, `${ENV_PREFIX}AUTH_SESSION_LIFETIME`);
  if (authIdentitySystem !== undefined || authSessionLifetime !== undefined) {
    const auth = ensureSection(merged, "auth");
    if (authIdentitySystem !== undefined) auth.identitySystem = authIdentitySystem;
    if (authSessionLifetime !== undefined) auth.sessionLifetime = authSessionLifetime;
  }

  const expiryEvery = getNonEmptyEnv(env, `${ENV_PREFIX}LIFECYCLE_EXPIRY_EVERY`);
  if (expiryEvery !== undefined) {
    const lifecycle = ensureSection(merged, "lifecycle");
    lifecycle.expiryEvery = expiryEvery;
  }

  const snapshotInterval = getNonEmptyEnv(env, `${ENV_PREFIX}SNAPSHOT_INTERVAL`);
  if (snapshotInterval !== undefined) {
    const snapshot = ensureSection(merged, "snapshot");
    snapshot.interval = snapshotInterval;
  }

  const otlpEndpoint = getNonEmptyEnv(env, `${ENV_PREFIX}OTLP_ENDPOINT`);
  const metricsPort = getNonEmptyEnv(env, `${ENV_PREFIX}METRICS_PORT`);
  if (otlpEndpoint !== undefined || metricsPort !== undefined) {
    const observability = ensureSection(merged, "observability");
    if (otlpEndpoint !== undefined) observability.otlpEndpoint = otlpEndpoint;
    if (metricsPort !== undefined) {
      const parsedPort = Number(metricsPort);
      observability.metricsPort = Number.isNaN(parsedPort) ? metricsPort : parsedPort;
    }
  }

  return merged;
}

function formatZodIssues(
  error: z.ZodError,
  secretValues: readonly string[],
): { message: string; issues: ConfigIssue[] } {
  const issues: ConfigIssue[] = error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.map(String).join(".") : "(root)";
    const safeMessage = redactSecrets(issue.message, secretValues);
    if (issue.code === "custom" && typeof issue.params?.code === "string") {
      return { path, message: safeMessage, code: issue.params.code };
    }
    return { path, message: safeMessage };
  });
  const summary = issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ");
  return {
    message: redactSecrets(`Invalid configuration: ${summary}`, secretValues),
    issues,
  };
}

function readRawYamlObject(
  env: Record<string, string | undefined>,
  options: LoadConfigOptions,
  secretValues: readonly string[],
): Record<string, unknown> {
  let yamlText: string | undefined;
  let sourceLabel = "yaml";

  if (options.yaml !== undefined) {
    yamlText = options.yaml;
  } else {
    const filePath = options.configPath ?? getNonEmptyEnv(env, `${ENV_PREFIX}CONFIG`);
    if (filePath !== undefined) {
      sourceLabel = `${ENV_PREFIX}CONFIG`;
      try {
        yamlText = readFileSync(filePath, "utf8");
      } catch (error) {
        const reason = error instanceof Error ? error.message : "Unable to read file";
        const safeMessage = redactSecrets(
          `Invalid configuration: ${sourceLabel}: cannot read config file (${reason})`,
          secretValues,
        );
        throw new ConfigError(safeMessage, [{ path: sourceLabel, message: safeMessage }]);
      }
    }
  }

  if (yamlText === undefined || yamlText.trim() === "") {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(yamlText);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Malformed YAML";
    const safeMessage = redactSecrets(
      `Invalid configuration: ${sourceLabel}: invalid YAML (${reason})`,
      secretValues,
    );
    throw new ConfigError(safeMessage, [{ path: sourceLabel, message: safeMessage }]);
  }

  if (parsed === null || parsed === undefined) {
    return {};
  }
  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ConfigError(`Invalid configuration: ${sourceLabel}: expected a YAML mapping`, [
      { path: sourceLabel, message: "Expected a YAML mapping" },
    ]);
  }
  return parsed as Record<string, unknown>;
}

function resolveProfileSecrets(
  parsed: ParsedRawConfig,
  env: Record<string, string | undefined>,
  profile: ProcessProfile,
  warn: (message: string) => void,
  secretValues: readonly string[],
): { secretPresence: Record<string, boolean>; secrets: ProcessSecrets; smtpUser?: string } {
  const issues: ConfigIssue[] = [];
  const secretPresence: Record<string, boolean> = {};

  const trackEnv = (envName: string): string | undefined => {
    const val = getNonEmptyEnv(env, envName);
    secretPresence[envName] = val !== undefined;
    return val;
  };

  const dbUrl = trackEnv(parsed.db.urlEnv);
  const sessionSecret = trackEnv(parsed.auth.sessionSecretEnv);
  const oidcClientSecrets = parsed.auth.providers.map((provider) => ({
    provider,
    value: trackEnv(provider.clientSecretEnv),
  }));

  const connectorEntries: Array<{
    systemCode: string;
    systemIdx: number;
    key: string;
    envName: string;
    value: string | undefined;
  }> = [];

  for (let idx = 0; idx < parsed.systems.length; idx += 1) {
    const system = parsed.systems[idx];
    if (!system) continue;
    for (const [key, envName] of Object.entries(system.secrets)) {
      const value = trackEnv(envName);
      connectorEntries.push({
        systemCode: system.code,
        systemIdx: idx,
        key,
        envName,
        value,
      });
    }
  }

  const notifyWebhookEntries: Array<{
    channelName: string;
    channelIdx: number;
    envName: string;
    value: string | undefined;
  }> = [];

  for (let idx = 0; idx < parsed.notify.channels.length; idx += 1) {
    const channel = parsed.notify.channels[idx];
    if (!channel?.webhookUrlEnv) continue;
    const value = trackEnv(channel.webhookUrlEnv);
    notifyWebhookEntries.push({
      channelName: channel.name,
      channelIdx: idx,
      envName: channel.webhookUrlEnv,
      value,
    });
  }

  const emailConfig = parsed.notify.email;
  const smtp = emailConfig?.enabled ? emailConfig.smtp : undefined;
  const smtpUserEnv = smtp?.userEnv;
  const smtpPasswordEnv = smtp?.passwordEnv;
  const smtpUser = smtpUserEnv !== undefined ? trackEnv(smtpUserEnv) : undefined;
  const smtpPassword = smtpPasswordEnv !== undefined ? trackEnv(smtpPasswordEnv) : undefined;

  const secrets: ProcessSecrets = { connectors: {} };

  if (profile === "migrate" || profile === "api" || profile === "worker") {
    if (dbUrl === undefined) {
      issues.push({
        path: "db.urlEnv",
        message: `Missing required database URL secret in env var ${parsed.db.urlEnv}`,
      });
    } else {
      secrets.dbUrl = dbUrl;
    }
  }

  if (profile === "api") {
    if (sessionSecret === undefined) {
      issues.push({
        path: "auth.sessionSecretEnv",
        message: `Missing required session secret in env var ${parsed.auth.sessionSecretEnv}`,
      });
    } else {
      secrets.sessionSecret = sessionSecret;
    }

    secrets.oidcClientSecrets = {};
    for (const [idx, entry] of oidcClientSecrets.entries()) {
      if (entry.value === undefined) {
        issues.push({
          path: `auth.providers.${idx}.clientSecretEnv`,
          message: `Missing required sign-in provider client secret in env var ${entry.provider.clientSecretEnv}`,
        });
      } else {
        secrets.oidcClientSecrets[entry.provider.id] = entry.value;
      }
    }

    for (const entry of connectorEntries) {
      if (entry.value !== undefined) {
        warn(
          `[config] Warning: connector secret env var ${entry.envName} (system "${entry.systemCode}") is set in api process environment`,
        );
      }
    }

    for (const entry of notifyWebhookEntries) {
      if (entry.value !== undefined) {
        warn(
          `[config] Warning: notify webhook secret env var ${entry.envName} (channel "${entry.channelName}") is set in api process environment`,
        );
      }
    }
  }

  if (profile === "api") {
    if (smtpUser !== undefined) {
      warn(`[config] Warning: SMTP user env var ${smtpUserEnv} is set in api process environment`);
    }
    if (smtpPassword !== undefined) {
      warn(
        `[config] Warning: SMTP password env var ${smtpPasswordEnv} is set in api process environment`,
      );
    }
  }

  if (profile === "worker") {
    if (smtpUserEnv !== undefined && smtpUser === undefined) {
      issues.push({
        path: "notify.email.smtp.userEnv",
        message: `Missing required SMTP user in env var ${smtpUserEnv}`,
      });
    }
    if (smtpPasswordEnv !== undefined && (smtp?.user !== undefined || smtpUserEnv !== undefined)) {
      if (smtpPassword === undefined) {
        issues.push({
          path: "notify.email.smtp.passwordEnv",
          message: `Missing required SMTP password in env var ${smtpPasswordEnv}`,
        });
      } else {
        secrets.smtpPassword = smtpPassword;
      }
    }

    for (const entry of connectorEntries) {
      if (entry.value === undefined) {
        issues.push({
          path: `systems.${entry.systemIdx}.secrets.${entry.key}`,
          message: `Missing required connector secret in env var ${entry.envName}`,
        });
      } else {
        const systemSecrets = secrets.connectors[entry.systemCode] ?? {};
        systemSecrets[entry.key] = entry.value;
        secrets.connectors[entry.systemCode] = systemSecrets;
      }
    }

    if (notifyWebhookEntries.length > 0) {
      const notifyWebhooks: Record<string, string> = {};
      for (const entry of notifyWebhookEntries) {
        if (entry.value === undefined) {
          issues.push({
            path: `notify.channels.${entry.channelIdx}.webhookUrlEnv`,
            message: `Missing required notify webhook URL secret in env var ${entry.envName}`,
          });
          continue;
        }
        if (!entry.value.startsWith("http://") && !entry.value.startsWith("https://")) {
          issues.push({
            path: `notify.channels.${entry.channelIdx}.webhookUrlEnv`,
            message: `Expected an http or https URL in env var ${entry.envName}`,
          });
          continue;
        }
        try {
          new URL(entry.value);
        } catch {
          issues.push({
            path: `notify.channels.${entry.channelIdx}.webhookUrlEnv`,
            message: `Expected a valid URL in env var ${entry.envName}`,
          });
          continue;
        }
        notifyWebhooks[entry.channelName] = entry.value;
      }
      secrets.notifyWebhooks = notifyWebhooks;
    }
  }

  if (issues.length > 0) {
    const summary = issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ");
    throw new ConfigError(redactSecrets(`Invalid configuration: ${summary}`, secretValues), issues);
  }

  return { secretPresence, secrets, smtpUser: profile === "worker" ? smtpUser : undefined };
}

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
  options: LoadConfigOptions = {},
): AppConfig {
  const profile = options.profile ?? "none";
  const warn = options.warn ?? ((message: string) => console.warn(message));

  const initialSecrets = collectCandidateSecretValues(env, []);
  const rawYaml = readRawYamlObject(env, options, initialSecrets);
  const auth = rawYaml.auth;
  const legacyKeys = [
    "issuer",
    "clientId",
    "providerId",
    "hostedDomain",
    "scopes",
    "clientSecretEnv",
  ];
  const legacy = auth && typeof auth === "object" ? legacyKeys.filter((key) => key in auth) : [];
  if (getNonEmptyEnv(env, `${ENV_PREFIX}AUTH_ISSUER`)) legacy.push("DOPUSK_AUTH_ISSUER");
  if (getNonEmptyEnv(env, `${ENV_PREFIX}AUTH_CLIENT_ID`)) legacy.push("DOPUSK_AUTH_CLIENT_ID");
  if (legacy.length)
    throw new ConfigError(
      `Invalid configuration: ${legacy.join(", ")} moved to auth.providers[]. Preserve the former auth.providerId as the provider id to retain existing sign-ins.`,
    );
  const declaredEnvNames = collectDeclaredSecretEnvNames(rawYaml);
  const secretValues = collectCandidateSecretValues(env, declaredEnvNames);

  const merged = applyEnvOverrides(rawYaml, env);
  const parsedResult = rawConfigSchema.safeParse(merged);
  if (!parsedResult.success) {
    const formatted = formatZodIssues(parsedResult.error, secretValues);
    throw new ConfigError(formatted.message, formatted.issues);
  }

  const parsed = parsedResult.data;
  const resolved = resolveProfileSecrets(parsed, env, profile, warn, secretValues);
  const smtp = parsed.notify.email?.smtp;
  if (smtp && resolved.smtpUser !== undefined) {
    smtp.user = resolved.smtpUser;
  }
  const version = getNonEmptyEnv(env, `${ENV_PREFIX}VERSION`);
  const deployment = getNonEmptyEnv(env, `${ENV_PREFIX}DEPLOYMENT`);

  const config: AppConfig = {
    ...parsed,
    profile,
    version: version !== undefined && /^\d{4}\.\d{1,2}\.\d{1,3}$/.test(version) ? version : null,
    deployment: deployment === "helm" || deployment === "compose" ? deployment : "other",
    secretPresence: resolved.secretPresence,
    secrets: resolved.secrets,
  };
  configRedactionValues.set(config, secretValues);
  return config;
}

export function getConfigSecretValues(config: AppConfig): string[] {
  const secretValueSet = new Set<string>(configRedactionValues.get(config) ?? []);
  if (config.secrets.dbUrl) secretValueSet.add(config.secrets.dbUrl);
  if (config.secrets.sessionSecret) secretValueSet.add(config.secrets.sessionSecret);
  for (const val of Object.values(config.secrets.oidcClientSecrets ?? {})) secretValueSet.add(val);
  for (const map of Object.values(config.secrets.connectors)) {
    for (const val of Object.values(map)) {
      if (val) secretValueSet.add(val);
    }
  }
  for (const val of Object.values(config.secrets.notifyWebhooks ?? {})) {
    if (val) secretValueSet.add(val);
  }
  const smtp = config.notify.email?.smtp;
  if (smtp?.userEnv && smtp.user) secretValueSet.add(smtp.user);
  if (config.secrets.smtpPassword) secretValueSet.add(config.secrets.smtpPassword);
  return [...secretValueSet].filter((val) => val.trim() !== "").sort((a, b) => b.length - a.length);
}

export function formatConfigForPrint(config: AppConfig): string {
  const secretValues = getConfigSecretValues(config);
  const email = config.notify.email;
  const notify = email?.smtp?.userEnv
    ? { ...config.notify, email: { ...email, smtp: { ...email.smtp, user: undefined } } }
    : config.notify;

  const secretSummary: Record<string, string> = {};
  for (const [envName, isSet] of Object.entries(config.secretPresence).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    secretSummary[envName] = isSet ? "***" : "(unset)";
  }

  const printable = {
    productName: PRODUCT_NAME,
    profile: config.profile,
    env: config.env,
    app: config.app,
    db: config.db,
    auth: config.auth,
    systems: config.systems.map((system) => ({
      ...system,
      effectiveReconcileCeiling: getEffectiveSystemCeiling(
        system.reconcileCeiling,
        config.reconcileCeiling,
      ),
    })),
    lifecycle: config.lifecycle,
    snapshot: config.snapshot,
    outbox: config.outbox,
    observability: config.observability,
    notify,
    telemetry: config.telemetry,
    mcp: config.mcp,
    http: config.http,
    ...(config.bootstrapAdmin !== undefined ? { bootstrapAdmin: config.bootstrapAdmin } : {}),
    ...(config.reconcileCeiling !== undefined ? { reconcileCeiling: config.reconcileCeiling } : {}),
    ...(config.clockFile !== undefined ? { clockFile: config.clockFile } : {}),
    secrets: secretSummary,
  };

  return redactSecrets(stringifyYaml(printable), secretValues);
}
