import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { loadConfig } from "@dopusk/config";
import type { ConnectorSchemaMap } from "@dopusk/connector-kit";
import { FAKE_CONNECTOR_SCHEMA, FakeConnector } from "@dopusk/connector-kit/testing";
import {
  createApiBoss,
  type DopuskDatabase,
  grantAppRolePrivileges,
  migratePgBoss,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import type { PgBoss } from "pg-boss";
import {
  type Actor,
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  createOutbox,
  DISABLE_ACCOUNT_PRIORITY,
  decideRequestItemWithExtension,
  executeMcpOffboarding,
  executeSyncGrant,
  failSyncGrant,
  getPersonCard,
  listAdminCatalog,
  loadOffboardingProgress,
  type OutboxService,
  type OutboxTaskFor,
  offboardPerson,
  previewOffboarding,
  recalculateOffboardingStatus,
  retireMyServiceIdentity,
  retryGrant,
  retryOffboarding,
} from "../../src/index";
import { grantLocksHeldBy, holdTransaction, openNamedDb, waitForLockWait } from "../locks";

describe("offboarding core service", () => {
  let tdb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  let outbox: OutboxService;
  const clock = new ManualClock("2026-10-10T10:00:00.000Z");

  let adminPersonId: string;
  let secondAdminPersonId: string;
  let adminActor: Actor;
  let regularActor: Actor;

  let kcSystemId: string;
  let glSystemId: string;
  let passiveSystemId: string;
  let kcEntId: string;
  let glEntId: string;
  let passiveEntId: string;

  const connectorSchemas: ConnectorSchemaMap = {
    keycloak: {
      ...FAKE_CONNECTOR_SCHEMA,
      type: "keycloak",
      capabilities: ["ensureAccount", "disableAccount"],
    },
    gitlab: {
      ...FAKE_CONNECTOR_SCHEMA,
      type: "gitlab",
      capabilities: ["ensureAccount", "disableAccount"],
    },
    passive: {
      ...FAKE_CONNECTOR_SCHEMA,
      type: "passive",
      capabilities: [],
    },
  };

  const minimalConfig = loadConfig(
    {
      DOPUSK_ENV: "test",
      DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
      DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
      DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
      DOPUSK_AUTH_SECRET: "core-offboard-session-secret-32b",
      DOPUSK_OIDC_CLIENT_SECRET: "core-offboard-oidc-secret-value",
    },
    {
      profile: "api",
      yaml: `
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
      clientSecret: KC_CORE_OFF_SECRET
    reconcileCeiling: observe
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://git.example.com
    secrets:
      tokenEnv: GL_CORE_OFF_TOKEN
    reconcileCeiling: observe
  - code: passive
    name: Passive Tool
    type: keycloak
    connection:
      baseUrl: https://passive.example.com
      realm: main
    secrets:
      clientSecret: PASSIVE_CORE_OFF_SECRET
    reconcileCeiling: observe
`,
    },
  );

  async function createPersonWithUser(input: {
    login: string;
    fullName: string;
    email: string;
    role?: "admin" | "user";
    status?: "active" | "pending";
    withSession?: boolean;
  }): Promise<{ personId: string; userId: string }> {
    const person = await db
      .insertInto("person")
      .values({
        login: input.login,
        full_name: input.fullName,
        email: input.email,
        kind: "employee",
        status: input.status ?? "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const userId = `u-${input.login}`;
    await db
      .insertInto("auth_user")
      .values({
        id: userId,
        name: input.fullName,
        email: input.email,
        email_verified: true,
        role: input.role ?? "user",
        banned: false,
        person_id: person.id,
        locale: "en",
      })
      .execute();

    if (input.withSession) {
      await db
        .insertInto("auth_session")
        .values({
          id: `s-${input.login}`,
          user_id: userId,
          token: `tok-${input.login}`,
          expires_at: new Date(clock.now().getTime() + 3_600_000),
        })
        .execute();
    }

    return { personId: person.id, userId };
  }

  beforeAll(async () => {
    tdb = await createTestDatabase();
    db = tdb.appDb;
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    boss = createApiBoss(tdb.url);
    await boss.start();
    outbox = createOutbox({ boss });

    const admin = await createPersonWithUser({
      login: "offboard.admin1",
      fullName: "Admin One",
      email: "admin1@example.com",
      role: "admin",
    });
    const admin2 = await createPersonWithUser({
      login: "offboard.admin2",
      fullName: "Admin Two",
      email: "admin2@example.com",
      role: "admin",
    });
    const regular = await createPersonWithUser({
      login: "offboard.regular",
      fullName: "Regular User",
      email: "regular@example.com",
      role: "user",
    });

    adminPersonId = admin.personId;
    secondAdminPersonId = admin2.personId;
    adminActor = {
      kind: "user",
      userId: admin.userId,
      personId: Number(adminPersonId),
      login: "offboard.admin1",
      role: "admin",
      locale: "en",
    };
    regularActor = {
      kind: "user",
      userId: regular.userId,
      personId: Number(regular.personId),
      login: "offboard.regular",
      role: "user",
      locale: "en",
    };

    const kcSys = await db
      .insertInto("target_system")
      .values({ code: "keycloak", name: "Keycloak", connector_type: "keycloak", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    const glSys = await db
      .insertInto("target_system")
      .values({ code: "gitlab", name: "GitLab", connector_type: "gitlab", mark: 1 })
      .returning("id")
      .executeTakeFirstOrThrow();
    const passiveSys = await db
      .insertInto("target_system")
      .values({ code: "passive", name: "Passive Tool", connector_type: "passive", mark: 2 })
      .returning("id")
      .executeTakeFirstOrThrow();

    kcSystemId = kcSys.id;
    glSystemId = glSys.id;
    passiveSystemId = passiveSys.id;

    kcEntId = (
      await db
        .insertInto("entitlement")
        .values({
          system_id: kcSystemId,
          code: "kc-dev",
          name: "KC Developers",
          external_ref: { object: "/devs" },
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
          code: "gl-core",
          name: "GL Core",
          external_ref: { object: "group:core", level: "developer" },
          approval_class: "standard",
          term_policy: "perpetual",
          reconcile_mode: "observe",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    passiveEntId = (
      await db
        .insertInto("entitlement")
        .values({
          system_id: passiveSystemId,
          code: "passive-read",
          name: "Passive Read",
          external_ref: { object: "readers" },
          approval_class: "standard",
          term_policy: "perpetual",
          reconcile_mode: "observe",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
  }, 60_000);

  afterAll(async () => {
    await boss.stop().catch(() => {});
    await tdb.stop();
  });

  it("enforces admin role, non-empty justification, not-self, and not-last-admin", async () => {
    await expect(
      offboardPerson(
        db,
        regularActor,
        Number(secondAdminPersonId),
        { justification: "Leaving" },
        { clock, outbox, connectorSchemas },
      ),
    ).rejects.toMatchObject({ code: "forbidden" });

    await expect(
      offboardPerson(
        db,
        adminActor,
        Number(secondAdminPersonId),
        { justification: "   " },
        { clock, outbox, connectorSchemas },
      ),
    ).rejects.toMatchObject({ code: "validation" });

    await expect(
      offboardPerson(
        db,
        adminActor,
        Number(adminPersonId),
        { justification: "Self offboard" },
        { clock, outbox, connectorSchemas },
      ),
    ).rejects.toMatchObject({ code: "forbidden", details: { reason: "own_account" } });

    // Ban admin1 temporarily so admin2 is the last active admin -> cannot offboard admin2.
    await db
      .updateTable("auth_user")
      .set({ banned: true, ban_reason: "Temp" })
      .where("person_id", "=", adminPersonId)
      .execute();

    try {
      await expect(
        offboardPerson(
          db,
          adminActor,
          Number(secondAdminPersonId),
          { justification: "Last admin" },
          { clock, outbox, connectorSchemas },
        ),
      ).rejects.toMatchObject({ code: "conflict", details: { reason: "last_admin" } });
    } finally {
      await db
        .updateTable("auth_user")
        .set({ banned: false, ban_reason: null })
        .where("person_id", "=", adminPersonId)
        .execute();
    }
  });

  it("offboards a person atomically: disables person, bans user & deletes sessions, cancels pending items, moves grants to revoking, prioritizes disable_account, removes ownerships, and blocks repeat calls", async () => {
    const target = await createPersonWithUser({
      login: "leaver.one",
      fullName: "Leaver One",
      email: "leaver.one@example.com",
      withSession: true,
    });

    await db
      .insertInto("external_account")
      .values([
        {
          system_id: kcSystemId,
          external_id: "kc-leaver-1",
          login: "leaver.one",
          person_id: target.personId,
        },
        {
          system_id: glSystemId,
          external_id: "gl-leaver-1",
          login: "leaver.one",
          person_id: target.personId,
        },
        {
          system_id: passiveSystemId,
          external_id: "p-leaver-1",
          login: "leaver.one",
          person_id: target.personId,
        },
      ])
      .execute();

    // Give target person direct and system ownership so their removal leaves passiveEntId ownerless.
    await db
      .insertInto("entitlement_owner")
      .values({ entitlement_id: passiveEntId, person_id: target.personId })
      .execute();
    await db
      .insertInto("system_owner")
      .values({ system_id: kcSystemId, person_id: target.personId })
      .execute();
    // Keep another owner on kcEntId so only passiveEntId becomes ownerless.
    await db
      .insertInto("entitlement_owner")
      .values({ entitlement_id: kcEntId, person_id: secondAdminPersonId })
      .execute();

    // Create one pending access request and two grants (active + pending).
    const pendingReq = await db
      .insertInto("request")
      .values({
        kind: "access",
        author_id: target.personId,
        beneficiary_id: target.personId,
        justification: "Pending request",
        status: "pending",
        created_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const pendingItem = await db
      .insertInto("request_item")
      .values({
        request_id: pendingReq.id,
        entitlement_id: passiveEntId,
        kind: "grant",
        status: "pending",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const activeGrant = await db
      .insertInto("access_grant")
      .values({
        person_id: target.personId,
        entitlement_id: kcEntId,
        origin: "import",
        status: "active",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const pendingGrant = await db
      .insertInto("access_grant")
      .values({
        person_id: target.personId,
        entitlement_id: glEntId,
        origin: "import",
        status: "pending",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const result = await offboardPerson(
      db,
      adminActor,
      Number(target.personId),
      { justification: "Resigned" },
      { clock, outbox, connectorSchemas },
    );

    expect(result.kind).toBe("offboarding");
    expect(result.status).toBe("in_progress");
    expect(result.beneficiary.id).toBe(Number(target.personId));
    expect(result.items).toEqual([]);

    const updatedPerson = await db
      .selectFrom("person")
      .select(["status", "disabled_at"])
      .where("id", "=", target.personId)
      .executeTakeFirstOrThrow();
    expect(updatedPerson.status).toBe("disabled");
    expect(updatedPerson.disabled_at?.toISOString()).toBe(clock.now().toISOString());

    const authUser = await db
      .selectFrom("auth_user")
      .select(["banned", "ban_reason"])
      .where("id", "=", target.userId)
      .executeTakeFirstOrThrow();
    expect(authUser.banned).toBe(true);
    expect(authUser.ban_reason).toBe("Offboarded");

    const sessions = await db
      .selectFrom("auth_session")
      .select("id")
      .where("user_id", "=", target.userId)
      .execute();
    expect(sessions).toHaveLength(0);

    const cancelledItem = await db
      .selectFrom("request_item")
      .select(["status", "cancel_reason"])
      .where("id", "=", pendingItem.id)
      .executeTakeFirstOrThrow();
    expect(cancelledItem).toEqual({ status: "cancelled", cancel_reason: "offboarding" });

    const updatedPendingReq = await db
      .selectFrom("request")
      .select(["status", "closed_at"])
      .where("id", "=", pendingReq.id)
      .executeTakeFirstOrThrow();
    expect(updatedPendingReq.status).toBe("cancelled");
    expect(updatedPendingReq.closed_at).not.toBeNull();

    const grants = await db
      .selectFrom("access_grant")
      .select(["id", "status", "revoke_reason"])
      .where("person_id", "=", target.personId)
      .orderBy("id", "asc")
      .execute();
    expect(grants).toEqual([
      { id: activeGrant.id, status: "revoking", revoke_reason: "offboarding" },
      { id: pendingGrant.id, status: "revoking", revoke_reason: "offboarding" },
    ]);

    // disable_account enqueued only for keycloak and gitlab (not passive), with highest priority.
    const disableTasks = await db
      .selectFrom("outbox_task")
      .select(["id", "system_id", "status"])
      .where("operation", "=", "disable_account")
      .where("person_id", "=", target.personId)
      .execute();
    expect(disableTasks.map((t) => t.system_id).sort()).toEqual([kcSystemId, glSystemId].sort());

    const pgbossPriorities = await sql<{ priority: number; data: unknown }>`
      SELECT priority, data FROM pgboss.job WHERE name = 'disable_account'
    `.execute(tdb.ownerDb);
    const matchedBossJobs = pgbossPriorities.rows.filter((j) => {
      const data = j.data as { taskId?: string } | null;
      return disableTasks.some((t) => t.id === data?.taskId);
    });
    expect(matchedBossJobs).toHaveLength(2);
    expect(matchedBossJobs.every((j) => j.priority === DISABLE_ACCOUNT_PRIORITY)).toBe(true);

    // Ownership removed and passive entitlement flagged in noOwners catalog filter.
    const noOwnersCatalog = await listAdminCatalog(
      db,
      adminActor,
      { noOwners: true },
      { config: minimalConfig },
    );
    expect(noOwnersCatalog.items.some((e) => e.id === Number(passiveEntId))).toBe(true);
    expect(noOwnersCatalog.items.some((e) => e.id === Number(kcEntId))).toBe(false);

    // Audit event written.
    const auditEvent = await db
      .selectFrom("audit_event")
      .selectAll()
      .where("action", "=", AUDIT_ACTION.PERSON_OFFBOARDED)
      .where("object_type", "=", AUDIT_OBJECT_TYPE.PERSON)
      .where("object_id", "=", target.personId)
      .executeTakeFirst();
    expect(auditEvent).toBeDefined();

    // Progress shows 2 accounts queued + 2 grants revoking.
    const progress = await loadOffboardingProgress(db, target.personId);
    expect(progress?.status).toBe("in_progress");
    expect(progress?.accounts).toHaveLength(2);
    expect(progress?.grants).toHaveLength(2);

    // Re-calling for an already offboarded person creates no new jobs.
    const taskCountBefore = await db
      .selectFrom("outbox_task")
      .select((eb) => eb.fn.count<string>("id").as("cnt"))
      .executeTakeFirstOrThrow();

    await expect(
      offboardPerson(
        db,
        adminActor,
        Number(target.personId),
        { justification: "Again" },
        { clock, outbox, connectorSchemas },
      ),
    ).rejects.toMatchObject({ code: "conflict", details: { reason: "person_disabled" } });

    const taskCountAfter = await db
      .selectFrom("outbox_task")
      .select((eb) => eb.fn.count<string>("id").as("cnt"))
      .executeTakeFirstOrThrow();
    expect(taskCountAfter.cnt).toBe(taskCountBefore.cnt);
  });

  it("handles a pending person with zero accounts and zero grants by completing immediately", async () => {
    const pending = await createPersonWithUser({
      login: "pending.hire",
      fullName: "Pending Hire",
      email: "pending.hire@example.com",
      status: "pending",
    });

    const notified: string[] = [];
    const detail = await offboardPerson(
      db,
      adminActor,
      Number(pending.personId),
      { justification: "Offer rescinded" },
      {
        clock,
        outbox,
        connectorSchemas,
        notify: async (_trx, event) => {
          notified.push(event.dedupeKey);
        },
      },
    );

    expect(detail.status).toBe("completed");
    expect(detail.closedAt).toBe(clock.now().toISOString());
    expect(notified).toHaveLength(1);

    const progress = await loadOffboardingProgress(db, pending.personId);
    expect(progress).toMatchObject({
      requestId: detail.id,
      status: "completed",
      accounts: [],
      grants: [],
    });
  });

  it("never leaves an active or pending grant when approval and offboarding race concurrently", async () => {
    for (let round = 0; round < 2; round += 1) {
      const target = await createPersonWithUser({
        login: `race.user.${round}`,
        fullName: `Race User ${round}`,
        email: `race.${round}@example.com`,
      });

      const req = await db
        .insertInto("request")
        .values({
          kind: "access",
          author_id: target.personId,
          beneficiary_id: target.personId,
          justification: "Race test",
          status: "pending",
          created_at: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      const item = await db
        .insertInto("request_item")
        .values({
          request_id: req.id,
          entitlement_id: kcEntId,
          kind: "grant",
          status: "pending",
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      const approvalPromise = decideRequestItemWithExtension(
        db,
        adminActor,
        Number(item.id),
        { decision: "approved" },
        {
          clock,
          outbox,
          notify: async () => {},
        },
        async () => {},
      );
      const offboardPromise = offboardPerson(
        db,
        adminActor,
        Number(target.personId),
        { justification: "Immediate offboard" },
        { clock, outbox, connectorSchemas },
      );

      const [approvalRes, offboardRes] = await Promise.allSettled([
        approvalPromise,
        offboardPromise,
      ]);
      if (offboardRes.status === "rejected") {
        throw offboardRes.reason;
      }

      // Regardless of transaction order, NO grant may remain pending or active.
      const unrevokedGrants = await db
        .selectFrom("access_grant")
        .select(["id", "status", "revoke_reason"])
        .where("person_id", "=", target.personId)
        .where("status", "in", ["pending", "active"])
        .execute();
      expect(unrevokedGrants).toHaveLength(0);

      if (approvalRes.status === "fulfilled") {
        const revokingGrants = await db
          .selectFrom("access_grant")
          .select(["id", "status", "revoke_reason"])
          .where("person_id", "=", target.personId)
          .execute();
        expect(revokingGrants).toHaveLength(1);
        expect(revokingGrants[0]?.status).toBe("revoking");
        expect(revokingGrants[0]?.revoke_reason).toBe("offboarding");
      } else {
        const itemRow = await db
          .selectFrom("request_item")
          .select(["status", "cancel_reason"])
          .where("id", "=", item.id)
          .executeTakeFirstOrThrow();
        expect(itemRow).toEqual({ status: "cancelled", cancel_reason: "offboarding" });
      }
    }
  });

  it("recalculates offboarding request status from in_progress to failed and completed", async () => {
    const target = await createPersonWithUser({
      login: "recalc.user",
      fullName: "Recalc User",
      email: "recalc@example.com",
    });

    await db
      .insertInto("external_account")
      .values({
        system_id: kcSystemId,
        external_id: "kc-recalc",
        login: "recalc.user",
        person_id: target.personId,
      })
      .execute();

    const grant = await db
      .insertInto("access_grant")
      .values({
        person_id: target.personId,
        entitlement_id: kcEntId,
        origin: "import",
        status: "active",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const req = await offboardPerson(
      db,
      adminActor,
      Number(target.personId),
      { justification: "Recalc check" },
      { clock, outbox, connectorSchemas },
    );

    expect(req.status).toBe("in_progress");

    // Simulate grant revocation failing while disable_account is still queued -> stays in_progress.
    await db
      .updateTable("outbox_task")
      .set({
        status: "failed",
        last_error: "Down",
        result: { kind: "retryable", code: "system_unavailable" },
        finished_at: clock.now(),
      })
      .where("operation", "=", "sync_grant")
      .where("grant_id", "=", grant.id)
      .execute();

    const whileQueued = await db
      .transaction()
      .execute((trx) => recalculateOffboardingStatus(trx, target.personId, clock.now()));
    expect(whileQueued).toBe("in_progress");

    // Disable account completes -> now only failed sync_grant remains -> request becomes failed.
    await db
      .updateTable("outbox_task")
      .set({ status: "done", finished_at: clock.now() })
      .where("operation", "=", "disable_account")
      .where("person_id", "=", target.personId)
      .execute();
    await db
      .updateTable("external_account")
      .set({ disabled_at: clock.now() })
      .where("person_id", "=", target.personId)
      .execute();

    const notifications: string[] = [];
    const whenFailed = await db.transaction().execute((trx) =>
      recalculateOffboardingStatus(trx, target.personId, clock.now(), {
        notify: async (_t, event) => {
          notifications.push(event.dedupeKey);
        },
      }),
    );
    expect(whenFailed).toBe("failed");
    expect(notifications).toHaveLength(1);

    // Grant finally revoked -> request transitions to completed.
    await db
      .updateTable("access_grant")
      .set({ status: "revoked", revoked_at: clock.now() })
      .where("id", "=", grant.id)
      .execute();

    const durations: number[] = [];
    const whenCompleted = await db.transaction().execute((trx) =>
      recalculateOffboardingStatus(trx, target.personId, new Date(clock.now().getTime() + 5000), {
        notify: async (_t, event) => {
          notifications.push(event.dedupeKey);
        },
        onOffboardingDuration: (s) => durations.push(s),
      }),
    );
    expect(whenCompleted).toBe("completed");
    expect(notifications).toHaveLength(2);
    expect(durations).toEqual([5]);

    const completedAt = new Date(clock.now().getTime() + 5000);
    const later = new Date(clock.now().getTime() + 600_000);
    const afterLaterRecalc = await db.transaction().execute((trx) =>
      recalculateOffboardingStatus(trx, target.personId, later, {
        notify: async (_t, event) => {
          notifications.push(event.dedupeKey);
        },
      }),
    );
    expect(afterLaterRecalc).toBe("completed");
    expect(notifications).toHaveLength(2);

    const requestAfter = await db
      .selectFrom("request")
      .select(["status", "closed_at"])
      .where("id", "=", String(req.id))
      .executeTakeFirstOrThrow();
    expect(requestAfter.status).toBe("completed");
    expect(requestAfter.closed_at?.toISOString()).toBe(completedAt.toISOString());
  });

  it("completes offboarding without deadlock when sync_grant is in flight inside connector.grant", async () => {
    for (const releaseDelayMs of [200, 1600]) {
      const target = await createPersonWithUser({
        login: `inflight.${releaseDelayMs}`,
        fullName: `Inflight User ${releaseDelayMs}`,
        email: `inflight.${releaseDelayMs}@example.com`,
      });

      await db
        .insertInto("external_account")
        .values({
          system_id: kcSystemId,
          external_id: `kc-inflight-${releaseDelayMs}`,
          login: `inflight.${releaseDelayMs}`,
          person_id: target.personId,
        })
        .execute();

      const req = await db
        .insertInto("request")
        .values({
          kind: "access",
          author_id: target.personId,
          beneficiary_id: target.personId,
          justification: "Inflight grant race",
          status: "pending",
          created_at: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      const item = await db
        .insertInto("request_item")
        .values({
          request_id: req.id,
          entitlement_id: kcEntId,
          kind: "grant",
          status: "pending",
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      await decideRequestItemWithExtension(
        db,
        adminActor,
        Number(item.id),
        { decision: "approved" },
        { clock, outbox, notify: async () => {} },
        async () => {},
      );

      const grantRow = await db
        .selectFrom("access_grant")
        .select(["id"])
        .where("request_item_id", "=", item.id)
        .executeTakeFirstOrThrow();
      const taskRow = await db
        .selectFrom("outbox_task")
        .selectAll()
        .where("operation", "=", "sync_grant")
        .where("grant_id", "=", grantRow.id)
        .orderBy("id", "desc")
        .executeTakeFirstOrThrow();

      let signalGrantEntered!: () => void;
      const grantEntered = new Promise<void>((resolve) => {
        signalGrantEntered = resolve;
      });
      let releaseGrantGate!: () => void;
      const grantGate = new Promise<void>((resolve) => {
        releaseGrantGate = resolve;
      });

      class GatedConnector extends FakeConnector {
        override async grant(
          account: Parameters<FakeConnector["grant"]>[0],
          ref: Parameters<FakeConnector["grant"]>[1],
          options?: Parameters<FakeConnector["grant"]>[2],
        ) {
          signalGrantEntered();
          await grantGate;
          return super.grant(account, ref, options);
        }
      }

      const connector = new GatedConnector({
        accounts: [
          { externalId: `kc-inflight-${releaseDelayMs}`, login: `inflight.${releaseDelayMs}` },
        ],
        groups: { "/devs": "KC Developers" },
      });

      const syncTask: OutboxTaskFor<"sync_grant"> = {
        id: taskRow.id,
        operation: "sync_grant",
        grantId: grantRow.id,
        personId: taskRow.person_id,
        systemId: taskRow.system_id,
        entitlementId: taskRow.entitlement_id,
        notificationId: taskRow.notification_id,
        driftEventId: taskRow.drift_event_id,
        payload: taskRow.payload,
        idempotencyKey: taskRow.idempotency_key,
        status: "queued",
        attempts: 1,
        lastError: taskRow.last_error,
        result: taskRow.result,
        requestedBy: taskRow.requested_by,
        createdAt: taskRow.created_at,
        finishedAt: taskRow.finished_at,
      };

      const syncPromise = executeSyncGrant(
        {
          db,
          clock,
          signal: new AbortController().signal,
          attempt: 1,
          retryCount: 0,
          retryLimit: 1,
        },
        syncTask,
        {
          resolveConnector: () => connector,
          reconcileConfig: minimalConfig,
          outbox,
          notify: async () => {},
        },
      );

      await grantEntered;

      const timer = setTimeout(() => releaseGrantGate(), releaseDelayMs);
      const offboardDetail = await offboardPerson(
        db,
        adminActor,
        Number(target.personId),
        { justification: `Offboard while sync_grant in flight (${releaseDelayMs}ms)` },
        { clock, outbox, connectorSchemas },
      ).finally(() => clearTimeout(timer));

      expect(offboardDetail.status).toBe("in_progress");

      const syncResult = await syncPromise;
      expect(["active", "revoked"]).toContain(syncResult.status);

      const grantAfter = await db
        .selectFrom("access_grant")
        .select(["status", "revoke_reason"])
        .where("id", "=", grantRow.id)
        .executeTakeFirstOrThrow();
      expect(grantAfter.status).toBe("revoking");
      expect(grantAfter.revoke_reason).toBe("offboarding");

      const queuedRevokeTasks = await db
        .selectFrom("outbox_task")
        .select(["id", "status"])
        .where("operation", "=", "sync_grant")
        .where("grant_id", "=", grantRow.id)
        .where("status", "=", "queued")
        .execute();
      expect(queuedRevokeTasks.length).toBeGreaterThanOrEqual(1);
    }
  });

  it("completes offboarding and a sync_grant without an account when offboarding holds the person first", async () => {
    const target = await createPersonWithUser({
      login: "cycle.target",
      fullName: "Cycle Target",
      email: "cycle.target@example.com",
    });
    const { grantId, syncTask } = await db.transaction().execute(async (trx) => {
      const req = await trx
        .insertInto("request")
        .values({
          kind: "access",
          author_id: adminPersonId,
          beneficiary_id: target.personId,
          justification: "Lock cycle",
          status: "in_progress",
          created_at: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const item = await trx
        .insertInto("request_item")
        .values({ request_id: req.id, entitlement_id: kcEntId, kind: "grant", status: "approved" })
        .returning("id")
        .executeTakeFirstOrThrow();
      const grant = await trx
        .insertInto("access_grant")
        .values({
          person_id: target.personId,
          entitlement_id: kcEntId,
          request_item_id: item.id,
          origin: "request",
          status: "pending",
          valid_from: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const task = await outbox.enqueue(trx, {
        operation: "sync_grant",
        grantId: grant.id,
        grantStatus: "pending",
        expiresAt: null,
        requestedBy: Number(adminPersonId),
      });
      return { grantId: grant.id, syncTask: task as OutboxTaskFor<"sync_grant"> };
    });

    const blockerDb = openNamedDb(tdb.appUrl, "cycle-blocker");
    const offboardDb = openNamedDb(tdb.appUrl, "cycle-offboard");
    // Turns a lock cycle into a failed sync_grant instead of a hung test.
    const syncDb = openNamedDb(tdb.appUrl, "cycle-sync", { lockTimeoutMs: 3_000 });

    // Offboarding locks the person, then the auth users, then the grants: holding the target's auth
    // user parks offboarding between the person and the grant.
    let releaseBlocker: () => void = () => {};
    const blockerGate = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });
    let blockerHolds: () => void = () => {};
    const blockerReady = new Promise<void>((resolve) => {
      blockerHolds = resolve;
    });
    const blocker = blockerDb.transaction().execute(async (trx) => {
      await trx
        .selectFrom("auth_user")
        .select("id")
        .where("id", "=", target.userId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      blockerHolds();
      await blockerGate;
    });

    let offboarding: Promise<unknown> | undefined;
    let sync: Promise<unknown> | undefined;
    try {
      await Promise.race([blockerReady, blocker]);

      let offboardSettled = false;
      offboarding = Promise.allSettled([
        offboardPerson(
          offboardDb,
          adminActor,
          Number(target.personId),
          { justification: "Offboard during sync_grant" },
          { clock, outbox, connectorSchemas },
        ),
      ]).then(([outcome]) => outcome);
      void offboarding.then(() => {
        offboardSettled = true;
      });
      await waitForLockWait({
        observer: tdb.ownerDb,
        waiter: "cycle-offboard",
        blocker: "cycle-blocker",
        settled: () => offboardSettled,
      });

      let syncSettled = false;
      sync = Promise.allSettled([
        executeSyncGrant(
          {
            db: syncDb,
            clock,
            signal: new AbortController().signal,
            attempt: 1,
            retryCount: 0,
            retryLimit: 3,
          },
          syncTask,
          {
            reconcileConfig: minimalConfig,
            resolveConnector: () => new FakeConnector({ groups: { "/devs": "KC Developers" } }),
            supportsAccountCreation: () => true,
            outbox,
            notify: async () => {},
          },
        ),
      ]).then(([outcome]) => outcome);
      void sync.then(() => {
        syncSettled = true;
      });
      // Offboarding waits for the grant next, so sync_grant may wait on the person row it holds
      // only after letting the grant go.
      const syncWait = await waitForLockWait({
        observer: tdb.ownerDb,
        waiter: "cycle-sync",
        blocker: "cycle-offboard",
        settled: () => syncSettled,
      });
      if (syncWait === "waited") {
        expect(await grantLocksHeldBy(tdb.ownerDb, "cycle-sync")).toEqual([]);
      }
      releaseBlocker();

      const [syncOutcome, offboardOutcome] = await Promise.all([sync, offboarding]);
      expect(syncOutcome).toMatchObject({
        status: "rejected",
        reason: { kind: "retryable", code: "account_missing" },
      });
      expect(offboardOutcome).toMatchObject({
        status: "fulfilled",
        value: { status: "in_progress" },
      });

      const person = await db
        .selectFrom("person")
        .select("status")
        .where("id", "=", target.personId)
        .executeTakeFirstOrThrow();
      expect(person.status).toBe("disabled");
      const grant = await db
        .selectFrom("access_grant")
        .select(["status", "revoke_reason"])
        .where("id", "=", grantId)
        .executeTakeFirstOrThrow();
      expect(grant).toEqual({ status: "revoking", revoke_reason: "offboarding" });
      const revokeTasks = await db
        .selectFrom("outbox_task")
        .select("status")
        .where("operation", "=", "sync_grant")
        .where("grant_id", "=", grantId)
        .where("idempotency_key", "like", "sync_grant:%:revoking:%")
        .execute();
      expect(revokeTasks).toEqual([{ status: "queued" }]);
      const ensureTasks = await db
        .selectFrom("outbox_task")
        .select("status")
        .where("operation", "=", "ensure_account")
        .where("person_id", "=", target.personId)
        .execute();
      expect(ensureTasks).toEqual([]);
    } finally {
      releaseBlocker();
      await blocker.catch(() => {});
      await Promise.all([sync, offboarding]);
      await Promise.all([blockerDb.destroy(), offboardDb.destroy(), syncDb.destroy()]);
    }
  }, 20_000);

  it("retries without deadlock when retryOffboarding races with sync_grant failure hook", async () => {
    const target = await createPersonWithUser({
      login: "retry.deadlock",
      fullName: "Retry Deadlock",
      email: "retry.deadlock@example.com",
    });

    const grant = await db
      .insertInto("access_grant")
      .values({
        person_id: target.personId,
        entitlement_id: kcEntId,
        origin: "import",
        status: "active",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await offboardPerson(
      db,
      adminActor,
      Number(target.personId),
      { justification: "Initial offboard" },
      { clock, outbox, connectorSchemas },
    );

    const syncTaskRow = await db
      .selectFrom("outbox_task")
      .selectAll()
      .where("operation", "=", "sync_grant")
      .where("grant_id", "=", grant.id)
      .orderBy("id", "desc")
      .executeTakeFirstOrThrow();

    await db
      .updateTable("outbox_task")
      .set({
        status: "failed",
        last_error: "Simulated failure",
        result: { kind: "retryable", code: "system_unavailable" },
        finished_at: clock.now(),
      })
      .where("id", "=", syncTaskRow.id)
      .execute();

    const syncTask: OutboxTaskFor<"sync_grant"> = {
      id: syncTaskRow.id,
      operation: "sync_grant",
      grantId: grant.id,
      personId: syncTaskRow.person_id,
      systemId: syncTaskRow.system_id,
      entitlementId: syncTaskRow.entitlement_id,
      notificationId: syncTaskRow.notification_id,
      driftEventId: syncTaskRow.drift_event_id,
      payload: syncTaskRow.payload,
      idempotencyKey: syncTaskRow.idempotency_key,
      status: "failed",
      attempts: 1,
      lastError: "Simulated failure",
      result: { kind: "retryable", code: "system_unavailable" },
      requestedBy: syncTaskRow.requested_by,
      createdAt: syncTaskRow.created_at,
      finishedAt: clock.now(),
    };

    let signalGrantLocked!: () => void;
    const grantLocked = new Promise<void>((resolve) => {
      signalGrantLocked = resolve;
    });
    let releaseFailureHook!: () => void;
    const failureHookGate = new Promise<void>((resolve) => {
      releaseFailureHook = resolve;
    });

    const failureHookPromise = db.transaction().execute(async (trx) => {
      await failSyncGrant(
        trx,
        syncTask,
        { kind: "retryable", code: "system_unavailable", message: "Simulated failure" },
        { notify: async () => {} },
        { clock },
      );
      signalGrantLocked();
      await failureHookGate;
      await recalculateOffboardingStatus(trx, target.personId, clock.now());
    });

    await grantLocked;
    const timer = setTimeout(() => releaseFailureHook(), 150);
    const retryPromise = retryOffboarding(db, adminActor, Number(target.personId), {
      clock,
      outbox,
      connectorSchemas,
    }).finally(() => clearTimeout(timer));

    const [failureRes, retryRes] = await Promise.all([failureHookPromise, retryPromise]);
    expect(failureRes).toBeUndefined();
    expect(retryRes.tasks).toHaveLength(1);
  });

  it("includes pre-existing revoking grants from other reasons in offboarding progress", async () => {
    const target = await createPersonWithUser({
      login: "pre.revoking",
      fullName: "Pre Revoking",
      email: "pre.revoking@example.com",
    });

    const manualRevokingGrant = await db
      .insertInto("access_grant")
      .values({
        person_id: target.personId,
        entitlement_id: kcEntId,
        origin: "import",
        status: "revoking",
        revoke_reason: "manual",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const detail = await offboardPerson(
      db,
      adminActor,
      Number(target.personId),
      { justification: "Leaving while manual revoke in flight" },
      { clock, outbox, connectorSchemas },
    );
    expect(detail.status).toBe("in_progress");

    const progress = await loadOffboardingProgress(db, target.personId);
    expect(progress?.status).toBe("in_progress");
    expect(progress?.grants).toHaveLength(1);
    expect(progress?.grants[0]).toMatchObject({
      grantId: Number(manualRevokingGrant.id),
      status: "revoking",
    });
  });

  it("records unconfiguredAccountSystemCodes in audit when an external account lacks a connector schema", async () => {
    const target = await createPersonWithUser({
      login: "unconfigured.sys",
      fullName: "Unconfigured System User",
      email: "unconfigured.sys@example.com",
    });

    const customSys = await db
      .insertInto("target_system")
      .values({
        code: "unconfigured-sys",
        name: "Unconfigured",
        connector_type: "keycloak",
        mark: 3,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("external_account")
      .values({
        system_id: customSys.id,
        external_id: "ext-unconf-1",
        login: "unconfigured.sys",
        person_id: target.personId,
      })
      .execute();

    await offboardPerson(
      db,
      adminActor,
      Number(target.personId),
      { justification: "Missing schema test" },
      { clock, outbox, connectorSchemas },
    );

    const disableTasks = await db
      .selectFrom("outbox_task")
      .select("id")
      .where("operation", "=", "disable_account")
      .where("person_id", "=", target.personId)
      .execute();
    expect(disableTasks).toHaveLength(0);

    const auditEvent = await db
      .selectFrom("audit_event")
      .select("details")
      .where("action", "=", AUDIT_ACTION.PERSON_OFFBOARDED)
      .where("object_type", "=", AUDIT_OBJECT_TYPE.PERSON)
      .where("object_id", "=", target.personId)
      .executeTakeFirstOrThrow();
    expect(auditEvent.details).toMatchObject({
      unconfiguredAccountSystemCodes: ["unconfigured-sys"],
    });
  });

  it("closes the access request whose grant was still pending when the person is offboarded", async () => {
    const target = await createPersonWithUser({
      login: "pending.grant.offboard",
      fullName: "Pending Grant Offboard",
      email: "pending.grant.offboard@example.com",
    });
    const request = await db
      .insertInto("request")
      .values({
        kind: "access",
        author_id: target.personId,
        beneficiary_id: target.personId,
        justification: "Need access",
        status: "in_progress",
        created_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const item = await db
      .insertInto("request_item")
      .values({
        request_id: request.id,
        entitlement_id: kcEntId,
        kind: "grant",
        status: "approved",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const grant = await db
      .insertInto("access_grant")
      .values({
        person_id: target.personId,
        entitlement_id: kcEntId,
        request_item_id: item.id,
        origin: "request",
        status: "pending",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await offboardPerson(
      db,
      adminActor,
      Number(target.personId),
      { justification: "Leaving before the grant arrived" },
      { clock, outbox, connectorSchemas },
    );

    const grantRow = await db
      .selectFrom("access_grant")
      .select(["status", "revoke_reason"])
      .where("id", "=", grant.id)
      .executeTakeFirstOrThrow();
    expect(grantRow).toEqual({ status: "revoking", revoke_reason: "offboarding" });
    const itemRow = await db
      .selectFrom("request_item")
      .select(["status", "cancel_reason"])
      .where("id", "=", item.id)
      .executeTakeFirstOrThrow();
    expect(itemRow).toEqual({ status: "cancelled", cancel_reason: "offboarding" });
    const requestRow = await db
      .selectFrom("request")
      .select(["status", "closed_at"])
      .where("id", "=", request.id)
      .executeTakeFirstOrThrow();
    expect(requestRow.status).toBe("cancelled");
    expect(requestRow.closed_at).not.toBeNull();
    const cancelAudit = await db
      .selectFrom("audit_event")
      .select("details")
      .where("action", "=", AUDIT_ACTION.REQUEST_ITEM_CANCELLED)
      .where("object_type", "=", AUDIT_OBJECT_TYPE.REQUEST_ITEM)
      .where("object_id", "=", item.id)
      .executeTakeFirstOrThrow();
    expect(cancelAudit.details).toMatchObject({ reason: "offboarding", grantId: Number(grant.id) });
  });

  it("revokes a failed grant on offboarding, so a later admin retry cannot grant it again", async () => {
    const target = await createPersonWithUser({
      login: "failed.grant.offboard",
      fullName: "Failed Grant Offboard",
      email: "failed.grant.offboard@example.com",
    });
    await db
      .insertInto("external_account")
      .values({
        system_id: kcSystemId,
        external_id: "ext-failed-grant",
        login: "failed.grant.offboard",
        person_id: target.personId,
      })
      .execute();
    const request = await db
      .insertInto("request")
      .values({
        kind: "access",
        author_id: target.personId,
        beneficiary_id: target.personId,
        justification: "Need access",
        status: "failed",
        created_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const item = await db
      .insertInto("request_item")
      .values({ request_id: request.id, entitlement_id: kcEntId, kind: "grant", status: "failed" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const grant = await db
      .insertInto("access_grant")
      .values({
        person_id: target.personId,
        entitlement_id: kcEntId,
        request_item_id: item.id,
        origin: "request",
        status: "failed",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await offboardPerson(
      db,
      adminActor,
      Number(target.personId),
      { justification: "Leaving with a failed grant" },
      { clock, outbox, connectorSchemas },
    );
    await retryGrant(db, adminActor, Number(grant.id), { clock, outbox });

    let grantCalls = 0;
    class CountingConnector extends FakeConnector {
      override async grant(...args: Parameters<FakeConnector["grant"]>) {
        grantCalls += 1;
        return super.grant(...args);
      }
    }
    const connector = new CountingConnector({
      accounts: [{ externalId: "ext-failed-grant", login: "failed.grant.offboard" }],
      groups: { "/devs": "KC Developers" },
    });
    const tasks = await db
      .selectFrom("outbox_task")
      .select("id")
      .where("operation", "=", "sync_grant")
      .where("grant_id", "=", grant.id)
      .orderBy("id", "asc")
      .execute();
    for (const task of tasks) {
      await executeSyncGrant(
        {
          db,
          clock,
          signal: new AbortController().signal,
          attempt: 1,
          retryCount: 0,
          retryLimit: 3,
        },
        { id: task.id, operation: "sync_grant", grantId: grant.id } as OutboxTaskFor<"sync_grant">,
        {
          resolveConnector: () => connector,
          outbox,
          notify: async () => {},
          reconcileConfig: minimalConfig,
        },
      );
    }

    expect(grantCalls).toBe(0);
    const grantRow = await db
      .selectFrom("access_grant")
      .select(["status", "revoke_reason"])
      .where("id", "=", grant.id)
      .executeTakeFirstOrThrow();
    expect(grantRow).toEqual({ status: "revoked", revoke_reason: "offboarding" });
    const itemRow = await db
      .selectFrom("request_item")
      .select(["status", "cancel_reason"])
      .where("id", "=", item.id)
      .executeTakeFirstOrThrow();
    expect(itemRow).toEqual({ status: "cancelled", cancel_reason: "offboarding" });
    const requestRow = await db
      .selectFrom("request")
      .select("status")
      .where("id", "=", request.id)
      .executeTakeFirstOrThrow();
    expect(requestRow.status).toBe("cancelled");
  });

  it("revokes only the newest failed grant of an access on offboarding and closes an older one, which a retry never grants", async () => {
    const target = await createPersonWithUser({
      login: "failed.twice.offboard",
      fullName: "Failed Twice Offboard",
      email: "failed.twice.offboard@example.com",
    });
    await db
      .insertInto("external_account")
      .values({
        system_id: kcSystemId,
        external_id: "ext-failed-twice",
        login: "failed.twice.offboard",
        person_id: target.personId,
      })
      .execute();

    async function insertFailedGrant() {
      const request = await db
        .insertInto("request")
        .values({
          kind: "access",
          author_id: target.personId,
          beneficiary_id: target.personId,
          justification: "Need access",
          status: "failed",
          created_at: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const item = await db
        .insertInto("request_item")
        .values({
          request_id: request.id,
          entitlement_id: kcEntId,
          kind: "grant",
          status: "failed",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const grant = await db
        .insertInto("access_grant")
        .values({
          person_id: target.personId,
          entitlement_id: kcEntId,
          request_item_id: item.id,
          origin: "request",
          status: "failed",
          valid_from: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return { requestId: request.id, itemId: item.id, grantId: grant.id };
    }
    const grantRow = (id: string) =>
      db
        .selectFrom("access_grant")
        .select(["status", "revoke_reason"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
    const itemRow = (id: string) =>
      db
        .selectFrom("request_item")
        .select(["status", "cancel_reason"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
    const requestStatus = async (id: string) =>
      (
        await db
          .selectFrom("request")
          .select("status")
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).status;

    const older = await insertFailedGrant();
    const newer = await insertFailedGrant();

    await offboardPerson(
      db,
      adminActor,
      Number(target.personId),
      { justification: "Leaving with two failed grants" },
      { clock, outbox, connectorSchemas },
    );

    expect(await grantRow(newer.grantId)).toEqual({
      status: "revoking",
      revoke_reason: "offboarding",
    });
    expect(await itemRow(newer.itemId)).toEqual({
      status: "cancelled",
      cancel_reason: "offboarding",
    });
    expect(await grantRow(older.grantId)).toEqual({
      status: "revoked",
      revoke_reason: "offboarding",
    });
    expect(await itemRow(older.itemId)).toEqual({
      status: "cancelled",
      cancel_reason: "offboarding",
    });
    expect(await requestStatus(older.requestId)).toBe("cancelled");

    await expect(
      retryGrant(db, adminActor, Number(older.grantId), { clock, outbox }),
    ).rejects.toMatchObject({ code: "conflict", details: { reason: "not_retryable" } });

    let grantCalls = 0;
    class CountingConnector extends FakeConnector {
      override async grant(...args: Parameters<FakeConnector["grant"]>) {
        grantCalls += 1;
        return super.grant(...args);
      }
    }
    const connector = new CountingConnector({
      accounts: [{ externalId: "ext-failed-twice", login: "failed.twice.offboard" }],
      groups: { "/devs": "KC Developers" },
    });
    async function drainSyncGrant(grantId: string) {
      let lastTaskId = "0";
      for (let round = 0; round < 5; round += 1) {
        const tasks = await db
          .selectFrom("outbox_task")
          .select("id")
          .where("operation", "=", "sync_grant")
          .where("grant_id", "=", grantId)
          .where("id", ">", lastTaskId)
          .orderBy("id", "asc")
          .execute();
        if (tasks.length === 0) {
          return;
        }
        for (const task of tasks) {
          await executeSyncGrant(
            {
              db,
              clock,
              signal: new AbortController().signal,
              attempt: 1,
              retryCount: 0,
              retryLimit: 3,
            },
            { id: task.id, operation: "sync_grant", grantId } as OutboxTaskFor<"sync_grant">,
            {
              resolveConnector: () => connector,
              outbox,
              notify: async () => {},
              reconcileConfig: minimalConfig,
            },
          );
          lastTaskId = task.id;
        }
      }
      throw new Error(`sync_grant jobs of grant ${grantId} kept coming`);
    }

    await drainSyncGrant(newer.grantId);
    expect(await grantRow(newer.grantId)).toEqual({
      status: "revoked",
      revoke_reason: "offboarding",
    });
    expect(grantCalls).toBe(0);
  });

  it("keeps offboarding failed and allows retry when an already-disabled account has remaining memberships", async () => {
    const target = await createPersonWithUser({
      login: "partial.memberships.offboard",
      fullName: "Partial Memberships Offboard",
      email: "partial.memberships.offboard@example.com",
    });
    const ext = await db
      .insertInto("external_account")
      .values({
        system_id: kcSystemId,
        external_id: "kc-partial-memberships",
        login: "partial.memberships.offboard",
        person_id: target.personId,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const req = await offboardPerson(
      db,
      adminActor,
      Number(target.personId),
      { justification: "Partial membership cleanup test" },
      { clock, outbox, connectorSchemas },
    );

    const disableTask = await db
      .selectFrom("outbox_task")
      .select("id")
      .where("operation", "=", "disable_account")
      .where("person_id", "=", target.personId)
      .where("system_id", "=", kcSystemId)
      .executeTakeFirstOrThrow();

    // Account is already disabled, but one snapshot membership failed to revoke.
    await db
      .updateTable("external_account")
      .set({ disabled_at: clock.now() })
      .where("id", "=", ext.id)
      .execute();
    await db
      .updateTable("outbox_task")
      .set({
        status: "failed",
        last_error: "Failed to remove 1 membership",
        result: {
          kind: "permanent",
          code: "system_denied",
          externalId: "kc-partial-memberships",
          removedMemberships: ["/extra-a", "/extra-c"],
          remainingMemberships: [{ object: "/extra-b", name: "Extra B", reason: "system_denied" }],
        },
        finished_at: clock.now(),
      })
      .where("id", "=", disableTask.id)
      .execute();

    const failedStatus = await db
      .transaction()
      .execute((trx) => recalculateOffboardingStatus(trx, target.personId, clock.now()));
    expect(failedStatus).toBe("failed");

    const failedProgress = await loadOffboardingProgress(db, target.personId);
    expect(failedProgress?.status).toBe("failed");
    expect(failedProgress?.accounts).toHaveLength(1);
    expect(failedProgress?.accounts[0]).toMatchObject({
      status: "failed",
      error: "system_denied",
      removedMemberships: ["/extra-a", "/extra-c"],
      remainingMemberships: [{ object: "/extra-b", name: "Extra B", reason: "system_denied" }],
    });

    // Retry must enqueue a new disable_account task even though disabled_at is already set.
    const retryRes = await retryOffboarding(db, adminActor, Number(target.personId), {
      clock,
      outbox,
      connectorSchemas,
    });
    expect(retryRes.tasks).toHaveLength(1);

    const retryTaskId = String(retryRes.tasks[0]);
    await db
      .updateTable("outbox_task")
      .set({
        status: "done",
        result: {
          result: "changed",
          externalId: "kc-partial-memberships",
          removedMemberships: ["/extra-b"],
        },
        finished_at: clock.now(),
      })
      .where("id", "=", retryTaskId)
      .execute();

    const completedStatus = await db
      .transaction()
      .execute((trx) => recalculateOffboardingStatus(trx, target.personId, clock.now()));
    expect(completedStatus).toBe("completed");

    const completedProgress = await loadOffboardingProgress(db, target.personId);
    expect(completedProgress?.requestId).toBe(req.id);
    expect(completedProgress?.status).toBe("completed");
    expect(completedProgress?.accounts[0]).toMatchObject({
      status: "done",
      removedMemberships: ["/extra-a", "/extra-b", "/extra-c"],
    });
    expect(
      Object.getOwnPropertyDescriptor(completedProgress?.accounts[0], "remainingMemberships")
        ?.value,
    ).toBeUndefined();
  });

  it("transfers all system and direct entitlement ownerships via defaultToPersonId and excludes them from ownerlessEntitlementIds", async () => {
    const leaver = await createPersonWithUser({
      login: "handoff.default.leaver",
      fullName: "Handoff Default Leaver",
      email: "handoff.default.leaver@example.com",
    });
    const successor = await createPersonWithUser({
      login: "handoff.default.next",
      fullName: "Handoff Default Next",
      email: "handoff.default.next@example.com",
    });

    const dedicatedSys = await db
      .insertInto("target_system")
      .values({
        code: "handoff-sys-def",
        name: "Handoff Sys Def",
        connector_type: "gitlab",
        mark: 1,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const dedicatedSysEnt = await db
      .insertInto("entitlement")
      .values({
        system_id: dedicatedSys.id,
        code: "handoff-sys-def-ent",
        name: "Handoff Sys Def Ent",
        external_ref: { object: "group:def" },
        approval_class: "standard",
        term_policy: "perpetual",
        reconcile_mode: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const directEnt = await db
      .insertInto("entitlement")
      .values({
        system_id: passiveSystemId,
        code: "handoff-direct-def",
        name: "Handoff Direct Def",
        external_ref: { object: "group:direct-def" },
        approval_class: "standard",
        term_policy: "perpetual",
        reconcile_mode: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("system_owner")
      .values({ system_id: dedicatedSys.id, person_id: leaver.personId })
      .execute();
    await db
      .insertInto("entitlement_owner")
      .values({ entitlement_id: directEnt.id, person_id: leaver.personId })
      .execute();

    const cardBefore = await getPersonCard(db, adminActor, Number(leaver.personId), { clock });
    expect(cardBefore.ownedSystems).toEqual([
      expect.objectContaining({ code: "handoff-sys-def", name: "Handoff Sys Def" }),
    ]);
    expect(cardBefore.owns.filter((o) => !o.inherited).map((o) => o.id)).toEqual([
      Number(directEnt.id),
    ]);

    await offboardPerson(
      db,
      adminActor,
      Number(leaver.personId),
      {
        justification: "Default ownership handoff",
        ownershipTransfer: { defaultToPersonId: Number(successor.personId) },
      },
      { clock, outbox, connectorSchemas },
    );

    const leaverSysOwners = await db
      .selectFrom("system_owner")
      .selectAll()
      .where("person_id", "=", leaver.personId)
      .execute();
    const leaverEntOwners = await db
      .selectFrom("entitlement_owner")
      .selectAll()
      .where("person_id", "=", leaver.personId)
      .execute();
    expect(leaverSysOwners).toHaveLength(0);
    expect(leaverEntOwners).toHaveLength(0);

    const successorCard = await getPersonCard(db, adminActor, Number(successor.personId), {
      clock,
    });
    expect(successorCard.ownedSystems?.map((s) => s.code)).toContain("handoff-sys-def");
    expect(successorCard.owns.some((o) => o.id === Number(directEnt.id) && !o.inherited)).toBe(
      true,
    );
    expect(successorCard.owns.some((o) => o.id === Number(dedicatedSysEnt.id) && o.inherited)).toBe(
      true,
    );

    const auditEvent = await db
      .selectFrom("audit_event")
      .select("details")
      .where("action", "=", AUDIT_ACTION.PERSON_OFFBOARDED)
      .where("object_id", "=", leaver.personId)
      .executeTakeFirstOrThrow();
    const details = auditEvent.details as Record<string, unknown>;
    expect(details.ownerlessEntitlementIds).toEqual([]);
    expect(details.transferredSystemOwnerships).toEqual([
      {
        systemId: Number(dedicatedSys.id),
        systemCode: "handoff-sys-def",
        systemName: "Handoff Sys Def",
        toPersonId: Number(successor.personId),
        toPersonLogin: "handoff.default.next",
        toPersonName: "Handoff Default Next",
      },
    ]);
    expect(details.transferredEntitlementOwnerships).toEqual([
      {
        entitlementId: Number(directEnt.id),
        entitlementCode: "handoff-direct-def",
        entitlementName: "Handoff Direct Def",
        systemCode: "passive",
        toPersonId: Number(successor.personId),
        toPersonLogin: "handoff.default.next",
        toPersonName: "Handoff Default Next",
      },
    ]);
  });

  it("supports per-system and per-entitlement handoff, handles existing co-owners without duplicates, and leaves unselected items ownerless", async () => {
    const leaver = await createPersonWithUser({
      login: "handoff.per.leaver",
      fullName: "Handoff Per Leaver",
      email: "handoff.per.leaver@example.com",
    });
    const coOwner = await createPersonWithUser({
      login: "handoff.per.coowner",
      fullName: "Handoff Per CoOwner",
      email: "handoff.per.coowner@example.com",
    });
    const entNext = await createPersonWithUser({
      login: "handoff.per.entnext",
      fullName: "Handoff Per EntNext",
      email: "handoff.per.entnext@example.com",
    });

    const sysA = await db
      .insertInto("target_system")
      .values({
        code: "handoff-sys-a",
        name: "Handoff Sys A",
        connector_type: "gitlab",
        mark: 2,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const sysB = await db
      .insertInto("target_system")
      .values({
        code: "handoff-sys-b",
        name: "Handoff Sys B",
        connector_type: "gitlab",
        mark: 3,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const sysAEnt = await db
      .insertInto("entitlement")
      .values({
        system_id: sysA.id,
        code: "handoff-sys-a-ent",
        name: "Handoff Sys A Ent",
        external_ref: { object: "group:a" },
        approval_class: "standard",
        term_policy: "perpetual",
        reconcile_mode: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const sysBEnt = await db
      .insertInto("entitlement")
      .values({
        system_id: sysB.id,
        code: "handoff-sys-b-ent",
        name: "Handoff Sys B Ent",
        external_ref: { object: "group:b" },
        approval_class: "standard",
        term_policy: "perpetual",
        reconcile_mode: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const directEnt = await db
      .insertInto("entitlement")
      .values({
        system_id: passiveSystemId,
        code: "handoff-direct-per",
        name: "Handoff Direct Per",
        external_ref: { object: "group:direct-per" },
        approval_class: "standard",
        term_policy: "perpetual",
        reconcile_mode: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    // coOwner already co-owns sysA and directEnt? Put coOwner on sysA to test ON CONFLICT DO NOTHING.
    await db
      .insertInto("system_owner")
      .values([
        { system_id: sysA.id, person_id: leaver.personId },
        { system_id: sysA.id, person_id: coOwner.personId },
        { system_id: sysB.id, person_id: leaver.personId },
      ])
      .execute();
    await db
      .insertInto("entitlement_owner")
      .values([
        { entitlement_id: directEnt.id, person_id: leaver.personId },
        { entitlement_id: directEnt.id, person_id: entNext.personId },
      ])
      .execute();

    await offboardPerson(
      db,
      adminActor,
      Number(leaver.personId),
      {
        justification: "Selective handoff",
        ownershipTransfer: {
          systems: [{ systemCode: "handoff-sys-a", toPersonId: Number(coOwner.personId) }],
          entitlements: [
            { entitlementId: Number(directEnt.id), toPersonId: Number(entNext.personId) },
          ],
        },
      },
      { clock, outbox, connectorSchemas },
    );

    const sysAOwners = await db
      .selectFrom("system_owner")
      .select("person_id")
      .where("system_id", "=", sysA.id)
      .execute();
    expect(sysAOwners.map((r) => r.person_id)).toEqual([coOwner.personId]);

    const sysBOwners = await db
      .selectFrom("system_owner")
      .select("person_id")
      .where("system_id", "=", sysB.id)
      .execute();
    expect(sysBOwners).toHaveLength(0);

    const directOwners = await db
      .selectFrom("entitlement_owner")
      .select("person_id")
      .where("entitlement_id", "=", directEnt.id)
      .execute();
    expect(directOwners.map((r) => r.person_id)).toEqual([entNext.personId]);

    const auditEvent = await db
      .selectFrom("audit_event")
      .select("details")
      .where("action", "=", AUDIT_ACTION.PERSON_OFFBOARDED)
      .where("object_id", "=", leaver.personId)
      .executeTakeFirstOrThrow();
    const details = auditEvent.details as Record<string, unknown>;
    expect(details.ownerlessEntitlementIds).toEqual([Number(sysBEnt.id)]);
    expect(details.ownerlessEntitlementIds).not.toContain(Number(sysAEnt.id));
    expect(details.ownerlessEntitlementIds).not.toContain(Number(directEnt.id));
    expect(details.transferredSystemOwnerships).toHaveLength(1);
    expect(details.transferredEntitlementOwnerships).toHaveLength(1);
  });

  async function createOwnershipSystem(code: string): Promise<{ id: string; code: string }> {
    const row = await db
      .insertInto("target_system")
      .values({ code, name: `Name ${code}`, connector_type: "gitlab", mark: 1 })
      .returning("id")
      .executeTakeFirstOrThrow();
    return { id: row.id, code };
  }

  async function createOwnershipEntitlement(systemId: string, code: string): Promise<string> {
    const row = await db
      .insertInto("entitlement")
      .values({
        system_id: systemId,
        code,
        name: `Name ${code}`,
        external_ref: { object: `group:${code}` },
        approval_class: "standard",
        term_policy: "perpetual",
        reconcile_mode: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return row.id;
  }

  async function readItemOwnerIds(entitlementId: string): Promise<string[]> {
    const rows = await db
      .selectFrom("entitlement_owner")
      .select("person_id")
      .where("entitlement_id", "=", entitlementId)
      .orderBy("person_id", "asc")
      .execute();
    return rows.map((r) => r.person_id);
  }

  it("hands a directly owned item to the chosen successor when the leaver also owns its system", async () => {
    const leaver = await createPersonWithUser({
      login: "handoff.dual.leaver",
      fullName: "Handoff Dual Leaver",
      email: "handoff.dual.leaver@example.com",
    });
    const coOwner = await createPersonWithUser({
      login: "handoff.dual.coowner",
      fullName: "Handoff Dual Coowner",
      email: "handoff.dual.coowner@example.com",
    });
    const successor = await createPersonWithUser({
      login: "handoff.dual.next",
      fullName: "Handoff Dual Next",
      email: "handoff.dual.next@example.com",
    });
    const system = await createOwnershipSystem("handoff-sys-dual");
    const itemId = await createOwnershipEntitlement(system.id, "handoff-dual-item");
    await db
      .insertInto("system_owner")
      .values([
        { system_id: system.id, person_id: leaver.personId },
        { system_id: system.id, person_id: coOwner.personId },
      ])
      .execute();
    await db
      .insertInto("entitlement_owner")
      .values({ entitlement_id: itemId, person_id: leaver.personId })
      .execute();

    const card = await getPersonCard(db, adminActor, Number(leaver.personId), { clock });
    // The offboarding dialog lists a successor selector for every owned system and for every
    // `owns` row that is not inherited; the admin picks the same successor everywhere here.
    const toPersonId = Number(successor.personId);
    const selected = {
      systems: (card.ownedSystems ?? []).map((s) => ({ systemCode: s.code, toPersonId })),
      entitlements: card.owns
        .filter((o) => !o.inherited)
        .map((o) => ({ entitlementId: o.id, toPersonId })),
    };
    expect(selected.entitlements.map((e) => e.entitlementId)).toEqual([Number(itemId)]);

    await offboardPerson(
      db,
      adminActor,
      Number(leaver.personId),
      { justification: "Dual ownership handoff", ownershipTransfer: selected },
      { clock, outbox, connectorSchemas },
    );

    expect(await readItemOwnerIds(itemId)).toEqual([successor.personId]);
    const systemOwners = await db
      .selectFrom("system_owner")
      .select("person_id")
      .where("system_id", "=", system.id)
      .orderBy("person_id", "asc")
      .execute();
    expect(systemOwners.map((r) => r.person_id)).toEqual(
      [coOwner.personId, successor.personId].sort((a, b) => Number(a) - Number(b)),
    );
  });

  it("records a direct item ownership removed without a successor as a fallback to the system owners", async () => {
    const leaver = await createPersonWithUser({
      login: "handoff.fallback.leaver",
      fullName: "Handoff Fallback Leaver",
      email: "handoff.fallback.leaver@example.com",
    });
    const coOwner = await createPersonWithUser({
      login: "handoff.fallback.coowner",
      fullName: "Handoff Fallback Coowner",
      email: "handoff.fallback.coowner@example.com",
    });
    const itemCoOwner = await createPersonWithUser({
      login: "handoff.fallback.itemco",
      fullName: "Handoff Fallback Item Coowner",
      email: "handoff.fallback.itemco@example.com",
    });
    const successor = await createPersonWithUser({
      login: "handoff.fallback.next",
      fullName: "Handoff Fallback Next",
      email: "handoff.fallback.next@example.com",
    });
    const sharedSystem = await createOwnershipSystem("handoff-sys-fallback");
    const bareSystem = await createOwnershipSystem("handoff-sys-bare");
    const fallbackItem = await createOwnershipEntitlement(sharedSystem.id, "handoff-fb-dual");
    const handedItem = await createOwnershipEntitlement(sharedSystem.id, "handoff-fb-handed");
    const keptItem = await createOwnershipEntitlement(sharedSystem.id, "handoff-fb-kept");
    const ownerlessItem = await createOwnershipEntitlement(bareSystem.id, "handoff-fb-bare");
    await db
      .insertInto("system_owner")
      .values([
        { system_id: sharedSystem.id, person_id: leaver.personId },
        { system_id: sharedSystem.id, person_id: coOwner.personId },
      ])
      .execute();
    await db
      .insertInto("entitlement_owner")
      .values([
        { entitlement_id: fallbackItem, person_id: leaver.personId },
        { entitlement_id: handedItem, person_id: leaver.personId },
        { entitlement_id: keptItem, person_id: leaver.personId },
        { entitlement_id: keptItem, person_id: itemCoOwner.personId },
        { entitlement_id: ownerlessItem, person_id: leaver.personId },
      ])
      .execute();

    await offboardPerson(
      db,
      adminActor,
      Number(leaver.personId),
      {
        justification: "Partial dual ownership handoff",
        ownershipTransfer: {
          entitlements: [
            { entitlementId: Number(handedItem), toPersonId: Number(successor.personId) },
          ],
        },
      },
      { clock, outbox, connectorSchemas },
    );

    expect(await readItemOwnerIds(handedItem)).toEqual([successor.personId]);
    expect(await readItemOwnerIds(fallbackItem)).toEqual([]);

    const auditEvent = await db
      .selectFrom("audit_event")
      .select("details")
      .where("action", "=", AUDIT_ACTION.PERSON_OFFBOARDED)
      .where("object_id", "=", leaver.personId)
      .executeTakeFirstOrThrow();
    const details = auditEvent.details as Record<string, unknown>;
    expect(details.systemOwnerFallbackEntitlementIds).toEqual([Number(fallbackItem)]);
    expect(details.ownerlessEntitlementIds).toEqual([Number(ownerlessItem)]);
  });

  it("fails closed on invalid ownership transfer recipients, duplicates, and non-owned resources without mutating state", async () => {
    const leaver = await createPersonWithUser({
      login: "handoff.fail.leaver",
      fullName: "Handoff Fail Leaver",
      email: "handoff.fail.leaver@example.com",
    });
    const activePerson = await createPersonWithUser({
      login: "handoff.fail.active",
      fullName: "Handoff Fail Active",
      email: "handoff.fail.active@example.com",
    });
    const disabledPerson = await db
      .insertInto("person")
      .values({
        login: "handoff.fail.disabled",
        full_name: "Handoff Fail Disabled",
        email: "handoff.fail.disabled@example.com",
        kind: "employee",
        status: "disabled",
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const mergedPerson = await db
      .insertInto("person")
      .values({
        login: "handoff.fail.merged",
        full_name: "Handoff Fail Merged",
        email: null,
        kind: "legacy",
        status: "disabled",
        disabled_at: clock.now(),
        merged_into: activePerson.personId,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const pendingPerson = await db
      .insertInto("person")
      .values({
        login: "handoff.fail.pending",
        full_name: "Handoff Fail Pending",
        email: "handoff.fail.pending@example.com",
        kind: "employee",
        status: "pending",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const ownedSys = await db
      .insertInto("target_system")
      .values({
        code: "handoff-fail-sys",
        name: "Handoff Fail Sys",
        connector_type: "gitlab",
        mark: 4,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const inheritedEnt = await db
      .insertInto("entitlement")
      .values({
        system_id: ownedSys.id,
        code: "handoff-fail-inherited",
        name: "Handoff Fail Inherited",
        external_ref: { object: "group:fail-inherited" },
        approval_class: "standard",
        term_policy: "perpetual",
        reconcile_mode: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("system_owner")
      .values({ system_id: ownedSys.id, person_id: leaver.personId })
      .execute();

    // Self transfer
    await expect(
      offboardPerson(
        db,
        adminActor,
        Number(leaver.personId),
        {
          justification: "Self transfer",
          ownershipTransfer: { defaultToPersonId: Number(leaver.personId) },
        },
        { clock, outbox, connectorSchemas },
      ),
    ).rejects.toMatchObject({ code: "validation" });

    // Disabled recipient
    await expect(
      offboardPerson(
        db,
        adminActor,
        Number(leaver.personId),
        {
          justification: "Disabled recipient",
          ownershipTransfer: { defaultToPersonId: Number(disabledPerson.id) },
        },
        { clock, outbox, connectorSchemas },
      ),
    ).rejects.toMatchObject({ code: "conflict", details: { reason: "person_disabled" } });

    // Merged recipient
    await expect(
      offboardPerson(
        db,
        adminActor,
        Number(leaver.personId),
        {
          justification: "Merged recipient",
          ownershipTransfer: { defaultToPersonId: Number(mergedPerson.id) },
        },
        { clock, outbox, connectorSchemas },
      ),
    ).rejects.toMatchObject({ code: "conflict", details: { reason: "person_merged" } });

    // Pending recipient
    await expect(
      offboardPerson(
        db,
        adminActor,
        Number(leaver.personId),
        {
          justification: "Pending recipient",
          ownershipTransfer: { defaultToPersonId: Number(pendingPerson.id) },
        },
        { clock, outbox, connectorSchemas },
      ),
    ).rejects.toMatchObject({ code: "validation" });

    // Unknown recipient
    await expect(
      offboardPerson(
        db,
        adminActor,
        Number(leaver.personId),
        {
          justification: "Unknown recipient",
          ownershipTransfer: { defaultToPersonId: 999_999_991 },
        },
        { clock, outbox, connectorSchemas },
      ),
    ).rejects.toMatchObject({ code: "validation" });

    // Duplicate systemCode
    await expect(
      offboardPerson(
        db,
        adminActor,
        Number(leaver.personId),
        {
          justification: "Duplicate system",
          ownershipTransfer: {
            systems: [
              { systemCode: "handoff-fail-sys", toPersonId: Number(activePerson.personId) },
              { systemCode: "handoff-fail-sys", toPersonId: Number(activePerson.personId) },
            ],
          },
        },
        { clock, outbox, connectorSchemas },
      ),
    ).rejects.toMatchObject({ code: "validation" });

    // System not owned by leaver
    await expect(
      offboardPerson(
        db,
        adminActor,
        Number(leaver.personId),
        {
          justification: "Unowned system",
          ownershipTransfer: {
            systems: [{ systemCode: "gitlab", toPersonId: Number(activePerson.personId) }],
          },
        },
        { clock, outbox, connectorSchemas },
      ),
    ).rejects.toMatchObject({ code: "validation" });

    // Entitlement only inherited via system_owner, not directly owned
    await expect(
      offboardPerson(
        db,
        adminActor,
        Number(leaver.personId),
        {
          justification: "Inherited entitlement",
          ownershipTransfer: {
            entitlements: [
              { entitlementId: Number(inheritedEnt.id), toPersonId: Number(activePerson.personId) },
            ],
          },
        },
        { clock, outbox, connectorSchemas },
      ),
    ).rejects.toMatchObject({ code: "validation" });

    // Verify leaver is still active and still owns the system (no partial mutation)
    const leaverRow = await db
      .selectFrom("person")
      .select("status")
      .where("id", "=", leaver.personId)
      .executeTakeFirstOrThrow();
    expect(leaverRow.status).toBe("active");

    const stillOwned = await db
      .selectFrom("system_owner")
      .select("person_id")
      .where("system_id", "=", ownedSys.id)
      .execute();
    expect(stillOwned.map((r) => r.person_id)).toEqual([leaver.personId]);

    const auditCount = await db
      .selectFrom("audit_event")
      .select((eb) => eb.fn.count<string>("id").as("cnt"))
      .where("action", "=", AUDIT_ACTION.PERSON_OFFBOARDED)
      .where("object_id", "=", leaver.personId)
      .executeTakeFirstOrThrow();
    expect(Number(auditCount.cnt)).toBe(0);
  });

  it("retires owned service identities without a successor in the same offboarding run, exactly once under concurrent runs", async () => {
    const owner = await createPersonWithUser({
      login: "si.cascade.owner",
      fullName: "SI Cascade Owner",
      email: "si.cascade.owner@example.com",
    });
    const ownerActor: Actor = {
      kind: "user",
      userId: owner.userId,
      personId: Number(owner.personId),
      login: "si.cascade.owner",
      role: "user",
      locale: "en",
    };

    const seedServiceIdentity = async (login: string, status: "active" | "disabled") =>
      (
        await db
          .insertInto("person")
          .values({
            login,
            full_name: `Service ${login}`,
            kind: "service",
            status,
            owner_id: owner.personId,
            purpose: "CI pipeline",
            ...(status === "disabled" ? { disabled_at: clock.now() } : {}),
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;

    const siWithGrant = await seedServiceIdentity("si.cascade.with-grant", "active");
    const siEmpty = await seedServiceIdentity("si.cascade.empty", "active");
    const siAlreadyRetired = await seedServiceIdentity("si.cascade.already-disabled", "disabled");

    const sys = await createOwnershipSystem("si-cascade-sys");
    const entId = await createOwnershipEntitlement(sys.id, "si-cascade-ent");
    const grant = await db
      .insertInto("access_grant")
      .values({
        person_id: siWithGrant,
        entitlement_id: entId,
        origin: "import",
        status: "active",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    // Hold FOR UPDATE on siWithGrant so offboardA must block on runOffboarding's
    // ownedServiceIdentities FOR UPDATE lock before mutating owner/request, and offboardB
    // queues behind offboardA on the owner lock.
    const siBlockerDb = openNamedDb(tdb.appUrl, "si-blocker");
    const offboardADb = openNamedDb(tdb.appUrl, "si-offboard-a");
    const offboardBDb = openNamedDb(tdb.appUrl, "si-offboard-b");

    const heldSi = holdTransaction(siBlockerDb, async (trx) => {
      await trx
        .selectFrom("person")
        .select("id")
        .where("id", "=", siWithGrant)
        .forUpdate()
        .executeTakeFirstOrThrow();
    });

    let offboardASettled = false;
    let offboardBSettled = false;
    let offboardAPromise:
      | Promise<PromiseSettledResult<Awaited<ReturnType<typeof offboardPerson>>>>
      | undefined;
    let offboardBPromise:
      | Promise<PromiseSettledResult<Awaited<ReturnType<typeof offboardPerson>>>>
      | undefined;

    try {
      await heldSi.held;

      offboardAPromise = Promise.allSettled([
        offboardPerson(
          offboardADb,
          adminActor,
          Number(owner.personId),
          { justification: "Owner left A" },
          { clock, outbox, connectorSchemas },
        ),
      ]).then(([outcome]) => outcome);
      void offboardAPromise.then(() => {
        offboardASettled = true;
      });
      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "si-offboard-a",
          blocker: "si-blocker",
          settled: () => offboardASettled,
        }),
      ).toBe("waited");
      const requestLocks = await sql<{ mode: string }>`
        SELECT l.mode
        FROM pg_locks l
        JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE a.application_name = 'si-offboard-a'
          AND l.granted
          AND l.relation = 'request'::regclass
      `.execute(tdb.ownerDb);
      expect(requestLocks.rows).toEqual([]);

      offboardBPromise = Promise.allSettled([
        offboardPerson(
          offboardBDb,
          adminActor,
          Number(owner.personId),
          { justification: "Owner left B" },
          { clock, outbox, connectorSchemas },
        ),
      ]).then(([outcome]) => outcome);
      void offboardBPromise.then(() => {
        offboardBSettled = true;
      });
      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "si-offboard-b",
          blocker: "si-offboard-a",
          settled: () => offboardBSettled,
        }),
      ).toBe("waited");

      heldSi.release();
      await heldSi.done;

      const [offboardA, offboardB] = await Promise.all([offboardAPromise, offboardBPromise]);

      expect(offboardA.status).toBe("fulfilled");
      expect(offboardB.status).toBe("rejected");
      if (offboardB.status === "rejected") {
        expect(offboardB.reason).toMatchObject({
          code: "conflict",
          details: { reason: "person_disabled" },
        });
      }
      await expect(
        retireMyServiceIdentity(
          db,
          ownerActor,
          Number(siWithGrant),
          { justification: "Direct retire after race" },
          { clock, outbox, connectorSchemas },
        ),
      ).rejects.toMatchObject({
        code: "conflict",
        details: { reason: "person_disabled" },
      });
    } finally {
      heldSi.release();
      await Promise.allSettled([heldSi.done, offboardAPromise, offboardBPromise]);
      await Promise.all([siBlockerDb.destroy(), offboardADb.destroy(), offboardBDb.destroy()]);
    }

    const states = await db
      .selectFrom("person")
      .select(["id", "status"])
      .where("id", "in", [owner.personId, siWithGrant, siEmpty, siAlreadyRetired])
      .orderBy("id", "asc")
      .execute();
    expect(states.every((row) => row.status === "disabled")).toBe(true);

    // Each active service identity was retired exactly once; the already-disabled one was untouched.
    for (const [id, expectedCount] of [
      [siWithGrant, 1],
      [siEmpty, 1],
      [siAlreadyRetired, 0],
    ] as const) {
      const reqs = await db
        .selectFrom("request")
        .select("id")
        .where("beneficiary_id", "=", id)
        .where("kind", "=", "offboarding")
        .execute();
      expect(reqs).toHaveLength(expectedCount);

      const retiredAudits = await db
        .selectFrom("audit_event")
        .select("id")
        .where("action", "=", AUDIT_ACTION.SERVICE_IDENTITY_RETIRED)
        .where("object_id", "=", id)
        .execute();
      expect(retiredAudits).toHaveLength(expectedCount);
    }

    const updatedGrant = await db
      .selectFrom("access_grant")
      .select(["status", "revoke_reason"])
      .where("id", "=", grant.id)
      .executeTakeFirstOrThrow();
    expect(updatedGrant).toEqual({ status: "revoking", revoke_reason: "offboarding" });

    const syncTasks = await db
      .selectFrom("outbox_task")
      .select(["id", "status"])
      .where("operation", "=", "sync_grant")
      .where("grant_id", "=", grant.id)
      .execute();
    expect(syncTasks).toHaveLength(1);
    expect(syncTasks[0]?.status).toBe("queued");
  });
  describe("preview of an offboarding", () => {
    let agentActor: Actor;
    const previewOptions = () => ({ clock, systems: minimalConfig.systems });

    beforeAll(() => {
      agentActor = {
        kind: "agent",
        agentId: crypto.randomUUID(),
        login: "offboard.admin1",
        personId: Number(adminPersonId),
        role: "admin",
      };
    });

    const writeCounts = async () => {
      const count = async (
        table: "request" | "offboarding_plan" | "outbox_task" | "audit_event" | "request_item",
      ) =>
        Number(
          (
            await db
              .selectFrom(table)
              .select((eb) => eb.fn.countAll<string>().as("n"))
              .executeTakeFirstOrThrow()
          ).n,
        );
      return {
        request: await count("request"),
        requestItem: await count("request_item"),
        plan: await count("offboarding_plan"),
        outbox: await count("outbox_task"),
        audit: await count("audit_event"),
      };
    };

    const seedServiceIdentity = async (login: string, ownerId: string) =>
      (
        await db
          .insertInto("person")
          .values({
            login,
            full_name: `Service ${login}`,
            kind: "service",
            status: "active",
            owner_id: ownerId,
            purpose: "Nightly export",
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;

    const seedGrant = async (personId: string, entitlementId: string, status: string) =>
      (
        await db
          .insertInto("access_grant")
          .values({
            person_id: personId,
            entitlement_id: entitlementId,
            origin: "import",
            status,
            valid_from: clock.now(),
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;

    it("lists what offboarding would do and writes nothing, matching the offboarding that follows", async () => {
      const target = await createPersonWithUser({
        login: "preview.leaver",
        fullName: "Preview Leaver",
        email: "preview.leaver@example.com",
      });
      const successor = await createPersonWithUser({
        login: "preview.successor",
        fullName: "Preview Successor",
        email: "preview.successor@example.com",
      });
      const accounts = await db
        .insertInto("external_account")
        .values([
          {
            system_id: kcSystemId,
            external_id: "kc-preview-leaver",
            login: "preview.leaver",
            person_id: target.personId,
          },
          {
            system_id: glSystemId,
            external_id: "gl-preview-leaver",
            login: "preview.leaver",
            person_id: target.personId,
          },
        ])
        .returning("id")
        .execute();
      const activeGrant = await seedGrant(target.personId, kcEntId, "active");
      const pendingGrant = await seedGrant(target.personId, glEntId, "pending");
      const access = await db
        .insertInto("request")
        .values({
          kind: "access",
          author_id: target.personId,
          beneficiary_id: target.personId,
          justification: "Reports",
          status: "pending",
          created_at: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const item = await db
        .insertInto("request_item")
        .values({
          request_id: access.id,
          entitlement_id: passiveEntId,
          kind: "grant",
          status: "pending",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const bundle = await db
        .insertInto("access_bundle")
        .values({ code: "preview-bundle", name: "Preview Bundle" })
        .returning("id")
        .executeTakeFirstOrThrow();
      const bundleGrant = await db
        .insertInto("bundle_grant")
        .values({ person_id: target.personId, bundle_id: bundle.id, request_id: access.id })
        .returning("id")
        .executeTakeFirstOrThrow();
      const sys = await createOwnershipSystem("preview-owned-sys");
      const ent = await createOwnershipEntitlement(sys.id, "preview-owned-ent");
      await db
        .insertInto("system_owner")
        .values({ system_id: sys.id, person_id: target.personId })
        .execute();
      await db
        .insertInto("entitlement_owner")
        .values({ entitlement_id: ent, person_id: target.personId })
        .execute();
      const si = await seedServiceIdentity("preview.leaver.bot", target.personId);

      const before = await writeCounts();
      const preview = await previewOffboarding(
        db,
        agentActor,
        { personId: Number(target.personId) },
        previewOptions(),
      );
      expect(await writeCounts()).toEqual(before);

      expect(preview).toMatchObject({
        person: { id: Number(target.personId), login: "preview.leaver", status: "active" },
        requiresApproval: false,
        outcome: "offboarded",
        blockers: ["confirmation_required"],
        accounts: accounts.map((account) => ({ accountId: Number(account.id), protected: false })),
        grants: [
          { grantId: Number(activeGrant), entitlementId: Number(kcEntId), status: "active" },
          { grantId: Number(pendingGrant), entitlementId: Number(glEntId), status: "pending" },
        ],
        bundles: [
          {
            bundleGrantId: Number(bundleGrant.id),
            bundleId: Number(bundle.id),
            bundleCode: "preview-bundle",
          },
        ],
        pendingItems: [
          {
            itemId: Number(item.id),
            requestId: Number(access.id),
            entitlementName: "Passive Read",
          },
        ],
        ownedSystems: [{ system: { code: "preview-owned-sys" } }],
        ownedEntitlements: [{ entitlementId: Number(ent) }],
        serviceIdentities: [
          {
            person: { id: Number(si), kind: "service" },
            action: "retire",
            protectedAccount: false,
          },
        ],
      });
      expect(preview.ownedSystems[0]).not.toHaveProperty("toPersonId");
      expect(preview.planDigest).toMatch(/^[0-9a-f]{64}$/);

      const again = await previewOffboarding(
        db,
        agentActor,
        { personId: Number(target.personId) },
        previewOptions(),
      );
      expect(again.planDigest).toBe(preview.planDigest);

      const handedOver = await previewOffboarding(
        db,
        agentActor,
        {
          personId: Number(target.personId),
          ownershipTransfer: { defaultToPersonId: Number(successor.personId) },
        },
        previewOptions(),
      );
      expect(handedOver).toMatchObject({
        blockers: [],
        ownedSystems: [{ toPersonId: Number(successor.personId) }],
        ownedEntitlements: [{ toPersonId: Number(successor.personId) }],
        serviceIdentities: [{ action: "transfer", toPersonId: Number(successor.personId) }],
      });
      expect(handedOver.planDigest).not.toBe(preview.planDigest);
      expect(await writeCounts()).toEqual(before);

      await offboardPerson(
        db,
        adminActor,
        Number(target.personId),
        { justification: "Leaves" },
        { clock, outbox, connectorSchemas },
      );
      const offboarded = await db
        .selectFrom("audit_event")
        .select("details")
        .where("action", "=", AUDIT_ACTION.PERSON_OFFBOARDED)
        .where("object_id", "=", target.personId)
        .executeTakeFirstOrThrow();
      expect(offboarded.details).toMatchObject({
        revokedGrantIds: preview.grants.map((grant) => grant.grantId),
        cancelledItemIds: preview.pendingItems.map((pending) => pending.itemId),
        removedSystemOwnershipIds: [Number(sys.id)],
        removedEntitlementOwnershipIds: [Number(ent)],
        retiredServiceIdentityIds: [Number(si)],
      });
      const bundleAfter = await db
        .selectFrom("bundle_grant")
        .select("status")
        .where("id", "=", bundleGrant.id)
        .executeTakeFirstOrThrow();
      expect(bundleAfter.status).toBe("revoked");
    });

    it("flags exactly the accounts the worker would refuse to disable", async () => {
      const target = await createPersonWithUser({
        login: "preview.guarded",
        fullName: "Preview Guarded",
        email: "preview.guarded@example.com",
      });
      const emailSys = await createOwnershipSystem("preview-email-sys");
      const rows = await db
        .insertInto("external_account")
        .values([
          {
            system_id: kcSystemId,
            external_id: "kc-guarded",
            login: "preview.guarded",
            person_id: target.personId,
          },
          {
            system_id: glSystemId,
            external_id: "gl-token-bot",
            login: "preview.guarded",
            person_id: target.personId,
          },
          {
            system_id: emailSys.id,
            external_id: "admin2@example.com",
            login: null,
            person_id: target.personId,
          },
          {
            system_id: passiveSystemId,
            external_id: "p-guarded",
            login: "preview.guarded",
            person_id: target.personId,
          },
        ])
        .returning(["id", "external_id"])
        .execute();
      await db
        .insertInto("external_object")
        .values({
          system_id: glSystemId,
          kind: "account",
          external_id: "gl-token-bot",
          attrs: JSON.stringify({ tokenAccount: true }),
        })
        .execute();
      const guardedSystems = minimalConfig.systems.map((system) =>
        system.code === "keycloak"
          ? { ...system, connection: { ...system.connection, protectedAccounts: ["KC-Guarded"] } }
          : system,
      );

      const preview = await previewOffboarding(
        db,
        agentActor,
        { personId: Number(target.personId) },
        { clock, systems: guardedSystems },
      );
      expect(
        preview.accounts.map(({ accountId, protected: guarded }) => [accountId, guarded]),
      ).toEqual(rows.map((row) => [Number(row.id), row.external_id !== "p-guarded"]));
      expect(preview.blockers).toEqual(["protected_account"]);

      const unguarded = await previewOffboarding(
        db,
        agentActor,
        { personId: Number(target.personId) },
        previewOptions(),
      );
      expect(
        unguarded.accounts.find((account) => account.system.code === "keycloak")?.protected,
      ).toBe(false);
      expect(unguarded.planDigest).not.toBe(preview.planDigest);

      const plain = await createPersonWithUser({
        login: "preview.plain",
        fullName: "Preview Plain",
        email: "preview.plain@example.com",
      });
      await db
        .insertInto("external_account")
        .values({
          system_id: kcSystemId,
          external_id: "kc-plain",
          login: "preview.plain",
          person_id: plain.personId,
        })
        .execute();
      const plainPreview = await previewOffboarding(
        db,
        agentActor,
        { personId: Number(plain.personId) },
        { clock, systems: guardedSystems },
      );
      expect(plainPreview).toMatchObject({ blockers: [], accounts: [{ protected: false }] });
    });

    it("changes the plan digest with every grant, ownership, account, setting and parameter it depends on", async () => {
      const target = await createPersonWithUser({
        login: "preview.digest",
        fullName: "Preview Digest",
        email: "preview.digest@example.com",
      });
      const successor = await createPersonWithUser({
        login: "preview.digest.successor",
        fullName: "Preview Digest Successor",
        email: "preview.digest.successor@example.com",
      });
      const account = await db
        .insertInto("external_account")
        .values({
          system_id: kcSystemId,
          external_id: "kc-digest",
          login: "preview.digest",
          person_id: target.personId,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const grant = await seedGrant(target.personId, kcEntId, "active");
      const sys = await createOwnershipSystem("preview-digest-sys");
      const personId = Number(target.personId);
      const digestOf = async (input: Record<string, unknown> = {}) =>
        (await previewOffboarding(db, agentActor, { personId, ...input }, previewOptions()))
          .planDigest;

      const baseline = await digestOf();
      const seen = new Set([baseline]);
      const expectChange = async (change: () => Promise<unknown>, undo: () => Promise<unknown>) => {
        await change();
        const changed = await digestOf();
        expect(seen.has(changed)).toBe(false);
        seen.add(changed);
        await undo();
        expect(await digestOf()).toBe(baseline);
      };

      await expectChange(
        () =>
          db
            .updateTable("access_grant")
            .set({ status: "failed" })
            .where("id", "=", grant)
            .execute(),
        () =>
          db
            .updateTable("access_grant")
            .set({ status: "active" })
            .where("id", "=", grant)
            .execute(),
      );
      let extraGrant = "";
      await expectChange(
        async () => {
          extraGrant = await seedGrant(target.personId, glEntId, "pending");
        },
        () => db.deleteFrom("access_grant").where("id", "=", extraGrant).execute(),
      );
      await expectChange(
        () =>
          db
            .insertInto("system_owner")
            .values({ system_id: sys.id, person_id: target.personId })
            .execute(),
        () => db.deleteFrom("system_owner").where("system_id", "=", sys.id).execute(),
      );
      await expectChange(
        () =>
          db
            .updateTable("external_account")
            .set({ login: "preview.digest.renamed" })
            .where("id", "=", account.id)
            .execute(),
        () =>
          db
            .updateTable("external_account")
            .set({ login: "preview.digest" })
            .where("id", "=", account.id)
            .execute(),
      );
      await expectChange(
        () =>
          db
            .insertInto("setting")
            .values({ key: "offboardingRequiresApproval", value: "true" })
            .onConflict((oc) => oc.column("key").doUpdateSet({ value: "true" }))
            .execute(),
        () => db.deleteFrom("setting").where("key", "=", "offboardingRequiresApproval").execute(),
      );

      for (const input of [
        { ownershipTransfer: { defaultToPersonId: Number(successor.personId) } },
        { allowRetireServiceIdentities: true },
      ]) {
        const changed = await digestOf(input);
        expect(seen.has(changed)).toBe(false);
        seen.add(changed);
      }
      expect(await digestOf({ ownershipTransfer: {} })).toBe(baseline);
    });

    it("names every refusal of an agent offboarding as a blocker", async () => {
      const blockersOf = async (personId: string | number) =>
        (await previewOffboarding(db, agentActor, { personId: Number(personId) }, previewOptions()))
          .blockers;

      expect(await blockersOf(adminPersonId)).toEqual(["own_account", "admin_target"]);
      expect(await blockersOf(secondAdminPersonId)).toEqual(["admin_target"]);
      await db
        .updateTable("auth_user")
        .set({ banned: true })
        .where("person_id", "=", adminPersonId)
        .execute();
      try {
        expect(await blockersOf(secondAdminPersonId)).toEqual(["last_admin", "admin_target"]);
      } finally {
        await db
          .updateTable("auth_user")
          .set({ banned: false })
          .where("person_id", "=", adminPersonId)
          .execute();
      }

      const owner = await createPersonWithUser({
        login: "preview.si.owner",
        fullName: "Preview SI Owner",
        email: "preview.si.owner@example.com",
      });
      expect(
        await blockersOf(await seedServiceIdentity("preview.si.target", owner.personId)),
      ).toEqual(["service_identity_target"]);

      const gone = await createPersonWithUser({
        login: "preview.gone",
        fullName: "Preview Gone",
        email: "preview.gone@example.com",
      });
      await db
        .updateTable("person")
        .set({ status: "disabled", disabled_at: clock.now() })
        .where("id", "=", gone.personId)
        .execute();
      expect(await blockersOf(gone.personId)).toEqual(["person_disabled"]);

      const planned = await createPersonWithUser({
        login: "preview.planned",
        fullName: "Preview Planned",
        email: "preview.planned@example.com",
      });
      await db
        .insertInto("offboarding_plan")
        .values({
          person_id: planned.personId,
          status: "pending_approval",
          justification: "Leaves",
          initiated_by: secondAdminPersonId,
          created_at: clock.now(),
          updated_at: clock.now(),
        })
        .execute();
      expect(await blockersOf(planned.personId)).toEqual(["offboarding_already_open"]);

      await expect(
        previewOffboarding(
          db,
          regularActor,
          { personId: Number(planned.personId) },
          previewOptions(),
        ),
      ).rejects.toMatchObject({ code: "forbidden", details: { reason: "admin_required" } });
      await expect(
        previewOffboarding(
          db,
          { ...(agentActor as Extract<Actor, { kind: "agent" }>), role: "user" },
          { personId: Number(planned.personId) },
          previewOptions(),
        ),
      ).rejects.toMatchObject({ code: "forbidden" });
    });

    describe("execution through an agent", () => {
      let executor: Extract<Actor, { kind: "agent" }>;
      let keySeq = 0;
      const newKey = () => {
        keySeq += 1;
        return `offboard-key-${keySeq}`;
      };
      const executeOptions = () => ({
        clock,
        outbox,
        connectorSchemas,
        boss,
        systems: minimalConfig.systems,
      });

      beforeAll(async () => {
        const id = crypto.randomUUID();
        await db
          .insertInto("agent_token")
          .values({
            id,
            person_id: adminPersonId,
            auth_user_id: "u-offboard.admin1",
            token_hash: id.replaceAll("-", "").repeat(2),
            scopes: ["mcp:offboard"],
            created_at: clock.now(),
            expires_at: new Date(clock.now().getTime() + 86_400_000),
          })
          .execute();
        executor = {
          kind: "agent",
          agentId: id,
          login: "offboard.admin1",
          personId: Number(adminPersonId),
          role: "admin",
        };
      });

      const previewFor = (input: { personId: number } & Record<string, unknown>) =>
        previewOffboarding(db, executor, input, executeOptions());
      const execute = (
        body: Parameters<typeof executeMcpOffboarding>[2],
        actor: Actor = executor,
      ) => executeMcpOffboarding(db, actor, body, executeOptions());
      const attempt = async (personId: string, input: Record<string, unknown> = {}) => {
        const preview = await previewFor({ personId: Number(personId), ...input });
        return execute({
          personId: Number(personId),
          ...input,
          justification: "Leaves the company",
          planDigest: preview.planDigest,
          idempotencyKey: newKey(),
        });
      };
      const statusOf = async (personId: string) =>
        (
          await db
            .selectFrom("person")
            .select("status")
            .where("id", "=", personId)
            .executeTakeFirstOrThrow()
        ).status;
      const offboardedEvents = (personId: string) =>
        db
          .selectFrom("audit_event")
          .select(["actor_kind", "actor_id", "details"])
          .where("action", "=", AUDIT_ACTION.PERSON_OFFBOARDED)
          .where("object_id", "=", personId)
          .execute();
      const settledKeys = async () =>
        (
          await db
            .selectFrom("mcp_idempotency")
            .select(["idempotency_key", "response_json"])
            .where("credential_id", "=", executor.agentId)
            .orderBy("idempotency_key")
            .execute()
        ).map((row) => [row.idempotency_key, row.response_json]);

      it("offboards a previewed person once and answers a repeated key with the same result", async () => {
        const target = await createPersonWithUser({
          login: "exec.leaver",
          fullName: "Exec Leaver",
          email: "exec.leaver@example.com",
        });
        const other = await createPersonWithUser({
          login: "exec.other",
          fullName: "Exec Other",
          email: "exec.other@example.com",
        });
        await db
          .insertInto("external_account")
          .values({
            system_id: kcSystemId,
            external_id: "kc-exec-leaver",
            login: "exec.leaver",
            person_id: target.personId,
          })
          .execute();
        const grant = await seedGrant(target.personId, kcEntId, "active");
        const preview = await previewFor({ personId: Number(target.personId) });
        expect(preview).toMatchObject({ blockers: [], outcome: "offboarded" });

        const body = {
          personId: Number(target.personId),
          justification: "Leaves the company",
          planDigest: preview.planDigest,
          idempotencyKey: newKey(),
        };
        const result = await execute(body);
        expect(result).toEqual({
          personId: Number(target.personId),
          status: "offboarded",
          planDigest: preview.planDigest,
          requestId: expect.any(Number),
        });
        expect(await statusOf(target.personId)).toBe("disabled");
        expect(await offboardedEvents(target.personId)).toEqual([
          {
            actor_kind: "agent",
            actor_id: adminPersonId,
            details: expect.objectContaining({
              credentialId: executor.agentId,
              planDigest: preview.planDigest,
              idempotencyKey: body.idempotencyKey,
              comment: "Leaves the company",
              requestId: result.requestId,
              revokedGrantIds: [Number(grant)],
            }),
          },
        ]);

        const settled = await settledKeys();
        const before = await writeCounts();
        expect(await execute(body)).toEqual(result);
        for (const changed of [
          { justification: "Another reason" },
          { personId: Number(other.personId) },
          { allowRetireServiceIdentities: true },
          { planDigest: "0".repeat(64) },
        ]) {
          await expect(execute({ ...body, ...changed })).rejects.toMatchObject({
            code: "conflict",
            details: { reason: "idempotency_conflict" },
          });
        }
        expect(await writeCounts()).toEqual(before);
        expect(await settledKeys()).toEqual(settled);
        expect(await statusOf(other.personId)).toBe("active");
        expect(await offboardedEvents(target.personId)).toHaveLength(1);

        await expect(execute({ ...body, idempotencyKey: newKey() })).rejects.toMatchObject({
          code: "conflict",
          details: { reason: "person_disabled" },
        });
      });

      it("refuses a plan that changed since the preview and keeps the person active", async () => {
        const target = await createPersonWithUser({
          login: "exec.stale",
          fullName: "Exec Stale",
          email: "exec.stale@example.com",
        });
        const successor = await createPersonWithUser({
          login: "exec.stale.successor",
          fullName: "Exec Stale Successor",
          email: "exec.stale.successor@example.com",
        });
        await seedGrant(target.personId, kcEntId, "active");
        const personId = Number(target.personId);
        const preview = await previewFor({ personId });
        const key = newKey();
        const before = await writeCounts();

        await expect(
          execute({
            personId,
            ownershipTransfer: { defaultToPersonId: Number(successor.personId) },
            justification: "Leaves",
            planDigest: preview.planDigest,
            idempotencyKey: key,
          }),
        ).rejects.toMatchObject({ code: "conflict", details: { reason: "stale_revision" } });
        await seedGrant(target.personId, glEntId, "pending");
        await expect(
          execute({
            personId,
            justification: "Leaves",
            planDigest: preview.planDigest,
            idempotencyKey: key,
          }),
        ).rejects.toMatchObject({ code: "conflict", details: { reason: "stale_revision" } });
        expect(await statusOf(target.personId)).toBe("active");
        expect(await writeCounts()).toEqual(before);

        const fresh = await previewFor({ personId });
        expect(
          await execute({
            personId,
            justification: "Leaves",
            planDigest: fresh.planDigest,
            idempotencyKey: key,
          }),
        ).toMatchObject({ status: "offboarded", planDigest: fresh.planDigest });
        expect(await statusOf(target.personId)).toBe("disabled");
      });

      it("refuses an admin, a service identity, a protected account and an unconfirmed retirement before disabling anyone", async () => {
        const owner = await createPersonWithUser({
          login: "exec.si.owner",
          fullName: "Exec SI Owner",
          email: "exec.si.owner@example.com",
        });
        const serviceIdentity = await seedServiceIdentity("exec.si", owner.personId);
        const guarded = await createPersonWithUser({
          login: "exec.guarded",
          fullName: "Exec Guarded",
          email: "exec.guarded@example.com",
        });
        await db
          .insertInto("external_account")
          .values({
            system_id: glSystemId,
            external_id: "gl-exec-guarded",
            login: "exec.guarded",
            person_id: guarded.personId,
          })
          .execute();
        await db
          .insertInto("external_object")
          .values({
            system_id: glSystemId,
            kind: "account",
            external_id: "gl-exec-guarded",
            parent_external_id: "",
            name: "exec.guarded",
            attrs: JSON.stringify({ tokenAccount: true }),
          })
          .execute();
        const before = await writeCounts();

        for (const [personId, reason] of [
          [secondAdminPersonId, "admin_target"],
          [serviceIdentity, "service_identity_target"],
          [guarded.personId, "protected_account"],
          [owner.personId, "confirmation_required"],
        ] as const) {
          await expect(attempt(personId)).rejects.toMatchObject({
            code: "conflict",
            details: { reason },
          });
          expect(await statusOf(personId)).toBe("active");
        }
        await expect(
          execute({
            personId: Number(adminPersonId),
            justification: "Leaves",
            planDigest: "0".repeat(64),
            idempotencyKey: newKey(),
          }),
        ).rejects.toMatchObject({ code: "forbidden", details: { reason: "own_account" } });
        for (const actor of [adminActor, { ...executor, role: "user" as const }]) {
          await expect(
            execute(
              {
                personId: Number(owner.personId),
                justification: "Leaves",
                planDigest: "0".repeat(64),
                idempotencyKey: newKey(),
              },
              actor,
            ),
          ).rejects.toMatchObject({ code: "forbidden" });
        }
        expect(await writeCounts()).toEqual(before);
        expect(await statusOf(owner.personId)).toBe("active");

        expect(await attempt(owner.personId, { allowRetireServiceIdentities: true })).toMatchObject(
          {
            status: "offboarded",
          },
        );
        expect(await statusOf(owner.personId)).toBe("disabled");
        expect(await statusOf(serviceIdentity)).toBe("disabled");
      });

      it("waits for the owner's service identities before recomputing the plan, so an account protected meanwhile refuses the run", async () => {
        const owner = await createPersonWithUser({
          login: "exec.si.race",
          fullName: "Exec SI Race",
          email: "exec.si.race@example.com",
        });
        const serviceIdentity = await seedServiceIdentity("exec.si.race.bot", owner.personId);
        const personId = Number(owner.personId);
        const preview = await previewFor({ personId, allowRetireServiceIdentities: true });
        expect(preview.blockers).toEqual([]);

        const blockerDb = openNamedDb(tdb.appUrl, "exec-si-blocker");
        const runDb = openNamedDb(tdb.appUrl, "exec-si-run");
        const held = holdTransaction(blockerDb, async (trx) => {
          await trx
            .selectFrom("person")
            .select("id")
            .where("id", "=", serviceIdentity)
            .forUpdate()
            .executeTakeFirstOrThrow();
          await trx
            .insertInto("external_account")
            .values({
              system_id: glSystemId,
              external_id: "gl-exec-si-race",
              login: "exec.si.race.bot",
              person_id: serviceIdentity,
            })
            .execute();
          await trx
            .insertInto("external_object")
            .values({
              system_id: glSystemId,
              kind: "account",
              external_id: "gl-exec-si-race",
              parent_external_id: "",
              name: "exec.si.race.bot",
              attrs: JSON.stringify({ tokenAccount: true }),
            })
            .execute();
        });
        try {
          await held.held;
          let settled = false;
          const run = Promise.allSettled([
            executeMcpOffboarding(
              runDb,
              executor,
              {
                personId,
                allowRetireServiceIdentities: true,
                justification: "Leaves",
                planDigest: preview.planDigest,
                idempotencyKey: newKey(),
              },
              executeOptions(),
            ),
          ]).then(([outcome]) => outcome);
          void run.then(() => {
            settled = true;
          });
          expect(
            await waitForLockWait({
              observer: tdb.ownerDb,
              waiter: "exec-si-run",
              blocker: "exec-si-blocker",
              settled: () => settled,
            }),
          ).toBe("waited");
          held.release();
          await held.done;

          expect(await run).toMatchObject({
            status: "rejected",
            reason: { code: "conflict", details: { reason: "protected_account" } },
          });
          expect(await statusOf(owner.personId)).toBe("active");
          expect(await statusOf(serviceIdentity)).toBe("active");
        } finally {
          held.release();
          await held.done.catch(() => {});
          await blockerDb.destroy();
          await runDb.destroy();
        }
      });

      it("settles two concurrent calls with the same key as one offboarding", async () => {
        const target = await createPersonWithUser({
          login: "exec.race",
          fullName: "Exec Race",
          email: "exec.race@example.com",
        });
        await seedGrant(target.personId, kcEntId, "active");
        const preview = await previewFor({ personId: Number(target.personId) });
        const body = {
          personId: Number(target.personId),
          justification: "Leaves",
          planDigest: preview.planDigest,
          idempotencyKey: newKey(),
        };

        const [first, second] = await Promise.all([execute(body), execute(body)]);
        expect(second).toEqual(first);
        expect(first.status).toBe("offboarded");
        expect(await offboardedEvents(target.personId)).toHaveLength(1);
        const requests = await db
          .selectFrom("request")
          .select("id")
          .where("beneficiary_id", "=", target.personId)
          .where("kind", "=", "offboarding")
          .execute();
        expect(requests).toEqual([{ id: String(first.requestId) }]);
      });
    });
  });
});
