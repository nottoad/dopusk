import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { type KeycloakFixture, startKeycloakFixture } from "@dopusk/connector-keycloak/testing";
import { type AuditEvent, auditListResponseSchema, errorEnvelopeSchema } from "@dopusk/contract";
import { type Actor, AUDIT_ACTION, AUDIT_OBJECT_TYPE, auditedTransaction } from "@dopusk/core";
import { type DopuskDatabase, syncTargetSystems } from "@dopusk/db";
import { initObservability, type ObservabilityRuntime } from "@dopusk/observability";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { createApiAuth, createApp } from "../src/index";
import { createTestApp, startHttpTestApp } from "./app";
import { createIdleBoss } from "./boss";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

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
  correlationId?: string;
  userAgent?: string;
}): Promise<{ cookieHeader: string; hasSessionCookie: boolean }> {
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

  const callbackHeaders: Record<string, string> = {
    cookie: appJar.header(),
  };
  if (opts.correlationId) {
    callbackHeaders["x-correlation-id"] = opts.correlationId;
  }
  if (opts.userAgent) {
    callbackHeaders["user-agent"] = opts.userAgent;
  }

  const callbackRes = await fetch(callbackUrl, {
    method: "GET",
    headers: callbackHeaders,
    redirect: "manual",
  });
  appJar.updateFromResponse(callbackRes);

  return {
    cookieHeader: appJar.header(),
    hasSessionCookie: appJar.has("better-auth.session_token"),
  };
}

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "test-session-secret-32-bytes-minimum",
  DOPUSK_OIDC_CLIENT_SECRET: "test-oidc-secret-value",
};

function makeTestConfig(): AppConfig {
  return loadConfig(TEST_ENV, {
    profile: "api",
    yaml: "auth: { providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }] }",
  });
}

