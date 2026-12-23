import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { type AppConfig, getConfigSecretValues, systemClock } from "@dopusk/config";
import type { ContractHandlers } from "@dopusk/contract";
import { createApp as createContractApp } from "@dopusk/contract/app";
import {
  type Actor,
  AppError,
  type Clock,
  countActiveAdmins,
  createOutbox,
  type DriftNotifier,
  getMe,
  listMySessions,
  listSignInMethods,
  type OffboardingNotifier,
  type OutboxService,
  type RoleNotifier,
  redeemAdminLoginLink,
  revokeMySessions,
  type SettingsChangedNotifier,
  type SignInProviderInfo,
  unlinkSignInMethod,
  updateMyProfile,
} from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";
import { createNotifier } from "@dopusk/notify";
import { type ObservabilityRuntime, traceHttpRequest } from "@dopusk/observability";
import { staticPlugin } from "@elysiajs/static";
import { Elysia } from "elysia";
import type { PgBoss } from "pg-boss";
import { createAdminSystemTaskHandlers } from "./admin-systems";
import { createAgentCredentialHandlers } from "./agent-credentials";
import { createApplicationHandlers } from "./applications";
import { createApprovalHandlers } from "./approvals";
import {
  createAuditHandlers,
  getAuditCorrelationId,
  resolveAuditCorrelationUuid,
  runWithAuditCorrelation,
} from "./audit";
import {
  type ApiAuth,
  assertUserActor,
  buildBetterAuthSessionCookie,
  createAuthSessionResolver,
  createBossReadyGuard,
  INTERNAL_CLIENT_IP_HEADER,
  lazyBossStart,
  startSignInMethodConnect,
} from "./auth";
import { createBundleHandlers } from "./bundles";
import { createCatalogHandlers } from "./catalog";
import { createCatalogReadHandlers } from "./catalog/read";
import { createCatalogImportHandlers } from "./catalog-import";
import { createCatalogImportMembersHandlers } from "./catalog-import/members";
import { createDatabasePasswordHandlers } from "./database-password";
import { createDriftHandlers } from "./drift";
import { createExtensionHandlers } from "./extension";
import { createGovernanceHandlers } from "./governance";
import { createGrantHandlers } from "./grants";
import { requireRouteRole } from "./http/access";
import { extractClientIp, toRateLimitIpKey } from "./http/client-ip";
import { type ErrorLogger, mapErrorToResponse } from "./http/errors";
import { checkDatabaseReady } from "./http/probes";
import { createSlidingWindowRateLimiter } from "./http/rate-limit";
import {
  applySecurityHeaders,
  createCorsDeniedResponse,
  isCrossOriginUnsafeRequest,
  isForeignMcpOrigin,
  SECURITY_HEADERS,
} from "./http/security";
import { createStaticCompressor } from "./http/static-compression";
import { createMcpEndpoint } from "./mcp";
import { createMetricsReportHandlers } from "./metrics-report";
import { createOffboardingHandlers } from "./offboarding";
import { createOnboardingHandlers } from "./onboarding";
import { createPanelSystemHandlers, panelSystemsSettings } from "./panel-systems";
import { createPeopleHandlers, createPeopleReadHandlers } from "./people";
import { createRecertificationHandlers } from "./recertification";
import { createRequestHandlers } from "./requests";
import { createAdminUserHandlers } from "./roles";
import { createServiceIdentityHandlers } from "./service-identities";
import { createServiceCredentialHandlers } from "./service-identities/credentials";
import { createSettingsHandlers } from "./settings";
import { createHierarchyHandlers } from "./settings/hierarchy";
import { createSetupHandlers } from "./setup";
import { createSnapshotHandlers } from "./snapshot";
import { createSshHandlers } from "./ssh";
import { createSystemHandlers } from "./systems";
import { createTaskHandlers } from "./tasks";
import { createTimelineHandlers } from "./timeline";
import { createVpnHandlers } from "./vpn";

export {
  type ApiAuth,
  assertUserActor,
  createApiAuth,
  createAuthSessionResolver,
  DISABLED_ADMIN_PATHS,
} from "./auth";
export { errorEnvelopeSchema } from "./http/errors";
export {
  createListQuerySchema,
  createListResponseSchema,
  listQuerySchema,
} from "./http/list";

