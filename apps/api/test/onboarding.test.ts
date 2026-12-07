import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, getConfigSecretValues, loadConfig } from "@dopusk/config";
import type { ExternalObject } from "@dopusk/connector-kit";
import {
  errorEnvelopeSchema,
  onboardingCheckResponseSchema,
  requestDetailSchema,
  taskAcceptedSchema,
} from "@dopusk/contract";
import {
  type Actor,
  AUDIT_ACTION,
  applySystemSnapshot,
  getRequestDetail,
  handleOnboardingEnsureAccountFailure,
} from "@dopusk/core";
import {
  createApiBoss,
  type DopuskDatabase,
  grantAppRolePrivileges,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { createNotifier } from "@dopusk/notify";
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
  DOPUSK_AUTH_SECRET: "api-onboarding-session-secret-32b",
  DOPUSK_OIDC_CLIENT_SECRET: "api-onboarding-oidc-secret-value",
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
      clientSecret: KC_UNUSED_IN_API_PROFILE
    reconcileCeiling: observe
notify:
  channels:
    - name: test-log
      adapter: log
  routes:
    "*": test-log
`;

function makeApiConfig(): AppConfig {
  return loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML });
}

describe("Onboarding HTTP API (/api/onboarding)", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  let app: ApiApp;
  const clock = new ManualClock("2026-08-10T09:00:00.000Z");

  const actors: Record<string, Extract<Actor, { kind: "user" }>> = {};
  let idpSystemId: string;
  let stdEnt1Id: number;
  let stdEnt2Id: number;
  let privEntId: number;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);

    const config = makeApiConfig();
    await syncTargetSystems(db, config.systems);
    idpSystemId = (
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
      const userId = `api-onb-${key}`;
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

    await seedActor("admin1", "api.onb.admin1", "Admin One", "admin");
    await seedActor("admin2", "api.onb.admin2", "Admin Two", "admin");
    await seedActor("owner1", "api.onb.owner1", "Owner One", "user");
    await seedActor("user1", "api.onb.user1", "Regular User", "user");

    const seedEnt = async (
      code: string,
      name: string,
      approvalClass: "standard" | "privileged",
      approvalsRequired: 1 | 2 | null = null,
    ) =>
      Number(
        (
          await db
            .insertInto("entitlement")
            .values({
              system_id: idpSystemId,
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

    stdEnt1Id = await seedEnt("std-one", "Standard One", "standard");
    stdEnt2Id = await seedEnt("std-two", "Standard Two", "standard");
    privEntId = await seedEnt("priv-one", "Privileged One", "privileged", 2);

    await db
      .insertInto("entitlement_owner")
      .values([
        { entitlement_id: String(stdEnt1Id), person_id: String(actors.owner1?.personId ?? 0) },
        { entitlement_id: String(stdEnt2Id), person_id: String(actors.owner1?.personId ?? 0) },
      ])
      .execute();

    boss = createApiBoss(testDb.appUrl);
    boss.on("error", () => {});
    await boss.start();

    const resolveActor = async (request: Request) => {
      const key = request.headers.get("x-test-actor");
      return key ? (actors[key] ?? null) : null;
    };

    app = createTestApp({
      config,
      db,
      clock,
      boss,
      resolveActor,
    });
  }, 120_000);

  afterAll(async () => {
    await boss?.stop().catch(() => {});
    await testDb?.stop();
  }, 60_000);

  it("runs without connector secrets and restricts onboarding routes to admins", async () => {
    const config = makeApiConfig();
    expect(config.secrets.connectors).toEqual({});
    expect(getConfigSecretValues(config)).not.toContain("KC_UNUSED_IN_API_PROFILE");

    const unauthCheck = await app.handle(new Request("http://localhost/api/onboarding/check"));
    expect(unauthCheck.status).toBe(401);

    const userCheck = await app.handle(
      new Request("http://localhost/api/onboarding/check?login=fresh", {
        headers: { "x-test-actor": "user1" },
      }),
    );
    expect(userCheck.status).toBe(403);

    const ownerCreate = await app.handle(
      new Request("http://localhost/api/onboarding", {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-actor": "owner1" },
        body: JSON.stringify({
          login: "owner.blocked",
          fullName: "Owner Blocked",
          email: "owner.blocked@example.com",
          kind: "employee",
          justification: "Should be forbidden",
          items: [{ entitlementId: stdEnt1Id, perpetual: true }],
        }),
      }),
    );
    expect(ownerCreate.status).toBe(403);

    const userRetry = await app.handle(
      new Request("http://localhost/api/onboarding/1/retry-account", {
        method: "POST",
        headers: { "x-test-actor": "user1" },
      }),
    );
    expect(userRetry.status).toBe(403);
  }, 60_000);

  it("rejects empty items and taken logins from dopusk or snapshot without creating a person", async () => {
    const emptyItemsRes = await app.handle(
      new Request("http://localhost/api/onboarding", {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-actor": "admin1" },
        body: JSON.stringify({
          login: "no.items.user",
          fullName: "No Items",
          email: "no.items@example.com",
          kind: "employee",
          justification: "Missing items",
          items: [],
        }),
      }),
    );
    expect(emptyItemsRes.status).toBe(422);
    expect(errorEnvelopeSchema.parse(await emptyItemsRes.json()).code).toBe("validation");

    const snapshotUsers: ExternalObject[] = [
      {
        kind: "account",
        externalId: "kc-existing-snap",
        name: "snap.user",
        attrs: { login: "snap.user", email: "snap.user@example.com" },
      },
    ];
    await applySystemSnapshot(db, {
      systemId: idpSystemId,
      systemCode: "keycloak",
      identitySystemCode: "keycloak",
      objects: snapshotUsers,
      membersByGroup: new Map(),
      clock,
    });

    const checkRes = await app.handle(
      new Request("http://localhost/api/onboarding/check?login=snap.user", {
        headers: { "x-test-actor": "admin1" },
      }),
    );
    expect(checkRes.status).toBe(200);
    expect(onboardingCheckResponseSchema.parse(await checkRes.json())).toEqual({
      takenInDopusk: false,
      takenInSnapshot: true,
      snapshotAt: clock.now().toISOString(),
      snapshotMissing: false,
    });

    const dupSnapRes = await app.handle(
      new Request("http://localhost/api/onboarding", {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-actor": "admin1" },
        body: JSON.stringify({
          login: "snap.user",
          fullName: "Snap User",
          email: "other.snap@example.com",
          kind: "employee",
          justification: "Duplicate in snapshot",
          items: [{ entitlementId: stdEnt1Id, perpetual: true }],
        }),
      }),
    );
    expect(dupSnapRes.status).toBe(409);
    expect(errorEnvelopeSchema.parse(await dupSnapRes.json())).toMatchObject({
      code: "conflict",
      details: { field: "login", reason: "login_taken" },
    });

    const dupDopuskRes = await app.handle(
      new Request("http://localhost/api/onboarding", {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-actor": "admin1" },
        body: JSON.stringify({
          login: "api.onb.user1",
          fullName: "Dopusk User",
          email: "other.dopusk@example.com",
          kind: "guest",
          justification: "Duplicate in dopusk",
          items: [{ entitlementId: stdEnt1Id, perpetual: true }],
        }),
      }),
    );
    expect(dupDopuskRes.status).toBe(409);

    const notCreated = await db
      .selectFrom("person")
      .select("id")
      .where("login", "in", ["no.items.user", "snap.user"])
      .execute();
    expect(notCreated).toHaveLength(0);
  }, 60_000);

  it("creates onboarding, blocks self-approval, enqueues ensure_account once on first final approval, and supports retry-account", async () => {
    const correlationId = "34343434-3434-4343-8343-343434343434";
    const createRes = await app.handle(
      new Request("http://localhost/api/onboarding", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-test-actor": "admin1",
          "x-correlation-id": correlationId,
        },
        body: JSON.stringify({
          login: "elena.new",
          fullName: "Elena New",
          email: "elena.new@example.com",
          kind: "employee",
          justification: "New developer onboarding",
          items: [
            { entitlementId: privEntId },
            { entitlementId: stdEnt1Id, perpetual: true },
            { entitlementId: stdEnt2Id, perpetual: true },
          ],
        }),
      }),
    );
    expect(createRes.status).toBe(201);
    const created = requestDetailSchema.parse(await createRes.json());
    expect(created.kind).toBe("onboarding");
    expect(created.status).toBe("pending");
    expect(created.beneficiary.status).toBe("pending");
    expect(created.accountStep).toEqual({ status: "awaiting_approval" });
    expect(created.items).toHaveLength(3);

    const auditRows = await db
      .selectFrom("audit_event")
      .select("action")
      .where("correlation_id", "=", correlationId)
      .execute();
    expect(auditRows.map((row) => row.action)).toContain(AUDIT_ACTION.PERSON_ONBOARDED);

    const privItem = created.items.find((item) => item.entitlement.id === privEntId);
    const std1Item = created.items.find((item) => item.entitlement.id === stdEnt1Id);
    const std2Item = created.items.find((item) => item.entitlement.id === stdEnt2Id);
    if (!privItem || !std1Item || !std2Item) throw new Error("Missing onboarding items");

    // Author admin1 cannot approve own onboarding items.
    const selfApproveRes = await app.handle(
      new Request(`http://localhost/api/request-items/${std1Item.id}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-actor": "admin1" },
        body: JSON.stringify({ decision: "approved" }),
      }),
    );
    expect(selfApproveRes.status).toBe(403);
    expect(errorEnvelopeSchema.parse(await selfApproveRes.json()).details).toMatchObject({
      reason: "own_request",
    });

    // Step 1 of 2 on privileged item does NOT enqueue ensure_account.
    const privStep1Res = await app.handle(
      new Request(`http://localhost/api/request-items/${privItem.id}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-actor": "admin2" },
        body: JSON.stringify({ decision: "approved" }),
      }),
    );
    expect(privStep1Res.status).toBe(200);

    const ensureBeforeFinal = await db
      .selectFrom("outbox_task")
      .select("id")
      .where("operation", "=", "ensure_account")
      .where("person_id", "=", String(created.beneficiary.id))
      .execute();
    expect(ensureBeforeFinal).toHaveLength(0);

    // Owner approves std1 -> enqueues ensure_account once.
    const std1ApproveRes = await app.handle(
      new Request(`http://localhost/api/request-items/${std1Item.id}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-actor": "owner1" },
        body: JSON.stringify({ decision: "approved" }),
      }),
    );
    expect(std1ApproveRes.status).toBe(200);

    const ensureTasks = await db
      .selectFrom("outbox_task")
      .selectAll()
      .where("operation", "=", "ensure_account")
      .where("person_id", "=", String(created.beneficiary.id))
      .execute();
    expect(ensureTasks).toHaveLength(1);
    const taskId = ensureTasks[0]?.id ?? "";

    const bossJobs = await sql<{ count: string }>`SELECT count(*)::text AS count FROM pgboss.job
      WHERE name = 'ensure_account' AND data->>'taskId' = ${taskId}`.execute(testDb.ownerDb);
    expect(bossJobs.rows[0]?.count).toBe("1");

    // Approving std2 later does NOT enqueue a second ensure_account.
    const std2ApproveRes = await app.handle(
      new Request(`http://localhost/api/request-items/${std2Item.id}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-actor": "owner1" },
        body: JSON.stringify({ decision: "approved" }),
      }),
    );
    expect(std2ApproveRes.status).toBe(200);
    expect(
      await db
        .selectFrom("outbox_task")
        .select("id")
        .where("operation", "=", "ensure_account")
        .where("person_id", "=", String(created.beneficiary.id))
        .execute(),
    ).toHaveLength(1);

    const otherSystem = await db
      .insertInto("target_system")
      .values({ code: "gitlab", name: "GitLab", connector_type: "gitlab", mark: 2 })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("outbox_task")
      .values({
        operation: "ensure_account",
        person_id: String(created.beneficiary.id),
        system_id: otherSystem.id,
        payload: { onboardingRequestId: created.id },
        idempotency_key: `ensure_account:${created.beneficiary.id}:${otherSystem.id}`,
        status: "queued",
        created_at: clock.now(),
      })
      .execute();
    const getRes = await app.handle(
      new Request(`http://localhost/api/requests/${created.id}`, {
        headers: { "x-test-actor": "admin1" },
      }),
    );
    expect(getRes.status).toBe(200);
    const detail = requestDetailSchema.parse(await getRes.json());
    expect(detail.accountStep).toEqual({ status: "creating", taskId: Number(taskId) });
    const config = makeApiConfig();
    const requestDetail = await getRequestDetail(
      db,
      actors.admin1 ?? null,
      created.id,
      config.auth.identitySystem,
    );
    expect(requestDetail.accountStep).toEqual(detail.accountStep);

    // Mark ensure_account failed via lifecycle handler and verify retry-account.
    await db
      .updateTable("outbox_task")
      .set({
        status: "failed",
        result: { kind: "permanent", code: "system_unavailable" },
        last_error: "IdP unreachable",
        finished_at: clock.now(),
      })
      .where("id", "=", taskId)
      .execute();
    const failedRow = await db
      .selectFrom("outbox_task")
      .selectAll()
      .where("id", "=", taskId)
      .executeTakeFirstOrThrow();
    const notifier = createNotifier({ boss, config });
    await db.transaction().execute((trx) =>
      handleOnboardingEnsureAccountFailure(
        trx,
        {
          id: failedRow.id,
          operation: "ensure_account",
          grantId: null,
          personId: failedRow.person_id ?? "",
          systemId: failedRow.system_id ?? "",
          entitlementId: null,
          notificationId: null,
          driftEventId: null,
          payload: failedRow.payload,
          idempotencyKey: failedRow.idempotency_key,
          status: "failed",
          attempts: 1,
          lastError: failedRow.last_error,
          result: failedRow.result,
          requestedBy: failedRow.requested_by,
          createdAt: failedRow.created_at,
          finishedAt: failedRow.finished_at,
        },
        { kind: "retryable", message: "IdP unreachable", code: "system_unavailable" },
        { config, notify: (t, e) => notifier.notify(t, e) },
        { clock },
      ),
    );

    const retryRes = await app.handle(
      new Request(`http://localhost/api/onboarding/${created.id}/retry-account`, {
        method: "POST",
        headers: { "x-test-actor": "admin1" },
      }),
    );
    expect(retryRes.status).toBe(202);
    const retryBody = taskAcceptedSchema.parse(await retryRes.json());
    expect(retryBody.taskId).toBeGreaterThan(Number(taskId));
  }, 60_000);

  it("rejecting all onboarding items creates no account and leaves person pending", async () => {
    const createRes = await app.handle(
      new Request("http://localhost/api/onboarding", {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-actor": "admin1" },
        body: JSON.stringify({
          login: "rejected.hire",
          fullName: "Rejected Hire",
          email: "rejected.hire@example.com",
          kind: "guest",
          justification: "Short term contractor",
          items: [
            { entitlementId: stdEnt1Id, perpetual: true },
            { entitlementId: stdEnt2Id, perpetual: true },
          ],
        }),
      }),
    );
    expect(createRes.status).toBe(201);
    const created = requestDetailSchema.parse(await createRes.json());

    for (const item of created.items) {
      const decRes = await app.handle(
        new Request(`http://localhost/api/request-items/${item.id}/decision`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-test-actor": "owner1" },
          body: JSON.stringify({
            decision: "rejected",
            comment: "Offer was withdrawn before start",
          }),
        }),
      );
      expect(decRes.status).toBe(200);
    }

    const getRes = await app.handle(
      new Request(`http://localhost/api/requests/${created.id}`, {
        headers: { "x-test-actor": "admin1" },
      }),
    );
    expect(getRes.status).toBe(200);
    const detail = requestDetailSchema.parse(await getRes.json());
    expect(detail.status).toBe("rejected");
    expect(detail.beneficiary.status).toBe("pending");
    expect(detail.accountStep).toEqual({ status: "awaiting_approval" });

    const ensureTasks = await db
      .selectFrom("outbox_task")
      .select("id")
      .where("operation", "=", "ensure_account")
      .where("person_id", "=", String(created.beneficiary.id))
      .execute();
    expect(ensureTasks).toHaveLength(0);

    const accounts = await db
      .selectFrom("external_account")
      .select("id")
      .where("person_id", "=", String(created.beneficiary.id))
      .execute();
    expect(accounts).toHaveLength(0);
  }, 60_000);
});
