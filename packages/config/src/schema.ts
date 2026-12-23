import { z } from "zod";
import { ENV_PREFIX } from "./name";
import { panelSystemsConfigSchema } from "./panel-systems";

const RUNTIME_ENVS = ["production", "stand", "test"] as const;

const RECONCILE_MODES = ["off", "observe", "enforce"] as const;
export type ReconcileMode = (typeof RECONCILE_MODES)[number];

const RECONCILE_OVERRIDES = ["off", "observe"] as const;
export type ReconcileOverride = (typeof RECONCILE_OVERRIDES)[number];

export const OFFBOARDING_UNMANAGED_ACCESS_MODES = ["remove", "keep"] as const;
export type OffboardingUnmanagedAccess = (typeof OFFBOARDING_UNMANAGED_ACCESS_MODES)[number];

const PROCESS_PROFILES = ["api", "worker", "migrate", "none"] as const;
export type ProcessProfile = (typeof PROCESS_PROFILES)[number];

const NOTIFY_ADAPTERS = ["pachka", "webhook", "log", "none"] as const;

export const NOTIFY_EMAIL_CHANNEL = "email";

const SMTP_SECURITY_MODES = ["starttls", "tls", "none"] as const;
export type SmtpSecurity = (typeof SMTP_SECURITY_MODES)[number];

const RECONCILE_RANK: Record<ReconcileMode, number> = {
  off: 0,
  observe: 1,
  enforce: 2,
};

export function getEffectiveSystemCeiling(
  systemCeiling: ReconcileMode,
  globalOverride?: ReconcileOverride,
): ReconcileMode {
  if (!globalOverride) {
    return systemCeiling;
  }
  return RECONCILE_RANK[globalOverride] < RECONCILE_RANK[systemCeiling]
    ? globalOverride
    : systemCeiling;
}

const DURATION_UNITS_MS: Record<string, number> = {
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

function parseDurationMs(value: unknown): number | null {
  if (typeof value === "number") {
    if (Number.isFinite(value) && value > 0) {
      return Math.round(value);
    }
    return null;
  }
  if (typeof value !== "string") {
    return null;
  }
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)$/i.exec(value.trim());
  if (!match) {
    return null;
  }
  const amount = Number(match[1]);
  const unit = (match[2] ?? "").toLowerCase();
  const multiplier = DURATION_UNITS_MS[unit];
  if (!Number.isFinite(amount) || amount <= 0 || multiplier === undefined) {
    return null;
  }
  return Math.round(amount * multiplier);
}

const durationMsSchema = z.union([z.number(), z.string()]).transform((val, ctx) => {
  const ms = parseDurationMs(val);
  if (ms === null) {
    ctx.addIssue({
      code: "custom",
      message: "Expected a positive duration (e.g. '5m', '12h', '14d', or milliseconds)",
    });
    return z.NEVER;
  }
  return ms;
});

export function scheduleIntervalToCron(intervalMs: number): string | null {
  if (!Number.isFinite(intervalMs) || intervalMs < 1000) {
    return null;
  }
  const ms = Math.round(intervalMs);
  if (ms !== intervalMs) {
    return null;
  }
  if (ms < 60_000) {
    if (ms % 1000 !== 0) {
      return null;
    }
    const seconds = ms / 1000;
    if (60 % seconds !== 0) {
      return null;
    }
    return `*/${seconds} * * * * *`;
  }
  if (ms < 3_600_000) {
    if (ms % 60_000 !== 0) {
      return null;
    }
    const minutes = ms / 60_000;
    if (60 % minutes !== 0) {
      return null;
    }
    return `*/${minutes} * * * *`;
  }
  if (ms < 86_400_000) {
    if (ms % 3_600_000 !== 0) {
      return null;
    }
    const hours = ms / 3_600_000;
    if (24 % hours !== 0) {
      return null;
    }
    return `0 */${hours} * * *`;
  }
  if (ms === 86_400_000) {
    return "0 0 */1 * *";
  }
  return null;
}

const scheduleIntervalMsSchema = durationMsSchema.superRefine((ms, ctx) => {
  if (scheduleIntervalToCron(ms) === null) {
    ctx.addIssue({
      code: "custom",
      message:
        "Expected an interval that maps to an exact cron schedule (divides 60s, 60m, 24h, or equals 1d)",
    });
  }
});

const envVarNameSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "Expected a valid environment variable name");

const httpUrlSchema = z
  .url({ message: "Expected a valid URL" })
  .refine((value) => value.startsWith("http://") || value.startsWith("https://"), {
    message: "Expected an http or https URL",
  });

const exactOriginSchema = z.string().refine(
  (value) => {
    const parsed = URL.parse(value);
    return (
      parsed !== null && ["http:", "https:"].includes(parsed.protocol) && parsed.origin === value
    );
  },
  {
    message:
      "Expected an exact http or https origin without a path, such as https://app.example.com",
  },
);

export const httpBaseUrlSchema = httpUrlSchema.transform((url) => {
  let end = url.length;
  while (url[end - 1] === "/") {
    end -= 1;
  }
  return url.slice(0, end);
});

const isoDateOrDatetimeSchema = z.union([
  z.iso.date({ message: "Expected an ISO date (YYYY-MM-DD) or ISO datetime" }),
  z.iso.datetime({ offset: true, message: "Expected an ISO date (YYYY-MM-DD) or ISO datetime" }),
]);

// z.cidrv6() reads the prefix with Number(), so it takes "NaN", "64.5" and "1e-7".
function hasWholePrefix(entry: string): boolean {
  const [address = "", prefix] = entry.split("/");
  if (prefix === undefined) return true;
  return /^(?:0|[1-9]\d*)$/.test(prefix) && Number(prefix) <= (address.includes(":") ? 128 : 32);
}

const ipOrCidrSchema = z
  .union([z.ipv4(), z.ipv6(), z.cidrv4(), z.cidrv6()], {
    message: "Expected an IPv4 or IPv6 address or CIDR range",
  })
  .refine(hasWholePrefix, { message: "Expected a whole number as the CIDR prefix length" });

const SECRET_SINGLE_WORDS = new Set([
  "password",
  "passwd",
  "passphrase",
  "secret",
  "token",
  "webhook",
]);

const SECRET_KEY_PREFIXES = new Set(["api", "private", "access", "signing", "encryption"]);
const SECRET_KEY_NAMES = new Set([
  "agentclientkey",
  "headerprotectionkey",
  "openvpncakey",
  "openvpntlscryptkey",
  "presharedkey",
  "tlscryptkey",
]);

export function splitKeyWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word.length > 0)
    .map((word) => word.toLowerCase());
}

export function isSecretKeyName(key: string): boolean {
  const words = splitKeyWords(key);
  if (words.length === 0) {
    return false;
  }
  const lastWord = words[words.length - 1];
  const prevWord = words[words.length - 2];
  if (lastWord === "env" || (prevWord === "expires" && lastWord === "at")) {
    return false;
  }
  if (SECRET_KEY_NAMES.has(words.join(""))) {
    return true;
  }
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] ?? "";
    if (SECRET_SINGLE_WORDS.has(word)) {
      return true;
    }
    if (word === "key" && i > 0 && SECRET_KEY_PREFIXES.has(words[i - 1] ?? "")) {
      return true;
    }
  }
  return false;
}

// forbiddenRoles.clients is keyed by client ids, which may look like secret key names.
const CLIENT_ID_KEYED_PATH = ["forbiddenRoles", "clients"];

function findSecretLikeKey(value: unknown, path: string[] = []): string | undefined {
  if (Array.isArray(value)) {
    for (let idx = 0; idx < value.length; idx += 1) {
      const nested = findSecretLikeKey(value[idx], [...path, `${idx}`]);
      if (nested) {
        return `${idx}.${nested}`;
      }
    }
    return undefined;
  }
  if (value !== null && typeof value === "object") {
    const keyedByClientId =
      path.length === CLIENT_ID_KEYED_PATH.length &&
      path.every((segment, idx) => segment === CLIENT_ID_KEYED_PATH[idx]);
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (!keyedByClientId && isSecretKeyName(key)) {
        return key;
      }
      const nested = findSecretLikeKey(val, [...path, key]);
      if (nested) {
        return `${key}.${nested}`;
      }
    }
  }
  return undefined;
}

