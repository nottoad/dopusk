import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, DB_APP_ROLE, loadConfig } from "@dopusk/config";
import {
  errorEnvelopeSchema,
  type PanelSystem,
  panelSystemSchema,
  panelSystemsListResponseSchema,
} from "@dopusk/contract";
import { type Actor, recordPanelSystemCheck } from "@dopusk/core";
import {
  createApiBoss,
  type DopuskDatabase,
  grantAppRolePrivileges,
  type Json,
  migratePgBoss,
  syncTargetSystems,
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
  DOPUSK_AUTH_SECRET: "api-panel-systems-session-secret-32b",
  DOPUSK_OIDC_CLIENT_SECRET: "api-panel-systems-oidc-secret-value",
};

const YAML = `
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
      clientSecret: PANEL_SYSTEMS_TEST_SECRET
__PANEL_SYSTEMS__
`;

// The worker, not the API, owns this directory; the API only forwards the settings.
const PANEL_SYSTEMS_ON = `
panelSystems:
  enabled: true
  secretsDir: /run/dopusk/panel-secrets
  allowedHosts:
    - gitlab.example.com
    - api.github.com
    - headscale.example.com
`;

const START = "2026-09-01T08:00:00.000Z";
const BASE = "/api/admin/panel-systems";
// Looks like a credential; must never reach a response or the audit log.
const TOKEN_VALUE = "glpat-panel-secret-value-0123456789abcdef"; // gitleaks:allow

const GITLAB = {
  code: "gitlab-panel",
  name: "GitLab panel",
  type: "gitlab",
  connection: { baseUrl: "https://gitlab.example.com", protectedAccounts: ["root"] },
  scope: { groups: ["platform"] },
  secretRefs: { tokenEnv: "gitlab-panel.token" },
  reconcileCeiling: "observe",
};

interface AuditRow {
  action: string;
  object_type: string;
  object_id: number | null;
  actor_login: string;
  details: Record<string, unknown>;
}

