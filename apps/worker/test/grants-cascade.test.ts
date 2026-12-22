import { afterAll, beforeAll, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { type ConnectorAccount, ConnectorError, type ExternalRef } from "@dopusk/connector-kit";
import { FakeConnector } from "@dopusk/connector-kit/testing";
import { createOutbox, createOutboxRegistry, runSystemReconcile } from "@dopusk/core";
import {
  createApiBoss,
  grantAppRolePrivileges,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { registerGrantHandlers } from "../src/handlers/grants";

const parentPath = "group:tree";
const childPath = "group:tree/child";
const externalId = "12";

class CascadingConnector extends FakeConnector {
  override async revoke(account: ConnectorAccount, ref: ExternalRef) {
    if (ref.object === parentPath) {
      this.memberships.get(childPath)?.delete(account.externalId);
    }
    return super.revoke(account, ref);
  }
}

// One database for the file; each test keeps to its own system.
const systemCodes = [
  "gitlab",
  "gitlab-late",
  "gitlab-repair",
  "gitlab-replaced",
  "gitlab-skipped",
] as const;
const clock = new ManualClock("2026-10-01T10:00:00.000Z");
let tdb: TestDatabase;
let boss: PgBoss;
let config: AppConfig;

beforeAll(async () => {
  tdb = await createTestDatabase();
  boss = createApiBoss(tdb.appUrl);
  boss.on("error", () => {});
  await migratePgBoss(tdb.url);
  await grantAppRolePrivileges(tdb.ownerDb);
  await boss.start();
  config = loadConfig(
    {
      DOPUSK_ENV: "test",
      DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
      DOPUSK_AUTH_IDENTITY_SYSTEM: "gitlab",
      DOPUSK_DATABASE_URL: tdb.appUrl,
    },
    {
      profile: "worker",
      yaml: JSON.stringify({
        auth: {
          providers: [
            {
              id: "keycloak",
              name: "Keycloak",
              type: "oidc",
              issuer: "https://idp.example.com/realms/main",
              clientId: "dopusk-web",
              clientSecretEnv: "DOPUSK_OIDC_CLIENT_SECRET",
            },
          ],
        },
        systems: systemCodes.map((code) => ({
          code,
          name: code,
          type: "gitlab",
          reconcileCeiling: "observe",
          connection: { baseUrl: `https://${code}.example.com` },
        })),
        notify: {
          channels: [{ name: "test-log", adapter: "log" }],
          routes: { "drift.regrant_failed": "test-log" },
        },
      }),
    },
  );
  await syncTargetSystems(tdb.appDb, config.systems);
}, 120_000);

afterAll(async () => {
  await boss?.stop().catch(() => {});
  await tdb?.stop();
}, 60_000);

async function createStand(code: (typeof systemCodes)[number], connector: FakeConnector) {
  const db = tdb.appDb;
  const system = await db
    .selectFrom("target_system")
    .select("id")
    .where("code", "=", code)
    .executeTakeFirstOrThrow();
  const person = await db
    .insertInto("person")
    .values({ login: `${code}-member`, full_name: "Tree Member" })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .insertInto("external_account")
    .values({ system_id: system.id, external_id: externalId, person_id: person.id })
    .execute();
  const seedGrant = async (path: string, status: "revoking" | "active" | "pending") => {
    const entitlement = await db
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: path === parentPath ? "tree" : "child",
        name: path,
        external_ref: JSON.stringify({ object: path, level: "developer", maxLevel: "developer" }),
        reconcile_mode: "observe",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return db
      .insertInto("access_grant")
      .values({
        entitlement_id: entitlement.id,
        person_id: person.id,
        origin: "import",
        status,
        valid_from: clock.now(),
        level: "developer",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
  };
  const handler = registerGrantHandlers(createOutboxRegistry(), {
    config,
    boss,
    resolveConnector: () => connector,
    onSecretRejected: async () => {},
  }).getInternal("sync_grant");
  if (!handler) throw new Error("Missing sync_grant handler");
  const ctx = {
    db,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 3,
  };
  const outbox = createOutbox({ boss });
  const enqueueSync = (grantId: string, grantStatus: "revoking" | "active" | "pending") =>
    db
      .transaction()
      .execute((trx) => outbox.enqueue(trx, { operation: "sync_grant", grantId, grantStatus }));
  const readTask = (id: string) =>
    db.selectFrom("outbox_task").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
  const cascadesOf = (grantId: string) =>
    db
      .selectFrom("outbox_task")
      .selectAll()
      .where("grant_id", "=", grantId)
      .where("idempotency_key", "like", `sync_grant:${grantId}:cascade:%`)
      .orderBy("id")
      .execute();
  const findMissingMembership = async () => {
    await db
      .insertInto("external_object")
      .values([
        { system_id: system.id, kind: "group", external_id: childPath, seen_at: clock.now() },
        { system_id: system.id, kind: "account", external_id: externalId, seen_at: clock.now() },
      ])
      .execute();
    expect(await runSystemReconcile(db, system.id, { clock, ceiling: "observe" })).toMatchObject({
      status: "done",
      missingFound: 1,
    });
  };
  return {
    db,
    ctx,
    handler,
    outbox,
    seedGrant,
    enqueueSync,
    readTask,
    cascadesOf,
    findMissingMembership,
  };
}

function treeConnector(memberships: Record<string, readonly string[]>) {
  return new CascadingConnector({
    accounts: [{ externalId }],
    groups: { [parentPath]: "Tree", [childPath]: "Child" },
    members: memberships,
  });
}

function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

it("restores a separately granted GitLab membership with open drift in observe mode", async () => {
  const connector = treeConnector({ [parentPath]: [externalId], [childPath]: [externalId] });
  const stand = await createStand("gitlab", connector);
  const { ctx, handler, enqueueSync, readTask } = stand;
  const parent = await stand.seedGrant(parentPath, "revoking");
  const child = await stand.seedGrant(childPath, "active");

  const parentTask = await enqueueSync(parent.id, "revoking");
  expect(await handler.execute(await readTask(parentTask.id), ctx)).toEqual({
    status: "revoked",
    result: "changed",
  });
  expect(connector.memberships.get(childPath)?.has(externalId)).toBe(false);
  const [cascade] = await stand.cascadesOf(child.id);
  if (!cascade) throw new Error("Missing cascade task");

  await stand.findMissingMembership();
  const automatic = await enqueueSync(child.id, "active");
  expect(await handler.execute(await readTask(automatic.id), ctx)).toEqual({
    status: "skipped",
    result: "noop",
    reason: "system_ceiling",
  });
  expect(connector.memberships.get(childPath)?.has(externalId)).toBe(false);
  expect(await handler.execute(cascade, ctx)).toEqual({ status: "active", result: "changed" });
  expect(connector.memberships.get(childPath)?.has(externalId)).toBe(true);
  expect(connector.memberships.get(parentPath)?.has(externalId)).toBe(false);
}, 60_000);

it("restores a descendant after a late parent grant is compensated, with open drift", async () => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markEntered = () => {};
  const entered = new Promise<void>((resolve) => {
    markEntered = resolve;
  });
  const connector = treeConnector({ [childPath]: [externalId] });
  const grantMembership = connector.grant.bind(connector);
  connector.grant = async (account, ref, options) => {
    if (ref.object === parentPath) {
      markEntered();
      await gate;
    }
    return grantMembership(account, ref, options);
  };
  const stand = await createStand("gitlab-late", connector);
  const { db, ctx, handler, enqueueSync, readTask } = stand;
  let granting: Promise<unknown> | undefined;
  try {
    const parent = await stand.seedGrant(parentPath, "pending");
    const child = await stand.seedGrant(childPath, "active");
    const grantingTask = await enqueueSync(parent.id, "pending");
    granting = Promise.resolve(handler.execute(await readTask(grantingTask.id), ctx));
    await Promise.race([entered, granting]);

    await db
      .updateTable("access_grant")
      .set({ status: "revoking", revoke_reason: "manual" })
      .where("id", "=", parent.id)
      .execute();
    const revoking = await enqueueSync(parent.id, "revoking");
    await handler.execute(await readTask(revoking.id), ctx);
    const [first] = await stand.cascadesOf(child.id);
    if (!first) throw new Error("Missing cascade task");
    await handler.execute(first, ctx);
    expect(connector.memberships.get(childPath)?.has(externalId)).toBe(true);

    release();
    expect(await granting).toEqual({ status: "revoked", result: "noop" });
    expect(connector.memberships.get(childPath)?.has(externalId)).toBe(false);
    const repeated = (await stand.cascadesOf(child.id)).filter((task) => task.id !== first.id);
    expect(repeated).toHaveLength(1);
    const [second] = repeated;
    if (!second) return;
    await stand.findMissingMembership();
    expect(await handler.execute(second, ctx)).toEqual({ status: "active", result: "changed" });
    expect(connector.memberships.get(childPath)?.has(externalId)).toBe(true);
    expect(connector.memberships.get(parentPath)?.has(externalId) ?? false).toBe(false);
  } finally {
    release();
    await Promise.allSettled([granting]);
  }
}, 60_000);

it("repairs a sync the queue gave up on, with open drift in observe mode", async () => {
  const entered = gate();
  const mayApply = gate();
  const applied = gate();
  const mayReturn = gate();
  const connector = treeConnector({});
  const grantMembership = connector.grant.bind(connector);
  let externalLevel: string | undefined;
  let calls = 0;
  connector.grant = async (account, ref, options) => {
    calls += 1;
    const unanswered = calls === 1;
    if (unanswered) {
      entered.open();
      await mayApply.opened;
    }
    externalLevel = options?.level;
    const result = await grantMembership(account, ref, options);
    if (unanswered) {
      applied.open();
      await mayReturn.opened;
    }
    return result;
  };
  const stand = await createStand("gitlab-repair", connector);
  const { db, ctx, handler, outbox, enqueueSync, readTask } = stand;
  const child = await stand.seedGrant(childPath, "active");
  const { person_id, entitlement_id } = await db
    .selectFrom("access_grant")
    .select(["person_id", "entitlement_id"])
    .where("id", "=", child.id)
    .executeTakeFirstOrThrow();
  const repairs = () =>
    db
      .selectFrom("outbox_task")
      .selectAll()
      .where("grant_id", "=", child.id)
      .where("idempotency_key", "like", `sync_grant:${child.id}:reconcile%`)
      .orderBy("id")
      .execute();
  const old = await enqueueSync(child.id, "active");
  const syncing = Promise.resolve(handler.execute(await readTask(old.id), ctx));
  try {
    await Promise.race([entered.opened, syncing]);
    const request = await db
      .insertInto("request")
      .values({
        kind: "access",
        author_id: person_id,
        beneficiary_id: person_id,
        justification: "Adjust access",
        status: "in_progress",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const item = await db
      .insertInto("request_item")
      .values({
        request_id: request.id,
        entitlement_id,
        kind: "level",
        grant_id: child.id,
        status: "approved",
        level: "reporter",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const level = await db.transaction().execute((trx) =>
      outbox.enqueue(trx, {
        operation: "sync_grant",
        grantId: child.id,
        idempotencyKey: `sync_grant:${child.id}:level:${item.id}`,
      }),
    );
    await handler.execute(await readTask(level.id), ctx);
    const [first] = await repairs();
    if (!first) throw new Error("Missing repair task");
    await handler.execute(first, ctx);
    mayApply.open();
    await Promise.race([applied.opened, syncing]);
    expect(externalLevel).toBe("developer");

    // The attempt timed out without a response: the queue fails the task and runs its handler.
    await db
      .updateTable("outbox_task")
      .set({ status: "failed", finished_at: clock.now() })
      .where("id", "=", old.id)
      .execute();
    const failed = await readTask(old.id);
    await db.transaction().execute(async (trx) => {
      await handler.onFailure?.(
        trx,
        failed,
        { kind: "retryable", message: "Task attempt aborted after timeout" },
        { clock },
      );
    });
    const queued = (await repairs()).filter((task) => task.id !== first.id);
    expect(queued).toHaveLength(1);
    const [second] = queued;
    if (!second) return;
    connector.memberships.get(childPath)?.delete(externalId);
    await stand.findMissingMembership();
    expect(await handler.execute(second, ctx)).toEqual({ status: "active", result: "changed" });
    expect(externalLevel).toBe("reporter");
    expect(connector.memberships.get(childPath)?.has(externalId)).toBe(true);
  } finally {
    mayApply.open();
    mayReturn.open();
    await Promise.allSettled([syncing]);
  }
}, 60_000);

it("leaves the reconcile of a replacement grant within the ceiling", async () => {
  const connector = treeConnector({});
  const grantMembership = connector.grant.bind(connector);
  let lost = false;
  connector.grant = async (account, ref, options) => {
    const result = await grantMembership(account, ref, options);
    if (!lost) {
      lost = true;
      throw new ConnectorError("retryable", "system_unavailable", "lost response");
    }
    return result;
  };
  const stand = await createStand("gitlab-replaced", connector);
  const { db, ctx, handler, enqueueSync, readTask } = stand;
  const old = await stand.seedGrant(childPath, "pending");
  const oldTask = await enqueueSync(old.id, "pending");
  await expect(handler.execute(await readTask(oldTask.id), ctx)).rejects.toMatchObject({
    kind: "retryable",
  });
  const revoked = await db
    .updateTable("access_grant")
    .set({ status: "revoked", revoke_reason: "manual", revoked_at: clock.now() })
    .where("id", "=", old.id)
    .returning(["person_id", "entitlement_id"])
    .executeTakeFirstOrThrow();
  const replacement = await db
    .insertInto("access_grant")
    .values({
      ...revoked,
      origin: "import",
      status: "active",
      valid_from: clock.now(),
      level: "developer",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  // The retry finds its intent on the revoked grant and hands over to the replacement.
  expect(await handler.execute(await readTask(oldTask.id), ctx)).toEqual({
    status: "revoked",
    result: "noop",
  });
  const handover = await db
    .selectFrom("outbox_task")
    .selectAll()
    .where("grant_id", "=", replacement.id)
    .executeTakeFirstOrThrow();
  expect(handover.idempotency_key).toBe(`sync_grant:${replacement.id}:reconcile:${oldTask.id}`);

  // The access is then removed by hand in the system.
  connector.memberships.get(childPath)?.delete(externalId);
  await stand.findMissingMembership();
  expect(await handler.execute(handover, ctx)).toEqual({
    status: "skipped",
    result: "noop",
    reason: "system_ceiling",
  });
  expect(connector.memberships.get(childPath)?.has(externalId)).toBe(false);
}, 60_000);

it("records the final failure of a repair although a newer sync was skipped", async () => {
  const connector = treeConnector({});
  connector.grant = async () => {
    throw new ConnectorError("retryable", "system_unavailable", "unavailable");
  };
  const stand = await createStand("gitlab-skipped", connector);
  const { db, ctx, handler, outbox, readTask } = stand;
  const child = await stand.seedGrant(childPath, "active");
  const enqueueKeyed = (idempotencyKey: string) =>
    db
      .transaction()
      .execute((trx) =>
        outbox.enqueue(trx, { operation: "sync_grant", grantId: child.id, idempotencyKey }),
      );
  const repair = await enqueueKeyed(`sync_grant:${child.id}:reconcile-sync:1:1`);
  const newer = await enqueueKeyed(`sync_grant:${child.id}:reconcile:${repair.id}`);
  await stand.findMissingMembership();

  const readDrift = () =>
    db
      .selectFrom("drift_event")
      .select(["id", "last_error"])
      .where("grant_id", "=", child.id)
      .where("kind", "=", "missing")
      .executeTakeFirstOrThrow();
  const failures = () =>
    db
      .selectFrom("audit_event")
      .select("details")
      .where("action", "=", "grant.failed")
      .where("object_id", "=", child.id)
      .execute();
  const settleNewer = (result: unknown) =>
    db
      .updateTable("outbox_task")
      .set({ status: "done", result: JSON.stringify(result), finished_at: clock.now() })
      .where("id", "=", newer.id)
      .execute();
  const runFailureHandler = async () => {
    const failed = await readTask(repair.id);
    await db.transaction().execute(async (trx) => {
      await handler.onFailure?.(
        trx,
        failed,
        { kind: "retryable", message: "unavailable" },
        { clock },
      );
    });
  };

  await expect(
    handler.execute(await readTask(repair.id), { ...ctx, retryCount: 3 }),
  ).rejects.toMatchObject({ kind: "retryable" });
  await db
    .updateTable("outbox_task")
    .set({ status: "failed", finished_at: clock.now() })
    .where("id", "=", repair.id)
    .execute();

  // A newer sync that is still queued, or has run, stands in for the failed repair.
  await runFailureHandler();
  await settleNewer({ status: "active", result: "already" });
  await runFailureHandler();
  expect(await failures()).toEqual([]);
  expect((await readDrift()).last_error).toBeNull();

  const skipped = await handler.execute(await readTask(newer.id), ctx);
  expect(skipped).toEqual({ status: "skipped", result: "noop", reason: "system_ceiling" });
  await settleNewer(skipped);
  await runFailureHandler();

  expect((await failures()).map((row) => row.details)).toEqual([
    expect.objectContaining({ operation: "regrant", reason: "system_unavailable" }),
  ]);
  const drift = await readDrift();
  expect(drift.last_error).toBe("system_unavailable");
  const notices = await db
    .selectFrom("notification")
    .select("event")
    .where("dedupe_key", "=", `drift.regrant_failed:${drift.id}`)
    .execute();
  expect(notices).toEqual([{ event: "drift.regrant_failed" }]);
}, 60_000);
