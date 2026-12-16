import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadConfig } from "@dopusk/config";
import type { Actor } from "@dopusk/core";
import { createKysely, createServicePool, type DopuskDatabase } from "@dopusk/db";
import {
  initObservability,
  type ObservabilityRuntime,
  type SpanProcessorLike,
} from "@dopusk/observability";
import { ManualClock } from "@dopusk/testing";
import { createTestApp } from "./app";
import { createIdleBoss } from "./boss";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://dopusk:secret-db-pass-abc@127.0.0.1:1/dopusk",
  DOPUSK_AUTH_SECRET: "secret-session-key-xyz",
  DOPUSK_OIDC_CLIENT_SECRET: "secret-oidc-key-uvw",
};

function createFakeDb(): DopuskDatabase {
  const pool = createServicePool({
    connectionString: TEST_ENV.DOPUSK_DATABASE_URL ?? "",
    connectionTimeoutMillis: 200,
  });
  pool.on("error", () => {});
  return createKysely(pool);
}

let activeRuntime: ObservabilityRuntime | undefined;
const tempDirs: string[] = [];

afterEach(async () => {
  await activeRuntime?.shutdown();
  activeRuntime = undefined;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("API observability integration", () => {
  it("links API logs and spans by request_id and trace_id, scrubs secrets, and exposes /metrics", async () => {
    const config = loadConfig(TEST_ENV, {
      profile: "api",
      yaml: "auth: { providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }] }",
    });
    const lines: string[] = [];
    const spans: Array<{ name: string; traceId: string; spanId: string; requestId?: unknown }> = [];
    const processor: SpanProcessorLike = {
      onStart: () => {},
      onEnd: (span) => {
        const spanCtx = span.spanContext();
        spans.push({
          name: span.name,
          traceId: spanCtx.traceId,
          spanId: spanCtx.spanId,
          requestId: span.attributes.request_id,
        });
      },
      forceFlush: async () => {},
      shutdown: async () => {},
    };

    activeRuntime = await initObservability({
      component: "api",
      config,
      metricsHost: "127.0.0.1",
      metricsPort: 0,
      writeLogLine: (line) => lines.push(line),
      extraSpanProcessors: [processor],
    });

    const testActor: Actor = {
      kind: "user",
      userId: "user-1",
      personId: 1,
      login: "obs-probe",
      role: "user",
      locale: "ru",
    };

    const db = createFakeDb();
    const app = createTestApp({
      boss: createIdleBoss(),
      config,
      db,
      resolveActor: async () => testActor,
      observability: activeRuntime,
      staticDir: join(tmpdir(), "dopusk-nonexistent-static"),
      mountApi: (api) =>
        api.get("/secret-boom", ({ request }) => {
          throw new Error(
            `Auth ${request.headers.get("authorization")} failed against ${TEST_ENV.DOPUSK_DATABASE_URL} (session=${TEST_ENV.DOPUSK_AUTH_SECRET}, oidc=${TEST_ENV.DOPUSK_OIDC_CLIENT_SECRET})`,
          );
        }),
    });

    try {
      const okRes = await app.handle(
        new Request("http://localhost/healthz", {
          headers: {
            "x-request-id": "req-health-1",
            authorization: "Bearer raw-api-header-token-999",
          },
        }),
      );
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get("x-request-id")).toBe("req-health-1");

      const boomRes = await app.handle(
        new Request("http://localhost/api/secret-boom", {
          headers: {
            "x-request-id": "req-boom-2",
            authorization: "Bearer raw-api-header-token-999",
          },
        }),
      );
      expect(boomRes.status).toBe(500);

      const logEntries = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
      const healthLog = logEntries.find(
        (entry) =>
          entry.request_id === "req-health-1" && entry.message === "HTTP request completed",
      );
      const healthSpan = spans.find((s) => s.requestId === "req-health-1");
      expect(healthLog).toBeDefined();
      expect(healthSpan).toBeDefined();
      expect(healthLog?.trace_id).toBe(healthSpan?.traceId);
      expect(healthLog?.span_id).toMatch(/^[0-9a-f]{16}$/);
      expect(healthLog?.span_id).toBe(healthSpan?.spanId);

      const boomLog = logEntries.find(
        (entry) => entry.request_id === "req-boom-2" && entry.message === "Unhandled API error",
      );
      const boomSpan = spans.find((s) => s.requestId === "req-boom-2");
      expect(boomLog).toBeDefined();
      expect(boomSpan).toBeDefined();
      expect(boomLog?.trace_id).toBe(boomSpan?.traceId);
      expect(boomLog?.span_id).toMatch(/^[0-9a-f]{16}$/);
      expect(boomLog?.span_id).toBe(boomSpan?.spanId);

      const allLogs = lines.join("\n");
      expect(allLogs).not.toContain("raw-api-header-token-999");
      expect(allLogs).not.toContain("secret-db-pass-abc");
      expect(allLogs).not.toContain("secret-session-key-xyz");
      expect(allLogs).not.toContain("secret-oidc-key-uvw");

      const metricsRes = await fetch(`http://127.0.0.1:${activeRuntime.metricsPort}/metrics`);
      expect(metricsRes.status).toBe(200);
      const metricsText = await metricsRes.text();
      expect(metricsText).toContain('dopusk_http_requests_total{method="GET",status="200"} 1');
      expect(metricsText).toContain('dopusk_http_requests_total{method="GET",status="500"} 1');
      expect(metricsText).not.toContain("dopusk_outbox_oldest_pending_age_seconds");
      expect(metricsText).not.toContain("dopusk_expired_grants_unrevoked");
    } finally {
      await db.destroy();
    }
  });

  it("starts dopusk api without OTLP collector URL, logs JSON with trace_id, and serves /metrics without export errors", async () => {
    const staticDir = mkdtempSync(join(tmpdir(), "dopusk-api-obs-static-"));
    tempDirs.push(staticDir);
    const apiMain = resolve(import.meta.dir, "../src/main.ts");

    const proc = Bun.spawn(
      [
        "/usr/bin/env",
        "NODE_ENV=production",
        ...Object.entries(TEST_ENV).map(([key, value]) => `${key}=${value}`),
        `DOPUSK_CONFIG=${resolve(import.meta.dir, "../../../config.example.yaml")}`,
        "DOPUSK_HOST=127.0.0.1",
        "DOPUSK_PORT=0",
        "DOPUSK_METRICS_PORT=0",
        `DOPUSK_STATIC_DIR=${staticDir}`,
        process.execPath,
        "run",
        apiMain,
      ],
      {
        cwd: resolve(import.meta.dir, "../../.."),
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    const readStreamLines = async (
      stream: ReadableStream<Uint8Array>,
      onLine: (line: string) => void,
    ): Promise<string[]> => {
      const reader = stream.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const collected: string[] = [];
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const parts = buffer.split("\n");
          buffer = parts.pop() ?? "";
          for (const part of parts) {
            if (part.trim().length > 0) {
              collected.push(part);
              onLine(part);
            }
          }
        }
        if (buffer.trim().length > 0) {
          collected.push(buffer);
          onLine(buffer);
        }
      } finally {
        reader.releaseLock();
      }
      return collected;
    };

    try {
      let apiPort: number | undefined;
      let metricsPort: number | undefined;
      const stdoutLines: string[] = [];

      let resolveStartup!: () => void;
      const startupReady = new Promise<void>((resolveReady) => {
        resolveStartup = resolveReady;
      });

      const stdoutDone = readStreamLines(proc.stdout, (line) => {
        stdoutLines.push(line);
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (typeof parsed.port === "number" && typeof parsed.metrics_port === "number") {
            apiPort = parsed.port;
            metricsPort = parsed.metrics_port;
            resolveStartup();
          }
        } catch {
          // Ignore non-JSON line if any
        }
      });

      const stderrPromise = new Response(proc.stderr).text();

      await Promise.race([
        startupReady,
        new Promise<never>((_resolve, reject) => {
          setTimeout(() => reject(new Error("Timed out waiting for API startup log")), 10_000);
        }),
      ]);

      expect(apiPort).toBeGreaterThan(0);
      expect(metricsPort).toBeGreaterThan(0);

      const healthRes = await fetch(`http://127.0.0.1:${apiPort}/healthz`, {
        headers: {
          "x-request-id": "req-proc-1",
          authorization: "Bearer process-header-secret-777",
        },
      });
      expect(healthRes.status).toBe(200);

      const metricsRes = await fetch(`http://127.0.0.1:${metricsPort}/metrics`);
      expect(metricsRes.status).toBe(200);
      const metricsText = await metricsRes.text();
      expect(metricsText).toContain('dopusk_http_requests_total{method="GET",status="200"} 1');

      proc.kill("SIGTERM");
      const exitCode = await proc.exited;
      expect(exitCode).toBe(0);

      await stdoutDone;
      const stderrText = await stderrPromise;
      expect(stderrText).toBe("");

      const parsedLogs = stdoutLines.map((line) => JSON.parse(line) as Record<string, unknown>);
      const requestLog = parsedLogs.find((entry) => entry.request_id === "req-proc-1");
      expect(requestLog).toBeDefined();
      expect(requestLog?.trace_id).toMatch(/^[0-9a-f]{32}$/);
      expect(requestLog?.span_id).toMatch(/^[0-9a-f]{16}$/);

      const joinedOut = stdoutLines.join("\n");
      expect(joinedOut).not.toContain("process-header-secret-777");
      expect(joinedOut).not.toContain("secret-db-pass-abc");
      expect(joinedOut).not.toContain("ECONNREFUSED");
    } finally {
      if (proc.exitCode === null) {
        proc.kill("SIGKILL");
        await proc.exited;
      }
    }
  }, 20_000);

  it("computes admin_count at scrape time with a short cache rather than a replica-local counter", async () => {
    const config = loadConfig(TEST_ENV, {
      profile: "api",
      yaml: "auth: { providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }] }",
    });
    activeRuntime = await initObservability({
      component: "api",
      config,
      metricsHost: "127.0.0.1",
      metricsPort: 0,
      writeLogLine: () => {},
    });

    let adminRows: Array<{
      id: string;
      banned: boolean;
      ban_expires: Date | null;
      person_status: string | null;
    }> = [
      { id: "u-1", banned: false, ban_expires: null, person_status: "active" },
      { id: "u-2", banned: false, ban_expires: null, person_status: "active" },
    ];
    let queryCount = 0;

    const pool = createServicePool({
      connectionString: TEST_ENV.DOPUSK_DATABASE_URL ?? "",
      connectionTimeoutMillis: 200,
    });
    pool.on("error", () => {});
    Object.defineProperty(pool, "connect", {
      value: async () => ({
        query: async () => {
          queryCount += 1;
          return { rows: adminRows, rowCount: adminRows.length };
        },
        release: () => {},
      }),
    });
    const db = createKysely(pool);

    const clock = new ManualClock("2026-01-01T00:00:00.000Z");
    const app = createTestApp({
      boss: createIdleBoss(),
      clock,
      config,
      db,
      observability: activeRuntime,
      staticDir: join(tmpdir(), "dopusk-nonexistent-static"),
      adminCountCacheTtlMs: 5_000,
    });

    try {
      await app.start();
      const queriesAfterStart = queryCount;
      expect(queriesAfterStart).toBeGreaterThanOrEqual(1);

      // Scrape within TTL uses cache without extra DB query.
      const res1 = await fetch(`http://127.0.0.1:${activeRuntime.metricsPort}/metrics`);
      expect(res1.status).toBe(200);
      expect(await res1.text()).toContain("dopusk_admin_count 2");
      expect(queryCount).toBe(queriesAfterStart);

      clock.advanceBy(4_999);
      const res2 = await fetch(`http://127.0.0.1:${activeRuntime.metricsPort}/metrics`);
      expect(res2.status).toBe(200);
      expect(await res2.text()).toContain("dopusk_admin_count 2");
      expect(queryCount).toBe(queriesAfterStart);

      // Out-of-band role change (e.g. another replica or CLI): after TTL, scrape recomputes from DB.
      adminRows = [{ id: "u-1", banned: false, ban_expires: null, person_status: "active" }];
      clock.advanceBy(1);

      const res3 = await fetch(`http://127.0.0.1:${activeRuntime.metricsPort}/metrics`);
      expect(res3.status).toBe(200);
      expect(await res3.text()).toContain("dopusk_admin_count 1");
      expect(queryCount).toBe(queriesAfterStart + 1);
    } finally {
      await app.stop();
      await db.destroy();
    }
  });
});
