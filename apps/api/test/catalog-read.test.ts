import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import {
  type ApplyState,
  adminCatalogListResponseSchema,
  adminEntitlementDetailSchema,
  type ConnectorErrorReason,
  catalogDetailSchema,
  catalogListResponseSchema,
  errorEnvelopeSchema,
  type OwnerPerson,
} from "@dopusk/contract";
import type { Actor } from "@dopusk/core";
import {
  createApiBoss,
  type DB,
  type DopuskDatabase,
  grantAppRolePrivileges,
  type Json,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { sql, type Transaction } from "kysely";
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
  DOPUSK_AUTH_SECRET: "api-catalog-read-session-secret-32b",
  DOPUSK_OIDC_CLIENT_SECRET: "api-catalog-read-oidc-secret-value",
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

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
systems:
  - code: keycloak
    name: Keycloak
    type: keycloak
    connection:
      baseUrl: https://idp.example.com
      realm: main
    secrets:
      clientSecret: KC_READ_TEST_SECRET
    reconcileCeiling: enforce
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://git.example.com
    secrets:
      token: GL_READ_TEST_SECRET
    reconcileCeiling: observe
notify:
  channels: []
`;

function makeTestConfig(): AppConfig {
  return loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML });
}

interface AuditRow {
  id: string;
  action: string;
  actor_login: string;
  object_type: string;
  details: Record<string, unknown>;
}

describe("Catalog reading, access cards and owners", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  let app: ApiApp;
  const clock = new ManualClock("2026-06-20T09:00:00.000Z");

  interface SeedIds {
    alpha: number;
    beta: number;
    gamma: number;
    delta: number;
    epsilon: number;
    zeta: number;
    user1AlphaGrant: number;
    user2BetaGrant: number;
    user2ZetaGrant: number;
    user1BetaItem: number;
    user1BetaRequest: number;
  }
  const ids = {} as SeedIds;
  const people: Record<string, number> = {};

  const actors: Record<string, Actor> = {};

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);

    const config = makeTestConfig();
    await syncTargetSystems(db, config.systems);
    const systemId = async (code: string) =>
      (
        await db
          .selectFrom("target_system")
          .select("id")
          .where("code", "=", code)
          .executeTakeFirstOrThrow()
      ).id;

    const insertPerson = async (login: string, status: "active" | "disabled" = "active") =>
      Number(
        (
          await db
            .insertInto("person")
            .values({
              login,
              full_name: login.replace(".", " "),
              email: `${login}@example.com`,
              kind: "employee",
              status,
              ...(status === "disabled" ? { disabled_at: clock.now() } : {}),
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id,
      );
    for (const login of [
      "read.admin",
      "read.sysowner",
      "read.entowner",
      "read.user1",
      "read.user2",
      "read.offboarded",
    ]) {
      people[login] = await insertPerson(
        login,
        login === "read.offboarded" ? "disabled" : "active",
      );
    }
    for (const [key, login, role] of [
      ["admin", "read.admin", "admin"],
      ["sysowner", "read.sysowner", "user"],
      ["entowner", "read.entowner", "user"],
      ["user1", "read.user1", "user"],
      ["user2", "read.user2", "user"],
    ] as const) {
      actors[key] = {
        kind: "user",
        userId: `read-${key}`,
        personId: people[login] ?? 0,
        login,
        role,
        locale: "ru",
      };
    }

    const kc = await systemId("keycloak");
    const gl = await systemId("gitlab");
    await db
      .insertInto("system_owner")
      .values({ system_id: kc, person_id: String(people["read.sysowner"]) })
      .execute();

    const entitlement = async (values: {
      system: string;
      code: string;
      name: string;
      description?: string;
      tags?: string[];
      externalRef: Json;
      approvalClass?: "standard" | "privileged";
      term?: { defaultTermDays: number; maxTermDays: number };
      approvalsRequired?: 1 | 2;
      isRequestable?: boolean;
      reconcileMode?: "off" | "observe" | "enforce";
      retired?: boolean;
    }) =>
      Number(
        (
          await db
            .insertInto("entitlement")
            .values({
              system_id: values.system,
              code: values.code,
              name: values.name,
              description: values.description ?? null,
              tags: values.tags ?? [],
              external_ref: values.externalRef,
              approval_class: values.approvalClass ?? "standard",
              term_policy: values.term ? "fixed" : "class",
              default_term_days: values.term?.defaultTermDays ?? null,
              max_term_days: values.term?.maxTermDays ?? null,
              approvals_required: values.approvalsRequired ?? null,
              is_requestable: values.isRequestable ?? true,
              reconcile_mode: values.reconcileMode ?? "observe",
              ...(values.retired ? { retired_at: clock.now() } : {}),
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id,
      );

    ids.alpha = await entitlement({
      system: kc,
      code: "alpha",
      name: "Alpha Ops",
      description: "Operations group",
      tags: ["prod", "read-only", "финансы"],
      externalRef: { object: "/alpha", realmRoles: ["ops-reader"] },
    });
    ids.beta = await entitlement({
      system: gl,
      code: "beta",
      name: "Beta Repo",
      description: "Core repository",
      tags: ["prod"],
      externalRef: { object: "group:team/beta", level: "developer" },
      approvalClass: "privileged",
      term: { defaultTermDays: 10, maxTermDays: 30 },
      approvalsRequired: 2,
      reconcileMode: "enforce",
    });
    ids.gamma = await entitlement({
      system: kc,
      code: "gamma",
      name: "Gamma Draft",
      tags: ["draft-only"],
      externalRef: { object: "/gamma" },
      isRequestable: false,
      reconcileMode: "off",
    });
    ids.delta = await entitlement({
      system: kc,
      code: "delta",
      name: "Delta Retired",
      tags: ["retired-only"],
      externalRef: { object: "/delta" },
      retired: true,
    });
    ids.epsilon = await entitlement({
      system: gl,
      code: "epsilon",
      name: "Epsilon Enforce",
      externalRef: { object: "group:team/epsilon", level: "developer" },
      reconcileMode: "enforce",
    });
    ids.zeta = await entitlement({
      system: kc,
      code: "zeta",
      name: "Zeta Enforce",
      externalRef: { object: "/zeta" },
      reconcileMode: "enforce",
    });
    await db
      .insertInto("entitlement_owner")
      .values({
        entitlement_id: String(ids.beta),
        person_id: String(people["read.entowner"]),
      })
      .execute();

    const expiresAt = new Date("2027-03-01T00:00:00.000Z");
    const grant = (person: string, entitlement: number, expires?: Date) =>
      db
        .insertInto("access_grant")
        .values({
          person_id: String(people[person]),
          entitlement_id: String(entitlement),
          origin: "import",
          status: "active",
          ...(expires ? { expires_at: expires } : {}),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
    ids.user1AlphaGrant = Number((await grant("read.user1", ids.alpha ?? 0, expiresAt)).id);
    ids.user2BetaGrant = Number((await grant("read.user2", ids.beta ?? 0)).id);
    ids.user2ZetaGrant = Number((await grant("read.user2", ids.zeta ?? 0)).id);

    await testDb.appDb.transaction().execute(async (trx: Transaction<DB>) => {
      // An earlier request without items, so the pending request and its item get different ids.
      await trx
        .insertInto("request")
        .values({
          author_id: String(people["read.user2"]),
          beneficiary_id: String(people["read.user2"]),
          justification: "Unrelated request",
        })
        .execute();
      const request = await trx
        .insertInto("request")
        .values({
          author_id: String(people["read.user1"]),
          beneficiary_id: String(people["read.user1"]),
          justification: "Need repo access",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const item = await trx
        .insertInto("request_item")
        .values({ request_id: request.id, entitlement_id: String(ids.beta ?? 0) })
        .returning("id")
        .executeTakeFirstOrThrow();
      ids.user1BetaItem = Number(item.id);
      ids.user1BetaRequest = Number(request.id);
    });

    let taskSeq = 0;
    const applyTask = (entitlement: number, status: "queued" | "done" | "failed") =>
      db
        .insertInto("outbox_task")
        .values({
          operation: "apply_entitlement",
          entitlement_id: String(entitlement),
          idempotency_key: `apply_entitlement:${entitlement}:${++taskSeq}`,
          status,
          ...(status === "queued" ? {} : { finished_at: clock.now() }),
        })
        .execute();
    await applyTask(ids.alpha ?? 0, "done");
    await applyTask(ids.beta ?? 0, "done");
    await applyTask(ids.beta ?? 0, "failed");
    await applyTask(ids.epsilon ?? 0, "failed");

    boss = createApiBoss(testDb.appUrl);
    app = createTestApp({
      config,
      db,
      clock,
      boss,
      resolveActor: async (request) => actors[request.headers.get("x-test-actor") ?? ""] ?? null,
    });
  }, 120_000);

  afterAll(async () => {
    await app?.stop().catch(() => {});
    await testDb?.stop();
  }, 60_000);

  async function call(
    method: string,
    path: string,
    actor?: string,
    body?: unknown,
  ): Promise<{ status: number; body: unknown }> {
    const res = await app.handle(
      new Request(`http://localhost${path}`, {
        method,
        headers: {
          ...(actor ? { "x-test-actor": actor } : {}),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  const list = async (query: string, actor = "user1", forId?: number) =>
    catalogListResponseSchema.parse(
      (
        await call(
          "GET",
          `/api/catalog${query}${forId !== undefined ? `${query ? "&" : "?"}for=${forId}` : ""}`,
          actor,
        )
      ).body,
    );

  const adminList = async (query = "", actor = "admin") =>
    adminCatalogListResponseSchema.parse(
      (await call("GET", `/api/admin/catalog${query}`, actor)).body,
    );

  const owner = (login: string, inherited: boolean): OwnerPerson => ({
    id: people[login] ?? 0,
    login,
    fullName: login.replace(".", " "),
    inherited,
  });

  async function auditRows(objectType: string, objectId: number): Promise<AuditRow[]> {
    const rows = await sql<AuditRow>`
      SELECT id::text AS id, action, actor_login, object_type, details
      FROM audit_event
      WHERE object_type = ${objectType} AND object_id = ${String(objectId)}::bigint
      ORDER BY audit_event.id
    `.execute(db);
    return rows.rows;
  }

  it("filters both catalog lists by the intersection of normalized tags", async () => {
    const query = `?tag=${encodeURIComponent(" PROD ")}&tag=${encodeURIComponent("ФИНАНСЫ")}`;
    expect((await list(query)).items.map((item) => item.id)).toEqual([ids.alpha]);
    expect((await adminList(query)).items.map((item) => item.id)).toEqual([ids.alpha]);
    expect((await list("?tag=prod")).items.map((item) => item.id)).toEqual([ids.alpha, ids.beta]);
    expect((await list(query)).items[0]).toHaveProperty("tags", ["prod", "read-only", "финансы"]);
    expect((await adminList(query)).items[0]).toHaveProperty("tags", [
      "prod",
      "read-only",
      "финансы",
    ]);
    const publicDetail = await call("GET", `/api/catalog/${ids.alpha}`, "user1");
    expect(publicDetail.body).toHaveProperty("tags", ["prod", "read-only", "финансы"]);
    const adminDetail = await call("GET", `/api/admin/entitlements/${ids.alpha}`, "admin");
    expect(adminDetail.body).toHaveProperty("tags", ["prod", "read-only", "финансы"]);
  });

  it("filters the admin catalog by the presence of tags", async () => {
    expect((await adminList("?noTags=true")).items.map((item) => item.id)).toEqual([
      ids.epsilon,
      ids.zeta,
    ]);
    expect((await adminList("?noTags=false")).items.map((item) => item.id)).toEqual([
      ids.alpha,
      ids.beta,
      ids.delta,
      ids.gamma,
    ]);
  });

  it("searches whole tag values in both catalogs without matching across tags", async () => {
    for (const [query, expected] of [
      ["ФИНАНС", ["alpha"]],
      ["READ-ON", ["alpha"]],
      ["od rea", []],
    ] as const) {
      const search = `?q=${encodeURIComponent(query)}`;
      expect((await list(search)).items.map((item) => item.code)).toEqual([...expected]);
      expect((await adminList(search)).items.map((item) => item.code)).toEqual([...expected]);
    }
  });

  it("counts catalog tags within the caller's visibility and the requested system", async () => {
    for (const actor of ["user1", "entowner"]) {
      const publicTags = await call("GET", "/api/catalog/tags", actor);
      expect(publicTags).toEqual({
        status: 200,
        body: {
          items: [
            { tag: "prod", count: 2 },
            { tag: "read-only", count: 1 },
            { tag: "финансы", count: 1 },
          ],
        },
      });
      const draft = await call("GET", `/api/catalog/${ids.gamma}`, actor);
      expect(draft.body).toHaveProperty("tags", []);
    }
    const ownerDraft = await call("GET", `/api/catalog/${ids.gamma}`, "sysowner");
    expect(ownerDraft.body).toHaveProperty("tags", ["draft-only"]);
    expect(await call("GET", "/api/catalog/tags?system=gitlab", "user1")).toEqual({
      status: 200,
      body: { items: [{ tag: "prod", count: 1 }] },
    });
    expect(
      await call("GET", "/api/admin/catalog/tags?system=keycloak&retired=false", "admin"),
    ).toEqual({
      status: 200,
      body: {
        items: [
          { tag: "draft-only", count: 1 },
          { tag: "prod", count: 1 },
          { tag: "read-only", count: 1 },
          { tag: "финансы", count: 1 },
        ],
      },
    });
    expect(await call("GET", "/api/admin/catalog/tags?retired=true", "admin")).toEqual({
      status: 200,
      body: { items: [{ tag: "retired-only", count: 1 }] },
    });
  });

  it("shows requestable access only and marks the recipient's active grants and pending items", async () => {
    const anonymous = await call("GET", "/api/catalog");
    expect(anonymous.status).toBe(401);

    const mine = await list("");
    expect(mine.nextCursor).toBeNull();
    expect(mine.items.map((item) => item.name)).toEqual([
      "Alpha Ops",
      "Beta Repo",
      "Epsilon Enforce",
      "Zeta Enforce",
    ]);
    expect(mine.items[0]).toEqual({
      id: ids.alpha,
      system: { code: "keycloak", name: "Keycloak", mark: expect.any(Number) },
      code: "alpha",
      name: "Alpha Ops",
      description: "Operations group",
      tags: ["prod", "read-only", "финансы"],
      owners: [owner("read.sysowner", true)],
      term: { perpetual: true },
      managedBy: "dopusk",
      approvalClass: "standard",
      approvalsRequired: 1,
      location: { kind: "group", path: "alpha" },
      mine: { grantId: ids.user1AlphaGrant, expiresAt: "2027-03-01T00:00:00.000Z" },
    });
    expect(mine.items[1]).toMatchObject({
      id: ids.beta,
      system: { code: "gitlab" },
      term: { perpetual: false, defaultDays: 10, maxDays: 30 },
      approvalClass: "privileged",
      approvalsRequired: 2,
      owners: [owner("read.entowner", false)],
      pendingItemId: ids.user1BetaItem,
      pendingRequestId: ids.user1BetaRequest,
    });
    expect(mine.items[1]?.mine).toBeUndefined();
    expect(mine.items[2]?.owners).toEqual([]);
    expect(mine.items[2]).not.toHaveProperty("mine");
    expect(mine.items[2]).not.toHaveProperty("pendingItemId");
    expect(mine.items[2]).not.toHaveProperty("pendingRequestId");

    expect((await list("?q=OPS")).items.map((item) => item.name)).toEqual(["Alpha Ops"]);
    expect((await list("?q=repository")).items.map((item) => item.name)).toEqual(["Beta Repo"]);
    await db
      .updateTable("entitlement")
      .set({ code: "unique-search-code" })
      .where("id", "=", String(ids.epsilon))
      .execute();
    try {
      expect((await list("?q=unique-search-code")).items.map((item) => item.name)).toEqual([
        "Epsilon Enforce",
      ]);
    } finally {
      await db
        .updateTable("entitlement")
        .set({ code: "epsilon" })
        .where("id", "=", String(ids.epsilon))
        .execute();
    }
    expect((await list("?q=team%2Fbeta")).items.map((item) => item.name)).toEqual(["Beta Repo"]);
    expect((await list("?q=%25")).items).toEqual([]);
    expect((await list("?system=gitlab")).items.map((item) => item.name)).toEqual([
      "Beta Repo",
      "Epsilon Enforce",
    ]);
    expect((await list("?system=gitlab&q=zeta")).items).toEqual([]);

    const invalidCursor = await call("GET", "/api/catalog?cursor=not-a-cursor", "user1");
    expect(invalidCursor.status).toBe(422);
    expect(errorEnvelopeSchema.parse(invalidCursor.body).details).toMatchObject({
      issues: [{ path: "cursor" }],
    });
    const hugeIdCursor = Buffer.from(
      JSON.stringify({ name: "Alpha Ops", id: "9".repeat(20) }),
    ).toString("base64url");
    expect((await call("GET", `/api/catalog?cursor=${hugeIdCursor}`, "user1")).status).toBe(422);

    const invalidFor = await call("GET", "/api/catalog?for=abc", "user1");
    expect(invalidFor.status).toBe(422);

    const pages: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await list(`?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      pages.push(...page.items.map((item) => item.name));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(pages).toEqual(["Alpha Ops", "Beta Repo", "Epsilon Enforce", "Zeta Enforce"]);
  });

  it("marks another recipient with for= and drops the markers when visibility is restricted", async () => {
    const user2 = people["read.user2"] ?? 0;
    const forUser2 = await list("", "user1", user2);
    expect(
      forUser2.items.map((item) => [item.name, item.mine?.grantId, item.pendingItemId]),
    ).toEqual([
      ["Alpha Ops", undefined, undefined],
      ["Beta Repo", ids.user2BetaGrant, undefined],
      ["Epsilon Enforce", undefined, undefined],
      ["Zeta Enforce", ids.user2ZetaGrant, undefined],
    ]);
    expect(forUser2.items[1]?.mine).toEqual({ grantId: ids.user2BetaGrant });
    expect((await list("", "user2", user2)).items[1]?.mine).toEqual({
      grantId: ids.user2BetaGrant,
    });

    const unknownRecipient = await list("", "user1", 999999);
    expect(unknownRecipient.items.every((item) => !item.mine && !item.pendingItemId)).toBe(true);

    const settings = await call("GET", "/api/admin/settings", "admin");
    const restricted = await call("PUT", "/api/admin/settings", "admin", {
      settings: { accessVisibility: "owners_admins" },
      revision: (settings.body as { revision: number }).revision,
    });
    expect(restricted.status).toBe(200);

    expect(
      (await list("", "user1", user2)).items.some((item) => item.mine || item.pendingItemId),
    ).toBe(false);
    // The system owner sees other people's access on the resources they own only.
    expect((await list("", "sysowner", user2)).items.map((item) => item.mine?.grantId)).toEqual([
      undefined,
      undefined,
      undefined,
      ids.user2ZetaGrant,
    ]);
    const ownerView = await list("", "entowner", user2);
    expect(ownerView.items.map((item) => item.mine?.grantId)).toEqual([
      undefined,
      ids.user2BetaGrant,
      undefined,
      undefined,
    ]);
    const adminView = await list("", "admin", user2);
    expect(adminView.items.map((item) => item.mine?.grantId)).toEqual([
      undefined,
      ids.user2BetaGrant,
      undefined,
      ids.user2ZetaGrant,
    ]);
    const selfView = await list("", "user1");
    expect(selfView.items[0]?.mine?.grantId).toBe(ids.user1AlphaGrant);
    expect(selfView.items[1]?.pendingItemId).toBe(ids.user1BetaItem);

    const adminsOnly = await call("PUT", "/api/admin/settings", "admin", {
      settings: { accessVisibility: "admins" },
      revision: 2,
    });
    expect(adminsOnly.status).toBe(200);
    const ownerRestricted = await list("", "entowner", user2);
    expect(ownerRestricted.items.every((item) => !item.mine)).toBe(true);
    expect((await list("", "admin", user2)).items[1]?.mine?.grantId).toBe(ids.user2BetaGrant);
  });

  it("hands the request id of a pending marker only to callers who may read that request", async () => {
    const user1 = people["read.user1"] ?? 0;
    const betaOf = async (actor: string) => {
      const item = (await list("", actor, user1)).items.find(
        (candidate) => candidate.id === ids.beta,
      );
      return { item: item?.pendingItemId, request: item?.pendingRequestId };
    };
    const visible = { item: ids.user1BetaItem, request: ids.user1BetaRequest };
    const hidden = { item: undefined, request: undefined };

    expect(await betaOf("user2")).toEqual(visible);

    const setRequestVisibility = async (requestVisibility: "all" | "participants") => {
      const current = await call("GET", "/api/admin/settings", "admin");
      const updated = await call("PUT", "/api/admin/settings", "admin", {
        settings: { requestVisibility },
        revision: (current.body as { revision: number }).revision,
      });
      expect(updated.status).toBe(200);
    };
    await setRequestVisibility("participants");
    try {
      expect(await betaOf("user2")).toEqual(hidden);
      expect(await betaOf("user1")).toEqual(visible);
      expect(await betaOf("admin")).toEqual(visible);
      const card = catalogDetailSchema.parse(
        (await call("GET", `/api/catalog/${ids.beta ?? 0}`, "user1")).body,
      );
      expect(card.pendingRequestId).toBe(ids.user1BetaRequest);
    } finally {
      await setRequestVisibility("all");
    }
  });

  it("returns the access card with owners and holder count per visibility, and reconcile details to admins and owners", async () => {
    const missing = await call("GET", "/api/catalog/999999", "user1");
    expect(missing.status).toBe(404);
    const anonymous = await call("GET", `/api/catalog/${ids.alpha ?? 0}`);
    expect(anonymous.status).toBe(401);

    const setVisibility = async (accessVisibility: "all" | "owners_admins" | "admins") => {
      const current = await call("GET", "/api/admin/settings", "admin");
      expect(current.status).toBe(200);
      const updated = await call("PUT", "/api/admin/settings", "admin", {
        settings: { accessVisibility },
        revision: (current.body as { revision: number }).revision,
      });
      expect(updated.status).toBe(200);
    };

    await setVisibility("all");

    const userCard = catalogDetailSchema.parse(
      (await call("GET", `/api/catalog/${ids.beta ?? 0}`, "user1")).body,
    );
    expect(userCard).toMatchObject({
      id: ids.beta,
      name: "Beta Repo",
      owners: [owner("read.entowner", false)],
      isRequestable: true,
      holdersCount: 1,
      holdersVisible: true,
      retired: false,
      draft: false,
      pendingItemId: ids.user1BetaItem,
    });
    expect(userCard).not.toHaveProperty("reconcileMode");
    expect(userCard).not.toHaveProperty("applyState");
    expect(userCard).not.toHaveProperty("revision");
    expect(userCard.retiredAt).toBeUndefined();

    const ownerCard = catalogDetailSchema.parse(
      (await call("GET", `/api/catalog/${ids.beta ?? 0}`, "entowner")).body,
    );
    expect(ownerCard).toMatchObject({
      holdersVisible: true,
      holdersCount: 1,
      reconcileMode: "enforce",
      effectiveMode: "observe",
      ceiling: "observe",
      applyState: "failed",
    });

    const adminCard = catalogDetailSchema.parse(
      (await call("GET", `/api/catalog/${ids.delta ?? 0}`, "admin")).body,
    );
    expect(adminCard).toMatchObject({
      name: "Delta Retired",
      isRequestable: false,
      retired: true,
      retiredAt: "2026-06-20T09:00:00.000Z",
      holdersVisible: true,
      holdersCount: 0,
      owners: [owner("read.sysowner", true)],
      applyState: "imported",
    });

    const draftCard = catalogDetailSchema.parse(
      (await call("GET", `/api/catalog/${ids.gamma ?? 0}`, "user1")).body,
    );
    expect(draftCard).toMatchObject({ name: "Gamma Draft", isRequestable: false, draft: true });
    expect(draftCard).not.toHaveProperty("reconcileMode");

    await setVisibility("owners_admins");
    expect(
      catalogDetailSchema.parse((await call("GET", `/api/catalog/${ids.beta ?? 0}`, "user1")).body),
    ).toMatchObject({ holdersVisible: false, holdersCount: 0 });
    expect(
      catalogDetailSchema.parse(
        (await call("GET", `/api/catalog/${ids.beta ?? 0}`, "sysowner")).body,
      ),
    ).toMatchObject({ holdersVisible: false, holdersCount: 0 });
    expect(
      catalogDetailSchema.parse(
        (await call("GET", `/api/catalog/${ids.beta ?? 0}`, "entowner")).body,
      ),
    ).toMatchObject({ holdersVisible: true, holdersCount: 1, reconcileMode: "enforce" });
    expect(
      catalogDetailSchema.parse((await call("GET", `/api/catalog/${ids.beta ?? 0}`, "admin")).body),
    ).toMatchObject({ holdersVisible: true, holdersCount: 1 });

    await setVisibility("admins");
    expect(
      catalogDetailSchema.parse((await call("GET", `/api/catalog/${ids.beta ?? 0}`, "user1")).body),
    ).toMatchObject({ holdersVisible: false, holdersCount: 0 });
    expect(
      catalogDetailSchema.parse(
        (await call("GET", `/api/catalog/${ids.beta ?? 0}`, "entowner")).body,
      ),
    ).toMatchObject({
      holdersVisible: false,
      holdersCount: 0,
      reconcileMode: "enforce",
      effectiveMode: "observe",
      ceiling: "observe",
      applyState: "failed",
    });
    expect(
      catalogDetailSchema.parse((await call("GET", `/api/catalog/${ids.beta ?? 0}`, "admin")).body),
    ).toMatchObject({ holdersVisible: true, holdersCount: 1 });

    await setVisibility("all");
  });

  it("limits the admin catalog to the owner's resources and returns effective mode under the system ceiling", async () => {
    for (const actor of ["user1", "user2"]) {
      const forbidden = await call("GET", "/api/admin/catalog", actor);
      expect(forbidden.status).toBe(403);
      expect(errorEnvelopeSchema.parse(forbidden.body).code).toBe("forbidden");
    }

    const adminAll = await adminList();
    expect(
      adminAll.items.map((item) => [item.name, item.applyState, item.draft, item.retired]),
    ).toEqual([
      ["Alpha Ops", "applied", false, false],
      ["Beta Repo", "failed", false, false],
      ["Delta Retired", "imported", false, true],
      ["Epsilon Enforce", "failed", false, false],
      ["Gamma Draft", "imported", true, false],
      ["Zeta Enforce", "imported", false, false],
    ]);
    expect(adminAll.items[0]).toEqual({
      id: ids.alpha,
      system: { code: "keycloak", name: "Keycloak", mark: expect.any(Number) },
      code: "alpha",
      name: "Alpha Ops",
      description: "Operations group",
      tags: ["prod", "read-only", "финансы"],
      externalObject: "/alpha",
      owners: [owner("read.sysowner", true)],
      term: { perpetual: true },
      termPolicy: "class",
      approvalClass: "standard",
      approvalsRequired: 1,
      location: { kind: "group", path: "alpha" },
      isRequestable: true,
      draft: false,
      managedBy: "dopusk",
      reconcileMode: "observe",
      effectiveMode: "observe",
      ceiling: "enforce",
      applyState: "applied",
      revision: 1,
      retired: false,
    });
    expect(adminAll.items[1]).toMatchObject({
      reconcileMode: "enforce",
      effectiveMode: "observe",
      ceiling: "observe",
      termPolicy: "fixed",
    });
    expect(adminAll.items[1]?.retiredAt).toBeUndefined();
    expect(adminAll.items[2]).toMatchObject({ retiredAt: "2026-06-20T09:00:00.000Z" });
    expect(adminAll.items[5]).toMatchObject({
      reconcileMode: "enforce",
      effectiveMode: "enforce",
      ceiling: "enforce",
    });

    const systemOwner = await adminList("", "sysowner");
    expect(systemOwner.items.map((item) => item.name)).toEqual([
      "Alpha Ops",
      "Delta Retired",
      "Gamma Draft",
      "Zeta Enforce",
    ]);
    expect(systemOwner.items.every((item) => item.system.code === "keycloak")).toBe(true);
    expect(systemOwner.items.every((item) => item.owners[0]?.inherited === true)).toBe(true);
    const entitlementOwner = await adminList("", "entowner");
    expect(entitlementOwner.items.map((item) => item.name)).toEqual(["Beta Repo"]);

    expect((await adminList("?q=team%2Fepsilon", "admin")).items.map((item) => item.name)).toEqual([
      "Epsilon Enforce",
    ]);
    expect((await adminList("?q=GAMMA", "admin")).items.map((item) => item.name)).toEqual([
      "Gamma Draft",
    ]);
    expect((await adminList("?q=zeta", "sysowner")).items.map((item) => item.name)).toEqual([
      "Zeta Enforce",
    ]);
    expect((await adminList("?q=ops", "entowner")).items).toEqual([]);
    expect((await adminList("?system=keycloak")).items).toHaveLength(4);
    expect((await adminList("?draft=true")).items.map((item) => item.name)).toEqual([
      "Gamma Draft",
    ]);
    expect((await adminList("?draft=false")).items).toHaveLength(5);
    expect((await adminList("?noOwners=true")).items.map((item) => item.name)).toEqual([
      "Epsilon Enforce",
    ]);
    expect((await adminList("?noDescription=true")).items.map((item) => item.name)).toEqual([
      "Delta Retired",
      "Epsilon Enforce",
      "Gamma Draft",
      "Zeta Enforce",
    ]);
    expect((await adminList("?noDescription=false")).items.map((item) => item.name)).toEqual([
      "Alpha Ops",
      "Beta Repo",
    ]);
    expect((await adminList("?noOwners=false")).items.map((item) => item.name)).toEqual([
      "Alpha Ops",
      "Beta Repo",
      "Delta Retired",
      "Gamma Draft",
      "Zeta Enforce",
    ]);
    expect((await adminList("?notApplied=true")).items.map((item) => item.name)).toEqual([
      "Beta Repo",
      "Epsilon Enforce",
    ]);
    expect((await adminList("?notApplied=false")).items.map((item) => item.name)).toEqual([
      "Alpha Ops",
      "Delta Retired",
      "Gamma Draft",
      "Zeta Enforce",
    ]);
    expect((await adminList("?retired=true")).items.map((item) => item.name)).toEqual([
      "Delta Retired",
    ]);
    expect((await adminList("?retired=false")).items).toHaveLength(5);
    expect((await adminList("?draft=true&notApplied=false")).items.map((i) => i.name)).toEqual([
      "Gamma Draft",
    ]);
    expect((await adminList("?noOwners=true&notApplied=true")).items.map((i) => i.name)).toEqual([
      "Epsilon Enforce",
    ]);
    expect((await call("GET", "/api/admin/catalog?draft=maybe", "admin")).status).toBe(422);

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await adminList(
        `?limit=4${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
      );
      seen.push(...page.items.map((item) => item.name));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(seen).toEqual([
      "Alpha Ops",
      "Beta Repo",
      "Delta Retired",
      "Epsilon Enforce",
      "Gamma Draft",
      "Zeta Enforce",
    ]);
  });

  it("filters the admin catalog by requestable, including items that are not drafts", async () => {
    const names = (page: { items: { name: string }[] }) => page.items.map((item) => item.name);
    // Alpha stays in observe mode, so it is not a draft although it is closed for requests.
    const closeAlpha = (isRequestable: boolean) =>
      db
        .updateTable("entitlement")
        .set({ is_requestable: isRequestable })
        .where("id", "=", String(ids.alpha ?? 0))
        .execute();
    await closeAlpha(false);
    try {
      // Delta keeps its stored flag but reads as closed to requests while it is retired.
      expect(names(await adminList("?requestable=false"))).toEqual([
        "Alpha Ops",
        "Delta Retired",
        "Gamma Draft",
      ]);
      expect(names(await adminList("?requestable=false&draft=false"))).toEqual([
        "Alpha Ops",
        "Delta Retired",
      ]);
      expect(names(await adminList("?requestable=true"))).toEqual([
        "Beta Repo",
        "Epsilon Enforce",
        "Zeta Enforce",
      ]);
      expect(names(await adminList("?requestable=false", "sysowner"))).toEqual([
        "Alpha Ops",
        "Delta Retired",
        "Gamma Draft",
      ]);
      expect(names(await adminList("?requestable=false", "entowner"))).toEqual([]);
      expect((await call("GET", "/api/admin/catalog?requestable=maybe", "admin")).status).toBe(422);
    } finally {
      await closeAlpha(true);
    }
  });

  it("returns the full admin record to admins and to the owner of the entitlement only", async () => {
    const path = `/api/admin/entitlements/${ids.beta ?? 0}`;
    const adminDetail = adminEntitlementDetailSchema.parse((await call("GET", path, "admin")).body);
    expect(adminDetail).toMatchObject({
      id: ids.beta,
      externalRef: { object: "group:team/beta", level: "developer" },
      revision: 1,
      applyState: "failed",
      activeGrantsCount: 1,
      pendingItemsCount: 1,
      termPolicy: "fixed",
      defaultTermDays: 10,
      maxTermDays: 30,
      configuredApprovalsRequired: 2,
      owners: [owner("read.entowner", false)],
    });
    expect(adminEntitlementDetailSchema.parse((await call("GET", path, "entowner")).body).id).toBe(
      ids.beta,
    );
    expect((await call("GET", path, "sysowner")).status).toBe(403);
    expect((await call("GET", path, "user1")).status).toBe(403);
    expect((await call("GET", path)).status).toBe(401);
    expect((await call("GET", "/api/admin/entitlements/999999", "admin")).status).toBe(404);
  });

  it("inherits system owners to all entitlements, keeps custom owners to their entitlement, and audits owner changes by active people only", async () => {
    const beta = `/api/admin/entitlements/${ids.beta ?? 0}`;
    for (const actor of ["user1", "sysowner", "entowner"]) {
      expect((await call("PUT", `${beta}/owners`, actor, { personIds: [1] })).status).toBe(403);
      expect(
        (await call("PUT", "/api/admin/systems/gitlab/owners", actor, { personIds: [1] })).status,
      ).toBe(403);
      expect((await call("PATCH", beta, actor, { revision: 1 })).status).toBe(403);
      expect((await call("POST", `${beta}/retire`, actor, { revision: 1 })).status).toBe(403);
    }

    const offboarded = await call("PUT", `${beta}/owners`, "admin", {
      personIds: [people["read.offboarded"] ?? 0],
    });
    expect(offboarded.status).toBe(422);
    expect(errorEnvelopeSchema.parse(offboarded.body).details).toMatchObject({
      issues: [{ path: "personIds" }],
    });
    const unknown = await call("PUT", `${beta}/owners`, "admin", { personIds: [999999] });
    expect(unknown.status).toBe(422);
    expect((await auditRows("entitlement", ids.beta ?? 0)).length).toBe(0);

    const user2 = people["read.user2"] ?? 0;
    const setOwners = await call("PUT", `${beta}/owners`, "admin", {
      personIds: [people["read.entowner"], user2, user2],
    });
    expect(setOwners.status).toBe(200);
    expect(setOwners.body).toEqual({
      entitlementId: ids.beta,
      owners: [owner("read.entowner", false), owner("read.user2", false)],
    });
    expect((await auditRows("entitlement", ids.beta ?? 0)).at(-1)).toMatchObject({
      action: "catalog.changed",
      actor_login: "read.admin",
      details: {
        code: "beta",
        name: "Beta Repo",
        before: { owners: [{ id: people["read.entowner"], login: "read.entowner" }] },
        after: {
          owners: [
            { id: people["read.entowner"], login: "read.entowner" },
            { id: user2, login: "read.user2" },
          ],
        },
      },
    });
    expect(
      catalogDetailSchema.parse((await call("GET", `/api/catalog/${ids.beta ?? 0}`, "user1")).body)
        .owners,
    ).toEqual([owner("read.entowner", false), owner("read.user2", false)]);
    expect((await list("", "user2")).items[1]?.mine?.grantId).toBe(ids.user2BetaGrant);

    const setSystemOwners = await call("PUT", "/api/admin/systems/gitlab/owners", "admin", {
      personIds: [user2],
    });
    expect(setSystemOwners.status).toBe(200);
    expect(setSystemOwners.body).toEqual({
      systemCode: "gitlab",
      owners: [{ id: user2, login: "read.user2", fullName: "read.user2".replace(".", " ") }],
    });
    const systemId = (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "gitlab")
        .executeTakeFirstOrThrow()
    ).id;
    expect((await auditRows("target_system", Number(systemId))).at(-1)).toMatchObject({
      action: "catalog.changed",
      actor_login: "read.admin",
      details: {
        systemCode: "gitlab",
        systemName: "GitLab",
        before: { owners: [] },
        after: { owners: [{ id: user2, login: "read.user2" }] },
      },
    });

    const ownersOf = async (code: string) =>
      adminCatalogListResponseSchema
        .parse((await call("GET", `/api/admin/catalog?q=${code}`, "admin")).body)
        .items[0]?.owners.map((entry) => [entry.login, entry.inherited]);
    expect(await ownersOf("beta")).toEqual([
      ["read.user2", true],
      ["read.entowner", false],
    ]);
    const betaDual = adminCatalogListResponseSchema
      .parse((await call("GET", "/api/admin/catalog?q=beta", "admin")).body)
      .items[0]?.owners.find((entry) => entry.login === "read.user2");
    expect(betaDual?.direct).toBe(true);
    expect(await ownersOf("epsilon")).toEqual([["read.user2", true]]);
    expect((await adminList("", "user2")).items.map((item) => item.name)).toEqual([
      "Beta Repo",
      "Epsilon Enforce",
    ]);

    const clearOwners = await call("PUT", `${beta}/owners`, "admin", { personIds: [] });
    expect(clearOwners.body).toEqual({
      entitlementId: ids.beta,
      owners: [owner("read.user2", true)],
    });
    expect((await auditRows("entitlement", ids.beta ?? 0)).at(-1)?.details).toMatchObject({
      before: {
        owners: [
          { id: people["read.entowner"], login: "read.entowner" },
          { id: user2, login: "read.user2" },
        ],
      },
      after: { owners: [] },
    });

    expect(
      (await call("PUT", "/api/admin/entitlements/999999/owners", "admin", { personIds: [] }))
        .status,
    ).toBe(404);
    expect(
      (await call("PUT", "/api/admin/systems/nope/owners", "admin", { personIds: [] })).status,
    ).toBe(404);
    expect(
      (await call("PUT", "/api/admin/systems/gitlab/owners", "admin", { personIds: [-1] })).status,
    ).toBe(422);
    expect(await auditRows("target_system", Number(systemId))).toHaveLength(1);
  });

  it("reports the latest apply task across catalog reads", async () => {
    const id = ids.zeta;
    const check = async (state: ApplyState, error?: ConnectorErrorReason) => {
      const card = catalogDetailSchema.parse(
        (await call("GET", `/api/catalog/${id}`, "admin")).body,
      );
      const detail = adminEntitlementDetailSchema.parse(
        (await call("GET", `/api/admin/entitlements/${id}`, "admin")).body,
      );
      const item = (await adminList("?q=zeta")).items[0];
      for (const result of [card, detail, item]) {
        expect(result?.applyState).toBe(state);
        expect(result?.lastApplyError).toBe(error);
      }
    };
    await check("imported");
    const task = await db
      .insertInto("outbox_task")
      .values({
        operation: "apply_entitlement",
        entitlement_id: String(id),
        idempotency_key: `apply-test:${id}`,
        status: "queued",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await check("pending");
    await db
      .updateTable("outbox_task")
      .set({
        attempts: 1,
        last_error: "unavailable",
        result: { kind: "retryable" },
      })
      .where("id", "=", task.id)
      .execute();
    await check("retrying", "system_unavailable");
    await db
      .updateTable("outbox_task")
      .set({
        status: "done",
        result: { result: "skipped" },
        finished_at: clock.now(),
        last_error: null,
      })
      .where("id", "=", task.id)
      .execute();
    await check("not_needed");
    await db
      .updateTable("outbox_task")
      .set({ status: "failed", result: { kind: "permanent", code: "system_denied" } })
      .where("id", "=", task.id)
      .execute();
    await check("failed", "system_denied");
  });

  it("inherits two approvals for standard items in catalog reads when standardMode is owner_then_admin", async () => {
    const current = await call("GET", "/api/admin/settings", "admin");
    expect(current.status).toBe(200);
    const updated = await call("PUT", "/api/admin/settings", "admin", {
      settings: { approvals: { standardMode: "owner_then_admin" } },
      revision: (current.body as { revision: number }).revision,
    });
    expect(updated.status).toBe(200);
    const nextRevision = (updated.body as { revision: number }).revision;

    try {
      const catalogPage = await list("?q=alpha");
      expect(catalogPage.items[0]?.approvalsRequired).toBe(2);

      const card = catalogDetailSchema.parse(
        (await call("GET", `/api/catalog/${ids.alpha ?? 0}`, "user1")).body,
      );
      expect(card.approvalsRequired).toBe(2);

      const adminPage = await adminList("?q=alpha");
      expect(adminPage.items[0]?.approvalsRequired).toBe(2);

      const detail = adminEntitlementDetailSchema.parse(
        (await call("GET", `/api/admin/entitlements/${ids.alpha ?? 0}`, "admin")).body,
      );
      expect(detail.approvalsRequired).toBe(2);
    } finally {
      await call("PUT", "/api/admin/settings", "admin", {
        settings: { approvals: { standardMode: "owner_or_admin" } },
        revision: nextRevision,
      });
    }
  });

  it("carries the application of an access item and filters both catalog lists by it", async () => {
    const applicationId = "7c2f9a41-3d5e-4b8a-9c61-2f0d8e5a7b31";
    const application = {
      id: applicationId,
      slug: "observability",
      name: "Observability",
      mark: "3",
    };
    await db
      .insertInto("application")
      .values({ id: applicationId, slug: application.slug, name: application.name, mark: "3" })
      .execute();
    await db
      .insertInto("application")
      .values({ slug: "unused", name: "Unused application" })
      .execute();
    await db
      .updateTable("entitlement")
      .set({ application_id: applicationId })
      .where("id", "=", String(ids.alpha))
      .execute();

    const catalog = (await list("")).items;
    expect(catalog.find((item) => item.id === ids.alpha)?.application).toEqual(application);
    expect(catalog.find((item) => item.id === ids.beta)).not.toHaveProperty("application");
    const admin = (await adminList()).items;
    expect(admin.find((item) => item.id === ids.alpha)?.application).toEqual(application);
    expect(admin.find((item) => item.id === ids.gamma)).not.toHaveProperty("application");
    const card = catalogDetailSchema.parse(
      (await call("GET", `/api/catalog/${ids.alpha}`, "user1")).body,
    );
    expect(card.application).toEqual(application);
    const record = adminEntitlementDetailSchema.parse(
      (await call("GET", `/api/admin/entitlements/${ids.alpha}`, "admin")).body,
    );
    expect(record.application).toEqual(application);

    const filter = `?applicationId=${applicationId}`;
    expect((await list(filter)).items.map((item) => item.name)).toEqual(["Alpha Ops"]);
    expect((await adminList(filter)).items.map((item) => item.name)).toEqual(["Alpha Ops"]);
    const missing = "?applicationId=4c1f6a52-9b3d-4e7a-8f10-5d2c9b6e1a72";
    expect((await list(missing)).items).toEqual([]);
    expect((await adminList(missing)).items).toEqual([]);
    for (const path of ["/api/catalog", "/api/admin/catalog"]) {
      const response = await call("GET", `${path}?applicationId=not-a-uuid`, "admin");
      expect(response.status).toBe(422);
      expect(errorEnvelopeSchema.parse(response.body).details).toMatchObject({
        issues: [{ path: "applicationId", message: "invalid_application_id" }],
      });
      expect((await call("GET", `${path}?applicationId=`, "admin")).status).toBe(200);
    }

    for (const actor of ["user1", "entowner"]) {
      expect(await call("GET", "/api/catalog/applications", actor)).toEqual({
        status: 200,
        body: {
          items: [
            { ...application, systemCodes: ["keycloak"] },
            {
              id: expect.stringMatching(UUID_RE),
              slug: "unused",
              name: "Unused application",
              mark: null,
              systemCodes: [],
            },
          ],
        },
      });
    }
    expect((await call("GET", "/api/catalog/applications")).status).toBe(401);
  });
});
