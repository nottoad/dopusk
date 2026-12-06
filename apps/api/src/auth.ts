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
  getActorForSession,
  pickLocaleFromAcceptLanguage,
  readDefaultLanguage,
  recordAdminSignInIfAdmin,
  recordAuthAccountLinked,
  resolvePersonForNewAuthUser,
  type UserActor,
} from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";
import { createNotifier } from "@dopusk/notify";
import { betterAuth } from "better-auth";
import { APIError } from "better-auth/api";
import { admin, genericOAuth } from "better-auth/plugins";
import { createAccessControl } from "better-auth/plugins/access";
import { defaultStatements, userAc } from "better-auth/plugins/admin/access";
import type { PgBoss } from "pg-boss";
import { z } from "zod";
import { getAuditCorrelationId, resolveAuditCorrelationUuid } from "./audit";
import type { ErrorLogger } from "./http/errors";

const SAFE_IP_ADDRESS_RE = /^[0-9a-fA-F:.]{2,45}$/;

const oidcClaimsSchema = z.object({
  sub: z.string().min(1),
  email: z.string().min(1),
  email_verified: z.unknown().optional(),
  name: z.string().optional(),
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
];

interface PendingSignInContext {
  action: "sign-in" | "create-user" | "link-account";
  providerId: string;
  emailTrust: EmailTrust;
  sub: string | null;
  preferredUsername: string | null;
  system?: string;
  matchedPersonId?: string;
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

// Generic OAuth verifies the ID token before calling this profile mapper.
async function getIdTokenProfile({ idToken }: { idToken?: string }) {
  const payload = idToken?.split(".")[1];
  if (!payload) {
    return null;
  }
  const result = oidcClaimsSchema.safeParse(
    JSON.parse(Buffer.from(payload, "base64url").toString("utf8")),
  );
  if (!result.success) {
    return null;
  }
  const { email_verified, picture, ...claims } = result.data;
  return {
    ...claims,
    emailVerified: email_verified === true || email_verified === "true",
    image: picture,
  };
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
  const pendingSignIns = new WeakMap<object, PendingSignInContext>();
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
      db,
      type: "postgres",
    },
    emailAndPassword: {
      enabled: false,
    },
    disabledPaths: DISABLED_ADMIN_PATHS,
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
        const hostedDomain = provider.hostedDomain;
        if (
          hostedDomain &&
          (typeof profile?.hd !== "string" || profile.hd.toLowerCase() !== hostedDomain)
        ) {
          return { error: "domain_not_allowed" };
        }
        const sub =
          typeof profile?.sub === "string"
            ? profile.sub
            : typeof profile?.id === "string"
              ? profile.id
              : null;
        const preferredUsername =
          typeof profile?.preferred_username === "string" ? profile.preferred_username : null;

        const decision = await evaluateOidcSignInWithBootstrap(db, {
          action: data.source.action,
          providerId: provider.id,
          userId: typeof data.user.id === "string" ? data.user.id : undefined,
          sub,
          email: typeof data.user.email === "string" ? data.user.email : null,
          emailVerified: data.user.emailVerified === true,
          emailTrust: provider.emailTrust,
          identitySystem: provider.system,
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
        config: config.auth.providers.map((provider) => ({
          providerId: provider.id,
          discoveryUrl: buildOidcDiscoveryUrl(provider.issuer),
          clientId: provider.clientId,
          clientSecret: oidcClientSecrets[provider.id] ?? "",
          scopes: provider.scopes,
          authorizationUrlParams: provider.hostedDomain ? { hd: provider.hostedDomain } : undefined,
          getUserInfo: provider.hostedDomain ? getIdTokenProfile : undefined,
          mapProfileToUser:
            provider.emailTrust === "always"
              ? () => ({ emailVerified: true })
              : provider.emailTrust === "never"
                ? () => ({ emailVerified: false })
                : undefined,
          pkce: true,
          requireIdTokenVerification: true,
        })),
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

            const personId = await resolvePersonForNewAuthUser(db, {
              sub: pending?.sub,
              email: user.email,
              emailVerified: user.emailVerified === true,
              emailTrust: pending?.emailTrust,
              name: user.name,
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
                preferredUsername: pending?.preferredUsername ?? null,
                system: pending?.system,
                matchedPersonId: personId,
              });
            }

            return {
              data: {
                ...user,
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
      },
      account: {
        create: {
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
          async after(account, context) {
            const pending =
              context && typeof context === "object" ? pendingSignIns.get(context) : undefined;
            if (pending?.action !== "link-account") {
              return;
            }
            await recordAuthAccountLinked(db, {
              userId: account.userId,
              providerId: account.providerId,
              accountId: account.accountId,
              clock,
              correlationId: resolveCorrelationId(context),
              secretValues,
            });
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
              throw new APIError("FORBIDDEN", {
                code: check.reason,
                message:
                  check.reason === "sign_in_blocked" ? "Sign-in is blocked" : "Account is disabled",
              });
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
