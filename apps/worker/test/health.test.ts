import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { createOutboxRegistry } from "@dopusk/core";
import { grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { createWorker, createWorkerHealthHandler } from "../src/index";

function makeWorkerConfig(dbUrl: string): AppConfig {
  return loadConfig(
    {
      DOPUSK_ENV: "test",
      DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
      DOPUSK_AUTH_IDENTITY_SYSTEM: "worker-sys",
      DOPUSK_DATABASE_URL: dbUrl,
      GITLAB_TEST_TOKEN: "worker-health-test-token",
    },
    {
      profile: "worker",
      yaml: [
        "app:",
        "  baseUrl: https://dopusk.example.com",
        "auth:",
        "  providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }]",
        "  identitySystem: worker-sys",
        "systems:",
        "  - code: worker-sys",
        "    name: Worker Sys",
        "    type: gitlab",
        "    connection:",
        "      baseUrl: https://git.example.com",
        "    secrets:",
        "      tokenEnv: GITLAB_TEST_TOKEN",
        "",
      ].join("\n"),
    },
  );
}

describe("worker /healthz queue status", () => {
  let tdb: TestDatabase;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  it("handles /healthz state transitions and 404 responses directly", async () => {
    let running = false;
    const handle = createWorkerHealthHandler({ isQueueRunning: () => running });

    const stoppedRes = handle(new Request("http://localhost/healthz"));
    expect(stoppedRes.status).toBe(503);
    expect(await stoppedRes.json()).toEqual({ status: "stopped", queue: "stopped" });

    running = true;
    const okRes = handle(new Request("http://localhost/healthz"));
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ status: "ok" });

    const missingRes = handle(new Request("http://localhost/other"));
    expect(missingRes.status).toBe(404);
    expect(await missingRes.json()).toEqual({ code: "not_found", message: "Not found" });
  });

  it("reports stopped queue before start, ok while running, and stopped queue when pg-boss or worker stops", async () => {
    const config = makeWorkerConfig(tdb.appUrl);
    const clock = new ManualClock("2026-06-01T15:00:00.000Z");
    const worker = createWorker({
      config,
      db: tdb.appDb,
      clock,
      registry: createOutboxRegistry(),
      schedules: [],
      port: 0,
      hostname: "127.0.0.1",
      pollingIntervalSeconds: 0.5,
    });

    try {
      const preStartRes = worker.handle(new Request("http://localhost/healthz"));
      expect(preStartRes.status).toBe(503);
      expect(await preStartRes.json()).toEqual({ status: "stopped", queue: "stopped" });
      expect(preStartRes.headers.get("x-content-type-options")).toBe("nosniff");

      const preStartHead = worker.handle(
        new Request("http://localhost/healthz", { method: "HEAD" }),
      );
      expect(preStartHead.status).toBe(503);
      expect(await preStartHead.text()).toBe("");

      await worker.start();
      expect(worker.port).toBeGreaterThan(0);

      const runningRes = await fetch(`http://127.0.0.1:${worker.port}/healthz`);
      expect(runningRes.status).toBe(200);
      expect(await runningRes.json()).toEqual({ status: "ok" });

      const runningHead = await fetch(`http://127.0.0.1:${worker.port}/healthz`, {
        method: "HEAD",
      });
      expect(runningHead.status).toBe(200);
      expect(await runningHead.text()).toBe("");

      await worker.boss.stop();

      const stoppedQueueRes = await fetch(`http://127.0.0.1:${worker.port}/healthz`);
      expect(stoppedQueueRes.status).toBe(503);
      expect(await stoppedQueueRes.json()).toEqual({ status: "stopped", queue: "stopped" });

      const stoppedQueueHead = await fetch(`http://127.0.0.1:${worker.port}/healthz`, {
        method: "HEAD",
      });
      expect(stoppedQueueHead.status).toBe(503);
      expect(await stoppedQueueHead.text()).toBe("");
    } finally {
      await worker.stop();
    }

    const postStopRes = worker.handle(new Request("http://localhost/healthz"));
    expect(postStopRes.status).toBe(503);
    expect(await postStopRes.json()).toEqual({ status: "stopped", queue: "stopped" });
  }, 30_000);
});
