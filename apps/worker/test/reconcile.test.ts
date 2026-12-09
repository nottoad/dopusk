import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { ConnectorError, type ExternalMember, type ExternalObject } from "@dopusk/connector-kit";
import { FakeConnector, type FakeConnectorOptions } from "@dopusk/connector-kit/testing";
import { type Actor, createOutboxRegistry, requestSystemRefresh } from "@dopusk/core";
import {
  createApiBoss,
  createWorkerBoss,
  grantAppRolePrivileges,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { initObservability, type ObservabilityRuntime } from "@dopusk/observability";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { withReconcileAfterSnapshot } from "../src/handlers/reconcile";
import { registerSnapshotHandlers } from "../src/handlers/snapshot";
import { createWorker, type WorkerRuntime } from "../src/index";

const MUTATING_OPERATIONS = [
  "sync_grant",
  "ensure_account",
  "disable_account",
  "apply_entitlement",
  "resolve_drift",
];

class SnapshotConnector extends FakeConnector {
  failObjects = false;
  // object → account external id → GitLab-like access level
  levels: Record<string, Record<string, string>> = {};
  accountEmails = new Map<string, string>();
  tokenAccountIds = new Set<string>();

  constructor(options: FakeConnectorOptions) {
    super(options);
  }

  override async listObjects(): Promise<readonly ExternalObject[]> {
    if (this.failObjects) {
      throw new ConnectorError("retryable", "system_unavailable", "Snapshot is unavailable");
    }
    const objects = await super.listObjects();
    if (this.tokenAccountIds.size === 0 && this.accountEmails.size === 0) {
      return objects;
    }
    return objects.map((obj) => {
      if (obj.kind !== "account") {
        return obj;
      }
      const email = this.accountEmails.get(obj.externalId);
      const isToken = this.tokenAccountIds.has(obj.externalId);
      if (!email && !isToken) {
        return obj;
      }
      return {
        ...obj,
        attrs: {
          ...obj.attrs,
          ...(email !== undefined ? { email } : {}),
          ...(isToken ? { tokenAccount: true } : {}),
        },
      };
    });
  }

  override async listMembers(object: string): Promise<readonly ExternalMember[]> {
    const members = await super.listMembers(object);
    const levels = this.levels[object] ?? {};
    return members.map((member) => {
      const level = levels[member.account.externalId];
      return level === undefined ? member : { ...member, attrs: { level: level } };
    });
  }
}

async function waitForTask(tdb: TestDatabase, taskId: number, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = await tdb.appDb
      .selectFrom("outbox_task")
      .selectAll()
      .where("id", "=", String(taskId))
      .executeTakeFirstOrThrow();
    if (row.status === "done" || row.status === "failed") {
      return row;
    }
    await Bun.sleep(50);
  }
  throw new Error(`Timed out waiting for outbox_task ${taskId}`);
}

