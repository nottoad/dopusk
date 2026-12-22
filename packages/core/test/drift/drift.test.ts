import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { driftListQuerySchema } from "@dopusk/contract";
import {
  createApiBoss,
  type DopuskDatabase,
  grantAppRolePrivileges,
  migratePgBoss,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { type KyselyPlugin, type QueryId, sql } from "kysely";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE } from "../../src/audit";
import {
  acceptDrift,
  type DriftNotifierEvent,
  enforceAccountDrift,
  enforceDrift,
  getReconcileSummary,
  linkExternalAccount,
  listDrift,
  listReconcileRuns,
  removeDisabledUnlinkedAccountAccess,
} from "../../src/drift";
import { AppError } from "../../src/errors";
import { applyMemberImport, applySystemSnapshot, setServiceIdentityOwner } from "../../src/index";
import { createOutbox, type OutboxService } from "../../src/outbox";
import { runSystemReconcile } from "../../src/reconcile";
import { holdTransaction, openNamedDb, waitForLockWait } from "../locks";

const BASE_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "core-drift-session-secret-32-chars",
  DOPUSK_OIDC_CLIENT_SECRET: "core-drift-oidc-secret",
};

const BASE_YAML = `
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
      clientSecret: KC_DRIFT_TEST_SECRET
    reconcileCeiling: enforce
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://gitlab.example.com
    secrets:
      token: GL_DRIFT_TEST_SECRET
    reconcileCeiling: observe
`;

function makeConfig(overrideCeiling?: "observe" | "off"): AppConfig {
  return loadConfig(
    {
      ...BASE_ENV,
      ...(overrideCeiling !== undefined ? { DOPUSK_RECONCILE_CEILING: overrideCeiling } : {}),
    },
    { profile: "api", yaml: BASE_YAML },
  );
}

interface LockTarget {
  table: string;
  modifiers: readonly string[];
}

function pauseOnceOnLock(targets: readonly LockTarget[], hook: () => Promise<void>): KyselyPlugin {
  let triggered = false;
  const matched = new Set<QueryId>();
  return {
    transformQuery({ node, queryId }) {
      if (!triggered && node.kind === "SelectQueryNode") {
        const serialized = JSON.stringify(node);
        const hitsTarget = targets.some(
          ({ table, modifiers }) =>
            serialized.includes(`"name":"${table}"`) &&
            modifiers.some((modifier) => serialized.includes(`"modifier":"${modifier}"`)),
        );
        if (hitsTarget) {
          triggered = true;
          matched.add(queryId);
        }
      }
      return node;
    },
    async transformResult({ result, queryId }) {
      if (matched.delete(queryId)) {
        await hook();
      }
      return result;
    },
  };
}

function createGate() {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markPaused: () => void = () => {};
  const paused = new Promise<void>((resolve) => {
    markPaused = resolve;
  });
  return { gate, paused, markPaused, release };
}

