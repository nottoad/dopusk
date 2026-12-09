import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import {
  driftAcceptResponseSchema,
  driftEnforceAccountResponseSchema,
  driftListResponseSchema,
  errorEnvelopeSchema,
  externalAccountSchema,
  reconcileRunsResponseSchema,
  reconcileSummaryResponseSchema,
  taskAcceptedSchema,
  taskResponseSchema,
} from "@dopusk/contract";
import {
  type Actor,
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  createOutbox,
  getConnectorSchema,
  runSystemReconcile,
} from "@dopusk/core";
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
import { createIdleBoss } from "./boss";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "api-drift-session-secret-32-bytes",
  DOPUSK_OIDC_CLIENT_SECRET: "api-drift-oidc-secret-value",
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
      clientSecret: KC_DRIFT_API_SECRET
    reconcileCeiling: enforce
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://gitlab.example.com
    secrets:
      token: GL_DRIFT_API_SECRET
    reconcileCeiling: observe
notify:
  channels:
    - name: admins-log
      adapter: log
  routes:
    "*": admins-log
`;

function makeTestConfig(overrideCeiling?: "observe" | "off"): AppConfig {
  return loadConfig(
    {
      ...TEST_ENV,
      ...(overrideCeiling !== undefined ? { DOPUSK_RECONCILE_CEILING: overrideCeiling } : {}),
    },
    { profile: "api", yaml: TEST_YAML },
  );
}

describe("Drift & Reconcile HTTP API", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  let app: ApiApp;
  const clock = new ManualClock("2026-11-15T09:00:00.000Z");

  let adminId: string;
  let ownerId: string;
  let employeeId: string;
  let linkTargetPersonId: string;
  let kcSystemId: string;
  let glSystemId: string;
  let kcEntId: string;
  let glEntId: string;
  let extraBobAccountId: string;
  let unlinkedAccountId: string;
  let ownAdminAccountId: string;
  let missingGrantId: string;
  let currentActor: Actor | null = null;

  const actors: Record<"admin" | "owner" | "employee", Actor> = {} as Record<
    "admin" | "owner" | "employee",
    Actor
  >;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);

    const config = makeTestConfig();
    await syncTargetSystems(db, config.systems);

    const systemRows = await db.selectFrom("target_system").select(["id", "code"]).execute();
    kcSystemId = systemRows.find((s) => s.code === "keycloak")?.id ?? "";
    glSystemId = systemRows.find((s) => s.code === "gitlab")?.id ?? "";

    const insertPerson = async (login: string, fullName: string, email: string) =>
      (
        await db
          .insertInto("person")
          .values({ login, full_name: fullName, email, kind: "employee", status: "active" })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;

    adminId = await insertPerson("api.drift.admin", "Drift Admin", "drift.admin@example.com");
    ownerId = await insertPerson("api.drift.owner", "Drift Owner", "drift.owner@example.com");
    employeeId = await insertPerson("api.drift.user", "Drift Employee", "drift.user@example.com");
    linkTargetPersonId = await insertPerson(
      "api.drift.linkable",
      "Linkable Person",
      "Linkable.Person@Example.com",
    );

    actors.admin = {
      kind: "user",
      userId: "api-drift-admin",
      personId: Number(adminId),
      login: "api.drift.admin",
      role: "admin",
      locale: "en",
    };
    actors.owner = {
      kind: "user",
      userId: "api-drift-owner",
      personId: Number(ownerId),
      login: "api.drift.owner",
      role: "user",
      locale: "en",
    };
    actors.employee = {
      kind: "user",
      userId: "api-drift-employee",
      personId: Number(employeeId),
      login: "api.drift.user",
      role: "user",
      locale: "en",
    };

    kcEntId = (
      await db
        .insertInto("entitlement")
        .values({
          system_id: kcSystemId,
          code: "kc-ops",
          name: "Keycloak Ops",
          external_ref: JSON.stringify({ object: "/ops" }),
          approval_class: "privileged",
          term_policy: "class",
          reconcile_mode: "enforce",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    glEntId = (
      await db
        .insertInto("entitlement")
        .values({
          system_id: glSystemId,
          code: "gl-backend",
          name: "GitLab Backend",
          external_ref: JSON.stringify({
            object: "group:eng/backend",
            level: "developer",
            maxLevel: "maintainer",
          }),
          approval_class: "standard",
          term_policy: "class",
          reconcile_mode: "enforce",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    await db
      .insertInto("entitlement_owner")
      .values({ entitlement_id: kcEntId, person_id: ownerId })
      .execute();

    const insertAccount = async (
      systemId: string,
      externalId: string,
      login: string,
      personId: string | null,
      email: string,
    ) => {
      const acc = await db
        .insertInto("external_account")
        .values({ system_id: systemId, external_id: externalId, login, person_id: personId })
        .returning("id")
        .executeTakeFirstOrThrow();

      await db
        .insertInto("external_object")
        .values({
          system_id: systemId,
          kind: "account",
          external_id: externalId,
          name: login,
          attrs: JSON.stringify({ email }),
          seen_at: clock.now(),
        })
        .execute();
      return acc.id;
    };

    extraBobAccountId = await insertAccount(
      kcSystemId,
      "kc-emp",
      "api.drift.user",
      employeeId,
      "drift.user@example.com",
    );
    ownAdminAccountId = await insertAccount(
      kcSystemId,
      "kc-admin",
      "api.drift.admin",
      adminId,
      "drift.admin@example.com",
    );
    unlinkedAccountId = await insertAccount(
      glSystemId,
      "gl-unlinked",
      "l.person",
      null,
      "linkable.person@example.com",
    );
    await insertAccount(
      glSystemId,
      "gl-owner",
      "api.drift.owner",
      ownerId,
      "drift.owner@example.com",
    );

    await db
      .insertInto("external_object")
      .values([
        {
          system_id: kcSystemId,
          kind: "group",
          external_id: "/ops",
          attrs: "{}",
          seen_at: clock.now(),
        },
        {
          system_id: kcSystemId,
          kind: "membership",
          external_id: "kc-emp",
          parent_external_id: "/ops",
          attrs: "{}",
          seen_at: clock.now(),
        },
        {
          system_id: kcSystemId,
          kind: "membership",
          external_id: "kc-admin",
          parent_external_id: "/ops",
          attrs: "{}",
          seen_at: clock.now(),
        },
        {
          system_id: glSystemId,
          kind: "group",
          external_id: "group:eng/backend",
          attrs: "{}",
          seen_at: clock.now(),
        },
        {
          system_id: glSystemId,
          kind: "membership",
          external_id: "gl-unlinked",
          parent_external_id: "group:eng/backend",
          attrs: JSON.stringify({ level: "developer" }),
          seen_at: clock.now(),
        },
        {
          system_id: glSystemId,
          kind: "membership",
          external_id: "gl-owner",
          parent_external_id: "group:eng/backend",
          attrs: JSON.stringify({ level: "maintainer" }),
          seen_at: clock.now(),
        },
      ])
      .execute();

    missingGrantId = (
      await db
        .insertInto("access_grant")
        .values({
          person_id: ownerId,
          entitlement_id: glEntId,
          origin: "import",
          status: "active",
          valid_from: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    await runSystemReconcile(db, kcSystemId, { clock, ceiling: "enforce" });
    clock.advanceBy(2_000);
    await runSystemReconcile(db, glSystemId, { clock, ceiling: "observe" });

    await db
      .updateTable("drift_event")
      .set({ last_error: "account_missing" })
      .where("grant_id", "=", missingGrantId)
      .execute();

    boss = createApiBoss(testDb.appUrl);
    boss.on("error", () => {});
    app = createTestApp({
      config,
      db,
      clock,
      boss,
      resolveActor: async () => currentActor,
    });
  }, 120_000);

  afterAll(async () => {
    await app?.stop().catch(() => {});
    await boss?.stop().catch(() => {});
    await testDb?.stop();
  });

  it("blocks unauthenticated, employee, and resource owner callers on all drift routes", async () => {
    const routes: Array<{ method: string; path: string; body?: unknown }> = [
      { method: "GET", path: "/api/drift" },
      { method: "GET", path: "/api/reconcile/runs" },
      { method: "GET", path: "/api/reconcile/summary" },
      { method: "POST", path: "/api/drift/1/accept" },
      { method: "POST", path: "/api/drift/1/enforce" },
      {
        method: "POST",
        path: `/api/external-accounts/${unlinkedAccountId}/link`,
        body: { personId: Number(linkTargetPersonId) },
      },
    ];

    currentActor = null;
    for (const r of routes) {
      const res = await app.handle(
        new Request(`http://localhost${r.path}`, {
          method: r.method,
          ...(r.body !== undefined
            ? { headers: { "content-type": "application/json" }, body: JSON.stringify(r.body) }
            : {}),
        }),
      );
      expect(res.status).toBe(401);
      expect(errorEnvelopeSchema.parse(await res.json()).code).toBe("unauthenticated");
    }

    for (const caller of [actors.employee, actors.owner]) {
      currentActor = caller;
      for (const r of routes) {
        const res = await app.handle(
          new Request(`http://localhost${r.path}`, {
            method: r.method,
            ...(r.body !== undefined
              ? { headers: { "content-type": "application/json" }, body: JSON.stringify(r.body) }
              : {}),
          }),
        );
        expect(res.status).toBe(403);
        expect(errorEnvelopeSchema.parse(await res.json()).code).toBe("forbidden");
      }
    }
  });

  it("serves drift items with filters, cursor pagination, level, and lastError; runs and summary", async () => {
    currentActor = actors.admin;

    const summaryRes = await app.handle(new Request("http://localhost/api/reconcile/summary"));
    expect(summaryRes.status).toBe(200);
    const summary = reconcileSummaryResponseSchema.parse(await summaryRes.json());
    expect(summary.globalCeiling).toBeUndefined();
    expect(summary.systems).toHaveLength(2);
    expect(summary.systems.find((s) => s.system.code === "keycloak")?.openDriftCount).toBe(2);
    expect(summary.systems.find((s) => s.system.code === "gitlab")?.openDriftCount).toBe(2);

    const runsRes = await app.handle(
      new Request("http://localhost/api/reconcile/runs?system=gitlab&limit=1"),
    );
    expect(runsRes.status).toBe(200);
    const runsPage = reconcileRunsResponseSchema.parse(await runsRes.json());
    expect(runsPage.items).toHaveLength(1);
    expect(runsPage.items[0]?.system.code).toBe("gitlab");
    expect(runsPage.nextCursor).toBeNull();

    // Paginate all 4 open drift items (limit=2 -> 2 pages).
    const page1Res = await app.handle(new Request("http://localhost/api/drift?open=true&limit=2"));
    expect(page1Res.status).toBe(200);
    const page1 = driftListResponseSchema.parse(await page1Res.json());
    expect(page1.items).toHaveLength(2);
    expect(page1.nextCursor).not.toBeNull();

    const page2Res = await app.handle(
      new Request(
        `http://localhost/api/drift?open=true&limit=2&cursor=${encodeURIComponent(page1.nextCursor ?? "")}`,
      ),
    );
    expect(page2Res.status).toBe(200);
    const page2 = driftListResponseSchema.parse(await page2Res.json());
    expect(page2.items).toHaveLength(2);
    expect(page2.nextCursor).toBeNull();

    const missingRes = await app.handle(
      new Request(`http://localhost/api/drift?system=gitlab&kind=missing&entitlement=${glEntId}`),
    );
    expect(missingRes.status).toBe(200);
    const missingList = driftListResponseSchema.parse(await missingRes.json());
    expect(missingList.items).toHaveLength(1);
    expect(missingList.items[0]).toMatchObject({
      kind: "missing",
      grantId: Number(missingGrantId),
      level: { actual: "maintainer", expected: "developer" },
      lastError: "account_missing",
    });

    // globalCeiling override propagates through summary and effectiveMode.
    const cappedApp = createTestApp({
      boss: createIdleBoss(),
      config: makeTestConfig("observe"),
      db,
      clock,
      resolveActor: async () => actors.admin,
    });
    const cappedSummaryRes = await cappedApp.handle(
      new Request("http://localhost/api/reconcile/summary"),
    );
    expect(cappedSummaryRes.status).toBe(200);
    const cappedSummary = reconcileSummaryResponseSchema.parse(await cappedSummaryRes.json());
    expect(cappedSummary.globalCeiling).toBe("observe");
    expect(cappedSummary.systems.every((s) => s.ceiling === "observe")).toBe(true);
  });

  it("accepts extra access within the GitLab cap and refuses out-of-range and own drift", async () => {
    currentActor = actors.admin;

    const openRes = await app.handle(new Request("http://localhost/api/drift?open=true"));
    const openList = driftListResponseSchema.parse(await openRes.json());

    const empDrift = openList.items.find((d) => d.account?.id === Number(extraBobAccountId));
    const ownDrift = openList.items.find((d) => d.account?.id === Number(ownAdminAccountId));
    const unlinkedDrift = openList.items.find((d) => d.account?.id === Number(unlinkedAccountId));
    if (!empDrift || !ownDrift || !unlinkedDrift) {
      throw new Error("Missing expected drift items");
    }
    expect(ownDrift.isOwnAccount).toBe(true);

    // Not for oneself (accept & link).
    const ownAcceptRes = await app.handle(
      new Request(`http://localhost/api/drift/${ownDrift.id}/accept`, { method: "POST" }),
    );
    expect(ownAcceptRes.status).toBe(403);
    expect(errorEnvelopeSchema.parse(await ownAcceptRes.json()).details?.reason).toBe(
      "own_account",
    );

    const ownLinkRes = await app.handle(
      new Request(`http://localhost/api/external-accounts/${unlinkedAccountId}/link`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ personId: Number(adminId) }),
      }),
    );
    expect(ownLinkRes.status).toBe(403);
    expect(errorEnvelopeSchema.parse(await ownLinkRes.json()).details?.reason).toBe("own_account");

    // Accepting extra access creates import grant without request_item_id and closes drift.
    const acceptRes = await app.handle(
      new Request(`http://localhost/api/drift/${empDrift.id}/accept`, { method: "POST" }),
    );
    expect(acceptRes.status).toBe(200);
    const accepted = driftAcceptResponseSchema.parse(await acceptRes.json());
    expect(accepted.drift.resolution).toBe("accepted");

    const grantRow = await db
      .selectFrom("access_grant")
      .selectAll()
      .where("id", "=", String(accepted.grantId))
      .executeTakeFirstOrThrow();
    expect(grantRow.origin).toBe("import");
    expect(grantRow.request_item_id).toBeNull();
    expect(grantRow.status).toBe("active");

    // Unlinked account cannot be accepted; mismatched email link -> 409; matching email -> 200; then accept -> 200.
    const unlinkedAcceptRes = await app.handle(
      new Request(`http://localhost/api/drift/${unlinkedDrift.id}/accept`, { method: "POST" }),
    );
    expect(unlinkedAcceptRes.status).toBe(409);

    const mismatchLinkRes = await app.handle(
      new Request(`http://localhost/api/external-accounts/${unlinkedAccountId}/link`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ personId: Number(employeeId) }),
      }),
    );
    expect(mismatchLinkRes.status).toBe(409);

    const linkRes = await app.handle(
      new Request(`http://localhost/api/external-accounts/${unlinkedAccountId}/link`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ personId: Number(linkTargetPersonId) }),
      }),
    );
    expect(linkRes.status).toBe(200);
    const linked = externalAccountSchema.parse(await linkRes.json());
    expect(linked.personId).toBe(Number(linkTargetPersonId));

    const acceptLinkedDrift = () =>
      app.handle(
        new Request(`http://localhost/api/drift/${unlinkedDrift.id}/accept`, { method: "POST" }),
      );
    const setMembershipLevel = (level: string) =>
      db
        .updateTable("external_object")
        .set({ attrs: JSON.stringify({ level }) })
        .where("system_id", "=", glSystemId)
        .where("kind", "=", "membership")
        .where("parent_external_id", "=", "group:eng/backend")
        .where("external_id", "=", "gl-unlinked")
        .executeTakeFirstOrThrow();

    await setMembershipLevel("owner");
    const levelMismatchRes = await acceptLinkedDrift();
    expect(levelMismatchRes.status).toBe(409);
    const levelMismatchBody: unknown = await levelMismatchRes.json();
    const driftAfterMismatch = await db
      .selectFrom("drift_event")
      .select("resolved_at")
      .where("id", "=", String(unlinkedDrift.id))
      .executeTakeFirstOrThrow();
    expect(driftAfterMismatch.resolved_at).toBeNull();
    expect(
      await db
        .selectFrom("access_grant")
        .select("id")
        .where("person_id", "=", linkTargetPersonId)
        .where("entitlement_id", "=", glEntId)
        .executeTakeFirst(),
    ).toBeUndefined();

    await setMembershipLevel("reporter");
    const postLinkAcceptRes = await acceptLinkedDrift();
    expect(postLinkAcceptRes.status).toBe(200);
    const acceptedGitLab = driftAcceptResponseSchema.parse(await postLinkAcceptRes.json());
    expect(acceptedGitLab.drift.actualLevel).toBe("reporter");
    expect(
      await db
        .selectFrom("access_grant")
        .select("level")
        .where("id", "=", String(acceptedGitLab.grantId))
        .executeTakeFirstOrThrow(),
    ).toEqual({ level: "reporter" });
    expect(errorEnvelopeSchema.parse(levelMismatchBody)).toMatchObject({
      code: "conflict",
      details: { reason: "level_not_allowed" },
    });

    // Audit events, notifications, and pgboss jobs were recorded.
    const auditRows = await db
      .selectFrom("audit_event")
      .select(["action", "object_type", "object_id"])
      .where("action", "in", [AUDIT_ACTION.DRIFT_RESOLVED, AUDIT_ACTION.EXTERNAL_ACCOUNT_LINKED])
      .execute();
    expect(auditRows).toContainEqual({
      action: AUDIT_ACTION.DRIFT_RESOLVED,
      object_type: AUDIT_OBJECT_TYPE.DRIFT_EVENT,
      object_id: String(empDrift.id),
    });
    expect(auditRows).toContainEqual({
      action: AUDIT_ACTION.EXTERNAL_ACCOUNT_LINKED,
      object_type: AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT,
      object_id: unlinkedAccountId,
    });

    const notifyCount = await sql<{ count: string }>`
      SELECT count(*)::text AS count FROM notification WHERE event IN ('drift.accepted', 'account.linked')
    `.execute(db);
    expect(Number(notifyCount.rows[0]?.count)).toBe(3);

    const jobCount = await sql<{ count: string }>`
      SELECT count(*)::text AS count FROM pgboss.job WHERE name = 'notify'
    `.execute(testDb.ownerDb);
    expect(Number(jobCount.rows[0]?.count)).toBe(3);

    // Closed filter shows accepted items.
    const closedRes = await app.handle(new Request("http://localhost/api/drift?open=false"));
    expect(closedRes.status).toBe(200);
    const closed = driftListResponseSchema.parse(await closedRes.json());
    expect(closed.items).toHaveLength(2);
    expect(closed.items.every((item) => item.resolution === "accepted")).toBe(true);

    // Non-existent targets return 404.
    const notFoundAccept = await app.handle(
      new Request("http://localhost/api/drift/999999/accept", { method: "POST" }),
    );
    expect(notFoundAccept.status).toBe(404);

    const notFoundLink = await app.handle(
      new Request("http://localhost/api/external-accounts/999999/link", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ personId: Number(linkTargetPersonId) }),
      }),
    );
    expect(notFoundLink.status).toBe(404);
  });

  it("enforces drift manually via POST /api/drift/:id/enforce, clears lastError, polls task, and rejects own account", async () => {
    currentActor = actors.admin;

    const openRes = await app.handle(new Request("http://localhost/api/drift?open=true"));
    const openList = driftListResponseSchema.parse(await openRes.json());
    const ownDrift = openList.items.find((d) => d.account?.id === Number(ownAdminAccountId));
    const missingDrift = openList.items.find((d) => d.kind === "missing");
    if (!ownDrift || !missingDrift) {
      throw new Error("Missing expected drift items for manual enforce test");
    }

    // Seed an open extra drift on GitLab (observe ceiling) for gl-owner.
    const glOwnerAccount = await db
      .selectFrom("external_account")
      .select("id")
      .where("system_id", "=", glSystemId)
      .where("external_id", "=", "gl-owner")
      .executeTakeFirstOrThrow();
    const latestGlRun = await db
      .selectFrom("reconcile_run")
      .select("id")
      .where("system_id", "=", glSystemId)
      .orderBy("id", "desc")
      .executeTakeFirstOrThrow();
    const extraGlDrift = await db
      .insertInto("drift_event")
      .values({
        run_id: latestGlRun.id,
        entitlement_id: glEntId,
        kind: "extra",
        external_account_id: glOwnerAccount.id,
        grant_id: null,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    // Rejected for own account.
    const ownEnforceRes = await app.handle(
      new Request(`http://localhost/api/drift/${ownDrift.id}/enforce`, { method: "POST" }),
    );
    expect(ownEnforceRes.status).toBe(403);
    expect(errorEnvelopeSchema.parse(await ownEnforceRes.json()).details?.reason).toBe(
      "own_account",
    );

    // Works in observe mode for missing drift, clears last_error, enqueues sync_grant, and polls via GET /api/tasks/:id.
    expect(missingDrift.effectiveMode).toBe("observe");
    expect(missingDrift.lastError).toBe("account_missing");
    const missingEnforceRes = await app.handle(
      new Request(`http://localhost/api/drift/${missingDrift.id}/enforce`, { method: "POST" }),
    );
    expect(missingEnforceRes.status).toBe(202);
    const missingTask = taskAcceptedSchema.parse(await missingEnforceRes.json());

    const missingPollRes = await app.handle(
      new Request(`http://localhost/api/tasks/${missingTask.taskId}`),
    );
    expect(missingPollRes.status).toBe(200);
    const missingPolled = taskResponseSchema.parse(await missingPollRes.json());
    expect(missingPolled.operation).toBe("sync_grant");
    expect(missingPolled.status).toBe("queued");

    const missingAfter = await db
      .selectFrom("drift_event")
      .select("last_error")
      .where("id", "=", String(missingDrift.id))
      .executeTakeFirstOrThrow();
    expect(missingAfter.last_error).toBeNull();

    // Works in observe mode for extra drift -> enqueues resolve_drift and polls via GET /api/tasks/:id.
    const extraEnforceRes = await app.handle(
      new Request(`http://localhost/api/drift/${extraGlDrift.id}/enforce`, { method: "POST" }),
    );
    expect(extraEnforceRes.status).toBe(202);
    const extraTask = taskAcceptedSchema.parse(await extraEnforceRes.json());

    const extraPollRes = await app.handle(
      new Request(`http://localhost/api/tasks/${extraTask.taskId}`),
    );
    expect(extraPollRes.status).toBe(200);
    const extraPolled = taskResponseSchema.parse(await extraPollRes.json());
    expect(extraPolled.operation).toBe("resolve_drift");
    expect(extraPolled.status).toBe("queued");

    // Non-existent drift -> 404; already resolved drift -> 409.
    const notFoundEnforce = await app.handle(
      new Request("http://localhost/api/drift/999999/enforce", { method: "POST" }),
    );
    expect(notFoundEnforce.status).toBe(404);

    const closedRes = await app.handle(new Request("http://localhost/api/drift?open=false"));
    const closedList = driftListResponseSchema.parse(await closedRes.json());
    const closedDrift = closedList.items[0];
    if (!closedDrift) {
      throw new Error("Expected at least one closed drift item");
    }
    const closedEnforce = await app.handle(
      new Request(`http://localhost/api/drift/${closedDrift.id}/enforce`, { method: "POST" }),
    );
    expect(closedEnforce.status).toBe(409);
  });

  async function seedObjectDrift(
    code: string,
    details: Json = { group_missing: true },
    systemId = kcSystemId,
  ) {
    const entitlement = await db
      .insertInto("entitlement")
      .values({
        system_id: systemId,
        code,
        name: code,
        external_ref: JSON.stringify({ object: `/${code}` }),
        reconcile_mode: "observe",
        revision: 3,
      })
      .returning(["id", "revision"])
      .executeTakeFirstOrThrow();
    const run = await db
      .selectFrom("reconcile_run")
      .where("system_id", "=", systemId)
      .select("id")
      .executeTakeFirstOrThrow();
    const drift = await db
      .insertInto("drift_event")
      .values({
        run_id: run.id,
        entitlement_id: entitlement.id,
        kind: "object",
        details: JSON.stringify(details),
        last_error: "role_missing",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return { entitlement, drift, run };
  }

  it("enforces object drift in observe mode by applying the entitlement as the requesting admin", async () => {
    currentActor = actors.admin;
    const { entitlement, drift } = await seedObjectDrift("object-to-enforce");
    const response = await app.handle(
      new Request(`http://localhost/api/drift/${drift.id}/enforce`, { method: "POST" }),
    );
    expect(response.status).toBe(202);
    const { taskId } = taskAcceptedSchema.parse(await response.json());
    const task = await db
      .selectFrom("outbox_task")
      .select(["operation", "entitlement_id", "requested_by", "idempotency_key"])
      .where("id", "=", String(taskId))
      .executeTakeFirstOrThrow();
    expect(task).toEqual({
      operation: "apply_entitlement",
      entitlement_id: entitlement.id,
      requested_by: adminId,
      idempotency_key: `apply_entitlement:${entitlement.id}:${entitlement.revision}`,
    });
    const row = await db
      .selectFrom("drift_event")
      .select(["last_error", "resolved_at"])
      .where("id", "=", drift.id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ last_error: null, resolved_at: null });
    const poll = await app.handle(new Request(`http://localhost/api/tasks/${taskId}`));
    expect(poll.status).toBe(200);
    expect(taskResponseSchema.parse(await poll.json()).operation).toBe("apply_entitlement");
  });

  it("reuses and promotes a queued object apply across repeated manual enforcement", async () => {
    currentActor = actors.admin;
    const { entitlement, drift } = await seedObjectDrift("object-in-queue");
    await boss.start();
    const outbox = createOutbox({ boss });
    const queued = await db.transaction().execute((trx) =>
      outbox.enqueue(trx, {
        operation: "apply_entitlement",
        entitlementId: entitlement.id,
        revision: entitlement.revision,
        requestedBy: null,
      }),
    );

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await app.handle(
        new Request(`http://localhost/api/drift/${drift.id}/enforce`, { method: "POST" }),
      );
      expect(response.status).toBe(202);
      expect(taskAcceptedSchema.parse(await response.json()).taskId).toBe(Number(queued.id));
    }
    const tasks = await db
      .selectFrom("outbox_task")
      .select(["id", "requested_by"])
      .where("entitlement_id", "=", entitlement.id)
      .execute();
    expect(tasks).toEqual([{ id: queued.id, requested_by: adminId }]);
    const jobs = await sql<{ count: string }>`
      SELECT count(*)::text AS count FROM pgboss.job WHERE data->>'taskId' = ${queued.id}
    `.execute(db);
    expect(jobs.rows).toEqual([{ count: "1" }]);
  });

  it("rejects accepting object drift with a specific conflict reason", async () => {
    currentActor = actors.admin;
    const { drift } = await seedObjectDrift("object-to-accept");
    const response = await app.handle(
      new Request(`http://localhost/api/drift/${drift.id}/accept`, { method: "POST" }),
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: "conflict",
      details: { reason: "object_not_acceptable" },
    });
  });

  it("filters object drift and exposes its group details and run count", async () => {
    currentActor = actors.admin;
    const missing = await seedObjectDrift("object-missing");
    const roles = await seedObjectDrift("object-different-roles", {
      roles: { missing: ["realm:reader"], extra: ["client:example:writer"] },
    });
    await db
      .updateTable("reconcile_run")
      .set({ object_found: 2 })
      .where("id", "=", missing.run.id)
      .execute();
    const response = await app.handle(new Request("http://localhost/api/drift?kind=object"));
    expect(response.status).toBe(200);
    const { items } = driftListResponseSchema.parse(await response.json());
    expect(items.every((item) => item.kind === "object")).toBe(true);
    for (const [fixture, object] of [
      [missing, { groupMissing: true }],
      [roles, { missingRoles: ["realm:reader"], extraRoles: ["client:example:writer"] }],
    ] as const) {
      const row = items.find((item) => item.id === Number(fixture.drift.id));
      expect(row).toMatchObject({ object, isOwnAccount: false });
      expect(row?.account).toBeUndefined();
      expect(row?.person).toBeUndefined();
      expect(row?.grantId).toBeUndefined();
    }

    const runsResponse = await app.handle(new Request("http://localhost/api/reconcile/runs"));
    expect(runsResponse.status).toBe(200);
    const runs = reconcileRunsResponseSchema.parse(await runsResponse.json());
    expect(runs.items.find((run) => run.id === Number(missing.run.id))).toHaveProperty(
      "objectFound",
      2,
    );
    expect(runs.items.find((run) => run.system.code === "gitlab")).toHaveProperty("objectFound", 0);
  });

  it("rejects enforcing object drift when the connector cannot apply the entitlement", async () => {
    currentActor = actors.admin;
    const { entitlement, drift } = await seedObjectDrift(
      "object-apply-unsupported",
      { group_missing: true },
      glSystemId,
    );
    const response = await app.handle(
      new Request(`http://localhost/api/drift/${drift.id}/enforce`, { method: "POST" }),
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: "conflict",
      details: { reason: "apply_not_supported" },
    });
    expect(
      await db
        .selectFrom("outbox_task")
        .select("id")
        .where("entitlement_id", "=", entitlement.id)
        .execute(),
    ).toEqual([]);
  });

  it("exposes account sourceState (disabled_in_source, disabled_by_dopusk, not_in_system) and openExtraCount via GET /api/drift", async () => {
    currentActor = actors.admin;

    const glRun = await db
      .selectFrom("reconcile_run")
      .where("system_id", "=", glSystemId)
      .select("id")
      .executeTakeFirstOrThrow();
    const kcRun = await db
      .selectFrom("reconcile_run")
      .where("system_id", "=", kcSystemId)
      .select("id")
      .executeTakeFirstOrThrow();

    const glEnt2 = await db
      .insertInto("entitlement")
      .values({
        system_id: glSystemId,
        code: "gl-api-state-2",
        name: "GitLab API State 2",
        external_ref: JSON.stringify({ object: "group:eng/api-state-2" }),
        reconcile_mode: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const seedState = async (input: {
      systemId: string;
      externalId: string;
      login: string;
      disabledAt?: Date | null;
      inSnapshot: boolean;
      enabled?: boolean;
    }) => {
      const acc = await db
        .insertInto("external_account")
        .values({
          system_id: input.systemId,
          external_id: input.externalId,
          login: input.login,
          person_id: null,
          disabled_at: input.disabledAt ?? null,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      if (input.inSnapshot) {
        await db
          .insertInto("external_object")
          .values({
            system_id: input.systemId,
            kind: "account",
            external_id: input.externalId,
            name: input.login,
            attrs: JSON.stringify({
              email: `${input.login}@example.com`,
              ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
            }),
            seen_at: clock.now(),
          })
          .execute();
      }
      return acc.id;
    };

    const disabledSrcId = await seedState({
      systemId: glSystemId,
      externalId: "gl-api-disabled-src",
      login: "api.disabled.src",
      inSnapshot: true,
      enabled: false,
    });
    const kcDisabledSrcId = await seedState({
      systemId: kcSystemId,
      externalId: "kc-api-disabled-src",
      login: "kc.api.disabled.src",
      inSnapshot: true,
      enabled: false,
    });
    const disabledDopuskId = await seedState({
      systemId: glSystemId,
      externalId: "gl-api-disabled-dopusk",
      login: "api.disabled.dopusk",
      disabledAt: clock.now(),
      inSnapshot: true,
      enabled: false,
    });
    const notInSystemId = await seedState({
      systemId: glSystemId,
      externalId: "gl-api-not-in-system",
      login: "api.not.in.system",
      inSnapshot: false,
    });
    const activeAccId = await seedState({
      systemId: glSystemId,
      externalId: "gl-api-active",
      login: "api.active",
      inSnapshot: true,
      enabled: true,
    });

    await db
      .insertInto("drift_event")
      .values([
        {
          run_id: glRun.id,
          entitlement_id: glEntId,
          kind: "extra",
          external_account_id: disabledSrcId,
          details: "{}",
        },
        {
          run_id: glRun.id,
          entitlement_id: glEnt2.id,
          kind: "extra",
          external_account_id: disabledSrcId,
          details: "{}",
        },
        {
          run_id: kcRun.id,
          entitlement_id: kcEntId,
          kind: "extra",
          external_account_id: kcDisabledSrcId,
          details: "{}",
        },
        {
          run_id: glRun.id,
          entitlement_id: glEntId,
          kind: "extra",
          external_account_id: disabledDopuskId,
          details: "{}",
        },
        {
          run_id: glRun.id,
          entitlement_id: glEntId,
          kind: "extra",
          external_account_id: notInSystemId,
          details: "{}",
        },
        {
          run_id: glRun.id,
          entitlement_id: glEntId,
          kind: "extra",
          external_account_id: activeAccId,
          details: "{}",
        },
      ])
      .execute();

    const res = await app.handle(new Request("http://localhost/api/drift?open=true&limit=100"));
    expect(res.status).toBe(200);
    const body = driftListResponseSchema.parse(await res.json());
    const byAcc = (id: string) => body.items.find((item) => item.account?.id === Number(id));

    expect(byAcc(disabledSrcId)?.account).toMatchObject({
      sourceState: "disabled_in_source",
      openExtraCount: 2,
    });
    expect(byAcc(kcDisabledSrcId)?.account).toMatchObject({
      sourceState: "disabled_in_source",
      openExtraCount: 1,
    });
    expect(byAcc(disabledDopuskId)?.account).toMatchObject({
      sourceState: "disabled_by_dopusk",
      openExtraCount: 1,
    });
    expect(byAcc(notInSystemId)?.account).toMatchObject({
      sourceState: "not_in_system",
      openExtraCount: 1,
    });
    expect(byAcc(activeAccId)?.account?.sourceState).toBeUndefined();
    expect(byAcc(activeAccId)?.account).toMatchObject({ openExtraCount: 1 });
  });

  it("removes all extra access for an account via POST /api/drift/accounts/:id/enforce idempotently with one audit event and enforces auth/own/protected guards", async () => {
    const glRun = await db
      .selectFrom("reconcile_run")
      .where("system_id", "=", glSystemId)
      .select("id")
      .executeTakeFirstOrThrow();

    const glEntExtra2 = await db
      .insertInto("entitlement")
      .values({
        system_id: glSystemId,
        code: "gl-api-bulk-2",
        name: "GitLab API Bulk 2",
        external_ref: JSON.stringify({ object: "group:eng/api-bulk-2" }),
        reconcile_mode: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const targetAcc = await db
      .insertInto("external_account")
      .values({
        system_id: glSystemId,
        external_id: "gl-api-bulk-disabled",
        login: "api.bulk.disabled",
        person_id: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("external_object")
      .values({
        system_id: glSystemId,
        kind: "account",
        external_id: "gl-api-bulk-disabled",
        name: "api.bulk.disabled",
        attrs: JSON.stringify({ email: "api.bulk.disabled@example.com", enabled: false }),
        seen_at: clock.now(),
      })
      .execute();

    const rootAcc = await db
      .insertInto("external_account")
      .values({
        system_id: glSystemId,
        external_id: "gl-api-bulk-root",
        login: "root",
        person_id: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("drift_event")
      .values({
        run_id: glRun.id,
        entitlement_id: glEntId,
        kind: "extra",
        external_account_id: rootAcc.id,
        details: "{}",
      })
      .execute();

    const d1 = await db
      .insertInto("drift_event")
      .values({
        run_id: glRun.id,
        entitlement_id: glEntId,
        kind: "extra",
        external_account_id: targetAcc.id,
        last_error: "system_unavailable",
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const d2 = await db
      .insertInto("drift_event")
      .values({
        run_id: glRun.id,
        entitlement_id: glEntExtra2.id,
        kind: "extra",
        external_account_id: targetAcc.id,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    // Unauthenticated / employee / owner are blocked.
    currentActor = null;
    const unauthRes = await app.handle(
      new Request(`http://localhost/api/drift/accounts/${targetAcc.id}/enforce`, {
        method: "POST",
      }),
    );
    expect(unauthRes.status).toBe(401);

    for (const caller of [actors.employee, actors.owner]) {
      currentActor = caller;
      const forbidRes = await app.handle(
        new Request(`http://localhost/api/drift/accounts/${targetAcc.id}/enforce`, {
          method: "POST",
        }),
      );
      expect(forbidRes.status).toBe(403);
    }

    currentActor = actors.admin;

    // Own account -> 403 own_account.
    const ownRes = await app.handle(
      new Request(`http://localhost/api/drift/accounts/${ownAdminAccountId}/enforce`, {
        method: "POST",
      }),
    );
    expect(ownRes.status).toBe(403);
    expect(errorEnvelopeSchema.parse(await ownRes.json()).details?.reason).toBe("own_account");

    // Protected account -> 409 protected_account.
    const protRes = await app.handle(
      new Request(`http://localhost/api/drift/accounts/${rootAcc.id}/enforce`, { method: "POST" }),
    );
    expect(protRes.status).toBe(409);
    expect(errorEnvelopeSchema.parse(await protRes.json()).details?.reason).toBe(
      "protected_account",
    );

    // Non-existent account -> 404.
    const missingRes = await app.handle(
      new Request("http://localhost/api/drift/accounts/999999/enforce", { method: "POST" }),
    );
    expect(missingRes.status).toBe(404);

    // Seed an existing queued automatic resolve_drift for d1 (requested_by = null) to verify promotion & dedup.
    await boss.start();
    const outbox = createOutbox({ boss });
    const preQueued = await db.transaction().execute((trx) =>
      outbox.enqueue(trx, {
        operation: "resolve_drift",
        driftEventId: d1.id,
        requestedBy: null,
      }),
    );

    // First call enqueues d2 and reuses/promotes d1, clears last_error, and writes one audit event.
    const firstRes = await app.handle(
      new Request(`http://localhost/api/drift/accounts/${targetAcc.id}/enforce`, {
        method: "POST",
      }),
    );
    expect(firstRes.status).toBe(202);
    const firstBody = driftEnforceAccountResponseSchema.parse(await firstRes.json());
    expect(firstBody.tasks).toHaveLength(2);
    expect(firstBody.tasks[0]).toEqual({ driftId: Number(d1.id), taskId: Number(preQueued.id) });
    expect(firstBody.tasks[1]?.driftId).toBe(Number(d2.id));

    for (const entry of firstBody.tasks) {
      const poll = await app.handle(new Request(`http://localhost/api/tasks/${entry.taskId}`));
      expect(poll.status).toBe(200);
      const polled = taskResponseSchema.parse(await poll.json());
      expect(polled.operation).toBe("resolve_drift");
      expect(polled.status).toBe("queued");
    }

    const d1After = await db
      .selectFrom("drift_event")
      .select("last_error")
      .where("id", "=", d1.id)
      .executeTakeFirstOrThrow();
    expect(d1After.last_error).toBeNull();

    const auditAfterFirst = await db
      .selectFrom("audit_event")
      .selectAll()
      .where("action", "=", AUDIT_ACTION.DRIFT_ENFORCE_ENQUEUED)
      .where("object_type", "=", AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT)
      .where("object_id", "=", targetAcc.id)
      .execute();
    expect(auditAfterFirst).toHaveLength(1);
    expect(auditAfterFirst[0]?.details).toMatchObject({
      mode: "manual",
      scope: "account",
      operation: "resolve_drift",
      count: 2,
      driftIds: [Number(d1.id), Number(d2.id)],
    });

    // Second call is idempotent: returns the exact same taskIds, no duplicate outbox_task or pgboss jobs.
    const secondRes = await app.handle(
      new Request(`http://localhost/api/drift/accounts/${targetAcc.id}/enforce`, {
        method: "POST",
      }),
    );
    expect(secondRes.status).toBe(202);
    const secondBody = driftEnforceAccountResponseSchema.parse(await secondRes.json());
    expect(secondBody.tasks).toEqual(firstBody.tasks);

    const outboxRows = await db
      .selectFrom("outbox_task")
      .select(["id", "drift_event_id", "requested_by"])
      .where("drift_event_id", "in", [d1.id, d2.id])
      .orderBy("drift_event_id", "asc")
      .execute();
    expect(outboxRows).toEqual([
      { id: String(firstBody.tasks[0]?.taskId), drift_event_id: d1.id, requested_by: adminId },
      { id: String(firstBody.tasks[1]?.taskId), drift_event_id: d2.id, requested_by: adminId },
    ]);

    for (const entry of firstBody.tasks) {
      const jobs = await sql<{ count: string }>`
        SELECT count(*)::text AS count FROM pgboss.job WHERE data->>'taskId' = ${String(entry.taskId)}
      `.execute(db);
      expect(jobs.rows).toEqual([{ count: "1" }]);
    }
  });

  it("POST /api/drift/accounts/:id/enforce refuses accounts marked bot: true in the latest snapshot even with a stale open row", async () => {
    const glRun = await db
      .selectFrom("reconcile_run")
      .select("id")
      .where("system_id", "=", glSystemId)
      .orderBy("id", "desc")
      .executeTakeFirstOrThrow();

    const botAcc = await db
      .insertInto("external_account")
      .values({
        system_id: glSystemId,
        external_id: "gl-api-bot-stale",
        login: "project_42_bot",
        person_id: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const staleDrift = await db
      .insertInto("drift_event")
      .values({
        run_id: glRun.id,
        entitlement_id: glEntId,
        kind: "extra",
        external_account_id: botAcc.id,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("external_object")
      .values({
        system_id: glSystemId,
        kind: "account",
        external_id: "gl-api-bot-stale",
        name: "project_42_bot",
        attrs: JSON.stringify({ bot: true, enabled: true }),
        seen_at: clock.now(),
      })
      .execute();

    currentActor = actors.admin;

    const bulkRes = await app.handle(
      new Request(`http://localhost/api/drift/accounts/${botAcc.id}/enforce`, {
        method: "POST",
      }),
    );
    expect(bulkRes.status).toBe(409);
    expect(errorEnvelopeSchema.parse(await bulkRes.json()).details?.reason).toBe(
      "protected_account",
    );

    const singleRes = await app.handle(
      new Request(`http://localhost/api/drift/${staleDrift.id}/enforce`, {
        method: "POST",
      }),
    );
    expect(singleRes.status).toBe(409);
    expect(errorEnvelopeSchema.parse(await singleRes.json()).details?.reason).toBe(
      "protected_account",
    );

    const tasks = await db
      .selectFrom("outbox_task")
      .select("id")
      .where("drift_event_id", "=", staleDrift.id)
      .execute();
    expect(tasks).toEqual([]);

    const audits = await db
      .selectFrom("audit_event")
      .select("id")
      .where("action", "=", AUDIT_ACTION.DRIFT_ENFORCE_ENQUEUED)
      .where((eb) =>
        eb.or([
          eb.and([
            eb("object_type", "=", AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT),
            eb("object_id", "=", botAcc.id),
          ]),
          eb.and([
            eb("object_type", "=", AUDIT_OBJECT_TYPE.DRIFT_EVENT),
            eb("object_id", "=", staleDrift.id),
          ]),
        ]),
      )
      .execute();
    expect(audits).toEqual([]);
  });

  it("GET /api/drift openExtraCount matches POST /api/drift/accounts/:id/enforce system boundary", async () => {
    const [glRun, kcRun] = await Promise.all([
      db
        .selectFrom("reconcile_run")
        .select("id")
        .where("system_id", "=", glSystemId)
        .orderBy("id", "desc")
        .executeTakeFirstOrThrow(),
      db
        .selectFrom("reconcile_run")
        .select("id")
        .where("system_id", "=", kcSystemId)
        .orderBy("id", "desc")
        .executeTakeFirstOrThrow(),
    ]);

    const crossAcc = await db
      .insertInto("external_account")
      .values({
        system_id: glSystemId,
        external_id: "gl-api-cross-sys",
        login: "api.cross.sys",
        person_id: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const sameSystemDrift = await db
      .insertInto("drift_event")
      .values({
        run_id: glRun.id,
        entitlement_id: glEntId,
        kind: "extra",
        external_account_id: crossAcc.id,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("drift_event")
      .values({
        run_id: kcRun.id,
        entitlement_id: kcEntId,
        kind: "extra",
        external_account_id: crossAcc.id,
        details: "{}",
      })
      .execute();

    currentActor = actors.admin;

    const listRes = await app.handle(new Request("http://localhost/api/drift?open=true&limit=100"));
    expect(listRes.status).toBe(200);
    const listed = driftListResponseSchema.parse(await listRes.json());
    const sameSystemItem = listed.items.find((item) => item.id === Number(sameSystemDrift.id));
    expect(sameSystemItem?.account?.openExtraCount).toBe(1);

    const enforceRes = await app.handle(
      new Request(`http://localhost/api/drift/accounts/${crossAcc.id}/enforce`, {
        method: "POST",
      }),
    );
    expect(enforceRes.status).toBe(202);
    const enforced = driftEnforceAccountResponseSchema.parse(await enforceRes.json());
    expect(enforced.tasks).toHaveLength(1);
    expect(enforced.tasks[0]?.driftId).toBe(Number(sameSystemDrift.id));
  });

  it("exposes account state drift without an entitlement and enforces enable_account/disable_account via HTTP", async () => {
    const { getConnectorSchema } = await import("@dopusk/core");
    const targetPerson = await db
      .insertInto("person")
      .values({
        login: "api.acct.disabled",
        full_name: "API Account Disabled",
        email: "api.acct.disabled@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const offboardedPerson = await db
      .insertInto("person")
      .values({
        login: "api.acct.reenabled",
        full_name: "API Account Reenabled",
        email: "api.acct.reenabled@example.com",
        status: "disabled",
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const seedSnapshotAcc = async (
      externalId: string,
      login: string,
      personId: string,
      email: string,
      enabled: boolean,
      disabledAt: Date | null = null,
    ) => {
      const acc = await db
        .insertInto("external_account")
        .values({
          system_id: glSystemId,
          external_id: externalId,
          login,
          person_id: personId,
          disabled_at: disabledAt,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("external_object")
        .values({
          system_id: glSystemId,
          kind: "account",
          external_id: externalId,
          name: login,
          attrs: JSON.stringify({ email, enabled }),
          seen_at: clock.now(),
        })
        .execute();
      return acc;
    };

    const disabledAcc = await seedSnapshotAcc(
      "gl-api-acct-disabled",
      "api.acct.disabled",
      targetPerson.id,
      "api.acct.disabled@example.com",
      false,
    );
    const reenabledAcc = await seedSnapshotAcc(
      "gl-api-acct-reenabled",
      "api.acct.reenabled",
      offboardedPerson.id,
      "api.acct.reenabled@example.com",
      true,
      clock.now(),
    );

    const ownGlAcc = await seedSnapshotAcc(
      "gl-api-own-admin",
      "api.drift.admin",
      adminId,
      "drift.admin@example.com",
      false,
    );

    await runSystemReconcile(db, glSystemId, {
      clock,
      ceiling: "observe",
      accountDirectory: "external",
      schema: getConnectorSchema("gitlab"),
      snapshotAt: clock.now(),
    });

    currentActor = actors.admin;

    const listRes = await app.handle(
      new Request("http://localhost/api/drift?kind=account&open=true"),
    );
    expect(listRes.status).toBe(200);
    const listed = driftListResponseSchema.parse(await listRes.json());
    expect(listed.items.length).toBeGreaterThanOrEqual(2);
    const enableItem = listed.items.find((item) => item.account?.id === Number(disabledAcc.id));
    const disableItem = listed.items.find((item) => item.account?.id === Number(reenabledAcc.id));
    const ownItem = listed.items.find((item) => item.account?.id === Number(ownGlAcc.id));
    expect(enableItem).toBeDefined();
    expect(disableItem).toBeDefined();
    expect(enableItem?.entitlement).toBeUndefined();
    expect({ ...enableItem }).toMatchObject({
      kind: "account",
      effectiveMode: "observe",
      system: { code: "gitlab" },
      accountState: { actualEnabled: false, expectedEnabled: true, supported: true },
    });

    if (!enableItem || !disableItem) {
      throw new Error("Expected account drift items from GET /api/drift");
    }

    const acceptRes = await app.handle(
      new Request(`http://localhost/api/drift/${enableItem.id}/accept`, { method: "POST" }),
    );
    expect(acceptRes.status).toBe(409);
    expect(String(errorEnvelopeSchema.parse(await acceptRes.json()).details?.reason)).toBe(
      "account_not_acceptable",
    );

    const enforceEnableRes = await app.handle(
      new Request(`http://localhost/api/drift/${enableItem.id}/enforce`, { method: "POST" }),
    );
    expect(enforceEnableRes.status).toBe(202);
    const enableTask = taskAcceptedSchema.parse(await enforceEnableRes.json());

    const enforceDisableRes = await app.handle(
      new Request(`http://localhost/api/drift/${disableItem.id}/enforce`, { method: "POST" }),
    );
    expect(enforceDisableRes.status).toBe(202);
    const disableTask = taskAcceptedSchema.parse(await enforceDisableRes.json());

    const queued = await db
      .selectFrom("outbox_task")
      .select(["id", "operation", "person_id", "system_id"])
      .where("id", "in", [String(enableTask.taskId), String(disableTask.taskId)])
      .orderBy("id", "asc")
      .execute();
    expect(queued).toEqual([
      {
        id: String(enableTask.taskId),
        operation: "enable_account",
        person_id: targetPerson.id,
        system_id: glSystemId,
      },
      {
        id: String(disableTask.taskId),
        operation: "disable_account",
        person_id: offboardedPerson.id,
        system_id: glSystemId,
      },
    ]);

    if (ownItem) {
      const ownRes = await app.handle(
        new Request(`http://localhost/api/drift/${ownItem.id}/enforce`, { method: "POST" }),
      );
      expect(ownRes.status).toBe(403);
      expect(errorEnvelopeSchema.parse(await ownRes.json()).details?.reason).toBe("own_account");
    }
  });

  it("POST /api/drift/accounts/:id/remove-all-access queues remove_account_access for disabled unlinked accounts and enforces RBAC and guards", async () => {
    const disabledUnlinked = await db
      .insertInto("external_account")
      .values({
        system_id: glSystemId,
        external_id: "gl-api-remove-all-disabled",
        login: "api.disabled.unlinked",
        person_id: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("external_object")
      .values({
        system_id: glSystemId,
        kind: "account",
        external_id: "gl-api-remove-all-disabled",
        name: "api.disabled.unlinked",
        attrs: JSON.stringify({ email: "api.disabled.unlinked@example.com", enabled: false }),
        seen_at: clock.now(),
      })
      .execute();

    const activeUnlinked = await db
      .insertInto("external_account")
      .values({
        system_id: glSystemId,
        external_id: "gl-api-remove-all-active",
        login: "api.active.unlinked",
        person_id: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("external_object")
      .values({
        system_id: glSystemId,
        kind: "account",
        external_id: "gl-api-remove-all-active",
        name: "api.active.unlinked",
        attrs: JSON.stringify({ email: "api.active.unlinked@example.com", enabled: true }),
        seen_at: clock.now(),
      })
      .execute();

    const linkedAcc = await db
      .insertInto("external_account")
      .values({
        system_id: glSystemId,
        external_id: "gl-api-remove-all-linked",
        login: "api.linked.disabled",
        person_id: employeeId,
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const rootAcc = await db
      .insertInto("external_account")
      .values({
        system_id: glSystemId,
        external_id: "gl-api-remove-all-root",
        login: "root",
        person_id: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("external_object")
      .values({
        system_id: glSystemId,
        kind: "account",
        external_id: "gl-api-remove-all-root",
        name: "root",
        attrs: JSON.stringify({ enabled: false }),
        seen_at: clock.now(),
      })
      .execute();

    // Unauthenticated -> 401; employee / owner -> 403.
    currentActor = null;
    expect(
      (
        await app.handle(
          new Request(
            `http://localhost/api/drift/accounts/${disabledUnlinked.id}/remove-all-access`,
            {
              method: "POST",
            },
          ),
        )
      ).status,
    ).toBe(401);

    for (const caller of [actors.employee, actors.owner]) {
      currentActor = caller;
      expect(
        (
          await app.handle(
            new Request(
              `http://localhost/api/drift/accounts/${disabledUnlinked.id}/remove-all-access`,
              { method: "POST" },
            ),
          )
        ).status,
      ).toBe(403);
    }

    currentActor = actors.admin;

    // Missing -> 404.
    expect(
      (
        await app.handle(
          new Request("http://localhost/api/drift/accounts/999998/remove-all-access", {
            method: "POST",
          }),
        )
      ).status,
    ).toBe(404);

    // Linked -> 409 account_linked.
    const linkedRes = await app.handle(
      new Request(`http://localhost/api/drift/accounts/${linkedAcc.id}/remove-all-access`, {
        method: "POST",
      }),
    );
    expect(linkedRes.status).toBe(409);
    expect(errorEnvelopeSchema.parse(await linkedRes.json()).details?.reason).toBe(
      "account_linked",
    );

    // Enabled -> 409 account_not_disabled.
    const activeRes = await app.handle(
      new Request(`http://localhost/api/drift/accounts/${activeUnlinked.id}/remove-all-access`, {
        method: "POST",
      }),
    );
    expect(activeRes.status).toBe(409);
    expect(errorEnvelopeSchema.parse(await activeRes.json()).details?.reason).toBe(
      "account_not_disabled",
    );

    // Protected -> 409 protected_account.
    const protRes = await app.handle(
      new Request(`http://localhost/api/drift/accounts/${rootAcc.id}/remove-all-access`, {
        method: "POST",
      }),
    );
    expect(protRes.status).toBe(409);
    expect(errorEnvelopeSchema.parse(await protRes.json()).details?.reason).toBe(
      "protected_account",
    );

    // Own account -> 403 own_account.
    const ownRes = await app.handle(
      new Request(`http://localhost/api/drift/accounts/${ownAdminAccountId}/remove-all-access`, {
        method: "POST",
      }),
    );
    expect(ownRes.status).toBe(403);
    expect(errorEnvelopeSchema.parse(await ownRes.json()).details?.reason).toBe("own_account");

    // Disabled unlinked -> 202 { taskId }, pollable via GET /api/tasks/:id, idempotent on repeat.
    const okRes = await app.handle(
      new Request(`http://localhost/api/drift/accounts/${disabledUnlinked.id}/remove-all-access`, {
        method: "POST",
      }),
    );
    expect(okRes.status).toBe(202);
    const accepted = taskAcceptedSchema.parse(await okRes.json());

    const repeatRes = await app.handle(
      new Request(`http://localhost/api/drift/accounts/${disabledUnlinked.id}/remove-all-access`, {
        method: "POST",
      }),
    );
    expect(repeatRes.status).toBe(202);
    expect(taskAcceptedSchema.parse(await repeatRes.json())).toEqual(accepted);

    const pollRes = await app.handle(new Request(`http://localhost/api/tasks/${accepted.taskId}`));
    expect(pollRes.status).toBe(200);
    expect(taskResponseSchema.parse(await pollRes.json())).toMatchObject({
      id: accepted.taskId,
      operation: "remove_account_access",
      status: "queued",
    });
  });

  it("GET /api/drift?kind=direct_role returns structured directRoles, refuses accept with direct_role_not_acceptable, enforces manually and in bulk, and reports defaultRoleCatalogRoles in summary", async () => {
    const person = await db
      .insertInto("person")
      .values({
        login: "kc.direct.user",
        full_name: "KC Direct User",
        email: "kc.direct.user@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const account = await db
      .insertInto("external_account")
      .values({
        system_id: kcSystemId,
        external_id: "kc-direct-user-id",
        login: "kc.direct.user",
        person_id: person.id,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const extraEnt = await db
      .insertInto("entitlement")
      .values({
        system_id: kcSystemId,
        code: "kc-viewer-direct-api",
        name: "KC Viewer Direct API",
        external_ref: JSON.stringify({
          object: "/kc-viewer-direct-api",
          realmRoles: ["app-viewer", "default-roles-main", "ops-extra"],
          clientRoles: [{ client: "sample-app", role: "reader" }],
        }),
        reconcile_mode: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("external_object")
      .values([
        {
          system_id: kcSystemId,
          kind: "role",
          external_id: "realm:default-roles-main",
          name: "default-roles-main",
          attrs: JSON.stringify({
            scope: "realm",
            role: "default-roles-main",
            composite: true,
            isDefaultRole: true,
            compositeRoles: ["realm:offline_access", "client:sample-app:reader"],
          }),
          seen_at: clock.now(),
        },
        {
          system_id: kcSystemId,
          kind: "role",
          external_id: "realm:ops-bundle",
          name: "ops-bundle",
          attrs: JSON.stringify({
            scope: "realm",
            role: "ops-bundle",
            composite: true,
            compositeRoles: ["client:sample-app:reader", "realm:ops-extra"],
          }),
          seen_at: clock.now(),
        },
        {
          system_id: kcSystemId,
          kind: "membership",
          parent_external_id: "/kc-viewer-direct-api",
          external_id: "kc-direct-user-id",
          name: "kc.direct.user",
          attrs: JSON.stringify({}),
          seen_at: clock.now(),
        },
        {
          system_id: kcSystemId,
          kind: "account",
          external_id: "kc-direct-user-id",
          name: "kc.direct.user",
          attrs: JSON.stringify({
            login: "kc.direct.user",
            email: "kc.direct.user@example.com",
            enabled: true,
            directRoles: ["realm:app-viewer", "realm:ops-bundle", "realm:outside-catalog"],
          }),
          seen_at: clock.now(),
        },
      ])
      .execute();

    const reconcileRes = await runSystemReconcile(db, kcSystemId, {
      clock,
      ceiling: "observe",
      accountDirectory: "external",
      schema: getConnectorSchema("keycloak"),
      snapshotAt: clock.now(),
    });
    expect(reconcileRes).toMatchObject({ status: "done", directRoleFound: 1 });

    currentActor = actors.admin;

    const listRes = await app.handle(
      new Request("http://localhost/api/drift?kind=direct_role&open=true"),
    );
    expect(listRes.status).toBe(200);
    const listed = driftListResponseSchema.parse(await listRes.json());
    const item = listed.items.find((entry) => entry.account?.id === Number(account.id));
    expect(item).toBeDefined();
    expect(item?.entitlement).toBeUndefined();
    expect({ ...item }).toMatchObject({
      kind: "direct_role",
      system: { code: "keycloak" },
      account: { openExtraCount: 2 },
      directRoles: {
        roles: ["realm:app-viewer", "realm:ops-bundle"],
        catalogRoles: ["realm:app-viewer", "realm:ops-extra"],
        viaComposite: [
          {
            directRole: "realm:ops-bundle",
            catalogRoles: ["realm:ops-extra"],
          },
        ],
      },
    });

    if (!item) {
      throw new Error("Expected direct_role drift item from GET /api/drift");
    }

    const runsRes = await app.handle(
      new Request("http://localhost/api/reconcile/runs?system=keycloak"),
    );
    expect(runsRes.status).toBe(200);
    const runsBody = (await runsRes.json()) as { items: Array<{ directRoleFound?: number }> };
    expect(runsBody.items[0]).toMatchObject({ directRoleFound: 1 });

    const summaryRes = await app.handle(new Request("http://localhost/api/reconcile/summary"));
    expect(summaryRes.status).toBe(200);
    const summary = reconcileSummaryResponseSchema.parse(await summaryRes.json());
    const kcSummary = summary.systems.find((s) => s.system.code === "keycloak");
    expect(kcSummary?.defaultRoleCatalogRoles).toEqual([
      "client:sample-app:reader",
      "realm:default-roles-main",
    ]);

    const acceptRes = await app.handle(
      new Request(`http://localhost/api/drift/${item.id}/accept`, { method: "POST" }),
    );
    expect(acceptRes.status).toBe(409);
    expect(errorEnvelopeSchema.parse(await acceptRes.json()).details?.reason).toBe(
      "direct_role_not_acceptable",
    );

    const enforceRes = await app.handle(
      new Request(`http://localhost/api/drift/${item.id}/enforce`, { method: "POST" }),
    );
    expect(enforceRes.status).toBe(202);
    const enforceBody = taskAcceptedSchema.parse(await enforceRes.json());
    const singleTask = await db
      .selectFrom("outbox_task")
      .select(["id", "operation", "drift_event_id", "requested_by"])
      .where("id", "=", String(enforceBody.taskId))
      .executeTakeFirstOrThrow();
    if (actors.admin.kind !== "user") {
      throw new Error("Expected admin actor to be a user");
    }
    expect(singleTask).toMatchObject({
      operation: "resolve_drift",
      drift_event_id: String(item.id),
      requested_by: String(actors.admin.personId),
    });

    // Bulk enforce on the account covers both extra and direct_role drift items (reusing queued resolve_drift).
    const bulkRes = await app.handle(
      new Request(`http://localhost/api/drift/accounts/${account.id}/enforce`, { method: "POST" }),
    );
    expect(bulkRes.status).toBe(202);
    const bulkBody = driftEnforceAccountResponseSchema.parse(await bulkRes.json());
    const extraDriftRow = await db
      .selectFrom("drift_event")
      .select("id")
      .where("entitlement_id", "=", extraEnt.id)
      .where("external_account_id", "=", account.id)
      .where("kind", "=", "extra")
      .executeTakeFirstOrThrow();
    expect(bulkBody.tasks.map((t) => t.driftId).sort()).toEqual(
      [Number(extraDriftRow.id), item.id].sort(),
    );
    expect(bulkBody.tasks.find((t) => t.driftId === item.id)?.taskId).toBe(enforceBody.taskId);
  });

  it("POST /api/drift/:id/accept aligns the grant with an external level and keeps refusing other missing items", async () => {
    currentActor = actors.admin;
    const seedGlHolder = async (
      login: string,
      personId: string,
      membership: string | null,
    ): Promise<{ accountExternalId: string; grantId: string }> => {
      // One account per person and system: an earlier test may already have linked this person.
      const existing = await db
        .selectFrom("external_account")
        .select("external_id")
        .where("system_id", "=", glSystemId)
        .where("person_id", "=", personId)
        .executeTakeFirst();
      const externalId = existing?.external_id ?? `gl-${login}`;
      if (existing === undefined) {
        await db
          .insertInto("external_account")
          .values({ system_id: glSystemId, external_id: externalId, login, person_id: personId })
          .execute();
      }
      await db
        .insertInto("external_object")
        .values({
          system_id: glSystemId,
          kind: "account",
          external_id: externalId,
          name: login,
          attrs: "{}",
          seen_at: clock.now(),
        })
        .onConflict((oc) => oc.doNothing())
        .execute();
      if (membership !== null) {
        await db
          .insertInto("external_object")
          .values({
            system_id: glSystemId,
            kind: "membership",
            external_id: externalId,
            parent_external_id: "group:eng/backend",
            attrs: JSON.stringify({ level: membership }),
            seen_at: clock.now(),
          })
          .execute();
      }
      const grant = await db
        .insertInto("access_grant")
        .values({
          person_id: personId,
          entitlement_id: glEntId,
          origin: "import",
          status: "active",
          valid_from: clock.now(),
          level: "developer",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return { accountExternalId: externalId, grantId: grant.id };
    };
    const insertHolder = async (login: string) =>
      (
        await db
          .insertInto("person")
          .values({ login, full_name: `Holder ${login}`, email: `${login}@example.com` })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;

    const levelHolder = await seedGlHolder(
      "level.holder",
      await insertHolder("level.holder"),
      "maintainer",
    );
    const changedHolder = await seedGlHolder(
      "level.changed",
      await insertHolder("level.changed"),
      "maintainer",
    );
    const bareHolder = await seedGlHolder("level.bare", await insertHolder("level.bare"), null);
    const ownHolder = await seedGlHolder("level.own", adminId, "maintainer");
    clock.advanceBy(2_000);
    await runSystemReconcile(db, glSystemId, { clock, ceiling: "observe" });

    const openDrift = async (grantId: string) => {
      const row = await db
        .selectFrom("drift_event")
        .select("id")
        .where("grant_id", "=", grantId)
        .where("resolved_at", "is", null)
        .executeTakeFirstOrThrow();
      return row.id;
    };
    const accept = (driftId: string) =>
      app.handle(new Request(`http://localhost/api/drift/${driftId}/accept`, { method: "POST" }));
    const grantLevel = async (grantId: string) =>
      (
        await db
          .selectFrom("access_grant")
          .select("level")
          .where("id", "=", grantId)
          .executeTakeFirstOrThrow()
      ).level;

    // Own account: refused for the administrator, nothing changes.
    const ownRes = await accept(await openDrift(ownHolder.grantId));
    expect(ownRes.status).toBe(403);
    expect(errorEnvelopeSchema.parse(await ownRes.json()).details?.reason).toBe("own_account");
    expect(await grantLevel(ownHolder.grantId)).toBe("developer");

    // A true missing item (no membership in the system) is still refused.
    const bareRes = await accept(await openDrift(bareHolder.grantId));
    expect(bareRes.status).toBe(409);
    expect(errorEnvelopeSchema.parse(await bareRes.json()).details?.reason).toBe(
      "missing_not_acceptable",
    );

    // The membership changed after the item was detected: fail closed.
    const changedDriftId = await openDrift(changedHolder.grantId);
    await db
      .updateTable("external_object")
      .set({ attrs: JSON.stringify({ level: "reporter" }) })
      .where("system_id", "=", glSystemId)
      .where("kind", "=", "membership")
      .where("external_id", "=", changedHolder.accountExternalId)
      .execute();
    const changedRes = await accept(changedDriftId);
    expect(changedRes.status).toBe(409);
    expect(errorEnvelopeSchema.parse(await changedRes.json()).details?.reason).toBe(
      "level_changed",
    );
    expect(await grantLevel(changedHolder.grantId)).toBe("developer");

    // Another administrator accepts the external level.
    const levelDriftId = await openDrift(levelHolder.grantId);
    const okRes = await accept(levelDriftId);
    expect(okRes.status).toBe(200);
    const accepted = driftAcceptResponseSchema.parse(await okRes.json());
    expect(accepted.grantId).toBe(Number(levelHolder.grantId));
    expect(accepted.drift).toMatchObject({
      kind: "missing",
      resolution: "accepted",
      level: { actual: "maintainer", expected: "developer" },
    });
    expect(await grantLevel(levelHolder.grantId)).toBe("maintainer");
    const audit = await db
      .selectFrom("audit_event")
      .select("details")
      .where("action", "=", AUDIT_ACTION.DRIFT_RESOLVED)
      .where("object_id", "=", levelDriftId)
      .executeTakeFirstOrThrow();
    expect(audit.details).toMatchObject({ previousLevel: "developer", level: "maintainer" });
  });
});
