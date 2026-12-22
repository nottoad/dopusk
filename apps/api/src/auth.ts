import { AsyncLocalStorage } from "node:async_hooks";
import {
  type AppConfig,
  type EmailTrust,
  getConfigSecretValues,
  redactSecrets,
} from "@dopusk/config";
import {
  type Actor,
  AppError,
  type BootstrapNotifier,
  bootstrapFirstAdmin,
  type Clock,
  checkSessionAllowed,
  DEFAULT_ADMIN_SETTINGS,
  ensureIdentityExternalAccount,
  evaluateOidcSignInWithBootstrap,
  evaluateSignInMethodLink,
  getActorForSession,
  isUserBanned,
  normalizeEmail,
  type PersonNameFormat,
  pickLocaleFromAcceptLanguage,
  readDefaultLanguage,
  recordAdminSignInIfAdmin,
  recordAuthAccountLinked,
  resolvePersonForNewAuthUser,
  syncSignInPersonProfile,
  type UserActor,
} from "@dopusk/core";
import type { DB, DopuskDatabase } from "@dopusk/db";
import { createNotifier } from "@dopusk/notify";
import { type BetterAuthPlugin, betterAuth } from "better-auth";
import { APIError, getOAuthState } from "better-auth/api";
import {
  admin,
  type GenericOAuthConfig,
  type GenericOAuthUserInfo,
  genericOAuth,
} from "better-auth/plugins";
import { createAccessControl } from "better-auth/plugins/access";
import { defaultStatements, userAc } from "better-auth/plugins/admin/access";
import type { Transaction } from "kysely";
import type { PgBoss } from "pg-boss";
import { z } from "zod";
import { getAuditCorrelationId, resolveAuditCorrelationUuid } from "./audit";
import type { ErrorLogger } from "./http/errors";

const SAFE_IP_ADDRESS_RE = /^[0-9a-fA-F:.]{2,45}$/;

// Carries the client address dopusk resolved to better-auth, which would otherwise apply its own
// proxy rules. The route that forwards a request to the library overwrites any caller's value.
export const INTERNAL_CLIENT_IP_HEADER = "x-dopusk-client-ip";

type GithubProvider = Extract<AppConfig["auth"]["providers"][number], { type: "github" }>;

const SESSION_DENIED_MESSAGES = {
  sign_in_blocked: "Sign-in is blocked",
  person_disabled: "Account is disabled",
  service_identity: "A service identity cannot sign in",
} as const;

// The sign-in callback turns this into `error=<reason>` and sets no cookie.
function sessionDeniedError(reason: keyof typeof SESSION_DENIED_MESSAGES): APIError {
  return new APIError("FORBIDDEN", { code: reason, message: SESSION_DENIED_MESSAGES[reason] });
}

const GITHUB_API_VERSION = "2026-03-10";
const GITHUB_HTTP_TIMEOUT_MS = 10_000;
const GITHUB_CLOUD_API_URL = "https://api.github.com";
const githubUserSchema = z.object({
  id: z.number().int().positive(),
  login: z.string().min(1),
  name: z.string().nullish(),
  email: z.string().nullish(),
  avatar_url: z.string().nullish(),
});
const githubEmailSchema = z.object({
  email: z.string().min(1),
  primary: z.boolean(),
  verified: z.boolean(),
});
const githubMembershipSchema = z.object({ state: z.enum(["active", "pending"]) });

// github.com serves OAuth on the web host and the API on api.github.com; GitHub Enterprise Server
// serves both on one host, with the API under /api/v3.
function githubOAuthUrls(apiUrl: string): { authorizationUrl: string; tokenUrl: string } {
  const webOrigin = apiUrl === GITHUB_CLOUD_API_URL ? "https://github.com" : new URL(apiUrl).origin;
  return {
    authorizationUrl: `${webOrigin}/login/oauth/authorize`,
    tokenUrl: `${webOrigin}/login/oauth/access_token`,
  };
}

// The configured address arrives without trailing slashes (`httpBaseUrlSchema`).
function githubApiUrl(apiUrl: string, path: string): URL {
  return new URL(path, `${apiUrl}/`);
}

