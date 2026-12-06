import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { loadConfig } from "@dopusk/config";
import { createApiBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createNotifier } from "@dopusk/notify";
import { initObservability } from "@dopusk/observability";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { createWorker } from "../src/index";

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

describe("worker notify integration", () => {
  let tdb: TestDatabase;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  it("delivers pachka notifications with UI link via local webhook stub and skips duplicates across worker restarts", async () => {
    const received: Array<{ path: string; body: { message?: string } }> = [];
    const webhookStub = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const url = new URL(req.url);
        const body = (await req.json()) as { message?: string };
        received.push({ path: url.pathname, body });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });

    const secretWebhookUrl = `http://127.0.0.1:${webhookStub.port}/pachka-secret-hook-token`;
    await tdb.ownerDb
      .insertInto("setting")
      .values({ key: "defaultLanguage", value: JSON.stringify("en"), revision: 1 })
      .execute();
    const workerConfig = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        OPS_PACHKA_WEBHOOK_URL: secretWebhookUrl,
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
  identitySystem: keycloak
notify:
  channels:
    - name: access-ops
      adapter: pachka
      webhookUrlEnv: OPS_PACHKA_WEBHOOK_URL
  routes:
    "*": access-ops
`,
      },
    );

    const apiWarnings: string[] = [];
    const apiConfig = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        DOPUSK_AUTH_SECRET: "api-test-auth-secret",
        DOPUSK_OIDC_CLIENT_SECRET: "api-test-oidc-secret",
        OPS_PACHKA_WEBHOOK_URL: secretWebhookUrl,
      },
      {
        profile: "api",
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
  identitySystem: keycloak
notify:
  channels:
    - name: access-ops
      adapter: pachka
      webhookUrlEnv: OPS_PACHKA_WEBHOOK_URL
  routes:
    "*": access-ops
`,
        warn: (msg) => apiWarnings.push(msg),
      },
    );
    expect(apiConfig.secrets.notifyWebhooks).toBeUndefined();
    expect(apiWarnings.length).toBe(1);
    expect(apiWarnings[0]).not.toContain(secretWebhookUrl);

    const clock = new ManualClock("2026-11-27T12:40:05.000Z");
    const apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    const worker1 = createWorker({
      config: workerConfig,
      db: tdb.appDb,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      pollingIntervalSeconds: 0.5,
    });

    try {
      await worker1.start();
      const notifier = createNotifier({ boss: apiBoss, config: workerConfig });

      const dedupeKey = "worker-pachka-dedupe-1";
      const enqueued = await tdb.appDb.transaction().execute((trx) =>
        notifier.notify(trx, {
          event: "request.awaiting_approval",
          dedupeKey,
          payload: {
            requestId: "214",
            resource: "Grafana Editor",
            requesterName: "Elena Sokolova",
            expiresAt: "2027-02-25T00:00:00.000Z",
            step: 1,
            totalSteps: 2,
          },
        }),
      );
      expect(enqueued.status).toBe("enqueued");
      if (enqueued.status !== "enqueued") {
        throw new Error("Expected enqueued status");
      }

      await waitUntil(async () => {
        const row = await tdb.appDb
          .selectFrom("notification")
          .select(["status", "sent_at"])
          .where("id", "=", enqueued.notificationId)
          .executeTakeFirst();
        return row?.status === "sent" && row.sent_at !== null;
      });

      expect(received.length).toBe(1);
      expect(received[0]?.path).toBe("/pachka-secret-hook-token");
      expect(received[0]?.body.message).toContain("Request awaits approval: Grafana Editor");
      expect(received[0]?.body.message).toContain("https://dopusk.example.com/requests/214");

      // Simulate worker restart and attempt duplicate event
      await worker1.stop();

      const worker2 = createWorker({
        config: workerConfig,
        db: tdb.appDb,
        clock,
        port: 0,
        hostname: "127.0.0.1",
        pollingIntervalSeconds: 0.5,
      });
      await worker2.start();
      try {
        const dup = await tdb.appDb.transaction().execute((trx) =>
          notifier.notify(trx, {
            event: "request.awaiting_approval",
            dedupeKey,
            payload: {
              requestId: "214",
              resource: "Grafana Editor",
              requesterName: "Elena Sokolova",
              expiresAt: "2027-02-25T00:00:00.000Z",
              step: 1,
              totalSteps: 2,
            },
          }),
        );
        expect(dup.status).toBe("duplicate");
        await Bun.sleep(600);
        expect(received.length).toBe(1);
      } finally {
        await worker2.stop();
      }
    } finally {
      await worker1.stop().catch(() => {});
      await apiBoss.stop();
      webhookStub.stop(true);
    }
  }, 30_000);

  it("completes business operation when webhook is unreachable, retries, marks failed, redacts URL, and increments metric", async () => {
    const unreachableUrl = "http://127.0.0.1:1/unreachable-secret-webhook-token";
    const config = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        OPS_FAIL_WEBHOOK_URL: unreachableUrl,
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
  identitySystem: keycloak
outbox:
  retryLimit: 1
  retryDelay: 1s
  retryDelayMax: 1s
notify:
  channels:
    - name: fail-ops
      adapter: pachka
      webhookUrlEnv: OPS_FAIL_WEBHOOK_URL
  routes:
    "*": fail-ops
`,
      },
    );

    const logLines: string[] = [];
    const obs = await initObservability({
      component: "worker",
      config,
      metricsHost: "127.0.0.1",
      metricsPort: 0,
      writeLogLine: (line) => logLines.push(line),
    });

    const failedMetrics: Array<{ event: string; channel: string; adapter: string }> = [];
    const clock = new ManualClock("2026-11-27T12:40:05.000Z");
    const apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    const worker = createWorker({
      config,
      db: tdb.appDb,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      logger: obs.logger,
      notifyMetrics: {
        onFailed: (labels) => failedMetrics.push(labels),
      },
      notifyTimeoutMs: 500,
      pollingIntervalSeconds: 0.5,
    });

    try {
      await worker.start();

      const notifier = createNotifier({
        boss: apiBoss,
        config,
        outboxConfig: config.outbox,
      });

      const txResult = await tdb.appDb.transaction().execute(async (trx) => {
        const person = await trx
          .insertInto("person")
          .values({
            login: "notify-biz-user",
            full_name: "Notify Biz User",
            email: "notify-biz@example.com",
          })
          .returning("id")
          .executeTakeFirstOrThrow();

        const notif = await notifier.notify(trx, {
          event: "role.first_admin",
          dedupeKey: "worker-unreachable-1",
          payload: {
            personName: "Notify Biz User",
            occurredAt: "2026-11-27T12:40:05.000Z",
          },
        });

        return { personId: person.id, notif };
      });

      expect(txResult.notif.status).toBe("enqueued");
      if (txResult.notif.status !== "enqueued") {
        throw new Error("Expected enqueued status");
      }

      // Business row committed regardless of unreachable webhook
      const persistedPerson = await tdb.appDb
        .selectFrom("person")
        .select("id")
        .where("id", "=", txResult.personId)
        .executeTakeFirst();
      expect(persistedPerson?.id).toBe(txResult.personId);

      // Wait for retries to exhaust and failure handler to run
      const notifId = txResult.notif.notificationId;
      const taskId = txResult.notif.taskId;
      await waitUntil(async () => {
        const notifRow = await tdb.appDb
          .selectFrom("notification")
          .select("status")
          .where("id", "=", notifId)
          .executeTakeFirst();
        const taskRow = await tdb.appDb
          .selectFrom("outbox_task")
          .select(["status", "attempts", "last_error"])
          .where("id", "=", taskId)
          .executeTakeFirst();
        return (
          notifRow?.status === "failed" &&
          taskRow?.status === "failed" &&
          !taskRow.last_error?.startsWith("[outbox failure handler pending]")
        );
      }, 20_000);

      const finalTask = await tdb.appDb
        .selectFrom("outbox_task")
        .select(["attempts", "last_error"])
        .where("id", "=", taskId)
        .executeTakeFirstOrThrow();
      expect(finalTask.attempts).toBeGreaterThanOrEqual(2);
      expect(finalTask.last_error).not.toContain(unreachableUrl);

      expect(failedMetrics).toEqual([
        { event: "role.first_admin", channel: "fail-ops", adapter: "pachka" },
      ]);

      const joinedLogs = logLines.join("\n");
      expect(joinedLogs).not.toContain(unreachableUrl);
      expect(joinedLogs).not.toContain("unreachable-secret-webhook-token");

      const metricsText = await obs.collectMetricsText();
      expect(metricsText).toContain(
        'dopusk_notifications_failed_total{event="role.first_admin",channel="fail-ops",adapter="pachka"} 1',
      );
    } finally {
      await worker.stop();
      await apiBoss.stop();
      await obs.shutdown();
    }
  }, 30_000);

  it("passes with the none adapter without any network access", async () => {
    const config = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_DATABASE_URL: tdb.appUrl,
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
  identitySystem: keycloak
notify:
  channels:
    - name: silent
      adapter: none
  routes:
    "*": silent
`,
      },
    );

    const clock = new ManualClock("2026-11-27T12:40:05.000Z");
    const apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    const worker = createWorker({
      config,
      db: tdb.appDb,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      notifyFetch: async () => {
        throw new Error("Network must not be called for none adapter");
      },
      pollingIntervalSeconds: 0.5,
    });

    try {
      await worker.start();
      const notifier = createNotifier({ boss: apiBoss, config });
      const res = await tdb.appDb.transaction().execute((trx) =>
        notifier.notify(trx, {
          event: "grant.active",
          dedupeKey: "worker-none-adapter-1",
          payload: {
            grantId: 1,
            resource: "Grafana Editor",
            recipientName: "Elena Sokolova",
            expiresAt: null,
          },
        }),
      );
      expect(res.status).toBe("enqueued");
      if (res.status !== "enqueued") {
        throw new Error("Expected enqueued status");
      }

      await waitUntil(async () => {
        const row = await tdb.appDb
          .selectFrom("notification")
          .select("status")
          .where("id", "=", res.notificationId)
          .executeTakeFirst();
        return row?.status === "sent";
      });
    } finally {
      await worker.stop();
      await apiBoss.stop();
    }
  }, 30_000);
});
