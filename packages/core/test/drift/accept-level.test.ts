import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { grantAppRolePrivileges, migratePgBoss, syncTargetSystems } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE } from "../../src/audit";
import { type Actor, acceptDrift, listDrift, runSystemReconcile } from "../../src/index";
import { openNamedDb, waitForLockWait } from "../locks";

const GROUP = "group:platform/core";

describe("acceptDrift on level-mismatch drift", () => {
  let tdb: TestDatabase;
  let config: AppConfig;
  const clock = new ManualClock("2026-12-08T10:00:00.000Z");

  let glSystemId: string;
  let entitlementId: string;
  let adminId: string;
  let admin: Actor;
  let sequence = 0;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);

    config = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        DOPUSK_AUTH_SECRET: "accept-level-session-secret-32-chars",
        DOPUSK_OIDC_CLIENT_SECRET: "accept-level-oidc-secret",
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
    reconcileCeiling: observe
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://gitlab.example.com
    reconcileCeiling: observe
`,
      },
    );
    await syncTargetSystems(tdb.ownerDb, config.systems);
    glSystemId = (
      await tdb.ownerDb
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "gitlab")
        .executeTakeFirstOrThrow()
    ).id;
    entitlementId = (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: glSystemId,
          code: "gl-devs",
          name: "GitLab Devs",
          external_ref: JSON.stringify({
            object: GROUP,
            level: "developer",
            maxLevel: "maintainer",
          }),
          approval_class: "standard",
          term_policy: "class",
          reconcile_mode: "observe",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    await tdb.ownerDb
      .insertInto("external_object")
      .values({
        system_id: glSystemId,
        kind: "group",
        external_id: GROUP,
        attrs: "{}",
        seen_at: clock.now(),
      })
      .execute();

    adminId = await insertPerson("level.admin");
    admin = {
      kind: "user",
      userId: "accept-level-admin",
      personId: Number(adminId),
      login: "level.admin",
      role: "admin",
      locale: "en",
    };
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  async function insertPerson(login: string, status = "active"): Promise<string> {
    return (
      await tdb.ownerDb
        .insertInto("person")
        .values({
          login,
          full_name: `Person ${login}`,
          email: `${login}@example.com`,
          kind: "employee",
          status,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
  }

  interface Holder {
    personId: string;
    accountId: string;
    externalId: string;
    grantId: string;
  }

  // `membership: null` leaves the holder without a membership row: a true missing item.
  async function seedHolder(options: {
    grantLevel: string;
    membership: string | null;
    personId?: string;
  }): Promise<Holder> {
    sequence += 1;
    const externalId = `gl-holder-${sequence}`;
    const personId = options.personId ?? (await insertPerson(`holder.${sequence}`));
    const account = await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: glSystemId,
        external_id: externalId,
        login: externalId,
        person_id: personId,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .insertInto("external_object")
      .values({
        system_id: glSystemId,
        kind: "account",
        external_id: externalId,
        name: externalId,
        attrs: "{}",
        seen_at: clock.now(),
      })
      .execute();
    if (options.membership !== null) {
      await setMembership(externalId, options.membership);
    }
    const grant = await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: personId,
        entitlement_id: entitlementId,
        origin: "import",
        status: "active",
        valid_from: clock.now(),
        level: options.grantLevel,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return { personId, accountId: account.id, externalId, grantId: grant.id };
  }

  async function setMembership(externalId: string, level: string | null): Promise<void> {
    await tdb.ownerDb
      .deleteFrom("external_object")
      .where("system_id", "=", glSystemId)
      .where("kind", "=", "membership")
      .where("external_id", "=", externalId)
      .execute();
    if (level !== null) {
      await tdb.ownerDb
        .insertInto("external_object")
        .values({
          system_id: glSystemId,
          kind: "membership",
          external_id: externalId,
          parent_external_id: GROUP,
          attrs: JSON.stringify({ level }),
          seen_at: clock.now(),
        })
        .execute();
    }
  }

  async function reconcile(): Promise<void> {
    clock.advanceBy(1_000);
    const run = await runSystemReconcile(tdb.appDb, glSystemId, { clock, ceiling: "observe" });
    if (run.status !== "done") throw new Error("Expected the reconcile run to succeed");
  }

  async function openDriftId(grantId: string): Promise<number> {
    const row = await tdb.ownerDb
      .selectFrom("drift_event")
      .select("id")
      .where("grant_id", "=", grantId)
      .where("resolved_at", "is", null)
      .executeTakeFirstOrThrow();
    return Number(row.id);
  }

  async function snapshot(grantId: string, driftId: number) {
    const grant = await tdb.ownerDb
      .selectFrom("access_grant")
      .select(["status", "level"])
      .where("id", "=", grantId)
      .executeTakeFirstOrThrow();
    const drift = await tdb.ownerDb
      .selectFrom("drift_event")
      .select(["resolution", "resolved_at", "details"])
      .where("id", "=", String(driftId))
      .executeTakeFirstOrThrow();
    const audits = await tdb.ownerDb
      .selectFrom("audit_event")
      .select("id")
      .where("action", "=", AUDIT_ACTION.DRIFT_RESOLVED)
      .where("object_id", "=", String(driftId))
      .execute();
    return { grant, drift, audits: audits.length };
  }

  // The failed accept must leave grant, drift item and audit trail exactly as they were.
  async function expectRejected(
    holder: Holder,
    driftId: number,
    code: "conflict" | "forbidden",
    reason: string,
  ): Promise<void> {
    const before = await snapshot(holder.grantId, driftId);
    await expect(acceptDrift(tdb.appDb, admin, driftId, { config, clock })).rejects.toMatchObject({
      code,
      details: { reason },
    });
    expect(await snapshot(holder.grantId, driftId)).toEqual(before);
  }

  it("aligns the grant level, closes the drift item and audits both levels in one step", async () => {
    const holder = await seedHolder({ grantLevel: "developer", membership: "maintainer" });
    await reconcile();
    const driftId = await openDriftId(holder.grantId);

    const listed = await listDrift(tdb.appDb, admin, { limit: 50, open: true }, { config });
    expect(listed.items.find((item) => item.id === driftId)).toMatchObject({
      kind: "missing",
      level: { actual: "maintainer", expected: "developer" },
      isOwnAccount: false,
    });

    const accepted = await acceptDrift(tdb.appDb, admin, driftId, { config, clock });
    expect(accepted.grantId).toBe(Number(holder.grantId));
    expect(accepted.drift).toMatchObject({
      id: driftId,
      kind: "missing",
      resolution: "accepted",
      resolvedAt: clock.now().toISOString(),
      actualLevel: "maintainer",
      level: { actual: "maintainer", expected: "developer" },
    });

    const state = await snapshot(holder.grantId, driftId);
    expect(state.grant).toEqual({ status: "active", level: "maintainer" });
    expect(state.drift).toMatchObject({
      resolution: "accepted",
      details: {
        level: { actual: "maintainer", expected: "developer" },
        actualLevel: "maintainer",
      },
    });
    const audit = await tdb.ownerDb
      .selectFrom("audit_event")
      .select(["details", "actor_id", "object_type"])
      .where("action", "=", AUDIT_ACTION.DRIFT_RESOLVED)
      .where("object_id", "=", String(driftId))
      .executeTakeFirstOrThrow();
    expect(audit.object_type).toBe(AUDIT_OBJECT_TYPE.DRIFT_EVENT);
    expect(audit.actor_id).toBe(adminId);
    expect(audit.details).toMatchObject({
      reason: "level_accepted",
      grantId: Number(holder.grantId),
      previousLevel: "developer",
      level: "maintainer",
      personId: Number(holder.personId),
      accountId: Number(holder.accountId),
    });

    // The accepted level is the expected one now: the next run finds nothing to report.
    await reconcile();
    const reopened = await tdb.ownerDb
      .selectFrom("drift_event")
      .select("id")
      .where("grant_id", "=", holder.grantId)
      .where("resolved_at", "is", null)
      .execute();
    expect(reopened).toEqual([]);
  });

  it("accepts a lower external level the same way", async () => {
    const holder = await seedHolder({ grantLevel: "maintainer", membership: "reporter" });
    await reconcile();
    const driftId = await openDriftId(holder.grantId);

    await acceptDrift(tdb.appDb, admin, driftId, { config, clock });

    expect((await snapshot(holder.grantId, driftId)).grant.level).toBe("reporter");
  });

  it("refuses the administrator's own account with 403 and changes nothing", async () => {
    const holder = await seedHolder({
      grantLevel: "developer",
      membership: "maintainer",
      personId: adminId,
    });
    await reconcile();
    const driftId = await openDriftId(holder.grantId);

    await expectRejected(holder, driftId, "forbidden", "own_account");
  });

  it("keeps rejecting true missing items", async () => {
    const noMembership = await seedHolder({ grantLevel: "developer", membership: null });
    await reconcile();
    const driftId = await openDriftId(noMembership.grantId);
    const listed = await listDrift(tdb.appDb, admin, { limit: 50, open: true }, { config });
    expect(listed.items.find((item) => item.id === driftId)?.level).toBeUndefined();

    await expectRejected(noMembership, driftId, "conflict", "missing_not_acceptable");
  });

  it("keeps rejecting direct_role items", async () => {
    const holder = await seedHolder({ grantLevel: "developer", membership: "developer" });
    const run = await tdb.ownerDb
      .selectFrom("reconcile_run")
      .select("id")
      .orderBy("id", "desc")
      .executeTakeFirstOrThrow();
    const drift = await tdb.ownerDb
      .insertInto("drift_event")
      .values({
        run_id: run.id,
        kind: "direct_role",
        external_account_id: holder.accountId,
        details: JSON.stringify({ directRoles: ["realm:viewer"], catalogRoles: [] }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await expect(
      acceptDrift(tdb.appDb, admin, Number(drift.id), { config, clock }),
    ).rejects.toMatchObject({
      code: "conflict",
      details: { reason: "direct_role_not_acceptable" },
    });
  });

  it("fails closed when the external membership changed after detection", async () => {
    const holder = await seedHolder({ grantLevel: "developer", membership: "maintainer" });
    await reconcile();
    const driftId = await openDriftId(holder.grantId);

    await setMembership(holder.externalId, "reporter");
    await expectRejected(holder, driftId, "conflict", "level_changed");

    await setMembership(holder.externalId, null);
    await expectRejected(holder, driftId, "conflict", "level_changed");
  });

  it("fails closed when the grant level changed after detection", async () => {
    const holder = await seedHolder({ grantLevel: "developer", membership: "maintainer" });
    await reconcile();
    const driftId = await openDriftId(holder.grantId);

    await tdb.ownerDb
      .updateTable("access_grant")
      .set({ level: "reporter" })
      .where("id", "=", holder.grantId)
      .execute();

    await expectRejected(holder, driftId, "conflict", "level_changed");
  });

  it("refuses a level outside the catalog range", async () => {
    const holder = await seedHolder({ grantLevel: "developer", membership: "owner" });
    await reconcile();
    const driftId = await openDriftId(holder.grantId);

    await expectRejected(holder, driftId, "conflict", "level_not_allowed");
  });

  it("refuses a grant that is no longer active", async () => {
    const holder = await seedHolder({ grantLevel: "developer", membership: "maintainer" });
    await reconcile();
    const driftId = await openDriftId(holder.grantId);

    await tdb.ownerDb
      .updateTable("access_grant")
      .set({ status: "revoking" })
      .where("id", "=", holder.grantId)
      .execute();

    await expectRejected(holder, driftId, "conflict", "grant_not_active");
  });

  it("refuses a disabled person", async () => {
    const holder = await seedHolder({ grantLevel: "developer", membership: "maintainer" });
    await reconcile();
    const driftId = await openDriftId(holder.grantId);

    await tdb.ownerDb
      .updateTable("person")
      .set({ status: "disabled", disabled_at: clock.now() })
      .where("id", "=", holder.personId)
      .execute();

    await expectRejected(holder, driftId, "conflict", "person_disabled");
  });

  it("refuses an already resolved item", async () => {
    const holder = await seedHolder({ grantLevel: "developer", membership: "maintainer" });
    await reconcile();
    const driftId = await openDriftId(holder.grantId);
    await acceptDrift(tdb.appDb, admin, driftId, { config, clock });

    await expectRejected(holder, driftId, "conflict", "already_resolved");
  });

  it("waits for a concurrent revoke and then refuses the revoking grant", async () => {
    const holder = await seedHolder({ grantLevel: "developer", membership: "maintainer" });
    await reconcile();
    const driftId = await openDriftId(holder.grantId);
    const revokeDb = openNamedDb(tdb.appUrl, "accept-level-revoke", { lockTimeoutMs: 5_000 });
    const acceptDb = openNamedDb(tdb.appUrl, "accept-level-accept", { lockTimeoutMs: 5_000 });

    try {
      let accept: Promise<unknown> | undefined;
      await revokeDb.transaction().execute(async (trx) => {
        await trx
          .updateTable("access_grant")
          .set({ status: "revoking" })
          .where("id", "=", holder.grantId)
          .execute();
        accept = acceptDrift(acceptDb, admin, driftId, { config, clock }).then(
          (value) => ({ status: "fulfilled" as const, value }),
          (reason: unknown) => ({ status: "rejected" as const, reason }),
        );
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "accept-level-accept",
          blocker: "accept-level-revoke",
          settled: () => false,
        });
      });
      expect(await accept).toMatchObject({
        status: "rejected",
        reason: { code: "conflict", details: { reason: "grant_not_active" } },
      });
      expect((await snapshot(holder.grantId, driftId)).grant.level).toBe("developer");
    } finally {
      await revokeDb.destroy();
      await acceptDb.destroy();
    }
  });

  it("locks access_grant before drift_event like sync_grant, so the two never deadlock", async () => {
    const holder = await seedHolder({ grantLevel: "developer", membership: "maintainer" });
    await reconcile();
    const driftId = await openDriftId(holder.grantId);
    const syncDb = openNamedDb(tdb.appUrl, "accept-level-sync", { lockTimeoutMs: 5_000 });
    const acceptDb = openNamedDb(tdb.appUrl, "accept-level-writer", { lockTimeoutMs: 5_000 });

    try {
      let accept: Promise<unknown> | undefined;
      await syncDb.transaction().execute(async (trx) => {
        await trx
          .selectFrom("access_grant")
          .select("id")
          .where("id", "=", holder.grantId)
          .forUpdate()
          .execute();
        accept = acceptDrift(acceptDb, admin, driftId, { config, clock }).then(
          (value) => ({ status: "fulfilled" as const, value }),
          (reason: unknown) => ({ status: "rejected" as const, reason }),
        );
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "accept-level-writer",
          blocker: "accept-level-sync",
          settled: () => false,
        });
        // sync_grant locks the missing drift item while it still holds the grant.
        await trx
          .selectFrom("drift_event")
          .select("id")
          .where("id", "=", String(driftId))
          .forUpdate()
          .execute();
      });
      expect(await accept).toMatchObject({ status: "fulfilled" });
      expect((await snapshot(holder.grantId, driftId)).grant.level).toBe("maintainer");
    } finally {
      await syncDb.destroy();
      await acceptDb.destroy();
    }
  });
});
