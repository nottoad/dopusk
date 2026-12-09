import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { getEffectiveSystemCeiling } from "@dopusk/config";
import { createApiBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE } from "../../src/audit";
import { getConnectorSchema } from "../../src/connector-schemas";
import { createOutbox } from "../../src/outbox";
import { detectDefaultRoleCatalogRolesBySystem, runSystemReconcile } from "../../src/reconcile";
import type { ReconcileRunOptions } from "../../src/reconcile/run";

describe("Keycloak direct role drift reconciliation", () => {
  const snapshotAt = new Date("2026-10-01T10:00:00.000Z");
  const clock = new ManualClock("2026-10-01T10:05:00.000Z");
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
          code: `kc-direct-${fixtureNumber}`,
          name: "Keycloak Direct Roles",
          connector_type: "keycloak",
          mark: 0,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
  });

  async function seedPerson(login: string, email = `${login}@example.com`): Promise<string> {
    return (
      await tdb.ownerDb
        .insertInto("person")
        .values({
          login,
          full_name: login,
          email,
          status: "active",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
  }

  async function seedAccount(input: {
    externalId: string;
    login: string;
    personId: string | null;
    directRoles?: readonly string[];
    tokenAccount?: boolean;
    bot?: boolean;
    email?: string;
  }): Promise<string> {
    const account = await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: systemId,
        external_id: input.externalId,
        login: input.login,
        person_id: input.personId,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await tdb.ownerDb
      .insertInto("external_object")
      .values({
        system_id: systemId,
        kind: "account",
        external_id: input.externalId,
        name: input.login,
        attrs: JSON.stringify({
          login: input.login,
          email: input.email ?? `${input.login}@example.com`,
          enabled: true,
          ...(input.tokenAccount ? { tokenAccount: true } : {}),
          ...(input.bot ? { bot: true } : {}),
          ...(input.directRoles !== undefined ? { directRoles: input.directRoles } : {}),
        }),
        seen_at: snapshotAt,
      })
      .execute();

    return account.id;
  }

  async function seedRole(
    externalId: string,
    attrs: {
      scope?: "realm" | "client";
      client?: string;
      role: string;
      isDefaultRole?: boolean;
      composite?: boolean;
      compositeRoles?: readonly string[];
    },
  ): Promise<void> {
    await tdb.ownerDb
      .insertInto("external_object")
      .values({
        system_id: systemId,
        kind: "role",
        external_id: externalId,
        parent_external_id: attrs.scope === "client" ? (attrs.client ?? "") : "",
        name: attrs.role,
        attrs: JSON.stringify({
          scope: attrs.scope ?? "realm",
          ...(attrs.client ? { client: attrs.client } : {}),
          role: attrs.role,
          composite: Boolean(attrs.composite),
          forbidden: false,
          ...(attrs.isDefaultRole ? { isDefaultRole: true } : {}),
          ...(attrs.compositeRoles ? { compositeRoles: attrs.compositeRoles } : {}),
        }),
        seen_at: snapshotAt,
      })
      .execute();
  }

  async function seedEntitlement(input: {
    code: string;
    object: string;
    realmRoles?: readonly string[];
    clientRoles?: ReadonlyArray<{ client: string; role: string }>;
    reconcileMode?: "off" | "observe" | "enforce";
    retiredAt?: Date | null;
  }): Promise<string> {
    return (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: systemId,
          code: input.code,
          name: input.code,
          external_ref: JSON.stringify({
            object: input.object,
            ...(input.realmRoles ? { realmRoles: input.realmRoles } : {}),
            ...(input.clientRoles ? { clientRoles: input.clientRoles } : {}),
          }),
          reconcile_mode: input.reconcileMode ?? "observe",
          retired_at: input.retiredAt ?? null,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
  }

  async function run(extraOptions: Partial<ReconcileRunOptions> = {}) {
    return runSystemReconcile(tdb.appDb, systemId, {
      clock,
      ceiling: "observe",
      accountDirectory: "external",
      schema: getConnectorSchema("keycloak"),
      snapshotAt,
      outbox: createOutbox({ boss }),
      ...extraOptions,
    });
  }

  async function directRoleDriftRows() {
    return tdb.appDb
      .selectFrom("drift_event")
      .innerJoin("external_account", "external_account.id", "drift_event.external_account_id")
      .selectAll("drift_event")
      .where("external_account.system_id", "=", systemId)
      .where("drift_event.kind", "=", "direct_role")
      .orderBy("drift_event.id")
      .execute();
  }

  it("opens one direct_role drift row without a grant and does not duplicate on rerun", async () => {
    const personId = await seedPerson("alice");
    const accountId = await seedAccount({
      externalId: "kc-alice",
      login: "alice",
      personId,
      directRoles: ["realm:app-viewer", "client:sample-app:reader", "realm:non-catalog"],
    });
    await seedEntitlement({
      code: "viewer",
      object: "/viewer",
      realmRoles: ["app-viewer"],
      clientRoles: [{ client: "sample-app", role: "reader" }],
    });

    const first = await run();
    expect({ ...first }).toMatchObject({
      status: "done",
      directRoleFound: 1,
      newDirectRoleFound: 1,
    });

    const rows = await directRoleDriftRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      entitlement_id: null,
      kind: "direct_role",
      external_account_id: accountId,
      grant_id: null,
      resolved_at: null,
      resolution: null,
      details: {
        directRoles: ["client:sample-app:reader", "realm:app-viewer"],
        catalogRoles: ["client:sample-app:reader", "realm:app-viewer"],
      },
    });

    const runRow = await tdb.appDb
      .selectFrom("reconcile_run")
      .select(["direct_role_found"])
      .where("id", "=", first.status === "done" ? first.runId : "0")
      .executeTakeFirstOrThrow();
    expect(runRow.direct_role_found).toBe(1);

    const second = await run();
    expect({ ...second }).toMatchObject({
      status: "done",
      directRoleFound: 1,
      newDirectRoleFound: 0,
    });
    expect(await directRoleDriftRows()).toEqual(rows);
  });

  it("also opens a direct_role drift row when the person holds an active grant for the same entitlement", async () => {
    const personId = await seedPerson("bob");
    const accountId = await seedAccount({
      externalId: "kc-bob",
      login: "bob",
      personId,
      directRoles: ["realm:app-viewer"],
    });
    const entId = await seedEntitlement({
      code: "viewer-group",
      object: "/viewer-group",
      realmRoles: ["app-viewer"],
    });
    await tdb.ownerDb
      .insertInto("external_object")
      .values([
        {
          system_id: systemId,
          kind: "group",
          external_id: "/viewer-group",
          attrs: JSON.stringify({
            realmRoles: ["app-viewer"],
            clientRoles: [],
          }),
          seen_at: snapshotAt,
        },
        {
          system_id: systemId,
          kind: "membership",
          parent_external_id: "/viewer-group",
          external_id: "kc-bob",
          attrs: "{}",
          seen_at: snapshotAt,
        },
      ])
      .execute();
    await tdb.ownerDb
      .insertInto("access_grant")
      .values({
        person_id: personId,
        entitlement_id: entId,
        origin: "import",
        status: "active",
      })
      .execute();

    const result = await run();
    expect({ ...result }).toMatchObject({
      status: "done",
      extraFound: 0,
      missingFound: 0,
      directRoleFound: 1,
      newDirectRoleFound: 1,
    });
    const rows = await directRoleDriftRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.external_account_id).toBe(accountId);
  });

  it("ignores default roles, directRoles.keep, excluded/protected/admin/token/bot accounts, and retired entitlements", async () => {
    await seedEntitlement({
      code: "viewer",
      object: "/viewer",
      realmRoles: ["app-viewer"],
    });
    await seedEntitlement({
      code: "retired-role",
      object: "/retired",
      realmRoles: ["retired-only"],
      retiredAt: snapshotAt,
    });
    await seedRole("realm:default-roles-main", {
      scope: "realm",
      role: "default-roles-main",
      isDefaultRole: true,
      composite: true,
      compositeRoles: ["realm:offline_access"],
    });

    const regularPerson = await seedPerson("regular");
    const regularAccountId = await seedAccount({
      externalId: "kc-regular",
      login: "regular",
      personId: regularPerson,
      directRoles: ["realm:default-roles-main", "realm:app-viewer", "realm:retired-only"],
    });
    const keepPerson = await seedPerson("keeper");
    const keepAccountId = await seedAccount({
      externalId: "kc-keeper",
      login: "keeper",
      personId: keepPerson,
      directRoles: ["realm:app-viewer"],
    });
    const excludedPerson = await seedPerson("excluded.user");
    await seedAccount({
      externalId: "kc-excluded",
      login: "excluded.user",
      personId: excludedPerson,
      directRoles: ["realm:app-viewer"],
    });
    const protectedPerson = await seedPerson("break.glass");
    await seedAccount({
      externalId: "kc-protected",
      login: "break.glass",
      personId: protectedPerson,
      directRoles: ["realm:app-viewer"],
    });
    const adminPerson = await seedPerson("panel.admin");
    await tdb.ownerDb
      .insertInto("auth_user")
      .values({
        id: "admin-user-1",
        name: "Panel Admin",
        email: "panel.admin@example.com",
        role: "admin",
        person_id: adminPerson,
        locale: "en",
      })
      .execute();
    await seedAccount({
      externalId: "kc-admin",
      login: "panel.admin",
      personId: adminPerson,
      directRoles: ["realm:app-viewer"],
    });
    await seedAccount({
      externalId: "kc-token",
      login: "service-account-dopusk",
      personId: null,
      tokenAccount: true,
      directRoles: ["realm:app-viewer"],
    });
    await seedAccount({
      externalId: "kc-bot",
      login: "ci-bot",
      personId: null,
      bot: true,
      directRoles: ["realm:app-viewer"],
    });

    const result = await run({
      directRoles: { mode: "remove", keep: ["realm:app-viewer"] },
      excludedAccounts: ["excluded.user"],
      protectedAccounts: ["break.glass"],
    });
    expect({ ...result }).toMatchObject({ status: "done", directRoleFound: 0 });
    expect(await directRoleDriftRows()).toHaveLength(0);

    // Without directRoles.keep, both regularPerson and keepPerson open rows (default-roles-main stays excluded).
    const withoutKeep = await run({
      excludedAccounts: ["excluded.user"],
      protectedAccounts: ["break.glass"],
    });
    expect({ ...withoutKeep }).toMatchObject({
      status: "done",
      directRoleFound: 2,
      newDirectRoleFound: 2,
    });
    const rows = await directRoleDriftRows();
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.external_account_id).sort()).toEqual(
      [regularAccountId, keepAccountId].sort(),
    );
    expect(rows[0]?.details).toEqual({
      directRoles: ["realm:app-viewer"],
      catalogRoles: ["realm:app-viewer"],
    });
  });

  it("detects a directly assigned composite role containing a catalog role", async () => {
    const personId = await seedPerson("carol");
    await seedAccount({
      externalId: "kc-carol",
      login: "carol",
      personId,
      directRoles: ["realm:ops-bundle"],
    });
    await seedRole("realm:ops-bundle", {
      scope: "realm",
      role: "ops-bundle",
      composite: true,
      compositeRoles: ["client:grafana:editor", "realm:app-viewer", "realm:extra-non-catalog"],
    });
    await seedEntitlement({
      code: "viewer",
      object: "/viewer",
      realmRoles: ["app-viewer"],
    });
    await seedEntitlement({
      code: "grafana-editor",
      object: "/grafana",
      clientRoles: [{ client: "grafana", role: "editor" }],
    });

    const result = await run();
    expect({ ...result }).toMatchObject({
      status: "done",
      directRoleFound: 1,
      newDirectRoleFound: 1,
    });
    const rows = await directRoleDriftRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.details).toEqual({
      directRoles: ["realm:ops-bundle"],
      catalogRoles: ["client:grafana:editor", "realm:app-viewer"],
      viaComposite: [
        {
          directRole: "realm:ops-bundle",
          catalogRoles: ["client:grafana:editor", "realm:app-viewer"],
        },
      ],
    });
  });

  it("auto-closes direct_role drift as disappeared with DRIFT_RESOLVED audit when direct roles are removed", async () => {
    const personId = await seedPerson("dave");
    const accountId = await seedAccount({
      externalId: "kc-dave",
      login: "dave",
      personId,
      directRoles: ["realm:app-viewer"],
    });
    await seedEntitlement({
      code: "viewer",
      object: "/viewer",
      realmRoles: ["app-viewer"],
      reconcileMode: "observe",
    });

    const first = await run({ ceiling: "observe" });
    expect({ ...first }).toMatchObject({
      status: "done",
      directRoleFound: 1,
      newDirectRoleFound: 1,
      enforced: 0,
    });
    const openRows = await directRoleDriftRows();
    expect(openRows).toHaveLength(1);
    const driftId = openRows[0]?.id;
    if (!driftId) {
      throw new Error("Expected open direct_role drift row");
    }

    // Update snapshot account to remove the direct role.
    await tdb.ownerDb
      .updateTable("external_object")
      .set({
        attrs: JSON.stringify({
          login: "dave",
          email: "dave@example.com",
          enabled: true,
          directRoles: [],
        }),
      })
      .where("system_id", "=", systemId)
      .where("kind", "=", "account")
      .where("external_id", "=", "kc-dave")
      .execute();

    const closed = await run({ ceiling: "enforce" });
    expect({ ...closed }).toMatchObject({
      status: "done",
      directRoleFound: 0,
      newDirectRoleFound: 0,
      enforced: 0,
    });
    const rowsAfter = await directRoleDriftRows();
    expect(rowsAfter).toHaveLength(1);
    expect(rowsAfter[0]).toMatchObject({
      id: driftId,
      resolved_at: clock.now(),
      resolution: "disappeared",
      last_error: null,
    });

    const audits = await tdb.appDb
      .selectFrom("audit_event")
      .select(["action", "object_type", "object_id", "details"])
      .where("action", "=", AUDIT_ACTION.DRIFT_RESOLVED)
      .where("object_type", "=", AUDIT_OBJECT_TYPE.DRIFT_EVENT)
      .where("object_id", "=", driftId)
      .execute();
    expect(audits).toHaveLength(1);
    expect(audits[0]?.details).toMatchObject({
      reason: "disappeared",
      kind: "direct_role",
      accountId: Number(accountId),
      externalId: "kc-dave",
      personId: Number(personId),
    });
  });

  it("enqueues resolve_drift for open direct_role drift under enforce ceiling, skips queued/errored/ignored, and respects global observe ceiling", async () => {
    const personId = await seedPerson("eve");
    await seedAccount({
      externalId: "kc-eve",
      login: "eve",
      personId,
      directRoles: ["realm:app-viewer"],
    });
    await seedEntitlement({
      code: "viewer",
      object: "/viewer",
      realmRoles: ["app-viewer"],
      reconcileMode: "enforce",
    });

    // Under observe ceiling -> opens drift, enqueues 0 tasks.
    const observeRes = await run({ ceiling: "observe" });
    expect({ ...observeRes }).toMatchObject({
      status: "done",
      directRoleFound: 1,
      newDirectRoleFound: 1,
      enforced: 0,
    });
    const [openRow] = await directRoleDriftRows();
    if (!openRow) {
      throw new Error("Expected open direct_role row");
    }

    // System ceiling enforce overridden by global observe ceiling -> still 0 tasks.
    const globalObserveRes = await run({
      ceiling: getEffectiveSystemCeiling("enforce", "observe"),
    });
    expect({ ...globalObserveRes }).toMatchObject({
      status: "done",
      directRoleFound: 1,
      enforced: 0,
    });

    // Under effective enforce ceiling -> enqueues resolve_drift once.
    const enforceRes = await run({ ceiling: "enforce" });
    expect({ ...enforceRes }).toMatchObject({
      status: "done",
      directRoleFound: 1,
      enforced: 1,
    });

    const queuedTasks = await tdb.appDb
      .selectFrom("outbox_task")
      .select(["id", "operation", "drift_event_id", "status", "requested_by"])
      .where("drift_event_id", "=", openRow.id)
      .execute();
    expect(queuedTasks).toHaveLength(1);
    expect(queuedTasks[0]).toMatchObject({
      operation: "resolve_drift",
      drift_event_id: openRow.id,
      status: "queued",
      requested_by: null,
    });

    // Second enforce run skips while task is still queued (no duplicate enqueue or count).
    const rerunRes = await run({ ceiling: "enforce" });
    expect({ ...rerunRes }).toMatchObject({ status: "done", enforced: 0 });
    const tasksAfterRerun = await tdb.appDb
      .selectFrom("outbox_task")
      .select("id")
      .where("drift_event_id", "=", openRow.id)
      .execute();
    expect(tasksAfterRerun).toHaveLength(1);

    // Clear queued task and set last_error -> enforce pauses until error clears.
    await tdb.ownerDb.deleteFrom("outbox_task").where("drift_event_id", "=", openRow.id).execute();
    await tdb.ownerDb
      .updateTable("drift_event")
      .set({ last_error: "unmanaged_access" })
      .where("id", "=", openRow.id)
      .execute();
    const erroredRes = await run({ ceiling: "enforce" });
    expect({ ...erroredRes }).toMatchObject({ status: "done", enforced: 0 });

    // directRoles.mode = "ignore" closes direct_role drift as disappeared and enqueues nothing.
    const ignoredRes = await run({
      ceiling: "enforce",
      directRoles: { mode: "ignore" },
    });
    expect({ ...ignoredRes }).toMatchObject({ status: "done", directRoleFound: 0, enforced: 0 });
    const afterIgnoreTasks = await tdb.appDb
      .selectFrom("outbox_task")
      .select("id")
      .where("drift_event_id", "=", openRow.id)
      .execute();
    expect(afterIgnoreTasks).toEqual([]);
  });

  async function resolveDriftTasks() {
    return tdb.appDb
      .selectFrom("outbox_task")
      .innerJoin("drift_event", "drift_event.id", "outbox_task.drift_event_id")
      .innerJoin("external_account", "external_account.id", "drift_event.external_account_id")
      .select(["outbox_task.drift_event_id", "outbox_task.status", "outbox_task.requested_by"])
      .where("external_account.system_id", "=", systemId)
      .where("outbox_task.operation", "=", "resolve_drift")
      .execute();
  }

  it("does not detect or remove direct roles carried only by off entitlements", async () => {
    const personId = await seedPerson("gina");
    await seedAccount({
      externalId: "kc-gina",
      login: "gina",
      personId,
      directRoles: ["realm:app-viewer"],
    });
    await seedEntitlement({
      code: "viewer-off",
      object: "/viewer-off",
      realmRoles: ["app-viewer"],
      reconcileMode: "off",
    });

    const offOnly = await run({ ceiling: "enforce" });
    expect({ ...offOnly }).toMatchObject({
      status: "done",
      directRoleFound: 0,
      newDirectRoleFound: 0,
      enforced: 0,
    });
    expect(await directRoleDriftRows()).toEqual([]);
    expect(await resolveDriftTasks()).toEqual([]);

    // An off entitlement next to an enforce one does not hold the role back.
    await seedEntitlement({
      code: "viewer-enforce",
      object: "/viewer-enforce",
      realmRoles: ["app-viewer"],
      reconcileMode: "enforce",
    });
    const withEnforce = await run({ ceiling: "enforce" });
    expect({ ...withEnforce }).toMatchObject({
      status: "done",
      directRoleFound: 1,
      newDirectRoleFound: 1,
      enforced: 1,
    });
    expect(await resolveDriftTasks()).toHaveLength(1);

    // Turning the last non-off entitlement off closes the item.
    await tdb.ownerDb
      .updateTable("entitlement")
      .set({ reconcile_mode: "off" })
      .where("system_id", "=", systemId)
      .where("code", "=", "viewer-enforce")
      .execute();
    const turnedOff = await run({ ceiling: "enforce" });
    expect({ ...turnedOff }).toMatchObject({ status: "done", directRoleFound: 0, enforced: 0 });
    const [closedRow] = await directRoleDriftRows();
    expect(closedRow).toMatchObject({ resolution: "disappeared" });
  });

  it("detects direct roles of observe entitlements and queues removal only when every carrying entitlement is effectively enforce", async () => {
    const personId = await seedPerson("hugo");
    await seedAccount({
      externalId: "kc-hugo",
      login: "hugo",
      personId,
      directRoles: ["realm:app-viewer"],
    });
    const observeId = await seedEntitlement({
      code: "viewer-observe",
      object: "/viewer-observe",
      realmRoles: ["app-viewer"],
      reconcileMode: "observe",
    });

    const observeOnly = await run({ ceiling: "enforce" });
    expect({ ...observeOnly }).toMatchObject({
      status: "done",
      directRoleFound: 1,
      newDirectRoleFound: 1,
      enforced: 0,
    });
    expect(await resolveDriftTasks()).toEqual([]);

    // Off positions are ignored, an enforce position beside an observe one does not lift it.
    await seedEntitlement({
      code: "viewer-off",
      object: "/viewer-off",
      realmRoles: ["app-viewer"],
      reconcileMode: "off",
    });
    await seedEntitlement({
      code: "viewer-enforce",
      object: "/viewer-enforce",
      realmRoles: ["app-viewer"],
      reconcileMode: "enforce",
    });
    const mixed = await run({ ceiling: "enforce" });
    expect({ ...mixed }).toMatchObject({ status: "done", directRoleFound: 1, enforced: 0 });
    expect(await resolveDriftTasks()).toEqual([]);

    // Under an effective observe ceiling nothing is queued even when every position is enforce.
    await tdb.ownerDb
      .updateTable("entitlement")
      .set({ reconcile_mode: "enforce" })
      .where("id", "=", observeId)
      .execute();
    const ceilingObserve = await run({ ceiling: "observe" });
    expect({ ...ceilingObserve }).toMatchObject({
      status: "done",
      directRoleFound: 1,
      enforced: 0,
    });
    expect(await resolveDriftTasks()).toEqual([]);

    const allEnforce = await run({ ceiling: "enforce" });
    expect({ ...allEnforce }).toMatchObject({
      status: "done",
      directRoleFound: 1,
      newDirectRoleFound: 0,
      enforced: 1,
    });
    const [task] = await resolveDriftTasks();
    expect(task).toMatchObject({ status: "queued", requested_by: null });
  });

  it("opens no direct_role drift for roles reachable from the default role, directly or as composite children, across consecutive runs", async () => {
    await seedRole("realm:default-roles-main", {
      role: "default-roles-main",
      isDefaultRole: true,
      composite: true,
      compositeRoles: ["realm:app-viewer", "realm:nested-bundle"],
    });
    await seedRole("realm:nested-bundle", {
      role: "nested-bundle",
      composite: true,
      compositeRoles: ["client:sample-app:reader"],
    });
    await seedRole("realm:viewer-bundle", {
      role: "viewer-bundle",
      composite: true,
      compositeRoles: ["realm:app-viewer"],
    });
    await seedRole("realm:ops-bundle", {
      role: "ops-bundle",
      composite: true,
      compositeRoles: ["realm:app-viewer", "realm:ops"],
    });
    await seedEntitlement({
      code: "viewer",
      object: "/viewer",
      realmRoles: ["app-viewer", "ops"],
      clientRoles: [{ client: "sample-app", role: "reader" }],
      reconcileMode: "enforce",
    });
    await seedAccount({
      externalId: "kc-ida",
      login: "ida",
      personId: await seedPerson("ida"),
      directRoles: ["realm:app-viewer", "client:sample-app:reader"],
    });
    await seedAccount({
      externalId: "kc-jon",
      login: "jon",
      personId: await seedPerson("jon"),
      directRoles: ["realm:nested-bundle"],
    });
    await seedAccount({
      externalId: "kc-lee",
      login: "lee",
      personId: await seedPerson("lee"),
      directRoles: ["realm:viewer-bundle"],
    });
    const kayAccountId = await seedAccount({
      externalId: "kc-kay",
      login: "kay",
      personId: await seedPerson("kay"),
      directRoles: ["realm:ops-bundle"],
    });

    const first = await run({ ceiling: "enforce" });
    expect({ ...first }).toMatchObject({
      status: "done",
      directRoleFound: 1,
      newDirectRoleFound: 1,
      enforced: 1,
    });
    const second = await run({ ceiling: "enforce" });
    expect({ ...second }).toMatchObject({
      status: "done",
      directRoleFound: 1,
      newDirectRoleFound: 0,
      enforced: 0,
    });

    const rows = await directRoleDriftRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      external_account_id: kayAccountId,
      resolved_at: null,
      details: {
        directRoles: ["realm:ops-bundle"],
        catalogRoles: ["realm:ops"],
        viaComposite: [{ directRole: "realm:ops-bundle", catalogRoles: ["realm:ops"] }],
      },
    });
    expect(await resolveDriftTasks()).toHaveLength(1);
  });

  it("detects active catalog roles identical to or nested inside default-roles-<realm>", async () => {
    await seedRole("realm:default-roles-main", {
      scope: "realm",
      role: "default-roles-main",
      isDefaultRole: true,
      composite: true,
      compositeRoles: ["realm:offline_access", "realm:nested-bundle"],
    });
    await seedRole("realm:nested-bundle", {
      scope: "realm",
      role: "nested-bundle",
      composite: true,
      compositeRoles: ["client:sample-app:reader", "realm:retired-role"],
    });
    await seedEntitlement({
      code: "viewer",
      object: "/viewer",
      realmRoles: ["default-roles-main", "app-viewer"],
      clientRoles: [{ client: "sample-app", role: "reader" }],
    });
    await seedEntitlement({
      code: "retired-ent",
      object: "/retired",
      realmRoles: ["retired-role"],
      retiredAt: snapshotAt,
    });

    const detected = await detectDefaultRoleCatalogRolesBySystem(tdb.appDb, [systemId]);
    expect(detected.get(systemId)).toEqual([
      "client:sample-app:reader",
      "realm:default-roles-main",
    ]);
  });
});
