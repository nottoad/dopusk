import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { loadConfig } from "@dopusk/config";
import {
  type ApplicationDetail,
  type ApplicationSummary,
  applicationDetailSchema,
  applicationListResponseSchema,
  bulkAssignApplicationResponseSchema,
  catalogApplicationsResponseSchema,
  catalogDetailSchema,
  errorEnvelopeSchema,
} from "@dopusk/contract";
import type { Actor } from "@dopusk/core";
import {
  createApiBoss,
  type DopuskDatabase,
  grantAppRolePrivileges,
  migratePgBoss,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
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
  DOPUSK_AUTH_SECRET: "api-applications-session-secret-32b",
  DOPUSK_OIDC_CLIENT_SECRET: "api-applications-oidc-secret-value",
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
systems:
  - code: keycloak
    name: Keycloak
    type: keycloak
    connection:
      baseUrl: https://idp.example.com
      realm: main
    secrets:
      clientSecret: APPLICATIONS_TEST_SECRET
notify:
  channels: []
`;

const START = "2026-09-01T08:00:00.000Z";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UNKNOWN_APPLICATION_ID = "4c1f6a52-9b3d-4e7a-8f10-5d2c9b6e1a72";

interface AuditRow {
  action: string;
  object_type: string;
  object_id: number | null;
  actor_login: string;
  details: Record<string, unknown>;
}

describe("Application directory over HTTP", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  let app: ApiApp;
  const clock = new ManualClock(START);
  const actors: Record<string, Actor> = {};
  const entitlements: Record<string, number> = {};
  let billingId: string;
  let billing: ApplicationSummary;
  let grafanaId: string;
  let grafana: ApplicationSummary;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);

    const config = loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML, warn: () => {} });
    const system = await db
      .insertInto("target_system")
      .values({ code: "keycloak", name: "Keycloak", connector_type: "keycloak", mark: 1 })
      .returning("id")
      .executeTakeFirstOrThrow();
    for (const [key, login, role] of [
      ["admin", "apps.api.admin", "admin"],
      ["user", "apps.api.user", "user"],
      ["owner", "apps.api.owner", "user"],
      ["otherOwner", "apps.api.other.owner", "user"],
    ] as const) {
      const person = await db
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
      actors[key] = {
        kind: "user",
        userId: `apps-api-${key}`,
        personId: Number(person.id),
        login,
        role,
        locale: "en",
      };
    }
    const ownerActor = actors.owner;
    if (ownerActor?.kind !== "user") {
      throw new Error("Missing owner actor");
    }
    actors.agent = {
      kind: "agent",
      agentId: "apps-api-agent",
      login: "apps.api.agent",
      personId: ownerActor.personId,
      role: "admin",
    };
    for (const code of ["billing-view", "billing-edit", "standalone"]) {
      entitlements[code] = Number(
        (
          await db
            .insertInto("entitlement")
            .values({
              system_id: system.id,
              code,
              name: code,
              external_ref: { object: `/${code}` },
              approval_class: "standard",
              is_requestable: true,
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id,
      );
    }

    boss = createApiBoss(testDb.appUrl);
    boss.on("error", () => {});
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

  const link = (entitlement: number) => `/api/admin/entitlements/${entitlement}/application`;

  async function applicationEvents(): Promise<AuditRow[]> {
    const { rows } = await sql<AuditRow>`
      SELECT action, object_type, object_id::int AS object_id, actor_login, details
      FROM audit_event
      WHERE action LIKE 'application.%'
      ORDER BY audit_event.id
    `.execute(db);
    return rows;
  }

  async function entitlementState(
    code: string,
  ): Promise<{ application_id: string | null; revision: number }> {
    const { rows } = await sql<{ application_id: string | null; revision: number }>`
      SELECT application_id, revision FROM entitlement WHERE id = ${String(entitlements[code])}::bigint
    `.execute(db);
    const row = rows[0];
    if (!row) throw new Error(`Missing entitlement ${code}`);
    return row;
  }

  it("refuses a caller without a session on every application route", async () => {
    for (const [method, path, body] of [
      ["GET", "/api/catalog/applications", undefined],
      ["GET", "/api/admin/applications", undefined],
      ["GET", "/api/admin/applications/match?name=a&path=/a", undefined],
      ["POST", "/api/admin/applications", { slug: "a", name: "A" }],
      ["GET", `/api/admin/applications/${UNKNOWN_APPLICATION_ID}`, undefined],
      ["PATCH", `/api/admin/applications/${UNKNOWN_APPLICATION_ID}`, { name: "A" }],
      ["POST", "/api/admin/applications/assign", { entitlementIds: [1], applicationId: null }],
      ["PUT", link(entitlements["billing-view"] ?? 0), { applicationId: null }],
      ["DELETE", `/api/admin/applications/${UNKNOWN_APPLICATION_ID}`, undefined],
    ] as const) {
      const response = await call(method, path, undefined, body);
      expect([method, path, response.status]).toEqual([method, path, 401]);
      expect(errorEnvelopeSchema.parse(response.body).code).toBe("unauthenticated");
    }
    expect(await applicationEvents()).toEqual([]);
  });

  it("creates an application for an administrator and records the change on the application", async () => {
    const refused = await call("POST", "/api/admin/applications", "user", {
      slug: "billing",
      name: "Billing",
    });
    expect(refused.status).toBe(403);
    expect(errorEnvelopeSchema.parse(refused.body).details).toEqual({ reason: "admin_required" });

    const created = await call("POST", "/api/admin/applications", "admin", {
      slug: "billing",
      name: "  Billing  ",
      mark: "receipt",
      description: "Invoices and payments",
    });
    expect(created.status).toBe(201);
    const detail = applicationDetailSchema.parse(created.body);
    expect(detail).toEqual({
      id: expect.stringMatching(UUID_RE),
      slug: "billing",
      name: "Billing",
      mark: "receipt",
      description: "Invoices and payments",
      entitlementsCount: 0,
      createdAt: START,
      updatedAt: START,
    });
    billingId = detail.id;
    billing = { id: detail.id, slug: detail.slug, name: detail.name, mark: detail.mark };

    const second = applicationDetailSchema.parse(
      (
        await call("POST", "/api/admin/applications", "admin", {
          slug: "grafana",
          name: "Grafana",
        })
      ).body,
    );
    grafanaId = second.id;
    grafana = { id: second.id, slug: "grafana", name: "Grafana", mark: null };
    expect(second).toMatchObject({ mark: null, entitlementsCount: 0 });
    expect(second).not.toHaveProperty("description");

    expect(await applicationEvents()).toEqual([
      {
        action: "application.created",
        object_type: "application",
        object_id: null,
        actor_login: "apps.api.admin",
        details: {
          applicationId: billingId,
          before: null,
          after: {
            slug: "billing",
            name: "Billing",
            mark: "receipt",
            description: "Invoices and payments",
          },
        },
      },
      {
        action: "application.created",
        object_type: "application",
        object_id: null,
        actor_login: "apps.api.admin",
        details: {
          applicationId: grafanaId,
          before: null,
          after: { slug: "grafana", name: "Grafana", mark: null, description: null },
        },
      },
    ]);
  });

  it("lists the application summaries for every signed-in caller without the counts", async () => {
    for (const actor of ["user", "admin"]) {
      const response = await call("GET", "/api/catalog/applications", actor);
      expect(response.status).toBe(200);
      expect(catalogApplicationsResponseSchema.parse(response.body)).toEqual({
        items: [
          { ...billing, systemCodes: [] },
          { ...grafana, systemCodes: [] },
        ],
      });
    }
  });

  it("refuses an invalid or a taken application with a coded issue and writes nothing", async () => {
    const events = (await applicationEvents()).length;
    for (const [body, path, message] of [
      [{ slug: "Billing", name: "Billing" }, "slug", "invalid_application_slug"],
      [{ slug: "billing", name: "Duplicate" }, "slug", "application_slug_taken"],
      [{ slug: "control", name: "Bad\u0000name" }, "name", "invalid_application_name"],
      [
        { slug: "markup", name: "Markup", mark: "<svg onload=alert(1)>" },
        "mark",
        "invalid_application_mark",
      ],
      [
        { slug: "long-text", name: "Long", description: "a".repeat(1001) },
        "description",
        "invalid_application_description",
      ],
    ] as const) {
      const response = await call("POST", "/api/admin/applications", "admin", body);
      expect(response.status).toBe(422);
      expect(errorEnvelopeSchema.parse(response.body)).toMatchObject({
        code: "validation",
        details: { issues: [{ path, message }] },
      });
    }
    const directory = applicationListResponseSchema.parse(
      (await call("GET", "/api/admin/applications", "admin")).body,
    );
    expect(directory.items.map((item) => item.slug)).toEqual(["billing", "grafana"]);
    expect(await applicationEvents()).toHaveLength(events);
  });

  it("reads the directory with search and pagination and tells an unknown id from a malformed one", async () => {
    const slugs = (body: unknown) =>
      applicationListResponseSchema.parse(body).items.map((item) => item.slug);

    expect(slugs((await call("GET", "/api/admin/applications?q=GRAF", "admin")).body)).toEqual([
      "grafana",
    ]);
    expect(slugs((await call("GET", "/api/admin/applications?q=%25", "admin")).body)).toEqual([]);

    const first = applicationListResponseSchema.parse(
      (await call("GET", "/api/admin/applications?limit=1", "admin")).body,
    );
    expect(first.items.map((item) => item.slug)).toEqual(["billing"]);
    const second = applicationListResponseSchema.parse(
      (
        await call(
          "GET",
          `/api/admin/applications?limit=1&cursor=${encodeURIComponent(first.nextCursor ?? "")}`,
          "admin",
        )
      ).body,
    );
    expect([second.items.map((item) => item.slug), second.nextCursor]).toEqual([["grafana"], null]);

    const detail = applicationDetailSchema.parse(
      (await call("GET", `/api/admin/applications/${billingId}`, "admin")).body,
    );
    expect(detail).toMatchObject({ slug: "billing", entitlementsCount: 0 });

    const unknown = await call("GET", `/api/admin/applications/${UNKNOWN_APPLICATION_ID}`, "admin");
    expect([unknown.status, errorEnvelopeSchema.parse(unknown.body).code]).toEqual([
      404,
      "not_found",
    ]);
    const malformed = await call("GET", "/api/admin/applications/not-a-uuid", "admin");
    expect(malformed.status).toBe(422);
    expect(errorEnvelopeSchema.parse(malformed.body).details).toMatchObject({
      issues: [{ path: "id", message: "invalid_application_id" }],
    });
  });

  it("updates an application and clears its optional fields", async () => {
    const empty = await call("PATCH", `/api/admin/applications/${billingId}`, "admin", {});
    expect(empty.status).toBe(422);
    expect(errorEnvelopeSchema.parse(empty.body).details).toMatchObject({
      issues: [{ path: "root", message: "application_update_empty" }],
    });

    const updated = applicationDetailSchema.parse(
      (
        await call("PATCH", `/api/admin/applications/${billingId}`, "admin", {
          name: "Billing service",
          mark: null,
          description: null,
        })
      ).body,
    );
    expect(updated).toEqual({
      id: billingId,
      slug: "billing",
      name: "Billing service",
      mark: null,
      entitlementsCount: 0,
      createdAt: START,
      updatedAt: START,
    });
    expect(updated).not.toHaveProperty("description");

    const taken = await call("PATCH", `/api/admin/applications/${billingId}`, "admin", {
      slug: "grafana",
    });
    expect(taken.status).toBe(422);
    expect(errorEnvelopeSchema.parse(taken.body).details).toMatchObject({
      issues: [{ path: "slug", message: "application_slug_taken" }],
    });
    expect(await applicationEvents()).toMatchObject([
      { action: "application.created" },
      { action: "application.created" },
      {
        action: "application.updated",
        object_type: "application",
        object_id: null,
        details: {
          applicationId: billingId,
          before: {
            slug: "billing",
            name: "Billing",
            mark: "receipt",
            description: "Invoices and payments",
          },
          after: { slug: "billing", name: "Billing service", mark: null, description: null },
        },
      },
    ]);
  });

  it("links access items to an application one at a time and in bulk", async () => {
    const view = entitlements["billing-view"] ?? 0;
    const edit = entitlements["billing-edit"] ?? 0;
    const standalone = entitlements.standalone ?? 0;
    const refused = await call("PUT", link(view), "user", { applicationId: billingId });
    expect(refused.status).toBe(403);

    const linked = bulkAssignApplicationResponseSchema.parse(
      (await call("PUT", link(view), "admin", { applicationId: billingId })).body,
    );
    expect(linked).toEqual({ entitlementIds: [view], applicationId: billingId, changed: 1 });
    const card = catalogDetailSchema.parse(
      (await call("GET", `/api/catalog/${view}`, "user")).body,
    );
    expect(card).toHaveProperty("application", {
      id: billingId,
      slug: "billing",
      name: "Billing service",
      mark: null,
    });
    expect(await entitlementState("billing-view")).toEqual({
      application_id: billingId,
      revision: 2,
    });

    const repeated = bulkAssignApplicationResponseSchema.parse(
      (await call("PUT", link(view), "admin", { applicationId: billingId })).body,
    );
    expect(repeated.changed).toBe(0);
    expect((await entitlementState("billing-view"))?.revision).toBe(2);

    const bulk = bulkAssignApplicationResponseSchema.parse(
      (
        await call("POST", "/api/admin/applications/assign", "admin", {
          entitlementIds: [standalone, edit, edit],
          applicationId: billingId,
        })
      ).body,
    );
    expect(bulk).toEqual({
      entitlementIds: [edit, standalone],
      applicationId: billingId,
      changed: 2,
    });
    const detail: ApplicationDetail = applicationDetailSchema.parse(
      (await call("GET", `/api/admin/applications/${billingId}`, "admin")).body,
    );
    expect(detail.entitlementsCount).toBe(3);

    const states = await Promise.all(
      ["billing-view", "billing-edit", "standalone"].map(entitlementState),
    );
    for (const [body, expected] of [
      [{ entitlementIds: [edit, 999_999], applicationId: grafanaId }, 404],
      [{ entitlementIds: [edit], applicationId: UNKNOWN_APPLICATION_ID }, 404],
      [{ entitlementIds: [], applicationId: null }, 422],
      [{ entitlementIds: [edit], applicationId: "billing" }, 422],
      [{ entitlementIds: [0], applicationId: null }, 422],
    ] as const) {
      const response = await call("POST", "/api/admin/applications/assign", "admin", body);
      expect(response.status).toBe(expected);
      expect(errorEnvelopeSchema.parse(response.body).code).toBe(
        expected === 404 ? "not_found" : "validation",
      );
    }
    const empty = await call("POST", "/api/admin/applications/assign", "admin", {
      entitlementIds: [],
      applicationId: null,
    });
    expect(errorEnvelopeSchema.parse(empty.body).details).toMatchObject({
      issues: [{ path: "entitlementIds", message: "entitlements_required" }],
    });
    const malformed = await call("POST", "/api/admin/applications/assign", "admin", {
      entitlementIds: [edit],
      applicationId: "billing",
    });
    expect(errorEnvelopeSchema.parse(malformed.body).details).toMatchObject({
      issues: [{ path: "applicationId", message: "invalid_application_id" }],
    });
    expect(
      await Promise.all(["billing-view", "billing-edit", "standalone"].map(entitlementState)),
    ).toEqual(states);

    const events = await applicationEvents();
    expect(events.slice(-3)).toEqual([
      {
        action: "application.assigned",
        object_type: "entitlement",
        object_id: view,
        actor_login: "apps.api.admin",
        details: {
          applicationAction: "assigned",
          applicationId: billingId,
          applicationSlug: "billing",
          entitlements: [{ id: view, previousApplicationId: null }],
        },
      },
      {
        action: "application.assigned",
        object_type: "entitlement",
        object_id: view,
        actor_login: "apps.api.admin",
        details: {
          applicationAction: "assigned",
          applicationId: billingId,
          applicationSlug: "billing",
          entitlements: [],
        },
      },
      {
        action: "application.assigned",
        object_type: "entitlement",
        object_id: null,
        actor_login: "apps.api.admin",
        details: {
          applicationAction: "assigned",
          applicationId: billingId,
          applicationSlug: "billing",
          entitlements: [
            { id: edit, previousApplicationId: null },
            { id: standalone, previousApplicationId: null },
          ],
        },
      },
    ]);
  });

  it("removes the link from one access item on request", async () => {
    const view = entitlements["billing-view"] ?? 0;
    const removed = bulkAssignApplicationResponseSchema.parse(
      (await call("PUT", link(view), "admin", { applicationId: null })).body,
    );
    expect(removed).toEqual({
      entitlementIds: [view],
      applicationId: null,
      changed: 1,
    });
    const card = catalogDetailSchema.parse(
      (await call("GET", `/api/catalog/${view}`, "user")).body,
    );
    expect(card).not.toHaveProperty("application");
    expect(await entitlementState("billing-view")).toEqual({
      application_id: null,
      revision: 3,
    });
    expect((await applicationEvents()).at(-1)).toMatchObject({
      action: "application.assigned",
      object_type: "entitlement",
      object_id: view,
      details: {
        applicationAction: "unassigned",
        applicationId: null,
        entitlements: [{ id: view, previousApplicationId: billingId }],
      },
    });
  });

  it("deletes an application and detaches its access items", async () => {
    const edit = entitlements["billing-edit"] ?? 0;
    const standalone = entitlements.standalone ?? 0;
    const removed = await call("DELETE", `/api/admin/applications/${billingId}`, "admin");
    expect(removed.status).toBe(200);
    expect(removed.body).toEqual({ deleted: true, id: billingId, detachedEntitlements: 2 });
    expect((await call("GET", `/api/admin/applications/${billingId}`, "admin")).status).toBe(404);
    expect(await Promise.all(["billing-edit", "standalone"].map(entitlementState))).toEqual([
      { application_id: null, revision: 3 },
      { application_id: null, revision: 3 },
    ]);
    expect((await applicationEvents()).at(-1)).toEqual({
      action: "application.deleted",
      object_type: "application",
      object_id: null,
      actor_login: "apps.api.admin",
      details: {
        applicationId: billingId,
        before: { slug: "billing", name: "Billing service", mark: null, description: null },
        after: null,
        detachedEntitlementIds: [edit, standalone],
      },
    });
    expect(
      catalogApplicationsResponseSchema.parse(
        (await call("GET", "/api/catalog/applications", "user")).body,
      ).items,
    ).toEqual([{ ...grafana, systemCodes: [] }]);
  });

  it("matches an imported group to one application of the directory or to none", async () => {
    const match = (query: string, actor = "admin") =>
      call("GET", `/api/admin/applications/match?${query}`, actor);
    expect((await match("name=grafana-admin&path=/grafana-admin")).body).toEqual({
      application: grafana,
    });
    expect((await match("name=Dashboards&path=/observability/grafana-viewers")).body).toEqual({
      application: grafana,
    });
    expect((await match("name=unknown&path=/unknown")).body).toEqual({ application: null });
    expect((await match("name=grafana&path=/grafana", "user")).status).toBe(403);

    const missing = await call("GET", "/api/admin/applications/match?name=grafana", "admin");
    expect(missing.status).toBe(422);
    expect(errorEnvelopeSchema.parse(missing.body).code).toBe("validation");
  });

  it("refuses a caller without the administrator role on every administrator route", async () => {
    const failures: unknown[] = [];
    for (const [method, path, body] of [
      ["GET", "/api/admin/applications", undefined],
      ["GET", "/api/admin/applications/match?name=a&path=/a", undefined],
      ["POST", "/api/admin/applications", { slug: "a", name: "A" }],
      ["GET", `/api/admin/applications/${grafanaId}`, undefined],
      ["PATCH", `/api/admin/applications/${grafanaId}`, { name: "A" }],
      ["POST", "/api/admin/applications/assign", { entitlementIds: [1], applicationId: null }],
      ["PUT", link(entitlements["billing-view"] ?? 0), { applicationId: null }],
      ["DELETE", `/api/admin/applications/${grafanaId}`, undefined],
    ] as const) {
      const response = await call(method, path, "user", body);
      const envelope = errorEnvelopeSchema.parse(response.body);
      if (
        response.status !== 403 ||
        envelope.code !== "forbidden" ||
        envelope.details?.reason !== "admin_required"
      ) {
        failures.push(`${method} ${path} as user: ${response.status} ${response.body}`);
      }
    }
    expect(failures).toEqual([]);
    expect((await call("GET", "/api/catalog/applications", "user")).status).toBe(200);
  });

  it("scopes catalog application systemCodes to the caller's catalog visibility", async () => {
    const ownerActor = actors.owner;
    const otherOwnerActor = actors.otherOwner;
    if (ownerActor?.kind !== "user" || otherOwnerActor?.kind !== "user") {
      throw new Error("Missing owner test actors");
    }

    const extraSystems = await db
      .insertInto("target_system")
      .values([
        { code: "gitlab", name: "GitLab", connector_type: "gitlab", mark: 2 },
        { code: "postgres", name: "PostgreSQL", connector_type: "postgres", mark: 3 },
        { code: "vpn", name: "VPN", connector_type: "vpn", mark: 4 },
        { code: "retired-own", name: "Retired Own", connector_type: "legacy", mark: 5 },
        { code: "retired-other", name: "Retired Other", connector_type: "legacy", mark: 6 },
      ])
      .returning(["id", "code"])
      .execute();
    const systemIdByCode = new Map(extraSystems.map((row) => [row.code, row.id]));
    const systemId = (code: string): string => {
      const id = systemIdByCode.get(code);
      if (!id) throw new Error(`Missing test system ${code}`);
      return id;
    };

    const keycloakRow = await db
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", "keycloak")
      .executeTakeFirstOrThrow();

    const emptyApp = applicationDetailSchema.parse(
      (
        await call("POST", "/api/admin/applications", "admin", {
          slug: "empty-app",
          name: "Empty App",
        })
      ).body,
    );

    // Two requestable entitlements in keycloak verify deduplication in systemCodes.
    await db
      .insertInto("entitlement")
      .values([
        {
          system_id: keycloakRow.id,
          code: "grafana-req-1",
          name: "Grafana Req 1",
          external_ref: { object: "/grafana-req-1" },
          approval_class: "standard",
          is_requestable: true,
          reconcile_mode: "observe",
          application_id: grafanaId,
        },
        {
          system_id: keycloakRow.id,
          code: "grafana-req-2",
          name: "Grafana Req 2",
          external_ref: { object: "/grafana-req-2" },
          approval_class: "standard",
          is_requestable: true,
          reconcile_mode: "observe",
          application_id: grafanaId,
        },
      ])
      .execute();

    // Direct-owned draft on gitlab, system-owned draft on postgres, foreign draft on vpn.
    const gitlabDraft = await db
      .insertInto("entitlement")
      .values({
        system_id: systemId("gitlab"),
        code: "grafana-gitlab-draft",
        name: "Grafana GitLab Draft",
        external_ref: { object: "group:grafana/draft" },
        approval_class: "standard",
        is_requestable: false,
        reconcile_mode: "off",
        application_id: grafanaId,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("entitlement_owner")
      .values({ entitlement_id: gitlabDraft.id, person_id: String(ownerActor.personId) })
      .execute();

    await db
      .insertInto("entitlement")
      .values({
        system_id: systemId("postgres"),
        code: "grafana-pg-draft",
        name: "Grafana Postgres Draft",
        external_ref: { object: "grafana_ro" },
        approval_class: "standard",
        is_requestable: false,
        reconcile_mode: "off",
        application_id: grafanaId,
      })
      .execute();

    await db
      .insertInto("system_owner")
      .values({ system_id: systemId("postgres"), person_id: String(ownerActor.personId) })
      .execute();

    const vpnForeignDraft = await db
      .insertInto("entitlement")
      .values({
        system_id: systemId("vpn"),
        code: "grafana-vpn-draft",
        name: "Grafana VPN Draft",
        external_ref: { object: "vpn-grafana" },
        approval_class: "standard",
        is_requestable: false,
        reconcile_mode: "off",
        application_id: grafanaId,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("entitlement_owner")
      .values({
        entitlement_id: vpnForeignDraft.id,
        person_id: String(otherOwnerActor.personId),
      })
      .execute();

    // Retired entitlements with stored is_requestable=true: visible to owner (own) and admin, not to user/other.
    const retiredOwn = await db
      .insertInto("entitlement")
      .values({
        system_id: systemId("retired-own"),
        code: "grafana-retired-own",
        name: "Grafana Retired Own",
        external_ref: { object: "/grafana-retired-own" },
        approval_class: "standard",
        is_requestable: true,
        reconcile_mode: "observe",
        retired_at: new Date(START),
        application_id: grafanaId,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("entitlement_owner")
      .values({ entitlement_id: retiredOwn.id, person_id: String(ownerActor.personId) })
      .execute();

    const retiredOther = await db
      .insertInto("entitlement")
      .values({
        system_id: systemId("retired-other"),
        code: "grafana-retired-other",
        name: "Grafana Retired Other",
        external_ref: { object: "/grafana-retired-other" },
        approval_class: "standard",
        is_requestable: true,
        reconcile_mode: "observe",
        retired_at: new Date(START),
        application_id: grafanaId,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("entitlement_owner")
      .values({
        entitlement_id: retiredOther.id,
        person_id: String(otherOwnerActor.personId),
      })
      .execute();

    const codesFor = async (actor: string) => {
      const response = await call("GET", "/api/catalog/applications", actor);
      expect(response.status).toBe(200);
      const parsed = catalogApplicationsResponseSchema.parse(response.body);
      return Object.fromEntries(parsed.items.map((item) => [item.slug, item.systemCodes]));
    };

    expect(await codesFor("user")).toEqual({
      "empty-app": [],
      grafana: ["keycloak"],
    });
    expect(await codesFor("agent")).toEqual({
      "empty-app": [],
      grafana: ["keycloak"],
    });
    expect(await codesFor("owner")).toEqual({
      "empty-app": [],
      grafana: ["gitlab", "keycloak", "postgres", "retired-own"],
    });
    expect(await codesFor("otherOwner")).toEqual({
      "empty-app": [],
      grafana: ["keycloak", "retired-other", "vpn"],
    });
    expect(await codesFor("admin")).toEqual({
      "empty-app": [],
      grafana: ["gitlab", "keycloak", "postgres", "retired-other", "retired-own", "vpn"],
    });

    // Shared applicationSummarySchema stays unchanged on other endpoints.
    const matched = await call(
      "GET",
      "/api/admin/applications/match?name=grafana&path=/grafana",
      "admin",
    );
    expect(matched.status).toBe(200);
    expect(matched.body).toEqual({ application: grafana });
    expect("systemCodes" in emptyApp).toBe(false);
  });
});
