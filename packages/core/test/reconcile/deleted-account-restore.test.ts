import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { createApiBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE } from "../../src/audit";
import { getConnectorSchema } from "../../src/connector-schemas";
import { createOutbox, outboxIdempotencyKey } from "../../src/outbox";
import { runSystemReconcile } from "../../src/reconcile";
import type { ReconcileRunOptions } from "../../src/reconcile/run";
import { openNamedDb, waitForLockWait } from "../locks";

describe("reconcile auto-restore of deleted external accounts under enforce", () => {
  const snapshotAt = new Date("2026-10-01T10:00:00.000Z");
  const clock = new ManualClock("2026-10-01T10:05:00.000Z");
  let tdb: TestDatabase;
  let boss: PgBoss;
  let systemId: string;
  let systemCode: string;
  let entitlementId: string;
  let fixtureNumber = 0;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    boss = createApiBoss(tdb.appUrl);
    await boss.start();
  }, 120_000);

  afterAll(async () => {
    await boss?.stop();
    await tdb?.stop();
  }, 60_000);

  beforeEach(async () => {
    fixtureNumber += 1;
    systemCode = `gitlab-restore-${fixtureNumber}`;
    systemId = (
      await tdb.ownerDb
        .insertInto("target_system")
        .values({
          code: systemCode,
          name: "GitLab Restore",
          connector_type: "gitlab",
          mark: 1,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    entitlementId = (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: systemId,
          code: "eng",
          name: "Engineering",
          reconcile_mode: "enforce",
          external_ref: JSON.stringify({ object: "group:eng", level: "developer" }),
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    // Seed group + at least one account snapshot row so system_has_account_snapshot is true.
    await tdb.ownerDb
      .insertInto("external_object")
      .values([
        {
          system_id: systemId,
          kind: "group",
          external_id: "group:eng",
          parent_external_id: "",
          name: "Engineering",
          attrs: JSON.stringify({}),
          seen_at: snapshotAt,
        },
        {
          system_id: systemId,
          kind: "account",
          external_id: "gl-existing-other",
          parent_external_id: "",
          name: "existing.other",
          attrs: JSON.stringify({ login: "existing.other", enabled: true }),
          seen_at: snapshotAt,
        },
      ])
      .execute();
  });

  async function seedPersonWithDeletedAccount(input: {
    login: string;
    status?: "active" | "disabled";
    mergedInto?: string | null;
    accountDisabledAt?: Date | null;
    accountCreatedAt?: Date;
    withGrant?: boolean;
    grantEntitlementId?: string;
  }) {
    const person = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: input.login,
        full_name: input.login,
        email: `${input.login}@example.com`,
        status: input.status ?? "active",
        disabled_at: input.status === "disabled" ? snapshotAt : null,
        merged_into: input.mergedInto ?? null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const account = await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: systemId,
        external_id: `gl-deleted-${input.login}`,
        login: input.login,
        person_id: person.id,
        disabled_at: input.accountDisabledAt ?? null,
        created_at: input.accountCreatedAt ?? new Date("2026-09-01T00:00:00.000Z"),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    let grantId: string | undefined;
    if (input.withGrant !== false) {
      grantId = (
        await tdb.ownerDb
          .insertInto("access_grant")
          .values({
            person_id: person.id,
            entitlement_id: input.grantEntitlementId ?? entitlementId,
            status: "active",
            origin: "import",
            valid_from: new Date("2026-09-01T00:00:00.000Z"),
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
    }

    return { personId: person.id, accountId: account.id, grantId };
  }

  async function runReconcile(
    extra: Partial<ReconcileRunOptions> & {
      identitySystem?: string;
      reconcileRestoreDeletedAccounts?: boolean;
    } = {},
  ) {
    const options: ReconcileRunOptions & {
      identitySystem?: string;
      reconcileRestoreDeletedAccounts?: boolean;
    } = {
      clock,
      ceiling: "enforce",
      accountDirectory: "external",
      schema: getConnectorSchema("gitlab"),
      snapshotAt,
      outbox: createOutbox({ boss }),
      identitySystem: "keycloak",
      ...extra,
    };
    return runSystemReconcile(tdb.appDb, systemId, options);
  }

  it("unlinks stale missing account under enforce, closes its open account drift, writes audit, and enqueues sync_grant", async () => {
    const { personId, accountId, grantId } = await seedPersonWithDeletedAccount({
      login: "alice.restore",
    });
    await tdb.appDb
      .insertInto("yandex_mdb_password_state")
      .values({
        external_account_id: accountId,
        cluster_id: "cluster-restore",
        name: "dopusk_alice",
        role_oid: 12345,
      })
      .execute();

    // Seed a prior reconcile run + an open account drift on the stale account AND a stuck account_missing drift on the grant.
    const priorRun = await tdb.ownerDb
      .insertInto("reconcile_run")
      .values({
        system_id: systemId,
        started_at: new Date("2026-10-01T09:00:00.000Z"),
        finished_at: new Date("2026-10-01T09:01:00.000Z"),
        status: "done",
        ceiling: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const openAccountDrift = await tdb.ownerDb
      .insertInto("drift_event")
      .values({
        run_id: priorRun.id,
        entitlement_id: null,
        kind: "account",
        external_account_id: accountId,
        grant_id: null,
        detected_at: new Date("2026-10-01T09:00:00.000Z"),
        details: JSON.stringify({ accountState: { actualEnabled: false, expectedEnabled: true } }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await tdb.ownerDb
      .insertInto("drift_event")
      .values({
        run_id: priorRun.id,
        entitlement_id: entitlementId,
        kind: "missing",
        external_account_id: null,
        grant_id: grantId ?? null,
        detected_at: new Date("2026-10-01T09:00:00.000Z"),
        details: JSON.stringify({ account_missing: true }),
        last_error: "account_missing",
      })
      .execute();

    const result = await runReconcile({ ceiling: "enforce" });
    expect(result.status).toBe("done");
    if (result.status !== "done") return;
    expect(result.enforced).toBe(1);

    const account = await tdb.appDb
      .selectFrom("external_account")
      .select("person_id")
      .where("id", "=", accountId)
      .executeTakeFirstOrThrow();
    expect(account.person_id).toBeNull();
    expect(
      (
        await tdb.appDb
          .selectFrom("yandex_mdb_password_state")
          .select("role_oid")
          .where("external_account_id", "=", accountId)
          .executeTakeFirstOrThrow()
      ).role_oid,
    ).toBeNull();

    const closedAccountDrift = await tdb.appDb
      .selectFrom("drift_event")
      .select(["resolved_at", "resolution"])
      .where("id", "=", openAccountDrift.id)
      .executeTakeFirstOrThrow();
    expect(closedAccountDrift.resolved_at).not.toBeNull();
    expect(closedAccountDrift.resolution).toBe("disappeared");

    const auditEvents = await tdb.appDb
      .selectFrom("audit_event")
      .select(["actor_kind", "action", "details"])
      .where("object_type", "=", AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT)
      .where("object_id", "=", accountId)
      .where("action", "=", AUDIT_ACTION.EXTERNAL_ACCOUNT_UNLINKED)
      .execute();
    expect(auditEvents).toHaveLength(1);
    expect(auditEvents[0]).toMatchObject({
      actor_kind: "system",
      action: AUDIT_ACTION.EXTERNAL_ACCOUNT_UNLINKED,
      details: {
        method: "reconcile_deleted_restore",
        systemCode,
        personId: Number(personId),
      },
    });

    const syncTasks = await tdb.appDb
      .selectFrom("outbox_task")
      .select(["operation", "grant_id", "status"])
      .where("operation", "=", "sync_grant")
      .where("grant_id", "=", grantId ?? "")
      .execute();
    expect(syncTasks).toHaveLength(1);
    expect(syncTasks[0]?.status).toBe("queued");
  });

  it("performs zero auto-unlinks under observe, reconcileRestoreDeletedAccounts: false, identitySystem, or connectors without ensureAccount", async () => {
    const { accountId } = await seedPersonWithDeletedAccount({ login: "bob.skip" });

    await runReconcile({ ceiling: "observe" });
    await runReconcile({ ceiling: "enforce", reconcileRestoreDeletedAccounts: false });
    await runReconcile({ ceiling: "enforce", identitySystem: systemCode });
    await runReconcile({ ceiling: "enforce", schema: getConnectorSchema("github") });
    await runReconcile({ ceiling: "enforce", accountDirectory: "derived" });

    const account = await tdb.appDb
      .selectFrom("external_account")
      .select("person_id")
      .where("id", "=", accountId)
      .executeTakeFirstOrThrow();
    expect(account.person_id).not.toBeNull();

    const audits = await tdb.appDb
      .selectFrom("audit_event")
      .select("id")
      .where("object_type", "=", AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT)
      .where("object_id", "=", accountId)
      .where("action", "=", AUDIT_ACTION.EXTERNAL_ACCOUNT_UNLINKED)
      .execute();
    expect(audits).toHaveLength(0);
  });

  it("skips protected, excluded, admin, disabled, merged, observe-only-grant, and in-flight accounts", async () => {
    const kept = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "kept.person",
        full_name: "Kept",
        email: "kept@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const observeEnt = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: systemId,
        code: "obs-only",
        name: "Observe Only",
        reconcile_mode: "observe",
        external_ref: JSON.stringify({ object: "group:obs", level: "reporter" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const protectedCase = await seedPersonWithDeletedAccount({ login: "prot.user" });
    const excludedCase = await seedPersonWithDeletedAccount({ login: "excl.user" });
    const adminCase = await seedPersonWithDeletedAccount({ login: "admin.user" });
    const disabledPersonCase = await seedPersonWithDeletedAccount({
      login: "offboarded.user",
      status: "disabled",
    });
    const mergedPersonCase = await seedPersonWithDeletedAccount({
      login: "merged.user",
      status: "disabled",
      mergedInto: kept.id,
    });
    const disabledAccCase = await seedPersonWithDeletedAccount({
      login: "disabled.acc",
      accountDisabledAt: snapshotAt,
    });
    const noGrantCase = await seedPersonWithDeletedAccount({
      login: "nogrant.user",
      withGrant: false,
    });
    const observeGrantCase = await seedPersonWithDeletedAccount({
      login: "obsgrant.user",
      grantEntitlementId: observeEnt.id,
    });
    const inFlightCase = await seedPersonWithDeletedAccount({ login: "inflight.user" });
    const freshAccountCase = await seedPersonWithDeletedAccount({
      login: "fresh.user",
      accountCreatedAt: new Date("2026-10-01T10:02:00.000Z"),
    });

    // Make adminCase an active dopusk admin
    await tdb.ownerDb
      .insertInto("auth_user")
      .values({
        id: "auth-admin-user",
        name: "Admin User",
        email: "admin.user@example.com",
        email_verified: true,
        role: "admin",
        banned: false,
        locale: "en",
        person_id: adminCase.personId,
      })
      .execute();

    // Queue an in-flight ensure_account task for inFlightCase
    const outbox = createOutbox({ boss });
    await tdb.appDb.transaction().execute((trx) =>
      outbox.enqueue(trx, {
        operation: "ensure_account",
        personId: inFlightCase.personId,
        systemId,
        idempotencyKey: outboxIdempotencyKey.ensureAccount(inFlightCase.personId, systemId),
        requestedBy: null,
      }),
    );

    await runReconcile({
      ceiling: "enforce",
      protectedAccounts: ["prot.user"],
      excludedAccounts: ["excl.user"],
    });

    const skippedAccountIds = [
      protectedCase.accountId,
      excludedCase.accountId,
      adminCase.accountId,
      disabledPersonCase.accountId,
      mergedPersonCase.accountId,
      disabledAccCase.accountId,
      noGrantCase.accountId,
      observeGrantCase.accountId,
      inFlightCase.accountId,
      freshAccountCase.accountId,
    ];

    const rows = await tdb.appDb
      .selectFrom("external_account")
      .select(["id", "person_id"])
      .where("id", "in", skippedAccountIds)
      .execute();

    expect(rows).toHaveLength(skippedAccountIds.length);
    for (const row of rows) {
      expect(row.person_id).not.toBeNull();
    }
  });

  it("does not deadlock or unlink when concurrent offboarding disables the person and enqueues disable_account", async () => {
    const { personId, accountId, grantId } = await seedPersonWithDeletedAccount({
      login: "race.offboard",
    });
    const outbox = createOutbox({ boss });
    const offboardDb = openNamedDb(tdb.appUrl, "restore-race-offboard", { lockTimeoutMs: 5_000 });
    const reconcileDb = openNamedDb(tdb.appUrl, "restore-race-reconcile", { lockTimeoutMs: 5_000 });

    let releaseOffboard: () => void = () => {};
    const offboardGate = new Promise<void>((resolve) => {
      releaseOffboard = resolve;
    });
    let markLocked: () => void = () => {};
    const locked = new Promise<void>((resolve) => {
      markLocked = resolve;
    });
    let reconcileSettled = false;
    let offboardPromise: Promise<void> | undefined;
    let reconcilePromise: ReturnType<typeof runSystemReconcile> | undefined;

    try {
      offboardPromise = offboardDb.transaction().execute(async (trx) => {
        await trx
          .selectFrom("person")
          .select("id")
          .where("id", "=", personId)
          .forNoKeyUpdate()
          .executeTakeFirstOrThrow();
        markLocked();
        await offboardGate;

        await trx
          .updateTable("person")
          .set({ status: "disabled", disabled_at: clock.now() })
          .where("id", "=", personId)
          .execute();
        await trx
          .updateTable("access_grant")
          .set({ status: "revoking" })
          .where("id", "=", grantId ?? "")
          .execute();
        await outbox.enqueue(trx, {
          operation: "disable_account",
          systemId,
          personId,
          requestedBy: null,
        });
      });

      const offboardOutcome = Promise.allSettled([offboardPromise]);
      await Promise.race([locked, offboardOutcome]);

      reconcilePromise = runSystemReconcile(reconcileDb, systemId, {
        clock,
        ceiling: "enforce",
        accountDirectory: "external",
        schema: getConnectorSchema("gitlab"),
        snapshotAt,
        outbox,
        identitySystem: "keycloak",
      }).finally(() => {
        reconcileSettled = true;
      });
      const reconcileOutcome = Promise.allSettled([reconcilePromise]);

      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "restore-race-reconcile",
          blocker: "restore-race-offboard",
          settled: () => reconcileSettled,
        }),
      ).toBe("waited");

      releaseOffboard();
      expect(await offboardOutcome).toMatchObject([{ status: "fulfilled" }]);
      const [reconcileSettledResult] = await reconcileOutcome;
      expect(reconcileSettledResult?.status).toBe("fulfilled");
      if (reconcileSettledResult?.status === "fulfilled") {
        expect(reconcileSettledResult.value.status).toBe("done");
      }

      const account = await tdb.appDb
        .selectFrom("external_account")
        .select("person_id")
        .where("id", "=", accountId)
        .executeTakeFirstOrThrow();
      expect(account.person_id).toBe(personId);
    } finally {
      releaseOffboard();
      await Promise.allSettled([offboardPromise, reconcilePromise]);
      await Promise.all([offboardDb.destroy(), reconcileDb.destroy()]);
    }
  }, 30_000);
});
