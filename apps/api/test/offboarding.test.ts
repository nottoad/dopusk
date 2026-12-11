import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import {
  errorEnvelopeSchema,
  offboardingPlanSchema,
  offboardRetryResponseSchema,
  personCardSchema,
  requestDetailSchema,
} from "@dopusk/contract";
import { type Actor, checkSessionAllowed, evaluateOidcSignIn } from "@dopusk/core";
import {
  createApiBoss,
  type DopuskDatabase,
  grantAppRolePrivileges,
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
  DOPUSK_AUTH_SECRET: "api-offboard-session-secret-32b",
  DOPUSK_OIDC_CLIENT_SECRET: "api-offboard-oidc-secret-value",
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
      clientSecret: KC_OFFBOARD_TEST_SECRET
    reconcileCeiling: observe
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://git.example.com
    secrets:
      tokenEnv: GL_OFFBOARD_TEST_TOKEN
    reconcileCeiling: observe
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

describe("Offboarding HTTP API (/api/people/:id/offboard, /retry, GET /api/people/:id)", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  let app: ApiApp;
  const clock = new ManualClock("2026-10-15T10:00:00.000Z");

  type ActorKey = "admin" | "secondAdmin" | "thirdAdmin" | "regular" | "target";
  let currentActorKey: ActorKey = "admin";
  const actors = {} as Record<ActorKey, Actor>;
  const personIds = {} as Record<ActorKey, number>;
  const userIds = {} as Record<ActorKey, string>;

  let kcSystemId: string;
  let glSystemId: string;
  let kcEntId: string;
  let glEntId: string;

  async function callApi(
    method: string,
    path: string,
    asActor: ActorKey,
    body?: unknown,
  ): Promise<Response> {
    currentActorKey = asActor;
    return app.handle(
      new Request(`http://localhost${path}`, {
        method,
        ...(body !== undefined
          ? {
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }
          : {}),
      }),
    );
  }

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);

    const config = makeTestConfig();
    await syncTargetSystems(db, config.systems);
    kcSystemId = (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "keycloak")
        .executeTakeFirstOrThrow()
    ).id;
    glSystemId = (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "gitlab")
        .executeTakeFirstOrThrow()
    ).id;

    kcEntId = (
      await db
        .insertInto("entitlement")
        .values({
          system_id: kcSystemId,
          code: "kc-ops",
          name: "Keycloak Ops",
          external_ref: { object: "/ops" },
          approval_class: "standard",
          term_policy: "perpetual",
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
          code: "gl-app",
          name: "GitLab App",
          external_ref: { object: "group:app", level: "developer" },
          approval_class: "standard",
          term_policy: "perpetual",
          reconcile_mode: "observe",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    const seedUser = async (
      key: ActorKey,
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
      const userId = `api-${key}`;
      await db
        .insertInto("auth_user")
        .values({
          id: userId,
          name: fullName,
          email: `${login}@example.com`,
          email_verified: true,
          role,
          banned: false,
          person_id: person.id,
          locale: "en",
        })
        .execute();
      personIds[key] = Number(person.id);
      userIds[key] = userId;
      actors[key] = {
        kind: "user",
        userId,
        personId: Number(person.id),
        login,
        role,
        locale: "en",
      };
    };

    await seedUser("admin", "off.admin", "Off Admin", "admin");
    await seedUser("secondAdmin", "off.admin2", "Off Admin Two", "admin");
    await seedUser("thirdAdmin", "off.admin3", "Off Admin Three", "admin");
    await seedUser("regular", "off.regular", "Off Regular", "user");
    await seedUser("target", "off.target", "Off Target", "user");

    boss = createApiBoss(testDb.url);
    app = createTestApp({
      config,
      db,
      clock,
      boss,
      // Simulate session check like createAuthSessionResolver so immediate session invalidation is verified via HTTP.
      resolveActor: async () => {
        const actor = actors[currentActorKey];
        if (actor.kind !== "user") return null;
        const allowed = await checkSessionAllowed(db, actor.userId, clock);
        if (!allowed.ok) return null;
        const activeSession = await db
          .selectFrom("auth_session")
          .select("id")
          .where("user_id", "=", actor.userId)
          .executeTakeFirst();
        if (currentActorKey === "target" && !activeSession) return null;
        return actor;
      },
    });
  }, 60_000);

  afterAll(async () => {
    await app.stop().catch(() => {});
    await testDb.stop();
  });

  it("blocks self-offboarding and non-admins on offboard and retry", async () => {
    const nonAdminRes = await callApi(
      "POST",
      `/api/people/${personIds.target}/offboard`,
      "regular",
      { justification: "No permission" },
    );
    expect(nonAdminRes.status).toBe(403);
    expect(errorEnvelopeSchema.parse(await nonAdminRes.json()).code).toBe("forbidden");

    const selfRes = await callApi("POST", `/api/people/${personIds.admin}/offboard`, "admin", {
      justification: "Self",
    });
    expect(selfRes.status).toBe(403);
    expect(errorEnvelopeSchema.parse(await selfRes.json())).toMatchObject({
      code: "forbidden",
      details: { reason: "own_account" },
    });

    const retryForbidden = await callApi(
      "POST",
      `/api/people/${personIds.target}/offboard/retry`,
      "regular",
    );
    expect(retryForbidden.status).toBe(403);
    expect(errorEnvelopeSchema.parse(await retryForbidden.json()).code).toBe("forbidden");
  });

  it("invalidates target session and sign-in immediately, returns OffboardingProgress on GET /api/people/:id, prevents duplicate jobs on repeat, and supports retry", async () => {
    // Seed an active session, external accounts, and grants for target.
    await db
      .insertInto("auth_session")
      .values({
        id: "target-sess-1",
        user_id: userIds.target,
        token: "target-tok-1",
        expires_at: new Date(clock.now().getTime() + 3_600_000),
      })
      .execute();

    await db
      .insertInto("external_account")
      .values([
        {
          system_id: kcSystemId,
          external_id: "kc-target",
          login: "off.target",
          person_id: String(personIds.target),
        },
        {
          system_id: glSystemId,
          external_id: "gl-target",
          login: "off.target",
          person_id: String(personIds.target),
        },
      ])
      .execute();

    const kcGrant = await db
      .insertInto("access_grant")
      .values({
        person_id: String(personIds.target),
        entitlement_id: kcEntId,
        origin: "import",
        status: "active",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const glGrant = await db
      .insertInto("access_grant")
      .values({
        person_id: String(personIds.target),
        entitlement_id: glEntId,
        origin: "import",
        status: "active",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    // Before offboarding, target can access /api/me.
    const meBefore = await callApi("GET", "/api/me", "target");
    expect(meBefore.status).toBe(200);

    // Offboard target.
    const offboardRes = await callApi("POST", `/api/people/${personIds.target}/offboard`, "admin", {
      justification: "Leaving company",
    });
    expect(offboardRes.status).toBe(201);
    const detail = requestDetailSchema.parse(await offboardRes.json());
    expect(detail.kind).toBe("offboarding");
    expect(detail.status).toBe("in_progress");

    // Immediately before any worker job runs: target's session stops working and new sign-in is rejected.
    const meAfter = await callApi("GET", "/api/me", "target");
    expect(meAfter.status).toBe(401);

    const signInDecision = await evaluateOidcSignIn(db, {
      action: "sign-in",
      userId: userIds.target,
      sub: "kc-target",
      email: "off.target@example.com",
      emailVerified: true,
      identitySystem: "keycloak",
      clock,
    });
    expect(signInDecision.allowed).toBe(false);

    // GET /api/people/:id returns offboarding progress for admin, not for regular user.
    const adminCardRes = await callApi("GET", `/api/people/${personIds.target}`, "admin");
    expect(adminCardRes.status).toBe(200);
    const adminCard = personCardSchema.parse(await adminCardRes.json());
    expect(adminCard.offboarding).toBeDefined();
    expect(adminCard.offboarding?.status).toBe("in_progress");
    expect(adminCard.offboarding?.accounts).toHaveLength(2);
    expect(adminCard.offboarding?.accounts.every((a) => a.status === "queued")).toBe(true);
    expect(adminCard.offboarding?.grants).toHaveLength(2);
    expect(adminCard.offboarding?.grants.every((g) => g.status === "revoking")).toBe(true);

    const regularCardRes = await callApi("GET", `/api/people/${personIds.target}`, "regular");
    expect(regularCardRes.status).toBe(200);
    const regularCard = personCardSchema.parse(await regularCardRes.json());
    expect(regularCard.offboarding).toBeUndefined();

    // Re-calling offboard returns 409 and creates no new jobs.
    const tasksBeforeRepeat = await db
      .selectFrom("outbox_task")
      .select((eb) => eb.fn.count<string>("id").as("cnt"))
      .executeTakeFirstOrThrow();
    const repeatRes = await callApi("POST", `/api/people/${personIds.target}/offboard`, "admin", {
      justification: "Repeat",
    });
    expect(repeatRes.status).toBe(409);
    const tasksAfterRepeat = await db
      .selectFrom("outbox_task")
      .select((eb) => eb.fn.count<string>("id").as("cnt"))
      .executeTakeFirstOrThrow();
    expect(tasksAfterRepeat.cnt).toBe(tasksBeforeRepeat.cnt);

    // Simulate one account disable and one grant revoke failing, and the others succeeding.
    await db
      .updateTable("external_account")
      .set({ disabled_at: clock.now() })
      .where("person_id", "=", String(personIds.target))
      .where("system_id", "=", kcSystemId)
      .execute();
    await db
      .updateTable("outbox_task")
      .set({ status: "done", finished_at: clock.now() })
      .where("operation", "=", "disable_account")
      .where("person_id", "=", String(personIds.target))
      .where("system_id", "=", kcSystemId)
      .execute();
    await db
      .updateTable("outbox_task")
      .set({
        status: "failed",
        last_error: "GitLab down",
        result: { kind: "retryable", code: "system_unavailable" },
        finished_at: clock.now(),
      })
      .where("operation", "=", "disable_account")
      .where("person_id", "=", String(personIds.target))
      .where("system_id", "=", glSystemId)
      .execute();

    await db
      .updateTable("access_grant")
      .set({ status: "revoked", revoked_at: clock.now() })
      .where("id", "=", kcGrant.id)
      .execute();
    await db
      .updateTable("outbox_task")
      .set({ status: "done", finished_at: clock.now() })
      .where("operation", "=", "sync_grant")
      .where("grant_id", "=", kcGrant.id)
      .execute();
    await db
      .updateTable("outbox_task")
      .set({
        status: "failed",
        last_error: "GitLab down",
        result: { kind: "retryable", code: "system_unavailable" },
        finished_at: clock.now(),
      })
      .where("operation", "=", "sync_grant")
      .where("grant_id", "=", glGrant.id)
      .execute();
    await db
      .updateTable("request")
      .set({ status: "failed" })
      .where("id", "=", String(detail.id))
      .execute();

    const failedCardRes = await callApi("GET", `/api/people/${personIds.target}`, "admin");
    expect(failedCardRes.status).toBe(200);
    const failedCard = personCardSchema.parse(await failedCardRes.json());
    expect(failedCard.offboarding?.status).toBe("failed");
    expect(failedCard.offboarding?.accounts.find((a) => a.system.code === "gitlab")).toMatchObject({
      status: "failed",
      error: "system_unavailable",
    });
    expect(
      failedCard.offboarding?.grants.find((g) => g.grantId === Number(glGrant.id)),
    ).toMatchObject({
      status: "failed",
      error: "system_unavailable",
    });

    // Retry failed tasks via HTTP.
    const retryRes = await callApi(
      "POST",
      `/api/people/${personIds.target}/offboard/retry`,
      "admin",
    );
    expect(retryRes.status).toBe(202);
    const retryBody = offboardRetryResponseSchema.parse(await retryRes.json());
    expect(retryBody.tasks).toHaveLength(2);

    const retriedCardRes = await callApi("GET", `/api/people/${personIds.target}`, "admin");
    const retriedCard = personCardSchema.parse(await retriedCardRes.json());
    expect(retriedCard.offboarding?.status).toBe("in_progress");
    expect(retriedCard.offboarding?.accounts.find((a) => a.system.code === "gitlab")?.status).toBe(
      "queued",
    );
    expect(
      retriedCard.offboarding?.grants.find((g) => g.grantId === Number(glGrant.id))?.status,
    ).toBe("revoking");
  });

  it("exposes ownedSystems on GET /api/people/:id and atomically transfers ownership via POST /api/people/:id/offboard", async () => {
    const owner = await db
      .insertInto("person")
      .values({
        login: "off.owner",
        full_name: "Off Owner",
        email: "off.owner@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const successor = await db
      .insertInto("person")
      .values({
        login: "off.successor",
        full_name: "Off Successor",
        email: "off.successor@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const disabledRecipient = await db
      .insertInto("person")
      .values({
        login: "off.disabled.rec",
        full_name: "Off Disabled Rec",
        email: "off.disabled.rec@example.com",
        kind: "employee",
        status: "disabled",
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("system_owner")
      .values({ system_id: kcSystemId, person_id: owner.id })
      .execute();
    await db
      .insertInto("entitlement_owner")
      .values({ entitlement_id: glEntId, person_id: owner.id })
      .execute();

    // GET /api/people/:id includes ownedSystems
    const ownerCardRes = await callApi("GET", `/api/people/${owner.id}`, "admin");
    expect(ownerCardRes.status).toBe(200);
    const ownerCard = personCardSchema.parse(await ownerCardRes.json());
    expect(ownerCard.ownedSystems?.map((s) => s.code)).toEqual(["keycloak"]);
    expect(ownerCard.owns.filter((o) => !o.inherited).map((o) => o.id)).toEqual([Number(glEntId)]);

    // Rejects duplicate systemCode via contract schema validation
    const dupRes = await callApi("POST", `/api/people/${owner.id}/offboard`, "admin", {
      justification: "Duplicate check",
      ownershipTransfer: {
        systems: [
          { systemCode: "keycloak", toPersonId: Number(successor.id) },
          { systemCode: "keycloak", toPersonId: Number(successor.id) },
        ],
      },
    });
    expect(dupRes.status).toBe(422);

    // Rejects disabled recipient with 409 conflict
    const disabledRecRes = await callApi("POST", `/api/people/${owner.id}/offboard`, "admin", {
      justification: "Disabled recipient",
      ownershipTransfer: {
        defaultToPersonId: Number(disabledRecipient.id),
      },
    });
    expect(disabledRecRes.status).toBe(409);
    expect(errorEnvelopeSchema.parse(await disabledRecRes.json())).toMatchObject({
      code: "conflict",
      details: { reason: "person_disabled" },
    });

    // Rejects self recipient with 422 validation
    const selfRecRes = await callApi("POST", `/api/people/${owner.id}/offboard`, "admin", {
      justification: "Self recipient",
      ownershipTransfer: {
        defaultToPersonId: Number(owner.id),
      },
    });
    expect(selfRecRes.status).toBe(422);

    // Succeeds with explicit system + entitlement handoff
    const okRes = await callApi("POST", `/api/people/${owner.id}/offboard`, "admin", {
      justification: "Planned departure with handoff",
      ownershipTransfer: {
        systems: [{ systemCode: "keycloak", toPersonId: Number(successor.id) }],
        entitlements: [{ entitlementId: Number(glEntId), toPersonId: Number(successor.id) }],
      },
    });
    expect(okRes.status).toBe(201);
    const detail = requestDetailSchema.parse(await okRes.json());
    expect(detail.kind).toBe("offboarding");
    expect(detail.status).toBe("completed");

    // Verify GET /api/people/:id reflects transfer on both cards
    const ownerCardAfter = personCardSchema.parse(
      await (await callApi("GET", `/api/people/${owner.id}`, "admin")).json(),
    );
    expect(ownerCardAfter.ownedSystems).toEqual([]);
    expect(ownerCardAfter.owns).toEqual([]);

    const successorCardAfter = personCardSchema.parse(
      await (await callApi("GET", `/api/people/${successor.id}`, "admin")).json(),
    );
    expect(successorCardAfter.ownedSystems?.map((s) => s.code)).toEqual(["keycloak"]);
    expect(successorCardAfter.owns.some((o) => o.id === Number(glEntId) && !o.inherited)).toBe(
      true,
    );

    const auditEvent = await db
      .selectFrom("audit_event")
      .select("details")
      .where("action", "=", "person.offboarded")
      .where("object_id", "=", owner.id)
      .executeTakeFirstOrThrow();
    const details = auditEvent.details as Record<string, unknown>;
    expect(details.ownerlessEntitlementIds).toEqual([]);
    expect(details.transferredSystemOwnerships).toEqual([
      expect.objectContaining({
        systemCode: "keycloak",
        toPersonId: Number(successor.id),
        toPersonLogin: "off.successor",
      }),
    ]);
    expect(details.transferredEntitlementOwnerships).toEqual([
      expect.objectContaining({
        entitlementId: Number(glEntId),
        toPersonId: Number(successor.id),
        toPersonLogin: "off.successor",
      }),
    ]);
  });

  describe("approval and scheduled date", () => {
    let leaverSeq = 0;

    async function newLeaver(): Promise<number> {
      leaverSeq += 1;
      const person = await db
        .insertInto("person")
        .values({
          login: `off.plan.${leaverSeq}`,
          full_name: `Plan Leaver ${leaverSeq}`,
          email: `off.plan.${leaverSeq}@example.com`,
          kind: "employee",
          status: "active",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return Number(person.id);
    }

    async function setApproval(enabled: boolean): Promise<void> {
      const value = JSON.stringify(enabled);
      await db
        .insertInto("setting")
        .values({ key: "offboardingRequiresApproval", value, revision: 1, updated_at: clock.now() })
        .onConflict((oc) => oc.column("key").doUpdateSet({ value }))
        .execute();
    }

    const statusOf = async (id: number) =>
      (
        await db
          .selectFrom("person")
          .select("status")
          .where("id", "=", String(id))
          .executeTakeFirstOrThrow()
      ).status;

    it("answers 202 with a plan, shows it on the card and needs a second admin to approve", async () => {
      await setApproval(true);
      const id = await newLeaver();

      const created = await callApi("POST", `/api/people/${id}/offboard`, "admin", {
        justification: "Contract ended",
      });
      expect(created.status).toBe(202);
      const createdPlan = offboardingPlanSchema.parse(await created.json());
      expect(createdPlan).toMatchObject({
        status: "pending_approval",
        personId: id,
        initiatedBy: { id: personIds.admin },
      });
      expect(await statusOf(id)).toBe("active");

      const card = personCardSchema.parse(
        await (await callApi("GET", `/api/people/${id}`, "secondAdmin")).json(),
      );
      expect(card.offboardingPlan).toMatchObject({ status: "pending_approval" });

      const body = {
        planId: createdPlan.id,
        effectiveAt: createdPlan.effectiveAt ?? null,
        ownershipTransfer: createdPlan.ownershipTransfer ?? null,
      };
      const self = await callApi("POST", `/api/people/${id}/offboard/approve`, "admin", body);
      expect(self.status).toBe(403);
      expect(errorEnvelopeSchema.parse(await self.json())).toMatchObject({
        code: "forbidden",
        details: { reason: "own_request" },
      });
      const regular = await callApi("POST", `/api/people/${id}/offboard/approve`, "regular", body);
      expect(regular.status).toBe(403);

      const approved = await callApi(
        "POST",
        `/api/people/${id}/offboard/approve`,
        "secondAdmin",
        body,
      );
      expect(approved.status).toBe(200);
      expect(offboardingPlanSchema.parse(await approved.json())).toMatchObject({
        status: "completed",
        approvedBy: { id: personIds.secondAdmin },
      });
      expect(await statusOf(id)).toBe("disabled");
    });

    it("refuses an extra approval version field without changing the plan, audit or jobs", async () => {
      await setApproval(true);
      const id = await newLeaver();
      const effectiveAt = new Date(clock.now().getTime() + 3 * 24 * 60 * 60_000).toISOString();
      const created = await callApi("POST", `/api/people/${id}/offboard`, "admin", {
        justification: "Contract ends",
        effectiveAt,
      });
      expect(created.status).toBe(202);
      const plan = offboardingPlanSchema.parse(await created.json());
      const snapshot = async () => ({
        plan: await db
          .selectFrom("offboarding_plan")
          .selectAll()
          .where("id", "=", String(plan.id))
          .executeTakeFirstOrThrow(),
        audit: await db
          .selectFrom("audit_event")
          .selectAll()
          .where("object_type", "=", "person")
          .where("object_id", "=", String(id))
          .orderBy("id")
          .execute(),
        jobs: (
          await sql`SELECT id FROM pgboss.job WHERE data->>'planId' = ${String(plan.id)} ORDER BY id`.execute(
            db,
          )
        ).rows,
        tasks: await db
          .selectFrom("outbox_task")
          .selectAll()
          .where("person_id", "=", String(id))
          .execute(),
      });
      const before = await snapshot();
      expect(before.plan.status).toBe("pending_approval");
      expect(before.jobs).toEqual([]);
      expect(before.tasks).toEqual([]);

      const body = { planId: plan.id, effectiveAt, ownershipTransfer: null };
      const refused = await callApi("POST", `/api/people/${id}/offboard/approve`, "secondAdmin", {
        ...body,
        version: "obsolete",
      });
      expect(refused.status).toBe(422);
      expect(errorEnvelopeSchema.parse(await refused.json()).code).toBe("validation");
      expect(await snapshot()).toEqual(before);

      const approved = await callApi(
        "POST",
        `/api/people/${id}/offboard/approve`,
        "secondAdmin",
        body,
      );
      expect(approved.status).toBe(200);
      expect(offboardingPlanSchema.parse(await approved.json()).status).toBe("scheduled");
    });

    it.each(["date", "transfer"] as const)(
      "refuses the rescheduler and a stale %s before approving the current plan",
      async (change) => {
        await setApproval(true);
        const id = await newLeaver();
        const firstDate = new Date(clock.now().getTime() + 3 * 24 * 60 * 60_000).toISOString();
        const nextDate =
          change === "date"
            ? new Date(clock.now().getTime() + 4 * 24 * 60 * 60_000).toISOString()
            : firstDate;
        const firstTransfer = { defaultToPersonId: personIds.admin };
        const nextTransfer =
          change === "transfer" ? { defaultToPersonId: personIds.regular } : firstTransfer;
        const created = await callApi("POST", `/api/people/${id}/offboard`, "admin", {
          justification: "Contract ends",
          effectiveAt: firstDate,
          ownershipTransfer: firstTransfer,
        });
        expect(created.status).toBe(202);
        const first = offboardingPlanSchema.parse(await created.json());
        const oldBody = {
          planId: first.id,
          effectiveAt: firstDate,
          ownershipTransfer: firstTransfer,
        };
        expect(
          (await callApi("POST", `/api/people/${id}/offboard/approve`, "secondAdmin", oldBody))
            .status,
        ).toBe(200);
        const moved = await callApi(
          "POST",
          `/api/people/${id}/offboard/reschedule`,
          "secondAdmin",
          {
            effectiveAt: nextDate,
            ownershipTransfer: nextTransfer,
          },
        );
        expect(moved.status).toBe(200);
        const pending = offboardingPlanSchema.parse(await moved.json());
        expect(pending.status).toBe("pending_approval");
        const currentBody = {
          planId: pending.id,
          effectiveAt: nextDate,
          ownershipTransfer: nextTransfer,
        };
        const self = await callApi(
          "POST",
          `/api/people/${id}/offboard/approve`,
          "secondAdmin",
          currentBody,
        );
        expect(self.status).toBe(403);
        expect(errorEnvelopeSchema.parse(await self.json()).details).toMatchObject({
          reason: "own_request",
        });
        if (change === "transfer") {
          const staleTransfer = await callApi(
            "POST",
            `/api/people/${id}/offboard/approve`,
            "thirdAdmin",
            oldBody,
          );
          expect(staleTransfer.status).toBe(409);
          expect(errorEnvelopeSchema.parse(await staleTransfer.json()).details).toMatchObject({
            reason: "stale_revision",
          });
          await db
            .updateTable("person")
            .set({ status: "disabled", disabled_at: clock.now() })
            .where("id", "=", String(personIds.regular))
            .execute();
        }
        try {
          const stale = await callApi(
            "POST",
            `/api/people/${id}/offboard/approve`,
            "thirdAdmin",
            oldBody,
          );
          expect(stale.status).toBe(409);
          expect(errorEnvelopeSchema.parse(await stale.json()).details).toMatchObject({
            reason: "stale_revision",
          });
        } finally {
          if (change === "transfer") {
            await db
              .updateTable("person")
              .set({ status: "active", disabled_at: null })
              .where("id", "=", String(personIds.regular))
              .execute();
          }
        }
        const otherPlan = await callApi(
          "POST",
          `/api/people/${id}/offboard/approve`,
          "thirdAdmin",
          { ...currentBody, planId: pending.id + 10000 },
        );
        expect(otherPlan.status).toBe(409);
        expect(errorEnvelopeSchema.parse(await otherPlan.json()).details).toMatchObject({
          reason: "stale_revision",
        });
        const card = personCardSchema.parse(
          await (await callApi("GET", `/api/people/${id}`, "thirdAdmin")).json(),
        );
        expect(card.offboardingPlan).toEqual(pending);
        const approved = await callApi(
          "POST",
          `/api/people/${id}/offboard/approve`,
          "thirdAdmin",
          currentBody,
        );
        expect(approved.status).toBe(200);
        expect(offboardingPlanSchema.parse(await approved.json())).toMatchObject({
          status: "scheduled",
          approvedBy: { id: personIds.thirdAdmin },
        });
      },
    );

    it("rejects and cancels once and reports a second attempt as a conflict", async () => {
      await setApproval(false);
      const id = await newLeaver();
      const effectiveAt = new Date(clock.now().getTime() + 3 * 24 * 60 * 60_000).toISOString();

      const scheduled = await callApi("POST", `/api/people/${id}/offboard`, "admin", {
        justification: "Contract ends",
        effectiveAt,
      });
      expect(scheduled.status).toBe(202);
      expect(offboardingPlanSchema.parse(await scheduled.json())).toMatchObject({
        status: "scheduled",
        effectiveAt,
      });

      const notPending = await callApi(
        "POST",
        `/api/people/${id}/offboard/reject`,
        "secondAdmin",
        {},
      );
      expect(notPending.status).toBe(409);
      expect(errorEnvelopeSchema.parse(await notPending.json())).toMatchObject({
        details: { reason: "offboarding_not_pending" },
      });

      const later = new Date(clock.now().getTime() + 5 * 24 * 60 * 60_000).toISOString();
      const moved = await callApi("POST", `/api/people/${id}/offboard/reschedule`, "secondAdmin", {
        effectiveAt: later,
      });
      expect(moved.status).toBe(200);
      expect(offboardingPlanSchema.parse(await moved.json()).effectiveAt).toBe(later);

      const cancelled = await callApi("POST", `/api/people/${id}/offboard/cancel`, "secondAdmin", {
        note: "Stays on",
      });
      expect(cancelled.status).toBe(200);
      expect(offboardingPlanSchema.parse(await cancelled.json()).status).toBe("cancelled");
      expect(await statusOf(id)).toBe("active");

      const again = await callApi("POST", `/api/people/${id}/offboard/cancel`, "secondAdmin", {});
      expect(again.status).toBe(409);
      expect(errorEnvelopeSchema.parse(await again.json())).toMatchObject({
        details: { reason: "offboarding_not_open" },
      });
    });
  });
});