describe("Panel systems over HTTP", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  let app: ApiApp;
  let appOff: ApiApp;
  let adminPersonId = 0;
  const clock = new ManualClock(START);
  const actors: Record<string, Actor> = {};

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);
    await db
      .insertInto("target_system")
      .values({ code: "keycloak", name: "Keycloak", connector_type: "keycloak", mark: 1 })
      .execute();

    // "owner" and "user" are two people without the administrator role.
    for (const [key, login, role] of [
      ["admin", "panel.api.admin", "admin"],
      ["owner", "panel.api.owner", "user"],
      ["user", "panel.api.user", "user"],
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
        userId: `panel-api-${key}`,
        personId: Number(person.id),
        login,
        role,
        locale: "en",
      };
      if (key === "admin") adminPersonId = Number(person.id);
    }

    boss = createApiBoss(testDb.appUrl);
    boss.on("error", () => {});
    const config = (panelSystems: string): AppConfig =>
      loadConfig(TEST_ENV, {
        profile: "api",
        yaml: YAML.replace("__PANEL_SYSTEMS__", panelSystems),
      });
    app = startApp(config(PANEL_SYSTEMS_ON));
    appOff = startApp(config(""));
  }, 120_000);

  afterAll(async () => {
    await app?.stop().catch(() => {});
    await appOff?.stop().catch(() => {});
    await testDb?.stop();
  }, 60_000);

  function startApp(config: AppConfig): ApiApp {
    return createTestApp({
      config,
      db,
      clock,
      boss: boss,
      resolveActor: async (request) => actors[request.headers.get("x-test-actor") ?? ""] ?? null,
    });
  }

  async function call(
    method: string,
    path: string,
    actor = "admin",
    body?: unknown,
    target: ApiApp = app,
  ): Promise<{ status: number; body: unknown }> {
    const res = await target.handle(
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

  const create = async (overrides: Record<string, unknown> = {}): Promise<PanelSystem> => {
    const response = await call("POST", BASE, "admin", { ...GITLAB, ...overrides });
    expect(response.status).toBe(201);
    return panelSystemSchema.parse(response.body);
  };

  const stored = (id: number) =>
    db
      .selectFrom("target_system")
      .selectAll()
      .where("id", "=", String(id))
      .executeTakeFirstOrThrow();

  async function auditRows(objectId: number): Promise<AuditRow[]> {
    const { rows } = await sql<AuditRow>`
      SELECT action, object_type, object_id::int AS object_id, actor_login, details
      FROM audit_event
      WHERE object_type = 'target_system' AND action LIKE 'panel_system.%'
        AND object_id = ${String(objectId)}::bigint
      ORDER BY audit_event.id
    `.execute(db);
    return rows;
  }

  const systemPath = (id: number) => `${BASE}/${id}`;

  it("refuses a caller without a session on every panel system route", async () => {
    const system = await create({ code: "gitlab-sign-in" });
    for (const [method, path, body] of [
      ["GET", BASE, undefined],
      ["POST", BASE, GITLAB],
      ["GET", systemPath(system.id), undefined],
      ["PATCH", systemPath(system.id), { revision: system.revision, name: "Renamed" }],
      ["POST", `${systemPath(system.id)}/check`, undefined],
      ["POST", `${systemPath(system.id)}/enable`, undefined],
      ["POST", `${systemPath(system.id)}/disable`, undefined],
    ] as const) {
      const response = await call(method, path, "", body);
      expect([method, path, response.status]).toEqual([method, path, 401]);
      expect(errorEnvelopeSchema.parse(response.body).code).toBe("unauthenticated");
    }
  });

  it("answers 403 admin_required to a non-administrator on every route and changes nothing", async () => {
    const system = await create({ code: "gitlab-roles" });
    const before = await auditRows(system.id);
    for (const role of ["owner", "user"]) {
      const results: unknown[] = [];
      for (const [method, path, body] of [
        ["GET", BASE, undefined],
        ["POST", BASE, { ...GITLAB, code: "gitlab-forbidden" }],
        ["GET", systemPath(system.id), undefined],
        ["PATCH", systemPath(system.id), { name: "Renamed" }],
        ["POST", `${systemPath(system.id)}/check`, undefined],
        ["POST", `${systemPath(system.id)}/enable`, undefined],
        ["POST", `${systemPath(system.id)}/disable`, undefined],
      ] as const) {
        const response = await call(method, path, role, body);
        results.push([
          method,
          path,
          response.status,
          errorEnvelopeSchema.parse(response.body).details,
        ]);
      }
      expect(results).toEqual(
        [
          ["GET", BASE],
          ["POST", BASE],
          ["GET", systemPath(system.id)],
          ["PATCH", systemPath(system.id)],
          ["POST", `${systemPath(system.id)}/check`],
          ["POST", `${systemPath(system.id)}/enable`],
          ["POST", `${systemPath(system.id)}/disable`],
        ].map(([method, path]) => [method, path, 403, { reason: "admin_required" }]),
      );
    }
    expect(await auditRows(system.id)).toEqual(before);
    expect((await stored(system.id)).panel_status).toBe("draft");
    expect(
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "gitlab-forbidden")
        .execute(),
    ).toEqual([]);
  });

  it("checks every saved address against panelSystems.allowedHosts", async () => {
    const allowed = await create({ code: "gitlab-allowed" });
    expect(allowed).toMatchObject({
      status: "draft",
      type: "gitlab",
      reconcileCeiling: "observe",
      connection: GITLAB.connection,
      scope: GITLAB.scope,
      credentialRefs: GITLAB.secretRefs,
      lastCheckedAt: null,
      lastCheckOk: null,
      secretStatus: {},
    });
    expect(Object.keys(allowed).sort()).toEqual([
      "code",
      "connection",
      "credentialRefs",
      "id",
      "lastCheckOk",
      "lastCheckedAt",
      "name",
      "reconcileCeiling",
      "revision",
      "scope",
      "secretStatus",
      "status",
      "type",
    ]);

    const refusedCases = [
      ["another host", { baseUrl: "https://gitlab.other.test" }, "connection.baseUrl"],
      ["plain HTTP", { baseUrl: "http://gitlab.example.com" }, "connection.baseUrl"],
      ["an IP literal", { baseUrl: "https://127.0.0.1" }, "connection.baseUrl"],
      ["user information", { baseUrl: `https://user:${TOKEN_VALUE}@example.com` }, "connection"],
    ] as const;
    for (const [index, [label, connection, path]] of refusedCases.entries()) {
      const refused = await call("POST", BASE, "admin", {
        ...GITLAB,
        code: `gitlab-address-${index}`,
        connection,
      });
      expect([label, refused.status]).toEqual([label, 422]);
      const envelope = errorEnvelopeSchema.parse(refused.body);
      const issues = (envelope.details?.issues as { path: string; message: string }[]) ?? [];
      expect([label, issues.some((issue) => issue.path.startsWith(path))]).toEqual([label, true]);
      expect(JSON.stringify(refused.body)).not.toContain(TOKEN_VALUE);
    }
    expect(
      await db
        .selectFrom("target_system")
        .select("code")
        .where("code", "like", "gitlab-address%")
        .execute(),
    ).toEqual([]);

    const moved = await call("PATCH", systemPath(allowed.id), "admin", {
      revision: allowed.revision,
      connection: { baseUrl: "https://gitlab.other.test" },
    });
    expect(moved.status).toBe(422);
    expect((await stored(allowed.id)).panel_connection_json).toEqual(GITLAB.connection);

    const nested = await call("PATCH", systemPath(allowed.id), "admin", {
      revision: allowed.revision,
      scope: { baseUrl: "https://gitlab.other.test" },
    });
    expect(nested.status).toBe(422);
    expect((await stored(allowed.id)).panel_scope_json).toEqual(GITLAB.scope);
    expect(await auditRows(allowed.id)).toHaveLength(1);
  });

  it("answers an address without a scheme with a field error, whichever type parses it itself", async () => {
    const types = [
      {
        type: "github",
        connection: { org: "example-org", appId: 12345 },
        secretRefs: { privateKeyEnv: "github-panel.pem" },
      },
      {
        type: "headscale",
        connection: { baseUrl: "https://headscale.example.com" },
        secretRefs: { apiKeyEnv: "headscale-panel.key" },
      },
    ] as const;
    for (const { type, connection, secretRefs } of types) {
      const body = { name: `${type} panel`, type, secretRefs, reconcileCeiling: "observe" };
      const created = await call("POST", BASE, "admin", {
        ...body,
        code: `${type}-panel`,
        connection,
      });
      expect([type, created.status]).toEqual([type, 201]);
      const system = panelSystemSchema.parse(created.body);
      const savedConnection = (await stored(system.id)).panel_connection_json;

      for (const baseUrl of ["", "api.github.com", "//evil.example.net", "not a url"]) {
        const attempts = {
          POST: await call("POST", BASE, "admin", {
            ...body,
            code: `${type}-refused`,
            connection: { ...connection, baseUrl },
          }),
          PATCH: await call("PATCH", systemPath(system.id), "admin", {
            revision: system.revision,
            connection: { ...connection, baseUrl },
          }),
        };
        for (const [method, response] of Object.entries(attempts)) {
          const label = [type, method, baseUrl];
          expect([...label, response.status]).toEqual([...label, 422]);
          const envelope = errorEnvelopeSchema.parse(response.body);
          expect([...label, envelope.code]).toEqual([...label, "validation"]);
          const issues = (envelope.details?.issues as { path: string }[]) ?? [];
          expect([...label, issues.some((issue) => issue.path === "connection.baseUrl")]).toEqual([
            ...label,
            true,
          ]);
        }
      }
      expect((await stored(system.id)).panel_connection_json).toEqual(savedConnection);
    }
    expect(
      await db
        .selectFrom("target_system")
        .select("code")
        .where("code", "like", "%-refused")
        .execute(),
    ).toEqual([]);
  });

  it("accepts only the panel types and never the enforce ceiling", async () => {
    for (const [label, overrides] of [
      ["a configuration-only type", { code: "gitlab-type", type: "keycloak" }],
      ["the enforce ceiling", { code: "gitlab-ceiling", reconcileCeiling: "enforce" }],
      [
        "a credential file name with a path",
        { code: "gitlab-ref", secretRefs: { tokenEnv: "../escape" } },
      ],
      [
        "a secret value in place of a credential file name",
        { code: "gitlab-value", secretRefs: { tokenEnv: TOKEN_VALUE } },
      ],
    ] as const) {
      const response = await call("POST", BASE, "admin", { ...GITLAB, ...overrides });
      expect([label, response.status]).toEqual([label, 422]);
      expect(JSON.stringify(response.body)).not.toContain(TOKEN_VALUE);
    }
    const system = await create({ code: "gitlab-ceiling" });
    expect(
      (
        await call("PATCH", systemPath(system.id), "admin", {
          revision: system.revision,
          reconcileCeiling: "enforce",
        })
      ).status,
    ).toBe(422);
    expect((await stored(system.id)).reconcile_ceiling).toBe("observe");
  });

  it("audits connecting, changing and disconnecting with the non-secret fields", async () => {
    const system = await create();
    expect(await auditRows(system.id)).toEqual([
      {
        action: "panel_system.created",
        object_type: "target_system",
        object_id: system.id,
        actor_login: "panel.api.admin",
        details: {
          before: null,
          after: {
            code: "gitlab-panel",
            name: "GitLab panel",
            connectorType: "gitlab",
            panelStatus: "draft",
            reconcileCeiling: "observe",
            connection: { baseUrl: "https://gitlab.example.com", protectedAccounts: ["root"] },
            scope: { groups: ["platform"] },
            credentialRefs: { tokenEnv: "gitlab-panel.token" },
            lastCheckedAt: null,
            lastCheckOk: null,
          },
        },
      },
    ]);

    const renamed = await call("PATCH", systemPath(system.id), "admin", {
      revision: system.revision,
      name: "GitLab main",
    });
    expect(renamed.status).toBe(200);
    expect(panelSystemSchema.parse(renamed.body)).toMatchObject({
      name: "GitLab main",
      status: "draft",
      revision: system.revision + 1,
    });
    const connected = {
      connection: GITLAB.connection,
      scope: GITLAB.scope,
      credentialRefs: GITLAB.secretRefs,
    };
    expect(await recordPanelSystemCheck(db, system.id, connected, true, { clock })).toEqual({
      record: expect.objectContaining({ status: "draft", lastCheckOk: true }),
      recorded: true,
    });
    expect((await call("POST", `${systemPath(system.id)}/enable`)).status).toBe(200);
    expect((await call("POST", `${systemPath(system.id)}/disable`)).status).toBe(200);

    const rows = await auditRows(system.id);
    expect(rows.map((row) => row.action)).toEqual([
      "panel_system.created",
      "panel_system.changed",
      "panel_system.enabled",
      "panel_system.disabled",
    ]);
    expect(rows.slice(1).map((row) => [row.details.before, row.details.after])).toEqual([
      [
        expect.objectContaining({ name: "GitLab panel", panelStatus: "draft" }),
        expect.objectContaining({ name: "GitLab main", panelStatus: "draft" }),
      ],
      [
        expect.objectContaining({ name: "GitLab main", panelStatus: "draft", lastCheckOk: true }),
        expect.objectContaining({ name: "GitLab main", panelStatus: "enabled", lastCheckOk: true }),
      ],
      [
        expect.objectContaining({ panelStatus: "enabled", lastCheckOk: true }),
        expect.objectContaining({ panelStatus: "disabled", lastCheckOk: true }),
      ],
    ]);
    expect(new Set(rows.map((row) => row.actor_login))).toEqual(new Set(["panel.api.admin"]));
    const audited = JSON.stringify(rows);
    expect(audited).not.toContain(TOKEN_VALUE);
    expect(audited).not.toContain("panelAction");
    for (const row of rows) {
      expect(Object.keys(row.details).sort()).toEqual(["after", "before"]);
    }
  });

  it("writes the system and its audit event in one transaction", async () => {
    await sql`REVOKE INSERT ON audit_event FROM ${sql.raw(`"${DB_APP_ROLE}"`)}`.execute(
      testDb.ownerDb,
    );
    try {
      const response = await call("POST", BASE, "admin", { ...GITLAB, code: "gitlab-unaudited" });
      expect(response.status).toBe(500);
      expect(errorEnvelopeSchema.parse(response.body)).toEqual({
        code: "internal",
        message: "Internal server error",
      });
      expect(JSON.stringify(response.body)).not.toContain("audit_event");
    } finally {
      await grantAppRolePrivileges(testDb.ownerDb);
    }
    expect(
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "gitlab-unaudited")
        .execute(),
    ).toEqual([]);
  });

  it("queues the connection check for the worker and enables only a checked system", async () => {
    const system = await create({ code: "gitlab-check" });
    const path = systemPath(system.id);

    const early = await call("POST", `${path}/enable`);
    expect(early.status).toBe(409);
    expect(errorEnvelopeSchema.parse(early.body).details).toMatchObject({
      reason: "panel_system_unchecked",
      issues: [{ path: "status" }],
    });

    const queued = await call("POST", `${path}/check`);
    expect(queued.status).toBe(202);
    const taskId = (queued.body as { taskId: number }).taskId;
    const task = await db
      .selectFrom("outbox_task")
      .select(["operation", "system_id", "requested_by", "status"])
      .where("id", "=", String(taskId))
      .executeTakeFirstOrThrow();
    expect(task).toEqual({
      operation: "check_connection",
      system_id: String(system.id),
      requested_by: String(adminPersonId),
      status: "queued",
    });

    // A late result of a check that started before the connection changed approves nothing.
    const snapshot = {
      connection: GITLAB.connection,
      scope: GITLAB.scope,
      credentialRefs: GITLAB.secretRefs,
    };
    await call("PATCH", path, "admin", {
      revision: system.revision,
      secretRefs: { tokenEnv: "gitlab-replaced.token" },
    });
    expect(await recordPanelSystemCheck(db, system.id, snapshot, true, { clock })).toMatchObject({
      recorded: false,
    });
    expect((await call("POST", `${path}/enable`)).status).toBe(409);

    const current = {
      connection: GITLAB.connection,
      scope: GITLAB.scope,
      credentialRefs: { tokenEnv: "gitlab-replaced.token" },
    };
    expect(await recordPanelSystemCheck(db, system.id, current, false, { clock })).toMatchObject({
      recorded: true,
    });
    expect((await call("POST", `${path}/enable`)).status).toBe(409);
    await recordPanelSystemCheck(db, system.id, current, true, { clock });
    const enabled = await call("POST", `${path}/enable`);
    expect(enabled.status).toBe(200);
    expect(panelSystemSchema.parse(enabled.body)).toMatchObject({
      status: "enabled",
      reconcileCeiling: "observe",
      credentialRefs: { tokenEnv: "gitlab-replaced.token" },
    });
  });

  // The worker names the files it looked at; the rest of the result is whatever the check found.
  const recordCheck = async (
    systemId: number,
    result: Json | null,
    status: "done" | "failed" = "done",
  ) => {
    await db
      .insertInto("outbox_task")
      .values({
        operation: "check_connection",
        system_id: String(systemId),
        idempotency_key: `check_connection:${systemId}:${status}:${JSON.stringify(result)}`,
        status,
        result,
      })
      .execute();
  };

  it("reports each credential file as found or missing from the latest check", async () => {
    const system = await create({ code: "gitlab-secrets" });
    const path = systemPath(system.id);
    const refs = GITLAB.secretRefs;
    expect(panelSystemSchema.parse((await call("GET", path)).body).secretStatus).toEqual({});

    // The file contents that the worker read must not travel with the status.
    await recordCheck(system.id, {
      ok: false,
      checkedAt: START,
      secrets: { tokenEnv: "missing" },
      credentialRefs: refs,
      token: TOKEN_VALUE,
    });
    expect(panelSystemSchema.parse((await call("GET", path)).body).secretStatus).toEqual({
      tokenEnv: "missing",
    });
    await recordCheck(system.id, {
      ok: true,
      checkedAt: START,
      secrets: { tokenEnv: "found" },
      credentialRefs: refs,
    });
    expect(panelSystemSchema.parse((await call("GET", path)).body).secretStatus).toEqual({
      tokenEnv: "found",
    });
    await recordCheck(system.id, { ok: false, checkedAt: START, stale: true });
    expect(panelSystemSchema.parse((await call("GET", path)).body).secretStatus).toEqual({});
    expect(JSON.stringify((await call("GET", path)).body)).not.toContain(TOKEN_VALUE);
  });

  it("reports a credential file only under the name the check looked at", async () => {
    const system = await create({ code: "gitlab-renamed" });
    const path = systemPath(system.id);
    await recordCheck(system.id, {
      ok: true,
      checkedAt: START,
      secrets: { tokenEnv: "found" },
      credentialRefs: GITLAB.secretRefs,
    });
    expect(panelSystemSchema.parse((await call("GET", path)).body).secretStatus).toEqual({
      tokenEnv: "found",
    });

    const renamed = await call("PATCH", path, "admin", {
      revision: system.revision,
      secretRefs: { tokenEnv: "another-file.token" },
    });
    expect(renamed.status).toBe(200);
    const renamedSystem = panelSystemSchema.parse(renamed.body);
    expect(renamedSystem.credentialRefs).toEqual({ tokenEnv: "another-file.token" });
    expect(renamedSystem.secretStatus).toEqual({});
    const listed = panelSystemsListResponseSchema
      .parse((await call("GET", BASE)).body)
      .items.find((item) => item.id === system.id);
    expect(listed?.secretStatus).toEqual({});
    // A check that never finished says nothing about the new name either.
    await recordCheck(system.id, null, "failed");
    expect(panelSystemSchema.parse((await call("GET", path)).body).secretStatus).toEqual({});

    await recordCheck(system.id, {
      ok: false,
      checkedAt: START,
      secrets: { tokenEnv: "missing" },
      credentialRefs: { tokenEnv: "another-file.token" },
    });
    expect(panelSystemSchema.parse((await call("GET", path)).body).secretStatus).toEqual({
      tokenEnv: "missing",
    });
  });

  it("lists panel systems with the status of their credential files", async () => {
    const response = await call("GET", BASE);
    expect(response.status).toBe(200);
    const list = panelSystemsListResponseSchema.parse(response.body);
    expect(list.items.map((item) => item.code)).toContain("gitlab-panel");
    expect(list.items.map((item) => item.code)).not.toContain("keycloak");
    for (const item of list.items) {
      expect(item.reconcileCeiling).not.toBe("enforce");
      expect(item.secretStatus).toBeDefined();
    }
    const unknown = await call("GET", `${BASE}/999999`);
    expect(unknown.status).toBe(404);
    expect(errorEnvelopeSchema.parse(unknown.body).code).toBe("not_found");
  });

  it("lets the configuration take over the code of a panel system", async () => {
    const system = await create({ code: "gitlab-taken" });
    const twin = await call("POST", BASE, "admin", { ...GITLAB, code: "gitlab-taken" });
    expect(twin.status).toBe(409);
    expect(errorEnvelopeSchema.parse(twin.body).details).toMatchObject({
      reason: "system_code_taken",
      issues: [{ path: "code" }],
    });

    await syncTargetSystems(db, [
      {
        code: "gitlab-taken",
        name: "Configured GitLab",
        type: "gitlab",
        connection: {},
        secrets: {},
        reconcileCeiling: "observe",
      },
    ]);
    expect(await stored(system.id)).toMatchObject({
      source: "config",
      name: "Configured GitLab",
      panel_status: null,
      panel_connection_json: null,
      panel_secret_refs_json: null,
      last_check_ok: null,
    });
    expect((await call("GET", systemPath(system.id))).status).toBe(404);
    expect(
      panelSystemsListResponseSchema
        .parse((await call("GET", BASE)).body)
        .items.some((item) => item.id === system.id),
    ).toBe(false);
    for (const [method, suffix, body] of [
      ["PATCH", "", { revision: system.revision, name: "Renamed" }],
      ["POST", "/check", undefined],
      ["POST", "/enable", undefined],
      ["POST", "/disable", undefined],
    ] as const) {
      expect((await call(method, `${systemPath(system.id)}${suffix}`, "admin", body)).status).toBe(
        404,
      );
    }
  });

  it("refuses to connect, change or enable while panel systems are off and still lets them be read and disabled", async () => {
    const system = await create({ code: "gitlab-off" });
    const path = systemPath(system.id);
    expect(
      panelSystemsListResponseSchema
        .parse((await call("GET", BASE, "admin", undefined, appOff)).body)
        .items.some((item) => item.id === system.id),
    ).toBe(true);
    expect(
      panelSystemSchema.parse((await call("GET", path, "admin", undefined, appOff)).body).status,
    ).toBe("draft");

    for (const [method, target, body, reason] of [
      ["POST", BASE, { ...GITLAB, code: "gitlab-while-off" }, "panel_systems_disabled"],
      ["PATCH", path, { revision: system.revision, name: "Renamed" }, "panel_systems_disabled"],
      ["POST", `${path}/check`, undefined, "panel_systems_disabled"],
      ["POST", `${path}/enable`, undefined, "panel_systems_disabled"],
    ] as const) {
      const response = await call(method, target, "admin", body, appOff);
      expect([method, target, response.status]).toEqual([method, target, 403]);
      expect(errorEnvelopeSchema.parse(response.body).details).toMatchObject({ reason });
    }
    expect((await call("POST", `${path}/disable`, "admin", undefined, appOff)).status).toBe(200);
    expect((await stored(system.id)).panel_status).toBe("disabled");
  });

  it("rejects a stale revision on PATCH with 409 stale_revision and applies nothing", async () => {
    const system = await create({ code: "gitlab-revision" });
    expect(system.revision).toBe(1);

    const first = await call("PATCH", systemPath(system.id), "admin", {
      revision: system.revision,
      name: "First admin save",
    });
    expect(first.status).toBe(200);
    const updated = panelSystemSchema.parse(first.body);
    expect(updated.revision).toBe(2);
    const auditsBeforeStale = await auditRows(system.id);

    const stale = await call("PATCH", systemPath(system.id), "admin", {
      revision: system.revision,
      name: "Second admin overwrite",
      connection: { baseUrl: "https://headscale.example.com" },
    });
    expect(stale.status).toBe(409);
    expect(errorEnvelopeSchema.parse(stale.body).details).toMatchObject({
      reason: "stale_revision",
    });

    expect(await stored(system.id)).toMatchObject({
      name: "First admin save",
      revision: 2,
      panel_connection_json: GITLAB.connection,
    });
    expect(await auditRows(system.id)).toEqual(auditsBeforeStale);
  });
});