const systemConfigSchema = z
  .object({
    code: z
      .string()
      .trim()
      .min(1, "System code is required")
      .refine((code) => code !== "." && code !== "..", 'System code must not be "." or ".."'),
    name: z.string().trim().min(1, "System name is required"),
    type: z.string().trim().min(1, "Connector type is required"),
    connection: z
      .record(z.string(), z.unknown())
      .default({})
      .superRefine((connection, ctx) => {
        const badKey = findSecretLikeKey(connection);
        if (badKey) {
          ctx.addIssue({
            code: "custom",
            path: badKey.split("."),
            message:
              "Raw secrets are forbidden in system connection; place env var names in secrets",
          });
        }
      }),
    secrets: z.record(z.string(), envVarNameSchema).default({}),
    secretExpiresAt: isoDateOrDatetimeSchema.optional(),
    mark: z.number().int().min(0).max(11).optional(),
    reconcileCeiling: z.enum(RECONCILE_MODES).default("observe"),
    offboardingUnmanagedAccess: z.enum(OFFBOARDING_UNMANAGED_ACCESS_MODES).default("remove"),
    reconcileRestoreDeletedAccounts: z.boolean().default(true),
  })
  .strict();

export type SystemConfig = Omit<
  z.infer<typeof systemConfigSchema>,
  "offboardingUnmanagedAccess" | "reconcileRestoreDeletedAccounts"
> & {
  offboardingUnmanagedAccess?: OffboardingUnmanagedAccess;
  reconcileRestoreDeletedAccounts?: boolean;
};

const notifyChannelConfigSchema = z
  .object({
    name: z.string().trim().min(1, "Channel name is required"),
    adapter: z.enum(NOTIFY_ADAPTERS),
    webhookUrlEnv: envVarNameSchema.optional(),
  })
  .strict()
  .superRefine((channel, ctx) => {
    if ((channel.adapter === "pachka" || channel.adapter === "webhook") && !channel.webhookUrlEnv) {
      ctx.addIssue({
        code: "custom",
        path: ["webhookUrlEnv"],
        message: `webhookUrlEnv is required when notify adapter is '${channel.adapter}'`,
      });
    }
  });

export type NotifyChannelConfig = z.infer<typeof notifyChannelConfigSchema>;

export interface Mailbox {
  readonly name?: string;
  readonly address: string;
}

const mailAddressSchema = z.email();

export function parseMailbox(value: string): Mailbox | undefined {
  const trimmed = value.trim();
  const named = /^(?:"([^"\r\n<>]*)"\s*|([^"\r\n<>]*))<([^\s<>,;"]+)>$/.exec(trimmed);
  const address = named ? named[3] : trimmed;
  if (address === undefined || !mailAddressSchema.safeParse(address).success) {
    return undefined;
  }
  const name = (named?.[1] ?? named?.[2] ?? "").trim();
  return name === "" ? { address } : { name, address };
}

const notifyEmailConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    from: z.string().trim().min(1).optional(),
    smtp: z
      .object({
        host: z.string().trim().min(1, "SMTP host is required"),
        port: z.number().int().min(1).max(65535).default(587),
        security: z.enum(SMTP_SECURITY_MODES).default("starttls"),
        user: z.string().trim().min(1).optional(),
        userEnv: envVarNameSchema.optional(),
        passwordEnv: envVarNameSchema.default(`${ENV_PREFIX}SMTP_PASSWORD`),
      })
      .strict()
      .refine((smtp) => smtp.user === undefined || smtp.userEnv === undefined, {
        path: ["userEnv"],
        message: "Set only one of user and userEnv",
        params: { code: "smtp_user_source_conflict" },
      })
      .optional(),
  })
  .strict()
  .superRefine((email, ctx) => {
    if (email.from !== undefined && parseMailbox(email.from) === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["from"],
        message: "Expected an email address with an optional display name",
      });
    }
    if (!email.enabled) {
      return;
    }
    if (email.from === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["from"],
        message: "from is required when email is enabled",
      });
    }
    if (email.smtp === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["smtp"],
        message: "smtp is required when email is enabled",
      });
    }
  });

