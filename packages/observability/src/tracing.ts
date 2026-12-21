import { PRODUCT_NAME } from "@dopusk/config";
import {
  type Attributes,
  context,
  type Span,
  SpanKind,
  SpanStatusCode,
  type Tracer,
  trace,
} from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { NodeSDK, type NodeSDKConfiguration } from "@opentelemetry/sdk-node";
import { type AppLogger, runWithLogContext } from "./logger";
import type { TechnicalMetrics } from "./metrics";
import { scrubString } from "./redact";

export type SpanProcessorLike = NonNullable<NodeSDKConfiguration["spanProcessors"]>[number];

interface PgClientLike {
  query: (...args: unknown[]) => unknown;
  release?: (err?: Error | boolean) => void;
}

export interface PgPoolLike {
  readonly totalCount: number;
  readonly idleCount: number;
  readonly waitingCount: number;
  query: (...args: unknown[]) => unknown;
  connect: (...args: unknown[]) => unknown;
}

const NOOP_SPAN_PROCESSOR: SpanProcessorLike = {
  onStart: () => {},
  onEnd: () => {},
  forceFlush: async () => {},
  shutdown: async () => {},
};

const INSTRUMENTED_POOL_MARK = Symbol("dopusk.observability.instrumentedPool");

export function resolveOtlpTracesUrl(endpoint: string): string {
  const parsed = new URL(endpoint);
  if (parsed.pathname === "/" || parsed.pathname === "") {
    parsed.pathname = "/v1/traces";
  }
  return parsed.toString();
}

export function getTracer(name: string = PRODUCT_NAME): Tracer {
  return trace.getTracer(name);
}

export interface CreateTracingSdkOptions {
  serviceName: string;
  otlpEndpoint?: string;
  metricReaders?: NodeSDKConfiguration["metricReaders"];
  extraSpanProcessors?: SpanProcessorLike[];
}

export function isOtlpExporterConfigured(
  otlpEndpoint: string | undefined,
  extraSpanProcessors: readonly SpanProcessorLike[] = [],
): boolean {
  return Boolean(otlpEndpoint) && extraSpanProcessors.length === 0;
}

export function createTracingSdk(options: CreateTracingSdkOptions): NodeSDK {
  const extraSpanProcessors = options.extraSpanProcessors ?? [];

  const sdkConfig: Partial<NodeSDKConfiguration> = {
    serviceName: options.serviceName,
    autoDetectResources: false,
    metricReaders: options.metricReaders ?? [],
    logRecordProcessors: [],
  };

  if (isOtlpExporterConfigured(options.otlpEndpoint, extraSpanProcessors) && options.otlpEndpoint) {
    sdkConfig.traceExporter = new OTLPTraceExporter({
      url: resolveOtlpTracesUrl(options.otlpEndpoint),
    });
  } else {
    // Keep TracerProvider active without exporting when no collector URL is configured.
    sdkConfig.spanProcessors =
      extraSpanProcessors.length > 0 ? extraSpanProcessors : [NOOP_SPAN_PROCESSOR];
  }

  return new NodeSDK(sdkConfig);
}

function safeToString(value: unknown, fallback: string): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined || typeof value === "symbol") {
    return fallback;
  }
  try {
    return String(value);
  } catch {
    return fallback;
  }
}

function safeScrub(value: string, secretValues: readonly string[]): string {
  try {
    return scrubString(value, secretValues);
  } catch {
    return "";
  }
}

function safeErrorName(error: unknown, secretValues: readonly string[]): string {
  try {
    if (error instanceof Error) {
      const rawName = safeToString(error.name, "");
      const scrubbed = safeScrub(rawName, secretValues);
      if (scrubbed.length > 0) return scrubbed;
    }
  } catch {
    // Fall back to default error name if reading error metadata throws.
  }
  return "Error";
}

function safeErrorMessage(error: unknown, secretValues: readonly string[]): string {
  try {
    const raw = error instanceof Error ? error.message : error;
    const text = safeToString(raw, "");
    return safeScrub(text, secretValues);
  } catch {
    return "";
  }
}

function recordSafeSpanError(
  span: Span,
  error: unknown,
  redactedMessage: string,
  secretValues: readonly string[] = [],
): void {
  const safeMessage = safeScrub(safeToString(redactedMessage, ""), secretValues);
  const name = safeErrorName(error, secretValues);
  try {
    // Pass an exception object without stack so raw secrets in error.stack are never exported.
    span.recordException({
      name,
      message: safeMessage,
    });
  } catch {
    // Telemetry must never replace the original task or connector error.
  }
  try {
    span.setStatus({ code: SpanStatusCode.ERROR, message: safeMessage });
  } catch {
    // Telemetry must never replace the original task or connector error.
  }
}

export function recordActiveSpanError(
  error: unknown,
  redactedMessage: string,
  secretValues: readonly string[] = [],
): void {
  const span = trace.getActiveSpan();
  if (!span) return;
  recordSafeSpanError(span, error, redactedMessage, secretValues);
}

