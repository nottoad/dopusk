import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { KeycloakSecretRejectedError } from "@dopusk/connector-keycloak";
import { type ConnectionCheck, ConnectorError } from "@dopusk/connector-kit";
import { FakeConnector } from "@dopusk/connector-kit/testing";
import { createOutbox } from "@dopusk/core";
import {
  createApiBoss,
  type DopuskDatabase,
  grantAppRolePrivileges,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { initObservability, type ObservabilityRuntime } from "@dopusk/observability";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { createWorker, type WorkerRuntime } from "../src/index";
import { createWorkerMetricsMonitor } from "../src/metrics";

const REPO_ROOT = resolve(import.meta.dir, "../../..");

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_APP_LANGUAGE: "en",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "worker-metrics-session-secret-32-bytes",
  DOPUSK_OIDC_CLIENT_SECRET: "worker-metrics-oidc-secret-value",
  DOPUSK_KEYCLOAK_CLIENT_SECRET: "worker-metrics-kc-secret-value",
};

function makeTestConfig(dbUrl: string = TEST_ENV.DOPUSK_DATABASE_URL ?? ""): AppConfig {
  return loadConfig(
    { ...TEST_ENV, DOPUSK_DATABASE_URL: dbUrl },
    {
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
    reconcileCeiling: observe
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
    },
  );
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

function collectSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(full);
    }
  }
  return files;
}

