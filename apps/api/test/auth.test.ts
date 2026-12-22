import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { loadConfig } from "@dopusk/config";
import {
  KeycloakAdminClient,
  type KeycloakFixture,
  requestPasswordToken,
  startKeycloakFixture,
} from "@dopusk/connector-keycloak/testing";
import { errorEnvelopeSchema, meResponseSchema } from "@dopusk/contract";
import { createOutbox, offboardPerson, requireAdmin, requireOwnerOf } from "@dopusk/core";
import {
  createKysely,
  createServicePool,
  type DB,
  type DopuskDatabase,
  migrateToLatest,
  syncTargetSystems,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { sql, type Transaction } from "kysely";
import { FileMigrationProvider, Migrator } from "kysely/migration";
import { z } from "zod";
import { assertUserActor, createApiAuth, createApp, createAuthSessionResolver } from "../src/index";
import { startHttpTestApp } from "./app";
import { createTestBoss, prepareTestQueue } from "./boss";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

it("normalizes the configured OIDC issuer while preserving the realm path", () => {
  const config = loadConfig(
    {
      DOPUSK_APP_BASE_URL: "https://panel.example.test",
      DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
    },
    {
      yaml: "auth: { providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.test/keycloak/realms/main///, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET, system: keycloak }] }\nsystems: [{ code: keycloak, name: Keycloak, type: keycloak }]",
    },
  );

  expect(config.auth.providers[0]).toMatchObject({
    type: "oidc",
    issuer: "https://idp.example.test/keycloak/realms/main",
  });
});

const EXPECTED_DISABLED_ADMIN_PATHS = [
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
] as const;

class CookieJar {
  private readonly cookies = new Map<string, string>();

  updateFromResponse(response: Response): void {
    for (const raw of response.headers.getSetCookie()) {
      const pair = raw.split(";")[0] ?? "";
      const eqIdx = pair.indexOf("=");
      if (eqIdx === -1) continue;
      const name = pair.slice(0, eqIdx).trim();
      const value = pair.slice(eqIdx + 1).trim();
      if (value === "") {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  header(): string {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }

  has(name: string): boolean {
    return this.cookies.has(name);
  }
}

function extractFormAction(html: string): string {
  const match = /<form[^>]*id="kc-form-login"[^>]*action="([^"]+)"/.exec(html);
  if (!match?.[1]) {
    throw new Error(`Could not find Keycloak login form in HTML: ${html.slice(0, 400)}`);
  }
  return match[1].replaceAll("&amp;", "&");
}

interface OidcSignInResult {
  callbackStatus: number;
  redirectLocation: string | null;
  cookieHeader: string;
  hasSessionCookie: boolean;
}

async function signInViaKeycloak(opts: {
  appBaseUrl: string;
  username: string;
  password: string;
  acceptLanguage?: string;
  provider?: string;
  headers?: Record<string, string>;
}): Promise<OidcSignInResult> {
  const appJar = new CookieJar();
  const kcJar = new CookieJar();

  const initRes = await fetch(`${opts.appBaseUrl}/api/auth/sign-in/social`, {
    method: "POST",
    headers: {
      ...opts.headers,
      "content-type": "application/json",
      origin: opts.appBaseUrl,
    },
    body: JSON.stringify({
      provider: opts.provider ?? "keycloak",
      callbackURL: "/",
    }),
    redirect: "manual",
  });
  appJar.updateFromResponse(initRes);
  expect(initRes.status).toBe(200);
  const initJson = (await initRes.json()) as { url?: string };
  if (!initJson.url) {
    throw new Error("sign-in/social did not return authorize URL");
  }

  const authPageRes = await fetch(initJson.url, { redirect: "manual" });
  kcJar.updateFromResponse(authPageRes);
  const authHtml = await authPageRes.text();
  const actionUrl = extractFormAction(authHtml);

  const formBody = new URLSearchParams({
    username: opts.username,
    password: opts.password,
  });

  const kcLoginRes = await fetch(actionUrl, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: kcJar.header(),
    },
    body: formBody.toString(),
    redirect: "manual",
  });
  kcJar.updateFromResponse(kcLoginRes);

  const callbackUrl = kcLoginRes.headers.get("location");
  if (!callbackUrl) {
    throw new Error(
      `Keycloak login did not redirect (${kcLoginRes.status}): ${await kcLoginRes.text()}`,
    );
  }

  const callbackHeaders: Record<string, string> = {
    ...opts.headers,
    cookie: appJar.header(),
  };
  if (opts.acceptLanguage) {
    callbackHeaders["accept-language"] = opts.acceptLanguage;
  }

  const callbackRes = await fetch(callbackUrl, {
    method: "GET",
    headers: callbackHeaders,
    redirect: "manual",
  });
  appJar.updateFromResponse(callbackRes);

  return {
    callbackStatus: callbackRes.status,
    redirectLocation: callbackRes.headers.get("location"),
    cookieHeader: appJar.header(),
    hasSessionCookie: appJar.has("better-auth.session_token"),
  };
}

// Connects a provider from an existing panel session and answers the provider callback with the
// cookies of the browser that started the link.
async function linkViaKeycloak(opts: {
  appBaseUrl: string;
  cookieHeader: string;
  provider: string;
  username: string;
  password: string;
}): Promise<{
  startStatus: number;
  callbackStatus: number;
  redirectLocation: string | null;
  cookieHeader: string;
}> {
  const appJar = new CookieJar();
  for (const pair of opts.cookieHeader.split(";")) {
    if (pair.includes("=")) {
      appJar.updateFromResponse(new Response(null, { headers: { "set-cookie": pair.trim() } }));
    }
  }
  const kcJar = new CookieJar();
  const startRes = await fetch(
    `${opts.appBaseUrl}/api/me/sign-in-methods/${opts.provider}/connect`,
    {
      method: "POST",
      headers: { cookie: opts.cookieHeader, origin: opts.appBaseUrl },
      redirect: "manual",
    },
  );
  appJar.updateFromResponse(startRes);
  const startJson = (await startRes.json().catch(() => null)) as { url?: string } | null;
  if (!startJson?.url) {
    return {
      startStatus: startRes.status,
      callbackStatus: 0,
      redirectLocation: null,
      cookieHeader: appJar.header(),
    };
  }

  const authPageRes = await fetch(startJson.url, { redirect: "manual" });
  kcJar.updateFromResponse(authPageRes);
  const actionUrl = extractFormAction(await authPageRes.text());
  const kcLoginRes = await fetch(actionUrl, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: kcJar.header(),
    },
    body: new URLSearchParams({ username: opts.username, password: opts.password }).toString(),
    redirect: "manual",
  });
  const callbackUrl = kcLoginRes.headers.get("location");
  if (!callbackUrl) {
    throw new Error(
      `Keycloak login did not redirect (${kcLoginRes.status}): ${await kcLoginRes.text()}`,
    );
  }
  const callbackRes = await fetch(callbackUrl, {
    headers: { cookie: appJar.header() },
    redirect: "manual",
  });
  appJar.updateFromResponse(callbackRes);
  return {
    startStatus: startRes.status,
    callbackStatus: callbackRes.status,
    redirectLocation: callbackRes.headers.get("location"),
    cookieHeader: appJar.header(),
  };
}

