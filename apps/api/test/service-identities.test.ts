import { afterAll, beforeAll, describe, expect, it } from "bun:test";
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

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: APP_ORIGIN,
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "api-service-identities-secret-32b",
  DOPUSK_OIDC_CLIENT_SECRET: "api-service-identities-oidc-secret",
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
    reconcileCeiling: observe
`;

describe("service identities HTTP API (R1)", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  let config: AppConfig;
  let app: ReturnType<typeof createApp>;
  const clock = new ManualClock(new Date());
  const cookies: Record<"owner" | "peer" | "admin", string> = { owner: "", peer: "", admin: "" };
  const personIds: Record<"owner" | "peer" | "admin", string> = { owner: "", peer: "", admin: "" };
  let kcSystemId: string;
  let glSystemId: string;
  let kcEntId: string;
  let glEntId: string;
  let nextClient = 0;

  async function setSetting(key: string, value: unknown | undefined) {
    if (value === undefined) {
      await db.deleteFrom("setting").where("key", "=", key).execute();
      return;
    }
    const serialized = JSON.stringify(value);
    await db
      .insertInto("setting")
      .values({ key, value: serialized })
      .onConflict((oc) => oc.column("key").doUpdateSet({ value: serialized }))
      .execute();
  }

  async function seedUser(login: string, role: "admin" | "user") {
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
    return {
      personId,
      cookie: `${authContext.authCookies.sessionToken.name}=${token}.${signature}`,
    };
  }

  function panel(
    method: string,
    path: string,
    who: keyof typeof cookies,
    body?: unknown,
  ): Promise<Response> {
    return app.handle(
      new Request(`${APP_ORIGIN}${path}`, {
        method,
        headers: {
          cookie: cookies[who],
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  }

  function mcpCall(
    token: string,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<Response> {
    nextClient += 1;
    return app.handle(
      new Request(`${APP_ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "mcp-protocol-version": "2025-11-25",
          "x-forwarded-for": `198.51.100.${nextClient}`,
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: nextClient,
          method: "tools/call",
          params: { name: toolName, arguments: args },
        }),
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

    const owner = await seedUser("svc.owner", "user");
    const peer = await seedUser("svc.peer", "user");
    const admin = await seedUser("svc.admin", "admin");
    cookies.owner = owner.cookie;
    cookies.peer = peer.cookie;
    cookies.admin = admin.cookie;
    personIds.owner = owner.personId;
    personIds.peer = peer.personId;
    personIds.admin = admin.personId;

    const systems = await db.selectFrom("target_system").select(["id", "code"]).execute();
    kcSystemId = systems.find((s) => s.code === "keycloak")?.id ?? "";
    glSystemId = systems.find((s) => s.code === "gitlab")?.id ?? "";

    kcEntId = (
      await db
        .insertInto("entitlement")
        .values({
          system_id: kcSystemId,
          code: "kc-deploy",
          name: "KC Deploy",
          external_ref: JSON.stringify({ object: "/kc-deploy" }),
          approval_class: "standard",
          term_policy: "perpetual",
          is_requestable: true,
          reconcile_mode: "observe",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    glEntId = (
      await db
        .insertInto("entitlement")
        .values({
          system_id: glSystemId,
          code: "gl-deploy",
          name: "GL Deploy",
          external_ref: JSON.stringify({ object: "group/deploy", level: "developer" }),
          approval_class: "standard",
          term_policy: "perpetual",
          is_requestable: true,
          reconcile_mode: "observe",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    // Make owner an entitlement owner of kcEnt to verify separation of duties over HTTP & MCP.
    await db
      .insertInto("entitlement_owner")
      .values({ entitlement_id: kcEntId, person_id: personIds.owner })
      .execute();
    await setSetting("requestForOthers", "admins");
    await setSetting("accessVisibility", "admins");
    await setSetting("requestVisibility", "participants");
  }, 120_000);

  afterAll(async () => {
    await app?.stop();
    await boss?.stop().catch(() => {});
    await testDb?.stop();
  }, 60_000);

  it("gates creation behind serviceIdentitiesEnabled, lists and updates owner via admin routes, and enforces foreign 404 on retire", async () => {
    await setSetting("serviceIdentitiesEnabled", undefined);
    const disabled = await panel("POST", "/api/me/service-identities", "owner", {
      login: "http-bot-off",
      fullName: "Off Bot",
      purpose: "Should fail",
    });
    expect(disabled.status).toBe(403);
    expect(await disabled.json()).toMatchObject({
      code: "forbidden",
      details: { reason: "service_identities_disabled" },
    });

    await setSetting("serviceIdentitiesEnabled", true);
    const created = await panel("POST", "/api/me/service-identities", "owner", {
      login: "http-bot-1",
      fullName: "HTTP Bot 1",
      purpose: "CI pipeline",
    });
    expect(created.status).toBe(201);
    const svc = (await created.json()) as {
      id: number;
      login: string;
      status: string;
      owner?: { id: number };
      purpose?: string;
    };
    expect(svc.login).toBe("http-bot-1");
    expect(svc.status).toBe("active");
    expect(svc.owner?.id).toBe(Number(personIds.owner));
    expect(svc.purpose).toBe("CI pipeline");

    const mine = await panel("GET", "/api/me/service-identities", "owner");
    expect(mine.status).toBe(200);
    expect(
      ((await mine.json()) as { items: Array<{ id: number }> }).items.map((item) => item.id),
    ).toContain(svc.id);

    const peerRetire = await panel(
      "POST",
      `/api/me/service-identities/${svc.id}/retire`,
      "peer",
      {},
    );
    expect(peerRetire.status).toBe(404);

    // Ownerless service person appears in admin list; assigning owner works when no auth_user.
    const ownerless = await db
      .insertInto("person")
      .values({
        login: "legacy-bot",
        full_name: "Legacy Bot",
        email: null,
        kind: "service",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const adminList = await panel("GET", "/api/admin/service-identities", "admin");
    expect(adminList.status).toBe(200);
    const adminItems = (
      (await adminList.json()) as { items: Array<{ id: number; owner?: { id: number } }> }
    ).items;
    expect(adminItems.some((item) => item.id === Number(ownerless.id) && !item.owner)).toBe(true);

    const filtered = await panel(
      "GET",
      `/api/admin/service-identities?ownerId=${personIds.owner}`,
      "admin",
    );
    expect(filtered.status).toBe(200);
    expect(
      ((await filtered.json()) as { items: Array<{ id: number }> }).items.every(
        (item) => item.id === svc.id,
      ),
    ).toBe(true);

    const setOwner = await panel(
      "PUT",
      `/api/admin/service-identities/${ownerless.id}/owner`,
      "admin",
      {
        ownerId: Number(personIds.peer),
      },
    );
    expect(setOwner.status).toBe(200);
    expect(((await setOwner.json()) as { owner?: { id: number } }).owner?.id).toBe(
      Number(personIds.peer),
    );

    // Admin retire disables ownerless-now-peer service identity.
    const adminRetired = await panel(
      "POST",
      `/api/admin/service-identities/${ownerless.id}/retire`,
      "admin",
      { justification: "Decommissioned" },
    );
    expect(adminRetired.status).toBe(201);
    expect(((await adminRetired.json()) as { kind: string }).kind).toBe("offboarding");
  });

  it("enforces request, separation of duties (HTTP and MCP), grants/giveUp, retire, and agent credential label end-to-end", async () => {
    await setSetting("serviceIdentitiesEnabled", true);
    await setSetting("agentsEnabled", true);

    const createdRes = await panel("POST", "/api/me/service-identities", "owner", {
      login: "http-bot-flow",
      fullName: "HTTP Flow Bot",
      purpose: "Deployment automation",
    });
    expect(createdRes.status).toBe(201);
    const svc = (await createdRes.json()) as { id: number };

    // Missing account in GitLab -> 409 service_account_missing.
    const missingAccRes = await panel("POST", "/api/requests", "owner", {
      beneficiaryId: svc.id,
      justification: "Need GitLab",
      items: [{ entitlementId: Number(glEntId), perpetual: true }],
    });
    expect(missingAccRes.status).toBe(409);
    expect(await missingAccRes.json()).toMatchObject({
      code: "conflict",
      details: { reason: "service_account_missing" },
    });

    // Link Keycloak account so request succeeds without requestForOthers.
    await db
      .insertInto("external_account")
      .values({
        system_id: kcSystemId,
        external_id: "kc-http-bot-flow",
        login: "http-bot-flow",
        person_id: String(svc.id),
      })
      .execute();

    const reqRes = await panel("POST", "/api/requests", "owner", {
      beneficiaryId: svc.id,
      justification: "Need Keycloak group",
      items: [{ entitlementId: Number(kcEntId), perpetual: true }],
    });
    expect(reqRes.status).toBe(201);
    const reqDetail = (await reqRes.json()) as { id: number };
    const cancelRes = await panel("POST", `/api/requests/${reqDetail.id}/cancel`, "owner", {});
    expect(cancelRes.status).toBe(200);

    // Third party (admin) submits the request so owner is neither author nor beneficiary — only S's owner.
    const sodReqRes = await panel("POST", "/api/requests", "admin", {
      beneficiaryId: svc.id,
      justification: "Third party opens request for S",
      items: [{ entitlementId: Number(kcEntId), perpetual: true }],
    });
    expect(sodReqRes.status).toBe(201);
    const sodReqDetail = (await sodReqRes.json()) as {
      id: number;
      items: Array<{ id: number }>;
    };
    const itemId = sodReqDetail.items[0]?.id;
    expect(itemId).toBeNumber();

    // Owner cannot decide own S item via HTTP (custodian SoD, independent of author check).
    const httpDecide = await panel("POST", `/api/request-items/${itemId}/decision`, "owner", {
      decision: "approved",
    });
    expect(httpDecide.status).toBe(403);
    expect(await httpDecide.json()).toMatchObject({
      code: "forbidden",
      details: { reason: "own_request" },
    });

    // Issue agent credential with label, verify label in me & admin lists, and verify MCP also refuses own_request.
    const credRes = await panel("POST", "/api/me/agent-credentials", "owner", {
      label: "CI review helper",
      scopes: ["mcp:read", "mcp:approve"],
      ttlDays: 30,
    });
    expect(credRes.status).toBe(201);
    const credBody = (await credRes.json()) as {
      credential: { id: string; label?: string };
      token: string;
    };
    expect(credBody.credential.label).toBe("CI review helper");

    const myCreds = (await (await panel("GET", "/api/me/agent-credentials", "owner")).json()) as {
      items: Array<{ id: string; label?: string }>;
    };
    expect(myCreds.items.find((c) => c.id === credBody.credential.id)?.label).toBe(
      "CI review helper",
    );

    const adminCreds = (await (
      await panel("GET", "/api/admin/agent-credentials", "admin")
    ).json()) as {
      items: Array<{ id: string; label?: string }>;
    };
    expect(adminCreds.items.find((c) => c.id === credBody.credential.id)?.label).toBe(
      "CI review helper",
    );

    const mcpDecideRes = await mcpCall(credBody.token, "decide_request_item", {
      itemId,
      decision: "approved",
    });
    expect(mcpDecideRes.status).toBe(200);
    const mcpDecideJson = (await mcpDecideRes.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    expect(mcpDecideJson.result?.isError).toBe(true);
    expect(JSON.stringify(mcpDecideJson.result?.content)).toContain("own_request");

    // Seed an active grant for S, verify it shows in /api/grants/mine with holder, and owner can giveUp.
    const grant = await db
      .insertInto("access_grant")
      .values({
        person_id: String(svc.id),
        entitlement_id: kcEntId,
        status: "active",
        origin: "import",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const myGrants = (await (await panel("GET", "/api/grants/mine", "owner")).json()) as {
      items: Array<{ id: number; holder?: { id: number; login: string } }>;
    };
    const svcGrant = myGrants.items.find((g) => g.id === Number(grant.id));
    expect(svcGrant?.holder?.id).toBe(svc.id);
    expect(svcGrant?.holder?.login).toBe("http-bot-flow");

    const giveUpRes = await panel("POST", `/api/grants/${grant.id}/revoke`, "owner", {
      giveUp: true,
    });
    expect(giveUpRes.status).toBe(200);
    expect(await giveUpRes.json()).toMatchObject({
      status: "revoking",
      revokeReason: "given_up",
    });

    // Owner retires S via /api/me/service-identities/:id/retire.
    const retiredRes = await panel(
      "POST",
      `/api/me/service-identities/${svc.id}/retire`,
      "owner",
      {},
    );
    expect(retiredRes.status).toBe(201);
    expect(((await retiredRes.json()) as { kind: string }).kind).toBe("offboarding");
  });

  it("exposes owned serviceIdentities on GET /api/people/:id only to self and admin, and reflects flags in effective settings", async () => {
    await setSetting("serviceIdentitiesEnabled", false);
    await setSetting("agentsEnabled", false);

    const effOff = (await (await panel("GET", "/api/settings/effective", "owner")).json()) as {
      serviceIdentitiesEnabled: boolean;
      agentsEnabled: boolean;
    };
    expect(effOff.serviceIdentitiesEnabled).toBe(false);
    expect(effOff.agentsEnabled).toBe(false);

    await setSetting("serviceIdentitiesEnabled", true);
    await setSetting("agentsEnabled", true);

    const effOn = (await (await panel("GET", "/api/settings/effective", "owner")).json()) as {
      serviceIdentitiesEnabled: boolean;
      agentsEnabled: boolean;
    };
    expect(effOn.serviceIdentitiesEnabled).toBe(true);
    expect(effOn.agentsEnabled).toBe(true);

    const createRes = await panel("POST", "/api/me/service-identities", "owner", {
      login: "http-card-bot",
      fullName: "Card Bot",
      purpose: "Nightly backups",
    });
    expect(createRes.status).toBe(201);
    const svc = (await createRes.json()) as { id: number };

    // People directory includes owner on service identities.
    const listRes = await panel("GET", "/api/people?kind=service", "peer");
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      items: Array<{ id: number; owner?: { id: number; login: string } }>;
    };
    expect(listBody.items.find((p) => p.id === svc.id)?.owner).toMatchObject({
      id: Number(personIds.owner),
      login: "svc.owner",
    });

    // Service identity card exposes owner and purpose.
    const svcCard = (await (await panel("GET", `/api/people/${svc.id}`, "peer")).json()) as {
      person: { owner?: { id: number }; purpose?: string };
    };
    expect(svcCard.person.owner?.id).toBe(Number(personIds.owner));
    expect(svcCard.person.purpose).toBe("Nightly backups");

    // Owner's person card exposes serviceIdentities to self and admin, but omits it for peer.
    const selfCard = (await (
      await panel("GET", `/api/people/${personIds.owner}`, "owner")
    ).json()) as { serviceIdentities?: Array<{ id: number; login: string }> };
    expect(selfCard.serviceIdentities?.some((item) => item.id === svc.id)).toBe(true);

    const adminCard = (await (
      await panel("GET", `/api/people/${personIds.owner}`, "admin")
    ).json()) as { serviceIdentities?: Array<{ id: number; login: string }> };
    expect(adminCard.serviceIdentities?.some((item) => item.id === svc.id)).toBe(true);

    const peerCard = (await (
      await panel("GET", `/api/people/${personIds.owner}`, "peer")
    ).json()) as Record<string, unknown>;
    expect("serviceIdentities" in peerCard).toBe(false);
  });
});
