import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConnectorError } from "@dopusk/connector-kit";
import { createApiBoss, createWorkerBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import {
  collectOutboxMetrics,
  createOutbox,
  createOutboxRegistry,
  createWorkerRunner,
  enqueueOutboxTask,
  OUTBOX_OPERATIONS,
  type OutboxTaskInput,
  outboxIdempotencyKey,
  TaskError,
} from "../src/index";

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 10_000,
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

// Compile-time type checks: invalid subject combinations must be rejected by TypeScript.
function _verifyOutboxTypeSafety(): void {
  const validGrant: OutboxTaskInput = {
    operation: "sync_grant",
    grantId: 1,
    grantStatus: "pending",
  };
  const validAccount: OutboxTaskInput = {
    operation: "ensure_account",
    personId: 1,
    systemId: 2,
  };
  void validGrant;
  void validAccount;

  // @ts-expect-error derived sync_grant keys require a status
  const invalidKey1: OutboxTaskInput = { operation: "sync_grant", grantId: 1 };
  // @ts-expect-error derived apply_entitlement keys require a revision
  const invalidKey2: OutboxTaskInput = { operation: "apply_entitlement", entitlementId: 1 };
  void invalidKey1;
  void invalidKey2;

  // @ts-expect-error sync_grant requires grantId, not systemId
  const invalidSubject1: OutboxTaskInput = { operation: "sync_grant", systemId: 1 };
  // @ts-expect-error sync_grant forbids personId
  const invalidSubject2: OutboxTaskInput = {
    operation: "sync_grant",
    grantId: 1,
    grantStatus: "pending",
    personId: 2,
  };
  // @ts-expect-error ensure_account requires both personId and systemId
  const invalidSubject3: OutboxTaskInput = { operation: "ensure_account", personId: 1 };
  // @ts-expect-error refresh_snapshot forbids entitlementId
  const invalidSubject4: OutboxTaskInput = {
    operation: "refresh_snapshot",
    systemId: 1,
    entitlementId: 2,
  };
  // @ts-expect-error notify forbids grantId
  const invalidSubject5: OutboxTaskInput = { operation: "notify", notificationId: 1, grantId: 2 };
  void invalidSubject1;
  void invalidSubject2;
  void invalidSubject3;
  void invalidSubject4;
  void invalidSubject5;
}
void _verifyOutboxTypeSafety;

describe("core outbox and worker runner", () => {
  let tdb: TestDatabase;
  let personId: string;
  let systemId: string;
  let entitlementId: string;
  let grantId: string;
  let notificationId: string;
  let driftEventId: string;
  const tempDirs: string[] = [];

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);

    const p = await tdb.ownerDb
      .insertInto("person")
      .values({ login: "outbox-user", full_name: "Outbox User", email: "outbox@example.com" })
      .returning("id")
      .executeTakeFirstOrThrow();
    personId = p.id;

    const sys = await tdb.ownerDb
      .insertInto("target_system")
      .values({ code: "kc-outbox", name: "Keycloak", connector_type: "keycloak", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    systemId = sys.id;

    const ent = await tdb.ownerDb
      .insertInto("entitlement")
      .values({
        system_id: systemId,
        code: "dev-outbox",
        name: "Developers",
        external_ref: JSON.stringify({ object: "/groups/dev-outbox" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    entitlementId = ent.id;

    const grant = await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: personId,
        entitlement_id: entitlementId,
        origin: "import",
        status: "pending",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    grantId = grant.id;

    const notif = await tdb.ownerDb
      .insertInto("notification")
      .values({
        event: "grant.active",
        channel: "pachka",
        dedupe_key: "outbox-test-notif-1",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    notificationId = notif.id;

    const run = await tdb.ownerDb
      .insertInto("reconcile_run")
      .values({ system_id: systemId, ceiling: "observe" })
      .returning("id")
      .executeTakeFirstOrThrow();

    const drift = await tdb.ownerDb
      .insertInto("drift_event")
      .values({
        run_id: run.id,
        entitlement_id: entitlementId,
        kind: "missing",
        grant_id: grantId,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    driftEventId = drift.id;
  }, 120_000);

  afterAll(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    await tdb?.stop();
  }, 60_000);

  it("enqueues every subject variant passing DB CHECK constraints and rejects secret-like payload fields", async () => {
    const apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    try {
      const outbox = createOutbox({ boss: apiBoss });
      const variants: OutboxTaskInput[] = [
        {
          operation: "sync_grant",
          grantId,
          grantStatus: "pending",
          expiresAt: null,
          priority: 5,
          requestedBy: personId,
        },
        { operation: "issue_vpn_profile", grantId },
        {
          operation: "issue_credential",
          grantId,
          payload: { recipientKey: Buffer.alloc(1216, 1).toString("base64url") },
          idempotencyKey: `issue_credential:${grantId}:test`,
        },
        {
          operation: "issue_database_password",
          grantId,
          payload: { recipientKey: Buffer.alloc(1216, 1).toString("base64url") },
          idempotencyKey: `issue_database_password:${grantId}:test`,
        },
        { operation: "ensure_account", personId, systemId, inviteOnly: true },
        { operation: "disable_account", personId, systemId, priority: 10 },
        { operation: "apply_entitlement", entitlementId, revision: 1 },
        { operation: "refresh_snapshot", systemId },
        { operation: "check_connection", systemId },
        { operation: "notify", notificationId },
        { operation: "resolve_drift", driftEventId },
        { operation: "issue_ssh_certificate", personId, systemId, idempotencyKey: "ssh-test" },
        { operation: "enable_account", personId, systemId },
        { operation: "remove_account_access", systemId, externalAccountId: 777 },
      ];

      expect(variants.map((v) => v.operation)).toEqual([...OUTBOX_OPERATIONS]);

      const createdIds: string[] = [];
      await tdb.appDb.transaction().execute(async (trx) => {
        for (const variant of variants) {
          const task = await outbox.enqueue(trx, variant);
          expect(task.status).toBe("queued");
          const duplicate = await outbox.enqueue(trx, variant);
          expect({ operation: variant.operation, id: duplicate.id }).toEqual({
            operation: variant.operation,
            id: task.id,
          });
          createdIds.push(task.id);
        }
      });

      expect(createdIds).toHaveLength(variants.length);
      const actual = await tdb.appDb
        .selectFrom("outbox_task")
        .select(["id", "idempotency_key"])
        .where("id", "in", createdIds)
        .execute();
      expect(actual.map((row) => row.idempotency_key).sort()).toEqual(
        [
          `sync_grant:${grantId}:pending:perpetual`,
          `issue_vpn_profile:${grantId}`,
          `issue_credential:${grantId}:test`,
          `issue_database_password:${grantId}:test`,
          `ensure_account:${personId}:${systemId}:invite`,
          `disable_account:${personId}:${systemId}`,
          `apply_entitlement:${entitlementId}:1`,
          `refresh_snapshot:${systemId}`,
          `check_connection:${systemId}`,
          `notify:${notificationId}`,
          `resolve_drift:${driftEventId}`,
          "ssh-test",
          `enable_account:${personId}:${systemId}`,
          `remove_account_access:${systemId}:777`,
        ].sort(),
      );
      const jobCounts = await sql<{ task_id: string; count: string }>`
        SELECT data->>'taskId' AS task_id, count(*)::text AS count
        FROM pgboss.job WHERE data->>'taskId' = ANY(${createdIds}::text[])
        GROUP BY data->>'taskId'
      `.execute(tdb.ownerDb);
      expect(jobCounts.rows).toHaveLength(variants.length);
      expect(jobCounts.rows.every((row) => row.count === "1")).toBe(true);
      const otherSystem = await tdb.ownerDb
        .insertInto("target_system")
        .values({ code: "second-outbox", name: "Second", connector_type: "keycloak", mark: 1 })
        .returning("id")
        .executeTakeFirstOrThrow();
      const otherNotification = await tdb.ownerDb
        .insertInto("notification")
        .values({ event: "grant.active", channel: "pachka", dedupe_key: "outbox-test-notif-2" })
        .returning("id")
        .executeTakeFirstOrThrow();
      for (const variant of [
        { operation: "refresh_snapshot", systemId: otherSystem.id },
        { operation: "disable_account", personId, systemId: otherSystem.id },
        { operation: "notify", notificationId: otherNotification.id },
      ] satisfies OutboxTaskInput[]) {
        const task = await tdb.appDb.transaction().execute((trx) => outbox.enqueue(trx, variant));
        expect(createdIds).not.toContain(task.id);
        const duplicate = await tdb.appDb
          .transaction()
          .execute((trx) => outbox.enqueue(trx, variant));
        expect(duplicate.id).toBe(task.id);
        const jobs = await sql<{ count: string }>`
          SELECT count(*)::text AS count FROM pgboss.job WHERE data->>'taskId' = ${task.id}
        `.execute(tdb.ownerDb);
        expect(jobs.rows[0]?.count).toBe("1");
      }
      expect(outboxIdempotencyKey.syncGrant(1, "active", "2026-12-01T00:00:00.000Z")).toBe(
        "sync_grant:1:active:2026-12-01T00:00:00.000Z",
      );
      expect(outboxIdempotencyKey.syncGrant(1, "active", null)).toBe(
        "sync_grant:1:active:perpetual",
      );
      expect(outboxIdempotencyKey.ensureAccount(2, 3, false)).toBe("ensure_account:2:3");
      expect(outboxIdempotencyKey.ensureAccount(2, 3, true)).toBe("ensure_account:2:3:invite");

      await expect(
        tdb.appDb.transaction().execute((trx) =>
          outbox.enqueue(trx, {
            operation: "check_connection",
            systemId,
            idempotencyKey: "secret-payload-check",
            payload: { nested: { apiToken: "do-not-store" } },
          }),
        ),
      ).rejects.toThrow("Outbox payload must not contain secret fields");

      // Clean up queued jobs so subsequent tests start with a clean queue.
      await sql`UPDATE outbox_task SET status = 'done' WHERE status = 'queued'`.execute(
        tdb.ownerDb,
      );
      await sql`DELETE FROM pgboss.job`.execute(tdb.ownerDb);
    } finally {
      await apiBoss.stop();
    }
  }, 30_000);

  it("never executes a task from a rolled-back transaction and executes a committed task within 10s", async () => {
    const apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    const executedTaskIds: string[] = [];
    const clock = new ManualClock("2026-06-01T10:00:00.000Z");
    const registry = createOutboxRegistry().register("check_connection", {
      execute: async (task) => {
        executedTaskIds.push(task.id);
        return { ok: true, systemId: task.systemId };
      },
    });

    const workerBoss = createWorkerBoss(tdb.appUrl);
    const runner = createWorkerRunner({
      db: tdb.appDb,
      boss: workerBoss,
      clock,
      registry,
      pollingIntervalSeconds: 0.5,
    });
    await runner.start();

    try {
      let rolledBackTaskId = "";
      await expect(
        tdb.appDb.transaction().execute(async (trx) => {
          const t = await enqueueOutboxTask(trx, apiBoss, {
            operation: "check_connection",
            systemId,
            idempotencyKey: "tx-rollback-probe",
          });
          rolledBackTaskId = t.id;
          throw new Error("rollback_forced");
        }),
      ).rejects.toThrow("rollback_forced");

      const rolledBackRow = await tdb.appDb
        .selectFrom("outbox_task")
        .selectAll()
        .where("idempotency_key", "=", "tx-rollback-probe")
        .executeTakeFirst();
      expect(rolledBackRow).toBeUndefined();

      const rolledBackBossJobs = await sql<{ cnt: string }>`
        SELECT COUNT(*)::text AS cnt
        FROM pgboss.job
        WHERE name = 'check_connection'
          AND data->>'taskId' = ${rolledBackTaskId}
      `.execute(tdb.ownerDb);
      expect(rolledBackBossJobs.rows[0]?.cnt).toBe("0");

      await Bun.sleep(1_200);
      expect(executedTaskIds).toEqual([]);

      const committed = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "check_connection",
          systemId,
          idempotencyKey: "tx-commit-probe",
        }),
      );

      await waitUntil(async () => {
        const row = await tdb.appDb
          .selectFrom("outbox_task")
          .selectAll()
          .where("id", "=", committed.id)
          .executeTakeFirst();
        return row?.status === "done";
      }, 10_000);

      expect(executedTaskIds).toEqual([committed.id]);
      const doneRow = await tdb.appDb
        .selectFrom("outbox_task")
        .selectAll()
        .where("id", "=", committed.id)
        .executeTakeFirstOrThrow();
      expect(doneRow.attempts).toBe(1);
      expect(doneRow.result).toEqual({ ok: true, systemId });
      expect(doneRow.finished_at?.toISOString()).toBe("2026-06-01T10:00:00.000Z");
    } finally {
      await runner.stop();
      await apiBoss.stop();
    }
  }, 30_000);

  it("deduplicates idempotency keys only while queued, allows re-enqueue after done, and ignores redeliveries", async () => {
    const apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    const clock = new ManualClock("2026-06-01T11:00:00.000Z");
    let handlerCalls = 0;
    const registry = createOutboxRegistry().register("refresh_snapshot", {
      execute: async () => {
        handlerCalls += 1;
        return { call: handlerCalls };
      },
    });

    try {
      const key = "dedupe-probe-key";
      const first = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "refresh_snapshot",
          systemId,
          idempotencyKey: key,
        }),
      );

      const duplicate = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "refresh_snapshot",
          systemId,
          idempotencyKey: key,
        }),
      );

      expect(duplicate.id).toBe(first.id);

      const bossCount = await sql<{ cnt: string }>`
        SELECT COUNT(*)::text AS cnt
        FROM pgboss.job
        WHERE name = 'refresh_snapshot'
          AND data->>'taskId' = ${first.id}
      `.execute(tdb.ownerDb);
      expect(bossCount.rows[0]?.cnt).toBe("1");

      const workerBoss = createWorkerBoss(tdb.appUrl);
      const runner = createWorkerRunner({
        db: tdb.appDb,
        boss: workerBoss,
        clock,
        registry,
        pollingIntervalSeconds: 0.5,
      });
      await runner.start();

      try {
        await waitUntil(async () => {
          const row = await tdb.appDb
            .selectFrom("outbox_task")
            .select("status")
            .where("id", "=", first.id)
            .executeTakeFirst();
          return row?.status === "done";
        }, 10_000);
        expect(handlerCalls).toBe(1);

        // Redelivery of a pg-boss job pointing to an already-done row must be a no-op.
        const redeliveredJobId = await tdb.appDb.transaction().execute(async (trx) => {
          const result = await sql<{ id: string }>`
            SELECT id FROM outbox_task WHERE id = ${first.id}
          `.execute(trx);
          expect(result.rows).toHaveLength(1);
          return apiBoss.send("refresh_snapshot", { taskId: first.id });
        });
        expect(redeliveredJobId).toBeTruthy();

        await waitUntil(async () => {
          const jobs = await sql<{ state: string }>`
            SELECT state::text AS state FROM pgboss.job WHERE id = ${redeliveredJobId}
          `.execute(tdb.ownerDb);
          return jobs.rows[0]?.state === "completed";
        }, 10_000);
        expect(handlerCalls).toBe(1);

        const afterDone = await tdb.appDb.transaction().execute((trx) =>
          enqueueOutboxTask(trx, apiBoss, {
            operation: "refresh_snapshot",
            systemId,
            idempotencyKey: key,
          }),
        );
        expect(afterDone.id).not.toBe(first.id);

        await waitUntil(async () => {
          const row = await tdb.appDb
            .selectFrom("outbox_task")
            .select("status")
            .where("id", "=", afterDone.id)
            .executeTakeFirst();
          return row?.status === "done";
        }, 10_000);
        expect(handlerCalls).toBe(2);
      } finally {
        await runner.stop();
      }
    } finally {
      await apiBoss.stop();
    }
  }, 30_000);

  it("retries retryable errors with increasing backoff until exhausted, invokes failure handler with redacted error, and never retries permanent errors", async () => {
    const apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    const clock = new ManualClock("2026-06-01T12:00:00.000Z");
    const secretToken = "super-secret-connector-token-value";
    const failureCalls: Array<{ taskId: string; kind: string; message: string }> = [];
    const attemptTimes: number[] = [];

    let syncAttempts = 0;
    let applyAttempts = 0;

    const registry = createOutboxRegistry()
      .register("sync_grant", {
        execute: async () => {
          syncAttempts += 1;
          attemptTimes.push(Date.now());
          throw new TaskError("retryable", `Transient failure using ${secretToken}`);
        },
        onFailure: async (_trx, task, err) => {
          failureCalls.push({ taskId: task.id, kind: err.kind, message: err.message });
        },
      })
      .register("apply_entitlement", {
        execute: async () => {
          applyAttempts += 1;
          throw new TaskError("permanent", `Invalid target group with ${secretToken}`, {
            code: "group_invalid",
          });
        },
        onFailure: async (_trx, task, err) => {
          failureCalls.push({ taskId: task.id, kind: err.kind, message: err.message });
        },
      });

    const workerBoss = createWorkerBoss(tdb.appUrl);
    const runner = createWorkerRunner({
      db: tdb.appDb,
      boss: workerBoss,
      clock,
      registry,
      secretValues: [secretToken],
      pollingIntervalSeconds: 0.5,
    });
    await runner.start();

    try {
      const retryTask = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "sync_grant",
          grantId,
          idempotencyKey: "retryable-exhaust-probe",
          retryLimit: 2,
          retryDelaySeconds: 1,
          retryDelayMaxSeconds: 8,
          retryBackoff: true,
        }),
      );

      const permanentTask = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "apply_entitlement",
          entitlementId,
          idempotencyKey: "permanent-fail-probe",
          retryLimit: 5,
          retryDelaySeconds: 1,
          retryDelayMaxSeconds: 8,
          retryBackoff: true,
        }),
      );

      await waitUntil(async () => {
        const permRow = await tdb.appDb
          .selectFrom("outbox_task")
          .select(["status", "last_error"])
          .where("id", "=", permanentTask.id)
          .executeTakeFirst();
        const retryRow = await tdb.appDb
          .selectFrom("outbox_task")
          .select(["status", "last_error"])
          .where("id", "=", retryTask.id)
          .executeTakeFirst();
        return (
          permRow?.status === "failed" &&
          retryRow?.status === "failed" &&
          !permRow.last_error?.startsWith("[outbox failure handler pending] ") &&
          !retryRow.last_error?.startsWith("[outbox failure handler pending] ") &&
          failureCalls.length === 2
        );
      }, 20_000);

      expect(applyAttempts).toBe(1);
      expect(syncAttempts).toBe(3);

      // Backoff increases between attempt 1->2 and 2->3 (1-2s then 2-4s, plus polling).
      expect(attemptTimes).toHaveLength(3);
      const firstGap = (attemptTimes[1] ?? 0) - (attemptTimes[0] ?? 0);
      const secondGap = (attemptTimes[2] ?? 0) - (attemptTimes[1] ?? 0);
      expect(firstGap).toBeGreaterThanOrEqual(800);
      expect(secondGap).toBeGreaterThanOrEqual(1_500);
      const backoffConfig = await sql<{ retry_backoff: boolean; retry_delay: number }>`
        SELECT retry_backoff, retry_delay FROM pgboss.job WHERE data->>'taskId' = ${retryTask.id}
      `.execute(tdb.ownerDb);
      expect(backoffConfig.rows[0]).toEqual({ retry_backoff: true, retry_delay: 1 });

      const failedRetryRow = await tdb.appDb
        .selectFrom("outbox_task")
        .selectAll()
        .where("id", "=", retryTask.id)
        .executeTakeFirstOrThrow();
      expect(failedRetryRow.attempts).toBe(3);
      expect(failedRetryRow.last_error).not.toContain(secretToken);
      expect(failedRetryRow.last_error).toContain("***");
      expect(failedRetryRow.result).toEqual({ kind: "retryable" });

      const failedPermRow = await tdb.appDb
        .selectFrom("outbox_task")
        .selectAll()
        .where("id", "=", permanentTask.id)
        .executeTakeFirstOrThrow();
      expect(failedPermRow.attempts).toBe(1);
      expect(failedPermRow.last_error).not.toContain(secretToken);
      expect(failedPermRow.last_error).toContain("***");
      expect(failedPermRow.result).toEqual({ kind: "permanent", code: "group_invalid" });

      expect(failureCalls).toHaveLength(2);
      expect(failureCalls.every((c) => !c.message.includes(secretToken))).toBe(true);
    } finally {
      await runner.stop();
      await apiBoss.stop();
    }
  }, 30_000);

  it("defers the next attempt to the connector's Retry-After and keeps a retry without it on the queue delay", async () => {
    const apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    const clock = new ManualClock("2026-06-01T12:00:00.000Z");
    const attemptsByTask = new Map<string, number>();
    const attemptTimes = new Map<string, number[]>();

    const registry = createOutboxRegistry().register("sync_grant", {
      execute: async (task) => {
        const count = (attemptsByTask.get(task.id) ?? 0) + 1;
        attemptsByTask.set(task.id, count);
        attemptTimes.set(task.id, [...(attemptTimes.get(task.id) ?? []), Date.now()]);
        if (count > 1) {
          return { attempt: count };
        }
        if (task.idempotencyKey === "retry-after-probe") {
          throw new TaskError("retryable", "GitLab rate limit exceeded (HTTP 429)", {
            code: "system_unavailable",
            cause: new ConnectorError(
              "retryable",
              "system_unavailable",
              "GitLab rate limit exceeded",
              {
                retryAfterMs: 4_000,
              },
            ),
          });
        }
        throw new TaskError("retryable", "GitLab server error (HTTP 503)", {
          code: "system_unavailable",
        });
      },
    });

    const workerBoss = createWorkerBoss(tdb.appUrl);
    const runner = createWorkerRunner({
      db: tdb.appDb,
      boss: workerBoss,
      clock,
      registry,
      pollingIntervalSeconds: 0.5,
    });
    await runner.start();

    try {
      const enqueue = (idempotencyKey: string) =>
        tdb.appDb.transaction().execute((trx) =>
          enqueueOutboxTask(trx, apiBoss, {
            operation: "sync_grant",
            grantId,
            idempotencyKey,
            retryLimit: 2,
            retryDelaySeconds: 1,
            retryDelayMaxSeconds: 8,
            retryBackoff: true,
          }),
        );
      const retryAfterTask = await enqueue("retry-after-probe");
      const plainTask = await enqueue("plain-retry-probe");

      const isDone = async (taskId: string) => {
        const row = await tdb.appDb
          .selectFrom("outbox_task")
          .select(["status", "attempts"])
          .where("id", "=", taskId)
          .executeTakeFirst();
        return row?.status === "done" && row.attempts === 2;
      };
      await waitUntil(
        async () => (await isDone(retryAfterTask.id)) && isDone(plainTask.id),
        20_000,
      );

      // Both attempts of each task ran, and the deferred one waited for the whole Retry-After.
      const retryAfterTimes = attemptTimes.get(retryAfterTask.id) ?? [];
      const plainTimes = attemptTimes.get(plainTask.id) ?? [];
      expect(retryAfterTimes).toHaveLength(2);
      expect(plainTimes).toHaveLength(2);
      const retryAfterGap = (retryAfterTimes[1] ?? 0) - (retryAfterTimes[0] ?? 0);
      const plainGap = (plainTimes[1] ?? 0) - (plainTimes[0] ?? 0);
      expect(retryAfterGap).toBeGreaterThanOrEqual(3_800);
      expect(plainGap).toBeLessThan(retryAfterGap);

      // The queue row keeps the retry's start: the deferred one is later than the queue delay.
      const scheduled = await sql<{ task_id: string; delay_seconds: number }>`
        SELECT data->>'taskId' AS task_id,
               EXTRACT(EPOCH FROM (start_after - created_on))::float8 AS delay_seconds
        FROM pgboss.job
        WHERE data->>'taskId' = ANY(${[retryAfterTask.id, plainTask.id]}::text[])
      `.execute(tdb.ownerDb);
      const delayByTask = new Map(scheduled.rows.map((row) => [row.task_id, row.delay_seconds]));
      expect(delayByTask.get(retryAfterTask.id)).toBeGreaterThanOrEqual(3.8);
      expect(delayByTask.get(plainTask.id)).toBeLessThan(3.8);

      const retryAfterRow = await tdb.appDb
        .selectFrom("outbox_task")
        .select(["status", "attempts", "last_error"])
        .where("id", "=", retryAfterTask.id)
        .executeTakeFirstOrThrow();
      expect(retryAfterRow).toEqual({
        status: "done",
        attempts: 2,
        last_error: null,
      });
    } finally {
      await runner.stop();
      await apiBoss.stop();
    }
  }, 30_000);

  it("keeps the backoff pause when Retry-After is longer than the queue delay but shorter than the scheduled retry", async () => {
    const apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    const clock = new ManualClock("2026-06-01T12:00:00.000Z");
    const attemptTimes: number[] = [];

    const registry = createOutboxRegistry().register("sync_grant", {
      execute: async () => {
        attemptTimes.push(Date.now());
        if (attemptTimes.length > 3) {
          return { attempt: attemptTimes.length };
        }
        throw new TaskError("retryable", "GitLab rate limit exceeded (HTTP 429)", {
          code: "system_unavailable",
          cause: new ConnectorError(
            "retryable",
            "system_unavailable",
            "GitLab rate limit exceeded",
            { retryAfterMs: 2_000 },
          ),
        });
      },
    });

    const workerBoss = createWorkerBoss(tdb.appUrl);
    const runner = createWorkerRunner({
      db: tdb.appDb,
      boss: workerBoss,
      clock,
      registry,
      pollingIntervalSeconds: 0.5,
    });
    await runner.start();

    try {
      const task = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "sync_grant",
          grantId,
          idempotencyKey: "retry-after-backoff-probe",
          retryLimit: 3,
          retryDelaySeconds: 1,
          retryDelayMaxSeconds: 8,
          retryBackoff: true,
        }),
      );

      await waitUntil(async () => {
        const row = await tdb.appDb
          .selectFrom("outbox_task")
          .select(["status", "attempts"])
          .where("id", "=", task.id)
          .executeTakeFirst();
        return row?.status === "done" && row.attempts === 4;
      }, 30_000);

      // The third backoff pause is 4-8s: the 2s hint, longer than the queue delay, does not shorten it.
      expect(attemptTimes).toHaveLength(4);
      const thirdGap = (attemptTimes[3] ?? 0) - (attemptTimes[2] ?? 0);
      expect(thirdGap).toBeGreaterThanOrEqual(3_800);
    } finally {
      await runner.stop();
      await apiBoss.stop();
    }
  }, 40_000);

  it("leaves the scheduled retry untouched when Retry-After is not longer than the queue delay", async () => {
    const apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    const clock = new ManualClock("2026-06-01T12:00:00.000Z");
    const attemptTimes: number[] = [];

    const registry = createOutboxRegistry().register("sync_grant", {
      execute: async () => {
        attemptTimes.push(Date.now());
        if (attemptTimes.length > 1) {
          return { attempt: attemptTimes.length };
        }
        throw new TaskError("retryable", "GitLab server error (HTTP 503)", {
          code: "system_unavailable",
          cause: new ConnectorError("retryable", "system_unavailable", "GitLab server error", {
            retryAfterMs: 1_000,
          }),
        });
      },
    });

    const workerBoss = createWorkerBoss(tdb.appUrl);
    const runner = createWorkerRunner({
      db: tdb.appDb,
      boss: workerBoss,
      clock,
      registry,
      pollingIntervalSeconds: 0.5,
    });
    await runner.start();

    try {
      const task = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "sync_grant",
          grantId,
          idempotencyKey: "retry-after-base-probe",
          retryLimit: 1,
          retryDelaySeconds: 3,
          retryDelayMaxSeconds: 8,
          retryBackoff: true,
        }),
      );

      await waitUntil(async () => {
        const row = await tdb.appDb
          .selectFrom("outbox_task")
          .select(["status", "attempts"])
          .where("id", "=", task.id)
          .executeTakeFirst();
        return row?.status === "done" && row.attempts === 2;
      }, 20_000);

      // The 1s hint is shorter than the 3-6s backoff pause: the retry waits for the pause.
      expect(attemptTimes).toHaveLength(2);
      const gap = (attemptTimes[1] ?? 0) - (attemptTimes[0] ?? 0);
      expect(gap).toBeGreaterThanOrEqual(2_800);
    } finally {
      await runner.stop();
      await apiBoss.stop();
    }
  }, 30_000);

  it("ignores a Retry-After above the queue's longest pause and retries on the queue delay", async () => {
    const apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    const clock = new ManualClock("2026-06-01T12:00:00.000Z");
    const attemptTimes = new Map<string, number[]>();

    const registry = createOutboxRegistry().register("sync_grant", {
      execute: async (task) => {
        const times = [...(attemptTimes.get(task.id) ?? []), Date.now()];
        attemptTimes.set(task.id, times);
        if (times.length > 1) {
          return { attempt: times.length };
        }
        const retryAfterMs = task.idempotencyKey === "retry-after-day-probe" ? 86_400_000 : 1e19;
        throw new TaskError("retryable", "GitLab rate limit exceeded (HTTP 429)", {
          code: "system_unavailable",
          cause: new ConnectorError(
            "retryable",
            "system_unavailable",
            "GitLab rate limit exceeded",
            { retryAfterMs },
          ),
        });
      },
    });

    const workerBoss = createWorkerBoss(tdb.appUrl);
    const runner = createWorkerRunner({
      db: tdb.appDb,
      boss: workerBoss,
      clock,
      registry,
      pollingIntervalSeconds: 0.5,
    });
    await runner.start();

    try {
      const enqueue = (idempotencyKey: string) =>
        tdb.appDb.transaction().execute((trx) =>
          enqueueOutboxTask(trx, apiBoss, {
            operation: "sync_grant",
            grantId,
            idempotencyKey,
            retryLimit: 2,
            retryDelaySeconds: 1,
            retryDelayMaxSeconds: 2,
            retryBackoff: true,
          }),
        );
      const dayTask = await enqueue("retry-after-day-probe");
      const overflowTask = await enqueue("retry-after-overflow-probe");
      const taskIds = [dayTask.id, overflowTask.id];

      const readTasks = () =>
        tdb.appDb
          .selectFrom("outbox_task")
          .select(["idempotency_key", "status", "attempts"])
          .where("id", "in", taskIds)
          .orderBy("idempotency_key", "asc")
          .execute();
      const deadline = Date.now() + 6_000;
      let rows = await readTasks();
      while (
        Date.now() < deadline &&
        rows.some((row) => row.status !== "done" || row.attempts !== 2)
      ) {
        await Bun.sleep(50);
        rows = await readTasks();
      }

      // A day and a value past the timestamp range are both above the 2s ceiling: neither moves the retry.
      expect(rows).toEqual([
        { idempotency_key: "retry-after-day-probe", status: "done", attempts: 2 },
        { idempotency_key: "retry-after-overflow-probe", status: "done", attempts: 2 },
      ]);
      const gaps = taskIds.map((id) => {
        const times = attemptTimes.get(id) ?? [];
        return (times[1] ?? 0) - (times[0] ?? 0);
      });
      expect(Math.min(...gaps)).toBeGreaterThanOrEqual(800);
    } finally {
      await runner.stop();
      await apiBoss.stop();
    }
  }, 20_000);

  it("settles the task state for each handler outcome and redelivery", async () => {
    const apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();
    const failureCalls: string[] = [];
    const calls = new Map<string, number>();
    const registry = createOutboxRegistry().register("check_connection", {
      execute: async (task) => {
        const mode =
          task.payload && typeof task.payload === "object" && !Array.isArray(task.payload)
            ? task.payload.mode
            : undefined;
        calls.set(task.id, (calls.get(task.id) ?? 0) + 1);
        if (mode === "hang") await new Promise<void>(() => {});
        if (mode === "late") await Bun.sleep(3_000);
        if (mode === "retry" && calls.get(task.id) === 1) throw new TaskError("retryable", "retry");
        if (mode === "exhaust") throw new TaskError("retryable", "exhausted");
        if (mode === "permanent" || mode === "failure-throws")
          throw new TaskError("permanent", "permanent");
        return { ok: true };
      },
      onFailure: async (trx, task) => {
        failureCalls.push(task.id);
        if (task.idempotencyKey === "outcome-failure-throws") {
          const count = failureCalls.filter((id) => id === task.id).length;
          await trx
            .updateTable("target_system")
            .set({ name: `Failure attempt ${count}` })
            .where("id", "=", systemId)
            .execute();
          if (count < 3) throw new Error("failure handler error");
        }
      },
    });
    const boss = createWorkerBoss(tdb.appUrl, {
      superviseIntervalSeconds: 1,
      monitorIntervalSeconds: 1,
    });
    const runner = createWorkerRunner({
      db: tdb.appDb,
      boss,
      registry,
      clock: new ManualClock("2026-06-01T12:30:00.000Z"),
      pollingIntervalSeconds: 0.5,
      localConcurrency: 8,
      logger: { info: () => {}, error: () => {} },
    });
    const cases = [
      { mode: "success", status: "done", attempts: 1, failures: 0 },
      { mode: "retry", status: "done", attempts: 2, failures: 0 },
      { mode: "permanent", status: "failed", attempts: 1, failures: 1 },
      { mode: "exhaust", status: "failed", attempts: 2, failures: 1 },
      { mode: "hang", status: "failed", attempts: 1, failures: 1 },
      { mode: "late", status: "failed", attempts: 1, failures: 1 },
      { mode: "failure-throws", status: "failed", attempts: 1, failures: 3 },
      { mode: "orphan", status: "failed", attempts: 0, failures: 1 },
    ] as const;
    try {
      const tasks = [];
      for (const item of cases) {
        tasks.push(
          await tdb.appDb.transaction().execute((trx) =>
            enqueueOutboxTask(trx, apiBoss, {
              operation: "check_connection",
              systemId,
              payload: { mode: item.mode },
              idempotencyKey: `outcome-${item.mode}`,
              retryLimit:
                item.mode === "retry" || item.mode === "exhaust"
                  ? 1
                  : item.mode === "failure-throws"
                    ? 5
                    : 0,
              retryDelaySeconds: 1,
              retryBackoff: false,
              expireInSeconds: 1,
            }),
          ),
        );
      }
      const orphan = tasks.find((task) => task.idempotencyKey === "outcome-orphan");
      if (!orphan) throw new Error("missing orphan task");
      await sql`DELETE FROM pgboss.job WHERE data->>'taskId' = ${orphan.id}`.execute(tdb.ownerDb);
      await runner.start();
      await Bun.sleep(12_000);
      for (const [index, item] of cases.entries()) {
        const task = tasks[index];
        if (!task) throw new Error("missing test task");
        const row = await tdb.appDb
          .selectFrom("outbox_task")
          .selectAll()
          .where("id", "=", task.id)
          .executeTakeFirstOrThrow();
        expect({
          mode: item.mode,
          status: row.status,
          attempts: row.attempts,
          failures: failureCalls.filter((id) => id === task.id).length,
        }).toEqual({ ...item });
        if (row.status === "failed") expect(row.last_error).toBeTruthy();
        if (item.mode === "failure-throws") expect(row.last_error).toBe("permanent");
      }
      const failureSystem = await tdb.appDb
        .selectFrom("target_system")
        .select("name")
        .where("id", "=", systemId)
        .executeTakeFirstOrThrow();
      expect(failureSystem.name).toBe("Failure attempt 3");
      const failed = tasks[4];
      if (!failed) throw new Error("missing failed task");
      const retried = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "check_connection",
          systemId,
          idempotencyKey: "outcome-hang",
        }),
      );
      expect(retried.id).not.toBe(failed.id);
      await waitUntil(async () => {
        const row = await tdb.appDb
          .selectFrom("outbox_task")
          .select("status")
          .where("id", "=", retried.id)
          .executeTakeFirst();
        return row?.status === "done";
      });
      const terminal = tasks[0];
      if (!terminal) throw new Error("missing completed task");
      for (const task of [terminal, orphan]) {
        const callsBefore = calls.get(task.id);
        const jobId = await apiBoss.send("check_connection", { taskId: task.id });
        await waitUntil(async () => {
          const result = await sql<{ state: string }>`
            SELECT state::text FROM pgboss.job WHERE id = ${jobId}
          `.execute(tdb.ownerDb);
          return result.rows[0]?.state === "completed";
        });
        expect(calls.get(task.id)).toBe(callsBefore);
      }
    } finally {
      await runner.stop();
      await apiBoss.stop();
    }
  }, 90_000);

  it("retries a task when a worker process is killed between external call and writing the result", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dopusk-outbox-kill-"));
    tempDirs.push(dir);
    const markerFile = join(dir, "side-effect.txt");
    const childCode = [
      'import { appendFileSync } from "node:fs";',
      'import { createKysely, createServicePool, createWorkerBoss } from "@dopusk/db";',
      'import { createOutboxRegistry, createWorkerRunner } from "./src/index.ts";',
      "const [dbUrl, markerPath] = Bun.argv.slice(1);",
      "if (!dbUrl || !markerPath) process.exit(2);",
      "const pool = createServicePool({ connectionString: dbUrl, max: 4 });",
      "const db = createKysely(pool);",
      'const clock = { now: () => new Date("2026-06-01T13:00:00.000Z") };',
      "const registry = createOutboxRegistry().register('disable_account', {",
      "  execute: async (task) => {",
      "    appendFileSync(markerPath, 'called:' + task.id + '\\n', 'utf8');",
      '    console.log("EXTERNAL_CALLED");',
      "    await new Promise(() => {});",
      "  },",
      "});",
      "const boss = createWorkerBoss(dbUrl, { superviseIntervalSeconds: 1, monitorIntervalSeconds: 1 });",
      "const runner = createWorkerRunner({ db, boss, clock, registry, pollingIntervalSeconds: 0.5 });",
      "await runner.start();",
    ].join("\n");

    const apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    const child = Bun.spawn([process.execPath, "-e", childCode, tdb.appUrl, markerFile], {
      cwd: join(import.meta.dir, ".."),
      stdout: "pipe",
      stderr: "pipe",
    });

    try {
      const task = await tdb.appDb.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "disable_account",
          personId,
          systemId,
          idempotencyKey: "kill-mid-handler-probe",
          expireInSeconds: 1,
          retryLimit: 2,
          retryDelaySeconds: 1,
          retryBackoff: false,
        }),
      );

      // Wait for child worker to execute the external call before killing it.
      await waitUntil(async () => {
        if (child.exitCode !== null) {
          const stderr = await new Response(child.stderr).text();
          throw new Error(`Child worker exited early (${child.exitCode}): ${stderr}`);
        }
        return (
          existsSync(markerFile) && readFileSync(markerFile, "utf8").includes(`called:${task.id}`)
        );
      }, 15_000);

      child.kill("SIGKILL");
      await child.exited;

      const rowBeforeRecovery = await tdb.appDb
        .selectFrom("outbox_task")
        .selectAll()
        .where("id", "=", task.id)
        .executeTakeFirstOrThrow();
      expect(rowBeforeRecovery.status).toBe("queued");

      // Start surviving worker with fast supervisor check to reclaim expired job.
      let recoveredCalls = 0;
      const clock = new ManualClock("2026-06-01T13:01:00.000Z");
      const registry = createOutboxRegistry().register("disable_account", {
        execute: async (t) => {
          recoveredCalls += 1;
          return { recovered: true, taskId: t.id };
        },
      });
      const survivingBoss = createWorkerBoss(tdb.appUrl, {
        superviseIntervalSeconds: 1,
        monitorIntervalSeconds: 1,
      });
      const survivingRunner = createWorkerRunner({
        db: tdb.appDb,
        boss: survivingBoss,
        clock,
        registry,
        pollingIntervalSeconds: 0.5,
      });
      await survivingRunner.start();

      try {
        await waitUntil(async () => {
          const row = await tdb.appDb
            .selectFrom("outbox_task")
            .select("status")
            .where("id", "=", task.id)
            .executeTakeFirst();
          return row?.status === "done";
        }, 15_000);

        expect(recoveredCalls).toBe(1);
        expect(readFileSync(markerFile, "utf8")).toContain(`called:${task.id}`);
        const doneRow = await tdb.appDb
          .selectFrom("outbox_task")
          .selectAll()
          .where("id", "=", task.id)
          .executeTakeFirstOrThrow();
        expect(doneRow.attempts).toBeGreaterThanOrEqual(2);
        expect(doneRow.result).toEqual({ recovered: true, taskId: task.id });
      } finally {
        await survivingRunner.stop();
      }
    } finally {
      if (child.exitCode === null) {
        child.kill("SIGKILL");
        await child.exited;
      }
      await apiBoss.stop();
    }
  }, 45_000);

  it("ensures two worker instances never execute the same task concurrently, runs schedules with Clock, and computes metrics", async () => {
    const apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    const activeByTask = new Map<string, number>();
    const maxActiveByTask = new Map<string, number>();
    const executionCounts = new Map<string, number>();

    const makeRegistry = (): ReturnType<typeof createOutboxRegistry> =>
      createOutboxRegistry().register("resolve_drift", {
        execute: async (task) => {
          const active = (activeByTask.get(task.id) ?? 0) + 1;
          activeByTask.set(task.id, active);
          maxActiveByTask.set(task.id, Math.max(maxActiveByTask.get(task.id) ?? 0, active));
          executionCounts.set(task.id, (executionCounts.get(task.id) ?? 0) + 1);
          await Bun.sleep(150);
          activeByTask.set(task.id, (activeByTask.get(task.id) ?? 1) - 1);
          return { resolved: true };
        },
      });

    const clock = new ManualClock("2026-06-01T14:00:00.000Z");
    const scheduledRunClocks: string[] = [];

    const attemptCounts = new Map<string, number>();

    const boss1 = createWorkerBoss(tdb.appUrl, {
      cronMonitorIntervalSeconds: 1,
      cronWorkerIntervalSeconds: 1,
    });
    const runner1 = createWorkerRunner({
      db: tdb.appDb,
      boss: boss1,
      clock,
      registry: makeRegistry(),
      metrics: {
        onAttempt: (operation) => {
          attemptCounts.set(operation, (attemptCounts.get(operation) ?? 0) + 1);
        },
      },
      pollingIntervalSeconds: 0.5,
      localConcurrency: 2,
    });
    await runner1.schedule("test-clock-tick", "* * * * * *", async (ctx) => {
      scheduledRunClocks.push(ctx.clock.now().toISOString());
    });

    const boss2 = createWorkerBoss(tdb.appUrl);
    const runner2 = createWorkerRunner({
      db: tdb.appDb,
      boss: boss2,
      clock,
      registry: makeRegistry(),
      metrics: {
        onAttempt: (operation) => {
          attemptCounts.set(operation, (attemptCounts.get(operation) ?? 0) + 1);
        },
      },
      pollingIntervalSeconds: 0.5,
      localConcurrency: 2,
    });

    try {
      // Enqueue 6 tasks before starting both workers to test metrics and concurrent claiming.
      const taskIds: string[] = [];
      for (let i = 0; i < 6; i += 1) {
        const task = await tdb.appDb.transaction().execute((trx) =>
          enqueueOutboxTask(trx, apiBoss, {
            operation: "resolve_drift",
            driftEventId,
            idempotencyKey: `concurrency-probe-${i}`,
          }),
        );
        taskIds.push(task.id);
      }

      // Advance ManualClock by 5 seconds to check oldestPendingAgeSeconds metric.
      clock.advanceBy(5_000);
      const metricsBefore = await collectOutboxMetrics(tdb.appDb, clock);
      expect(metricsBefore.queueDepth).toBe(6);
      expect(metricsBefore.queueDepthByOperation.resolve_drift).toBe(6);
      expect(metricsBefore.oldestPendingAgeSeconds).toBeGreaterThanOrEqual(0);

      await Promise.all([runner1.start(), runner2.start()]);

      await waitUntil(async () => {
        const remaining = await tdb.appDb
          .selectFrom("outbox_task")
          .select("id")
          .where("id", "in", taskIds)
          .where("status", "=", "queued")
          .execute();
        return remaining.length === 0 && scheduledRunClocks.length > 0;
      }, 15_000);

      for (const taskId of taskIds) {
        expect(maxActiveByTask.get(taskId)).toBe(1);
        expect(executionCounts.get(taskId)).toBe(1);
      }
      expect(scheduledRunClocks[0]).toBe("2026-06-01T14:00:05.000Z");

      const metricsAfter = await collectOutboxMetrics(tdb.appDb, clock);
      expect(metricsAfter.queueDepth).toBe(0);
      expect(metricsAfter.oldestPendingAgeSeconds).toBe(0);
      expect(attemptCounts.get("resolve_drift")).toBeGreaterThanOrEqual(6);
    } finally {
      await Promise.all([runner1.stop(), runner2.stop()]);
      await apiBoss.stop();
    }
  }, 30_000);
});