function requireValue<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be present`);
  }
  return value;
}

const TEST_USER_PASSWORD = "test-user-password";
const linkAuditDetailsSchema = z.object({
  userId: z.string().optional(),
  providerId: z.string().optional(),
});
const TEST_SESSION_SECRET = "test-session-secret-32-bytes-minimum";
const WORKSPACE_CLIENT_ID = "workspace-test-client";

interface WorkspaceProfile {
  sub: string;
  email: string;
  emailVerified?: boolean;
  hd?: string;
}

function startWorkspaceProvider() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const exchanges = new Map<string, { nonce: string; profile: WorkspaceProfile | null }>();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request, server) {
      switch (new URL(request.url).pathname) {
        case "/.well-known/openid-configuration":
          return Response.json({
            issuer: server.url.origin,
            authorization_endpoint: new URL("/authorize", server.url),
            token_endpoint: new URL("/token", server.url),
            userinfo_endpoint: new URL("/userinfo", server.url),
            jwks_uri: new URL("/jwks", server.url),
            id_token_signing_alg_values_supported: ["RS256"],
          });
        case "/jwks":
          return Response.json({ keys: [publicKey.export({ format: "jwk" })] });
        case "/token": {
          const body = new URLSearchParams(await request.text());
          const code = body.get("code") ?? "";
          const exchange = exchanges.get(code);
          if (!exchange) return new Response(null, { status: 400 });
          exchanges.delete(code);
          const { profile, nonce } = exchange;
          if (!profile) {
            return Response.json({ access_token: "userinfo-only", token_type: "Bearer" });
          }
          const issuedAt = Math.floor(Date.now() / 1000);
          const { emailVerified, ...profileClaims } = profile;
          const payload = {
            ...profileClaims,
            iss: server.url.origin,
            aud: WORKSPACE_CLIENT_ID,
            iat: issuedAt,
            exp: issuedAt + 120,
            nonce,
            email_verified: emailVerified ?? true,
            name: "Workspace Test User",
          };
          const header = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url");
          const content = Buffer.from(JSON.stringify(payload)).toString("base64url");
          const jws = `${header}.${content}`;
          const signature = sign("RSA-SHA256", Buffer.from(jws), privateKey).toString("base64url");
          return Response.json({ id_token: `${jws}.${signature}`, token_type: "Bearer" });
        }
        case "/userinfo":
          return Response.json({
            sub: "userinfo-only",
            email: "userinfo@example.com",
            email_verified: true,
            hd: "example.com",
            name: "UserInfo Test User",
          });
        default:
          return new Response(null, { status: 404 });
      }
    },
  });

  return {
    issuer: server.url.origin,
    stop: () => server.stop(true),
    callbackUrl(authorizeUrl: URL, profile: WorkspaceProfile | null): URL {
      const code = crypto.randomUUID();
      const nonce = requireValue(authorizeUrl.searchParams.get("nonce"), "OIDC nonce");
      exchanges.set(code, { nonce, profile });
      const callbackUrl = new URL(
        requireValue(authorizeUrl.searchParams.get("redirect_uri"), "OIDC redirect URI"),
      );
      callbackUrl.searchParams.set("code", code);
      callbackUrl.searchParams.set(
        "state",
        requireValue(authorizeUrl.searchParams.get("state"), "OIDC state"),
      );
      return callbackUrl;
    },
  };
}

interface ClaimOidcExchangeProfile {
  sub: string;
  email: string;
  emailVerified?: boolean;
  name?: string | null;
  idTokenClaims?: Record<string, unknown>;
  accessTokenClaims?: Record<string, unknown>;
  userInfoClaims?: Record<string, unknown>;
  omitIdToken?: boolean;
  wrongSigningKey?: boolean;
}

function startClaimOidcProvider() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const { privateKey: wrongPrivateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const exchanges = new Map<string, { nonce: string; profile: ClaimOidcExchangeProfile }>();
  const userInfoByToken = new Map<string, Record<string, unknown>>();
  let userInfoCalls = 0;

  const signJwt = (payload: Record<string, unknown>, key: typeof privateKey) => {
    const header = Buffer.from(JSON.stringify({ alg: "RS256" })).toString("base64url");
    const content = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const jws = `${header}.${content}`;
    const signature = sign("RSA-SHA256", Buffer.from(jws), key).toString("base64url");
    return `${jws}.${signature}`;
  };

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request, server) {
      switch (new URL(request.url).pathname) {
        case "/.well-known/openid-configuration":
          return Response.json({
            issuer: server.url.origin,
            authorization_endpoint: new URL("/authorize", server.url),
            token_endpoint: new URL("/token", server.url),
            userinfo_endpoint: new URL("/userinfo", server.url),
            jwks_uri: new URL("/jwks", server.url),
            id_token_signing_alg_values_supported: ["RS256"],
          });
        case "/jwks":
          return Response.json({ keys: [publicKey.export({ format: "jwk" })] });
        case "/token": {
          const body = new URLSearchParams(await request.text());
          const code = body.get("code") ?? "";
          const exchange = exchanges.get(code);
          if (!exchange) return new Response(null, { status: 400 });
          exchanges.delete(code);
          const { profile, nonce } = exchange;
          const issuedAt = Math.floor(Date.now() / 1000);
          const accessToken = signJwt(
            {
              ...(profile.accessTokenClaims ?? {}),
              sub: profile.sub,
              email: profile.email,
              iss: server.url.origin,
              iat: issuedAt,
              exp: issuedAt + 120,
            },
            privateKey,
          );
          userInfoByToken.set(accessToken, {
            ...(profile.userInfoClaims ?? {}),
            sub: profile.sub,
            email: profile.email,
            email_verified: profile.emailVerified ?? true,
            name: "Claim UserInfo User",
          });
          if (profile.omitIdToken) {
            return Response.json({ access_token: accessToken, token_type: "Bearer" });
          }
          const idToken = signJwt(
            {
              ...(profile.idTokenClaims ?? {}),
              sub: profile.sub,
              email: profile.email,
              email_verified: profile.emailVerified ?? true,
              iss: server.url.origin,
              aud: WORKSPACE_CLIENT_ID,
              iat: issuedAt,
              exp: issuedAt + 120,
              nonce,
              ...(profile.name === null ? {} : { name: profile.name ?? "Claim Test User" }),
            },
            profile.wrongSigningKey ? wrongPrivateKey : privateKey,
          );
          return Response.json({
            id_token: idToken,
            access_token: accessToken,
            token_type: "Bearer",
          });
        }
        case "/userinfo": {
          userInfoCalls += 1;
          const authHeader = request.headers.get("authorization") ?? "";
          const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
          const record = userInfoByToken.get(token);
          if (!record) return new Response(null, { status: 401 });
          return Response.json(record);
        }
        default:
          return new Response(null, { status: 404 });
      }
    },
  });

  return {
    issuer: server.url.origin,
    getUserInfoCalls: () => userInfoCalls,
    stop: () => server.stop(true),
    callbackUrl(
      authorizeUrl: URL,
      profile: ClaimOidcExchangeProfile,
      extraQueryParams?: Record<string, string>,
    ): URL {
      const code = crypto.randomUUID();
      const nonce = requireValue(authorizeUrl.searchParams.get("nonce"), "OIDC nonce");
      exchanges.set(code, { nonce, profile });
      const callbackUrl = new URL(
        requireValue(authorizeUrl.searchParams.get("redirect_uri"), "OIDC redirect URI"),
      );
      callbackUrl.searchParams.set("code", code);
      callbackUrl.searchParams.set(
        "state",
        requireValue(authorizeUrl.searchParams.get("state"), "OIDC state"),
      );
      if (extraQueryParams) {
        for (const [key, value] of Object.entries(extraQueryParams)) {
          callbackUrl.searchParams.set(key, value);
        }
      }
      return callbackUrl;
    },
  };
}

async function createKeycloakUser(
  kc: KeycloakFixture,
  user: {
    username: string;
    email: string;
    emailVerified: boolean;
    firstName: string;
    lastName: string;
    id?: string;
  },
): Promise<string> {
  await kc.adminApi.expectOk("/users", {
    method: "POST",
    body: JSON.stringify({
      username: user.username,
      ...(user.id ? { id: user.id } : {}),
      email: user.email,
      emailVerified: user.emailVerified,
      enabled: true,
      firstName: user.firstName,
      lastName: user.lastName,
      credentials: [
        {
          type: "password",
          value: TEST_USER_PASSWORD,
          temporary: false,
        },
      ],
    }),
  });
  const matches = await kc.adminApi.expectOk<Array<{ id: string }>>(
    `/users?username=${encodeURIComponent(user.username)}&exact=true`,
  );
  return requireValue(matches[0], `Created Keycloak user ${user.username}`).id;
}

describe("OIDC sign-in, matching, registration modes, and route guards", () => {
  let testDb: TestDatabase;
  let kc: KeycloakFixture;
  let secondKc: KeycloakFixture;
  let ownerDb: DopuskDatabase;
  let appDb: DopuskDatabase;
  let appUrlString: string;
  let keycloakSystemId: string;
  const clock = new ManualClock("2026-06-01T10:00:00.000Z");

  const extraUsers: Record<string, string> = {};

  async function setRegistration(
    mode: "domain" | "closed" | "open",
    allowedDomains: string[] = [],
    db: DopuskDatabase = ownerDb,
  ) {
    const value = JSON.stringify({ mode, allowedDomains });
    await db
      .insertInto("setting")
      .values({ key: "registration", value, revision: 1, updated_at: clock.now() })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value }))
      .execute();
  }

  function buildConfig(opts: {
    baseUrl: string;
    workspaceIssuer?: string;
    customIssuer?: string;
    multiple?: boolean;
    hostedDomain?: string;
    require?: { claim: string; anyOf: string[] };
    secondIssuer?: string;
    secondSystem?: boolean;
    secondEmailTrust?: "claim" | "always" | "never";
    secondRequire?: { claim: string; anyOf: string[] };
    bootstrapAdmin?: string;
    nameFormat?: "lastFirst" | "firstLast";
    sessionLifetime?: string;
  }) {
    const primaryIssuer = opts.workspaceIssuer ?? opts.customIssuer;
    const providers = [
      {
        id: opts.workspaceIssuer ? "google" : opts.customIssuer ? "custom" : "keycloak",
        name: opts.workspaceIssuer ? "Google" : opts.customIssuer ? "Custom OIDC" : "Keycloak",
        type: "oidc",
        issuer: primaryIssuer ?? `${kc.baseUrl}/realms/${kc.realm}`,
        clientId: primaryIssuer ? WORKSPACE_CLIENT_ID : kc.signInClient.clientId,
        clientSecretEnv: "DOPUSK_OIDC_CLIENT_SECRET",
        system: "keycloak",
        ...(opts.workspaceIssuer
          ? { hostedDomain: "EXAMPLE.COM", scopes: ["openid", "email"] }
          : opts.customIssuer
            ? { scopes: ["openid", "email"] }
            : {}),
        ...(opts.hostedDomain ? { hostedDomain: opts.hostedDomain } : {}),
        ...(opts.require ? { require: opts.require } : {}),
      },
      ...(opts.multiple
        ? [
            {
              id: "second",
              name: "Second",
              type: "oidc",
              issuer: opts.secondIssuer ?? `${kc.baseUrl}/realms/${secondKc.realm}`,
              clientId: opts.secondIssuer ? WORKSPACE_CLIENT_ID : kc.signInClient.clientId,
              clientSecretEnv: "DOPUSK_SECOND_CLIENT_SECRET",
              ...(opts.secondIssuer ? { scopes: ["openid", "email"] } : {}),
              ...(opts.secondSystem ? { system: "second" } : {}),
              ...(opts.secondEmailTrust ? { emailTrust: opts.secondEmailTrust } : {}),
              ...(opts.secondRequire ? { require: opts.secondRequire } : {}),
            },
          ]
        : []),
    ];
    return loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: opts.baseUrl,
        DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
        DOPUSK_DATABASE_URL: appUrlString,
        DOPUSK_AUTH_SECRET: TEST_SESSION_SECRET,
        DOPUSK_OIDC_CLIENT_SECRET: primaryIssuer
          ? "workspace-test-client-secret"
          : kc.signInClient.clientSecret,
        DOPUSK_SECOND_CLIENT_SECRET: kc.signInClient.clientSecret,
        ...(opts.bootstrapAdmin ? { DOPUSK_BOOTSTRAP_ADMIN: opts.bootstrapAdmin } : {}),
      },
      {
        profile: "api",
        yaml: [
          `auth: ${JSON.stringify({ providers, sessionLifetime: opts.sessionLifetime })}`,
          "systems:",
          "  - code: keycloak",
          "    name: Keycloak",
          "    type: keycloak",
          ...(opts.nameFormat ? ["    connection:", `      nameFormat: ${opts.nameFormat}`] : []),
          ...(opts.multiple ? ["  - code: second", "    name: Second", "    type: keycloak"] : []),
        ].join("\n"),
      },
    );
  }

  async function startTestServer(opts: {
    registration: "domain" | "closed" | "open";
    allowedDomains?: string[];
    workspaceIssuer?: string;
    customIssuer?: string;
    multiple?: boolean;
    hostedDomain?: string;
    require?: { claim: string; anyOf: string[] };
    secondIssuer?: string;
    secondSystem?: boolean;
    secondEmailTrust?: "claim" | "always" | "never";
    secondRequire?: { claim: string; anyOf: string[] };
    bootstrapAdmin?: string;
    nameFormat?: "lastFirst" | "firstLast";
    database?: TestDatabase;
    sessionLifetime?: string;
  }) {
    const database = opts.database ?? testDb;
    await setRegistration(opts.registration, opts.allowedDomains, database.ownerDb);
    return startHttpTestApp((baseUrl) => {
      const config = buildConfig({
        baseUrl,
        workspaceIssuer: opts.workspaceIssuer,
        customIssuer: opts.customIssuer,
        multiple: opts.multiple,
        hostedDomain: opts.hostedDomain,
        require: opts.require,
        secondIssuer: opts.secondIssuer,
        secondSystem: opts.secondSystem,
        secondEmailTrust: opts.secondEmailTrust,
        secondRequire: opts.secondRequire,
        bootstrapAdmin: opts.bootstrapAdmin,
        nameFormat: opts.nameFormat,
        sessionLifetime: opts.sessionLifetime,
      });
      const capturedLogs: string[] = [];
      const logger = {
        error: (message: string, details?: unknown) => {
          capturedLogs.push(
            `${message} ${typeof details === "string" ? details : JSON.stringify(details ?? "")}`,
          );
        },
      };
      const auth = createApiAuth({ config, db: database.appDb, clock, logger });
      const resolveActor = createAuthSessionResolver(auth, database.appDb, clock);
      const app = createApp({
        boss: createTestBoss(database),
        config,
        db: database.appDb,
        clock,
        auth,
        resolveActor,
        logger,
        mountApi: (api) =>
          api
            .get("/test/admin-only", async ({ request }) => {
              const actor = requireAdmin(await resolveActor(request));
              return { ok: true, userId: actor.userId };
            })
            .get("/test/owner-only/:entitlementId", async ({ request, params }) => {
              const actor = assertUserActor(await resolveActor(request));
              await requireOwnerOf(database.appDb, actor, Number(params.entitlementId));
              return { ok: true, personId: actor.personId };
            }),
      });
      return { app, handle: app.handle, auth, config, capturedLogs };
    });
  }

  async function countAuthTableRows(db: DopuskDatabase = appDb) {
    const [person, authUser, authAccount, authSession] = await Promise.all([
      db
        .selectFrom("person")
        .select((eb) => eb.fn.countAll<string>().as("count"))
        .executeTakeFirstOrThrow(),
      db
        .selectFrom("auth_user")
        .select((eb) => eb.fn.countAll<string>().as("count"))
        .executeTakeFirstOrThrow(),
      db
        .selectFrom("auth_account")
        .select((eb) => eb.fn.countAll<string>().as("count"))
        .executeTakeFirstOrThrow(),
      db
        .selectFrom("auth_session")
        .select((eb) => eb.fn.countAll<string>().as("count"))
        .executeTakeFirstOrThrow(),
    ]);
    return {
      person: Number(person.count),
      authUser: Number(authUser.count),
      authAccount: Number(authAccount.count),
      authSession: Number(authSession.count),
    };
  }

  // Stops right before 022, so that migration still runs here after later ones are added.
  async function createDatabaseBeforeEmailMigration() {
    await sql`CREATE DATABASE auth_email_upgrade`.execute(testDb.ownerDb);
    const inUpgradeDatabase = (connectionString: string) => {
      const url = new URL(connectionString);
      url.pathname = "/auth_email_upgrade";
      return url.toString();
    };
    const url = inUpgradeDatabase(testDb.url);
    const appUrl = inUpgradeDatabase(testDb.appUrl);
    const ownerPool = createServicePool({ connectionString: url });
    const appPool = createServicePool({ connectionString: appUrl });
    const database = {
      url,
      appUrl,
      ownerPool,
      appPool,
      ownerDb: createKysely(ownerPool),
      appDb: createKysely(appPool),
      stop: async () => {
        await database.appDb.destroy();
        await database.ownerDb.destroy();
      },
    };
    const migrator = new Migrator({
      db: database.ownerDb,
      provider: new FileMigrationProvider({
        fs,
        path,
        migrationFolder: path.join(
          path.dirname(Bun.resolveSync("@dopusk/db", import.meta.dir)),
          "migrations",
        ),
      }),
    });
    expect((await migrator.migrateTo("021_external_account_synced_email")).error).toBeUndefined();
    return { database, migrator };
  }

  beforeAll(async () => {
    [testDb, kc] = await Promise.all([createTestDatabase(), startKeycloakFixture()]);

    const masterToken = () =>
      requestPasswordToken({
        baseUrl: kc.baseUrl,
        realm: "master",
        clientId: "admin-cli",
        username: "admin",
        password: "test-bootstrap-admin-password",
      });
    const createRealm = await fetch(`${kc.baseUrl}/admin/realms`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${await masterToken()}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        realm: "dopusk-second",
        enabled: true,
        clients: [
          {
            clientId: kc.signInClient.clientId,
            enabled: true,
            publicClient: false,
            secret: kc.signInClient.clientSecret,
            protocol: "openid-connect",
            standardFlowEnabled: true,
            redirectUris: ["http://127.0.0.1:*"],
            webOrigins: ["+"],
          },
        ],
      }),
    });
    expect(createRealm.status).toBe(201);
    secondKc = {
      ...kc,
      realm: "dopusk-second",
      adminApi: new KeycloakAdminClient(kc.baseUrl, "dopusk-second", masterToken),
    };

    ownerDb = testDb.ownerDb;
    appDb = testDb.appDb;
    appUrlString = testDb.appUrl;
    await prepareTestQueue(testDb);

    const bootstrapConfig = buildConfig({ baseUrl: "http://127.0.0.1:3000", multiple: true });
    await syncTargetSystems(ownerDb, bootstrapConfig.systems);
    const sysRow = await ownerDb
      .selectFrom("target_system")
      .select(["id"])
      .where("code", "=", "keycloak")
      .executeTakeFirstOrThrow();
    keycloakSystemId = sysRow.id;

    for (const [fixture, username] of [
      [kc, "firstmulti"],
      [secondKc, "secondmulti"],
      [secondKc, "unlinkedmulti"],
      [kc, "disablefirst"],
      [secondKc, "disablesecond"],
      [kc, "domainfirst"],
      [secondKc, "domainsecond"],
      [secondKc, "collisionsecond"],
    ] as const) {
      extraUsers[username] = await createKeycloakUser(fixture, {
        username,
        email: `${username}@example.com`,
        emailVerified: true,
        firstName: "Multi",
        lastName: username,
      });
    }

    for (const [fixture, username, emailVerified] of [
      [kc, "linkverified", true],
      [secondKc, "linkverified", true],
      [kc, "linkunverified", true],
      [secondKc, "linkunverified", false],
      [kc, "linknever", true],
      [secondKc, "linknever", true],
      [kc, "linkalways", true],
      [secondKc, "linkalways", false],
      [secondKc, "firstalways", false],
      [secondKc, "bootnever", true],
      [kc, "linkbanned", true],
      [secondKc, "linkbanned", true],
      [kc, "linkdisabled", true],
      [secondKc, "linkdisabled", true],
      [kc, "spacescase", true],
      [kc, "linkauditfail", true],
      [secondKc, "linkauditfail", true],
    ] as const) {
      const id = await createKeycloakUser(fixture, {
        username,
        email: `${username}@example.com`,
        emailVerified,
        firstName: "Link",
        lastName: username,
      });
      if (username === "spacescase") extraUsers[username] = id;
    }

    extraUsers.outsider = await createKeycloakUser(kc, {
      username: "outsider",
      email: "outsider@example.org",
      emailVerified: true,
      firstName: "Outsider",
      lastName: "Org",
    });
    extraUsers.unverified = await createKeycloakUser(kc, {
      username: "unverified",
      email: "unverified@example.com",
      emailVerified: false,
      firstName: "Unverified",
      lastName: "User",
    });
    for (const username of [
      "settingsadmin",
      "settingsexisting",
      "settingsnewcomer",
      "settingslocale",
      "localezh",
      "localeja",
      "localefallback",
    ]) {
      extraUsers[username] = await createKeycloakUser(kc, {
        username,
        email: `${username}@example.com`,
        emailVerified: true,
        firstName: "Settings",
        lastName: username,
      });
    }
    extraUsers.preext = await createKeycloakUser(kc, {
      username: "preext",
      email: "preext@example.com",
      emailVerified: true,
      firstName: "Pre",
      lastName: "External",
    });
    extraUsers.step3only = await createKeycloakUser(kc, {
      username: "step3only",
      email: "step3only@example.com",
      emailVerified: true,
      firstName: "Step3",
      lastName: "Only",
    });
    extraUsers.step3dup = await createKeycloakUser(kc, {
      username: "step3dup",
      email: "step3dup@example.com",
      emailVerified: true,
      firstName: "Step3",
      lastName: "Dup",
    });
    extraUsers.openuser = await createKeycloakUser(kc, {
      username: "openuser",
      email: "openuser@example.org",
      emailVerified: true,
      firstName: "Open",
      lastName: "User",
    });
    extraUsers.disabledpre = await createKeycloakUser(kc, {
      username: "disabledpre",
      email: "disabledpre@example.com",
      emailVerified: true,
      firstName: "Disabled",
      lastName: "Person",
    });
    extraUsers.roleadmin = await createKeycloakUser(kc, {
      username: "roleadmin",
      email: "roleadmin@example.com",
      emailVerified: true,
      firstName: "Role",
      lastName: "Admin",
    });
    extraUsers.roledisabled = await createKeycloakUser(kc, {
      username: "roledisabled",
      email: "roledisabled@example.com",
      emailVerified: true,
      firstName: "Role",
      lastName: "Disabled",
    });
  }, 150_000);

  afterAll(async () => {
    await Promise.all([kc?.stop().catch(() => {}), testDb?.stop().catch(() => {})]);
  }, 60_000);

  it("links migrated legacy emails on a trusted HTTP callback and rejects untrusted email", async () => {
    const cases = [
      {
        id: "space",
        legacy: " Legacy.Callback.Space@Example.COM ",
        email: "legacy.callback.space@example.com",
      },
      {
        id: "tab",
        legacy: "\tLegacy.Callback.Tab@Example.COM\t",
        email: "legacy.callback.tab@example.com",
      },
      {
        id: "nbsp",
        legacy: "\u00A0Legacy.Callback.Nbsp@Example.COM\u00A0",
        email: "legacy.callback.nbsp@example.com",
      },
      {
        id: "nfd",
        legacy: "Legacy.Callback.Jose\u0301@Example.COM",
        email: "legacy.callback.jos\u00E9@example.com",
      },
      {
        id: "untrusted",
        legacy: " Legacy.Callback.Untrusted@Example.COM ",
        email: "legacy.callback.untrusted@example.com",
      },
    ] as const;
    const { database, migrator } = await createDatabaseBeforeEmailMigration();
    for (const item of cases) {
      const person = await database.ownerDb
        .insertInto("person")
        .values({ login: `migrated-${item.id}`, full_name: "Migrated User" })
        .returning("id")
        .executeTakeFirstOrThrow();
      await database.ownerDb
        .insertInto("auth_user")
        .values({
          id: `migrated-${item.id}`,
          name: "Migrated User",
          email: item.legacy,
          email_verified: true,
          person_id: person.id,
          locale: "en",
        })
        .execute();
      await database.ownerDb
        .insertInto("auth_account")
        .values({
          id: `old-account-${item.id}`,
          user_id: `migrated-${item.id}`,
          provider_id: "keycloak",
          account_id: `old-sub-${item.id}`,
        })
        .execute();
    }
    expect((await migrator.migrateTo("022_auth_user_email_identity")).error).toBeUndefined();
    // Anything numbered after 022, so the server meets the current schema.
    await migrateToLatest(database.ownerDb);
    const { systems } = buildConfig({ baseUrl: "http://127.0.0.1:3000", multiple: true });
    await syncTargetSystems(database.ownerDb, systems);
    await prepareTestQueue(database);
    const provider = startWorkspaceProvider();
    try {
      const srv = await startTestServer({
        registration: "open",
        multiple: true,
        secondIssuer: provider.issuer,
        secondEmailTrust: "claim",
        database,
      });
      try {
        for (const item of cases) {
          const before = await countAuthTableRows(database.appDb);
          const jar = new CookieJar();
          const init = await fetch(`${srv.baseUrl}/api/auth/sign-in/social`, {
            method: "POST",
            headers: { "content-type": "application/json", origin: srv.baseUrl },
            body: JSON.stringify({
              provider: "second",
              callbackURL: "/",
              errorCallbackURL: "/login",
            }),
            redirect: "manual",
          });
          expect(init.status).toBe(200);
          jar.updateFromResponse(init);
          const authorizeUrl = new URL(((await init.json()) as { url: string }).url);
          const callback = await fetch(
            provider.callbackUrl(authorizeUrl, {
              sub: `migrated-second-${item.id}`,
              email: item.email,
              emailVerified: item.id !== "untrusted",
            }),
            { headers: { cookie: jar.header() }, redirect: "manual" },
          );
          expect(callback.status).toBe(302);
          jar.updateFromResponse(callback);
          if (item.id === "untrusted") {
            expect(jar.has("better-auth.session_token")).toBe(false);
            expect(
              new URL(
                requireValue(callback.headers.get("location"), "redirect"),
                srv.baseUrl,
              ).searchParams.get("error"),
            ).toBe("account_not_linked");
            expect(await countAuthTableRows(database.appDb)).toEqual(before);
            continue;
          }
          expect(jar.has("better-auth.session_token"), item.id).toBe(true);
          const user = await database.ownerDb
            .selectFrom("auth_user")
            .select(["id", "email"])
            .where("id", "=", `migrated-${item.id}`)
            .executeTakeFirstOrThrow();
          expect(user.email).toBe(item.email);
          expect((await countAuthTableRows(database.appDb)).authUser).toBe(before.authUser);
          const accounts = await database.ownerDb
            .selectFrom("auth_account")
            .select(["provider_id", "account_id"])
            .where("user_id", "=", user.id)
            .orderBy("provider_id")
            .execute();
          expect(accounts).toEqual([
            { provider_id: "keycloak", account_id: `old-sub-${item.id}` },
            { provider_id: "second", account_id: `migrated-second-${item.id}` },
          ]);
          const audits = await database.ownerDb
            .selectFrom("audit_event")
            .select("details")
            .where("action", "=", "auth_account.linked")
            .execute();
          expect(
            audits.some(
              ({ details }) =>
                typeof details === "object" &&
                details !== null &&
                !Array.isArray(details) &&
                details.userId === user.id &&
                details.providerId === "second",
            ),
          ).toBe(true);
        }
      } finally {
        await srv.stop();
      }
    } finally {
      provider.stop();
      await database.stop();
    }
  }, 60_000);

  it("lists both providers and creates a session through each realm", async () => {
    const srv = await startTestServer({ registration: "open", multiple: true });
    try {
      const response = await fetch(`${srv.baseUrl}/api/auth/providers`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        providers: [
          { id: "keycloak", name: "Keycloak", type: "oidc" },
          { id: "second", name: "Second", type: "oidc" },
        ],
      });
      expect((await fetch(`${srv.baseUrl}/api/auth/provider`)).status).toBe(404);
      for (const [provider, username] of [
        ["keycloak", "firstmulti"],
        ["second", "secondmulti"],
      ] as const) {
        const result = await signInViaKeycloak({
          appBaseUrl: srv.baseUrl,
          provider,
          username,
          password: TEST_USER_PASSWORD,
        });
        expect(result.hasSessionCookie).toBe(true);
        expect(result.redirectLocation).toBe("/");
      }
    } finally {
      await srv.stop();
    }
  }, 60_000);

  it("links a second OIDC provider from the profile by the session, whatever its address", async () => {
    // An identity of the second realm that no other test has signed in with.
    await createKeycloakUser(secondKc, {
      username: "linkprofile",
      email: "linkprofile@example.com",
      emailVerified: true,
      firstName: "Multi",
      lastName: "Link",
    });
    const srv = await startTestServer({ registration: "open", multiple: true });
    try {
      const signedIn = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        username: "firstmulti",
        password: TEST_USER_PASSWORD,
      });
      expect(signedIn.hasSessionCookie).toBe(true);
      const userBefore = requireValue(
        await appDb
          .selectFrom("auth_user")
          .select(["id", "email", "email_verified"])
          .where("email", "=", "firstmulti@example.com")
          .executeTakeFirst(),
        "signed-in user",
      );
      const accountsOf = () =>
        appDb
          .selectFrom("auth_account")
          .select(["provider_id", "account_id", "access_token", "refresh_token", "id_token"])
          .where("user_id", "=", userBefore.id)
          .execute();
      const linkedEvents = async () =>
        (
          await appDb
            .selectFrom("audit_event")
            .select("details")
            .where("action", "=", "auth_account.linked")
            .execute()
        ).filter(
          (row) =>
            linkAuditDetailsSchema.parse(row.details).providerId === "second" &&
            linkAuditDetailsSchema.parse(row.details).userId === userBefore.id,
        );
      const eventsBefore = (await linkedEvents()).length;

      // Another identity with another address: the session decides, not the address.
      const linked = await linkViaKeycloak({
        appBaseUrl: srv.baseUrl,
        cookieHeader: signedIn.cookieHeader,
        provider: "second",
        username: "linkprofile",
        password: TEST_USER_PASSWORD,
      });
      expect(linked.startStatus).toBe(200);
      expect(linked.redirectLocation).toBe("/?panel=sessions&signInMethod=linked");

      const userAfter = requireValue(
        await appDb
          .selectFrom("auth_user")
          .select(["id", "email", "email_verified"])
          .where("id", "=", userBefore.id)
          .executeTakeFirst(),
        "linked user",
      );
      expect(userAfter).toEqual(userBefore);
      const accounts = await accountsOf();
      expect(accounts.map((account) => account.provider_id).sort()).toEqual(["keycloak", "second"]);
      for (const account of accounts) {
        expect(account.access_token).toBeNull();
        expect(account.refresh_token).toBeNull();
        expect(account.id_token).toBeNull();
      }
      expect(await linkedEvents()).toHaveLength(eventsBefore + 1);

      const methods = (await (
        await fetch(`${srv.baseUrl}/api/me/sign-in-methods`, {
          headers: { cookie: linked.cookieHeader },
        })
      ).json()) as {
        items: Array<{ providerId: string; providerName: string; canUnlink: boolean }>;
      };
      expect(methods.items).toEqual([
        expect.objectContaining({
          providerId: "keycloak",
          providerName: "Keycloak",
          canUnlink: true,
        }),
        expect.objectContaining({ providerId: "second", providerName: "Second", canUnlink: true }),
      ]);
    } finally {
      await srv.stop();
    }
  }, 60_000);

  it("does not match another provider's system account with the same sub", async () => {
    const person = await ownerDb
      .insertInto("person")
      .values({
        login: "collision_local",
        full_name: "Collision Local",
        email: "collision-local@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const sub = requireValue(extraUsers.collisionsecond, "collisionsecond sub");
    await ownerDb
      .insertInto("external_account")
      .values({
        system_id: keycloakSystemId,
        external_id: sub,
        person_id: person.id,
        created_by_dopusk: true,
      })
      .execute();
    const srv = await startTestServer({ registration: "open", multiple: true, secondSystem: true });
    try {
      const result = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        provider: "second",
        username: "collisionsecond",
        password: TEST_USER_PASSWORD,
      });
      expect(result.hasSessionCookie).toBe(true);
      const user = await appDb
        .selectFrom("auth_user")
        .select("person_id")
        .where("email", "=", "collisionsecond@example.com")
        .executeTakeFirstOrThrow();
      expect(user.person_id).not.toBe(person.id);
      const accounts = await appDb
        .selectFrom("external_account")
        .innerJoin("target_system", "target_system.id", "external_account.system_id")
        .select(["target_system.code", "external_account.person_id"])
        .where("external_account.external_id", "=", sub)
        .orderBy("target_system.code")
        .execute();
      expect(accounts).toEqual([
        { code: "keycloak", person_id: person.id },
        { code: "second", person_id: user.person_id },
      ]);
    } finally {
      await srv.stop();
    }
  }, 60_000);

  it("does not create an external account for a provider without a system", async () => {
    const srv = await startTestServer({ registration: "open", multiple: true });
    try {
      const result = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        provider: "second",
        username: "unlinkedmulti",
        password: TEST_USER_PASSWORD,
      });
      expect(result.hasSessionCookie).toBe(true);
      const accounts = await appDb
        .selectFrom("external_account")
        .select("id")
        .where("external_id", "=", requireValue(extraUsers.unlinkedmulti, "unlinkedmulti sub"))
        .execute();
      expect(accounts).toEqual([]);
    } finally {
      await srv.stop();
    }
  }, 60_000);

  it("enforces hostedDomain only for its configured provider", async () => {
    const srv = await startTestServer({
      registration: "open",
      multiple: true,
      hostedDomain: "example.com",
    });
    try {
      const restricted = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        provider: "keycloak",
        username: "domainfirst",
        password: TEST_USER_PASSWORD,
      });
      expect(restricted.hasSessionCookie).toBe(false);
      expect(restricted.redirectLocation).toContain("error=domain_not_allowed");
      const unrestricted = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        provider: "second",
        username: "domainsecond",
        password: TEST_USER_PASSWORD,
      });
      expect(unrestricted.hasSessionCookie).toBe(true);
    } finally {
      await srv.stop();
    }
  }, 60_000);

  it("refuses an offboarded person through either provider", async () => {
    const adminPerson = await ownerDb
      .insertInto("person")
      .values({
        login: "multi-offboard-admin",
        full_name: "Offboard Admin",
        email: "multi-offboard-admin@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const actor = {
      kind: "user" as const,
      userId: "multi-offboard-admin",
      personId: Number(adminPerson.id),
      login: "multi-offboard-admin",
      role: "admin" as const,
      locale: "en" as const,
    };
    const outbox = createOutbox({ boss: createTestBoss(testDb) });
    for (const username of ["disablefirst", "disablesecond"]) {
      const person = await ownerDb
        .insertInto("person")
        .values({
          login: username,
          full_name: username,
          email: `${username}@example.com`,
          kind: "employee",
          status: "active",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await offboardPerson(
        appDb,
        actor,
        Number(person.id),
        { justification: "Departure" },
        { clock, outbox, connectorSchemas: {} },
      );
    }
    const srv = await startTestServer({ registration: "open", multiple: true });
    try {
      for (const [provider, username] of [
        ["keycloak", "disablefirst"],
        ["second", "disablesecond"],
      ] as const) {
        const result = await signInViaKeycloak({
          appBaseUrl: srv.baseUrl,
          provider,
          username,
          password: TEST_USER_PASSWORD,
        });
        expect(result.hasSessionCookie).toBe(false);
        expect(result.redirectLocation).toContain("error=person_disabled");
      }
    } finally {
      await srv.stop();
    }
  }, 60_000);

  it("checks the verified hosted domain before creating or signing in a Workspace user", async () => {
    const provider = startWorkspaceProvider();
    try {
      const srv = await startTestServer({ registration: "open", workspaceIssuer: provider.issuer });
      try {
        const providerResponse = await fetch(`${srv.baseUrl}/api/auth/providers`);
        expect(providerResponse.status).toBe(200);
        const providerConfig = (await providerResponse.json()) as {
          providers: Array<{ id: string; name: string; type: string }>;
        };
        expect(providerConfig).toEqual({
          providers: [{ id: "google", name: "Google", type: "oidc" }],
        });

        const signIn = async (profile: WorkspaceProfile | null) => {
          const jar = new CookieJar();
          const init = await fetch(`${srv.baseUrl}/api/auth/sign-in/social`, {
            method: "POST",
            headers: { "content-type": "application/json", origin: srv.baseUrl },
            body: JSON.stringify({
              provider: providerConfig.providers[0]?.id,
              callbackURL: "/",
              errorCallbackURL: "/login",
            }),
            redirect: "manual",
          });
          expect(init.status).toBe(200);
          jar.updateFromResponse(init);
          const authorizeUrl = new URL(((await init.json()) as { url: string }).url);
          expect(authorizeUrl.origin).toBe(provider.issuer);
          expect(authorizeUrl.searchParams.get("hd")).toBe("example.com");
          expect(authorizeUrl.searchParams.get("scope")).toBe("openid email");
          const callbackUrl = provider.callbackUrl(authorizeUrl, profile);
          expect(callbackUrl.pathname).toBe("/api/auth/callback/google");
          const callback = await fetch(callbackUrl, {
            headers: { cookie: jar.header() },
            redirect: "manual",
          });
          expect(callback.status).toBe(302);
          jar.updateFromResponse(callback);
          return {
            location: requireValue(callback.headers.get("location"), "Sign-in redirect"),
            hasSession: jar.has("better-auth.session_token"),
          };
        };

        const personal = { sub: "workspace-personal", email: "workspace.personal@example.net" };
        const foreign = {
          sub: "workspace-foreign",
          email: "foreign@example.com",
          hd: "example.org",
        };
        for (const profile of [personal, foreign]) {
          const result = await signIn(profile);
          const location = new URL(result.location, srv.baseUrl);
          expect(location.pathname).toBe("/login");
          expect(location.searchParams.get("error")).toBe("domain_not_allowed");
          expect(result.hasSession).toBe(false);
          expect(
            await appDb
              .selectFrom("auth_user")
              .select("id")
              .where("email", "=", profile.email)
              .executeTakeFirst(),
          ).toBeUndefined();
          expect(
            await appDb
              .selectFrom("auth_account")
              .select("id")
              .where("account_id", "=", profile.sub)
              .executeTakeFirst(),
          ).toBeUndefined();
        }

        const userInfoOnly = await signIn(null);
        expect(userInfoOnly.hasSession).toBe(false);
        expect(new URL(userInfoOnly.location, srv.baseUrl).pathname).toBe("/login");
        expect(
          await appDb
            .selectFrom("auth_user")
            .select("id")
            .where("email", "=", "userinfo@example.com")
            .executeTakeFirst(),
        ).toBeUndefined();

        const member = { sub: "workspace-member", email: "member@example.com", hd: "Example.COM" };
        expect(await signIn(member)).toEqual({ location: "/", hasSession: true });
        const account = await appDb
          .selectFrom("auth_account")
          .innerJoin("auth_user", "auth_user.id", "auth_account.user_id")
          .select(["auth_account.provider_id", "auth_user.person_id"])
          .where("auth_account.account_id", "=", member.sub)
          .executeTakeFirstOrThrow();
        expect(account.provider_id).toBe("google");
        const identity = await appDb
          .selectFrom("external_account")
          .select(["person_id", "login"])
          .where("system_id", "=", keycloakSystemId)
          .where("external_id", "=", member.sub)
          .executeTakeFirstOrThrow();
        expect(identity).toEqual({ person_id: account.person_id, login: null });
        expect(account.person_id).not.toBeNull();

        const moved = await signIn({ ...member, hd: "example.org" });
        expect(new URL(moved.location, srv.baseUrl).searchParams.get("error")).toBe(
          "domain_not_allowed",
        );
        expect(moved.hasSession).toBe(false);
      } finally {
        await srv.stop();
      }
    } finally {
      await provider.stop();
    }
  }, 60_000);

  it("handles initial & repeat OIDC sign-in, Accept-Language, PATCH /api/me, ownership, and clears IdP tokens", async () => {
    const srv = await startTestServer({
      registration: "domain",
      allowedDomains: ["example.com"],
    });

    try {
      const firstSignIn = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        username: "alice",
        password: TEST_USER_PASSWORD,
        acceptLanguage: "en-US,en;q=0.9,ru;q=0.8",
      });
      expect(firstSignIn.callbackStatus).toBe(302);
      expect(firstSignIn.redirectLocation).toBe("/");
      expect(firstSignIn.hasSessionCookie).toBe(true);

      const aliceUser = await appDb
        .selectFrom("auth_user")
        .selectAll()
        .where("email", "=", "alice@example.com")
        .executeTakeFirstOrThrow();
      expect(aliceUser.locale).toBe("en");
      expect(aliceUser.role).toBe("user");
      const alicePersonId = requireValue(aliceUser.person_id, "alice.person_id");

      const aliceAccount = await appDb
        .selectFrom("auth_account")
        .selectAll()
        .where("user_id", "=", aliceUser.id)
        .executeTakeFirstOrThrow();
      expect(aliceAccount.access_token).toBeNull();
      expect(aliceAccount.refresh_token).toBeNull();
      expect(aliceAccount.id_token).toBeNull();
      expect(aliceAccount.password).toBeNull();

      const aliceExt = await appDb
        .selectFrom("external_account")
        .selectAll()
        .where("system_id", "=", keycloakSystemId)
        .where("external_id", "=", aliceAccount.account_id)
        .executeTakeFirstOrThrow();
      expect(aliceExt.person_id).toBe(alicePersonId);

      // Seed direct entitlement ownership and inherited system ownership for alice
      const directEnt = await ownerDb
        .insertInto("entitlement")
        .values({
          system_id: keycloakSystemId,
          code: "alice-direct",
          name: "Alice Direct",
          external_ref: JSON.stringify({ object: "/alice-direct" }),
        })
        .returning(["id"])
        .executeTakeFirstOrThrow();
      await ownerDb
        .insertInto("entitlement_owner")
        .values({ entitlement_id: directEnt.id, person_id: alicePersonId })
        .execute();

      const otherEnt = await ownerDb
        .insertInto("entitlement")
        .values({
          system_id: keycloakSystemId,
          code: "other-ent",
          name: "Other Ent",
          external_ref: JSON.stringify({ object: "/other-ent" }),
        })
        .returning(["id"])
        .executeTakeFirstOrThrow();

      const meRes = await fetch(`${srv.baseUrl}/api/me`, {
        headers: { cookie: firstSignIn.cookieHeader },
      });
      expect(meRes.status).toBe(200);
      const meJson = meResponseSchema.parse(await meRes.json());
      expect(meJson.role).toBe("user");
      expect(meJson.locale).toBe("en");
      expect(meJson.adminCount).toBeUndefined();
      expect(meJson.owns).toEqual([Number(directEnt.id)]);

      // requireOwnerOf allows direct owner, denies non-owner until system_owner is added
      const directOwnerRes = await fetch(`${srv.baseUrl}/api/test/owner-only/${directEnt.id}`, {
        headers: { cookie: firstSignIn.cookieHeader },
      });
      expect(directOwnerRes.status).toBe(200);

      const nonOwnerRes = await fetch(`${srv.baseUrl}/api/test/owner-only/${otherEnt.id}`, {
        headers: { cookie: firstSignIn.cookieHeader },
      });
      expect(nonOwnerRes.status).toBe(403);
      expect(errorEnvelopeSchema.parse(await nonOwnerRes.json()).code).toBe("forbidden");

      await ownerDb
        .insertInto("system_owner")
        .values({ system_id: keycloakSystemId, person_id: alicePersonId })
        .execute();

      const inheritedOwnerRes = await fetch(`${srv.baseUrl}/api/test/owner-only/${otherEnt.id}`, {
        headers: { cookie: firstSignIn.cookieHeader },
      });
      expect(inheritedOwnerRes.status).toBe(200);

      // PATCH /api/me changes locale, invalid value returns 422 validation
      const badLocaleRes = await fetch(`${srv.baseUrl}/api/me`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          cookie: firstSignIn.cookieHeader,
        },
        body: JSON.stringify({ locale: "de" }),
      });
      expect(badLocaleRes.status).toBe(422);
      expect(errorEnvelopeSchema.parse(await badLocaleRes.json()).code).toBe("validation");

      const patchLocaleRes = await fetch(`${srv.baseUrl}/api/me`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          cookie: firstSignIn.cookieHeader,
        },
        body: JSON.stringify({ locale: "ru" }),
      });
      expect(patchLocaleRes.status).toBe(200);
      const patchedMe = meResponseSchema.parse(await patchLocaleRes.json());
      expect(patchedMe.locale).toBe("ru");
      expect(patchedMe.owns).toEqual([Number(directEnt.id), Number(otherEnt.id)]);

      // Repeat sign-in (Step 1) does not duplicate user/person, leaves locale='ru', keeps tokens NULL
      const repeatSignIn = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        username: "alice",
        password: TEST_USER_PASSWORD,
        acceptLanguage: "en-US,en;q=0.9",
      });
      expect(repeatSignIn.callbackStatus).toBe(302);
      expect(repeatSignIn.redirectLocation).toBe("/");

      const aliceUsers = await appDb
        .selectFrom("auth_user")
        .selectAll()
        .where("email", "=", "alice@example.com")
        .execute();
      expect(aliceUsers).toHaveLength(1);
      expect(aliceUsers[0]?.locale).toBe("ru");

      const aliceAccountAfter = await appDb
        .selectFrom("auth_account")
        .selectAll()
        .where("user_id", "=", aliceUser.id)
        .executeTakeFirstOrThrow();
      expect(aliceAccountAfter.access_token).toBeNull();
      expect(aliceAccountAfter.refresh_token).toBeNull();
      expect(aliceAccountAfter.id_token).toBeNull();
      expect(aliceAccountAfter.password).toBeNull();

      // Unsupported Accept-Language falls back to the default language setting ('en')
      const bobSignIn = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        username: "bob",
        password: TEST_USER_PASSWORD,
        acceptLanguage: "fr-FR,fr;q=0.9",
      });
      expect(bobSignIn.callbackStatus).toBe(302);
      const bobUser = await appDb
        .selectFrom("auth_user")
        .selectAll()
        .where("email", "=", "bob@example.com")
        .executeTakeFirstOrThrow();
      expect(bobUser.locale).toBe("en");

      // Secrets must never appear in logs
      const allLogs = srv.capturedLogs.join("\n");
      expect(allLogs).not.toContain(kc.signInClient.clientSecret);
      expect(allLogs).not.toContain(TEST_SESSION_SECRET);
    } finally {
      await srv.stop();
    }
  }, 60_000);

  it("matches by external_account (Step 2) and verified person.email (Step 3), blocks Step 3 if person already has auth_user, and disables implicit email linking", async () => {
    const srv = await startTestServer({ registration: "closed" });

    try {
      // Step 2: pre-created person + external_account with sub in identitySystem (even with different email)
      const preextPerson = await ownerDb
        .insertInto("person")
        .values({
          login: "preext_local",
          full_name: "Pre External",
          email: "different-local@example.com",
          kind: "employee",
          status: "active",
        })
        .returning(["id"])
        .executeTakeFirstOrThrow();

      const preextSub = requireValue(extraUsers.preext, "extraUsers.preext");
      await ownerDb
        .insertInto("external_account")
        .values({
          system_id: keycloakSystemId,
          external_id: preextSub,
          login: "preext",
          person_id: preextPerson.id,
          created_by_dopusk: true,
        })
        .execute();

      const preextSignIn = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        username: "preext",
        password: TEST_USER_PASSWORD,
      });
      expect(preextSignIn.callbackStatus).toBe(302);
      expect(preextSignIn.redirectLocation).toBe("/");
      expect(preextSignIn.hasSessionCookie).toBe(true);

      const preextAuth = await appDb
        .selectFrom("auth_user")
        .selectAll()
        .where("person_id", "=", preextPerson.id)
        .executeTakeFirstOrThrow();
      expect(preextAuth.email).toBe("preext@example.com");

      // Step 3: pre-created person with verified email and no external_account or auth_user
      const step3Person = await ownerDb
        .insertInto("person")
        .values({
          login: "step3_person",
          full_name: "Step3 Person",
          email: "step3only@example.com",
          kind: "employee",
          status: "active",
        })
        .returning(["id"])
        .executeTakeFirstOrThrow();

      const step3SignIn = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        username: "step3only",
        password: TEST_USER_PASSWORD,
      });
      expect(step3SignIn.callbackStatus).toBe(302);
      expect(step3SignIn.redirectLocation).toBe("/");
      expect(step3SignIn.hasSessionCookie).toBe(true);

      const step3Auth = await appDb
        .selectFrom("auth_user")
        .selectAll()
        .where("person_id", "=", step3Person.id)
        .executeTakeFirstOrThrow();
      expect(step3Auth.email).toBe("step3only@example.com");

      const step3Sub = requireValue(extraUsers.step3only, "extraUsers.step3only");
      const step3Ext = await appDb
        .selectFrom("external_account")
        .selectAll()
        .where("system_id", "=", keycloakSystemId)
        .where("external_id", "=", step3Sub)
        .executeTakeFirstOrThrow();
      expect(step3Ext.person_id).toBe(step3Person.id);

      // Step 3 must NOT trigger for a person who already has an auth_user
      await ownerDb
        .updateTable("person")
        .set({ email: "step3dup@example.com" })
        .where("id", "=", step3Person.id)
        .execute();

      const secondSubSamePerson = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        username: "step3dup",
        password: TEST_USER_PASSWORD,
      });
      expect(secondSubSamePerson.callbackStatus).toBe(302);
      expect(secondSubSamePerson.redirectLocation).toContain("error=registration_closed");
      expect(secondSubSamePerson.hasSessionCookie).toBe(false);

      // Disabled implicit account linking: existing auth_user email with a different sub is rejected
      const aliceAccount = await appDb
        .selectFrom("auth_user")
        .innerJoin("auth_account", "auth_account.user_id", "auth_user.id")
        .select(["auth_account.account_id"])
        .where("auth_user.email", "=", "alice@example.com")
        .executeTakeFirstOrThrow();

      await ownerDb
        .updateTable("auth_account")
        .set({ account_id: "different-sub-not-alice" })
        .where("provider_id", "=", "keycloak")
        .where("account_id", "=", aliceAccount.account_id)
        .execute();

      const unlinkedRes = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        username: "alice",
        password: TEST_USER_PASSWORD,
      });
      expect(unlinkedRes.callbackStatus).toBe(302);
      expect(unlinkedRes.redirectLocation).toContain("error=account_not_linked");
      expect(unlinkedRes.hasSessionCookie).toBe(false);
    } finally {
      await srv.stop();
    }
  }, 60_000);

  it("enforces closed, domain, and open registration modes including unverified email rules", async () => {
    const preUnverified = await ownerDb
      .insertInto("person")
      .values({
        login: "unverified_pre",
        full_name: "Unverified Pre",
        email: "unverified@example.com",
        kind: "employee",
        status: "active",
      })
      .returning(["id"])
      .executeTakeFirstOrThrow();

    // closed mode
    const closedSrv = await startTestServer({ registration: "closed" });
    try {
      const closedOutsider = await signInViaKeycloak({
        appBaseUrl: closedSrv.baseUrl,
        username: "outsider",
        password: TEST_USER_PASSWORD,
      });
      expect(closedOutsider.callbackStatus).toBe(302);
      expect(closedOutsider.redirectLocation).toContain("error=registration_closed");
      expect(closedOutsider.hasSessionCookie).toBe(false);

      const closedUnverified = await signInViaKeycloak({
        appBaseUrl: closedSrv.baseUrl,
        username: "unverified",
        password: TEST_USER_PASSWORD,
      });
      expect(closedUnverified.callbackStatus).toBe(302);
      expect(closedUnverified.redirectLocation).toContain("error=registration_closed");
      expect(closedUnverified.hasSessionCookie).toBe(false);
    } finally {
      await closedSrv.stop();
    }

    // domain mode
    const domainSrv = await startTestServer({
      registration: "domain",
      allowedDomains: ["example.com"],
    });
    try {
      const disallowedDomain = await signInViaKeycloak({
        appBaseUrl: domainSrv.baseUrl,
        username: "outsider",
        password: TEST_USER_PASSWORD,
      });
      expect(disallowedDomain.callbackStatus).toBe(302);
      expect(disallowedDomain.redirectLocation).toContain("error=domain_not_allowed");
      expect(disallowedDomain.hasSessionCookie).toBe(false);

      const unverifiedDomain = await signInViaKeycloak({
        appBaseUrl: domainSrv.baseUrl,
        username: "unverified",
        password: TEST_USER_PASSWORD,
      });
      expect(unverifiedDomain.callbackStatus).toBe(302);
      expect(unverifiedDomain.redirectLocation).toContain("error=domain_not_allowed");
      expect(unverifiedDomain.hasSessionCookie).toBe(false);

      const allowedDomain = await signInViaKeycloak({
        appBaseUrl: domainSrv.baseUrl,
        username: "carol",
        password: TEST_USER_PASSWORD,
      });
      expect(allowedDomain.callbackStatus).toBe(302);
      expect(allowedDomain.redirectLocation).toBe("/");
      expect(allowedDomain.hasSessionCookie).toBe(true);

      const carolUser = await appDb
        .selectFrom("auth_user")
        .select(["id", "person_id"])
        .where("email", "=", "carol@example.com")
        .executeTakeFirstOrThrow();
      const carolPersonId = requireValue(carolUser.person_id, "carol.person_id");
      const carolGrants = await appDb
        .selectFrom("access_grant")
        .select(["id"])
        .where("person_id", "=", carolPersonId)
        .execute();
      expect(carolGrants).toHaveLength(0);
    } finally {
      await domainSrv.stop();
    }

    // open mode
    const openSrv = await startTestServer({ registration: "open" });
    try {
      const openAllowed = await signInViaKeycloak({
        appBaseUrl: openSrv.baseUrl,
        username: "openuser",
        password: TEST_USER_PASSWORD,
      });
      expect(openAllowed.callbackStatus).toBe(302);
      expect(openAllowed.redirectLocation).toBe("/");
      expect(openAllowed.hasSessionCookie).toBe(true);

      const openUnverified = await signInViaKeycloak({
        appBaseUrl: openSrv.baseUrl,
        username: "unverified",
        password: TEST_USER_PASSWORD,
      });
      expect(openUnverified.callbackStatus).toBe(302);
      expect(openUnverified.redirectLocation).toBe("/");
      expect(openUnverified.hasSessionCookie).toBe(true);

      const unverifiedUser = await appDb
        .selectFrom("auth_user")
        .select(["person_id"])
        .where("email", "=", "unverified@example.com")
        .executeTakeFirstOrThrow();
      expect(unverifiedUser.person_id).toBeTruthy();
      expect(unverifiedUser.person_id).not.toBe(preUnverified.id);
    } finally {
      await openSrv.stop();
    }
  }, 60_000);

  it("applies registration and default language changes from PUT /api/admin/settings on the next sign-in without a restart", async () => {
    const srv = await startTestServer({ registration: "domain", allowedDomains: ["example.com"] });
    try {
      const signIn = (username: string) =>
        signInViaKeycloak({ appBaseUrl: srv.baseUrl, username, password: TEST_USER_PASSWORD });

      const admin = await signIn("settingsadmin");
      const existing = await signIn("settingsexisting");
      expect(admin.hasSessionCookie).toBe(true);
      expect(existing.hasSessionCookie).toBe(true);
      await ownerDb
        .updateTable("auth_user")
        .set({ role: "admin" })
        .where("email", "=", "settingsadmin@example.com")
        .execute();

      const putSettings = async (settings: {
        registration?: { mode?: string; allowedDomains?: string[] };
        defaultLanguage?: string;
      }) => {
        const current = (await (
          await fetch(`${srv.baseUrl}/api/admin/settings`, {
            headers: { cookie: admin.cookieHeader },
          })
        ).json()) as { revision: number };
        const res = await fetch(`${srv.baseUrl}/api/admin/settings`, {
          method: "PUT",
          headers: {
            cookie: admin.cookieHeader,
            "content-type": "application/json",
            origin: srv.baseUrl,
          },
          body: JSON.stringify({ settings, revision: current.revision }),
        });
        expect(res.status).toBe(200);
      };

      await putSettings({ registration: { mode: "closed" } });
      const rejected = await signIn("settingsnewcomer");
      expect(rejected.redirectLocation).toContain("error=registration_closed");
      expect(rejected.hasSessionCookie).toBe(false);

      // A person who already signed in keeps signing in after the mode became closed.
      const returning = await signIn("settingsexisting");
      expect(returning.redirectLocation).toBe("/");
      expect(returning.hasSessionCookie).toBe(true);

      await putSettings({ registration: { mode: "domain" } });
      const admitted = await signIn("settingsnewcomer");
      expect(admitted.redirectLocation).toBe("/");
      expect(admitted.hasSessionCookie).toBe(true);

      // A new person without a supported Accept-Language gets the default language of the setting.
      const localeOf = async (email: string) =>
        (
          await appDb
            .selectFrom("auth_user")
            .select("locale")
            .where("email", "=", email)
            .executeTakeFirstOrThrow()
        ).locale;
      expect(await localeOf("settingsnewcomer@example.com")).toBe("en");
      await putSettings({ defaultLanguage: "ru" });
      expect((await signIn("settingslocale")).hasSessionCookie).toBe(true);
      expect(await localeOf("settingslocale@example.com")).toBe("ru");
    } finally {
      await ownerDb
        .updateTable("auth_user")
        .set({ role: "user" })
        .where("email", "=", "settingsadmin@example.com")
        .execute();
      await srv.stop();
    }
  }, 90_000);

  it("keeps Chinese and Japanese from the browser, the profile and the default language", async () => {
    const srv = await startTestServer({
      registration: "domain",
      allowedDomains: ["example.com"],
    });
    const signIn = (username: string, acceptLanguage: string) =>
      signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        username,
        password: TEST_USER_PASSWORD,
        acceptLanguage,
      });
    const profileOf = async (cookieHeader: string) => {
      const res = await fetch(`${srv.baseUrl}/api/me`, { headers: { cookie: cookieHeader } });
      expect(res.status).toBe(200);
      return meResponseSchema.parse(await res.json());
    };
    const setDefaultLanguage = async (cookieHeader: string, defaultLanguage: string) => {
      const current = await fetch(`${srv.baseUrl}/api/admin/settings`, {
        headers: { cookie: cookieHeader },
      });
      const { revision } = z.object({ revision: z.number() }).parse(await current.json());
      const res = await fetch(`${srv.baseUrl}/api/admin/settings`, {
        method: "PUT",
        headers: {
          cookie: cookieHeader,
          "content-type": "application/json",
          origin: srv.baseUrl,
        },
        body: JSON.stringify({ settings: { defaultLanguage }, revision }),
      });
      expect(res.status).toBe(200);
    };
    let adminCookie = "";
    try {
      const fromBrowser = await signIn("localezh", "zh-CN,zh;q=0.9,en;q=0.8");
      expect(fromBrowser.hasSessionCookie).toBe(true);
      expect((await profileOf(fromBrowser.cookieHeader)).locale).toBe("zh");

      const patch = await fetch(`${srv.baseUrl}/api/me`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          cookie: fromBrowser.cookieHeader,
        },
        body: JSON.stringify({ locale: "ja" }),
      });
      expect(patch.status).toBe(200);
      expect(meResponseSchema.parse(await patch.json()).locale).toBe("ja");
      expect((await profileOf(fromBrowser.cookieHeader)).locale).toBe("ja");

      const admin = await signIn("settingsadmin", "en-US");
      adminCookie = admin.cookieHeader;
      await ownerDb
        .updateTable("auth_user")
        .set({ role: "admin" })
        .where("email", "=", "settingsadmin@example.com")
        .execute();
      await setDefaultLanguage(admin.cookieHeader, "zh");

      // The browser language wins over the default language; an unsupported one takes it.
      const japaneseBrowser = await signIn("localeja", "ja-JP,ja;q=0.9");
      expect((await profileOf(japaneseBrowser.cookieHeader)).locale).toBe("ja");
      const unsupportedBrowser = await signIn("localefallback", "fr-FR,fr;q=0.9");
      expect((await profileOf(unsupportedBrowser.cookieHeader)).locale).toBe("zh");
    } finally {
      if (adminCookie) await setDefaultLanguage(adminCookie, "en");
      await ownerDb
        .updateTable("auth_user")
        .set({ role: "user" })
        .where("email", "=", "settingsadmin@example.com")
        .execute();
      await srv.stop();
    }
  }, 120_000);

  it("checks roles live per request, blocks banned/disabled users, enforces unauthenticated guard, and disables mutating admin routes", async () => {
    const seedSrv = await startTestServer({
      registration: "domain",
      allowedDomains: ["example.com"],
    });
    try {
      const seedAdmin = await signInViaKeycloak({
        appBaseUrl: seedSrv.baseUrl,
        username: "roleadmin",
        password: TEST_USER_PASSWORD,
      });
      expect(seedAdmin.hasSessionCookie).toBe(true);

      const seedDisabled = await signInViaKeycloak({
        appBaseUrl: seedSrv.baseUrl,
        username: "roledisabled",
        password: TEST_USER_PASSWORD,
      });
      expect(seedDisabled.hasSessionCookie).toBe(true);
    } finally {
      await seedSrv.stop();
    }

    const srv = await startTestServer({ registration: "closed" });

    try {
      // Unauthenticated requests to /api/* (except /api/auth/*) return 401 unauthenticated
      expect((await fetch(`${srv.baseUrl}/healthz`)).status).toBe(200);
      for (const path of ["/api/me", "/api/catalog", "/api/admin/users"]) {
        const res = await fetch(`${srv.baseUrl}${path}`);
        expect(res.status).toBe(401);
        expect(errorEnvelopeSchema.parse(await res.json()).code).toBe("unauthenticated");
      }

      const adminCandidateSignIn = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        username: "roleadmin",
        password: TEST_USER_PASSWORD,
      });
      expect(adminCandidateSignIn.hasSessionCookie).toBe(true);

      const disableCandidateSignIn = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        username: "roledisabled",
        password: TEST_USER_PASSWORD,
      });
      expect(disableCandidateSignIn.hasSessionCookie).toBe(true);

      // Promote roleadmin to admin and verify immediate effect without re-login
      const adminCandidateUser = await appDb
        .selectFrom("auth_user")
        .select(["id"])
        .where("email", "=", "roleadmin@example.com")
        .executeTakeFirstOrThrow();
      await ownerDb
        .updateTable("auth_user")
        .set({ role: "admin" })
        .where("id", "=", adminCandidateUser.id)
        .execute();

      const adminCheck1 = await fetch(`${srv.baseUrl}/api/test/admin-only`, {
        headers: { cookie: adminCandidateSignIn.cookieHeader },
      });
      expect(adminCheck1.status).toBe(200);

      const meAsAdmin = meResponseSchema.parse(
        await (
          await fetch(`${srv.baseUrl}/api/me`, {
            headers: { cookie: adminCandidateSignIn.cookieHeader },
          })
        ).json(),
      );
      expect(meAsAdmin.role).toBe("admin");
      expect(meAsAdmin.adminCount).toBe(1);

      // Mutating admin plugin paths return 404; email/password sign-in/up are disabled (400)
      for (const disabledPath of EXPECTED_DISABLED_ADMIN_PATHS) {
        const res = await fetch(`${srv.baseUrl}/api/auth${disabledPath}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: adminCandidateSignIn.cookieHeader,
            origin: srv.baseUrl,
          },
          body: JSON.stringify({ userId: adminCandidateUser.id, role: "user" }),
        });
        expect(res.status).toBe(404);
      }

      for (const emailPath of ["/sign-up/email", "/sign-in/email"]) {
        const res = await fetch(`${srv.baseUrl}/api/auth${emailPath}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: srv.baseUrl,
          },
          body: JSON.stringify({ email: "x@example.com", password: "not-a-real-password" }),
        });
        expect(res.status).toBe(400);
      }

      // Remove roleadmin's admin role; next request on the SAME session immediately loses admin access
      await ownerDb
        .updateTable("auth_user")
        .set({ role: "user" })
        .where("id", "=", adminCandidateUser.id)
        .execute();

      const adminCheck2 = await fetch(`${srv.baseUrl}/api/test/admin-only`, {
        headers: { cookie: adminCandidateSignIn.cookieHeader },
      });
      expect(adminCheck2.status).toBe(403);
      expect(errorEnvelopeSchema.parse(await adminCheck2.json()).code).toBe("forbidden");

      const meAfterDemotion = meResponseSchema.parse(
        await (
          await fetch(`${srv.baseUrl}/api/me`, {
            headers: { cookie: adminCandidateSignIn.cookieHeader },
          })
        ).json(),
      );
      expect(meAfterDemotion.role).toBe("user");
      expect(meAfterDemotion.adminCount).toBeUndefined();

      // Ban roleadmin: active session is rejected and new sign-in is rejected with sign_in_blocked
      await ownerDb
        .updateTable("auth_user")
        .set({ banned: true, ban_reason: "policy" })
        .where("id", "=", adminCandidateUser.id)
        .execute();

      const bannedMe = await fetch(`${srv.baseUrl}/api/me`, {
        headers: { cookie: adminCandidateSignIn.cookieHeader },
      });
      expect(bannedMe.status).toBe(401);
      const bannedEnvelope = errorEnvelopeSchema.parse(await bannedMe.json());
      expect(bannedEnvelope.code).toBe("unauthenticated");
      expect(bannedEnvelope.details).toEqual({ reason: "sign_in_blocked" });

      const bannedSignIn = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        username: "roleadmin",
        password: TEST_USER_PASSWORD,
      });
      expect(bannedSignIn.callbackStatus).toBe(302);
      expect(bannedSignIn.redirectLocation).toContain("error=sign_in_blocked");
      expect(bannedSignIn.hasSessionCookie).toBe(false);

      // Disable roledisabled's person: active session is rejected and new sign-in is rejected with person_disabled
      const disabledCandidateUser = await appDb
        .selectFrom("auth_user")
        .select(["person_id"])
        .where("email", "=", "roledisabled@example.com")
        .executeTakeFirstOrThrow();
      const disabledCandidatePersonId = requireValue(
        disabledCandidateUser.person_id,
        "roledisabled.person_id",
      );
      await ownerDb
        .updateTable("person")
        .set({ status: "disabled", disabled_at: clock.now() })
        .where("id", "=", disabledCandidatePersonId)
        .execute();

      const disabledMe = await fetch(`${srv.baseUrl}/api/me`, {
        headers: { cookie: disableCandidateSignIn.cookieHeader },
      });
      expect(disabledMe.status).toBe(401);
      const disabledEnvelope = errorEnvelopeSchema.parse(await disabledMe.json());
      expect(disabledEnvelope.code).toBe("unauthenticated");
      expect(disabledEnvelope.details).toEqual({ reason: "person_disabled" });

      const disabledSignIn = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        username: "roledisabled",
        password: TEST_USER_PASSWORD,
      });
      expect(disabledSignIn.callbackStatus).toBe(302);
      expect(disabledSignIn.redirectLocation).toContain("error=person_disabled");
      expect(disabledSignIn.hasSessionCookie).toBe(false);

      // Pre-created disabled person cannot sign in for the first time either
      await ownerDb
        .insertInto("person")
        .values({
          login: "disabled_pre",
          full_name: "Disabled Pre",
          email: "disabledpre@example.com",
          kind: "employee",
          status: "disabled",
          disabled_at: clock.now(),
        })
        .execute();

      const preDisabledSignIn = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        username: "disabledpre",
        password: TEST_USER_PASSWORD,
      });
      expect(preDisabledSignIn.callbackStatus).toBe(302);
      expect(preDisabledSignIn.redirectLocation).toContain("error=person_disabled");
      expect(preDisabledSignIn.hasSessionCookie).toBe(false);
      const preDisabledUser = await appDb
        .selectFrom("auth_user")
        .select(["id"])
        .where("email", "=", "disabledpre@example.com")
        .executeTakeFirst();
      expect(preDisabledUser).toBeUndefined();
    } finally {
      await srv.stop();
    }
  }, 60_000);

  it("redacts OIDC clientSecret and sessionSecret from auth logger output", async () => {
    const srv = await startTestServer({ registration: "closed" });
    try {
      const ctx = await srv.auth.$context;
      ctx.logger.error(
        `OIDC token failure clientSecret=${kc.signInClient.clientSecret}`,
        {
          clientSecret: kc.signInClient.clientSecret,
          sessionSecret: TEST_SESSION_SECRET,
        },
        new Error(`session=${TEST_SESSION_SECRET}`),
      );
      ctx.logger.warn(`OIDC warning ${kc.signInClient.clientSecret}`);

      expect(srv.capturedLogs.length).toBeGreaterThanOrEqual(2);
      const allLogs = srv.capturedLogs.join("\n");
      expect(allLogs).toContain("***");
      expect(allLogs).not.toContain(kc.signInClient.clientSecret);
      expect(allLogs).not.toContain(TEST_SESSION_SECRET);
    } finally {
      await srv.stop();
    }
  }, 60_000);

  it("links a second provider account by trusted verified email, writes an audit event, and stores no tokens", async () => {
    const srv = await startTestServer({
      registration: "open",
      multiple: true,
      secondEmailTrust: "claim",
    });
    try {
      const firstSignIn = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        provider: "keycloak",
        username: "linkverified",
        password: TEST_USER_PASSWORD,
      });
      expect(firstSignIn.hasSessionCookie).toBe(true);
      expect(firstSignIn.redirectLocation).toBe("/");

      const linkedSignIn = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        provider: "second",
        username: "linkverified",
        password: TEST_USER_PASSWORD,
      });
      expect(linkedSignIn.callbackStatus).toBe(302);
      expect(linkedSignIn.redirectLocation).toBe("/");
      expect(linkedSignIn.hasSessionCookie).toBe(true);

      const users = await appDb
        .selectFrom("auth_user")
        .select(["id", "person_id"])
        .where("email", "=", "linkverified@example.com")
        .execute();
      expect(users).toHaveLength(1);
      const userId = requireValue(users[0]?.id, "linkverified auth_user.id");

      const accounts = await appDb
        .selectFrom("auth_account")
        .select([
          "provider_id",
          "account_id",
          "access_token",
          "refresh_token",
          "id_token",
          "password",
        ])
        .where("user_id", "=", userId)
        .orderBy("provider_id")
        .execute();
      expect(accounts).toHaveLength(2);
      expect(accounts.map((row) => row.provider_id)).toEqual(["keycloak", "second"]);
      for (const account of accounts) {
        expect(account.access_token).toBeNull();
        expect(account.refresh_token).toBeNull();
        expect(account.id_token).toBeNull();
        expect(account.password).toBeNull();
      }

      const linkAudits = await appDb
        .selectFrom("audit_event")
        .select(["action", "object_type", "details"])
        .where("action", "=", "auth_account.linked")
        .execute();
      const matchingAudit = linkAudits.find(
        (event) =>
          typeof event.details === "object" &&
          event.details !== null &&
          !Array.isArray(event.details) &&
          event.details.userId === userId &&
          event.details.providerId === "second",
      );
      expect(matchingAudit).toBeDefined();
      expect(matchingAudit?.object_type).toBe("auth_user");
    } finally {
      await srv.stop();
    }
  }, 60_000);

  it("refuses account linking with account_not_linked for emailTrust: never or unverified email", async () => {
    const seedSrv = await startTestServer({
      registration: "open",
      multiple: true,
      secondEmailTrust: "claim",
    });
    try {
      expect(
        (
          await signInViaKeycloak({
            appBaseUrl: seedSrv.baseUrl,
            provider: "keycloak",
            username: "linkunverified",
            password: TEST_USER_PASSWORD,
          })
        ).hasSessionCookie,
      ).toBe(true);
      expect(
        (
          await signInViaKeycloak({
            appBaseUrl: seedSrv.baseUrl,
            provider: "keycloak",
            username: "linknever",
            password: TEST_USER_PASSWORD,
          })
        ).hasSessionCookie,
      ).toBe(true);

      const beforeUnverifiedCounts = await countAuthTableRows();
      const unverifiedRes = await signInViaKeycloak({
        appBaseUrl: seedSrv.baseUrl,
        provider: "second",
        username: "linkunverified",
        password: TEST_USER_PASSWORD,
      });
      expect(unverifiedRes.hasSessionCookie).toBe(false);
      expect(unverifiedRes.redirectLocation).toContain("error=account_not_linked");
      expect(await countAuthTableRows()).toEqual(beforeUnverifiedCounts);

      const unverifiedUser = await appDb
        .selectFrom("auth_user")
        .select("id")
        .where("email", "=", "linkunverified@example.com")
        .executeTakeFirstOrThrow();
      const unverifiedAccounts = await appDb
        .selectFrom("auth_account")
        .select("provider_id")
        .where("user_id", "=", unverifiedUser.id)
        .execute();
      expect(unverifiedAccounts).toEqual([{ provider_id: "keycloak" }]);
    } finally {
      await seedSrv.stop();
    }

    const neverSrv = await startTestServer({
      registration: "open",
      multiple: true,
      secondEmailTrust: "never",
    });
    try {
      const beforeNeverCounts = await countAuthTableRows();
      const neverRes = await signInViaKeycloak({
        appBaseUrl: neverSrv.baseUrl,
        provider: "second",
        username: "linknever",
        password: TEST_USER_PASSWORD,
      });
      expect(neverRes.hasSessionCookie).toBe(false);
      expect(neverRes.redirectLocation).toContain("error=account_not_linked");
      expect(await countAuthTableRows()).toEqual(beforeNeverCounts);

      const neverUser = await appDb
        .selectFrom("auth_user")
        .select("id")
        .where("email", "=", "linknever@example.com")
        .executeTakeFirstOrThrow();
      const neverAccounts = await appDb
        .selectFrom("auth_account")
        .select("provider_id")
        .where("user_id", "=", neverUser.id)
        .execute();
      expect(neverAccounts).toEqual([{ provider_id: "keycloak" }]);
    } finally {
      await neverSrv.stop();
    }
  }, 60_000);

  it("accepts an unverified email under emailTrust: always for domain sign-in and account linking", async () => {
    const seedSrv = await startTestServer({ registration: "open" });
    try {
      expect(
        (
          await signInViaKeycloak({
            appBaseUrl: seedSrv.baseUrl,
            provider: "keycloak",
            username: "linkalways",
            password: TEST_USER_PASSWORD,
          })
        ).hasSessionCookie,
      ).toBe(true);
    } finally {
      await seedSrv.stop();
    }

    const srv = await startTestServer({
      registration: "domain",
      allowedDomains: ["example.com"],
      multiple: true,
      secondEmailTrust: "always",
    });
    try {
      const firstSignIn = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        provider: "second",
        username: "firstalways",
        password: TEST_USER_PASSWORD,
      });
      expect(firstSignIn.hasSessionCookie).toBe(true);
      expect(firstSignIn.redirectLocation).toBe("/");

      const firstUser = await appDb
        .selectFrom("auth_user")
        .select(["email_verified", "person_id"])
        .where("email", "=", "firstalways@example.com")
        .executeTakeFirstOrThrow();
      expect(firstUser.email_verified).toBe(true);

      const linkSignIn = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        provider: "second",
        username: "linkalways",
        password: TEST_USER_PASSWORD,
      });
      expect(linkSignIn.hasSessionCookie).toBe(true);
      expect(linkSignIn.redirectLocation).toBe("/");

      const linkedUser = await appDb
        .selectFrom("auth_user")
        .select("id")
        .where("email", "=", "linkalways@example.com")
        .executeTakeFirstOrThrow();
      const linkedAccounts = await appDb
        .selectFrom("auth_account")
        .select(["provider_id", "access_token", "refresh_token", "id_token", "password"])
        .where("user_id", "=", linkedUser.id)
        .orderBy("provider_id")
        .execute();
      expect(linkedAccounts.map((row) => row.provider_id)).toEqual(["keycloak", "second"]);
      for (const account of linkedAccounts) {
        expect(account.access_token).toBeNull();
        expect(account.refresh_token).toBeNull();
        expect(account.id_token).toBeNull();
        expect(account.password).toBeNull();
      }
    } finally {
      await srv.stop();
    }
  }, 60_000);

  it("does not apply bootstrapAdmin through a provider with emailTrust: never", async () => {
    const existingAdmins = await appDb
      .selectFrom("auth_user")
      .select("id")
      .where("role", "=", "admin")
      .execute();
    expect(existingAdmins).toHaveLength(0);

    const closedSrv = await startTestServer({
      registration: "closed",
      multiple: true,
      secondEmailTrust: "never",
      bootstrapAdmin: "bootnever@example.com",
    });
    try {
      const closedRes = await signInViaKeycloak({
        appBaseUrl: closedSrv.baseUrl,
        provider: "second",
        username: "bootnever",
        password: TEST_USER_PASSWORD,
      });
      expect(closedRes.hasSessionCookie).toBe(false);
      expect(closedRes.redirectLocation).toContain("error=registration_closed");
    } finally {
      await closedSrv.stop();
    }

    const openSrv = await startTestServer({
      registration: "open",
      multiple: true,
      secondEmailTrust: "never",
      bootstrapAdmin: "bootnever@example.com",
    });
    try {
      const openRes = await signInViaKeycloak({
        appBaseUrl: openSrv.baseUrl,
        provider: "second",
        username: "bootnever",
        password: TEST_USER_PASSWORD,
      });
      expect(openRes.hasSessionCookie).toBe(true);
      const user = await appDb
        .selectFrom("auth_user")
        .select(["role", "email_verified"])
        .where("email", "=", "bootnever@example.com")
        .executeTakeFirstOrThrow();
      expect(user.role).toBe("user");
      expect(user.email_verified).toBe(false);
    } finally {
      await openSrv.stop();
    }
  }, 60_000);

  it("refuses account linking for a blocked user or disabled person", async () => {
    const srv = await startTestServer({
      registration: "open",
      multiple: true,
      secondEmailTrust: "claim",
    });
    try {
      expect(
        (
          await signInViaKeycloak({
            appBaseUrl: srv.baseUrl,
            provider: "keycloak",
            username: "linkbanned",
            password: TEST_USER_PASSWORD,
          })
        ).hasSessionCookie,
      ).toBe(true);
      expect(
        (
          await signInViaKeycloak({
            appBaseUrl: srv.baseUrl,
            provider: "keycloak",
            username: "linkdisabled",
            password: TEST_USER_PASSWORD,
          })
        ).hasSessionCookie,
      ).toBe(true);

      const bannedUser = await appDb
        .selectFrom("auth_user")
        .select("id")
        .where("email", "=", "linkbanned@example.com")
        .executeTakeFirstOrThrow();
      await ownerDb
        .updateTable("auth_user")
        .set({ banned: true, ban_reason: "policy" })
        .where("id", "=", bannedUser.id)
        .execute();

      const bannedLinkRes = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        provider: "second",
        username: "linkbanned",
        password: TEST_USER_PASSWORD,
      });
      expect(bannedLinkRes.hasSessionCookie).toBe(false);
      expect(bannedLinkRes.redirectLocation).toContain("error=sign_in_blocked");
      expect(
        await appDb
          .selectFrom("auth_account")
          .select("provider_id")
          .where("user_id", "=", bannedUser.id)
          .execute(),
      ).toEqual([{ provider_id: "keycloak" }]);

      const disabledUser = await appDb
        .selectFrom("auth_user")
        .select(["id", "person_id"])
        .where("email", "=", "linkdisabled@example.com")
        .executeTakeFirstOrThrow();
      const disabledPersonId = requireValue(disabledUser.person_id, "linkdisabled.person_id");
      await ownerDb
        .updateTable("person")
        .set({ status: "disabled", disabled_at: clock.now() })
        .where("id", "=", disabledPersonId)
        .execute();

      const disabledLinkRes = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        provider: "second",
        username: "linkdisabled",
        password: TEST_USER_PASSWORD,
      });
      expect(disabledLinkRes.hasSessionCookie).toBe(false);
      expect(disabledLinkRes.redirectLocation).toContain("error=person_disabled");
      expect(
        await appDb
          .selectFrom("auth_account")
          .select("provider_id")
          .where("user_id", "=", disabledUser.id)
          .execute(),
      ).toEqual([{ provider_id: "keycloak" }]);
    } finally {
      await srv.stop();
    }
  }, 60_000);

  it.each([
    { trust: "never", verified: true },
    { trust: "claim", verified: false },
  ] as const)(
    "refuses an email collision through an external account with $trust trust",
    async ({ trust, verified }) => {
      const provider = startWorkspaceProvider();
      const srv = await startTestServer({
        registration: "open",
        multiple: true,
        secondIssuer: provider.issuer,
        secondSystem: true,
        secondEmailTrust: trust,
      });
      try {
        const existing = await ownerDb
          .insertInto("person")
          .values({ login: `legacy-owner-${trust}`, full_name: "Legacy Owner" })
          .returning("id")
          .executeTakeFirstOrThrow();
        await ownerDb
          .insertInto("auth_user")
          .values({
            id: `legacy-owner-${trust}`,
            name: "Legacy Owner",
            email: `legacy-${trust}@example.com`,
            email_verified: true,
            person_id: existing.id,
            locale: "en",
          })
          .execute();
        const other = await ownerDb
          .insertInto("person")
          .values({ login: `legacy-other-${trust}`, full_name: "Legacy Other" })
          .returning("id")
          .executeTakeFirstOrThrow();
        const system = await ownerDb
          .selectFrom("target_system")
          .select("id")
          .where("code", "=", "second")
          .executeTakeFirstOrThrow();
        await ownerDb
          .insertInto("external_account")
          .values({
            system_id: system.id,
            external_id: `legacy-sub-${trust}`,
            login: `legacy-other-${trust}`,
            person_id: other.id,
            created_by_dopusk: true,
          })
          .execute();
        const before = await countAuthTableRows();
        const jar = new CookieJar();
        const init = await fetch(`${srv.baseUrl}/api/auth/sign-in/social`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: srv.baseUrl },
          body: JSON.stringify({
            provider: "second",
            callbackURL: "/",
            errorCallbackURL: "/login",
          }),
          redirect: "manual",
        });
        expect(init.status).toBe(200);
        jar.updateFromResponse(init);
        const authorizeUrl = new URL(((await init.json()) as { url: string }).url);
        const callback = await fetch(
          provider.callbackUrl(authorizeUrl, {
            sub: `legacy-sub-${trust}`,
            email: `legacy-${trust}@example.com`,
            emailVerified: verified,
          }),
          { headers: { cookie: jar.header() }, redirect: "manual" },
        );
        expect(callback.status).toBe(302);
        jar.updateFromResponse(callback);
        expect(jar.has("better-auth.session_token")).toBe(false);
        const location = requireValue(callback.headers.get("location"), "Second provider redirect");
        expect(new URL(location, srv.baseUrl).searchParams.get("error")).toBe("account_not_linked");
        expect(await countAuthTableRows()).toEqual(before);
      } finally {
        await srv.stop();
        provider.stop();
      }
    },
    60_000,
  );

  it("normalizes provider email with spaces and mixed case and refuses untrusted linking in open mode without creating rows", async () => {
    const secondProvider = startWorkspaceProvider();
    try {
      const signInSecond = async (baseUrl: string, profile: WorkspaceProfile) => {
        const jar = new CookieJar();
        const init = await fetch(`${baseUrl}/api/auth/sign-in/social`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: baseUrl },
          body: JSON.stringify({
            provider: "second",
            callbackURL: "/",
            errorCallbackURL: "/login",
          }),
          redirect: "manual",
        });
        expect(init.status).toBe(200);
        jar.updateFromResponse(init);
        const authorizeUrl = new URL(((await init.json()) as { url: string }).url);
        const callbackUrl = secondProvider.callbackUrl(authorizeUrl, profile);
        const callback = await fetch(callbackUrl, {
          headers: { cookie: jar.header() },
          redirect: "manual",
        });
        expect(callback.status).toBe(302);
        jar.updateFromResponse(callback);
        return {
          location: requireValue(callback.headers.get("location"), "Second provider redirect"),
          hasSession: jar.has("better-auth.session_token"),
        };
      };

      const neverSrv = await startTestServer({
        registration: "open",
        multiple: true,
        secondIssuer: secondProvider.issuer,
        secondEmailTrust: "never",
      });
      try {
        expect(
          (
            await signInViaKeycloak({
              appBaseUrl: neverSrv.baseUrl,
              provider: "keycloak",
              username: "spacescase",
              password: TEST_USER_PASSWORD,
            })
          ).hasSessionCookie,
        ).toBe(true);

        const beforeNeverCounts = await countAuthTableRows();
        const neverRes = await signInSecond(neverSrv.baseUrl, {
          sub: "second-spaces-never",
          email: " SpacesCase@Example.COM ",
          emailVerified: true,
        });
        expect(neverRes.hasSession).toBe(false);
        expect(new URL(neverRes.location, neverSrv.baseUrl).searchParams.get("error")).toBe(
          "account_not_linked",
        );
        expect(await countAuthTableRows()).toEqual(beforeNeverCounts);
      } finally {
        await neverSrv.stop();
      }

      const claimSrv = await startTestServer({
        registration: "open",
        multiple: true,
        secondIssuer: secondProvider.issuer,
        secondEmailTrust: "claim",
      });
      try {
        const beforeClaimUnverifiedCounts = await countAuthTableRows();
        const claimUnverifiedRes = await signInSecond(claimSrv.baseUrl, {
          sub: "second-spaces-claim-unverified",
          email: " SpacesCase@Example.COM ",
          emailVerified: false,
        });
        expect(claimUnverifiedRes.hasSession).toBe(false);
        expect(
          new URL(claimUnverifiedRes.location, claimSrv.baseUrl).searchParams.get("error"),
        ).toBe("account_not_linked");
        expect(await countAuthTableRows()).toEqual(beforeClaimUnverifiedCounts);

        // Verified email with spaces and uppercase normalizes and links to the existing user.
        const claimVerifiedRes = await signInSecond(claimSrv.baseUrl, {
          sub: "second-spaces-claim-verified",
          email: " SpacesCase@Example.COM ",
          emailVerified: true,
        });
        expect(claimVerifiedRes).toEqual({ location: "/", hasSession: true });

        const users = await appDb
          .selectFrom("auth_user")
          .select(["id", "person_id"])
          .where("email", "=", "spacescase@example.com")
          .execute();
        expect(users).toHaveLength(1);
        const userId = requireValue(users[0]?.id, "spacescase auth_user.id");
        const accounts = await appDb
          .selectFrom("auth_account")
          .select(["provider_id", "account_id"])
          .where("user_id", "=", userId)
          .orderBy("provider_id")
          .execute();
        expect(accounts).toEqual([
          {
            provider_id: "keycloak",
            account_id: requireValue(extraUsers.spacescase, "spacescase"),
          },
          { provider_id: "second", account_id: "second-spaces-claim-verified" },
        ]);

        // First sign-in with spaces and mixed case persists a normalized email.
        const firstSpaceRes = await signInSecond(claimSrv.baseUrl, {
          sub: "second-first-spaces",
          email: " FirstSpace@Example.COM ",
          emailVerified: true,
        });
        expect(firstSpaceRes).toEqual({ location: "/", hasSession: true });
        const firstUser = await appDb
          .selectFrom("auth_user")
          .innerJoin("person", "person.id", "auth_user.person_id")
          .select(["auth_user.email as user_email", "person.email as person_email"])
          .where("auth_user.email", "=", "firstspace@example.com")
          .executeTakeFirstOrThrow();
        expect(firstUser).toEqual({
          user_email: "firstspace@example.com",
          person_email: "firstspace@example.com",
        });

        // First sign-in with tabs, NBSP, and NFD persists a trimmed NFC lowercase email.
        const firstUnicodeRes = await signInSecond(claimSrv.baseUrl, {
          sub: "second-first-unicode",
          email: "\t\u00A0Jose\u0301@Example.COM\u00A0",
          emailVerified: true,
        });
        expect(firstUnicodeRes).toEqual({ location: "/", hasSession: true });
        const firstUnicodeUser = await appDb
          .selectFrom("auth_user")
          .innerJoin("person", "person.id", "auth_user.person_id")
          .select(["auth_user.email as user_email", "person.email as person_email"])
          .where("auth_user.email", "=", "jos\u00E9@example.com")
          .executeTakeFirstOrThrow();
        expect(firstUnicodeUser).toEqual({
          user_email: "jos\u00E9@example.com",
          person_email: "jos\u00E9@example.com",
        });
      } finally {
        await claimSrv.stop();
      }
    } finally {
      secondProvider.stop();
    }
  }, 60_000);

  it("rolls back account linking when audit fails and links atomically on retry", async () => {
    const srv = await startTestServer({
      registration: "open",
      multiple: true,
      secondEmailTrust: "claim",
    });
    const dropAuditTrigger = async () => {
      await sql`DROP TRIGGER IF EXISTS test_fail_auth_account_linked_audit_trg ON audit_event`.execute(
        ownerDb,
      );
      await sql`DROP FUNCTION IF EXISTS test_fail_auth_account_linked_audit()`.execute(ownerDb);
    };
    try {
      const firstSignIn = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        provider: "keycloak",
        username: "linkauditfail",
        password: TEST_USER_PASSWORD,
      });
      expect(firstSignIn.hasSessionCookie).toBe(true);

      const user = await appDb
        .selectFrom("auth_user")
        .select("id")
        .where("email", "=", "linkauditfail@example.com")
        .executeTakeFirstOrThrow();
      const beforeFailCounts = await countAuthTableRows();
      const beforeLinkedAudits = await appDb
        .selectFrom("audit_event")
        .select((eb) => eb.fn.countAll<string>().as("count"))
        .where("action", "=", "auth_account.linked")
        .executeTakeFirstOrThrow();

      await sql`
        CREATE OR REPLACE FUNCTION test_fail_auth_account_linked_audit()
        RETURNS trigger AS $$
        BEGIN
          IF NEW.action = 'auth_account.linked' THEN
            RAISE EXCEPTION 'audit unavailable';
          END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql
      `.execute(ownerDb);
      await sql`
        CREATE TRIGGER test_fail_auth_account_linked_audit_trg
        BEFORE INSERT ON audit_event
        FOR EACH ROW
        EXECUTE FUNCTION test_fail_auth_account_linked_audit()
      `.execute(ownerDb);

      const failedLink = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        provider: "second",
        username: "linkauditfail",
        password: TEST_USER_PASSWORD,
      });
      expect(failedLink.callbackStatus).toBe(302);
      expect(failedLink.hasSessionCookie).toBe(false);
      expect(failedLink.redirectLocation).toContain("error=");

      expect(
        await appDb
          .selectFrom("auth_account")
          .select("provider_id")
          .where("user_id", "=", user.id)
          .execute(),
      ).toEqual([{ provider_id: "keycloak" }]);
      expect(await countAuthTableRows()).toEqual(beforeFailCounts);
      const afterFailLinkedAudits = await appDb
        .selectFrom("audit_event")
        .select((eb) => eb.fn.countAll<string>().as("count"))
        .where("action", "=", "auth_account.linked")
        .executeTakeFirstOrThrow();
      expect(Number(afterFailLinkedAudits.count)).toBe(Number(beforeLinkedAudits.count));

      await dropAuditTrigger();

      const retryLink = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        provider: "second",
        username: "linkauditfail",
        password: TEST_USER_PASSWORD,
      });
      expect(retryLink.callbackStatus).toBe(302);
      expect(retryLink.redirectLocation).toBe("/");
      expect(retryLink.hasSessionCookie).toBe(true);

      const linkedAccounts = await appDb
        .selectFrom("auth_account")
        .select(["provider_id", "access_token", "refresh_token", "id_token", "password"])
        .where("user_id", "=", user.id)
        .orderBy("provider_id")
        .execute();
      expect(linkedAccounts.map((row) => row.provider_id)).toEqual(["keycloak", "second"]);
      for (const account of linkedAccounts) {
        expect(account.access_token).toBeNull();
        expect(account.refresh_token).toBeNull();
        expect(account.id_token).toBeNull();
        expect(account.password).toBeNull();
      }

      const linkAudits = await appDb
        .selectFrom("audit_event")
        .select(["action", "object_type", "details"])
        .where("action", "=", "auth_account.linked")
        .execute();
      const matchingAudit = linkAudits.find(
        (event) =>
          typeof event.details === "object" &&
          event.details !== null &&
          !Array.isArray(event.details) &&
          event.details.userId === user.id &&
          event.details.providerId === "second",
      );
      expect(matchingAudit).toBeDefined();
      expect(matchingAudit?.object_type).toBe("auth_user");
    } finally {
      await dropAuditTrigger();
      await srv.stop();
    }
  }, 60_000);

  it("enforces require claim on first and repeat Keycloak sign-in without affecting another provider", async () => {
    const countAuditEvents = async () => {
      const row = await appDb
        .selectFrom("audit_event")
        .select((eb) => eb.fn.countAll<string>().as("count"))
        .executeTakeFirstOrThrow();
      return Number(row.count);
    };

    const clients = await kc.adminApi.expectOk<Array<{ id: string }>>(
      `/clients?clientId=${encodeURIComponent(kc.signInClient.clientId)}`,
    );
    const signInClientUuid = requireValue(clients[0], "Keycloak sign-in client").id;

    await kc.adminApi.expectOk("/groups", {
      method: "POST",
      body: JSON.stringify({ name: "require-allowed" }),
    });
    const groups = await kc.adminApi.expectOk<Array<{ id: string; name: string }>>(
      "/groups?search=require-allowed&exact=true",
    );
    const groupId = requireValue(
      groups.find((group) => group.name === "require-allowed"),
      "Keycloak require-allowed group",
    ).id;

    await kc.adminApi.expectOk(`/clients/${signInClientUuid}/protocol-mappers/models`, {
      method: "POST",
      body: JSON.stringify({
        name: "require-groups-id-token",
        protocol: "openid-connect",
        protocolMapper: "oidc-group-membership-mapper",
        consentRequired: false,
        config: {
          "claim.name": "groups",
          "full.path": "true",
          "id.token.claim": "true",
          "access.token.claim": "false",
          "userinfo.token.claim": "false",
        },
      }),
    });
    const mappers = await kc.adminApi.expectOk<Array<{ id: string; name: string }>>(
      `/clients/${signInClientUuid}/protocol-mappers/models`,
    );
    const mapperId = requireValue(
      mappers.find((mapper) => mapper.name === "require-groups-id-token"),
      "Keycloak groups protocol mapper",
    ).id;

    const kcUserId = await createKeycloakUser(kc, {
      username: "requirekc",
      email: "requirekc@example.com",
      emailVerified: true,
      firstName: "Require",
      lastName: "First",
    });
    await createKeycloakUser(secondKc, {
      username: "requiresecond",
      email: "requiresecond@example.com",
      emailVerified: true,
      firstName: "Require",
      lastName: "Second",
    });

    try {
      const srv = await startTestServer({
        registration: "open",
        multiple: true,
        require: { claim: "groups", anyOf: ["/require-allowed", "/require-alt"] },
      });
      try {
        const beforeCounts = await countAuthTableRows();
        const beforeAudits = await countAuditEvents();

        // First sign-in without the required group is refused and creates no rows or audit entries.
        const firstDenied = await signInViaKeycloak({
          appBaseUrl: srv.baseUrl,
          provider: "keycloak",
          username: "requirekc",
          password: TEST_USER_PASSWORD,
        });
        expect(firstDenied.hasSessionCookie).toBe(false);
        expect(
          new URL(
            requireValue(firstDenied.redirectLocation, "firstDenied redirect"),
            srv.baseUrl,
          ).searchParams.get("error"),
        ).toBe("membership_required");
        expect(await countAuthTableRows()).toEqual(beforeCounts);
        expect(await countAuditEvents()).toBe(beforeAudits);

        // Adding the user to the required group allows sign-in.
        await kc.adminApi.expectOk(`/users/${kcUserId}/groups/${groupId}`, { method: "PUT" });
        const allowed = await signInViaKeycloak({
          appBaseUrl: srv.baseUrl,
          provider: "keycloak",
          username: "requirekc",
          password: TEST_USER_PASSWORD,
        });
        expect(allowed.hasSessionCookie).toBe(true);
        expect(allowed.redirectLocation).toBe("/");

        const afterAllowedCounts = await countAuthTableRows();
        expect(afterAllowedCounts.authUser).toBe(beforeCounts.authUser + 1);
        expect(afterAllowedCounts.authAccount).toBe(beforeCounts.authAccount + 1);
        expect(afterAllowedCounts.person).toBe(beforeCounts.person + 1);

        // Removing the group denies repeat sign-in even though auth_account already exists.
        await kc.adminApi.expectOk(`/users/${kcUserId}/groups/${groupId}`, { method: "DELETE" });
        const repeatDenied = await signInViaKeycloak({
          appBaseUrl: srv.baseUrl,
          provider: "keycloak",
          username: "requirekc",
          password: TEST_USER_PASSWORD,
        });
        expect(repeatDenied.hasSessionCookie).toBe(false);
        expect(
          new URL(
            requireValue(repeatDenied.redirectLocation, "repeatDenied redirect"),
            srv.baseUrl,
          ).searchParams.get("error"),
        ).toBe("membership_required");
        expect(await countAuthTableRows()).toEqual(afterAllowedCounts);

        // The second provider (second Keycloak realm) has no require condition and signs in normally.
        const otherProvider = await signInViaKeycloak({
          appBaseUrl: srv.baseUrl,
          provider: "second",
          username: "requiresecond",
          password: TEST_USER_PASSWORD,
        });
        expect(otherProvider.hasSessionCookie).toBe(true);
        expect(otherProvider.redirectLocation).toBe("/");
      } finally {
        await srv.stop();
      }
    } finally {
      await kc.adminApi.expectOk(
        `/clients/${signInClientUuid}/protocol-mappers/models/${mapperId}`,
        { method: "DELETE" },
      );
    }
  }, 60_000);

  it("reads require claim only from the verified ID token and matches string or array values", async () => {
    const countAuditEvents = async () => {
      const row = await appDb
        .selectFrom("audit_event")
        .select((eb) => eb.fn.countAll<string>().as("count"))
        .executeTakeFirstOrThrow();
      return Number(row.count);
    };

    const provider = startClaimOidcProvider();
    try {
      const srv = await startTestServer({
        registration: "open",
        customIssuer: provider.issuer,
        require: { claim: "groups_direct", anyOf: ["platform/dopusk", "platform/ops"] },
        bootstrapAdmin: "boot-req@example.com",
      });
      try {
        const signIn = async (
          profile: ClaimOidcExchangeProfile,
          extraQueryParams?: Record<string, string>,
        ) => {
          const jar = new CookieJar();
          const init = await fetch(`${srv.baseUrl}/api/auth/sign-in/social`, {
            method: "POST",
            headers: { "content-type": "application/json", origin: srv.baseUrl },
            body: JSON.stringify({
              provider: "custom",
              callbackURL: "/",
              errorCallbackURL: "/login",
            }),
            redirect: "manual",
          });
          expect(init.status).toBe(200);
          jar.updateFromResponse(init);
          const authorizeUrl = new URL(((await init.json()) as { url: string }).url);
          const callbackUrl = provider.callbackUrl(authorizeUrl, profile, extraQueryParams);
          const callback = await fetch(callbackUrl, {
            headers: { cookie: jar.header() },
            redirect: "manual",
          });
          expect(callback.status).toBe(302);
          jar.updateFromResponse(callback);
          return {
            location: requireValue(callback.headers.get("location"), "Sign-in redirect"),
            hasSession: jar.has("better-auth.session_token"),
          };
        };

        const beforeCounts = await countAuthTableRows();
        const beforeAudits = await countAuditEvents();

        // Claim present only in access_token, /userinfo, and callback query must be refused.
        const untrustedSources = await signIn(
          {
            sub: "claim-untrusted-1",
            email: "claim.untrusted@example.com",
            idTokenClaims: {},
            accessTokenClaims: { groups_direct: ["platform/dopusk"] },
            userInfoClaims: { groups_direct: ["platform/dopusk"] },
          },
          {
            groups_direct: "platform/dopusk",
            user: JSON.stringify({ groups_direct: ["platform/dopusk"] }),
          },
        );
        const untrustedUrl = new URL(untrustedSources.location, srv.baseUrl);
        expect(untrustedUrl.pathname).toBe("/login");
        expect(untrustedUrl.searchParams.get("error")).toBe("membership_required");
        expect(untrustedSources.hasSession).toBe(false);
        expect(provider.getUserInfoCalls()).toBe(0);
        expect(await countAuthTableRows()).toEqual(beforeCounts);
        expect(await countAuditEvents()).toBe(beforeAudits);

        // bootstrapAdmin cannot bypass require.
        const bootDenied = await signIn({
          sub: "claim-boot-1",
          email: "boot-req@example.com",
          idTokenClaims: { groups_direct: ["other/team"] },
        });
        expect(new URL(bootDenied.location, srv.baseUrl).searchParams.get("error")).toBe(
          "membership_required",
        );
        expect(bootDenied.hasSession).toBe(false);
        expect(await countAuthTableRows()).toEqual(beforeCounts);

        // Missing ID token (userinfo-only) is refused and creates no rows.
        const noIdToken = await signIn({
          sub: "claim-no-idtoken",
          email: "claim.noid@example.com",
          omitIdToken: true,
          accessTokenClaims: { groups_direct: ["platform/dopusk"] },
          userInfoClaims: { groups_direct: ["platform/dopusk"] },
        });
        expect(new URL(noIdToken.location, srv.baseUrl).pathname).toBe("/login");
        expect(noIdToken.hasSession).toBe(false);
        expect(await countAuthTableRows()).toEqual(beforeCounts);

        // Unverified ID token (signed with wrong key) carrying the required claim is refused.
        const wrongKey = await signIn({
          sub: "claim-wrong-key",
          email: "claim.wrongkey@example.com",
          wrongSigningKey: true,
          idTokenClaims: { groups_direct: ["platform/dopusk"] },
        });
        expect(new URL(wrongKey.location, srv.baseUrl).pathname).toBe("/login");
        expect(wrongKey.hasSession).toBe(false);
        expect(await countAuthTableRows()).toEqual(beforeCounts);

        // Non-string claim values in the verified ID token are refused.
        for (const badValue of [{ name: "platform/dopusk" }, 123, true]) {
          const badClaim = await signIn({
            sub: "claim-bad-type",
            email: "claim.badtype@example.com",
            idTokenClaims: { groups_direct: badValue },
          });
          expect(new URL(badClaim.location, srv.baseUrl).searchParams.get("error")).toBe(
            "membership_required",
          );
          expect(badClaim.hasSession).toBe(false);
          expect(await countAuthTableRows()).toEqual(beforeCounts);
        }

        // Verified ID token with matching array entry succeeds.
        const arrayMatch = await signIn({
          sub: "claim-array-user",
          email: "claim.array@example.com",
          idTokenClaims: { groups_direct: ["other/team", "platform/ops"] },
        });
        expect(arrayMatch).toEqual({ location: "/", hasSession: true });

        // Losing the claim in the verified ID token refuses repeat sign-in even if access_token/userinfo keep it.
        const lostClaim = await signIn({
          sub: "claim-array-user",
          email: "claim.array@example.com",
          idTokenClaims: { groups_direct: ["other/team"] },
          accessTokenClaims: { groups_direct: ["platform/ops"] },
          userInfoClaims: { groups_direct: ["platform/ops"] },
        });
        expect(new URL(lostClaim.location, srv.baseUrl).searchParams.get("error")).toBe(
          "membership_required",
        );
        expect(lostClaim.hasSession).toBe(false);

        // Verified ID token with matching single-string claim succeeds.
        const stringMatch = await signIn({
          sub: "claim-string-user",
          email: "claim.string@example.com",
          idTokenClaims: { groups_direct: "platform/dopusk" },
        });
        expect(stringMatch).toEqual({ location: "/", hasSession: true });
        expect(provider.getUserInfoCalls()).toBe(0);
      } finally {
        await srv.stop();
      }
    } finally {
      await provider.stop();
    }
  }, 60_000);

  it("syncs verified email and full name on OIDC sign-in, keeps /api/me consistent, survives conflicts, and ignores secondary providers", async () => {
    const primaryProvider = startClaimOidcProvider();
    const secondaryProvider = startClaimOidcProvider();
    try {
      const srv = await startTestServer({
        registration: "closed",
        customIssuer: primaryProvider.issuer,
        multiple: true,
        secondIssuer: secondaryProvider.issuer,
        secondSystem: true,
        secondEmailTrust: "claim",
      });
      try {
        const signInWith = async (
          providerId: "custom" | "second",
          providerHandle: ReturnType<typeof startClaimOidcProvider>,
          profile: ClaimOidcExchangeProfile,
        ) => {
          const jar = new CookieJar();
          const init = await fetch(`${srv.baseUrl}/api/auth/sign-in/social`, {
            method: "POST",
            headers: { "content-type": "application/json", origin: srv.baseUrl },
            body: JSON.stringify({
              provider: providerId,
              callbackURL: "/",
              errorCallbackURL: "/login",
            }),
            redirect: "manual",
          });
          expect(init.status).toBe(200);
          jar.updateFromResponse(init);
          const authorizeUrl = new URL(((await init.json()) as { url: string }).url);
          const callbackUrl = providerHandle.callbackUrl(authorizeUrl, profile);
          const callback = await fetch(callbackUrl, {
            headers: { cookie: jar.header() },
            redirect: "manual",
          });
          expect(callback.status).toBe(302);
          jar.updateFromResponse(callback);
          return {
            location: requireValue(callback.headers.get("location"), "Sign-in redirect"),
            hasSession: jar.has("better-auth.session_token"),
            cookieHeader: jar.header(),
          };
        };

        const profileEventsFor = (personId: string) =>
          ownerDb
            .selectFrom("audit_event")
            .selectAll()
            .where("action", "=", "person.updated")
            .where("object_type", "=", "person")
            .where("object_id", "=", personId)
            .orderBy("id")
            .execute();

        const person = await ownerDb
          .insertInto("person")
          .values({
            login: "signin.sync",
            full_name: "Old Signin",
            email: null,
            kind: "employee",
            status: "active",
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        await ownerDb
          .insertInto("external_account")
          .values({
            system_id: keycloakSystemId,
            external_id: "oidc-sync-sub-1",
            login: "signin.sync",
            person_id: person.id,
            created_by_dopusk: true,
          })
          .execute();
        const conflictingHolder = await ownerDb
          .insertInto("person")
          .values({
            login: "signin.conflict",
            full_name: "Taken Holder",
            email: "taken.signin@example.com",
            kind: "employee",
            status: "active",
          })
          .returning("id")
          .executeTakeFirstOrThrow();

        // 1. First sign-in fills missing email and syncs full_name using default lastFirst format.
        const first = await signInWith("custom", primaryProvider, {
          sub: "oidc-sync-sub-1",
          email: "Late.Signin@Example.com",
          emailVerified: true,
          name: "Anna Ivanova",
          idTokenClaims: { given_name: "Anna", family_name: "Ivanova" },
        });
        expect(first.location).toBe("/");
        expect(first.hasSession).toBe(true);

        const afterFirst = await ownerDb
          .selectFrom("person")
          .select(["email", "full_name"])
          .where("id", "=", person.id)
          .executeTakeFirstOrThrow();
        expect(afterFirst).toEqual({
          email: "late.signin@example.com",
          full_name: "Ivanova Anna",
        });
        const extAfterFirst = await ownerDb
          .selectFrom("external_account")
          .select("synced_email")
          .where("system_id", "=", keycloakSystemId)
          .where("external_id", "=", "oidc-sync-sub-1")
          .executeTakeFirstOrThrow();
        expect(extAfterFirst.synced_email).toBe("late.signin@example.com");

        const meAfterFirst = meResponseSchema.parse(
          await (
            await fetch(`${srv.baseUrl}/api/me`, { headers: { cookie: first.cookieHeader } })
          ).json(),
        );
        expect(meAfterFirst.email).toBe("late.signin@example.com");
        expect(meAfterFirst.person.fullName).toBe("Ivanova Anna");

        const eventsAfterFirst = await profileEventsFor(person.id);
        expect(eventsAfterFirst).toHaveLength(1);
        expect(eventsAfterFirst[0]).toMatchObject({
          actor_kind: "system",
          actor_login: "system",
          details: {
            login: "signin.sync",
            source: "oidc_sign_in",
            systemCode: "keycloak",
            accountExternalId: "oidc-sync-sub-1",
            before: { email: null, fullName: "Old Signin" },
            after: { email: "late.signin@example.com", fullName: "Ivanova Anna" },
          },
        });

        // 2. Repeat sign-in with identical claims writes zero audit events.
        const repeatSame = await signInWith("custom", primaryProvider, {
          sub: "oidc-sync-sub-1",
          email: "late.signin@example.com",
          emailVerified: true,
          name: "Anna Ivanova",
          idTokenClaims: { given_name: "Anna", family_name: "Ivanova" },
        });
        expect(repeatSame.hasSession).toBe(true);
        expect(await profileEventsFor(person.id)).toHaveLength(1);

        // 3. Verified email and name change updates person, auth_user, and /api/me.
        const moved = await signInWith("custom", primaryProvider, {
          sub: "oidc-sync-sub-1",
          email: "Moved.Signin@Example.com",
          emailVerified: true,
          name: "Anna Petrova",
          idTokenClaims: { given_name: "Anna", family_name: "Petrova" },
        });
        expect(moved.hasSession).toBe(true);

        const afterMoved = await ownerDb
          .selectFrom("person")
          .select(["email", "full_name"])
          .where("id", "=", person.id)
          .executeTakeFirstOrThrow();
        expect(afterMoved).toEqual({
          email: "moved.signin@example.com",
          full_name: "Petrova Anna",
        });
        const authAfterMoved = await ownerDb
          .selectFrom("auth_user")
          .select(["email", "email_verified", "name"])
          .where("person_id", "=", person.id)
          .executeTakeFirstOrThrow();
        expect(authAfterMoved).toEqual({
          email: "moved.signin@example.com",
          email_verified: true,
          name: "Petrova Anna",
        });
        const meAfterMoved = meResponseSchema.parse(
          await (
            await fetch(`${srv.baseUrl}/api/me`, { headers: { cookie: moved.cookieHeader } })
          ).json(),
        );
        expect(meAfterMoved.email).toBe("moved.signin@example.com");
        expect(meAfterMoved.person.fullName).toBe("Petrova Anna");
        expect(await profileEventsFor(person.id)).toHaveLength(2);

        // 4. Unverified email never replaces or clears person/auth_user email, while name still syncs.
        const unverified = await signInWith("custom", primaryProvider, {
          sub: "oidc-sync-sub-1",
          email: "unverified.signin@example.com",
          emailVerified: false,
          name: "Anna Sidorova",
          idTokenClaims: { given_name: "Anna", family_name: "Sidorova" },
        });
        expect(unverified.hasSession).toBe(true);
        expect(
          await ownerDb
            .selectFrom("person")
            .select(["email", "full_name"])
            .where("id", "=", person.id)
            .executeTakeFirstOrThrow(),
        ).toEqual({
          email: "moved.signin@example.com",
          full_name: "Sidorova Anna",
        });
        const meAfterUnverified = meResponseSchema.parse(
          await (
            await fetch(`${srv.baseUrl}/api/me`, { headers: { cookie: unverified.cookieHeader } })
          ).json(),
        );
        expect(meAfterUnverified.email).toBe("moved.signin@example.com");
        expect(meAfterUnverified.person.fullName).toBe("Sidorova Anna");
        const eventsAfterUnverified = await profileEventsFor(person.id);
        expect(eventsAfterUnverified).toHaveLength(3);
        expect(eventsAfterUnverified[2]?.details).toMatchObject({
          before: { fullName: "Petrova Anna" },
          after: { fullName: "Sidorova Anna" },
        });

        // 5. Verified email already held by another employee does not fail sign-in and still syncs name.
        const conflict = await signInWith("custom", primaryProvider, {
          sub: "oidc-sync-sub-1",
          email: "taken.signin@example.com",
          emailVerified: true,
          name: "Anna Kuznetsova",
          idTokenClaims: { given_name: "Anna", family_name: "Kuznetsova" },
        });
        expect(conflict.location).toBe("/");
        expect(conflict.hasSession).toBe(true);
        expect(
          await ownerDb
            .selectFrom("person")
            .select(["email", "full_name"])
            .where("id", "=", person.id)
            .executeTakeFirstOrThrow(),
        ).toEqual({
          email: "moved.signin@example.com",
          full_name: "Kuznetsova Anna",
        });
        expect(
          (
            await ownerDb
              .selectFrom("person")
              .select("email")
              .where("id", "=", conflictingHolder.id)
              .executeTakeFirstOrThrow()
          ).email,
        ).toBe("taken.signin@example.com");
        const meAfterConflict = meResponseSchema.parse(
          await (
            await fetch(`${srv.baseUrl}/api/me`, { headers: { cookie: conflict.cookieHeader } })
          ).json(),
        );
        expect(meAfterConflict.email).toBe("moved.signin@example.com");
        expect(meAfterConflict.person.fullName).toBe("Kuznetsova Anna");
        expect(await profileEventsFor(person.id)).toHaveLength(4);

        // 6. Secondary provider (system !== auth.identitySystem) never overwrites person profile.
        const secondLink = await signInWith("second", secondaryProvider, {
          sub: "second-sync-sub-1",
          email: "moved.signin@example.com",
          emailVerified: true,
          name: "Wrong Secondary Name",
          idTokenClaims: { given_name: "Wrong", family_name: "Secondary" },
        });
        expect(secondLink.hasSession).toBe(true);
        const secondChanged = await signInWith("second", secondaryProvider, {
          sub: "second-sync-sub-1",
          email: "secondary.other@example.com",
          emailVerified: true,
          name: "Still Wrong Name",
          idTokenClaims: { given_name: "Still", family_name: "Wrong" },
        });
        expect(secondChanged.hasSession).toBe(true);
        expect(
          await ownerDb
            .selectFrom("person")
            .select(["email", "full_name"])
            .where("id", "=", person.id)
            .executeTakeFirstOrThrow(),
        ).toEqual({
          email: "moved.signin@example.com",
          full_name: "Kuznetsova Anna",
        });
        expect(await profileEventsFor(person.id)).toHaveLength(4);
      } finally {
        await srv.stop();
      }

      // 7. Respects firstLast nameFormat (including with require -> getIdTokenProfile) and name-only fallback.
      const firstLastSrv = await startTestServer({
        registration: "open",
        customIssuer: primaryProvider.issuer,
        nameFormat: "firstLast",
        require: { claim: "groups_direct", anyOf: ["platform/dopusk"] },
      });
      try {
        const signInCustom = async (profile: ClaimOidcExchangeProfile) => {
          const jar = new CookieJar();
          const init = await fetch(`${firstLastSrv.baseUrl}/api/auth/sign-in/social`, {
            method: "POST",
            headers: { "content-type": "application/json", origin: firstLastSrv.baseUrl },
            body: JSON.stringify({
              provider: "custom",
              callbackURL: "/",
              errorCallbackURL: "/login",
            }),
            redirect: "manual",
          });
          expect(init.status).toBe(200);
          jar.updateFromResponse(init);
          const authorizeUrl = new URL(((await init.json()) as { url: string }).url);
          const callbackUrl = primaryProvider.callbackUrl(authorizeUrl, profile);
          const callback = await fetch(callbackUrl, {
            headers: { cookie: jar.header() },
            redirect: "manual",
          });
          expect(callback.status).toBe(302);
          jar.updateFromResponse(callback);
          return { hasSession: jar.has("better-auth.session_token"), cookieHeader: jar.header() };
        };

        const firstSignIn = await signInCustom({
          sub: "oidc-firstlast-sub",
          email: "boris.volkov@example.com",
          emailVerified: true,
          name: "Fallback Ignored",
          idTokenClaims: {
            groups_direct: ["platform/dopusk"],
            given_name: "Boris",
            family_name: "Volkov",
          },
        });
        expect(firstSignIn.hasSession).toBe(true);
        const meFirst = meResponseSchema.parse(
          await (
            await fetch(`${firstLastSrv.baseUrl}/api/me`, {
              headers: { cookie: firstSignIn.cookieHeader },
            })
          ).json(),
        );
        expect(meFirst.person.fullName).toBe("Boris Volkov");

        // Fallback to normalized `name` claim when given_name/family_name are omitted.
        const fallbackSignIn = await signInCustom({
          sub: "oidc-firstlast-sub",
          email: "boris.volkov@example.com",
          emailVerified: true,
          name: "  Boris   Volkov-Renamed  ",
          idTokenClaims: { groups_direct: ["platform/dopusk"] },
        });
        expect(fallbackSignIn.hasSession).toBe(true);
        const meFallback = meResponseSchema.parse(
          await (
            await fetch(`${firstLastSrv.baseUrl}/api/me`, {
              headers: { cookie: fallbackSignIn.cookieHeader },
            })
          ).json(),
        );
        expect(meFallback.person.fullName).toBe("Boris Volkov-Renamed");
      } finally {
        await firstLastSrv.stop();
      }
    } finally {
      await Promise.all([primaryProvider.stop(), secondaryProvider.stop()]);
    }
  }, 60_000);

  async function signInNewUser(
    baseUrl: string,
    username: string,
    headers?: Record<string, string>,
  ) {
    await createKeycloakUser(kc, {
      username,
      email: `${username}@example.com`,
      emailVerified: true,
      firstName: "Session",
      lastName: username,
    });
    const signIn = await signInViaKeycloak({
      appBaseUrl: baseUrl,
      username,
      password: TEST_USER_PASSWORD,
      headers,
    });
    expect(signIn.hasSessionCookie).toBe(true);
    const user = await ownerDb
      .selectFrom("auth_user")
      .select(["id"])
      .where("email", "=", `${username}@example.com`)
      .executeTakeFirstOrThrow();
    return { cookieHeader: signIn.cookieHeader, userId: user.id };
  }

  async function sessionsOf(userId: string) {
    return ownerDb
      .selectFrom("auth_session")
      .select(["ip_address", "expires_at"])
      .where("user_id", "=", userId)
      .execute();
  }

  async function makeAdmin(userId: string) {
    await ownerDb
      .updateTable("auth_user")
      .set({ role: "admin" })
      .where("id", "=", userId)
      .execute();
  }

  function postBlockAction(
    baseUrl: string,
    adminCookie: string,
    userId: string,
    action: "ban" | "unban",
  ) {
    return fetch(`${baseUrl}/api/admin/users/${userId}/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: adminCookie, origin: baseUrl },
      body: JSON.stringify(action === "ban" ? { reason: "policy" } : {}),
    });
  }

  // Holds what `take` locks in a transaction of its own until `release`. `pid` is its backend.
  async function holdLock(take: (trx: Transaction<DB>) => Promise<unknown>) {
    const locked = Promise.withResolvers<number>();
    const released = Promise.withResolvers<void>();
    const done = ownerDb.transaction().execute(async (trx) => {
      await take(trx);
      const { rows } = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(trx);
      locked.resolve(Number(rows[0]?.pid));
      await released.promise;
    });
    // A transaction that fails before it holds the lock must fail the caller, not leave it waiting.
    done.catch(locked.reject);
    return { pid: await locked.promise, release: () => released.resolve(), done };
  }

  // A request may fail while the test still polls for lock waiters, before anything awaits it.
  // Bun counts that as unhandled; the test still gets the error from its own await.
  function attachRejectionHandler<T>(promise: Promise<T>): Promise<T> {
    promise.catch(() => {});
    return promise;
  }

  // Statements waiting behind `holderPid`, directly or through one another, oldest first. Polls
  // until `count` of them wait.
  async function lockWaiters(holderPid: number, count: number) {
    let waiting: string[] = [];
    for (let attempt = 0; attempt < 500 && waiting.length < count; attempt += 1) {
      await Bun.sleep(20);
      const { rows } = await sql<{ query: string }>`
        with recursive queue(pid) as (
          select ${holderPid}::int
          union
          select waiter.pid
          from pg_stat_activity as waiter
          join queue on queue.pid = any(pg_blocking_pids(waiter.pid))
        )
        select activity.query
        from pg_stat_activity as activity
        join queue on queue.pid = activity.pid
        where activity.pid <> ${holderPid}
        order by activity.query_start
      `.execute(ownerDb);
      waiting = rows.map((row) => row.query);
    }
    return waiting;
  }

  it("ends every session on Block sign-in and keeps the old cookie dead after unblocking", async () => {
    const srv = await startTestServer({ registration: "open" });
    try {
      const admin = await signInNewUser(srv.baseUrl, "blockadmin");
      const blocked = await signInNewUser(srv.baseUrl, "blockedcookie");
      await makeAdmin(admin.userId);
      const get = (path: string) =>
        fetch(`${srv.baseUrl}${path}`, { headers: { cookie: blocked.cookieHeader } });
      const change = async (action: "ban" | "unban") => {
        const res = await postBlockAction(srv.baseUrl, admin.cookieHeader, blocked.userId, action);
        expect(res.status).toBe(200);
      };
      const expectSignedOut = async () => {
        const session = await get("/api/auth/get-session");
        expect(session.status).toBe(200);
        expect(await session.json()).toBeNull();
        expect((await get("/api/me")).status).toBe(401);
      };

      expect((await get("/api/me")).status).toBe(200);
      await change("ban");
      expect(await sessionsOf(blocked.userId)).toHaveLength(0);
      await expectSignedOut();
      await change("unban");
      await expectSignedOut();
    } finally {
      await srv.stop();
    }
  }, 60_000);

  it("never moves the session deadline when auth.sessionLifetime exceeds a day", async () => {
    const srv = await startTestServer({ registration: "open", sessionLifetime: "72h" });
    try {
      const user = await signInNewUser(srv.baseUrl, "fixeddeadline");
      // better-auth reads the wall clock, not the injected one.
      const oneHourLeft = new Date(Date.now() + 3_600_000);
      await ownerDb
        .updateTable("auth_session")
        .set({ expires_at: oneHourLeft })
        .where("user_id", "=", user.userId)
        .execute();

      for (const path of ["/api/me", "/api/auth/get-session"]) {
        const res = await fetch(`${srv.baseUrl}${path}`, {
          headers: { cookie: user.cookieHeader },
        });
        expect(res.status).toBe(200);
        expect((await sessionsOf(user.userId)).map((row) => row.expires_at)).toEqual([oneHourLeft]);
      }
    } finally {
      await srv.stop();
    }
  }, 60_000);

  it("closes the unused profile update route of better-auth", async () => {
    const srv = await startTestServer({ registration: "open" });
    try {
      const user = await signInNewUser(srv.baseUrl, "closedupdate");
      const userName = async () =>
        (
          await ownerDb
            .selectFrom("auth_user")
            .select("name")
            .where("id", "=", user.userId)
            .executeTakeFirstOrThrow()
        ).name;
      const nameBefore = await userName();

      const renamed = await fetch(`${srv.baseUrl}/api/auth/update-user`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: user.cookieHeader,
          origin: srv.baseUrl,
        },
        body: JSON.stringify({ name: "Renamed By Self" }),
      });
      expect(renamed.status).toBe(404);
      expect(await userName()).toBe(nameBefore);
    } finally {
      await srv.stop();
    }
  }, 60_000);

  it.each(["GET", "POST"])(
    "closes %s on the unused user list route of better-auth",
    async (method) => {
      const srv = await startTestServer({ registration: "open" });
      try {
        const admin = await signInNewUser(srv.baseUrl, `closedlist-${method.toLowerCase()}`);
        // The user list answers only an administrator while it is open.
        await makeAdmin(admin.userId);
        const listed = await fetch(`${srv.baseUrl}/api/auth/admin/list-users`, {
          method,
          headers: { cookie: admin.cookieHeader, origin: srv.baseUrl },
        });
        expect(listed.status).toBe(404);
      } finally {
        await srv.stop();
      }
    },
    60_000,
  );

  it("refuses a sign-in already admitted when Block sign-in lands before its session", async () => {
    const srv = await startTestServer({ registration: "open" });
    try {
      const admin = await signInNewUser(srv.baseUrl, "lateadmin");
      const target = await signInNewUser(srv.baseUrl, "latesignin");
      await makeAdmin(admin.userId);
      // The block queues first for the user row. The callback is admitted by plain reads and
      // then queues behind it, so it reaches the session insert only after the block.
      const lock = await holdLock((trx) =>
        trx
          .selectFrom("auth_user")
          .select("id")
          .where("id", "=", target.userId)
          .forUpdate()
          .execute(),
      );
      let blocking: Promise<Response> | undefined;
      let signingIn: Promise<OidcSignInResult> | undefined;
      try {
        blocking = attachRejectionHandler(
          postBlockAction(srv.baseUrl, admin.cookieHeader, target.userId, "ban"),
        );
        const blockWaits = await lockWaiters(lock.pid, 1);
        signingIn = attachRejectionHandler(
          signInViaKeycloak({
            appBaseUrl: srv.baseUrl,
            username: "latesignin",
            password: TEST_USER_PASSWORD,
          }),
        );
        const bothWait = await lockWaiters(lock.pid, 2);
        lock.release();
        await lock.done;
        expect([blockWaits.length, bothWait.length]).toEqual([1, 2]);
        expect(bothWait[0]).toContain('from "auth_user"');

        expect((await blocking).status).toBe(200);
        const refused = await signingIn;
        expect(refused.callbackStatus).toBe(302);
        const location = new URL(refused.redirectLocation ?? "", srv.baseUrl);
        expect(location.searchParams.get("error")).toBe("sign_in_blocked");
        expect(refused.hasSessionCookie).toBe(false);
        expect(await sessionsOf(target.userId)).toHaveLength(0);
      } finally {
        lock.release();
        await Promise.allSettled([lock.done, blocking, signingIn]);
      }
    } finally {
      await srv.stop();
    }
  }, 60_000);

  it("makes Block sign-in wait for a session being written and then delete it", async () => {
    const srv = await startTestServer({ registration: "open" });
    try {
      const admin = await signInNewUser(srv.baseUrl, "waitadmin");
      const target = await signInNewUser(srv.baseUrl, "waitsignin");
      await makeAdmin(admin.userId);
      // SHARE mode stops the session insert itself and leaves every read of the table alone.
      const lock = await holdLock((trx) => sql`LOCK TABLE auth_session IN SHARE MODE`.execute(trx));
      let signingIn: Promise<OidcSignInResult> | undefined;
      let blocking: Promise<Response> | undefined;
      try {
        signingIn = attachRejectionHandler(
          signInViaKeycloak({
            appBaseUrl: srv.baseUrl,
            username: "waitsignin",
            password: TEST_USER_PASSWORD,
          }),
        );
        const insertWaits = await lockWaiters(lock.pid, 1);
        blocking = attachRejectionHandler(
          postBlockAction(srv.baseUrl, admin.cookieHeader, target.userId, "ban"),
        );
        const bothWait = await lockWaiters(lock.pid, 2);
        lock.release();
        await lock.done;
        expect([insertWaits.length, bothWait.length]).toEqual([1, 2]);
        // The block stops at the user row, before it reaches the sessions it deletes.
        expect(bothWait[0]).toContain('insert into "auth_session"');
        expect(bothWait[1]).toContain('from "auth_user"');

        expect((await blocking).status).toBe(200);
        await signingIn;
        expect(await sessionsOf(target.userId)).toHaveLength(0);
      } finally {
        lock.release();
        await Promise.allSettled([lock.done, signingIn, blocking]);
      }
    } finally {
      await srv.stop();
    }
  }, 60_000);

  // NODE_ENV=production turns the library's limit on by default. The long window keeps a slow
  // runner from resetting the count between requests; the threshold stays the library's.
  async function limitSignIns(auth: ReturnType<typeof createApiAuth>) {
    const { rateLimit } = await auth.$context;
    rateLimit.enabled = true;
    rateLimit.customRules = {
      "/sign-in/social": (_request, { max }) => ({ window: 600, max }),
    };
  }

  function signInStart(baseUrl: string, headers: Record<string, string>) {
    return new Request(`${baseUrl}/api/auth/sign-in/social`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json", origin: baseUrl },
      body: JSON.stringify({ provider: "keycloak", callbackURL: "/" }),
    });
  }

  async function statusesOfFour(send: () => Promise<Response>) {
    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) statuses.push((await send()).status);
    return statuses;
  }

  it("stores the client address the proxy reported on the session", async () => {
    const srv = await startTestServer({ registration: "open" });
    try {
      // The proxy appends the address it saw; whatever the client sent stays to the left of it.
      const user = await signInNewUser(srv.baseUrl, "behindproxy", {
        "x-forwarded-for": "198.51.100.9, 192.0.2.1",
      });
      expect((await sessionsOf(user.userId)).map((row) => row.ip_address)).toEqual(["192.0.2.1"]);
    } finally {
      await srv.stop();
    }
  }, 60_000);

  it("counts the sign-in limit per client address behind a proxy", async () => {
    const srv = await startTestServer({ registration: "open" });
    try {
      await limitSignIns(srv.auth);
      // Both clients claim the same address to the left of the one the proxy appended.
      const from = (client: string) => () =>
        fetch(signInStart(srv.baseUrl, { "x-forwarded-for": `198.51.100.9, ${client}` }));

      expect(await statusesOfFour(from("192.0.2.2"))).toEqual([200, 200, 200, 429]);
      expect((await from("192.0.2.3")()).status).toBe(200);
    } finally {
      await srv.stop();
    }
  }, 60_000);

  it("replaces a caller's internal address header with the resolved address", async () => {
    const srv = await startTestServer({ registration: "open" });
    try {
      const user = await signInNewUser(srv.baseUrl, "spoofedheader", {
        "x-forwarded-for": "192.0.2.4",
        "x-dopusk-client-ip": "203.0.113.7",
      });
      expect((await sessionsOf(user.userId)).map((row) => row.ip_address)).toEqual(["192.0.2.4"]);
    } finally {
      await srv.stop();
    }
  }, 60_000);

  it("drops a caller's internal address header when no client address is known", async () => {
    const srv = await startTestServer({ registration: "open" });
    try {
      await limitSignIns(srv.auth);
      let spoofed = 0;
      // `handle` has no connection, so without a proxy header there is no client address.
      const send = () => {
        spoofed += 1;
        const headers = { "x-dopusk-client-ip": `203.0.113.${spoofed}` };
        return srv.handle(signInStart(srv.baseUrl, headers));
      };

      expect(await statusesOfFour(send)).toEqual([200, 200, 200, 429]);
    } finally {
      await srv.stop();
    }
  }, 60_000);
});