const notifyConfigSchema = z
  .object({
    channels: z.array(notifyChannelConfigSchema).default([]),
    routes: z.record(z.string().trim().min(1), z.string().trim().min(1)).default({}),
    email: notifyEmailConfigSchema.optional(),
  })
  .strict()
  .default({
    channels: [],
    routes: {},
  })
  .superRefine((notify, ctx) => {
    const channelNames = new Set<string>();
    for (let idx = 0; idx < notify.channels.length; idx += 1) {
      const channel = notify.channels[idx];
      if (!channel) continue;
      if (channel.name === NOTIFY_EMAIL_CHANNEL) {
        ctx.addIssue({
          code: "custom",
          path: ["channels", idx, "name"],
          message: `Channel name "${NOTIFY_EMAIL_CHANNEL}" is reserved for email delivery`,
        });
      }
      if (channelNames.has(channel.name)) {
        ctx.addIssue({
          code: "custom",
          path: ["channels", idx, "name"],
          message: "Duplicate notify channel name",
        });
      }
      channelNames.add(channel.name);
    }

    for (const [eventKey, channelName] of Object.entries(notify.routes)) {
      if (!channelNames.has(channelName)) {
        ctx.addIssue({
          code: "custom",
          path: ["routes", eventKey],
          message: `Notify route references unknown channel "${channelName}"`,
        });
      }
    }
  });

export type NotifyConfig = z.infer<typeof notifyConfigSchema>;

export const DEFAULT_METRICS_PORT = 9464;
export const EMAIL_TRUST_MODES = ["claim", "always", "never"] as const;
export type EmailTrust = (typeof EMAIL_TRUST_MODES)[number];

const oidcClaimRequirementSchema = z
  .object({
    claim: z
      .string({ message: "OIDC require.claim must be a non-empty string" })
      .trim()
      .min(1, "OIDC require.claim must be a non-empty string"),
    anyOf: z
      .array(
        z
          .string({ message: "OIDC require.anyOf entries must be non-empty strings" })
          .trim()
          .min(1, "OIDC require.anyOf entries must be non-empty strings"),
        { message: "OIDC require.anyOf must be a non-empty list of strings" },
      )
      .min(1, "OIDC require.anyOf must contain at least one value"),
  })
  .strict();

export type OidcClaimRequirement = z.infer<typeof oidcClaimRequirementSchema>;

const GITHUB_DEFAULT_API_URL = "https://api.github.com";
const GITHUB_DEFAULT_SCOPES = ["read:org", "user:email"];
const GITHUB_ORG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const GITHUB_TEAM_SLUG_RE = /^[a-z0-9_-]+$/;
const GITHUB_TEAM_REF_MESSAGE = "Expected a GitHub team as org/team-slug or team-slug";

const githubOrgSchema = z
  .string({ message: "GitHub require.org must be an organization login" })
  .trim()
  .toLowerCase()
  .regex(GITHUB_ORG_RE, "GitHub require.org must be an organization login")
  .max(39, "GitHub require.org must be an organization login");

function parseGithubTeamRef(value: string): { org?: string; slug: string } | null {
  const parts = value.split("/");
  const [org, slug] = parts;
  if (parts.length === 1) {
    return org !== undefined && GITHUB_TEAM_SLUG_RE.test(org) ? { slug: org } : null;
  }
  return parts.length === 2 &&
    org !== undefined &&
    slug !== undefined &&
    GITHUB_ORG_RE.test(org) &&
    GITHUB_TEAM_SLUG_RE.test(slug)
    ? { org, slug }
    : null;
}

const githubTeamRefSchema = z
  .string({ message: GITHUB_TEAM_REF_MESSAGE })
  .trim()
  .toLowerCase()
  .transform((value, ctx) => {
    const parsed = parseGithubTeamRef(value);
    if (!parsed) {
      ctx.addIssue({ code: "custom", message: GITHUB_TEAM_REF_MESSAGE });
      return z.NEVER;
    }
    return parsed;
  });

const githubMembershipRequirementSchema = z
  .object({
    org: githubOrgSchema.optional(),
    teams: z
      .array(githubTeamRefSchema)
      .min(1, "GitHub require.teams must be a non-empty list of teams")
      .optional(),
  })
  .strict()
  .superRefine((requirement, ctx) => {
    if (requirement.org === undefined && requirement.teams === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["org"],
        message: "GitHub require needs org or teams",
      });
    }
    requirement.teams?.forEach((team, idx) => {
      if (team.org === undefined && requirement.org === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["teams", idx],
          message: "A GitHub team slug without an organization needs require.org",
        });
      }
    });
  });