interface ApiOptions {
  config: AppConfig;
  db: DopuskDatabase;
  clock?: Clock;
  boss: PgBoss;
  port?: number;
  hostname?: string;
  staticDir?: string;
  checkReady?: () => Promise<boolean>;
  overrideHandlers?: (handlers: ContractHandlers) => ContractHandlers;
  mountApi?: (api: Elysia<"/api">) => unknown;
  logger?: ErrorLogger;
  observability?: ObservabilityRuntime;
  adminCountCacheTtlMs?: number;
  loginLinkRateLimit?: { maxAttempts?: number; windowMs?: number; maxKeys?: number };
}

type ActorResolver = (request: Request) => Promise<Actor | null>;

export type ApiDeps = ApiOptions &
  (
    | { auth: ApiAuth; resolveActor?: undefined }
    | { auth: Pick<ApiAuth, "handler">; resolveActor: ActorResolver }
  );

export interface RequestIpSource {
  requestIP: (request: Request) => { address: string } | null;
}

export interface ApiApp {
  readonly port: number | undefined;
  handle: (request: Request, server?: RequestIpSource) => Promise<Response>;
  start: () => Promise<void>;
  stop: () => Promise<void>;
}

const DEFAULT_PORT = 3000;
const DEFAULT_HOSTNAME = "0.0.0.0";
const DEFAULT_STATIC_DIR = resolve(import.meta.dir, "../../web/dist");
const DEFAULT_ADMIN_COUNT_CACHE_TTL_MS = 5_000;
const DEFAULT_LOGIN_LINK_MAX_ATTEMPTS = 10;
const DEFAULT_LOGIN_LINK_WINDOW_MS = 60_000;
// A missing or wrong agent token costs a database lookup; ten failures a minute from one address
// leave room for a misconfigured agent and refuse a client that keeps guessing.
const MCP_FAILED_BEARER_MAX_ATTEMPTS = 10;
const MCP_FAILED_BEARER_WINDOW_MS = 60_000;

function isLoginLinkPath(requestUrl: string): boolean {
  const pathname = new URL(requestUrl, "http://localhost").pathname;
  // The router serves the route with and without a trailing slash
  return /^\/api\/auth\/login-link\/?$/.test(pathname);
}

function isMcpPath(requestUrl: string): boolean {
  const pathname = new URL(requestUrl, "http://localhost").pathname;
  return /^\/mcp\/?$/.test(pathname);
}

function isApiPath(requestUrl: string): boolean {
  const pathname = new URL(requestUrl, "http://localhost").pathname;
  return pathname === "/api" || pathname.startsWith("/api/");
}

function isAuthPath(requestUrl: string): boolean {
  const pathname = new URL(requestUrl, "http://localhost").pathname;
  return pathname === "/api/auth" || pathname.startsWith("/api/auth/");
}

function isStaticAssetPath(requestUrl: string): boolean {
  const pathname = new URL(requestUrl, "http://localhost").pathname;
  return pathname === "/assets" || pathname.startsWith("/assets/");
}

function isIndexHtmlPath(requestUrl: string): boolean {
  const pathname = new URL(requestUrl, "http://localhost").pathname;
  return pathname === "/" || pathname === "/index.html";
}

interface ElysiaServerLike {
  readonly modules: PromiseLike<unknown>;
  handle: (request: Request) => Promise<Response>;
}

function toApiApp(
  elysia: ElysiaServerLike,
  port: number,
  hostname: string,
  observability?: ObservabilityRuntime,
  lifecycle?: { onStart?: () => Promise<void>; onStop?: () => Promise<void> },
  requestRemoteAddresses?: WeakMap<Request, string>,
): ApiApp {
  let server: ReturnType<typeof Bun.serve> | undefined;

  const executeRequest = async (
    request: Request,
    ipSource?: RequestIpSource,
  ): Promise<Response> => {
    const remoteAddress = ipSource?.requestIP(request)?.address;
    if (remoteAddress) {
      requestRemoteAddresses?.set(request, remoteAddress);
    }
    await elysia.modules;
    return traceHttpRequest(
      {
        request,
        logger: observability?.logger,
        metrics: observability?.metrics,
        tracer: observability?.tracer,
        component: "api",
      },
      async ({ correlationId }) =>
        runWithAuditCorrelation(resolveAuditCorrelationUuid(correlationId), async () => {
          const response = await elysia.handle(request);
          if (request.method === "HEAD" && response.body !== null) {
            await response.body.cancel();
            return new Response(null, {
              status: response.status,
              statusText: response.statusText,
              headers: response.headers,
            });
          }
          return response;
        }),
    );
  };

  return {
    get port() {
      return server?.port;
    },
    handle: executeRequest,
    start: async () => {
      if (server) return;
      await elysia.modules;
      await lifecycle?.onStart?.();
      server = Bun.serve({
        port,
        hostname,
        fetch: executeRequest,
      });
    },
    stop: async () => {
      if (server) {
        const active = server;
        server = undefined;
        await active.stop(false);
      }
      await lifecycle?.onStop?.();
    },
  };
}

