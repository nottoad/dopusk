import type { AppConfig } from "@dopusk/config";
import { ConnectorError } from "@dopusk/connector-kit";
import {
  type Clock,
  collectOutboxMetrics,
  getConnectorSchema,
  OUTBOX_OPERATIONS,
  type OutboxMetricsRecorder,
  type OutboxOperation,
  TaskError,
  type WorkerScheduleRegistration,
} from "@dopusk/core";
import type { DopuskDatabase } from "@dopusk/db";
import { getAppLogger, getMeter, type ObservabilityRuntime } from "@dopusk/observability";

type AppMeter = ReturnType<typeof getMeter>;
type AppCounter = ReturnType<AppMeter["createCounter"]>;

const REQUEST_STATUSES = [
  "pending",
  "in_progress",
  "completed",
  "rejected",
  "cancelled",
  "failed",
] as const;

const DRIFT_KINDS = ["extra", "missing", "object", "account", "direct_role"] as const;
const CONNECTOR_FAILURE_KINDS = ["retryable", "permanent"] as const;
const DEFAULT_REFRESH_INTERVAL_MS = 15_000;
const DEFAULT_OUTCOME_REFRESH_MIN_INTERVAL_MS = 100;

const connectorErrorCounters = new WeakMap<AppMeter, AppCounter>();
const secretRejectedCounters = new WeakMap<AppMeter, AppCounter>();

function getConnectorErrorCounter(): AppCounter {
  const meter = getMeter();
  let counter = connectorErrorCounters.get(meter);
  if (!counter) {
    counter = meter.createCounter("connector_errors", {
      description: "Total number of connector task failures by system and failure kind",
    });
    connectorErrorCounters.set(meter, counter);
  }
  return counter;
}

function getSecretRejectedCounter(): AppCounter {
  const meter = getMeter();
  let counter = secretRejectedCounters.get(meter);
  if (!counter) {
    counter = meter.createCounter("connector_secret_rejected", {
      description: "Total number of connector calls rejected due to invalid or expired secrets",
    });
    secretRejectedCounters.set(meter, counter);
  }
  return counter;
}

export function classifyConnectorFailureKind(error: unknown): "retryable" | "permanent" {
  if (error instanceof TaskError || error instanceof ConnectorError) {
    return error.kind;
  }
  return "retryable";
}

export function recordConnectorError(systemCode: string, kind: "retryable" | "permanent"): void {
  getConnectorErrorCounter().add(1, { system: systemCode, kind });
}

export function recordConnectorSecretRejected(systemCode: string, credential: string): void {
  getSecretRejectedCounter().add(1, { system: systemCode, credential });
}

function toTimestampMs(value: Date | string | null | undefined): number | null {
  if (value === null || value === undefined) {
    return null;
  }
  const parsed = value instanceof Date ? value : new Date(value);
  const ms = parsed.getTime();
  return Number.isNaN(ms) ? null : ms;
}

function extractSnapshotAtMs(result: unknown, finishedAt: Date | string | null): number | null {
  if (
    result !== null &&
    typeof result === "object" &&
    !Array.isArray(result) &&
    typeof (result as Record<string, unknown>).snapshotAt === "string"
  ) {
    const parsed = toTimestampMs((result as { snapshotAt: string }).snapshotAt);
    if (parsed !== null) {
      return parsed;
    }
  }
  return toTimestampMs(finishedAt);
}

export interface WorkerMetricsMonitorDeps {
  db: DopuskDatabase;
  clock: Clock;
  config: AppConfig;
  observability?: ObservabilityRuntime;
  refreshIntervalMs?: number;
  outcomeRefreshMinIntervalMs?: number;
  onRefresh?: () => Promise<unknown>;
}

