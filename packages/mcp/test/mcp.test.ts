import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { loadConfig } from "@dopusk/config";
import {
  type AgentScope,
  driftAcceptResponseSchema,
  driftListResponseSchema,
  grantsMineResponseSchema,
  itemDecisionResponseSchema,
  mcpOffboardResponseSchema,
  offboardPreviewSchema,
  peopleListResponseSchema,
  personCardSchema,
  requestDetailSchema,
  taskAcceptedSchema,
} from "@dopusk/contract";
import {
  type Actor,
  type AgentTokenRecord,
  AUDIT_ACTION,
  createAgentAuthenticator,
  createRequest,
  digestAgentToken,
  issueAgentCredential,
} from "@dopusk/core";
import {
  createApiBoss,
  grantAppRolePrivileges,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { configureLogging } from "@dopusk/observability";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { z } from "zod";
import { createMcpHttpHandler } from "../src/index";
import { createPgAgentCredentials } from "../src/token-storage";

const replySchema = z.object({
  result: z
    .object({
      structuredContent: z.unknown().optional(),
      isError: z.boolean().optional(),
      tools: z
        .array(
          z.object({
            name: z.string(),
            annotations: z.object({
              readOnlyHint: z.boolean(),
              destructiveHint: z.boolean().optional(),
            }),
          }),
        )
        .optional(),
      protocolVersion: z.string().optional(),
    })
    .optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
});

describe("MCP Streamable HTTP", () => {
  const clock = new ManualClock("2026-07-01T10:00:00.000Z");
  const tokens = new Map<string, AgentTokenRecord>();
  const authenticate = createAgentAuthenticator(
    async (digest) => tokens.get(digest) ?? store.lookup(digest),
    clock,
  );
  const configEnv = {
    DOPUSK_ENV: "test",
    DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
    DOPUSK_AUTH_IDENTITY_SYSTEM: "directory",
  };
  const config = loadConfig(configEnv, {
    yaml: `
auth: { providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }] }
systems:
  - code: directory
    name: Directory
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
`,
  });
  let testDb: TestDatabase;
  let store: ReturnType<typeof createPgAgentCredentials>;
  let boss: PgBoss;
  let handle: (request: Request) => Promise<Response>;
  let requester: Actor & { kind: "user" };
  let owner: Actor & { kind: "user" };
  let admin: Actor & { kind: "user" };
  let systemId: string;
  let ownGrantId: number;
  let otherGrantId: number;
  let requestToken: string;
  let userDriftToken: string;
  let readToken: string;
  let ownerToken: string;
  let adminToken: string;
  let nextId = 0;

  async function insertPerson(login: string): Promise<string> {
    const { id } = await testDb.appDb
      .insertInto("person")
      .values({ login, full_name: login, kind: "employee", status: "active" })
      .returning("id")
      .executeTakeFirstOrThrow();
    return id;
  }

  async function seedPerson(login: string, role: "admin" | "user" = "user") {
    const personId = await insertPerson(login);
    const { id: userId } = await testDb.appDb
      .insertInto("auth_user")
      .values({
        id: crypto.randomUUID(),
        person_id: personId,
        name: login,
        email: `${login}@example.com`,
        locale: "en",
        role,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return { kind: "user" as const, personId: Number(personId), userId, role, login };
  }

  function newCredential(): string {
    return `dpsk_ag_${Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url")}`;
  }

  async function issueToken(
    person: typeof requester,
    scopes: readonly AgentScope[],
    overrides?: Partial<AgentTokenRecord>,
  ): Promise<string> {
    if (!overrides) {
      const issued = await issueAgentCredential(
        testDb.appDb,
        person,
        { scopes: [...scopes], ttlDays: 30 },
        { clock, store },
      );
      return issued.token;
    }
    const token = newCredential();
    const digest = await digestAgentToken(token);
    if (!digest) {
      throw new Error("Missing token digest");
    }
    tokens.set(digest, {
      id: crypto.randomUUID(),
      personId: person.personId,
      role: person.role,
      login: person.login,
      personStatus: "active",
      banned: false,
      banExpires: null,
      expiresAt: new Date(clock.now().getTime() + 60_000),
      revokedAt: null,
      scopes,
      ...overrides,
    });
    return token;
  }

  // A stored credential that issuing would refuse, such as a drift scope held by a non-admin whose role was lowered.
  async function storeToken(person: typeof requester, scopes: readonly AgentScope[]) {
    const token = newCredential();
    const digest = await digestAgentToken(token);
    if (!digest) {
      throw new Error("Missing test credential digest");
    }
    await testDb.ownerDb
      .insertInto("agent_token")
      .values({
        id: crypto.randomUUID(),
        person_id: String(person.personId),
        auth_user_id: person.userId,
        token_hash: digest,
        scopes: [...scopes],
        created_at: clock.now(),
        expires_at: new Date(clock.now().getTime() + 30 * 86_400_000),
      })
      .execute();
    return token;
  }

  async function seedEntitlement(
    code: string,
    approvalClass: "standard" | "privileged" = "standard",
  ) {
    const { id } = await testDb.appDb
      .insertInto("entitlement")
      .values({
        system_id: systemId,
        code,
        name: code,
        approval_class: approvalClass,
        external_ref: JSON.stringify({ object: `/${code}` }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await testDb.appDb
      .insertInto("entitlement_owner")
      .values({ entitlement_id: id, person_id: String(owner.personId) })
      .execute();
    return id;
  }

  async function seedGrant(personId: number, entitlement: string) {
    const { id } = await testDb.appDb
      .insertInto("access_grant")
      .values({
        person_id: String(personId),
        entitlement_id: entitlement,
        status: "active",
        origin: "import",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return Number(id);
  }

  async function seedRequest(code: string, approvalClass?: "privileged") {
    const entitlementId = Number(await seedEntitlement(code, approvalClass));
    const request = await createRequest(
      testDb.appDb,
      requester,
      { items: [{ entitlementId }], justification: "Required for the support rotation" },
      { clock, notify: async () => {} },
    );
    const [item] = request.items;
    if (!item) {
      throw new Error("Missing request item");
    }
    return item.id;
  }

  async function seedDrift(code: string, person: typeof requester) {
    const { id: accountId } = await testDb.appDb
      .insertInto("external_account")
      .values({
        system_id: systemId,
        external_id: person.login,
        login: person.login,
        person_id: String(person.personId),
      })
      .onConflict((conflict) =>
        conflict.columns(["system_id", "external_id"]).doUpdateSet({ login: person.login }),
      )
      .returning("id")
      .executeTakeFirstOrThrow();
    const { id: runId } = await testDb.appDb
      .insertInto("reconcile_run")
      .values({ system_id: systemId, ceiling: "observe" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const { id } = await testDb.appDb
      .insertInto("drift_event")
      .values({
        run_id: runId,
        kind: "extra",
        external_account_id: accountId,
        entitlement_id: await seedEntitlement(code),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return Number(id);
  }

  async function seedObjectDrift(code: string, system = "directory") {
    const { id: systemId } = await testDb.appDb
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", system)
      .executeTakeFirstOrThrow();
    const entitlement = await testDb.appDb
      .insertInto("entitlement")
      .values({
        system_id: systemId,
        code,
        name: code,
        approval_class: "standard",
        external_ref: JSON.stringify({ object: `/${code}` }),
        reconcile_mode: "observe",
        revision: 3,
      })
      .returning(["id", "revision"])
      .executeTakeFirstOrThrow();
    const { id: runId } = await testDb.appDb
      .insertInto("reconcile_run")
      .values({ system_id: systemId, ceiling: "observe" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const { id } = await testDb.appDb
      .insertInto("drift_event")
      .values({
        run_id: runId,
        entitlement_id: entitlement.id,
        kind: "object",
        details: JSON.stringify({ roles: { missing: ["realm:reader"], extra: [] } }),
        last_error: "role_missing",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return { id: Number(id), entitlement };
  }

  function handlerOptions() {
    return { db: testDb.appDb, config, clock, boss, queueReady: async () => {} };
  }

  function makeRequest(
    token: string | undefined,
    body: unknown,
    headers: Record<string, string> = {},
  ): Request {
    return new Request("https://panel.example.com/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": "2025-11-25",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: JSON.stringify(body),
    });
  }

  function post(token: string | undefined, body: unknown, headers?: Record<string, string>) {
    return handle(makeRequest(token, body, headers));
  }

  async function rpc(token: string, method: string, params = {}) {
    const id = ++nextId;
    const response = await post(token, { jsonrpc: "2.0", id, method, params });
    expect(response.status).toBe(200);
    const data: unknown = await response.json();
    expect(data).toMatchObject({ jsonrpc: "2.0", id });
    return replySchema.parse(data);
  }

  function call(token: string, name: string, args = {}) {
    return rpc(token, "tools/call", { name, arguments: args });
  }

  async function readStoredCredential(token: string) {
    const digest = await digestAgentToken(token);
    if (!digest) {
      throw new Error("Missing test credential digest");
    }
    return testDb.ownerDb
      .selectFrom("agent_token")
      .select(["id", "expires_at", "revoked_at"])
      .where("token_hash", "=", digest)
      .executeTakeFirstOrThrow();
  }

  async function expectAudit(action: string, objectId: number, personId: number, token: string) {
    const { id } = await readStoredCredential(token);
    const event = await testDb.appDb
      .selectFrom("audit_event")
      .select(["actor_kind", "actor_id", "details"])
      .where("action", "=", action)
      .where("object_id", "=", String(objectId))
      .executeTakeFirstOrThrow();
    expect(event).toMatchObject({
      actor_kind: "agent",
      actor_id: String(personId),
      details: { credentialId: id },
    });
  }

  beforeAll(async () => {
    testDb = await createTestDatabase();
    store = createPgAgentCredentials(testDb.appDb);
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);
    await testDb.appDb
      .insertInto("setting")
      .values({ key: "agentsEnabled", value: "true" })
      .execute();
    boss = createApiBoss(testDb.appUrl);
    await boss.start();
    await syncTargetSystems(testDb.appDb, config.systems);
    systemId = (
      await testDb.appDb
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "gitlab")
        .executeTakeFirstOrThrow()
    ).id;
    requester = await seedPerson("requester");
    owner = await seedPerson("owner");
    admin = await seedPerson("admin", "admin");
    requestToken = await issueToken(requester, ["mcp:read", "mcp:request", "mcp:approve"]);
    userDriftToken = await storeToken(requester, ["mcp:read", "mcp:drift"]);
    readToken = await issueToken(requester, ["mcp:read"]);
    ownerToken = await issueToken(owner, ["mcp:approve", "mcp:request"]);
    adminToken = await issueToken(admin, ["mcp:read", "mcp:drift", "mcp:request", "mcp:approve"]);
    ownGrantId = await seedGrant(requester.personId, await seedEntitlement("own-resource"));
    otherGrantId = await seedGrant(owner.personId, await seedEntitlement("other-resource"));
    handle = createMcpHttpHandler({ ...handlerOptions(), authenticate });
  });

  afterAll(async () => {
    await boss?.stop();
    await testDb?.stop();
  });

  it("initializes and accepts notifications through the authenticated endpoint", async () => {
    expect(
      (
        await rpc(readToken, "initialize", {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "integration test", version: "1" },
        })
      ).result?.protocolVersion,
    ).toBe("2025-11-25");
    expect(
      (await post(readToken, { jsonrpc: "2.0", method: "notifications/initialized" })).status,
    ).toBe(202);
    expect((await post(undefined, {})).status).toBe(401);
    expect((await post(newCredential(), {})).status).toBe(401);
    expect((await post(readToken, {}, { accept: "application/json" })).status).toBe(406);
    expect(
      (await handle(new Request("https://panel.example.com/mcp", { method: "GET" }))).status,
    ).toBe(405);
  });

  it("advertises only tools allowed by both the token and the current role", async () => {
    expect((await rpc(readToken, "tools/list")).result?.tools?.map((tool) => tool.name)).toEqual([
      "list_my_grants",
      "get_person_grants",
      "list_people",
    ]);
    expect((await call(readToken, "create_request")).error?.code).toBe(-32001);
    expect((await call(userDriftToken, "accept_drift", { id: 1 })).error?.code).toBe(-32001);
  });

  it.each([
    ["revoked", (): Partial<AgentTokenRecord> => ({ revokedAt: clock.now() })],
    ["expired", (): Partial<AgentTokenRecord> => ({ expiresAt: clock.now() })],
    ["invalid expiration", (): Partial<AgentTokenRecord> => ({ expiresAt: new Date(Number.NaN) })],
    [
      "infinite expiration",
      (): Partial<AgentTokenRecord> => ({ expiresAt: Number.POSITIVE_INFINITY }),
    ],
    ["disabled person", (): Partial<AgentTokenRecord> => ({ personStatus: "disabled" })],
    ["blocked sign-in", (): Partial<AgentTokenRecord> => ({ banned: true })],
    ["unknown role", (): Partial<AgentTokenRecord> => ({ role: "unknown" })],
  ] as const)("rejects an otherwise valid credential with %s", async (_label, overrides) => {
    const token = await issueToken(requester, ["mcp:read"], overrides());
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    expect((await post(token, ping)).status).toBe(401);
  });

  it("uses the current role on every call", async () => {
    const delegate = await seedPerson("delegated-admin", "admin");
    const token = await issueToken(delegate, ["mcp:drift"]);
    expect((await rpc(token, "tools/list")).result?.tools?.map(({ name }) => name)).toContain(
      "enforce_drift",
    );
    await testDb.appDb
      .updateTable("auth_user")
      .set({ role: "user" })
      .where("id", "=", delegate.userId)
      .execute();
    expect((await call(token, "enforce_drift", { id: 1 })).error?.code).toBe(-32001);
    await testDb.appDb
      .updateTable("auth_user")
      .set({ role: "unknown" })
      .where("id", "=", delegate.userId)
      .execute();
    expect((await post(token, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);
  });

  it("expires a PostgreSQL credential at the exact deadline", async () => {
    const credential = await issueToken(requester, ["mcp:read"]);
    const { expires_at: expiresAt } = await readStoredCredential(credential);
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    const before = clock.now();
    try {
      clock.set(expiresAt.getTime() - 1);
      expect((await post(credential, ping)).status).toBe(200);
      clock.set(expiresAt);
      expect((await post(credential, ping)).status).toBe(401);
    } finally {
      clock.set(before);
    }
  });

  it.each(["disabled", "banned", "reassigned"] as const)(
    "rejects a restored, unrevoked credential with a %s identity",
    async (state) => {
      const delegate = await seedPerson(`restored-${state}`);
      const createdAt = clock.now();
      const banExpires = new Date(createdAt.getTime() + 60_000);
      if (state === "disabled") {
        await testDb.appDb
          .updateTable("person")
          .set({ status: "disabled", disabled_at: createdAt })
          .where("id", "=", String(delegate.personId))
          .execute();
      } else if (state === "banned") {
        await testDb.appDb
          .updateTable("auth_user")
          .set({ banned: true, ban_expires: banExpires })
          .where("id", "=", delegate.userId)
          .execute();
      } else {
        await testDb.appDb
          .updateTable("auth_user")
          .set({ person_id: await insertPerson("replacement-person") })
          .where("id", "=", delegate.userId)
          .execute();
      }

      const token = newCredential();
      const digest = await digestAgentToken(token);
      if (!digest) {
        throw new Error("Missing test credential digest");
      }
      await testDb.ownerDb
        .insertInto("agent_token")
        .values({
          id: crypto.randomUUID(),
          person_id: String(delegate.personId),
          auth_user_id: delegate.userId,
          token_hash: digest,
          scopes: ["mcp:read"],
          created_at: createdAt,
          expires_at: new Date(createdAt.getTime() + 3_600_000),
        })
        .execute();
      expect((await readStoredCredential(token)).revoked_at).toBeNull();
      const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
      expect((await post(token, ping)).status).toBe(401);

      if (state === "banned") {
        try {
          clock.set(banExpires);
          expect((await post(token, ping)).status).toBe(200);
        } finally {
          clock.set(createdAt);
        }
      }
    },
  );

  it("permanently invalidates PostgreSQL credentials after a ban or deactivation", async () => {
    const delegate = await seedPerson("credential-lifecycle");
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    const first = await issueToken(delegate, ["mcp:read"]);
    expect((await post(first, ping)).status).toBe(200);
    await testDb.appDb
      .updateTable("auth_user")
      .set({ banned: true })
      .where("id", "=", delegate.userId)
      .execute();
    expect((await post(first, ping)).status).toBe(401);
    await testDb.appDb
      .updateTable("auth_user")
      .set({ banned: false })
      .where("id", "=", delegate.userId)
      .execute();
    expect((await post(first, ping)).status).toBe(401);

    const current = await issueToken(delegate, ["mcp:read"]);
    expect((await post(current, ping)).status).toBe(200);
    await testDb.appDb
      .updateTable("person")
      .set({ status: "disabled", disabled_at: clock.now() })
      .where("id", "=", String(delegate.personId))
      .execute();
    expect((await post(current, ping)).status).toBe(401);
    await testDb.appDb
      .updateTable("person")
      .set({ status: "active", disabled_at: null })
      .where("id", "=", String(delegate.personId))
      .execute();
    expect((await post(current, ping)).status).toBe(401);
  });

  it("permanently revokes a credential when the authentication user is reassigned", async () => {
    const delegate = await seedPerson("reassigned-user");
    const token = await issueToken(delegate, ["mcp:read"]);
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    expect((await post(token, ping)).status).toBe(200);
    await testDb.appDb
      .updateTable("auth_user")
      .set({ person_id: await insertPerson("reassigned-person") })
      .where("id", "=", delegate.userId)
      .execute();
    expect((await readStoredCredential(token)).revoked_at).toBeInstanceOf(Date);
    await testDb.appDb
      .updateTable("auth_user")
      .set({ person_id: String(delegate.personId) })
      .where("id", "=", delegate.userId)
      .execute();
    expect((await post(token, ping)).status).toBe(401);
  });

  it("reports HTTP and tool failures with safe diagnostics", async () => {
    const logs: string[] = [];
    const dispose = await configureLogging({
      component: "mcp-test",
      writeLine: (line) => logs.push(line),
    });
    const failure = Object.assign(new Error(readToken), { code: "08006" });
    const options = { ...handlerOptions(), authenticate };
    try {
      const handleAuthFailure = createMcpHttpHandler({
        ...options,
        authenticate: async () => {
          throw failure;
        },
      });
      const ping = makeRequest(readToken, { jsonrpc: "2.0", id: 1, method: "ping" });
      const unavailable = await handleAuthFailure(ping).catch(() => undefined);
      expect(unavailable?.status).toBe(500);
      expect((await unavailable?.text())?.includes(readToken)).toBe(false);

      const db = testDb.appDb.withPlugin({
        transformQuery: () => {
          throw failure;
        },
        transformResult: async ({ result }) => result,
      });
      const handleToolFailure = createMcpHttpHandler({ ...options, db });
      const invocation = makeRequest(readToken, {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "list_my_grants" },
      });
      const reply = await handleToolFailure(invocation).catch(() => undefined);
      expect(reply?.status).toBe(200);
      const body = await reply?.text();
      expect(body?.includes(readToken)).toBe(false);
      expect(replySchema.parse(JSON.parse(body ?? "")).error?.code).toBe(-32603);
      expect(logs.some((log) => log.includes("HTTP request") && log.includes("08006"))).toBe(true);
      expect(logs.some((log) => log.includes("tool execution") && log.includes("08006"))).toBe(
        true,
      );
      expect(logs.some((log) => log.includes(readToken))).toBe(false);
    } finally {
      await dispose();
    }
  });

  it("creates a request under the delegated person's identity and records the agent", async () => {
    const entitlementId = Number(await seedEntitlement("requested-resource"));
    const reply = await call(requestToken, "create_request", {
      items: [{ entitlementId }],
      justification: "Required for the support rotation",
    });
    expect(reply.result?.isError).toBe(false);
    const request = requestDetailSchema.parse(reply.result?.structuredContent);
    expect(request.author.id).toBe(requester.personId);
    expect(request.beneficiary.id).toBe(requester.personId);
    await expectAudit(AUDIT_ACTION.REQUEST_SENT, request.id, requester.personId, requestToken);
  });

  it("rejects a credential accidentally pasted into a tool argument", async () => {
    const entitlementId = Number(await seedEntitlement("credential-argument"));
    const reply = await call(requestToken, "create_request", {
      items: [{ entitlementId }],
      justification: `Required for the support rotation ${readToken}`,
    });
    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.structuredContent).toEqual({ code: "validation" });
    expect(
      await testDb.appDb
        .selectFrom("request_item")
        .select("id")
        .where("entitlement_id", "=", String(entitlementId))
        .executeTakeFirst(),
    ).toBeUndefined();
  });

  it("uses the current request-for-others policy for delegated owners and admins", async () => {
    const entitlementId = Number(await seedEntitlement("requested-for-others"));
    const input = {
      beneficiaryId: admin.personId,
      items: [{ entitlementId }],
      justification: "Required for the support rotation",
    };
    await testDb.appDb
      .insertInto("setting")
      .values({ key: "requestForOthers", value: JSON.stringify("owners_admins") })
      .onConflict((conflict) =>
        conflict.column("key").doUpdateSet({ value: JSON.stringify("owners_admins") }),
      )
      .execute();
    try {
      expect((await call(requestToken, "create_request", input)).result?.structuredContent).toEqual(
        {
          code: "forbidden",
          reason: "request_for_others_off",
        },
      );
      const byOwner = await call(ownerToken, "create_request", input);
      expect(byOwner.result?.isError).toBe(false);
      expect(requestDetailSchema.parse(byOwner.result?.structuredContent).author.id).toBe(
        owner.personId,
      );
      await testDb.appDb
        .updateTable("setting")
        .set({ value: JSON.stringify("admins") })
        .where("key", "=", "requestForOthers")
        .execute();
      const forRequester = { ...input, beneficiaryId: requester.personId };
      expect(
        (await call(ownerToken, "create_request", forRequester)).result?.structuredContent,
      ).toEqual({ code: "forbidden", reason: "request_for_others_off" });
      const byAdmin = await call(adminToken, "create_request", forRequester);
      expect(byAdmin.result?.isError).toBe(false);
      expect(requestDetailSchema.parse(byAdmin.result?.structuredContent).author.id).toBe(
        admin.personId,
      );
    } finally {
      await testDb.appDb.deleteFrom("setting").where("key", "=", "requestForOthers").execute();
    }
  });

  it("lists only the delegated person's own grants", async () => {
    const reply = await call(readToken, "list_my_grants");
    expect(reply.result?.isError).toBe(false);
    expect(
      grantsMineResponseSchema.parse(reply.result?.structuredContent).items.map((g) => g.id),
    ).toEqual([ownGrantId]);
  });

  it("views another person's grants only under the access visibility setting", async () => {
    const input = { id: owner.personId };
    const visible = await call(readToken, "get_person_grants", input);
    const result = personCardSchema.pick({ grants: true }).parse(visible.result?.structuredContent);
    expect(result.grants.map((g) => g.id)).toEqual([otherGrantId]);
    await testDb.appDb
      .insertInto("setting")
      .values({ key: "accessVisibility", value: JSON.stringify("admins") })
      .onConflict((conflict) =>
        conflict.column("key").doUpdateSet({ value: JSON.stringify("admins") }),
      )
      .execute();
    try {
      const hidden = await call(readToken, "get_person_grants", input);
      expect(hidden.result?.structuredContent).toEqual({ code: "forbidden", reason: "visibility" });
      expect((await call(adminToken, "get_person_grants", input)).result?.isError).toBe(false);
      expect(
        (await call(readToken, "get_person_grants", { id: requester.personId })).result?.isError,
      ).toBe(false);
    } finally {
      await testDb.appDb.deleteFrom("setting").where("key", "=", "accessVisibility").execute();
    }
  });

  it("applies approval eligibility to the delegated person and audits the decision", async () => {
    const itemId = await seedRequest("approval-resource");
    const input = { itemId, decision: "approved" };
    const own = await call(requestToken, "decide_request_item", input);
    expect(own.result?.structuredContent).toEqual({ code: "forbidden", reason: "own_request" });
    const reply = await call(ownerToken, "decide_request_item", input);
    expect(reply.result?.isError).toBe(false);
    const { item } = itemDecisionResponseSchema.parse(reply.result?.structuredContent);
    expect(item.id).toBe(itemId);
    await expectAudit(AUDIT_ACTION.DECISION_RECORDED, item.id, owner.personId, ownerToken);
  });

  it.each(["privileged", "onboarding"] as const)(
    "denies an otherwise eligible administrator's agent a decision for %s",
    async (kind) => {
      const itemId = await seedRequest(
        `${kind}-resource`,
        kind === "privileged" ? kind : undefined,
      );
      if (kind === "onboarding") {
        await testDb.appDb
          .updateTable("request")
          .set({ kind })
          .where(
            "id",
            "=",
            testDb.appDb
              .selectFrom("request_item")
              .select("request_id")
              .where("id", "=", String(itemId)),
          )
          .execute();
      }
      const reply = await call(adminToken, "decide_request_item", { itemId, decision: "approved" });
      expect(reply.result?.structuredContent).toEqual({
        code: "forbidden",
        reason: "not_eligible",
      });
      expect(
        await testDb.appDb
          .selectFrom("approval")
          .select("id")
          .where("request_item_id", "=", String(itemId))
          .executeTakeFirst(),
      ).toBeUndefined();
    },
  );

  it("accepts extra drift with an agent audit event", async () => {
    const id = await seedDrift("accepted-drift", requester);
    const reply = await call(adminToken, "accept_drift", { id });
    expect(reply.result?.isError).toBe(false);
    expect(driftAcceptResponseSchema.parse(reply.result?.structuredContent).drift.resolution).toBe(
      "accepted",
    );
    await expectAudit(AUDIT_ACTION.DRIFT_RESOLVED, id, admin.personId, adminToken);
  });

  it("enforces drift with an agent audit event and rejects the delegated person's own account", async () => {
    const selfDrift = await seedDrift("own-drift", admin);
    const denied = await call(adminToken, "enforce_drift", { id: selfDrift });
    expect(denied.result?.structuredContent).toEqual({ code: "forbidden", reason: "own_account" });
    const id = await seedDrift("enforced-drift", requester);
    const reply = await call(adminToken, "enforce_drift", { id });
    expect(reply.result?.isError).toBe(false);
    const { taskId } = taskAcceptedSchema.parse(reply.result?.structuredContent);
    const task = await testDb.appDb
      .selectFrom("outbox_task")
      .select("requested_by")
      .where("id", "=", String(taskId))
      .executeTakeFirstOrThrow();
    expect(task.requested_by).toBe(String(admin.personId));
    await expectAudit(AUDIT_ACTION.DRIFT_ENFORCE_ENQUEUED, id, admin.personId, adminToken);
  });

  it("lists object drift only for administrators delegated drift access", async () => {
    const { id, entitlement } = await seedObjectDrift("listed-object-drift");
    const filters = { kind: "object", open: true, entitlement: Number(entitlement.id) };
    const driftToken = await issueToken(admin, ["mcp:drift"]);
    const adminReadToken = await issueToken(admin, ["mcp:read"]);

    const reply = await call(driftToken, "list_drift", filters);
    expect(reply).toMatchObject({ result: { isError: false } });
    const { items } = driftListResponseSchema.parse(reply.result?.structuredContent);
    expect(items).toMatchObject([
      { id, kind: "object", effectiveMode: "observe", object: { missingRoles: ["realm:reader"] } },
    ]);
    expect(items[0]?.account).toBeUndefined();
    expect(items[0]?.person).toBeUndefined();
    expect(items[0]?.grantId).toBeUndefined();
    expect((await rpc(driftToken, "tools/list")).result?.tools).toContainEqual({
      name: "list_drift",
      annotations: { readOnlyHint: true },
    });

    for (const token of [userDriftToken, adminReadToken]) {
      expect((await call(token, "list_drift", filters)).error?.code).toBe(-32001);
      expect((await call(token, "enforce_drift", { id })).error?.code).toBe(-32001);
    }
  });

  it("queues and reuses an object apply as the agent and rejects accepting object drift", async () => {
    const { id, entitlement } = await seedObjectDrift("enforced-object-drift");
    const driftToken = await issueToken(admin, ["mcp:drift"]);
    const reply = await call(driftToken, "enforce_drift", { id });
    expect(reply).toMatchObject({ result: { isError: false } });
    const { taskId } = taskAcceptedSchema.parse(reply.result?.structuredContent);
    await expectAudit(AUDIT_ACTION.DRIFT_ENFORCE_ENQUEUED, id, admin.personId, driftToken);

    const repeated = await call(driftToken, "enforce_drift", { id });
    expect(repeated.result?.structuredContent).toEqual({ taskId });
    const rejected = await call(driftToken, "accept_drift", { id });
    expect(rejected.result).toMatchObject({
      isError: true,
      structuredContent: { code: "conflict", reason: "object_not_acceptable" },
    });

    const tasks = await testDb.appDb
      .selectFrom("outbox_task")
      .select(["id", "operation", "requested_by", "idempotency_key"])
      .where("entitlement_id", "=", entitlement.id)
      .execute();
    expect(tasks).toEqual([
      {
        id: String(taskId),
        operation: "apply_entitlement",
        requested_by: String(admin.personId),
        idempotency_key: `apply_entitlement:${entitlement.id}:${entitlement.revision}`,
      },
    ]);
    const drift = await testDb.appDb
      .selectFrom("drift_event")
      .select(["last_error", "resolved_at"])
      .where("id", "=", String(id))
      .executeTakeFirstOrThrow();
    expect(drift).toEqual({ last_error: null, resolved_at: null });

    const unsupported = await seedObjectDrift("unsupported-object-drift", "gitlab");
    const failed = await call(driftToken, "enforce_drift", { id: unsupported.id });
    expect(failed.result).toMatchObject({
      isError: true,
      structuredContent: { code: "conflict", reason: "apply_not_supported" },
    });
    expect(
      await testDb.appDb
        .selectFrom("outbox_task")
        .select("id")
        .where("entitlement_id", "=", unsupported.entitlement.id)
        .executeTakeFirst(),
    ).toBeUndefined();
  });

  it("lists and enforces account state drift through MCP without an entitlement", async () => {
    const { getConnectorSchema, runSystemReconcile } = await import("@dopusk/core");
    const glSys = await testDb.appDb
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", "gitlab")
      .executeTakeFirstOrThrow();
    const accountPersonId = await insertPerson("mcp.acct.disabled");
    const extAcc = await testDb.appDb
      .insertInto("external_account")
      .values({
        system_id: glSys.id,
        external_id: "gl-mcp-acct-disabled",
        login: "mcp.acct.disabled",
        person_id: accountPersonId,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await testDb.appDb
      .insertInto("external_object")
      .values({
        system_id: glSys.id,
        kind: "account",
        external_id: "gl-mcp-acct-disabled",
        name: "mcp.acct.disabled",
        attrs: JSON.stringify({ email: "mcp.acct.disabled@example.com", enabled: false }),
        seen_at: clock.now(),
      })
      .execute();

    await runSystemReconcile(testDb.appDb, glSys.id, {
      clock,
      ceiling: "observe",
      accountDirectory: "external",
      schema: getConnectorSchema("gitlab"),
      snapshotAt: clock.now(),
    });

    const driftToken = await issueToken(admin, ["mcp:drift"]);
    const listed = await call(driftToken, "list_drift", {
      kind: "account",
      system: "gitlab",
      open: true,
    });
    expect(listed.result?.isError).toBe(false);
    const { items } = driftListResponseSchema.parse(listed.result?.structuredContent);
    const found = items.find((item) => item.account?.id === Number(extAcc.id));
    expect(found).toBeDefined();
    expect(found?.entitlement).toBeUndefined();
    expect({ ...found }).toMatchObject({
      kind: "account",
      system: { code: "gitlab" },
      accountState: { actualEnabled: false, expectedEnabled: true, supported: true },
    });

    if (!found) {
      throw new Error("Expected account drift item from MCP list_drift");
    }

    const rejected = await call(driftToken, "accept_drift", { id: found.id });
    expect(rejected.result).toMatchObject({
      isError: true,
      structuredContent: { code: "conflict", reason: "account_not_acceptable" },
    });

    const enforced = await call(driftToken, "enforce_drift", { id: found.id });
    expect(enforced.result?.isError).toBe(false);
    const { taskId } = taskAcceptedSchema.parse(enforced.result?.structuredContent);
    const task = await testDb.appDb
      .selectFrom("outbox_task")
      .select(["operation", "person_id", "system_id"])
      .where("id", "=", String(taskId))
      .executeTakeFirstOrThrow();
    expect(task).toEqual({
      operation: "enable_account",
      person_id: accountPersonId,
      system_id: glSys.id,
    });
    await expectAudit(AUDIT_ACTION.DRIFT_ENFORCE_ENQUEUED, found.id, admin.personId, driftToken);
  });

  describe("offboarding and people tools", () => {
    let offboarder: Actor & { kind: "user" };
    let offboardToken: string;

    beforeAll(async () => {
      offboarder = await seedPerson("offboarder", "admin");
      offboardToken = await issueToken(offboarder, ["mcp:read", "mcp:offboard"]);
    });

    async function previewOf(token: string, personId: number) {
      const reply = await call(token, "preview_offboarding", { personId });
      expect(reply.result?.isError).toBe(false);
      return offboardPreviewSchema.parse(reply.result?.structuredContent);
    }

    it("offers the offboarding tools only to an administrator holding the offboarding scope", async () => {
      const tools = (await rpc(offboardToken, "tools/list")).result?.tools ?? [];
      expect(tools.map(({ name, annotations }) => [name, annotations])).toEqual([
        ["list_my_grants", { readOnlyHint: true }],
        ["get_person_grants", { readOnlyHint: true }],
        ["list_people", { readOnlyHint: true }],
        ["preview_offboarding", { readOnlyHint: true }],
        ["execute_offboarding", { readOnlyHint: false, destructiveHint: true }],
      ]);
      const listed: unknown = await (
        await post(offboardToken, { jsonrpc: "2.0", id: 1, method: "tools/list" })
      ).json();
      const inputs = z
        .object({
          result: z.object({
            tools: z.array(
              z.object({
                name: z.string(),
                inputSchema: z.object({ required: z.array(z.string()).optional() }),
              }),
            ),
          }),
        })
        .parse(listed);
      expect(
        inputs.result.tools
          .find(({ name }) => name === "execute_offboarding")
          ?.inputSchema.required?.sort(),
      ).toEqual(["idempotencyKey", "justification", "personId", "planDigest"]);
      expect((await call(offboardToken, "approve_offboarding", { personId: 1 })).error).toEqual({
        code: -32602,
        message: "Unknown tool",
      });

      const userToken = await storeToken(requester, ["mcp:read", "mcp:offboard"]);
      expect((await rpc(userToken, "tools/list")).result?.tools?.map(({ name }) => name)).toEqual([
        "list_my_grants",
        "get_person_grants",
        "list_people",
      ]);
      for (const token of [userToken, adminToken]) {
        expect(
          (await call(token, "preview_offboarding", { personId: owner.personId })).error?.code,
        ).toBe(-32001);
        expect((await call(token, "execute_offboarding", {})).error?.code).toBe(-32001);
      }
    });

    it("runs a previewed offboarding once per idempotency key and readies the queue only to run it", async () => {
      let readied = 0;
      const shared = handle;
      handle = createMcpHttpHandler({
        ...handlerOptions(),
        queueReady: async () => {
          readied += 1;
        },
        authenticate,
      });
      try {
        const leaver = await seedPerson("offboard-leaver");
        const plan = await previewOf(offboardToken, leaver.personId);
        expect(plan).toMatchObject({ blockers: [], outcome: "offboarded" });
        expect(readied).toBe(0);

        const args = {
          personId: leaver.personId,
          justification: "Leaves the company",
          planDigest: plan.planDigest,
          idempotencyKey: "mcp-offboard-0001",
        };
        expect(
          (
            await call(offboardToken, "execute_offboarding", {
              ...args,
              effectiveAt: "2026-07-02T10:00:00.000Z",
            })
          ).result,
        ).toMatchObject({ isError: true, structuredContent: { code: "validation" } });
        const { idempotencyKey: _omitted, ...withoutKey } = args;
        expect((await call(offboardToken, "execute_offboarding", withoutKey)).result).toMatchObject(
          {
            isError: true,
            structuredContent: { code: "validation" },
          },
        );

        const done = await call(offboardToken, "execute_offboarding", args);
        expect(done.result?.isError).toBe(false);
        expect(mcpOffboardResponseSchema.parse(done.result?.structuredContent)).toMatchObject({
          personId: leaver.personId,
          status: "offboarded",
          planDigest: plan.planDigest,
          requestId: expect.any(Number),
        });
        expect(readied).toBeGreaterThan(0);
        await expectAudit(
          AUDIT_ACTION.PERSON_OFFBOARDED,
          leaver.personId,
          offboarder.personId,
          offboardToken,
        );
        const event = await testDb.appDb
          .selectFrom("audit_event")
          .select("details")
          .where("action", "=", AUDIT_ACTION.PERSON_OFFBOARDED)
          .where("object_id", "=", String(leaver.personId))
          .executeTakeFirstOrThrow();
        expect(event.details).toMatchObject({
          planDigest: plan.planDigest,
          idempotencyKey: args.idempotencyKey,
          comment: args.justification,
        });
        expect(JSON.stringify(event.details)).not.toContain(offboardToken);

        expect((await call(offboardToken, "execute_offboarding", args)).result).toEqual(
          done.result,
        );
        expect(
          (await call(offboardToken, "execute_offboarding", { ...args, justification: "Other" }))
            .result,
        ).toMatchObject({
          isError: true,
          structuredContent: { code: "conflict", reason: "idempotency_conflict" },
        });
        const person = await testDb.appDb
          .selectFrom("person")
          .select("status")
          .where("id", "=", String(leaver.personId))
          .executeTakeFirstOrThrow();
        expect(person.status).toBe("disabled");
      } finally {
        handle = shared;
      }
    });

    it("stops the offboarding tools once the role, the credential or the sign-in is withdrawn", async () => {
      const delegate = await seedPerson("offboard-delegate", "admin");
      const kept = await seedPerson("offboard-kept");
      const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
      const lowered = await issueToken(delegate, ["mcp:offboard"]);
      await previewOf(lowered, kept.personId);
      await testDb.appDb
        .updateTable("auth_user")
        .set({ role: "user" })
        .where("id", "=", delegate.userId)
        .execute();
      expect(
        (await call(lowered, "preview_offboarding", { personId: kept.personId })).error?.code,
      ).toBe(-32001);
      expect((await call(lowered, "execute_offboarding", {})).error?.code).toBe(-32001);
      await testDb.appDb
        .updateTable("auth_user")
        .set({ role: "admin" })
        .where("id", "=", delegate.userId)
        .execute();

      const revoked = await issueToken(delegate, ["mcp:offboard"]);
      await previewOf(revoked, kept.personId);
      await testDb.ownerDb
        .updateTable("agent_token")
        .set({ revoked_at: clock.now() })
        .where("id", "=", (await readStoredCredential(revoked)).id)
        .execute();
      expect((await post(revoked, ping)).status).toBe(401);

      const banned = await issueToken(delegate, ["mcp:offboard"]);
      await previewOf(banned, kept.personId);
      await testDb.appDb
        .updateTable("auth_user")
        .set({ banned: true })
        .where("id", "=", delegate.userId)
        .execute();
      expect((await post(banned, ping)).status).toBe(401);
    });

    it("allows ten offboarding runs and sixty previews or people searches a minute", async () => {
      const limited = await seedPerson("offboard-limited", "admin");
      const token = await issueToken(limited, ["mcp:read", "mcp:offboard"]);
      for (let run = 0; run < 10; run += 1) {
        expect((await call(token, "execute_offboarding", {})).result?.structuredContent).toEqual({
          code: "validation",
        });
      }
      expect((await call(token, "execute_offboarding", {})).error?.code).toBe(-32002);
      for (let read = 0; read < 30; read += 1) {
        expect(
          (await call(token, "preview_offboarding", { personId: 999_999 })).result,
        ).toMatchObject({
          structuredContent: { code: "not_found" },
        });
        expect((await call(token, "list_people", { limit: 1 })).result?.isError).toBe(false);
      }
      expect((await call(token, "preview_offboarding", { personId: 999_999 })).error?.code).toBe(
        -32002,
      );
      expect((await call(token, "list_people", {})).error?.code).toBe(-32002);
    });

    it("finds people by email only for an administrator's agent", async () => {
      const found = await seedPerson("people-find");
      await testDb.appDb
        .updateTable("person")
        .set({ email: "people-find@example.com" })
        .where("id", "=", String(found.personId))
        .execute();
      const byEmail = await call(offboardToken, "list_people", {
        email: "people-find@example.com",
      });
      expect(peopleListResponseSchema.parse(byEmail.result?.structuredContent).items).toEqual([
        expect.objectContaining({ id: found.personId, email: "people-find@example.com" }),
      ]);

      const userToken = await issueToken(requester, ["mcp:read"]);
      expect(
        (await call(userToken, "list_people", { email: "people-find@example.com" })).result
          ?.structuredContent,
      ).toEqual({ code: "forbidden", reason: "visibility" });
      const byLogin = await call(userToken, "list_people", { q: "people-find" });
      const items = peopleListResponseSchema.parse(byLogin.result?.structuredContent).items;
      expect(items.map(({ id }) => id)).toEqual([found.personId]);
      expect(items[0]?.email).toBeUndefined();
    });
  });
});
