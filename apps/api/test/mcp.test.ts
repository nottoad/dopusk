import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AppConfig, loadConfig } from "@dopusk/config";
import {
  type AgentScope,
  grantsMineResponseSchema,
  mcpOffboardResponseSchema,
  offboardPreviewSchema,
} from "@dopusk/contract";
import { type Actor, issueAdminLoginLink, issueAgentCredential } from "@dopusk/core";
import { type DopuskDatabase, syncTargetSystems } from "@dopusk/db";
import { createPgAgentCredentials } from "@dopusk/mcp";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { createApiAuth, createApp } from "../src/index";
import { createTestBoss, prepareTestQueue } from "./boss";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const APP_ORIGIN = "https://dopusk.example.com";
const AGENT_ORIGIN = "https://agent.example.com";
const MCP_URL = `${APP_ORIGIN}/mcp`;
// Past the window of the failed-Bearer limit of the api.
const WINDOW_MS = 60_000;

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: APP_ORIGIN,
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "api-mcp-test-session-secret-32-bytes",
  DOPUSK_OIDC_CLIENT_SECRET: "api-mcp-test-oidc-secret",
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
systems:
  - code: keycloak
    name: Keycloak
    type: keycloak
    connection:
      baseUrl: https://idp.example.com
      realm: main
    reconcileCeiling: observe
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://gitlab.example.com
  - code: pg-mdb
    name: Managed PostgreSQL
    type: postgres
    connection:
      roles: [report_reader]
      auth:
        provider: yandex_mdb
        clusterId: c9q1234567890abcdef0
    secrets:
      urlEnv: PG_MDB_TEST_URL
      yandexSaKeyJsonEnv: PG_MDB_TEST_KEY
mcp:
  allowedOrigins:
    - ${AGENT_ORIGIN}