describe("GET /api/audit and admin sign-in audit event", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let kc: KeycloakFixture;
  let activeRuntime: ObservabilityRuntime | undefined;

  const userPassword = "test-audit-password";
  const sessionSecret = "test-session-secret-32-bytes-minimum";

  beforeAll(async () => {
    [testDb, kc] = await Promise.all([createTestDatabase(), startKeycloakFixture()]);
    db = testDb.appDb;

    for (const user of [
      {
        username: "audituser",
        email: "audituser@example.com",
        firstName: "Audit",
        lastName: "User",
      },
      {
        username: "auditadmin",
        email: "auditadmin@example.com",
        firstName: "Audit",
        lastName: "Admin",
      },
    ]) {
      await kc.adminApi.expectOk("/users", {
        method: "POST",
        body: JSON.stringify({
          username: user.username,
          email: user.email,
          emailVerified: true,
          enabled: true,
          firstName: user.firstName,
          lastName: user.lastName,
          credentials: [{ type: "password", value: userPassword, temporary: false }],
        }),
      });
    }
  }, 180_000);

  afterEach(async () => {
    await activeRuntime?.shutdown();
    activeRuntime = undefined;
  });

  afterAll(async () => {
    await kc?.stop();
    await testDb?.stop();
  }, 60_000);

  it("enforces admin-only access (rejecting regular users and catalog owners) and supports filters and stable cursor pagination", async () => {
    const ownerPerson = await db
      .insertInto("person")
      .values({
        login: "owner.person",
        full_name: "Owner Person",
        email: "owner.person@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const regularPerson = await db
      .insertInto("person")
      .values({
        login: "regular.person",
        full_name: "Regular Person",
        email: "regular.person@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const adminPerson = await db
      .insertInto("person")
      .values({
        login: "admin.person",
        full_name: "Admin Person",
        email: "admin.person@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const system = await db
      .insertInto("target_system")
      .values({
        code: "audit-sys",
        name: "Audit System",
        connector_type: "keycloak",
        mark: 0,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const entitlement = await db
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: "audit-group",
        name: "Audit Group",
        external_ref: JSON.stringify({ object: "/audit-group" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("system_owner")
      .values({ system_id: system.id, person_id: ownerPerson.id })
      .execute();
    await db
      .insertInto("entitlement_owner")
      .values({ entitlement_id: entitlement.id, person_id: ownerPerson.id })
      .execute();

    const regularActor: Actor = {
      kind: "user",
      userId: "u-regular",
      personId: Number(regularPerson.id),
      login: "regular.person",
      role: "user",
      locale: "en",
    };
    const ownerActor: Actor = {
      kind: "user",
      userId: "u-owner",
      personId: Number(ownerPerson.id),
      login: "owner.person",
      role: "user",
      locale: "en",
    };
    const adminActor: Actor = {
      kind: "user",
      userId: "u-admin",
      personId: Number(adminPerson.id),
      login: "admin.person",
      role: "admin",
      locale: "en",
    };

    const corrGroupA = "aaaaaaaa-1111-4111-8111-111111111111";
    const corrGroupB = "bbbbbbbb-2222-4222-8222-222222222222";
    const systemActor: Actor = { kind: "system", login: "system" };
    const agentActor: Actor = { kind: "agent", agentId: "mcp-1", login: "mcp.helper" };

    // Insert 7 events across different timestamps, including 3 sharing the exact same occurred_at
    const seedEvents: Array<{
      at: string;
      actor: Actor;
      action: (typeof AUDIT_ACTION)[keyof typeof AUDIT_ACTION];
      objectType: (typeof AUDIT_OBJECT_TYPE)[keyof typeof AUDIT_OBJECT_TYPE];
      objectId: number;
      correlationId: string;
      details: Record<string, unknown>;
    }> = [
      {
        at: "2026-11-20T09:00:00.000Z",
        actor: regularActor,
        action: AUDIT_ACTION.REQUEST_SENT,
        objectType: AUDIT_OBJECT_TYPE.REQUEST,
        objectId: 10,
        correlationId: corrGroupA,
        details: { itemsCount: 1 },
      },
      {
        at: "2026-11-21T12:00:00.000Z",
        actor: ownerActor,
        action: AUDIT_ACTION.DECISION_RECORDED,
        objectType: AUDIT_OBJECT_TYPE.REQUEST_ITEM,
        objectId: 20,
        correlationId: corrGroupA,
        details: { decision: "approved" },
      },
      {
        at: "2026-11-22T15:30:00.000Z",
        actor: systemActor,
        action: AUDIT_ACTION.GRANT_ACTIVATED,
        objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
        objectId: 30,
        correlationId: corrGroupA,
        details: { system: "audit-sys" },
      },
      {
        at: "2026-11-23T10:00:00.000Z",
        actor: adminActor,
        action: AUDIT_ACTION.GRANT_REVOKED,
        objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
        objectId: 30,
        correlationId: corrGroupB,
        details: { reason: "manual", comment: "Access no longer required" },
      },
      {
        at: "2026-11-23T10:00:00.000Z",
        actor: agentActor,
        action: AUDIT_ACTION.CATALOG_CHANGED,
        objectType: AUDIT_OBJECT_TYPE.ENTITLEMENT,
        objectId: 40,
        correlationId: corrGroupB,
        details: { before: { name: "A" }, after: { name: "B" } },
      },
      {
        at: "2026-11-23T10:00:00.000Z",
        actor: systemActor,
        action: AUDIT_ACTION.DRIFT_RESOLVED,
        objectType: AUDIT_OBJECT_TYPE.DRIFT_EVENT,
        objectId: 50,
        correlationId: corrGroupB,
        details: { reason: "extra" },
      },
      {
        at: "2026-11-24T18:45:00.000Z",
        actor: adminActor,
        action: AUDIT_ACTION.ROLE_GRANTED,
        objectType: AUDIT_OBJECT_TYPE.PERSON,
        objectId: 60,
        correlationId: "cccccccc-3333-4333-8333-333333333333",
        details: { before: { role: "user" }, after: { role: "admin" } },
      },
    ];

    const insertedIds: number[] = [];
    for (const item of seedEvents) {
      const eventId = await auditedTransaction(
        db,
        {
          actor: item.actor,
          clock: new ManualClock(item.at),
          correlationId: item.correlationId,
        },
        async ({ audit: record }) => {
          const receipt = await record({
            action: item.action,
            objectType: item.objectType,
            objectId: item.objectId,
            details: item.details,
          });
          return { result: receipt.event.id, audit: receipt };
        },
      );
      insertedIds.push(eventId);
    }

    let currentActor: Actor | null = null;
    const app = createTestApp({
      boss: createIdleBoss(),
      config: makeTestConfig(),
      db,
      resolveActor: async () => currentActor,
    });

    // Unauthenticated -> 401
    const unauthRes = await app.handle(new Request("http://localhost/api/audit"));
    expect(unauthRes.status).toBe(401);
    expect(errorEnvelopeSchema.parse(await unauthRes.json()).code).toBe("unauthenticated");

    // Regular user -> 403 forbidden
    currentActor = regularActor;
    const userRes = await app.handle(new Request("http://localhost/api/audit"));
    expect(userRes.status).toBe(403);
    expect(errorEnvelopeSchema.parse(await userRes.json()).code).toBe("forbidden");

    // System & entitlement owner (not admin) -> 403 forbidden
    currentActor = ownerActor;
    const ownerRes = await app.handle(new Request("http://localhost/api/audit"));
    expect(ownerRes.status).toBe(403);
    expect(errorEnvelopeSchema.parse(await ownerRes.json()).code).toBe("forbidden");

    // Admin -> 200 and paginated descending chronological order without skips or duplicates
    currentActor = adminActor;
    const collected: AuditEvent[] = [];
    let cursor: string | null = null;
    for (let pageIdx = 0; pageIdx < 10; pageIdx += 1) {
      const url = new URL("http://localhost/api/audit");
      url.searchParams.set("limit", "2");
      if (cursor) url.searchParams.set("cursor", cursor);

      const res = await app.handle(new Request(url));
      expect(res.status).toBe(200);
      const parsed = auditListResponseSchema.parse(await res.json());
      collected.push(...parsed.items);
      cursor = parsed.nextCursor;
      if (!cursor) break;
    }

    expect(cursor).toBeNull();
    expect(collected.map((e) => e.id)).toEqual([...insertedIds].reverse());
    expect(new Set(collected.map((e) => e.id)).size).toBe(insertedIds.length);

    // Filter by correlationId with cursor pagination
    const corrPage1 = auditListResponseSchema.parse(
      await (
        await app.handle(
          new Request(`http://localhost/api/audit?correlationId=${corrGroupB}&limit=2`),
        )
      ).json(),
    );
    expect(corrPage1.items).toHaveLength(2);
    expect(corrPage1.nextCursor).not.toBeNull();

    const corrPage2 = auditListResponseSchema.parse(
      await (
        await app.handle(
          new Request(
            `http://localhost/api/audit?correlationId=${corrGroupB}&limit=2&cursor=${encodeURIComponent(corrPage1.nextCursor ?? "")}`,
          ),
        )
      ).json(),
    );
    expect(corrPage2.items).toHaveLength(1);
    expect(corrPage2.nextCursor).toBeNull();
    expect([...corrPage1.items, ...corrPage2.items].map((e) => e.id)).toEqual(
      [insertedIds[5], insertedIds[4], insertedIds[3]].filter((x): x is number => x !== undefined),
    );

    // Filter by date range (date-only inclusive)
    const rangeRes = auditListResponseSchema.parse(
      await (
        await app.handle(new Request("http://localhost/api/audit?from=2026-11-21&to=2026-11-22"))
      ).json(),
    );
    expect(rangeRes.items.map((e) => e.id)).toEqual(
      [insertedIds[2], insertedIds[1]].filter((x): x is number => x !== undefined),
    );

    // Filter by actor, actorKind, action, objectType, objectId
    const byActorRes = auditListResponseSchema.parse(
      await (await app.handle(new Request("http://localhost/api/audit?actor=admin.person"))).json(),
    );
    expect(byActorRes.items.map((e) => e.id)).toEqual(
      [insertedIds[6], insertedIds[3]].filter((x): x is number => x !== undefined),
    );

    const byKindRes = auditListResponseSchema.parse(
      await (await app.handle(new Request("http://localhost/api/audit?actorKind=agent"))).json(),
    );
    expect(byKindRes.items.map((e) => e.id)).toEqual(
      [insertedIds[4]].filter((x): x is number => x !== undefined),
    );

    const byObjectRes = auditListResponseSchema.parse(
      await (
        await app.handle(
          new Request("http://localhost/api/audit?objectType=access_grant&objectId=30"),
        )
      ).json(),
    );
    expect(byObjectRes.items.map((e) => e.id)).toEqual(
      [insertedIds[3], insertedIds[2]].filter((x): x is number => x !== undefined),
    );

    const byActionRes = auditListResponseSchema.parse(
      await (
        await app.handle(
          new Request(`http://localhost/api/audit?action=${AUDIT_ACTION.GRANT_REVOKED}`),
        )
      ).json(),
    );
    expect(byActionRes.items).toHaveLength(1);
    expect(byActionRes.items[0]?.details).toEqual({
      reason: "manual",
      comment: "Access no longer required",
    });

    // Invalid cursor -> 422 validation
    const badCursorRes = await app.handle(
      new Request("http://localhost/api/audit?cursor=not-valid-base64-json"),
    );
    expect(badCursorRes.status).toBe(422);
    expect(errorEnvelopeSchema.parse(await badCursorRes.json()).code).toBe("validation");

    // Cursors that pass JSON decoding but fail PostgreSQL timestamp/bigint parsing -> 422 validation
    const badTimestampCursor = Buffer.from(
      JSON.stringify({ occurredAt: "1", id: "1" }),
      "utf8",
    ).toString("base64url");
    const badTimestampCursorRes = await app.handle(
      new Request(`http://localhost/api/audit?cursor=${badTimestampCursor}`),
    );
    expect(badTimestampCursorRes.status).toBe(422);
    expect(errorEnvelopeSchema.parse(await badTimestampCursorRes.json()).code).toBe("validation");

    const overflowIdCursor = Buffer.from(
      JSON.stringify({ occurredAt: "2026-01-01T00:00:00Z", id: "99999999999999999999" }),
      "utf8",
    ).toString("base64url");
    const overflowIdCursorRes = await app.handle(
      new Request(`http://localhost/api/audit?cursor=${overflowIdCursor}`),
    );
    expect(overflowIdCursorRes.status).toBe(422);
    expect(errorEnvelopeSchema.parse(await overflowIdCursorRes.json()).code).toBe("validation");

    // NUL byte in actor filter -> 422 validation (not PostgreSQL 500)
    const nulActorRes = await app.handle(new Request("http://localhost/api/audit?actor=%00"));
    expect(nulActorRes.status).toBe(422);
    expect(errorEnvelopeSchema.parse(await nulActorRes.json()).code).toBe("validation");
  });

  it("records an audit event and LogTape log line on admin OIDC sign-in without leaking secrets or tokens", async () => {
    const clock = new ManualClock("2026-11-29T11:00:00.000Z");
    const lines: string[] = [];
    const { baseUrl, stop } = await startHttpTestApp(async (baseUrl) => {
      const config = loadConfig(
        {
          DOPUSK_ENV: "test",
          DOPUSK_APP_BASE_URL: baseUrl,
          DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
          DOPUSK_DATABASE_URL: testDb.appUrl,
          DOPUSK_AUTH_SECRET: sessionSecret,
          DOPUSK_OIDC_CLIENT_SECRET: kc.signInClient.clientSecret,
        },
        {
          profile: "api",
          yaml: [
            `auth: { providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: ${kc.baseUrl}/realms/${kc.realm}, clientId: ${kc.signInClient.clientId}, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET, system: keycloak }] }`,
            "systems:",
            "  - code: keycloak",
            "    name: Keycloak",
            "    type: keycloak",
          ].join("\n"),
        },
      );

      await syncTargetSystems(testDb.ownerDb, config.systems);
      await testDb.ownerDb
        .insertInto("setting")
        .values({
          key: "registration",
          value: JSON.stringify({ mode: "domain", allowedDomains: ["example.com"] }),
          revision: 1,
          updated_at: clock.now(),
        })
        .execute();

      activeRuntime = await initObservability({
        component: "api",
        config,
        metricsHost: "127.0.0.1",
        metricsPort: 0,
        writeLogLine: (line) => lines.push(line),
      });

      const auth = createApiAuth({ config, db, clock, logger: activeRuntime.logger });
      const app = createApp({
        boss: createIdleBoss(),
        config,
        db,
        clock,
        auth,
        observability: activeRuntime,
      });
      return { app };
    });

    try {
      // Regular user signs in: must NOT produce admin.sign_in audit event
      const userCorrelationId = "44444444-5555-4666-8777-888888888888";
      const regularSignIn = await signInViaKeycloak({
        appBaseUrl: baseUrl,
        username: "audituser",
        password: userPassword,
        correlationId: userCorrelationId,
      });
      expect(regularSignIn.hasSessionCookie).toBe(true);

      const userSignInEvents = await db
        .selectFrom("audit_event")
        .selectAll()
        .where("correlation_id", "=", userCorrelationId)
        .execute();
      expect(userSignInEvents).toHaveLength(0);

      // Seed admin user's initial sign-in, promote to admin, then sign in again
      const firstAdminLogin = await signInViaKeycloak({
        appBaseUrl: baseUrl,
        username: "auditadmin",
        password: userPassword,
      });
      expect(firstAdminLogin.hasSessionCookie).toBe(true);

      const adminUserRow = await db
        .selectFrom("auth_user")
        .select(["id", "person_id"])
        .where("email", "=", "auditadmin@example.com")
        .executeTakeFirstOrThrow();

      await testDb.ownerDb
        .updateTable("auth_user")
        .set({ role: "admin" })
        .where("id", "=", adminUserRow.id)
        .execute();

      const adminCorrelationId = "55555555-6666-4777-8888-999999999999";
      const adminSignIn = await signInViaKeycloak({
        appBaseUrl: baseUrl,
        username: "auditadmin",
        password: userPassword,
        correlationId: adminCorrelationId,
        userAgent: "Mozilla/5.0 Basic Browser/1.0",
      });
      expect(adminSignIn.hasSessionCookie).toBe(true);

      // Query /api/audit using the signed-in admin's session cookie
      const auditApiRes = await fetch(
        `${baseUrl}/api/audit?action=${AUDIT_ACTION.ADMIN_SIGNED_IN}&correlationId=${adminCorrelationId}`,
        { headers: { cookie: adminSignIn.cookieHeader } },
      );
      expect(auditApiRes.status).toBe(200);
      const parsed = auditListResponseSchema.parse(await auditApiRes.json());
      expect(parsed.items).toHaveLength(1);

      const event = parsed.items[0];
      expect(event?.actorKind).toBe("user");
      expect(event?.actorId).toBe(Number(adminUserRow.person_id));
      expect(event?.actorLogin).toBe("auditadmin");
      expect(event?.action).toBe(AUDIT_ACTION.ADMIN_SIGNED_IN);
      expect(event?.objectType).toBe(AUDIT_OBJECT_TYPE.AUTH_USER);
      expect(event?.correlationId).toBe(adminCorrelationId);
      expect(event?.details).toMatchObject({ userId: adminUserRow.id });

      const serializedEvent = JSON.stringify(event);
      expect(serializedEvent).not.toContain(sessionSecret);
      expect(serializedEvent).not.toContain(kc.signInClient.clientSecret);
      expect(serializedEvent).not.toContain("token");

      // Verify LogTape duplicate with matching correlation_id
      const auditLogLine = lines
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .find(
          (entry) =>
            entry.category === "dopusk.audit" && entry.correlation_id === adminCorrelationId,
        );
      expect(auditLogLine).toBeDefined();
      expect(auditLogLine?.action).toBe(AUDIT_ACTION.ADMIN_SIGNED_IN);
      expect(auditLogLine?.actor).toMatchObject({
        kind: "user",
        id: Number(adminUserRow.person_id),
        login: "auditadmin",
      });
    } finally {
      await stop();
    }
  }, 60_000);
});
