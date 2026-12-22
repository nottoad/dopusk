import { afterAll, beforeAll, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import type { ConnectorAccount, ExternalRef } from "@dopusk/connector-kit";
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
const systemCodes = ["gitlab", "gitlab-late", "gitlab-repair"] as const;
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
        external_ref: JSON.stringify({ object: path, level: "developer" }),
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

it("runs its own reconcile repair while a missing drift is open in observe mode", async () => {
  const connector = treeConnector({});
  const stand = await createStand("gitlab-repair", connector);
  const { db, ctx, handler, outbox, readTask } = stand;
  const child = await stand.seedGrant(childPath, "active");
  await stand.findMissingMembership();
  const repair = await db.transaction().execute((trx) =>
    outbox.enqueue(trx, {
      operation: "sync_grant",
      grantId: child.id,
      idempotencyKey: `sync_grant:${child.id}:reconcile:1`,
    }),
  );
  expect(await handler.execute(await readTask(repair.id), ctx)).toEqual({
    status: "active",
    result: "changed",
  });
  expect(connector.memberships.get(childPath)?.has(externalId)).toBe(true);
}, 60_000);
