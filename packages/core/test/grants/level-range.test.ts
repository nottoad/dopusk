import { afterAll, beforeAll, expect, it, spyOn } from "bun:test";
import type { SystemConfig } from "@dopusk/config";
import { FakeConnector } from "@dopusk/connector-kit/testing";
import { createApiBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { getConnectorSchema } from "../../src/connector-schemas";
import {
  type Actor,
  AUDIT_ACTION,
  applySystemSnapshot,
  createOutbox,
  createRequest,
  decideRequestItemWithExtension,
  executeSyncGrant,
  failSyncGrant,
  type OutboxService,
  type OutboxTaskFor,
  requestGrantLevelChange,
  runSystemReconcile,
} from "../../src/index";
import { TaskError } from "../../src/outbox";

const clock = new ManualClock("2026-12-03T10:00:00.000Z");
const system: SystemConfig = {
  code: "sample-cluster",
  name: "Sample Cluster",
  type: "kubernetes",
  connection: {
    server: "https://cluster.example.com",
    scope: { namespaces: ["new-access", "level-change", "missing-access"] },
    subject: { prefix: "oidc:" },
    levels: ["view", "edit", "admin"],
  },
  secrets: {},
  reconcileCeiling: "enforce",
};

let tdb: TestDatabase;
let boss: PgBoss;
let outbox: OutboxService;
let systemId: string;
let admin: Extract<Actor, { kind: "user" }>;
let holder: Extract<Actor, { kind: "user" }>;

async function seedUser(login: string, role: "admin" | "user") {
  const { id } = await tdb.appDb
    .insertInto("person")
    .values({ login, full_name: login, email: `${login}@example.com`, status: "active" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const userId = `user-${login}`;
  await tdb.appDb
    .insertInto("auth_user")
    .values({
      id: userId,
      name: login,
      email: `${login}@example.com`,
      role,
      person_id: id,
      locale: "en",
    })
    .execute();
  return { kind: "user", userId, personId: Number(id), login, role, locale: "en" } as const;
}

beforeAll(async () => {
  tdb = await createTestDatabase();
  await migratePgBoss(tdb.url);
  await grantAppRolePrivileges(tdb.ownerDb);
  boss = createApiBoss(tdb.appUrl);
  await boss.start();
  outbox = createOutbox({ boss });
  admin = await seedUser("sample-admin", "admin");
  holder = await seedUser("sample-holder", "user");
  const { id } = await tdb.appDb
    .insertInto("target_system")
    .values({ code: system.code, name: system.name, connector_type: system.type, mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  systemId = id;
  await tdb.appDb
    .insertInto("external_account")
    .values({
      system_id: id,
      external_id: "oidc:sample-holder",
      person_id: String(holder.personId),
    })
    .execute();
}, 60_000);

afterAll(async () => {
  await boss?.stop();
  await tdb?.stop();
});

async function seedEntitlement(code: string, reconcileMode: "off" | "enforce" = "off") {
  const ref = { object: `ns:${code}`, level: "view", maxLevel: "admin" };
  const { id } = await tdb.appDb
    .insertInto("entitlement")
    .values({
      code,
      name: code,
      system_id: systemId,
      external_ref: ref,
      approvals_required: 1,
      reconcile_mode: reconcileMode,
      term_policy: "fixed",
      default_term_days: 30,
      max_term_days: 30,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return { id, ref };
}

async function lowerCeiling({ id, ref }: Awaited<ReturnType<typeof seedEntitlement>>) {
  await tdb.appDb
    .updateTable("entitlement")
    .set({ external_ref: { ...ref, maxLevel: "edit" } })
    .where("id", "=", id)
    .execute();
}

async function approveItem(itemId: number) {
  const result = await decideRequestItemWithExtension(
    tdb.appDb,
    admin,
    itemId,
    { decision: "approved" },
    { clock, outbox, notify: async () => {} },
    async () => {},
  );
  expect(result.item.status).toBe("approved");
}

async function syncGrant(grantId: string, object: string) {
  const row = await tdb.appDb
    .selectFrom("outbox_task")
    .select(["id", "idempotency_key"])
    .where("operation", "=", "sync_grant")
    .where("grant_id", "=", grantId)
    .executeTakeFirstOrThrow();
  const task = {
    id: row.id,
    operation: "sync_grant",
    grantId,
    idempotencyKey: row.idempotency_key,
  } as OutboxTaskFor<"sync_grant">;
  const connector = new FakeConnector({
    accounts: [{ externalId: "oidc:sample-holder", login: holder.login }],
    groups: { [object]: "Sample Namespace" },
  });
  const grant = spyOn(connector, "grant");
  const deps = {
    resolveConnector: () => connector,
    reconcileConfig: { systems: [system] },
    notify: async () => {},
    outbox,
  };
  const ctx = {
    db: tdb.appDb,
    clock,
    signal: new AbortController().signal,
    attempt: 1,
    retryCount: 0,
    retryLimit: 3,
  };
  const failure = await executeSyncGrant(ctx, task, deps).catch(async (error: unknown) => {
    if (!(error instanceof TaskError) || error.kind !== "permanent") throw error;
    await ctx.db.transaction().execute((trx) => failSyncGrant(trx, task, error, deps, ctx));
    return error;
  });
  expect(grant).toHaveBeenCalledTimes(0);
  expect(failure).toMatchObject({ kind: "permanent", code: "level_not_allowed" });
}

function readGrant(grantId: string) {
  return tdb.appDb
    .selectFrom("access_grant")
    .select(["status", "level"])
    .where("id", "=", grantId)
    .executeTakeFirstOrThrow();
}

async function seedActiveGrant(entitlementId: string, level: string) {
  const { id } = await tdb.appDb
    .insertInto("access_grant")
    .values({
      entitlement_id: entitlementId,
      person_id: String(holder.personId),
      origin: "import",
      status: "active",
      level,
      valid_from: clock.now(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  return id;
}

it("rejects a new grant before calling the connector when the maximum level dropped before approval", async () => {
  const entitlement = await seedEntitlement("new-access");
  const {
    items: [item],
  } = await createRequest(
    tdb.appDb,
    holder,
    {
      justification: "Manage the namespace",
      items: [{ entitlementId: Number(entitlement.id), level: "admin" }],
    },
    { config: { systems: [system] }, clock, outbox, notify: async () => {} },
  );
  if (!item) throw new Error("Missing access request item");
  await lowerCeiling(entitlement);
  await approveItem(item.id);
  const { id: grantId } = await tdb.appDb
    .selectFrom("access_grant")
    .select("id")
    .where("request_item_id", "=", String(item.id))
    .executeTakeFirstOrThrow();
  await syncGrant(grantId, entitlement.ref.object);
  expect(await readGrant(grantId)).toEqual({ status: "failed", level: "admin" });
  const failureAudit = await tdb.appDb
    .selectFrom("audit_event")
    .select("details")
    .where("action", "=", AUDIT_ACTION.GRANT_FAILED)
    .where("object_id", "=", grantId)
    .executeTakeFirstOrThrow();
  expect(failureAudit.details).toMatchObject({ reason: "level_not_allowed" });
});

it("keeps the active grant level when the maximum level dropped before the change was approved", async () => {
  const entitlement = await seedEntitlement("level-change");
  const grantId = await seedActiveGrant(entitlement.id, "edit");
  const {
    items: [item],
  } = await requestGrantLevelChange(
    tdb.appDb,
    holder,
    Number(grantId),
    { level: "admin", justification: "Manage the namespace" },
    { systems: [system], clock, outbox, notify: async () => {} },
  );
  if (!item) throw new Error("Missing level change item");
  await lowerCeiling(entitlement);
  await approveItem(item.id);
  await syncGrant(grantId, entitlement.ref.object);
  expect(await readGrant(grantId)).toEqual({ status: "active", level: "edit" });
  const updatedItem = await tdb.appDb
    .selectFrom("request_item")
    .select("status")
    .where("id", "=", String(item.id))
    .executeTakeFirstOrThrow();
  expect(updatedItem.status).toBe("failed");
});

it("keeps missing access open and pauses automatic re-grant above the current maximum level", async () => {
  const entitlement = await seedEntitlement("missing-access", "enforce");
  const grantId = await seedActiveGrant(entitlement.id, "admin");
  await lowerCeiling(entitlement);
  const { snapshotAt } = await applySystemSnapshot(tdb.appDb, {
    systemId,
    systemCode: system.code,
    identitySystemCode: "sample-identity",
    objects: [
      { kind: "group", externalId: entitlement.ref.object, name: "Sample Namespace", attrs: {} },
    ],
    membersByGroup: new Map(),
    clock,
  });
  const schema = getConnectorSchema(system.type, system.connection);
  const reconcile = () =>
    runSystemReconcile(tdb.appDb, systemId, {
      accountDirectory: schema?.accountDirectory,
      schema,
      ceiling: system.reconcileCeiling,
      clock,
      outbox,
      snapshotAt,
    });
  expect(await reconcile()).toMatchObject({ status: "done", missingFound: 1, enforced: 1 });
  await syncGrant(grantId, entitlement.ref.object);
  expect(await readGrant(grantId)).toEqual({ status: "active", level: "admin" });
  const drift = await tdb.appDb
    .selectFrom("drift_event")
    .select(["last_error", "resolved_at"])
    .where("grant_id", "=", grantId)
    .where("kind", "=", "missing")
    .executeTakeFirstOrThrow();
  expect(drift).toEqual({ last_error: "level_not_allowed", resolved_at: null });
  expect(await reconcile()).toMatchObject({ status: "done", missingFound: 1, enforced: 0 });
});
