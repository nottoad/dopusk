import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { type Connector, ConnectorError } from "@dopusk/connector-kit";
import { FakeConnector } from "@dopusk/connector-kit/testing";
import {
  type Actor,
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  closeGrant,
  createOutbox,
  decideRequestItemWithExtension,
  enqueueOutboxTask,
  retryGrant,
} from "@dopusk/core";
import {
  createApiBoss,
  createWorkerBoss,
  grantAppRolePrivileges,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { createNotifier } from "@dopusk/notify";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { createWorker, type WorkerRuntime } from "../src/index";

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_APP_LANGUAGE: "en",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "worker-grants-session-secret-32-bytes",
  DOPUSK_OIDC_CLIENT_SECRET: "worker-grants-oidc-secret-value",
  DOPUSK_KEYCLOAK_CLIENT_SECRET: "worker-grants-kc-secret-value",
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
    reconcileCeiling: enforce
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

function makeTestConfig(): AppConfig {
  return loadConfig(TEST_ENV, { profile: "worker", yaml: TEST_YAML });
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

class ControllableConnector extends FakeConnector {
  failGrantWith: ConnectorError | undefined;
  failRevokeWith: ConnectorError | undefined;
  grantCalls = 0;
  revokeCalls = 0;
  grantHook: (() => Promise<void>) | undefined;

  override async grant(
    account: { externalId: string; login?: string },
    ref: { object: string },
    options?: { expiresAt?: Date },
  ) {
    this.grantCalls += 1;
    if (this.grantHook) {
      await this.grantHook();
    }
    if (this.failGrantWith) {
      throw this.failGrantWith;
    }
    return super.grant(account, ref, options);
  }

  override async revoke(account: { externalId: string; login?: string }, ref: { object: string }) {
    this.revokeCalls += 1;
    if (this.failRevokeWith) {
      throw this.failRevokeWith;
    }
    return super.revoke(account, ref);
  }
}

describe("worker sync_grant integration", () => {
  let tdb: TestDatabase;
  let apiBoss: PgBoss;
  let worker: WorkerRuntime;
  let config: AppConfig;
  const clock = new ManualClock("2026-08-10T10:00:00.000Z");
  let connector: ControllableConnector;
  const auditLogs: Array<{ action?: unknown; objectId?: unknown }> = [];

  let systemId: string;
  let alphaEntId: string;
  let betaEntId: string;
  let missingGroupEntId: string;
  let requesterId: string;
  let approverId: string;
  let beneficiaryId: string;
  let noAccountPersonId: string;
  let approverActor: Actor;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);

    config = makeTestConfig();
    await syncTargetSystems(tdb.appDb, config.systems);
    systemId = (
      await tdb.appDb
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "keycloak")
        .executeTakeFirstOrThrow()
    ).id;

    const insertPerson = async (login: string, fullName: string) =>
      (
        await tdb.appDb
          .insertInto("person")
          .values({
            login,
            full_name: fullName,
            email: `${login}@example.com`,
            kind: "employee",
            status: "active",
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;

    requesterId = await insertPerson("wg.requester", "Requester One");
    approverId = await insertPerson("wg.approver", "Approver Admin");
    beneficiaryId = await insertPerson("wg.beneficiary", "Beneficiary User");
    noAccountPersonId = await insertPerson("wg.noacct", "No Account User");

    await tdb.appDb
      .insertInto("auth_user")
      .values({
        id: "wg-approver-user",
        name: "Approver Admin",
        email: "wg.approver@example.com",
        role: "admin",
        person_id: approverId,
        locale: "en",
      })
      .execute();

    approverActor = {
      kind: "user",
      userId: "wg-approver-user",
      personId: Number(approverId),
      login: "wg.approver",
      role: "admin",
      locale: "en",
    };

    const insertEnt = async (
      code: string,
      name: string,
      object: string,
      reconcileMode = "observe",
    ) =>
      (
        await tdb.appDb
          .insertInto("entitlement")
          .values({
            system_id: systemId,
            code,
            name,
            external_ref: JSON.stringify({ object }),
            approval_class: "standard",
            reconcile_mode: reconcileMode,
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;

    alphaEntId = await insertEnt("alpha", "Alpha Group", "/alpha");
    betaEntId = await insertEnt("beta", "Beta Group", "/beta");
    missingGroupEntId = await insertEnt(
      "missing-grp",
      "Missing Group",
      "/missing-group",
      "enforce",
    );

    await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: systemId,
        external_id: "u-beneficiary",
        login: "wg.beneficiary",
        person_id: beneficiaryId,
      })
      .execute();

    connector = new ControllableConnector({
      accounts: [{ externalId: "u-beneficiary", login: "wg.beneficiary" }],
      groups: { "/alpha": "Alpha", "/beta": "Beta" },
    });

    apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    const workerBoss = createWorkerBoss(tdb.appUrl, {
      superviseIntervalSeconds: 1,
      monitorIntervalSeconds: 1,
    });
    worker = createWorker({
      config,
      db: tdb.appDb,
      clock,
      boss: workerBoss,
      resolveConnector: (): Connector => connector,
      schedules: [],
      port: 0,
      pollingIntervalSeconds: 0.5,
      logger: {
        info: (message: string, details?: unknown) => {
          if (
            message === "audit.event" &&
            typeof details === "object" &&
            details !== null &&
            "action" in details
          ) {
            const record = details as { action?: unknown; object_id?: unknown };
            auditLogs.push({ action: record.action, objectId: record.object_id });
          }
        },
        error: () => {},
        warn: () => {},
        debug: () => {},
        fatal: () => {},
      },
    });
    await worker.start();
  }, 120_000);

  afterAll(async () => {
    await worker?.stop().catch(() => {});
    await apiBoss?.stop().catch(() => {});
    await tdb?.stop();
  }, 60_000);

  function decisionOptions() {
    const outbox = createOutbox({ boss: apiBoss, outboxConfig: config.outbox });
    const notifier = createNotifier({ boss: apiBoss, config, outboxConfig: config.outbox });
    return {
      clock,
      outbox,
      notify: (
        trx: Parameters<typeof notifier.notify>[0],
        event: Parameters<typeof notifier.notify>[1],
      ) => notifier.notify(trx, event),
    };
  }

  async function clearOpenGrantsFor(personId: string, entId: string) {
    await tdb.appDb
      .updateTable("access_grant")
      .set({ status: "revoked", revoked_at: clock.now(), revoke_reason: "manual" })
      .where("person_id", "=", personId)
      .where("entitlement_id", "=", entId)
      .where("status", "in", ["pending", "active", "revoking"])
      .execute();
  }

  it("provisions an approved item through FakeConnector to grant active, item provisioned, and request completed within 10s", async () => {
    await clearOpenGrantsFor(beneficiaryId, alphaEntId);
    connector.memberships.delete("/alpha");
    connector.failGrantWith = undefined;

    const { reqId, itemId } = await tdb.appDb.transaction().execute(async (trx) => {
      const req = await trx
        .insertInto("request")
        .values({
          kind: "access",
          author_id: requesterId,
          beneficiary_id: beneficiaryId,
          justification: "Need alpha",
          status: "pending",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const item = await trx
        .insertInto("request_item")
        .values({
          request_id: req.id,
          entitlement_id: alphaEntId,
          kind: "grant",
          status: "pending",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return { reqId: req.id, itemId: item.id };
    });

    await decideRequestItemWithExtension(
      tdb.appDb,
      approverActor,
      Number(itemId),
      { decision: "approved" },
      decisionOptions(),
      async () => {},
    );
    const grantRow = await tdb.appDb
      .selectFrom("access_grant")
      .select("id")
      .where("request_item_id", "=", itemId)
      .executeTakeFirstOrThrow();
    const grantId = Number(grantRow.id);

    await waitUntil(async () => {
      const grant = await tdb.appDb
        .selectFrom("access_grant")
        .select("status")
        .where("id", "=", String(grantId))
        .executeTakeFirst();
      return grant?.status === "active";
    }, 10_000);

    expect(connector.memberships.get("/alpha")?.has("u-beneficiary")).toBe(true);

    const itemRow = await tdb.appDb
      .selectFrom("request_item")
      .select("status")
      .where("id", "=", itemId)
      .executeTakeFirstOrThrow();
    expect(itemRow.status).toBe("provisioned");

    const reqRow = await tdb.appDb
      .selectFrom("request")
      .select(["status", "closed_at"])
      .where("id", "=", reqId)
      .executeTakeFirstOrThrow();
    expect(reqRow.status).toBe("completed");
    expect(reqRow.closed_at).not.toBeNull();

    const auditEvents = await tdb.appDb
      .selectFrom("audit_event")
      .select(["action", "details"])
      .where("object_type", "=", AUDIT_OBJECT_TYPE.ACCESS_GRANT)
      .where("object_id", "=", String(grantId))
      .where("action", "=", AUDIT_ACTION.GRANT_ACTIVATED)
      .execute();
    expect(auditEvents).toHaveLength(1);
    expect(auditEvents[0]?.details).toMatchObject({
      systemCode: "keycloak",
      result: "changed",
    });

    const notif = await tdb.appDb
      .selectFrom("notification")
      .select(["event", "recipient_id"])
      .where("dedupe_key", "=", `grant.active:${grantId}`)
      .executeTakeFirst();
    expect(notif).toMatchObject({
      event: "grant.active",
      recipient_id: requesterId,
    });

    // Outbox guard: re-sending a job for an already done task is skipped by outbox without re-running the handler or emitting duplicate audit/notification events.
    const loadSyncTask = () =>
      tdb.appDb
        .selectFrom("outbox_task")
        .select(["id", "status"])
        .where("operation", "=", "sync_grant")
        .where("grant_id", "=", String(grantId))
        .executeTakeFirstOrThrow();
    // The runner marks the task done after the handler's transaction has already made the grant active.
    await waitUntil(async () => (await loadSyncTask()).status === "done", 10_000);
    const syncTask = await loadSyncTask();
    expect(syncTask.status).toBe("done");
    await apiBoss.send("sync_grant", { taskId: syncTask.id });
    await Bun.sleep(600);
    const activeNotifs = await tdb.appDb
      .selectFrom("notification")
      .select("id")
      .where("dedupe_key", "=", `grant.active:${grantId}`)
      .execute();
    expect(activeNotifs).toHaveLength(1);
    const grantAuditEventsAfter = await tdb.appDb
      .selectFrom("audit_event")
      .select("id")
      .where("object_type", "=", AUDIT_OBJECT_TYPE.ACCESS_GRANT)
      .where("object_id", "=", String(grantId))
      .where("action", "=", AUDIT_ACTION.GRANT_ACTIVATED)
      .execute();
    expect(grantAuditEventsAfter).toHaveLength(1);
  }, 30_000);

  it("handles the race where a pending grant is moved to revoking before sync_grant executes", async () => {
    await clearOpenGrantsFor(beneficiaryId, betaEntId);
    connector.memberships.delete("/beta");
    connector.memberships.set("/beta", new Map([["u-beneficiary", {}]]));
    connector.failGrantWith = undefined;
    connector.failRevokeWith = undefined;

    const { grantId, taskId } = await tdb.appDb.transaction().execute(async (trx) => {
      const grant = await trx
        .insertInto("access_grant")
        .values({
          person_id: beneficiaryId,
          entitlement_id: betaEntId,
          origin: "import",
          status: "pending",
          valid_from: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      // Move to revoking in the DB while the sync_grant task is enqueued for pending.
      await trx
        .updateTable("access_grant")
        .set({ status: "revoking", revoke_reason: "manual" })
        .where("id", "=", grant.id)
        .execute();

      const task = await enqueueOutboxTask(
        trx,
        apiBoss,
        {
          operation: "sync_grant",
          grantId: grant.id,
          grantStatus: "pending",
          expiresAt: null,
        },
        { outboxConfig: config.outbox },
      );
      return { grantId: grant.id, taskId: task.id };
    });

    await waitUntil(async () => {
      const row = await tdb.appDb
        .selectFrom("outbox_task")
        .select("status")
        .where("id", "=", taskId)
        .executeTakeFirst();
      return row?.status === "done";
    }, 10_000);

    const grantRow = await tdb.appDb
      .selectFrom("access_grant")
      .select(["status", "revoked_at", "revoke_reason"])
      .where("id", "=", grantId)
      .executeTakeFirstOrThrow();
    expect(grantRow.status).toBe("revoked");
    expect(grantRow.revoked_at).not.toBeNull();
    expect(grantRow.revoke_reason).toBe("manual");
    expect(connector.memberships.get("/beta")?.has("u-beneficiary") ?? false).toBe(false);
  }, 30_000);

  it("transitions a revoking grant with no account to revoked without calling connector.revoke", async () => {
    const revokeCallsBefore = connector.revokeCalls;
    const { grantId, taskId } = await tdb.appDb.transaction().execute(async (trx) => {
      const grant = await trx
        .insertInto("access_grant")
        .values({
          person_id: noAccountPersonId,
          entitlement_id: alphaEntId,
          origin: "import",
          status: "revoking",
          revoke_reason: "offboarding",
          valid_from: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const task = await enqueueOutboxTask(
        trx,
        apiBoss,
        {
          operation: "sync_grant",
          grantId: grant.id,
          grantStatus: "revoking",
          expiresAt: null,
        },
        { outboxConfig: config.outbox },
      );
      return { grantId: grant.id, taskId: task.id };
    });

    await waitUntil(async () => {
      const row = await tdb.appDb
        .selectFrom("outbox_task")
        .select("status")
        .where("id", "=", taskId)
        .executeTakeFirst();
      return row?.status === "done";
    }, 10_000);

    expect(connector.revokeCalls).toBe(revokeCallsBefore);
    const grantRow = await tdb.appDb
      .selectFrom("access_grant")
      .select(["status", "revoked_at"])
      .where("id", "=", grantId)
      .executeTakeFirstOrThrow();
    expect(grantRow.status).toBe("revoked");
    expect(grantRow.revoked_at).not.toBeNull();
  }, 30_000);

  it("retries an unavailable system until failed, notifies admins, and recovers via retry or close", async () => {
    await clearOpenGrantsFor(beneficiaryId, alphaEntId);
    connector.memberships.delete("/alpha");
    connector.failGrantWith = new ConnectorError("retryable", "system_unavailable", "Keycloak 503");

    const { reqId, itemId } = await tdb.appDb.transaction().execute(async (trx) => {
      const req = await trx
        .insertInto("request")
        .values({
          kind: "access",
          author_id: requesterId,
          beneficiary_id: beneficiaryId,
          justification: "Need alpha when down",
          status: "pending",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const item = await trx
        .insertInto("request_item")
        .values({
          request_id: req.id,
          entitlement_id: alphaEntId,
          kind: "grant",
          status: "pending",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return { reqId: req.id, itemId: item.id };
    });

    await decideRequestItemWithExtension(
      tdb.appDb,
      approverActor,
      Number(itemId),
      { decision: "approved" },
      decisionOptions(),
      async () => {},
    );
    const createdGrant = await tdb.appDb
      .selectFrom("access_grant")
      .select("id")
      .where("request_item_id", "=", itemId)
      .executeTakeFirstOrThrow();
    const grantId = Number(createdGrant.id);

    // Wait for retries (retryLimit: 1 -> 2 attempts) and failure handler to mark grant failed.
    await waitUntil(async () => {
      const grant = await tdb.appDb
        .selectFrom("access_grant")
        .select("status")
        .where("id", "=", String(grantId))
        .executeTakeFirst();
      return grant?.status === "failed";
    }, 15_000);

    const failedTask = await tdb.appDb
      .selectFrom("outbox_task")
      .select(["id", "status", "attempts"])
      .where("operation", "=", "sync_grant")
      .where("grant_id", "=", String(grantId))
      .orderBy("id", "desc")
      .executeTakeFirstOrThrow();
    expect(failedTask.status).toBe("failed");
    expect(failedTask.attempts).toBe(2);

    const failedItem = await tdb.appDb
      .selectFrom("request_item")
      .select("status")
      .where("id", "=", itemId)
      .executeTakeFirstOrThrow();
    expect(failedItem.status).toBe("failed");

    const failedReq = await tdb.appDb
      .selectFrom("request")
      .select("status")
      .where("id", "=", reqId)
      .executeTakeFirstOrThrow();
    expect(failedReq.status).toBe("failed");

    const failedAudit = await tdb.appDb
      .selectFrom("audit_event")
      .select(["details"])
      .where("object_type", "=", AUDIT_OBJECT_TYPE.ACCESS_GRANT)
      .where("object_id", "=", String(grantId))
      .where("action", "=", AUDIT_ACTION.GRANT_FAILED)
      .executeTakeFirstOrThrow();
    expect(failedAudit.details).toMatchObject({ reason: "system_unavailable" });

    expect(
      auditLogs.some(
        (entry) => entry.action === AUDIT_ACTION.GRANT_FAILED && entry.objectId === grantId,
      ),
    ).toBe(true);

    const failedNotif = await tdb.appDb
      .selectFrom("notification")
      .select(["event", "payload"])
      .where("dedupe_key", "=", `grant.failed:${grantId}:${failedTask.id}`)
      .executeTakeFirstOrThrow();
    expect(failedNotif.event).toBe("grant.failed");

    // System recovers -> retry brings grant to active and request to completed.
    connector.failGrantWith = undefined;
    const outbox = createOutbox({ boss: apiBoss, outboxConfig: config.outbox });
    await retryGrant(tdb.appDb, approverActor, grantId, { clock, outbox });

    await waitUntil(async () => {
      const grant = await tdb.appDb
        .selectFrom("access_grant")
        .select("status")
        .where("id", "=", String(grantId))
        .executeTakeFirst();
      return grant?.status === "active";
    }, 10_000);

    expect(connector.memberships.get("/alpha")?.has("u-beneficiary")).toBe(true);
    const recoveredReq = await tdb.appDb
      .selectFrom("request")
      .select("status")
      .where("id", "=", reqId)
      .executeTakeFirstOrThrow();
    expect(recoveredReq.status).toBe("completed");

    // Now test close on a failed grant where membership lingered in the external system.
    await tdb.appDb
      .updateTable("access_grant")
      .set({ status: "failed" })
      .where("id", "=", String(grantId))
      .execute();

    await closeGrant(tdb.appDb, approverActor, grantId, { clock, outbox });

    await waitUntil(async () => {
      const grant = await tdb.appDb
        .selectFrom("access_grant")
        .select("status")
        .where("id", "=", String(grantId))
        .executeTakeFirst();
      return grant?.status === "revoked";
    }, 10_000);

    expect(connector.memberships.get("/alpha")?.has("u-beneficiary") ?? false).toBe(false);
    const closedGrant = await tdb.appDb
      .selectFrom("access_grant")
      .select(["status", "revoke_reason", "revoked_at"])
      .where("id", "=", String(grantId))
      .executeTakeFirstOrThrow();
    expect(closedGrant.status).toBe("revoked");
    expect(closedGrant.revoke_reason).toBe("manual");
    expect(closedGrant.revoked_at).not.toBeNull();
  }, 30_000);

  it("keeps active grant open with drift last_error and single admin notification on permanent re-grant error, then resolves on success", async () => {
    await clearOpenGrantsFor(beneficiaryId, missingGroupEntId);
    connector.failGrantWith = undefined;
    connector.groups.delete("/missing-group");

    const { grantId, driftId, firstTaskId } = await tdb.appDb.transaction().execute(async (trx) => {
      const grant = await trx
        .insertInto("access_grant")
        .values({
          person_id: beneficiaryId,
          entitlement_id: missingGroupEntId,
          origin: "import",
          status: "active",
          valid_from: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const run = await trx
        .insertInto("reconcile_run")
        .values({ system_id: systemId, ceiling: "enforce", status: "done" })
        .returning("id")
        .executeTakeFirstOrThrow();
      const drift = await trx
        .insertInto("drift_event")
        .values({
          run_id: run.id,
          entitlement_id: missingGroupEntId,
          kind: "missing",
          grant_id: grant.id,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const task = await enqueueOutboxTask(
        trx,
        apiBoss,
        {
          operation: "sync_grant",
          grantId: grant.id,
          grantStatus: "active",
          expiresAt: null,
        },
        { outboxConfig: config.outbox },
      );
      return { grantId: grant.id, driftId: drift.id, firstTaskId: task.id };
    });

    await waitUntil(async () => {
      const drift = await tdb.appDb
        .selectFrom("drift_event")
        .select("last_error")
        .where("id", "=", driftId)
        .executeTakeFirst();
      return drift?.last_error === "group_missing";
    }, 10_000);

    const activeGrant = await tdb.appDb
      .selectFrom("access_grant")
      .select("status")
      .where("id", "=", grantId)
      .executeTakeFirstOrThrow();
    expect(activeGrant.status).toBe("active");

    const firstTask = await tdb.appDb
      .selectFrom("outbox_task")
      .select("status")
      .where("id", "=", firstTaskId)
      .executeTakeFirstOrThrow();
    expect(firstTask.status).toBe("failed");

    const notifsAfterFirst = await tdb.appDb
      .selectFrom("notification")
      .select(["id", "event"])
      .where("dedupe_key", "=", `drift.regrant_failed:${driftId}`)
      .execute();
    expect(notifsAfterFirst).toHaveLength(1);

    // Repeat failure on the same drift item must NOT create a second notification.
    const secondTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(
        trx,
        apiBoss,
        {
          operation: "sync_grant",
          grantId,
          grantStatus: "active",
          expiresAt: null,
        },
        { outboxConfig: config.outbox },
      ),
    );
    await waitUntil(async () => {
      const row = await tdb.appDb
        .selectFrom("outbox_task")
        .select(["status", "last_error"])
        .where("id", "=", secondTask.id)
        .executeTakeFirst();
      return row?.status === "failed" && !row.last_error?.includes("failure handler pending");
    }, 10_000);

    const notifsAfterSecond = await tdb.appDb
      .selectFrom("notification")
      .select("id")
      .where("dedupe_key", "=", `drift.regrant_failed:${driftId}`)
      .execute();
    expect(notifsAfterSecond).toHaveLength(1);

    // Now the group exists and re-grant closes drift as enforced and clears last_error.
    connector.groups.set("/missing-group", "Missing Group");
    const thirdTask = await tdb.appDb.transaction().execute((trx) =>
      enqueueOutboxTask(
        trx,
        apiBoss,
        {
          operation: "sync_grant",
          grantId,
          grantStatus: "active",
          expiresAt: null,
        },
        { outboxConfig: config.outbox },
      ),
    );
    await waitUntil(async () => {
      const row = await tdb.appDb
        .selectFrom("outbox_task")
        .select("status")
        .where("id", "=", thirdTask.id)
        .executeTakeFirst();
      return row?.status === "done";
    }, 10_000);

    const resolvedDrift = await tdb.appDb
      .selectFrom("drift_event")
      .select(["resolved_at", "resolution", "last_error"])
      .where("id", "=", driftId)
      .executeTakeFirstOrThrow();
    expect(resolvedDrift.resolved_at).not.toBeNull();
    expect(resolvedDrift.resolution).toBe("enforced");
    expect(resolvedDrift.last_error).toBeNull();
  }, 30_000);

  it("completes a request when one item is granted and another item is rejected", async () => {
    await clearOpenGrantsFor(beneficiaryId, alphaEntId);
    await clearOpenGrantsFor(beneficiaryId, betaEntId);
    connector.failGrantWith = undefined;

    const { reqId, grantItemId, rejectItemId } = await tdb.appDb
      .transaction()
      .execute(async (trx) => {
        const req = await trx
          .insertInto("request")
          .values({
            kind: "access",
            author_id: requesterId,
            beneficiary_id: beneficiaryId,
            justification: "Two items",
            status: "pending",
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        const item1 = await trx
          .insertInto("request_item")
          .values({
            request_id: req.id,
            entitlement_id: alphaEntId,
            kind: "grant",
            status: "pending",
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        const item2 = await trx
          .insertInto("request_item")
          .values({
            request_id: req.id,
            entitlement_id: betaEntId,
            kind: "grant",
            status: "pending",
          })
          .returning("id")
          .executeTakeFirstOrThrow();
        return { reqId: req.id, grantItemId: item1.id, rejectItemId: item2.id };
      });

    await decideRequestItemWithExtension(
      tdb.appDb,
      approverActor,
      Number(rejectItemId),
      { decision: "rejected", comment: "Not required for this role" },
      decisionOptions(),
      async () => {},
    );

    await decideRequestItemWithExtension(
      tdb.appDb,
      approverActor,
      Number(grantItemId),
      { decision: "approved" },
      decisionOptions(),
      async () => {},
    );

    await waitUntil(async () => {
      const req = await tdb.appDb
        .selectFrom("request")
        .select("status")
        .where("id", "=", reqId)
        .executeTakeFirst();
      return req?.status === "completed";
    }, 10_000);

    const grant = await tdb.appDb
      .selectFrom("access_grant")
      .select("status")
      .where("request_item_id", "=", grantItemId)
      .executeTakeFirstOrThrow();
    expect(grant.status).toBe("active");
  }, 30_000);

  it("does not grant a pending grant whose term passed in the queue and revokes it", async () => {
    await clearOpenGrantsFor(beneficiaryId, betaEntId);
    connector.memberships.delete("/beta");
    connector.failGrantWith = undefined;
    connector.failRevokeWith = undefined;
    const grantCallsBefore = connector.grantCalls;
    const expiredAt = new Date(clock.now().getTime() - 60_000);

    const { reqId, itemId, grantId } = await tdb.appDb.transaction().execute(async (trx) => {
      const req = await trx
        .insertInto("request")
        .values({
          kind: "access",
          author_id: requesterId,
          beneficiary_id: beneficiaryId,
          justification: "Short-lived beta access",
          status: "pending",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const item = await trx
        .insertInto("request_item")
        .values({
          request_id: req.id,
          entitlement_id: betaEntId,
          kind: "grant",
          status: "approved",
          requested_until: expiredAt,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const grant = await trx
        .insertInto("access_grant")
        .values({
          person_id: beneficiaryId,
          entitlement_id: betaEntId,
          origin: "request",
          request_item_id: item.id,
          status: "pending",
          valid_from: new Date(clock.now().getTime() - 3_600_000),
          expires_at: expiredAt,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await enqueueOutboxTask(
        trx,
        apiBoss,
        {
          operation: "sync_grant",
          grantId: grant.id,
          grantStatus: "pending",
          expiresAt: expiredAt,
        },
        { outboxConfig: config.outbox },
      );
      return { reqId: req.id, itemId: item.id, grantId: grant.id };
    });

    await waitUntil(async () => {
      const row = await tdb.appDb
        .selectFrom("access_grant")
        .select("status")
        .where("id", "=", grantId)
        .executeTakeFirst();
      return row?.status === "revoked" || row?.status === "active" || row?.status === "failed";
    }, 10_000);

    expect(connector.grantCalls).toBe(grantCallsBefore);
    expect(connector.memberships.get("/beta")?.has("u-beneficiary") ?? false).toBe(false);

    const grantRow = await tdb.appDb
      .selectFrom("access_grant")
      .select(["status", "revoke_reason", "revoked_at"])
      .where("id", "=", grantId)
      .executeTakeFirstOrThrow();
    expect(grantRow.status).toBe("revoked");
    expect(grantRow.revoke_reason).toBe("expired");
    expect(grantRow.revoked_at).not.toBeNull();

    const itemRow = await tdb.appDb
      .selectFrom("request_item")
      .select(["status", "cancel_reason"])
      .where("id", "=", itemId)
      .executeTakeFirstOrThrow();
    expect(itemRow).toEqual({ status: "cancelled", cancel_reason: "term_passed" });

    const reqRow = await tdb.appDb
      .selectFrom("request")
      .select("status")
      .where("id", "=", reqId)
      .executeTakeFirstOrThrow();
    expect(reqRow.status).toBe("cancelled");
  }, 30_000);

  it("does not grant anything to a disabled holder and revokes the pending grant instead", async () => {
    connector.memberships.delete("/alpha");
    connector.failGrantWith = undefined;
    connector.failRevokeWith = undefined;
    const grantCallsBefore = connector.grantCalls;

    const disabledPerson = await tdb.appDb
      .insertInto("person")
      .values({
        login: "wg.disabled",
        full_name: "Disabled Holder",
        email: "wg.disabled@example.com",
        kind: "employee",
        status: "disabled",
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await tdb.appDb
      .insertInto("external_account")
      .values({
        system_id: systemId,
        external_id: "u-disabled",
        login: "wg.disabled",
        person_id: disabledPerson.id,
      })
      .execute();
    connector.accounts.set("u-disabled", "wg.disabled");

    const { reqId, itemId, grantId } = await tdb.appDb.transaction().execute(async (trx) => {
      const req = await trx
        .insertInto("request")
        .values({
          kind: "access",
          author_id: requesterId,
          beneficiary_id: disabledPerson.id,
          justification: "Access for offboarded holder",
          status: "pending",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const item = await trx
        .insertInto("request_item")
        .values({
          request_id: req.id,
          entitlement_id: alphaEntId,
          kind: "grant",
          status: "approved",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const grant = await trx
        .insertInto("access_grant")
        .values({
          person_id: disabledPerson.id,
          entitlement_id: alphaEntId,
          origin: "request",
          request_item_id: item.id,
          status: "pending",
          valid_from: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await enqueueOutboxTask(
        trx,
        apiBoss,
        {
          operation: "sync_grant",
          grantId: grant.id,
          grantStatus: "pending",
          expiresAt: null,
        },
        { outboxConfig: config.outbox },
      );
      return { reqId: req.id, itemId: item.id, grantId: grant.id };
    });

    await waitUntil(async () => {
      const row = await tdb.appDb
        .selectFrom("access_grant")
        .select("status")
        .where("id", "=", grantId)
        .executeTakeFirst();
      return row?.status === "revoked" || row?.status === "active" || row?.status === "failed";
    }, 10_000);

    expect(connector.grantCalls).toBe(grantCallsBefore);
    expect(connector.memberships.get("/alpha")?.has("u-disabled") ?? false).toBe(false);

    const grantRow = await tdb.appDb
      .selectFrom("access_grant")
      .select(["status", "revoke_reason", "revoked_at"])
      .where("id", "=", grantId)
      .executeTakeFirstOrThrow();
    expect(grantRow.status).toBe("revoked");
    expect(grantRow.revoke_reason).toBe("offboarding");
    expect(grantRow.revoked_at).not.toBeNull();

    const itemRow = await tdb.appDb
      .selectFrom("request_item")
      .select(["status", "cancel_reason"])
      .where("id", "=", itemId)
      .executeTakeFirstOrThrow();
    expect(itemRow).toEqual({ status: "cancelled", cancel_reason: "offboarding" });

    const reqRow = await tdb.appDb
      .selectFrom("request")
      .select("status")
      .where("id", "=", reqId)
      .executeTakeFirstOrThrow();
    expect(reqRow.status).toBe("cancelled");
  }, 30_000);
});
