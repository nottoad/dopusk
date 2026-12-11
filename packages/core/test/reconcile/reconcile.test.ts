import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { loadConfig } from "@dopusk/config";
import { createApiBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE } from "../../src/audit";
import { getConnectorSchema } from "../../src/connector-schemas";
import { createOutbox } from "../../src/outbox";
import {
  type ReconcileNotifierEvent,
  recordStartupReconcileCeilings,
  runSystemReconcile,
} from "../../src/reconcile";
import type { ReconcileRunOptions } from "../../src/reconcile/run";

type JsonRecord = Record<string, unknown>;

describe("core reconcile run", () => {
  let tdb: TestDatabase;
  const clock = new ManualClock("2026-10-01T10:00:00.000Z");
  const notifications: ReconcileNotifierEvent[] = [];
  let systemId: string;
  const entitlementIds: Record<string, string> = {};
  const grantIds: Record<string, string> = {};
  const personIds: Record<string, string> = {};
  const accountIds: Record<string, string> = {};
  let unlinkedAccountId: string;
  // login → extra attributes of the account in the snapshot
  const snapshotAccountAttrs: Record<string, JsonRecord> = {
    jack: { email: "recon.jack@example.com" },
  };

  beforeAll(async () => {
    tdb = await createTestDatabase();
    const db = tdb.ownerDb;

    systemId = (
      await db
        .insertInto("target_system")
        .values({ code: "recon-sys", name: "Recon System", connector_type: "fake", mark: 0 })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    // login → external id of the account; u-9 belongs to the unlinked account inserted below
    const accounts = [
      ["alice", "u-1"],
      ["bob", "u-2"],
      ["carol", "u-3"],
      ["dave", "u-4"],
      ["erin", "u-5"],
      ["frank", "u-6"],
      ["gina", "u-7"],
      ["svc-bot", "u-8"],
      ["hank", "u-10"],
      ["ivan", "u-11"],
      ["jack", "u-12"],
    ] as const;

    for (const [login] of accounts) {
      personIds[login] = (
        await db
          .insertInto("person")
          .values({
            login: `recon.${login}`,
            full_name: `Recon ${login}`,
            email: `recon.${login}@example.com`,
            status: "active",
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
    }

    for (const [login, externalId] of accounts) {
      accountIds[login] = (
        await db
          .insertInto("external_account")
          .values({
            system_id: systemId,
            external_id: externalId,
            login: `recon.${login}`,
            person_id: personIds[login] ?? null,
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
      await db
        .insertInto("external_object")
        .values({
          system_id: systemId,
          kind: "account",
          external_id: externalId,
          name: `recon.${login}`,
          attrs: JSON.stringify(snapshotAccountAttrs[login] ?? {}),
          seen_at: clock.now(),
        })
        .execute();
    }
    unlinkedAccountId = (
      await db
        .insertInto("external_account")
        .values({ system_id: systemId, external_id: "u-9", login: "recon.unlinked" })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    await db
      .insertInto("external_object")
      .values({
        system_id: systemId,
        kind: "account",
        external_id: "u-9",
        name: "recon.unlinked",
        attrs: "{}",
        seen_at: clock.now(),
      })
      .execute();

    const insertEntitlement = async (
      code: string,
      externalRef: JsonRecord,
      reconcileMode = "observe",
    ) => {
      entitlementIds[code] = (
        await db
          .insertInto("entitlement")
          .values({
            system_id: systemId,
            code,
            name: code,
            external_ref: JSON.stringify(externalRef),
            reconcile_mode: reconcileMode,
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
    };
    await insertEntitlement("alpha", { object: "/alpha" });
    await insertEntitlement("beta", { object: "/beta" });
    await insertEntitlement("gamma", { object: "/gamma" }, "off");
    await insertEntitlement("levels", { object: "/levels", level: "developer" });
    await insertEntitlement("ghost", { object: "/ghost" });

    const insertSnapshot = async (
      kind: "group" | "membership",
      externalId: string,
      parentExternalId = "",
      attrs: JsonRecord = {},
    ) =>
      db
        .insertInto("external_object")
        .values({
          system_id: systemId,
          kind,
          external_id: externalId,
          parent_external_id: parentExternalId,
          attrs: JSON.stringify(attrs),
          seen_at: clock.now(),
        })
        .execute();
    await insertSnapshot("group", "/alpha");
    await insertSnapshot("group", "/beta");
    await insertSnapshot("group", "/levels");
    await insertSnapshot("membership", "u-1", "/alpha");
    await insertSnapshot("membership", "u-2", "/alpha");
    await insertSnapshot("membership", "u-5", "/alpha");
    await insertSnapshot("membership", "u-8", "/alpha");
    await insertSnapshot("membership", "u-9", "/alpha");
    await insertSnapshot("membership", "u-11", "/alpha");
    await insertSnapshot("membership", "u-12", "/alpha");
    await insertSnapshot("membership", "u-1", "/gamma");
    await insertSnapshot("membership", "u-7", "/levels", { level: "maintainer" });

    const insertGrant = async (
      key: string,
      login: string,
      entitlement: string,
      status: "pending" | "active" | "revoking",
    ) => {
      const personId = personIds[login];
      const entitlementId = entitlementIds[entitlement];
      if (!personId || !entitlementId) {
        throw new Error("Missing fixture ids");
      }
      grantIds[key] = (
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
    };
    await insertGrant("aliceAlpha", "alice", "alpha", "active");
    await insertGrant("carolBeta", "carol", "beta", "active");
    await insertGrant("daveAlpha", "dave", "alpha", "active");
    await insertGrant("erinAlpha", "erin", "alpha", "pending");
    await insertGrant("frankAlpha", "frank", "alpha", "revoking");
    await insertGrant("hankBeta", "hank", "beta", "pending");
    await insertGrant("ivanAlpha", "ivan", "alpha", "revoking");
    await insertGrant("jackBeta", "jack", "beta", "active");
    await insertGrant("ginaLevels", "gina", "levels", "active");
    await insertGrant("aliceGhost", "alice", "ghost", "active");
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  function run(ceiling: "observe" | "enforce" | "off" = "observe") {
    return runSystemReconcile(tdb.appDb, systemId, {
      clock: clock,
      ceiling,
      membershipProtectedAccounts: ["Recon.SVC-Bot", "Recon.Jack@example.com"],
      notify: async (_trx, event) => {
        notifications.push(event);
      },
    });
  }

  async function openDrifts() {
    return tdb.appDb
      .selectFrom("drift_event")
      .select(["id", "kind", "entitlement_id", "external_account_id", "grant_id", "details"])
      .where("resolved_at", "is", null)
      .orderBy("id", "asc")
      .execute();
  }

  async function runRows() {
    return tdb.appDb
      .selectFrom("reconcile_run")
      .selectAll()
      .where("system_id", "=", systemId)
      .orderBy("id", "asc")
      .execute();
  }

  async function countRuns() {
    const row = await tdb.appDb
      .selectFrom("reconcile_run")
      .select((eb) => eb.fn.countAll<string>().as("count"))
      .executeTakeFirstOrThrow();
    return Number(row.count);
  }

  it("records extra and missing access, skips in-flight pairs and off access, and does not duplicate on rerun", async () => {
    const first = await run();
    expect(first).toMatchObject({
      status: "done",
      entitlementsChecked: 4,
      extraFound: 2,
      missingFound: 4,
      newExtraFound: 2,
      newMissingFound: 4,
    });

    const runs = await runRows();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      status: "done",
      ceiling: "observe",
      entitlements_checked: 4,
      extra_found: 2,
      missing_found: 4,
      enforced: 0,
      error: null,
    });
    expect(runs[0]?.finished_at?.toISOString()).toBe("2026-10-01T10:00:00.000Z");

    const drifts = await openDrifts();
    const byGrant = new Map(drifts.map((d) => [d.grant_id, d]));
    const extra = drifts.filter((d) => d.kind === "extra");

    // extra: member without a grant, and an unlinked account
    expect(extra).toHaveLength(2);
    const bobExtra = extra.find((d) => d.external_account_id !== unlinkedAccountId);
    const unlinkedExtra = extra.find((d) => d.external_account_id === unlinkedAccountId);
    expect(bobExtra).toMatchObject({
      kind: "extra",
      entitlement_id: entitlementIds.alpha,
      grant_id: null,
    });
    expect(unlinkedExtra).toMatchObject({
      kind: "extra",
      entitlement_id: entitlementIds.alpha,
      grant_id: null,
    });
    const unlinkedAccount = await tdb.appDb
      .selectFrom("external_account")
      .select(["id", "person_id"])
      .where("id", "=", unlinkedAccountId)
      .executeTakeFirstOrThrow();
    expect(unlinkedAccount.person_id).toBeNull();

    // missing: grant without membership, level drift, group absent from the snapshot
    expect(byGrant.get(grantIds.daveAlpha ?? "")?.details).toEqual({});
    expect(byGrant.get(grantIds.carolBeta ?? "")?.details).toEqual({});
    expect(byGrant.get(grantIds.ginaLevels ?? "")?.details).toEqual({
      level: { actual: "maintainer", expected: "developer" },
    });
    expect(byGrant.get(grantIds.aliceGhost ?? "")?.details).toEqual({ group_missing: true });

    // in-flight pairs produce no drift in either direction, with or without membership
    for (const [grantKey, login] of [
      ["erinAlpha", "erin"], // pending, member
      ["hankBeta", "hank"], // pending, not a member
      ["ivanAlpha", "ivan"], // revoking, member
      ["frankAlpha", "frank"], // revoking, not a member
    ] as const) {
      expect(drifts.some((d) => d.grant_id === grantIds[grantKey])).toBe(false);
      expect(drifts.some((d) => d.external_account_id === accountIds[login])).toBe(false);
    }

    // protected accounts (by login and by email) produce no drift; off access is skipped
    expect(drifts).toHaveLength(6);
    for (const login of ["svc-bot", "jack"]) {
      expect(drifts.some((d) => d.external_account_id === accountIds[login])).toBe(false);
    }
    expect(drifts.some((d) => d.grant_id === grantIds.jackBeta)).toBe(false);
    expect(drifts.some((d) => d.entitlement_id === entitlementIds.gamma)).toBe(false);

    // one summary notification, only for the new drift
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.event).toBe("drift.detected");
    expect(notifications[0]?.dedupeKey).toBe(
      `drift.detected:${first.status === "done" ? first.runId : ""}`,
    );
    expect(notifications[0]?.payload).toEqual({
      systemName: "Recon System",
      detectedAt: "2026-10-01T10:00:00.000Z",
      extraCount: 2,
      missingCount: 4,
      objectCount: 0,
      accountCount: 0,
    });

    // rerun: same snapshot, same drift, no duplicates, no new notification
    const second = await run();
    expect(second).toMatchObject({
      status: "done",
      extraFound: 2,
      missingFound: 4,
      newExtraFound: 0,
      newMissingFound: 0,
    });
    expect(await openDrifts()).toHaveLength(6);
    expect(await runRows()).toHaveLength(2);
    expect(notifications).toHaveLength(1);
  });

  it("updates details when the observation changes and closes fixed drift with disappeared", async () => {
    const db = tdb.ownerDb;
    const membership = (externalId: string, parent: string) =>
      db
        .selectFrom("external_object")
        .select("id")
        .where("system_id", "=", systemId)
        .where("kind", "=", "membership")
        .where("external_id", "=", externalId)
        .where("parent_external_id", "=", parent)
        .executeTakeFirstOrThrow();

    // bob removed from /alpha, carol added to /beta, gina's level changed but still differs,
    // dave's account disappeared from the snapshot
    await db
      .deleteFrom("external_object")
      .where("id", "=", (await membership("u-2", "/alpha")).id)
      .execute();
    await db
      .insertInto("external_object")
      .values({
        system_id: systemId,
        kind: "membership",
        external_id: "u-3",
        parent_external_id: "/beta",
        attrs: "{}",
        seen_at: clock.now(),
      })
      .execute();
    await db
      .updateTable("external_object")
      .set({ attrs: JSON.stringify({ level: "guest" }) })
      .where("id", "=", (await membership("u-7", "/levels")).id)
      .execute();
    await db
      .deleteFrom("external_object")
      .where("system_id", "=", systemId)
      .where("kind", "=", "account")
      .where("external_id", "=", "u-4")
      .execute();

    const before = new Map((await openDrifts()).map((d) => [d.id, d]));
    const bobDrift = [...before.values()].find(
      (d) => d.kind === "extra" && d.external_account_id !== unlinkedAccountId,
    );
    const carolDrift = [...before.values()].find((d) => d.grant_id === grantIds.carolBeta);
    const ginaDriftId = [...before.values()].find((d) => d.grant_id === grantIds.ginaLevels)?.id;
    const daveDriftId = [...before.values()].find((d) => d.grant_id === grantIds.daveAlpha)?.id;

    const third = await run();
    expect(third).toMatchObject({
      status: "done",
      entitlementsChecked: 4,
      extraFound: 1,
      missingFound: 3,
      newExtraFound: 0,
      newMissingFound: 0,
    });
    expect(notifications).toHaveLength(1);

    const all = await tdb.appDb
      .selectFrom("drift_event")
      .selectAll()
      .orderBy("id", "asc")
      .execute();
    const closed = all.filter((d) => d.resolved_at !== null);
    if (!bobDrift || !carolDrift) {
      throw new Error("Fixture drift rows are missing");
    }
    expect(closed.map((d) => d.id).sort()).toEqual([bobDrift.id, carolDrift.id].sort());
    expect(closed.every((d) => d.resolution === "disappeared" && d.last_error === null)).toBe(true);
    expect(closed.every((d) => d.resolved_at?.toISOString() === "2026-10-01T10:00:00.000Z")).toBe(
      true,
    );

    const open = await openDrifts();
    expect(open).toHaveLength(4);
    const openById = new Map(open.map((d) => [d.id, d]));
    expect(openById.get(ginaDriftId ?? "")?.details).toEqual({
      level: { actual: "guest", expected: "developer" },
    });
    expect(openById.get(daveDriftId ?? "")?.details).toEqual({ account_missing: true });
    expect(open.find((d) => d.grant_id === grantIds.aliceGhost)?.details).toEqual({
      group_missing: true,
    });
    expect(
      open.some((d) => d.kind === "extra" && d.external_account_id === unlinkedAccountId),
    ).toBe(true);

    await db
      .updateTable("external_object")
      .set({ attrs: JSON.stringify({ level: "developer" }) })
      .where("id", "=", (await membership("u-7", "/levels")).id)
      .execute();
    const fourth = await run();
    expect(fourth).toMatchObject({ status: "done", extraFound: 1, missingFound: 2 });
    const openAfter = await openDrifts();
    expect(openAfter).toHaveLength(3);
    expect(openAfter.some((d) => d.id === ginaDriftId)).toBe(false);
    expect(await runRows()).toHaveLength(4);
  });

  it("does nothing when the system ceiling is off", async () => {
    expect(await run("off")).toEqual({ status: "skipped", reason: "ceiling_off" });
    expect(await runRows()).toHaveLength(4);
    expect(await openDrifts()).toHaveLength(3);
  });

  it("rethrows not_found for an unknown system without recording a run", async () => {
    const runsBefore = await countRuns();
    await expect(
      runSystemReconcile(tdb.appDb, "0", { clock, ceiling: "observe" }),
    ).rejects.toMatchObject({ code: "not_found" });
    expect(await countRuns()).toBe(runsBefore);
  });

  it("takes finished_at from the clock after the run, not before it", async () => {
    let currentMs = clock.now().getTime();
    const ticking = {
      now: () => {
        currentMs += 1000;
        return new Date(currentMs);
      },
    };
    const done = await runSystemReconcile(tdb.appDb, systemId, {
      clock: ticking,
      ceiling: "observe",
    });
    expect(done.status).toBe("done");

    // a new member without a grant makes the run reach the notifier, which fails the run
    await tdb.ownerDb
      .insertInto("external_object")
      .values({
        system_id: systemId,
        kind: "membership",
        external_id: "u-10",
        parent_external_id: "/alpha",
        attrs: "{}",
        seen_at: clock.now(),
      })
      .execute();
    const failed = await runSystemReconcile(tdb.appDb, systemId, {
      clock: ticking,
      ceiling: "observe",
      notify: async () => {
        throw new Error("notify unavailable");
      },
    });
    expect(failed).toEqual({ status: "failed", error: "notify unavailable" });

    const runs = await runRows();
    expect(runs.at(-1)).toMatchObject({ status: "failed", error: "notify unavailable" });
    for (const run of runs.slice(-2)) {
      expect(run.finished_at?.getTime()).toBeGreaterThan(run.started_at.getTime());
    }
  });

  it("enqueues resolve_drift and sync_grant only for enforce entitlements, skips unchanged last_error, and audits startup ceiling changes", async () => {
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    const boss: PgBoss = createApiBoss(tdb.appUrl);
    boss.on("error", () => {});
    await boss.start();

    try {
      const outbox = createOutbox({ boss });
      // Set alpha & ghost to enforce; keep beta in observe.
      await tdb.ownerDb
        .updateTable("entitlement")
        .set({ reconcile_mode: "enforce" })
        .where("id", "in", [entitlementIds.alpha ?? "", entitlementIds.ghost ?? ""])
        .execute();

      // Mark aliceGhost missing drift as failed with group_missing.
      await tdb.ownerDb
        .updateTable("drift_event")
        .set({ last_error: "group_missing" })
        .where("grant_id", "=", grantIds.aliceGhost ?? "")
        .where("resolved_at", "is", null)
        .execute();

      const tasksBefore = await tdb.appDb
        .selectFrom("outbox_task")
        .select(["id", "operation", "drift_event_id", "grant_id"])
        .execute();
      expect(tasksBefore).toHaveLength(0);

      // Run in enforce mode:
      // - alpha has extra (u-9 unlinked, u-10 hank-removed earlier -> u-10) and missing (daveAlpha) -> enqueued
      // - ghost has missing (aliceGhost) with last_error = group_missing and unchanged details -> skipped!
      // - beta is observe -> untouched!
      const enforceRun = await runSystemReconcile(tdb.appDb, systemId, {
        clock,
        ceiling: "enforce",
        membershipProtectedAccounts: ["Recon.SVC-Bot", "Recon.Jack@example.com"],
        outbox,
      });
      expect(enforceRun.status).toBe("done");

      const tasksAfterFirst = await tdb.appDb
        .selectFrom("outbox_task")
        .select(["id", "operation", "drift_event_id", "grant_id"])
        .orderBy("id", "asc")
        .execute();
      // Should enqueue resolve_drift for alpha's 2 extra drifts and sync_grant for daveAlpha, NOT aliceGhost or jackBeta.
      expect(tasksAfterFirst.some((t) => t.grant_id === grantIds.aliceGhost)).toBe(false);
      expect(tasksAfterFirst.some((t) => t.grant_id === grantIds.jackBeta)).toBe(false);
      expect(tasksAfterFirst.some((t) => t.grant_id === grantIds.daveAlpha)).toBe(true);
      expect(tasksAfterFirst.filter((t) => t.operation === "resolve_drift")).toHaveLength(2);
      if (enforceRun.status === "done") {
        expect(enforceRun.enforced).toBe(tasksAfterFirst.length);
      }

      // Mark those tasks done and rerun with unchanged snapshot: aliceGhost still skipped!
      await tdb.ownerDb
        .updateTable("outbox_task")
        .set({ status: "done", finished_at: clock.now() })
        .execute();

      const rerunUnchanged = await runSystemReconcile(tdb.appDb, systemId, {
        clock,
        ceiling: "enforce",
        membershipProtectedAccounts: ["Recon.SVC-Bot", "Recon.Jack@example.com"],
        outbox,
      });
      expect(rerunUnchanged.status).toBe("done");
      const tasksAfterSecond = await tdb.appDb
        .selectFrom("outbox_task")
        .select("id")
        .where("grant_id", "=", grantIds.aliceGhost ?? "")
        .execute();
      expect(tasksAfterSecond).toHaveLength(0);

      // Now /ghost group appears in the snapshot -> details change from { group_missing: true } to {} ->
      // last_error is cleared and sync_grant is enqueued for aliceGhost.
      await tdb.ownerDb
        .insertInto("external_object")
        .values({
          system_id: systemId,
          kind: "group",
          external_id: "/ghost",
          attrs: "{}",
          seen_at: clock.now(),
        })
        .execute();

      const rerunChanged = await runSystemReconcile(tdb.appDb, systemId, {
        clock,
        ceiling: "enforce",
        membershipProtectedAccounts: ["Recon.SVC-Bot", "Recon.Jack@example.com"],
        outbox,
      });
      expect(rerunChanged.status).toBe("done");

      const ghostDrift = await tdb.appDb
        .selectFrom("drift_event")
        .select(["last_error", "details"])
        .where("grant_id", "=", grantIds.aliceGhost ?? "")
        .where("resolved_at", "is", null)
        .executeTakeFirstOrThrow();
      expect(ghostDrift.last_error).toBeNull();
      expect(ghostDrift.details).toEqual({});

      const ghostTasks = await tdb.appDb
        .selectFrom("outbox_task")
        .select(["operation", "grant_id"])
        .where("grant_id", "=", grantIds.aliceGhost ?? "")
        .execute();
      expect(ghostTasks).toEqual([
        { operation: "sync_grant", grant_id: grantIds.aliceGhost ?? "" },
      ]);

      // Startup audit: records initial config ceiling, stays silent on identical restart, records changes.
      const makeStartupConfig = (systemCeiling: "observe" | "enforce", override?: "observe") =>
        loadConfig(
          {
            DOPUSK_ENV: "test",
            DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
            DOPUSK_AUTH_IDENTITY_SYSTEM: "recon-sys",
            DOPUSK_DATABASE_URL: tdb.appUrl,
            ...(override ? { DOPUSK_RECONCILE_CEILING: override } : {}),
          },
          {
            profile: "worker",
            yaml: [
              "app:",
              "  baseUrl: https://dopusk.example.com",
              "auth:",
              "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
              "  identitySystem: recon-sys",
              "systems:",
              "  - code: recon-sys",
              "    name: Recon System",
              "    type: fake",
              `    reconcileCeiling: ${systemCeiling}`,
              "",
            ].join("\n"),
          },
        );

      const loadCeilingAudits = () =>
        tdb.appDb
          .selectFrom("audit_event")
          .select(["action", "object_type", "object_id", "details"])
          .where("action", "=", AUDIT_ACTION.SETTINGS_CHANGED)
          .orderBy("id", "asc")
          .execute();

      await recordStartupReconcileCeilings({
        config: makeStartupConfig("observe"),
        db: tdb.appDb,
        clock,
      });
      const afterStart1 = await loadCeilingAudits();
      expect(afterStart1).toHaveLength(1);
      expect(afterStart1[0]).toMatchObject({
        object_type: AUDIT_OBJECT_TYPE.TARGET_SYSTEM,
        object_id: systemId,
        details: { source: "config", before: null, after: "observe" },
      });

      // Second start with identical config emits nothing.
      await recordStartupReconcileCeilings({
        config: makeStartupConfig("observe"),
        db: tdb.appDb,
        clock,
      });
      expect(await loadCeilingAudits()).toHaveLength(1);

      // System ceiling changed to enforce -> emits TARGET_SYSTEM audit.
      await recordStartupReconcileCeilings({
        config: makeStartupConfig("enforce"),
        db: tdb.appDb,
        clock,
      });
      const afterStart3 = await loadCeilingAudits();
      expect(afterStart3).toHaveLength(2);
      expect(afterStart3[1]).toMatchObject({
        object_type: AUDIT_OBJECT_TYPE.TARGET_SYSTEM,
        object_id: systemId,
        details: { source: "config", before: "observe", after: "enforce" },
      });

      // Global override DOPUSK_RECONCILE_CEILING=observe -> emits SETTING and TARGET_SYSTEM.
      await recordStartupReconcileCeilings({
        config: makeStartupConfig("enforce", "observe"),
        db: tdb.appDb,
        clock,
      });
      const afterStart4 = await loadCeilingAudits();
      expect(afterStart4).toHaveLength(4);
      expect(afterStart4.slice(2)).toMatchObject([
        {
          object_type: AUDIT_OBJECT_TYPE.SETTING,
          object_id: null,
          details: {
            source: "config",
            setting: "reconcileCeiling",
            before: null,
            after: "observe",
          },
        },
        {
          object_type: AUDIT_OBJECT_TYPE.TARGET_SYSTEM,
          object_id: systemId,
          details: { source: "config", before: "enforce", after: "observe" },
        },
      ]);

      // Restart with same override emits nothing.
      await recordStartupReconcileCeilings({
        config: makeStartupConfig("enforce", "observe"),
        db: tdb.appDb,
        clock,
      });
      expect(await loadCeilingAudits()).toHaveLength(4);
    } finally {
      await boss.stop().catch(() => {});
    }
  }, 60_000);

  it("records unmanaged VPN credentials without automatically revoking or duplicating them", async () => {
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    const boss = createApiBoss(tdb.appUrl);
    boss.on("error", () => {});
    await boss.start();
    try {
      const db = tdb.ownerDb;
      const system = await db
        .insertInto("target_system")
        .values({
          code: "vpn-unmanaged",
          name: "VPN",
          connector_type: "vpn",
          mark: 0,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const entitlement = await db
        .insertInto("entitlement")
        .values({
          system_id: system.id,
          code: "vpn-endpoint",
          name: "VPN endpoint",
          external_ref: JSON.stringify({ object: "endpoint" }),
          reconcile_mode: "enforce",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("external_object")
        .values([
          { system_id: system.id, kind: "group", external_id: "endpoint", seen_at: clock.now() },
          ...[
            "unmanaged 123",
            "unmanaged public-key",
            "unmanaged excluded",
            "unmanaged service",
          ].map((id) => ({
            system_id: system.id,
            kind: "membership" as const,
            external_id: id,
            parent_external_id: "endpoint",
            attrs: JSON.stringify({ unmanaged: true }),
            seen_at: clock.now(),
          })),
        ])
        .execute();
      const options = {
        clock,
        ceiling: "enforce",
        accountDirectory: "derived",
        schema: getConnectorSchema("vpn"),
        excludedAccounts: ["unmanaged excluded"],
        membershipProtectedAccounts: ["unmanaged service"],
        outbox: createOutbox({ boss }),
      } as const;
      const readDrifts = () =>
        db
          .selectFrom("drift_event")
          .innerJoin("external_account", "external_account.id", "drift_event.external_account_id")
          .select([
            "drift_event.id",
            "drift_event.kind",
            "drift_event.last_error",
            "external_account.external_id",
          ])
          .where("drift_event.entitlement_id", "=", entitlement.id)
          .where("drift_event.resolved_at", "is", null)
          .orderBy("external_account.external_id")
          .execute();
      expect(await runSystemReconcile(tdb.appDb, system.id, options)).toMatchObject({
        status: "done",
        extraFound: 2,
        enforced: 0,
      });
      const first = await readDrifts();
      expect(
        first.map(({ kind, last_error, external_id }) => ({ kind, last_error, external_id })),
      ).toEqual([
        { kind: "extra", last_error: "unmanaged_access", external_id: "unmanaged 123" },
        { kind: "extra", last_error: "unmanaged_access", external_id: "unmanaged public-key" },
      ]);
      expect(
        await db
          .selectFrom("external_account")
          .select("external_id")
          .where("system_id", "=", system.id)
          .where("external_id", "in", ["unmanaged excluded", "unmanaged service"])
          .execute(),
      ).toEqual([]);
      await db
        .updateTable("drift_event")
        .set({ last_error: null })
        .where("id", "=", first[0]?.id ?? "")
        .execute();
      expect(await runSystemReconcile(tdb.appDb, system.id, options)).toMatchObject({
        status: "done",
        extraFound: 2,
        newExtraFound: 0,
        enforced: 0,
      });
      expect(await readDrifts()).toEqual(first);
      expect(
        await db
          .selectFrom("outbox_task")
          .select("id")
          .where(
            "drift_event_id",
            "in",
            first.map((row) => row.id),
          )
          .execute(),
      ).toEqual([]);
    } finally {
      await boss.stop();
    }
  }, 60_000);

  it("records missing memberships and re-grants derived accounts without directory rows", async () => {
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    const boss = createApiBoss(tdb.appUrl);
    boss.on("error", () => {});
    await boss.start();

    try {
      const db = tdb.ownerDb;
      const system = await db
        .insertInto("target_system")
        .values({ code: "derived", name: "Derived", connector_type: "fake", mark: 0 })
        .returning("id")
        .executeTakeFirstOrThrow();
      const entitlement = await db
        .insertInto("entitlement")
        .values({
          system_id: system.id,
          code: "derived-alpha",
          name: "Alpha",
          external_ref: JSON.stringify({ object: "/alpha" }),
          reconcile_mode: "enforce",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const [present, missing] = await db
        .insertInto("access_grant")
        .values(
          [personIds.alice ?? "", personIds.bob ?? ""].map((personId) => ({
            person_id: personId,
            entitlement_id: entitlement.id,
            origin: "import",
            status: "active",
            valid_from: clock.now(),
          })),
        )
        .returning(["id", "person_id"])
        .execute();
      if (!present || !missing) {
        throw new Error("Expected both derived grants");
      }
      await db
        .insertInto("external_account")
        .values([
          { system_id: system.id, external_id: "alice", person_id: present.person_id },
          { system_id: system.id, external_id: "bob", person_id: missing.person_id },
        ])
        .execute();
      await db
        .insertInto("external_object")
        .values([
          {
            system_id: system.id,
            kind: "group",
            external_id: "/alpha",
            name: "Alpha",
            seen_at: clock.now(),
          },
          {
            system_id: system.id,
            kind: "membership",
            external_id: "alice",
            parent_external_id: "/alpha",
            name: "Alice",
            seen_at: clock.now(),
          },
        ])
        .execute();

      const options = {
        clock,
        ceiling: "enforce",
        accountDirectory: "derived",
        outbox: createOutbox({ boss }),
      } as const;
      expect(await runSystemReconcile(tdb.appDb, system.id, options)).toMatchObject({
        status: "done",
        missingFound: 1,
        enforced: 1,
      });
      expect(
        await tdb.appDb
          .selectFrom("drift_event")
          .select(["grant_id", "kind", "details"])
          .where("entitlement_id", "=", entitlement.id)
          .execute(),
      ).toEqual([{ grant_id: missing.id, kind: "missing", details: {} }]);
      expect(
        await tdb.appDb
          .selectFrom("outbox_task")
          .select(["grant_id", "operation"])
          .where("grant_id", "in", [present.id, missing.id])
          .execute(),
      ).toEqual([{ grant_id: missing.id, operation: "sync_grant" }]);
      await db.deleteFrom("outbox_task").where("grant_id", "=", missing.id).execute();
    } finally {
      await boss.stop();
    }
  }, 60_000);

  async function checkGitLabMembership(managedBy: "dopusk" | "leads") {
    const leads = managedBy === "leads";
    const ownerDb = tdb.ownerDb;
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(ownerDb);
    const boss: PgBoss = createApiBoss(tdb.appUrl);
    boss.on("error", () => {});
    await boss.start();

    try {
      const outbox = createOutbox({ boss });
      const gitlabSystemId = (
        await ownerDb
          .insertInto("target_system")
          .values({
            code: `gitlab-${managedBy}`,
            name: "GitLab Observe",
            connector_type: "gitlab",
            mark: 0,
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;

      const entitlementId = (
        await ownerDb
          .insertInto("entitlement")
          .values({
            system_id: gitlabSystemId,
            code: "gl-core-dev",
            name: "GitLab Core Dev",
            external_ref: JSON.stringify({ object: "group:eng/core", level: "developer" }),
            managed_by: managedBy,
            reconcile_mode: leads ? "observe" : "enforce",
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;

      const makeMember = async (
        login: string,
        externalId: string,
        level: string,
        grantLevel?: string,
      ) => {
        const memberLogin = `${login}.${managedBy}`;
        const personId = (
          await ownerDb
            .insertInto("person")
            .values({
              login: memberLogin,
              full_name: memberLogin,
              email: `${memberLogin}@example.com`,
              status: "active",
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id;
        const accountId = (
          await ownerDb
            .insertInto("external_account")
            .values({
              system_id: gitlabSystemId,
              external_id: externalId,
              login: memberLogin,
              person_id: personId,
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id;
        await ownerDb
          .insertInto("external_object")
          .values({
            system_id: gitlabSystemId,
            kind: "account",
            external_id: externalId,
            name: memberLogin,
            attrs: JSON.stringify({ email: `${memberLogin}@example.com` }),
            seen_at: clock.now(),
          })
          .execute();
        await ownerDb
          .insertInto("external_object")
          .values({
            system_id: gitlabSystemId,
            kind: "membership",
            external_id: externalId,
            parent_external_id: "group:eng/core",
            attrs: JSON.stringify({ level }),
            seen_at: clock.now(),
          })
          .execute();
        if (grantLevel !== undefined) {
          await ownerDb
            .insertInto("access_grant")
            .values({
              person_id: personId,
              entitlement_id: entitlementId,
              origin: "import",
              status: "active",
              level: grantLevel,
              valid_from: clock.now(),
            })
            .execute();
        }
        return accountId;
      };

      await ownerDb
        .insertInto("external_object")
        .values({
          system_id: gitlabSystemId,
          kind: "group",
          external_id: "group:eng/core",
          attrs: "{}",
          seen_at: clock.now(),
        })
        .execute();

      await makeMember("gl.dev", "gl-1", "reporter", "reporter");
      const ownerAccountId = await makeMember("gl.owner", "gl-2", "owner");
      await makeMember("gl.promoted", "gl-3", "maintainer", "reporter");
      if (leads) {
        await makeMember("gl.custom", "gl-4", "custom", "reporter");
      }

      const tasksBefore = await tdb.appDb.selectFrom("outbox_task").select("id").execute();
      const events: ReconcileNotifierEvent[] = [];
      const options: ReconcileRunOptions = {
        clock,
        ceiling: leads ? "enforce" : "observe",
        outbox,
        schema: getConnectorSchema("gitlab"),
        notify: async (_trx, event) => events.push(event),
      };
      const result = await runSystemReconcile(tdb.appDb, gitlabSystemId, options);
      expect({
        result,
        notifications: events.map((event) => event.payload.extraCount),
      }).toMatchObject({
        result: {
          status: "done",
          entitlementsChecked: 1,
          extraFound: 1,
          missingFound: leads ? 0 : 1,
          enforced: 0,
        },
        notifications: leads ? [] : [1],
      });

      const drifts = await tdb.appDb
        .selectFrom("drift_event")
        .select(["kind", "external_account_id", "details"])
        .where("entitlement_id", "=", entitlementId)
        .where("resolved_at", "is", null)
        .execute();
      expect(drifts).toHaveLength(leads ? 1 : 2);
      expect(drifts.find((row) => row.external_account_id === ownerAccountId)).toMatchObject({
        kind: "extra",
        details: { actualLevel: "owner" },
      });
      if (leads) {
        await ownerDb
          .updateTable("external_object")
          .set({ attrs: JSON.stringify({ level: "guest" }) })
          .where("system_id", "=", gitlabSystemId)
          .where("kind", "=", "membership")
          .where("external_id", "=", "gl-3")
          .execute();
        await makeMember("gl.extra", "gl-5", "developer");
        expect(await runSystemReconcile(tdb.appDb, gitlabSystemId, options)).toMatchObject({
          status: "done",
          extraFound: 2,
          missingFound: 1,
          enforced: 0,
        });
        expect(events).toHaveLength(1);
        expect(events[0]?.payload).toMatchObject({
          extraCount: 0,
          missingCount: 1,
          objectCount: 0,
        });
      } else {
        expect(drifts.find((row) => row.kind === "missing")?.details).toEqual({
          level: { actual: "maintainer", expected: "reporter" },
        });
      }
      const tasksAfter = await tdb.appDb.selectFrom("outbox_task").select("id").execute();
      expect(tasksAfter).toHaveLength(tasksBefore.length);
      if (leads) {
        await expect(
          ownerDb
            .updateTable("entitlement")
            .set({ reconcile_mode: "enforce" })
            .where("id", "=", entitlementId)
            .execute(),
        ).rejects.toMatchObject({
          code: "23514",
          constraint: "entitlement_managed_by_reconcile_mode_check",
        });
      }
    } finally {
      await boss.stop().catch(() => {});
    }
  }

  it("compares GitLab membership in dopusk mode", () => checkGitLabMembership("dopusk"), 60_000);
  it("compares GitLab membership in leads mode", () => checkGitLabMembership("leads"), 60_000);

  it("reports direct GitLab membership as extra only when the ancestor grant does not cover it", async () => {
    const db = tdb.ownerDb;
    const system = await db
      .insertInto("target_system")
      .values({ code: "gitlab-tree", name: "GitLab Tree", connector_type: "gitlab", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    const parent = await db
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: "parent",
        name: "Parent",
        external_ref: JSON.stringify({ object: "group:team", level: "developer" }),
        reconcile_mode: "off",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const child = await db
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: "child",
        name: "Child",
        external_ref: JSON.stringify({ object: "group:team/child", level: "developer" }),
        reconcile_mode: "enforce",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const person = await db
      .selectFrom("person")
      .select("id")
      .where("login", "=", "recon.bob")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("external_account")
      .values({ system_id: system.id, external_id: "1", person_id: person.id })
      .execute();
    const grant = await db
      .insertInto("access_grant")
      .values({
        person_id: person.id,
        entitlement_id: parent.id,
        origin: "import",
        status: "active",
        level: "developer",
        valid_from: new Date(clock.now().getTime() - 1),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("external_object")
      .values({
        system_id: system.id,
        kind: "membership",
        external_id: "1",
        parent_external_id: "group:team/child",
        attrs: JSON.stringify({ level: "reporter" }),
        seen_at: clock.now(),
      })
      .execute();

    const reconcile = () =>
      runSystemReconcile(tdb.appDb, system.id, {
        clock,
        ceiling: "enforce",
        schema: getConnectorSchema("gitlab"),
      });
    expect(await reconcile()).toMatchObject({ status: "done", extraFound: 0 });

    const setMembershipLevel = (level: string) =>
      db
        .updateTable("external_object")
        .set({ attrs: JSON.stringify({ level }) })
        .where("system_id", "=", system.id)
        .execute();
    await setMembershipLevel("maintainer");
    expect(await reconcile()).toMatchObject({ status: "done", extraFound: 1 });
    await setMembershipLevel("reporter");
    expect(await reconcile()).toMatchObject({ status: "done", extraFound: 0 });

    await db
      .updateTable("access_grant")
      .set({ expires_at: clock.now() })
      .where("id", "=", grant.id)
      .execute();
    expect(await reconcile()).toMatchObject({ status: "done", extraFound: 1 });
    expect(
      await db
        .selectFrom("drift_event")
        .select(["kind", "details"])
        .where("entitlement_id", "=", child.id)
        .where("resolved_at", "is", null)
        .execute(),
    ).toEqual([{ kind: "extra", details: { actualLevel: "reporter" } }]);
  });

  it("reports a missing administrator account and queues its grant", async () => {
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    const boss: PgBoss = createApiBoss(tdb.appUrl);
    boss.on("error", () => {});
    await boss.start();

    const adminPerson = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "recon.noext.admin",
        full_name: "Admin Without External Account",
        email: "recon.noext.admin@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const adminGrant = await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: adminPerson.id,
        entitlement_id: entitlementIds.alpha ?? "",
        origin: "import",
        status: "active",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    try {
      const outbox = createOutbox({ boss });
      const res = await runSystemReconcile(tdb.appDb, systemId, {
        clock,
        ceiling: "enforce",
        membershipProtectedAccounts: ["Recon.SVC-Bot", "Recon.Jack@example.com"],
        outbox,
      });
      expect(res.status).toBe("done");

      const driftForGrant = await tdb.appDb
        .selectFrom("drift_event")
        .select("id")
        .where("grant_id", "=", adminGrant.id)
        .execute();
      expect(driftForGrant).toHaveLength(1);

      const syncTasks = await tdb.appDb
        .selectFrom("outbox_task")
        .select("id")
        .where("grant_id", "=", adminGrant.id)
        .execute();
      expect(syncTasks).toHaveLength(1);
    } finally {
      await tdb.ownerDb.deleteFrom("outbox_task").where("grant_id", "=", adminGrant.id).execute();
      await tdb.ownerDb.deleteFrom("drift_event").where("grant_id", "=", adminGrant.id).execute();
      await tdb.ownerDb.deleteFrom("access_grant").where("id", "=", adminGrant.id).execute();
      await tdb.ownerDb.deleteFrom("person").where("id", "=", adminPerson.id).execute();
      await boss.stop().catch(() => {});
    }
  }, 60_000);
});
