import { afterEach, describe, expect, it } from "bun:test";
import { loadConfig } from "@dopusk/config";
import {
  captureActiveSpanErrorRecorder,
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

  it("scrubs URL credentials while preserving schemes and unredacted URLs", () => {
    expect(scrubString("postgres://alice:s3cr3t@example.com:5432/dopusk", [])).toBe(
      "postgres://alice:***@example.com:5432/dopusk",
    );
    expect(scrubString("POSTGRES+SSL://alice:s3cr3t@example.com/dopusk", [])).toBe(
      "POSTGRES+SSL://alice:***@example.com/dopusk",
    );
    expect(scrubString("postgresql+ssl://alice:s3cr3t@example.com/dopusk", [])).toBe(
      "postgresql+ssl://alice:***@example.com/dopusk",
    );
    expect(scrubString("a.b+c-d://user:pass@host/path", [])).toBe("a.b+c-d://user:***@host/path");
    expect(
      scrubString("one http://alice:one@example.com/p two https://bob:two@example.org/", []),
    ).toBe("one http://alice:***@example.com/p two https://bob:***@example.org/");
    expect(scrubString("https://dopusk.example.com/path?q=1", [])).toBe(
      "https://dopusk.example.com/path?q=1",
    );
    expect(scrubString("https://user@host/path", [])).toBe("https://user@host/path");
    expect(scrubString("https://user:@host/path", [])).toBe("https://user:@host/path");
    expect(scrubString("prefix http://alice:secret@host/a and mail bob@example.com", [])).toBe(
      "prefix http://alice:***@host/a and mail bob@example.com",
    );
  });

  it("scrubs long paths and credential-like strings in linear time", () => {
    const longPath = `/${"a".repeat(15_000)}`;
    const longSchemeRuns = "a.".repeat(15_000);
    const repeatedCredentials = "http://user:pass/".repeat(900);
    const repeatedWithoutAt = "a://x:y".repeat(1_500);
    const longSchemeBeforeUrl = "a.".repeat(7_500) + "://host/path";

    for (const input of [
      longPath,
      longSchemeRuns,
      repeatedCredentials,
      repeatedWithoutAt,
      longSchemeBeforeUrl,
    ]) {
      const started = performance.now();
      expect(scrubString(input, [])).toBe(input);
      expect(performance.now() - started).toBeLessThan(50);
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
    expect(JSON.stringify(spans)).not.toContain(secret);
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
    expect(JSON.stringify(spans)).not.toContain(secret);
  });

  it("recordActiveSpanError, captureActiveSpanErrorRecorder, and traceConnectorCall preserve malformed errors and record ERROR status and events", async () => {
    const { processor, spans } = createRecordingSpanProcessor();
    activeRuntime = await initObservability({
      component: "worker",
      enableMetricsServer: false,
      writeLogLine: () => {},
      extraSpanProcessors: [processor],
    });

    const secret = "numeric-name-secret-778899";

    const numericErr = new Error(`bad ${secret}`);
    Object.defineProperty(numericErr, "name", { value: 42, configurable: true });

    const opaqueNameErr = new Error(`opaque ${secret}`);
    Object.defineProperty(opaqueNameErr, "name", {
      value: Object.create(null),
      configurable: true,
    });

    const symbolNameErr = new Error(`symbol ${secret}`);
    Object.defineProperty(symbolNameErr, "name", {
      value: Symbol("bad-name"),
      configurable: true,
    });

    const throwingNameErr = new Error(`throwing-name ${secret}`);
    Object.defineProperty(throwingNameErr, "name", {
      get() {
        throw new Error("name getter exploded");
      },
      configurable: true,
    });

    const throwingMessageErr = new Error("unused");
    throwingMessageErr.name = "ConnectorError";
    Object.defineProperty(throwingMessageErr, "message", {
      get() {
        throw new Error("message getter exploded");
      },
      configurable: true,
    });

    const opaqueMessageErr = new Error("unused");
    Object.defineProperty(opaqueMessageErr, "message", {
      value: Object.create(null),
      configurable: true,
    });

    const cases: Array<{
      label: string;
      error: unknown;
      redactedInput: string;
      expectedType: string;
      expectedActiveMessage: string;
      expectedConnectorMessage: string;
    }> = [
      {
        label: "numeric-name",
        error: numericErr,
        redactedInput: `bad ${secret}`,
        expectedType: "42",
        expectedActiveMessage: "bad ***",
        expectedConnectorMessage: "bad ***",
      },
      {
        label: "opaque-name",
        error: opaqueNameErr,
        redactedInput: `opaque ${secret}`,
        expectedType: "Error",
        expectedActiveMessage: "opaque ***",
        expectedConnectorMessage: "opaque ***",
      },
      {
        label: "symbol-name",
        error: symbolNameErr,
        redactedInput: `symbol ${secret}`,
        expectedType: "Error",
        expectedActiveMessage: "symbol ***",
        expectedConnectorMessage: "symbol ***",
      },
      {
        label: "throwing-name",
        error: throwingNameErr,
        redactedInput: `throwing-name ${secret}`,
        expectedType: "Error",
        expectedActiveMessage: "throwing-name ***",
        expectedConnectorMessage: "throwing-name ***",
      },
      {
        label: "throwing-message",
        error: throwingMessageErr,
        redactedInput: `safe ${secret}`,
        expectedType: "ConnectorError",
        expectedActiveMessage: "safe ***",
        expectedConnectorMessage: "",
      },
      {
        label: "opaque-message",
        error: opaqueMessageErr,
        redactedInput: `opaque-msg ${secret}`,
        expectedType: "Error",
        expectedActiveMessage: "opaque-msg ***",
        expectedConnectorMessage: "",
      },
      {
        label: "empty-rejection",
        error: "",
        redactedInput: "",
        expectedType: "Error",
        expectedActiveMessage: "",
        expectedConnectorMessage: "",
      },
      {
        label: "undefined-rejection",
        error: undefined,
        redactedInput: "",
        expectedType: "Error",
        expectedActiveMessage: "",
        expectedConnectorMessage: "",
      },
      {
        label: "opaque-rejection",
        error: Object.create(null),
        redactedInput: "",
        expectedType: "Error",
        expectedActiveMessage: "",
        expectedConnectorMessage: "",
      },
      {
        label: "symbol-rejection",
        error: Symbol("bad-rejection"),
        redactedInput: "",
        expectedType: "Error",
        expectedActiveMessage: "",
        expectedConnectorMessage: "",
      },
    ];

    for (const testCase of cases) {
      await activeRuntime.tracer.startActiveSpan(`process ${testCase.label}`, async (span) => {
        expect(() =>
          recordActiveSpanError(testCase.error, testCase.redactedInput, [secret]),
        ).not.toThrow();
        span.end();
      });
      const activeSpan = spans.find((s) => s.name === `process ${testCase.label}`);
      expect(activeSpan?.status.code).toBe(2);
      expect(activeSpan?.status.message).toBe(testCase.expectedActiveMessage);
      expect(activeSpan?.events).toHaveLength(1);
      expect(activeSpan?.events[0]?.name).toBe("exception");
      expect(activeSpan?.events[0]?.attributes["exception.type"]).toBe(testCase.expectedType);
      expect(activeSpan?.events[0]?.attributes["exception.message"]).toBe(
        testCase.expectedActiveMessage.length > 0 ? testCase.expectedActiveMessage : undefined,
      );
      expect(activeSpan?.events[0]?.attributes["exception.stacktrace"]).toBeUndefined();

      await activeRuntime.tracer.startActiveSpan(`captured ${testCase.label}`, async (span) => {
        const recordCaptured = captureActiveSpanErrorRecorder();
        expect(() =>
          recordCaptured(testCase.error, testCase.redactedInput, [secret]),
        ).not.toThrow();
        span.end();
      });
      const capturedSpan = spans.find((s) => s.name === `captured ${testCase.label}`);
      expect(capturedSpan?.status.code).toBe(2);
      expect(capturedSpan?.status.message).toBe(testCase.expectedActiveMessage);
      expect(capturedSpan?.events).toHaveLength(1);
      expect(capturedSpan?.events[0]?.name).toBe("exception");
      expect(capturedSpan?.events[0]?.attributes["exception.type"]).toBe(testCase.expectedType);
      expect(capturedSpan?.events[0]?.attributes["exception.message"]).toBe(
        testCase.expectedActiveMessage.length > 0 ? testCase.expectedActiveMessage : undefined,
      );
      expect(capturedSpan?.events[0]?.attributes["exception.stacktrace"]).toBeUndefined();

      let caught: unknown;
      let didThrow = false;
      try {
        await traceConnectorCall(
          "keycloak",
          testCase.label,
          async () => {
            throw testCase.error;
          },
          { tracer: activeRuntime.tracer, secretValues: [secret] },
        );
      } catch (err) {
        didThrow = true;
        caught = err;
      }
      expect(didThrow).toBe(true);
      expect(caught).toBe(testCase.error);

      const connSpan = spans.find((s) => s.name === `connector.keycloak.${testCase.label}`);
      expect(connSpan?.status.code).toBe(2);
      expect(connSpan?.status.message).toBe(testCase.expectedConnectorMessage);
      expect(connSpan?.events).toHaveLength(1);
      expect(connSpan?.events[0]?.name).toBe("exception");
      expect(connSpan?.events[0]?.attributes["exception.type"]).toBe(testCase.expectedType);
      expect(connSpan?.events[0]?.attributes["exception.message"]).toBe(
        testCase.expectedConnectorMessage.length > 0
          ? testCase.expectedConnectorMessage
          : undefined,
      );
      expect(connSpan?.events[0]?.attributes["exception.stacktrace"]).toBeUndefined();
    }

    const badRedactedInputs: Array<{ label: string; value: unknown }> = [
      { label: "opaque-redacted", value: Object.create(null) },
      { label: "symbol-redacted", value: Symbol("bad-redacted") },
      {
        label: "throwing-redacted",
        value: {
          toString() {
            throw new Error("toString exploded");
          },
        },
      },
    ];

    for (const badInput of badRedactedInputs) {
      await activeRuntime.tracer.startActiveSpan(`active ${badInput.label}`, async (span) => {
        expect(() =>
          Reflect.apply(recordActiveSpanError, undefined, [
            new Error("x"),
            badInput.value,
            [secret],
          ]),
        ).not.toThrow();
        span.end();
      });
      const activeBadSpan = spans.find((s) => s.name === `active ${badInput.label}`);
      expect(activeBadSpan?.status.code).toBe(2);
      expect(activeBadSpan?.status.message).toBe("");
      expect(activeBadSpan?.events).toHaveLength(1);
      expect(activeBadSpan?.events[0]?.attributes["exception.type"]).toBe("Error");
      expect(activeBadSpan?.events[0]?.attributes["exception.message"]).toBeUndefined();
      expect(activeBadSpan?.events[0]?.attributes["exception.stacktrace"]).toBeUndefined();

      await activeRuntime.tracer.startActiveSpan(`captured ${badInput.label}`, async (span) => {
        const recordCaptured = captureActiveSpanErrorRecorder();
        expect(() =>
          Reflect.apply(recordCaptured, undefined, [new Error("x"), badInput.value, [secret]]),
        ).not.toThrow();
        span.end();
      });
      const capturedBadSpan = spans.find((s) => s.name === `captured ${badInput.label}`);
      expect(capturedBadSpan?.status.code).toBe(2);
      expect(capturedBadSpan?.status.message).toBe("");
      expect(capturedBadSpan?.events).toHaveLength(1);
      expect(capturedBadSpan?.events[0]?.attributes["exception.type"]).toBe("Error");
      expect(capturedBadSpan?.events[0]?.attributes["exception.message"]).toBeUndefined();
      expect(capturedBadSpan?.events[0]?.attributes["exception.stacktrace"]).toBeUndefined();
    }

    expect(JSON.stringify(spans)).not.toContain(secret);
    expect(JSON.stringify(spans)).not.toContain("message getter exploded");
    expect(JSON.stringify(spans)).not.toContain("name getter exploded");
    expect(JSON.stringify(spans)).not.toContain("toString exploded");
  });
});