export type GithubMembershipRequirement = z.infer<typeof githubMembershipRequirementSchema>;

const signInProviderBaseSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/),
  name: z.string().trim().min(1),
  clientId: z.string().trim().min(1, "clientId is required"),
  clientSecretEnv: envVarNameSchema,
  system: z.string().trim().min(1).optional(),
});

const oidcProviderSchema = signInProviderBaseSchema
  .extend({
    type: z.literal("oidc"),
    issuer: httpBaseUrlSchema,
    emailTrust: z.enum(EMAIL_TRUST_MODES).default("claim"),
    hostedDomain: z
      .hostname()
      .transform((domain) => domain.toLowerCase())
      .optional(),
    require: oidcClaimRequirementSchema.optional(),
    scopes: z.array(z.string().regex(/^\S+$/)).min(1).default(["openid", "profile", "email"]),
  })
  .strict();

export type OidcProviderConfig = z.infer<typeof oidcProviderSchema>;

const githubProviderSchema = signInProviderBaseSchema
  .extend({
    type: z.literal("github"),
    baseUrl: httpBaseUrlSchema.default(GITHUB_DEFAULT_API_URL),
    emailTrust: z.literal("never").default("never"),
    require: githubMembershipRequirementSchema.optional(),
    scopes: z.array(z.string().regex(/^\S+$/)).min(1).default(GITHUB_DEFAULT_SCOPES),
  })
  .strict();

export type GithubProviderConfig = z.infer<typeof githubProviderSchema>;

export const signInProviderSchema = z.discriminatedUnion("type", [
  oidcProviderSchema,
  githubProviderSchema,
]);
export type SignInProviderConfig = z.infer<typeof signInProviderSchema>;

const DEFAULT_SESSION_LIFETIME_MS = 12 * 60 * 60 * 1000;
const DEFAULT_EXPIRY_EVERY_MS = 5 * 60 * 1000;
const DEFAULT_SNAPSHOT_INTERVAL_MS = 15 * 60 * 1000;
const DEFAULT_OUTBOX_RETRY_DELAY_MS = 30 * 1000;
const DEFAULT_OUTBOX_RETRY_DELAY_MAX_MS = 10 * 60 * 1000;

// Connectors own the shape of a connection: a cross-system check reads it as raw records.
function rawRecord(value: unknown, key: string): Record<string, unknown> | undefined {
  const nested =
    value !== null && typeof value === "object"
      ? (value as Record<string, unknown>)[key]
      : undefined;
  return nested !== null && typeof nested === "object" && !Array.isArray(nested)
    ? (nested as Record<string, unknown>)
    : undefined;
}

