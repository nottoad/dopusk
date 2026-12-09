import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { createGitLabConnector } from "@dopusk/connector-gitlab";
import { createGitLabStub } from "@dopusk/connector-gitlab/testing";
import type {
  Connector,
  ConnectorAccount,
  DirectRoleRemovalRemaining,
  ExternalMember,
  ExternalRef,
  GrantOptions,
  MutationResult,
  TargetedDirectRoleRemovalResult,
} from "@dopusk/connector-kit";
import { FakeConnector, type FakeConnectorOptions } from "@dopusk/connector-kit/testing";
import {
  type Actor,
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  createOutbox,
  enforceDrift,
  enqueueOutboxTask,
  offboardPerson,
  requestSystemRefresh,
  runSystemReconcile,
} from "@dopusk/core";
import {
  createApiBoss,
  createWorkerBoss,
  grantAppRolePrivileges,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { createWorker, type WorkerRuntime } from "../src/index";

class EnforceConnector extends FakeConnector {
  levels: Record<string, Record<string, string>> = {};
  readonly grantedCalls: Array<{ externalId: string; object: string }> = [];
  readonly revokedCalls: Array<{ externalId: string; object: string }> = [];

  constructor(options: FakeConnectorOptions) {
    super(options);
  }

  override async listMembers(object: string): Promise<readonly ExternalMember[]> {
    const members = await super.listMembers(object);
    const levels = this.levels[object] ?? {};
    return members.map((member) => {
      const level = levels[member.account.externalId];
      return level === undefined ? member : { ...member, attrs: { level: level } };
    });
  }

  override async grant(
    account: { externalId: string; login?: string },
    ref: ExternalRef & { level?: string },
    options?: GrantOptions,
  ): Promise<MutationResult> {
    this.grantedCalls.push({ externalId: account.externalId, object: ref.object });
    const res = await super.grant(account, ref, options);
    if (typeof ref.level === "string") {
      const groupLevels = this.levels[ref.object] ?? {};
      const prev = groupLevels[account.externalId];
      groupLevels[account.externalId] = ref.level;
      this.levels[ref.object] = groupLevels;
      if (prev !== undefined && prev !== ref.level) {
        return { result: "changed" };
      }
    }
    return res;
  }

  override async revoke(
    account: { externalId: string; login?: string },
    ref: ExternalRef,
  ): Promise<MutationResult> {
    this.revokedCalls.push({ externalId: account.externalId, object: ref.object });
    return super.revoke(account, ref);
  }
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await Bun.sleep(50);
  }
  throw new Error("Timed out waiting for condition");
}

async function waitForTask(tdb: TestDatabase, taskId: number, timeoutMs = 15_000) {
  let latest: Awaited<ReturnType<typeof loadTask>> | undefined;
  await waitUntil(async () => {
    latest = await loadTask(tdb, String(taskId));
    return latest.status === "done" || latest.status === "failed";
  }, timeoutMs);
  if (!latest) {
    throw new Error(`Task ${taskId} missing`);
  }
  return latest;
}

function loadTask(tdb: TestDatabase, taskId: string) {
  return tdb.appDb
    .selectFrom("outbox_task")
    .selectAll()
    .where("id", "=", taskId)
    .executeTakeFirstOrThrow();
}

