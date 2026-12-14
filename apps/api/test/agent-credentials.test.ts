import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { type DopuskDatabase, syncTargetSystems } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { createApiAuth, createApp } from "../src/index";
import { createTestBoss, prepareTestQueue } from "./boss";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const APP_ORIGIN = "https://dopusk.example.com";
const TOKEN_PATTERN = /^dpsk_ag_[A-Za-z0-9_-]{43}$/;

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: APP_ORIGIN,
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "api-agent-credentials-secret-32-bytes",
  DOPUSK_OIDC_CLIENT_SECRET: "api-agent-credentials-oidc-secret",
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
`;

interface IssuedBody {
  credential: { id: string; scopes: string[]; createdAt: string; expiresAt: string };
  token: string;
}

describe("agent credentials from the panel", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  let config: AppConfig;
  let app: ReturnType<typeof createApp>;
  const cookies: Record<"user" | "peer" | "admin", string> = { user: "", peer: "", admin: "" };
  let nextClient = 0;
  // Start near wall time because Better Auth validates auth_session.expires_at against real time.
  const clock = new ManualClock(new Date());

  async function setAgentsEnabled(value: boolean | undefined) {
    if (value === undefined) {
      await db.deleteFrom("setting").where("key", "=", "agentsEnabled").execute();
      return;
    }
    const serialized = JSON.stringify(value);
    await db
      .insertInto("setting")
      .values({ key: "agentsEnabled", value: serialized })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value: serialized }))
      .execute();
  }

  async function seedSession(login: string, role: "admin" | "user"): Promise<string> {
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
    await db
      .insertInto("auth_user")
      .values({
        id: `au-${login}`,
        name: login,
        email: `${login}@example.com`,
        email_verified: true,
        role,
        banned: false,
        person_id: personId,
        locale: "en",
      })
      .execute();
    const token = `session-${login}`;
    await db
      .insertInto("auth_session")
      .values({
        id: `session-id-${login}`,
        user_id: `au-${login}`,
        token,
        expires_at: new Date("2099-01-01T00:00:00.000Z"),
      })
      .execute();
    const authContext = await createApiAuth({ config, db, clock }).$context;
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(authContext.secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const signature = Buffer.from(
      await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(token)),
    ).toString("base64");
    return `${authContext.authCookies.sessionToken.name}=${token}.${signature}`;
  }

  function panel(
    method: string,
    path: string,
    who: keyof typeof cookies,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Response> {
    return app.handle(
      new Request(`${APP_ORIGIN}${path}`, {
        method,
        headers: {
          cookie: cookies[who],
          ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...headers,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  }

  async function issue(who: keyof typeof cookies, scopes: string[] = ["mcp:read"]) {
    const response = await panel("POST", "/api/me/agent-credentials", who, { scopes, ttlDays: 30 });
    return { response, body: (await response.json()) as IssuedBody };
  }

  function mcp(token: string, method = "tools/list", httpMethod = "POST"): Promise<Response> {
    nextClient += 1;
    return app.handle(
      new Request(`${APP_ORIGIN}/mcp`, {
        method: httpMethod,
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "mcp-protocol-version": "2025-11-25",
          "x-forwarded-for": `203.0.113.${nextClient}`,
          authorization: `Bearer ${token}`,
        },
        ...(httpMethod === "POST"
          ? { body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }) }
          : {}),
      }),
    );
  }

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    await prepareTestQueue(testDb);
    boss = createTestBoss(testDb);
    config = loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML, warn: () => {} });
    await syncTargetSystems(db, config.systems);
    app = createApp({
      config,
      db,
      clock,
      boss,
      auth: createApiAuth({ config, db, clock }),
      staticDir: join(tmpdir(), "dopusk-nonexistent-dist"),
    });
    cookies.user = await seedSession("agent.user", "user");
    cookies.peer = await seedSession("agent.peer", "user");
    cookies.admin = await seedSession("agent.admin", "admin");
  }, 120_000);

  afterAll(async () => {
    await app?.stop();
    await boss?.stop().catch(() => {});
    await testDb?.stop();
  }, 60_000);

  it("keeps agents off on a fresh installation: no issuing, no /mcp, existing tokens idle", async () => {
    await setAgentsEnabled(undefined);
    const refused = await panel("POST", "/api/me/agent-credentials", "user", {
      scopes: ["mcp:read"],
      ttlDays: 30,
    });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({
      code: "forbidden",
      details: { reason: "agents_disabled" },
    });

    await setAgentsEnabled(true);
    const { body } = await issue("user");
    expect((await mcp(body.token)).status).toBe(200);

    for (const off of [false, undefined]) {
      await setAgentsEnabled(off);
      // 404 for a valid token, for a token nobody issued and for a method /mcp does not serve:
      // the setting is read before the credential is looked up.
      expect((await mcp(body.token)).status).toBe(404);
      expect((await mcp(`dpsk_ag_${"A".repeat(43)}`)).status).toBe(404);
      expect((await mcp(body.token, "tools/list", "GET")).status).toBe(404);
      const listed = await panel("GET", "/api/me/agent-credentials", "user");
      expect(listed.status).toBe(200);
    }

    await setAgentsEnabled(true);
    expect((await mcp(body.token)).status).toBe(200);
  });

  it("issues a token that reaches /mcp and stops working once it is revoked", async () => {
    await setAgentsEnabled(true);
    const { response, body } = await issue("user");

    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(body.token).toMatch(TOKEN_PATTERN);
    expect(body.credential.scopes).toEqual(["mcp:read"]);
    const stored = await db
      .selectFrom("agent_token")
      .select(["token_hash", "scopes"])
      .where("id", "=", body.credential.id)
      .executeTakeFirstOrThrow();
    expect(stored.token_hash).toBe(createHash("sha256").update(body.token).digest("hex"));

    const tools = await mcp(body.token);
    expect(tools.status).toBe(200);
    const reply = (await tools.json()) as { result: { tools: Array<{ name: string }> } };
    expect(reply.result.tools.map((tool) => tool.name)).toContain("list_my_grants");

    const listed = await panel("GET", "/api/me/agent-credentials", "user");
    const listedText = await listed.text();
    expect(listedText).toContain(body.credential.id);
    expect(listedText).not.toContain(body.token);
    expect(listedText).not.toContain(stored.token_hash);

    const revoked = await panel(
      "DELETE",
      `/api/me/agent-credentials/${body.credential.id}`,
      "user",
    );
    expect(revoked.status).toBe(200);
    expect(await revoked.json()).toEqual({ revoked: true });
    expect((await mcp(body.token)).status).toBe(401);
    const after = (await (await panel("GET", "/api/me/agent-credentials", "user")).json()) as {
      items: Array<{ id: string; revokedAt?: string }>;
    };
    expect(after.items.find((item) => item.id === body.credential.id)?.revokedAt).toBeString();

    const audit = await db
      .selectFrom("audit_event")
      .select(["action", "actor_login", "details"])
      .where("action", "in", ["agent_credential.issued", "agent_credential.revoked"])
      .execute();
    const mine = audit.filter((event) =>
      JSON.stringify(event.details).includes(body.credential.id),
    );
    expect(mine.map((event) => [event.action, event.actor_login])).toEqual([
      ["agent_credential.issued", "agent.user"],
      ["agent_credential.revoked", "agent.user"],
    ]);
    expect(JSON.stringify(audit)).not.toContain(body.token);
  });

  it("revokes while agents are off", async () => {
    await setAgentsEnabled(true);
    const { body } = await issue("user");
    await setAgentsEnabled(false);

    const revoked = await panel(
      "DELETE",
      `/api/me/agent-credentials/${body.credential.id}`,
      "user",
    );
    expect(revoked.status).toBe(200);

    await setAgentsEnabled(true);
    expect((await mcp(body.token)).status).toBe(401);
  });

  it("refuses a scope beyond the role instead of trimming it", async () => {
    await setAgentsEnabled(true);
    const before = await db.selectFrom("agent_token").select("id").execute();

    const { response, body } = await issue("user", ["mcp:read", "mcp:drift"]);
    expect(response.status).toBe(403);
    expect(body).toMatchObject({ code: "forbidden", details: { reason: "scope_beyond_role" } });
    expect(await db.selectFrom("agent_token").select("id").execute()).toHaveLength(before.length);

    const granted = await issue("admin", ["mcp:read", "mcp:drift"]);
    expect(granted.response.status).toBe(201);
    expect(granted.body.credential.scopes).toEqual(["mcp:read", "mcp:drift"]);
  });

  it("issues the offboarding scope only to an administrator", async () => {
    await setAgentsEnabled(true);
    const before = await db.selectFrom("agent_token").select("id").execute();

    const { response, body } = await issue("user", ["mcp:read", "mcp:offboard"]);
    expect(response.status).toBe(403);
    expect(body).toMatchObject({ code: "forbidden", details: { reason: "scope_beyond_role" } });
    expect(await db.selectFrom("agent_token").select("id").execute()).toHaveLength(before.length);

    const all = ["mcp:read", "mcp:request", "mcp:approve", "mcp:drift", "mcp:offboard"];
    const granted = await issue("admin", all);
    expect(granted.response.status).toBe(201);
    expect(granted.body.credential.scopes).toEqual(all);
  });

  it("answers 404 for another person's credential and lets only an administrator reach it", async () => {
    await setAgentsEnabled(true);
    const peer = await issue("peer");
    const own = await issue("user");
    const unknown = crypto.randomUUID();

    const foreign = await panel(
      "DELETE",
      `/api/me/agent-credentials/${peer.body.credential.id}`,
      "user",
    );
    const missing = await panel("DELETE", `/api/me/agent-credentials/${unknown}`, "user");
    expect(foreign.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(await foreign.json()).toEqual(await missing.json());
    expect((await mcp(peer.body.token)).status).toBe(200);

    const mine = (await (await panel("GET", "/api/me/agent-credentials", "user")).json()) as {
      items: Array<{ id: string }>;
    };
    expect(mine.items.map((item) => item.id)).toContain(own.body.credential.id);
    expect(mine.items.map((item) => item.id)).not.toContain(peer.body.credential.id);

    const adminPath = `/api/admin/agent-credentials/${peer.body.credential.id}`;
    for (const response of [
      await panel("DELETE", adminPath, "user"),
      await panel("GET", "/api/admin/agent-credentials", "user"),
    ]) {
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ details: { reason: "admin_required" } });
    }

    const all = (await (await panel("GET", "/api/admin/agent-credentials", "admin")).json()) as {
      items: Array<{ id: string; person: { login: string } }>;
    };
    const owners = Object.fromEntries(all.items.map((item) => [item.id, item.person.login]));
    expect(owners[peer.body.credential.id]).toBe("agent.peer");
    expect(owners[own.body.credential.id]).toBe("agent.user");

    // The own-credentials route is the caller's own even for an administrator.
    expect(
      (await panel("DELETE", `/api/me/agent-credentials/${peer.body.credential.id}`, "admin"))
        .status,
    ).toBe(404);
    expect((await panel("DELETE", adminPath, "admin")).status).toBe(200);
    expect((await mcp(peer.body.token)).status).toBe(401);
    expect((await panel("DELETE", adminPath, "admin")).status).toBe(404);
  });

  it("refuses a cross-origin issue request like every other session route", async () => {
    await setAgentsEnabled(true);
    const before = await db.selectFrom("agent_token").select("id").execute();

    const response = await panel(
      "POST",
      "/api/me/agent-credentials",
      "user",
      { scopes: ["mcp:read"], ttlDays: 30 },
      { origin: "https://evil.example.com" },
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ details: { reason: "cross_origin_request" } });
    expect(await db.selectFrom("agent_token").select("id").execute()).toHaveLength(before.length);
  });
});
