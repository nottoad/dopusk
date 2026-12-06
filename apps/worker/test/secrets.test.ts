import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { loadConfig } from "@dopusk/config";
import { createGitLabStub, type GitLabStub } from "@dopusk/connector-gitlab/testing";
import type { ConnectionCheck } from "@dopusk/connector-kit";
import { FakeConnector } from "@dopusk/connector-kit/testing";
import { enqueueOutboxTask } from "@dopusk/core";
import { createApiBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { initObservability, type ObservabilityRuntime } from "@dopusk/observability";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { createSecretExpirySchedule } from "../src/handlers/secrets";
import { createWorker, SECRET_EXPIRY_CRON, SECRET_EXPIRY_SCHEDULE } from "../src/index";

const gitlabToken = "glpat-secret-expiry-test-token-24680"; // gitleaks:allow
const idpSecret = "idp-secret-expiry-test-value";
const secondarySecret = "secondary-secret-expiry-test-value";

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await Bun.sleep(50);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function metricLine(metricsText: string, prefix: string): string | undefined {
  return metricsText
    .split("\n")
    .find((line) => line.startsWith(prefix))
    ?.trim();
}

describe("worker secret expiry schedule", () => {
  let tdb: TestDatabase;
  let gitlabStub: GitLabStub;
  let gitlabSystemId: string;
  let apiBoss: ReturnType<typeof createApiBoss>;
  let worker: ReturnType<typeof createWorker>;
  let clock: ManualClock;
  let obs: ObservabilityRuntime;
  const logLines: string[] = [];

  const logEntries = (): Array<Record<string, unknown>> =>
    logLines.flatMap((line) => {
      try {
        return [JSON.parse(line) as Record<string, unknown>];
      } catch {
        return [];
      }
    });

  const deliveredNotifications = (): Array<Record<string, unknown>> =>
    logEntries().filter((entry) => entry.message === "Notification sent");

  const notificationRows = (event: string) =>
    tdb.appDb
      .selectFrom("notification")
      .selectAll()
      .where("event", "=", event)
      .orderBy("dedupe_key", "asc")
      .execute();

  const latestNotification = async (event: string) =>
    tdb.appDb
      .selectFrom("notification")
      .selectAll()
      .where("event", "=", event)
      .orderBy("id", "desc")
      .limit(1)
      .executeTakeFirstOrThrow();

  const sentNotificationCount = async (event: string): Promise<number> => {
    const rows = await tdb.appDb
      .selectFrom("notification")
      .select("id")
      .where("event", "=", event)
      .where("status", "=", "sent")
      .execute();
    return rows.length;
  };

  const runSchedule = async (): Promise<void> => {
    const jobId = await worker.boss.send(SECRET_EXPIRY_SCHEDULE, {});
    if (!jobId) {
      throw new Error("Schedule job was not enqueued");
    }
    await waitUntil(async () => {
      const job = await worker.boss.getJobById(SECRET_EXPIRY_SCHEDULE, jobId);
      if (job?.state === "failed") {
        throw new Error(`Schedule job failed: ${JSON.stringify(job.output ?? null)}`);
      }
      return job === null || job.state === "completed";
    });
  };

  const disableGitLabAccount = async (login: string, externalId: string): Promise<string> => {
    const task = await tdb.appDb.transaction().execute(async (trx) => {
      const person = await trx
        .insertInto("person")
        .values({
          login,
          full_name: login,
          email: `${login}@example.com`,
          status: "active",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await trx
        .insertInto("external_account")
        .values({
          system_id: gitlabSystemId,
          external_id: externalId,
          login,
          person_id: person.id,
          created_by_dopusk: false,
        })
        .execute();
      return enqueueOutboxTask(trx, apiBoss, {
        operation: "disable_account",
        personId: person.id,
        systemId: gitlabSystemId,
      });
    });
    await waitUntil(async () => {
      const row = await tdb.appDb
        .selectFrom("outbox_task")
        .select("status")
        .where("id", "=", task.id)
        .executeTakeFirstOrThrow();
      return row.status === "done" || row.status === "failed";
    });
    return task.id;
  };

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    await tdb.ownerDb
      .insertInto("setting")
      .values({ key: "defaultLanguage", value: JSON.stringify("en"), revision: 1 })
      .execute();

    const glSys = await tdb.ownerDb
      .insertInto("target_system")
      .values({
        code: "gitlab-main",
        name: "GitLab Main",
        connector_type: "gitlab",
        mark: 0,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    gitlabSystemId = glSys.id;
    await tdb.ownerDb
      .insertInto("target_system")
      .values({ code: "keycloak-idp", name: "Keycloak IdP", connector_type: "keycloak", mark: 1 })
      .execute();

    gitlabStub = createGitLabStub({ token: gitlabToken, tokenExpiresAt: "2026-12-30" });

    const config = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        KC_IDP_SECRET: idpSecret,
        KC_SEC_SECRET: secondarySecret,
        GITLAB_MAIN_TOKEN: gitlabToken,
        GITHUB_APP_PRIVATE_KEY: "github-test-key",
      },
      {
        profile: "worker",
        yaml: `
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
  identitySystem: keycloak-idp
systems:
  - code: keycloak-idp
    name: Keycloak IdP
    type: keycloak
    secretExpiresAt: "2026-12-07"
    connection:
      baseUrl: https://idp.example.com
      realm: main
      clientId: dopusk-connector
    secrets:
      clientSecretEnv: KC_IDP_SECRET
  - code: keycloak-secondary
    name: Keycloak Secondary
    type: keycloak
    connection:
      baseUrl: https://idp2.example.com
      realm: secondary
      clientId: dopusk-connector
    secrets:
      clientSecretEnv: KC_SEC_SECRET
  - code: gitlab-main
    name: GitLab Main
    type: gitlab
    secretExpiresAt: "2027-01-15"
    connection:
      baseUrl: ${gitlabStub.url}
    secrets:
      tokenEnv: GITLAB_MAIN_TOKEN
  - code: github-app
    name: GitHub
    type: github
    connection:
      org: example
      clientId: Iv1.example
    secrets:
      privateKeyEnv: GITHUB_APP_PRIVATE_KEY
notify:
  channels:
    - name: ops
      adapter: log
  routes:
    "*": ops
`,
      },
    );

    clock = new ManualClock("2026-11-30T03:00:00.000Z");
    obs = await initObservability({
      component: "worker",
      config,
      metricsHost: "127.0.0.1",
      metricsPort: 0,
      writeLogLine: (line) => logLines.push(line),
    });

    apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    worker = createWorker({
      config,
      db: tdb.appDb,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      logger: obs.logger,
      pollingIntervalSeconds: 0.5,
    });
    await worker.start();
  }, 120_000);

  afterAll(async () => {
    await worker?.stop();
    await apiBoss?.stop();
    await obs?.shutdown();
    gitlabStub?.stop();
    await tdb?.stop();
  }, 60_000);

  it("registers the daily schedule in pg-boss", async () => {
    const schedules = await worker.boss.getSchedules(SECRET_EXPIRY_SCHEDULE);
    expect(schedules).toMatchObject([{ name: SECRET_EXPIRY_SCHEDULE, cron: SECRET_EXPIRY_CRON }]);
  });

  it("sets secret expiry gauges at worker startup without sending notifications", async () => {
    const metrics = await obs.collectMetricsText();
    expect(
      metricLine(
        metrics,
        'dopusk_secret_expiry_days{system="gitlab-main",credential="admin_token"}',
      ),
    ).toMatch(/ 30$/);
    expect(
      metricLine(
        metrics,
        'dopusk_secret_expiry_date_missing{system="gitlab-main",credential="admin_token"}',
      ),
    ).toMatch(/ 0$/);
    expect(
      metricLine(
        metrics,
        'dopusk_secret_expiry_days{system="keycloak-idp",credential="client_secret"}',
      ),
    ).toMatch(/ 7$/);
    expect(
      metricLine(
        metrics,
        'dopusk_secret_expiry_date_missing{system="keycloak-idp",credential="client_secret"}',
      ),
    ).toMatch(/ 0$/);
    expect(
      metricLine(
        metrics,
        'dopusk_secret_expiry_date_missing{system="keycloak-secondary",credential="client_secret"}',
      ),
    ).toMatch(/ 1$/);
    expect(
      metricLine(
        metrics,
        'dopusk_connector_secret_rejected_total{system="github-app",credential="app_private_key"}',
      ),
    ).toMatch(/ 0$/);
    expect(
      metricLine(metrics, 'dopusk_secret_expiry_date_missing{system="github-app"'),
    ).toBeUndefined();
    expect(await notificationRows("secret.expiring")).toHaveLength(0);
  });

  it("reads the GitLab token expiry from GitLab and other secrets from configuration, once per threshold", async () => {
    await runSchedule();
    await waitUntil(async () => (await sentNotificationCount("secret.expiring")) === 2);

    expect(await notificationRows("secret.expiring")).toMatchObject([
      {
        dedupe_key: "secret.expiring:gitlab-main:30:2026-12-30",
        status: "sent",
        payload: {
          systemName: "GitLab Main",
          credentialName: "GitLab admin token",
          daysRemaining: 30,
          expiresAt: "2026-12-30T00:00:00.000Z",
        },
      },
      {
        dedupe_key: "secret.expiring:keycloak-idp:7:2026-12-07",
        status: "sent",
        payload: {
          systemName: "Keycloak IdP",
          credentialName: "Keycloak client secret",
          daysRemaining: 7,
          expiresAt: "2026-12-07T00:00:00.000Z",
        },
      },
    ]);
    expect(gitlabStub.requests.map((request) => request.path)).toContain(
      "/api/v4/personal_access_tokens/self",
    );

    const delivered = deliveredNotifications().sort((a, b) =>
      String(a.title).localeCompare(String(b.title)),
    );
    expect(delivered.map((entry) => entry.title)).toEqual([
      "Secret expires in 30 days: GitLab Main",
      "Secret expires in 7 days: Keycloak IdP",
    ]);
    expect(delivered.map((entry) => entry.body)).toEqual([
      expect.stringContaining("GitLab admin token"),
      expect.stringContaining("Keycloak client secret"),
    ]);
    expect(delivered.map((entry) => entry.link)).toEqual([
      "https://dopusk.example.com/admin/systems",
      "https://dopusk.example.com/admin/systems",
    ]);

    const metrics = await obs.collectMetricsText();
    expect(
      metricLine(
        metrics,
        'dopusk_secret_expiry_days{system="gitlab-main",credential="admin_token"}',
      ),
    ).toMatch(/ 30$/);
    expect(
      metricLine(
        metrics,
        'dopusk_secret_expiry_days{system="keycloak-idp",credential="client_secret"}',
      ),
    ).toMatch(/ 7$/);
    expect(
      metricLine(
        metrics,
        'dopusk_secret_expiry_date_missing{system="keycloak-secondary",credential="client_secret"}',
      ),
    ).toMatch(/ 1$/);
    expect(
      metricLine(metrics, 'dopusk_secret_expiry_days{system="keycloak-secondary"'),
    ).toBeUndefined();

    expect(logEntries().filter((entry) => entry.level === "warning")).toEqual([
      expect.objectContaining({
        message: "Secret expiry date is not set",
        system: "keycloak-secondary",
        credential: "client_secret",
      }),
    ]);

    await runSchedule();
    await Bun.sleep(300);
    expect(await notificationRows("secret.expiring")).toHaveLength(2);
  }, 30_000);

  it("falls back to the configured date when GitLab does not answer", async () => {
    gitlabStub.queueFault({ pathPrefix: "/api/v4/version", status: 500 });
    await runSchedule();
    await Bun.sleep(300);

    const metrics = await obs.collectMetricsText();
    expect(
      metricLine(
        metrics,
        'dopusk_secret_expiry_days{system="gitlab-main",credential="admin_token"}',
      ),
    ).toMatch(/ 46$/);
    expect(await notificationRows("secret.expiring")).toHaveLength(2);
  }, 30_000);

  it("reminds at 7 days and on the expiry day once per threshold, stops after expiry, and alerts again after rotation", async () => {
    clock.set("2026-12-23T03:00:00.000Z");
    await runSchedule();
    await waitUntil(async () => (await sentNotificationCount("secret.expiring")) === 3);
    expect(await latestNotification("secret.expiring")).toMatchObject({
      dedupe_key: "secret.expiring:gitlab-main:7:2026-12-30",
      payload: { daysRemaining: 7 },
    });

    clock.set("2026-12-30T03:00:00.000Z");
    await runSchedule();
    await waitUntil(async () => (await sentNotificationCount("secret.expiring")) === 4);
    expect(await latestNotification("secret.expiring")).toMatchObject({
      dedupe_key: "secret.expiring:gitlab-main:0:2026-12-30",
      payload: { daysRemaining: 0 },
    });

    clock.set("2026-12-31T03:00:00.000Z");
    await runSchedule();
    expect(await notificationRows("secret.expiring")).toHaveLength(4);
    expect(
      metricLine(
        await obs.collectMetricsText(),
        'dopusk_secret_expiry_days{system="gitlab-main",credential="admin_token"}',
      ),
    ).toMatch(/ -1$/);

    // Rotation moves the expiry: the same thresholds alert again.
    gitlabStub.state.tokenExpiresAt = "2027-06-30";
    clock.set("2027-05-31T03:00:00.000Z");
    await runSchedule();
    expect(await latestNotification("secret.expiring")).toMatchObject({
      dedupe_key: "secret.expiring:gitlab-main:30:2027-06-30",
      payload: { daysRemaining: 30, expiresAt: "2027-06-30T00:00:00.000Z" },
    });
    await waitUntil(async () => (await sentNotificationCount("secret.expiring")) === 5);
  }, 30_000);

  it("notifies 'secret not accepted' once a day, not on every failed task or schedule run", async () => {
    clock.set("2027-01-05T03:00:00.000Z");
    gitlabStub.state.tokenActive = false;

    const first = await disableGitLabAccount("secret-alice", "101");
    const second = await disableGitLabAccount("secret-bob", "102");
    for (const taskId of [first, second]) {
      const task = await tdb.appDb
        .selectFrom("outbox_task")
        .select(["status", "attempts", "last_error"])
        .where("id", "=", taskId)
        .executeTakeFirstOrThrow();
      expect(task).toMatchObject({ status: "failed", attempts: 1 });
      expect(task.last_error).toContain("HTTP 401");
    }
    expect((await notificationRows("secret.rejected")).map((row) => row.dedupe_key)).toEqual([
      "secret.rejected:gitlab-main:2027-01-05",
    ]);

    await waitUntil(async () => (await sentNotificationCount("secret.rejected")) === 1);
    expect(await notificationRows("secret.rejected")).toMatchObject([
      {
        dedupe_key: "secret.rejected:gitlab-main:2027-01-05",
        status: "sent",
        payload: {
          systemName: "GitLab Main",
          credentialName: "GitLab admin token",
          occurredAt: "2027-01-05T03:00:00.000Z",
        },
      },
    ]);
    expect(deliveredNotifications().map((entry) => entry.title)).toContain(
      "Secret not accepted: GitLab Main",
    );

    await runSchedule();
    expect(await notificationRows("secret.rejected")).toHaveLength(1);

    clock.set("2027-01-06T03:00:00.000Z");
    await disableGitLabAccount("secret-carol", "103");
    expect((await notificationRows("secret.rejected")).map((row) => row.dedupe_key)).toEqual([
      "secret.rejected:gitlab-main:2027-01-05",
      "secret.rejected:gitlab-main:2027-01-06",
    ]);
    await waitUntil(async () => (await sentNotificationCount("secret.rejected")) === 2);
  }, 30_000);

  it("never writes secret values into notifications, task errors, logs or metrics", async () => {
    const notifications = JSON.stringify(
      await tdb.appDb.selectFrom("notification").selectAll().execute(),
    );
    const tasks = JSON.stringify(await tdb.appDb.selectFrom("outbox_task").selectAll().execute());
    for (const artifact of [
      notifications,
      tasks,
      logLines.join("\n"),
      await obs.collectMetricsText(),
    ]) {
      expect(artifact).not.toContain(gitlabToken);
      expect(artifact).not.toContain(idpSecret);
      expect(artifact).not.toContain(secondarySecret);
    }
  });

  it("resets secret_expiry_date_missing from 1 to 0 once the expiry date becomes known", async () => {
    const dynamicConfig = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        GITLAB_DYNAMIC_TOKEN: "glpat-dynamic-test-token",
      },
      {
        profile: "worker",
        yaml: `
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
  identitySystem: gitlab-dynamic
systems:
  - code: gitlab-dynamic
    name: GitLab Dynamic
    type: gitlab
    connection:
      baseUrl: ${gitlabStub.url}
    secrets:
      tokenEnv: GITLAB_DYNAMIC_TOKEN
`,
      },
    );

    let failCheck = true;
    const dynamicConnector = new (class extends FakeConnector {
      override async check(): Promise<ConnectionCheck> {
        if (failCheck) {
          throw new Error("GitLab unreachable");
        }
        return {
          reachable: true,
          missingPermissions: [],
          warnings: [],
          credentialExpiresAt: new Date("2027-02-05T00:00:00.000Z"),
        };
      }
    })();

    const dynamicSchedule = createSecretExpirySchedule({
      config: dynamicConfig,
      db: tdb.appDb,
      clock,
      notifier: {
        notify: async (_trx, event) => ({
          status: "unrouted",
          dedupeKey: event.dedupeKey,
          emails: 0,
        }),
      },
      logger: obs.logger,
      resolveConnector: () => dynamicConnector,
    });

    const ctx = { db: tdb.appDb, clock, signal: new AbortController().signal };
    clock.set("2027-01-06T03:00:00.000Z");
    await dynamicSchedule.handler(ctx);
    expect(
      metricLine(
        await obs.collectMetricsText(),
        'dopusk_secret_expiry_date_missing{system="gitlab-dynamic",credential="admin_token"}',
      ),
    ).toMatch(/ 1$/);

    failCheck = false;
    await dynamicSchedule.handler(ctx);
    const recoveredMetrics = await obs.collectMetricsText();
    expect(
      metricLine(
        recoveredMetrics,
        'dopusk_secret_expiry_date_missing{system="gitlab-dynamic",credential="admin_token"}',
      ),
    ).toMatch(/ 0$/);
    expect(
      metricLine(
        recoveredMetrics,
        'dopusk_secret_expiry_days{system="gitlab-dynamic",credential="admin_token"}',
      ),
    ).toMatch(/ 30$/);
  });
});
