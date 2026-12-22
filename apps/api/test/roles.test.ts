import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { type KeycloakFixture, startKeycloakFixture } from "@dopusk/connector-keycloak/testing";
import {
  adminUserSchema,
  adminUsersListResponseSchema,
  errorEnvelopeSchema,
  meResponseSchema,
  revokeSessionsResponseSchema,
  userSessionsResponseSchema,
} from "@dopusk/contract";
import { countActiveAdmins } from "@dopusk/core";
import { type DopuskDatabase, syncTargetSystems } from "@dopusk/db";
import { initObservability, type ObservabilityRuntime } from "@dopusk/observability";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import { createApiAuth, createApp, DISABLED_ADMIN_PATHS } from "../src/index";
import { startHttpTestApp } from "./app";
import { createTestBoss, prepareTestQueue } from "./boss";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const TEST_USER_PASSWORD = "test-roles-password";
const TEST_SESSION_SECRET = "test-roles-session-secret-32-bytes-min";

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

async function signInViaKeycloak(opts: {
  appBaseUrl: string;
  username: string;
  password: string;
}): Promise<{
  callbackStatus: number;
  redirectLocation: string | null;
  cookieHeader: string;
  hasSessionCookie: boolean;
}> {
  const appJar = new CookieJar();
  const kcJar = new CookieJar();

  const initRes = await fetch(`${opts.appBaseUrl}/api/auth/sign-in/social`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: opts.appBaseUrl,
    },
    body: JSON.stringify({
      provider: "keycloak",
      callbackURL: "/",
    }),
    redirect: "manual",
  });
  appJar.updateFromResponse(initRes);
  if (!initRes.ok) {
    throw new Error(`sign-in/social failed: ${initRes.status} ${await initRes.text()}`);
  }
  const initJson = (await initRes.json()) as { url?: string };
  if (!initJson.url) {
    throw new Error("sign-in/social did not return authorize URL");
  }

  const authPageRes = await fetch(initJson.url, { redirect: "manual" });
  kcJar.updateFromResponse(authPageRes);
  const actionUrl = extractFormAction(await authPageRes.text());

  const kcLoginRes = await fetch(actionUrl, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: kcJar.header(),
    },
    body: new URLSearchParams({
      username: opts.username,
      password: opts.password,
    }).toString(),
    redirect: "manual",
  });
  kcJar.updateFromResponse(kcLoginRes);

  const callbackUrl = kcLoginRes.headers.get("location");
  if (!callbackUrl) {
    throw new Error(`Keycloak login did not redirect (${kcLoginRes.status})`);
  }

  const callbackRes = await fetch(callbackUrl, {
    method: "GET",
    headers: { cookie: appJar.header() },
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

async function createKeycloakUser(
  kc: KeycloakFixture,
  user: {
    username: string;
    email: string;
    emailVerified: boolean;
    firstName: string;
    lastName: string;
  },
): Promise<void> {
  await kc.adminApi.expectOk("/users", {
    method: "POST",
    body: JSON.stringify({
      username: user.username,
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
}

describe("dopusk roles, bootstrap admin, plugin restrictions, and metrics", () => {
  let testDb: TestDatabase;
  let kc: KeycloakFixture;
  let ownerDb: DopuskDatabase;
  let appDb: DopuskDatabase;
  let activeRuntime: ObservabilityRuntime | undefined;
  const clock = new ManualClock("2026-06-01T10:00:00.000Z");

  async function setRegistration(mode: "domain" | "closed" | "open") {
    const value = JSON.stringify({ mode, allowedDomains: [] });
    await ownerDb
      .insertInto("setting")
      .values({ key: "registration", value, revision: 1, updated_at: clock.now() })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value }))
      .execute();
  }

  function buildConfig(opts: { baseUrl: string; bootstrapAdmin?: string }): AppConfig {
    const env: Record<string, string> = {
      DOPUSK_ENV: "test",
      DOPUSK_APP_BASE_URL: opts.baseUrl,
      DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
      ...(opts.bootstrapAdmin ? { DOPUSK_BOOTSTRAP_ADMIN: opts.bootstrapAdmin } : {}),
      DOPUSK_DATABASE_URL: testDb.appUrl,
      DOPUSK_AUTH_SECRET: TEST_SESSION_SECRET,
      DOPUSK_OIDC_CLIENT_SECRET: kc.signInClient.clientSecret,
    };

    return loadConfig(env, {
      profile: "api",
      yaml: [
        `auth: { providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: ${kc.baseUrl}/realms/${kc.realm}, clientId: ${kc.signInClient.clientId}, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET, system: keycloak }] }`,
        "systems:",
        "  - code: keycloak",
        "    name: Keycloak",
        "    type: keycloak",
        "notify:",
        "  channels:",
        "    - name: admins",
        "      adapter: log",
        "  routes:",
        '    "*": admins',
      ].join("\n"),
    });
  }

  async function startServer(opts: {
    registration: "domain" | "closed" | "open";
    bootstrapAdmin?: string;
  }) {
    await setRegistration(opts.registration);
    const fixture = await startHttpTestApp(async (baseUrl) => {
      const config = buildConfig({ baseUrl, bootstrapAdmin: opts.bootstrapAdmin });
      const logLines: string[] = [];

      const runtime = await initObservability({
        component: "api",
        config,
        metricsHost: "127.0.0.1",
        metricsPort: 0,
        writeLogLine: (line) => logLines.push(line),
      });
      activeRuntime = runtime;

      const boss = createTestBoss(testDb);
      const auth = createApiAuth({
        config,
        db: appDb,
        clock,
        boss,
        logger: runtime.logger,
      });
      const app = createApp({
        boss,
        config,
        db: appDb,
        clock,
        auth,
        observability: runtime,
        staticDir: join(tmpdir(), "dopusk-nonexistent-static"),
      });
      return { app, runtime, logLines };
    });
    return {
      ...fixture,
      stop: async () => {
        await fixture.stop();
        await fixture.runtime.shutdown();
        if (activeRuntime === fixture.runtime) {
          activeRuntime = undefined;
        }
      },
    };
  }

  beforeAll(async () => {
    [testDb, kc] = await Promise.all([createTestDatabase(), startKeycloakFixture()]);
    await prepareTestQueue(testDb);
    ownerDb = testDb.ownerDb;
    appDb = testDb.appDb;

    const cfg = buildConfig({ baseUrl: "http://127.0.0.1:3000" });
    await syncTargetSystems(ownerDb, cfg.systems);

    await Promise.all([
      createKeycloakUser(kc, {
        username: "roles-unverified",
        email: "roles-unverified@example.com",
        emailVerified: false,
        firstName: "Unverified",
        lastName: "Boot",
      }),
      createKeycloakUser(kc, {
        username: "roles-firstadmin",
        email: "roles-firstadmin@example.com",
        emailVerified: true,
        firstName: "First",
        lastName: "Admin",
      }),
      createKeycloakUser(kc, {
        username: "roles-secondboot",
        email: "roles-secondboot@example.com",
        emailVerified: true,
        firstName: "Second",
        lastName: "Boot",
      }),
      createKeycloakUser(kc, {
        username: "roles-bob",
        email: "roles-bob@example.com",
        emailVerified: true,
        firstName: "Bob",
        lastName: "Builder",
      }),
      createKeycloakUser(kc, {
        username: "roles-carol",
        email: "roles-carol@example.com",
        emailVerified: true,
        firstName: "Carol",
        lastName: "Owner",
      }),
    ]);
  }, 180_000);

  afterEach(async () => {
    await activeRuntime?.shutdown().catch(() => {});
    activeRuntime = undefined;
  });

  afterAll(async () => {
    await kc?.stop();
    await testDb?.stop();
  }, 60_000);

  it("bootstraps DOPUSK_BOOTSTRAP_ADMIN only for verified email when no admin exists, then enforces normal registration", async () => {
    // 1. Unverified email matching DOPUSK_BOOTSTRAP_ADMIN in closed mode is rejected
    const closedUnverifiedSrv = await startServer({
      registration: "closed",
      bootstrapAdmin: "roles-unverified@example.com",
    });
    try {
      const res = await signInViaKeycloak({
        appBaseUrl: closedUnverifiedSrv.baseUrl,
        username: "roles-unverified",
        password: TEST_USER_PASSWORD,
      });
      expect(res.callbackStatus).toBe(302);
      expect(res.redirectLocation).toContain("error=registration_closed");
      expect(res.hasSessionCookie).toBe(false);
    } finally {
      await closedUnverifiedSrv.stop();
    }

    // 2. Unverified email matching DOPUSK_BOOTSTRAP_ADMIN in open mode registers as regular user, NOT admin
    const openUnverifiedSrv = await startServer({
      registration: "open",
      bootstrapAdmin: "roles-unverified@example.com",
    });
    try {
      const res = await signInViaKeycloak({
        appBaseUrl: openUnverifiedSrv.baseUrl,
        username: "roles-unverified",
        password: TEST_USER_PASSWORD,
      });
      expect(res.callbackStatus).toBe(302);
      expect(res.redirectLocation).toBe("/");
      expect(res.hasSessionCookie).toBe(true);

      const meRes = await fetch(`${openUnverifiedSrv.baseUrl}/api/me`, {
        headers: { cookie: res.cookieHeader },
      });
      expect(meRes.status).toBe(200);
      const me = meResponseSchema.parse(await meRes.json());
      expect(me.role).toBe("user");
      expect(me.adminCount).toBeUndefined();
    } finally {
      await openUnverifiedSrv.stop();
    }

    // 3. Verified email matching DOPUSK_BOOTSTRAP_ADMIN in closed mode creates employee person and grants admin
    const closedBootSrv = await startServer({
      registration: "closed",
      bootstrapAdmin: "roles-firstadmin@example.com",
    });
    try {
      const res = await signInViaKeycloak({
        appBaseUrl: closedBootSrv.baseUrl,
        username: "roles-firstadmin",
        password: TEST_USER_PASSWORD,
      });
      expect(res.callbackStatus).toBe(302);
      expect(res.redirectLocation).toBe("/");
      expect(res.hasSessionCookie).toBe(true);

      const meRes = await fetch(`${closedBootSrv.baseUrl}/api/me`, {
        headers: { cookie: res.cookieHeader },
      });
      expect(meRes.status).toBe(200);
      const me = meResponseSchema.parse(await meRes.json());
      expect(me.role).toBe("admin");
      expect(me.adminCount).toBe(1);
      expect(me.person.kind).toBe("employee");

      // Metric and warning log reflect sole admin (< 2)
      const metricsRes = await fetch(
        `http://127.0.0.1:${closedBootSrv.runtime.metricsPort}/metrics`,
      );
      expect(metricsRes.status).toBe(200);
      expect(await metricsRes.text()).toContain("dopusk_admin_count 1");
      expect(
        closedBootSrv.logLines.some((line) => line.includes("Fewer than two active admins")),
      ).toBe(true);

      const bootstrapAudit = await appDb
        .selectFrom("audit_event")
        .select(["action", "actor_kind", "object_type"])
        .where("action", "=", "admin.bootstrapped")
        .execute();
      expect(bootstrapAudit).toHaveLength(1);
      expect(bootstrapAudit[0]).toEqual({
        action: "admin.bootstrapped",
        actor_kind: "system",
        object_type: "auth_user",
      });

      const firstAdminNotifs = await appDb
        .selectFrom("notification")
        .select(["event", "channel", "payload", "status"])
        .where("event", "=", "role.first_admin")
        .execute();
      expect(firstAdminNotifs).toHaveLength(1);
      expect(firstAdminNotifs[0]).toMatchObject({
        event: "role.first_admin",
        channel: "admins",
        status: "pending",
        payload: {
          personName: "Admin First",
        },
      });
    } finally {
      await closedBootSrv.stop();
    }

    // 4. Once an admin exists, DOPUSK_BOOTSTRAP_ADMIN does not bypass closed mode or grant admin in open mode
    const closedExistingSrv = await startServer({
      registration: "closed",
      bootstrapAdmin: "roles-secondboot@example.com",
    });
    try {
      const res = await signInViaKeycloak({
        appBaseUrl: closedExistingSrv.baseUrl,
        username: "roles-secondboot",
        password: TEST_USER_PASSWORD,
      });
      expect(res.callbackStatus).toBe(302);
      expect(res.redirectLocation).toContain("error=registration_closed");
      expect(res.hasSessionCookie).toBe(false);
    } finally {
      await closedExistingSrv.stop();
    }

    const openExistingSrv = await startServer({
      registration: "open",
      bootstrapAdmin: "roles-secondboot@example.com",
    });
    try {
      const res = await signInViaKeycloak({
        appBaseUrl: openExistingSrv.baseUrl,
        username: "roles-secondboot",
        password: TEST_USER_PASSWORD,
      });
      expect(res.callbackStatus).toBe(302);
      expect(res.hasSessionCookie).toBe(true);

      const meRes = await fetch(`${openExistingSrv.baseUrl}/api/me`, {
        headers: { cookie: res.cookieHeader },
      });
      const me = meResponseSchema.parse(await meRes.json());
      expect(me.role).toBe("user");
      expect(me.adminCount).toBeUndefined();
    } finally {
      await openExistingSrv.stop();
    }
  }, 60_000);

  it("enforces admin role guards, custom user routes, plugin read-only restrictions, impersonation block, and admin_count metric", async () => {
    const srv = await startServer({
      registration: "open",
      bootstrapAdmin: "roles-firstadmin@example.com",
    });
    try {
      const adminSignIn = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        username: "roles-firstadmin",
        password: TEST_USER_PASSWORD,
      });
      const bobSignIn = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        username: "roles-bob",
        password: TEST_USER_PASSWORD,
      });
      const carolSignIn = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        username: "roles-carol",
        password: TEST_USER_PASSWORD,
      });

      const usersRes = await fetch(`${srv.baseUrl}/api/admin/users`, {
        headers: { cookie: adminSignIn.cookieHeader },
      });
      expect(usersRes.status).toBe(200);
      const usersList = adminUsersListResponseSchema.parse(await usersRes.json());
      const adminUser = usersList.items.find((u) => u.email === "roles-firstadmin@example.com");
      const bobUser = usersList.items.find((u) => u.email === "roles-bob@example.com");
      const carolUser = usersList.items.find((u) => u.email === "roles-carol@example.com");
      expect(adminUser).toBeDefined();
      expect(bobUser).toBeDefined();
      expect(carolUser).toBeDefined();
      if (!adminUser || !bobUser || !carolUser) {
        throw new Error("Expected seeded users in /api/admin/users");
      }
      expect(adminUser.lastSignInAt).toBeDefined();
      expect(bobUser.person?.login).toBeDefined();

      // Make carol a system owner to verify catalog owners still cannot call user management routes
      const keycloakSys = await appDb
        .selectFrom("target_system")
        .select(["id"])
        .where("code", "=", "keycloak")
        .executeTakeFirstOrThrow();
      await ownerDb
        .insertInto("system_owner")
        .values({
          system_id: keycloakSys.id,
          person_id: String(carolUser.person?.id),
        })
        .onConflict((oc) => oc.doNothing())
        .execute();

      // Regular users and owners are rejected with 403 forbidden on all user management routes
      const userMgmtCalls: Array<{ method: string; path: string; body?: unknown }> = [
        { method: "GET", path: "/api/admin/users" },
        { method: "GET", path: `/api/admin/users/${bobUser.id}/sessions` },
        { method: "POST", path: `/api/admin/users/${bobUser.id}/grant-admin` },
        { method: "POST", path: `/api/admin/users/${adminUser.id}/revoke-admin` },
        { method: "POST", path: `/api/admin/users/${bobUser.id}/ban`, body: { reason: "test" } },
        { method: "POST", path: `/api/admin/users/${bobUser.id}/unban`, body: {} },
        { method: "POST", path: `/api/admin/users/${bobUser.id}/sessions/revoke` },
      ];
      for (const callerCookie of [bobSignIn.cookieHeader, carolSignIn.cookieHeader]) {
        for (const call of userMgmtCalls) {
          const res = await fetch(`${srv.baseUrl}${call.path}`, {
            method: call.method,
            headers: {
              cookie: callerCookie,
              ...(call.body !== undefined ? { "content-type": "application/json" } : {}),
            },
            ...(call.body !== undefined ? { body: JSON.stringify(call.body) } : {}),
          });
          expect(res.status).toBe(403);
          expect(errorEnvelopeSchema.parse(await res.json()).code).toBe("forbidden");
        }
      }

      // Grant admin to bob; next request on bob's existing session immediately has admin permissions
      const grantRes = await fetch(`${srv.baseUrl}/api/admin/users/${bobUser.id}/grant-admin`, {
        method: "POST",
        headers: { cookie: adminSignIn.cookieHeader },
      });
      expect(grantRes.status).toBe(200);
      expect(adminUserSchema.parse(await grantRes.json()).role).toBe("admin");

      const bobMeRes = await fetch(`${srv.baseUrl}/api/me`, {
        headers: { cookie: bobSignIn.cookieHeader },
      });
      expect(bobMeRes.status).toBe(200);
      const bobMe = meResponseSchema.parse(await bobMeRes.json());
      expect(bobMe.role).toBe("admin");
      expect(bobMe.adminCount).toBe(2);

      const metricsTwoAdmins = await (
        await fetch(`http://127.0.0.1:${srv.runtime.metricsPort}/metrics`)
      ).text();
      expect(metricsTwoAdmins).toContain("dopusk_admin_count 2");

      // Self-protection: bob cannot change own role or ban/unban self
      for (const selfPath of [
        `/api/admin/users/${bobUser.id}/grant-admin`,
        `/api/admin/users/${bobUser.id}/revoke-admin`,
        `/api/admin/users/${bobUser.id}/ban`,
        `/api/admin/users/${bobUser.id}/unban`,
      ]) {
        const res = await fetch(`${srv.baseUrl}${selfPath}`, {
          method: "POST",
          headers: {
            cookie: bobSignIn.cookieHeader,
            "content-type": "application/json",
          },
          body: selfPath.endsWith("/ban") ? JSON.stringify({ reason: "self" }) : JSON.stringify({}),
        });
        expect(res.status).toBe(403);
        const envelope = errorEnvelopeSchema.parse(await res.json());
        expect(envelope.code).toBe("forbidden");
        expect(envelope.details).toEqual({ reason: "own_role" });
      }

      // Concurrent race: admin revokes bob while bob revokes admin -> one succeeds (200),
      // loser gets 409 last_admin (if actor resolved before commit) or 403 forbidden (if after)
      const [raceA, raceB] = await Promise.all([
        fetch(`${srv.baseUrl}/api/admin/users/${bobUser.id}/revoke-admin`, {
          method: "POST",
          headers: { cookie: adminSignIn.cookieHeader },
        }),
        fetch(`${srv.baseUrl}/api/admin/users/${adminUser.id}/revoke-admin`, {
          method: "POST",
          headers: { cookie: bobSignIn.cookieHeader },
        }),
      ]);
      const raceStatuses = [raceA.status, raceB.status].sort((a, b) => a - b);
      expect([
        [200, 403],
        [200, 409],
      ]).toContainEqual(raceStatuses);
      const loserRes = raceA.status === 200 ? raceB : raceA;
      const loserEnvelope = errorEnvelopeSchema.parse(await loserRes.json());
      if (loserRes.status === 409) {
        expect(loserEnvelope.code).toBe("conflict");
        expect(loserEnvelope.details).toEqual({ reason: "last_admin" });
      } else {
        expect(loserEnvelope.code).toBe("forbidden");
      }

      const adminRowsAfterRace = await appDb
        .selectFrom("auth_user")
        .select(["id"])
        .where("role", "=", "admin")
        .execute();
      expect(adminRowsAfterRace).toHaveLength(1);
      expect(await countActiveAdmins(appDb, clock)).toBe(1);

      // Ensure firstadmin is the active admin and bob is user
      const activeAdminCookie =
        raceA.status === 200 ? adminSignIn.cookieHeader : bobSignIn.cookieHeader;
      if (raceA.status !== 200) {
        // Restore firstadmin as sole admin for consistent assertions below
        const restoreGrant = await fetch(
          `${srv.baseUrl}/api/admin/users/${adminUser.id}/grant-admin`,
          {
            method: "POST",
            headers: { cookie: activeAdminCookie },
          },
        );
        expect(restoreGrant.status).toBe(200);
        const restoreRevoke = await fetch(
          `${srv.baseUrl}/api/admin/users/${bobUser.id}/revoke-admin`,
          {
            method: "POST",
            headers: { cookie: adminSignIn.cookieHeader },
          },
        );
        expect(restoreRevoke.status).toBe(200);
      }

      // Bob is regular user: next request on bob's session immediately returns 403
      const bobDenied = await fetch(`${srv.baseUrl}/api/admin/users`, {
        headers: { cookie: bobSignIn.cookieHeader },
      });
      expect(bobDenied.status).toBe(403);

      // Metric drops back to 1
      const metricsOneAdmin = await (
        await fetch(`http://127.0.0.1:${srv.runtime.metricsPort}/metrics`)
      ).text();
      expect(metricsOneAdmin).toContain("dopusk_admin_count 1");

      // Ban and unban carol
      const banRes = await fetch(`${srv.baseUrl}/api/admin/users/${carolUser.id}/ban`, {
        method: "POST",
        headers: {
          cookie: adminSignIn.cookieHeader,
          "content-type": "application/json",
        },
        body: JSON.stringify({ reason: "Temporary suspension" }),
      });
      expect(banRes.status).toBe(200);
      const bannedCarol = adminUserSchema.parse(await banRes.json());
      expect(bannedCarol.banned).toBe(true);
      expect(bannedCarol.banReason).toBe("Temporary suspension");

      const carolBlocked = await fetch(`${srv.baseUrl}/api/me`, {
        headers: { cookie: carolSignIn.cookieHeader },
      });
      expect(carolBlocked.status).toBe(401);
      const carolRefused = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        username: "roles-carol",
        password: TEST_USER_PASSWORD,
      });
      expect(carolRefused.callbackStatus).toBe(302);
      const refusedAt = new URL(carolRefused.redirectLocation ?? "", srv.baseUrl);
      expect(refusedAt.searchParams.get("error")).toBe("sign_in_blocked");
      expect(carolRefused.hasSessionCookie).toBe(false);

      const unbanRes = await fetch(`${srv.baseUrl}/api/admin/users/${carolUser.id}/unban`, {
        method: "POST",
        headers: {
          cookie: adminSignIn.cookieHeader,
          "content-type": "application/json",
        },
        body: JSON.stringify({ reason: "Resolved" }),
      });
      expect(unbanRes.status).toBe(200);
      expect(adminUserSchema.parse(await unbanRes.json()).banned).toBe(false);

      // The block ended the old session for good; only a new sign-in restores access.
      const carolStale = await fetch(`${srv.baseUrl}/api/me`, {
        headers: { cookie: carolSignIn.cookieHeader },
      });
      expect(carolStale.status).toBe(401);
      const carolNewSignIn = await signInViaKeycloak({
        appBaseUrl: srv.baseUrl,
        username: "roles-carol",
        password: TEST_USER_PASSWORD,
      });
      const carolRestored = await fetch(`${srv.baseUrl}/api/me`, {
        headers: { cookie: carolNewSignIn.cookieHeader },
      });
      expect(carolRestored.status).toBe(200);

      // List and revoke sessions for carol
      const sessionsRes = await fetch(`${srv.baseUrl}/api/admin/users/${carolUser.id}/sessions`, {
        headers: { cookie: adminSignIn.cookieHeader },
      });
      expect(sessionsRes.status).toBe(200);
      const sessionsBefore = userSessionsResponseSchema.parse(await sessionsRes.json());
      expect(sessionsBefore.items.length).toBeGreaterThanOrEqual(1);

      const revokeRes = await fetch(
        `${srv.baseUrl}/api/admin/users/${carolUser.id}/sessions/revoke`,
        {
          method: "POST",
          headers: { cookie: adminSignIn.cookieHeader },
        },
      );
      expect(revokeRes.status).toBe(200);
      expect(
        revokeSessionsResponseSchema.parse(await revokeRes.json()).revoked,
      ).toBeGreaterThanOrEqual(1);

      const sessionsAfter = userSessionsResponseSchema.parse(
        await (
          await fetch(`${srv.baseUrl}/api/admin/users/${carolUser.id}/sessions`, {
            headers: { cookie: adminSignIn.cookieHeader },
          })
        ).json(),
      );
      expect(sessionsAfter.items).toHaveLength(0);

      const carolLoggedOut = await fetch(`${srv.baseUrl}/api/me`, {
        headers: { cookie: carolNewSignIn.cookieHeader },
      });
      expect(carolLoggedOut.status).toBe(401);

      // All disabled admin plugin paths return 404 (including impersonation)
      for (const disabledPath of DISABLED_ADMIN_PATHS) {
        const res = await fetch(`${srv.baseUrl}/api/auth${disabledPath}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: adminSignIn.cookieHeader,
            origin: srv.baseUrl,
          },
          body: JSON.stringify({ userId: bobUser.id, role: "admin" }),
        });
        expect(res.status).toBe(404);
      }

      // The plugin user list is closed for every role: the panel has its own user routes.
      for (const cookie of [adminSignIn.cookieHeader, bobSignIn.cookieHeader]) {
        const res = await fetch(`${srv.baseUrl}/api/auth/admin/list-users`, {
          headers: { cookie },
        });
        expect(res.status).toBe(404);
      }

      for (const [method, path] of [
        ["GET", "/list-sessions"],
        ["POST", "/revoke-session"],
        ["POST", "/revoke-sessions"],
        ["POST", "/revoke-other-sessions"],
        ["POST", "/admin/list-user-sessions"],
      ]) {
        const res = await fetch(`${srv.baseUrl}/api/auth${path}`, {
          method,
          headers: {
            "content-type": "application/json",
            cookie: adminSignIn.cookieHeader,
            origin: srv.baseUrl,
          },
          ...(method === "POST"
            ? { body: JSON.stringify({ userId: adminUser.id, token: "unused" }) }
            : {}),
        });
        expect(res.status).toBe(404);
      }

      // Admin plugin role permissions are list-reading only: get-user is 403 and mutating/impersonate permissions are false
      const pluginGetUser = await fetch(
        `${srv.baseUrl}/api/auth/admin/get-user?id=${encodeURIComponent(bobUser.id)}`,
        {
          headers: { cookie: adminSignIn.cookieHeader },
        },
      );
      expect(pluginGetUser.status).toBe(403);

      const mutatingPermCheck = await fetch(`${srv.baseUrl}/api/auth/admin/has-permission`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: adminSignIn.cookieHeader,
          origin: srv.baseUrl,
        },
        body: JSON.stringify({
          permissions: {
            user: ["set-role", "ban", "impersonate", "create", "delete"],
            session: ["revoke"],
          },
        }),
      });
      expect(mutatingPermCheck.status).toBe(200);
      expect(
        ((await mutatingPermCheck.json()) as { error: unknown; success: boolean }).success,
      ).toBe(false);

      const listPermCheck = await fetch(`${srv.baseUrl}/api/auth/admin/has-permission`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: adminSignIn.cookieHeader,
          origin: srv.baseUrl,
        },
        body: JSON.stringify({
          permissions: {
            user: ["list"],
            session: ["list"],
          },
        }),
      });
      expect(listPermCheck.status).toBe(200);
      expect(((await listPermCheck.json()) as { error: unknown; success: boolean }).success).toBe(
        true,
      );

      // Verify role/ban/session audit events were persisted
      const auditActions = await appDb
        .selectFrom("audit_event")
        .select(["action"])
        .where("action", "in", [
          "role.granted",
          "role.revoked",
          "user.blocked",
          "user.unblocked",
          "user.sessions_revoked",
        ])
        .execute();
      const actionSet = new Set(auditActions.map((a) => a.action));
      expect(actionSet.has("role.granted")).toBe(true);
      expect(actionSet.has("role.revoked")).toBe(true);
      expect(actionSet.has("user.blocked")).toBe(true);
      expect(actionSet.has("user.unblocked")).toBe(true);
      expect(actionSet.has("user.sessions_revoked")).toBe(true);

      const roleNotifs = await appDb
        .selectFrom("notification")
        .select(["event", "channel", "payload"])
        .where("event", "in", ["role.granted", "role.removed"])
        .execute();
      expect(roleNotifs.some((n) => n.event === "role.granted" && n.channel === "admins")).toBe(
        true,
      );
      expect(roleNotifs.some((n) => n.event === "role.removed" && n.channel === "admins")).toBe(
        true,
      );

      const notifyJobs = await sql<{ count: string }>`
        SELECT count(*)::text AS count FROM pgboss.job WHERE name = 'notify'
      `.execute(ownerDb);
      expect(Number(notifyJobs.rows[0]?.count)).toBeGreaterThanOrEqual(3);
    } finally {
      await srv.stop();
    }
  }, 60_000);
});
