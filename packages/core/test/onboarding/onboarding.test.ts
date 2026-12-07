import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import type { ExternalObject } from "@dopusk/connector-kit";
import {
  createApiBoss,
  type DopuskDatabase,
  grantAppRolePrivileges,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { AppError } from "../../src/errors";
import { decideRequestItemWithExtension } from "../../src/extension";
import type { Actor, OutboxService } from "../../src/index";
import {
  AUDIT_ACTION,
  applySystemSnapshot,
  checkOnboardingAvailability,
  createOnboarding,
  createOnboardingApprovalHook,
  createOutbox,
  handleOnboardingEnsureAccountFailure,
  handleOnboardingEnsureAccountSuccess,
  resolveOnboardingAccountStep,
  retryOnboardingAccount,
} from "../../src/index";
import { createRequest } from "../../src/requests";

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "core-onboarding-session-secret-32b",
  DOPUSK_OIDC_CLIENT_SECRET: "core-onboarding-oidc-secret-value",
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
      clientSecret: KC_CORE_ONB_SECRET
    reconcileCeiling: observe
`;

function makeTestConfig(): AppConfig {
  return loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML });
}

describe("core onboarding service", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  let outbox: OutboxService;
  const clock = new ManualClock("2026-08-01T10:00:00.000Z");
  const config = makeTestConfig();

  let admin1: Extract<Actor, { kind: "user" }>;
  let admin2: Extract<Actor, { kind: "user" }>;
  let owner1: Extract<Actor, { kind: "user" }>;
  let regularUser: Extract<Actor, { kind: "user" }>;
  let idpSystemId: string;
  let stdEnt1Id: number;
  let stdEnt2Id: number;
  let privEntId: number;
  let retiredEntId: number;
  let closedEntId: number;

  const sentNotifications: Array<{
    event: string;
    dedupeKey: string;
    recipients?: readonly number[];
    payload: unknown;
  }> = [];
  const collectNotify = async (
    _trx: unknown,
    event: { event: string; dedupeKey: string; recipients?: readonly number[]; payload: unknown },
  ) => {
    sentNotifications.push(event);
  };

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);

    await syncTargetSystems(db, config.systems);
    idpSystemId = (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "keycloak")
        .executeTakeFirstOrThrow()
    ).id;

    const seedActor = async (
      login: string,
      fullName: string,
      role: "admin" | "user",
    ): Promise<Extract<Actor, { kind: "user" }>> => {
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
      const userId = `core-onb-${login}`;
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
      return {
        kind: "user",
        userId,
        personId: Number(person.id),
        login,
        role,
        locale: "en",
      };
    };

    admin1 = await seedActor("onb.admin1", "Admin One", "admin");
    admin2 = await seedActor("onb.admin2", "Admin Two", "admin");
    owner1 = await seedActor("onb.owner1", "Owner One", "user");
    regularUser = await seedActor("onb.user1", "Regular User", "user");

    const seedEnt = async (
      code: string,
      name: string,
      approvalClass: "standard" | "privileged",
      opts: { retired?: boolean; requestable?: boolean; approvalsRequired?: 1 | 2 } = {},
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
              approvals_required: opts.approvalsRequired ?? null,
              is_requestable: opts.requestable ?? true,
              retired_at: opts.retired ? clock.now() : null,
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id,
      );

    stdEnt1Id = await seedEnt("dev-base", "Dev Base", "standard");
    stdEnt2Id = await seedEnt("qa-base", "QA Base", "standard");
    privEntId = await seedEnt("prod-ops", "Prod Ops", "privileged", { approvalsRequired: 2 });
    retiredEntId = await seedEnt("legacy-grp", "Legacy Group", "standard", { retired: true });
    closedEntId = await seedEnt("closed-grp", "Closed Group", "standard", { requestable: false });

    await db
      .insertInto("entitlement_owner")
      .values([
        { entitlement_id: String(stdEnt1Id), person_id: String(owner1.personId) },
        { entitlement_id: String(stdEnt2Id), person_id: String(owner1.personId) },
      ])
      .execute();

    boss = createApiBoss(testDb.appUrl);
    boss.on("error", () => {});
    await boss.start();
    outbox = createOutbox({ boss });
  }, 120_000);

  afterAll(async () => {
    await boss?.stop().catch(() => {});
    await testDb?.stop();
  }, 60_000);

  it("checks login and email availability against dopusk and external snapshot", async () => {
    await expect(
      checkOnboardingAvailability(db, regularUser, { login: "fresh.user" }, config),
    ).rejects.toThrow(AppError);

    const beforeSnapshot = await checkOnboardingAvailability(
      db,
      admin1,
      { login: "ONB.ADMIN1", email: "fresh@example.com" },
      config,
    );
    expect(beforeSnapshot).toEqual({
      takenInDopusk: true,
      takenInSnapshot: false,
      snapshotAt: null,
      snapshotMissing: true,
    });

    const accounts: ExternalObject[] = [
      {
        kind: "account",
        externalId: "kc-snap-1",
        name: "snap.taken",
        attrs: { login: "snap.taken", email: "snap.taken@example.com" },
      },
    ];
    await applySystemSnapshot(db, {
      systemId: idpSystemId,
      systemCode: "keycloak",
      identitySystemCode: "keycloak",
      objects: accounts,
      membersByGroup: new Map(),
      clock,
    });

    const snapshotLogin = await checkOnboardingAvailability(
      db,
      admin1,
      { login: "SNAP.TAKEN" },
      config,
    );
    expect(snapshotLogin).toEqual({
      takenInDopusk: false,
      takenInSnapshot: true,
      snapshotAt: clock.now().toISOString(),
      snapshotMissing: false,
    });

    const snapshotEmail = await checkOnboardingAvailability(
      db,
      admin1,
      { email: "SNAP.TAKEN@EXAMPLE.COM" },
      config,
    );
    expect(snapshotEmail.takenInSnapshot).toBe(true);

    const free = await checkOnboardingAvailability(
      db,
      admin1,
      { login: "brand.new", email: "brand.new@example.com" },
      config,
    );
    expect(free).toEqual({
      takenInDopusk: false,
      takenInSnapshot: false,
      snapshotAt: clock.now().toISOString(),
      snapshotMissing: false,
    });
  }, 60_000);

  it("validates input and rejects taken login/email without creating a person", async () => {
    await expect(
      createOnboarding(
        db,
        owner1,
        {
          login: "forbidden.hire",
          fullName: "Forbidden Hire",
          email: "forbidden.hire@example.com",
          kind: "employee",
          justification: "Need access",
          items: [{ entitlementId: stdEnt1Id, perpetual: true }],
        },
        { config, clock, notify: collectNotify },
      ),
    ).rejects.toMatchObject({ code: "forbidden" });

    await expect(
      createOnboarding(
        db,
        admin1,
        {
          login: "empty.items",
          fullName: "Empty Items",
          email: "empty.items@example.com",
          kind: "employee",
          justification: "Need access",
          items: [],
        },
        { config, clock, notify: collectNotify },
      ),
    ).rejects.toMatchObject({ code: "validation" });

    await expect(
      createOnboarding(
        db,
        admin1,
        {
          login: "retired.ent",
          fullName: "Retired Ent",
          email: "retired.ent@example.com",
          kind: "employee",
          justification: "Need access",
          items: [{ entitlementId: retiredEntId, perpetual: true }],
        },
        { config, clock, notify: collectNotify },
      ),
    ).rejects.toMatchObject({
      code: "validation",
      details: { issues: [{ path: "items.0.entitlementId", message: "not_requestable" }] },
    });

    await expect(
      createOnboarding(
        db,
        admin1,
        {
          login: "closed.ent",
          fullName: "Closed Ent",
          email: "closed.ent@example.com",
          kind: "employee",
          justification: "Need access",
          items: [{ entitlementId: closedEntId, perpetual: true }],
        },
        { config, clock, notify: collectNotify },
      ),
    ).rejects.toMatchObject({
      code: "validation",
      details: { issues: [{ path: "items.0.entitlementId", message: "not_requestable" }] },
    });

    await expect(
      createOnboarding(
        db,
        admin1,
        {
          login: "snap.taken",
          fullName: "Snap Taken",
          email: "unique.snap@example.com",
          kind: "employee",
          justification: "Need access",
          items: [{ entitlementId: stdEnt1Id, perpetual: true }],
        },
        { config, clock, notify: collectNotify },
      ),
    ).rejects.toMatchObject({
      code: "conflict",
      details: { field: "login", reason: "login_taken" },
    });

    await expect(
      createOnboarding(
        db,
        admin1,
        {
          login: "unique.for.email",
          fullName: "Dup Email",
          email: "onb.admin1@example.com",
          kind: "guest",
          justification: "Guest contractor",
          items: [{ entitlementId: stdEnt1Id, perpetual: true }],
        },
        { config, clock, notify: collectNotify },
      ),
    ).rejects.toMatchObject({
      code: "conflict",
      details: { field: "email", reason: "email_taken" },
    });

    const created = await db
      .selectFrom("person")
      .select("id")
      .where("login", "in", [
        "empty.items",
        "retired.ent",
        "closed.ent",
        "snap.taken",
        "unique.for.email",
      ])
      .execute();
    expect(created).toHaveLength(0);
  }, 60_000);

  it("enforces onboarding approval hook once on first final approval and blocks self-approval", async () => {
    sentNotifications.length = 0;
    const correlationId = "12121212-1212-4121-8121-121212121212";
    const onboarded = await createOnboarding(
      db,
      admin1,
      {
        login: "roman.hire",
        fullName: "Roman Hire",
        email: "roman.hire@example.com",
        kind: "employee",
        justification: "New backend developer",
        items: [
          { entitlementId: privEntId },
          { entitlementId: stdEnt1Id, perpetual: true },
          { entitlementId: stdEnt2Id, perpetual: true },
        ],
      },
      { config, clock, correlationId, notify: collectNotify },
    );

    expect(onboarded.kind).toBe("onboarding");
    expect(onboarded.status).toBe("pending");
    expect(onboarded.beneficiary.status).toBe("pending");
    expect(onboarded.accountStep).toEqual({ status: "awaiting_approval" });
    expect(onboarded.items).toHaveLength(3);

    const privItem = onboarded.items.find((item) => item.entitlement.id === privEntId);
    const std1Item = onboarded.items.find((item) => item.entitlement.id === stdEnt1Id);
    const std2Item = onboarded.items.find((item) => item.entitlement.id === stdEnt2Id);
    expect(privItem).toBeDefined();
    expect(std1Item).toBeDefined();
    expect(std2Item).toBeDefined();
    if (!privItem || !std1Item || !std2Item) throw new Error("Missing items");

    // Each item waits for its own approvers; the author, an admin, approves none of them.
    const awaiting = sentNotifications
      .filter((n) => n.event === "request.awaiting_approval")
      .map((n) => [n.dedupeKey, [...(n.recipients ?? [])].sort((x, y) => x - y)]);
    const byId = (...ids: number[]) => ids.sort((x, y) => x - y);
    expect(awaiting).toEqual([
      [`request.awaiting_approval:${privItem.id}:1`, [admin2.personId]],
      [`request.awaiting_approval:${std1Item.id}:1`, byId(admin2.personId, owner1.personId)],
      [`request.awaiting_approval:${std2Item.id}:1`, byId(admin2.personId, owner1.personId)],
    ]);

    // Regular requests cannot target a pending person.
    await expect(
      createRequest(
        db,
        admin1,
        {
          beneficiaryId: onboarded.beneficiary.id,
          justification: "Direct request",
          items: [{ entitlementId: stdEnt1Id, perpetual: true }],
        },
        { clock, notify: collectNotify },
      ),
    ).rejects.toMatchObject({ code: "validation" });

    // Audit record for onboarding creation.
    const onbAudit = await db
      .selectFrom("audit_event")
      .selectAll()
      .where("correlation_id", "=", correlationId)
      .execute();
    expect(onbAudit).toHaveLength(1);
    expect(onbAudit[0]?.action).toBe(AUDIT_ACTION.PERSON_ONBOARDED);

    const onOnboardingFirstItemApproved = createOnboardingApprovalHook({ config, outbox });

    // Author admin1 cannot approve own onboarding items.
    await expect(
      decideRequestItemWithExtension(
        db,
        admin1,
        std1Item.id,
        { decision: "approved" },
        { clock, outbox, notify: collectNotify, onOnboardingFirstItemApproved },
        async () => {},
      ),
    ).rejects.toMatchObject({ code: "forbidden", details: { reason: "own_request" } });

    // Step 1 of 2 on privileged item must NOT enqueue ensure_account.
    await decideRequestItemWithExtension(
      db,
      admin2,
      privItem.id,
      { decision: "approved" },
      { clock, outbox, notify: collectNotify, onOnboardingFirstItemApproved },
      async () => {},
    );
    const tasksAfterStep1 = await db
      .selectFrom("outbox_task")
      .selectAll()
      .where("operation", "=", "ensure_account")
      .where("person_id", "=", String(onboarded.beneficiary.id))
      .execute();
    expect(tasksAfterStep1).toHaveLength(0);

    // Final approval of std1Item enqueues ensure_account once.
    await decideRequestItemWithExtension(
      db,
      owner1,
      std1Item.id,
      { decision: "approved" },
      { clock, outbox, notify: collectNotify, onOnboardingFirstItemApproved },
      async () => {},
    );

    const tasksAfterFirstFinal = await db
      .selectFrom("outbox_task")
      .selectAll()
      .where("operation", "=", "ensure_account")
      .where("person_id", "=", String(onboarded.beneficiary.id))
      .execute();
    expect(tasksAfterFirstFinal).toHaveLength(1);
    const firstEnsureTaskId = tasksAfterFirstFinal[0]?.id ?? "";

    const stepWhileCreating = await resolveOnboardingAccountStep(
      db,
      { kind: "onboarding", beneficiary_id: String(onboarded.beneficiary.id) },
      config.auth.identitySystem,
    );
    expect(stepWhileCreating).toEqual({
      status: "creating",
      taskId: Number(firstEnsureTaskId),
    });

    // Simulate ensure_account failure -> request becomes failed + account.failed notification.
    await db
      .updateTable("outbox_task")
      .set({
        status: "failed",
        result: { kind: "permanent", code: "mail_not_configured" },
        last_error: "SMTP is not configured",
        finished_at: clock.now(),
      })
      .where("id", "=", firstEnsureTaskId)
      .execute();

    const failedTaskRow = await db
      .selectFrom("outbox_task")
      .selectAll()
      .where("id", "=", firstEnsureTaskId)
      .executeTakeFirstOrThrow();

    await db.transaction().execute((trx) =>
      handleOnboardingEnsureAccountFailure(
        trx,
        {
          id: failedTaskRow.id,
          operation: "ensure_account",
          grantId: null,
          personId: failedTaskRow.person_id ?? "",
          systemId: failedTaskRow.system_id ?? "",
          entitlementId: null,
          notificationId: null,
          driftEventId: null,
          payload: failedTaskRow.payload,
          idempotencyKey: failedTaskRow.idempotency_key,
          status: "failed",
          attempts: 1,
          lastError: failedTaskRow.last_error,
          result: failedTaskRow.result,
          requestedBy: failedTaskRow.requested_by,
          createdAt: failedTaskRow.created_at,
          finishedAt: failedTaskRow.finished_at,
        },
        { kind: "permanent", message: "SMTP is not configured", code: "mail_not_configured" },
        { config, notify: collectNotify },
        { clock },
      ),
    );

    const reqAfterFail = await db
      .selectFrom("request")
      .select(["status", "closed_at"])
      .where("id", "=", String(onboarded.id))
      .executeTakeFirstOrThrow();
    expect(reqAfterFail.status).toBe("failed");
    expect(reqAfterFail.closed_at).toBeNull();
    expect(sentNotifications.some((entry) => entry.event === "account.failed")).toBe(true);

    const stepFailed = await resolveOnboardingAccountStep(
      db,
      { kind: "onboarding", beneficiary_id: String(onboarded.beneficiary.id) },
      config.auth.identitySystem,
    );
    expect(stepFailed).toEqual({
      status: "failed",
      taskId: Number(firstEnsureTaskId),
      error: "mail_not_configured",
    });

    // Retry account creation enqueues a new ensure_account task.
    const retried = await retryOnboardingAccount(db, admin1, onboarded.id, {
      config,
      outbox,
      clock,
    });
    expect(retried.taskId).toBeGreaterThan(Number(firstEnsureTaskId));

    // Simulate retried ensure_account completion + items provisioned -> completed.
    await db
      .insertInto("external_account")
      .values({
        system_id: idpSystemId,
        external_id: "kc-roman-hire",
        login: "roman.hire",
        person_id: String(onboarded.beneficiary.id),
        created_by_dopusk: true,
      })
      .execute();
    await db
      .updateTable("person")
      .set({ status: "active" })
      .where("id", "=", String(onboarded.beneficiary.id))
      .execute();
    await db
      .updateTable("outbox_task")
      .set({ status: "done", finished_at: clock.now() })
      .where("id", "=", String(retried.taskId))
      .execute();

    // Mark all items provisioned to test request completion on ensure_account success.
    await db
      .updateTable("request_item")
      .set({ status: "provisioned" })
      .where("request_id", "=", String(onboarded.id))
      .execute();

    const retriedTaskRow = await db
      .selectFrom("outbox_task")
      .selectAll()
      .where("id", "=", String(retried.taskId))
      .executeTakeFirstOrThrow();
    await db.transaction().execute((trx) =>
      handleOnboardingEnsureAccountSuccess(
        trx,
        {
          id: retriedTaskRow.id,
          operation: "ensure_account",
          grantId: null,
          personId: retriedTaskRow.person_id ?? "",
          systemId: retriedTaskRow.system_id ?? "",
          entitlementId: null,
          notificationId: null,
          driftEventId: null,
          payload: retriedTaskRow.payload,
          idempotencyKey: retriedTaskRow.idempotency_key,
          status: "done",
          attempts: 1,
          lastError: null,
          result: { result: "changed", externalId: "kc-roman-hire" },
          requestedBy: retriedTaskRow.requested_by,
          createdAt: retriedTaskRow.created_at,
          finishedAt: retriedTaskRow.finished_at,
        },
        { config },
        { clock },
      ),
    );

    const reqCompleted = await db
      .selectFrom("request")
      .select(["status", "closed_at"])
      .where("id", "=", String(onboarded.id))
      .executeTakeFirstOrThrow();
    expect(reqCompleted.status).toBe("completed");
    expect(reqCompleted.closed_at).not.toBeNull();
  }, 60_000);
});
