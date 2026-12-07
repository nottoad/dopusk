import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { errorEnvelopeSchema, personSummarySchema, requestDetailSchema } from "@dopusk/contract";
import {
  type Actor,
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  audit,
  getSettingsState,
  updateAdminSettings,
} from "@dopusk/core";
import {
  createApiBoss,
  type DopuskDatabase,
  grantAppRolePrivileges,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import type { ApiApp } from "../src/index";
import { createTimelineHandlers } from "../src/timeline";
import { createTestApp } from "./app";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "api-timeline-session-secret-32-bytes",
  DOPUSK_OIDC_CLIENT_SECRET: "api-timeline-oidc-secret-value",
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
      clientSecret: KC_TIMELINE_TEST_SECRET
    reconcileCeiling: enforce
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

describe("Timeline HTTP API (GET /api/requests/:id)", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  let app: ApiApp;
  const clock = new ManualClock("2026-07-16T09:00:00.000Z");

  const actors: Record<string, Extract<Actor, { kind: "user" }>> = {};
  let stdEntId: number;
  let privEnt2Id: number;
  let systemId: string;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);

    const config = makeTestConfig();
    await syncTargetSystems(db, config.systems);
    systemId = (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "keycloak")
        .executeTakeFirstOrThrow()
    ).id;

    const seedActor = async (
      key: string,
      login: string,
      fullName: string,
      role: "admin" | "user",
    ) => {
      const person = await db
        .insertInto("person")
        .values({
          login,
          full_name: fullName,
          email: `${login}@example.com`,
          kind: "employee",
          status: "active",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const userId = `api-tl-${key}`;
      await db
        .insertInto("auth_user")
        .values({
          id: userId,
          name: fullName,
          email: `${login}@example.com`,
          role,
          person_id: person.id,
          locale: "en",
        })
        .execute();
      actors[key] = {
        kind: "user",
        userId,
        personId: Number(person.id),
        login,
        role,
        locale: "en",
      };
    };

    await seedActor("admin1", "api.tl.admin1", "Elena Admin", "admin");
    await seedActor("admin2", "api.tl.admin2", "Oleg Admin", "admin");
    await seedActor("owner1", "api.tl.owner1", "Dmitry Owner", "user");
    await seedActor("user1", "api.tl.user1", "Anna User", "user");
    await seedActor("user2", "api.tl.user2", "Roman User", "user");
    await seedActor("outsider", "api.tl.outsider", "Ivan Outsider", "user");

    const seedEnt = async (
      code: string,
      name: string,
      approvalClass: "standard" | "privileged" = "standard",
      approvalsRequired: 1 | 2 | null = null,
    ) =>
      Number(
        (
          await db
            .insertInto("entitlement")
            .values({
              system_id: systemId,
              code,
              name,
              external_ref: JSON.stringify({ object: `/${code}` }),
              approval_class: approvalClass,
              approvals_required: approvalsRequired,
              is_requestable: true,
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id,
      );

    stdEntId = await seedEnt("grafana-edit", "Grafana Editor");
    privEnt2Id = await seedEnt("kc-admin", "Keycloak Admin", "privileged", 2);

    await db
      .insertInto("entitlement_owner")
      .values({ entitlement_id: String(stdEntId), person_id: String(actors.owner1?.personId ?? 0) })
      .execute();

    boss = createApiBoss(testDb.appUrl);
    const resolveActor = async (request: Request): Promise<Actor | null> =>
      actors[request.headers.get("x-test-actor") ?? ""] ?? null;

    app = createTestApp({
      config,
      db,
      clock,
      boss,
      resolveActor,
      handlers: createTimelineHandlers({
        db,
        config,
        clock,
        resolveRequestActor: resolveActor,
      }),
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

  it("returns timeline with current step, approver pools, two-step approvals, failure reason, retry, and cancel reason", async () => {
    expect((await call("GET", "/api/requests/1")).status).toBe(401);
    expect((await call("GET", "/api/requests/999999", "user1")).status).toBe(404);

    // Create a 2-item request via POST /api/requests
    const createdRes = await call("POST", "/api/requests", "user1", {
      beneficiaryId: actors.user2?.personId,
      justification: "Timeline HTTP flow",
      items: [{ entitlementId: stdEntId, perpetual: true }, { entitlementId: privEnt2Id }],
    });
    expect(createdRes.status).toBe(201);
    const created = requestDetailSchema.parse(createdRes.body);
    const stdItemId = created.items.find((i) => i.entitlement.id === stdEntId)?.id ?? 0;
    const privItemId = created.items.find((i) => i.entitlement.id === privEnt2Id)?.id ?? 0;

    // Initial GET /api/requests/:id as owner1: stdItem shows owners_or_admins pool + canDecide=true, privItem shows admins pool + canDecide=false
    const get1 = await call("GET", `/api/requests/${created.id}`, "owner1");
    expect(get1.status).toBe(200);
    const d1 = requestDetailSchema.parse(get1.body);
    const d1Std = d1.items.find((i) => i.id === stdItemId);
    const d1Priv = d1.items.find((i) => i.id === privItemId);
    expect(d1Std?.canDecide).toBe(true);
    expect(d1Std?.currentStep).toBe(1);
    expect(d1Std?.currentApprovers?.kind).toBe("owners_or_admins");
    expect(d1Std?.timeline.map((s) => s.stage)).toEqual(["submitted", "awaiting_approval"]);
    expect(d1Priv?.canDecide).toBe(false);
    expect(d1Priv?.stepsTotal).toBe(2);

    // Approve step 1 of privItem as admin1 -> GET /api/requests/:id shows step 1 approved + awaiting step 2
    clock.advanceBy(60_000);
    const step1Res = await call("POST", `/api/request-items/${privItemId}/decision`, "admin1", {
      decision: "approved",
      comment: "Step 1 looks good",
    });
    expect(step1Res.status).toBe(200);

    const get2 = await call("GET", `/api/requests/${created.id}`, "admin2");
    expect(get2.status).toBe(200);
    const d2 = requestDetailSchema.parse(get2.body);
    const d2Priv = d2.items.find((i) => i.id === privItemId);
    expect(d2Priv?.canDecide).toBe(true);
    expect(d2Priv?.currentStep).toBe(2);
    expect(d2Priv?.timeline.map((s) => s.stage)).toEqual([
      "submitted",
      "approved",
      "awaiting_approval",
    ]);
    expect(d2Priv?.timeline[1]).not.toHaveProperty("role");
    expect(d2Priv?.timeline[1]).not.toHaveProperty("escalation");

    // Approve stdItem -> grant created in pending -> mark failed with technical text -> verify clean reason code -> retry -> provisioning
    clock.advanceBy(60_000);
    expect(
      (
        await call("POST", `/api/request-items/${stdItemId}/decision`, "owner1", {
          decision: "approved",
        })
      ).status,
    ).toBe(200);

    const grant = await db
      .selectFrom("access_grant")
      .selectAll()
      .where("request_item_id", "=", String(stdItemId))
      .executeTakeFirstOrThrow();

    const failAt = new Date(clock.now().getTime() + 30_000);
    const TECHNICAL_MSG = "Keycloak REST 502 Bad Gateway secret-free trace";
    await db
      .updateTable("outbox_task")
      .set({
        status: "failed",
        last_error: TECHNICAL_MSG,
        result: { kind: "permanent", code: "system_unavailable" },
        finished_at: failAt,
      })
      .where("grant_id", "=", grant.id)
      .where("operation", "=", "sync_grant")
      .execute();
    await db
      .updateTable("access_grant")
      .set({ status: "failed" })
      .where("id", "=", grant.id)
      .execute();
    await db
      .updateTable("request_item")
      .set({ status: "failed" })
      .where("id", "=", String(stdItemId))
      .execute();
    await db.transaction().execute(async (trx) => {
      await audit(
        trx,
        { kind: "system", login: "sync_grant" },
        {
          action: AUDIT_ACTION.GRANT_FAILED,
          objectType: AUDIT_OBJECT_TYPE.ACCESS_GRANT,
          objectId: Number(grant.id),
          details: { requestId: created.id, reason: "system_unavailable" },
        },
        { clock: new ManualClock(failAt.toISOString()) },
      );
    });

    const getFailed = await call("GET", `/api/requests/${created.id}`, "user1");
    expect(getFailed.status).toBe(200);
    expect(JSON.stringify(getFailed.body)).not.toContain(TECHNICAL_MSG);
    const dFailed = requestDetailSchema.parse(getFailed.body);
    const failedStd = dFailed.items.find((i) => i.id === stdItemId);
    expect(failedStd?.grantId).toBe(Number(grant.id));
    expect(failedStd?.timeline.map((s) => s.stage)).toEqual([
      "submitted",
      "approved",
      "provisioning",
      "failed",
    ]);
    expect(failedStd?.timeline[3]).toMatchObject({
      stage: "failed",
      reason: "system_unavailable",
    });

    // Retry puts it back to provisioning
    const retryAt = new Date(failAt.getTime() + 60_000);
    await db
      .updateTable("access_grant")
      .set({ status: "pending" })
      .where("id", "=", grant.id)
      .execute();
    await db
      .updateTable("request_item")
      .set({ status: "approved" })
      .where("id", "=", String(stdItemId))
      .execute();
    await db
      .insertInto("outbox_task")
      .values({
        operation: "sync_grant",
        grant_id: grant.id,
        idempotency_key: `sync_grant:${grant.id}:pending:perpetual`,
        status: "queued",
        attempts: 2,
        last_error: TECHNICAL_MSG,
        result: { kind: "retryable", code: "account_missing" },
        created_at: retryAt,
      })
      .execute();

    const getRetried = await call("GET", `/api/requests/${created.id}`, "user1");
    expect(getRetried.status).toBe(200);
    expect(JSON.stringify(getRetried.body)).not.toContain(TECHNICAL_MSG);
    const dRetried = requestDetailSchema.parse(getRetried.body);
    const retriedStd = dRetried.items.find((i) => i.id === stdItemId);
    expect(retriedStd?.timeline.map((s) => s.stage)).toEqual([
      "submitted",
      "approved",
      "provisioning",
    ]);
    expect(retriedStd?.timeline[2]).toMatchObject({
      stage: "provisioning",
      at: retryAt.toISOString(),
      attempts: 2,
      reason: "account_missing",
    });
  });

  it("enforces requestVisibility=participants and preserves cancelled reason and comment via HTTP", async () => {
    const reqRes = await call("POST", "/api/requests", "user1", {
      justification: "Cancel and visibility check",
      items: [{ entitlementId: stdEntId, perpetual: true }],
    });
    expect(reqRes.status).toBe(201);
    const req = requestDetailSchema.parse(reqRes.body);
    const itemId = req.items[0]?.id ?? 0;

    expect(
      (
        await call("POST", `/api/request-items/${itemId}/cancel`, "user1", {
          comment: "Ordered by mistake",
        })
      ).status,
    ).toBe(200);

    const initial = await getSettingsState(db);
    let rev = (
      await updateAdminSettings(
        db,
        actors.admin1 ?? null,
        { settings: { requestVisibility: "participants" }, revision: initial.revision },
        { clock },
      )
    ).revision;

    try {
      const hidden = await call("GET", `/api/requests/${req.id}`, "outsider");
      expect(hidden.status).toBe(403);
      expect(errorEnvelopeSchema.parse(hidden.body).details).toMatchObject({
        reason: "visibility",
      });

      const visible = await call("GET", `/api/requests/${req.id}`, "user1");
      expect(visible.status).toBe(200);
      const parsed = requestDetailSchema.parse(visible.body);
      expect(parsed.items[0]?.timeline).toEqual([
        {
          stage: "submitted",
          at: parsed.createdAt,
          actor: personSummarySchema.parse(parsed.author),
        },
        {
          stage: "cancelled",
          at: expect.any(String),
          reason: "author_cancelled",
          comment: "Ordered by mistake",
        },
      ]);
    } finally {
      rev = (
        await updateAdminSettings(
          db,
          actors.admin1 ?? null,
          { settings: { requestVisibility: initial.settings.requestVisibility }, revision: rev },
          { clock },
        )
      ).revision;
    }
  });

  it.each(["rejected", "approved"] as const)(
    "shows historical escalation on the %s decision after the approval mode changes",
    async (decision) => {
      const initial = await getSettingsState(db);
      const updated = await updateAdminSettings(
        db,
        actors.admin1 ?? null,
        { settings: { approvals: { standardMode: "owner_only" } }, revision: initial.revision },
        { clock },
      );
      let revision = updated.revision;

      try {
        const created = await call("POST", "/api/requests", "owner1", {
          justification: "Access owned by the recipient",
          items: [{ entitlementId: stdEntId, perpetual: true }],
        });
        expect(created.status).toBe(201);
        const request = requestDetailSchema.parse(created.body);
        const itemId = request.items[0]?.id;
        const resolved = await call("POST", `/api/request-items/${itemId}/decision`, "admin1", {
          decision,
          comment: "Reviewed the request",
        });
        expect(resolved.status).toBe(200);

        revision = (
          await updateAdminSettings(
            db,
            actors.admin1 ?? null,
            { settings: { approvals: { standardMode: "owner_or_admin" } }, revision },
            { clock },
          )
        ).revision;
        const response = await call("GET", `/api/requests/${request.id}`, "owner1");
        expect(response.status).toBe(200);
        const { items } = requestDetailSchema.parse(response.body);
        expect(items[0]?.timeline[1]).toMatchObject({
          stage: decision,
          step: 1,
          escalation: "no_other_owner",
        });
        expect(items[0]?.timeline[1]).not.toHaveProperty("role");
      } finally {
        await updateAdminSettings(
          db,
          actors.admin1 ?? null,
          {
            settings: { approvals: { standardMode: initial.settings.approvals.standardMode } },
            revision,
          },
          { clock },
        );
      }
    },
  );
});