// `undefined` also covers a failed or malformed response, so a caller that needs an answer
// refuses instead of guessing.
async function getGitHubJson<T>(
  url: URL,
  accessToken: string,
  schema: z.ZodType<T>,
): Promise<T | undefined> {
  try {
    const response = await fetch(url, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${accessToken}`,
        "user-agent": "dopusk",
        "x-github-api-version": GITHUB_API_VERSION,
      },
      redirect: "manual",
      signal: AbortSignal.timeout(GITHUB_HTTP_TIMEOUT_MS),
    });
    if (!response.ok) return undefined;
    return schema.parse(await response.json());
  } catch {
    return undefined;
  }
}

// Fail-closed: a GitHub API error, a pending invitation, or no matching team refuses the sign-in.
async function meetsGitHubRequirement(
  provider: GithubProvider,
  accessToken: string,
  login: string,
): Promise<boolean> {
  const requirement = provider.require;
  if (!requirement) return true;
  const isActive = async (path: string) =>
    (await getGitHubJson(githubApiUrl(provider.baseUrl, path), accessToken, githubMembershipSchema))
      ?.state === "active";
  if (requirement.org && !(await isActive(`user/memberships/orgs/${requirement.org}`))) {
    return false;
  }
  if (!requirement.teams) return true;
  for (const team of requirement.teams) {
    const org = team.org ?? requirement.org;
    if (org && (await isActive(`orgs/${org}/teams/${team.slug}/memberships/${login}`))) return true;
  }
  return false;
}

// Set only after `require` was checked against GitHub for this profile; sign-in reads it to
// refuse a profile that skipped or failed the check.
const githubMembershipVerified = new WeakMap<object, true>();

// The panel shows the outcome of a link there: `signInMethod=linked`, or `error` with the reason.
export const SIGN_IN_METHODS_RETURN_PATH = "/?panel=sessions";

// The link better-auth is completing for this request, with the address its flow returns to on a
// refusal. `link` is written by the library into the one-time state of a link started from a live
// session and bound to that session; a request body cannot set it. Outside a link callback there
// is none.
async function currentAccountLink(): Promise<{ userId: string; errorURL: string } | null> {
  try {
    const state = await getOAuthState();
    const link = state?.link;
    return link
      ? { userId: link.userId, errorURL: state?.errorURL ?? SIGN_IN_METHODS_RETURN_PATH }
      : null;
  } catch {
    return null;
  }
}

// The external account got another holder while this link was in flight: the database refused the
// insert, and the audit event left with the rolled-back transaction. The error is the one the
// library throws for its own redirects, so the browser returns to the panel with the reason
// instead of a failed request.
function accountTakenRedirect(errorURL: string): APIError {
  return new APIError(
    "FOUND",
    undefined,
    new Headers({
      location: `${errorURL}${errorURL.includes("?") ? "&" : "?"}error=sign_in_method_in_use`,
    }),
  );
}

function isAccountTaken(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "23505" &&
    "constraint" in error &&
    error.constraint === "auth_account_provider_id_account_id_key"
  );
}

async function getGitHubProfile(
  provider: GithubProvider,
  accessToken: string | undefined,
): Promise<GenericOAuthUserInfo | null> {
  if (!accessToken) return null;
  const user = await getGitHubJson(
    githubApiUrl(provider.baseUrl, "user"),
    accessToken,
    githubUserSchema,
  );
  if (!user) return null;
  const emails = await getGitHubJson(
    githubApiUrl(provider.baseUrl, "user/emails"),
    accessToken,
    z.array(githubEmailSchema),
  );
  const primary = emails?.find((entry) => entry.primary);
  const email = primary?.verified
    ? primary.email
    : (user.email ?? primary?.email ?? emails?.[0]?.email);
  const profile: GenericOAuthUserInfo = {
    // The numeric user ID is the account identity; the login and the email are not.
    id: String(user.id),
    login: user.login,
    name: user.name?.trim() || user.login,
    email: email ?? null,
    emailVerified: false,
    image: user.avatar_url || undefined,
  };
  if (await meetsGitHubRequirement(provider, accessToken, user.login)) {
    githubMembershipVerified.set(profile, true);
  }
  return profile;
}

function githubOAuthConfig(provider: GithubProvider, clientSecret: string): GenericOAuthConfig {
  const urls = githubOAuthUrls(provider.baseUrl);
  return {
    providerId: provider.id,
    name: provider.name,
    clientId: provider.clientId,
    clientSecret,
    authorizationUrl: urls.authorizationUrl,
    tokenUrl: urls.tokenUrl,
    scopes: provider.scopes,
    pkce: true,
    getUserInfo: (tokens) => getGitHubProfile(provider, tokens.accessToken),
    // The library links an untrusted provider only on a verified address. An explicit link
    // needs none, because the session that started it is the proof, so the address is reported
    // as verified for the length of that callback alone. A sign-in never trusts it.
    mapProfileToUser: async (profile) => ({
      ...(profile.email ? { email: normalizeEmail(profile.email) } : {}),
      emailVerified: (await currentAccountLink()) !== null,
    }),
  };
}

const oidcClaimsSchema = z.object({
  sub: z.string().min(1),
  email: z.string().min(1),
  email_verified: z.unknown().optional(),
  name: z.string().optional(),
  given_name: z.unknown().optional(),
  family_name: z.unknown().optional(),
  picture: z.string().optional(),
  preferred_username: z.unknown().optional(),
  hd: z.unknown().optional(),
});

const adminAccessControl = createAccessControl(defaultStatements);
const readOnlyAdminRole = adminAccessControl.newRole({
  user: ["list"],
  session: ["list"],
});

export const DISABLED_ADMIN_PATHS = [
  "/admin/create-user",
  "/admin/update-user",
  "/admin/remove-user",
  "/admin/set-user-password",
  "/admin/set-role",
  "/admin/ban-user",
  "/admin/unban-user",
  "/admin/impersonate-user",
  "/admin/stop-impersonating",
  "/admin/revoke-user-session",
  "/admin/revoke-user-sessions",
  "/admin/list-user-sessions",
  "/list-sessions",
  "/revoke-session",
  "/revoke-sessions",
  "/revoke-other-sessions",
  "/link-social",
  "/unlink-account",
  "/update-user",
  "/admin/list-users",
];

interface PendingSignInContext {
  action: "sign-in" | "create-user" | "link-account";
  providerId: string;
  emailTrust: EmailTrust;
  sub: string | null;
  email: string | null;
  emailVerified: boolean;
  givenName: unknown;
  familyName: unknown;
  name: string | null;
  preferredUsername: string | null;
  system?: string;
  matchedPersonId?: string;
}

function connectionNameFormat(
  connection: Readonly<Record<string, unknown>> | undefined,
): PersonNameFormat {
  return connection?.nameFormat === "firstLast" ? "firstLast" : "lastFirst";
}

export interface CreateApiAuthOptions {
  config: AppConfig;
  db: DopuskDatabase;
  clock: Clock;
  boss?: PgBoss;
  notify?: BootstrapNotifier;
  logger?: ErrorLogger;
}

function buildOidcDiscoveryUrl(issuer: string): string {
  const discoveryPath = "/.well-known/openid-configuration";
  if (issuer.endsWith(discoveryPath)) {
    return issuer;
  }
  return `${issuer}${discoveryPath}`;
}

function normalizeOptionalEmail(email: unknown): string | undefined {
  return typeof email === "string" ? normalizeEmail(email) : undefined;
}

const verifiedIdTokenClaims = new WeakMap<object, Readonly<Record<string, unknown>>>();

// Generic OAuth verifies the ID token before calling this profile mapper.
async function getIdTokenProfile({ idToken }: { idToken?: string }) {
  const payload = idToken?.split(".")[1];
  if (!payload) {
    return null;
  }
  let parsedPayload: unknown;
  try {
    parsedPayload = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!parsedPayload || typeof parsedPayload !== "object" || Array.isArray(parsedPayload)) {
    return null;
  }
  const result = oidcClaimsSchema.safeParse(parsedPayload);
  if (!result.success) {
    return null;
  }
  const email = normalizeEmail(result.data.email);
  if (!email) {
    return null;
  }
  const rawClaims: Record<string, unknown> = Object.assign(
    Object.create(null) as Record<string, unknown>,
    parsedPayload,
  );
  const { email_verified, picture, email: _rawEmail, ...claims } = result.data;
  const profile = {
    ...claims,
    email,
    emailVerified: email_verified === true || email_verified === "true",
    image: picture,
  };
  verifiedIdTokenClaims.set(profile, rawClaims);
  return profile;
}

function extractRequestHeader(context: unknown, name: string): string | null {
  if (!context || typeof context !== "object") {
    return null;
  }
  const ctx = context as {
    headers?: Headers | null;
    request?: { headers?: Headers | null } | null;
  };
  const headers = ctx.headers ?? ctx.request?.headers ?? null;
  if (headers && typeof headers.get === "function") {
    return headers.get(name);
  }
  return null;
}

function extractAcceptLanguage(context: unknown): string | null {
  return extractRequestHeader(context, "accept-language");
}

function scrubLogArgs(args: unknown[], secretValues: readonly string[]): unknown[] {
  return args.map((arg) => {
    if (typeof arg === "string") {
      return redactSecrets(arg, secretValues);
    }
    if (arg instanceof Error) {
      return redactSecrets(arg.message, secretValues);
    }
    if (arg && typeof arg === "object") {
      try {
        return redactSecrets(JSON.stringify(arg), secretValues);
      } catch {
        return "[unserializable]";
      }
    }
    return arg;
  });
}

export function lazyBossStart(boss: PgBoss, logger?: ErrorLogger): () => Promise<boolean> {
  if (boss.listenerCount("error") === 0) {
    boss.on("error", (err) => {
      logger?.error("pg-boss error", err);
    });
  }
  let starting: Promise<boolean> | undefined;
  return () => {
    starting ??= boss.start({ attempts: 3 }).then(
      () => true,
      (err: unknown) => {
        logger?.error("pg-boss start failed", err);
        starting = undefined;
        return false;
      },
    );
    return starting;
  };
}

export function createBossReadyGuard(bossReady: () => Promise<boolean>): () => Promise<void> {
  return async (): Promise<void> => {
    if (!(await bossReady())) {
      throw new AppError("internal", "Queue is unavailable");
    }
  };
}

export function createApiAuth(options: CreateApiAuthOptions) {
  const { config, db, clock } = options;
  const sessionSecret = config.secrets.sessionSecret;
  const oidcClientSecrets = config.secrets.oidcClientSecrets;
  if (
    !sessionSecret ||
    !oidcClientSecrets ||
    config.auth.providers.some((provider) => !oidcClientSecrets[provider.id])
  ) {
    throw new Error("Missing required auth secrets for API auth setup");
  }

  const secretValues = [
    ...new Set([
      ...Object.values(oidcClientSecrets),
      sessionSecret,
      ...getConfigSecretValues(config),
    ]),
  ]
    .filter((v) => v.length > 0)
    .sort((a, b) => b.length - a.length);
  const identitySystemConfig = config.systems.find(
    (system) => system.code === config.auth.identitySystem,
  );
  const identityNameFormat = connectionNameFormat(identitySystemConfig?.connection);
  const pendingSignIns = new WeakMap<object, PendingSignInContext>();
  const pendingLinkAudits = new Map<string, Array<{ correlationId: string }>>();
  const activeAuthTrx = new AsyncLocalStorage<Transaction<DB>>();
  const authDb = new Proxy(db, {
    get(target, prop) {
      const active = activeAuthTrx.getStore() ?? target;
      const value = Reflect.get(active, prop, active);
      return typeof value === "function" ? value.bind(active) : value;
    },
  });
  const buildLinkAuditKey = (userId: string, providerId: string, accountId: string) =>
    `${userId}\0${providerId}\0${accountId}`;
  const persistWithLinkAudit = async <TResult>(
    args: { model: string; data: Record<string, unknown> },
    runBaseCreate: () => Promise<TResult>,
  ): Promise<TResult> => {
    if (args.model === "account") {
      const userId = typeof args.data.userId === "string" ? args.data.userId : "";
      const providerId = typeof args.data.providerId === "string" ? args.data.providerId : "";
      const accountId = typeof args.data.accountId === "string" ? args.data.accountId : "";
      const key = buildLinkAuditKey(userId, providerId, accountId);
      const queue = pendingLinkAudits.get(key);
      const pendingLink = queue?.shift();
      if (queue && queue.length === 0) {
        pendingLinkAudits.delete(key);
      }
      if (pendingLink) {
        let created: TResult | undefined;
        try {
          await recordAuthAccountLinked(db, {
            userId,
            providerId,
            accountId,
            clock,
            correlationId: pendingLink.correlationId,
            secretValues,
            beforeAudit: async (trx) => {
              const persisted = await activeAuthTrx.run(trx, runBaseCreate);
              if (!persisted) {
                throw new AppError("internal", "Failed to persist linked auth account");
              }
              created = persisted;
            },
          });
        } catch (error) {
          const link = isAccountTaken(error) ? await currentAccountLink() : null;
          if (link) throw accountTakenRedirect(link.errorURL);
          throw error;
        }
        if (created === undefined) {
          throw new AppError("internal", "Failed to persist linked auth account");
        }
        return created;
      }
    }
    return runBaseCreate();
  };
  const atomicAccountLinkPlugin: BetterAuthPlugin = {
    id: "atomic-account-link",
    init(ctx) {
      const baseCreate = ctx.adapter.create.bind(ctx.adapter);
      ctx.adapter.create = (args) => persistWithLinkAudit(args, () => baseCreate(args));
    },
  };
  // better-auth inserts the session after `session.create.before` has returned, so a block can
  // commit in between. The lock on the user row makes a later block wait for the insert and then
  // delete the session, and makes the insert see an earlier block.
  const createUnlessBlocked = async <TResult>(
    data: Record<string, unknown>,
    runBaseCreate: () => Promise<TResult>,
  ): Promise<TResult> => {
    const userId = typeof data.userId === "string" ? data.userId : "";
    const insertUnderUserLock = async (trx: Transaction<DB>) => {
      const user = await trx
        .selectFrom("auth_user")
        .select(["banned", "ban_expires"])
        .where("id", "=", userId)
        .forShare()
        .executeTakeFirst();
      if (!user || isUserBanned(user.banned, user.ban_expires, clock.now())) {
        throw sessionDeniedError("sign_in_blocked");
      }
      return activeAuthTrx.run(trx, runBaseCreate);
    };
    const active = activeAuthTrx.getStore();
    return active ? insertUnderUserLock(active) : db.transaction().execute(insertUnderUserLock);
  };
  const blockedSessionGuardPlugin: BetterAuthPlugin = {
    id: "blocked-session-guard",
    init(ctx) {
      const baseCreate = ctx.adapter.create.bind(ctx.adapter);
      ctx.adapter.create = (args) =>
        args.model === "session"
          ? createUnlessBlocked(args.data, () => baseCreate(args))
          : baseCreate(args);
    },
  };
  const sessionExpiresInSeconds = Math.max(1, Math.floor(config.auth.sessionLifetime / 1000));
  const resolveCorrelationId = (context: unknown): string => {
    const rawCorrelation =
      getAuditCorrelationId() ??
      extractRequestHeader(context, "x-correlation-id") ??
      extractRequestHeader(context, "x-request-id");
    return resolveAuditCorrelationUuid(rawCorrelation);
  };
  const bootstrapNotify: BootstrapNotifier | undefined =
    options.notify ??
    (options.boss
      ? (() => {
          const boss = options.boss;
          const ensureBossReady = createBossReadyGuard(lazyBossStart(boss, options.logger));
          const notifier = createNotifier({
            boss,
            config,
            outboxConfig: config.outbox,
          });
          return async (trx, event) => {
            await ensureBossReady();
            return notifier.notify(trx, event);
          };
        })()
      : undefined);

  return betterAuth({
    baseURL: config.app.baseUrl,
    basePath: "/api/auth",
    secret: sessionSecret,
    database: {
      db: authDb,
      type: "postgres",
    },
    emailAndPassword: {
      enabled: false,
    },
    disabledPaths: DISABLED_ADMIN_PATHS,
    advanced: {
      ipAddress: { ipAddressHeaders: [INTERNAL_CLIENT_IP_HEADER] },
    },
    logger: {
      level: "warn",
      log: (level, message, ...args) => {
        if (level !== "error" && level !== "warn") {
          return;
        }
        const safeMessage = redactSecrets(message, secretValues);
        const safeArgs = scrubLogArgs(args, secretValues);
        const details = safeArgs.length > 0 ? safeArgs : undefined;
        if (options.logger) {
          if (level === "warn" && options.logger.warn) {
            options.logger.warn(`[auth:${level}] ${safeMessage}`, details);
          } else {
            options.logger.error(`[auth:${level}] ${safeMessage}`, details);
          }
        } else {
          console.warn(`[auth:${level}] ${safeMessage}`, ...safeArgs);
        }
      },
    },
    session: {
      expiresIn: sessionExpiresInSeconds,
      disableSessionRefresh: true,
      modelName: "auth_session",
      fields: {
        expiresAt: "expires_at",
        token: "token",
        createdAt: "created_at",
        updatedAt: "updated_at",
        ipAddress: "ip_address",
        userAgent: "user_agent",
        userId: "user_id",
      },
    },
    user: {
      modelName: "auth_user",
      fields: {
        emailVerified: "email_verified",
        createdAt: "created_at",
        updatedAt: "updated_at",
      },
      additionalFields: {
        person_id: {
          type: "number",
          bigint: true,
          required: false,
          input: false,
          fieldName: "person_id",
        },
        locale: {
          type: "string",
          required: true,
          defaultValue: DEFAULT_ADMIN_SETTINGS.defaultLanguage,
          input: false,
          fieldName: "locale",
        },
      },
      async validateUserInfo(data, ctx) {
        const profile = data.source.method === "oauth" ? data.source.oauth?.profile : undefined;
        const provider =
          data.source.method === "oauth"
            ? config.auth.providers.find((item) => item.id === data.source.oauth?.providerId)
            : undefined;
        if (!provider) return { error: "sign_in_blocked" };
        if (provider.type === "github") {
          if (!profile || githubMembershipVerified.get(profile) !== true) {
            return { error: "membership_required" };
          }
        }
        if (provider.type === "oidc") {
          const hostedDomain = provider.hostedDomain;
          if (
            hostedDomain &&
            (typeof profile?.hd !== "string" || profile.hd.toLowerCase() !== hostedDomain)
          ) {
            return { error: "domain_not_allowed" };
          }
        }
        const sub =
          typeof profile?.sub === "string"
            ? profile.sub
            : typeof profile?.id === "string"
              ? profile.id
              : null;
        const preferredUsername =
          typeof profile?.preferred_username === "string"
            ? profile.preferred_username
            : provider.type === "github" && typeof profile?.login === "string"
              ? profile.login
              : null;

        const email = normalizeOptionalEmail(data.user.email) || null;
        const emailVerified = data.user.emailVerified === true;
        const name = typeof profile?.name === "string" ? profile.name : null;

        const link = await currentAccountLink();
        if (link) {
          // A method linked from the profile: the live session that started the link decides who
          // receives it. The address is neither trusted nor compared, and nothing moves between
          // users.
          const linked = await evaluateSignInMethodLink(db, {
            userId: link.userId,
            providerId: provider.id,
            accountId: sub,
            requiredClaim: provider.type === "oidc" ? provider.require : undefined,
            idTokenClaims:
              provider.type === "oidc" && profile
                ? (verifiedIdTokenClaims.get(profile) ?? null)
                : null,
            clock,
          });
          if (!linked.allowed) {
            return { error: linked.reason };
          }
          if (ctx && typeof ctx === "object") {
            // Read by the account hook, which writes the `auth_account.linked` event in the
            // transaction of the insert.
            pendingSignIns.set(ctx, {
              action: "link-account",
              providerId: provider.id,
              emailTrust: provider.emailTrust,
              sub,
              email: null,
              emailVerified: false,
              givenName: profile?.given_name,
              familyName: profile?.family_name,
              name,
              preferredUsername,
              system: provider.system,
            });
          }
          return;
        }

        const decision = await evaluateOidcSignInWithBootstrap(db, {
          action: data.source.action,
          providerId: provider.id,
          userId: typeof data.user.id === "string" ? data.user.id : undefined,
          sub,
          email,
          emailVerified,
          emailTrust: provider.emailTrust,
          identitySystem: provider.system,
          requiredClaim: provider.type === "oidc" ? provider.require : undefined,
          idTokenClaims:
            provider.type === "oidc" && profile
              ? (verifiedIdTokenClaims.get(profile) ?? null)
              : null,
          bootstrapAdmin: config.bootstrapAdmin,
          clock,
          logger: options.logger,
        });

        if (!decision.allowed) {
          return { error: decision.reason };
        }

        if (ctx && typeof ctx === "object") {
          pendingSignIns.set(ctx, {
            action: data.source.action,
            providerId: provider.id,
            emailTrust: provider.emailTrust,
            sub,
            email,
            emailVerified,
            givenName: profile?.given_name,
            familyName: profile?.family_name,
            name,
            preferredUsername,
            system: provider.system,
            matchedPersonId: decision.personId,
          });
        }
      },
    },
    account: {
      modelName: "auth_account",
      fields: {
        accountId: "account_id",
        providerId: "provider_id",
        userId: "user_id",
        accessToken: "access_token",
        refreshToken: "refresh_token",
        idToken: "id_token",
        accessTokenExpiresAt: "access_token_expires_at",
        refreshTokenExpiresAt: "refresh_token_expires_at",
        createdAt: "created_at",
        updatedAt: "updated_at",
      },
      updateAccountOnSignIn: false,
      accountLinking: {
        enabled: true,
        disableImplicitLinking: false,
        requireLocalEmailVerified: true,
        // Read by the explicit link only: there the live session, not a matching address, proves
        // who is linking. Linking at sign-in stays gated by `validateUserInfo`.
        allowDifferentEmails: true,
      },
    },
    verification: {
      modelName: "auth_verification",
      fields: {
        expiresAt: "expires_at",
        createdAt: "created_at",
        updatedAt: "updated_at",
      },
    },
    plugins: [
      genericOAuth({
        config: [
          ...config.auth.providers.flatMap((provider): GenericOAuthConfig[] => {
            if (provider.type === "github") {
              return [githubOAuthConfig(provider, oidcClientSecrets[provider.id] ?? "")];
            }
            return [
              {
                providerId: provider.id,
                discoveryUrl: buildOidcDiscoveryUrl(provider.issuer),
                clientId: provider.clientId,
                clientSecret: oidcClientSecrets[provider.id] ?? "",
                scopes: provider.scopes,
                authorizationUrlParams: provider.hostedDomain
                  ? { hd: provider.hostedDomain }
                  : undefined,
                getUserInfo:
                  provider.hostedDomain || provider.require ? getIdTokenProfile : undefined,
                mapProfileToUser: async (profile) => {
                  const email = normalizeOptionalEmail(profile.email);
                  if (provider.emailTrust === "always" || (await currentAccountLink()) !== null) {
                    return {
                      ...(email !== undefined ? { email } : {}),
                      emailVerified: true,
                    };
                  }
                  return {
                    ...(email !== undefined ? { email } : {}),
                    ...(provider.emailTrust === "never" ? { emailVerified: false } : {}),
                  };
                },
                pkce: true,
                requireIdTokenVerification: true,
              },
            ];
          }),
        ],
      }),
      admin({
        defaultRole: "user",
        adminRoles: ["admin"],
        ac: adminAccessControl,
        roles: {
          admin: readOnlyAdminRole,
          user: userAc,
        },
        allowImpersonatingAdmins: false,
        schema: {
          user: {
            fields: {
              banReason: "ban_reason",
              banExpires: "ban_expires",
            },
          },
          session: {
            fields: {
              impersonatedBy: "impersonated_by",
            },
          },
        },
      }),
      atomicAccountLinkPlugin,
      blockedSessionGuardPlugin,
    ],
    databaseHooks: {
      user: {
        create: {
          async before(user, context) {
            const acceptLanguage = extractAcceptLanguage(context);
            const locale = pickLocaleFromAcceptLanguage(
              acceptLanguage,
              await readDefaultLanguage(db, options.logger),
            );
            const pending =
              context && typeof context === "object" ? pendingSignIns.get(context) : undefined;

            const normalizedEmail = normalizeEmail(user.email);
            if (!normalizedEmail) {
              return false;
            }
            const isIdentityProvider = pending?.system === config.auth.identitySystem;
            const personId = await resolvePersonForNewAuthUser(db, {
              sub: pending?.sub,
              email: normalizedEmail,
              emailVerified: user.emailVerified === true,
              emailTrust: pending?.emailTrust,
              name: pending?.name ?? user.name,
              ...(isIdentityProvider
                ? {
                    givenName: pending?.givenName,
                    familyName: pending?.familyName,
                    nameFormat: identityNameFormat,
                  }
                : {}),
              preferredUsername: pending?.preferredUsername,
              identitySystem: pending?.system,
              matchedPersonId: pending?.matchedPersonId,
            });

            if (context && typeof context === "object") {
              pendingSignIns.set(context, {
                action: pending?.action ?? "create-user",
                providerId: pending?.providerId ?? "",
                emailTrust: pending?.emailTrust ?? "claim",
                sub: pending?.sub ?? null,
                email: pending?.email ?? normalizedEmail,
                emailVerified: pending?.emailVerified ?? user.emailVerified === true,
                givenName: pending?.givenName,
                familyName: pending?.familyName,
                name: pending?.name ?? (typeof user.name === "string" ? user.name : null),
                preferredUsername: pending?.preferredUsername ?? null,
                system: pending?.system,
                matchedPersonId: personId,
              });
            }

            return {
              data: {
                ...user,
                email: normalizedEmail,
                person_id: personId,
                locale,
              },
            };
          },
          async after(user, context) {
            const pending =
              context && typeof context === "object" ? pendingSignIns.get(context) : undefined;
            if (!config.bootstrapAdmin || pending?.emailTrust === "never") {
              return;
            }
            await bootstrapFirstAdmin(db, {
              userId: user.id,
              email: user.email,
              emailTrust: pending?.emailTrust,
              bootstrapAdmin: config.bootstrapAdmin,
              clock,
              correlationId: resolveCorrelationId(context),
              secretValues,
              source: "sign_in",
              notify: bootstrapNotify,
            });
          },
        },
        update: {
          async before(user) {
            const email = normalizeOptionalEmail(user.email);
            if (email === undefined) {
              return;
            }
            if (!email) {
              return false;
            }
            return {
              data: {
                ...user,
                email,
              },
            };
          },
        },
      },
      account: {
        create: {
          async before(account, context) {
            const pending =
              context && typeof context === "object" ? pendingSignIns.get(context) : undefined;
            if (pending?.action === "link-account") {
              const key = buildLinkAuditKey(account.userId, account.providerId, account.accountId);
              const queue = pendingLinkAudits.get(key) ?? [];
              queue.push({ correlationId: resolveCorrelationId(context) });
              pendingLinkAudits.set(key, queue);
            }
            return {
              data: {
                ...account,
                accessToken: null,
                refreshToken: null,
                idToken: null,
                accessTokenExpiresAt: null,
                refreshTokenExpiresAt: null,
                password: null,
              },
            };
          },
        },
        update: {
          async before(account) {
            return {
              data: {
                ...account,
                accessToken: null,
                refreshToken: null,
                idToken: null,
                accessTokenExpiresAt: null,
                refreshTokenExpiresAt: null,
                password: null,
              },
            };
          },
        },
      },
      session: {
        create: {
          async before(session, context) {
            const check = await checkSessionAllowed(db, session.userId, clock);
            if (!check.ok) {
              throw sessionDeniedError(check.reason);
            }

            const pending =
              context && typeof context === "object" ? pendingSignIns.get(context) : undefined;
            if (check.personId) {
              const sub = pending?.sub ?? null;
              if (sub && pending?.system) {
                await ensureIdentityExternalAccount(db, {
                  identitySystem: pending.system,
                  sub,
                  personId: check.personId,
                  login: pending?.preferredUsername ?? null,
                  clock,
                });
              }
              if (sub && pending?.system === config.auth.identitySystem) {
                await syncSignInPersonProfile(db, {
                  personId: check.personId,
                  userId: session.userId,
                  identitySystem: config.auth.identitySystem,
                  providerSystem: pending.system,
                  sub,
                  email: pending.email,
                  emailVerified: pending.emailVerified,
                  emailTrust: pending.emailTrust,
                  givenName: pending.givenName,
                  familyName: pending.familyName,
                  name: pending.name,
                  nameFormat: identityNameFormat,
                  clock,
                  correlationId: resolveCorrelationId(context),
                  secretValues,
                });
              }
            }

            if (config.bootstrapAdmin && pending?.emailTrust !== "never") {
              await bootstrapFirstAdmin(db, {
                userId: session.userId,
                emailTrust: pending?.emailTrust,
                bootstrapAdmin: config.bootstrapAdmin,
                clock,
                correlationId: resolveCorrelationId(context),
                secretValues,
                source: "sign_in",
                notify: bootstrapNotify,
              });
            }
          },
          async after(session, context) {
            const correlationId = resolveCorrelationId(context);

            const ipAddress =
              session.ipAddress && SAFE_IP_ADDRESS_RE.test(session.ipAddress)
                ? session.ipAddress
                : undefined;

            await recordAdminSignInIfAdmin(db, {
              userId: session.userId,
              clock,
              correlationId,
              secretValues,
              details: {
                userId: session.userId,
                ...(ipAddress ? { ipAddress } : {}),
              },
            });
          },
        },
      },
    },
  });
}

export type ApiAuth = ReturnType<typeof createApiAuth>;

export async function startSignInMethodConnect(options: {
  auth: Pick<ApiAuth, "api">;
  config: AppConfig;
  db: DopuskDatabase;
  headers: Headers;
  actor: UserActor;
  providerId: string;
  clock: Clock;
}): Promise<{ url: string; setCookies: string[] }> {
  const provider = options.config.auth.providers.find((item) => item.id === options.providerId);
  if (!provider) {
    throw new AppError("not_found", "Sign-in provider not found");
  }
  const decision = await evaluateSignInMethodLink(options.db, {
    userId: options.actor.userId,
    providerId: provider.id,
    clock: options.clock,
  });
  if (!decision.allowed) {
    throw new AppError(
      decision.reason === "sign_in_method_in_use" ? "conflict" : "forbidden",
      "The sign-in method cannot be connected",
      { reason: decision.reason },
    );
  }

  let started: { headers: Headers; response: { url?: string } };
  try {
    // The library's own HTTP route for this stays closed: a link starts only here, from the
    // session dopusk has resolved, and the library ties its one-time state to that session.
    started = await options.auth.api.linkSocialAccount({
      body: {
        provider: provider.id,
        callbackURL: `${SIGN_IN_METHODS_RETURN_PATH}&signInMethod=linked`,
        errorCallbackURL: SIGN_IN_METHODS_RETURN_PATH,
        disableRedirect: true,
      },
      headers: options.headers,
      returnHeaders: true,
    });
  } catch (error) {
    if (error instanceof APIError && error.status === "UNAUTHORIZED") {
      throw new AppError("unauthenticated", "Authentication required");
    }
    throw error;
  }
  if (!started.response.url) {
    throw new AppError("internal", "The sign-in provider returned no authorization URL");
  }
  return { url: started.response.url, setCookies: started.headers.getSetCookie() };
}

export function createAuthSessionResolver(
  auth: ApiAuth,
  db: DopuskDatabase,
  clock: Clock,
): (request: Request) => Promise<UserActor | null> {
  return async (request: Request): Promise<UserActor | null> => {
    const session = await auth.api.getSession({
      headers: request.headers,
    });
    if (!session?.user?.id) {
      return null;
    }
    const actor = await getActorForSession(db, session.user.id, clock);
    return actor ? { ...actor, sessionId: session.session.id } : null;
  };
}

export function assertUserActor(actor: Actor | null): UserActor {
  if (!actor) {
    throw new AppError("unauthenticated", "Authentication required");
  }
  if (actor.kind !== "user") {
    throw new AppError("forbidden", "User session required");
  }
  return actor;
}

interface SessionCookieAttributes {
  httpOnly?: boolean;
  sameSite?: string | boolean;
  path?: string;
  secure?: boolean;
  domain?: string;
  partitioned?: boolean;
}

async function signCookieValue(value: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  const sig = Buffer.from(sigBuf).toString("base64");
  return encodeURIComponent(`${value}.${sig}`);
}

function serializeSetCookie(
  name: string,
  encodedValue: string,
  maxAgeSeconds: number,
  attributes: SessionCookieAttributes,
): string {
  const parts = [`${name}=${encodedValue}`, `Max-Age=${Math.max(1, Math.floor(maxAgeSeconds))}`];
  if (attributes.domain) parts.push(`Domain=${attributes.domain}`);
  parts.push(`Path=${attributes.path ?? "/"}`);
  if (attributes.httpOnly !== false) parts.push("HttpOnly");
  if (attributes.secure) parts.push("Secure");
  if (typeof attributes.sameSite === "string" && attributes.sameSite.length > 0) {
    const normalized =
      attributes.sameSite[0]?.toUpperCase() + attributes.sameSite.slice(1).toLowerCase();
    parts.push(`SameSite=${normalized}`);
  } else if (attributes.sameSite === true) {
    parts.push("SameSite=Strict");
  }
  if (attributes.partitioned) parts.push("Partitioned");
  return parts.join("; ");
}

export async function buildBetterAuthSessionCookie(
  auth: Pick<ApiAuth, "handler"> & Partial<Pick<ApiAuth, "$context">>,
  config: AppConfig,
  sessionToken: string,
): Promise<string> {
  if (auth.$context) {
    const ctx = await auth.$context;
    const cookie = ctx.authCookies.sessionToken;
    const signedValue = await signCookieValue(sessionToken, ctx.secret);
    return serializeSetCookie(
      cookie.name,
      signedValue,
      ctx.sessionConfig.expiresIn,
      cookie.attributes,
    );
  }

  const secure = config.app.baseUrl.startsWith("https://");
  const name = secure ? "__Secure-better-auth.session_token" : "better-auth.session_token";
  const secret = config.secrets.sessionSecret ?? "";
  const signedValue = await signCookieValue(sessionToken, secret);
  const maxAgeSeconds = Math.max(1, Math.floor(config.auth.sessionLifetime / 1000));
  return serializeSetCookie(name, signedValue, maxAgeSeconds, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    secure,
  });
}