describe("worker reconcile run after snapshot refresh", () => {
  let tdb: TestDatabase;
  let apiBoss: PgBoss;
  let boss: PgBoss;
  let config: AppConfig;
  let adminActor: Actor;
  let mainConnector: SnapshotConnector;
  let offConnector: SnapshotConnector;
  let obs: ObservabilityRuntime;
  const grantIds: Record<string, string> = {};
  const clock = new ManualClock("2026-11-01T09:00:00.000Z");
  const logErrors: string[] = [];

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();
    boss = createWorkerBoss(tdb.appUrl, {
      cronMonitorIntervalSeconds: 1,
      cronWorkerIntervalSeconds: 1,
    });

    config = buildConfig(tdb.appUrl, {});
    obs = await initObservability({
      component: "worker",
      config,
      metricsHost: "127.0.0.1",
      metricsPort: 0,
      writeLogLine: () => {},
    });
    await syncTargetSystems(tdb.appDb, config.systems);

    const admin = await tdb.ownerDb
      .insertInto("person")
      .values({ login: "recon.admin", full_name: "Reconcile Admin", status: "active" })
      .returning("id")
      .executeTakeFirstOrThrow();
    adminActor = {
      kind: "user",
      userId: "recon-admin-user",
      personId: Number(admin.id),
      login: "recon.admin",
      role: "admin",
      locale: "en",
    };

    const systemId = (
      await tdb.appDb
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "fake-sys")
        .executeTakeFirstOrThrow()
    ).id;

    const people: Record<string, string> = {};
    for (const [index, login] of ["alice", "bob", "carol", "gina"].entries()) {
      const personId = (
        await tdb.ownerDb
          .insertInto("person")
          .values({
            login: `wr.${login}`,
            full_name: `Worker Reconcile ${login}`,
            email: `wr.${login}@example.com`,
            status: "active",
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
      people[login] = personId;
      await tdb.ownerDb
        .insertInto("external_account")
        .values({
          system_id: systemId,
          external_id: `u-${index + 1}`,
          login: `wr.${login}`,
          person_id: personId,
        })
        .execute();
    }

    const entitlements: Record<string, string> = {};
    for (const [code, externalRef] of [
      ["alpha", { object: "/alpha" }],
      ["beta", { object: "/beta" }],
      ["levels", { object: "/levels", level: "developer" }],
    ] as const) {
      entitlements[code] = (
        await tdb.ownerDb
          .insertInto("entitlement")
          .values({
            system_id: systemId,
            code,
            name: code,
            external_ref: JSON.stringify(externalRef),
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;
    }

    for (const [login, code] of [
      ["alice", "alpha"],
      ["carol", "beta"],
      ["gina", "levels"],
    ] as const) {
      const personId = people[login];
      const entitlementId = entitlements[code];
      if (!personId || !entitlementId) {
        throw new Error("Missing fixture ids");
      }
      grantIds[login] = (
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
    }

    mainConnector = new SnapshotConnector({
      accounts: [
        { externalId: "u-1", login: "wr.alice" },
        { externalId: "u-2", login: "wr.bob" },
        { externalId: "u-3", login: "wr.carol" },
        { externalId: "u-4", login: "wr.gina" },
        { externalId: "u-9", login: "wr.unlinked" },
      ],
      groups: { "/alpha": "Alpha", "/beta": "Beta", "/levels": "Levels" },
      members: { "/alpha": ["u-1", "u-2", "u-9"], "/levels": ["u-4"] },
    });
    mainConnector.levels = { "/levels": { "u-4": "maintainer" } };
    offConnector = new SnapshotConnector({
      accounts: [{ externalId: "o-1", login: "off.member" }],
      groups: { "/off": "Off" },
      members: { "/off": ["o-1"] },
    });
  }, 120_000);

  afterAll(async () => {
    await boss?.stop().catch(() => {});
    await apiBoss?.stop().catch(() => {});
    await obs?.shutdown().catch(() => {});
    await tdb?.stop();
  }, 60_000);

  function buildConfig(dbUrl: string, env: Record<string, string>): AppConfig {
    return loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "fake-sys",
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
          "  identitySystem: fake-sys",
          "systems:",
          "  - code: fake-sys",
          "    name: Fake System",
          "    type: fake",
          "    reconcileCeiling: observe",
          "  - code: fake-off",
          "    name: Fake Off System",
          "    type: fake",
          "    reconcileCeiling: off",
          "notify:",
          "  channels:",
          "    - name: test-log",
          "      adapter: log",
          "  routes:",
          '    "*": test-log',
          "outbox:",
          "  retryLimit: 1",
          "  retryDelay: 1s",
          "  retryDelayMax: 1s",
          "",
        ].join("\n"),
      },
    );
  }

  async function startWorker(
    workerConfig: AppConfig,
    resolveConnector = (systemCode: string) =>
      systemCode === "fake-off" ? offConnector : mainConnector,
  ): Promise<WorkerRuntime> {
    const registry = withReconcileAfterSnapshot(
      registerSnapshotHandlers(createOutboxRegistry(), {
        config: workerConfig,
        resolveConnector,
      }),
      {
        config: workerConfig,
        boss,
        logger: {
          info: () => {},
          error: (message, details) => logErrors.push(`${message} ${JSON.stringify(details)}`),
        },
      },
    );
    const worker = createWorker({
      config: workerConfig,
      db: tdb.appDb,
      clock,
      boss,
      registry,
      resolveConnector,
      port: 0,
      hostname: "127.0.0.1",
      pollingIntervalSeconds: 0.5,
      schedules: [],
    });
    await worker.start();
    return worker;
  }

  async function refresh(systemCode: string, options?: { retryLimit: number }) {
    const accepted = await requestSystemRefresh(
      tdb.appDb,
      apiBoss,
      adminActor,
      systemCode,
      options,
    );
    return waitForTask(tdb, accepted.taskId);
  }

  async function runRows(systemCode?: string) {
    let query = tdb.appDb.selectFrom("reconcile_run").selectAll();
    if (systemCode !== undefined) {
      const system = await tdb.appDb
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", systemCode)
        .executeTakeFirstOrThrow();
      query = query.where("system_id", "=", system.id);
    }
    return query.orderBy("id", "asc").execute();
  }

  async function driftRows(openOnly: boolean) {
    let query = tdb.appDb.selectFrom("drift_event").selectAll();
    if (openOnly) {
      query = query.where("resolved_at", "is", null);
    }
    return query.orderBy("id", "asc").execute();
  }

  async function readOpenDrift(system: string): Promise<number | undefined> {
    const series = new RegExp(
      `^dopusk_open_drift\\{system="${system}",kind="[a-z]+"\\} (\\d+)$`,
      "gm",
    );
    const counts = [...(await obs.collectMetricsText()).matchAll(series)].map((m) => Number(m[1]));
    return counts.length === 0 ? undefined : counts.reduce((sum, count) => sum + count, 0);
  }

  // The gauge is refreshed after the task outcome is reported, so it trails the finished task.
  async function expectOpenDrift(system: string, expected: number): Promise<void> {
    const deadline = Date.now() + 10_000;
    let actual = await readOpenDrift(system);
    while (actual !== expected && Date.now() < deadline) {
      await Bun.sleep(50);
      actual = await readOpenDrift(system);
    }
    expect(actual).toBe(expected);
  }

  it("runs after each successful snapshot refresh, records drift without mutating jobs, and never runs on a failed refresh or an off ceiling", async () => {
    const worker = await startWorker(config);
    try {
      // 1. member without a grant → extra; unlinked account → extra; grant without membership → missing
      const first = await refresh("fake-sys");
      expect(first.status).toBe("done");

      const runs = await runRows("fake-sys");
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        status: "done",
        ceiling: "observe",
        entitlements_checked: 3,
        extra_found: 2,
        missing_found: 2,
        enforced: 0,
        error: null,
      });

      const open = await driftRows(true);
      expect(open).toHaveLength(4);
      const extra = open.filter((d) => d.kind === "extra");
      expect(extra).toHaveLength(2);
      const extraAccounts = await Promise.all(
        extra.map(async (d) => {
          const account = await tdb.appDb
            .selectFrom("external_account")
            .select(["id", "external_id", "person_id"])
            .where("id", "=", d.external_account_id ?? "")
            .executeTakeFirstOrThrow();
          return account;
        }),
      );
      expect(extraAccounts.map((a) => a.external_id).sort()).toEqual(["u-2", "u-9"]);
      expect(extraAccounts.find((a) => a.external_id === "u-9")?.person_id).toBeNull();
      expect(extraAccounts.find((a) => a.external_id === "u-2")?.person_id).not.toBeNull();

      const missing = open.filter((d) => d.kind === "missing");
      expect(missing).toHaveLength(2);
      expect(missing.find((d) => d.grant_id === grantIds.carol)?.details).toEqual({});
      expect(missing.find((d) => d.grant_id === grantIds.gina)?.details).toEqual({
        level: { actual: "maintainer", expected: "developer" },
      });
      expect(missing.every((d) => d.external_account_id === null)).toBe(true);
      expect(open.every((d) => d.run_id === runs[0]?.id && d.resolution === null)).toBe(true);

      // one summary per run, only for new drift
      const notifications = await tdb.appDb
        .selectFrom("notification")
        .selectAll()
        .where("event", "=", "drift.detected")
        .execute();
      expect(notifications).toHaveLength(1);
      expect(notifications[0]?.dedupe_key).toBe(`drift.detected:${runs[0]?.id}`);
      expect(notifications[0]?.recipient_id).toBeNull();
      expect(notifications[0]?.payload).toEqual({
        systemName: "Fake System",
        detectedAt: "2026-11-01T09:00:00.000Z",
        extraCount: 2,
        missingCount: 2,
        objectCount: 0,
        accountCount: 0,
      });

      // open drift per system is exported for every system, including the one without drift
      await expectOpenDrift("fake-sys", 4);
      await expectOpenDrift("fake-off", 0);

      // 2. rerun: no duplicates, no second notification
      expect((await refresh("fake-sys")).status).toBe("done");
      expect(await runRows("fake-sys")).toHaveLength(2);
      expect(await driftRows(true)).toHaveLength(4);
      expect(await driftRows(false)).toHaveLength(4);
      expect(
        await tdb.appDb
          .selectFrom("notification")
          .select("id")
          .where("event", "=", "drift.detected")
          .execute(),
      ).toHaveLength(1);

      // 3. no job mutates an external system
      const operations = await tdb.appDb
        .selectFrom("outbox_task")
        .select("operation")
        .distinct()
        .execute();
      expect(operations.map((row) => row.operation).sort()).toEqual(["notify", "refresh_snapshot"]);
      expect(operations.some((row) => MUTATING_OPERATIONS.includes(row.operation))).toBe(false);

      // 4. system with an off ceiling: snapshot refreshed, no run
      expect((await refresh("fake-off")).status).toBe("done");
      expect(
        await tdb.appDb
          .selectFrom("external_object")
          .select("id")
          .where("kind", "=", "group")
          .where("external_id", "=", "/off")
          .execute(),
      ).toHaveLength(1);
      expect(await runRows("fake-off")).toHaveLength(0);
      expect(await runRows("fake-sys")).toHaveLength(2);

      // 5. failed snapshot refresh: no run, open drift stays open
      mainConnector.failObjects = true;
      const failed = await refresh("fake-sys", { retryLimit: 0 });
      expect(failed.status).toBe("failed");
      expect(await runRows("fake-sys")).toHaveLength(2);
      expect(await driftRows(true)).toHaveLength(4);
      expect(await driftRows(false)).toHaveLength(4);
      mainConnector.failObjects = false;

      // 6. access fixed in the external system: drift closes with disappeared and the open-drift
      // gauge of the system drops to 0 instead of keeping the last non-zero value
      mainConnector.memberships.get("/alpha")?.delete("u-2");
      mainConnector.memberships.get("/alpha")?.delete("u-9");
      mainConnector.memberships.set("/beta", new Map([["u-3", {}]]));
      mainConnector.levels = { "/levels": { "u-4": "developer" } };
      expect((await refresh("fake-sys")).status).toBe("done");
      const runsAfterFix = await runRows("fake-sys");
      expect(runsAfterFix).toHaveLength(3);
      expect(runsAfterFix[2]).toMatchObject({ status: "done", extra_found: 0, missing_found: 0 });
      const closed = await driftRows(false);
      expect(closed).toHaveLength(4);
      expect(closed.every((d) => d.resolution === "disappeared" && d.resolved_at !== null)).toBe(
        true,
      );
      await expectOpenDrift("fake-sys", 0);

      expect(logErrors).toHaveLength(0);
    } finally {
      await worker.stop();
    }
  }, 60_000);

  it("runs in no system when the global override is off", async () => {
    const runsBefore = (await runRows()).length;
    const worker = await startWorker(buildConfig(tdb.appUrl, { DOPUSK_RECONCILE_CEILING: "off" }));
    try {
      expect((await refresh("fake-sys")).status).toBe("done");
      expect((await refresh("fake-off")).status).toBe("done");
    } finally {
      await worker.stop();
    }
    expect(await runRows()).toHaveLength(runsBefore);
  }, 60_000);

  it("reconciles dopusk admins while skipping snapshot token accounts", async () => {
    const systemId = (
      await tdb.appDb
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "fake-sys")
        .executeTakeFirstOrThrow()
    ).id;
    const betaEnt = await tdb.appDb
      .selectFrom("entitlement")
      .select("id")
      .where("system_id", "=", systemId)
      .where("code", "=", "beta")
      .executeTakeFirstOrThrow();

    const adminPerson = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "wr.protected.admin",
        full_name: "Protected Admin",
        email: "wr.protected.admin@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .insertInto("auth_user")
      .values([
        {
          id: "wr-auth-admin-linked",
          name: "Protected Admin",
          email: "wr.protected.admin@example.com",
          role: "admin",
          person_id: adminPerson.id,
          locale: "en",
        },
        {
          id: "wr-auth-admin-email-only",
          name: "Email Only Admin",
          email: "wr.email.admin@example.com",
          role: "admin",
          person_id: null,
          locale: "en",
        },
      ])
      .execute();

    const adminAccount = await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: systemId,
        external_id: "u-admin",
        login: "wr.protected.admin",
        person_id: adminPerson.id,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const emailAdminAccount = await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: systemId,
        external_id: "u-admin-mail",
        login: "wr.email.admin",
        person_id: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const tokenAccount = await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: systemId,
        external_id: "u-token",
        login: "gl-token-svc",
        person_id: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    // Active grant on /beta for the admin without membership (would be missing drift if unprotected).
    const adminGrant = await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: adminPerson.id,
        entitlement_id: betaEnt.id,
        origin: "import",
        status: "active",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    // Second active admin with NO external_account row in fake-sys and an active grant (F-03).
    const noExtAdminPerson = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "wr.noext.admin",
        full_name: "No External Account Admin",
        email: "wr.noext.admin@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .insertInto("auth_user")
      .values({
        id: "wr-auth-admin-no-ext",
        name: "No External Account Admin",
        email: "wr.noext.admin@example.com",
        role: "admin",
        person_id: noExtAdminPerson.id,
        locale: "en",
      })
      .execute();
    const noExtAdminGrant = await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: noExtAdminPerson.id,
        entitlement_id: betaEnt.id,
        origin: "import",
        status: "active",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    mainConnector.accounts.set("u-admin", "wr.protected.admin");
    mainConnector.accounts.set("u-admin-mail", "wr.email.admin");
    mainConnector.accounts.set("u-token", "gl-token-svc");
    mainConnector.accountEmails.set("u-admin", "wr.protected.admin@example.com");
    mainConnector.accountEmails.set("u-admin-mail", "wr.email.admin@example.com");
    mainConnector.accountEmails.set("u-token", "gl-token-svc@example.com");
    mainConnector.tokenAccountIds.add("u-token");

    // Put all three plus regular extra user u-2 into /alpha without grants.
    const alphaMembers = mainConnector.memberships.get("/alpha") ?? new Map();
    alphaMembers.set("u-admin", {});
    alphaMembers.set("u-admin-mail", {});
    alphaMembers.set("u-token", {});
    alphaMembers.set("u-2", {});
    mainConnector.memberships.set("/alpha", alphaMembers);

    const worker = await startWorker(config);
    try {
      expect((await refresh("fake-sys")).status).toBe("done");
      const open = await driftRows(true);

      // Administrator accounts and grants produce drift; the token account remains excluded.
      const protectedOrGrantDrift = open.filter(
        (d) =>
          [adminAccount.id, emailAdminAccount.id, tokenAccount.id].includes(
            d.external_account_id ?? "",
          ) || [adminGrant.id, noExtAdminGrant.id].includes(d.grant_id ?? ""),
      );
      expect(protectedOrGrantDrift).toHaveLength(4);
      expect(open.some((d) => d.external_account_id === tokenAccount.id)).toBe(false);
      const regularBobAccount = await tdb.appDb
        .selectFrom("external_account")
        .select("id")
        .where("system_id", "=", systemId)
        .where("external_id", "=", "u-2")
        .executeTakeFirstOrThrow();
      expect(
        open.some((d) => d.kind === "extra" && d.external_account_id === regularBobAccount.id),
      ).toBe(true);
    } finally {
      alphaMembers.delete("u-admin");
      alphaMembers.delete("u-admin-mail");
      alphaMembers.delete("u-token");
      alphaMembers.delete("u-2");
      mainConnector.accounts.delete("u-admin");
      mainConnector.accounts.delete("u-admin-mail");
      mainConnector.accounts.delete("u-token");
      mainConnector.accountEmails.clear();
      mainConnector.tokenAccountIds.clear();
      await worker.stop();
      await tdb.ownerDb
        .deleteFrom("drift_event")
        .where("entitlement_id", "in", [betaEnt.id])
        .execute();
      await tdb.ownerDb
        .deleteFrom("drift_event")
        .where("external_account_id", "in", [
          adminAccount.id,
          emailAdminAccount.id,
          tokenAccount.id,
        ])
        .execute();
      await tdb.ownerDb
        .deleteFrom("drift_event")
        .where("grant_id", "in", [adminGrant.id, noExtAdminGrant.id])
        .execute();
      await tdb.ownerDb
        .deleteFrom("access_grant")
        .where("id", "in", [adminGrant.id, noExtAdminGrant.id])
        .execute();
      await tdb.ownerDb
        .deleteFrom("external_account")
        .where("id", "in", [adminAccount.id, emailAdminAccount.id, tokenAccount.id])
        .execute();
      await tdb.ownerDb
        .deleteFrom("auth_user")
        .where("id", "in", [
          "wr-auth-admin-linked",
          "wr-auth-admin-email-only",
          "wr-auth-admin-no-ext",
        ])
        .execute();
      await tdb.ownerDb
        .deleteFrom("person")
        .where("id", "in", [adminPerson.id, noExtAdminPerson.id])
        .execute();
    }
  }, 60_000);

  it("keeps membership drift when a user is promoted or demoted", async () => {
    const systemId = (
      await tdb.appDb
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "fake-sys")
        .executeTakeFirstOrThrow()
    ).id;
    const rolePerson = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "wr.dynamic.role",
        full_name: "Dynamic Role User",
        email: "wr.dynamic.role@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .insertInto("auth_user")
      .values({
        id: "wr-auth-dynamic-role",
        name: "Dynamic Role User",
        email: "wr.dynamic.role@example.com",
        role: "user",
        person_id: rolePerson.id,
        locale: "en",
      })
      .execute();
    const roleAccount = await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: systemId,
        external_id: "u-dyn-role",
        login: "wr.dynamic.role",
        person_id: rolePerson.id,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    mainConnector.accounts.set("u-dyn-role", "wr.dynamic.role");
    const alphaMembers = mainConnector.memberships.get("/alpha") ?? new Map();
    alphaMembers.set("u-dyn-role", {});
    mainConnector.memberships.set("/alpha", alphaMembers);

    const worker = await startWorker(config);
    try {
      // As regular user -> extra drift is recorded.
      expect((await refresh("fake-sys")).status).toBe("done");
      let open = await driftRows(true);
      expect(open.some((d) => d.external_account_id === roleAccount.id)).toBe(true);

      // Promotion does not hide membership drift.
      await tdb.ownerDb
        .updateTable("auth_user")
        .set({ role: "admin" })
        .where("id", "=", "wr-auth-dynamic-role")
        .execute();
      expect((await refresh("fake-sys")).status).toBe("done");
      open = await driftRows(true);
      expect(open.some((d) => d.external_account_id === roleAccount.id)).toBe(true);

      // Demote back to user -> next reconcile detects extra drift again.
      await tdb.ownerDb
        .updateTable("auth_user")
        .set({ role: "user" })
        .where("id", "=", "wr-auth-dynamic-role")
        .execute();
      expect((await refresh("fake-sys")).status).toBe("done");
      open = await driftRows(true);
      expect(open.some((d) => d.external_account_id === roleAccount.id)).toBe(true);
    } finally {
      alphaMembers.delete("u-dyn-role");
      mainConnector.accounts.delete("u-dyn-role");
      await worker.stop();
      await tdb.ownerDb
        .deleteFrom("drift_event")
        .where("external_account_id", "=", roleAccount.id)
        .execute();
      await tdb.ownerDb.deleteFrom("external_account").where("id", "=", roleAccount.id).execute();
      await tdb.ownerDb.deleteFrom("auth_user").where("id", "=", "wr-auth-dynamic-role").execute();
      await tdb.ownerDb.deleteFrom("person").where("id", "=", rolePerson.id).execute();
    }
  }, 60_000);

  it("observes a catalog group after a successful empty snapshot", async () => {
    const source = config.systems.find((system) => system.code === "fake-off");
    if (!source) {
      throw new Error("Missing system fixture");
    }
    const objectSystem = {
      ...source,
      code: "object-sys",
      name: "Object System",
      type: "keycloak",
      reconcileCeiling: "observe" as const,
    };
    const workerConfig = { ...config, systems: [...config.systems, objectSystem] };
    await syncTargetSystems(tdb.appDb, workerConfig.systems);
    const system = await tdb.appDb
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", objectSystem.code)
      .executeTakeFirstOrThrow();
    const entitlement = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: "missing-group",
        name: "Missing Group",
        external_ref: JSON.stringify({ object: "/missing-group" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const connector = new SnapshotConnector({});
    const worker = await startWorker(workerConfig, () => connector);
    try {
      expect(await refresh(objectSystem.code)).toMatchObject({
        status: "done",
        result: { groups: 0, roles: 0, accounts: 0 },
      });
      const runs = await runRows(objectSystem.code);
      expect(runs).toMatchObject([{ status: "done", object_found: 1, enforced: 0 }]);
      const row = await tdb.appDb
        .selectFrom("drift_event")
        .select(["kind", "details"])
        .where("entitlement_id", "=", entitlement.id)
        .executeTakeFirstOrThrow();
      expect(row).toEqual({ kind: "object", details: { group_missing: true } });
      const notification = await tdb.appDb
        .selectFrom("notification")
        .select("payload")
        .where("dedupe_key", "=", `drift.detected:${runs[0]?.id}`)
        .executeTakeFirstOrThrow();
      expect(notification.payload).toMatchObject({
        objectCount: 1,
        extraCount: 0,
        missingCount: 0,
      });
    } finally {
      await worker.stop();
    }
  }, 60_000);

  it("skips connection.import.excludeAccounts on reconcile, skips enforce tasks, and closes open drift as disappeared", async () => {
    const source = config.systems.find((system) => system.code === "fake-sys");
    if (!source) {
      throw new Error("Missing system fixture");
    }
    const baseSystem = {
      ...source,
      code: "excl-sys",
      name: "Excluded Accounts System",
      type: "fake",
      reconcileCeiling: "observe" as const,
      connection: {},
    };
    const observeConfig: AppConfig = {
      ...config,
      systems: [...config.systems, baseSystem],
    };
    await syncTargetSystems(tdb.appDb, observeConfig.systems);
    const exclSys = await tdb.appDb
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", baseSystem.code)
      .executeTakeFirstOrThrow();

    const alphaEnt = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: exclSys.id,
        code: "excl-alpha",
        name: "Excl Alpha",
        external_ref: JSON.stringify({ object: "/excl-alpha" }),
        reconcile_mode: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const missingEnt = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: exclSys.id,
        code: "excl-missing",
        name: "Excl Missing",
        external_ref: JSON.stringify({ object: "/excl-missing" }),
        reconcile_mode: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const seedLinkedGrant = async (login: string, externalId: string) => {
      const person = await tdb.ownerDb
        .insertInto("person")
        .values({
          login,
          full_name: `Person ${login}`,
          email: `${login}@example.com`,
          status: "active",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const account = await tdb.ownerDb
        .insertInto("external_account")
        .values({
          system_id: exclSys.id,
          external_id: externalId,
          login,
          person_id: person.id,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const grant = await tdb.ownerDb
        .insertInto("access_grant")
        .values({
          person_id: person.id,
          entitlement_id: missingEnt.id,
          origin: "import",
          status: "active",
          valid_from: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return { personId: person.id, accountId: account.id, grantId: grant.id };
    };

    const seedUnlinked = async (login: string, externalId: string) => {
      const account = await tdb.ownerDb
        .insertInto("external_account")
        .values({
          system_id: exclSys.id,
          external_id: externalId,
          login,
          person_id: null,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return { accountId: account.id };
    };

    const exExtraLogin = await seedUnlinked("Excl.ExtraLogin", "u-ex-1");
    const exExtraId = await seedUnlinked("excl.extra.id", "u-ex-2");
    const exRegular = await seedUnlinked("excl.regular", "u-ex-reg");
    const exMissingLogin = await seedLinkedGrant("Excl.MissingLogin", "u-ex-3");
    const exMissingId = await seedLinkedGrant("excl.missing.id", "u-ex-4");

    const exclConnector = new SnapshotConnector({
      accounts: [
        { externalId: "u-ex-1", login: "Excl.ExtraLogin" },
        { externalId: "u-ex-2", login: "excl.extra.id" },
        { externalId: "u-ex-3", login: "Excl.MissingLogin" },
        { externalId: "u-ex-4", login: "excl.missing.id" },
        { externalId: "u-ex-reg", login: "excl.regular" },
      ],
      groups: { "/excl-alpha": "Excl Alpha", "/excl-missing": "Excl Missing" },
      members: { "/excl-alpha": ["u-ex-1", "u-ex-2", "u-ex-reg"], "/excl-missing": [] },
    });

    const observeWorker = await startWorker(observeConfig, () => exclConnector);
    try {
      expect((await refresh(baseSystem.code)).status).toBe("done");
    } finally {
      await observeWorker.stop();
    }

    const openBefore = await tdb.appDb
      .selectFrom("drift_event")
      .select(["id", "kind", "external_account_id", "grant_id", "entitlement_id"])
      .where("entitlement_id", "in", [alphaEnt.id, missingEnt.id])
      .where("resolved_at", "is", null)
      .execute();
    expect(openBefore).toHaveLength(5);

    const oldExcludedDriftIds = openBefore
      .filter(
        (d) =>
          [exExtraLogin.accountId, exExtraId.accountId].includes(d.external_account_id ?? "") ||
          [exMissingLogin.grantId, exMissingId.grantId].includes(d.grant_id ?? ""),
      )
      .map((d) => d.id);
    expect(oldExcludedDriftIds).toHaveLength(4);

    // Phase B: enable enforce and exclude accounts by login and external id.
    await tdb.ownerDb
      .updateTable("entitlement")
      .set({ reconcile_mode: "enforce" })
      .where("system_id", "=", exclSys.id)
      .execute();

    const exFreshExtra = await seedUnlinked("Excl.Fresh", "u-ex-5");
    const exFreshMissing = await seedLinkedGrant("excl.fresh.miss", "u-ex-6");
    exclConnector.accounts.set("u-ex-5", "Excl.Fresh");
    exclConnector.accounts.set("u-ex-6", "excl.fresh.miss");
    exclConnector.memberships.get("/excl-alpha")?.set("u-ex-5", {});

    const enforceConfig: AppConfig = {
      ...config,
      systems: [
        ...config.systems,
        {
          ...baseSystem,
          reconcileCeiling: "enforce",
          connection: {
            import: {
              excludeAccounts: [
                "  excl.extralogin ",
                "U-EX-2",
                "excl.missinglogin",
                "u-ex-4",
                "excl.fresh",
                "u-ex-6",
              ],
            },
          },
        },
      ],
    };

    const enforceWorker = await startWorker(enforceConfig, () => exclConnector);
    try {
      expect((await refresh(baseSystem.code)).status).toBe("done");

      const closedExcluded = await tdb.appDb
        .selectFrom("drift_event")
        .select(["id", "resolution", "resolved_at"])
        .where("id", "in", oldExcludedDriftIds)
        .execute();
      expect(closedExcluded).toHaveLength(4);
      expect(
        closedExcluded.every((d) => d.resolution === "disappeared" && d.resolved_at !== null),
      ).toBe(true);

      const openAfter = await tdb.appDb
        .selectFrom("drift_event")
        .select(["id", "kind", "external_account_id", "grant_id"])
        .where("entitlement_id", "in", [alphaEnt.id, missingEnt.id])
        .where("resolved_at", "is", null)
        .execute();
      expect(openAfter).toHaveLength(1);
      expect(openAfter[0]?.external_account_id).toBe(exRegular.accountId);
      expect(
        openAfter.some((d) => [exFreshExtra.accountId].includes(d.external_account_id ?? "")),
      ).toBe(false);
      expect(openAfter.some((d) => d.grant_id === exFreshMissing.grantId)).toBe(false);

      const tasks = await tdb.appDb
        .selectFrom("outbox_task")
        .select(["operation", "drift_event_id", "grant_id"])
        .where("operation", "in", ["resolve_drift", "sync_grant"])
        .execute();
      const exclTasks = tasks.filter(
        (t) =>
          (t.drift_event_id !== null &&
            [...oldExcludedDriftIds, openAfter[0]?.id ?? ""].includes(t.drift_event_id)) ||
          (t.grant_id !== null &&
            [exMissingLogin.grantId, exMissingId.grantId, exFreshMissing.grantId].includes(
              t.grant_id,
            )),
      );
      expect(exclTasks).toEqual([
        { operation: "resolve_drift", drift_event_id: openAfter[0]?.id ?? null, grant_id: null },
      ]);
    } finally {
      await enforceWorker.stop();
      const exclDriftRows = await tdb.ownerDb
        .selectFrom("drift_event")
        .select("id")
        .where("entitlement_id", "in", [alphaEnt.id, missingEnt.id])
        .execute();
      const exclDriftIds = exclDriftRows.map((row) => row.id);
      if (exclDriftIds.length > 0) {
        await tdb.ownerDb
          .deleteFrom("outbox_task")
          .where("drift_event_id", "in", exclDriftIds)
          .execute();
      }
      await tdb.ownerDb
        .deleteFrom("outbox_task")
        .where("grant_id", "in", [
          exMissingLogin.grantId,
          exMissingId.grantId,
          exFreshMissing.grantId,
        ])
        .execute();
      await tdb.ownerDb.deleteFrom("outbox_task").where("system_id", "=", exclSys.id).execute();
      await tdb.ownerDb
        .deleteFrom("drift_event")
        .where("entitlement_id", "in", [alphaEnt.id, missingEnt.id])
        .execute();
      await tdb.ownerDb.deleteFrom("reconcile_run").where("system_id", "=", exclSys.id).execute();
      await tdb.ownerDb
        .deleteFrom("access_grant")
        .where("entitlement_id", "in", [alphaEnt.id, missingEnt.id])
        .execute();
      await tdb.ownerDb.deleteFrom("external_object").where("system_id", "=", exclSys.id).execute();
      await tdb.ownerDb
        .deleteFrom("external_account")
        .where("system_id", "=", exclSys.id)
        .execute();
      await tdb.ownerDb.deleteFrom("entitlement").where("system_id", "=", exclSys.id).execute();
      await tdb.ownerDb
        .deleteFrom("person")
        .where("id", "in", [exMissingLogin.personId, exMissingId.personId, exFreshMissing.personId])
        .execute();
      await tdb.ownerDb.deleteFrom("target_system").where("id", "=", exclSys.id).execute();
    }
  }, 60_000);

  it("does not let a connection.import.excludeAccounts entry hide an account through its snapshot email", async () => {
    const source = config.systems.find((system) => system.code === "fake-sys");
    if (!source) {
      throw new Error("Missing system fixture");
    }
    const entry = "em.entry@example.com";
    const mailSystem = {
      ...source,
      code: "excl-mail-sys",
      name: "Excluded Mail System",
      type: "fake",
      reconcileCeiling: "observe" as const,
      connection: { import: { excludeAccounts: [entry] } },
    };
    const mailConfig: AppConfig = { ...config, systems: [...config.systems, mailSystem] };
    await syncTargetSystems(tdb.appDb, mailConfig.systems);
    const mailSys = await tdb.appDb
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", mailSystem.code)
      .executeTakeFirstOrThrow();

    const extraEnt = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: mailSys.id,
        code: "em-extra",
        name: "Em Extra",
        external_ref: JSON.stringify({ object: "/em-extra" }),
        reconcile_mode: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const missingEnt = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: mailSys.id,
        code: "em-missing",
        name: "Em Missing",
        external_ref: JSON.stringify({ object: "/em-missing" }),
        reconcile_mode: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const extraAccount = await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: mailSys.id,
        external_id: "u-em-1",
        login: "em.extra",
        person_id: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const person = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "em.missing",
        full_name: "Person em.missing",
        email: "em.missing@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: mailSys.id,
        external_id: "u-em-2",
        login: "em.missing",
        person_id: person.id,
      })
      .execute();
    const grant = await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: person.id,
        entitlement_id: missingEnt.id,
        origin: "import",
        status: "active",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const mailConnector = new SnapshotConnector({
      accounts: [
        { externalId: "u-em-1", login: "em.extra" },
        { externalId: "u-em-2", login: "em.missing" },
      ],
      groups: { "/em-extra": "Em Extra", "/em-missing": "Em Missing" },
      members: { "/em-extra": ["u-em-1"], "/em-missing": [] },
    });
    mailConnector.accountEmails.set("u-em-1", entry);
    mailConnector.accountEmails.set("u-em-2", entry);

    const worker = await startWorker(mailConfig, () => mailConnector);
    try {
      expect((await refresh(mailSystem.code)).status).toBe("done");

      const open = await tdb.appDb
        .selectFrom("drift_event")
        .select(["kind", "external_account_id", "grant_id"])
        .where("entitlement_id", "in", [extraEnt.id, missingEnt.id])
        .where("resolved_at", "is", null)
        .execute();
      expect(open).toHaveLength(2);
      expect(open.find((d) => d.kind === "extra")?.external_account_id).toBe(extraAccount.id);
      expect(open.find((d) => d.kind === "missing")?.grant_id).toBe(grant.id);
    } finally {
      await worker.stop();
      await tdb.ownerDb.deleteFrom("outbox_task").where("system_id", "=", mailSys.id).execute();
      await tdb.ownerDb
        .deleteFrom("drift_event")
        .where("entitlement_id", "in", [extraEnt.id, missingEnt.id])
        .execute();
      await tdb.ownerDb.deleteFrom("reconcile_run").where("system_id", "=", mailSys.id).execute();
      await tdb.ownerDb
        .deleteFrom("access_grant")
        .where("entitlement_id", "in", [extraEnt.id, missingEnt.id])
        .execute();
      await tdb.ownerDb.deleteFrom("external_object").where("system_id", "=", mailSys.id).execute();
      await tdb.ownerDb
        .deleteFrom("external_account")
        .where("system_id", "=", mailSys.id)
        .execute();
      await tdb.ownerDb.deleteFrom("entitlement").where("system_id", "=", mailSys.id).execute();
      await tdb.ownerDb.deleteFrom("person").where("id", "=", person.id).execute();
      await tdb.ownerDb.deleteFrom("target_system").where("id", "=", mailSys.id).execute();
    }
  }, 60_000);

  it("skips connection.protectedAccounts and active admins when observing account state after snapshot", async () => {
    const source = config.systems.find((system) => system.code === "fake-sys");
    if (!source) {
      throw new Error("Missing system fixture");
    }
    const acctSystem = {
      ...source,
      code: "acct-prot-sys",
      name: "Account Protection System",
      type: "keycloak",
      reconcileCeiling: "observe" as const,
      connection: {
        baseUrl: "https://idp.example.com",
        realm: "acct-prot",
        protectedAccounts: ["prot.acct"],
      },
    };
    const acctConfig: AppConfig = { ...config, systems: [...config.systems, acctSystem] };
    await syncTargetSystems(tdb.appDb, acctConfig.systems);
    const sysRow = await tdb.appDb
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", acctSystem.code)
      .executeTakeFirstOrThrow();

    const ordinaryPerson = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "ord.acct",
        full_name: "Ordinary Account",
        email: "ord.acct@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const protPerson = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "prot.acct",
        full_name: "Protected Account",
        email: "prot.acct@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const ordinaryAcc = await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: sysRow.id,
        external_id: "kc-ord",
        login: "ord.acct",
        person_id: ordinaryPerson.id,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: sysRow.id,
        external_id: "kc-prot",
        login: "prot.acct",
        person_id: protPerson.id,
      })
      .execute();
    await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: sysRow.id,
        external_id: "kc-recon-admin",
        login: "recon.admin",
        person_id: String(adminActor.kind === "user" ? adminActor.personId : 0),
      })
      .execute();
    await tdb.ownerDb
      .insertInto("auth_user")
      .values({
        id: "recon-admin-user",
        person_id: String(adminActor.kind === "user" ? adminActor.personId : 0),
        name: "Reconcile Admin",
        email: "recon.admin@example.com",
        locale: "en",
        role: "admin",
      })
      .onConflict((oc) => oc.doNothing())
      .execute();

    const acctConnector = new (class extends SnapshotConnector {
      override async listObjects(): Promise<readonly ExternalObject[]> {
        return [
          {
            kind: "account",
            externalId: "kc-ord",
            name: "ord.acct",
            attrs: { email: "ord.acct@example.com", enabled: false },
          },
          {
            kind: "account",
            externalId: "kc-prot",
            name: "prot.acct",
            attrs: { email: "prot.acct@example.com", enabled: false },
          },
          {
            kind: "account",
            externalId: "kc-recon-admin",
            name: "recon.admin",
            attrs: { email: "recon.admin@example.com", enabled: false },
          },
        ];
      }
    })({ accounts: [], groups: {}, members: {} });

    const worker = await startWorker(acctConfig, () => acctConnector);
    try {
      expect((await refresh(acctSystem.code)).status).toBe("done");

      const accountDrifts = await tdb.appDb
        .selectFrom("drift_event")
        .innerJoin("external_account", "external_account.id", "drift_event.external_account_id")
        .select(["drift_event.kind", "drift_event.external_account_id"])
        .where("external_account.system_id", "=", sysRow.id)
        .where("drift_event.kind", "=", "account")
        .where("drift_event.resolved_at", "is", null)
        .execute();
      expect(accountDrifts).toEqual([{ kind: "account", external_account_id: ordinaryAcc.id }]);
    } finally {
      await worker.stop();
      await tdb.ownerDb.deleteFrom("outbox_task").where("system_id", "=", sysRow.id).execute();
      await tdb.ownerDb
        .deleteFrom("drift_event")
        .where(
          "external_account_id",
          "in",
          tdb.ownerDb
            .selectFrom("external_account")
            .select("id")
            .where("system_id", "=", sysRow.id),
        )
        .execute();
      await tdb.ownerDb.deleteFrom("reconcile_run").where("system_id", "=", sysRow.id).execute();
      await tdb.ownerDb.deleteFrom("external_object").where("system_id", "=", sysRow.id).execute();
      await tdb.ownerDb.deleteFrom("external_account").where("system_id", "=", sysRow.id).execute();
      await tdb.ownerDb
        .deleteFrom("person")
        .where("id", "in", [ordinaryPerson.id, protPerson.id])
        .execute();
      await tdb.ownerDb.deleteFrom("target_system").where("id", "=", sysRow.id).execute();
    }
  }, 60_000);

  it("auto-enforces account state (A2 enable, B2 disable) under enforce and enqueues zero tasks when DOPUSK_RECONCILE_CEILING=observe overrides system enforce", async () => {
    const source = config.systems.find((system) => system.code === "fake-sys");
    if (!source) {
      throw new Error("Missing system fixture");
    }
    const enfSystem = {
      ...source,
      code: "acct-enf-sys",
      name: "Account Enforce System",
      type: "keycloak",
      reconcileCeiling: "enforce" as const,
      connection: {
        baseUrl: "https://idp.example.com",
        realm: "acct-enf",
      },
    };
    const enfConfig: AppConfig = { ...config, systems: [...config.systems, enfSystem] };
    const globalObserveConfig: AppConfig = { ...enfConfig, reconcileCeiling: "observe" };
    await syncTargetSystems(tdb.appDb, enfConfig.systems);
    const sysRow = await tdb.appDb
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", enfSystem.code)
      .executeTakeFirstOrThrow();

    const a2Person = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "enf.a2.person",
        full_name: "Enforce A2 Person",
        email: "enf.a2.person@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const b2Person = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "enf.b2.person",
        full_name: "Enforce B2 Person",
        email: "enf.b2.person@example.com",
        status: "disabled",
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const a2Acc = await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: sysRow.id,
        external_id: "kc-enf-a2",
        login: "enf.a2.person",
        person_id: a2Person.id,
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const b2Acc = await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: sysRow.id,
        external_id: "kc-enf-b2",
        login: "enf.b2.person",
        person_id: b2Person.id,
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const accountEnabled = new Map<string, boolean>([
      ["kc-enf-a2", false],
      ["kc-enf-b2", true],
    ]);
    const enfConnector = new (class extends SnapshotConnector {
      override async listObjects(): Promise<readonly ExternalObject[]> {
        return [
          {
            kind: "account",
            externalId: "kc-enf-a2",
            name: "enf.a2.person",
            attrs: {
              email: "enf.a2.person@example.com",
              enabled: accountEnabled.get("kc-enf-a2") ?? false,
            },
          },
          {
            kind: "account",
            externalId: "kc-enf-b2",
            name: "enf.b2.person",
            attrs: {
              email: "enf.b2.person@example.com",
              enabled: accountEnabled.get("kc-enf-b2") ?? true,
            },
          },
        ];
      }

      async enableAccount(account: { externalId: string }) {
        const prev = accountEnabled.get(account.externalId);
        accountEnabled.set(account.externalId, true);
        return { result: prev ? ("already" as const) : ("changed" as const) };
      }

      async disableAccount(account: { externalId: string }) {
        const prev = accountEnabled.get(account.externalId);
        accountEnabled.set(account.externalId, false);
        return { result: prev === false ? ("already" as const) : ("changed" as const) };
      }
    })({
      accounts: [],
      groups: {},
      members: {},
      capabilities: ["enableAccount", "disableAccount"],
    });

    // 1. Global DOPUSK_RECONCILE_CEILING=observe overrides system enforce -> zero tasks enqueued.
    const observeWorker = await startWorker(globalObserveConfig, () => enfConnector);
    try {
      expect((await refresh(enfSystem.code)).status).toBe("done");
      const runs = await runRows(enfSystem.code);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ ceiling: "observe", account_found: 2, enforced: 0 });
      const tasks = await tdb.appDb
        .selectFrom("outbox_task")
        .select("id")
        .where("system_id", "=", sysRow.id)
        .where("operation", "in", ["enable_account", "disable_account"])
        .execute();
      expect(tasks).toEqual([]);
    } finally {
      await observeWorker.stop();
    }

    // 2. Effective enforce -> full worker enqueues and executes enable_account + disable_account,
    // closes both drift rows as enforced, and emits notifications.
    const enforceWorker = createWorker({
      config: enfConfig,
      db: tdb.appDb,
      clock,
      boss,
      resolveConnector: () => enfConnector,
      port: 0,
      hostname: "127.0.0.1",
      pollingIntervalSeconds: 0.5,
      schedules: [],
    });
    await enforceWorker.start();
    try {
      clock.advanceBy(60_000);
      expect((await refresh(enfSystem.code)).status).toBe("done");

      const runs = await runRows(enfSystem.code);
      expect(runs[runs.length - 1]).toMatchObject({
        ceiling: "enforce",
        account_found: 2,
        enforced: 2,
      });

      const tasks = await tdb.appDb
        .selectFrom("outbox_task")
        .select(["id", "operation", "person_id"])
        .where("system_id", "=", sysRow.id)
        .where("operation", "in", ["enable_account", "disable_account"])
        .orderBy("id")
        .execute();
      expect(tasks).toHaveLength(2);
      for (const task of tasks) {
        const completed = await waitForTask(tdb, Number(task.id));
        expect(completed.status).toBe("done");
      }

      expect(accountEnabled.get("kc-enf-a2")).toBe(true);
      expect(accountEnabled.get("kc-enf-b2")).toBe(false);

      const drifts = await tdb.appDb
        .selectFrom("drift_event")
        .select(["id", "external_account_id", "resolution", "resolved_at"])
        .where("external_account_id", "in", [a2Acc.id, b2Acc.id])
        .where("kind", "=", "account")
        .execute();
      expect(drifts).toHaveLength(2);
      expect(drifts.every((d) => d.resolution === "enforced" && d.resolved_at !== null)).toBe(true);

      const notifs = await tdb.appDb
        .selectFrom("notification")
        .select(["event", "dedupe_key"])
        .where("event", "in", ["drift.account_enabled", "drift.account_disabled"])
        .execute();
      expect(notifs.map((n) => n.event).sort()).toEqual([
        "drift.account_disabled",
        "drift.account_enabled",
      ]);
    } finally {
      await enforceWorker.stop();
      await tdb.ownerDb
        .deleteFrom("outbox_task")
        .where(
          "notification_id",
          "in",
          tdb.ownerDb
            .selectFrom("notification")
            .select("id")
            .where("event", "in", ["drift.account_enabled", "drift.account_disabled"]),
        )
        .execute();
      await tdb.ownerDb
        .deleteFrom("notification")
        .where("event", "in", ["drift.account_enabled", "drift.account_disabled"])
        .execute();
      await tdb.ownerDb.deleteFrom("outbox_task").where("system_id", "=", sysRow.id).execute();
      await tdb.ownerDb
        .deleteFrom("drift_event")
        .where("external_account_id", "in", [a2Acc.id, b2Acc.id])
        .execute();
      await tdb.ownerDb.deleteFrom("reconcile_run").where("system_id", "=", sysRow.id).execute();
      await tdb.ownerDb.deleteFrom("external_object").where("system_id", "=", sysRow.id).execute();
      await tdb.ownerDb.deleteFrom("external_account").where("system_id", "=", sysRow.id).execute();
      await tdb.ownerDb
        .deleteFrom("person")
        .where("id", "in", [a2Person.id, b2Person.id])
        .execute();
      await tdb.ownerDb.deleteFrom("target_system").where("id", "=", sysRow.id).execute();
    }
  }, 60_000);

  it("auto-unlinks and restores deleted non-identity accounts under enforce, and skips under observe/opt-out/identitySystem", async () => {
    const restoreSysCode = "gl-deleted-restore";
    const buildRestoreConfig = (extra: {
      globalCeiling?: "observe";
      identitySystem?: string;
      reconcileRestoreDeletedAccounts?: boolean;
    }): AppConfig =>
      loadConfig(
        {
          DOPUSK_ENV: "test",
          DOPUSK_DATABASE_URL: tdb.appUrl,
          DOPUSK_AUTH_SECRET: "worker-reconcile-deleted-restore-secret-32",
          DOPUSK_OIDC_CLIENT_SECRET: "worker-reconcile-deleted-restore-oidc-secret",
          ...(extra.globalCeiling ? { DOPUSK_RECONCILE_CEILING: extra.globalCeiling } : {}),
        },
        {
          profile: "worker",
          yaml: [
            "app:",
            "  baseUrl: https://dopusk.example.com",
            "outbox:",
            "  retryDelay: 1s",
            "  retryDelayMax: 2s",
            "auth:",
            "  providers:",
            "    - id: keycloak",
            "      name: Keycloak",
            "      type: oidc",
            "      issuer: https://idp.example.com/realms/main",
            "      clientId: dopusk-web",
            "      clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET",
            `  identitySystem: ${extra.identitySystem ?? "fake-sys"}`,
            "systems:",
            "  - code: fake-sys",
            "    name: Fake Identity",
            "    type: keycloak",
            "    reconcileCeiling: enforce",
            `  - code: ${restoreSysCode}`,
            "    name: GitLab Restore",
            "    type: gitlab",
            "    connection:",
            "      baseUrl: https://git.example.com",
            "      oidcProvider: keycloak",
            "    reconcileCeiling: enforce",
            ...(extra.reconcileRestoreDeletedAccounts === false
              ? ["    reconcileRestoreDeletedAccounts: false"]
              : []),
          ].join("\n"),
        },
      );

    const enforceConfig = buildRestoreConfig({});
    const globalObserveConfig = buildRestoreConfig({ globalCeiling: "observe" });
    const optOutConfig = buildRestoreConfig({ reconcileRestoreDeletedAccounts: false });
    const identityConfig = buildRestoreConfig({ identitySystem: restoreSysCode });

    const restoreSysConfig = enforceConfig.systems.find((s) => s.code === restoreSysCode);
    if (!restoreSysConfig) throw new Error("Expected restore system config");
    await syncTargetSystems(tdb.ownerDb, [restoreSysConfig]);
    const sysRow = await tdb.ownerDb
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", restoreSysCode)
      .executeTakeFirstOrThrow();

    const person = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "deleted.restore.worker",
        full_name: "Deleted Restore Worker",
        email: "deleted.restore.worker@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const staleAccount = await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: sysRow.id,
        external_id: "gl-old-deleted-id",
        login: "deleted.restore.worker",
        person_id: person.id,
        created_by_dopusk: true,
        created_at: new Date("2026-10-01T00:00:00.000Z"),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const entRow = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: sysRow.id,
        code: "eng-restore",
        name: "Engineering Restore",
        reconcile_mode: "enforce",
        external_ref: JSON.stringify({ object: "group:eng" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const grantRow = await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: person.id,
        entitlement_id: entRow.id,
        status: "active",
        origin: "import",
        valid_from: new Date("2026-10-01T00:00:00.000Z"),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    let createdCount = 0;
    const restoreConnector = new (class extends SnapshotConnector {
      override describe() {
        const base = super.describe();
        return { ...base, capabilities: [...base.capabilities, "ensureAccount" as const] };
      }
      async ensureAccount(p: { login: string; email?: string }) {
        createdCount += 1;
        const externalId = `gl-recreated-${createdCount}`;
        const acc = { externalId, login: p.login };
        this.accounts.set(externalId, p.login);
        return { result: "changed" as const, account: acc };
      }
    })({
      accounts: [{ externalId: "gl-someone-else", login: "someone.else" }],
      groups: { "group:eng": "Engineering" },
      members: {},
    });

    const runOneSnapshot = async (cfg: AppConfig) => {
      const worker = await startWorker(cfg, () => restoreConnector);
      try {
        clock.advanceBy(60_000);
        expect((await refresh(restoreSysCode)).status).toBe("done");
      } finally {
        await worker.stop();
      }
    };

    try {
      // 1. Global observe ceiling -> no auto-unlink, no restore
      await runOneSnapshot(globalObserveConfig);
      // 2. reconcileRestoreDeletedAccounts: false -> no auto-unlink, no restore
      await runOneSnapshot(optOutConfig);
      // 3. identitySystem -> no auto-unlink, no restore
      await runOneSnapshot(identityConfig);

      const stillLinked = await tdb.appDb
        .selectFrom("external_account")
        .select("person_id")
        .where("id", "=", staleAccount.id)
        .executeTakeFirstOrThrow();
      expect(stillLinked.person_id).toBe(person.id);
      expect(createdCount).toBe(0);

      // Steps 2-3 ran with startWorker (no sync_grant handler) under enforce ceiling, leaving an
      // unconsumed sync_grant queued for the still-linked stale account. Clear it before starting
      // fullWorker so step 4 runs cleanly from refresh(restoreSysCode).
      await apiBoss.deleteQueuedJobs("sync_grant");
      await tdb.ownerDb
        .deleteFrom("outbox_task")
        .where("grant_id", "=", grantRow.id)
        .where("operation", "=", "sync_grant")
        .execute();

      // 4. Effective enforce on non-identity system -> unlinks stale account, runs sync_grant -> ensure_account -> re-grants membership
      const fullWorker = createWorker({
        config: enforceConfig,
        db: tdb.appDb,
        clock,
        boss,
        resolveConnector: () => restoreConnector,
        port: 0,
        hostname: "127.0.0.1",
        pollingIntervalSeconds: 0.5,
        schedules: [],
      });
      await fullWorker.start();
      try {
        clock.advanceBy(60_000);
        expect((await refresh(restoreSysCode)).status).toBe("done");

        // Wait until a new external_account is linked to person and membership is granted
        const deadline = Date.now() + 25_000;
        while (Date.now() < deadline) {
          const linked = await tdb.appDb
            .selectFrom("external_account")
            .select(["id", "external_id"])
            .where("system_id", "=", sysRow.id)
            .where("person_id", "=", person.id)
            .executeTakeFirst();
          const granted =
            linked?.external_id === "gl-recreated-1" &&
            (await restoreConnector.listMembers("group:eng")).some(
              (m) => m.account.externalId === "gl-recreated-1",
            );
          if (granted) break;
          await Bun.sleep(100);
        }

        const oldRow = await tdb.appDb
          .selectFrom("external_account")
          .select("person_id")
          .where("id", "=", staleAccount.id)
          .executeTakeFirstOrThrow();
        expect(oldRow.person_id).toBeNull();

        const newRow = await tdb.appDb
          .selectFrom("external_account")
          .select(["external_id", "person_id"])
          .where("system_id", "=", sysRow.id)
          .where("person_id", "=", person.id)
          .executeTakeFirst();
        expect(newRow).toEqual({ external_id: "gl-recreated-1", person_id: person.id });
        expect(createdCount).toBe(1);

        const members = await restoreConnector.listMembers("group:eng");
        expect(members.some((m) => m.account.externalId === "gl-recreated-1")).toBe(true);

        const unlinkAudit = await tdb.appDb
          .selectFrom("audit_event")
          .select(["actor_kind", "action", "details"])
          .where("object_type", "=", "external_account")
          .where("object_id", "=", staleAccount.id)
          .where("action", "=", "external_account.unlinked")
          .execute();
        expect(unlinkAudit).toHaveLength(1);
        expect(unlinkAudit[0]).toMatchObject({
          actor_kind: "system",
          action: "external_account.unlinked",
          details: { method: "reconcile_deleted_restore", personId: Number(person.id) },
        });
      } finally {
        await fullWorker.stop();
      }
    } finally {
      await tdb.ownerDb.deleteFrom("outbox_task").where("system_id", "=", sysRow.id).execute();
      await tdb.ownerDb.deleteFrom("outbox_task").where("grant_id", "=", grantRow.id).execute();
      await tdb.ownerDb.deleteFrom("drift_event").where("entitlement_id", "=", entRow.id).execute();
      await tdb.ownerDb.deleteFrom("reconcile_run").where("system_id", "=", sysRow.id).execute();
      await tdb.ownerDb.deleteFrom("access_grant").where("id", "=", grantRow.id).execute();
      await tdb.ownerDb.deleteFrom("entitlement").where("id", "=", entRow.id).execute();
      await tdb.ownerDb.deleteFrom("external_object").where("system_id", "=", sysRow.id).execute();
      await tdb.ownerDb.deleteFrom("external_account").where("system_id", "=", sysRow.id).execute();
      await tdb.ownerDb.deleteFrom("person").where("id", "=", person.id).execute();
      await tdb.ownerDb.deleteFrom("target_system").where("id", "=", sysRow.id).execute();
    }
  }, 60_000);

  it("enqueues direct_role resolve_drift after snapshot under effective enforce and skips under global DOPUSK_RECONCILE_CEILING=observe", async () => {
    const kcCode = "kc-reconcile-direct";
    const makeKcConfig = (globalCeiling?: "observe" | "off"): AppConfig =>
      loadConfig(
        {
          DOPUSK_ENV: "test",
          DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
          DOPUSK_AUTH_IDENTITY_SYSTEM: "fake-sys",
          DOPUSK_DATABASE_URL: tdb.appUrl,
          DOPUSK_OIDC_CLIENT_SECRET: "oidc-secret",
          KC_SECRET_ONE: "s1",
          KC_SECRET_TWO: "s2",
          ...(globalCeiling ? { DOPUSK_RECONCILE_CEILING: globalCeiling } : {}),
        },
        {
          profile: "worker",
          yaml: [
            "app:",
            "  baseUrl: https://dopusk.example.com",
            "auth:",
            "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
            "  identitySystem: fake-sys",
            "systems:",
            "  - code: fake-sys",
            "    name: Fake System",
            "    type: keycloak",
            "    connection: { baseUrl: https://idp.example.com, realm: fake, clientId: svc }",
            "    secrets: { clientSecret: KC_SECRET_ONE }",
            "  - code: kc-reconcile-direct",
            "    name: KC Reconcile Direct",
            "    type: keycloak",
            "    reconcileCeiling: enforce",
            "    connection: { baseUrl: https://idp.example.com, realm: main, clientId: svc }",
            "    secrets: { clientSecret: KC_SECRET_TWO }",
          ].join("\n"),
        },
      );

    const effectiveEnforceCfg = makeKcConfig();
    const globalObserveCfg = makeKcConfig("observe");
    await syncTargetSystems(tdb.ownerDb, effectiveEnforceCfg.systems);
    const kcSys = await tdb.ownerDb
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", kcCode)
      .executeTakeFirstOrThrow();

    const person = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "kc.worker.reconcile",
        full_name: "KC Worker Reconcile",
        email: "kc.worker.reconcile@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: kcSys.id,
        code: "kc-rec-viewer",
        name: "KC Rec Viewer",
        external_ref: JSON.stringify({ object: "/kc-rec-viewer", realmRoles: ["app-viewer"] }),
        reconcile_mode: "enforce",
      })
      .execute();

    const kcStub = new SnapshotConnector({
      accounts: [{ externalId: "u-rec-1", login: "kc.worker.reconcile" }],
      groups: { "/kc-rec-viewer": "KC Rec Viewer" },
      members: {},
    });
    const origListObjects = kcStub.listObjects.bind(kcStub);
    kcStub.listObjects = async () => {
      const base = await origListObjects();
      return base.map((obj) =>
        obj.kind === "account" && obj.externalId === "u-rec-1"
          ? {
              ...obj,
              attrs: {
                ...obj.attrs,
                email: "kc.worker.reconcile@example.com",
                enabled: true,
                directRoles: ["realm:app-viewer"],
              },
            }
          : obj,
      );
    };

    // 1. Global DOPUSK_RECONCILE_CEILING=observe overrides system enforce -> opens drift, 0 resolve_drift tasks.
    const observeWorker = await startWorker(globalObserveCfg, () => kcStub);
    try {
      expect((await refresh(kcCode)).status).toBe("done");
    } finally {
      await observeWorker.stop();
    }

    const driftRow = await tdb.appDb
      .selectFrom("drift_event")
      .innerJoin("external_account", "external_account.id", "drift_event.external_account_id")
      .select(["drift_event.id", "drift_event.kind"])
      .where("external_account.system_id", "=", kcSys.id)
      .where("drift_event.kind", "=", "direct_role")
      .where("drift_event.resolved_at", "is", null)
      .executeTakeFirstOrThrow();

    const tasksUnderGlobalObserve = await tdb.appDb
      .selectFrom("outbox_task")
      .select("id")
      .where("drift_event_id", "=", driftRow.id)
      .execute();
    expect(tasksUnderGlobalObserve).toEqual([]);

    // 2. Effective enforce -> enqueues resolve_drift task.
    const enforceWorker = await startWorker(effectiveEnforceCfg, () => kcStub);
    try {
      clock.advanceBy(60_000);
      expect((await refresh(kcCode)).status).toBe("done");
    } finally {
      await enforceWorker.stop();
    }

    const tasksUnderEnforce = await tdb.appDb
      .selectFrom("outbox_task")
      .select(["operation", "drift_event_id", "requested_by"])
      .where("drift_event_id", "=", driftRow.id)
      .execute();
    expect(tasksUnderEnforce).toEqual([
      { operation: "resolve_drift", drift_event_id: driftRow.id, requested_by: null },
    ]);

    const kcRunIds = (
      await tdb.ownerDb
        .selectFrom("reconcile_run")
        .select("id")
        .where("system_id", "=", kcSys.id)
        .execute()
    ).map((row) => row.id);
    await tdb.ownerDb.deleteFrom("outbox_task").where("drift_event_id", "=", driftRow.id).execute();
    await tdb.ownerDb.deleteFrom("outbox_task").where("system_id", "=", kcSys.id).execute();
    if (kcRunIds.length > 0) {
      await tdb.ownerDb.deleteFrom("drift_event").where("run_id", "in", kcRunIds).execute();
    }
    await tdb.ownerDb.deleteFrom("reconcile_run").where("system_id", "=", kcSys.id).execute();
    await tdb.ownerDb.deleteFrom("entitlement").where("system_id", "=", kcSys.id).execute();
    await tdb.ownerDb.deleteFrom("external_object").where("system_id", "=", kcSys.id).execute();
    await tdb.ownerDb.deleteFrom("external_account").where("system_id", "=", kcSys.id).execute();
    await tdb.ownerDb.deleteFrom("person").where("id", "=", person.id).execute();
    await tdb.ownerDb.deleteFrom("target_system").where("id", "=", kcSys.id).execute();
  }, 60_000);
});