export function captureActiveSpanErrorRecorder(): (
  error: unknown,
  redactedMessage: string,
  secretValues?: readonly string[],
) => void {
  const span = trace.getActiveSpan();
  return (error, redactedMessage, secretValues = []) => {
    if (!span) return;
    recordSafeSpanError(span, error, redactedMessage, secretValues);
  };
}

async function withSpan<T>(
  name: string,
  options: {
    kind?: SpanKind;
    attributes?: Attributes;
    tracer?: Tracer;
    secretValues?: readonly string[];
  },
  fn: (span: Span) => Promise<T> | T,
): Promise<T> {
  const tracer = options.tracer ?? getTracer();
  const secretValues = options.secretValues ?? [];
  return tracer.startActiveSpan(
    name,
    {
      ...(options.kind !== undefined ? { kind: options.kind } : {}),
      attributes: options.attributes,
    },
    async (span) => {
      try {
        const result = await fn(span);
        span.setStatus({ code: SpanStatusCode.OK });
        return result;
      } catch (error) {
        const safeMessage = safeErrorMessage(error, secretValues);
        recordSafeSpanError(span, error, safeMessage, secretValues);
        throw error;
      } finally {
        span.end();
      }
    },
  );
}

export interface TraceHttpRequestOptions {
  request: Request;
  logger?: AppLogger;
  metrics?: TechnicalMetrics;
  tracer?: Tracer;
  component?: string;
}

function sanitizeHeaderToken(raw: string | null): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 128 || /[\r\n]/.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

export async function traceHttpRequest(
  options: TraceHttpRequestOptions,
  handler: (meta: {
    requestId: string;
    correlationId: string;
    traceId: string;
  }) => Promise<Response>,
): Promise<Response> {
  const { request, logger, metrics, tracer = getTracer(), component = "api" } = options;
  const requestId = sanitizeHeaderToken(request.headers.get("x-request-id")) ?? crypto.randomUUID();
  const correlationId = sanitizeHeaderToken(request.headers.get("x-correlation-id")) ?? requestId;
  const url = new URL(request.url, "http://localhost");
  const method = request.method.toUpperCase();
  const startedMs = performance.now();

  return tracer.startActiveSpan(
    `HTTP ${method} ${url.pathname}`,
    {
      kind: SpanKind.SERVER,
      attributes: {
        "http.request.method": method,
        "url.path": url.pathname,
        request_id: requestId,
        correlation_id: correlationId,
      },
    },
    async (span) => {
      const spanCtx = span.spanContext();
      const traceId = spanCtx.traceId;
      let status = 500;

      try {
        const response = await runWithLogContext(
          {
            request_id: requestId,
            correlation_id: correlationId,
            component,
          },
          () => handler({ requestId, correlationId, traceId }),
        );
        status = response.status;
        span.setAttribute("http.response.status_code", status);
        if (status >= 500) {
          span.setStatus({ code: SpanStatusCode.ERROR });
        } else {
          span.setStatus({ code: SpanStatusCode.OK });
        }

        const durationSeconds = (performance.now() - startedMs) / 1000;
        metrics?.recordHttpRequest(method, status, durationSeconds);

        runWithLogContext(
          {
            request_id: requestId,
            correlation_id: correlationId,
            component,
          },
          () => {
            logger?.info("HTTP request completed", {
              method,
              path: url.pathname,
              status,
              duration_ms: Math.round(durationSeconds * 1000),
            });
          },
        );

        const headers = new Headers(response.headers);
        headers.set("x-request-id", requestId);
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      } catch (error) {
        const durationSeconds = (performance.now() - startedMs) / 1000;
        metrics?.recordHttpRequest(method, status, durationSeconds);
        if (error instanceof Error) {
          span.recordException(error);
          span.setStatus({ code: SpanStatusCode.ERROR, message: error.message });
        } else {
          span.setStatus({ code: SpanStatusCode.ERROR, message: String(error) });
        }
        runWithLogContext(
          {
            request_id: requestId,
            correlation_id: correlationId,
            component,
          },
          () => {
            logger?.error("HTTP request failed", error);
          },
        );
        throw error;
      } finally {
        span.end();
      }
    },
  );
}

function extractSqlOperation(firstArg: unknown): string {
  let sqlText: string | undefined;
  if (typeof firstArg === "string") {
    sqlText = firstArg;
  } else if (
    typeof firstArg === "object" &&
    firstArg !== null &&
    "text" in firstArg &&
    typeof (firstArg as { text: unknown }).text === "string"
  ) {
    sqlText = (firstArg as { text: string }).text;
  }
  if (!sqlText) return "QUERY";
  const match = /^\s*([A-Za-z]+)/.exec(sqlText);
  return match?.[1] ? match[1].toUpperCase() : "QUERY";
}

function isPromiseLike(value: unknown): value is Promise<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    "then" in value &&
    typeof (value as { then: unknown }).then === "function"
  );
}