describe("worker reconcile enforcement", () => {
  let tdb: TestDatabase;
  let apiBoss: PgBoss;
  let enforceSysId: string;
  let observeSysId: string;
  let adminActor: Extract<Actor, { kind: "user" }>;
  const clock = new ManualClock("2026-11-10T09:00:00.000Z");

  function buildConfig(
    dbUrl: string,
    env: Record<string, string> = {},
    enforceSystemCeiling: "enforce" | "observe" | "off" = "enforce",
  ): AppConfig {
    return loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "fake-enforce",
        DOPUSK_DATABASE_URL: dbUrl,
        ...env,
      },
      {
        profile: "worker",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          "  identitySystem: fake-enforce",
          "systems:",
          "  - code: fake-enforce",
          "    name: Fake Enforce",
          "    type: fake",
          `    reconcileCeiling: ${enforceSystemCeiling}`,
          "    connection:",
          "      protectedAccounts:",
          "        - break-glass",
          "        - global-svc@example.com",
          "  - code: fake-observe",
          "    name: Fake Observe",
          "    type: fake",
          "    reconcileCeiling: observe",
          "notify:",
          "  channels:",
          "    - name: test-log",
          "      adapter: log",
          "  routes:",
          '    "*": test-log',
          "outbox:",
          "  retryLimit: 0",
          "  retryDelay: 1s",
          "  retryDelayMax: 1s",
          "",
        ].join("\n"),
      },
    );
  }

  async function resetDynamicState() {
    await tdb.ownerDb.deleteFrom("outbox_task").execute();
    await tdb.ownerDb.deleteFrom("drift_event").execute();
    await tdb.ownerDb.deleteFrom("reconcile_run").execute();
    await tdb.ownerDb.deleteFrom("notification").execute();
    await tdb.ownerDb.deleteFrom("access_grant").execute();
    await tdb.ownerDb.deleteFrom("request").execute();
    await tdb.ownerDb.deleteFrom("entitlement").execute();
    await tdb.ownerDb.deleteFrom("external_object").execute();
    await tdb.ownerDb.deleteFrom("external_account").execute();
    await tdb.ownerDb.deleteFrom("auth_user").execute();
    await tdb.ownerDb.deleteFrom("person").where("login", "!=", "enf.admin").execute();
  }

  async function createPersonAndAccount(
    systemId: string,
    login: string,
    externalId: string,
    linked = true,
  ) {
    let personId: string | null = null;
    if (linked) {
      personId = (
        await tdb.ownerDb
          .insertInto("person")
          .values({
            login,
            full_name: `User ${login}`,
            email: `${login}@example.com`,
            status: "active",
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
    }
    const accountId = (
      await tdb.ownerDb
        .insertInto("external_account")
        .values({
          system_id: systemId,
          external_id: externalId,
          login,
          person_id: personId,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    return { personId, accountId };
  }

  async function startTestWorker(
    config: AppConfig,
    connectors: Record<string, EnforceConnector>,
  ): Promise<WorkerRuntime> {
    const workerBoss = createWorkerBoss(tdb.appUrl, {
      cronMonitorIntervalSeconds: 1,
      cronWorkerIntervalSeconds: 1,
    });
    const worker = createWorker({
      config,
      db: tdb.appDb,
      clock,
      boss: workerBoss,
      resolveConnector: (code) => {
        const connector = connectors[code];
        if (!connector) {
          throw new Error(`Unknown connector ${code}`);
        }
        return connector;
      },
      port: 0,
      hostname: "127.0.0.1",
      pollingIntervalSeconds: 0.5,
      schedules: [],
    });
    await worker.start();
    return worker;
  }

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    const baseConfig = buildConfig(tdb.appUrl);
    await syncTargetSystems(tdb.appDb, baseConfig.systems);
    enforceSysId = (
      await tdb.appDb
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "fake-enforce")
        .executeTakeFirstOrThrow()
    ).id;
    observeSysId = (
      await tdb.appDb
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "fake-observe")
        .executeTakeFirstOrThrow()
    ).id;

    const admin = await tdb.ownerDb
      .insertInto("person")
      .values({ login: "enf.admin", full_name: "Enforce Admin", status: "active" })
      .returning("id")
      .executeTakeFirstOrThrow();
    adminActor = {
      kind: "user",
      userId: "enf-admin-user",
      personId: Number(admin.id),
      login: "enf.admin",
      role: "admin",
      locale: "en",
    };
  }, 120_000);

  afterAll(async () => {
    await apiBoss?.stop().catch(() => {});
    await tdb?.stop();
  }, 60_000);

  it("enforces extra and missing drift in enforce mode, restores levels, leaves observe untouched and enforces protected accounts", async () => {
    await resetDynamicState();

    const alice = await createPersonAndAccount(enforceSysId, "enf.alice", "u-1");
    await createPersonAndAccount(enforceSysId, "enf.bob", "u-2");
    const carol = await createPersonAndAccount(enforceSysId, "enf.carol", "u-3");
    const gina = await createPersonAndAccount(enforceSysId, "enf.gina", "u-4");
    await createPersonAndAccount(enforceSysId, "break-glass", "u-bg");
    await createPersonAndAccount(enforceSysId, "enf.unlinked", "u-9", false);
    await createPersonAndAccount(observeSysId, "obs.user", "o-1");
    const obsMissing = await createPersonAndAccount(observeSysId, "obs.missing", "o-2");

    const alphaId = (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: enforceSysId,
          code: "alpha",
          name: "Alpha",
          external_ref: JSON.stringify({ object: "/alpha" }),
          reconcile_mode: "enforce",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const levelsId = (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: enforceSysId,
          code: "levels",
          name: "Levels",
          external_ref: JSON.stringify({ object: "/levels", level: "developer" }),
          reconcile_mode: "enforce",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const obsSameSysId = (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: enforceSysId,
          code: "obs-same",
          name: "Observe Same System",
          external_ref: JSON.stringify({ object: "/obs-same" }),
          reconcile_mode: "observe",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const obsSysEntId = (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: observeSysId,
          code: "obs-sys",
          name: "Observe System",
          external_ref: JSON.stringify({ object: "/obs-sys" }),
          reconcile_mode: "enforce",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    for (const [personId, entitlementId] of [
      [alice.personId, alphaId],
      [carol.personId, alphaId],
      [gina.personId, levelsId],
      [alice.personId, obsSameSysId],
      [obsMissing.personId, obsSysEntId],
    ] as const) {
      await tdb.ownerDb
        .insertInto("access_grant")
        .values({
          person_id: personId ?? "",
          entitlement_id: entitlementId,
          origin: "import",
          status: "active",
          valid_from: clock.now(),
        })
        .execute();
    }

    const enforceConn = new EnforceConnector({
      accounts: [
        { externalId: "u-1", login: "enf.alice" },
        { externalId: "u-2", login: "enf.bob" },
        { externalId: "u-3", login: "enf.carol" },
        { externalId: "u-4", login: "enf.gina" },
        { externalId: "u-bg", login: "break-glass" },
        { externalId: "u-9", login: "enf.unlinked" },
      ],
      groups: {
        "/alpha": "Alpha",
        "/levels": "Levels",
        "/obs-same": "Observe Same System",
      },
      members: {
        "/alpha": ["u-1", "u-2", "u-9", "u-bg"],
        "/levels": ["u-4"],
        "/obs-same": ["u-2"],
      },
    });
    enforceConn.levels = { "/levels": { "u-4": "maintainer" } };

    const observeConn = new EnforceConnector({
      accounts: [
        { externalId: "o-1", login: "obs.user" },
        { externalId: "o-2", login: "obs.missing" },
      ],
      groups: { "/obs-sys": "Observe System" },
      members: { "/obs-sys": ["o-1"] },
    });

    const config = buildConfig(tdb.appUrl);
    const worker = await startTestWorker(config, {
      "fake-enforce": enforceConn,
      "fake-observe": observeConn,
    });

    try {
      const refreshEnf = await requestSystemRefresh(tdb.appDb, apiBoss, adminActor, "fake-enforce");
      expect((await waitForTask(tdb, refreshEnf.taskId)).status).toBe("done");

      await waitUntil(async () => {
        const openEnforceDrifts = await tdb.appDb
          .selectFrom("drift_event")
          .select("id")
          .where("entitlement_id", "in", [alphaId, levelsId])
          .where("resolved_at", "is", null)
          .execute();
        return openEnforceDrifts.length === 0;
      });

      const alphaMembers = enforceConn.memberships.get("/alpha");
      expect([...(alphaMembers?.keys() ?? [])].sort()).toEqual(["u-1", "u-3"]);
      expect(enforceConn.levels["/levels"]?.["u-4"]).toBe("developer");

      expect(enforceConn.memberships.get("/obs-same")?.has("u-2")).toBe(true);
      expect(enforceConn.memberships.get("/obs-same")?.has("u-1")).toBe(false);

      const allDrifts = await tdb.appDb.selectFrom("drift_event").selectAll().execute();
      const enforcedDrifts = allDrifts.filter(
        (d) => d.entitlement_id === alphaId || d.entitlement_id === levelsId,
      );
      expect(enforcedDrifts).toHaveLength(5);
      expect(
        enforcedDrifts.every((d) => d.resolution === "enforced" && d.resolved_at !== null),
      ).toBe(true);

      const obsSameDrifts = allDrifts.filter((d) => d.entitlement_id === obsSameSysId);
      expect(obsSameDrifts).toHaveLength(2);
      expect(obsSameDrifts.every((d) => d.resolved_at === null)).toBe(true);

      const driftResolvedAudits = await tdb.appDb
        .selectFrom("audit_event")
        .select(["object_type", "object_id", "details"])
        .where("action", "=", AUDIT_ACTION.DRIFT_RESOLVED)
        .execute();
      expect(driftResolvedAudits).toHaveLength(3);
      expect(
        driftResolvedAudits.every(
          (a) =>
            a.object_type === AUDIT_OBJECT_TYPE.DRIFT_EVENT &&
            (a.details as Record<string, unknown>).reason === "reconcile_enforced",
        ),
      ).toBe(true);

      const missingDriftIds = enforcedDrifts
        .filter((d) => d.kind === "missing")
        .map((d) => Number(d.id))
        .sort((a, b) => a - b);
      const regrantAudits = await tdb.appDb
        .selectFrom("audit_event")
        .select(["object_type", "details"])
        .where("action", "=", AUDIT_ACTION.GRANT_ACTIVATED)
        .execute();
      const regrantedDriftIds = regrantAudits
        .filter(
          (a) =>
            a.object_type === AUDIT_OBJECT_TYPE.ACCESS_GRANT &&
            (a.details as Record<string, unknown>).verification === true,
        )
        .map((a) => Number((a.details as Record<string, unknown>).driftEventId))
        .sort((a, b) => a - b);
      expect(regrantedDriftIds).toEqual(missingDriftIds);

      const extraRemovedNotifs = await tdb.appDb
        .selectFrom("notification")
        .select("dedupe_key")
        .where("event", "=", "drift.extra_removed")
        .execute();
      expect(extraRemovedNotifs).toHaveLength(3);

      const refreshObs = await requestSystemRefresh(tdb.appDb, apiBoss, adminActor, "fake-observe");
      expect((await waitForTask(tdb, refreshObs.taskId)).status).toBe("done");

      expect(observeConn.memberships.get("/obs-sys")?.has("o-1")).toBe(true);
      expect(observeConn.memberships.get("/obs-sys")?.has("o-2")).toBe(false);
      const obsTasks = await tdb.appDb
        .selectFrom("outbox_task")
        .select("id")
        .where("operation", "in", ["resolve_drift", "sync_grant"])
        .execute();
      expect(obsTasks).toHaveLength(5);
    } finally {
      await worker.stop();
    }
  }, 60_000);

  it("enforces 6 extra removals and 10 missing re-grants in one group without stops or thresholds", async () => {
    await resetDynamicState();

    const accounts: Array<{ externalId: string; login: string }> = [];
    const currentMembers: string[] = [];
    const missingGrantPeople: string[] = [];

    for (let i = 1; i <= 4; i += 1) {
      const extId = `legit-${i}`;
      const login = `legit.${i}`;
      const { personId } = await createPersonAndAccount(enforceSysId, login, extId);
      accounts.push({ externalId: extId, login });
      currentMembers.push(extId);
      missingGrantPeople.push(personId ?? "");
    }

    for (let i = 1; i <= 6; i += 1) {
      const extId = `extra-${i}`;
      const login = `extra.${i}`;
      await createPersonAndAccount(enforceSysId, login, extId);
      accounts.push({ externalId: extId, login });
      currentMembers.push(extId);
    }

    const missingPeopleIds: string[] = [];
    for (let i = 1; i <= 10; i += 1) {
      const extId = `missing-${i}`;
      const login = `missing.${i}`;
      const { personId } = await createPersonAndAccount(enforceSysId, login, extId);
      accounts.push({ externalId: extId, login });
      missingPeopleIds.push(personId ?? "");
    }

    const bigEntId = (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: enforceSysId,
          code: "big-group",
          name: "Big Group",
          external_ref: JSON.stringify({ object: "/big-group" }),
          reconcile_mode: "enforce",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    for (const personId of [...missingGrantPeople, ...missingPeopleIds]) {
      await tdb.ownerDb
        .insertInto("access_grant")
        .values({
          person_id: personId,
          entitlement_id: bigEntId,
          origin: "import",
          status: "active",
          valid_from: clock.now(),
        })
        .execute();
    }

    const conn = new EnforceConnector({
      accounts,
      groups: { "/big-group": "Big Group" },
      members: { "/big-group": currentMembers },
    });

    const worker = await startTestWorker(buildConfig(tdb.appUrl), {
      "fake-enforce": conn,
      "fake-observe": new EnforceConnector({}),
    });
    try {
      const refresh = await requestSystemRefresh(tdb.appDb, apiBoss, adminActor, "fake-enforce");
      expect((await waitForTask(tdb, refresh.taskId)).status).toBe("done");

      await waitUntil(async () => {
        const open = await tdb.appDb
          .selectFrom("drift_event")
          .select("id")
          .where("resolved_at", "is", null)
          .execute();
        return open.length === 0;
      });

      const finalMembers = conn.memberships.get("/big-group");
      expect(finalMembers?.size).toBe(14);
      for (let i = 1; i <= 6; i += 1) {
        expect(finalMembers?.has(`extra-${i}`)).toBe(false);
      }
      for (let i = 1; i <= 10; i += 1) {
        expect(finalMembers?.has(`missing-${i}`)).toBe(true);
      }
    } finally {
      await worker.stop();
    }
  }, 60_000);

  it("resolve_drift closes as disappeared without revoking when an open grant appeared, and removes protected-account membership", async () => {
    await resetDynamicState();

    const user = await createPersonAndAccount(enforceSysId, "race.user", "r-1");
    const bg = await createPersonAndAccount(enforceSysId, "break-glass", "r-bg");
    const entId = (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: enforceSysId,
          code: "race-ent",
          name: "Race Ent",
          external_ref: JSON.stringify({ object: "/race" }),
          reconcile_mode: "enforce",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    const run = await tdb.ownerDb
      .insertInto("reconcile_run")
      .values({ system_id: enforceSysId, ceiling: "enforce", status: "done" })
      .returning("id")
      .executeTakeFirstOrThrow();

    const raceDrift = await tdb.ownerDb
      .insertInto("drift_event")
      .values({
        run_id: run.id,
        entitlement_id: entId,
        kind: "extra",
        external_account_id: user.accountId,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const bgDrift = await tdb.ownerDb
      .insertInto("drift_event")
      .values({
        run_id: run.id,
        entitlement_id: entId,
        kind: "extra",
        external_account_id: bg.accountId,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: user.personId ?? "",
        entitlement_id: entId,
        origin: "import",
        status: "pending",
        valid_from: clock.now(),
      })
      .execute();

    const conn = new EnforceConnector({
      accounts: [
        { externalId: "r-1", login: "race.user" },
        { externalId: "r-bg", login: "break-glass" },
      ],
      groups: { "/race": "Race" },
      members: { "/race": ["r-1", "r-bg"] },
    });

    const worker = await startTestWorker(buildConfig(tdb.appUrl), {
      "fake-enforce": conn,
      "fake-observe": new EnforceConnector({}),
    });

    try {
      const [raceTask, bgTask] = await tdb.appDb.transaction().execute(async (trx) => {
        const t1 = await enqueueOutboxTask(trx, apiBoss, {
          operation: "resolve_drift",
          driftEventId: raceDrift.id,
        });
        const t2 = await enqueueOutboxTask(trx, apiBoss, {
          operation: "resolve_drift",
          driftEventId: bgDrift.id,
        });
        return [t1, t2] as const;
      });

      const doneRace = await waitForTask(tdb, Number(raceTask.id));
      expect(doneRace.status).toBe("done");
      expect(doneRace.result).toEqual({ status: "disappeared", result: "noop" });
      expect(conn.memberships.get("/race")?.has("r-1")).toBe(true);

      const raceRow = await tdb.appDb
        .selectFrom("drift_event")
        .select(["resolution", "resolved_at"])
        .where("id", "=", raceDrift.id)
        .executeTakeFirstOrThrow();
      expect(raceRow.resolution).toBe("disappeared");
      expect(raceRow.resolved_at).not.toBeNull();

      const failedBg = await waitForTask(tdb, Number(bgTask.id));
      expect(failedBg.status).toBe("done");
      expect(conn.memberships.get("/race")?.has("r-bg")).toBe(false);
      expect(conn.revokedCalls).toHaveLength(1);
    } finally {
      await worker.stop();
    }
  }, 60_000);

  it("stops all automatic enforcement when DOPUSK_RECONCILE_CEILING=observe while manual enforcement still works", async () => {
    await resetDynamicState();

    await createPersonAndAccount(enforceSysId, "ovr.user", "ov-1");
    await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: enforceSysId,
        code: "override-ent",
        name: "Override Ent",
        external_ref: JSON.stringify({ object: "/override" }),
        reconcile_mode: "enforce",
      })
      .execute();

    const conn = new EnforceConnector({
      accounts: [{ externalId: "ov-1", login: "ovr.user" }],
      groups: { "/override": "Override" },
      members: { "/override": ["ov-1"] },
    });

    const overriddenConfig = buildConfig(tdb.appUrl, { DOPUSK_RECONCILE_CEILING: "observe" });
    const worker = await startTestWorker(overriddenConfig, {
      "fake-enforce": conn,
      "fake-observe": new EnforceConnector({}),
    });

    try {
      const refresh = await requestSystemRefresh(tdb.appDb, apiBoss, adminActor, "fake-enforce");
      expect((await waitForTask(tdb, refresh.taskId)).status).toBe("done");

      const openDrifts = await tdb.appDb
        .selectFrom("drift_event")
        .selectAll()
        .where("resolved_at", "is", null)
        .execute();
      expect(openDrifts).toHaveLength(1);
      expect(conn.memberships.get("/override")?.has("ov-1")).toBe(true);

      const resolveTasks = await tdb.appDb
        .selectFrom("outbox_task")
        .select("id")
        .where("operation", "=", "resolve_drift")
        .execute();
      expect(resolveTasks).toHaveLength(0);

      const outbox = createOutbox({ boss: apiBoss });
      const accepted = await enforceDrift(tdb.appDb, adminActor, Number(openDrifts[0]?.id), {
        config: overriddenConfig,
        outbox,
        clock,
      });
      const manualTask = await waitForTask(tdb, accepted.taskId);
      expect(manualTask.status).toBe("done");
      expect(conn.memberships.get("/override")?.has("ov-1")).toBe(false);
    } finally {
      await worker.stop();
    }
  }, 60_000);

  it("handles permanent re-grant failure without automatic retries until snapshot details change", async () => {
    await resetDynamicState();

    const user = await createPersonAndAccount(enforceSysId, "perm.user", "pm-1");
    const entId = (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: enforceSysId,
          code: "perm-ent",
          name: "Perm Ent",
          external_ref: JSON.stringify({ object: "/missing-group" }),
          reconcile_mode: "enforce",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    const grant = await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: user.personId ?? "",
        entitlement_id: entId,
        origin: "import",
        status: "active",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const conn = new EnforceConnector({
      accounts: [{ externalId: "pm-1", login: "perm.user" }],
      groups: {},
    });

    const worker = await startTestWorker(buildConfig(tdb.appUrl), {
      "fake-enforce": conn,
      "fake-observe": new EnforceConnector({}),
    });

    try {
      const refresh1 = await requestSystemRefresh(tdb.appDb, apiBoss, adminActor, "fake-enforce");
      expect((await waitForTask(tdb, refresh1.taskId)).status).toBe("done");

      await waitUntil(async () => {
        const d = await tdb.appDb
          .selectFrom("drift_event")
          .select("last_error")
          .where("grant_id", "=", grant.id)
          .executeTakeFirst();
        return d?.last_error === "group_missing";
      });

      const grantAfterFail = await tdb.appDb
        .selectFrom("access_grant")
        .select("status")
        .where("id", "=", grant.id)
        .executeTakeFirstOrThrow();
      expect(grantAfterFail.status).toBe("active");

      const notifs = await tdb.appDb
        .selectFrom("notification")
        .select("id")
        .where("event", "=", "drift.regrant_failed")
        .execute();
      expect(notifs).toHaveLength(1);

      const syncCountBefore = (
        await tdb.appDb
          .selectFrom("outbox_task")
          .select("id")
          .where("operation", "=", "sync_grant")
          .execute()
      ).length;
      const refresh2 = await requestSystemRefresh(tdb.appDb, apiBoss, adminActor, "fake-enforce");
      expect((await waitForTask(tdb, refresh2.taskId)).status).toBe("done");
      const syncCountAfter = (
        await tdb.appDb
          .selectFrom("outbox_task")
          .select("id")
          .where("operation", "=", "sync_grant")
          .execute()
      ).length;
      expect(syncCountAfter).toBe(syncCountBefore);

      conn.groups.set("/missing-group", "Missing Group");
      const refresh3 = await requestSystemRefresh(tdb.appDb, apiBoss, adminActor, "fake-enforce");
      expect((await waitForTask(tdb, refresh3.taskId)).status).toBe("done");

      await waitUntil(async () => {
        const d = await tdb.appDb
          .selectFrom("drift_event")
          .select(["resolved_at", "resolution", "last_error"])
          .where("grant_id", "=", grant.id)
          .executeTakeFirst();
        return d?.resolution === "enforced";
      });

      expect(conn.memberships.get("/missing-group")?.has("pm-1")).toBe(true);
    } finally {
      await worker.stop();
    }
  }, 60_000);

  it("audits system ceiling and DOPUSK_RECONCILE_CEILING changes on worker startup without duplicating on unchanged restarts", async () => {
    const loadCeilingAudits = () =>
      tdb.appDb
        .selectFrom("audit_event")
        .select(["object_type", "object_id", "details"])
        .where("action", "=", AUDIT_ACTION.SETTINGS_CHANGED)
        .orderBy("id", "asc")
        .execute();

    const w0 = await startTestWorker(buildConfig(tdb.appUrl), {});
    await w0.stop();
    const beforeUnchanged = await loadCeilingAudits();
    expect(beforeUnchanged.length).toBeGreaterThan(0);

    const w1 = await startTestWorker(buildConfig(tdb.appUrl), {});
    await w1.stop();
    expect(await loadCeilingAudits()).toHaveLength(beforeUnchanged.length);

    const w2 = await startTestWorker(
      buildConfig(tdb.appUrl, { DOPUSK_RECONCILE_CEILING: "observe" }),
      {},
    );
    await w2.stop();
    const afterOverride = await loadCeilingAudits();
    expect(afterOverride).toHaveLength(beforeUnchanged.length + 2);
    expect(afterOverride.slice(-2)).toMatchObject([
      {
        object_type: AUDIT_OBJECT_TYPE.SETTING,
        object_id: null,
        details: { source: "config", setting: "reconcileCeiling", before: null, after: "observe" },
      },
      {
        object_type: AUDIT_OBJECT_TYPE.TARGET_SYSTEM,
        object_id: enforceSysId,
        details: { source: "config", before: "enforce", after: "observe" },
      },
    ]);

    const w3 = await startTestWorker(
      buildConfig(tdb.appUrl, { DOPUSK_RECONCILE_CEILING: "observe" }),
      {},
    );
    await w3.stop();
    expect(await loadCeilingAudits()).toHaveLength(afterOverride.length);
  }, 60_000);

  it("skips automatic resolve_drift without external changes and records audit when ceiling or entitlement mode is no longer enforce", async () => {
    await resetDynamicState();

    await createPersonAndAccount(enforceSysId, "ceil.ovr", "co-1");
    await createPersonAndAccount(enforceSysId, "ceil.sys", "cs-1");
    await createPersonAndAccount(enforceSysId, "ent.obs", "eo-1");

    const entOvrId = (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: enforceSysId,
          code: "ceil-ovr",
          name: "Ceiling Override",
          external_ref: JSON.stringify({ object: "/ceil-ovr" }),
          reconcile_mode: "enforce",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const entSysId = (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: enforceSysId,
          code: "ceil-sys",
          name: "Ceiling System",
          external_ref: JSON.stringify({ object: "/ceil-sys" }),
          reconcile_mode: "observe",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const entObsId = (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: enforceSysId,
          code: "ent-obs",
          name: "Entitlement Observe",
          external_ref: JSON.stringify({ object: "/ent-obs" }),
          reconcile_mode: "observe",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    await tdb.ownerDb
      .insertInto("external_object")
      .values([
        {
          system_id: enforceSysId,
          kind: "account",
          external_id: "co-1",
          name: "ceil.ovr",
          attrs: JSON.stringify({ email: "ceil.ovr@example.com" }),
          seen_at: clock.now(),
        },
        {
          system_id: enforceSysId,
          kind: "account",
          external_id: "cs-1",
          name: "ceil.sys",
          attrs: JSON.stringify({ email: "ceil.sys@example.com" }),
          seen_at: clock.now(),
        },
        {
          system_id: enforceSysId,
          kind: "account",
          external_id: "eo-1",
          name: "ent.obs",
          attrs: JSON.stringify({ email: "ent.obs@example.com" }),
          seen_at: clock.now(),
        },
        {
          system_id: enforceSysId,
          kind: "group",
          external_id: "/ceil-ovr",
          attrs: "{}",
          seen_at: clock.now(),
        },
        {
          system_id: enforceSysId,
          kind: "group",
          external_id: "/ceil-sys",
          attrs: "{}",
          seen_at: clock.now(),
        },
        {
          system_id: enforceSysId,
          kind: "group",
          external_id: "/ent-obs",
          attrs: "{}",
          seen_at: clock.now(),
        },
        {
          system_id: enforceSysId,
          kind: "membership",
          external_id: "co-1",
          parent_external_id: "/ceil-ovr",
          attrs: "{}",
          seen_at: clock.now(),
        },
        {
          system_id: enforceSysId,
          kind: "membership",
          external_id: "cs-1",
          parent_external_id: "/ceil-sys",
          attrs: "{}",
          seen_at: clock.now(),
        },
        {
          system_id: enforceSysId,
          kind: "membership",
          external_id: "eo-1",
          parent_external_id: "/ent-obs",
          attrs: "{}",
          seen_at: clock.now(),
        },
      ])
      .execute();

    const conn = new EnforceConnector({
      accounts: [
        { externalId: "co-1", login: "ceil.ovr" },
        { externalId: "cs-1", login: "ceil.sys" },
        { externalId: "eo-1", login: "ent.obs" },
      ],
      groups: {
        "/ceil-ovr": "Ceiling Override",
        "/ceil-sys": "Ceiling System",
        "/ent-obs": "Entitlement Observe",
      },
      members: {
        "/ceil-ovr": ["co-1"],
        "/ceil-sys": ["cs-1"],
        "/ent-obs": ["eo-1"],
      },
    });
    const outbox = createOutbox({ boss: apiBoss });

    const run1 = await runSystemReconcile(tdb.appDb, enforceSysId, {
      clock,
      ceiling: "enforce",
      outbox,
    });
    expect(run1).toMatchObject({ status: "done", enforced: 1 });

    const ovrDrift = await tdb.appDb
      .selectFrom("drift_event")
      .select("id")
      .where("entitlement_id", "=", entOvrId)
      .executeTakeFirstOrThrow();
    const ovrTask = await tdb.appDb
      .selectFrom("outbox_task")
      .select("id")
      .where("drift_event_id", "=", ovrDrift.id)
      .where("operation", "=", "resolve_drift")
      .executeTakeFirstOrThrow();

    const ovrConfig = buildConfig(tdb.appUrl, { DOPUSK_RECONCILE_CEILING: "observe" });
    const wOvr = await startTestWorker(ovrConfig, {
      "fake-enforce": conn,
      "fake-observe": new EnforceConnector({}),
    });
    try {
      const doneOvr = await waitForTask(tdb, Number(ovrTask.id));
      expect(doneOvr.status).toBe("done");
      expect(doneOvr.result).toEqual({
        status: "skipped",
        result: "noop",
        reason: "global_ceiling",
      });
      expect(conn.revokedCalls).toHaveLength(0);
      expect(conn.memberships.get("/ceil-ovr")?.has("co-1")).toBe(true);

      const ovrDriftAfter = await tdb.appDb
        .selectFrom("drift_event")
        .select(["resolved_at", "resolution", "last_error"])
        .where("id", "=", ovrDrift.id)
        .executeTakeFirstOrThrow();
      expect(ovrDriftAfter).toEqual({ resolved_at: null, resolution: null, last_error: null });

      const ovrAudit = await tdb.appDb
        .selectFrom("audit_event")
        .select(["action", "object_type", "object_id", "details"])
        .where("object_type", "=", AUDIT_OBJECT_TYPE.DRIFT_EVENT)
        .where("object_id", "=", ovrDrift.id)
        .orderBy("id", "desc")
        .executeTakeFirstOrThrow();
      expect(ovrAudit).toMatchObject({
        action: AUDIT_ACTION.DRIFT_ENFORCE_SKIPPED,
        object_type: AUDIT_OBJECT_TYPE.DRIFT_EVENT,
        object_id: ovrDrift.id,
        details: {
          mode: "automatic",
          skipReason: "global_ceiling",
          taskId: Number(ovrTask.id),
        },
      });

      const manualAccepted = await enforceDrift(tdb.appDb, adminActor, Number(ovrDrift.id), {
        config: ovrConfig,
        outbox,
        clock,
      });
      const manualEnqueueAudit = await tdb.appDb
        .selectFrom("audit_event")
        .select(["action", "object_type", "object_id", "details"])
        .where("object_type", "=", AUDIT_OBJECT_TYPE.DRIFT_EVENT)
        .where("object_id", "=", ovrDrift.id)
        .where("action", "=", AUDIT_ACTION.DRIFT_ENFORCE_ENQUEUED)
        .executeTakeFirstOrThrow();
      expect(manualEnqueueAudit).toMatchObject({
        action: AUDIT_ACTION.DRIFT_ENFORCE_ENQUEUED,
        object_type: AUDIT_OBJECT_TYPE.DRIFT_EVENT,
        object_id: ovrDrift.id,
        details: {
          mode: "manual",
          operation: "resolve_drift",
          taskId: manualAccepted.taskId,
        },
      });
      const manualDone = await waitForTask(tdb, manualAccepted.taskId);
      expect(manualDone.status).toBe("done");
      expect(conn.revokedCalls).toEqual([{ externalId: "co-1", object: "/ceil-ovr" }]);
      expect(conn.memberships.get("/ceil-ovr")?.has("co-1")).toBe(false);
    } finally {
      await wOvr.stop();
    }

    await tdb.ownerDb
      .updateTable("entitlement")
      .set({ reconcile_mode: "observe" })
      .where("id", "=", entOvrId)
      .execute();
    await tdb.ownerDb
      .updateTable("entitlement")
      .set({ reconcile_mode: "enforce" })
      .where("id", "=", entSysId)
      .execute();

    const run2 = await runSystemReconcile(tdb.appDb, enforceSysId, {
      clock,
      ceiling: "enforce",
      outbox,
    });
    expect(run2).toMatchObject({ status: "done", enforced: 1 });

    const sysDrift = await tdb.appDb
      .selectFrom("drift_event")
      .select("id")
      .where("entitlement_id", "=", entSysId)
      .executeTakeFirstOrThrow();
    const sysTask = await tdb.appDb
      .selectFrom("outbox_task")
      .select("id")
      .where("drift_event_id", "=", sysDrift.id)
      .where("operation", "=", "resolve_drift")
      .executeTakeFirstOrThrow();

    const wSys = await startTestWorker(buildConfig(tdb.appUrl, {}, "observe"), {
      "fake-enforce": conn,
      "fake-observe": new EnforceConnector({}),
    });
    try {
      const doneSys = await waitForTask(tdb, Number(sysTask.id));
      expect(doneSys.status).toBe("done");
      expect(doneSys.result).toEqual({
        status: "skipped",
        result: "noop",
        reason: "system_ceiling",
      });
      expect(conn.memberships.get("/ceil-sys")?.has("cs-1")).toBe(true);
    } finally {
      await wSys.stop();
    }

    await tdb.ownerDb
      .updateTable("entitlement")
      .set({ reconcile_mode: "observe" })
      .where("id", "=", entSysId)
      .execute();
    await tdb.ownerDb
      .updateTable("entitlement")
      .set({ reconcile_mode: "enforce" })
      .where("id", "=", entObsId)
      .execute();

    const run3 = await runSystemReconcile(tdb.appDb, enforceSysId, {
      clock,
      ceiling: "enforce",
      outbox,
    });
    expect(run3).toMatchObject({ status: "done", enforced: 1 });

    await tdb.ownerDb
      .updateTable("entitlement")
      .set({ reconcile_mode: "observe" })
      .where("id", "=", entObsId)
      .execute();

    const obsDrift = await tdb.appDb
      .selectFrom("drift_event")
      .select("id")
      .where("entitlement_id", "=", entObsId)
      .executeTakeFirstOrThrow();
    const obsTask = await tdb.appDb
      .selectFrom("outbox_task")
      .select("id")
      .where("drift_event_id", "=", obsDrift.id)
      .where("operation", "=", "resolve_drift")
      .executeTakeFirstOrThrow();

    const wEnt = await startTestWorker(buildConfig(tdb.appUrl), {
      "fake-enforce": conn,
      "fake-observe": new EnforceConnector({}),
    });
    try {
      const doneEnt = await waitForTask(tdb, Number(obsTask.id));
      expect(doneEnt.status).toBe("done");
      expect(doneEnt.result).toEqual({
        status: "skipped",
        result: "noop",
        reason: "entitlement_mode",
      });
      expect(conn.memberships.get("/ent-obs")?.has("eo-1")).toBe(true);
    } finally {
      await wEnt.stop();
    }

    await tdb.ownerDb
      .updateTable("entitlement")
      .set({ reconcile_mode: "enforce" })
      .where("id", "=", entSysId)
      .execute();

    const run4 = await runSystemReconcile(tdb.appDb, enforceSysId, {
      clock,
      ceiling: "enforce",
      outbox,
    });
    expect(run4).toMatchObject({ status: "done", enforced: 1 });

    const sysOffTask = await tdb.appDb
      .selectFrom("outbox_task")
      .select("id")
      .where("drift_event_id", "=", sysDrift.id)
      .where("operation", "=", "resolve_drift")
      .orderBy("id", "desc")
      .executeTakeFirstOrThrow();

    const wSysOff = await startTestWorker(buildConfig(tdb.appUrl, {}, "off"), {
      "fake-enforce": conn,
      "fake-observe": new EnforceConnector({}),
    });
    try {
      const doneSysOff = await waitForTask(tdb, Number(sysOffTask.id));
      expect(doneSysOff.status).toBe("done");
      expect(doneSysOff.result).toEqual({
        status: "skipped",
        result: "noop",
        reason: "system_ceiling",
      });
      expect(conn.memberships.get("/ceil-sys")?.has("cs-1")).toBe(true);
    } finally {
      await wSysOff.stop();
    }

    await tdb.ownerDb
      .updateTable("entitlement")
      .set({ reconcile_mode: "observe" })
      .where("id", "=", entSysId)
      .execute();
    await tdb.ownerDb
      .updateTable("entitlement")
      .set({ reconcile_mode: "enforce" })
      .where("id", "=", entObsId)
      .execute();

    const run5 = await runSystemReconcile(tdb.appDb, enforceSysId, {
      clock,
      ceiling: "enforce",
      outbox,
    });
    expect(run5).toMatchObject({ status: "done", enforced: 1 });

    await tdb.ownerDb
      .updateTable("entitlement")
      .set({ reconcile_mode: "off" })
      .where("id", "=", entObsId)
      .execute();

    const entOffTask = await tdb.appDb
      .selectFrom("outbox_task")
      .select("id")
      .where("drift_event_id", "=", obsDrift.id)
      .where("operation", "=", "resolve_drift")
      .orderBy("id", "desc")
      .executeTakeFirstOrThrow();

    const wEntOff = await startTestWorker(buildConfig(tdb.appUrl), {
      "fake-enforce": conn,
      "fake-observe": new EnforceConnector({}),
    });
    try {
      const doneEntOff = await waitForTask(tdb, Number(entOffTask.id));
      expect(doneEntOff.status).toBe("done");
      expect(doneEntOff.result).toEqual({
        status: "skipped",
        result: "noop",
        reason: "entitlement_mode",
      });
      expect(conn.memberships.get("/ent-obs")?.has("eo-1")).toBe(true);
    } finally {
      await wEntOff.stop();
    }
  }, 60_000);

  it("skips automatic sync_grant for missing drift under observe from any source and allows manual enforceDrift", async () => {
    await resetDynamicState();

    const uOvr = await createPersonAndAccount(enforceSysId, "sg.ovr", "so-1");
    const uSys = await createPersonAndAccount(enforceSysId, "sg.sys", "ss-1");
    const uEnt = await createPersonAndAccount(enforceSysId, "sg.ent", "se-1");

    const insertEnt = async (code: string, name: string, object: string, reconcileMode: string) =>
      (
        await tdb.ownerDb
          .insertInto("entitlement")
          .values({
            system_id: enforceSysId,
            code,
            name,
            external_ref: JSON.stringify({ object }),
            reconcile_mode: reconcileMode,
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;

    const entOvrId = await insertEnt("sg-ovr", "SG Override", "/sg-ovr", "enforce");
    const entSysId = await insertEnt("sg-sys", "SG System", "/sg-sys", "observe");
    const entModeId = await insertEnt("sg-ent", "SG Entitlement", "/sg-ent", "observe");

    const insertActiveGrant = async (personId: string, entitlementId: string) =>
      (
        await tdb.ownerDb
          .insertInto("access_grant")
          .values({
            person_id: personId,
            entitlement_id: entitlementId,
            origin: "import",
            status: "active",
            valid_from: clock.now(),
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;

    const grantOvrId = await insertActiveGrant(uOvr.personId ?? "", entOvrId);
    const grantSysId = await insertActiveGrant(uSys.personId ?? "", entSysId);
    const grantModeId = await insertActiveGrant(uEnt.personId ?? "", entModeId);

    await tdb.ownerDb
      .insertInto("external_object")
      .values([
        {
          system_id: enforceSysId,
          kind: "account",
          external_id: "so-1",
          name: "sg.ovr",
          attrs: JSON.stringify({ email: "sg.ovr@example.com" }),
          seen_at: clock.now(),
        },
        {
          system_id: enforceSysId,
          kind: "account",
          external_id: "ss-1",
          name: "sg.sys",
          attrs: JSON.stringify({ email: "sg.sys@example.com" }),
          seen_at: clock.now(),
        },
        {
          system_id: enforceSysId,
          kind: "account",
          external_id: "se-1",
          name: "sg.ent",
          attrs: JSON.stringify({ email: "sg.ent@example.com" }),
          seen_at: clock.now(),
        },
        {
          system_id: enforceSysId,
          kind: "group",
          external_id: "/sg-ovr",
          attrs: "{}",
          seen_at: clock.now(),
        },
        {
          system_id: enforceSysId,
          kind: "group",
          external_id: "/sg-sys",
          attrs: "{}",
          seen_at: clock.now(),
        },
        {
          system_id: enforceSysId,
          kind: "group",
          external_id: "/sg-ent",
          attrs: "{}",
          seen_at: clock.now(),
        },
      ])
      .execute();

    const conn = new EnforceConnector({
      accounts: [
        { externalId: "so-1", login: "sg.ovr" },
        { externalId: "ss-1", login: "sg.sys" },
        { externalId: "se-1", login: "sg.ent" },
      ],
      groups: {
        "/sg-ovr": "SG Override",
        "/sg-sys": "SG System",
        "/sg-ent": "SG Entitlement",
      },
    });
    const outbox = createOutbox({ boss: apiBoss });

    const run1 = await runSystemReconcile(tdb.appDb, enforceSysId, {
      clock,
      ceiling: "enforce",
      outbox,
    });
    expect(run1).toMatchObject({ status: "done", enforced: 1 });

    const ovrDrift = await tdb.appDb
      .selectFrom("drift_event")
      .select("id")
      .where("grant_id", "=", grantOvrId)
      .where("kind", "=", "missing")
      .executeTakeFirstOrThrow();
    const ovrTask = await tdb.appDb
      .selectFrom("outbox_task")
      .select("id")
      .where("grant_id", "=", grantOvrId)
      .where("operation", "=", "sync_grant")
      .executeTakeFirstOrThrow();

    const ovrConfig = buildConfig(tdb.appUrl, { DOPUSK_RECONCILE_CEILING: "observe" });
    const wOvr = await startTestWorker(ovrConfig, {
      "fake-enforce": conn,
      "fake-observe": new EnforceConnector({}),
    });
    try {
      const doneOvr = await waitForTask(tdb, Number(ovrTask.id));
      expect(doneOvr.status).toBe("done");
      expect(doneOvr.result).toEqual({
        status: "skipped",
        result: "noop",
        reason: "global_ceiling",
      });
      expect(conn.grantedCalls).toHaveLength(0);
      expect(conn.memberships.get("/sg-ovr")?.has("so-1") ?? false).toBe(false);

      const ovrDriftAfter = await tdb.appDb
        .selectFrom("drift_event")
        .select(["resolved_at", "resolution", "last_error"])
        .where("id", "=", ovrDrift.id)
        .executeTakeFirstOrThrow();
      expect(ovrDriftAfter).toEqual({ resolved_at: null, resolution: null, last_error: null });

      const ovrSkipAudit = await tdb.appDb
        .selectFrom("audit_event")
        .select(["action", "object_type", "object_id", "details"])
        .where("object_type", "=", AUDIT_OBJECT_TYPE.DRIFT_EVENT)
        .where("object_id", "=", ovrDrift.id)
        .orderBy("id", "desc")
        .executeTakeFirstOrThrow();
      expect(ovrSkipAudit).toMatchObject({
        action: AUDIT_ACTION.DRIFT_ENFORCE_SKIPPED,
        object_type: AUDIT_OBJECT_TYPE.DRIFT_EVENT,
        object_id: ovrDrift.id,
        details: {
          mode: "automatic",
          skipReason: "global_ceiling",
          operation: "sync_grant",
          taskId: Number(ovrTask.id),
          grantId: Number(grantOvrId),
        },
      });

      const manualAccepted = await enforceDrift(tdb.appDb, adminActor, Number(ovrDrift.id), {
        config: ovrConfig,
        outbox,
        clock,
      });
      const manualEnqueueAudit = await tdb.appDb
        .selectFrom("audit_event")
        .select(["action", "object_type", "object_id", "details"])
        .where("object_type", "=", AUDIT_OBJECT_TYPE.DRIFT_EVENT)
        .where("object_id", "=", ovrDrift.id)
        .where("action", "=", AUDIT_ACTION.DRIFT_ENFORCE_ENQUEUED)
        .executeTakeFirstOrThrow();
      expect(manualEnqueueAudit).toMatchObject({
        action: AUDIT_ACTION.DRIFT_ENFORCE_ENQUEUED,
        object_type: AUDIT_OBJECT_TYPE.DRIFT_EVENT,
        object_id: ovrDrift.id,
        details: {
          mode: "manual",
          operation: "sync_grant",
          taskId: manualAccepted.taskId,
        },
      });

      const manualDone = await waitForTask(tdb, manualAccepted.taskId);
      expect(manualDone.status).toBe("done");
      expect(conn.grantedCalls).toEqual([{ externalId: "so-1", object: "/sg-ovr" }]);
      expect(conn.memberships.get("/sg-ovr")?.has("so-1")).toBe(true);
      const ovrDriftClosed = await tdb.appDb
        .selectFrom("drift_event")
        .select(["resolved_at", "resolution"])
        .where("id", "=", ovrDrift.id)
        .executeTakeFirstOrThrow();
      expect(ovrDriftClosed.resolved_at).not.toBeNull();
      expect(ovrDriftClosed.resolution).toBe("enforced");
    } finally {
      await wOvr.stop();
    }

    await tdb.ownerDb
      .updateTable("entitlement")
      .set({ reconcile_mode: "observe" })
      .where("id", "=", entOvrId)
      .execute();
    await tdb.ownerDb
      .updateTable("entitlement")
      .set({ reconcile_mode: "enforce" })
      .where("id", "=", entSysId)
      .execute();

    const run2 = await runSystemReconcile(tdb.appDb, enforceSysId, {
      clock,
      ceiling: "enforce",
      outbox,
    });
    expect(run2).toMatchObject({ status: "done", enforced: 1 });

    const sysDrift = await tdb.appDb
      .selectFrom("drift_event")
      .select("id")
      .where("grant_id", "=", grantSysId)
      .where("kind", "=", "missing")
      .executeTakeFirstOrThrow();
    const sysTask = await tdb.appDb
      .selectFrom("outbox_task")
      .select("id")
      .where("grant_id", "=", grantSysId)
      .where("operation", "=", "sync_grant")
      .executeTakeFirstOrThrow();

    const wSys = await startTestWorker(buildConfig(tdb.appUrl, {}, "observe"), {
      "fake-enforce": conn,
      "fake-observe": new EnforceConnector({}),
    });
    try {
      const doneSys = await waitForTask(tdb, Number(sysTask.id));
      expect(doneSys.status).toBe("done");
      expect(doneSys.result).toEqual({
        status: "skipped",
        result: "noop",
        reason: "system_ceiling",
      });
      expect(conn.grantedCalls).toHaveLength(1);
      expect(conn.memberships.get("/sg-sys")?.has("ss-1") ?? false).toBe(false);

      const sysDriftAfter = await tdb.appDb
        .selectFrom("drift_event")
        .select(["resolved_at", "resolution"])
        .where("id", "=", sysDrift.id)
        .executeTakeFirstOrThrow();
      expect(sysDriftAfter).toEqual({ resolved_at: null, resolution: null });

      const sysAudit = await tdb.appDb
        .selectFrom("audit_event")
        .select(["action", "details"])
        .where("object_type", "=", AUDIT_OBJECT_TYPE.DRIFT_EVENT)
        .where("object_id", "=", sysDrift.id)
        .orderBy("id", "desc")
        .executeTakeFirstOrThrow();
      expect(sysAudit).toMatchObject({
        action: AUDIT_ACTION.DRIFT_ENFORCE_SKIPPED,
        details: {
          mode: "automatic",
          skipReason: "system_ceiling",
          operation: "sync_grant",
          taskId: Number(sysTask.id),
        },
      });
    } finally {
      await wSys.stop();
    }

    await tdb.ownerDb
      .updateTable("entitlement")
      .set({ reconcile_mode: "observe" })
      .where("id", "=", entSysId)
      .execute();
    await tdb.ownerDb
      .updateTable("entitlement")
      .set({ reconcile_mode: "enforce" })
      .where("id", "=", entModeId)
      .execute();

    const run3 = await runSystemReconcile(tdb.appDb, enforceSysId, {
      clock,
      ceiling: "enforce",
      outbox,
    });
    expect(run3).toMatchObject({ status: "done", enforced: 1 });

    await tdb.ownerDb
      .updateTable("entitlement")
      .set({ reconcile_mode: "observe" })
      .where("id", "=", entModeId)
      .execute();

    const entDrift = await tdb.appDb
      .selectFrom("drift_event")
      .select("id")
      .where("grant_id", "=", grantModeId)
      .where("kind", "=", "missing")
      .executeTakeFirstOrThrow();
    const entTask = await tdb.appDb
      .selectFrom("outbox_task")
      .select("id")
      .where("grant_id", "=", grantModeId)
      .where("operation", "=", "sync_grant")
      .executeTakeFirstOrThrow();

    const wEnt = await startTestWorker(buildConfig(tdb.appUrl), {
      "fake-enforce": conn,
      "fake-observe": new EnforceConnector({}),
    });
    try {
      const doneEnt = await waitForTask(tdb, Number(entTask.id));
      expect(doneEnt.status).toBe("done");
      expect(doneEnt.result).toEqual({
        status: "skipped",
        result: "noop",
        reason: "entitlement_mode",
      });
      expect(conn.grantedCalls).toHaveLength(1);
      expect(conn.memberships.get("/sg-ent")?.has("se-1") ?? false).toBe(false);

      const entDriftAfter = await tdb.appDb
        .selectFrom("drift_event")
        .select(["resolved_at", "resolution"])
        .where("id", "=", entDrift.id)
        .executeTakeFirstOrThrow();
      expect(entDriftAfter).toEqual({ resolved_at: null, resolution: null });

      const entAudit = await tdb.appDb
        .selectFrom("audit_event")
        .select(["action", "details"])
        .where("object_type", "=", AUDIT_OBJECT_TYPE.DRIFT_EVENT)
        .where("object_id", "=", entDrift.id)
        .orderBy("id", "desc")
        .executeTakeFirstOrThrow();
      expect(entAudit).toMatchObject({
        action: AUDIT_ACTION.DRIFT_ENFORCE_SKIPPED,
        details: {
          mode: "automatic",
          skipReason: "entitlement_mode",
          operation: "sync_grant",
          taskId: Number(entTask.id),
        },
      });
    } finally {
      await wEnt.stop();
    }
  }, 60_000);

  it("lets manual enforceDrift take over a queued automatic sync_grant task under DOPUSK_RECONCILE_CEILING=observe", async () => {
    await resetDynamicState();

    const user = await createPersonAndAccount(enforceSysId, "takeover.missing", "tm-1");
    const entId = (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: enforceSysId,
          code: "tm-ent",
          name: "Takeover Missing",
          external_ref: JSON.stringify({ object: "/tm-group" }),
          reconcile_mode: "enforce",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    const grant = await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: user.personId ?? "",
        entitlement_id: entId,
        origin: "import",
        status: "active",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await tdb.ownerDb
      .insertInto("external_object")
      .values([
        {
          system_id: enforceSysId,
          kind: "account",
          external_id: "tm-1",
          name: "takeover.missing",
          attrs: JSON.stringify({ email: "takeover.missing@example.com" }),
          seen_at: clock.now(),
        },
        {
          system_id: enforceSysId,
          kind: "group",
          external_id: "/tm-group",
          attrs: "{}",
          seen_at: clock.now(),
        },
      ])
      .execute();

    const conn = new EnforceConnector({
      accounts: [{ externalId: "tm-1", login: "takeover.missing" }],
      groups: { "/tm-group": "Takeover Missing" },
    });
    const outbox = createOutbox({ boss: apiBoss });

    const run = await runSystemReconcile(tdb.appDb, enforceSysId, {
      clock,
      ceiling: "enforce",
      outbox,
    });
    expect(run).toMatchObject({ status: "done", enforced: 1 });

    const drift = await tdb.appDb
      .selectFrom("drift_event")
      .select("id")
      .where("grant_id", "=", grant.id)
      .where("kind", "=", "missing")
      .executeTakeFirstOrThrow();
    const autoTask = await tdb.appDb
      .selectFrom("outbox_task")
      .select(["id", "status", "requested_by"])
      .where("grant_id", "=", grant.id)
      .where("operation", "=", "sync_grant")
      .executeTakeFirstOrThrow();
    expect(autoTask.status).toBe("queued");
    expect(autoTask.requested_by).toBeNull();

    const ovrConfig = buildConfig(tdb.appUrl, { DOPUSK_RECONCILE_CEILING: "observe" });
    const accepted = await enforceDrift(tdb.appDb, adminActor, Number(drift.id), {
      config: ovrConfig,
      outbox,
      clock,
    });
    expect(accepted.taskId).toBe(Number(autoTask.id));

    const worker = await startTestWorker(ovrConfig, {
      "fake-enforce": conn,
      "fake-observe": new EnforceConnector({}),
    });
    try {
      const doneTask = await waitForTask(tdb, accepted.taskId);
      expect(doneTask.status).toBe("done");
      expect(conn.grantedCalls).toEqual([{ externalId: "tm-1", object: "/tm-group" }]);
      expect(conn.memberships.get("/tm-group")?.has("tm-1")).toBe(true);
      expect(doneTask.requested_by).toBe(String(adminActor.personId));

      const driftAfter = await tdb.appDb
        .selectFrom("drift_event")
        .select(["resolved_at", "resolution"])
        .where("id", "=", drift.id)
        .executeTakeFirstOrThrow();
      expect(driftAfter.resolved_at).not.toBeNull();
      expect(driftAfter.resolution).toBe("enforced");
    } finally {
      await worker.stop();
    }
  }, 60_000);

  it("lets manual enforceDrift take over a queued automatic resolve_drift task under DOPUSK_RECONCILE_CEILING=observe", async () => {
    await resetDynamicState();

    await createPersonAndAccount(enforceSysId, "takeover.extra", "te-1");
    const entId = (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: enforceSysId,
          code: "te-ent",
          name: "Takeover Extra",
          external_ref: JSON.stringify({ object: "/te-group" }),
          reconcile_mode: "enforce",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    await tdb.ownerDb
      .insertInto("external_object")
      .values([
        {
          system_id: enforceSysId,
          kind: "account",
          external_id: "te-1",
          name: "takeover.extra",
          attrs: JSON.stringify({ email: "takeover.extra@example.com" }),
          seen_at: clock.now(),
        },
        {
          system_id: enforceSysId,
          kind: "group",
          external_id: "/te-group",
          attrs: "{}",
          seen_at: clock.now(),
        },
        {
          system_id: enforceSysId,
          kind: "membership",
          external_id: "te-1",
          parent_external_id: "/te-group",
          attrs: "{}",
          seen_at: clock.now(),
        },
      ])
      .execute();

    const conn = new EnforceConnector({
      accounts: [{ externalId: "te-1", login: "takeover.extra" }],
      groups: { "/te-group": "Takeover Extra" },
      members: { "/te-group": ["te-1"] },
    });
    const outbox = createOutbox({ boss: apiBoss });

    const run = await runSystemReconcile(tdb.appDb, enforceSysId, {
      clock,
      ceiling: "enforce",
      outbox,
    });
    expect(run).toMatchObject({ status: "done", enforced: 1 });

    const drift = await tdb.appDb
      .selectFrom("drift_event")
      .select("id")
      .where("entitlement_id", "=", entId)
      .where("kind", "=", "extra")
      .executeTakeFirstOrThrow();
    const autoTask = await tdb.appDb
      .selectFrom("outbox_task")
      .select(["id", "status", "requested_by"])
      .where("drift_event_id", "=", drift.id)
      .where("operation", "=", "resolve_drift")
      .executeTakeFirstOrThrow();
    expect(autoTask.status).toBe("queued");
    expect(autoTask.requested_by).toBeNull();

    const ovrConfig = buildConfig(tdb.appUrl, { DOPUSK_RECONCILE_CEILING: "observe" });
    const accepted = await enforceDrift(tdb.appDb, adminActor, Number(drift.id), {
      config: ovrConfig,
      outbox,
      clock,
    });
    expect(accepted.taskId).toBe(Number(autoTask.id));

    const worker = await startTestWorker(ovrConfig, {
      "fake-enforce": conn,
      "fake-observe": new EnforceConnector({}),
    });
    try {
      const doneTask = await waitForTask(tdb, accepted.taskId);
      expect(doneTask.status).toBe("done");
      expect(conn.revokedCalls).toEqual([{ externalId: "te-1", object: "/te-group" }]);
      expect(conn.memberships.get("/te-group")?.has("te-1")).toBe(false);
      expect(doneTask.requested_by).toBe(String(adminActor.personId));

      const driftAfter = await tdb.appDb
        .selectFrom("drift_event")
        .select(["resolved_at", "resolution"])
        .where("id", "=", drift.id)
        .executeTakeFirstOrThrow();
      expect(driftAfter.resolved_at).not.toBeNull();
      expect(driftAfter.resolution).toBe("enforced");
    } finally {
      await worker.stop();
    }
  }, 60_000);

  it.each(["observe", "off"] as const)(
    "closes a queued expiry revocation without calling the connector under the global %s ceiling",
    async (ceiling) => {
      await resetDynamicState();

      const user = await createPersonAndAccount(enforceSysId, "exp.revoking", "er-1");
      const entId = (
        await tdb.ownerDb
          .insertInto("entitlement")
          .values({
            system_id: enforceSysId,
            code: "er-ent",
            name: "Expiry Revoking",
            external_ref: JSON.stringify({ object: "/er-group" }),
            reconcile_mode: "enforce",
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;

      const grant = await tdb.ownerDb
        .insertInto("access_grant")
        .values({
          person_id: user.personId ?? "",
          entitlement_id: entId,
          origin: "import",
          status: "revoking",
          revoke_reason: "expired",
          valid_from: new Date(clock.now().getTime() - 60_000),
          expires_at: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      const run = await tdb.ownerDb
        .insertInto("reconcile_run")
        .values({ system_id: enforceSysId, ceiling: "observe", status: "done" })
        .returning("id")
        .executeTakeFirstOrThrow();

      await tdb.ownerDb
        .insertInto("drift_event")
        .values({
          run_id: run.id,
          entitlement_id: entId,
          kind: "missing",
          grant_id: grant.id,
          details: "{}",
        })
        .execute();

      const task = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "sync_grant",
          grantId: grant.id,
          grantStatus: "revoking",
          expiresAt: clock.now(),
          requestedBy: null,
        }),
      );

      const conn = new EnforceConnector({
        accounts: [{ externalId: "er-1", login: "exp.revoking" }],
        groups: { "/er-group": "Expiry Revoking" },
        members: { "/er-group": ["er-1"] },
      });

      const ovrConfig = buildConfig(tdb.appUrl, { DOPUSK_RECONCILE_CEILING: ceiling });
      const worker = await startTestWorker(ovrConfig, {
        "fake-enforce": conn,
        "fake-observe": new EnforceConnector({}),
      });
      try {
        const doneTask = await waitForTask(tdb, Number(task.id));
        expect(doneTask.status).toBe("done");
        expect(conn.revokedCalls).toEqual([]);
        expect(conn.memberships.get("/er-group")?.has("er-1")).toBe(true);
        expect(doneTask.result).toEqual({ status: "revoked", result: "noop" });

        const grantAfter = await tdb.appDb
          .selectFrom("access_grant")
          .select("status")
          .where("id", "=", grant.id)
          .executeTakeFirstOrThrow();
        expect(grantAfter.status).toBe("revoked");
      } finally {
        await worker.stop();
      }
    },
    60_000,
  );

  it("removes dopusk admin membership while protecting GitLab token and disabling accounts without protectedAccounts", async () => {
    await resetDynamicState();

    const tokenUser = {
      id: 500,
      username: "gl-token-svc",
      name: "GitLab Token Service",
      state: "active" as const,
      email: "gl-token-svc@example.com",
      identities: [],
    };
    const stub = createGitLabStub({
      token: "glpat-enforce-test-token",
      tokenUser,
      users: [
        tokenUser,
        {
          id: 501,
          username: "gl.admin",
          name: "Dopusk Admin",
          state: "active",
          email: "gl.admin@example.com",
          identities: [],
        },
        {
          id: 502,
          username: "gl.regular",
          name: "Regular User",
          state: "active",
          email: "gl.regular@example.com",
          identities: [],
        },
      ],
      groupMembers: {
        "platform/core": [
          { userId: 500, level: 50, expiresAt: null },
          { userId: 501, level: 40, expiresAt: null },
          { userId: 502, level: 30, expiresAt: null },
        ],
      },
    });

    const glUrl = stub.url;
    const glConfig = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "gitlab-enf",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        GL_ENF_TOKEN: stub.state.token,
      },
      {
        profile: "worker",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          "  identitySystem: gitlab-enf",
          "systems:",
          "  - code: gitlab-enf",
          "    name: GitLab Enforce",
          "    type: gitlab",
          "    reconcileCeiling: enforce",
          "    connection:",
          `      baseUrl: ${glUrl}`,
          "      scope:",
          "        groups:",
          "          - platform/core",
          "    secrets:",
          "      tokenEnv: GL_ENF_TOKEN",
          "outbox:",
          "  retryLimit: 0",
          "  retryDelay: 1s",
          "  retryDelayMax: 1s",
          "",
        ].join("\n"),
      },
    );

    const glSysId = (
      await tdb.ownerDb
        .insertInto("target_system")
        .values({
          code: "gitlab-enf",
          name: "GitLab Enforce",
          connector_type: "gitlab",
          mark: 3,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    const adminPerson = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "gl.admin",
        full_name: "Dopusk Admin",
        email: "gl.admin@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .insertInto("auth_user")
      .values({
        id: "enf-auth-admin",
        name: "Dopusk Admin",
        email: "gl.admin@example.com",
        role: "admin",
        person_id: adminPerson.id,
        locale: "en",
      })
      .execute();

    const regularPerson = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "gl.regular",
        full_name: "Regular User",
        email: "gl.regular@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const tokenPerson = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "gl-token-svc",
        full_name: "GitLab Token Service",
        email: "gl-token-svc@example.com",
        kind: "service",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await tdb.ownerDb
      .insertInto("external_account")
      .values([
        {
          system_id: glSysId,
          external_id: "500",
          login: "gl-token-svc",
          person_id: tokenPerson.id,
        },
        {
          system_id: glSysId,
          external_id: "501",
          login: "gl.admin",
          person_id: adminPerson.id,
        },
        {
          system_id: glSysId,
          external_id: "502",
          login: "gl.regular",
          person_id: regularPerson.id,
        },
      ])
      .execute();

    await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: glSysId,
        code: "gl-core",
        name: "Platform Core",
        external_ref: JSON.stringify({ object: "group:platform/core", level: "developer" }),
        reconcile_mode: "enforce",
      })
      .execute();

    const glConnector = createGitLabConnector({
      connection: { baseUrl: glUrl },
      secrets: { tokenEnv: stub.state.token },
    });
    const workerBoss = createWorkerBoss(tdb.appUrl, {
      cronMonitorIntervalSeconds: 1,
      cronWorkerIntervalSeconds: 1,
    });
    const worker = createWorker({
      config: glConfig,
      db: tdb.appDb,
      clock,
      boss: workerBoss,
      resolveConnector: (): Connector => glConnector,
      port: 0,
      hostname: "127.0.0.1",
      pollingIntervalSeconds: 0.5,
      schedules: [],
    });

    await worker.start();
    try {
      const refresh = await requestSystemRefresh(tdb.appDb, apiBoss, adminActor, "gitlab-enf");
      expect((await waitForTask(tdb, refresh.taskId)).status).toBe("done");

      // Both regular and administrator memberships are removed; the token stays.
      await waitUntil(
        async () =>
          !stub.state.groupMembers.get("platform/core")?.has(502) &&
          !stub.state.groupMembers.get("platform/core")?.has(501),
      );
      expect(stub.state.groupMembers.get("platform/core")?.has(500)).toBe(true);
      expect(stub.state.groupMembers.get("platform/core")?.has(501)).toBe(false);
      expect(await tdb.appDb.selectFrom("drift_event").select("id").execute()).toHaveLength(2);

      // disable_account also refuses dopusk admins and the GitLab token account without protectedAccounts.
      const [disableAdminTask, disableTokenTask] = await tdb.appDb
        .transaction()
        .execute(async (trx) => [
          await enqueueOutboxTask(trx, apiBoss, {
            operation: "disable_account",
            personId: adminPerson.id,
            systemId: glSysId,
          }),
          await enqueueOutboxTask(trx, apiBoss, {
            operation: "disable_account",
            personId: tokenPerson.id,
            systemId: glSysId,
          }),
        ]);
      const adminDisabled = await waitForTask(tdb, Number(disableAdminTask.id));
      const tokenDisabled = await waitForTask(tdb, Number(disableTokenTask.id));
      expect(adminDisabled.status).toBe("failed");
      expect(tokenDisabled.status).toBe("failed");
      expect(stub.state.users.get(500)?.state).toBe("active");
      expect(stub.state.users.get(501)?.state).toBe("active");
    } finally {
      await worker.stop();
      stub.stop();
      await resetDynamicState();
      await tdb.ownerDb.deleteFrom("target_system").where("id", "=", glSysId).execute();
    }
  }, 60_000);

  it("resolve_drift allows dopusk admins and refuses GitLab token account (via GET /user even without snapshot marker) without protectedAccounts", async () => {
    await resetDynamicState();

    const tokenUser = {
      id: 600,
      username: "gl-token-direct",
      name: "GitLab Token Direct",
      state: "active" as const,
      email: "gl-token-direct@example.com",
      identities: [],
    };
    const stub = createGitLabStub({
      token: "glpat-resolve-drift-test",
      tokenUser,
      users: [
        tokenUser,
        {
          id: 601,
          username: "gl.admin.direct",
          name: "Direct Admin",
          state: "active",
          email: "gl.admin.direct@example.com",
          identities: [],
        },
      ],
      groupMembers: {
        "platform/core": [
          { userId: 600, level: 50, expiresAt: null },
          { userId: 601, level: 40, expiresAt: null },
        ],
      },
    });

    const glUrl = stub.url;
    const glConfig = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "gitlab-direct",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        GL_DIRECT_TOKEN: stub.state.token,
      },
      {
        profile: "worker",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          "  identitySystem: gitlab-direct",
          "systems:",
          "  - code: gitlab-direct",
          "    name: GitLab Direct",
          "    type: gitlab",
          "    reconcileCeiling: enforce",
          "    connection:",
          `      baseUrl: ${glUrl}`,
          "      scope:",
          "        groups:",
          "          - platform/core",
          "    secrets:",
          "      tokenEnv: GL_DIRECT_TOKEN",
          "outbox:",
          "  retryLimit: 0",
          "  retryDelay: 1s",
          "  retryDelayMax: 1s",
          "",
        ].join("\n"),
      },
    );

    const glSysId = (
      await tdb.ownerDb
        .insertInto("target_system")
        .values({
          code: "gitlab-direct",
          name: "GitLab Direct",
          connector_type: "gitlab",
          mark: 4,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    const adminPerson = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "gl.admin.direct",
        full_name: "Direct Admin",
        email: "gl.admin.direct@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .insertInto("auth_user")
      .values({
        id: "enf-auth-admin-direct",
        name: "Direct Admin",
        email: "gl.admin.direct@example.com",
        role: "admin",
        person_id: adminPerson.id,
        locale: "en",
      })
      .execute();

    const [tokenExt, adminExt] = await tdb.ownerDb
      .insertInto("external_account")
      .values([
        {
          system_id: glSysId,
          external_id: "600",
          login: "gl-token-direct",
          person_id: null,
        },
        {
          system_id: glSysId,
          external_id: "601",
          login: "gl.admin.direct",
          person_id: adminPerson.id,
        },
      ])
      .returning("id")
      .execute();
    if (!tokenExt || !adminExt) {
      throw new Error("Expected external accounts");
    }

    const ent = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: glSysId,
        code: "gl-direct-core",
        name: "Platform Core",
        external_ref: JSON.stringify({ object: "group:platform/core", level: "developer" }),
        reconcile_mode: "enforce",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const run = await tdb.ownerDb
      .insertInto("reconcile_run")
      .values({ system_id: glSysId, ceiling: "enforce", status: "done" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const [tokenDrift, adminDrift] = await tdb.ownerDb
      .insertInto("drift_event")
      .values([
        {
          run_id: run.id,
          entitlement_id: ent.id,
          kind: "extra",
          external_account_id: tokenExt.id,
          details: "{}",
        },
        {
          run_id: run.id,
          entitlement_id: ent.id,
          kind: "extra",
          external_account_id: adminExt.id,
          details: "{}",
        },
      ])
      .returning("id")
      .execute();
    if (!tokenDrift || !adminDrift) {
      throw new Error("Expected drift events");
    }

    const glConnector = createGitLabConnector({
      connection: { baseUrl: glUrl },
      secrets: { tokenEnv: stub.state.token },
    });
    const workerBoss = createWorkerBoss(tdb.appUrl, {
      cronMonitorIntervalSeconds: 1,
      cronWorkerIntervalSeconds: 1,
    });
    const worker = createWorker({
      config: glConfig,
      db: tdb.appDb,
      clock,
      boss: workerBoss,
      resolveConnector: (): Connector => glConnector,
      port: 0,
      hostname: "127.0.0.1",
      pollingIntervalSeconds: 0.5,
      schedules: [],
    });

    await worker.start();
    try {
      const [tokenTask, adminTask] = await tdb.appDb.transaction().execute(async (trx) => [
        await enqueueOutboxTask(trx, apiBoss, {
          operation: "resolve_drift",
          driftEventId: tokenDrift.id,
        }),
        await enqueueOutboxTask(trx, apiBoss, {
          operation: "resolve_drift",
          driftEventId: adminDrift.id,
        }),
      ]);

      const tokenRes = await waitForTask(tdb, Number(tokenTask.id));
      const adminRes = await waitForTask(tdb, Number(adminTask.id));
      expect(tokenRes.status).toBe("failed");
      expect(adminRes.status).toBe("done");
      expect(stub.state.groupMembers.get("platform/core")?.has(600)).toBe(true);
      expect(stub.state.groupMembers.get("platform/core")?.has(601)).toBe(false);
      expect(stub.requests.some((req) => req.method === "DELETE")).toBe(true);
    } finally {
      await worker.stop();
      stub.stop();
      await resetDynamicState();
      await tdb.ownerDb.deleteFrom("target_system").where("id", "=", glSysId).execute();
    }
  }, 60_000);

  it("resolve_drift fails closed when GET /user returns 404 or 500 and still protects token account after recovery", async () => {
    await resetDynamicState();

    const tokenUser = {
      id: 610,
      username: "gl-token-fault",
      name: "GitLab Token Fault",
      state: "active" as const,
      email: "gl-token-fault@example.com",
      identities: [],
    };
    const stub = createGitLabStub({
      token: "glpat-resolve-fault-test",
      tokenUser,
      users: [tokenUser],
      groupMembers: {
        "platform/core": [{ userId: 610, level: 50, expiresAt: null }],
      },
    });

    const glConfig = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "gitlab-fault",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        GL_FAULT_TOKEN: stub.state.token,
      },
      {
        profile: "worker",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          "  identitySystem: gitlab-fault",
          "systems:",
          "  - code: gitlab-fault",
          "    name: GitLab Fault",
          "    type: gitlab",
          "    reconcileCeiling: enforce",
          "    connection:",
          `      baseUrl: ${stub.url}`,
          "      scope:",
          "        groups:",
          "          - platform/core",
          "    secrets:",
          "      tokenEnv: GL_FAULT_TOKEN",
          "outbox:",
          "  retryLimit: 0",
          "  retryDelay: 1s",
          "  retryDelayMax: 1s",
          "",
        ].join("\n"),
      },
    );

    const glSysId = (
      await tdb.ownerDb
        .insertInto("target_system")
        .values({
          code: "gitlab-fault",
          name: "GitLab Fault",
          connector_type: "gitlab",
          mark: 5,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    const tokenExt = await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: glSysId,
        external_id: "610",
        login: "gl-token-fault",
        person_id: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const ent = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: glSysId,
        code: "gl-fault-core",
        name: "Platform Core",
        external_ref: JSON.stringify({ object: "group:platform/core", level: "developer" }),
        reconcile_mode: "enforce",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const run = await tdb.ownerDb
      .insertInto("reconcile_run")
      .values({ system_id: glSysId, ceiling: "enforce", status: "done" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const tokenDrift = await tdb.ownerDb
      .insertInto("drift_event")
      .values({
        run_id: run.id,
        entitlement_id: ent.id,
        kind: "extra",
        external_account_id: tokenExt.id,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const glConnector = createGitLabConnector({
      connection: { baseUrl: stub.url },
      secrets: { tokenEnv: stub.state.token },
    });
    const workerBoss = createWorkerBoss(tdb.appUrl, {
      cronMonitorIntervalSeconds: 1,
      cronWorkerIntervalSeconds: 1,
    });
    const worker = createWorker({
      config: glConfig,
      db: tdb.appDb,
      clock,
      boss: workerBoss,
      resolveConnector: (): Connector => glConnector,
      port: 0,
      hostname: "127.0.0.1",
      pollingIntervalSeconds: 0.5,
      schedules: [],
    });

    await worker.start();
    try {
      // 404 on GET /user fails resolve_drift closed without DELETE or cache poisoning.
      stub.queueFault({ method: "GET", pathPrefix: "/api/v4/user", status: 404 });
      const task404 = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "resolve_drift",
          driftEventId: tokenDrift.id,
          retryLimit: 0,
        }),
      );
      const res404 = await waitForTask(tdb, Number(task404.id));
      expect(res404.status).toBe("failed");
      expect(stub.state.groupMembers.get("platform/core")?.has(610)).toBe(true);
      expect(stub.requests.some((req) => req.method === "DELETE")).toBe(false);

      // 500 on GET /user also fails closed without DELETE.
      stub.queueFault({ method: "GET", pathPrefix: "/api/v4/user", status: 500 });
      const task500 = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "resolve_drift",
          driftEventId: tokenDrift.id,
          retryLimit: 0,
        }),
      );
      const res500 = await waitForTask(tdb, Number(task500.id));
      expect(res500.status).toBe("failed");
      expect(stub.state.groupMembers.get("platform/core")?.has(610)).toBe(true);
      expect(stub.requests.some((req) => req.method === "DELETE")).toBe(false);

      // After GET /user recovers to 200, resolve_drift refuses protected_account (no poisoned cache).
      const taskRecovered = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "resolve_drift",
          driftEventId: tokenDrift.id,
          requestedBy: adminActor.personId,
          retryLimit: 0,
        }),
      );
      const resRecovered = await waitForTask(tdb, Number(taskRecovered.id));
      expect(resRecovered.status).toBe("failed");
      expect(resRecovered.last_error).toContain("protected");
      expect(stub.state.groupMembers.get("platform/core")?.has(610)).toBe(true);
      expect(stub.requests.some((req) => req.method === "DELETE")).toBe(false);
    } finally {
      await worker.stop();
      stub.stop();
      await resetDynamicState();
      await tdb.ownerDb.deleteFrom("target_system").where("id", "=", glSysId).execute();
    }
  }, 60_000);

  it("allows disable_account and reconcile enforcement for an offboarded second admin while preserving active admin account protection", async () => {
    await resetDynamicState();

    const tokenUser = {
      id: 700,
      username: "gl-token-offboard",
      name: "GitLab Token Offboard",
      state: "active" as const,
      email: "gl-token-offboard@example.com",
      identities: [],
    };
    const stub = createGitLabStub({
      token: "glpat-offboard-admin-test",
      tokenUser,
      users: [
        tokenUser,
        {
          id: 701,
          username: "gl.admin1",
          name: "Primary Admin",
          state: "active",
          email: "gl.admin1@example.com",
          identities: [],
        },
        {
          id: 702,
          username: "gl.admin2",
          name: "Second Admin",
          state: "active",
          email: "gl.admin2@example.com",
          identities: [],
        },
      ],
      groupMembers: {
        "platform/core": [
          { userId: 700, level: 50, expiresAt: null },
          { userId: 701, level: 40, expiresAt: null },
          { userId: 702, level: 40, expiresAt: null },
        ],
      },
    });

    const glConfig = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "gitlab-offb",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        GL_OFFB_TOKEN: stub.state.token,
      },
      {
        profile: "worker",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          "  identitySystem: gitlab-offb",
          "systems:",
          "  - code: gitlab-offb",
          "    name: GitLab Offboard",
          "    type: gitlab",
          "    reconcileCeiling: enforce",
          "    connection:",
          `      baseUrl: ${stub.url}`,
          "      scope:",
          "        groups:",
          "          - platform/core",
          "    secrets:",
          "      tokenEnv: GL_OFFB_TOKEN",
          "outbox:",
          "  retryLimit: 0",
          "  retryDelay: 1s",
          "  retryDelayMax: 1s",
          "",
        ].join("\n"),
      },
    );

    const glSysId = (
      await tdb.ownerDb
        .insertInto("target_system")
        .values({
          code: "gitlab-offb",
          name: "GitLab Offboard",
          connector_type: "gitlab",
          mark: 6,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    const admin1Person = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "gl.admin1",
        full_name: "Primary Admin",
        email: "gl.admin1@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const admin2Person = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "gl.admin2",
        full_name: "Second Admin",
        email: "gl.admin2@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .insertInto("auth_user")
      .values([
        {
          id: "offb-auth-admin1",
          name: "Primary Admin",
          email: "gl.admin1@example.com",
          role: "admin",
          person_id: admin1Person.id,
          locale: "en",
        },
        {
          id: "offb-auth-admin2",
          name: "Second Admin",
          email: "gl.admin2@example.com",
          role: "admin",
          person_id: admin2Person.id,
          locale: "en",
        },
      ])
      .execute();

    await tdb.ownerDb
      .insertInto("external_account")
      .values([
        { system_id: glSysId, external_id: "701", login: "gl.admin1", person_id: admin1Person.id },
        { system_id: glSysId, external_id: "702", login: "gl.admin2", person_id: admin2Person.id },
      ])
      .execute();
    await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: glSysId,
        code: "gl-offb-core",
        name: "Platform Core",
        external_ref: JSON.stringify({ object: "group:platform/core", level: "developer" }),
        reconcile_mode: "enforce",
      })
      .execute();

    const admin1Actor: Actor = {
      kind: "user",
      userId: "offb-auth-admin1",
      personId: Number(admin1Person.id),
      login: "gl.admin1",
      role: "admin",
      locale: "en",
    };

    const glConnector = createGitLabConnector({
      connection: { baseUrl: stub.url },
      secrets: { tokenEnv: stub.state.token },
    });
    const workerBoss = createWorkerBoss(tdb.appUrl, {
      cronMonitorIntervalSeconds: 1,
      cronWorkerIntervalSeconds: 1,
    });
    const worker = createWorker({
      config: glConfig,
      db: tdb.appDb,
      clock,
      boss: workerBoss,
      resolveConnector: (): Connector => glConnector,
      port: 0,
      hostname: "127.0.0.1",
      pollingIntervalSeconds: 0.5,
      schedules: [],
    });

    await worker.start();
    try {
      const outbox = createOutbox({ boss: apiBoss });
      await offboardPerson(
        tdb.appDb,
        admin1Actor,
        Number(admin2Person.id),
        { justification: "Left company" },
        {
          clock,
          outbox,
          connectorSchemas: { "gitlab-offb": glConnector.describe() },
        },
      );

      // disable_account must succeed for the offboarded second admin even though auth_user.role remains "admin".
      const disableTaskRow = await tdb.appDb
        .selectFrom("outbox_task")
        .select("id")
        .where("operation", "=", "disable_account")
        .where("person_id", "=", admin2Person.id)
        .executeTakeFirstOrThrow();
      const disableRes = await waitForTask(tdb, Number(disableTaskRow.id));
      expect(disableRes.status).toBe("done");
      expect(stub.state.users.get(702)?.state).toBe("blocked");
      expect(stub.state.users.get(701)?.state).toBe("active");

      // Reconcile removes both administrator memberships while keeping the token protected.
      const refresh = await requestSystemRefresh(tdb.appDb, apiBoss, adminActor, "gitlab-offb");
      expect((await waitForTask(tdb, refresh.taskId)).status).toBe("done");
      await waitUntil(
        async () =>
          !stub.state.groupMembers.get("platform/core")?.has(702) &&
          !stub.state.groupMembers.get("platform/core")?.has(701),
      );
      expect(stub.state.groupMembers.get("platform/core")?.has(700)).toBe(true);
      expect(stub.state.groupMembers.get("platform/core")?.has(701)).toBe(false);
    } finally {
      await worker.stop();
      stub.stop();
      await resetDynamicState();
      await tdb.ownerDb.deleteFrom("target_system").where("id", "=", glSysId).execute();
    }
  }, 60_000);

  it("resolve_drift refuses connection.import.excludeAccounts as protected_account and enforce reconcile skips them while closing old drift", async () => {
    await resetDynamicState();

    const exclByLogin = await createPersonAndAccount(enforceSysId, "excl.login", "ex-1", false);
    const exclById = await createPersonAndAccount(enforceSysId, "other.login", "ex-id-2", false);
    await createPersonAndAccount(enforceSysId, "reg.user", "reg-1", false);

    const entId = (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: enforceSysId,
          code: "excl-ent",
          name: "Excluded Ent",
          external_ref: JSON.stringify({ object: "/excl" }),
          reconcile_mode: "enforce",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const run = await tdb.ownerDb
      .insertInto("reconcile_run")
      .values({ system_id: enforceSysId, ceiling: "enforce", status: "done" })
      .returning("id")
      .executeTakeFirstOrThrow();

    const [exclLoginDrift, exclIdDrift] = await tdb.ownerDb
      .insertInto("drift_event")
      .values([
        {
          run_id: run.id,
          entitlement_id: entId,
          kind: "extra",
          external_account_id: exclByLogin.accountId,
          details: "{}",
        },
        {
          run_id: run.id,
          entitlement_id: entId,
          kind: "extra",
          external_account_id: exclById.accountId,
          details: "{}",
        },
      ])
      .returning("id")
      .execute();
    if (!exclLoginDrift || !exclIdDrift) {
      throw new Error("Expected drift events");
    }

    const baseConfig = buildConfig(tdb.appUrl);
    const exclConfig: AppConfig = {
      ...baseConfig,
      systems: baseConfig.systems.map((sys) =>
        sys.code === "fake-enforce"
          ? {
              ...sys,
              connection: {
                ...sys.connection,
                import: { excludeAccounts: ["  Excl.Login ", "EX-ID-2"] },
              },
            }
          : sys,
      ),
    };

    const conn = new EnforceConnector({
      accounts: [
        { externalId: "ex-1", login: "excl.login" },
        { externalId: "ex-id-2", login: "other.login" },
        { externalId: "reg-1", login: "reg.user" },
      ],
      groups: { "/excl": "Excl" },
      members: { "/excl": ["ex-1", "ex-id-2", "reg-1"] },
    });

    const worker = await startTestWorker(exclConfig, {
      "fake-enforce": conn,
      "fake-observe": new EnforceConnector({}),
    });

    try {
      const [loginTask, idTask] = await tdb.appDb.transaction().execute(async (trx) => [
        await enqueueOutboxTask(trx, apiBoss, {
          operation: "resolve_drift",
          driftEventId: exclLoginDrift.id,
          requestedBy: adminActor.personId,
        }),
        await enqueueOutboxTask(trx, apiBoss, {
          operation: "resolve_drift",
          driftEventId: exclIdDrift.id,
          requestedBy: adminActor.personId,
        }),
      ]);

      const loginRes = await waitForTask(tdb, Number(loginTask.id));
      const idRes = await waitForTask(tdb, Number(idTask.id));
      expect(loginRes.status).toBe("failed");
      expect(idRes.status).toBe("failed");
      expect(loginRes.last_error).toContain("protected");
      expect(idRes.last_error).toContain("protected");
      expect(conn.revokedCalls).toHaveLength(0);
      expect(conn.memberships.get("/excl")?.has("ex-1")).toBe(true);
      expect(conn.memberships.get("/excl")?.has("ex-id-2")).toBe(true);

      await waitUntil(async () => {
        const rows = await tdb.appDb
          .selectFrom("drift_event")
          .select(["id", "resolved_at", "last_error"])
          .where("id", "in", [exclLoginDrift.id, exclIdDrift.id])
          .execute();
        return (
          rows.length === 2 &&
          rows.every((d) => d.resolved_at === null && d.last_error === "protected_account")
        );
      });

      // Next enforce reconcile closes old drift as disappeared and revokes only reg-1.
      const refresh = await requestSystemRefresh(tdb.appDb, apiBoss, adminActor, "fake-enforce");
      expect((await waitForTask(tdb, refresh.taskId)).status).toBe("done");
      await waitUntil(async () => !conn.memberships.get("/excl")?.has("reg-1"));

      expect(conn.memberships.get("/excl")?.has("ex-1")).toBe(true);
      expect(conn.memberships.get("/excl")?.has("ex-id-2")).toBe(true);
      expect(conn.revokedCalls).toEqual([{ externalId: "reg-1", object: "/excl" }]);

      const closedDrifts = await tdb.appDb
        .selectFrom("drift_event")
        .select(["id", "resolution", "resolved_at", "last_error"])
        .where("id", "in", [exclLoginDrift.id, exclIdDrift.id])
        .execute();
      expect(closedDrifts).toHaveLength(2);
      expect(
        closedDrifts.every(
          (d) => d.resolution === "disappeared" && d.resolved_at !== null && d.last_error === null,
        ),
      ).toBe(true);
    } finally {
      await worker.stop();
    }
  }, 60_000);

  it("resolve_drift does not treat a connection.import.excludeAccounts entry as a snapshot email match", async () => {
    await resetDynamicState();

    const entry = "excl.mailbox@example.com";
    const holder = await createPersonAndAccount(enforceSysId, "mail.holder", "em-1", false);
    const entId = (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: enforceSysId,
          code: "excl-mail-ent",
          name: "Excluded Mail Ent",
          external_ref: JSON.stringify({ object: "/excl-mail" }),
          reconcile_mode: "enforce",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    await tdb.ownerDb
      .insertInto("external_object")
      .values({
        system_id: enforceSysId,
        kind: "account",
        external_id: "em-1",
        name: "mail.holder",
        attrs: JSON.stringify({ email: entry }),
        seen_at: clock.now(),
      })
      .execute();
    const run = await tdb.ownerDb
      .insertInto("reconcile_run")
      .values({ system_id: enforceSysId, ceiling: "enforce", status: "done" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const drift = await tdb.ownerDb
      .insertInto("drift_event")
      .values({
        run_id: run.id,
        entitlement_id: entId,
        kind: "extra",
        external_account_id: holder.accountId,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const baseConfig = buildConfig(tdb.appUrl);
    const mailConfig: AppConfig = {
      ...baseConfig,
      systems: baseConfig.systems.map((sys) =>
        sys.code === "fake-enforce"
          ? { ...sys, connection: { ...sys.connection, import: { excludeAccounts: [entry] } } }
          : sys,
      ),
    };
    const conn = new EnforceConnector({
      accounts: [{ externalId: "em-1", login: "mail.holder" }],
      groups: { "/excl-mail": "Excl Mail" },
      members: { "/excl-mail": ["em-1"] },
    });

    const worker = await startTestWorker(mailConfig, {
      "fake-enforce": conn,
      "fake-observe": new EnforceConnector({}),
    });
    try {
      const task = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "resolve_drift",
          driftEventId: drift.id,
          requestedBy: adminActor.personId,
        }),
      );
      expect((await waitForTask(tdb, Number(task.id))).status).toBe("done");
      expect(conn.revokedCalls).toEqual([{ externalId: "em-1", object: "/excl-mail" }]);
    } finally {
      await worker.stop();
    }
  }, 60_000);

  it("resolve_drift refuses accounts marked bot or tokenAccount in the snapshot without calling revoke", async () => {
    await resetDynamicState();

    const entId = (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: enforceSysId,
          code: "snap-prot-ent",
          name: "Snapshot Protected Ent",
          external_ref: JSON.stringify({ object: "/snap-prot" }),
          reconcile_mode: "observe",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    const run = await tdb.ownerDb
      .insertInto("reconcile_run")
      .values({ system_id: enforceSysId, ceiling: "observe", status: "done" })
      .returning("id")
      .executeTakeFirstOrThrow();

    const botAcc = await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: enforceSysId,
        external_id: "snap-bot-1",
        login: "project.bot",
        person_id: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const tokenAcc = await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: enforceSysId,
        external_id: "snap-tok-1",
        login: "connector.token",
        person_id: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await tdb.ownerDb
      .insertInto("external_object")
      .values([
        {
          system_id: enforceSysId,
          kind: "account",
          parent_external_id: "",
          external_id: "snap-bot-1",
          name: "project.bot",
          attrs: JSON.stringify({ bot: true, enabled: true }),
          seen_at: clock.now(),
        },
        {
          system_id: enforceSysId,
          kind: "account",
          parent_external_id: "",
          external_id: "snap-tok-1",
          name: "connector.token",
          attrs: JSON.stringify({ tokenAccount: true, enabled: true }),
          seen_at: clock.now(),
        },
      ])
      .execute();

    const botDrift = await tdb.ownerDb
      .insertInto("drift_event")
      .values({
        run_id: run.id,
        entitlement_id: entId,
        kind: "extra",
        external_account_id: botAcc.id,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const tokenDrift = await tdb.ownerDb
      .insertInto("drift_event")
      .values({
        run_id: run.id,
        entitlement_id: entId,
        kind: "extra",
        external_account_id: tokenAcc.id,
        details: "{}",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const conn = new EnforceConnector({
      accounts: [
        { externalId: "snap-bot-1", login: "project.bot" },
        { externalId: "snap-tok-1", login: "connector.token" },
      ],
      groups: { "/snap-prot": "Snapshot Protected" },
      members: { "/snap-prot": ["snap-bot-1", "snap-tok-1"] },
    });

    const worker = await startTestWorker(buildConfig(tdb.appUrl), {
      "fake-enforce": conn,
      "fake-observe": new EnforceConnector({}),
    });

    try {
      const [botTask, tokenTask] = await tdb.appDb.transaction().execute(async (trx) => [
        await enqueueOutboxTask(trx, apiBoss, {
          operation: "resolve_drift",
          driftEventId: botDrift.id,
          requestedBy: adminActor.personId,
        }),
        await enqueueOutboxTask(trx, apiBoss, {
          operation: "resolve_drift",
          driftEventId: tokenDrift.id,
          requestedBy: adminActor.personId,
        }),
      ]);

      const botRes = await waitForTask(tdb, Number(botTask.id));
      const tokenRes = await waitForTask(tdb, Number(tokenTask.id));
      expect(botRes.status).toBe("failed");
      expect(tokenRes.status).toBe("failed");
      expect(botRes.last_error).toContain("protected");
      expect(tokenRes.last_error).toContain("protected");
      expect(conn.revokedCalls).toHaveLength(0);
      expect(conn.memberships.get("/snap-prot")?.has("snap-bot-1")).toBe(true);
      expect(conn.memberships.get("/snap-prot")?.has("snap-tok-1")).toBe(true);

      await waitUntil(async () => {
        const rows = await tdb.appDb
          .selectFrom("drift_event")
          .select(["id", "resolved_at", "last_error"])
          .where("id", "in", [botDrift.id, tokenDrift.id])
          .execute();
        return (
          rows.length === 2 &&
          rows.every((row) => row.resolved_at === null && row.last_error === "protected_account")
        );
      });
    } finally {
      await worker.stop();
    }
  }, 60_000);

  it("resolve_drift enforces kind=direct_role, handles retries and unmanaged_access, skips observe automatic runs, and refuses protected/admin/ignored accounts", async () => {
    class DirectRoleEnforceStub extends EnforceConnector {
      readonly directRolesByUser = new Map<string, Set<string>>();
      readonly removeDirectRoleCalls: Array<{
        externalId: string;
        roleKeys: readonly string[];
      }> = [];
      nextRemaining: DirectRoleRemovalRemaining[] = [];
      nextHasRetryable = false;

      async removeDirectRoles(
        account: ConnectorAccount,
        roleKeys: readonly string[],
      ): Promise<TargetedDirectRoleRemovalResult> {
        this.removeDirectRoleCalls.push({ externalId: account.externalId, roleKeys });
        if (this.nextRemaining.length > 0) {
          const remaining = [...this.nextRemaining];
          const hasRetry = this.nextHasRetryable;
          this.nextRemaining = [];
          this.nextHasRetryable = false;
          return {
            result: "already",
            removedDirectRoles: [],
            remainingDirectRoles: remaining,
            hasRetryableFailure: hasRetry,
          };
        }
        const current = this.directRolesByUser.get(account.externalId) ?? new Set<string>();
        const removed: string[] = [];
        for (const key of roleKeys) {
          if (current.delete(key)) {
            removed.push(key);
          }
        }
        return {
          result: removed.length > 0 ? "changed" : "already",
          removedDirectRoles: removed.sort(),
          remainingDirectRoles: [],
          hasRetryableFailure: false,
        };
      }
    }

    const kcYaml = [
      "app:",
      "  baseUrl: https://dopusk.example.com",
      "auth:",
      "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
      "  identitySystem: kc-enforce",
      "systems:",
      "  - code: kc-enforce",
      "    name: KC Enforce",
      "    type: keycloak",
      "    reconcileCeiling: enforce",
      "    connection:",
      "      baseUrl: https://idp.example.com",
      "      realm: main",
      "      clientId: dopusk-service",
      "      protectedAccounts: [kc.cfg.prot]",
      "      import:",
      "        excludeAccounts: [kc.excluded]",
      "    secrets:",
      "      clientSecret: KC_CLIENT_SECRET",
      "  - code: kc-observe",
      "    name: KC Observe",
      "    type: keycloak",
      "    reconcileCeiling: observe",
      "    connection:",
      "      baseUrl: https://idp.example.com",
      "      realm: obs",
      "      clientId: dopusk-service",
      "    secrets:",
      "      clientSecret: KC_CLIENT_SECRET",
      "  - code: kc-ignore",
      "    name: KC Ignore",
      "    type: keycloak",
      "    reconcileCeiling: enforce",
      "    connection:",
      "      baseUrl: https://idp.example.com",
      "      realm: ign",
      "      clientId: dopusk-service",
      "      directRoles:",
      "        mode: ignore",
      "    secrets:",
      "      clientSecret: KC_CLIENT_SECRET",
    ].join("\n");

    const kcConfig = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "kc-enforce",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        DOPUSK_OIDC_CLIENT_SECRET: "oidc-secret",
        KC_CLIENT_SECRET: "kc-secret",
      },
      { profile: "worker", yaml: kcYaml },
    );
    await syncTargetSystems(tdb.ownerDb, kcConfig.systems);
    const sysRows = await tdb.ownerDb
      .selectFrom("target_system")
      .select(["id", "code"])
      .where("code", "in", ["kc-enforce", "kc-observe", "kc-ignore"])
      .execute();
    const sysIdByCode = new Map(sysRows.map((row) => [row.code, row.id]));
    const getSysId = (code: string): string => {
      const id = sysIdByCode.get(code);
      if (!id) throw new Error(`Missing system ${code}`);
      return id;
    };
    const kcEnforceId = getSysId("kc-enforce");
    const kcObserveId = getSysId("kc-observe");
    const kcIgnoreId = getSysId("kc-ignore");

    const [enforceRun, observeRun, ignoreRun] = await Promise.all([
      tdb.ownerDb
        .insertInto("reconcile_run")
        .values({
          system_id: kcEnforceId,
          started_at: clock.now(),
          status: "done",
          ceiling: "enforce",
        })
        .returning("id")
        .executeTakeFirstOrThrow(),
      tdb.ownerDb
        .insertInto("reconcile_run")
        .values({
          system_id: kcObserveId,
          started_at: clock.now(),
          status: "done",
          ceiling: "observe",
        })
        .returning("id")
        .executeTakeFirstOrThrow(),
      tdb.ownerDb
        .insertInto("reconcile_run")
        .values({
          system_id: kcIgnoreId,
          started_at: clock.now(),
          status: "done",
          ceiling: "enforce",
        })
        .returning("id")
        .executeTakeFirstOrThrow(),
    ]);

    const alice = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "kc.alice",
        full_name: "KC Alice",
        email: "kc.alice@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const activeAdminPerson = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "kc.panel.admin",
        full_name: "KC Panel Admin",
        email: "admin@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .insertInto("auth_user")
      .values({
        id: "kc-panel-admin-auth",
        name: "KC Panel Admin",
        email: "admin@example.com",
        role: "admin",
        person_id: activeAdminPerson.id,
        locale: "en",
      })
      .execute();

    const seedDirectRoleDrift = async (input: {
      systemId: string;
      runId: string;
      externalId: string;
      login: string;
      personId: string | null;
      roles: string[];
      snapshotAttrs?: Record<string, unknown>;
    }) => {
      const acc = await tdb.ownerDb
        .insertInto("external_account")
        .values({
          system_id: input.systemId,
          external_id: input.externalId,
          login: input.login,
          person_id: input.personId,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      if (input.snapshotAttrs) {
        await tdb.ownerDb
          .insertInto("external_object")
          .values({
            system_id: input.systemId,
            kind: "account",
            parent_external_id: "",
            external_id: input.externalId,
            name: input.login,
            attrs: JSON.stringify(input.snapshotAttrs),
            seen_at: clock.now(),
          })
          .execute();
      }
      const drift = await tdb.ownerDb
        .insertInto("drift_event")
        .values({
          run_id: input.runId,
          entitlement_id: null,
          kind: "direct_role",
          external_account_id: acc.id,
          details: JSON.stringify({
            directRoles: input.roles,
            catalogRoles: input.roles,
          }),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return { accountId: acc.id, driftId: drift.id };
    };

    await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: kcEnforceId,
        code: "kc-enforce-roles",
        name: "KC Enforce Roles",
        external_ref: JSON.stringify({
          object: "/kc-enforce-roles",
          realmRoles: ["app-viewer", "ops-bundle"],
        }),
        reconcile_mode: "enforce",
      })
      .execute();

    const aliceDrift = await seedDirectRoleDrift({
      systemId: kcEnforceId,
      runId: enforceRun.id,
      externalId: "u-kc-alice",
      login: "kc.alice",
      personId: alice.id,
      roles: ["realm:app-viewer", "realm:ops-bundle"],
      snapshotAttrs: { email: "kc.alice@example.com", enabled: true },
    });
    const permDrift = await seedDirectRoleDrift({
      systemId: kcEnforceId,
      runId: enforceRun.id,
      externalId: "u-kc-perm",
      login: "kc.perm",
      personId: null,
      roles: ["realm:app-viewer"],
    });
    const protDrift = await seedDirectRoleDrift({
      systemId: kcEnforceId,
      runId: enforceRun.id,
      externalId: "u-kc-prot",
      login: "kc.cfg.prot",
      personId: null,
      roles: ["realm:app-viewer"],
    });
    const exclDrift = await seedDirectRoleDrift({
      systemId: kcEnforceId,
      runId: enforceRun.id,
      externalId: "u-kc-excl",
      login: "kc.excluded",
      personId: null,
      roles: ["realm:app-viewer"],
    });
    const adminEmailDrift = await seedDirectRoleDrift({
      systemId: kcEnforceId,
      runId: enforceRun.id,
      externalId: "u-kc-admin-email",
      login: "kc.admin.alias",
      personId: null,
      roles: ["realm:app-viewer"],
      snapshotAttrs: { email: "ADMIN@EXAMPLE.COM", enabled: true },
    });
    const observeDrift = await seedDirectRoleDrift({
      systemId: kcObserveId,
      runId: observeRun.id,
      externalId: "u-kc-obs",
      login: "kc.obs",
      personId: null,
      roles: ["realm:app-viewer"],
    });
    const ignoreDrift = await seedDirectRoleDrift({
      systemId: kcIgnoreId,
      runId: ignoreRun.id,
      externalId: "u-kc-ign",
      login: "kc.ign",
      personId: null,
      roles: ["realm:app-viewer"],
    });

    const kcStub = new DirectRoleEnforceStub({});
    kcStub.directRolesByUser.set(
      "u-kc-alice",
      new Set(["realm:app-viewer", "realm:ops-bundle", "realm:non-catalog"]),
    );
    kcStub.directRolesByUser.set("u-kc-obs", new Set(["realm:app-viewer"]));

    // 1. Retryable failure on first attempt, then full removal on retry.
    kcStub.nextRemaining = [{ role: "realm:app-viewer", reason: "system_unavailable" }];
    kcStub.nextHasRetryable = true;

    const worker = await startTestWorker(kcConfig, {
      "kc-enforce": kcStub,
      "kc-observe": kcStub,
      "kc-ignore": kcStub,
    });

    try {
      const aliceTask = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "resolve_drift",
          driftEventId: aliceDrift.driftId,
          requestedBy: null,
          retryLimit: 3,
          retryDelaySeconds: 1,
        }),
      );
      const aliceDone = await waitForTask(tdb, Number(aliceTask.id), 25_000);
      expect(aliceDone.status).toBe("done");
      expect(aliceDone.attempts).toBeGreaterThanOrEqual(2);
      expect(kcStub.directRolesByUser.get("u-kc-alice")).toEqual(new Set(["realm:non-catalog"]));

      const aliceDriftRow = await tdb.appDb
        .selectFrom("drift_event")
        .select(["resolved_at", "resolution", "last_error"])
        .where("id", "=", aliceDrift.driftId)
        .executeTakeFirstOrThrow();
      expect(aliceDriftRow).toMatchObject({
        resolution: "enforced",
        last_error: null,
      });
      expect(aliceDriftRow.resolved_at).not.toBeNull();

      const resolvedAudit = await tdb.appDb
        .selectFrom("audit_event")
        .select("details")
        .where("action", "=", AUDIT_ACTION.DRIFT_RESOLVED)
        .where("object_id", "=", aliceDrift.driftId)
        .executeTakeFirstOrThrow();
      expect(resolvedAudit.details).toMatchObject({
        reason: "reconcile_enforced",
        kind: "direct_role",
        result: "changed",
        removedDirectRoles: ["realm:app-viewer", "realm:ops-bundle"],
      });

      const connOpAudit = await tdb.appDb
        .selectFrom("audit_event")
        .select("details")
        .where("action", "=", AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP)
        .where("object_id", "=", aliceDrift.accountId)
        .executeTakeFirstOrThrow();
      expect(connOpAudit.details).toMatchObject({
        operation: "resolve_drift",
        kind: "direct_role",
        result: "changed",
        removedDirectRoles: ["realm:app-viewer", "realm:ops-bundle"],
      });

      // 2. Permanent unmanaged_access sets last_error without resolving.
      kcStub.nextRemaining = [{ role: "realm:app-viewer", reason: "unmanaged_access" }];
      kcStub.nextHasRetryable = false;
      const permTask = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "resolve_drift",
          driftEventId: permDrift.driftId,
          requestedBy: adminActor.personId,
        }),
      );
      const permRes = await waitForTask(tdb, Number(permTask.id));
      expect(permRes.status).toBe("failed");
      await waitUntil(async () => {
        const row = await tdb.appDb
          .selectFrom("drift_event")
          .select(["resolved_at", "last_error"])
          .where("id", "=", permDrift.driftId)
          .executeTakeFirstOrThrow();
        return row.resolved_at === null && row.last_error === "unmanaged_access";
      });

      // 3. Protected / excluded / admin email fail closed without calling connector.
      const callsBeforeProtected = kcStub.removeDirectRoleCalls.length;
      const [protTask, exclTask, adminEmailTask] = await tdb.appDb
        .transaction()
        .execute(async (trx) => [
          await enqueueOutboxTask(trx, apiBoss, {
            operation: "resolve_drift",
            driftEventId: protDrift.driftId,
            requestedBy: adminActor.personId,
          }),
          await enqueueOutboxTask(trx, apiBoss, {
            operation: "resolve_drift",
            driftEventId: exclDrift.driftId,
            requestedBy: adminActor.personId,
          }),
          await enqueueOutboxTask(trx, apiBoss, {
            operation: "resolve_drift",
            driftEventId: adminEmailDrift.driftId,
            requestedBy: adminActor.personId,
          }),
        ]);
      for (const task of [protTask, exclTask, adminEmailTask]) {
        const res = await waitForTask(tdb, Number(task.id));
        expect(res.status).toBe("failed");
        expect(res.last_error).toContain("protected");
      }
      expect(kcStub.removeDirectRoleCalls.length).toBe(callsBeforeProtected);

      // 4. Observe system: automatic task skips with DRIFT_ENFORCE_SKIPPED, while manual runs.
      const autoObsTask = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "resolve_drift",
          driftEventId: observeDrift.driftId,
          requestedBy: null,
        }),
      );
      const autoObsRes = await waitForTask(tdb, Number(autoObsTask.id));
      expect(autoObsRes.status).toBe("done");
      expect(autoObsRes.result).toMatchObject({ status: "skipped", result: "noop" });

      const manualObsTask = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "resolve_drift",
          driftEventId: observeDrift.driftId,
          requestedBy: adminActor.personId,
        }),
      );
      const manualObsRes = await waitForTask(tdb, Number(manualObsTask.id));
      expect(manualObsRes.status).toBe("done");
      expect(manualObsRes.result).toMatchObject({
        status: "enforced",
        result: "changed",
        removedDirectRoles: ["realm:app-viewer"],
      });

      // 5. directRoles.mode = "ignore": automatic task skips cleanly without calling connector.
      const callsBeforeIgnore = kcStub.removeDirectRoleCalls.length;
      const ignTask = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "resolve_drift",
          driftEventId: ignoreDrift.driftId,
          requestedBy: null,
        }),
      );
      const ignRes = await waitForTask(tdb, Number(ignTask.id));
      expect(ignRes.status).toBe("done");
      expect(ignRes.result).toMatchObject({
        status: "skipped",
        reason: "direct_roles_ignored",
      });
      expect(kcStub.removeDirectRoleCalls.length).toBe(callsBeforeIgnore);
    } finally {
      await worker.stop();
    }
  }, 60_000);

  it("resolve_drift re-checks the mode of every entitlement carrying the roles before automatic direct_role removal and leaves manual enforce alone", async () => {
    class RecordingStub extends EnforceConnector {
      readonly removeCalls: Array<{ externalId: string; roleKeys: readonly string[] }> = [];

      async removeDirectRoles(
        account: ConnectorAccount,
        roleKeys: readonly string[],
      ): Promise<TargetedDirectRoleRemovalResult> {
        this.removeCalls.push({ externalId: account.externalId, roleKeys });
        return {
          result: "changed",
          removedDirectRoles: [...roleKeys],
          remainingDirectRoles: [],
          hasRetryableFailure: false,
        };
      }
    }

    const modeConfig = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "kc-mode",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        DOPUSK_OIDC_CLIENT_SECRET: "oidc-secret",
        KC_CLIENT_SECRET: "kc-secret",
      },
      {
        profile: "worker",
        yaml: [
          "app:",
          "  baseUrl: https://dopusk.example.com",
          "auth:",
          "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
          "  identitySystem: kc-mode",
          "systems:",
          "  - code: kc-mode",
          "    name: KC Mode",
          "    type: keycloak",
          "    reconcileCeiling: enforce",
          "    connection:",
          "      baseUrl: https://idp.example.com",
          "      realm: main",
          "      clientId: dopusk-service",
          "    secrets:",
          "      clientSecret: KC_CLIENT_SECRET",
        ].join("\n"),
      },
    );
    await syncTargetSystems(tdb.ownerDb, modeConfig.systems);
    const systemId = (
      await tdb.ownerDb
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "kc-mode")
        .executeTakeFirstOrThrow()
    ).id;
    const runId = (
      await tdb.ownerDb
        .insertInto("reconcile_run")
        .values({
          system_id: systemId,
          started_at: clock.now(),
          status: "done",
          ceiling: "enforce",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    const seedEntitlement = (
      code: string,
      role: string,
      reconcileMode: "off" | "observe" | "enforce",
      retiredAt: Date | null = null,
    ) =>
      tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: systemId,
          code,
          name: code,
          external_ref: JSON.stringify({ object: `/${code}`, realmRoles: [role] }),
          reconcile_mode: reconcileMode,
          retired_at: retiredAt,
        })
        .execute();
    const seedDrift = async (externalId: string, ...roles: string[]) => {
      const account = await tdb.ownerDb
        .insertInto("external_account")
        .values({
          system_id: systemId,
          external_id: externalId,
          login: externalId,
          person_id: null,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return (
        await tdb.ownerDb
          .insertInto("drift_event")
          .values({
            run_id: runId,
            entitlement_id: null,
            kind: "direct_role",
            external_account_id: account.id,
            details: JSON.stringify({
              directRoles: roles.map((role) => `realm:${role}`),
              catalogRoles: roles.map((role) => `realm:${role}`),
            }),
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
    };

    await seedEntitlement("ent-observe", "obs-role", "observe");
    await seedEntitlement("ent-off", "off-role", "off");
    await seedEntitlement("ent-mixed-enforce", "mixed-role", "enforce");
    await seedEntitlement("ent-mixed-observe", "mixed-role", "observe");
    await seedEntitlement("ent-enforce", "enf-role", "enforce");
    await seedEntitlement("ent-enforce-off", "enf-role", "off");
    // One drift item, two roles: the position of the second one is turned off or retired
    // after detection, so the item no longer rests on an enforce position alone.
    await seedEntitlement("ent-part-a", "part-a", "enforce");
    await seedEntitlement("ent-part-a-off", "part-a-off", "off");
    await seedEntitlement("ent-part-b", "part-b", "enforce");
    await seedEntitlement("ent-part-b-retired", "part-b-retired", "enforce", clock.now());
    const observeDriftId = await seedDrift("u-mode-obs", "obs-role");
    const offDriftId = await seedDrift("u-mode-off", "off-role");
    const mixedDriftId = await seedDrift("u-mode-mixed", "mixed-role");
    const partialOffDriftId = await seedDrift("u-mode-part-off", "part-a", "part-a-off");
    const partialRetiredDriftId = await seedDrift("u-mode-part-ret", "part-b", "part-b-retired");
    const enforceDriftId = await seedDrift("u-mode-enf", "enf-role");

    const stub = new RecordingStub({});
    const worker = await startTestWorker(modeConfig, { "kc-mode": stub });
    const runTask = async (driftEventId: string, requestedBy: number | null) => {
      const task = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "resolve_drift",
          driftEventId,
          requestedBy,
        }),
      );
      return waitForTask(tdb, Number(task.id));
    };

    try {
      for (const [driftId, effectiveMode] of [
        [observeDriftId, "observe"],
        [offDriftId, "off"],
        [mixedDriftId, "observe"],
        [partialOffDriftId, "off"],
        [partialRetiredDriftId, "off"],
      ] as const) {
        const skipped = await runTask(driftId, null);
        expect(skipped.status).toBe("done");
        expect(skipped.result).toMatchObject({
          status: "skipped",
          result: "noop",
          reason: "entitlement_mode",
        });
        const skipAudit = await tdb.appDb
          .selectFrom("audit_event")
          .select("details")
          .where("action", "=", AUDIT_ACTION.DRIFT_ENFORCE_SKIPPED)
          .where("object_id", "=", driftId)
          .executeTakeFirstOrThrow();
        expect(skipAudit.details).toMatchObject({
          kind: "direct_role",
          skipReason: "entitlement_mode",
          effectiveMode,
        });
        const row = await tdb.appDb
          .selectFrom("drift_event")
          .select("resolved_at")
          .where("id", "=", driftId)
          .executeTakeFirstOrThrow();
        expect(row.resolved_at).toBeNull();
      }
      expect(stub.removeCalls).toEqual([]);

      const manual = await runTask(observeDriftId, adminActor.personId);
      expect(manual.status).toBe("done");
      expect(manual.result).toMatchObject({
        status: "enforced",
        result: "changed",
        removedDirectRoles: ["realm:obs-role"],
      });

      const automatic = await runTask(enforceDriftId, null);
      expect(automatic.status).toBe("done");
      expect(automatic.result).toMatchObject({
        status: "enforced",
        result: "changed",
        removedDirectRoles: ["realm:enf-role"],
      });
      expect(stub.removeCalls.map((call) => call.externalId)).toEqual(["u-mode-obs", "u-mode-enf"]);
    } finally {
      await worker.stop();
    }
  }, 60_000);
});
