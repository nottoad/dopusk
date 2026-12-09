import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { loadConfig } from "@dopusk/config";
import {
  auditListResponseSchema,
  decideRecertificationItemResponseSchema,
  errorEnvelopeSchema,
  type RecertificationCampaign,
  type RecertificationItem,
  recertificationCampaignSchema,
  recertificationCampaignsResponseSchema,
  recertificationTasksResponseSchema,
} from "@dopusk/contract";
import type { Actor } from "@dopusk/core";
import {
  createApiBoss,
  type DopuskDatabase,
  grantAppRolePrivileges,
  migratePgBoss,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import type { ApiApp } from "../src/index";
import { createTestApp } from "./app";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "api-recertification-session-secret-32b",
  DOPUSK_OIDC_CLIENT_SECRET: "api-recertification-oidc-secret",
};

const TEST_YAML = `
env: test
app:
  baseUrl: https://dopusk.example.com
auth:
  providers:
    - id: keycloak
      name: Keycloak
      type: oidc
      issuer: https://idp.example.com/realms/main
      clientId: dopusk-web
      clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET
  identitySystem: keycloak
notify:
  channels: []
`;

type Who = "admin" | "owner" | "coOwner" | "holder" | "stranger";

describe("Recertification over HTTP", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  let app: ApiApp;
  const clock = new ManualClock("2026-12-09T09:00:00.000Z");
  const actors = {} as Record<Who, Actor>;
  const people = {} as Record<Who, string>;
  let current: Actor | null = null;
  let systemId: string;
  let entitlementId: string;
  let sharedEntitlementId: string;
  let holderGrant: string;
  let ownerGrant: string;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);

    const roles: Record<Who, "admin" | "user"> = {
      admin: "admin",
      owner: "user",
      coOwner: "user",
      holder: "user",
      stranger: "user",
    };
    for (const who of Object.keys(roles) as Who[]) {
      const login = `api.recert.${who.toLowerCase()}`;
      const person = await db
        .insertInto("person")
        .values({ login, full_name: login, email: `${login}@example.com` })
        .returning("id")
        .executeTakeFirstOrThrow();
      people[who] = person.id;
      actors[who] = {
        kind: "user",
        userId: `u-${login}`,
        personId: Number(person.id),
        login,
        role: roles[who],
        locale: "en",
      };
    }

    systemId = (
      await db
        .insertInto("target_system")
        .values({ code: "recert-api", name: "Recert API", connector_type: "gitlab", mark: 0 })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const entitlement = async (code: string) =>
      (
        await db
          .insertInto("entitlement")
          .values({
            system_id: systemId,
            code,
            name: code,
            external_ref: JSON.stringify({ object: `group:${code}` }),
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
    entitlementId = await entitlement("recert-api-a");
    sharedEntitlementId = await entitlement("recert-api-shared");
    await db
      .insertInto("entitlement_owner")
      .values([
        { entitlement_id: entitlementId, person_id: people.owner },
        { entitlement_id: sharedEntitlementId, person_id: people.owner },
        { entitlement_id: sharedEntitlementId, person_id: people.coOwner },
      ])
      .execute();
    const grant = async (person: string, entitlement: string) =>
      (
        await db
          .insertInto("access_grant")
          .values({
            person_id: person,
            entitlement_id: entitlement,
            origin: "import",
            status: "active",
            valid_from: clock.now(),
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
    holderGrant = await grant(people.holder, entitlementId);
    ownerGrant = await grant(people.owner, sharedEntitlementId);

    boss = createApiBoss(testDb.appUrl);
    boss.on("error", () => {});
    app = createTestApp({
      config: loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML, warn: () => {} }),
      db,
      clock,
      boss,
      resolveActor: async () => current,
    });
  }, 60_000);

  afterAll(async () => {
    await app?.stop().catch(() => {});
    await boss?.stop().catch(() => {});
    await testDb?.stop();
  });

  const send = (who: Who, method: string, path: string, body?: unknown): Promise<Response> => {
    current = actors[who];
    return app.handle(
      new Request(`http://localhost${path}`, {
        method,
        ...(body === undefined
          ? {}
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      }),
    );
  };

  async function envelope(response: Response) {
    return errorEnvelopeSchema.parse(await response.json());
  }

  async function createCampaign(
    title: string,
    scope: unknown = { kind: "all" },
  ): Promise<RecertificationCampaign> {
    const response = await send("admin", "POST", "/api/recertification/campaigns", {
      title,
      scope,
    });
    expect(response.status).toBe(201);
    return recertificationCampaignSchema.parse(await response.json());
  }

  async function tasksOf(who: Who, campaignId: number): Promise<RecertificationItem[]> {
    const response = await send(
      who,
      "GET",
      `/api/recertification/tasks?campaignId=${campaignId}&status=pending`,
    );
    expect(response.status).toBe(200);
    return recertificationTasksResponseSchema.parse(await response.json()).items;
  }

  const decidePath = (itemId: number) => `/api/recertification/items/${itemId}/decide`;

  it("refuses a campaign while recertification is turned off", async () => {
    const response = await send("admin", "POST", "/api/recertification/campaigns", {
      title: "Too early",
      scope: { kind: "all" },
    });
    expect(response.status).toBe(409);
    expect(await envelope(response)).toMatchObject({
      code: "conflict",
      details: { reason: "recertification_disabled" },
    });

    await db
      .insertInto("setting")
      .values({
        key: "recertificationEnabled",
        value: "true",
        revision: 1,
        updated_at: clock.now(),
      })
      .execute();
  });

  it("opens a campaign over a snapshot of the active grants and lists it for admins only", async () => {
    const campaign = await createCampaign("Autumn review");
    expect(campaign).toMatchObject({
      title: "Autumn review",
      scope: { kind: "all" },
      status: "open",
      dueAt: "2026-12-23T09:00:00.000Z",
      createdBy: { login: "api.recert.admin" },
      counts: { total: 2, pending: 2, confirmed: 0, revoked: 0, skipped: 0 },
    });

    const list = await send("admin", "GET", "/api/recertification/campaigns?status=open");
    expect(list.status).toBe(200);
    expect(
      recertificationCampaignsResponseSchema.parse(await list.json()).items.map(({ id }) => id),
    ).toEqual([campaign.id]);

    const forbidden = await send("owner", "GET", "/api/recertification/campaigns");
    expect(forbidden.status).toBe(403);
    expect(await envelope(forbidden)).toMatchObject({ details: { reason: "admin_required" } });

    const cancelled = await send(
      "admin",
      "POST",
      `/api/recertification/campaigns/${campaign.id}/cancel`,
    );
    expect(cancelled.status).toBe(200);
    expect(recertificationCampaignSchema.parse(await cancelled.json())).toMatchObject({
      status: "cancelled",
      counts: { total: 2, pending: 0, skipped: 2 },
    });

    const again = await send(
      "admin",
      "POST",
      `/api/recertification/campaigns/${campaign.id}/cancel`,
    );
    expect(again.status).toBe(409);
    expect(await envelope(again)).toMatchObject({
      details: { reason: "recertification_campaign_not_open" },
    });
    expect(
      (await send("admin", "POST", "/api/recertification/campaigns/999999/cancel")).status,
    ).toBe(404);
    expect(
      (await send("owner", "POST", `/api/recertification/campaigns/${campaign.id}/cancel`)).status,
    ).toBe(403);
  });

  it("rejects malformed input with the validation envelope", async () => {
    const cases: Array<[string, string, unknown]> = [
      ["POST", "/api/recertification/campaigns", { title: "", scope: { kind: "all" } }],
      ["POST", "/api/recertification/campaigns", { title: "Review", scope: { kind: "team" } }],
      [
        "POST",
        "/api/recertification/campaigns",
        { title: "Review", scope: { kind: "system", systemId: 0 } },
      ],
      ["POST", "/api/recertification/campaigns", { title: "Review" }],
      ["POST", decidePath(1), { action: "approve" }],
      ["POST", decidePath(1), { action: "confirm", note: "x".repeat(1001) }],
      ["POST", "/api/recertification/items/abc/decide", { action: "confirm" }],
      ["GET", "/api/recertification/tasks?status=done", undefined],
      ["GET", "/api/recertification/tasks?limit=0", undefined],
      ["GET", "/api/recertification/campaigns?scopeKind=team", undefined],
      ["POST", "/api/recertification/campaigns/abc/cancel", undefined],
    ];
    for (const [method, path, body] of cases) {
      const response = await send("admin", method, path, body);
      expect(`${method} ${path} ${response.status}`).toBe(`${method} ${path} 422`);
      expect((await envelope(response)).code).toBe("validation");
    }

    const past = await send("admin", "POST", "/api/recertification/campaigns", {
      title: "In the past",
      scope: { kind: "all" },
      dueAt: "2026-12-01T00:00:00Z",
    });
    expect(past.status).toBe(422);
    const missing = await send("admin", "POST", "/api/recertification/campaigns", {
      title: "No such system",
      scope: { kind: "system", systemId: 999999 },
    });
    expect(missing.status).toBe(404);
  });

  it("shows each caller the tasks they may decide and refuses everybody else", async () => {
    const campaign = await createCampaign("Decisions");
    const holderItem = (await tasksOf("owner", campaign.id)).find(
      (task) => task.grant.id === Number(holderGrant),
    );
    expect(holderItem).toBeDefined();
    const itemId = holderItem?.id ?? 0;

    // The owner of the item decides it; the system sees no other task for them.
    expect((await tasksOf("owner", campaign.id)).map((task) => task.grant.id)).toEqual([
      Number(holderGrant),
    ]);
    // A co-owner decides the task of the owner's access, not the other way round.
    expect((await tasksOf("coOwner", campaign.id)).map((task) => task.grant.id)).toEqual([
      Number(ownerGrant),
    ]);
    expect(await tasksOf("holder", campaign.id)).toEqual([]);
    expect(await tasksOf("stranger", campaign.id)).toEqual([]);
    expect((await tasksOf("admin", campaign.id)).map((task) => task.grant.id).sort()).toEqual(
      [Number(holderGrant), Number(ownerGrant)].sort(),
    );

    const stranger = await send("stranger", "POST", decidePath(itemId), { action: "confirm" });
    expect(stranger.status).toBe(403);
    expect(await envelope(stranger)).toMatchObject({ details: { reason: "owner_required" } });
    const own = await send("holder", "POST", decidePath(itemId), { action: "confirm" });
    expect(own.status).toBe(403);
    expect(await envelope(own)).toMatchObject({
      details: { reason: "recertification_own_access" },
    });
    expect((await send("admin", "POST", decidePath(999999), { action: "confirm" })).status).toBe(
      404,
    );

    const confirmed = await send("owner", "POST", decidePath(itemId), {
      action: "confirm",
      note: "Still needed",
    });
    expect(confirmed.status).toBe(200);
    expect(
      decideRecertificationItemResponseSchema.parse(await confirmed.json()).item,
    ).toMatchObject({
      id: itemId,
      status: "confirmed",
      decidedBy: { login: "api.recert.owner" },
      decisionNote: "Still needed",
    });

    const repeated = await send("owner", "POST", decidePath(itemId), { action: "revoke" });
    expect(repeated.status).toBe(409);
    expect(await envelope(repeated)).toMatchObject({ details: { reason: "item_not_pending" } });
  });

  it("revokes through the queue and leaves a co-owner's access to a peer request", async () => {
    const campaign = await createCampaign("Revocations");
    const items = await tasksOf("admin", campaign.id);
    const ownerItem = items.find((task) => task.grant.id === Number(ownerGrant));
    const holderItem = items.find((task) => task.grant.id === Number(holderGrant));

    const peer = await send("coOwner", "POST", decidePath(ownerItem?.id ?? 0), {
      action: "revoke",
    });
    expect(peer.status).toBe(409);
    expect(await envelope(peer)).toMatchObject({
      details: { reason: "recertification_peer_approval_required" },
    });
    const untouched = await db
      .selectFrom("access_grant")
      .select("status")
      .where("id", "=", ownerGrant)
      .executeTakeFirstOrThrow();
    expect(untouched.status).toBe("active");

    const revoked = await send("owner", "POST", decidePath(holderItem?.id ?? 0), {
      action: "revoke",
      note: "Left the project",
    });
    expect(revoked.status).toBe(200);
    expect(decideRecertificationItemResponseSchema.parse(await revoked.json()).item).toMatchObject({
      status: "revoked",
      grant: { status: "revoking" },
    });
    expect(
      await db
        .selectFrom("outbox_task")
        .select(["operation", "status", "requested_by"])
        .where("grant_id", "=", holderGrant)
        .execute(),
    ).toEqual([{ operation: "sync_grant", status: "queued", requested_by: people.owner }]);

    const byAdmin = await send("admin", "POST", decidePath(ownerItem?.id ?? 0), {
      action: "revoke",
    });
    expect(byAdmin.status).toBe(200);
  });

  it("serves the recertification events through the audit log", async () => {
    const response = await send(
      "admin",
      "GET",
      "/api/audit?action=recertification.item_decided&objectType=recertification_item",
    );
    expect(response.status).toBe(200);
    const events = auditListResponseSchema.parse(await response.json()).items;
    expect(events.length).toBeGreaterThanOrEqual(3);
    expect(events.every((event) => event.action === "recertification.item_decided")).toBe(true);

    const created = await send(
      "admin",
      "GET",
      "/api/audit?action=recertification.campaign_created&objectType=recertification_campaign",
    );
    expect(auditListResponseSchema.parse(await created.json()).items.length).toBe(3);
  });
});