function wrapQueryFn<T extends (...args: unknown[]) => unknown>(
  originalQuery: T,
  thisArg: unknown,
  tracer: Tracer,
  metrics?: TechnicalMetrics,
): T {
  const wrapped = (...args: unknown[]): unknown => {
    // Callback-style pg queries bypass promise wrapping cleanly.
    if (typeof args[args.length - 1] === "function") {
      return Reflect.apply(originalQuery, thisArg, args);
    }

    const operation = extractSqlOperation(args[0]);
    const startedMs = performance.now();
    const span = tracer.startSpan(
      `db.query ${operation}`,
      {
        kind: SpanKind.CLIENT,
        attributes: {
          "db.system": "postgresql",
          "db.operation.name": operation,
        },
      },
      context.active(),
    );

    const activeCtx = trace.setSpan(context.active(), span);
    try {
      const result = context.with(activeCtx, () => Reflect.apply(originalQuery, thisArg, args));
      if (!isPromiseLike(result)) {
        const durationSeconds = (performance.now() - startedMs) / 1000;
        metrics?.recordDbQuery(operation, "ok", durationSeconds);
        span.setStatus({ code: SpanStatusCode.OK });
        span.end();
        return result;
      }

      return result.then(
        (resolved) => {
          const durationSeconds = (performance.now() - startedMs) / 1000;
          metrics?.recordDbQuery(operation, "ok", durationSeconds);
          span.setStatus({ code: SpanStatusCode.OK });
          span.end();
          return resolved;
        },
        (err: unknown) => {
          const durationSeconds = (performance.now() - startedMs) / 1000;
          metrics?.recordDbQuery(operation, "error", durationSeconds);
          if (err instanceof Error) {
            span.recordException(err);
            span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
          } else {
            span.setStatus({ code: SpanStatusCode.ERROR, message: String(err) });
          }
          span.end();
          throw err;
        },
      );
    } catch (err) {
      const durationSeconds = (performance.now() - startedMs) / 1000;
      metrics?.recordDbQuery(operation, "error", durationSeconds);
      if (err instanceof Error) {
        span.recordException(err);
        span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
      } else {
        span.setStatus({ code: SpanStatusCode.ERROR, message: String(err) });
      }
      span.end();
      throw err;
    }
  };
  return wrapped as T;
}

export function instrumentPgPool<TPool extends PgPoolLike>(
  pool: TPool,
  options: { metrics?: TechnicalMetrics; tracer?: Tracer } = {},
): TPool {
  const marked = pool as TPool & { [INSTRUMENTED_POOL_MARK]?: boolean };
  if (marked[INSTRUMENTED_POOL_MARK]) {
    return pool;
  }
  marked[INSTRUMENTED_POOL_MARK] = true;

  const tracer = options.tracer ?? getTracer();
  options.metrics?.setPoolStatsReader(() => ({
    total: pool.totalCount,
    idle: pool.idleCount,
    waiting: pool.waitingCount,
  }));

  const originalQuery = pool.query;
  pool.query = wrapQueryFn(originalQuery, pool, tracer, options.metrics);

  const originalConnect = pool.connect;
  pool.connect = (...args: unknown[]): unknown => {
    const res = Reflect.apply(originalConnect, pool, args);
    if (!isPromiseLike(res)) {
      return res;
    }
    return res.then((client: unknown) => {
      if (
        typeof client === "object" &&
        client !== null &&
        "query" in client &&
        typeof (client as PgClientLike).query === "function"
      ) {
        const pgClient = client as PgClientLike & { [INSTRUMENTED_POOL_MARK]?: boolean };
        if (!pgClient[INSTRUMENTED_POOL_MARK]) {
          pgClient[INSTRUMENTED_POOL_MARK] = true;
          pgClient.query = wrapQueryFn(pgClient.query, pgClient, tracer, options.metrics);
        }
      }
      return client;
    });
  };

  return pool;
}

export interface TraceConnectorCallOptions {
  tracer?: Tracer;
  secretValues?: readonly string[];
}

export async function traceConnectorCall<T>(
  system: string,
  operation: string,
  fn: (span: Span) => Promise<T> | T,
  tracerOrOptions: Tracer | TraceConnectorCallOptions = getTracer(),
): Promise<T> {
  const isOptions =
    typeof tracerOrOptions === "object" &&
    tracerOrOptions !== null &&
    !("startActiveSpan" in tracerOrOptions);
  const tracer = isOptions ? (tracerOrOptions.tracer ?? getTracer()) : tracerOrOptions;
  const secretValues = isOptions ? tracerOrOptions.secretValues : undefined;
  return withSpan(
    `connector.${system}.${operation}`,
    {
      kind: SpanKind.CLIENT,
      attributes: {
        "dopusk.system": system,
        "dopusk.operation": operation,
      },
      tracer,
      secretValues,
    },
    fn,
  );
}
