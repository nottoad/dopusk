import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import {
  adminEntitlementDetailSchema,
  adminSettingsResponseSchema,
  type DeleteEntitlementResponse,
  errorEnvelopeSchema,
  retireEntitlementResponseSchema,
  taskAcceptedSchema,
} from "@dopusk/contract";
import type { Actor } from "@dopusk/core";
import {
  createApiBoss,
  type DB,
  type DopuskDatabase,
  grantAppRolePrivileges,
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
  DOPUSK_AUTH_SECRET: "api-catalog-session-secret-32-bytes",
  DOPUSK_OIDC_CLIENT_SECRET: "api-catalog-oidc-secret-value",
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
      forbiddenRoles:
        realm:
          - team-lead
    secrets:
      clientSecret: KC_API_TEST_SECRET
    reconcileCeiling: enforce
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://git.example.com
    secrets:
      token: GL_API_TEST_SECRET
    reconcileCeiling: observe
  - code: legacy
    name: Legacy
    type: legacy
    connection: {}
notify:
  channels:
    - name: test-log
      adapter: log
  routes:
    "*": test-log
`;

function makeTestConfig(): AppConfig {
  return loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML });
}

interface AuditRow {
  id: string;
  action: string;
  actor_login: string;
  object_id: string;
  details: Record<string, unknown>;
}

describe("Admin catalog HTTP API (/api/admin/entitlements)", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  let app: ApiApp;
  const clock = new ManualClock("2026-06-20T09:00:00.000Z");

  let adminPersonId: number;
  let user1Id: number;
  let user2Id: number;
  let keycloakSystemId: string;

  const keycloakRef = {
    object: "/ops",
    realmRoles: ["ops-reader"],
    clientRoles: { "sample-app": ["sample-reader"] },
  };
  const validBody = {
    system: "keycloak",
    code: "ops",
    name: "Ops",
    description: "Operations group",
    externalRef: keycloakRef,
    approvalClass: "standard",
    termPolicy: "class",
    isRequestable: true,
    reconcileMode: "observe",
  };

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);

    const config = makeTestConfig();
    await syncTargetSystems(db, config.systems);
    keycloakSystemId = (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "keycloak")
        .executeTakeFirstOrThrow()
    ).id;

    const insertPerson = (login: string, fullName: string, email: string) =>
      db
        .insertInto("person")
        .values({ login, full_name: fullName, email, kind: "employee", status: "active" })
        .returning("id")
        .executeTakeFirstOrThrow();

    const pAdmin = await insertPerson("api.admin", "API Admin", "api.admin@example.com");
    const pOwner = await insertPerson("api.owner", "API Owner", "api.owner@example.com");
    const pUser1 = await insertPerson("api.user1", "API User One", "api.user1@example.com");
    const pUser2 = await insertPerson("api.user2", "API User Two", "api.user2@example.com");
    adminPersonId = Number(pAdmin.id);
    user1Id = Number(pUser1.id);
    user2Id = Number(pUser2.id);

    await db
      .insertInto("system_owner")
      .values({ system_id: keycloakSystemId, person_id: pOwner.id })
      .execute();

    const actor = (
      userId: string,
      personId: number,
      login: string,
      role: "admin" | "user",
    ): Actor => ({
      kind: "user",
      userId,
      personId,
      login,
      role,
      locale: "ru",
    });
    const actors: Record<string, Actor> = {
      admin: actor("api-admin", adminPersonId, "api.admin", "admin"),
      owner: actor("api-owner", Number(pOwner.id), "api.owner", "user"),
      user1: actor("api-user1", user1Id, "api.user1", "user"),
      user2: actor("api-user2", user2Id, "api.user2", "user"),
    };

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

  function issuePaths(body: unknown): string[] {
    const envelope = errorEnvelopeSchema.parse(body);
    const issues = envelope.details?.issues;
    return Array.isArray(issues) ? issues.map((issue) => issue.path) : [];
  }

  function detail(body: unknown) {
    return adminEntitlementDetailSchema.parse(body);
  }

  async function createEntitlement(code: string, overrides: Record<string, unknown> = {}) {
    const res = await call("POST", "/api/admin/entitlements", "admin", {
      ...validBody,
      code,
      externalRef: { ...keycloakRef, object: `/${code}` },
      ...overrides,
    });
    expect(res.status).toBe(201);
    return detail(res.body);
  }

  async function applyTasks(entitlementId: number) {
    return db
      .selectFrom("outbox_task")
      .selectAll()
      .where("entitlement_id", "=", String(entitlementId))
      .orderBy("id", "asc")
      .execute();
  }

  async function auditEvents(entitlementId: number): Promise<AuditRow[]> {
    const rows = await sql<AuditRow>`
      SELECT id::text AS id, action, actor_login, object_id::text AS object_id, details
      FROM audit_event
      WHERE object_type = 'entitlement' AND object_id = ${String(entitlementId)}::bigint
      ORDER BY audit_event.id
    `.execute(db);
    return rows.rows;
  }

  async function inTx<T>(fn: (trx: Transaction<DB>) => Promise<T>): Promise<T> {
    return testDb.appDb.transaction().execute(fn);
  }

  it("canonicalizes catalog tags, audits updates and restricts editing to admins", async () => {
    const created = await createEntitlement("tagged", {
      tags: ["  PROD  ", " ТЕСТОВЫИ\u0306 ", "prod", "db_ro"],
    });
    expect(created).toHaveProperty("tags", ["db_ro", "prod", "тестовый"]);
    expect((await auditEvents(created.id))[0]?.details).toMatchObject({
      before: null,
      after: { tags: ["db_ro", "prod", "тестовый"] },
    });

    const path = `/api/admin/entitlements/${created.id}`;
    const tags = ["READ-ONLY"];
    const forbidden = await call("PATCH", path, "owner", { revision: created.revision, tags });
    expect(forbidden.status).toBe(403);
    const changed = await call("PATCH", path, "admin", { revision: created.revision, tags });
    expect(changed.status).toBe(200);
    expect(detail(changed.body)).toMatchObject({
      tags: ["read-only"],
      revision: created.revision + 1,
    });
    expect((await auditEvents(created.id))[1]?.details).toMatchObject({
      before: { tags: ["db_ro", "prod", "тестовый"] },
      after: { tags: ["read-only"] },
    });

    const kept = await call("PATCH", path, "admin", { revision: created.revision + 1 });
    expect(kept.status).toBe(200);
    expect(detail(kept.body)).toHaveProperty("tags", ["read-only"]);
    const cleared = await call("PATCH", path, "admin", {
      revision: created.revision + 2,
      tags: [],
    });
    expect(cleared.status).toBe(200);
    expect(detail(cleared.body)).toHaveProperty("tags", []);
    expect(await applyTasks(created.id)).toHaveLength(1);
  });

  it.each([
    { label: "blank", tags: ["   "], path: "tags.0", code: "invalid_catalog_tag" },
    { label: "long", tags: ["a".repeat(33)], path: "tags.0", code: "invalid_catalog_tag" },
    { label: "slash", tags: ["prod/db"], path: "tags.0", code: "invalid_catalog_tag" },
    { label: "number", tags: [42], path: "tags.0", code: "invalid_catalog_tag" },
    {
      label: "limit",
      tags: Array.from({ length: 11 }, (_, i) => `tag-${i}`),
      path: "tags",
      code: "too_many_catalog_tags",
    },
  ])(
    "returns a validation code for invalid entitlement tags ($label)",
    async ({ label, tags, path, code }) => {
      const res = await call("POST", "/api/admin/entitlements", "admin", {
        ...validBody,
        code: `invalid-tags-${label}`,
        externalRef: { object: `/invalid-tags-${label}` },
        tags,
      });
      expect(res.status).toBe(422);
      expect(res.body).toMatchObject({
        code: "validation",
        details: { issues: [{ path, message: code }] },
      });
    },
  );

  it("creates entitlements as admin only, validates with the connector schema, stores its canonical form and audits in one transaction", async () => {
    const unauthenticated = await call("POST", "/api/admin/entitlements", undefined, validBody);
    expect(unauthenticated.status).toBe(401);

    for (const actorKey of ["user1", "owner"] as const) {
      const forbidden = await call("POST", "/api/admin/entitlements", actorKey, validBody);
      expect(forbidden.status).toBe(403);
      expect(errorEnvelopeSchema.parse(forbidden.body).code).toBe("forbidden");
      for (const [method, path, body] of [
        ["PATCH", "/api/admin/entitlements/1", { revision: 1 }],
        ["POST", "/api/admin/entitlements/1/retire", { revision: 1 }],
        ["POST", "/api/admin/entitlements/1/restore", { revision: 1 }],
        ["POST", "/api/admin/entitlements/1/apply", undefined],
        ["DELETE", "/api/admin/entitlements/1", undefined],
      ] as const) {
        const res = await call(method, path, actorKey, body);
        expect(res.status).toBe(403);
      }
    }

    const invalid: Array<[Record<string, unknown>, string[]]> = [
      [{ system: "nope" }, ["system"]],
      [{ system: "legacy", externalRef: { object: "/ops" } }, ["system"]],
      [{ externalRef: { object: "no-leading-slash" } }, ["externalRef.object"]],
      [{ externalRef: { object: "/ops", realmRoles: ["admin"] } }, ["externalRef.realmRoles.0"]],
      [
        { externalRef: { ...keycloakRef, clientRoles: { "realm-management": ["view-users"] } } },
        ["externalRef.clientRoles.realm-management"],
      ],
      [
        { externalRef: { ...keycloakRef, realmRoles: ["team-lead"] } },
        ["externalRef.realmRoles.0"],
      ],
      [{ termPolicy: "fixed" }, ["defaultTermDays", "maxTermDays"]],
      [{ termPolicy: "fixed", defaultTermDays: 30, maxTermDays: 20 }, ["maxTermDays"]],
      [{ externalRef: { object: "group:team/core", level: "maintainer" } }, ["externalRef.object"]],
    ];
    for (const [overrides, paths] of invalid) {
      const res = await call("POST", "/api/admin/entitlements", "admin", {
        ...validBody,
        ...overrides,
      });
      expect(res.status).toBe(422);
      expect(issuePaths(res.body)).toEqual(paths);
    }

    const created = await createEntitlement("ops");
    expect(created.revision).toBe(1);
    expect(created.applyState).toBe("pending");
    expect(created.retired).toBe(false);
    expect(created.draft).toBe(false);
    expect(created.externalRef).toEqual(keycloakRef);
    expect(created.externalObject).toBe("/ops");
    expect(created.system.code).toBe("keycloak");
    expect(created.owners.map((owner) => [owner.login, owner.inherited])).toEqual([
      ["api.owner", true],
    ]);
    expect(created.term).toEqual({ perpetual: true });
    expect(created.approvalsRequired).toBe(1);
    expect(created.configuredApprovalsRequired).toBeUndefined();
    expect(created.effectiveMode).toBe("observe");
    expect(created.ceiling).toBe("enforce");
    expect(created.activeGrantsCount).toBe(0);
    expect(created.pendingItemsCount).toBe(0);

    const stored = await db
      .selectFrom("entitlement")
      .select("external_ref")
      .where("id", "=", String(created.id))
      .executeTakeFirstOrThrow();
    expect(stored.external_ref).toEqual({
      object: "/ops",
      realmRoles: ["ops-reader"],
      clientRoles: [{ client: "sample-app", role: "sample-reader" }],
    });

    const tasks = await applyTasks(created.id);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      operation: "apply_entitlement",
      status: "queued",
      idempotency_key: `apply_entitlement:${created.id}:1`,
      requested_by: String(adminPersonId),
    });
    const jobs = await sql<{ count: string }>`
      SELECT count(*)::text AS count FROM pgboss.job WHERE data->>'taskId' = ${tasks[0]?.id ?? ""}
    `.execute(testDb.ownerDb);
    expect(jobs.rows[0]?.count).toBe("1");

    const audit = await auditEvents(created.id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: "catalog.changed", actor_login: "api.admin" });
    expect(audit[0]?.details).toMatchObject({
      revision: 1,
      before: null,
      after: { code: "ops", name: "Ops", externalRef: keycloakRef, retiredAt: null },
      taskId: tasks[0]?.id,
    });

    const gitlab = await createEntitlement("core", {
      system: "gitlab",
      externalRef: { object: "group:team/core", level: "maintainer" },
      approvalClass: "privileged",
      termPolicy: "fixed",
      defaultTermDays: 10,
      maxTermDays: 30,
      approvalsRequired: 2,
      reconcileMode: "enforce",
    });
    expect(gitlab.externalRef).toEqual({ object: "group:team/core", level: "maintainer" });
    expect(gitlab.term).toEqual({ perpetual: false, defaultDays: 10, maxDays: 30 });
    expect(gitlab.termPolicy).toBe("fixed");
    expect(gitlab.approvalsRequired).toBe(2);
    expect(gitlab.configuredApprovalsRequired).toBe(2);
    expect(gitlab.effectiveMode).toBe("observe");
    expect(gitlab.ceiling).toBe("observe");
    expect(gitlab.owners).toEqual([]);

    const duplicateObject = await call("POST", "/api/admin/entitlements", "admin", {
      ...validBody,
      code: "ops-2",
    });
    expect(duplicateObject.status).toBe(409);
    expect(errorEnvelopeSchema.parse(duplicateObject.body).details).toMatchObject({
      field: "externalRef.object",
    });

    const duplicateCode = await call("POST", "/api/admin/entitlements", "admin", {
      ...validBody,
      externalRef: { ...keycloakRef, object: "/ops-again" },
    });
    expect(duplicateCode.status).toBe(422);
    expect(issuePaths(duplicateCode.body)).toEqual(["code"]);
  }, 60_000);

  it("rejects roles the snapshot marks forbidden because they contain a forbidden role, on create and edit", async () => {
    const roleObject = (externalId: string, scope: "realm" | "client", forbidden: boolean) => ({
      system_id: keycloakSystemId,
      kind: "role",
      external_id: externalId,
      name: externalId,
      attrs: JSON.stringify({ scope, composite: true, forbidden }),
    });
    await db
      .insertInto("external_object")
      .values([
        roleObject("realm:ac-composite-mgmt", "realm", true),
        roleObject("client:sample-app:ac-composite-writer", "client", true),
        roleObject("realm:ac-composite-benign", "realm", false),
      ])
      .execute();

    const forbiddenRefs: Array<[Record<string, unknown>, string[]]> = [
      [
        { object: "/ac-forbidden", realmRoles: ["ac-composite-mgmt"] },
        ["externalRef.realmRoles.0"],
      ],
      [
        { object: "/ac-forbidden", realmRoles: ["ops-reader", "ac-composite-mgmt"] },
        ["externalRef.realmRoles.1"],
      ],
      [
        { object: "/ac-forbidden", clientRoles: { "sample-app": ["ac-composite-writer"] } },
        ["externalRef.clientRoles.sample-app"],
      ],
      [
        { object: "/ac-forbidden", realmRoles: [" ac-composite-mgmt "] },
        ["externalRef.realmRoles.0"],
      ],
      [
        { object: "/ac-forbidden", clientRoles: { "sample-app": [" ac-composite-writer "] } },
        ["externalRef.clientRoles.sample-app"],
      ],
      [
        { object: "/ac-forbidden", clientRoles: { " sample-app ": ["ac-composite-writer"] } },
        ["externalRef.clientRoles.sample-app"],
      ],
    ];
    for (const [externalRef, paths] of forbiddenRefs) {
      const res = await call("POST", "/api/admin/entitlements", "admin", {
        ...validBody,
        code: "ac-forbidden",
        externalRef,
      });
      expect(res.status).toBe(422);
      expect(issuePaths(res.body)).toEqual(paths);
    }

    const benign = await createEntitlement("ac-benign", {
      externalRef: { object: "/ac-benign", realmRoles: ["ac-composite-benign"] },
    });
    let revision = benign.revision;
    const patch = async (externalRef: Record<string, unknown>) => {
      const res = await call("PATCH", `/api/admin/entitlements/${benign.id}`, "admin", {
        revision,
        externalRef,
      });
      if (res.status === 200) revision = detail(res.body).revision;
      return res;
    };
    const forbiddenEdits: Array<[Record<string, unknown>, string[]]> = [
      [{ object: "/ac-benign", realmRoles: ["ac-composite-mgmt"] }, ["externalRef.realmRoles.0"]],
      [{ object: "/ac-benign", realmRoles: [" ac-composite-mgmt "] }, ["externalRef.realmRoles.0"]],
      [
        { object: "/ac-benign", clientRoles: { "sample-app": [" ac-composite-writer "] } },
        ["externalRef.clientRoles.sample-app"],
      ],
    ];
    for (const [externalRef, paths] of forbiddenEdits) {
      const edited = await patch(externalRef);
      expect(edited.status).toBe(422);
      expect(issuePaths(edited.body)).toEqual(paths);
    }
    const unchanged = await patch({ object: "/ac-benign", realmRoles: ["ac-composite-benign"] });
    expect(unchanged.status).toBe(200);
    const padded = await patch({ object: "/ac-benign", realmRoles: [" ac-composite-benign "] });
    expect(padded.status).toBe(200);
    expect(detail(padded.body).externalRef.realmRoles).toEqual(["ac-composite-benign"]);

    const stored = await db
      .selectFrom("entitlement")
      .select("code")
      .where("code", "=", "ac-forbidden")
      .execute();
    expect(stored).toEqual([]);
  }, 60_000);

  it("rejects a role whose canonical name is a forbidden snapshot role next to a padded benign one, on create and edit", async () => {
    const roleObject = (externalId: string, forbidden: boolean) => ({
      system_id: keycloakSystemId,
      kind: "role",
      external_id: externalId,
      name: externalId,
      attrs: JSON.stringify({ forbidden }),
    });
    await db
      .insertInto("external_object")
      .values([
        roleObject("realm: cn-mgmt ", false),
        roleObject("realm:cn-mgmt", true),
        roleObject("client:sample-app: cn-writer ", false),
        roleObject("client:sample-app:cn-writer", true),
      ])
      .execute();

    const forbiddenRefs: Array<[Record<string, unknown>, string[]]> = [
      [{ object: "/cn-forbidden", realmRoles: [" cn-mgmt "] }, ["externalRef.realmRoles.0"]],
      [
        { object: "/cn-forbidden", clientRoles: { "sample-app": [" cn-writer "] } },
        ["externalRef.clientRoles.sample-app"],
      ],
    ];
    for (const [externalRef, paths] of forbiddenRefs) {
      const res = await call("POST", "/api/admin/entitlements", "admin", {
        ...validBody,
        code: "cn-forbidden",
        externalRef,
      });
      expect(res.status).toBe(422);
      expect(issuePaths(res.body)).toEqual(paths);
    }

    const benign = await createEntitlement("cn-benign", {
      externalRef: { object: "/cn-benign", realmRoles: ["Cn-Mgmt"] },
    });
    expect(benign.externalRef.realmRoles).toEqual(["Cn-Mgmt"]);
    for (const [externalRef, paths] of forbiddenRefs) {
      const res = await call("PATCH", `/api/admin/entitlements/${benign.id}`, "admin", {
        revision: benign.revision,
        externalRef: { ...externalRef, object: "/cn-benign" },
      });
      expect(res.status).toBe(422);
      expect(issuePaths(res.body)).toEqual(paths);
    }
  }, 60_000);

  it("rejects a role forbidden in a snapshot that keeps role names as Keycloak spells them, on create and edit", async () => {
    // Snapshots taken before role names were canonical keyed and described roles by the names
    // exactly as Keycloak spells them, spaces included.
    const spelledRole = (role: string, forbidden: boolean, client?: string) => ({
      system_id: keycloakSystemId,
      kind: "role",
      external_id: client === undefined ? `realm:${role}` : `client:${client}:${role}`,
      name: client === undefined ? role : `${client}:${role}`,
      attrs: JSON.stringify({
        ...(client === undefined ? { scope: "realm" } : { scope: "client", client }),
        role,
        composite: true,
        forbidden,
      }),
    });
    await db
      .insertInto("external_object")
      .values([
        spelledRole(" sp-mgmt ", true),
        spelledRole("sp-mgmt", false),
        spelledRole(" sp-writer ", true, "sample-app"),
        spelledRole("sp-writer", false, "sample-app"),
        spelledRole("sp-admin", true, " sample-app "),
        spelledRole("sp-admin", false, "sample-app"),
        spelledRole(" sp-ops ", false),
        spelledRole("sp-ops", true),
      ])
      .execute();

    const forbiddenRefs: Array<[Record<string, unknown>, string[]]> = [
      [{ object: "/sp-forbidden", realmRoles: ["sp-mgmt"] }, ["externalRef.realmRoles.0"]],
      [{ object: "/sp-forbidden", realmRoles: [" sp-mgmt "] }, ["externalRef.realmRoles.0"]],
      [
        { object: "/sp-forbidden", clientRoles: { "sample-app": ["sp-writer"] } },
        ["externalRef.clientRoles.sample-app"],
      ],
      [
        { object: "/sp-forbidden", clientRoles: { "sample-app": ["sp-admin"] } },
        ["externalRef.clientRoles.sample-app"],
      ],
      [{ object: "/sp-forbidden", realmRoles: [" sp-ops "] }, ["externalRef.realmRoles.0"]],
    ];
    for (const [externalRef, paths] of forbiddenRefs) {
      const res = await call("POST", "/api/admin/entitlements", "admin", {
        ...validBody,
        code: "sp-forbidden",
        externalRef,
      });
      expect(res.status).toBe(422);
      expect(issuePaths(res.body)).toEqual(paths);
    }

    const benign = await createEntitlement("sp-benign", {
      externalRef: { object: "/sp-benign", realmRoles: ["Sp-Mgmt"] },
    });
    expect(benign.externalRef.realmRoles).toEqual(["Sp-Mgmt"]);
    for (const [externalRef, paths] of forbiddenRefs) {
      const res = await call("PATCH", `/api/admin/entitlements/${benign.id}`, "admin", {
        revision: benign.revision,
        externalRef: { ...externalRef, object: "/sp-benign" },
      });
      expect(res.status).toBe(422);
      expect(issuePaths(res.body)).toEqual(paths);
    }
  }, 60_000);

  it("stores and validates detailed descriptions", async () => {
    const created = await createEntitlement("details-example", {
      description: "Short summary",
      details: "## Rights\nRead only",
    });
    expect(created).toMatchObject({
      description: "Short summary",
      details: "## Rights\nRead only",
    });
    const path = `/api/admin/entitlements/${created.id}`;
    const edited = await call("PATCH", path, "admin", {
      revision: created.revision,
      details: "See [guide](https://example.com)",
      description: "Updated",
    });
    expect(edited.status).toBe(200);
    expect(detail(edited.body)).toMatchObject({
      details: "See [guide](https://example.com)",
      description: "Updated",
    });
    expect((await auditEvents(created.id)).at(-1)?.details).toMatchObject({
      before: { details: "## Rights\nRead only" },
      after: { details: "See [guide](https://example.com)" },
    });
    for (const body of [
      { description: "x".repeat(201) },
      { details: "x".repeat(4001) },
      { details: "bad\u0000text" },
    ]) {
      expect((await call("PATCH", path, "admin", { revision: 2, ...body })).status).toBe(422);
    }
    const cleared = await call("PATCH", path, "admin", { revision: 2, details: null });
    expect(cleared.status).toBe(200);
    expect(detail(cleared.body)).not.toHaveProperty("details");
  });

  it("edits with revision and audit, enqueues apply_entitlement on external object change, and guards object and role removal", async () => {
    const created = await createEntitlement("edit-me");
    const path = `/api/admin/entitlements/${created.id}`;
    const ref = (object: string, realmRoles: string[] = ["ops-reader"]) => ({
      object,
      realmRoles,
      clientRoles: { "sample-app": ["sample-reader"] },
    });

    const renamed = await call("PATCH", path, "admin", { name: "Edited", revision: 1 });
    expect(renamed.status).toBe(200);
    expect(detail(renamed.body)).toMatchObject({
      name: "Edited",
      revision: 2,
      applyState: "pending",
    });
    expect(await applyTasks(created.id)).toHaveLength(1);
    expect((await auditEvents(created.id)).at(-1)?.details).toMatchObject({
      revision: 2,
      before: { name: "Ops" },
      after: { name: "Edited" },
    });

    const stale = await call("PATCH", path, "admin", { name: "Stale", revision: 1 });
    expect(stale.status).toBe(409);
    expect(errorEnvelopeSchema.parse(stale.body).details).toMatchObject({
      reason: "stale_revision",
      currentRevision: 2,
    });

    const missing = await call("PATCH", "/api/admin/entitlements/999999", "admin", {
      name: "X",
      revision: 1,
    });
    expect(missing.status).toBe(404);

    const moved = await call("PATCH", path, "admin", {
      externalRef: ref("/edit-moved"),
      revision: 2,
    });
    expect(moved.status).toBe(200);
    expect(detail(moved.body).revision).toBe(3);
    expect((await applyTasks(created.id)).map((task) => task.idempotency_key)).toEqual([
      `apply_entitlement:${created.id}:1`,
      `apply_entitlement:${created.id}:3`,
    ]);

    await createEntitlement("edit-occupied");
    const duplicateOnPatch = await call("PATCH", path, "admin", {
      externalRef: ref("/edit-occupied"),
      revision: 3,
    });
    expect(duplicateOnPatch.status).toBe(409);
    expect(errorEnvelopeSchema.parse(duplicateOnPatch.body).details).toMatchObject({
      field: "externalRef.object",
    });

    await db
      .insertInto("access_grant")
      .values({
        person_id: String(user1Id),
        entitlement_id: String(created.id),
        origin: "import",
        status: "active",
      })
      .execute();
    await db
      .insertInto("external_object")
      .values(
        ["acc-1", "acc-2", "acc-3"].map((externalId) => ({
          system_id: keycloakSystemId,
          kind: "membership",
          external_id: externalId,
          parent_external_id: "/edit-moved",
        })),
      )
      .execute();

    const objectChange = await call("PATCH", path, "admin", {
      externalRef: ref("/edit-other"),
      revision: 3,
    });
    expect(objectChange.status).toBe(409);
    expect(errorEnvelopeSchema.parse(objectChange.body).details).toMatchObject({
      field: "externalRef.object",
    });

    const added = await call("PATCH", path, "admin", {
      externalRef: ref("/edit-moved", ["ops-reader", "ops-writer"]),
      revision: 3,
    });
    expect(added.status).toBe(200);
    expect(detail(added.body).revision).toBe(4);
    expect(detail(added.body).activeGrantsCount).toBe(1);

    for (const nextRef of [
      ref("/edit-moved"),
      { ...ref("/edit-moved", ["ops-reader", "ops-writer"]), clientRoles: {} },
    ]) {
      const removed = await call("PATCH", path, "admin", { externalRef: nextRef, revision: 4 });
      expect(removed.status).toBe(409);
      expect(errorEnvelopeSchema.parse(removed.body).details).toMatchObject({ affected: 3 });
    }
    expect((await applyTasks(created.id)).map((task) => task.idempotency_key)).not.toContain(
      `apply_entitlement:${created.id}:5`,
    );

    const confirmed = await call("PATCH", path, "admin", {
      externalRef: ref("/edit-moved"),
      revision: 4,
      confirm: true,
    });
    expect(confirmed.status).toBe(200);
    expect(detail(confirmed.body)).toMatchObject({
      revision: 5,
      externalRef: { ...ref("/edit-moved") },
      applyState: "pending",
    });
    expect((await auditEvents(created.id)).at(-1)?.details).toMatchObject({
      revision: 5,
      affected: 3,
    });
    expect((await applyTasks(created.id)).map((task) => task.idempotency_key)).toContain(
      `apply_entitlement:${created.id}:5`,
    );

    const badTerm = await call("PATCH", path, "admin", { termPolicy: "fixed", revision: 5 });
    expect(badTerm.status).toBe(422);
    expect(issuePaths(badTerm.body)).toEqual(["defaultTermDays", "maxTermDays"]);

    const fixed = await call("PATCH", path, "admin", {
      termPolicy: "fixed",
      defaultTermDays: 5,
      maxTermDays: 4,
      revision: 5,
    });
    expect(fixed.status).toBe(422);
    expect(issuePaths(fixed.body)).toEqual(["maxTermDays"]);

    const termSet = await call("PATCH", path, "admin", {
      termPolicy: "fixed",
      defaultTermDays: 7,
      maxTermDays: 14,
      description: null,
      approvalsRequired: 1,
      revision: 5,
    });
    expect(termSet.status).toBe(200);
    expect(detail(termSet.body)).toMatchObject({
      revision: 6,
      term: { perpetual: false, defaultDays: 7, maxDays: 14 },
      configuredApprovalsRequired: 1,
    });

    expect(detail(termSet.body).description).toBeUndefined();

    const defaultAboveMax = await call("PATCH", path, "admin", {
      defaultTermDays: 100,
      revision: 6,
    });
    expect(defaultAboveMax.status).toBe(422);
    expect(issuePaths(defaultAboveMax.body)).toEqual(["defaultTermDays"]);

    const perpetual = await call("PATCH", path, "admin", { termPolicy: "perpetual", revision: 6 });
    expect(perpetual.status).toBe(200);
    const perpetualDetail = detail(perpetual.body);
    expect(perpetualDetail).toMatchObject({ revision: 7, term: { perpetual: true } });
    expect(perpetualDetail.defaultTermDays).toBeUndefined();
    expect(perpetualDetail.maxTermDays).toBeUndefined();
    expect(await applyTasks(created.id)).toHaveLength(4);

    const invalidWithGrants = await call("PATCH", path, "admin", {
      externalRef: ref("no-leading-slash"),
      revision: 7,
    });
    expect(invalidWithGrants.status).toBe(422);
    expect(issuePaths(invalidWithGrants.body)).toEqual(["externalRef.object"]);

    const trimmedSameObject = await call("PATCH", path, "admin", {
      externalRef: ref(" /edit-moved "),
      revision: 7,
    });
    expect(trimmedSameObject.status).toBe(200);
    expect(detail(trimmedSameObject.body)).toMatchObject({
      revision: 8,
      externalObject: "/edit-moved",
    });
  }, 60_000);

  it("deletes only an unused entitlement without running tasks, removing its task rows in the same transaction", async () => {
    const used = await createEntitlement("delete-used");
    await db
      .insertInto("access_grant")
      .values({
        person_id: String(user1Id),
        entitlement_id: String(used.id),
        origin: "import",
        status: "active",
      })
      .execute();
    const usedRes = await call("DELETE", `/api/admin/entitlements/${used.id}`, "admin");
    expect(usedRes.status).toBe(409);

    const requested = await createEntitlement("delete-requested");
    await inTx(async (trx) => {
      const request = await trx
        .insertInto("request")
        .values({
          author_id: String(user1Id),
          beneficiary_id: String(user1Id),
          justification: "Need access",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await trx
        .insertInto("request_item")
        .values({ request_id: request.id, entitlement_id: String(requested.id) })
        .execute();
    });
    const requestedRes = await call("DELETE", `/api/admin/entitlements/${requested.id}`, "admin");
    expect(requestedRes.status).toBe(409);

    const unused = await createEntitlement("delete-unused");
    const [unusedTask] = await applyTasks(unused.id);
    const deleted = await call("DELETE", `/api/admin/entitlements/${unused.id}`, "admin");
    expect(deleted.status).toBe(200);
    expect(deleted.body).toEqual({
      deleted: true,
      id: unused.id,
    } satisfies DeleteEntitlementResponse);
    expect(
      await db
        .selectFrom("entitlement")
        .select("id")
        .where("id", "=", String(unused.id))
        .executeTakeFirst(),
    ).toBeUndefined();
    expect(await applyTasks(unused.id)).toHaveLength(0);
    const audit = await auditEvents(unused.id);
    expect(audit.at(-1)?.details).toMatchObject({
      revision: 1,
      before: { code: "delete-unused" },
      after: null,
      removedTasks: [Number(unusedTask?.id)],
    });

    const running = await createEntitlement("delete-running");
    const [runningTask] = await applyTasks(running.id);
    await sql`UPDATE pgboss.job SET state = 'active' WHERE data->>'taskId' = ${runningTask?.id ?? ""}`.execute(
      testDb.ownerDb,
    );
    const runningRes = await call("DELETE", `/api/admin/entitlements/${running.id}`, "admin");
    expect(runningRes.status).toBe(409);
    expect(await applyTasks(running.id)).toHaveLength(1);
    await sql`UPDATE pgboss.job SET state = 'completed' WHERE data->>'taskId' = ${runningTask?.id ?? ""}`.execute(
      testDb.ownerDb,
    );

    const missing = await call("DELETE", "/api/admin/entitlements/999999", "admin");
    expect(missing.status).toBe(404);
  }, 60_000);

  it("retire cancels pending items with reason retired, recalculates requests, notifies authors and keeps grants; restore clears retired_at", async () => {
    const retired = await createEntitlement("retire-me", {
      externalRef: { ...keycloakRef, object: "/retire-me" },
    });
    const other = await createEntitlement("retire-other", {
      system: "gitlab",
      externalRef: { object: "group:team/other", level: "developer" },
    });
    const expiresAt = new Date("2027-09-01T00:00:00.000Z");
    const seed = await inTx(async (trx) => {
      const grant = async (personId: number) =>
        trx
          .insertInto("access_grant")
          .values({
            person_id: String(personId),
            entitlement_id: String(retired.id),
            origin: "import",
            status: "active",
            expires_at: expiresAt,
          })
          .returning("id")
          .executeTakeFirstOrThrow();
      const grantUser1 = await grant(user1Id);
      const grantUser2 = await grant(user2Id);
      const request = async (authorId: number) =>
        trx
          .insertInto("request")
          .values({
            author_id: String(authorId),
            beneficiary_id: String(authorId),
            justification: "Need",
          })
          .returning("id")
          .executeTakeFirstOrThrow();
      const item = (values: {
        request_id: string;
        entitlement_id: number;
        kind?: "grant" | "extension";
        grant_id?: string;
        status: string;
      }) =>
        trx
          .insertInto("request_item")
          .values({
            request_id: values.request_id,
            entitlement_id: String(values.entitlement_id),
            kind: values.kind ?? "grant",
            grant_id: values.grant_id ?? null,
            status: values.status,
          })
          .returning("id")
          .executeTakeFirstOrThrow();

      const r1 = await request(user1Id);
      const i1 = await item({ request_id: r1.id, entitlement_id: retired.id, status: "pending" });
      const i2 = await item({ request_id: r1.id, entitlement_id: other.id, status: "pending" });
      const r2 = await request(user2Id);
      const i3 = await item({
        request_id: r2.id,
        entitlement_id: retired.id,
        kind: "extension",
        grant_id: grantUser2.id,
        status: "pending",
      });
      const i4 = await item({ request_id: r2.id, entitlement_id: other.id, status: "rejected" });
      const r3 = await request(user1Id);
      await trx
        .updateTable("request")
        .set({ status: "in_progress" })
        .where("id", "=", r3.id)
        .execute();
      const i5 = await item({ request_id: r3.id, entitlement_id: retired.id, status: "approved" });
      return { r1, r2, r3, i1, i2, i3, i4, i5, grantUser1, grantUser2 };
    });

    const path = `/api/admin/entitlements/${retired.id}`;
    const staleRetire = await call("POST", `${path}/retire`, "admin", { revision: 2 });
    expect(staleRetire.status).toBe(409);

    const res = await call("POST", `${path}/retire`, "admin", { revision: 1 });
    expect(res.status).toBe(200);
    const body = retireEntitlementResponseSchema.parse(res.body);
    expect(body).toMatchObject({
      id: retired.id,
      revision: 2,
      retired: true,
      retiredAt: "2026-06-20T09:00:00.000Z",
      cancelledItems: 2,
      pendingItemsCount: 0,
      activeGrantsCount: 2,
    });

    const items = await db
      .selectFrom("request_item")
      .selectAll()
      .where("entitlement_id", "in", [String(retired.id), String(other.id)])
      .orderBy("id", "asc")
      .execute();
    const byId = new Map(items.map((item) => [item.id, item]));
    expect(byId.get(seed.i1.id)).toMatchObject({ status: "cancelled", cancel_reason: "retired" });
    expect(byId.get(seed.i3.id)).toMatchObject({ status: "cancelled", cancel_reason: "retired" });
    expect(byId.get(seed.i2.id)).toMatchObject({ status: "pending", cancel_reason: null });
    expect(byId.get(seed.i4.id)).toMatchObject({ status: "rejected", cancel_reason: null });
    expect(byId.get(seed.i5.id)).toMatchObject({ status: "approved", cancel_reason: null });

    const requests = await db
      .selectFrom("request")
      .selectAll()
      .where("id", "in", [seed.r1.id, seed.r2.id, seed.r3.id])
      .execute();
    const statusById = new Map(requests.map((request) => [request.id, request]));
    expect(statusById.get(seed.r1.id)).toMatchObject({ status: "pending", closed_at: null });
    expect(statusById.get(seed.r2.id)).toMatchObject({
      status: "cancelled",
      closed_at: clock.now(),
    });
    expect(statusById.get(seed.r3.id)).toMatchObject({ status: "in_progress", closed_at: null });

    const grants = await db
      .selectFrom("access_grant")
      .select(["id", "status", "expires_at"])
      .where("entitlement_id", "=", String(retired.id))
      .execute();
    expect(grants).toHaveLength(2);
    expect(
      grants.every(
        (grant) => grant.status === "active" && grant.expires_at?.getTime() === expiresAt.getTime(),
      ),
    ).toBe(true);

    const notifications = await db
      .selectFrom("notification")
      .selectAll()
      .where("event", "in", ["item.cancelled_retired", "extension.cancelled_retired"])
      .orderBy("id", "asc")
      .execute();
    expect(notifications).toHaveLength(2);
    expect(notifications[0]).toMatchObject({
      event: "item.cancelled_retired",
      recipient_id: String(user1Id),
      dedupe_key: `item.cancelled_retired:${seed.i1.id}`,
      payload: {
        requestId: Number(seed.r1.id),
        resource: "Ops",
        retiredAt: "2026-06-20T09:00:00.000Z",
      },
    });
    expect(notifications[1]).toMatchObject({
      event: "extension.cancelled_retired",
      recipient_id: String(user2Id),
      dedupe_key: `extension.cancelled_retired:${seed.i3.id}`,
      payload: {
        requestId: Number(seed.r2.id),
        resource: "Ops",
        retiredAt: "2026-06-20T09:00:00.000Z",
        expiresAt: "2027-09-01T00:00:00.000Z",
      },
    });
    const notifyTasks = await db
      .selectFrom("outbox_task")
      .select("notification_id")
      .where("operation", "=", "notify")
      .execute();
    expect(notifyTasks.map((task) => task.notification_id).sort()).toEqual(
      notifications.map((notification) => notification.id).sort(),
    );

    expect((await auditEvents(retired.id)).at(-1)?.details).toMatchObject({
      revision: 2,
      reason: "retired",
      cancelledItems: 2,
      before: { retiredAt: null },
      after: { retiredAt: "2026-06-20T09:00:00.000Z" },
    });

    const again = await call("POST", `${path}/retire`, "admin", { revision: 2 });
    expect(again.status).toBe(409);

    const restored = await call("POST", `${path}/restore`, "admin", { revision: 2 });
    expect(restored.status).toBe(200);
    const restoredDetail = detail(restored.body);
    expect(restoredDetail).toMatchObject({
      id: retired.id,
      revision: 3,
      retired: false,
      activeGrantsCount: 2,
      isRequestable: true,
    });
    expect(restoredDetail.retiredAt).toBeUndefined();
    const cancelledAfterRestore = await db
      .selectFrom("request_item")
      .select("status")
      .where("id", "=", seed.i1.id)
      .executeTakeFirstOrThrow();
    expect(cancelledAfterRestore.status).toBe("cancelled");
    expect((await auditEvents(retired.id)).at(-1)?.details).toMatchObject({
      revision: 3,
      before: { retiredAt: "2026-06-20T09:00:00.000Z" },
      after: { retiredAt: null },
    });

    const restoreActive = await call("POST", `${path}/restore`, "admin", { revision: 3 });
    expect(restoreActive.status).toBe(409);
  }, 60_000);

  it("defaults the leads mode to off and persists an admin opt-in", async () => {
    const path = "/api/admin/settings";
    const fresh = await call("GET", path, "admin");
    const { revision } = adminSettingsResponseSchema.parse(fresh.body);
    const legacy = await call("PUT", path, "admin", {
      revision,
      settings: { autoCancelDays: 14 },
    });
    expect(legacy.status).toBe(200);
    const upgraded = await call("GET", path, "admin");
    expect([fresh.body, upgraded.body]).toMatchObject([
      { settings: { leadsManagementEnabled: false } },
      { settings: { leadsManagementEnabled: false } },
    ]);

    const enabled = await call("PUT", path, "admin", {
      revision: revision + 1,
      settings: { leadsManagementEnabled: true },
    });
    expect(enabled).toMatchObject({
      status: 200,
      body: { settings: { leadsManagementEnabled: true } },
    });
    expect(await call("GET", path, "admin")).toMatchObject({
      status: 200,
      body: { settings: { leadsManagementEnabled: true } },
    });
    expect(
      await call("PUT", path, "admin", {
        revision: revision + 2,
        settings: { leadsManagementEnabled: false },
      }),
    ).toMatchObject({ status: 200, body: { settings: { leadsManagementEnabled: false } } });
  });

  it("rejects leads mode on create and update while the setting is off", async () => {
    const path = "/api/admin/entitlements";
    const existing = await createEntitlement("managed-catalog-item");
    const created = await call("POST", path, "admin", {
      ...validBody,
      code: "leads-mode-rejected",
      externalRef: { ...keycloakRef, object: "/leads-mode-rejected" },
      managedBy: "leads",
    });
    const updated = await call("PATCH", `${path}/${existing.id}`, "admin", {
      revision: existing.revision,
      managedBy: "leads",
    });
    const refusal = {
      status: 409,
      body: { code: "conflict", details: { reason: "leads_management_disabled" } },
    };
    expect([created, updated]).toMatchObject([refusal, refusal]);
  });

  it("counts catalog items using leads mode and refuses to disable it until they switch", async () => {
    const path = "/api/admin/settings";
    const before = adminSettingsResponseSchema.parse((await call("GET", path, "admin")).body);
    await db
      .insertInto("setting")
      .values({
        key: "leadsManagementEnabled",
        value: JSON.stringify(true),
        revision: before.revision,
        updated_at: clock.now(),
        updated_by: String(adminPersonId),
      })
      .onConflict((conflict) =>
        conflict.column("key").doUpdateSet({
          value: JSON.stringify(true),
          revision: before.revision,
        }),
      )
      .execute();
    const first = await createEntitlement("leads-first", { managedBy: "leads" });
    const second = await createEntitlement("leads-second");
    const switched = await call("PATCH", `/api/admin/entitlements/${second.id}`, "admin", {
      revision: second.revision,
      managedBy: "leads",
    });
    expect(switched.status).toBe(200);
    expect(detail(switched.body).managedBy).toBe("leads");

    const disable = {
      revision: before.revision,
      settings: { leadsManagementEnabled: false, autoCancelDays: 12 },
    };
    expect(await call("PUT", path, "admin", disable)).toMatchObject({
      status: 409,
      body: { code: "conflict", details: { reason: "leads_management_in_use", count: 2 } },
    });
    expect(await call("GET", path, "admin")).toMatchObject({
      status: 200,
      body: {
        revision: disable.revision,
        settings: { leadsManagementEnabled: true, autoCancelDays: before.settings.autoCancelDays },
      },
    });
    for (const item of [first, detail(switched.body)]) {
      const changed = await call("PATCH", `/api/admin/entitlements/${item.id}`, "admin", {
        revision: item.revision,
        managedBy: "dopusk",
      });
      expect(changed.status).toBe(200);
    }
    expect(await call("PUT", path, "admin", disable)).toMatchObject({
      status: 200,
      body: { settings: { leadsManagementEnabled: false } },
    });
  });

  it("derives applyState from the latest apply_entitlement task and Retry enqueues a new task with 202", async () => {
    const created = await createEntitlement("apply-me", {
      externalRef: { ...keycloakRef, object: "/apply-me" },
    });
    const path = `/api/admin/entitlements/${created.id}`;
    const [first] = await applyTasks(created.id);
    await db
      .updateTable("outbox_task")
      .set({ status: "failed", last_error: "Group not found", finished_at: clock.now() })
      .where("id", "=", first?.id ?? "")
      .execute();

    const afterFailure = await call("PATCH", path, "admin", { name: "Apply Me", revision: 1 });
    const afterFailureDetail = detail(afterFailure.body);
    expect(afterFailureDetail).toMatchObject({ revision: 2, applyState: "failed" });
    expect(afterFailureDetail.lastApplyError).toBeUndefined();

    const forbidden = await call("POST", `${path}/apply`, "user1");
    expect(forbidden.status).toBe(403);
    const missing = await call("POST", "/api/admin/entitlements/999999/apply", "admin");
    expect(missing.status).toBe(404);

    const retry = await call("POST", `${path}/apply`, "admin");
    expect(retry.status).toBe(202);
    const accepted = taskAcceptedSchema.parse(retry.body);
    expect(accepted.taskId).toBe(Number((await applyTasks(created.id))[1]?.id));
    expect(String(accepted.taskId)).not.toBe(first?.id);

    const retryAgain = await call("POST", `${path}/apply`, "admin");
    expect(retryAgain.status).toBe(202);
    expect(retryAgain.body).toEqual(accepted);

    const tasks = await applyTasks(created.id);
    expect(tasks.map((task) => [task.status, task.idempotency_key])).toEqual([
      ["failed", `apply_entitlement:${created.id}:1`],
      ["queued", `apply_entitlement:${created.id}:2`],
    ]);
    expect(tasks[1]?.requested_by).toBe(String(adminPersonId));
    expect(await auditEvents(created.id)).toHaveLength(2);

    await db
      .updateTable("outbox_task")
      .set({ status: "done", last_error: null, finished_at: clock.now() })
      .where("id", "=", String(accepted.taskId))
      .execute();
    const afterDone = await call("PATCH", path, "admin", { name: "Apply Me", revision: 2 });
    expect(detail(afterDone.body)).toMatchObject({ revision: 3, applyState: "applied" });
  }, 60_000);

  it("inherits two approvals for standard entitlements when standardMode is owner_then_admin", async () => {
    const currentSettings = await call("GET", "/api/admin/settings", "admin");
    expect(currentSettings.status).toBe(200);
    const initialRevision = (currentSettings.body as { revision: number }).revision;

    const updatedSettings = await call("PUT", "/api/admin/settings", "admin", {
      settings: { approvals: { standardMode: "owner_then_admin" } },
      revision: initialRevision,
    });
    expect(updatedSettings.status).toBe(200);
    const nextRevision = (updatedSettings.body as { revision: number }).revision;

    try {
      const created = await createEntitlement("standard-two-step");
      expect(created.approvalClass).toBe("standard");
      expect(created.approvalsRequired).toBe(2);
      expect(created.configuredApprovalsRequired).toBeUndefined();

      const patched = await call("PATCH", `/api/admin/entitlements/${created.id}`, "admin", {
        name: "Standard Two Step",
        revision: created.revision,
      });
      expect(patched.status).toBe(200);
      expect(detail(patched.body).approvalsRequired).toBe(2);
    } finally {
      await call("PUT", "/api/admin/settings", "admin", {
        settings: { approvals: { standardMode: "owner_or_admin" } },
        revision: nextRevision,
      });
    }
  }, 60_000);

  it("checks admin role before starting pg-boss and skips bossReady when no job is enqueued", async () => {
    const target = await createEntitlement("boss-guard");
    let startCalls = 0;
    const failingBoss = createApiBoss(testDb.appUrl);
    failingBoss.start = async () => {
      startCalls += 1;
      throw new Error("DB down");
    };

    const downApp = createTestApp({
      config: makeTestConfig(),
      db,
      clock,
      boss: failingBoss,
      logger: { warn: () => {}, error: () => {} },
      resolveActor: async (request) => {
        const key = request.headers.get("x-test-actor");
        if (key === "admin") {
          return {
            kind: "user",
            userId: "api-admin",
            personId: adminPersonId,
            login: "api.admin",
            role: "admin",
            locale: "ru",
          };
        }
        if (key === "user1") {
          return {
            kind: "user",
            userId: "api-user1",
            personId: user1Id,
            login: "api.user1",
            role: "user",
            locale: "ru",
          };
        }
        return null;
      },
    });

    const sendDown = async (method: string, path: string, actor: string, body?: unknown) => {
      const res = await downApp.handle(
        new Request(`http://localhost${path}`, {
          method,
          headers: {
            "x-test-actor": actor,
            ...(body !== undefined ? { "content-type": "application/json" } : {}),
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        }),
      );
      return res.status;
    };

    try {
      expect(await sendDown("POST", "/api/admin/entitlements", "user1", validBody)).toBe(403);
      expect(startCalls).toBe(0);

      expect(
        await sendDown("PATCH", `/api/admin/entitlements/${target.id}`, "admin", {
          name: "Renamed Without Boss",
          revision: target.revision,
        }),
      ).toBe(200);
      expect(startCalls).toBe(0);

      expect(
        await sendDown("POST", "/api/admin/entitlements", "admin", {
          ...validBody,
          code: "boss-guard-fail",
          externalRef: { ...keycloakRef, object: "/boss-guard-fail" },
        }),
      ).toBe(500);
      expect(startCalls).toBe(1);
    } finally {
      await downApp.stop().catch(() => {});
    }
  }, 60_000);
});