function rawText(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

export const rawConfigSchema = z
  .object({
    env: z.enum(RUNTIME_ENVS).default("production"),
    app: z
      .object({
        baseUrl: httpUrlSchema,
      })
      .strict(),
    db: z
      .object({
        urlEnv: envVarNameSchema.default(`${ENV_PREFIX}DATABASE_URL`),
        maxConnections: z.number().int().min(1).max(200).default(10),
      })
      .strict()
      .default({
        urlEnv: `${ENV_PREFIX}DATABASE_URL`,
        maxConnections: 10,
      }),
    auth: z
      .object({
        providers: z.array(signInProviderSchema).min(1),
        sessionSecretEnv: envVarNameSchema.default(`${ENV_PREFIX}AUTH_SECRET`),
        identitySystem: z.string().trim().min(1, "auth.identitySystem is required"),
        sessionLifetime: durationMsSchema.default(DEFAULT_SESSION_LIFETIME_MS),
      })
      .strict(),
    systems: z.array(systemConfigSchema).default([]),
    panelSystems: panelSystemsConfigSchema.optional(),
    lifecycle: z
      .object({
        expiryEvery: scheduleIntervalMsSchema.default(DEFAULT_EXPIRY_EVERY_MS),
      })
      .strict()
      .default({
        expiryEvery: DEFAULT_EXPIRY_EVERY_MS,
      }),
    snapshot: z
      .object({
        interval: scheduleIntervalMsSchema.default(DEFAULT_SNAPSHOT_INTERVAL_MS),
      })
      .strict()
      .default({
        interval: DEFAULT_SNAPSHOT_INTERVAL_MS,
      }),
    outbox: z
      .object({
        retryLimit: z.number().int().min(0).max(100).default(10),
        retryDelay: durationMsSchema.default(DEFAULT_OUTBOX_RETRY_DELAY_MS),
        retryDelayMax: durationMsSchema.default(DEFAULT_OUTBOX_RETRY_DELAY_MAX_MS),
      })
      .strict()
      .default({
        retryLimit: 10,
        retryDelay: DEFAULT_OUTBOX_RETRY_DELAY_MS,
        retryDelayMax: DEFAULT_OUTBOX_RETRY_DELAY_MAX_MS,
      }),
    observability: z
      .object({
        otlpEndpoint: httpUrlSchema.optional(),
        metricsPort: z.number().int().min(0).max(65535).default(DEFAULT_METRICS_PORT),
      })
      .strict()
      .default({
        metricsPort: DEFAULT_METRICS_PORT,
      }),
    notify: notifyConfigSchema,
    telemetry: z.strictObject({ enabled: z.boolean().default(true) }).prefault({}),
    mcp: z.strictObject({ allowedOrigins: z.array(exactOriginSchema).default([]) }).prefault({}),
    http: z.strictObject({ trustedProxies: z.array(ipOrCidrSchema).default([]) }).prefault({}),
    bootstrapAdmin: z.email({ message: "Expected a valid email address" }).optional(),
    reconcileCeiling: z.enum(RECONCILE_OVERRIDES).optional(),
    clockFile: z.string().trim().min(1).optional(),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    const providerIds = new Set<string>();
    for (const [idx, provider] of cfg.auth.providers.entries()) {
      if (providerIds.has(provider.id))
        ctx.addIssue({
          code: "custom",
          path: ["auth", "providers", idx, "id"],
          message: "Duplicate provider id",
        });
      providerIds.add(provider.id);
      if (provider.system && !cfg.systems.some((system) => system.code === provider.system))
        ctx.addIssue({
          code: "custom",
          path: ["auth", "providers", idx, "system"],
          message: "Provider system must match a configured system code",
        });
    }
    const seenCodes = new Set<string>();
    for (let idx = 0; idx < cfg.systems.length; idx += 1) {
      const sys = cfg.systems[idx];
      if (!sys) continue;
      if (seenCodes.has(sys.code)) {
        ctx.addIssue({
          code: "custom",
          path: ["systems", idx, "code"],
          message: "Duplicate system code",
        });
      }
      seenCodes.add(sys.code);
    }

    if (
      cfg.systems.length > 0 &&
      !cfg.systems.some((system) => system.code === cfg.auth.identitySystem)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["auth", "identitySystem"],
        message: "auth.identitySystem must match a configured system code",
      });
    }

    // With no identity system the check above already reports it.
    const identitySystem = cfg.systems.find((system) => system.code === cfg.auth.identitySystem);
    const identityAttributes = identitySystem
      ? rawRecord(identitySystem.connection, "personAttributes")
      : undefined;
    if (identitySystem && rawText(identityAttributes, "federationNameId") === undefined) {
      for (const [idx, system] of cfg.systems.entries()) {
        const auth = rawRecord(system.connection, "auth");
        const usesFederation =
          auth?.provider === "yandex_mdb" && rawText(auth, "federationId") !== undefined;
        if (!usesFederation) continue;
        ctx.addIssue({
          code: "custom",
          path: ["systems", idx, "connection", "auth", "federationId"],
          message: `A yandex_mdb system with federationId requires connection.personAttributes.federationNameId on the sign-in system "${cfg.auth.identitySystem}" (auth.identitySystem)`,
        });
      }
    }

    if (cfg.env === "production" && cfg.clockFile !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["clockFile"],
        message: `${ENV_PREFIX}CLOCK_FILE is forbidden when ${ENV_PREFIX}ENV=production`,
      });
    }
  });

export type ParsedRawConfig = Omit<z.infer<typeof rawConfigSchema>, "systems"> & {
  systems: SystemConfig[];
};