export interface WorkerMetricsMonitor {
  readonly refresh: () => Promise<void>;
  readonly start: () => void;
  readonly stop: () => void;
  readonly wrapOutboxMetrics: (base?: OutboxMetricsRecorder) => OutboxMetricsRecorder;
  readonly recordScheduleSuccess: (scheduleName: string, clock?: Clock) => void;
  readonly wrapSchedule: (registration: WorkerScheduleRegistration) => WorkerScheduleRegistration;
}

export function createWorkerMetricsMonitor(deps: WorkerMetricsMonitorDeps): WorkerMetricsMonitor {
  const meter = deps.observability?.metrics.meter ?? getMeter();
  const logger = deps.observability?.logger ?? getAppLogger("worker");
  const refreshIntervalMs = deps.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS;
  const outcomeMinIntervalMs =
    deps.outcomeRefreshMinIntervalMs ?? DEFAULT_OUTCOME_REFRESH_MIN_INTERVAL_MS;

  const requestCounts = new Map<string, number>(REQUEST_STATUSES.map((status) => [status, 0]));
  const outboxDepth = new Map<OutboxOperation, number>(
    OUTBOX_OPERATIONS.map((operation) => [operation, 0]),
  );
  const driftCounts = new Map<string, { system: string; kind: string; count: number }>();
  const snapshotAges = new Map<string, number>();
  const scheduleLastSuccessSeconds = new Map<string, number>();
  let oldestPendingAgeSeconds = 0;

  const connectorErrors = getConnectorErrorCounter();
  const secretRejected = getSecretRejectedCounter();
  const outboxAttemptsCounter = meter.createCounter("outbox_attempts", {
    description: "Total number of outbox task execution attempts by operation",
  });
  for (const operation of OUTBOX_OPERATIONS) {
    outboxAttemptsCounter.add(0, { operation });
  }
  for (const system of deps.config.systems) {
    for (const kind of DRIFT_KINDS) {
      driftCounts.set(`${system.code}\0${kind}`, { system: system.code, kind, count: 0 });
    }
    for (const kind of CONNECTOR_FAILURE_KINDS) {
      connectorErrors.add(0, { system: system.code, kind });
    }
    secretRejected.add(0, {
      system: system.code,
      credential: getConnectorSchema(system.type)?.credentialLabel ?? "credential",
    });
  }

  if (deps.observability) {
    deps.observability.metrics.setOutboxOldestPendingAgeReader(() => oldestPendingAgeSeconds);
  }

  const requestsByStatusGauge = meter.createObservableGauge("requests_by_status", {
    description: "Current number of requests by status",
  });
  requestsByStatusGauge.addCallback((result) => {
    for (const [status, count] of requestCounts) {
      result.observe(count, { status });
    }
  });

  const outboxQueueDepthGauge = meter.createObservableGauge("outbox_queue_depth", {
    description: "Current number of queued outbox tasks by operation",
  });
  outboxQueueDepthGauge.addCallback((result) => {
    for (const [operation, count] of outboxDepth) {
      result.observe(count, { operation });
    }
  });

  const openDriftGauge = meter.createObservableGauge("open_drift", {
    description: "Current number of unresolved drift events by system and kind",
  });
  openDriftGauge.addCallback((result) => {
    for (const entry of driftCounts.values()) {
      result.observe(entry.count, { system: entry.system, kind: entry.kind });
    }
  });

  const snapshotAgeGauge = meter.createObservableGauge("system_snapshot_age_seconds", {
    description: "Age in seconds of the latest system snapshot by system",
    unit: "s",
  });
  snapshotAgeGauge.addCallback((result) => {
    for (const [system, ageSeconds] of snapshotAges) {
      result.observe(ageSeconds, { system });
    }
  });

  const scheduleLastSuccessGauge = meter.createObservableGauge(
    "worker_schedule_last_success_timestamp_seconds",
    {
      description: "Unix timestamp in seconds of the last successful run of a worker schedule",
      unit: "s",
    },
  );
  scheduleLastSuccessGauge.addCallback((result) => {
    for (const [schedule, timestampSeconds] of scheduleLastSuccessSeconds) {
      result.observe(timestampSeconds, { schedule });
    }
  });

  const runRefreshOnce = async (): Promise<void> => {
    try {
      const [requestRows, outboxSnapshot, systems, driftRows, objectMaxRows] = await Promise.all([
        deps.db
          .selectFrom("request")
          .select((eb) => ["status", eb.fn.count<string>("id").as("cnt")])
          .groupBy("status")
          .execute(),
        collectOutboxMetrics(deps.db, deps.clock),
        deps.db.selectFrom("target_system").select(["id", "code"]).execute(),
        deps.db
          .selectFrom("drift_event as d")
          .leftJoin("entitlement as e", "e.id", "d.entitlement_id")
          .leftJoin("external_account as a", "a.id", "d.external_account_id")
          .innerJoin("target_system as s", (join) =>
            join.on((eb) => eb(eb.ref("s.id"), "=", eb.fn.coalesce("e.system_id", "a.system_id"))),
          )
          .select((eb) => [
            "s.code as system",
            "d.kind as kind",
            eb.fn.count<string>("d.id").as("cnt"),
          ])
          .where("d.resolved_at", "is", null)
          .groupBy(["s.code", "d.kind"])
          .execute(),
        deps.db
          .selectFrom("external_object")
          .select((eb) => ["system_id", eb.fn.max<Date | string | null>("seen_at").as("max_seen")])
          .groupBy("system_id")
          .execute(),
        ...(deps.onRefresh ? [Promise.resolve(deps.onRefresh())] : []),
      ]);

      for (const status of REQUEST_STATUSES) {
        requestCounts.set(status, 0);
      }
      for (const row of requestRows) {
        requestCounts.set(row.status, Number(row.cnt));
      }

      oldestPendingAgeSeconds = outboxSnapshot.oldestPendingAgeSeconds;
      for (const operation of OUTBOX_OPERATIONS) {
        outboxDepth.set(operation, outboxSnapshot.queueDepthByOperation[operation] ?? 0);
      }

      const knownSystems = new Set<string>(deps.config.systems.map((system) => system.code));
      for (const system of systems) {
        knownSystems.add(system.code);
      }
      driftCounts.clear();
      for (const systemCode of knownSystems) {
        for (const kind of DRIFT_KINDS) {
          driftCounts.set(`${systemCode}\0${kind}`, { system: systemCode, kind, count: 0 });
        }
      }
      for (const row of driftRows) {
        driftCounts.set(`${row.system}\0${row.kind}`, {
          system: row.system,
          kind: row.kind,
          count: Number(row.cnt),
        });
      }

      const seenMsBySystemId = new Map<string, number>();
      for (const row of objectMaxRows) {
        const ms = toTimestampMs(row.max_seen);
        if (ms !== null) {
          seenMsBySystemId.set(row.system_id, ms);
        }
      }

      const missingObjectSystemIds = systems
        .filter((system) => !seenMsBySystemId.has(system.id))
        .map((system) => system.id);

      if (missingObjectSystemIds.length > 0) {
        const doneTasks = await deps.db
          .selectFrom("outbox_task")
          .distinctOn("system_id")
          .select(["system_id", "finished_at", "result"])
          .where("operation", "=", "refresh_snapshot")
          .where("status", "=", "done")
          .where("system_id", "in", missingObjectSystemIds)
          .orderBy("system_id", "asc")
          .orderBy("id", "desc")
          .limit(missingObjectSystemIds.length)
          .execute();
        for (const row of doneTasks) {
          if (row.system_id && !seenMsBySystemId.has(row.system_id)) {
            const ms = extractSnapshotAtMs(row.result, row.finished_at);
            if (ms !== null) {
              seenMsBySystemId.set(row.system_id, ms);
            }
          }
        }
      }

      const nowMs = deps.clock.now().getTime();
      snapshotAges.clear();
      for (const system of systems) {
        const snapshotMs = seenMsBySystemId.get(system.id);
        if (snapshotMs !== undefined) {
          snapshotAges.set(system.code, Math.max(0, (nowMs - snapshotMs) / 1000));
        }
      }
    } catch {
      logger.warn("Failed to refresh worker metrics");
    }
  };

  let activeRefresh: Promise<void> | undefined;
  let dirty = false;
  let outcomePending = false;
  let lastRefreshStartedMs = -Infinity;
  let timer: ReturnType<typeof setInterval> | undefined;
  let outcomeTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const scheduleTrailingOutcomeRefresh = (): void => {
    if (stopped || outcomeTimer || !outcomePending) {
      return;
    }
    const elapsedMs = performance.now() - lastRefreshStartedMs;
    const delayMs = Math.max(0, Math.ceil(outcomeMinIntervalMs - elapsedMs));
    outcomeTimer = setTimeout(() => {
      outcomeTimer = undefined;
      if (stopped || !outcomePending) {
        return;
      }
      outcomePending = false;
      void refresh();
    }, delayMs);
    outcomeTimer.unref?.();
  };

  const executeRefreshLoop = async (): Promise<void> => {
    do {
      dirty = false;
      outcomePending = false;
      lastRefreshStartedMs = performance.now();
      await runRefreshOnce();
    } while (dirty);
  };

  const refresh = (): Promise<void> => {
    if (outcomeTimer) {
      clearTimeout(outcomeTimer);
      outcomeTimer = undefined;
    }
    if (activeRefresh) {
      dirty = true;
      outcomePending = false;
      return activeRefresh;
    }
    const run = executeRefreshLoop().finally(() => {
      if (activeRefresh === run) {
        activeRefresh = undefined;
      }
      if (outcomePending && !stopped) {
        scheduleTrailingOutcomeRefresh();
      }
    });
    activeRefresh = run;
    return run;
  };

  const triggerOutcomeRefresh = (): void => {
    if (stopped) {
      return;
    }
    if (activeRefresh) {
      outcomePending = true;
      return;
    }
    const elapsedMs = performance.now() - lastRefreshStartedMs;
    if (elapsedMs >= outcomeMinIntervalMs) {
      outcomePending = false;
      void refresh();
      return;
    }
    outcomePending = true;
    scheduleTrailingOutcomeRefresh();
  };

  const start = (): void => {
    stopped = false;
    if (timer) {
      return;
    }
    timer = setInterval(() => {
      void refresh();
    }, refreshIntervalMs);
    timer.unref?.();
  };

  const stop = (): void => {
    stopped = true;
    outcomePending = false;
    if (outcomeTimer) {
      clearTimeout(outcomeTimer);
      outcomeTimer = undefined;
    }
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };

  const wrapOutboxMetrics = (base?: OutboxMetricsRecorder): OutboxMetricsRecorder => ({
    onAttempt: (operation) => {
      outboxAttemptsCounter.add(1, { operation });
      base?.onAttempt?.(operation);
    },
    onOutcome: (operation, outcome) => {
      base?.onOutcome?.(operation, outcome);
      if (outcome === "done" || outcome === "failed" || outcome === "retry") {
        triggerOutcomeRefresh();
      }
    },
  });

  const recordScheduleSuccess = (scheduleName: string, clock: Clock = deps.clock): void => {
    scheduleLastSuccessSeconds.set(scheduleName, clock.now().getTime() / 1000);
  };

  const wrapSchedule = (registration: WorkerScheduleRegistration): WorkerScheduleRegistration => ({
    ...registration,
    handler: async (ctx) => {
      await registration.handler(ctx);
      recordScheduleSuccess(registration.name, ctx.clock);
    },
  });

  return {
    refresh,
    start,
    stop,
    wrapOutboxMetrics,
    recordScheduleSuccess,
    wrapSchedule,
  };
}
