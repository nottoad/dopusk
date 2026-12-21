import { afterEach, describe, expect, it } from "bun:test";
import { loadConfig } from "@dopusk/config";
import {
  initObservability,
  type ObservabilityRuntime,
  type PgPoolLike,
  recordActiveSpanError,
  resolveOtlpTracesUrl,
  type SpanProcessorLike,
  scrubString,
  traceConnectorCall,
  traceHttpRequest,
} from "../src/index";

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://dopusk_user:super-secret-db-pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "super-secret-session-value-1234",
  DOPUSK_OIDC_CLIENT_SECRET: "super-secret-oidc-value-5678",
};

interface RecordedSpan {
  name: string;
  traceId: string;
  spanId: string;
  status: { code: number; message?: string };
  attributes: Record<string, unknown>;
  events: Array<{ name: string; attributes: Record<string, unknown> }>;
}

function createRecordingSpanProcessor(): {
  processor: SpanProcessorLike;
  spans: RecordedSpan[];
} {
  const spans: RecordedSpan[] = [];
  const processor: SpanProcessorLike = {
    onStart: () => {},
    onEnd: (span) => {
      const ctx = span.spanContext();
      spans.push({
        name: span.name,
        traceId: ctx.traceId,
        spanId: ctx.spanId,
        status: {
          code: span.status.code,
          ...(span.status.message !== undefined ? { message: span.status.message } : {}),
        },
        attributes: { ...span.attributes },
        events: span.events.map((event) => ({
          name: event.name,
          attributes: { ...(event.attributes ?? {}) },
        })),
      });
    },
    forceFlush: async () => {},
    shutdown: async () => {},
  };
  return { processor, spans };
}

let activeRuntime: ObservabilityRuntime | undefined;

afterEach(async () => {
  await activeRuntime?.shutdown();
  activeRuntime = undefined;
});

