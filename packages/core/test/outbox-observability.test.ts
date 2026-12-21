import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { createApiBoss, createWorkerBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import {
  initObservability,
  type ObservabilityRuntime,
  type SpanProcessorLike,
} from "@dopusk/observability";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import {
  createOutboxRegistry,
  createWorkerRunner,
  enqueueOutboxTask,
  TaskError,
  type WorkerLogger,
} from "../src/index";

const SPAN_STATUS_ERROR = 2;
const SECRET_VALUE = "super-secret-outbox-token-9f8e7d";
const RAW_STACK_MARKER = "at leaked (";

interface CapturedLogEntry {
  level: "debug" | "info" | "warn" | "error";
  message: string;
  details: unknown;
}

function createCapturedLogger(): {
  logger: WorkerLogger & {
    debug: (message: string, details?: unknown) => void;
    warn: (message: string, details?: unknown) => void;
  };
  allLogs: CapturedLogEntry[];
  errorLogs: Array<{ message: string; details: unknown }>;
} {
  const allLogs: CapturedLogEntry[] = [];
  const errorLogs: Array<{ message: string; details: unknown }> = [];
  const record = (level: CapturedLogEntry["level"], message: string, details?: unknown) => {
    allLogs.push({ level, message, details });
    if (level === "error") {
      errorLogs.push({ message, details });
    }
  };
  return {
    logger: {
      debug: (message, details) => record("debug", message, details),
      info: (message, details) => record("info", message, details),
      warn: (message, details) => record("warn", message, details),
      error: (message, details) => record("error", message, details),
    },
    allLogs,
    errorLogs,
  };
}

interface RecordedSpan {
  name: string;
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
      spans.push({
        name: span.name,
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

function makeErrorWithSecretStack(
  kind: "retryable" | "permanent",
  message: string,
  code?: string,
): TaskError {
  const err = new TaskError(kind, message, code ? { code } : undefined);
  err.stack = `TaskError: ${message}\n    at leaked (${SECRET_VALUE}:1:1)`;
  return err;
}

describe("outbox worker failure observability", () => {
  let tdb: TestDatabase;
  let apiBoss: ReturnType<typeof createApiBoss>;
  let systemId: string;
  let grantId: string;
  let activeRuntime: ObservabilityRuntime | undefined;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);

    apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    const person = await tdb.ownerDb
      .insertInto("person")
      .values({ login: "obs-user", full_name: "Obs User", email: "obs@example.com" })
      .returning("id")
      .executeTakeFirstOrThrow();

    const system = await tdb.ownerDb
      .insertInto("target_system")
      .values({ code: "kc-obs", name: "Keycloak Obs", connector_type: "keycloak", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    systemId = system.id;

    const entitlement = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: systemId,
        code: "dev-obs",
        name: "Developers Obs",
        external_ref: JSON.stringify({ object: "/groups/dev-obs" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const grant = await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: person.id,
        entitlement_id: entitlement.id,
        origin: "import",
        status: "pending",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    grantId = grant.id;
  }, 60_000);

  afterEach(async () => {
    await activeRuntime?.shutdown();
    activeRuntime = undefined;
  });

  afterAll(async () => {
    await apiBoss?.stop().catch(() => {});
    await tdb?.stop();
  });

  it("logs redacted error and marks pg-boss process span ERROR on retryable, permanent, exhausted, and timeout failures", async () => {
    const { processor, spans } = createRecordingSpanProcessor();
    const runtimeLogLines: string[] = [];
    activeRuntime = await initObservability({
      component: "worker",
      enableMetricsServer: false,
      secretValues: [SECRET_VALUE],
      writeLogLine: (line) => {
        runtimeLogLines.push(line);
      },
      extraSpanProcessors: [processor],
    });

    const { logger, allLogs, errorLogs } = createCapturedLogger();

    const registry = createOutboxRegistry();
    let releaseLate: (() => void) | undefined;
    const lateGate = new Promise<void>((resolve) => {
      releaseLate = resolve;
    });

    registry.register("sync_grant", {
      execute: async () => {
        throw makeErrorWithSecretStack(
          "retryable",
          `sync failed with ${SECRET_VALUE}`,
          "rate_limited",
        );
      },
    });
    registry.register("check_connection", {
      execute: async (task, ctx) => {
        const mode = (task.payload as { mode?: string } | null)?.mode;
        if (mode === "permanent") {
          throw makeErrorWithSecretStack(
            "permanent",
            `permanent fail with ${SECRET_VALUE}`,
            "system_unavailable",
          );
        }
        if (mode === "exhaust") {
          throw makeErrorWithSecretStack(
            "retryable",
            `exhausted fail with ${SECRET_VALUE}`,
            "system_unavailable",
          );
        }
        if (mode === "timeout") {
          await new Promise<void>((resolve) => {
            if (ctx.signal.aborted) {
              resolve();
              return;
            }
            ctx.signal.addEventListener("abort", () => resolve(), { once: true });
          });
        }
        if (mode === "late") {
          // Deliberately ignore ctx.signal until after pg-boss exports the span.
          await lateGate;
        }
        if (mode === "numeric-name") {
          const err = makeErrorWithSecretStack(
            "permanent",
            `numeric name fail with ${SECRET_VALUE}`,
            "system_unavailable",
          );
          Object.defineProperty(err, "name", { value: 42, configurable: true });
          throw err;
        }
        if (mode === "empty-rejection") {
          throw "";
        }
        return { ok: true };
      },
    });

    const workerBoss = createWorkerBoss(tdb.appUrl, {
      superviseIntervalSeconds: 1,
      monitorIntervalSeconds: 1,
    });
    const runner = createWorkerRunner({
      db: tdb.appDb,
      boss: workerBoss,
      registry,
      clock: new ManualClock("2026-12-21T10:00:00.000Z"),
      secretValues: [SECRET_VALUE],
      pollingIntervalSeconds: 0.5,
      localConcurrency: 8,
      logger,
    });

    try {
      const retryTask = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "sync_grant",
          grantId,
          idempotencyKey: "obs-retryable-1",
          retryLimit: 1,
          retryDelaySeconds: 60,
          retryBackoff: false,
        }),
      );
      const permTask = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "check_connection",
          systemId,
          payload: { mode: "permanent" },
          idempotencyKey: "obs-permanent-1",
          retryLimit: 1,
          retryDelaySeconds: 60,
          retryBackoff: false,
        }),
      );
      const exhaustTask = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "check_connection",
          systemId,
          payload: { mode: "exhaust" },
          idempotencyKey: "obs-exhaust-1",
          retryLimit: 0,
          retryDelaySeconds: 60,
          retryBackoff: false,
        }),
      );
      const timeoutTask = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "check_connection",
          systemId,
          payload: { mode: "timeout" },
          idempotencyKey: "obs-timeout-1",
          retryLimit: 0,
          retryDelaySeconds: 60,
          retryBackoff: false,
          expireInSeconds: 1,
        }),
      );
      const lateTask = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "check_connection",
          systemId,
          payload: { mode: "late" },
          idempotencyKey: "obs-late-1",
          retryLimit: 0,
          retryDelaySeconds: 60,
          retryBackoff: false,
          expireInSeconds: 1,
        }),
      );
      const numericNameTask = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "check_connection",
          systemId,
          payload: { mode: "numeric-name" },
          idempotencyKey: "obs-numeric-name-1",
          retryLimit: 0,
          retryDelaySeconds: 60,
          retryBackoff: false,
        }),
      );
      const emptyRejectionTask = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "check_connection",
          systemId,
          payload: { mode: "empty-rejection" },
          idempotencyKey: "obs-empty-rejection-1",
          retryLimit: 0,
          retryDelaySeconds: 60,
          retryBackoff: false,
        }),
      );

      await runner.start();

      const findJobRow = async (taskId: string) => {
        const res = await sql<{ id: string; state: string; output: unknown }>`
          SELECT id::text AS id, state, output
          FROM pgboss.job
          WHERE data->>'taskId' = ${taskId}
          ORDER BY created_on DESC
          LIMIT 1
        `.execute(tdb.ownerDb);
        return res.rows[0];
      };

      const findTaskRow = (taskId: string) =>
        tdb.appDb
          .selectFrom("outbox_task")
          .select(["status", "last_error"])
          .where("id", "=", taskId)
          .executeTakeFirstOrThrow();

      // Wait until pg-boss has settled all jobs (retry/failed).
      await waitUntil(async () => {
        const jobs = await Promise.all([
          findJobRow(retryTask.id),
          findJobRow(permTask.id),
          findJobRow(exhaustTask.id),
          findJobRow(timeoutTask.id),
          findJobRow(lateTask.id),
          findJobRow(numericNameTask.id),
          findJobRow(emptyRejectionTask.id),
        ]);
        return jobs.every((j) => j !== undefined && (j.state === "retry" || j.state === "failed"));
      });

      const retryJob = await findJobRow(retryTask.id);
      const permJob = await findJobRow(permTask.id);
      const exhaustJob = await findJobRow(exhaustTask.id);
      const timeoutJob = await findJobRow(timeoutTask.id);
      const lateJob = await findJobRow(lateTask.id);
      const numericNameJob = await findJobRow(numericNameTask.id);
      const emptyRejectionJob = await findJobRow(emptyRejectionTask.id);
      expect(retryJob).toBeDefined();
      expect(permJob).toBeDefined();
      expect(exhaustJob).toBeDefined();
      expect(timeoutJob).toBeDefined();
      expect(lateJob).toBeDefined();
      expect(numericNameJob).toBeDefined();
      expect(emptyRejectionJob).toBeDefined();

      const findLogs = (taskId: string) =>
        errorLogs.filter(
          (entry) =>
            entry.message === "outbox task failed" &&
            (entry.details as { taskId?: string } | undefined)?.taskId === taskId,
        );
      const findLog = (taskId: string) =>
        findLogs(taskId)[0]?.details as Record<string, unknown> | undefined;

      await waitUntil(() =>
        [
          retryJob?.id,
          permJob?.id,
          exhaustJob?.id,
          timeoutJob?.id,
          lateJob?.id,
          numericNameJob?.id,
          emptyRejectionJob?.id,
        ].every((jobId) =>
          spans.some(
            (s) => s.attributes["messaging.message.id"] === jobId && s.name.startsWith("process "),
          ),
        ),
      );

      const findProcessSpan = (jobId: string) =>
        spans.find(
          (s) => s.name.startsWith("process ") && s.attributes["messaging.message.id"] === jobId,
        );

      // 1. Retryable failure on attempt 0 (retryCount < retryLimit)
      const retryLog = findLog(retryTask.id);
      expect(retryLog).toMatchObject({
        operation: "sync_grant",
        taskId: retryTask.id,
        jobId: retryJob?.id,
        grantId,
        attempt: 1,
        retryCount: 0,
        retryLimit: 1,
        kind: "retryable",
        code: "rate_limited",
        terminal: false,
        error: "sync failed with ***",
      });
      expect(typeof retryLog?.duration_ms).toBe("number");
      expect(retryLog?.duration_ms as number).toBeGreaterThanOrEqual(0);

      const retryTaskRow = await findTaskRow(retryTask.id);
      expect(retryTaskRow.status).toBe("queued");
      expect(retryTaskRow.last_error).toBe("sync failed with ***");
      expect(JSON.stringify(retryJob?.output)).not.toContain(SECRET_VALUE);

      const retrySpan = findProcessSpan(retryJob?.id ?? "");
      expect(retrySpan?.name).toBe("process sync_grant");
      expect(retrySpan?.status.code).toBe(SPAN_STATUS_ERROR);
      expect(retrySpan?.status.message).toBe("sync failed with ***");
      const retryExEvent = retrySpan?.events.find((e) => e.name === "exception");
      expect(retryExEvent?.attributes["exception.type"]).toBe("TaskError");
      expect(retryExEvent?.attributes["exception.message"]).toBe("sync failed with ***");
      expect(retryExEvent?.attributes["exception.stacktrace"]).toBeUndefined();

      // 2. Permanent failure
      const permLog = findLog(permTask.id);
      expect(permLog).toMatchObject({
        operation: "check_connection",
        taskId: permTask.id,
        jobId: permJob?.id,
        systemId,
        attempt: 1,
        retryCount: 0,
        retryLimit: 1,
        kind: "permanent",
        code: "system_unavailable",
        terminal: true,
        error: "permanent fail with ***",
      });
      const permTaskRow = await findTaskRow(permTask.id);
      expect(permTaskRow.status).toBe("failed");
      expect(permTaskRow.last_error).toBe("permanent fail with ***");
      expect(JSON.stringify(permJob?.output)).not.toContain(SECRET_VALUE);
      const permSpan = findProcessSpan(permJob?.id ?? "");
      expect(permSpan?.name).toBe("process check_connection");
      expect(permSpan?.status.code).toBe(SPAN_STATUS_ERROR);
      const permExEvent = permSpan?.events.find((e) => e.name === "exception");
      expect(permExEvent?.attributes["exception.message"]).toBe("permanent fail with ***");
      expect(permExEvent?.attributes["exception.stacktrace"]).toBeUndefined();

      // 3. Exhausted retry failure (retryCount === retryLimit)
      const exhaustLog = findLog(exhaustTask.id);
      expect(exhaustLog).toMatchObject({
        operation: "check_connection",
        taskId: exhaustTask.id,
        jobId: exhaustJob?.id,
        systemId,
        attempt: 1,
        retryCount: 0,
        retryLimit: 0,
        kind: "retryable",
        code: "system_unavailable",
        terminal: true,
        error: "exhausted fail with ***",
      });
      const exhaustTaskRow = await findTaskRow(exhaustTask.id);
      expect(exhaustTaskRow.status).toBe("failed");
      expect(exhaustTaskRow.last_error).toBe("exhausted fail with ***");
      expect(JSON.stringify(exhaustJob?.output)).not.toContain(SECRET_VALUE);
      const exhaustSpan = findProcessSpan(exhaustJob?.id ?? "");
      expect(exhaustSpan?.status.code).toBe(SPAN_STATUS_ERROR);
      const exhaustExEvent = exhaustSpan?.events.find((e) => e.name === "exception");
      expect(exhaustExEvent?.attributes["exception.message"]).toBe("exhausted fail with ***");
      expect(exhaustExEvent?.attributes["exception.stacktrace"]).toBeUndefined();

      // 4. Timeout abort (handler resolves immediately on abort)
      const timeoutLog = findLog(timeoutTask.id);
      expect(timeoutLog).toMatchObject({
        operation: "check_connection",
        taskId: timeoutTask.id,
        jobId: timeoutJob?.id,
        systemId,
        attempt: 1,
        retryCount: 0,
        retryLimit: 0,
        kind: "retryable",
        terminal: true,
        error: "Task attempt aborted after timeout",
      });
      expect(findLogs(timeoutTask.id)).toHaveLength(1);
      expect(JSON.stringify(timeoutJob?.output)).not.toContain(SECRET_VALUE);
      const timeoutSpan = findProcessSpan(timeoutJob?.id ?? "");
      expect(timeoutSpan?.status.code).toBe(SPAN_STATUS_ERROR);
      const timeoutAppEvent = timeoutSpan?.events.find(
        (e) =>
          e.name === "exception" &&
          e.attributes["exception.message"] === "Task attempt aborted after timeout",
      );
      expect(timeoutAppEvent).toBeDefined();
      expect(timeoutAppEvent?.attributes["exception.stacktrace"]).toBeUndefined();

      // 5. Timeout abort where handler ignores ctx.signal (must log and record app event BEFORE handler returns)
      const lateLogsBeforeRelease = findLogs(lateTask.id);
      expect(lateLogsBeforeRelease).toHaveLength(1);
      expect(lateLogsBeforeRelease[0]?.details).toMatchObject({
        operation: "check_connection",
        taskId: lateTask.id,
        jobId: lateJob?.id,
        systemId,
        attempt: 1,
        retryCount: 0,
        retryLimit: 0,
        kind: "retryable",
        terminal: true,
        error: "Task attempt aborted after timeout",
      });
      const lateSpan = findProcessSpan(lateJob?.id ?? "");
      expect(lateSpan?.status.code).toBe(SPAN_STATUS_ERROR);
      const lateAppEvent = lateSpan?.events.find(
        (e) =>
          e.name === "exception" &&
          e.attributes["exception.message"] === "Task attempt aborted after timeout",
      );
      expect(lateAppEvent).toBeDefined();
      expect(lateAppEvent?.attributes["exception.stacktrace"]).toBeUndefined();
      expect(JSON.stringify(allLogs)).not.toContain(SECRET_VALUE);
      expect(JSON.stringify(allLogs)).not.toContain(RAW_STACK_MARKER);
      expect(JSON.stringify(spans)).not.toContain(SECRET_VALUE);
      expect(JSON.stringify(spans)).not.toContain(RAW_STACK_MARKER);
      releaseLate?.();
      await Bun.sleep(100);
      expect(findLogs(lateTask.id)).toHaveLength(1);

      // 6. Numeric error.name with non-empty secretValues must not break settlement
      const numericTaskRow = await findTaskRow(numericNameTask.id);
      expect(numericTaskRow.status).toBe("failed");
      expect(numericTaskRow.last_error).toBe("numeric name fail with ***");
      expect(JSON.stringify(numericNameJob?.output)).not.toContain(SECRET_VALUE);
      const numericSpan = findProcessSpan(numericNameJob?.id ?? "");
      expect(numericSpan?.status.code).toBe(SPAN_STATUS_ERROR);
      expect(
        numericSpan?.events.find((e) => e.name === "exception")?.attributes["exception.type"],
      ).toBe("42");

      // 7. Empty string rejection still records an exception event and settles task as failed
      const emptyTaskRow = await findTaskRow(emptyRejectionTask.id);
      expect(emptyTaskRow.status).toBe("failed");
      expect(findLog(emptyRejectionTask.id)).toMatchObject({
        operation: "check_connection",
        taskId: emptyRejectionTask.id,
        kind: "retryable",
        terminal: true,
        error: "",
      });
      const emptySpan = findProcessSpan(emptyRejectionJob?.id ?? "");
      expect(emptySpan?.status.code).toBe(SPAN_STATUS_ERROR);
      const emptyEvent = emptySpan?.events.find((e) => e.name === "exception");
      expect(emptyEvent).toBeDefined();
      expect(emptyEvent?.attributes["exception.type"]).toBe("Error");

      // Full unfiltered check across all captured logger calls, runtime logs, and exported spans.
      expect(JSON.stringify(allLogs)).not.toContain(SECRET_VALUE);
      expect(JSON.stringify(allLogs)).not.toContain(RAW_STACK_MARKER);
      expect(JSON.stringify(runtimeLogLines)).not.toContain(SECRET_VALUE);
      expect(JSON.stringify(runtimeLogLines)).not.toContain(RAW_STACK_MARKER);
      expect(JSON.stringify(spans)).not.toContain(SECRET_VALUE);
      expect(JSON.stringify(spans)).not.toContain(RAW_STACK_MARKER);
    } finally {
      releaseLate?.();
      await runner.stop().catch(() => {});
    }
  }, 60_000);

  it("logs failure cleanly when tracing is disabled (no active OTel span)", async () => {
    const { logger, allLogs, errorLogs } = createCapturedLogger();

    const registry = createOutboxRegistry();
    registry.register("check_connection", {
      execute: async () => {
        throw makeErrorWithSecretStack(
          "permanent",
          `no-span fail with ${SECRET_VALUE}`,
          "system_unavailable",
        );
      },
    });

    const workerBoss = createWorkerBoss(tdb.appUrl);
    const runner = createWorkerRunner({
      db: tdb.appDb,
      boss: workerBoss,
      registry,
      clock: new ManualClock("2026-12-21T10:05:00.000Z"),
      secretValues: [SECRET_VALUE],
      pollingIntervalSeconds: 0.5,
      logger,
    });

    try {
      const task = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "check_connection",
          systemId,
          idempotencyKey: "obs-no-span-1",
          retryLimit: 0,
        }),
      );

      await runner.start();

      await waitUntil(async () => {
        const row = await tdb.appDb
          .selectFrom("outbox_task")
          .select("status")
          .where("id", "=", task.id)
          .executeTakeFirstOrThrow();
        return row.status === "failed";
      });

      const entry = errorLogs.find(
        (item) =>
          item.message === "outbox task failed" &&
          (item.details as { taskId?: string } | undefined)?.taskId === task.id,
      );
      expect(entry?.details).toMatchObject({
        operation: "check_connection",
        taskId: task.id,
        kind: "permanent",
        terminal: true,
        error: "no-span fail with ***",
      });
      expect(JSON.stringify(allLogs)).not.toContain(SECRET_VALUE);
      expect(JSON.stringify(allLogs)).not.toContain(RAW_STACK_MARKER);
    } finally {
      await runner.stop().catch(() => {});
    }
  }, 60_000);
});
