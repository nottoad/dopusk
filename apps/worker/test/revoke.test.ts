import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { type Connector, ConnectorError } from "@dopusk/connector-kit";
import { FakeConnector } from "@dopusk/connector-kit/testing";
import {
  type Actor,
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  createOutbox,
  createRequest,
  decideRequestItemWithExtension,
  retryGrant,
} from "@dopusk/core";
import {
  createApiBoss,
  createWorkerBoss,
  grantAppRolePrivileges,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { createNotifier } from "@dopusk/notify";
import { initObservability, type ObservabilityRuntime } from "@dopusk/observability";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { createWorker, EXPIRY_SCHEDULE, type WorkerRuntime } from "../src/index";

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_APP_LANGUAGE: "en",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "worker-revoke-session-secret-32-bytes",
  DOPUSK_OIDC_CLIENT_SECRET: "worker-revoke-oidc-secret-value",
  DOPUSK_KEYCLOAK_CLIENT_SECRET: "worker-revoke-kc-secret-value",
};

function makeTestConfig(expiryEvery = "5m"): AppConfig {
  return loadConfig(TEST_ENV, {
    profile: "worker",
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
      clientId: dopusk-svc
    secrets:
      clientSecretEnv: DOPUSK_KEYCLOAK_CLIENT_SECRET
    reconcileCeiling: enforce
lifecycle:
  expiryEvery: ${expiryEvery}
notify:
  channels:
    - name: test-log
      adapter: log
  routes:
    "*": test-log
outbox:
  retryLimit: 1
  retryDelay: 1s
  retryDelayMax: 1s
`,
  });
}

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 15_000,
  intervalMs = 50,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await Bun.sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

class ControllableRevokeConnector extends FakeConnector {
  failRevokeWith: ConnectorError | undefined;
  readonly revokedObjects: string[] = [];

  override async revoke(account: { externalId: string; login?: string }, ref: { object: string }) {
    this.revokedObjects.push(ref.object);
    if (this.failRevokeWith) {
      throw this.failRevokeWith;
    }
    return super.revoke(account, ref);
  }
}

describe("worker expiry schedule and revoke_grant flow", () => {
  let tdb: TestDatabase;
  let apiBoss: PgBoss;
  let worker: WorkerRuntime;
  let obs: ObservabilityRuntime;
  let config: AppConfig;
  const clock = new ManualClock("2026-09-10T10:00:00.000Z");
  let connector: ControllableRevokeConnector;

  let systemId: string;
  let alphaEntId: string;
  let perpetualEntId: string;
  let adminId: string;
  let holderId: string;
  let adminActor: Actor;
  let holderActor: Actor;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);

    config = makeTestConfig("5m");
    obs = await initObservability({
      component: "worker",
      config,
      metricsHost: "127.0.0.1",
      metricsPort: 0,
      writeLogLine: () => {},
    });

    await syncTargetSystems(tdb.appDb, config.systems);
    systemId = (
      await tdb.appDb
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "keycloak")
        .executeTakeFirstOrThrow()
    ).id;

    const insertPerson = async (login: string, fullName: string) =>
      (
        await tdb.appDb
          .insertInto("person")
          .values({
            login,
            full_name: fullName,
            email: `${login}@example.com`,
            kind: "employee",
            status: "active",
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;

    adminId = await insertPerson("wr.admin", "Worker Revoke Admin");
    holderId = await insertPerson("wr.holder", "Worker Revoke Holder");

    await tdb.appDb
      .insertInto("auth_user")
      .values({
        id: "wr-admin-user",
        name: "Worker Revoke Admin",
        email: "wr.admin@example.com",
        role: "admin",
        person_id: adminId,
        locale: "en",
      })
      .execute();

    adminActor = {
      kind: "user",
      userId: "wr-admin-user",
      personId: Number(adminId),
      login: "wr.admin",
      role: "admin",
      locale: "en",
    };
    holderActor = {
      kind: "user",
      userId: "wr-holder-user",
      personId: Number(holderId),
      login: "wr.holder",
      role: "user",
      locale: "en",
    };

    const insertEnt = async (code: string, name: string, object: string) =>
      (
        await tdb.appDb
          .insertInto("entitlement")
          .values({
            system_id: systemId,
            code,
            name,
            external_ref: JSON.stringify({ object }),
            approval_class: "standard",
            term_policy: "perpetual",
            reconcile_mode: "enforce",
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;

    alphaEntId = await insertEnt("wr-alpha", "WR Alpha", "/wr-alpha");
    perpetualEntId = await insertEnt("wr-perp", "WR Perpetual", "/wr-perp");

    await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: systemId,
        external_id: "u-wr-holder",
        login: "wr.holder",
        person_id: holderId,
      })
      .execute();

    connector = new ControllableRevokeConnector({
      accounts: [{ externalId: "u-wr-holder", login: "wr.holder" }],
      groups: { "/wr-alpha": "WR Alpha", "/wr-perp": "WR Perpetual" },
    });

    apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    const workerBoss = createWorkerBoss(tdb.appUrl, {
      superviseIntervalSeconds: 1,
      monitorIntervalSeconds: 1,
    });
    worker = createWorker({
      config,
      db: tdb.appDb,
      clock,
      boss: workerBoss,
      resolveConnector: (): Connector => connector,
      observability: obs,
      port: 0,
      pollingIntervalSeconds: 0.5,
      localConcurrency: 8,
      logger: obs.logger,
      faviconFetch: async () => new Response(null, { status: 404 }),
    });
    await worker.start();
  }, 120_000);

  afterAll(async () => {
    await worker?.stop().catch(() => {});
    await apiBoss?.stop().catch(() => {});
    await obs?.shutdown().catch(() => {});
    await tdb?.stop();
  }, 60_000);

  async function clearOpenGrantsFor(entIds: string[]) {
    await tdb.appDb
      .updateTable("access_grant")
      .set({ status: "revoked", revoked_at: clock.now(), revoke_reason: "manual" })
      .where("entitlement_id", "in", entIds)
      .where("status", "in", ["pending", "active", "revoking"])
      .execute();
  }

  it("registers the 5-minute expiry schedule and revokes an expired grant in FakeConnector using controllable clock, leaving perpetual grant untouched", async () => {
    const schedules = await worker.boss.getSchedules(EXPIRY_SCHEDULE);
    expect(schedules).toMatchObject([{ name: EXPIRY_SCHEDULE, cron: "*/5 * * * *" }]);

    await clearOpenGrantsFor([alphaEntId, perpetualEntId]);
    connector.failRevokeWith = undefined;
    connector.memberships.set("/wr-alpha", new Map([["u-wr-holder", {}]]));
    connector.memberships.set("/wr-perp", new Map([["u-wr-holder", {}]]));

    const t0 = new Date("2026-09-10T10:00:00.000Z");
    clock.set(t0);
    const expiresAt = new Date(t0.getTime() + 5 * 60 * 1000);

    const expiredGrant = await tdb.appDb
      .insertInto("access_grant")
      .values({
        person_id: holderId,
        entitlement_id: alphaEntId,
        origin: "import",
        status: "active",
        valid_from: t0,
        expires_at: expiresAt,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const perpGrant = await tdb.appDb
      .insertInto("access_grant")
      .values({
        person_id: holderId,
        entitlement_id: perpetualEntId,
        origin: "import",
        status: "active",
        valid_from: t0,
        expires_at: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    // Before expiry -> schedule runs to completion and does nothing.
    const beforeJobId = await worker.boss.send(EXPIRY_SCHEDULE, {});
    expect(beforeJobId).not.toBeNull();
    if (beforeJobId) {
      await waitUntil(async () => {
        const job = await worker.boss.getJobById(EXPIRY_SCHEDULE, beforeJobId);
        return job?.state === "completed";
      }, 10_000);
    }
    const beforeRow = await tdb.appDb
      .selectFrom("access_grant")
      .select("status")
      .where("id", "=", expiredGrant.id)
      .executeTakeFirstOrThrow();
    expect(beforeRow.status).toBe("active");

    // Advance controllable clock past expiry (within 6 minutes total window) and trigger schedule.
    clock.set(new Date(expiresAt.getTime() + 30_000));
    await worker.boss.send(EXPIRY_SCHEDULE, {});

    await waitUntil(async () => {
      const row = await tdb.appDb
        .selectFrom("access_grant")
        .select("status")
        .where("id", "=", expiredGrant.id)
        .executeTakeFirst();
      return row?.status === "revoked";
    }, 10_000);

    expect(connector.memberships.get("/wr-alpha")?.has("u-wr-holder") ?? false).toBe(false);
    expect(connector.memberships.get("/wr-perp")?.has("u-wr-holder")).toBe(true);

    const revokedRow = await tdb.appDb
      .selectFrom("access_grant")
      .select(["status", "revoke_reason", "revoked_at"])
      .where("id", "=", expiredGrant.id)
      .executeTakeFirstOrThrow();
    expect(revokedRow.status).toBe("revoked");
    expect(revokedRow.revoke_reason).toBe("expired");
    expect(revokedRow.revoked_at).not.toBeNull();

    const perpRow = await tdb.appDb
      .selectFrom("access_grant")
      .select("status")
      .where("id", "=", perpGrant.id)
      .executeTakeFirstOrThrow();
    expect(perpRow.status).toBe("active");

    const notif = await tdb.appDb
      .selectFrom("notification")
      .select(["event", "recipient_id", "payload"])
      .where("dedupe_key", "=", `grant.revoked:${expiredGrant.id}`)
      .executeTakeFirstOrThrow();
    expect(notif).toMatchObject({
      event: "grant.revoked",
      recipient_id: holderId,
      payload: { reasonCode: "expired" },
    });

    const audits = await tdb.appDb
      .selectFrom("audit_event")
      .select("details")
      .where("object_type", "=", AUDIT_OBJECT_TYPE.ACCESS_GRANT)
      .where("object_id", "=", expiredGrant.id)
      .where("action", "=", AUDIT_ACTION.GRANT_REVOKED)
      .execute();
    expect(audits.length).toBeGreaterThanOrEqual(2);

    const metricsText = await obs.collectMetricsText();
    expect(metricsText).toContain(
      'dopusk_expired_to_revoked_duration_seconds_count{system="keycloak"}',
    );

    // After revocation, a new request for the same pair creates and activates a new grant.
    const notifier = createNotifier({ boss: apiBoss, config, outboxConfig: config.outbox });
    const req = await createRequest(
      tdb.appDb,
      holderActor,
      {
        justification: "Re-request after expiry",
        items: [{ entitlementId: Number(alphaEntId), perpetual: true }],
      },
      {
        clock,
        notify: (trx, ev) => notifier.notify(trx, ev),
      },
    );
    const outbox = createOutbox({ boss: apiBoss, outboxConfig: config.outbox });
    const firstItem = req.items[0];
    if (!firstItem) {
      throw new Error("Expected request item");
    }
    await decideRequestItemWithExtension(
      tdb.appDb,
      adminActor,
      firstItem.id,
      { decision: "approved" },
      {
        clock,
        outbox,
        notify: (trx, ev) => notifier.notify(trx, ev),
      },
      (trx, event) => notifier.notify(trx, event),
    );

    await waitUntil(async () => {
      const active = await tdb.appDb
        .selectFrom("access_grant")
        .select("status")
        .where("person_id", "=", holderId)
        .where("entitlement_id", "=", alphaEntId)
        .where("status", "=", "active")
        .executeTakeFirst();
      return active !== undefined;
    }, 10_000);
    expect(connector.memberships.get("/wr-alpha")?.has("u-wr-holder")).toBe(true);
  }, 30_000);

  it.each(["observe", "enforce", "off"] as const)(
    "expires a grant in %s mode",
    async (mode) => {
      await clearOpenGrantsFor([alphaEntId, perpetualEntId]);
      const path = `/wr-expiry-${mode}`;
      const entitlement = await tdb.appDb
        .insertInto("entitlement")
        .values({
          system_id: systemId,
          code: `wr-expiry-${mode}`,
          name: `Expiry ${mode}`,
          external_ref: JSON.stringify({ object: path }),
          reconcile_mode: mode,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      connector.groups.set(path, `Expiry ${mode}`);
      connector.memberships.set(path, new Map([["u-wr-holder", {}]]));
      const now = clock.now();
      const grant = await tdb.appDb
        .insertInto("access_grant")
        .values({
          person_id: holderId,
          entitlement_id: entitlement.id,
          origin: "import",
          status: "active",
          valid_from: new Date(now.getTime() - 60_000),
          expires_at: now,
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      const jobId = await worker.boss.send(EXPIRY_SCHEDULE, {});
      expect(jobId).not.toBeNull();
      await waitUntil(async () => {
        const job = await worker.boss.getJobById(EXPIRY_SCHEDULE, jobId ?? "");
        return job?.state === "completed";
      });

      const revokeTasks = await tdb.appDb
        .selectFrom("outbox_task")
        .select("id")
        .where("operation", "=", "sync_grant")
        .where("grant_id", "=", grant.id)
        .execute();
      expect(revokeTasks).toHaveLength(mode === "enforce" ? 1 : 0);
      await waitUntil(async () => {
        const row = await tdb.appDb
          .selectFrom("access_grant")
          .select("status")
          .where("id", "=", grant.id)
          .executeTakeFirst();
        return row?.status === "revoked";
      });
      expect(connector.revokedObjects.filter((object) => object === path)).toHaveLength(
        mode === "enforce" ? 1 : 0,
      );
      expect(connector.memberships.get(path)?.has("u-wr-holder")).toBe(mode !== "enforce");

      const revoked = await tdb.appDb
        .selectFrom("access_grant")
        .select(["revoke_reason", "revoked_at"])
        .where("id", "=", grant.id)
        .executeTakeFirstOrThrow();
      expect(revoked).toEqual({ revoke_reason: "expired", revoked_at: now });

      if (mode !== "enforce") {
        const audit = await tdb.appDb
          .selectFrom("audit_event")
          .select("details")
          .where("object_type", "=", AUDIT_OBJECT_TYPE.ACCESS_GRANT)
          .where("object_id", "=", grant.id)
          .where("action", "=", AUDIT_ACTION.GRANT_REVOKED)
          .executeTakeFirstOrThrow();
        expect(audit.details).toMatchObject({
          status: "revoked",
          reason: "expired",
          effectiveMode: mode,
        });
      }

      if (mode === "observe") {
        const outbox = createOutbox({ boss: apiBoss, outboxConfig: config.outbox });
        const snapshot = await tdb.appDb
          .transaction()
          .execute((trx) =>
            outbox.enqueue(trx, { operation: "refresh_snapshot", systemId, requestedBy: null }),
          );
        await waitUntil(async () => {
          const task = await tdb.appDb
            .selectFrom("outbox_task")
            .select("status")
            .where("id", "=", snapshot.id)
            .executeTakeFirst();
          return task?.status === "done";
        });
        const drift = await tdb.appDb
          .selectFrom("drift_event")
          .select("kind")
          .where("entitlement_id", "=", entitlement.id)
          .where("resolved_at", "is", null)
          .executeTakeFirstOrThrow();
        expect(drift.kind).toBe("extra");
      }
    },
    30_000,
  );

  it("keeps expired grant in revoking when target system is unavailable, grows expired_grants_unrevoked metric, and recovers on retry", async () => {
    await clearOpenGrantsFor([alphaEntId]);
    connector.memberships.set("/wr-alpha", new Map([["u-wr-holder", {}]]));
    connector.failRevokeWith = new ConnectorError(
      "retryable",
      "system_unavailable",
      "Keycloak down",
    );

    const now = clock.now();
    const expiredGrant = await tdb.appDb
      .insertInto("access_grant")
      .values({
        person_id: holderId,
        entitlement_id: alphaEntId,
        origin: "import",
        status: "active",
        valid_from: new Date(now.getTime() - 86_400_000),
        expires_at: new Date(now.getTime() - 1000),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await worker.boss.send(EXPIRY_SCHEDULE, {});

    await waitUntil(async () => {
      const task = await tdb.appDb
        .selectFrom("outbox_task")
        .select(["status", "last_error"])
        .where("grant_id", "=", expiredGrant.id)
        .where("operation", "=", "sync_grant")
        .orderBy("id", "desc")
        .executeTakeFirst();
      return task?.status === "failed" && !task.last_error?.includes("failure handler pending");
    }, 15_000);

    const revokingGrant = await tdb.appDb
      .selectFrom("access_grant")
      .select(["status", "revoke_reason"])
      .where("id", "=", expiredGrant.id)
      .executeTakeFirstOrThrow();
    expect(revokingGrant).toEqual({ status: "revoking", revoke_reason: "expired" });

    const metricsDuringOutage = await obs.collectMetricsText();
    expect(metricsDuringOutage).toContain("dopusk_expired_grants_unrevoked 1");

    // Target system recovers -> admin retries -> grant becomes revoked and metric returns to 0.
    connector.failRevokeWith = undefined;
    const outbox = createOutbox({ boss: apiBoss, outboxConfig: config.outbox });
    await retryGrant(tdb.appDb, adminActor, Number(expiredGrant.id), { clock, outbox });

    await waitUntil(async () => {
      const row = await tdb.appDb
        .selectFrom("access_grant")
        .select("status")
        .where("id", "=", expiredGrant.id)
        .executeTakeFirst();
      return row?.status === "revoked";
    }, 10_000);

    await waitUntil(async () => {
      const text = await obs.collectMetricsText();
      return text.includes("dopusk_expired_grants_unrevoked 0");
    }, 5_000);
    expect(connector.memberships.get("/wr-alpha")?.has("u-wr-holder") ?? false).toBe(false);
  }, 30_000);

  it("revokes 100 simultaneously expired grants via the expiry schedule and sync_grant handler", async () => {
    const bulkEntIds: string[] = [];
    for (let i = 0; i < 100; i += 1) {
      const ent = await tdb.appDb
        .insertInto("entitlement")
        .values({
          system_id: systemId,
          code: `wr-bulk-${i}`,
          name: `WR Bulk ${i}`,
          external_ref: JSON.stringify({ object: `/wr-bulk/${i}` }),
          reconcile_mode: "enforce",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      bulkEntIds.push(ent.id);
      connector.groups.set(`/wr-bulk/${i}`, `WR Bulk ${i}`);
      connector.memberships.set(`/wr-bulk/${i}`, new Map([["u-wr-holder", {}]]));
    }

    connector.failRevokeWith = undefined;
    const now = clock.now();
    await tdb.appDb
      .insertInto("access_grant")
      .values(
        bulkEntIds.map((id) => ({
          person_id: holderId,
          entitlement_id: id,
          origin: "import" as const,
          status: "active" as const,
          valid_from: new Date(now.getTime() - 86_400_000),
          expires_at: new Date(now.getTime() - 5000),
        })),
      )
      .execute();

    await worker.boss.send(EXPIRY_SCHEDULE, {});

    await waitUntil(async () => {
      const rows = await tdb.appDb
        .selectFrom("access_grant")
        .select("id")
        .where("person_id", "=", holderId)
        .where("entitlement_id", "in", bulkEntIds)
        .where("status", "=", "revoked")
        .execute();
      return rows.length === 100;
    }, 45_000);

    for (let i = 0; i < 100; i += 1) {
      expect(connector.memberships.get(`/wr-bulk/${i}`)?.has("u-wr-holder") ?? false).toBe(false);
    }
  }, 60_000);

  it("fires expiry schedule automatically via pg-boss cron", async () => {
    const cronConfig = makeTestConfig("1s");
    const cronEnt = await tdb.appDb
      .insertInto("entitlement")
      .values({
        system_id: systemId,
        code: "wr-cron-ent",
        name: "WR Cron Ent",
        external_ref: JSON.stringify({ object: "/wr-cron" }),
        reconcile_mode: "enforce",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    connector.failRevokeWith = undefined;
    connector.groups.set("/wr-cron", "WR Cron");
    connector.memberships.set("/wr-cron", new Map([["u-wr-holder", {}]]));

    const now = clock.now();
    const grant = await tdb.appDb
      .insertInto("access_grant")
      .values({
        person_id: holderId,
        entitlement_id: cronEnt.id,
        origin: "import",
        status: "active",
        valid_from: new Date(now.getTime() - 60_000),
        expires_at: new Date(now.getTime() - 1000),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const cronBoss = createWorkerBoss(tdb.appUrl, {
      cronMonitorIntervalSeconds: 1,
      cronWorkerIntervalSeconds: 1,
    });
    const cronWorker = createWorker({
      config: cronConfig,
      db: tdb.appDb,
      clock,
      boss: cronBoss,
      resolveConnector: (): Connector => connector,
      port: 0,
      pollingIntervalSeconds: 0.5,
      logger: { info: () => {}, error: () => {}, warn: () => {}, debug: () => {}, fatal: () => {} },
    });

    await cronWorker.start();
    try {
      await waitUntil(async () => {
        const row = await tdb.appDb
          .selectFrom("access_grant")
          .select("status")
          .where("id", "=", grant.id)
          .executeTakeFirst();
        return row?.status === "revoked";
      }, 15_000);
      expect(connector.memberships.get("/wr-cron")?.has("u-wr-holder") ?? false).toBe(false);
    } finally {
      await cronWorker.stop();
    }
  }, 30_000);
});