describe("@dopusk/observability", () => {
  it("emits JSON logs to stdout with trace_id, request_id, correlation_id, actor, and component while scrubbing secrets and auth headers", async () => {
    const config = loadConfig(TEST_ENV, {
      profile: "api",
      yaml: "auth: { providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }] }",
    });
    const lines: string[] = [];
    const { processor, spans } = createRecordingSpanProcessor();

    activeRuntime = await initObservability({
      component: "api",
      config,
      metricsPort: 0,
      writeLogLine: (line) => lines.push(line),
      extraSpanProcessors: [processor],
    });

    const authHeaderSecret = "eyJhbGciOiJIUzI1NiJ9.top-secret-bearer-token";
    const response = await traceHttpRequest(
      {
        request: new Request("http://localhost/api/items", {
          headers: {
            "x-request-id": "req-42",
            "x-correlation-id": "corr-99",
            authorization: `Bearer ${authHeaderSecret}`,
          },
        }),
        logger: activeRuntime.logger,
        metrics: activeRuntime.metrics,
        tracer: activeRuntime.tracer,
        component: "api",
      },
      async () => {
        activeRuntime?.runWithContext(
          {
            actor: { kind: "user", login: "alice", role: "admin" },
          },
          () => {
            activeRuntime?.logger.info("Processing request", {
              headers: new Headers({
                authorization: `Bearer ${authHeaderSecret}`,
                "x-api-key": "secret-api-key-value",
                "x-safe": "visible",
              }),
              password: "inline-password-secret",
              dbUrlLeak: TEST_ENV.DOPUSK_DATABASE_URL,
              sessionLeak: `failed using ${TEST_ENV.DOPUSK_AUTH_SECRET}`,
              oidcLeak: TEST_ENV.DOPUSK_OIDC_CLIENT_SECRET,
            });
          },
        );
        return new Response("ok", { status: 200 });
      },
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toBe("req-42");

    const parsed = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    const handlerLog = parsed.find((entry) => entry.message === "Processing request");
    expect(handlerLog).toBeDefined();
    expect(handlerLog?.component).toBe("api");
    expect(handlerLog?.request_id).toBe("req-42");
    expect(handlerLog?.correlation_id).toBe("corr-99");
    expect(handlerLog?.actor).toEqual({ kind: "user", login: "alice", role: "admin" });
    expect(handlerLog?.trace_id).toMatch(/^[0-9a-f]{32}$/);
    expect(handlerLog?.span_id).toMatch(/^[0-9a-f]{16}$/);

    const requestSpan = spans.find((s) => s.name === "HTTP GET /api/items");
    expect(requestSpan).toBeDefined();
    expect(requestSpan?.attributes.request_id).toBe("req-42");
    expect(handlerLog?.trace_id).toBe(requestSpan?.traceId);
    expect(handlerLog?.span_id).toBe(requestSpan?.spanId);

    const joinedLogs = lines.join("\n");
    expect(joinedLogs).not.toContain(authHeaderSecret);
    expect(joinedLogs).not.toContain("secret-api-key-value");
    expect(joinedLogs).not.toContain("inline-password-secret");
    expect(joinedLogs).not.toContain(TEST_ENV.DOPUSK_DATABASE_URL ?? "");
    expect(joinedLogs).not.toContain("super-secret-db-pass");
    expect(joinedLogs).not.toContain(TEST_ENV.DOPUSK_AUTH_SECRET ?? "");
    expect(joinedLogs).not.toContain(TEST_ENV.DOPUSK_OIDC_CLIENT_SECRET ?? "");
    expect(joinedLogs).toContain("visible");
  });

  it("serves Prometheus /metrics with dopusk_ prefix, technical metrics, and worker-only backlog-risk gauges", async () => {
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

    const apiMetricsRes = await fetch(`http://127.0.0.1:${activeRuntime.metricsPort}/metrics`);
    expect(apiMetricsRes.status).toBe(200);
    const apiBody = await apiMetricsRes.text();
    expect(apiBody).not.toContain("dopusk_outbox_oldest_pending_age_seconds");
    expect(apiBody).not.toContain("dopusk_expired_grants_unrevoked");
    await activeRuntime.shutdown();

    const workerConfig = loadConfig(TEST_ENV, {
      profile: "worker",
      yaml: "auth: { providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }] }",
    });
    activeRuntime = await initObservability({
      component: "worker",
      config: workerConfig,
      metricsHost: "127.0.0.1",
      metricsPort: 0,
      writeLogLine: () => {},
    });

    expect(activeRuntime.otlpExportEnabled).toBe(false);
    expect(typeof activeRuntime.metricsPort).toBe("number");
    expect(activeRuntime.metricsPort).toBeGreaterThan(0);

    const fakePool: PgPoolLike = {
      totalCount: 5,
      idleCount: 3,
      waitingCount: 1,
      query: async () => ({ rows: [{ ok: 1 }] }),
      connect: async () => ({
        query: async () => ({ rows: [] }),
        release: () => {},
      }),
    };
    activeRuntime.instrumentPool(fakePool);
    await fakePool.query("SELECT 1");

    activeRuntime.metrics.recordHttpRequest("GET", 200, 0.025);
    activeRuntime.metrics.setOutboxOldestPendingAgeReader(() => 42);
    activeRuntime.metrics.setExpiredGrantsUnrevokedReader(() => 3);

    await traceConnectorCall("keycloak", "list_groups", async () => "ok", activeRuntime.tracer);

    const metricsRes = await fetch(`http://127.0.0.1:${activeRuntime.metricsPort}/metrics`);
    expect(metricsRes.status).toBe(200);
    const body = await metricsRes.text();

    expect(body).toContain('dopusk_http_requests_total{method="GET",status="200"} 1');
    expect(body).toContain("dopusk_http_request_duration_seconds_count");
    expect(body).toContain(
      'dopusk_http_request_duration_seconds_bucket{method="GET",status="200",le="0.01"} 0',
    );
    expect(body).toContain(
      'dopusk_http_request_duration_seconds_bucket{method="GET",status="200",le="0.025"} 1',
    );
    expect(body).toContain('dopusk_db_pool_connections{state="total"} 5');
    expect(body).toContain('dopusk_db_pool_connections{state="idle"} 3');
    expect(body).toContain('dopusk_db_pool_connections{state="waiting"} 1');
    expect(body).toContain(
      'dopusk_db_query_duration_seconds_count{operation="SELECT",status="ok"} 1',
    );
    expect(body).toContain(
      'dopusk_db_query_duration_seconds_bucket{operation="SELECT",status="ok",le="0.005"}',
    );
    expect(body).toContain("dopusk_outbox_oldest_pending_age_seconds 42");
    expect(body).toContain("dopusk_expired_grants_unrevoked 3");
    expect(body).not.toContain("dopusk_dopusk_");

    const otherPathRes = await fetch(`http://127.0.0.1:${activeRuntime.metricsPort}/other`);
    expect(otherPathRes.status).toBe(404);
  });

  it("exports traces via OTLP HTTP when otlpEndpoint is configured", async () => {
    const receivedPaths: string[] = [];
    const receivedPayloads: string[] = [];
    const collector = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        receivedPaths.push(new URL(req.url).pathname);
        receivedPayloads.push(await req.text());
        return new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    try {
      const endpoint = `http://127.0.0.1:${collector.port}`;
      expect(resolveOtlpTracesUrl(endpoint)).toBe(`http://127.0.0.1:${collector.port}/v1/traces`);

      const config = loadConfig(
        {
          ...TEST_ENV,
          DOPUSK_OTLP_ENDPOINT: endpoint,
          DOPUSK_METRICS_PORT: "0",
        },
        {
          profile: "api",
          yaml: "auth: { providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }] }",
        },
      );

      activeRuntime = await initObservability({
        component: "api",
        config,
        enableMetricsServer: false,
        writeLogLine: () => {},
      });
      expect(activeRuntime.otlpExportEnabled).toBe(true);

      await traceConnectorCall("gitlab", "add_member", async () => "changed", activeRuntime.tracer);
      await activeRuntime.shutdown();
      activeRuntime = undefined;

      expect(receivedPaths).toContain("/v1/traces");
      expect(receivedPayloads.length).toBeGreaterThan(0);
    } finally {
      collector.stop(true);
    }
  });

  it("scrubs dynamic dopusk login-link and agent tokens regardless of boundary characters", () => {
    const loginTokenHyphen = `dpsk_ll_${"A".repeat(42)}-`;
    const loginTokenUnderscore = `dpsk_ll_${"B".repeat(42)}_`;
    const agentTokenHyphen = `dpsk_ag_${"C".repeat(42)}-`;
    const agentTokenUnderscore = `dpsk_ag_${"D".repeat(42)}_`;

    for (const token of [
      loginTokenHyphen,
      loginTokenUnderscore,
      agentTokenHyphen,
      agentTokenUnderscore,
    ]) {
      expect(scrubString(token, [])).toBe("***");
      expect(scrubString(`https://dopusk.example.com/login#login-link=${token}`, [])).toBe(
        "https://dopusk.example.com/login#login-link=***",
      );
      expect(scrubString(`tok_${token}suffix`, [])).toBe("tok_***suffix");
    }
  });

  it("reports otlpExportEnabled as false when extraSpanProcessors overrides OTLP exporter", async () => {
    const { processor } = createRecordingSpanProcessor();
    activeRuntime = await initObservability({
      component: "api",
      otlpEndpoint: "http://127.0.0.1:4318",
      enableMetricsServer: false,
      writeLogLine: () => {},
      extraSpanProcessors: [processor],
    });

    expect(activeRuntime.otlpExportEnabled).toBe(false);
  });

  it("recordActiveSpanError records redacted error status and exception without stack and is a no-op without active span", async () => {
    const { processor, spans } = createRecordingSpanProcessor();
    activeRuntime = await initObservability({
      component: "worker",
      enableMetricsServer: false,
      writeLogLine: () => {},
      extraSpanProcessors: [processor],
    });

    // Safe no-op when there is no active span.
    expect(() => recordActiveSpanError(new Error("boom"), "boom")).not.toThrow();

    const secret = "ultra-secret-span-token-112233";
    await activeRuntime.tracer.startActiveSpan("process sync_grant", async (span) => {
      const err = new Error(`raw failure ${secret}`);
      err.name = "TaskError";
      err.stack = `TaskError: raw failure ${secret}\n    at secretFrame (${secret}:1:1)`;
      recordActiveSpanError(err, `safe failure ${secret}`, [secret]);
      span.end();
    });

    const recorded = spans.find((s) => s.name === "process sync_grant");
    expect(recorded).toBeDefined();
    expect(recorded?.status.code).toBe(2);
    expect(recorded?.status.message).toBe("safe failure ***");
    const exEvent = recorded?.events.find((e) => e.name === "exception");
    expect(exEvent?.attributes["exception.type"]).toBe("TaskError");
    expect(exEvent?.attributes["exception.message"]).toBe("safe failure ***");
    expect(exEvent?.attributes["exception.stacktrace"]).toBeUndefined();
    expect(JSON.stringify(recorded)).not.toContain(secret);
  });

  it("traceConnectorCall redacts secretValues and strips stack traces from recorded connector span errors", async () => {
    const { processor, spans } = createRecordingSpanProcessor();
    activeRuntime = await initObservability({
      component: "worker",
      enableMetricsServer: false,
      writeLogLine: () => {},
      extraSpanProcessors: [processor],
    });

    const secret = "connector-api-secret-445566";
    const err = new Error(`upstream rejected Bearer ${secret}`);
    err.name = "ConnectorError";
    err.stack = `ConnectorError: upstream rejected ${secret}\n    at call (${secret}:2:3)`;

    await expect(
      traceConnectorCall(
        "gitlab",
        "revoke",
        async () => {
          throw err;
        },
        { tracer: activeRuntime.tracer, secretValues: [secret] },
      ),
    ).rejects.toThrow(err);

    const recorded = spans.find((s) => s.name === "connector.gitlab.revoke");
    expect(recorded).toBeDefined();
    expect(recorded?.status.code).toBe(2);
    expect(recorded?.status.message).toBe("upstream rejected Bearer ***");
    const exEvent = recorded?.events.find((e) => e.name === "exception");
    expect(exEvent?.attributes["exception.type"]).toBe("ConnectorError");
    expect(exEvent?.attributes["exception.message"]).toBe("upstream rejected Bearer ***");
    expect(exEvent?.attributes["exception.stacktrace"]).toBeUndefined();
    expect(JSON.stringify(recorded)).not.toContain(secret);
  });

  it("recordActiveSpanError and traceConnectorCall preserve errors with numeric names and record events for empty rejections", async () => {
    const { processor, spans } = createRecordingSpanProcessor();
    activeRuntime = await initObservability({
      component: "worker",
      enableMetricsServer: false,
      writeLogLine: () => {},
      extraSpanProcessors: [processor],
    });

    const secret = "numeric-name-secret-778899";
    const numericErr = new Error(`bad ${secret}`);
    (numericErr as unknown as { name: unknown }).name = 42;

    await activeRuntime.tracer.startActiveSpan("process numeric", async (span) => {
      expect(() => recordActiveSpanError(numericErr, `bad ${secret}`, [secret])).not.toThrow();
      span.end();
    });
    const numericActiveSpan = spans.find((s) => s.name === "process numeric");
    expect(numericActiveSpan?.status.code).toBe(2);
    expect(numericActiveSpan?.status.message).toBe("bad ***");
    expect(numericActiveSpan?.events.find((e) => e.name === "exception")?.attributes).toMatchObject(
      {
        "exception.type": "42",
        "exception.message": "bad ***",
      },
    );
    expect(JSON.stringify(numericActiveSpan)).not.toContain(secret);

    let caughtNumeric: unknown;
    try {
      await traceConnectorCall(
        "keycloak",
        "grant",
        async () => {
          throw numericErr;
        },
        { tracer: activeRuntime.tracer, secretValues: [secret] },
      );
    } catch (err) {
      caughtNumeric = err;
    }
    expect(caughtNumeric).toBe(numericErr);
    const numericConnSpan = spans.find((s) => s.name === "connector.keycloak.grant");
    expect(numericConnSpan?.status.code).toBe(2);
    expect(numericConnSpan?.status.message).toBe("bad ***");
    expect(JSON.stringify(numericConnSpan)).not.toContain(secret);

    let caughtEmpty: unknown;
    try {
      await traceConnectorCall(
        "keycloak",
        "revoke",
        async () => {
          throw "";
        },
        { tracer: activeRuntime.tracer, secretValues: [secret] },
      );
    } catch (err) {
      caughtEmpty = err;
    }
    expect(caughtEmpty).toBe("");
    const emptyConnSpan = spans.find((s) => s.name === "connector.keycloak.revoke");
    expect(emptyConnSpan?.status.code).toBe(2);
    expect(emptyConnSpan?.events.some((e) => e.name === "exception")).toBe(true);
    expect(
      emptyConnSpan?.events.find((e) => e.name === "exception")?.attributes["exception.type"],
    ).toBe("Error");
  });
});