`;

describe("POST /mcp on the panel address", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  let config: AppConfig;
  let app: ReturnType<typeof createApp>;
  let admin: Actor & { kind: "user" };
  let adminEmail: string;
  let readToken: string;
  let requestToken: string;
  let entitlementId: number;
  let nextClient = 0;
  let nextId = 0;
  // Start near wall time because Better Auth validates auth_session.expires_at against real time.
  const clock = new ManualClock(new Date());

  function newCredential(): string {
    return `dpsk_ag_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
  }

  async function seedPerson(login: string, role: "admin" | "user") {
    const { id: personId } = await db
      .insertInto("person")
      .values({
        login,
        full_name: login,
        email: `${login}@example.com`,
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const userId = `au-${login}`;
    await db
      .insertInto("auth_user")
      .values({
        id: userId,
        name: login,
        email: `${login}@example.com`,
        email_verified: true,
        role,
        banned: false,
        person_id: personId,
        locale: "en",
      })
      .execute();
    return { kind: "user" as const, personId: Number(personId), userId, role, login };
  }

  async function issueToken(scopes: readonly AgentScope[]): Promise<string> {
    const issued = await issueAgentCredential(
      db,
      admin,
      { scopes: [...scopes], ttlDays: 30 },
      { clock, store: createPgAgentCredentials(db) },
    );
    return issued.token;
  }

  // Each test names its own client address, so the failed-Bearer limit of one test never reaches another.
  function newClient(): string {
    nextClient += 1;
    return `203.0.113.${nextClient}`;
  }

  function mcp(
    token: string | undefined,
    body: unknown,
    headers: Record<string, string> = {},
    client = newClient(),
  ): Promise<Response> {
    return app.handle(
      new Request(MCP_URL, {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "mcp-protocol-version": "2025-11-25",
          "x-forwarded-for": client,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...headers,
        },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
    );
  }

  function rpc(method: string, params: object = {}) {
    nextId += 1;
    return { jsonrpc: "2.0", id: nextId, method, params };
  }

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    await prepareTestQueue(testDb);
    boss = createTestBoss(testDb);
    config = loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML, warn: () => {} });
    await syncTargetSystems(db, config.systems);
    await db.insertInto("setting").values({ key: "agentsEnabled", value: "true" }).execute();
    admin = await seedPerson("mcp.admin", "admin");
    adminEmail = "mcp.admin@example.com";
    const owner = await seedPerson("mcp.owner", "user");
    readToken = await issueToken(["mcp:read"]);
    requestToken = await issueToken(["mcp:read", "mcp:request"]);
    const system = await db
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", "gitlab")
      .executeTakeFirstOrThrow();
    const entitlement = await db
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: "mcp-resource",
        name: "mcp-resource",
        approval_class: "standard",
        external_ref: JSON.stringify({ object: "/mcp-resource" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    entitlementId = Number(entitlement.id);
    await db
      .insertInto("entitlement_owner")
      .values({ entitlement_id: entitlement.id, person_id: String(owner.personId) })
      .execute();
    app = createApp({
      config,
      db,
      clock,
      boss,
      auth: createApiAuth({ config, db, clock }),
      staticDir: join(tmpdir(), "dopusk-nonexistent-dist"),
    });
  }, 120_000);

  afterAll(async () => {
    await app?.stop();
    await boss?.stop().catch(() => {});
    await testDb?.stop();
  }, 60_000);

  it("refuses a request without a token", async () => {
    const response = await mcp(undefined, rpc("tools/list"));
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("Bearer");
  });

  it("refuses an origin that is not listed in mcp.allowedOrigins, even with a valid token", async () => {
    for (const origin of ["https://other.example.com", APP_ORIGIN, "null"]) {
      const response = await mcp(readToken, rpc("tools/list"), { origin });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        code: "forbidden",
        details: { reason: "cross_origin_request" },
      });
      expect([...response.headers.keys()].some((name) => name.startsWith("access-control-"))).toBe(
        false,
      );
    }
    const preflight = await app.handle(
      new Request(MCP_URL, {
        method: "OPTIONS",
        headers: {
          origin: AGENT_ORIGIN,
          "access-control-request-method": "POST",
          "x-forwarded-for": newClient(),
        },
      }),
    );
    expect(preflight.status).toBe(403);
  });

  it("lists tools for an agent without Origin and for a listed origin", async () => {
    for (const headers of [{} as Record<string, string>, { origin: AGENT_ORIGIN }]) {
      const response = await mcp(readToken, rpc("tools/list"), headers);
      expect(response.status).toBe(200);
      expect(response.headers.get("access-control-allow-origin")).toBeNull();
      const reply = await response.json();
      expect(reply.result.tools.map((tool: { name: string }) => tool.name)).toEqual([
        "list_my_grants",
        "get_person_grants",
        "list_people",
      ]);
    }
  });

  it("answers GET with 405 and reads no body before the handler", async () => {
    const get = await app.handle(
      new Request(MCP_URL, { headers: { "x-forwarded-for": newClient() } }),
    );
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST");
    const malformed = await mcp(readToken, "{");
    expect(malformed.status).toBe(200);
    expect(await malformed.json()).toMatchObject({ error: { code: -32700 } });
    const oversized = await mcp(readToken, JSON.stringify({ padding: "x".repeat(70 * 1024) }));
    expect(oversized.status).toBe(413);
  });

  it("does not accept a session cookie", async () => {
    const issued = await issueAdminLoginLink(db, { target: adminEmail, ttlMinutes: 10, clock });
    const redeemed = await app.handle(
      new Request(`${APP_ORIGIN}/api/auth/login-link`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: APP_ORIGIN,
          "sec-fetch-site": "same-origin",
          "x-forwarded-for": newClient(),
        },
        body: JSON.stringify({ token: issued.token }),
      }),
    );
    expect(redeemed.status).toBe(200);
    const cookie = redeemed.headers.get("set-cookie")?.split(";")[0] ?? "";
    expect(cookie).not.toBe("");
    const me = await app.handle(
      new Request(`${APP_ORIGIN}/api/me`, {
        headers: { cookie, "x-forwarded-for": newClient() },
      }),
    );
    expect(me.status).toBe(200);

    expect((await mcp(undefined, rpc("tools/list"), { cookie })).status).toBe(401);
    // A valid agent token carried in the cookie is not a Bearer credential either.
    const cookieName = cookie.split("=")[0];
    expect(
      (await mcp(undefined, rpc("tools/list"), { cookie: `${cookieName}=${readToken}` })).status,
    ).toBe(401);
  });

  it("refuses a client address after repeated failed Bearer attempts until the window passes", async () => {
    const client = newClient();
    const other = newClient();
    const wrong = newCredential();
    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect((await mcp(wrong, rpc("tools/list"), {}, client)).status).toBe(401);
    }
    const refused = await mcp(readToken, rpc("tools/list"), {}, client);
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(refused.headers.get("cache-control")).toBe("no-store");

    expect((await mcp(readToken, rpc("tools/list"), {}, other)).status).toBe(200);

    clock.advanceBy(WINDOW_MS + 1_000);
    expect((await mcp(readToken, rpc("tools/list"), {}, client)).status).toBe(200);
  });

  it("does not count requests with a valid token toward the failed-Bearer limit", async () => {
    const client = newClient();
    for (let attempt = 0; attempt < 15; attempt += 1) {
      expect((await mcp(readToken, rpc("ping"), {}, client)).status).toBe(200);
    }
  });

  it("omits Yandex MDB connection parameters from list_my_grants", async () => {
    const system = await db
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", "pg-mdb")
      .executeTakeFirstOrThrow();
    const entitlement = await db
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: "mcp-report",
        name: "Report",
        external_ref: JSON.stringify({ object: "report_reader" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const { id } = await db
      .insertInto("access_grant")
      .values({
        person_id: String(admin.personId),
        entitlement_id: entitlement.id,
        origin: "import",
        status: "active",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("external_account")
      .values({ system_id: system.id, person_id: String(admin.personId), external_id: "AbC-123" })
      .execute();

    const response = await mcp(readToken, rpc("tools/call", { name: "list_my_grants" }));
    expect(response.status).toBe(200);
    const reply = await response.json();
    expect(reply.result.isError).toBe(false);
    const { items } = grantsMineResponseSchema.parse(reply.result.structuredContent);
    const grant = items.find((item) => item.id === Number(id));
    expect(grant?.status).toBe("active");
    expect(grant).not.toHaveProperty("databaseConnection");
  });

  it("starts the queue only for a tool that writes", async () => {
    const start = spyOn(boss, "start");
    try {
      const read = await mcp(requestToken, rpc("tools/call", { name: "list_my_grants" }));
      expect(read.status).toBe(200);
      expect(start).not.toHaveBeenCalled();

      const write = await mcp(
        requestToken,
        rpc("tools/call", {
          name: "create_request",
          arguments: {
            items: [{ entitlementId }],
            justification: "Required for the support rotation",
          },
        }),
      );
      expect(write.status).toBe(200);
      const reply = await write.json();
      expect(reply.result.isError).toBe(false);
      expect(start).toHaveBeenCalledTimes(1);
    } finally {
      start.mockRestore();
    }
  });

  it("previews and runs an offboarding through the panel endpoint", async () => {
    const token = await issueToken(["mcp:offboard"]);
    const leaver = await seedPerson("mcp.leaver", "user");
    const callTool = async (name: string, args: object) => {
      const response = await mcp(token, rpc("tools/call", { name, arguments: args }));
      expect(response.status).toBe(200);
      const reply = await response.json();
      expect(reply.result.isError).toBe(false);
      return reply.result.structuredContent;
    };

    const preview = offboardPreviewSchema.parse(
      await callTool("preview_offboarding", { personId: leaver.personId }),
    );
    expect(preview).toMatchObject({ blockers: [], outcome: "offboarded" });
    const result = mcpOffboardResponseSchema.parse(
      await callTool("execute_offboarding", {
        personId: leaver.personId,
        justification: "Leaves the company",
        planDigest: preview.planDigest,
        idempotencyKey: "api-offboard-0001",
      }),
    );
    expect(result).toMatchObject({ personId: leaver.personId, status: "offboarded" });
    const person = await db
      .selectFrom("person")
      .select("status")
      .where("id", "=", String(leaver.personId))
      .executeTakeFirstOrThrow();
    expect(person.status).toBe("disabled");
  });
});
