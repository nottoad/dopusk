import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { createApiBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { getConnectorSchema } from "../../src/connector-schemas";
import { createOutbox } from "../../src/outbox";
import { type ReconcileNotifierEvent, runSystemReconcile } from "../../src/reconcile";

describe("object drift observation", () => {
  const snapshotAt = new Date("2026-10-01T10:00:00.000Z");
  const clock = new ManualClock("2026-10-01T10:05:00.000Z");
  const notifications: ReconcileNotifierEvent[] = [];
  let tdb: TestDatabase;
  let boss: PgBoss;
  let systemId: string;
  let fixtureNumber = 0;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    boss = createApiBoss(tdb.appUrl);
    await boss.start();
  }, 120_000);

  afterAll(async () => {
    await boss?.stop();
    await tdb?.stop();
  });

  beforeEach(async () => {
    fixtureNumber += 1;
    systemId = (
      await tdb.ownerDb
        .insertInto("target_system")
        .values({
          code: `object-drift-${fixtureNumber}`,
          name: "Object Drift",
          connector_type: "keycloak",
          mark: 0,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    notifications.length = 0;
  });

  async function addEntitlement(
    code: string,
    ref: Record<string, unknown> = { object: `/${code}` },
    mode = "observe",
    retiredAt: Date | null = null,
  ): Promise<string> {
    return (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: systemId,
          code,
          name: code,
          external_ref: JSON.stringify(ref),
          reconcile_mode: mode,
          retired_at: retiredAt,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
  }

  async function addSnapshotObject(
    kind: "group" | "role",
    externalId: string,
    attrs: Record<string, unknown> = {},
  ) {
    await tdb.ownerDb
      .insertInto("external_object")
      .values({
        system_id: systemId,
        kind,
        external_id: externalId,
        attrs: JSON.stringify(attrs),
        seen_at: snapshotAt,
      })
      .execute();
  }

  async function run(
    at = snapshotAt,
    ceiling: "observe" | "enforce" = "observe",
    connector = "keycloak",
  ) {
    const options = {
      clock,
      ceiling,
      schema: getConnectorSchema(connector),
      snapshotAt: at,
      outbox: createOutbox({ boss }),
      notify: async (_trx: unknown, event: ReconcileNotifierEvent) => notifications.push(event),
    };
    return runSystemReconcile(tdb.appDb, systemId, options);
  }

  async function objectRows() {
    return tdb.appDb
      .selectFrom("drift_event")
      .innerJoin("entitlement", "entitlement.id", "drift_event.entitlement_id")
      .selectAll("drift_event")
      .where("entitlement.system_id", "=", systemId)
      .where("drift_event.kind", "=", "object")
      .orderBy("drift_event.id")
      .execute();
  }

  it("reports one missing group independently of the active grant rows and queues no apply in observe", async () => {
    const entitlementId = await addEntitlement("missing", undefined, "enforce");
    const db = tdb.ownerDb;
    const person = await db
      .insertInto("person")
      .values({ login: "object.member", full_name: "Object Member", status: "active" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const grant = await db
      .insertInto("access_grant")
      .values({
        entitlement_id: entitlementId,
        person_id: person.id,
        origin: "import",
        status: "active",
        valid_from: snapshotAt,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const result = await run();
    expect(result).toMatchObject({ status: "done", objectFound: 1, missingFound: 1 });
    expect(await objectRows()).toMatchObject([
      {
        entitlement_id: entitlementId,
        external_account_id: null,
        grant_id: null,
        details: { group_missing: true },
      },
    ]);
    const missing = await tdb.appDb
      .selectFrom("drift_event")
      .select(["kind", "details"])
      .where("grant_id", "=", grant.id)
      .executeTakeFirstOrThrow();
    expect(missing).toEqual({ kind: "missing", details: { group_missing: true } });
    expect(await tdb.appDb.selectFrom("outbox_task").select("id").execute()).toEqual([]);
  });

  it("updates one role drift item, deduplicates runs and resolves the item when the group matches", async () => {
    const ref = {
      object: "/roles",
      realmRoles: ["editor", "reader"],
      clientRoles: [{ client: "sample", role: "write" }],
    };
    await addEntitlement("roles", ref);
    await addSnapshotObject("role", "realm:editor");
    await addSnapshotObject("role", "client:sample:write");
    await addSnapshotObject("group", "/roles", {
      realmRoles: [" reader ", "viewer"],
      clientRoles: [{ client: "sample", role: "read" }],
    });

    await run();
    const rows = await objectRows();
    expect(rows).toMatchObject([
      {
        details: {
          roles: {
            missing: ["client:sample:write", "realm:editor"],
            extra: ["client:sample:read", "realm:viewer"],
          },
        },
        last_error: null,
        resolved_at: null,
      },
    ]);
    expect(notifications).toMatchObject([
      { payload: { objectCount: 1, extraCount: 0, missingCount: 0 } },
    ]);
    expect(await run()).toMatchObject({ status: "done", objectFound: 1, newObjectFound: 0 });
    expect(await objectRows()).toEqual(rows);
    expect(notifications).toHaveLength(1);

    await tdb.ownerDb
      .updateTable("external_object")
      .set({ attrs: JSON.stringify({ realmRoles: ["reader"] }) })
      .where("system_id", "=", systemId)
      .where("kind", "=", "group")
      .execute();
    expect(await run()).toMatchObject({ status: "done", objectFound: 1, newObjectFound: 0 });
    expect(await objectRows()).toMatchObject([
      {
        id: rows[0]?.id,
        details: { roles: { missing: ["client:sample:write", "realm:editor"], extra: [] } },
      },
    ]);
    expect(notifications).toHaveLength(1);

    await tdb.ownerDb
      .updateTable("external_object")
      .set({ attrs: JSON.stringify({ ...ref, realmRoles: ["reader", " editor ", "reader"] }) })
      .where("system_id", "=", systemId)
      .where("kind", "=", "group")
      .execute();
    expect(await run()).toMatchObject({ status: "done", objectFound: 0 });
    expect(await objectRows()).toMatchObject([
      { id: rows[0]?.id, resolution: "disappeared", resolved_at: clock.now() },
    ]);
    expect(notifications).toHaveLength(1);
  });

  it("preserves open drift for a queued apply and skips a newer completion until the next snapshot", async () => {
    const queued = await addEntitlement("queued");
    expect(await run()).toMatchObject({ status: "done", objectFound: 1 });
    const existing = await objectRows();
    const finished = await addEntitlement("finished");
    const finishedAt = new Date("2026-10-01T10:01:00.000Z");
    await addSnapshotObject("group", "/queued");
    await tdb.ownerDb
      .insertInto("outbox_task")
      .values([
        {
          operation: "apply_entitlement",
          entitlement_id: queued,
          status: "queued",
          idempotency_key: `apply_entitlement:${queued}:1`,
        },
        {
          operation: "apply_entitlement",
          entitlement_id: finished,
          status: "done",
          finished_at: finishedAt,
          idempotency_key: `apply_entitlement:${finished}:1`,
        },
      ])
      .execute();

    expect(await run()).toMatchObject({ status: "done", objectFound: 0 });
    expect(await objectRows()).toEqual(existing);
    await tdb.ownerDb
      .updateTable("external_object")
      .set({ seen_at: finishedAt })
      .where("system_id", "=", systemId)
      .execute();
    expect(await run(finishedAt)).toMatchObject({ status: "done", objectFound: 1 });
    expect(await objectRows()).toMatchObject([
      { entitlement_id: queued, resolved_at: null },
      { entitlement_id: finished, details: { group_missing: true }, resolved_at: null },
    ]);
  });

  it("skips off, retired and invalid references", async () => {
    const active = await addEntitlement("active", undefined, "enforce");
    await addEntitlement("off", undefined, "off");
    await addEntitlement("retired", undefined, "enforce", snapshotAt);
    await addEntitlement("invalid", { object: "not-a-group-path" }, "enforce");

    expect(await run(snapshotAt, "enforce")).toMatchObject({
      status: "done",
      objectFound: 1,
      enforced: 1,
    });
    expect(await objectRows()).toMatchObject([{ entitlement_id: active }]);
  });

  it("records missing and forbidden roles from the snapshot as apply blockers", async () => {
    const forbidden = await addEntitlement(
      "forbidden",
      { object: "/forbidden", realmRoles: ["restricted", "allowed"] },
      "enforce",
    );
    const missing = await addEntitlement(
      "role-missing",
      { object: "/role-missing", realmRoles: ["removed"] },
      "enforce",
    );
    await addSnapshotObject("group", "/forbidden", { realmRoles: ["restricted"] });
    await addSnapshotObject("group", "/role-missing");
    await addSnapshotObject("role", "realm:allowed");
    await addSnapshotObject("role", "realm:restricted", { forbidden: true });

    expect(await run(snapshotAt, "enforce")).toMatchObject({
      status: "done",
      objectFound: 2,
      enforced: 0,
    });
    expect(await objectRows()).toMatchObject([
      { entitlement_id: forbidden, last_error: "system_denied" },
      { entitlement_id: missing, last_error: "role_missing" },
    ]);
  });

  it("only enqueues automatic apply for an enforce system with the connector capability", async () => {
    const keycloak = await addEntitlement("group-to-apply", undefined, "enforce");
    const keycloakRun = await run(snapshotAt, "enforce");

    systemId = (
      await tdb.ownerDb
        .insertInto("target_system")
        .values({
          code: "gitlab-object-drift",
          name: "GitLab Object Drift",
          connector_type: "gitlab",
          mark: 0,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const gitlab = await addEntitlement(
      "group-to-observe",
      { object: "group:sample/missing", level: "developer" },
      "enforce",
    );
    expect(await run(snapshotAt, "enforce", "gitlab")).toMatchObject({
      status: "done",
      objectFound: 1,
      enforced: 0,
    });
    expect(await objectRows()).toMatchObject([
      { entitlement_id: gitlab, details: { group_missing: true }, resolved_at: null },
    ]);

    expect(keycloakRun).toMatchObject({ status: "done", objectFound: 1, enforced: 1 });
    expect(
      await tdb.appDb
        .selectFrom("outbox_task")
        .select(["entitlement_id", "operation", "requested_by"])
        .where("entitlement_id", "in", [keycloak, gitlab])
        .execute(),
    ).toEqual([{ entitlement_id: keycloak, operation: "apply_entitlement", requested_by: null }]);
  });
});
