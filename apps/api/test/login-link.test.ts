import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { errorEnvelopeSchema, meResponseSchema } from "@dopusk/contract";
import { AUDIT_ACTION, issueAdminLoginLink } from "@dopusk/core";
import { type DopuskDatabase, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import {
  extractClientIp,
  isTrustedProxyIp,
  normalizeIpAddress,
  toRateLimitIpKey,
} from "../src/http/client-ip";
import { createSlidingWindowRateLimiter } from "../src/http/rate-limit";
import { createApiAuth, createApp } from "../src/index";
import { createIdleBoss } from "./boss";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const APP_ORIGIN = "https://dopusk.example.com";

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: APP_ORIGIN,
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "api-login-link-test-session-secret-32b",
  DOPUSK_OIDC_CLIENT_SECRET: "api-login-link-test-oidc-secret",
};

const TEST_YAML = `
env: test
app:
  baseUrl: ${APP_ORIGIN}
auth:
  providers:
    - id: keycloak
      name: Keycloak
      type: oidc
      issuer: https://idp.example.com/realms/main
      clientId: dopusk-web
      clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET
`;

function extractCookiePair(setCookie: string): string {
  return setCookie.split(";")[0]?.trim() ?? "";
}

describe("POST /api/auth/login-link", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let config: AppConfig;
  // Start near wall time because Better Auth validates auth_session.expires_at against real time.
  const clock = new ManualClock(new Date());

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);
    config = loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML, warn: () => {} });

    const person = await db
      .insertInto("person")
      .values({
        login: "api.admin",
        full_name: "API Admin",
        email: "api.admin@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("auth_user")
      .values({
        id: "au-api-admin",
        name: "API Admin",
        email: "api.admin@example.com",
        email_verified: true,
        role: "admin",
        banned: false,
        person_id: person.id,
        locale: "en",
      })
      .execute();
  }, 120_000);

  afterAll(async () => {
    await testDb?.stop();
  }, 60_000);

  function buildApp(rateLimit?: { maxAttempts?: number; windowMs?: number; maxKeys?: number }) {
    const auth = createApiAuth({ config, db, clock });
    return createApp({
      config,
      db,
      clock,
      boss: createIdleBoss(),
      auth,
      staticDir: join(tmpdir(), "dopusk-nonexistent-dist"),
      loginLinkRateLimit: rateLimit,
    });
  }

  it("exchanges a valid one-time token for a real Better Auth session cookie usable on /api/me and /api/admin/users", async () => {
    const app = buildApp();
    const issued = await issueAdminLoginLink(db, {
      target: "api.admin@example.com",
      ttlMinutes: 10,
      clock,
    });

    const redeemRes = await app.handle(
      new Request(`${APP_ORIGIN}/api/auth/login-link`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: APP_ORIGIN,
          "sec-fetch-site": "same-origin",
          "x-forwarded-for": "203.0.113.10",
        },
        body: JSON.stringify({ token: issued.token }),
      }),
    );

    expect(redeemRes.status).toBe(200);
    expect(redeemRes.headers.get("cache-control")).toBe("no-store");
    expect(await redeemRes.json()).toEqual({ ok: true });

    const setCookie = redeemRes.headers.get("set-cookie");
    expect(setCookie).toBeTruthy();
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Lax");

    const cookieHeader = extractCookiePair(setCookie ?? "");

    // Cookie authenticates /api/me through Better Auth's auth.api.getSession
    const meRes = await app.handle(
      new Request(`${APP_ORIGIN}/api/me`, {
        headers: { cookie: cookieHeader },
      }),
    );
    expect(meRes.status).toBe(200);
    const me = meResponseSchema.parse(await meRes.json());
    expect(me.email).toBe("api.admin@example.com");
    expect(me.role).toBe("admin");
    expect(me.person.login).toBe("api.admin");

    // Cookie also grants access to admin endpoints
    const usersRes = await app.handle(
      new Request(`${APP_ORIGIN}/api/admin/users`, {
        headers: { cookie: cookieHeader },
      }),
    );
    expect(usersRes.status).toBe(200);

    // Reusing the same token fails with 401 login_link_invalid and sets no cookie
    const replayRes = await app.handle(
      new Request(`${APP_ORIGIN}/api/auth/login-link`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: APP_ORIGIN,
          "sec-fetch-site": "same-origin",
          "x-forwarded-for": "203.0.113.10",
        },
        body: JSON.stringify({ token: issued.token }),
      }),
    );
    expect(replayRes.status).toBe(401);
    expect(replayRes.headers.get("set-cookie")).toBeNull();
    expect(replayRes.headers.get("cache-control")).toBe("no-store");
    expect(errorEnvelopeSchema.parse(await replayRes.json())).toMatchObject({
      code: "unauthenticated",
      details: { reason: "login_link_invalid" },
    });

    // Audit records issuance, redemption, and replay failure without leaking the plaintext token
    const audits = await db
      .selectFrom("audit_event")
      .select(["action", "details"])
      .where("action", "in", [
        AUDIT_ACTION.ADMIN_LOGIN_LINK_ISSUED,
        AUDIT_ACTION.ADMIN_LOGIN_LINK_USED,
        AUDIT_ACTION.ADMIN_LOGIN_LINK_FAILED,
      ])
      .execute();
    expect(JSON.stringify(audits)).not.toContain(issued.token);
  });

  it("refuses cross-origin requests and rate-limits repeated attempts", async () => {
    const app = buildApp({ maxAttempts: 2, windowMs: 60_000 });

    // Cross-origin POST is rejected before redemption
    const corsRes = await app.handle(
      new Request(`${APP_ORIGIN}/api/auth/login-link`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://evil.example.org",
          "sec-fetch-site": "cross-site",
        },
        body: JSON.stringify({ token: "dpsk_ll_invalid" }),
      }),
    );
    expect(corsRes.status).toBe(403);
    expect(errorEnvelopeSchema.parse(await corsRes.json())).toMatchObject({
      code: "forbidden",
      details: { reason: "cross_origin_request" },
    });

    // Two bad attempts hit 401; third attempt hits 429 rate_limited
    const req = () =>
      app.handle(
        new Request(`${APP_ORIGIN}/api/auth/login-link`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: APP_ORIGIN,
            "sec-fetch-site": "same-origin",
            "x-forwarded-for": "203.0.113.55",
          },
          body: JSON.stringify({ token: "not-a-valid-token" }),
        }),
      );

    expect((await req()).status).toBe(401);
    expect((await req()).status).toBe(401);
    const limitedRes = await req();
    expect(limitedRes.status).toBe(429);
    expect(limitedRes.headers.get("retry-after")).toBeTruthy();
    expect(limitedRes.headers.get("cache-control")).toBe("no-store");
    expect(errorEnvelopeSchema.parse(await limitedRes.json())).toMatchObject({
      code: "forbidden",
      details: { reason: "rate_limited" },
    });

    // Advancing clock beyond window clears the rate limit
    clock.advanceBy(61_000);
    expect((await req()).status).toBe(401);
  });

  it("canonicalizes client IPs, resists X-Forwarded-For spoofing, normalizes IPv6 to /64, and uses requestIP fallback", async () => {
    // Unit checks on IP parsing, canonicalization, proxy trust, and /64 bucketing
    expect(normalizeIpAddress("....")).toBeUndefined();
    expect(normalizeIpAddress("dead:beef")).toBeUndefined();
    expect(normalizeIpAddress("256.0.0.1")).toBeUndefined();
    expect(normalizeIpAddress("::ffff:203.0.113.10")).toBe("203.0.113.10");
    expect(normalizeIpAddress("::ffff:cb00:710a")).toBe("203.0.113.10");
    expect(normalizeIpAddress("2001:DB8:0:0:0:0:0:1")).toBe("2001:db8::1");
    expect(toRateLimitIpKey("2001:DB8::1")).toBe("2001:db8::/64");
    expect(toRateLimitIpKey("2001:db8:0:0:0:0:0:99")).toBe("2001:db8::/64");
    expect(toRateLimitIpKey("::ffff:203.0.113.10")).toBe("203.0.113.10");

    // Behind a trusted proxy, take the rightmost X-Forwarded-For IP (ignore client-spoofed leftmost)
    expect(isTrustedProxyIp("127.0.0.1")).toBe(true);
    expect(isTrustedProxyIp("::1")).toBe(true);
    expect(isTrustedProxyIp("fd00::1")).toBe(true);
    expect(isTrustedProxyIp("fe80::1")).toBe(true);
    expect(isTrustedProxyIp("198.51.100.99")).toBe(false);

    const proxiedReq = new Request(`${APP_ORIGIN}/api/auth/login-link`, {
      headers: { "x-forwarded-for": "198.51.100.1, 203.0.113.77" },
    });
    expect(extractClientIp(proxiedReq, "127.0.0.1", [])).toBe("203.0.113.77");
    expect(extractClientIp(proxiedReq, "fd00::1", [])).toBe("203.0.113.77");

    // Direct connection from a non-proxy public IP must ignore spoofed proxy headers completely
    expect(extractClientIp(proxiedReq, "198.51.100.99", [])).toBe("198.51.100.99");

    // Invalid rightmost X-Forwarded-For falls back to valid X-Real-IP or socket IP, never leftmost
    const malformedXffReq = new Request(`${APP_ORIGIN}/api/auth/login-link`, {
      headers: { "x-forwarded-for": "198.51.100.1, ...." },
    });
    expect(extractClientIp(malformedXffReq, "127.0.0.1", [])).toBe("127.0.0.1");
    expect(extractClientIp(malformedXffReq, undefined, [])).toBeUndefined();

    // HTTP verification: varying leftmost X-Forwarded-For cannot bypass rate limit
    const app = buildApp({ maxAttempts: 2, windowMs: 60_000 });
    const postWithHeaders = (headers: Record<string, string>, remoteAddress?: string) =>
      app.handle(
        new Request(`${APP_ORIGIN}/api/auth/login-link`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: APP_ORIGIN,
            "sec-fetch-site": "same-origin",
            ...headers,
          },
          body: JSON.stringify({ token: "not-a-valid-token" }),
        }),
        remoteAddress ? { requestIP: () => ({ address: remoteAddress }) } : undefined,
      );

    expect(
      (await postWithHeaders({ "x-forwarded-for": "198.51.100.1, 203.0.113.88" }, "127.0.0.1"))
        .status,
    ).toBe(401);
    expect(
      (await postWithHeaders({ "x-forwarded-for": "198.51.100.2, 203.0.113.88" }, "127.0.0.1"))
        .status,
    ).toBe(401);
    expect(
      (await postWithHeaders({ "x-forwarded-for": "198.51.100.3, 203.0.113.88" }, "127.0.0.1"))
        .status,
    ).toBe(429);

    // Equivalent IPv6 spellings and addresses in the same /64 share one rate-limit bucket
    expect((await postWithHeaders({ "x-forwarded-for": "2001:db8::1" })).status).toBe(401);
    expect((await postWithHeaders({ "x-forwarded-for": "2001:DB8:0:0:0:0:0:1" })).status).toBe(401);
    expect((await postWithHeaders({ "x-forwarded-for": "2001:db8::abcd" })).status).toBe(429);

    // Direct socket fallback isolates clients without proxy headers instead of sharing "unknown"
    expect((await postWithHeaders({}, "198.51.100.10")).status).toBe(401);
    expect((await postWithHeaders({}, "198.51.100.10")).status).toBe(401);
    expect((await postWithHeaders({}, "198.51.100.10")).status).toBe(429);
    expect((await postWithHeaders({}, "198.51.100.11")).status).toBe(401);

    // Real Bun.serve requestIP(request) records socket IP when no proxy headers are sent
    const liveAuth = createApiAuth({ config, db, clock });
    const liveApp = createApp({
      config,
      db,
      clock,
      boss: createIdleBoss(),
      auth: liveAuth,
      hostname: "127.0.0.1",
      port: 0,
      staticDir: join(tmpdir(), "dopusk-nonexistent-dist"),
    });
    await liveApp.start();
    try {
      const issued = await issueAdminLoginLink(db, {
        target: "api.admin@example.com",
        ttlMinutes: 10,
        clock,
      });
      const res = await fetch(`http://127.0.0.1:${liveApp.port}/api/auth/login-link`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: APP_ORIGIN,
          "sec-fetch-site": "same-origin",
        },
        body: JSON.stringify({ token: issued.token }),
      });
      expect(res.status).toBe(200);
      const latestSession = await db
        .selectFrom("auth_session")
        .select("ip_address")
        .where("user_id", "=", "au-api-admin")
        .orderBy("created_at", "desc")
        .executeTakeFirstOrThrow();
      expect(latestSession.ip_address).toBe("127.0.0.1");
    } finally {
      await liveApp.stop();
    }
  });

  it("refuses a cross-origin form POST to the trailing-slash path and leaves the token unused", async () => {
    const app = buildApp();
    const issued = await issueAdminLoginLink(db, {
      target: "api.admin@example.com",
      ttlMinutes: 10,
      clock,
    });
    // The router matches the route with and without a trailing slash; a form POST needs no preflight
    const url = `${APP_ORIGIN}/api/auth/login-link/`;

    const crossOriginRes = await app.handle(
      new Request(url, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          origin: "https://evil.example.org",
          "sec-fetch-site": "cross-site",
        },
        body: new URLSearchParams({ token: issued.token }).toString(),
      }),
    );
    expect(crossOriginRes.status).toBe(403);
    expect(crossOriginRes.headers.get("set-cookie")).toBeNull();
    expect(errorEnvelopeSchema.parse(await crossOriginRes.json())).toMatchObject({
      code: "forbidden",
      details: { reason: "cross_origin_request" },
    });

    // The refused attempt spent nothing: the same URL still redeems the token for the app origin
    const redeemRes = await app.handle(
      new Request(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: APP_ORIGIN,
          "sec-fetch-site": "same-origin",
        },
        body: JSON.stringify({ token: issued.token }),
      }),
    );
    expect(redeemRes.status).toBe(200);
    expect(redeemRes.headers.get("set-cookie")).toContain("SameSite=Lax");
  });

  it("prevents active throttled buckets from being evicted when maxKeys fills", () => {
    const limiterClock = new ManualClock("2026-12-08T12:00:00.000Z");
    const limiter = createSlidingWindowRateLimiter(limiterClock, {
      maxAttempts: 2,
      windowMs: 60_000,
      maxKeys: 3,
    });

    // Block attacker A
    expect(limiter.check("203.0.113.1")).toEqual({ allowed: true });
    expect(limiter.check("203.0.113.1")).toEqual({ allowed: true });
    expect(limiter.check("203.0.113.1").allowed).toBe(false);

    // Flood single-attempt keys beyond maxKeys: unblocked keys are evicted, A stays blocked
    for (let i = 2; i <= 10; i += 1) {
      expect(limiter.check(`203.0.113.${i}`)).toEqual({ allowed: true });
    }
    expect(limiter.check("203.0.113.1").allowed).toBe(false);

    // When every slot is actively blocked, new keys fail closed without evicting active blocks
    const fullLimiter = createSlidingWindowRateLimiter(limiterClock, {
      maxAttempts: 1,
      windowMs: 60_000,
      maxKeys: 2,
    });
    expect(fullLimiter.check("198.51.100.1")).toEqual({ allowed: true });
    expect(fullLimiter.check("198.51.100.2")).toEqual({ allowed: true });
    expect(fullLimiter.check("198.51.100.3").allowed).toBe(false);
    expect(fullLimiter.check("198.51.100.1").allowed).toBe(false);

    // Advancing past the window expires the blocked entries and restores capacity
    limiterClock.advanceBy(61_000);
    expect(fullLimiter.check("198.51.100.3")).toEqual({ allowed: true });
  });
});
