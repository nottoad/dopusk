import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type AppConfig, loadConfig } from "@dopusk/config";
import {
  adminSystemsListResponseSchema,
  errorEnvelopeSchema,
  systemObjectsResponseSchema,
  taskAcceptedSchema,
  taskResponseSchema,
} from "@dopusk/contract";
import {
  type Actor,
  applySystemSnapshot,
  createOutboxRegistry,
  createWorkerRunner,
  saveSystemFavicon,
  TaskError,
} from "@dopusk/core";
import {
  createApiBoss,
  createWorkerBoss,
  type DopuskDatabase,
  grantAppRolePrivileges,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import { FileMigrationProvider } from "kysely/migration";
import type { PgBoss } from "pg-boss";
import type { ApiApp } from "../src/index";
import { createTestApp } from "./app";
import { createIdleBoss } from "./boss";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "api-snapshot-session-secret-32-bytes",
  DOPUSK_OIDC_CLIENT_SECRET: "api-snapshot-oidc-secret-value",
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
      clientId: dopusk-svc
      forbiddenRoles:
        realm:
          - custom-forbidden
        clients:
          sample-app:
            - super-admin
    secrets:
      clientSecretEnv: KC_SNAPSHOT_API_TEST_SECRET
    reconcileCeiling: enforce
    mark: 2
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://git.example.com
    secrets:
      tokenEnv: GL_SNAPSHOT_API_TEST_SECRET
    reconcileCeiling: observe
    mark: 5
notify:
  channels: []
`;

function makeTestConfig(extraEnv: Record<string, string> = {}): AppConfig {
  // Loaded in profile: "api" with no connector secret env vars set.
  return loadConfig({ ...TEST_ENV, ...extraEnv }, { profile: "api", yaml: TEST_YAML });
}

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

describe("Snapshot and task HTTP API (/api/tasks/:id, /api/admin/systems*)", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  let app: ApiApp;
  const clock = new ManualClock("2026-08-10T10:00:00.000Z");

  let adminPersonId: number;
  let ownerPersonId: number;
  let user1PersonId: number;
  let user2PersonId: number;
  let keycloakSystemId: string;
  let gitlabSystemId: string;
  let actors: Record<string, Actor>;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);

    const config = makeTestConfig();
    await syncTargetSystems(db, config.systems);

    const systems = await db.selectFrom("target_system").select(["id", "code"]).execute();
    keycloakSystemId = systems.find((s) => s.code === "keycloak")?.id ?? "";
    gitlabSystemId = systems.find((s) => s.code === "gitlab")?.id ?? "";

    const insertPerson = (login: string, fullName: string, email: string) =>
      db
        .insertInto("person")
        .values({ login, full_name: fullName, email, kind: "employee", status: "active" })
        .returning("id")
        .executeTakeFirstOrThrow();

    const pAdmin = await insertPerson("snap.admin", "Snap Admin", "snap.admin@example.com");
    const pOwner = await insertPerson("snap.owner", "Snap Owner", "snap.owner@example.com");
    const pUser1 = await insertPerson("snap.user1", "Snap User One", "snap.user1@example.com");
    const pUser2 = await insertPerson("snap.user2", "Snap User Two", "snap.user2@example.com");

    adminPersonId = Number(pAdmin.id);
    ownerPersonId = Number(pOwner.id);
    user1PersonId = Number(pUser1.id);
    user2PersonId = Number(pUser2.id);

    await db
      .insertInto("system_owner")
      .values({ system_id: keycloakSystemId, person_id: pOwner.id })
      .execute();

    actors = {
      admin: {
        kind: "user",
        userId: "snap-admin",
        personId: adminPersonId,
        login: "snap.admin",
        role: "admin",
        locale: "en",
      },
      owner: {
        kind: "user",
        userId: "snap-owner",
        personId: ownerPersonId,
        login: "snap.owner",
        role: "user",
        locale: "en",
      },
      user1: {
        kind: "user",
        userId: "snap-user1",
        personId: user1PersonId,
        login: "snap.user1",
        role: "user",
        locale: "en",
      },
      user2: {
        kind: "user",
        userId: "snap-user2",
        personId: user2PersonId,
        login: "snap.user2",
        role: "user",
        locale: "en",
      },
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
  ): Promise<{ status: number; body: unknown }> {
    const res = await app.handle(
      new Request(`http://localhost${path}`, {
        method,
        headers: actor ? { "x-test-actor": actor } : {},
      }),
    );
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  it("enforces authentication and admin access on admin system and snapshot routes", async () => {
    for (const [method, path] of [
      ["GET", "/api/admin/systems"],
      ["POST", "/api/admin/systems/keycloak/refresh"],
      ["POST", "/api/admin/systems/keycloak/check"],
      ["GET", "/api/admin/systems/keycloak/objects"],
      ["GET", "/api/tasks/1"],
    ] as const) {
      const unauth = await call(method, path);
      expect(unauth.status).toBe(401);
      expect(errorEnvelopeSchema.parse(unauth.body).code).toBe("unauthenticated");
    }

    for (const actorKey of ["user1", "owner"] as const) {
      for (const [method, path] of [
        ["GET", "/api/admin/systems"],
        ["POST", "/api/admin/systems/keycloak/refresh"],
        ["POST", "/api/admin/systems/keycloak/check"],
        ["GET", "/api/admin/systems/keycloak/objects"],
      ] as const) {
        const forbidden = await call(method, path, actorKey);
        expect(forbidden.status).toBe(403);
        expect(errorEnvelopeSchema.parse(forbidden.body).code).toBe("forbidden");
      }
    }
  });

  it("returns snapshotMissing before any snapshot, lists systems without secrets, and respects global ceiling", async () => {
    const emptyList = await call("GET", "/api/admin/systems", "admin");
    expect(emptyList.status).toBe(200);
    const parsedList = adminSystemsListResponseSchema.parse(emptyList.body);
    expect(parsedList.items).toHaveLength(2);

    const kc = parsedList.items.find((item) => item.code === "keycloak");
    expect(kc).toEqual({
      id: expect.any(Number),
      code: "keycloak",
      name: "Keycloak",
      type: "keycloak",
      connection: {
        baseUrl: "https://idp.example.com",
        realm: "main",
        clientId: "dopusk-svc",
        forbiddenRoles: {
          realm: ["custom-forbidden"],
          clients: { "sample-app": ["super-admin"] },
        },
      },
      reconcileCeiling: "enforce",
      effectiveCeiling: "enforce",
      snapshotAt: null,
      snapshotMissing: true,
      mark: 2,
      owners: [{ id: ownerPersonId, login: "snap.owner", fullName: "Snap Owner" }],
    });
    expect(JSON.stringify(parsedList)).not.toContain("SECRET");

    const emptyObjects = await call("GET", "/api/admin/systems/keycloak/objects", "admin");
    expect(emptyObjects.status).toBe(200);
    expect(systemObjectsResponseSchema.parse(emptyObjects.body)).toEqual({
      items: [],
      nextCursor: null,
      snapshotAt: null,
      snapshotMissing: true,
    });

    const cappedApp = createTestApp({
      boss: createIdleBoss(),
      config: makeTestConfig({ DOPUSK_RECONCILE_CEILING: "observe" }),
      db,
      clock,
      resolveActor: async () => actors.admin ?? null,
    });
    try {
      const cappedRes = await cappedApp.handle(new Request("http://localhost/api/admin/systems"));
      expect(cappedRes.status).toBe(200);
      const cappedBody = adminSystemsListResponseSchema.parse(await cappedRes.json());
      expect(cappedBody.items.find((item) => item.code === "keycloak")?.effectiveCeiling).toBe(
        "observe",
      );
    } finally {
      await cappedApp.stop().catch(() => {});
    }
  });

  it("enqueues refresh and check via 202, runs worker to completion, polls GET /api/tasks/:id, and reads snapshot objects with forbidden roles", async () => {
    const missingRefresh = await call("POST", "/api/admin/systems/unknown/refresh", "admin");
    expect(missingRefresh.status).toBe(404);
    expect(errorEnvelopeSchema.parse(missingRefresh.body).code).toBe("not_found");

    const missingCheck = await call("POST", "/api/admin/systems/unknown/check", "admin");
    expect(missingCheck.status).toBe(404);

    const blankCode = await call("POST", "/api/admin/systems/%20/refresh", "admin");
    expect(blankCode.status).toBe(422);
    expect(errorEnvelopeSchema.parse(blankCode.body).code).toBe("validation");

    const refreshRes = await call("POST", "/api/admin/systems/keycloak/refresh", "admin");
    expect(refreshRes.status).toBe(202);
    const refreshAccepted = taskAcceptedSchema.parse(refreshRes.body);

    const repeatRefresh = await call("POST", "/api/admin/systems/keycloak/refresh", "admin");
    expect(repeatRefresh.status).toBe(202);
    expect(taskAcceptedSchema.parse(repeatRefresh.body).taskId).toBe(refreshAccepted.taskId);

    const checkRes = await call("POST", "/api/admin/systems/keycloak/check", "admin");
    expect(checkRes.status).toBe(202);
    const checkAccepted = taskAcceptedSchema.parse(checkRes.body);
    expect(checkAccepted.taskId).not.toBe(refreshAccepted.taskId);

    const queuedPoll = await call("GET", `/api/tasks/${refreshAccepted.taskId}`, "admin");
    expect(queuedPoll.status).toBe(200);
    expect(taskResponseSchema.parse(queuedPoll.body)).toMatchObject({
      id: refreshAccepted.taskId,
      operation: "refresh_snapshot",
      status: "queued",
      attempts: 0,
    });

    let failCheck = false;
    const registry = createOutboxRegistry()
      .register("refresh_snapshot", {
        execute: async (_task, ctx) => {
          clock.advanceBy(60_000);
          await applySystemSnapshot(ctx.db, {
            systemId: keycloakSystemId,
            systemCode: "keycloak",
            identitySystemCode: "keycloak",
            objects: [
              { kind: "group", externalId: "/ops", name: "Ops", attrs: { path: "/ops" } },
              {
                kind: "role",
                externalId: "realm:reader",
                name: "reader",
                attrs: { scope: "realm", role: "reader" },
              },
              {
                kind: "role",
                externalId: "realm:admin",
                name: "admin",
                attrs: { scope: "realm", role: "admin" },
              },
              {
                kind: "role",
                externalId: "realm:custom-forbidden",
                name: "custom-forbidden",
                attrs: { scope: "realm", role: "custom-forbidden" },
              },
              {
                kind: "role",
                externalId: "client:realm-management:view-users",
                name: "realm-management:view-users",
                attrs: { scope: "client", client: "realm-management", role: "view-users" },
              },
              {
                kind: "role",
                externalId: "client:sample-app:super-admin",
                name: "sample-app:super-admin",
                attrs: { scope: "client", client: "sample-app", role: "super-admin" },
              },
              {
                kind: "account",
                externalId: "kc-u1",
                name: "alice",
                attrs: { login: "alice", email: "alice@example.com" },
              },
            ],
            membersByGroup: new Map(),
            clock,
          });
          await saveSystemFavicon(ctx.db, {
            systemId: keycloakSystemId,
            icon: PNG_BYTES,
            iconType: "image/png",
            iconAt: clock.now(),
          });
          return {
            groups: 1,
            roles: 5,
            accounts: 1,
            snapshotAt: clock.now().toISOString(),
          };
        },
      })
      .register("check_connection", {
        execute: async () => {
          if (failCheck) {
            throw new TaskError(
              "permanent",
              "Denied with api-snapshot-oidc-secret-value inside raw error",
              { code: "system_denied" },
            );
          }
          return {
            ok: true,
            reachable: true,
            version: "26.8.2",
            missingPermissions: [],
            warnings: [],
            checkedAt: clock.now().toISOString(),
          };
        },
      });

    const workerBoss = createWorkerBoss(testDb.appUrl);
    const runner = createWorkerRunner({
      db,
      boss: workerBoss,
      clock,
      registry,
      pollingIntervalSeconds: 0.5,
    });

    const waitForTask = async (taskId: number, expected: "done" | "failed") => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const res = await call("GET", `/api/tasks/${taskId}`, "admin");
        expect(res.status).toBe(200);
        const parsed = taskResponseSchema.parse(res.body);
        if (parsed.status === expected) {
          return parsed;
        }
        await Bun.sleep(20);
      }
      throw new Error(`Timed out waiting for task ${taskId} -> ${expected}`);
    };

    try {
      await runner.start();

      const doneRefresh = await waitForTask(refreshAccepted.taskId, "done");
      expect(doneRefresh.result).toMatchObject({ groups: 1, roles: 5, accounts: 1 });
      expect(doneRefresh.finishedAt).toBeDefined();

      const doneCheck = await waitForTask(checkAccepted.taskId, "done");
      expect(doneCheck.result).toMatchObject({ ok: true, version: "26.8.2" });

      // Trigger a failed check and verify closed error code without raw technical text
      failCheck = true;
      const failCheckRes = await call("POST", "/api/admin/systems/gitlab/check", "admin");
      expect(failCheckRes.status).toBe(202);
      const failCheckId = taskAcceptedSchema.parse(failCheckRes.body).taskId;

      const failedCheck = await waitForTask(failCheckId, "failed");
      expect(failedCheck.error).toBe("system_denied");
      expect(failedCheck.result).toBeUndefined();
      expect(JSON.stringify(failedCheck)).not.toContain("api-snapshot-oidc-secret-value");
    } finally {
      await runner.stop();
    }

    // Admin systems now reflect snapshotAt, iconAt, and redacted lastCheck
    const listAfter = await call("GET", "/api/admin/systems", "admin");
    expect(listAfter.status).toBe(200);
    const systemsAfter = adminSystemsListResponseSchema.parse(listAfter.body);
    const kcAfter = systemsAfter.items.find((item) => item.code === "keycloak");
    expect(kcAfter?.snapshotMissing).toBe(false);
    expect(kcAfter?.snapshotAt).toBe("2026-08-10T10:01:00.000Z");
    expect(kcAfter?.iconAt).toBe("2026-08-10T10:01:00.000Z");
    expect(kcAfter?.lastCheck).toMatchObject({ ok: true, warnings: [] });

    const glAfter = systemsAfter.items.find((item) => item.code === "gitlab");
    expect(glAfter?.lastCheck).toMatchObject({
      ok: false,
      error: { code: "system_denied" },
    });
    expect(JSON.stringify(systemsAfter)).not.toContain("api-snapshot-oidc-secret-value");

    // Snapshot objects read with role forbidden markers, search, and pagination
    const rolesRes = await call("GET", "/api/admin/systems/keycloak/objects?kind=role", "admin");
    expect(rolesRes.status).toBe(200);
    const rolesParsed = systemObjectsResponseSchema.parse(rolesRes.body);
    expect(rolesParsed.snapshotMissing).toBe(false);
    expect(rolesParsed.snapshotAt).toBe("2026-08-10T10:01:00.000Z");
    expect(
      rolesParsed.items.map((item) => ({ id: item.externalId, forbidden: item.forbidden })),
    ).toEqual([
      { id: "realm:reader", forbidden: false },
      { id: "realm:admin", forbidden: true },
      { id: "realm:custom-forbidden", forbidden: true },
      { id: "client:realm-management:view-users", forbidden: true },
      { id: "client:sample-app:super-admin", forbidden: true },
    ]);

    const searchRes = await call(
      "GET",
      "/api/admin/systems/keycloak/objects?kind=role&q=view-users",
      "admin",
    );
    expect(searchRes.status).toBe(200);
    expect(
      systemObjectsResponseSchema.parse(searchRes.body).items.map((i) => i.externalId),
    ).toEqual(["client:realm-management:view-users"]);

    const page1Res = await call("GET", "/api/admin/systems/keycloak/objects?limit=3", "admin");
    expect(page1Res.status).toBe(200);
    const page1 = systemObjectsResponseSchema.parse(page1Res.body);
    expect(page1.items).toHaveLength(3);
    expect(page1.nextCursor).not.toBeNull();

    const page2Res = await call(
      "GET",
      `/api/admin/systems/keycloak/objects?limit=3&cursor=${encodeURIComponent(page1.nextCursor ?? "")}`,
      "admin",
    );
    expect(page2Res.status).toBe(200);
    const page2 = systemObjectsResponseSchema.parse(page2Res.body);
    expect(page2.items.length).toBeGreaterThan(0);

    const badKind = await call("GET", "/api/admin/systems/keycloak/objects?kind=invalid", "admin");
    expect(badKind.status).toBe(422);
    expect(errorEnvelopeSchema.parse(badKind.body).code).toBe("validation");

    const badCursor = await call(
      "GET",
      "/api/admin/systems/keycloak/objects?cursor=not-valid-base64",
      "admin",
    );
    expect(badCursor.status).toBe(422);
    expect(errorEnvelopeSchema.parse(badCursor.body).code).toBe("validation");

    const unknownObjects = await call("GET", "/api/admin/systems/unknown/objects", "admin");
    expect(unknownObjects.status).toBe(404);
    expect(errorEnvelopeSchema.parse(unknownObjects.body).code).toBe("not_found");
  }, 60_000);

  it("never returns the IAM subject ID of a snapshot account", async () => {
    await applySystemSnapshot(db, {
      systemId: keycloakSystemId,
      systemCode: "keycloak",
      identitySystemCode: "keycloak",
      objects: [
        {
          kind: "account",
          externalId: "kc-iam-1",
          name: "iam.one",
          attrs: { login: "iam.one", yandexIamSubjectId: "SubjectNeverReturned" },
        },
        {
          kind: "account",
          externalId: "kc-iam-2",
          name: "iam.two",
          attrs: { login: "iam.two", yandexIamSubjectIdAmbiguous: ["FirstHidden", "SecondHidden"] },
        },
      ],
      membersByGroup: new Map(),
      clock,
    });

    for (const query of ["", "?kind=account"]) {
      const res = await call("GET", `/api/admin/systems/keycloak/objects${query}`, "admin");
      expect(res.status).toBe(200);
      expect(systemObjectsResponseSchema.parse(res.body).items.map((item) => item.attrs)).toEqual([
        { login: "iam.one" },
        { login: "iam.two" },
      ]);
    }
  });

  it("enforces requester/admin access on GET /api/tasks/:id and validates task id", async () => {
    const userTask = await db
      .insertInto("outbox_task")
      .values({
        operation: "refresh_snapshot",
        system_id: gitlabSystemId,
        idempotency_key: "http-task-user1-owned",
        status: "done",
        attempts: 1,
        result: JSON.stringify({ groups: 2 }),
        requested_by: String(user1PersonId),
        finished_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const systemTask = await db
      .insertInto("outbox_task")
      .values({
        operation: "refresh_snapshot",
        system_id: gitlabSystemId,
        idempotency_key: "http-task-system-owned",
        status: "done",
        attempts: 1,
        result: JSON.stringify({ groups: 1 }),
        requested_by: null,
        finished_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const ownRead = await call("GET", `/api/tasks/${userTask.id}`, "user1");
    expect(ownRead.status).toBe(200);
    expect(taskResponseSchema.parse(ownRead.body)).toMatchObject({
      id: Number(userTask.id),
      status: "done",
      result: { groups: 2 },
    });

    const otherUserRead = await call("GET", `/api/tasks/${userTask.id}`, "user2");
    expect(otherUserRead.status).toBe(403);
    expect(errorEnvelopeSchema.parse(otherUserRead.body).code).toBe("forbidden");

    const userReadsSystemTask = await call("GET", `/api/tasks/${systemTask.id}`, "user1");
    expect(userReadsSystemTask.status).toBe(403);

    const adminReadsBoth = await call("GET", `/api/tasks/${userTask.id}`, "admin");
    expect(adminReadsBoth.status).toBe(200);
    const adminReadsSystem = await call("GET", `/api/tasks/${systemTask.id}`, "admin");
    expect(adminReadsSystem.status).toBe(200);

    const missingTask = await call("GET", "/api/tasks/999999", "admin");
    expect(missingTask.status).toBe(404);
    expect(errorEnvelopeSchema.parse(missingTask.body).code).toBe("not_found");

    for (const invalidId of ["0", "-5", "not-a-number"]) {
      const invalidRes = await call("GET", `/api/tasks/${invalidId}`, "admin");
      expect(invalidRes.status).toBe(422);
      expect(errorEnvelopeSchema.parse(invalidRes.body).code).toBe("validation");
    }
  });

  it("checks admin role and system existence before starting pg-boss and rolls back if queue start fails", async () => {
    let startCalls = 0;
    const failingBoss = createApiBoss(testDb.appUrl);
    failingBoss.start = async () => {
      startCalls += 1;
      throw new Error("Queue DB unreachable");
    };

    const downApp = createTestApp({
      config: makeTestConfig(),
      db,
      clock,
      boss: failingBoss,
      logger: { warn: () => {}, error: () => {} },
      resolveActor: async (request) => actors[request.headers.get("x-test-actor") ?? ""] ?? null,
    });

    const sendDown = async (method: string, path: string, actor: string) => {
      const res = await downApp.handle(
        new Request(`http://localhost${path}`, {
          method,
          headers: { "x-test-actor": actor },
        }),
      );
      return res.status;
    };

    try {
      expect(await sendDown("POST", "/api/admin/systems/gitlab/refresh", "user1")).toBe(403);
      expect(startCalls).toBe(0);

      expect(await sendDown("POST", "/api/admin/systems/nope/check", "admin")).toBe(404);
      expect(startCalls).toBe(0);

      // Enqueue fails because boss.start() throws -> 500 and transaction rolls back
      expect(await sendDown("POST", "/api/admin/systems/gitlab/refresh", "admin")).toBe(500);
      expect(startCalls).toBe(1);

      const leakedTasks = await sql<{ count: string }>`
        SELECT count(*)::text AS count
        FROM outbox_task
        WHERE system_id = ${gitlabSystemId}
          AND operation = 'refresh_snapshot'
          AND status = 'queued'
      `.execute(db);
      expect(leakedTasks.rows[0]?.count).toBe("0");
    } finally {
      await downApp.stop().catch(() => {});
    }
  });

  it.each([
    {
      name: "midnight at the end of the day",
      status: "done",
      result: {
        ok: false,
        error: { code: "system_unavailable" },
        checkedAt: "2026-11-27T24:00:00Z",
      },
      checkedAt: "2026-11-28T00:00:00.000Z",
      errorCode: "system_unavailable",
    },
    {
      name: "midnight outside the DTO year range",
      status: "done",
      result: {
        ok: false,
        error: { code: "system_unavailable" },
        checkedAt: "9999-12-31T24:00:00Z",
      },
      checkedAt: "2026-11-27T23:59:50.000Z",
      errorCode: "system_unavailable",
    },
    {
      name: "a malformed date in a failed check with a valid code",
      status: "failed",
      result: { kind: "retryable", code: "system_denied", checkedAt: "bad timestamp" },
      checkedAt: "2026-11-27T23:59:50.000Z",
      errorCode: "system_denied",
    },
  ])(
    "serves a migrated check with $name through the HTTP DTO",
    async ({ status, result, checkedAt, errorCode }) => {
      const task = await db
        .insertInto("outbox_task")
        .values({
          operation: "check_connection",
          system_id: keycloakSystemId,
          status,
          idempotency_key: "historical-check-timestamp",
          result: JSON.stringify(result),
          finished_at: new Date("2026-11-27T23:59:50.000Z"),
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      try {
        const provider = new FileMigrationProvider({
          fs,
          path,
          migrationFolder: path.join(
            path.dirname(Bun.resolveSync("@dopusk/db", import.meta.dir)),
            "migrations",
          ),
        });
        const migration = (await provider.getMigrations())["006_check_connection_error_code"];
        if (!migration) throw new Error("Missing check connection result migration");
        await migration.up(testDb.ownerDb);

        const response = await call("GET", "/api/admin/systems", "admin");
        expect(response.status).toBe(200);
        const system = adminSystemsListResponseSchema
          .parse(response.body)
          .items.find((item) => item.code === "keycloak");
        expect(system?.lastCheck).toMatchObject({
          ok: false,
          checkedAt,
          error: { code: errorCode },
        });
        if (status === "done") {
          const poll = await call("GET", `/api/tasks/${task.id}`, "admin");
          expect(poll.status).toBe(200);
          const polledResult = taskResponseSchema.parse(poll.body).result;
          expect(polledResult).toMatchObject({ ok: false, checkedAt });
          expect(polledResult).not.toHaveProperty("reachable");
        }
      } finally {
        await db.deleteFrom("outbox_task").where("id", "=", task.id).execute();
      }
    },
  );

  it("serves a stored check with a warning code unknown to this build and drops the code", async () => {
    const task = await db
      .insertInto("outbox_task")
      .values({
        operation: "check_connection",
        system_id: keycloakSystemId,
        status: "done",
        idempotency_key: "unknown-check-warning",
        // The shape an older worker leaves behind during an upgrade.
        result: JSON.stringify({
          ok: true,
          checkedAt: "2026-11-27T12:40:00Z",
          warnings: ["version_unsupported", "retired_warning"],
        }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    try {
      const response = await call("GET", "/api/admin/systems", "admin");
      expect(response.status).toBe(200);
      const system = adminSystemsListResponseSchema
        .parse(response.body)
        .items.find((item) => item.code === "keycloak");
      expect(system?.lastCheck).toMatchObject({ ok: true, warnings: ["version_unsupported"] });
    } finally {
      await db.deleteFrom("outbox_task").where("id", "=", task.id).execute();
    }
  });
});
