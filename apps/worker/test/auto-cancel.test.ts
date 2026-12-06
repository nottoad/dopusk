import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { FakeConnector } from "@dopusk/connector-kit/testing";
import { createAutoCancelSchedule, createRequest } from "@dopusk/core";
import { createWorkerBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { createWorker, type WorkerRuntime } from "../src/index";

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_APP_LANGUAGE: "en",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "worker-auto-cancel-session-secret-32-bytes",
  DOPUSK_OIDC_CLIENT_SECRET: "worker-auto-cancel-oidc-secret-value",
  DOPUSK_KEYCLOAK_CLIENT_SECRET: "worker-auto-cancel-kc-secret-value",
};

const TEST_YAML = `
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
lifecycle:
  expiryEvery: 5m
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
`;

const DAY_MS = 86_400_000;
// Default of the `autoCancelDays` setting.
const AUTO_CANCEL_DAYS = 14;
const autoCancelSchedule = createAutoCancelSchedule({ notify: async () => {} });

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

describe("worker auto-cancel schedule", () => {
  let tdb: TestDatabase;
  let worker: WorkerRuntime;
  let config: AppConfig;
  const clock = new ManualClock("2026-09-01T10:00:00.000Z");
  let entitlementIds: number[];
  let requesterId: number;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    config = loadConfig(TEST_ENV, { profile: "worker", yaml: TEST_YAML });

    const system = await tdb.appDb
      .insertInto("target_system")
      .values({ code: "keycloak", name: "Keycloak", connector_type: "keycloak", mark: 1 })
      .returning("id")
      .executeTakeFirstOrThrow();
    entitlementIds = [];
    for (const code of ["ac-old", "ac-fresh"]) {
      const entitlement = await tdb.appDb
        .insertInto("entitlement")
        .values({
          system_id: system.id,
          code,
          name: `Auto-cancel ${code}`,
          external_ref: JSON.stringify({ object: `/${code}` }),
          approval_class: "standard",
          term_policy: "perpetual",
          is_requestable: true,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      entitlementIds.push(Number(entitlement.id));
    }
    requesterId = Number(
      (
        await tdb.appDb
          .insertInto("person")
          .values({
            login: "ac.requester",
            full_name: "Auto Cancel Requester",
            email: "ac.requester@example.com",
            kind: "employee",
            status: "active",
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id,
    );

    const workerBoss = createWorkerBoss(tdb.appUrl, {
      superviseIntervalSeconds: 1,
      monitorIntervalSeconds: 1,
    });
    worker = createWorker({
      config,
      db: tdb.appDb,
      clock,
      boss: workerBoss,
      resolveConnector: () => new FakeConnector(),
      port: 0,
      hostname: "127.0.0.1",
      pollingIntervalSeconds: 0.5,
    });
    await worker.start();
  }, 120_000);

  afterAll(async () => {
    await worker?.stop().catch(() => {});
    await tdb?.stop();
  }, 60_000);

  const submit = async (justification: string, entitlementId: number) =>
    createRequest(
      tdb.appDb,
      {
        kind: "user",
        userId: "u-ac-requester",
        personId: requesterId,
        login: "ac.requester",
        role: "user",
        locale: "en",
      },
      { justification, items: [{ entitlementId }] },
      { clock, notify: async () => {} },
    );

  const itemState = (itemId: number) =>
    tdb.appDb
      .selectFrom("request_item")
      .select(["status", "cancel_reason"])
      .where("id", "=", String(itemId))
      .executeTakeFirstOrThrow();

  it("registers the schedule by default and cancels a request without decisions older than autoCancelDays", async () => {
    const schedules = await worker.boss.getSchedules(autoCancelSchedule.name);
    expect(schedules).toMatchObject([
      { name: autoCancelSchedule.name, cron: autoCancelSchedule.cron },
    ]);

    const old = await submit("Old undecided request", entitlementIds[0] ?? 0);
    clock.advanceBy((AUTO_CANCEL_DAYS + 1) * DAY_MS);
    const fresh = await submit("Fresh request", entitlementIds[1] ?? 0);

    const jobId = await worker.boss.send(autoCancelSchedule.name, {});
    expect(jobId).not.toBeNull();
    await waitUntil(async () => {
      const job = await worker.boss.getJobById(autoCancelSchedule.name, jobId ?? "");
      if (job?.state === "failed") {
        throw new Error(`Schedule job failed: ${JSON.stringify(job.output ?? null)}`);
      }
      return job?.state === "completed";
    });

    expect(await itemState(old.items[0]?.id ?? 0)).toEqual({
      status: "cancelled",
      cancel_reason: "auto_cancel_timeout",
    });
    expect((await itemState(fresh.items[0]?.id ?? 0)).status).toBe("pending");
    const notifications = await tdb.appDb
      .selectFrom("notification")
      .select(["dedupe_key", "recipient_id"])
      .where("event", "=", "request.auto_cancelled")
      .execute();
    expect(notifications).toEqual([
      { dedupe_key: `request.auto_cancelled:${old.id}`, recipient_id: String(requesterId) },
    ]);
  }, 60_000);
});