describe("core drift read, accept, and account linking", () => {
  let tdb: TestDatabase;
  const clock = new ManualClock("2026-11-10T10:00:00.000Z");
  const notifications: DriftNotifierEvent[] = [];

  let kcSystemId: string;
  let glSystemId: string;
  let adminPersonId: string;
  let bobPersonId: string;
  let carolPersonId: string;
  let davePersonId: string;
  let kcEntId: string;
  let glEntId: string;
  let bobKcAccountId: string;
  let adminGlAccountId: string;
  let unlinkedGlAccountId: string;
  let noEmailGlAccountId: string;
  let missingGrantId: string;
  let kcRunId: string;
  let glRunId: string;

  const adminActor = () => ({
    kind: "user" as const,
    userId: "core-drift-admin",
    personId: Number(adminPersonId),
    login: "drift.admin",
    role: "admin" as const,
    locale: "en" as const,
  });

  const userActor = () => ({
    kind: "user" as const,
    userId: "core-drift-bob",
    personId: Number(bobPersonId),
    login: "drift.bob",
    role: "user" as const,
    locale: "en" as const,
  });

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    const db = tdb.ownerDb;

    kcSystemId = (
      await db
        .insertInto("target_system")
        .values({ code: "keycloak", name: "Keycloak", connector_type: "keycloak", mark: 0 })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    glSystemId = (
      await db
        .insertInto("target_system")
        .values({ code: "gitlab", name: "GitLab", connector_type: "gitlab", mark: 1 })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    const insertPerson = async (login: string, fullName: string, email: string) =>
      (
        await db
          .insertInto("person")
          .values({ login, full_name: fullName, email, kind: "employee", status: "active" })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;

    adminPersonId = await insertPerson("drift.admin", "Drift Admin", "drift.admin@example.com");
    bobPersonId = await insertPerson("drift.bob", "Bob Member", "Bob.Member@Example.com");
    carolPersonId = await insertPerson("drift.carol", "Carol Link", "carol.link@example.com");
    davePersonId = await insertPerson("drift.dave", "Dave Other", "dave.other@example.com");

    kcEntId = (
      await db
        .insertInto("entitlement")
        .values({
          system_id: kcSystemId,
          code: "kc-privileged",
          name: "Keycloak Privileged",
          external_ref: JSON.stringify({ object: "/priv" }),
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
          code: "gl-devs",
          name: "GitLab Devs",
          external_ref: JSON.stringify({
            object: "group:platform/core",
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

    const insertAccount = async (
      systemId: string,
      externalId: string,
      login: string,
      personId: string | null,
      email?: string,
    ) => {
      const acc = await db
        .insertInto("external_account")
        .values({
          system_id: systemId,
          external_id: externalId,
          login,
          person_id: personId,
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      await db
        .insertInto("external_object")
        .values({
          system_id: systemId,
          kind: "account",
          external_id: externalId,
          name: login,
          attrs: JSON.stringify(email !== undefined ? { email } : {}),
          seen_at: clock.now(),
        })
        .execute();

      return acc.id;
    };

    bobKcAccountId = await insertAccount(
      kcSystemId,
      "kc-bob",
      "bob",
      bobPersonId,
      "bob.member@example.com",
    );
    adminGlAccountId = await insertAccount(
      glSystemId,
      "gl-admin",
      "drift.admin",
      adminPersonId,
      "drift.admin@example.com",
    );
    await insertAccount(glSystemId, "gl-dave", "dave", davePersonId, "dave.other@example.com");
    unlinkedGlAccountId = await insertAccount(
      glSystemId,
      "gl-unlinked",
      "unlinked.carol",
      null,
      "CAROL.LINK@EXAMPLE.COM",
    );
    noEmailGlAccountId = await insertAccount(glSystemId, "gl-no-email", "no.email", null);

    await db
      .insertInto("external_object")
      .values([
        {
          system_id: kcSystemId,
          kind: "group",
          external_id: "/priv",
          attrs: "{}",
          seen_at: clock.now(),
        },
        {
          system_id: kcSystemId,
          kind: "membership",
          external_id: "kc-bob",
          parent_external_id: "/priv",
          attrs: "{}",
          seen_at: clock.now(),
        },
        {
          system_id: glSystemId,
          kind: "group",
          external_id: "group:platform/core",
          attrs: "{}",
          seen_at: clock.now(),
        },
        {
          system_id: glSystemId,
          kind: "membership",
          external_id: "gl-admin",
          parent_external_id: "group:platform/core",
          attrs: JSON.stringify({ level: "developer" }),
          seen_at: clock.now(),
        },
        {
          system_id: glSystemId,
          kind: "membership",
          external_id: "gl-unlinked",
          parent_external_id: "group:platform/core",
          attrs: JSON.stringify({ level: "developer" }),
          seen_at: clock.now(),
        },
        {
          system_id: glSystemId,
          kind: "membership",
          external_id: "gl-dave",
          parent_external_id: "group:platform/core",
          attrs: JSON.stringify({ level: "maintainer" }),
          seen_at: clock.now(),
        },
      ])
      .execute();

    missingGrantId = (
      await db
        .insertInto("access_grant")
        .values({
          person_id: davePersonId,
          entitlement_id: glEntId,
          origin: "import",
          status: "active",
          valid_from: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    const kcRun = await runSystemReconcile(tdb.appDb, kcSystemId, { clock, ceiling: "enforce" });
    if (kcRun.status !== "done") throw new Error("Expected kc reconcile run to succeed");
    kcRunId = kcRun.runId;

    clock.advanceBy(5_000);
    const glRun = await runSystemReconcile(tdb.appDb, glSystemId, { clock, ceiling: "observe" });
    if (glRun.status !== "done") throw new Error("Expected gl reconcile run to succeed");
    glRunId = glRun.runId;

    await db
      .updateTable("drift_event")
      .set({ last_error: "group_missing" })
      .where("grant_id", "=", missingGrantId)
      .execute();
  }, 60_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  it("enforces admin access on read and mutation functions", async () => {
    const config = makeConfig();
    await expect(listDrift(tdb.appDb, userActor(), { limit: 10 }, { config })).rejects.toThrow(
      AppError,
    );
    await expect(listReconcileRuns(tdb.appDb, userActor(), { limit: 10 })).rejects.toThrow(
      AppError,
    );
    await expect(getReconcileSummary(tdb.appDb, userActor(), { config })).rejects.toThrow(AppError);
    await expect(acceptDrift(tdb.appDb, userActor(), 1, { config })).rejects.toThrow(AppError);
    const user = userActor();
    await expect(
      acceptDrift(
        tdb.appDb,
        {
          kind: "agent",
          agentId: "test-agent",
          login: user.login,
          personId: user.personId,
          role: "user",
        },
        1,
        { config },
      ),
    ).rejects.toMatchObject({ code: "forbidden", details: { reason: "admin_required" } });
    await expect(
      linkExternalAccount(tdb.appDb, userActor(), Number(unlinkedGlAccountId), {
        personId: Number(carolPersonId),
      }),
    ).rejects.toThrow(AppError);
  });

  it("lists drift items with filters, pagination, level, lastError, and isOwnAccount", async () => {
    const config = makeConfig();
    const page1 = await listDrift(tdb.appDb, adminActor(), { limit: 2, open: true }, { config });
    expect(page1.items).toHaveLength(2);
    expect(page1.nextCursor).not.toBeNull();

    const page2 = await listDrift(
      tdb.appDb,
      adminActor(),
      { limit: 2, open: true, cursor: page1.nextCursor ?? undefined },
      { config },
    );
    expect(page2.items).toHaveLength(2);
    expect(page2.nextCursor).toBeNull();

    const all = [...page1.items, ...page2.items];
    const missingItem = all.find((item) => item.kind === "missing");
    expect(missingItem).toMatchObject({
      kind: "missing",
      grantId: Number(missingGrantId),
      effectiveMode: "observe",
      level: { actual: "maintainer", expected: "developer" },
      lastError: "group_missing",
      isOwnAccount: false,
      person: { id: Number(davePersonId) },
      account: { email: "dave.other@example.com" },
    });

    const ownItem = all.find((item) => item.account?.id === Number(adminGlAccountId));
    expect(ownItem?.isOwnAccount).toBe(true);

    const kcOnly = await listDrift(
      tdb.appDb,
      adminActor(),
      { limit: 10, system: "keycloak", entitlement: Number(kcEntId) },
      { config },
    );
    expect(kcOnly.items).toHaveLength(1);
    expect(kcOnly.items[0]?.effectiveMode).toBe("enforce");
    expect(kcOnly.items[0]?.account?.id).toBe(Number(bobKcAccountId));

    // When DOPUSK_RECONCILE_CEILING=observe is active, effectiveMode and summary reflect it.
    const capped = await listDrift(
      tdb.appDb,
      adminActor(),
      { limit: 10, system: "keycloak" },
      { config: makeConfig("observe") },
    );
    expect(capped.items[0]?.effectiveMode).toBe("observe");
  });

  it("lists reconcile runs and computes system summary with globalCeiling", async () => {
    const runsPage1 = await listReconcileRuns(tdb.appDb, adminActor(), { limit: 1 });
    expect(runsPage1.items).toHaveLength(1);
    expect(runsPage1.items[0]?.id).toBe(Number(glRunId));
    expect(runsPage1.nextCursor).not.toBeNull();

    const runsPage2 = await listReconcileRuns(tdb.appDb, adminActor(), {
      limit: 1,
      cursor: runsPage1.nextCursor ?? undefined,
    });
    expect(runsPage2.items).toHaveLength(1);
    expect(runsPage2.items[0]?.id).toBe(Number(kcRunId));
    expect(runsPage2.nextCursor).toBeNull();

    const summary = await getReconcileSummary(tdb.appDb, adminActor(), { config: makeConfig() });
    expect(summary.globalCeiling).toBeUndefined();
    expect(summary.systems).toHaveLength(2);
    expect(summary.systems[0]).toMatchObject({
      system: { code: "keycloak", name: "Keycloak" },
      ceiling: "enforce",
      openDriftCount: 1,
      snapshotMissing: false,
      lastRun: { id: Number(kcRunId) },
    });
    expect(summary.systems[1]).toMatchObject({
      system: { code: "gitlab", name: "GitLab" },
      ceiling: "observe",
      openDriftCount: 3,
      snapshotMissing: false,
      lastRun: { id: Number(glRunId) },
    });

    const cappedSummary = await getReconcileSummary(tdb.appDb, adminActor(), {
      config: makeConfig("observe"),
    });
    expect(cappedSummary.globalCeiling).toBe("observe");
    expect(cappedSummary.systems[0]?.ceiling).toBe("observe");
  });

  it("accepts extra drift with default expiry and rejects own drift", async () => {
    const config = makeConfig();
    const allOpen = await listDrift(tdb.appDb, adminActor(), { limit: 20, open: true }, { config });
    const bobDrift = allOpen.items.find((d) => d.account?.id === Number(bobKcAccountId));
    const ownDrift = allOpen.items.find((d) => d.account?.id === Number(adminGlAccountId));
    if (!bobDrift || !ownDrift) {
      throw new Error("Missing expected drift items");
    }

    await expect(
      acceptDrift(tdb.appDb, adminActor(), ownDrift.id, { config, clock }),
    ).rejects.toMatchObject({ code: "forbidden", details: { reason: "own_account" } });

    const accepted = await acceptDrift(tdb.appDb, adminActor(), bobDrift.id, {
      config,
      clock,
      notify: async (_trx, event) => {
        notifications.push(event);
      },
    });
    expect(accepted.drift.resolution).toBe("accepted");
    expect(accepted.drift.resolvedAt).toBe(clock.now().toISOString());

    const createdGrant = await tdb.appDb
      .selectFrom("access_grant")
      .selectAll()
      .where("id", "=", String(accepted.grantId))
      .executeTakeFirstOrThrow();
    expect(createdGrant.origin).toBe("import");
    expect(createdGrant.request_item_id).toBeNull();
    expect(createdGrant.status).toBe("active");
    // Privileged default term is 30 days.
    expect(createdGrant.expires_at?.toISOString()).toBe("2026-12-10T10:00:05.000Z");

    const auditRow = await tdb.appDb
      .selectFrom("audit_event")
      .selectAll()
      .where("action", "=", AUDIT_ACTION.DRIFT_RESOLVED)
      .where("object_type", "=", AUDIT_OBJECT_TYPE.DRIFT_EVENT)
      .where("object_id", "=", String(bobDrift.id))
      .executeTakeFirstOrThrow();
    expect(auditRow.details).toMatchObject({ reason: "accepted", grantId: accepted.grantId });
    expect(notifications.some((n) => n.event === "drift.accepted")).toBe(true);
  });

  it("blocks accepting unlinked account drift, links on matching email, then accepts", async () => {
    const config = makeConfig();
    const open = await listDrift(tdb.appDb, adminActor(), { limit: 20, open: true }, { config });
    const unlinkedDrift = open.items.find((d) => d.account?.id === Number(unlinkedGlAccountId));
    if (!unlinkedDrift) {
      throw new Error("Missing unlinked drift item");
    }

    await expect(
      acceptDrift(tdb.appDb, adminActor(), unlinkedDrift.id, { config, clock }),
    ).rejects.toMatchObject({ code: "conflict", details: { reason: "account_missing" } });

    // Self-linking is forbidden.
    await expect(
      linkExternalAccount(
        tdb.appDb,
        adminActor(),
        Number(unlinkedGlAccountId),
        { personId: Number(adminPersonId) },
        { clock },
      ),
    ).rejects.toMatchObject({ code: "forbidden", details: { reason: "own_account" } });

    // Mismatched email is rejected with conflict.
    await expect(
      linkExternalAccount(
        tdb.appDb,
        adminActor(),
        Number(unlinkedGlAccountId),
        { personId: Number(bobPersonId) },
        { clock },
      ),
    ).rejects.toMatchObject({ code: "conflict" });

    // Missing snapshot email is rejected with conflict.
    await expect(
      linkExternalAccount(
        tdb.appDb,
        adminActor(),
        Number(noEmailGlAccountId),
        { personId: Number(carolPersonId) },
        { clock },
      ),
    ).rejects.toMatchObject({ code: "conflict" });

    // Matching email (case-insensitive) succeeds, audits, and notifies.
    const linked = await linkExternalAccount(
      tdb.appDb,
      adminActor(),
      Number(unlinkedGlAccountId),
      { personId: Number(carolPersonId) },
      {
        clock,
        notify: async (_trx, event) => {
          notifications.push(event);
        },
      },
    );
    expect(linked.personId).toBe(Number(carolPersonId));
    expect(linked.email).toBe("CAROL.LINK@EXAMPLE.COM");

    const linkAudit = await tdb.appDb
      .selectFrom("audit_event")
      .selectAll()
      .where("action", "=", AUDIT_ACTION.EXTERNAL_ACCOUNT_LINKED)
      .where("object_type", "=", AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT)
      .where("object_id", "=", unlinkedGlAccountId)
      .executeTakeFirstOrThrow();
    expect(linkAudit.details).toMatchObject({ personId: Number(carolPersonId) });
    expect(notifications.some((n) => n.event === "account.linked")).toBe(true);

    const updateSnapshotLevel = (level: string) =>
      tdb.appDb
        .updateTable("external_object")
        .set({ attrs: { level } })
        .where("system_id", "=", glSystemId)
        .where("kind", "=", "membership")
        .where("external_id", "=", "gl-unlinked")
        .execute();
    await updateSnapshotLevel("owner");
    await expect(
      acceptDrift(tdb.appDb, adminActor(), unlinkedDrift.id, { config, clock }),
    ).rejects.toMatchObject({ code: "conflict", details: { reason: "level_not_allowed" } });
    await updateSnapshotLevel("reporter");

    // After linking, accepting succeeds (standard class default term is perpetual -> expires_at null).
    const accepted = await acceptDrift(tdb.appDb, adminActor(), unlinkedDrift.id, {
      config,
      clock,
    });
    expect(accepted.drift.resolution).toBe("accepted");
    expect(accepted.drift.actualLevel).toBe("reporter");
    expect(accepted.drift.person?.id).toBe(Number(carolPersonId));
    const grantRow = await tdb.appDb
      .selectFrom("access_grant")
      .select(["origin", "request_item_id", "expires_at", "level"])
      .where("id", "=", String(accepted.grantId))
      .executeTakeFirstOrThrow();
    expect(grantRow.origin).toBe("import");
    expect(grantRow.request_item_id).toBeNull();
    expect(grantRow.expires_at).toBeNull();
    expect(grantRow.level).toBe("reporter");
  });

  it("enforceDrift allows administrator membership changes while protecting GitLab token accounts and root", async () => {
    const db = tdb.ownerDb;
    const config = makeConfig();
    const failOutbox: OutboxService = {
      enqueue: async () => {
        throw new Error("enforceDrift must not enqueue a task for protected accounts");
      },
    };

    const secondAdminPersonId = (
      await db
        .insertInto("person")
        .values({
          login: "drift.admin2",
          full_name: "Second Admin",
          email: "drift.admin2@example.com",
          kind: "employee",
          status: "active",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    await db
      .insertInto("auth_user")
      .values({
        id: "core-drift-admin2",
        name: "Second Admin",
        email: "drift.admin2@example.com",
        role: "admin",
        person_id: secondAdminPersonId,
        locale: "en",
      })
      .execute();

    const admin2KcAccountId = (
      await db
        .insertInto("external_account")
        .values({
          system_id: kcSystemId,
          external_id: "kc-admin2",
          login: "drift.admin2",
          person_id: secondAdminPersonId,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    const tokenAccountId = (
      await db
        .insertInto("external_account")
        .values({
          system_id: glSystemId,
          external_id: "500",
          login: "gl-token-svc",
          person_id: null,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    await db
      .insertInto("external_object")
      .values({
        system_id: glSystemId,
        kind: "account",
        external_id: "500",
        name: "gl-token-svc",
        attrs: JSON.stringify({
          login: "gl-token-svc",
          email: "gl-token-svc@example.com",
          tokenAccount: true,
        }),
        seen_at: clock.now(),
      })
      .execute();

    const rootAccountId = (
      await db
        .insertInto("external_account")
        .values({
          system_id: glSystemId,
          external_id: "1",
          login: "root",
          person_id: null,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    const admin2Drift = await db
      .insertInto("drift_event")
      .values({
        run_id: kcRunId,
        entitlement_id: kcEntId,
        kind: "extra",
        external_account_id: admin2KcAccountId,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const tokenDrift = await db
      .insertInto("drift_event")
      .values({
        run_id: glRunId,
        entitlement_id: glEntId,
        kind: "extra",
        external_account_id: tokenAccountId,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const rootDrift = await db
      .insertInto("drift_event")
      .values({
        run_id: glRunId,
        entitlement_id: glEntId,
        kind: "extra",
        external_account_id: rootAccountId,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const unlinkedAdminAccountId = (
      await db
        .insertInto("external_account")
        .values({
          system_id: glSystemId,
          external_id: "505",
          login: "unlinked.admin2",
          person_id: null,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    await db
      .insertInto("external_object")
      .values({
        system_id: glSystemId,
        kind: "account",
        external_id: "505",
        name: "unlinked.admin2",
        attrs: JSON.stringify({ email: "DRIFT.ADMIN2@EXAMPLE.COM" }),
        seen_at: clock.now(),
      })
      .execute();
    const unlinkedAdminDrift = await db
      .insertInto("drift_event")
      .values({
        run_id: glRunId,
        entitlement_id: glEntId,
        kind: "extra",
        external_account_id: unlinkedAdminAccountId,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    for (const driftId of [tokenDrift.id, rootDrift.id]) {
      await expect(
        enforceDrift(tdb.appDb, adminActor(), Number(driftId), {
          config,
          outbox: failOutbox,
          clock,
        }),
      ).rejects.toMatchObject({
        code: "conflict",
        details: { reason: "protected_account" },
      });
    }

    const enqueuedIds: string[] = [];
    const okOutbox: OutboxService = {
      enqueue: async (_trx, input) => {
        if (input.operation === "resolve_drift") {
          enqueuedIds.push(String(input.driftEventId));
        }
        return {
          id: "999",
          operation: "resolve_drift",
          grantId: null,
          personId: null,
          systemId: null,
          entitlementId: null,
          notificationId: null,
          driftEventId: input.operation === "resolve_drift" ? String(input.driftEventId) : "0",
          payload: {},
          idempotencyKey: "k-999",
          status: "queued",
          attempts: 0,
          lastError: null,
          result: null,
          requestedBy:
            input.requestedBy !== undefined && input.requestedBy !== null
              ? String(input.requestedBy)
              : null,
          createdAt: clock.now(),
          finishedAt: null,
        };
      },
    };
    await expect(
      enforceDrift(tdb.appDb, adminActor(), Number(admin2Drift.id), {
        config,
        outbox: okOutbox,
        clock,
      }),
    ).resolves.toEqual({ taskId: 999 });
    await expect(
      enforceDrift(tdb.appDb, adminActor(), Number(unlinkedAdminDrift.id), {
        config,
        outbox: okOutbox,
        clock,
      }),
    ).resolves.toEqual({ taskId: 999 });
    expect(enqueuedIds).toEqual([admin2Drift.id, unlinkedAdminDrift.id]);
  });

  it("enforceDrift refuses accounts in connection.import.excludeAccounts by login or external id with 409 protected_account", async () => {
    const db = tdb.ownerDb;
    const baseConfig = makeConfig();
    const configWithExcluded: AppConfig = {
      ...baseConfig,
      systems: baseConfig.systems.map((sys) =>
        sys.code === "gitlab"
          ? {
              ...sys,
              connection: {
                ...sys.connection,
                import: {
                  excludeAccounts: ["  Excl.ByLogin ", "GL-EXCL-ID", "excl.miss"],
                },
              },
            }
          : sys,
      ),
    };
    const failOutbox: OutboxService = {
      enqueue: async () => {
        throw new Error("enforceDrift must not enqueue a task for excluded accounts");
      },
    };

    const exclLoginAcc = await db
      .insertInto("external_account")
      .values({
        system_id: glSystemId,
        external_id: "gl-excl-1",
        login: "excl.bylogin",
        person_id: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const exclIdAcc = await db
      .insertInto("external_account")
      .values({
        system_id: glSystemId,
        external_id: "gl-excl-id",
        login: "other.login",
        person_id: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const regularAcc = await db
      .insertInto("external_account")
      .values({
        system_id: glSystemId,
        external_id: "gl-excl-reg",
        login: "excl.regular",
        person_id: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const exclMissPerson = await db
      .insertInto("person")
      .values({
        login: "excl.miss",
        full_name: "Excluded Missing",
        email: "excl.miss@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("external_account")
      .values({
        system_id: glSystemId,
        external_id: "gl-excl-miss",
        login: "excl.miss",
        person_id: exclMissPerson.id,
      })
      .execute();
    const exclMissGrant = await db
      .insertInto("access_grant")
      .values({
        person_id: exclMissPerson.id,
        entitlement_id: glEntId,
        origin: "import",
        status: "active",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const exclLoginDrift = await db
      .insertInto("drift_event")
      .values({
        run_id: glRunId,
        entitlement_id: glEntId,
        kind: "extra",
        external_account_id: exclLoginAcc.id,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const exclIdDrift = await db
      .insertInto("drift_event")
      .values({
        run_id: glRunId,
        entitlement_id: glEntId,
        kind: "extra",
        external_account_id: exclIdAcc.id,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const exclMissDrift = await db
      .insertInto("drift_event")
      .values({
        run_id: glRunId,
        entitlement_id: glEntId,
        kind: "missing",
        grant_id: exclMissGrant.id,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const regularDrift = await db
      .insertInto("drift_event")
      .values({
        run_id: glRunId,
        entitlement_id: glEntId,
        kind: "extra",
        external_account_id: regularAcc.id,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    for (const driftId of [exclLoginDrift.id, exclIdDrift.id, exclMissDrift.id]) {
      await expect(
        enforceDrift(tdb.appDb, adminActor(), Number(driftId), {
          config: configWithExcluded,
          outbox: failOutbox,
          clock,
        }),
      ).rejects.toMatchObject({
        code: "conflict",
        details: { reason: "protected_account" },
      });
    }

    const enqueuedIds: string[] = [];
    const okOutbox: OutboxService = {
      enqueue: async (_trx, input) => {
        if (input.operation === "resolve_drift") {
          enqueuedIds.push(String(input.driftEventId));
        }
        return {
          id: "998",
          operation: "resolve_drift",
          grantId: null,
          personId: null,
          systemId: null,
          entitlementId: null,
          notificationId: null,
          driftEventId: input.operation === "resolve_drift" ? String(input.driftEventId) : "0",
          payload: {},
          idempotencyKey: "k-998",
          status: "queued",
          attempts: 0,
          lastError: null,
          result: null,
          requestedBy:
            input.requestedBy !== undefined && input.requestedBy !== null
              ? String(input.requestedBy)
              : null,
          createdAt: clock.now(),
          finishedAt: null,
        };
      },
    };
    await expect(
      enforceDrift(tdb.appDb, adminActor(), Number(regularDrift.id), {
        config: configWithExcluded,
        outbox: okOutbox,
        clock,
      }),
    ).resolves.toEqual({ taskId: 998 });
    expect(enqueuedIds).toEqual([regularDrift.id]);
  });

  it("enforceDrift does not let an excludeAccounts entry hide an account through its snapshot email", async () => {
    const db = tdb.ownerDb;
    const entry = "excl.mailbox@example.com";
    const baseConfig = makeConfig();
    const configWithEntry: AppConfig = {
      ...baseConfig,
      systems: baseConfig.systems.map((sys) =>
        sys.code === "gitlab"
          ? { ...sys, connection: { ...sys.connection, import: { excludeAccounts: [entry] } } }
          : sys,
      ),
    };

    const seedAccount = async (externalId: string, login: string, personId: string | null) => {
      const account = await db
        .insertInto("external_account")
        .values({ system_id: glSystemId, external_id: externalId, login, person_id: personId })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("external_object")
        .values({
          system_id: glSystemId,
          kind: "account",
          external_id: externalId,
          name: login,
          attrs: JSON.stringify({ email: entry }),
          seen_at: clock.now(),
        })
        .execute();
      return account.id;
    };

    const extraAccountId = await seedAccount("gl-mail-extra", "mail.extra", null);
    const missingPerson = await db
      .insertInto("person")
      .values({
        login: "mail.missing",
        full_name: "Mail Missing",
        email: "mail.missing@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await seedAccount("gl-mail-missing", "mail.missing", missingPerson.id);
    const missingGrant = await db
      .insertInto("access_grant")
      .values({
        person_id: missingPerson.id,
        entitlement_id: glEntId,
        origin: "import",
        status: "active",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const extraDrift = await db
      .insertInto("drift_event")
      .values({
        run_id: glRunId,
        entitlement_id: glEntId,
        kind: "extra",
        external_account_id: extraAccountId,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const missingDrift = await db
      .insertInto("drift_event")
      .values({
        run_id: glRunId,
        entitlement_id: glEntId,
        kind: "missing",
        grant_id: missingGrant.id,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const enqueued: string[] = [];
    const outbox: OutboxService = {
      enqueue: async (_trx, input) => {
        enqueued.push(input.operation);
        return {
          id: "997",
          operation: "resolve_drift",
          grantId: null,
          personId: null,
          systemId: null,
          entitlementId: null,
          notificationId: null,
          driftEventId: "0",
          payload: {},
          idempotencyKey: "k-997",
          status: "queued",
          attempts: 0,
          lastError: null,
          result: null,
          requestedBy:
            input.requestedBy !== undefined && input.requestedBy !== null
              ? String(input.requestedBy)
              : null,
          createdAt: clock.now(),
          finishedAt: null,
        };
      },
    };

    for (const driftId of [extraDrift.id, missingDrift.id]) {
      await expect(
        enforceDrift(tdb.appDb, adminActor(), Number(driftId), {
          config: configWithEntry,
          outbox,
          clock,
        }),
      ).resolves.toEqual({ taskId: 997 });
    }
    expect(enqueued).toEqual(["resolve_drift", "sync_grant"]);
  });

  it("reports account sourceState for disabled_in_source, disabled_by_dopusk, and not_in_system, and omits it for active accounts", async () => {
    const db = tdb.ownerDb;
    const config = makeConfig();

    const glEnt2 = await db
      .insertInto("entitlement")
      .values({
        system_id: glSystemId,
        code: "gl-ops-state",
        name: "GitLab Ops State",
        external_ref: JSON.stringify({ object: "group:platform/ops-state" }),
        approval_class: "standard",
        term_policy: "class",
        reconcile_mode: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const seedStateAccount = async (input: {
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
        const attrs: Record<string, unknown> = { email: `${input.login}@example.com` };
        if (input.enabled !== undefined) {
          attrs.enabled = input.enabled;
        }
        await db
          .insertInto("external_object")
          .values({
            system_id: input.systemId,
            kind: "account",
            external_id: input.externalId,
            name: input.login,
            attrs: JSON.stringify(attrs),
            seen_at: clock.now(),
          })
          .execute();
      }
      return acc.id;
    };

    const glDisabledSrcAccId = await seedStateAccount({
      systemId: glSystemId,
      externalId: "gl-state-disabled-src",
      login: "state.disabled.src",
      inSnapshot: true,
      enabled: false,
    });
    const kcDisabledSrcAccId = await seedStateAccount({
      systemId: kcSystemId,
      externalId: "kc-state-disabled-src",
      login: "kc.disabled.src",
      inSnapshot: true,
      enabled: false,
    });
    const glDisabledDopuskAccId = await seedStateAccount({
      systemId: glSystemId,
      externalId: "gl-state-disabled-dopusk",
      login: "state.disabled.dopusk",
      disabledAt: clock.now(),
      inSnapshot: true,
      enabled: false,
    });
    const glNotInSystemAccId = await seedStateAccount({
      systemId: glSystemId,
      externalId: "gl-state-not-in-system",
      login: "state.not.in.system",
      inSnapshot: false,
    });
    const glActiveAccId = await seedStateAccount({
      systemId: glSystemId,
      externalId: "gl-state-active",
      login: "state.active",
      inSnapshot: true,
      enabled: true,
    });

    await db
      .insertInto("drift_event")
      .values([
        {
          run_id: glRunId,
          entitlement_id: glEntId,
          kind: "extra",
          external_account_id: glDisabledSrcAccId,
          details: "{}",
        },
        {
          run_id: glRunId,
          entitlement_id: glEnt2.id,
          kind: "extra",
          external_account_id: glDisabledSrcAccId,
          details: "{}",
        },
        {
          run_id: glRunId,
          entitlement_id: glEnt2.id,
          kind: "extra",
          external_account_id: glDisabledSrcAccId,
          resolved_at: clock.now(),
          resolution: "enforced",
          details: "{}",
        },
        {
          run_id: kcRunId,
          entitlement_id: kcEntId,
          kind: "extra",
          external_account_id: kcDisabledSrcAccId,
          details: "{}",
        },
        {
          run_id: glRunId,
          entitlement_id: glEntId,
          kind: "extra",
          external_account_id: glDisabledDopuskAccId,
          details: "{}",
        },
        {
          run_id: glRunId,
          entitlement_id: glEntId,
          kind: "extra",
          external_account_id: glNotInSystemAccId,
          details: "{}",
        },
        {
          run_id: glRunId,
          entitlement_id: glEntId,
          kind: "extra",
          external_account_id: glActiveAccId,
          details: "{}",
        },
      ])
      .execute();

    const listed = await listDrift(tdb.appDb, adminActor(), { limit: 100, open: true }, { config });
    const byAcc = (accId: string) => listed.items.find((i) => i.account?.id === Number(accId));

    expect(byAcc(glDisabledSrcAccId)?.account).toMatchObject({
      sourceState: "disabled_in_source",
      openExtraCount: 2,
    });
    expect(byAcc(kcDisabledSrcAccId)?.account).toMatchObject({
      sourceState: "disabled_in_source",
      openExtraCount: 1,
    });
    expect(byAcc(glDisabledDopuskAccId)?.account).toMatchObject({
      sourceState: "disabled_by_dopusk",
      openExtraCount: 1,
    });
    expect(byAcc(glNotInSystemAccId)?.account).toMatchObject({
      sourceState: "not_in_system",
      openExtraCount: 1,
    });

    const activeAccount = byAcc(glActiveAccId)?.account;
    expect(activeAccount).toBeDefined();
    expect(activeAccount?.sourceState).toBeUndefined();
    expect(activeAccount).toMatchObject({ openExtraCount: 1 });
  });

  it("listDrift omits not_in_system for derived-directory snapshots without account objects and for accounts present as memberships", async () => {
    const db = tdb.ownerDb;

    const vpnConfig = loadConfig(BASE_ENV, {
      profile: "api",
      yaml: `${BASE_YAML}
  - code: vpn
    name: VPN
    type: vpn
    connection:
      agentUrl: https://gateway.example.com
      agentServerCertificates: |
        -----BEGIN CERTIFICATE-----
        Zml4dHVyZQ==
        -----END CERTIFICATE-----
      agentClientCertificate: |
        -----BEGIN CERTIFICATE-----
        Zml4dHVyZQ==
        -----END CERTIFICATE-----
      endpoints:
        wg:
          protocol: wireguard
          addressPool: 192.0.2.0/24
          publicAddress: vpn.example.com:51820
          routes: [198.51.100.0/24]
    secrets:
      agentClientKeyEnv: VPN_DRIFT_MTLS_KEY
    reconcileCeiling: observe
  - code: tailscale
    name: Tailscale
    type: tailscale
    connection:
      oauthClientId: example-client
      scope:
        groups: [staff]
    secrets:
      oauthClientSecretEnv: TS_DRIFT_SECRET
    reconcileCeiling: observe
  - code: gitlab-empty
    name: GitLab Empty
    type: gitlab
    connection:
      baseUrl: https://gitlab-empty.example.com
    secrets:
      token: GL_EMPTY_SECRET
    reconcileCeiling: observe
`,
    });

    const vpnSys = await db
      .insertInto("target_system")
      .values({ code: "vpn", name: "VPN", connector_type: "vpn", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();

    const vpnEnt = await db
      .insertInto("entitlement")
      .values({
        system_id: vpnSys.id,
        code: "vpn-wg",
        name: "VPN WireGuard",
        external_ref: JSON.stringify({ object: "wg" }),
        approval_class: "standard",
        term_policy: "class",
        reconcile_mode: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const vpnRun = await db
      .insertInto("reconcile_run")
      .values({
        system_id: vpnSys.id,
        ceiling: "observe",
        status: "done",
        started_at: clock.now(),
        finished_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    // Snapshot has groups and memberships only, with no kind='account' objects (as VPN emits).
    await db
      .insertInto("external_object")
      .values([
        {
          system_id: vpnSys.id,
          kind: "group",
          external_id: "wg",
          name: "wg",
          attrs: "{}",
          seen_at: clock.now(),
        },
        {
          system_id: vpnSys.id,
          kind: "membership",
          parent_external_id: "wg",
          external_id: "vpn.holder@example.com",
          attrs: "{}",
          seen_at: clock.now(),
        },
      ])
      .execute();

    const vpnHolderAcc = await db
      .insertInto("external_account")
      .values({
        system_id: vpnSys.id,
        external_id: "vpn.holder@example.com",
        login: "vpn.holder@example.com",
        person_id: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const vpnWaitingAcc = await db
      .insertInto("external_account")
      .values({
        system_id: vpnSys.id,
        external_id: "vpn.waiting@example.com",
        login: "vpn.waiting@example.com",
        person_id: bobPersonId,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const vpnGrant = await db
      .insertInto("access_grant")
      .values({
        person_id: bobPersonId,
        entitlement_id: vpnEnt.id,
        origin: "import",
        status: "active",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const vpnExtraDrift = await db
      .insertInto("drift_event")
      .values({
        run_id: vpnRun.id,
        entitlement_id: vpnEnt.id,
        kind: "extra",
        external_account_id: vpnHolderAcc.id,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const vpnMissingDrift = await db
      .insertInto("drift_event")
      .values({
        run_id: vpnRun.id,
        entitlement_id: vpnEnt.id,
        kind: "missing",
        grant_id: vpnGrant.id,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    // Even in an external-directory system, an account visible via membership is not absent.
    const glMemberOnlyAcc = await db
      .insertInto("external_account")
      .values({
        system_id: glSystemId,
        external_id: "gl-member-only",
        login: "member.only",
        person_id: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("external_object")
      .values({
        system_id: glSystemId,
        kind: "membership",
        parent_external_id: "group:platform/core",
        external_id: "gl-member-only",
        attrs: "{}",
        seen_at: clock.now(),
      })
      .execute();

    const glMemberOnlyDrift = await db
      .insertInto("drift_event")
      .values({
        run_id: glRunId,
        entitlement_id: glEntId,
        kind: "extra",
        external_account_id: glMemberOnlyAcc.id,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    // Derived-directory system (Tailscale) whose snapshot DOES contain kind='account' objects,
    // plus a missing drift row for an account absent from both accounts and memberships.
    const tsSys = await db
      .insertInto("target_system")
      .values({ code: "tailscale", name: "Tailscale", connector_type: "tailscale", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();

    const tsEnt = await db
      .insertInto("entitlement")
      .values({
        system_id: tsSys.id,
        code: "ts-staff",
        name: "Tailscale Staff",
        external_ref: JSON.stringify({ object: "group:staff" }),
        approval_class: "standard",
        term_policy: "class",
        reconcile_mode: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const tsRun = await db
      .insertInto("reconcile_run")
      .values({
        system_id: tsSys.id,
        ceiling: "observe",
        status: "done",
        started_at: clock.now(),
        finished_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("external_object")
      .values({
        system_id: tsSys.id,
        kind: "account",
        external_id: "other@example.com",
        name: "other@example.com",
        attrs: JSON.stringify({ login: "other@example.com", status: "active" }),
        seen_at: clock.now(),
      })
      .execute();

    const tsGoneAcc = await db
      .insertInto("external_account")
      .values({
        system_id: tsSys.id,
        external_id: "gone@example.com",
        login: "gone@example.com",
        person_id: carolPersonId,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const tsGrant = await db
      .insertInto("access_grant")
      .values({
        person_id: carolPersonId,
        entitlement_id: tsEnt.id,
        origin: "import",
        status: "active",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const tsMissingDrift = await db
      .insertInto("drift_event")
      .values({
        run_id: tsRun.id,
        entitlement_id: tsEnt.id,
        kind: "missing",
        grant_id: tsGrant.id,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    // External-directory system with no kind='account' snapshot rows yet -> must not report not_in_system.
    const emptyGlSys = await db
      .insertInto("target_system")
      .values({ code: "gitlab-empty", name: "GitLab Empty", connector_type: "gitlab", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();

    const emptyGlEnt = await db
      .insertInto("entitlement")
      .values({
        system_id: emptyGlSys.id,
        code: "gl-empty-ent",
        name: "GitLab Empty Ent",
        external_ref: JSON.stringify({ object: "group:empty/core" }),
        approval_class: "standard",
        term_policy: "class",
        reconcile_mode: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const emptyGlRun = await db
      .insertInto("reconcile_run")
      .values({
        system_id: emptyGlSys.id,
        ceiling: "observe",
        status: "done",
        started_at: clock.now(),
        finished_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const emptyGlAcc = await db
      .insertInto("external_account")
      .values({
        system_id: emptyGlSys.id,
        external_id: "gl-empty-acc",
        login: "empty.user",
        person_id: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const emptyGlDrift = await db
      .insertInto("drift_event")
      .values({
        run_id: emptyGlRun.id,
        entitlement_id: emptyGlEnt.id,
        kind: "extra",
        external_account_id: emptyGlAcc.id,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    // Account with disabled_at set and no kind='account' snapshot object (on a system without account snapshot)
    // still reports disabled_by_dopusk.
    const vpnDisabledAcc = await db
      .insertInto("external_account")
      .values({
        system_id: vpnSys.id,
        external_id: "vpn.disabled@example.com",
        login: "vpn.disabled@example.com",
        person_id: null,
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const vpnDisabledDrift = await db
      .insertInto("drift_event")
      .values({
        run_id: vpnRun.id,
        entitlement_id: vpnEnt.id,
        kind: "extra",
        external_account_id: vpnDisabledAcc.id,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const listed = await listDrift(
      tdb.appDb,
      adminActor(),
      { limit: 100, open: true },
      { config: vpnConfig },
    );

    const extraRow = listed.items.find((item) => item.id === Number(vpnExtraDrift.id));
    expect(extraRow?.account?.id).toBe(Number(vpnHolderAcc.id));
    expect(extraRow?.account?.sourceState).toBeUndefined();
    expect(extraRow?.account?.openExtraCount).toBe(1);

    const missingRow = listed.items.find((item) => item.id === Number(vpnMissingDrift.id));
    expect(missingRow?.account?.id).toBe(Number(vpnWaitingAcc.id));
    expect(missingRow?.account?.sourceState).toBeUndefined();

    const glMemberRow = listed.items.find((item) => item.id === Number(glMemberOnlyDrift.id));
    expect(glMemberRow?.account?.id).toBe(Number(glMemberOnlyAcc.id));
    expect(glMemberRow?.account?.sourceState).toBeUndefined();

    const tsMissingRow = listed.items.find((item) => item.id === Number(tsMissingDrift.id));
    expect(tsMissingRow?.account?.id).toBe(Number(tsGoneAcc.id));
    expect(tsMissingRow?.account?.sourceState).toBeUndefined();

    const emptyGlRow = listed.items.find((item) => item.id === Number(emptyGlDrift.id));
    expect(emptyGlRow?.account?.id).toBe(Number(emptyGlAcc.id));
    expect(emptyGlRow?.account?.sourceState).toBeUndefined();

    const vpnDisabledRow = listed.items.find((item) => item.id === Number(vpnDisabledDrift.id));
    expect(vpnDisabledRow?.account?.id).toBe(Number(vpnDisabledAcc.id));
    expect(vpnDisabledRow?.account?.sourceState).toBe("disabled_by_dopusk");
  });

  it("listDrift clears disabled_by_dopusk when a newer snapshot reports enabled: true and keeps it while the snapshot is older", async () => {
    const db = tdb.ownerDb;

    const disabledAt = new Date("2026-11-10T10:00:00.000Z");
    const olderSnapshotAt = new Date("2026-11-10T09:00:00.000Z");
    const newerSnapshotAt = new Date("2026-11-10T11:00:00.000Z");

    const staleSnapAcc = await db
      .insertInto("external_account")
      .values({
        system_id: glSystemId,
        external_id: "gl-disabled-stale-snap",
        login: "disabled.stale.snap",
        person_id: null,
        disabled_at: disabledAt,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const reenabledAcc = await db
      .insertInto("external_account")
      .values({
        system_id: glSystemId,
        external_id: "gl-reenabled-in-source",
        login: "reenabled.in.source",
        person_id: null,
        disabled_at: disabledAt,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("external_object")
      .values([
        {
          system_id: glSystemId,
          kind: "account",
          external_id: "gl-disabled-stale-snap",
          name: "disabled.stale.snap",
          attrs: JSON.stringify({ enabled: true }),
          seen_at: olderSnapshotAt,
        },
        {
          system_id: glSystemId,
          kind: "account",
          external_id: "gl-reenabled-in-source",
          name: "reenabled.in.source",
          attrs: JSON.stringify({ enabled: true }),
          seen_at: newerSnapshotAt,
        },
      ])
      .execute();

    const staleSnapDrift = await db
      .insertInto("drift_event")
      .values({
        run_id: glRunId,
        entitlement_id: glEntId,
        kind: "extra",
        external_account_id: staleSnapAcc.id,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const reenabledDrift = await db
      .insertInto("drift_event")
      .values({
        run_id: glRunId,
        entitlement_id: glEntId,
        kind: "extra",
        external_account_id: reenabledAcc.id,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const listed = await listDrift(
      tdb.appDb,
      adminActor(),
      { limit: 100, open: true },
      { config: makeConfig() },
    );

    const staleRow = listed.items.find((item) => item.id === Number(staleSnapDrift.id));
    expect(staleRow?.account?.sourceState).toBe("disabled_by_dopusk");

    const reenabledRow = listed.items.find((item) => item.id === Number(reenabledDrift.id));
    expect(reenabledRow?.account?.id).toBe(Number(reenabledAcc.id));
    expect(reenabledRow?.account?.sourceState).toBeUndefined();
  });

  it("enforceAccountDrift enqueues resolve_drift for every open extra drift of an unlinked account in any mode with one audit event", async () => {
    const db = tdb.ownerDb;

    const offEnt = await db
      .insertInto("entitlement")
      .values({
        system_id: glSystemId,
        code: "gl-bulk-off",
        name: "GitLab Bulk Off",
        external_ref: JSON.stringify({ object: "group:platform/bulk-off" }),
        approval_class: "standard",
        term_policy: "class",
        reconcile_mode: "off",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const targetAcc = await db
      .insertInto("external_account")
      .values({
        system_id: glSystemId,
        external_id: "gl-bulk-disabled",
        login: "bulk.disabled",
        person_id: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("external_object")
      .values({
        system_id: glSystemId,
        kind: "account",
        external_id: "gl-bulk-disabled",
        name: "bulk.disabled",
        attrs: JSON.stringify({ email: "bulk.disabled@example.com", enabled: false }),
        seen_at: clock.now(),
      })
      .execute();

    const otherAcc = await db
      .insertInto("external_account")
      .values({
        system_id: glSystemId,
        external_id: "gl-bulk-other",
        login: "bulk.other",
        person_id: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const d1 = await db
      .insertInto("drift_event")
      .values({
        run_id: glRunId,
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
        run_id: glRunId,
        entitlement_id: offEnt.id,
        kind: "extra",
        external_account_id: targetAcc.id,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    // Already-resolved row and another account's open row must be ignored.
    await db
      .insertInto("drift_event")
      .values([
        {
          run_id: glRunId,
          entitlement_id: offEnt.id,
          kind: "extra",
          external_account_id: targetAcc.id,
          resolved_at: clock.now(),
          resolution: "enforced",
          details: "{}",
        },
        {
          run_id: glRunId,
          entitlement_id: glEntId,
          kind: "extra",
          external_account_id: otherAcc.id,
          details: "{}",
        },
      ])
      .execute();

    const enqueued: Array<{ driftEventId: string; requestedBy: string | null }> = [];
    let nextTaskId = 7000;
    const okOutbox: OutboxService = {
      enqueue: async (_trx, input) => {
        if (input.operation !== "resolve_drift") {
          throw new Error(`Unexpected operation ${input.operation}`);
        }
        nextTaskId += 1;
        enqueued.push({
          driftEventId: String(input.driftEventId),
          requestedBy:
            input.requestedBy !== undefined && input.requestedBy !== null
              ? String(input.requestedBy)
              : null,
        });
        return {
          id: String(nextTaskId),
          operation: "resolve_drift",
          grantId: null,
          personId: null,
          systemId: null,
          entitlementId: null,
          notificationId: null,
          driftEventId: String(input.driftEventId),
          payload: {},
          idempotencyKey: `resolve_drift:${String(input.driftEventId)}`,
          status: "queued",
          attempts: 0,
          lastError: null,
          result: null,
          requestedBy:
            input.requestedBy !== undefined && input.requestedBy !== null
              ? String(input.requestedBy)
              : null,
          createdAt: clock.now(),
          finishedAt: null,
        };
      },
    };

    // Non-admin caller is rejected.
    await expect(
      enforceAccountDrift(tdb.appDb, userActor(), Number(targetAcc.id), {
        config: makeConfig("off"),
        outbox: okOutbox,
        clock,
      }),
    ).rejects.toMatchObject({ code: "forbidden", details: { reason: "admin_required" } });

    // Works even under global ceiling "off" and entitlement mode "off".
    const res = await enforceAccountDrift(tdb.appDb, adminActor(), Number(targetAcc.id), {
      config: makeConfig("off"),
      outbox: okOutbox,
      clock,
    });
    expect(res.tasks).toEqual([
      { driftId: Number(d1.id), taskId: 7001 },
      { driftId: Number(d2.id), taskId: 7002 },
    ]);
    expect(enqueued).toEqual([
      { driftEventId: d1.id, requestedBy: adminPersonId },
      { driftEventId: d2.id, requestedBy: adminPersonId },
    ]);

    const d1After = await db
      .selectFrom("drift_event")
      .select("last_error")
      .where("id", "=", d1.id)
      .executeTakeFirstOrThrow();
    expect(d1After.last_error).toBeNull();

    const auditRows = await db
      .selectFrom("audit_event")
      .selectAll()
      .where("action", "=", AUDIT_ACTION.DRIFT_ENFORCE_ENQUEUED)
      .where("object_type", "=", AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT)
      .where("object_id", "=", targetAcc.id)
      .execute();
    expect(auditRows).toHaveLength(1);
    expect(auditRows[0]?.details).toMatchObject({
      mode: "manual",
      scope: "account",
      operation: "resolve_drift",
      count: 2,
      driftIds: [Number(d1.id), Number(d2.id)],
      taskIds: [7001, 7002],
      systemCode: "gitlab",
      accountId: Number(targetAcc.id),
    });
  });

  it("enforceAccountDrift refuses protected accounts and the admin's own account without enqueueing tasks", async () => {
    const db = tdb.ownerDb;
    const baseConfig = makeConfig();
    const configWithExcluded: AppConfig = {
      ...baseConfig,
      systems: baseConfig.systems.map((sys) =>
        sys.code === "gitlab"
          ? {
              ...sys,
              connection: {
                ...sys.connection,
                import: { excludeAccounts: ["bulk.excluded", "gl-bulk-excl-id"] },
              },
            }
          : sys,
      ),
    };

    const failOutbox: OutboxService = {
      enqueue: async () => {
        throw new Error("enforceAccountDrift must not enqueue for refused accounts");
      },
    };

    const seedRefused = async (
      externalId: string,
      login: string,
      attrs: Record<string, unknown>,
    ) => {
      const acc = await db
        .insertInto("external_account")
        .values({ system_id: glSystemId, external_id: externalId, login, person_id: null })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("external_object")
        .values({
          system_id: glSystemId,
          kind: "account",
          external_id: externalId,
          name: login,
          attrs: JSON.stringify(attrs),
          seen_at: clock.now(),
        })
        .execute();
      const drift = await db
        .insertInto("drift_event")
        .values({
          run_id: glRunId,
          entitlement_id: glEntId,
          kind: "extra",
          external_account_id: acc.id,
          details: "{}",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return { accountId: acc.id, driftId: drift.id };
    };

    const tokenAcc = await seedRefused("gl-bulk-token", "bulk.token", { tokenAccount: true });
    const botAcc = await seedRefused("gl-bulk-bot", "bulk.project.bot", {
      bot: true,
      enabled: false,
    });
    const rootAcc = await seedRefused("gl-bulk-root", "root", { enabled: false });
    const exclLoginAcc = await seedRefused("gl-bulk-excl-login", "bulk.excluded", {
      enabled: false,
    });
    const exclIdAcc = await seedRefused("gl-bulk-excl-id", "other.bulk", { enabled: false });

    // Own account -> 403 own_account.
    await expect(
      enforceAccountDrift(tdb.appDb, adminActor(), Number(adminGlAccountId), {
        config: configWithExcluded,
        outbox: failOutbox,
        clock,
      }),
    ).rejects.toMatchObject({ code: "forbidden", details: { reason: "own_account" } });

    // Protected accounts (including snapshot bot: true) -> 409 protected_account.
    for (const acc of [tokenAcc, botAcc, rootAcc, exclLoginAcc, exclIdAcc]) {
      await expect(
        enforceAccountDrift(tdb.appDb, adminActor(), Number(acc.accountId), {
          config: configWithExcluded,
          outbox: failOutbox,
          clock,
        }),
      ).rejects.toMatchObject({ code: "conflict", details: { reason: "protected_account" } });
    }

    // Single-row enforceDrift also rejects an account marked bot: true in the latest snapshot.
    await expect(
      enforceDrift(tdb.appDb, adminActor(), Number(botAcc.driftId), {
        config: configWithExcluded,
        outbox: failOutbox,
        clock,
      }),
    ).rejects.toMatchObject({ code: "conflict", details: { reason: "protected_account" } });

    // Account with no open extra drift -> 409 already_resolved.
    const emptyAcc = await db
      .insertInto("external_account")
      .values({
        system_id: glSystemId,
        external_id: "gl-bulk-empty",
        login: "bulk.empty",
        person_id: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await expect(
      enforceAccountDrift(tdb.appDb, adminActor(), Number(emptyAcc.id), {
        config: configWithExcluded,
        outbox: failOutbox,
        clock,
      }),
    ).rejects.toMatchObject({ code: "conflict", details: { reason: "already_resolved" } });

    const refusedAudit = await db
      .selectFrom("audit_event")
      .select("id")
      .where("action", "=", AUDIT_ACTION.DRIFT_ENFORCE_ENQUEUED)
      .where((eb) =>
        eb.or([
          eb.and([
            eb("object_type", "=", AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT),
            eb("object_id", "in", [
              adminGlAccountId,
              tokenAcc.accountId,
              botAcc.accountId,
              rootAcc.accountId,
              exclLoginAcc.accountId,
              exclIdAcc.accountId,
              emptyAcc.id,
            ]),
          ]),
          eb.and([
            eb("object_type", "=", AUDIT_OBJECT_TYPE.DRIFT_EVENT),
            eb("object_id", "=", botAcc.driftId),
          ]),
        ]),
      )
      .execute();
    expect(refusedAudit).toEqual([]);
  });

  it("listDrift openExtraCount and enforceAccountDrift share the same account system boundary", async () => {
    const db = tdb.ownerDb;

    const crossAcc = await db
      .insertInto("external_account")
      .values({
        system_id: glSystemId,
        external_id: "gl-cross-boundary",
        login: "cross.boundary",
        person_id: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const sameSystemDrift = await db
      .insertInto("drift_event")
      .values({
        run_id: glRunId,
        entitlement_id: glEntId,
        kind: "extra",
        external_account_id: crossAcc.id,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    // Artificial cross-system row referencing a Keycloak entitlement for a GitLab account.
    await db
      .insertInto("drift_event")
      .values({
        run_id: kcRunId,
        entitlement_id: kcEntId,
        kind: "extra",
        external_account_id: crossAcc.id,
        details: "{}",
      })
      .execute();

    const listed = await listDrift(
      tdb.appDb,
      adminActor(),
      { limit: 100, open: true },
      { config: makeConfig() },
    );
    const sameSystemItem = listed.items.find((item) => item.id === Number(sameSystemDrift.id));
    expect(sameSystemItem?.account?.openExtraCount).toBe(1);

    const enqueuedIds: string[] = [];
    let nextTaskId = 7500;
    const countOutbox: OutboxService = {
      enqueue: async (_trx, input) => {
        if (input.operation !== "resolve_drift") {
          throw new Error(`Unexpected operation ${input.operation}`);
        }
        nextTaskId += 1;
        enqueuedIds.push(String(input.driftEventId));
        return {
          id: String(nextTaskId),
          operation: "resolve_drift",
          grantId: null,
          personId: null,
          systemId: null,
          entitlementId: null,
          notificationId: null,
          driftEventId: String(input.driftEventId),
          payload: {},
          idempotencyKey: `resolve_drift:${String(input.driftEventId)}`,
          status: "queued",
          attempts: 0,
          lastError: null,
          result: null,
          requestedBy: String(adminPersonId),
          createdAt: clock.now(),
          finishedAt: null,
        };
      },
    };

    const enforced = await enforceAccountDrift(tdb.appDb, adminActor(), Number(crossAcc.id), {
      config: makeConfig(),
      outbox: countOutbox,
      clock,
    });
    expect(enforced.tasks).toHaveLength(1);
    expect(enforced.tasks[0]?.driftId).toBe(Number(sameSystemDrift.id));
    expect(enqueuedIds).toEqual([sameSystemDrift.id]);
  });

  it("enforceAccountDrift rolls back state, tasks, and audit atomically if enqueueing fails mid-batch", async () => {
    const db = tdb.ownerDb;

    const ent2 = await db
      .insertInto("entitlement")
      .values({
        system_id: glSystemId,
        code: "gl-bulk-atomic",
        name: "GitLab Bulk Atomic",
        external_ref: JSON.stringify({ object: "group:platform/bulk-atomic" }),
        approval_class: "standard",
        term_policy: "class",
        reconcile_mode: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const atomicAcc = await db
      .insertInto("external_account")
      .values({
        system_id: glSystemId,
        external_id: "gl-bulk-atomic-acc",
        login: "bulk.atomic",
        person_id: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const d1 = await db
      .insertInto("drift_event")
      .values({
        run_id: glRunId,
        entitlement_id: glEntId,
        kind: "extra",
        external_account_id: atomicAcc.id,
        last_error: "system_unavailable",
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const d2 = await db
      .insertInto("drift_event")
      .values({
        run_id: glRunId,
        entitlement_id: ent2.id,
        kind: "extra",
        external_account_id: atomicAcc.id,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    try {
      const realOutbox = createOutbox({ boss: apiBoss });
      let calls = 0;
      let firstTaskId: string | undefined;
      const flakyOutbox: OutboxService = {
        enqueue: async (trx, input) => {
          calls += 1;
          if (calls === 2) {
            throw new Error("simulated queue failure on second item");
          }
          const created = await realOutbox.enqueue(trx, input);
          firstTaskId = created.id;
          return created;
        },
      };

      await expect(
        enforceAccountDrift(tdb.appDb, adminActor(), Number(atomicAcc.id), {
          config: makeConfig(),
          outbox: flakyOutbox,
          clock,
        }),
      ).rejects.toThrow("simulated queue failure on second item");

      expect(firstTaskId).toBeDefined();

      const d1After = await db
        .selectFrom("drift_event")
        .select("last_error")
        .where("id", "=", d1.id)
        .executeTakeFirstOrThrow();
      expect(d1After.last_error).toBe("system_unavailable");

      const outboxRows = await db
        .selectFrom("outbox_task")
        .select("id")
        .where("drift_event_id", "in", [d1.id, d2.id])
        .execute();
      expect(outboxRows).toEqual([]);

      const pgBossJobs = await sql<{ id: string }>`
        SELECT id FROM pgboss.job WHERE name = 'resolve_drift' AND data->>'taskId' = ${firstTaskId ?? ""}
      `.execute(db);
      expect(pgBossJobs.rows).toEqual([]);

      const auditRows = await db
        .selectFrom("audit_event")
        .select("id")
        .where("action", "=", AUDIT_ACTION.DRIFT_ENFORCE_ENQUEUED)
        .where("object_type", "=", AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT)
        .where("object_id", "=", atomicAcc.id)
        .execute();
      expect(auditRows).toEqual([]);
    } finally {
      await apiBoss.stop();
    }
  });

  it("lists account state drift without an entitlement, rejects accept, and enforces enable_account/disable_account in observe mode", async () => {
    const db = tdb.ownerDb;
    const cfg = makeConfig();
    const { getConnectorSchema } = await import("../../src/connector-schemas");

    const disabledPerson = await db
      .insertInto("person")
      .values({
        login: "acct.disabled.ext",
        full_name: "Account Disabled Externally",
        email: "acct.disabled.ext@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const reenabledPerson = await db
      .insertInto("person")
      .values({
        login: "acct.reenabled.ext",
        full_name: "Account Reenabled Externally",
        email: "acct.reenabled.ext@example.com",
        status: "disabled",
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const protectedPerson = await db
      .insertInto("person")
      .values({
        login: "acct.protected",
        full_name: "Account Protected",
        email: "acct.protected@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const insertAccountWithState = async (
      systemId: string,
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
          system_id: systemId,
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
          system_id: systemId,
          kind: "account",
          external_id: externalId,
          name: login,
          attrs: JSON.stringify({ email, enabled }),
          seen_at: clock.now(),
        })
        .execute();
      return acc;
    };

    const disabledAcc = await insertAccountWithState(
      glSystemId,
      "gl-acct-disabled",
      "acct.disabled.ext",
      disabledPerson.id,
      "acct.disabled.ext@example.com",
      false,
    );
    const reenabledAcc = await insertAccountWithState(
      glSystemId,
      "gl-acct-reenabled",
      "acct.reenabled.ext",
      reenabledPerson.id,
      "acct.reenabled.ext@example.com",
      true,
      clock.now(),
    );
    await insertAccountWithState(
      glSystemId,
      "gl-acct-protected",
      "acct.protected",
      protectedPerson.id,
      "acct.protected@example.com",
      false,
    );
    // Own account of admin (adminGlAccountId already exists in glSystemId)
    await db
      .updateTable("external_object")
      .set({
        attrs: JSON.stringify({ email: "drift.admin@example.com", enabled: false }),
        seen_at: clock.now(),
      })
      .where("system_id", "=", glSystemId)
      .where("external_id", "=", "gl-admin")
      .execute();

    const reconcileOpts: Parameters<typeof runSystemReconcile>[2] & {
      protectedAccounts?: readonly string[];
    } = {
      clock,
      ceiling: "observe",
      accountDirectory: "external",
      schema: getConnectorSchema("gitlab"),
      snapshotAt: clock.now(),
      protectedAccounts: ["acct.protected"],
    };
    const reconcileRes = await runSystemReconcile(tdb.appDb, glSystemId, reconcileOpts);
    expect({ ...reconcileRes }).toMatchObject({ status: "done", accountFound: 3 });

    const kindFilter = driftListQuerySchema.safeParse({ kind: "account" });
    expect(kindFilter.success).toBe(true);

    const listed = await listDrift(
      tdb.appDb,
      adminActor(),
      { system: "gitlab", open: true, limit: 100 },
      { config: cfg },
    );
    const accountItems = listed.items.filter((item) => String(item.kind) === "account");
    expect(accountItems).toHaveLength(3);

    const enableItem = accountItems.find((item) => item.account?.id === Number(disabledAcc.id));
    const disableItem = accountItems.find((item) => item.account?.id === Number(reenabledAcc.id));
    const ownItem = accountItems.find((item) => item.account?.id === Number(adminGlAccountId));
    expect(enableItem).toBeDefined();
    expect(disableItem).toBeDefined();
    expect(ownItem?.isOwnAccount).toBe(true);
    expect(enableItem?.entitlement).toBeUndefined();
    expect({ ...enableItem }).toMatchObject({
      kind: "account",
      effectiveMode: "observe",
      managedBy: "dopusk",
      system: { code: "gitlab" },
      accountState: { actualEnabled: false, expectedEnabled: true, supported: true },
    });

    if (!enableItem || !disableItem || !ownItem) {
      throw new Error("Expected account drift items");
    }

    await expect(
      acceptDrift(tdb.appDb, adminActor(), enableItem.id, { config: cfg, clock }),
    ).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "account_not_acceptable" },
    });

    await expect(
      enforceDrift(tdb.appDb, adminActor(), ownItem.id, {
        config: cfg,
        outbox: { enqueue: async () => Promise.reject(new Error("should not enqueue")) },
        clock,
      }),
    ).rejects.toMatchObject({
      code: "forbidden",
      details: { reason: "own_account" },
    });

    const apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();
    try {
      const outbox = createOutbox({ boss: apiBoss });
      const enableEnforce = await enforceDrift(tdb.appDb, adminActor(), enableItem.id, {
        config: cfg,
        outbox,
        clock,
      });
      const disableEnforce = await enforceDrift(tdb.appDb, adminActor(), disableItem.id, {
        config: cfg,
        outbox,
        clock,
      });

      const tasks = await db
        .selectFrom("outbox_task")
        .select(["id", "operation", "person_id", "system_id", "payload"])
        .where("id", "in", [String(enableEnforce.taskId), String(disableEnforce.taskId)])
        .orderBy("id", "asc")
        .execute();
      expect(tasks).toMatchObject([
        {
          id: String(enableEnforce.taskId),
          operation: "enable_account",
          person_id: disabledPerson.id,
          system_id: glSystemId,
        },
        {
          id: String(disableEnforce.taskId),
          operation: "disable_account",
          person_id: reenabledPerson.id,
          system_id: glSystemId,
        },
      ]);

      const audits = await db
        .selectFrom("audit_event")
        .select(["object_id", "details"])
        .where("action", "=", AUDIT_ACTION.DRIFT_ENFORCE_ENQUEUED)
        .where("object_type", "=", AUDIT_OBJECT_TYPE.DRIFT_EVENT)
        .where("object_id", "in", [String(enableItem.id), String(disableItem.id)])
        .orderBy("id", "asc")
        .execute();
      expect(audits).toMatchObject([
        {
          object_id: String(enableItem.id),
          details: { mode: "manual", operation: "enable_account", systemCode: "gitlab" },
        },
        {
          object_id: String(disableItem.id),
          details: { mode: "manual", operation: "disable_account", systemCode: "gitlab" },
        },
      ]);
    } finally {
      await apiBoss.stop();
    }
  });

  it("rejects account drift enforce for active admins, protectedAccounts, and unsupported connectors", async () => {
    const db = tdb.ownerDb;
    const cfg = makeConfig();
    const { getConnectorSchema } = await import("../../src/connector-schemas");
    const gitlabSchema = getConnectorSchema("gitlab");
    if (!gitlabSchema) {
      throw new Error("Expected gitlab connector schema");
    }
    const failOutbox: OutboxService = {
      enqueue: async () => Promise.reject(new Error("should not enqueue")),
    };

    const seedOpenAccountDrift = async (input: {
      login: string;
      email: string | null;
      externalId: string;
    }) => {
      const person = await db
        .insertInto("person")
        .values({
          login: input.login,
          full_name: input.login,
          email: input.email,
          status: "active",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const account = await db
        .insertInto("external_account")
        .values({
          system_id: glSystemId,
          external_id: input.externalId,
          login: input.login,
          person_id: person.id,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("external_object")
        .values({
          system_id: glSystemId,
          kind: "account",
          external_id: input.externalId,
          name: input.login,
          attrs: JSON.stringify({ enabled: false }),
          seen_at: clock.now(),
        })
        .execute();
      const drift = await db
        .insertInto("drift_event")
        .values({
          run_id: glRunId,
          entitlement_id: null,
          kind: "account",
          external_account_id: account.id,
          grant_id: null,
          detected_at: clock.now(),
          details: JSON.stringify({
            accountState: { actualEnabled: false, expectedEnabled: true },
          }),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return { personId: person.id, accountId: account.id, driftId: Number(drift.id) };
    };

    // Active admin with null person.email and distinct auth_user.email:
    // only adminPersonIds protects this account.
    const otherAdmin = await seedOpenAccountDrift({
      login: "acct.other.admin",
      email: null,
      externalId: "gl-other-admin",
    });
    await db
      .insertInto("auth_user")
      .values({
        id: "core-drift-other-admin",
        person_id: otherAdmin.personId,
        name: "Other Active Admin",
        email: "other-admin-auth@example.com",
        locale: "en",
        role: "admin",
      })
      .execute();
    await expect(
      enforceDrift(tdb.appDb, adminActor(), otherAdmin.driftId, {
        config: cfg,
        outbox: failOutbox,
        clock,
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "protected_account" },
    });

    // Non-admin listed in connection.protectedAccounts.
    const cfgProtected = await seedOpenAccountDrift({
      login: "acct.cfg.protected",
      email: "acct.cfg.protected@example.com",
      externalId: "gl-cfg-protected",
    });
    const cfgWithProtected = loadConfig(BASE_ENV, {
      profile: "api",
      yaml: BASE_YAML.replace(
        "      baseUrl: https://gitlab.example.com",
        "      baseUrl: https://gitlab.example.com\n      protectedAccounts: [acct.cfg.protected]",
      ),
    });
    await expect(
      enforceDrift(tdb.appDb, adminActor(), cfgProtected.driftId, {
        config: cfgWithProtected,
        outbox: failOutbox,
        clock,
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "protected_account" },
    });

    // Connector without enableAccount capability.
    const unsupported = await seedOpenAccountDrift({
      login: "acct.unsupported",
      email: "acct.unsupported@example.com",
      externalId: "gl-unsupported",
    });
    await expect(
      enforceDrift(tdb.appDb, adminActor(), unsupported.driftId, {
        config: cfg,
        outbox: failOutbox,
        clock,
        schemas: {
          gitlab: {
            ...gitlabSchema,
            capabilities: [],
          },
        },
      }),
    ).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "account_action_not_supported" },
    });
  });

  it("enqueues drift disable_account with a distinct idempotency key so it coexists with offboarding disable_account", async () => {
    const db = tdb.ownerDb;
    const cfg = makeConfig();
    const person = await db
      .insertInto("person")
      .values({
        login: "acct.coexist.disable",
        full_name: "Account Coexist Disable",
        email: "acct.coexist.disable@example.com",
        status: "disabled",
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const account = await db
      .insertInto("external_account")
      .values({
        system_id: glSystemId,
        external_id: "gl-coexist-disable",
        login: "acct.coexist.disable",
        person_id: person.id,
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const drift = await db
      .insertInto("drift_event")
      .values({
        run_id: glRunId,
        entitlement_id: null,
        kind: "account",
        external_account_id: account.id,
        grant_id: null,
        detected_at: clock.now(),
        details: JSON.stringify({ accountState: { actualEnabled: true, expectedEnabled: false } }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();
    try {
      const outbox = createOutbox({ boss: apiBoss });
      const offboardingTask = await tdb.appDb.transaction().execute((trx) =>
        outbox.enqueue(trx, {
          operation: "disable_account",
          personId: person.id,
          systemId: glSystemId,
          payload: { requestId: 901 },
        }),
      );

      const driftEnforce = await enforceDrift(tdb.appDb, adminActor(), Number(drift.id), {
        config: cfg,
        outbox,
        clock,
      });
      expect(driftEnforce.taskId).not.toBe(Number(offboardingTask.id));

      const repeatEnforce = await enforceDrift(tdb.appDb, adminActor(), Number(drift.id), {
        config: cfg,
        outbox,
        clock,
      });
      expect(repeatEnforce.taskId).toBe(driftEnforce.taskId);

      const tasks = await db
        .selectFrom("outbox_task")
        .select(["id", "operation", "idempotency_key", "payload", "status"])
        .where("id", "in", [offboardingTask.id, String(driftEnforce.taskId)])
        .orderBy("id", "asc")
        .execute();
      expect(tasks).toMatchObject([
        {
          id: offboardingTask.id,
          operation: "disable_account",
          idempotency_key: `disable_account:${person.id}:${glSystemId}`,
          payload: { requestId: 901 },
          status: "queued",
        },
        {
          id: String(driftEnforce.taskId),
          operation: "disable_account",
          idempotency_key: `disable_account:${person.id}:${glSystemId}:drift:${drift.id}`,
          payload: { driftEventId: Number(drift.id) },
          status: "queued",
        },
      ]);
    } finally {
      await apiBoss.stop();
    }
  });

  it("links an account alongside member import without 40P01", async () => {
    const db = tdb.ownerDb;
    const config = makeConfig();
    const racePersonId = (
      await db
        .insertInto("person")
        .values({
          login: "drift.race",
          full_name: "Race Link",
          email: "race.link@example.com",
          kind: "employee",
          status: "active",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const raceEntId = (
      await db
        .insertInto("entitlement")
        .values({
          system_id: glSystemId,
          code: "gl-race",
          name: "GitLab Race",
          external_ref: JSON.stringify({
            object: "group:platform/race",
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
    const raceAccountId = (
      await db
        .insertInto("external_account")
        .values({
          system_id: glSystemId,
          external_id: "gl-race",
          login: "unlinked.race",
          person_id: null,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    await db
      .insertInto("external_object")
      .values([
        {
          system_id: glSystemId,
          kind: "account",
          external_id: "gl-race",
          name: "unlinked.race",
          attrs: JSON.stringify({ email: "RACE.LINK@EXAMPLE.COM" }),
          seen_at: clock.now(),
        },
        {
          system_id: glSystemId,
          kind: "group",
          external_id: "group:platform/race",
          attrs: "{}",
          seen_at: clock.now(),
        },
        {
          system_id: glSystemId,
          kind: "membership",
          external_id: "gl-race",
          parent_external_id: "group:platform/race",
          attrs: JSON.stringify({ level: "developer" }),
          seen_at: clock.now(),
        },
      ])
      .execute();

    const linkDb = openNamedDb(tdb.appUrl, "drift-link-writer", { lockTimeoutMs: 5_000 });
    const importDb = openNamedDb(tdb.appUrl, "drift-link-import", { lockTimeoutMs: 5_000 });
    const pause = createGate();
    let importSettled = false;
    let linkPromise: ReturnType<typeof linkExternalAccount> | undefined;
    let importPromise: ReturnType<typeof applyMemberImport> | undefined;

    try {
      linkPromise = linkExternalAccount(
        linkDb.withPlugin(
          pauseOnceOnLock(
            [
              { table: "person", modifiers: ["ForShare", "ForNoKeyUpdate", "ForUpdate"] },
              { table: "external_account", modifiers: ["ForUpdate"] },
            ],
            async () => {
              pause.markPaused();
              await pause.gate;
            },
          ),
        ),
        adminActor(),
        Number(raceAccountId),
        { personId: Number(racePersonId) },
        { clock },
      );
      const linkOutcome = Promise.allSettled([linkPromise]);
      await Promise.race([pause.paused, linkOutcome]);

      importPromise = applyMemberImport(importDb, adminActor(), [Number(raceEntId)], {
        config,
        clock,
      }).finally(() => {
        importSettled = true;
      });
      const importOutcome = Promise.allSettled([importPromise]);

      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "drift-link-import",
          blocker: "drift-link-writer",
          settled: () => importSettled,
        }),
      ).toBe("waited");

      pause.release();
      expect(await linkOutcome).toMatchObject([
        {
          status: "fulfilled",
          value: { id: Number(raceAccountId), personId: Number(racePersonId) },
        },
      ]);
      expect(await importOutcome).toMatchObject([{ status: "fulfilled", value: { created: 1 } }]);

      const linked = await db
        .selectFrom("external_account")
        .select("person_id")
        .where("id", "=", raceAccountId)
        .executeTakeFirstOrThrow();
      expect(linked.person_id).toBe(racePersonId);
    } finally {
      pause.release();
      await Promise.allSettled([linkPromise, importPromise]);
      await Promise.all([linkDb.destroy(), importDb.destroy()]);
    }
  }, 30_000);

  it("links an account alongside a non-identity snapshot without 40P01", async () => {
    const db = tdb.ownerDb;
    // The snapshot replaces every object of its system, so the race runs on a system of its own.
    const snapSystemId = (
      await db
        .insertInto("target_system")
        .values({
          code: "gitlab-snapshot",
          name: "GitLab Snapshot",
          connector_type: "gitlab",
          mark: 0,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const snapPersonId = (
      await db
        .insertInto("person")
        .values({
          login: "drift.snap",
          full_name: "Snap Link",
          email: "snap.link@example.com",
          kind: "employee",
          status: "active",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const snapAccountId = (
      await db
        .insertInto("external_account")
        .values({
          system_id: snapSystemId,
          external_id: "gl-snap",
          login: "unlinked.snap",
          person_id: null,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    await db
      .insertInto("external_object")
      .values({
        system_id: snapSystemId,
        kind: "account",
        external_id: "gl-snap",
        name: "unlinked.snap",
        attrs: JSON.stringify({ email: "SNAP.LINK@EXAMPLE.COM" }),
        seen_at: clock.now(),
      })
      .execute();

    const linkDb = openNamedDb(tdb.appUrl, "drift-snapshot-link", { lockTimeoutMs: 5_000 });
    const snapshotDb = openNamedDb(tdb.appUrl, "drift-snapshot-apply", {
      lockTimeoutMs: 5_000,
    });
    const pause = createGate();
    let snapshotSettled = false;
    let linkPromise: ReturnType<typeof linkExternalAccount> | undefined;
    let snapshotPromise: ReturnType<typeof applySystemSnapshot> | undefined;

    try {
      linkPromise = linkExternalAccount(
        linkDb.withPlugin(
          pauseOnceOnLock(
            [{ table: "person", modifiers: ["ForShare", "ForNoKeyUpdate", "ForUpdate"] }],
            async () => {
              pause.markPaused();
              await pause.gate;
            },
          ),
        ),
        adminActor(),
        Number(snapAccountId),
        { personId: Number(snapPersonId) },
        { clock },
      );
      const linkOutcome = Promise.allSettled([linkPromise]);
      await Promise.race([pause.paused, linkOutcome]);

      snapshotPromise = applySystemSnapshot(snapshotDb, {
        systemId: snapSystemId,
        systemCode: "gitlab-snapshot",
        identitySystemCode: "keycloak",
        clock,
        objects: [
          {
            kind: "account",
            externalId: "gl-snap",
            name: "unlinked.snap",
            attrs: { email: "snap.link@example.com", login: "unlinked.snap" },
          },
        ],
        membersByGroup: new Map(),
      }).finally(() => {
        snapshotSettled = true;
      });
      const snapshotOutcome = Promise.allSettled([snapshotPromise]);

      // Not asserted: the snapshot settles without waiting, and a wait would surface as 40P01 below.
      await waitForLockWait({
        observer: tdb.ownerDb,
        waiter: "drift-snapshot-apply",
        blocker: "drift-snapshot-link",
        settled: () => snapshotSettled,
      });

      pause.release();
      expect(await snapshotOutcome).toMatchObject([
        { status: "fulfilled", value: { counts: { accountsLinked: 1 } } },
      ]);
      const [rejectedLink] = await linkOutcome;
      expect(rejectedLink).toMatchObject({
        status: "rejected",
        reason: { code: "conflict", details: { reason: "account_linked" } },
      });

      const linked = await db
        .selectFrom("external_account")
        .select("person_id")
        .where("id", "=", snapAccountId)
        .executeTakeFirstOrThrow();
      expect(linked.person_id).toBe(snapPersonId);
    } finally {
      pause.release();
      await Promise.allSettled([linkPromise, snapshotPromise]);
      await Promise.all([linkDb.destroy(), snapshotDb.destroy()]);
    }
  }, 30_000);

  it("removeDisabledUnlinkedAccountAccess enqueues remove_account_access with audit for disabled unlinked accounts and deduplicates", async () => {
    const db = tdb.ownerDb;
    const cfg = makeConfig();

    const disabledInSourceAcc = await db
      .insertInto("external_account")
      .values({
        system_id: glSystemId,
        external_id: "gl-unlinked-disabled-src",
        login: "unlinked.disabled.src",
        person_id: null,
        disabled_at: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("external_object")
      .values({
        system_id: glSystemId,
        kind: "account",
        external_id: "gl-unlinked-disabled-src",
        name: "unlinked.disabled.src",
        attrs: JSON.stringify({ email: "unlinked.disabled.src@example.com", enabled: false }),
        seen_at: clock.now(),
      })
      .execute();
    const erroredDrift = await db
      .insertInto("drift_event")
      .values({
        run_id: glRunId,
        entitlement_id: glEntId,
        kind: "extra",
        external_account_id: disabledInSourceAcc.id,
        last_error: "system_unavailable",
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    // Unlinked account disabled by dopusk with zero open drift rows (memberships only outside catalog).
    const disabledByDopuskNoDriftAcc = await db
      .insertInto("external_account")
      .values({
        system_id: glSystemId,
        external_id: "gl-unlinked-disabled-dopusk",
        login: "unlinked.disabled.dopusk",
        person_id: null,
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    try {
      const outbox = createOutbox({ boss: apiBoss });

      await expect(
        removeDisabledUnlinkedAccountAccess(
          tdb.appDb,
          userActor(),
          Number(disabledInSourceAcc.id),
          {
            config: cfg,
            outbox,
            clock,
          },
        ),
      ).rejects.toMatchObject({ code: "forbidden", details: { reason: "admin_required" } });

      const first = await removeDisabledUnlinkedAccountAccess(
        tdb.appDb,
        adminActor(),
        Number(disabledInSourceAcc.id),
        { config: cfg, outbox, clock },
      );
      const repeat = await removeDisabledUnlinkedAccountAccess(
        tdb.appDb,
        adminActor(),
        Number(disabledInSourceAcc.id),
        { config: cfg, outbox, clock },
      );
      expect(repeat.taskId).toBe(first.taskId);

      const taskRow = await db
        .selectFrom("outbox_task")
        .select(["id", "operation", "system_id", "person_id", "payload", "requested_by", "status"])
        .where("id", "=", String(first.taskId))
        .executeTakeFirstOrThrow();
      expect(taskRow).toEqual({
        id: String(first.taskId),
        operation: "remove_account_access",
        system_id: glSystemId,
        person_id: null,
        payload: { externalAccountId: Number(disabledInSourceAcc.id) },
        requested_by: String(adminActor().personId),
        status: "queued",
      });

      const driftAfter = await db
        .selectFrom("drift_event")
        .select("last_error")
        .where("id", "=", erroredDrift.id)
        .executeTakeFirstOrThrow();
      expect(driftAfter.last_error).toBeNull();

      const auditRows = await db
        .selectFrom("audit_event")
        .select(["action", "object_type", "object_id", "details"])
        .where("action", "=", AUDIT_ACTION.DRIFT_ENFORCE_ENQUEUED)
        .where("object_type", "=", AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT)
        .where("object_id", "=", disabledInSourceAcc.id)
        .orderBy("id", "asc")
        .execute();
      expect(auditRows.length).toBeGreaterThanOrEqual(1);
      expect(auditRows[0]?.details).toMatchObject({
        mode: "manual",
        scope: "account_all_access",
        operation: "remove_account_access",
        taskId: first.taskId,
        systemCode: "gitlab",
        accountId: Number(disabledInSourceAcc.id),
        externalId: "gl-unlinked-disabled-src",
        driftIds: [Number(erroredDrift.id)],
      });

      // Works with zero open extra drift rows too.
      const noDriftRes = await removeDisabledUnlinkedAccountAccess(
        tdb.appDb,
        adminActor(),
        Number(disabledByDopuskNoDriftAcc.id),
        { config: cfg, outbox, clock },
      );
      const noDriftTask = await db
        .selectFrom("outbox_task")
        .select(["operation", "system_id", "person_id", "payload"])
        .where("id", "=", String(noDriftRes.taskId))
        .executeTakeFirstOrThrow();
      expect(noDriftTask).toEqual({
        operation: "remove_account_access",
        system_id: glSystemId,
        person_id: null,
        payload: { externalAccountId: Number(disabledByDopuskNoDriftAcc.id) },
      });
    } finally {
      await apiBoss.stop();
    }
  });

  it("removeDisabledUnlinkedAccountAccess refuses linked, enabled, own, and protected/admin/bot/excluded accounts", async () => {
    const db = tdb.ownerDb;
    const failOutbox: OutboxService = {
      enqueue: async () => {
        throw new Error(
          "removeDisabledUnlinkedAccountAccess must not enqueue for refused accounts",
        );
      },
    };
    const cfg = loadConfig(BASE_ENV, {
      profile: "api",
      yaml: BASE_YAML.replace(
        "      baseUrl: https://gitlab.example.com",
        "      baseUrl: https://gitlab.example.com\n      protectedAccounts: [cfg.protected.unlinked]\n      import:\n        excludeAccounts: [excluded.unlinked]",
      ),
    });

    const seedUnlinked = async (input: {
      externalId: string;
      login: string;
      attrs?: Record<string, unknown>;
      disabledAt?: Date | null;
      seenAt?: Date;
    }) => {
      const acc = await db
        .insertInto("external_account")
        .values({
          system_id: glSystemId,
          external_id: input.externalId,
          login: input.login,
          person_id: null,
          disabled_at: input.disabledAt ?? null,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      if (input.attrs) {
        await db
          .insertInto("external_object")
          .values({
            system_id: glSystemId,
            kind: "account",
            external_id: input.externalId,
            name: input.login,
            attrs: JSON.stringify(input.attrs),
            seen_at: input.seenAt ?? clock.now(),
          })
          .execute();
      }
      return acc.id;
    };

    // Missing account -> 404.
    await expect(
      removeDisabledUnlinkedAccountAccess(tdb.appDb, adminActor(), 999_999, {
        config: cfg,
        outbox: failOutbox,
        clock,
      }),
    ).rejects.toMatchObject({ code: "not_found" });

    // Linked to caller -> 403 own_account.
    await expect(
      removeDisabledUnlinkedAccountAccess(tdb.appDb, adminActor(), Number(adminGlAccountId), {
        config: cfg,
        outbox: failOutbox,
        clock,
      }),
    ).rejects.toMatchObject({ code: "forbidden", details: { reason: "own_account" } });

    // Linked to another person (even if disabled) -> 409 account_linked.
    const linkedPerson = await db
      .insertInto("person")
      .values({
        login: "linked.disabled.target",
        full_name: "Linked Disabled Target",
        email: "linked.disabled.target@example.com",
        status: "disabled",
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const linkedAcc = await db
      .insertInto("external_account")
      .values({
        system_id: glSystemId,
        external_id: "gl-linked-disabled-target",
        login: "linked.disabled.target",
        person_id: linkedPerson.id,
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await expect(
      removeDisabledUnlinkedAccountAccess(tdb.appDb, adminActor(), Number(linkedAcc.id), {
        config: cfg,
        outbox: failOutbox,
        clock,
      }),
    ).rejects.toMatchObject({ code: "conflict", details: { reason: "account_linked" } });

    // Unlinked account matching caller's email -> 403 own_account.
    const ownEmailUnlinked = await seedUnlinked({
      externalId: "gl-own-email-unlinked",
      login: "alias.own",
      attrs: { email: "DRIFT.ADMIN@EXAMPLE.COM", enabled: false },
    });
    await expect(
      removeDisabledUnlinkedAccountAccess(tdb.appDb, adminActor(), Number(ownEmailUnlinked), {
        config: cfg,
        outbox: failOutbox,
        clock,
      }),
    ).rejects.toMatchObject({ code: "forbidden", details: { reason: "own_account" } });

    // Active / enabled unlinked account -> 409 account_not_disabled.
    const activeUnlinked = await seedUnlinked({
      externalId: "gl-active-unlinked",
      login: "active.unlinked.check",
      attrs: { email: "active.unlinked.check@example.com", enabled: true },
    });
    await expect(
      removeDisabledUnlinkedAccountAccess(tdb.appDb, adminActor(), Number(activeUnlinked), {
        config: cfg,
        outbox: failOutbox,
        clock,
      }),
    ).rejects.toMatchObject({ code: "conflict", details: { reason: "account_not_disabled" } });

    // Unlinked account disabled_at set, then re-enabled in a newer snapshot -> 409 account_not_disabled.
    const reenabledUnlinked = await seedUnlinked({
      externalId: "gl-reenabled-unlinked",
      login: "reenabled.unlinked.check",
      disabledAt: new Date(clock.now().getTime() - 60_000),
      seenAt: clock.now(),
      attrs: { email: "reenabled.unlinked.check@example.com", enabled: true },
    });
    await expect(
      removeDisabledUnlinkedAccountAccess(tdb.appDb, adminActor(), Number(reenabledUnlinked), {
        config: cfg,
        outbox: failOutbox,
        clock,
      }),
    ).rejects.toMatchObject({ code: "conflict", details: { reason: "account_not_disabled" } });

    // Protected accounts (root, configured protectedAccounts, import.excludeAccounts, bot, tokenAccount, other active admin email) -> 409 protected_account.
    const otherAdminPerson = await db
      .insertInto("person")
      .values({
        login: "unlinked.admin.prot",
        full_name: "Unlinked Admin Prot",
        email: "other.active.admin@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("auth_user")
      .values({
        id: "auth-unlinked-admin-prot",
        person_id: otherAdminPerson.id,
        name: "Unlinked Admin Prot",
        email: "other.active.admin@example.com",
        locale: "en",
        role: "admin",
      })
      .execute();

    const protectedIds = await Promise.all([
      seedUnlinked({
        externalId: "gl-root-unlinked-check",
        login: "root",
        attrs: { email: "root@example.com", enabled: false },
      }),
      seedUnlinked({
        externalId: "gl-cfg-prot-unlinked",
        login: "cfg.protected.unlinked",
        attrs: { email: "cfg.prot@example.com", enabled: false },
      }),
      seedUnlinked({
        externalId: "gl-excl-unlinked",
        login: "excluded.unlinked",
        attrs: { email: "excluded@example.com", enabled: false },
      }),
      seedUnlinked({
        externalId: "gl-bot-unlinked",
        login: "project_99_bot",
        attrs: { bot: true, enabled: false },
      }),
      seedUnlinked({
        externalId: "gl-token-unlinked",
        login: "service.token",
        attrs: { tokenAccount: true, enabled: false },
      }),
      seedUnlinked({
        externalId: "gl-other-admin-email-unlinked",
        login: "former.admin.alias",
        attrs: { email: "OTHER.ACTIVE.ADMIN@EXAMPLE.COM", enabled: false },
      }),
    ]);

    for (const accId of protectedIds) {
      await expect(
        removeDisabledUnlinkedAccountAccess(tdb.appDb, adminActor(), Number(accId), {
          config: cfg,
          outbox: failOutbox,
          clock,
        }),
      ).rejects.toMatchObject({ code: "conflict", details: { reason: "protected_account" } });
    }
  });

  it("enforces direct_role drift manually, in bulk via enforceAccountDrift, and via removeDisabledUnlinkedAccountAccess, and rejects accept/ignore/protected/own", async () => {
    const db = tdb.ownerDb;
    const cfg = makeConfig();
    const apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    try {
      const outbox = createOutbox({ boss: apiBoss });

      const targetPerson = await db
        .insertInto("person")
        .values({
          login: "kc.core.direct.target",
          full_name: "KC Core Direct Target",
          email: "kc.core.direct.target@example.com",
          status: "active",
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      const targetAcc = await db
        .insertInto("external_account")
        .values({
          system_id: kcSystemId,
          external_id: "kc-core-direct-target",
          login: "kc.core.direct.target",
          person_id: targetPerson.id,
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      const directRoleDrift = await db
        .insertInto("drift_event")
        .values({
          run_id: kcRunId,
          entitlement_id: null,
          kind: "direct_role",
          external_account_id: targetAcc.id,
          details: JSON.stringify({
            directRoles: ["realm:app-viewer"],
            catalogRoles: ["realm:app-viewer"],
          }),
          last_error: "unmanaged_access",
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      // acceptDrift rejects direct_role with 409 direct_role_not_acceptable.
      await expect(
        acceptDrift(tdb.appDb, adminActor(), Number(directRoleDrift.id), { config: cfg, clock }),
      ).rejects.toMatchObject({
        code: "conflict",
        details: { reason: "direct_role_not_acceptable" },
      });

      // enforceDrift rejects when directRoles.mode === "ignore".
      const ignoredCfg = loadConfig(BASE_ENV, {
        profile: "api",
        yaml: BASE_YAML.replace(
          "      realm: main",
          "      realm: main\n      directRoles:\n        mode: ignore",
        ),
      });
      await expect(
        enforceDrift(tdb.appDb, adminActor(), Number(directRoleDrift.id), {
          config: ignoredCfg,
          outbox,
          clock,
        }),
      ).rejects.toMatchObject({
        code: "conflict",
        details: { reason: "account_action_not_supported" },
      });

      // Own account -> 403 own_account.
      const ownAcc = await db
        .insertInto("external_account")
        .values({
          system_id: kcSystemId,
          external_id: "kc-core-direct-own",
          login: "kc.core.direct.own",
          person_id: adminPersonId,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const ownDrift = await db
        .insertInto("drift_event")
        .values({
          run_id: kcRunId,
          entitlement_id: null,
          kind: "direct_role",
          external_account_id: ownAcc.id,
          details: JSON.stringify({
            directRoles: ["realm:app-viewer"],
            catalogRoles: ["realm:app-viewer"],
          }),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await expect(
        enforceDrift(tdb.appDb, adminActor(), Number(ownDrift.id), {
          config: cfg,
          outbox,
          clock,
        }),
      ).rejects.toMatchObject({ code: "forbidden", details: { reason: "own_account" } });

      // Protected account (connection.protectedAccounts) -> 409 protected_account.
      const protCfg = loadConfig(BASE_ENV, {
        profile: "api",
        yaml: BASE_YAML.replace(
          "      realm: main",
          "      realm: main\n      protectedAccounts: [kc.core.direct.target]",
        ),
      });
      await expect(
        enforceDrift(tdb.appDb, adminActor(), Number(directRoleDrift.id), {
          config: protCfg,
          outbox,
          clock,
        }),
      ).rejects.toMatchObject({ code: "conflict", details: { reason: "protected_account" } });

      // enforceDrift succeeds, clears last_error, and enqueues resolve_drift.
      const enforced = await enforceDrift(tdb.appDb, adminActor(), Number(directRoleDrift.id), {
        config: cfg,
        outbox,
        clock,
      });
      expect(enforced.taskId).toBeGreaterThan(0);

      // Extra + direct_role on same account: listDrift openExtraCount matches enforceAccountDrift.
      const extraDrift = await db
        .insertInto("drift_event")
        .values({
          run_id: kcRunId,
          entitlement_id: kcEntId,
          kind: "extra",
          external_account_id: targetAcc.id,
          details: "{}",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const listed = await listDrift(
        tdb.appDb,
        adminActor(),
        { limit: 100, open: true },
        { config: cfg },
      );
      const listedDirect = listed.items.find((item) => item.id === Number(directRoleDrift.id));
      expect(listedDirect?.account?.openExtraCount).toBe(2);

      const bulk = await enforceAccountDrift(tdb.appDb, adminActor(), Number(targetAcc.id), {
        config: cfg,
        outbox,
        clock,
      });
      expect(bulk.tasks.map((t) => t.driftId).sort()).toEqual(
        [Number(directRoleDrift.id), Number(extraDrift.id)].sort(),
      );
      expect(bulk.tasks.find((t) => t.driftId === Number(directRoleDrift.id))?.taskId).toBe(
        enforced.taskId,
      );

      // Disabled unlinked account with direct_role drift includes it in removeDisabledUnlinkedAccountAccess.
      const unlinkedDisabledAcc = await db
        .insertInto("external_account")
        .values({
          system_id: kcSystemId,
          external_id: "kc-core-unlinked-direct",
          login: "kc.core.unlinked.direct",
          person_id: null,
          disabled_at: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const unlinkedDirectDrift = await db
        .insertInto("drift_event")
        .values({
          run_id: kcRunId,
          entitlement_id: null,
          kind: "direct_role",
          external_account_id: unlinkedDisabledAcc.id,
          details: JSON.stringify({
            directRoles: ["realm:app-viewer"],
            catalogRoles: ["realm:app-viewer"],
          }),
          last_error: "system_unavailable",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await removeDisabledUnlinkedAccountAccess(
        tdb.appDb,
        adminActor(),
        Number(unlinkedDisabledAcc.id),
        { config: cfg, outbox, clock },
      );
      const clearedRow = await db
        .selectFrom("drift_event")
        .select("last_error")
        .where("id", "=", unlinkedDirectDrift.id)
        .executeTakeFirstOrThrow();
      expect(clearedRow.last_error).toBeNull();
    } finally {
      await apiBoss.stop();
    }
  });

  it("enforces account drift alongside member import and non-identity snapshot without 40P01", async () => {
    const db = tdb.ownerDb;
    const config = makeConfig();
    const apiBoss = createApiBoss(tdb.appUrl);
    await apiBoss.start();

    const raceEntId = (
      await db
        .insertInto("entitlement")
        .values({
          system_id: glSystemId,
          code: "gl-enforce-race-group",
          name: "GitLab Enforce Race Group",
          description: "Race test group for enforceDrift",
          approval_class: "standard",
          reconcile_mode: "observe",
          external_ref: JSON.stringify({
            object: "group:platform/enforce-race",
            accessLevel: "developer",
          }),
          is_requestable: true,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const racePersonId = (
      await db
        .insertInto("person")
        .values({
          login: "drift.enforce.race",
          full_name: "Enforce Race",
          email: "enforce.race@example.com",
          kind: "employee",
          status: "active",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const raceAccountId = (
      await db
        .insertInto("external_account")
        .values({
          system_id: glSystemId,
          external_id: "gl-enforce-race",
          login: "enforce.race",
          person_id: racePersonId,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    await db
      .insertInto("external_object")
      .values([
        {
          system_id: glSystemId,
          kind: "account",
          external_id: "gl-enforce-race",
          name: "enforce.race",
          attrs: JSON.stringify({ email: "enforce.race@example.com" }),
          seen_at: clock.now(),
        },
        {
          system_id: glSystemId,
          kind: "group",
          external_id: "group:platform/enforce-race",
          attrs: "{}",
          seen_at: clock.now(),
        },
        {
          system_id: glSystemId,
          kind: "membership",
          external_id: "gl-enforce-race",
          parent_external_id: "group:platform/enforce-race",
          attrs: JSON.stringify({ level: "developer" }),
          seen_at: clock.now(),
        },
      ])
      .execute();
    const glRunId = (
      await db
        .insertInto("reconcile_run")
        .values({
          system_id: glSystemId,
          started_at: clock.now(),
          finished_at: clock.now(),
          status: "done",
          ceiling: "observe",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const accountDriftId = (
      await db
        .insertInto("drift_event")
        .values({
          run_id: glRunId,
          entitlement_id: null,
          kind: "account",
          external_account_id: raceAccountId,
          details: JSON.stringify({ actualEnabled: false, expectedEnabled: true }),
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    const enforceDb = openNamedDb(tdb.appUrl, "drift-enforce-acct-writer", {
      lockTimeoutMs: 5_000,
    });
    const importDb = openNamedDb(tdb.appUrl, "drift-enforce-acct-import", {
      lockTimeoutMs: 5_000,
    });
    const outbox = createOutbox({ boss: apiBoss });
    const pause = createGate();
    let importSettled = false;
    let enforcePromise: ReturnType<typeof enforceDrift> | undefined;
    let importPromise: ReturnType<typeof applyMemberImport> | undefined;

    try {
      enforcePromise = enforceDrift(
        enforceDb.withPlugin(
          pauseOnceOnLock(
            [
              { table: "person", modifiers: ["ForShare", "ForNoKeyUpdate", "ForUpdate"] },
              { table: "external_account", modifiers: ["ForUpdate"] },
            ],
            async () => {
              pause.markPaused();
              await pause.gate;
            },
          ),
        ),
        adminActor(),
        Number(accountDriftId),
        { config, outbox, clock },
      );
      const enforceOutcome = Promise.allSettled([enforcePromise]);
      await Promise.race([pause.paused, enforceOutcome]);

      importPromise = applyMemberImport(importDb, adminActor(), [Number(raceEntId)], {
        config,
        clock,
      }).finally(() => {
        importSettled = true;
      });
      const importOutcome = Promise.allSettled([importPromise]);

      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "drift-enforce-acct-import",
          blocker: "drift-enforce-acct-writer",
          settled: () => importSettled,
        }),
      ).toBe("waited");

      pause.release();
      const [enforcedRes] = await enforceOutcome;
      expect(enforcedRes).toMatchObject({ status: "fulfilled" });
      expect(await importOutcome).toMatchObject([{ status: "fulfilled", value: { created: 1 } }]);

      // Verify person FOR NO KEY UPDATE does not block FK FOR KEY SHARE from non-identity snapshot.
      const snapSystemId = (
        await db
          .insertInto("target_system")
          .values({
            code: "gitlab-enforce-snap",
            name: "GitLab Enforce Snap",
            connector_type: "gitlab",
            mark: 0,
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
      const snapAccId = (
        await db
          .insertInto("external_account")
          .values({
            system_id: snapSystemId,
            external_id: "gl-enforce-snap-acc",
            login: "enforce.snap.acc",
            person_id: null,
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
      const snapPause = createGate();
      let snapSettled = false;
      const snapshotDb = openNamedDb(tdb.appUrl, "drift-enforce-snap-apply", {
        lockTimeoutMs: 5_000,
      });
      let snapEnforcePromise: ReturnType<typeof enforceDrift> | undefined;
      let snapApplyPromise: ReturnType<typeof applySystemSnapshot> | undefined;
      try {
        snapEnforcePromise = enforceDrift(
          enforceDb.withPlugin(
            pauseOnceOnLock(
              [{ table: "person", modifiers: ["ForShare", "ForNoKeyUpdate", "ForUpdate"] }],
              async () => {
                snapPause.markPaused();
                await snapPause.gate;
              },
            ),
          ),
          adminActor(),
          Number(accountDriftId),
          { config, outbox, clock },
        );
        const snapEnforceOutcome = Promise.allSettled([snapEnforcePromise]);
        await Promise.race([snapPause.paused, snapEnforceOutcome]);

        snapApplyPromise = applySystemSnapshot(snapshotDb, {
          systemId: snapSystemId,
          systemCode: "gitlab-enforce-snap",
          identitySystemCode: "keycloak",
          clock,
          objects: [
            {
              kind: "account",
              externalId: "gl-enforce-snap-acc",
              name: "enforce.snap.acc",
              attrs: { email: "enforce.race@example.com", login: "enforce.snap.acc" },
            },
          ],
          membersByGroup: new Map(),
        }).finally(() => {
          snapSettled = true;
        });
        const snapApplyOutcome = Promise.allSettled([snapApplyPromise]);

        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "drift-enforce-snap-apply",
          blocker: "drift-enforce-acct-writer",
          settled: () => snapSettled,
        });

        snapPause.release();
        expect(await snapApplyOutcome).toMatchObject([
          { status: "fulfilled", value: { counts: { accountsLinked: 1 } } },
        ]);
        expect(await snapEnforceOutcome).toMatchObject([{ status: "fulfilled" }]);
        const linkedSnapAcc = await db
          .selectFrom("external_account")
          .select("person_id")
          .where("id", "=", snapAccId)
          .executeTakeFirstOrThrow();
        expect(linkedSnapAcc.person_id).toBe(racePersonId);
      } finally {
        snapPause.release();
        await Promise.allSettled([snapEnforcePromise, snapApplyPromise]);
        await snapshotDb.destroy();
      }
    } finally {
      pause.release();
      await Promise.allSettled([enforcePromise, importPromise]);
      await Promise.all([enforceDb.destroy(), importDb.destroy(), apiBoss.stop()]);
    }
  }, 30_000);

  it("enforces missing drift alongside grant-first locking without 40P01", async () => {
    const db = tdb.ownerDb;
    const config = makeConfig();
    const apiBoss = createApiBoss(tdb.appUrl);
    await apiBoss.start();

    const enforceDb = openNamedDb(tdb.appUrl, "drift-enforce-miss-writer", {
      lockTimeoutMs: 5_000,
    });
    const grantWorkerDb = openNamedDb(tdb.appUrl, "drift-enforce-miss-grant", {
      lockTimeoutMs: 5_000,
    });
    const outbox = createOutbox({ boss: apiBoss });
    const pause = createGate();
    let workerSettled = false;
    let enforcePromise: ReturnType<typeof enforceDrift> | undefined;
    let workerPromise: Promise<void> | undefined;

    try {
      const missPersonId = (
        await db
          .insertInto("person")
          .values({
            login: "drift.enforce.missing",
            full_name: "Enforce Missing",
            email: "enforce.missing@example.com",
            kind: "employee",
            status: "active",
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
      const grantId = (
        await db
          .insertInto("access_grant")
          .values({
            person_id: missPersonId,
            entitlement_id: glEntId,
            origin: "import",
            status: "active",
            valid_from: clock.now(),
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
      const glRunId = (
        await db
          .insertInto("reconcile_run")
          .values({
            system_id: glSystemId,
            started_at: clock.now(),
            finished_at: clock.now(),
            status: "done",
            ceiling: "observe",
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
      const missingDriftId = (
        await db
          .insertInto("drift_event")
          .values({
            run_id: glRunId,
            entitlement_id: glEntId,
            kind: "missing",
            grant_id: grantId,
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;

      enforcePromise = enforceDrift(
        enforceDb.withPlugin(
          pauseOnceOnLock(
            [
              { table: "access_grant", modifiers: ["ForUpdate"] },
              { table: "drift_event", modifiers: ["ForUpdate"] },
            ],
            async () => {
              pause.markPaused();
              await pause.gate;
            },
          ),
        ),
        adminActor(),
        Number(missingDriftId),
        { config, outbox, clock },
      );
      const enforceOutcome = Promise.allSettled([enforcePromise]);
      await Promise.race([pause.paused, enforceOutcome]);

      workerPromise = grantWorkerDb
        .transaction()
        .execute(async (trx) => {
          await trx
            .selectFrom("access_grant")
            .select("id")
            .where("id", "=", grantId)
            .forUpdate()
            .executeTakeFirstOrThrow();
          await trx
            .selectFrom("drift_event")
            .select("id")
            .where("id", "=", missingDriftId)
            .forUpdate()
            .executeTakeFirstOrThrow();
        })
        .finally(() => {
          workerSettled = true;
        });
      const workerOutcome = Promise.allSettled([workerPromise]);

      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "drift-enforce-miss-grant",
          blocker: "drift-enforce-miss-writer",
          settled: () => workerSettled,
        }),
      ).toBe("waited");

      pause.release();
      expect(await enforceOutcome).toMatchObject([{ status: "fulfilled" }]);
      expect(await workerOutcome).toMatchObject([{ status: "fulfilled" }]);
    } finally {
      pause.release();
      await Promise.allSettled([enforcePromise, workerPromise]);
      await Promise.all([enforceDb.destroy(), grantWorkerDb.destroy(), apiBoss.stop()]);
    }
  }, 30_000);

  it("listDrift derives direct_role effectiveMode from the entitlements carrying the roles, not from the system ceiling alone", async () => {
    const db = tdb.ownerDb;
    const yaml = `${BASE_YAML}
  - code: kc-direct-mode
    name: KC Direct Mode
    type: keycloak
    connection:
      baseUrl: https://idp-mode.example.com
      realm: mode
    secrets:
      clientSecret: KC_DIRECT_MODE_SECRET
    reconcileCeiling: enforce
`;
    const enforceConfig = loadConfig(BASE_ENV, { profile: "api", yaml });
    const globalObserveConfig = loadConfig(
      { ...BASE_ENV, DOPUSK_RECONCILE_CEILING: "observe" },
      { profile: "api", yaml },
    );

    const system = await db
      .insertInto("target_system")
      .values({
        code: "kc-direct-mode",
        name: "KC Direct Mode",
        connector_type: "keycloak",
        mark: 0,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const run = await db
      .insertInto("reconcile_run")
      .values({
        system_id: system.id,
        ceiling: "enforce",
        status: "done",
        started_at: clock.now(),
        finished_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const seedEntitlement = (input: {
      code: string;
      role: string;
      reconcileMode: "off" | "observe" | "enforce";
      managedBy?: "dopusk" | "leads";
      retiredAt?: Date;
    }) =>
      db
        .insertInto("entitlement")
        .values({
          system_id: system.id,
          code: input.code,
          name: input.code,
          external_ref: JSON.stringify({ object: `/${input.code}`, realmRoles: [input.role] }),
          reconcile_mode: input.reconcileMode,
          managed_by: input.managedBy ?? "dopusk",
          retired_at: input.retiredAt ?? null,
        })
        .execute();
    const seedDirectRoleDrift = async (externalId: string, roles: readonly string[]) => {
      const account = await db
        .insertInto("external_account")
        .values({
          system_id: system.id,
          external_id: externalId,
          login: externalId,
          person_id: null,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const drift = await db
        .insertInto("drift_event")
        .values({
          run_id: run.id,
          entitlement_id: null,
          kind: "direct_role",
          external_account_id: account.id,
          details: JSON.stringify({
            directRoles: roles.map((role) => `realm:${role}`),
            catalogRoles: roles.map((role) => `realm:${role}`),
          }),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return Number(drift.id);
    };

    await seedEntitlement({ code: "ent-obs", role: "r-obs", reconcileMode: "observe" });
    await seedEntitlement({
      code: "ent-leads",
      role: "r-leads",
      reconcileMode: "observe",
      managedBy: "leads",
    });
    await seedEntitlement({ code: "ent-enf", role: "r-enf", reconcileMode: "enforce" });
    await seedEntitlement({ code: "ent-enf2", role: "r-enf2", reconcileMode: "enforce" });
    await seedEntitlement({ code: "ent-off", role: "r-off", reconcileMode: "off" });
    await seedEntitlement({
      code: "ent-ret",
      role: "r-ret",
      reconcileMode: "enforce",
      retiredAt: clock.now(),
    });
    const observeId = await seedDirectRoleDrift("u-dm-obs", ["r-obs"]);
    const leadsId = await seedDirectRoleDrift("u-dm-leads", ["r-leads"]);
    const enforceId = await seedDirectRoleDrift("u-dm-enf", ["r-enf"]);
    const partialId = await seedDirectRoleDrift("u-dm-part", ["r-enf2", "r-off"]);
    const retiredId = await seedDirectRoleDrift("u-dm-ret", ["r-ret"]);

    const modes = async (config: AppConfig) => {
      const listed = await listDrift(
        tdb.appDb,
        adminActor(),
        { limit: 100, open: true, system: "kc-direct-mode" },
        { config },
      );
      return new Map(listed.items.map((item) => [item.id, item.effectiveMode]));
    };

    const underEnforce = await modes(enforceConfig);
    expect(underEnforce.get(observeId)).toBe("observe");
    expect(underEnforce.get(leadsId)).toBe("observe");
    expect(underEnforce.get(enforceId)).toBe("enforce");
    expect(underEnforce.get(partialId)).toBe("off");
    expect(underEnforce.get(retiredId)).toBe("off");

    const underGlobalObserve = await modes(globalObserveConfig);
    expect(underGlobalObserve.get(enforceId)).toBe("observe");
  });

  it("refuses drift actions to a service identity owner but not to another admin", async () => {
    const config = makeConfig();
    const db = tdb.ownerDb;
    const secondAdminId = (
      await db
        .insertInto("person")
        .values({ login: "drift.second-admin", full_name: "Second Admin" })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const secondAdmin = () => ({
      ...adminActor(),
      userId: "core-drift-second-admin",
      personId: Number(secondAdminId),
      login: "drift.second-admin",
    });
    const serviceId = (
      await db
        .insertInto("person")
        .values({
          login: "drift.service",
          full_name: "Drift Service",
          email: null,
          kind: "service",
          owner_id: adminPersonId,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const seedAccount = async (systemId: string, externalId: string, personId: string | null) => {
      const account = await db
        .insertInto("external_account")
        .values({
          system_id: systemId,
          external_id: externalId,
          login: externalId,
          person_id: personId,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("external_object")
        .values({
          system_id: systemId,
          kind: "account",
          external_id: externalId,
          name: externalId,
          attrs: JSON.stringify({ email: "drift.service@example.com" }),
          seen_at: clock.now(),
        })
        .execute();
      return Number(account.id);
    };
    const linkedAccountId = await seedAccount(glSystemId, "gl-service", serviceId);
    const unlinkedAccountId = await seedAccount(kcSystemId, "kc-service", null);
    const seedExtraDrift = async (code: string) => {
      const object = `group:platform/${code}`;
      const entitlement = await db
        .insertInto("entitlement")
        .values({
          system_id: glSystemId,
          code,
          name: code,
          external_ref: JSON.stringify({ object, level: "developer", maxLevel: "maintainer" }),
          approval_class: "standard",
          term_policy: "class",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("external_object")
        .values({
          system_id: glSystemId,
          kind: "membership",
          external_id: "gl-service",
          parent_external_id: object,
          attrs: JSON.stringify({ level: "developer" }),
          seen_at: clock.now(),
        })
        .execute();
      const drift = await db
        .insertInto("drift_event")
        .values({
          run_id: glRunId,
          entitlement_id: entitlement.id,
          kind: "extra",
          external_account_id: String(linkedAccountId),
          details: "{}",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return Number(drift.id);
    };
    const acceptedDriftId = await seedExtraDrift("gl-service-accept");
    const enforcedDriftId = await seedExtraDrift("gl-service-enforce");

    const apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();
    try {
      const enforceOptions = { config, outbox: createOutbox({ boss: apiBoss }), clock };
      const link = (actor: ReturnType<typeof adminActor>, accountId: number) =>
        linkExternalAccount(
          tdb.appDb,
          actor,
          accountId,
          { personId: Number(serviceId) },
          { clock },
        );
      const ownAccount = { code: "forbidden", details: { reason: "own_account" } };

      for (const refused of [
        () => acceptDrift(tdb.appDb, adminActor(), acceptedDriftId, { config, clock }),
        () => enforceDrift(tdb.appDb, adminActor(), enforcedDriftId, enforceOptions),
        () => enforceAccountDrift(tdb.appDb, adminActor(), linkedAccountId, enforceOptions),
        () =>
          removeDisabledUnlinkedAccountAccess(
            tdb.appDb,
            adminActor(),
            linkedAccountId,
            enforceOptions,
          ),
        () => link(adminActor(), linkedAccountId),
        () => link(adminActor(), unlinkedAccountId),
      ]) {
        await expect(refused()).rejects.toMatchObject(ownAccount);
      }

      const accepted = await acceptDrift(tdb.appDb, secondAdmin(), acceptedDriftId, {
        config,
        clock,
      });
      expect(accepted.drift.resolution).toBe("accepted");
      const enforced = await enforceDrift(
        tdb.appDb,
        secondAdmin(),
        enforcedDriftId,
        enforceOptions,
      );
      const bulk = await enforceAccountDrift(
        tdb.appDb,
        secondAdmin(),
        linkedAccountId,
        enforceOptions,
      );
      expect(bulk.tasks).toEqual([{ driftId: enforcedDriftId, taskId: enforced.taskId }]);
      // Past the ownership check, linking stops at the address a service identity does not have.
      await expect(link(secondAdmin(), unlinkedAccountId)).rejects.toMatchObject({
        code: "conflict",
        details: { reason: "email_mismatch" },
      });
    } finally {
      await apiBoss.stop().catch(() => {});
    }
  });

  it("lists drift on an owned service identity as the owner's own account", async () => {
    const db = tdb.ownerDb;
    const serviceId = (
      await db
        .insertInto("person")
        .values({
          login: "drift.listed",
          full_name: "Drift Listed",
          kind: "service",
          owner_id: adminPersonId,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const accountId = (
      await db
        .insertInto("external_account")
        .values({
          system_id: glSystemId,
          external_id: "gl-listed",
          login: "gl-listed",
          person_id: serviceId,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const driftId = (
      await db
        .insertInto("drift_event")
        .values({
          run_id: glRunId,
          entitlement_id: null,
          kind: "account",
          external_account_id: accountId,
          details: JSON.stringify({ actualEnabled: false, expectedEnabled: true }),
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const isOwnAccount = async (personId: number) => {
      const list = await listDrift(
        tdb.appDb,
        { ...adminActor(), personId },
        { limit: 100, system: "gitlab", kind: "account", open: true },
        { config: makeConfig() },
      );
      return list.items.find((item) => item.id === Number(driftId))?.isOwnAccount;
    };

    expect(await isOwnAccount(Number(adminPersonId))).toBe(true);
    expect(await isOwnAccount(Number(bobPersonId))).toBe(false);
  });

  it("waits for an ownership transfer before enforcing drift on a service identity", async () => {
    const config = makeConfig();
    const db = tdb.ownerDb;
    const serviceId = (
      await db
        .insertInto("person")
        .values({
          login: "drift.transfer",
          full_name: "Drift Transfer",
          kind: "service",
          owner_id: bobPersonId,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const accountId = (
      await db
        .insertInto("external_account")
        .values({
          system_id: glSystemId,
          external_id: "gl-transfer",
          login: "gl-transfer",
          person_id: serviceId,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const entitlementId = (
      await db
        .insertInto("entitlement")
        .values({
          system_id: glSystemId,
          code: "gl-transfer",
          name: "gl-transfer",
          external_ref: JSON.stringify({ object: "group:platform/gl-transfer" }),
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const driftId = (
      await db
        .insertInto("drift_event")
        .values({
          run_id: glRunId,
          entitlement_id: entitlementId,
          kind: "extra",
          external_account_id: accountId,
          details: "{}",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const setOwner = (trx: DopuskDatabase, ownerId: string) =>
      trx.updateTable("person").set({ owner_id: ownerId }).where("id", "=", serviceId).execute();

    const apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();
    try {
      const options = { config, outbox: createOutbox({ boss: apiBoss }), clock };
      const paths: ((caller: DopuskDatabase) => Promise<unknown>)[] = [
        (caller) => enforceDrift(caller, adminActor(), Number(driftId), options),
        (caller) => enforceAccountDrift(caller, adminActor(), Number(accountId), options),
      ];
      for (const enforce of paths) {
        await setOwner(db, bobPersonId);
        const writerDb = openNamedDb(tdb.appUrl, "drift-owner-writer");
        const enforceDb = openNamedDb(tdb.appUrl, "drift-owner-enforce", { lockTimeoutMs: 5_000 });
        const transfer = holdTransaction(writerDb, async (trx) => {
          await setOwner(trx, adminPersonId);
        });
        let settled = false;
        let pending: Promise<unknown> | undefined;
        try {
          await transfer.held;
          pending = enforce(enforceDb).finally(() => {
            settled = true;
          });
          const outcome = Promise.allSettled([pending]);
          expect(
            await waitForLockWait({
              observer: tdb.ownerDb,
              waiter: "drift-owner-enforce",
              blocker: "drift-owner-writer",
              settled: () => settled,
            }),
          ).toBe("waited");
          transfer.release();
          await transfer.done;
          expect(await outcome).toMatchObject([
            {
              status: "rejected",
              reason: { code: "forbidden", details: { reason: "own_account" } },
            },
          ]);
        } finally {
          transfer.release();
          await Promise.allSettled([transfer.done, pending]);
          await Promise.all([writerDb.destroy(), enforceDb.destroy()]);
        }
      }
    } finally {
      await apiBoss.stop().catch(() => {});
    }
  }, 30_000);

  it("enforces drift without a deadlock while the admin takes over the identity", async () => {
    const config = makeConfig();
    const db = tdb.ownerDb;
    // Created after the administrator, so the transfer locks the administrator's row first.
    const serviceId = (
      await db
        .insertInto("person")
        .values({
          login: "drift.takeover",
          full_name: "Drift Takeover",
          kind: "service",
          owner_id: bobPersonId,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const accountId = (
      await db
        .insertInto("external_account")
        .values({
          system_id: glSystemId,
          external_id: "gl-takeover",
          login: "gl-takeover",
          person_id: serviceId,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const entitlementId = (
      await db
        .insertInto("entitlement")
        .values({
          system_id: glSystemId,
          code: "gl-takeover",
          name: "gl-takeover",
          external_ref: JSON.stringify({ object: "group:platform/gl-takeover" }),
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const driftId = (
      await db
        .insertInto("drift_event")
        .values({
          run_id: glRunId,
          entitlement_id: entitlementId,
          kind: "extra",
          external_account_id: accountId,
          details: "{}",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    const apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();
    try {
      const options = { config, outbox: createOutbox({ boss: apiBoss }), clock };
      const paths: ((caller: DopuskDatabase) => Promise<unknown>)[] = [
        (caller) => enforceDrift(caller, adminActor(), Number(driftId), options),
        (caller) => enforceAccountDrift(caller, adminActor(), Number(accountId), options),
      ];
      for (const enforce of paths) {
        await db
          .updateTable("person")
          .set({ owner_id: bobPersonId })
          .where("id", "=", serviceId)
          .execute();
        const blockerDb = openNamedDb(tdb.appUrl, "drift-takeover-blocker");
        const transferDb = openNamedDb(tdb.appUrl, "drift-takeover", { lockTimeoutMs: 5_000 });
        const enforceDb = openNamedDb(tdb.appUrl, "drift-late-enforce", { lockTimeoutMs: 5_000 });
        // Stops the transfer at the identity, after it has locked the new owner.
        const blocker = holdTransaction(blockerDb, async (trx) => {
          await trx
            .selectFrom("person")
            .select("id")
            .where("id", "=", serviceId)
            .forKeyShare()
            .execute();
        });
        blocker.done.catch(() => {});
        let transferSettled = false;
        let enforceSettled = false;
        let transfer: ReturnType<typeof setServiceIdentityOwner> | undefined;
        let pending: Promise<unknown> | undefined;
        try {
          await blocker.held;
          transfer = setServiceIdentityOwner(
            transferDb,
            adminActor(),
            Number(serviceId),
            { ownerId: Number(adminPersonId) },
            { clock },
          ).finally(() => {
            transferSettled = true;
          });
          transfer.catch(() => {});
          expect(
            await waitForLockWait({
              observer: tdb.ownerDb,
              waiter: "drift-takeover",
              blocker: "drift-takeover-blocker",
              settled: () => transferSettled,
            }),
          ).toBe("waited");
          pending = enforce(enforceDb).finally(() => {
            enforceSettled = true;
          });
          pending.catch(() => {});
          expect(
            await waitForLockWait({
              observer: tdb.ownerDb,
              waiter: "drift-late-enforce",
              blocker: "drift-takeover",
              settled: () => enforceSettled,
            }),
          ).toBe("waited");
          blocker.release();
          await blocker.done;
          expect(await Promise.allSettled([transfer, pending])).toMatchObject([
            { status: "fulfilled", value: { owner: { id: Number(adminPersonId) } } },
            {
              status: "rejected",
              reason: { code: "forbidden", details: { reason: "own_account" } },
            },
          ]);
        } finally {
          blocker.release();
          await Promise.allSettled([blocker.done, transfer, pending]);
          await Promise.all([blockerDb.destroy(), transferDb.destroy(), enforceDb.destroy()]);
        }
      }
    } finally {
      await apiBoss.stop().catch(() => {});
    }
  }, 30_000);
});