function collectRegisteredPrometheusMetrics(): Set<string> {
  const names = new Set<string>();
  const re = /\bcreate(Counter|Gauge|ObservableGauge|Histogram)\(\s*["'`]([a-z0-9_]+)["'`]/g;
  for (const root of ["packages", "apps"]) {
    const srcDirs = readdirSync(join(REPO_ROOT, root), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(REPO_ROOT, root, entry.name, "src"));
    for (const srcDir of srcDirs) {
      for (const file of collectSourceFiles(srcDir)) {
        const content = readFileSync(file, "utf8");
        for (const match of content.matchAll(re)) {
          const kind = match[1];
          const metricName = match[2];
          if (!kind || !metricName) {
            continue;
          }
          if (kind === "Counter") {
            names.add(`${metricName}_total`);
          } else if (kind === "Histogram") {
            names.add(`${metricName}_bucket`);
            names.add(`${metricName}_sum`);
            names.add(`${metricName}_count`);
          } else {
            names.add(metricName);
          }
        }
      }
    }
  }
  return names;
}

function findHardcodedDashboardMetricNames(rawJson: string): string[] {
  const dashboard = JSON.parse(rawJson) as {
    panels?: Array<{ targets?: Array<{ expr?: string }> }>;
  };
  const found = new Set<string>();
  const re = /\bdopusk_([a-z0-9_]+)/g;
  for (const panel of dashboard.panels ?? []) {
    for (const target of panel.targets ?? []) {
      const expr = target.expr ?? "";
      for (const match of expr.matchAll(re)) {
        if (match[0]) {
          found.add(match[0]);
        }
      }
    }
  }
  return [...found].sort();
}

function extractDashboardMetricNames(rawJson: string): string[] {
  const dashboard = JSON.parse(rawJson) as {
    panels?: Array<{ targets?: Array<{ expr?: string }> }>;
  };
  const found = new Set<string>();
  const re = /\$\{prefix\}_([a-z0-9_]+)/g;
  for (const panel of dashboard.panels ?? []) {
    for (const target of panel.targets ?? []) {
      const expr = target.expr ?? "";
      for (const match of expr.matchAll(re)) {
        if (match[1]) {
          found.add(match[1]);
        }
      }
    }
  }
  return [...found].sort();
}

function extractRulesMetricNames(rawYaml: string): string[] {
  const parsed = Bun.YAML.parse(rawYaml) as {
    groups?: Array<{ rules?: Array<{ expr?: string }> }>;
  };
  const found = new Set<string>();
  const re = /\bdopusk_([a-z0-9_]+)/g;
  for (const group of parsed.groups ?? []) {
    for (const rule of group.rules ?? []) {
      const expr = rule.expr ?? "";
      for (const match of expr.matchAll(re)) {
        if (match[1]) {
          found.add(match[1]);
        }
      }
    }
  }
  return [...found].sort();
}

class FailingConnector extends FakeConnector {
  nextGrantError: Error | undefined;
  nextEntitlementError: Error | undefined;
  nextCheckResult: ConnectionCheck | undefined;

  override async check(): Promise<ConnectionCheck> {
    if (this.nextCheckResult) {
      const result = this.nextCheckResult;
      this.nextCheckResult = undefined;
      return result;
    }
    return super.check();
  }

  override async grant(
    account: { externalId: string; login?: string },
    ref: { object: string },
    options?: { expiresAt?: Date },
  ) {
    if (this.nextGrantError) {
      const err = this.nextGrantError;
      this.nextGrantError = undefined;
      throw err;
    }
    return super.grant(account, ref, options);
  }

  async ensureEntitlement(_ref: { object: string }): Promise<{ result: "changed" | "already" }> {
    if (this.nextEntitlementError) {
      const err = this.nextEntitlementError;
      this.nextEntitlementError = undefined;
      throw err;
    }
    return { result: "already" };
  }
}

describe("dashboard, alert rules, and worker operational metrics", () => {
  let tdb: TestDatabase;
  let apiBoss: PgBoss;
  let worker: WorkerRuntime;
  let obs: ObservabilityRuntime;
  let connector: FailingConnector;
  const clock = new ManualClock("2026-09-10T10:00:00.000Z");

  let systemId: string;
  let personId: string;
  let entitlementId: string;
  let pendingGrantId: string;
  let queuedDriftTaskId: string;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);

    const config = makeTestConfig(tdb.appUrl);
    await syncTargetSystems(tdb.ownerDb, config.systems);

    const sys = await tdb.ownerDb
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", "keycloak")
      .executeTakeFirstOrThrow();
    systemId = sys.id;

    const person = await tdb.ownerDb
      .insertInto("person")
      .values({
        login: "metrics-user",
        full_name: "Metrics User",
        email: "metrics-user@example.com",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    personId = person.id;

    await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: systemId,
        external_id: "ext-metrics-user",
        login: "metrics-user",
        person_id: personId,
        created_by_dopusk: false,
      })
      .execute();

    const entitlement = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: systemId,
        code: "metrics-group",
        name: "Metrics Group",
        external_ref: { object: "/metrics-group" },
        approval_class: "standard",
        term_policy: "perpetual",
        reconcile_mode: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    entitlementId = entitlement.id;

    const reqPending = await tdb.ownerDb
      .insertInto("request")
      .values({
        kind: "access",
        author_id: personId,
        beneficiary_id: personId,
        justification: "Pending request for metrics",
        status: "pending",
        created_at: new Date("2026-09-10T09:50:00.000Z"),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const item = await tdb.ownerDb
      .insertInto("request_item")
      .values({
        request_id: reqPending.id,
        entitlement_id: entitlementId,
        kind: "grant",
        status: "approved",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await tdb.ownerDb
      .insertInto("request")
      .values({
        kind: "access",
        author_id: personId,
        beneficiary_id: personId,
        justification: "Completed request for metrics",
        status: "completed",
        created_at: new Date("2026-09-10T09:00:00.000Z"),
        closed_at: new Date("2026-09-10T09:05:00.000Z"),
      })
      .execute();

    await tdb.ownerDb
      .insertInto("request")
      .values({
        kind: "access",
        author_id: personId,
        beneficiary_id: personId,
        justification: "Standalone pending request for metrics",
        status: "pending",
        created_at: new Date("2026-09-10T09:52:00.000Z"),
      })
      .execute();

    const grant = await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: personId,
        entitlement_id: entitlementId,
        request_item_id: item.id,
        origin: "request",
        status: "pending",
        valid_from: new Date("2026-09-10T09:55:00.000Z"),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    pendingGrantId = grant.id;

    const account = await tdb.ownerDb
      .selectFrom("external_account")
      .select("id")
      .where("person_id", "=", personId)
      .executeTakeFirstOrThrow();

    const reconcileRun = await tdb.ownerDb
      .insertInto("reconcile_run")
      .values({
        system_id: systemId,
        ceiling: "observe",
        status: "done",
        started_at: new Date("2026-09-10T09:57:00.000Z"),
        finished_at: new Date("2026-09-10T09:57:10.000Z"),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const driftRow = await tdb.ownerDb
      .insertInto("drift_event")
      .values({
        run_id: reconcileRun.id,
        entitlement_id: entitlementId,
        kind: "extra",
        external_account_id: account.id,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await tdb.ownerDb
      .insertInto("external_object")
      .values({
        system_id: systemId,
        kind: "group",
        external_id: "/metrics-group",
        parent_external_id: "",
        name: "Metrics Group",
        seen_at: new Date("2026-09-10T09:57:00.000Z"),
      })
      .execute();

    // Seed an older queued resolve_drift row to verify queue depth & age.
    queuedDriftTaskId = (
      await tdb.ownerDb
        .insertInto("outbox_task")
        .values({
          operation: "resolve_drift",
          drift_event_id: driftRow.id,
          idempotency_key: "metrics-test-queued-drift",
          status: "queued",
          created_at: new Date("2026-09-10T09:58:00.000Z"),
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    obs = await initObservability({
      component: "worker",
      config,
      metricsHost: "127.0.0.1",
      metricsPort: 0,
      writeLogLine: () => {},
    });

    connector = new FailingConnector();
    apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    // The worker fails a queued row that has no pending pg-boss job; a delayed job keeps it queued.
    await apiBoss.send("resolve_drift", { taskId: queuedDriftTaskId }, { startAfter: 86_400 });

    worker = createWorker({
      config,
      db: tdb.appDb,
      clock,
      observability: obs,
      resolveConnector: () => connector,
      schedules: [],
      port: 0,
      hostname: "127.0.0.1",
      pollingIntervalSeconds: 0.5,
      metricsRefreshIntervalMs: 100,
    });
    await worker.start();
  }, 120_000);

  afterAll(async () => {
    await worker?.stop();
    await apiBoss?.stop();
    await obs?.shutdown();
    await tdb?.stop();
  }, 60_000);

  it("initializes connector error and secret-rejection counters to zero at worker startup", async () => {
    const metricsRes = await fetch(`http://127.0.0.1:${obs.metricsPort}/metrics`);
    expect(metricsRes.status).toBe(200);
    const body = await metricsRes.text();

    expect(body).toContain('dopusk_connector_errors_total{system="keycloak",kind="retryable"} 0');
    expect(body).toContain('dopusk_connector_errors_total{system="keycloak",kind="permanent"} 0');
    expect(body).toContain(
      'dopusk_connector_secret_rejected_total{system="keycloak",credential="client_secret"} 0',
    );
    expect(body).toContain('dopusk_outbox_attempts_total{operation="sync_grant"} 0');
    expect(body).toContain('dopusk_outbox_attempts_total{operation="apply_entitlement"} 0');
  });

  it("exposes operational gauges and connector error/secret-rejection counters on /metrics", async () => {
    const outbox = createOutbox({ boss: apiBoss, outboxConfig: makeTestConfig(tdb.appUrl).outbox });
    connector.nextGrantError = new KeycloakSecretRejectedError("Invalid client secret");
    const grantTask = await tdb.appDb.transaction().execute((trx) =>
      outbox.enqueue(trx, {
        operation: "sync_grant",
        grantId: pendingGrantId,
        idempotencyKey: "metrics-test-sync-grant-secret-rejected",
      }),
    );

    await waitUntil(async () => {
      const row = await tdb.appDb
        .selectFrom("outbox_task")
        .select("status")
        .where("id", "=", grantTask.id)
        .executeTakeFirst();
      return row?.status === "failed";
    });

    connector.nextEntitlementError = new ConnectorError(
      "retryable",
      "system_unavailable",
      "Keycloak timed out",
    );
    const applyTask = await tdb.appDb.transaction().execute((trx) =>
      outbox.enqueue(trx, {
        operation: "apply_entitlement",
        entitlementId,
        idempotencyKey: "metrics-test-apply-entitlement-retryable",
        requestedBy: personId,
      }),
    );

    await waitUntil(async () => {
      const row = await tdb.appDb
        .selectFrom("outbox_task")
        .select("status")
        .where("id", "=", applyTask.id)
        .executeTakeFirst();
      return row?.status === "done";
    });
    const applied = await tdb.appDb
      .selectFrom("outbox_task")
      .select("result")
      .where("id", "=", applyTask.id)
      .executeTakeFirstOrThrow();
    expect(applied.result).toMatchObject({ result: "already" });

    let body = "";
    await waitUntil(async () => {
      const metricsRes = await fetch(`http://127.0.0.1:${obs.metricsPort}/metrics`);
      if (metricsRes.status !== 200) {
        return false;
      }
      body = await metricsRes.text();
      return (
        body.includes('dopusk_requests_by_status{status="failed"} 1') &&
        body.includes('dopusk_connector_errors_total{system="keycloak",kind="retryable"} 1')
      );
    });

    expect(body).toContain('dopusk_requests_by_status{status="pending"} 1');
    expect(body).toContain('dopusk_requests_by_status{status="completed"} 1');
    expect(body).toContain('dopusk_requests_by_status{status="failed"} 1');
    expect(body).toContain('dopusk_requests_by_status{status="rejected"} 0');
    expect(body).toContain('dopusk_open_drift{system="keycloak",kind="extra"} 1');
    expect(body).toContain('dopusk_open_drift{system="keycloak",kind="missing"} 0');
    expect(body).toContain('dopusk_system_snapshot_age_seconds{system="keycloak"} 180');
    expect(body).toContain('dopusk_outbox_queue_depth{operation="resolve_drift"} 1');
    expect(body).toContain("dopusk_outbox_oldest_pending_age_seconds 120");
    expect(body).toContain('dopusk_connector_errors_total{system="keycloak",kind="permanent"} 1');
    expect(body).toContain('dopusk_connector_errors_total{system="keycloak",kind="retryable"} 1');
    expect(body).toContain(
      'dopusk_connector_secret_rejected_total{system="keycloak",credential="client_secret"} 1',
    );
    expect(body).toContain('dopusk_outbox_attempts_total{operation="sync_grant"} 1');
    expect(body).toContain('dopusk_outbox_attempts_total{operation="apply_entitlement"} 2');
  }, 30_000);

  it("increments connector_secret_rejected when check_connection reports missing authentication permission", async () => {
    const outbox = createOutbox({ boss: apiBoss, outboxConfig: makeTestConfig(tdb.appUrl).outbox });
    connector.nextCheckResult = {
      reachable: true,
      error: { code: "system_denied" },
      missingPermissions: ["authentication"],
      warnings: [],
    };

    const checkTask = await tdb.appDb.transaction().execute((trx) =>
      outbox.enqueue(trx, {
        operation: "check_connection",
        systemId,
        idempotencyKey: "metrics-test-check-connection-auth-rejected",
      }),
    );

    await waitUntil(async () => {
      const row = await tdb.appDb
        .selectFrom("outbox_task")
        .select("status")
        .where("id", "=", checkTask.id)
        .executeTakeFirst();
      return row?.status === "done";
    });

    let body = "";
    await waitUntil(async () => {
      const res = await fetch(`http://127.0.0.1:${obs.metricsPort}/metrics`);
      if (res.status !== 200) {
        return false;
      }
      body = await res.text();
      return body.includes(
        'dopusk_connector_secret_rejected_total{system="keycloak",credential="client_secret"} 2',
      );
    });

    expect(body).toContain(
      'dopusk_connector_secret_rejected_total{system="keycloak",credential="client_secret"} 2',
    );
  }, 30_000);

  it("coalesces burst onOutcome refreshes under single-flight and bounds done refresh_snapshot queries", async () => {
    const emptySys = await tdb.ownerDb
      .insertInto("target_system")
      .values({ code: "gitlab-empty", name: "GitLab Empty", connector_type: "gitlab", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();

    await tdb.ownerDb
      .insertInto("outbox_task")
      .values([
        {
          operation: "refresh_snapshot",
          system_id: emptySys.id,
          idempotency_key: "metrics-test-done-snap-1",
          status: "done",
          finished_at: new Date("2026-09-10T09:50:00.000Z"),
          result: { snapshotAt: "2026-09-10T09:50:00.000Z" },
        },
        {
          operation: "refresh_snapshot",
          system_id: emptySys.id,
          idempotency_key: "metrics-test-done-snap-2",
          status: "done",
          finished_at: new Date("2026-09-10T09:59:00.000Z"),
          result: { snapshotAt: "2026-09-10T09:59:00.000Z" },
        },
      ])
      .execute();

    let totalQueries = 0;
    let activeQueries = 0;
    let maxConcurrentQueries = 0;
    const doneTaskQueries: Array<{
      distinctOnCalled: boolean;
      limitValue: number | undefined;
      rowCount: number;
    }> = [];

    const wrapBuilder = (
      target: object,
      table: string,
      state: { distinctOnCalled: boolean; limitValue: number | undefined; hasDoneFilter: boolean },
    ): object =>
      new Proxy(target, {
        get(obj, prop, receiver) {
          if (prop === "distinctOn") {
            return (...args: unknown[]) => {
              state.distinctOnCalled = true;
              const fn = Reflect.get(obj, prop, receiver) as (...a: unknown[]) => object;
              return wrapBuilder(fn.apply(obj, args), table, state);
            };
          }
          if (prop === "limit") {
            return (limitVal: number) => {
              state.limitValue = limitVal;
              const fn = Reflect.get(obj, prop, receiver) as (n: number) => object;
              return wrapBuilder(fn.call(obj, limitVal), table, state);
            };
          }
          if (prop === "where") {
            return (...args: unknown[]) => {
              if (table === "outbox_task" && args[0] === "status" && args[2] === "done") {
                state.hasDoneFilter = true;
              }
              const fn = Reflect.get(obj, prop, receiver) as (...a: unknown[]) => object;
              return wrapBuilder(fn.apply(obj, args), table, state);
            };
          }
          if (prop === "execute" || prop === "executeTakeFirst") {
            const fn = Reflect.get(obj, prop, receiver) as () => Promise<unknown>;
            return async () => {
              totalQueries += 1;
              activeQueries += 1;
              maxConcurrentQueries = Math.max(maxConcurrentQueries, activeQueries);
              try {
                await Bun.sleep(25);
                const result = await fn.call(obj);
                if (table === "outbox_task" && state.hasDoneFilter && Array.isArray(result)) {
                  doneTaskQueries.push({
                    distinctOnCalled: state.distinctOnCalled,
                    limitValue: state.limitValue,
                    rowCount: result.length,
                  });
                }
                return result;
              } finally {
                activeQueries -= 1;
              }
            };
          }
          const value = Reflect.get(obj, prop, receiver);
          if (typeof value === "function") {
            return (...args: unknown[]) => {
              const next = (value as (...a: unknown[]) => unknown).apply(obj, args);
              return next && typeof next === "object" ? wrapBuilder(next, table, state) : next;
            };
          }
          return value;
        },
      });

    const instrumentedDb = new Proxy(tdb.appDb, {
      get(obj, prop, receiver) {
        if (prop === "selectFrom") {
          return (table: string) => {
            const fn = Reflect.get(obj, prop, receiver) as (t: string) => object;
            return wrapBuilder(fn.call(obj, table), table, {
              distinctOnCalled: false,
              limitValue: undefined,
              hasDoneFilter: false,
            });
          };
        }
        return Reflect.get(obj, prop, receiver);
      },
    }) as DopuskDatabase;

    const monitor = createWorkerMetricsMonitor({
      db: instrumentedDb,
      clock,
      config: makeTestConfig(tdb.appUrl),
    });

    try {
      const wrapped = monitor.wrapOutboxMetrics();
      for (let i = 0; i < 10; i += 1) {
        wrapped.onOutcome?.("notify", "done");
      }

      await waitUntil(() => totalQueries > 0 && activeQueries === 0, 5_000, 20);
      await Bun.sleep(200);
      await waitUntil(() => activeQueries === 0, 5_000, 20);

      // Single-flight keeps at most one refresh cycle (<= 6 concurrent queries) instead of 10 * 5 = 50.
      expect(maxConcurrentQueries).toBeLessThanOrEqual(6);
      expect(totalQueries).toBeLessThanOrEqual(16);

      expect(doneTaskQueries.length).toBeGreaterThanOrEqual(1);
      for (const query of doneTaskQueries) {
        expect(query.distinctOnCalled).toBe(true);
        expect(query.limitValue).toBe(1);
        expect(query.rowCount).toBe(1);
      }
    } finally {
      monitor.stop();
      await tdb.ownerDb.deleteFrom("outbox_task").where("system_id", "=", emptySys.id).execute();
      await tdb.ownerDb.deleteFrom("target_system").where("id", "=", emptySys.id).execute();
    }
  }, 30_000);

  it("refreshes expired_grants_unrevoked on the worker metrics timer without expiry schedule or sync_grant", async () => {
    const expiredGrant = await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: personId,
        entitlement_id: entitlementId,
        origin: "import",
        status: "active",
        valid_from: new Date("2026-09-01T00:00:00.000Z"),
        expires_at: new Date("2026-09-09T00:00:00.000Z"),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    try {
      let body = "";
      await waitUntil(async () => {
        const res = await fetch(`http://127.0.0.1:${obs.metricsPort}/metrics`);
        if (res.status !== 200) {
          return false;
        }
        body = await res.text();
        return body.includes("dopusk_expired_grants_unrevoked 1");
      }, 3_000);

      expect(body).toContain("dopusk_expired_grants_unrevoked 1");
    } finally {
      await tdb.ownerDb.deleteFrom("access_grant").where("id", "=", expiredGrant.id).execute();
    }

    await waitUntil(async () => {
      const res = await fetch(`http://127.0.0.1:${obs.metricsPort}/metrics`);
      if (res.status !== 200) {
        return false;
      }
      return (await res.text()).includes("dopusk_expired_grants_unrevoked 0");
    }, 3_000);
  }, 15_000);

  it("records last successful run timestamp for worker schedules and ignores failed runs", async () => {
    let okRuns = 0;
    let failRuns = 0;
    await worker.schedule("test.metrics.ok", "0 0 1 1 *", async () => {
      okRuns += 1;
    });
    await worker.schedule("test.metrics.fail", "0 0 1 1 *", async () => {
      failRuns += 1;
      throw new Error("schedule failed");
    });

    await worker.boss.send("test.metrics.ok", {}, { retryLimit: 0 });
    await worker.boss.send("test.metrics.fail", {}, { retryLimit: 0 });

    await waitUntil(() => okRuns === 1 && failRuns === 1, 10_000);

    const expectedTimestamp = clock.now().getTime() / 1000;
    const res = await fetch(`http://127.0.0.1:${obs.metricsPort}/metrics`);
    expect(res.status).toBe(200);
    const body = await res.text();

    expect(body).toContain(
      `dopusk_worker_schedule_last_success_timestamp_seconds{schedule="test.metrics.ok"} ${expectedTimestamp}`,
    );
    expect(body).not.toContain('schedule="test.metrics.fail"');
  }, 15_000);

  it("matches every dashboard and alert rule metric name against the application registry", () => {
    const registered = collectRegisteredPrometheusMetrics();
    const dashboardJson = readFileSync(join(REPO_ROOT, "deploy/dashboards/dopusk.json"), "utf8");
    const rulesYaml = readFileSync(join(REPO_ROOT, "deploy/rules/dopusk.rules.yaml"), "utf8");

    const dashboardMetrics = extractDashboardMetricNames(dashboardJson);
    const ruleMetrics = extractRulesMetricNames(rulesYaml);

    expect(dashboardMetrics.length).toBeGreaterThanOrEqual(10);
    expect(ruleMetrics.length).toBeGreaterThanOrEqual(7);
    expect(findHardcodedDashboardMetricNames(dashboardJson)).toEqual([]);

    const missingFromDashboard = dashboardMetrics.filter((name) => !registered.has(name));
    const missingFromRules = ruleMetrics.filter((name) => !registered.has(name));

    expect(missingFromDashboard).toEqual([]);
    expect(missingFromRules).toEqual([]);

    // Keep Helm chart and compose-full embedded copies identical to the canonical files.
    const chartDashboardJson = readFileSync(
      join(REPO_ROOT, "deploy/chart/files/dopusk.json"),
      "utf8",
    );
    const chartRulesYaml = readFileSync(
      join(REPO_ROOT, "deploy/chart/files/dopusk.rules.yaml"),
      "utf8",
    );
    const composeFullRulesYaml = readFileSync(
      join(REPO_ROOT, "deploy/compose/full/prometheus/dopusk.rules.yaml"),
      "utf8",
    );
    expect(chartDashboardJson).toBe(dashboardJson);
    expect(chartRulesYaml).toBe(rulesYaml);
    expect(composeFullRulesYaml).toBe(rulesYaml);
  });
});