export function createApp(deps: ApiDeps): ApiApp {
  const port = deps.port ?? DEFAULT_PORT;
  const hostname = deps.hostname ?? DEFAULT_HOSTNAME;
  const staticDir = deps.staticDir ?? DEFAULT_STATIC_DIR;
  const indexHtmlPath = join(staticDir, "index.html");
  const staticCompressor = createStaticCompressor();
  const clock = deps.clock ?? systemClock;
  const checkReady = deps.checkReady ?? (() => checkDatabaseReady(deps.db));
  const secretValues = getConfigSecretValues(deps.config);
  const appOrigin = new URL(deps.config.app.baseUrl).origin;
  const logger: ErrorLogger = deps.logger ??
    deps.observability?.logger ?? {
      warn: (message, details) => {
        console.warn(`[api] ${message}`, details ?? "");
      },
      error: (message, details) => {
        console.error(`[api] ${message}`, details instanceof Error ? details.message : details);
      },
    };

  const adminCountCacheTtlMs = deps.adminCountCacheTtlMs ?? DEFAULT_ADMIN_COUNT_CACHE_TTL_MS;
  const loginLinkRateLimiter = createSlidingWindowRateLimiter(clock, {
    maxAttempts: deps.loginLinkRateLimit?.maxAttempts ?? DEFAULT_LOGIN_LINK_MAX_ATTEMPTS,
    windowMs: deps.loginLinkRateLimit?.windowMs ?? DEFAULT_LOGIN_LINK_WINDOW_MS,
    ...(deps.loginLinkRateLimit?.maxKeys !== undefined
      ? { maxKeys: deps.loginLinkRateLimit.maxKeys }
      : {}),
  });
  const requestRemoteAddresses = new WeakMap<Request, string>();
  const signInProviders: SignInProviderInfo[] = deps.config.auth.providers.map(
    ({ id, name, type }) => ({ id, name, type }),
  );
  let cachedAdminCount: number | undefined;
  let cachedAdminCountAtMs = -Infinity;
  let inFlightAdminCount: Promise<number> | undefined;
  let adminCountGeneration = 0;

  let lastWarnedAdminCount: number | undefined;
  const updateAdminCountState = (count: number): void => {
    if (count < 2 && lastWarnedAdminCount !== count) {
      lastWarnedAdminCount = count;
      logger.warn?.(
        "Fewer than two active admins configured; assign a second admin to approve privileged requests",
        { admin_count: count },
      );
    } else if (count >= 2) {
      lastWarnedAdminCount = undefined;
    }
  };

  const refreshAdminCount = async (): Promise<number> => {
    const generation = ++adminCountGeneration;
    const count = await countActiveAdmins(deps.db, clock);
    if (generation >= adminCountGeneration) {
      cachedAdminCount = count;
      cachedAdminCountAtMs = clock.now().getTime();
      updateAdminCountState(count);
    }
    return count;
  };

  if (deps.observability) {
    const adminCountGauge = deps.observability.metrics.meter.createObservableGauge("admin_count", {
      description: "Number of active dopusk administrators",
    });
    adminCountGauge.addCallback(async (result) => {
      const cacheAgeMs = clock.now().getTime() - cachedAdminCountAtMs;
      const cacheFresh =
        cachedAdminCount !== undefined && cacheAgeMs >= 0 && cacheAgeMs < adminCountCacheTtlMs;
      if (!cacheFresh) {
        inFlightAdminCount ??= refreshAdminCount().finally(() => {
          inFlightAdminCount = undefined;
        });
        try {
          await inFlightAdminCount;
        } catch {
          logger.warn?.("Failed to refresh the admin count metric");
        }
      }
      if (cachedAdminCount !== undefined) {
        result.observe(cachedAdminCount);
      }
    });
  }

  const resolveActor = deps.resolveActor ?? createAuthSessionResolver(deps.auth, deps.db, clock);
  const requestActors = new WeakMap<Request, Actor>();

  const resolveRequestActor = async (request: Request): Promise<Actor | null> => {
    const cached = requestActors.get(request);
    if (cached) {
      return cached;
    }
    const actor = await resolveActor(request);
    if (actor) {
      requestActors.set(request, actor);
    }
    return actor;
  };

  const boss = deps.boss;
  const bossReady = lazyBossStart(boss, logger);
  // Start the queue only after core auth/validation checks pass and a job is actually enqueued.
  const ensureBossReady = createBossReadyGuard(bossReady);
  const rawOutbox = createOutbox({ boss, outboxConfig: deps.config.outbox });
  const outbox: OutboxService = {
    enqueue: async (trx, task) => {
      await ensureBossReady();
      return rawOutbox.enqueue(trx, task);
    },
  };
  const notifier = createNotifier({
    boss,
    config: deps.config,
    outboxConfig: deps.config.outbox,
  });
  const mcpAllowedOrigins = new Set(deps.config.mcp.allowedOrigins);
  const handleMcp = createMcpEndpoint({
    db: deps.db,
    config: deps.config,
    clock,
    boss,
    queueReady: ensureBossReady,
    failedBearerLimit: {
      maxAttempts: MCP_FAILED_BEARER_MAX_ATTEMPTS,
      windowMs: MCP_FAILED_BEARER_WINDOW_MS,
    },
  });
  const driftNotify: DriftNotifier = async (trx, event) => {
    await ensureBossReady();
    return notifier.notify(trx, event);
  };
  const settingsNotify: SettingsChangedNotifier = async (trx, event) => {
    await ensureBossReady();
    return notifier.notify(trx, event);
  };
  const offboardingNotify: OffboardingNotifier = async (trx, event) => {
    await ensureBossReady();
    return notifier.notify(trx, event);
  };
  const rolesNotify: RoleNotifier = async (trx, event) => {
    await ensureBossReady();
    return notifier.notify(trx, event);
  };
  const approvalHandlers = createApprovalHandlers({
    db: deps.db,
    config: deps.config,
    clock,
    resolveRequestActor,
    secretValues,
    boss,
    bossReady,
  });
  const adminSystemTaskHandlers = createAdminSystemTaskHandlers({
    db: deps.db,
    config: deps.config,
    resolveRequestActor,
    boss,
    bossReady,
    panelSystems: panelSystemsSettings(deps.config),
  });
  const catalogHandlers = createCatalogHandlers({
    db: deps.db,
    config: deps.config,
    clock,
    resolveRequestActor,
    secretValues,
    boss,
    bossReady,
  });
  const requestHandlers = createRequestHandlers({
    db: deps.db,
    config: deps.config,
    clock,
    resolveRequestActor,
    secretValues,
    boss,
    bossReady,
  });
  const grantHandlers = createGrantHandlers({
    db: deps.db,
    config: deps.config,
    clock,
    resolveRequestActor,
    secretValues,
    boss,
    bossReady,
  });
  const extensionHandlers = createExtensionHandlers({
    db: deps.db,
    config: deps.config,
    clock,
    resolveRequestActor,
    secretValues,
    boss,
    bossReady,
  });
  const onboardingHandlers = createOnboardingHandlers({
    db: deps.db,
    config: deps.config,
    clock,
    resolveRequestActor,
    secretValues,
    boss,
    bossReady,
  });
  const offboardingHandlers = createOffboardingHandlers({
    db: deps.db,
    config: deps.config,
    clock,
    outbox,
    boss,
    ensureQueue: ensureBossReady,
    notify: offboardingNotify,
    resolveRequestActor,
    secretValues,
    onAdminStateChanged: async () => {
      await refreshAdminCount();
    },
  });
  const peopleHandlers = createPeopleHandlers({
    db: deps.db,
    config: deps.config,
    clock,
    outbox,
    resolveRequestActor,
    secretValues,
    signInProviders,
  });
  const lifecycle = {
    onStart: async () => {
      await Promise.all([
        (async () => {
          try {
            const rows = await deps.db
              .selectFrom("auth_account")
              .select("provider_id")
              .distinct()
              .execute();
            const configured = new Set(deps.config.auth.providers.map((provider) => provider.id));
            const missing = rows.map((row) => row.provider_id).filter((id) => !configured.has(id));
            if (missing.length)
              logger.warn?.(
                "Existing sign-in accounts use providers absent from auth.providers; preserve previous provider IDs when upgrading",
                { providers: missing },
              );
          } catch {
            logger.error("Failed to check configured sign-in providers at API startup");
          }
        })(),
        refreshAdminCount().catch(() => {
          logger.error("Failed to refresh the admin count at API startup");
        }),
      ]);
    },
    onStop: async () => {
      try {
        await deps.boss.stop();
      } catch {
        logger.error("Failed to stop pg-boss at API shutdown");
      }
    },
  };
  const handlers: ContractHandlers = {
    "auth.providers": () => ({
      providers: deps.config.auth.providers.map(({ id, name, type }) => ({ id, name, type })),
    }),
    "auth.redeemLoginLink": async ({ request, body }) => {
      // onRequest refuses cross-origin requests before the body is parsed; this repeat keeps the
      // handler safe on any path spelling the router accepts but isLoginLinkPath does not.
      if (isCrossOriginUnsafeRequest(request, appOrigin)) {
        return createCorsDeniedResponse();
      }
      const clientIp = extractClientIp(
        request,
        requestRemoteAddresses.get(request),
        deps.config.http.trustedProxies,
      );
      const rateDecision = loginLinkRateLimiter.check(toRateLimitIpKey(clientIp));
      if (!rateDecision.allowed) {
        return new Response(
          JSON.stringify({
            code: "forbidden",
            message: "Too many sign-in link attempts",
            details: { reason: "rate_limited" },
          }),
          {
            status: 429,
            headers: {
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
              pragma: "no-cache",
              "retry-after": String(rateDecision.retryAfterSeconds),
              ...SECURITY_HEADERS,
            },
          },
        );
      }

      try {
        const redeemed = await redeemAdminLoginLink(deps.db, {
          token: body.token,
          sessionLifetimeMs: deps.config.auth.sessionLifetime,
          ipAddress: clientIp,
          userAgent: request.headers.get("user-agent"),
          clock,
          correlationId: getAuditCorrelationId(),
          secretValues,
        });
        const setCookie = await buildBetterAuthSessionCookie(
          deps.auth,
          deps.config,
          redeemed.sessionToken,
        );
        return new Response(JSON.stringify({ ok: true as const }), {
          status: 200,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            pragma: "no-cache",
            "set-cookie": setCookie,
            ...SECURITY_HEADERS,
          },
        });
      } catch (error) {
        const res = mapErrorToResponse("UNKNOWN", error, logger);
        res.headers.set("cache-control", "no-store");
        res.headers.set("pragma", "no-cache");
        return res;
      }
    },
    "auth.handler": ({ request }) => {
      const headers = new Headers(request.headers);
      headers.delete(INTERNAL_CLIENT_IP_HEADER);
      const clientIp = extractClientIp(
        request,
        requestRemoteAddresses.get(request),
        deps.config.http.trustedProxies,
      );
      if (clientIp) headers.set(INTERNAL_CLIENT_IP_HEADER, clientIp);
      return deps.auth.handler(new Request(request, { headers }));
    },
    "me.get": async ({ request }) => {
      const actor = assertUserActor(await resolveRequestActor(request));
      const me = await getMe(deps.db, actor);
      if (me.role === "admin") {
        const adminCount = await refreshAdminCount();
        return { ...me, adminCount };
      }
      return me;
    },
    "me.update": async ({ request, body }) => {
      const actor = assertUserActor(await resolveRequestActor(request));
      return updateMyProfile(deps.db, actor, body, clock);
    },
    "me.sessions": async ({ request }) =>
      listMySessions(deps.db, assertUserActor(await resolveRequestActor(request)), clock),
    "me.revokeSession": async ({ request, params }) =>
      revokeMySessions(deps.db, assertUserActor(await resolveRequestActor(request)), {
        clock,
        secretValues,
        correlationId: getAuditCorrelationId(),
        sessionId: params.id,
      }),
    "me.revokeOtherSessions": async ({ request }) =>
      revokeMySessions(deps.db, assertUserActor(await resolveRequestActor(request)), {
        clock,
        secretValues,
        correlationId: getAuditCorrelationId(),
      }),
    "me.connectSignInMethod": async ({ request, params }) => {
      const actor = assertUserActor(await resolveRequestActor(request));
      if (!("api" in deps.auth)) {
        throw new AppError("internal", "Sign-in is not configured");
      }
      const { url, setCookies } = await startSignInMethodConnect({
        auth: deps.auth,
        config: deps.config,
        db: deps.db,
        headers: request.headers,
        actor,
        providerId: params.providerId,
        clock,
      });
      const headers = new Headers({
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        pragma: "no-cache",
        ...SECURITY_HEADERS,
      });
      for (const cookie of setCookies) headers.append("set-cookie", cookie);
      return new Response(JSON.stringify({ url }), { status: 200, headers });
    },
    "me.signInMethods": async ({ request }) =>
      listSignInMethods(
        deps.db,
        assertUserActor(await resolveRequestActor(request)).userId,
        signInProviders,
      ),
    "me.unlinkSignInMethod": async ({ request, params }) =>
      unlinkSignInMethod(deps.db, assertUserActor(await resolveRequestActor(request)), {
        accountId: params.id,
        providers: signInProviders,
        clock,
        secretValues,
        correlationId: getAuditCorrelationId(),
      }),
    ...createAgentCredentialHandlers({
      db: deps.db,
      clock,
      resolveRequestActor,
      secretValues,
    }),
    ...createServiceIdentityHandlers({
      db: deps.db,
      config: deps.config,
      clock,
      outbox,
      notify: offboardingNotify,
      resolveRequestActor,
      secretValues,
    }),
    ...adminSystemTaskHandlers,
    ...approvalHandlers,
    ...createApplicationHandlers({
      db: deps.db,
      clock,
      resolveRequestActor,
      secretValues,
    }),
    ...createAuditHandlers({ db: deps.db, resolveRequestActor }),
    ...catalogHandlers,
    ...onboardingHandlers,
    ...createCatalogImportHandlers({
      db: deps.db,
      config: deps.config,
      clock,
      resolveRequestActor,
      secretValues,
    }),
    ...createCatalogImportMembersHandlers({
      db: deps.db,
      config: deps.config,
      clock,
      outbox,
      resolveRequestActor,
      secretValues,
    }),
    ...peopleHandlers,
    ...createPeopleReadHandlers({
      db: deps.db,
      clock,
      config: deps.config,
      resolveRequestActor,
      secretValues,
    }),
    ...createCatalogReadHandlers({
      db: deps.db,
      config: deps.config,
      clock,
      resolveRequestActor,
      secretValues,
    }),
    ...createBundleHandlers({
      db: deps.db,
      config: deps.config,
      clock,
      resolveRequestActor,
      secretValues,
      boss,
      bossReady,
    }),
    ...createDriftHandlers({
      db: deps.db,
      config: deps.config,
      clock,
      resolveRequestActor,
      secretValues,
      notify: driftNotify,
      outbox,
    }),
    ...grantHandlers,
    ...createRecertificationHandlers({
      db: deps.db,
      config: deps.config,
      clock,
      resolveRequestActor,
      secretValues,
      boss,
      bossReady,
    }),
    ...extensionHandlers,
    ...offboardingHandlers,
    ...createAdminUserHandlers({
      db: deps.db,
      clock,
      resolveRequestActor,
      secretValues,
      notify: rolesNotify,
      onAdminStateChanged: async () => {
        await refreshAdminCount();
      },
    }),
    ...createSettingsHandlers({
      db: deps.db,
      config: deps.config,
      clock,
      resolveRequestActor,
      secretValues,
      notify: settingsNotify,
    }),
    ...createHierarchyHandlers({
      db: deps.db,
      config: deps.config,
      clock,
      resolveRequestActor,
      logger,
      secretValues,
    }),
    ...createSetupHandlers({
      db: deps.db,
      config: deps.config,
      clock,
      resolveRequestActor,
      secretValues,
    }),
    ...createSnapshotHandlers({
      db: deps.db,
      config: deps.config,
      resolveRequestActor,
      secretValues,
    }),
    ...requestHandlers,
    ...createTimelineHandlers({
      db: deps.db,
      config: deps.config,
      clock,
      resolveRequestActor,
    }),
    ...createSystemHandlers({ db: deps.db, resolveRequestActor }),
    ...createGovernanceHandlers({
      db: deps.db,
      config: deps.config,
      clock,
      resolveRequestActor,
      secretValues,
      boss,
      bossReady,
    }),
    ...createPanelSystemHandlers({
      db: deps.db,
      config: deps.config,
      clock,
      resolveRequestActor,
      secretValues,
    }),
    ...createSshHandlers({
      db: deps.db,
      systems: deps.config.systems,
      clock,
      outbox,
      resolveRequestActor,
    }),
    ...createMetricsReportHandlers({ db: deps.db, clock, resolveRequestActor }),
    ...createTaskHandlers({ db: deps.db, resolveRequestActor }),
    ...createVpnHandlers({
      db: deps.db,
      systems: deps.config.systems,
      clock,
      outbox,
      resolveRequestActor,
      secretValues,
    }),
    ...createServiceCredentialHandlers({
      db: deps.db,
      config: deps.config,
      clock,
      outbox,
      resolveRequestActor,
      secretValues,
    }),
    ...createDatabasePasswordHandlers({
      db: deps.db,
      config: deps.config,
      clock,
      outbox,
      resolveRequestActor,
      secretValues,
    }),
  };

  const apiGroup = new Elysia({ prefix: "/api" });
  if (deps.mountApi) {
    deps.mountApi(apiGroup);
  }

  const baseApp = new Elysia()
    .onRequest(async ({ request, set }) => {
      applySecurityHeaders(set.headers);
      if (request.method === "OPTIONS" && request.headers.has("origin")) {
        return createCorsDeniedResponse();
      }
      if (isMcpPath(request.url)) {
        if (isForeignMcpOrigin(request, mcpAllowedOrigins)) {
          return createCorsDeniedResponse();
        }
        return;
      }
      if (isLoginLinkPath(request.url)) {
        if (isCrossOriginUnsafeRequest(request, appOrigin)) {
          return createCorsDeniedResponse();
        }
        return;
      }
      if (!isApiPath(request.url) || isAuthPath(request.url)) {
        return;
      }
      if (isCrossOriginUnsafeRequest(request, appOrigin)) {
        return createCorsDeniedResponse();
      }
      const actor = await resolveRequestActor(request);
      if (!actor) {
        throw new AppError("unauthenticated", "Authentication required");
      }
      requireRouteRole(request, actor);
    })
    .onError({ as: "global" }, ({ code, error, request, set }) => {
      if (code === "NOT_FOUND") {
        if (
          !isApiPath(request.url) &&
          !isStaticAssetPath(request.url) &&
          (request.method === "GET" || request.method === "HEAD")
        ) {
          if (existsSync(indexHtmlPath)) {
            set.status = 200;
            return staticCompressor.createFallbackResponse(
              request,
              Bun.file(indexHtmlPath),
              new Headers({
                "content-type": "text/html; charset=utf-8",
                "cache-control": "no-cache",
                ...SECURITY_HEADERS,
              }),
            );
          }
        }
        const res = mapErrorToResponse("NOT_FOUND", error, logger);
        set.status = res.status;
        return res;
      }

      const res = mapErrorToResponse(code, error, logger);
      set.status = res.status;
      return res;
    })
    .get("/healthz", () => ({ status: "ok" as const }))
    .get("/readyz", async ({ set }) => {
      const ready = await checkReady();
      if (!ready) {
        set.status = 503;
        return { status: "not_ready" as const };
      }
      return { status: "ready" as const };
    })
    .all("/mcp", ({ request }) => handleMcp(request, requestRemoteAddresses.get(request)))
    .use(createContractApp(deps.overrideHandlers?.(handlers) ?? handlers))
    .use(apiGroup);

  if (existsSync(staticDir)) {
    return toApiApp(
      baseApp
        .mapResponse({ as: "global" }, async ({ request, responseValue, set }) => {
          if (isApiPath(request.url) || !(responseValue instanceof Blob)) {
            return undefined;
          }
          if (isIndexHtmlPath(request.url)) {
            set.headers["cache-control"] = "no-cache";
          } else if (isStaticAssetPath(request.url)) {
            set.headers["cache-control"] = "public, max-age=31536000, immutable";
          }
          return staticCompressor.compressStaticBlob(request, responseValue, set);
        })
        .use(
          staticPlugin({
            assets: staticDir,
            prefix: "/",
            indexHTML: true,
            silent: true,
            etag: false,
            headers: {
              "cache-control": "public, max-age=86400",
            },
          }),
        ),
      port,
      hostname,
      deps.observability,
      lifecycle,
      requestRemoteAddresses,
    );
  }

  return toApiApp(baseApp, port, hostname, deps.observability, lifecycle, requestRemoteAddresses);
}
