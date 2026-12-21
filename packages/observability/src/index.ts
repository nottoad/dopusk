import { type AppConfig, getConfigSecretValues, PRODUCT_NAME } from "@dopusk/config";
import { context, metrics, propagation, type Tracer, trace } from "@opentelemetry/api";
import {
  type AppLogger,
  configureLogging,
  getAppLogger,
  type LogContextFields,
  type LogLevel,
  runWithLogContext,
} from "./logger";
import {
  createPrometheusMetrics,
  getMeter,
  registerTechnicalMetrics,
  type TechnicalMetrics,
} from "./metrics";
import { isSensitiveLogKey, scrubString } from "./redact";
import {
  captureActiveSpanErrorRecorder,
  createTracingSdk,
  getTracer,
  instrumentPgPool,
  isOtlpExporterConfigured,
  type PgPoolLike,
  recordActiveSpanError,
  resolveOtlpTracesUrl,
  type SpanProcessorLike,
  type TraceConnectorCallOptions,
  traceConnectorCall,
  traceHttpRequest,
} from "./tracing";

export type { AppLogger, PgPoolLike, SpanProcessorLike, TraceConnectorCallOptions };

export {
  captureActiveSpanErrorRecorder,
  configureLogging,
  getAppLogger,
  getMeter,
  isSensitiveLogKey,
  recordActiveSpanError,
  resolveOtlpTracesUrl,
  runWithLogContext,
  scrubString,
  traceConnectorCall,
  traceHttpRequest,
};

export interface InitObservabilityOptions {
  component: string;
  config?: AppConfig;
  otlpEndpoint?: string;
  metricsHost?: string;
  metricsPort?: number;
  enableMetricsServer?: boolean;
  logLevel?: LogLevel;
  secretValues?: readonly string[];
  writeLogLine?: (line: string) => void;
  extraSpanProcessors?: SpanProcessorLike[];
}

export interface ObservabilityRuntime {
  readonly component: string;
  readonly logger: AppLogger;
  readonly metrics: TechnicalMetrics;
  readonly tracer: Tracer;
  readonly metricsPort: number | undefined;
  readonly otlpExportEnabled: boolean;
  collectMetricsText: () => Promise<string>;
  instrumentPool: <TPool extends PgPoolLike>(pool: TPool) => TPool;
  runWithContext: <T>(fields: LogContextFields & Record<string, unknown>, fn: () => T) => T;
  shutdown: () => Promise<void>;
}

export async function initObservability(
  options: InitObservabilityOptions,
): Promise<ObservabilityRuntime> {
  const otlpEndpoint = options.otlpEndpoint ?? options.config?.observability.otlpEndpoint;
  const metricsPortConfig = options.metricsPort ?? options.config?.observability.metricsPort;
  const secretValues = [
    ...(options.config ? getConfigSecretValues(options.config) : []),
    ...(options.secretValues ?? []),
  ];

  // Clear any prior global OpenTelemetry registrations so tests can re-init cleanly.
  trace.disable();
  metrics.disable();
  context.disable();
  propagation.disable();

  const prometheus = createPrometheusMetrics({
    prefix: PRODUCT_NAME,
    host: options.metricsHost,
    port: metricsPortConfig,
    enableServer: options.enableMetricsServer,
  });

  const sdk = createTracingSdk({
    serviceName: `${PRODUCT_NAME}-${options.component}`,
    otlpEndpoint,
    metricReaders: [prometheus.exporter],
    extraSpanProcessors: options.extraSpanProcessors,
  });
  sdk.start();
  const otlpExportEnabled = isOtlpExporterConfigured(otlpEndpoint, options.extraSpanProcessors);

  const disposeLogging = await configureLogging({
    component: options.component,
    level: options.logLevel,
    secretValues,
    writeLine: options.writeLogLine,
  });

  const logger = getAppLogger(options.component);
  const tracer = getTracer(`${PRODUCT_NAME}.${options.component}`);
  const technicalMetrics = registerTechnicalMetrics(
    getMeter(`${PRODUCT_NAME}.${options.component}`),
    { includeWorkerGauges: options.component === "worker" },
  );

  let stopped = false;
  return {
    component: options.component,
    logger,
    metrics: technicalMetrics,
    tracer,
    get metricsPort() {
      return prometheus.port;
    },
    otlpExportEnabled,
    collectMetricsText: () => prometheus.collectText(),
    instrumentPool: (pool) => instrumentPgPool(pool, { metrics: technicalMetrics, tracer }),
    runWithContext: (fields, fn) => runWithLogContext(fields, fn),
    shutdown: async () => {
      if (stopped) return;
      stopped = true;
      await prometheus.stop().catch(() => {});
      await sdk.shutdown().catch(() => {});
      await disposeLogging().catch(() => {});
      trace.disable();
      metrics.disable();
      context.disable();
      propagation.disable();
    },
  };
}
