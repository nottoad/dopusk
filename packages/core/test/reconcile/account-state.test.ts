import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { createApiBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { AUDIT_ACTION, AUDIT_OBJECT_TYPE } from "../../src/audit";
import { getConnectorSchema } from "../../src/connector-schemas";
import { createOutbox, outboxIdempotencyKey } from "../../src/outbox";
import {
  loadActiveAdminProtection,
  matchesAccountIdentifierSet,
  normalizeAccountIdentifiers,
  type ReconcileNotifierEvent,
  runSystemReconcile,
} from "../../src/reconcile";
import type { ReconcileRunOptions } from "../../src/reconcile/run";

describe("account state drift observation", () => {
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
          code: `account-state-${fixtureNumber}`,
          name: "Account State System",
          connector_type: "keycloak",
          mark: 0,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    notifications.length = 0;
  });

  async function seedPerson(
    login: string,
    status: "active" | "disabled" = "active",
    email = `${login}@example.com`,
  ): Promise<string> {
    return (
      await tdb.ownerDb
        .insertInto("person")
        .values({
          login,
          full_name: login,
          email,
          status,
          disabled_at: status === "disabled" ? snapshotAt : null,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
  }

  async function seedLinkedAccount(input: {
    externalId: string;
    login: string;
    personId: string | null;
    disabledAt?: Date | null;
    snapshotAttrs?: Record<string, unknown>;
    includeSnapshot?: boolean;
  }): Promise<string> {
    const account = await tdb.ownerDb
      .insertInto("external_account")
      .values({
        system_id: systemId,
        external_id: input.externalId,
        login: input.login,
        person_id: input.personId,
        disabled_at: input.disabledAt ?? null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    if (input.includeSnapshot !== false) {
      await tdb.ownerDb
        .insertInto("external_object")
        .values({
          system_id: systemId,
          kind: "account",
          external_id: input.externalId,
          name: input.login,
          attrs: JSON.stringify(input.snapshotAttrs ?? {}),
          seen_at: snapshotAt,
        })
        .execute();
    }

    return account.id;
  }

  async function run(
    extraOptions: Partial<ReconcileRunOptions> & {
      protectedAccounts?: readonly string[];
      snapshotTime?: Date;
    } = {},
  ) {
    const { snapshotTime, ...rest } = extraOptions;
    const options: ReconcileRunOptions & { protectedAccounts?: readonly string[] } = {
      clock,
      ceiling: "observe",
      accountDirectory: "external",
      schema: getConnectorSchema("keycloak"),
      snapshotAt: snapshotTime ?? snapshotAt,
      outbox: createOutbox({ boss }),
      notify: async (_trx, event) => notifications.push(event),
      ...rest,
    };
    return runSystemReconcile(tdb.appDb, systemId, options);
  }

  async function accountDriftRows() {
    return tdb.appDb
      .selectFrom("drift_event")
      .innerJoin("external_account", "external_account.id", "drift_event.external_account_id")
      .selectAll("drift_event")
      .where("external_account.system_id", "=", systemId)
      .where("drift_event.kind", "=", "account")
      .orderBy("drift_event.id")
      .execute();
  }

  it("opens one account drift row for an active person disabled externally, deduplicates repeats, and notifies once", async () => {
    const personId = await seedPerson("alice.disabled", "active");
    const accountId = await seedLinkedAccount({
      externalId: "kc-alice",
      login: "alice.disabled",
      personId,
      snapshotAttrs: { email: "alice.disabled@example.com", enabled: false },
    });

    const first = await run();
    expect(first.status).toBe("done");
    expect({ ...first }).toMatchObject({
      status: "done",
      accountFound: 1,
      newAccountFound: 1,
    });

    const rows = await accountDriftRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      entitlement_id: null,
      kind: "account",
      external_account_id: accountId,
      grant_id: null,
      resolved_at: null,
      resolution: null,
      details: { accountState: { actualEnabled: false, expectedEnabled: true } },
    });
    expect(notifications).toHaveLength(1);
    expect({ ...notifications[0]?.payload }).toMatchObject({
      extraCount: 0,
      missingCount: 0,
      objectCount: 0,
      accountCount: 1,
    });

    const second = await run();
    expect({ ...second }).toMatchObject({
      status: "done",
      accountFound: 1,
      newAccountFound: 0,
    });
    expect(await accountDriftRows()).toEqual(rows);
    expect(notifications).toHaveLength(1);
  });

  it("opens one account drift row when a disabled person is enabled externally", async () => {
    const personId = await seedPerson("bob.offboarded", "disabled");
    const accountId = await seedLinkedAccount({
      externalId: "kc-bob",
      login: "bob.offboarded",
      personId,
      disabledAt: new Date("2026-10-01T09:00:00.000Z"),
      snapshotAttrs: { email: "bob.offboarded@example.com", enabled: true },
    });

    const result = await run();
    expect({ ...result }).toMatchObject({
      status: "done",
      accountFound: 1,
      newAccountFound: 1,
    });
    const rows = await accountDriftRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      entitlement_id: null,
      kind: "account",
      external_account_id: accountId,
      grant_id: null,
      details: { accountState: { actualEnabled: true, expectedEnabled: false } },
    });
    expect(notifications).toHaveLength(1);
    expect({ ...notifications[0]?.payload }).toMatchObject({ accountCount: 1 });
  });

  it("closes an open account drift row as disappeared once states match", async () => {
    const personId = await seedPerson("carol.recovered", "active");
    await seedLinkedAccount({
      externalId: "kc-carol",
      login: "carol.recovered",
      personId,
      snapshotAttrs: { email: "carol.recovered@example.com", enabled: false },
    });

    await run();
    const opened = await accountDriftRows();
    expect(opened).toHaveLength(1);

    await tdb.ownerDb
      .updateTable("external_object")
      .set({
        attrs: JSON.stringify({ email: "carol.recovered@example.com", enabled: true }),
        seen_at: new Date("2026-10-01T10:10:00.000Z"),
      })
      .where("system_id", "=", systemId)
      .where("external_id", "=", "kc-carol")
      .execute();

    clock.advanceBy(10 * 60_000);
    const second = await run({ snapshotTime: new Date("2026-10-01T10:10:00.000Z") });
    expect({ ...second }).toMatchObject({
      status: "done",
      accountFound: 0,
      newAccountFound: 0,
    });
    expect(await accountDriftRows()).toMatchObject([
      {
        id: opened[0]?.id,
        resolution: "disappeared",
        resolved_at: clock.now(),
      },
    ]);
    expect(notifications).toHaveLength(1);
  });

  it("creates no row when the system ceiling is off", async () => {
    const personId = await seedPerson("off.person", "active");
    await seedLinkedAccount({
      externalId: "kc-off",
      login: "off.person",
      personId,
      snapshotAttrs: { enabled: false },
    });

    const result = await run({ ceiling: "off" });
    expect(result).toEqual({ status: "skipped", reason: "ceiling_off" });
    expect(await accountDriftRows()).toEqual([]);
  });

  it("creates no row when the account is unlinked", async () => {
    await seedLinkedAccount({
      externalId: "kc-unlinked",
      login: "unlinked.user",
      personId: null,
      snapshotAttrs: { enabled: false },
    });

    const result = await run();
    expect({ ...result }).toMatchObject({ status: "done", accountFound: 0 });
    expect(await accountDriftRows()).toEqual([]);
  });

  it("creates no row for protected accounts or active admins", async () => {
    const protectedPersonId = await seedPerson("prot.person", "active");
    await seedLinkedAccount({
      externalId: "kc-prot",
      login: "prot.person",
      personId: protectedPersonId,
      snapshotAttrs: { email: "prot.person@example.com", enabled: false },
    });

    const adminPersonId = await seedPerson("active.admin", "active");
    await tdb.ownerDb
      .insertInto("auth_user")
      .values({
        id: `admin-${fixtureNumber}`,
        person_id: adminPersonId,
        name: "Active Admin",
        email: "active.admin@example.com",
        locale: "en",
        role: "admin",
      })
      .execute();
    await seedLinkedAccount({
      externalId: "kc-admin",
      login: "active.admin",
      personId: adminPersonId,
      snapshotAttrs: { email: "active.admin@example.com", enabled: false },
    });

    const result = await run({ protectedAccounts: ["prot.person"] });
    expect({ ...result }).toMatchObject({ status: "done", accountFound: 0 });
    expect(await accountDriftRows()).toEqual([]);
  });

  it("creates no row for bot, token, or import-excluded accounts", async () => {
    const botPersonId = await seedPerson("bot.person", "active");
    await seedLinkedAccount({
      externalId: "kc-bot",
      login: "bot.person",
      personId: botPersonId,
      snapshotAttrs: { bot: true, enabled: false },
    });

    const tokenPersonId = await seedPerson("token.person", "active");
    await seedLinkedAccount({
      externalId: "kc-token",
      login: "token.person",
      personId: tokenPersonId,
      snapshotAttrs: { tokenAccount: true, enabled: false },
    });

    const excludedPersonId = await seedPerson("excluded.person", "active");
    await seedLinkedAccount({
      externalId: "kc-excluded",
      login: "excluded.person",
      personId: excludedPersonId,
      snapshotAttrs: { enabled: false },
    });

    const result = await run({ excludedAccounts: ["excluded.person"] });
    expect({ ...result }).toMatchObject({ status: "done", accountFound: 0 });
    expect(await accountDriftRows()).toEqual([]);
  });

  it("creates no row when enable_account or disable_account is already queued", async () => {
    const enablePersonId = await seedPerson("queued.enable", "active");
    await seedLinkedAccount({
      externalId: "kc-q-enable",
      login: "queued.enable",
      personId: enablePersonId,
      snapshotAttrs: { enabled: false },
    });
    const disablePersonId = await seedPerson("queued.disable", "disabled");
    await seedLinkedAccount({
      externalId: "kc-q-disable",
      login: "queued.disable",
      personId: disablePersonId,
      disabledAt: new Date("2026-10-01T09:00:00.000Z"),
      snapshotAttrs: { enabled: true },
    });

    await tdb.ownerDb
      .insertInto("outbox_task")
      .values([
        {
          operation: "enable_account",
          person_id: enablePersonId,
          system_id: systemId,
          status: "queued",
          idempotency_key: `enable_account:${enablePersonId}:${systemId}`,
        },
        {
          operation: "disable_account",
          person_id: disablePersonId,
          system_id: systemId,
          status: "queued",
          idempotency_key: `disable_account:${disablePersonId}:${systemId}`,
        },
      ])
      .execute();

    const result = await run();
    expect({ ...result }).toMatchObject({ status: "done", accountFound: 0 });
    expect(await accountDriftRows()).toEqual([]);
  });

  it("skips accounts with a task finished after snapshotAt, but opens drift when finished_at is at or before snapshotAt", async () => {
    const afterPersonId = await seedPerson("done.after.snapshot", "active");
    await seedLinkedAccount({
      externalId: "kc-done-after",
      login: "done.after.snapshot",
      personId: afterPersonId,
      snapshotAttrs: { enabled: false },
    });
    const beforePersonId = await seedPerson("done.before.snapshot", "active");
    const beforeAccountId = await seedLinkedAccount({
      externalId: "kc-done-before",
      login: "done.before.snapshot",
      personId: beforePersonId,
      snapshotAttrs: { enabled: false },
    });

    await tdb.ownerDb
      .insertInto("outbox_task")
      .values([
        {
          operation: "enable_account",
          person_id: afterPersonId,
          system_id: systemId,
          status: "done",
          finished_at: new Date("2026-10-01T10:01:00.000Z"),
          idempotency_key: `enable_account:${afterPersonId}:${systemId}:after`,
        },
        {
          operation: "enable_account",
          person_id: beforePersonId,
          system_id: systemId,
          status: "done",
          finished_at: snapshotAt,
          idempotency_key: `enable_account:${beforePersonId}:${systemId}:before`,
        },
      ])
      .execute();

    const result = await run();
    expect({ ...result }).toMatchObject({
      status: "done",
      accountFound: 1,
      newAccountFound: 1,
    });
    expect(await accountDriftRows()).toMatchObject([
      {
        external_account_id: beforeAccountId,
        resolved_at: null,
        details: { accountState: { actualEnabled: false, expectedEnabled: true } },
      },
    ]);
  });

  it("keeps an existing open account drift row untouched while an enable_account or disable_account task is in flight", async () => {
    const personId = await seedPerson("inflight.open", "active");
    const accountId = await seedLinkedAccount({
      externalId: "kc-inflight-open",
      login: "inflight.open",
      personId,
      snapshotAttrs: { email: "inflight.open@example.com", enabled: false },
    });

    const first = await run();
    expect({ ...first }).toMatchObject({ status: "done", accountFound: 1, newAccountFound: 1 });
    const opened = await accountDriftRows();
    expect(opened).toHaveLength(1);

    await tdb.ownerDb
      .insertInto("outbox_task")
      .values({
        operation: "enable_account",
        person_id: personId,
        system_id: systemId,
        status: "queued",
        idempotency_key: `enable_account:${personId}:${systemId}:drift:${opened[0]?.id}`,
      })
      .execute();

    clock.advanceBy(5 * 60_000);
    const second = await run({ snapshotTime: new Date("2026-10-01T10:05:00.000Z") });
    expect({ ...second }).toMatchObject({ status: "done", accountFound: 0, newAccountFound: 0 });
    expect(await accountDriftRows()).toMatchObject([
      {
        id: opened[0]?.id,
        external_account_id: accountId,
        resolved_at: null,
        resolution: null,
        details: { accountState: { actualEnabled: false, expectedEnabled: true } },
      },
    ]);
  });

  it("creates no row when the connector does not report enabled state", async () => {
    const pgPersonId = await seedPerson("pg.nologin", "active");
    await seedLinkedAccount({
      externalId: "pg-user",
      login: "pg.nologin",
      personId: pgPersonId,
      snapshotAttrs: { canLogin: false },
    });

    const pgResult = await run({
      schema: getConnectorSchema("postgres"),
      accountDirectory: "external",
    });
    expect({ ...pgResult }).toMatchObject({ status: "done", accountFound: 0 });
    expect(await accountDriftRows()).toEqual([]);

    const derivedPersonId = await seedPerson("derived.user", "active");
    await seedLinkedAccount({
      externalId: "derived-user",
      login: "derived.user",
      personId: derivedPersonId,
      snapshotAttrs: { enabled: false },
    });

    const derivedResult = await run({
      schema: getConnectorSchema("ssh-ca"),
      accountDirectory: "derived",
    });
    expect({ ...derivedResult }).toMatchObject({ status: "done", accountFound: 0 });
    expect(await accountDriftRows()).toEqual([]);
  });

  it("enqueues enable_account (A2) and disable_account (B2) with audit and enforced count under ceiling enforce, and deduplicates while queued", async () => {
    const activePersonId = await seedPerson("enforce.active.disabled", "active");
    const activeAccountId = await seedLinkedAccount({
      externalId: "kc-enf-a2",
      login: "enforce.active.disabled",
      personId: activePersonId,
      snapshotAttrs: { email: "enforce.active.disabled@example.com", enabled: false },
    });

    const disabledPersonId = await seedPerson("enforce.disabled.enabled", "disabled");
    const disabledAccountId = await seedLinkedAccount({
      externalId: "kc-enf-b2",
      login: "enforce.disabled.enabled",
      personId: disabledPersonId,
      disabledAt: new Date("2026-10-01T09:00:00.000Z"),
      snapshotAttrs: { email: "enforce.disabled.enabled@example.com", enabled: true },
    });

    const first = await run({ ceiling: "enforce" });
    expect({ ...first }).toMatchObject({
      status: "done",
      accountFound: 2,
      newAccountFound: 2,
      enforced: 2,
    });

    const drifts = await accountDriftRows();
    expect(drifts).toHaveLength(2);
    const a2Drift = drifts.find((row) => row.external_account_id === activeAccountId);
    const b2Drift = drifts.find((row) => row.external_account_id === disabledAccountId);
    if (!a2Drift || !b2Drift) {
      throw new Error("Expected both A2 and B2 account drift rows");
    }

    const tasks = await tdb.appDb
      .selectFrom("outbox_task")
      .selectAll()
      .where("system_id", "=", systemId)
      .where("operation", "in", ["enable_account", "disable_account"])
      .orderBy("id")
      .execute();
    expect(tasks).toHaveLength(2);
    const enableTask = tasks.find((task) => task.operation === "enable_account");
    const disableTask = tasks.find((task) => task.operation === "disable_account");
    expect(enableTask).toMatchObject({
      person_id: activePersonId,
      system_id: systemId,
      requested_by: null,
      idempotency_key: outboxIdempotencyKey.enableAccount(activePersonId, systemId, a2Drift.id),
      payload: { driftEventId: Number(a2Drift.id) },
    });
    expect(disableTask).toMatchObject({
      person_id: disabledPersonId,
      system_id: systemId,
      requested_by: null,
      idempotency_key: outboxIdempotencyKey.disableAccount(disabledPersonId, systemId, b2Drift.id),
      payload: { driftEventId: Number(b2Drift.id) },
    });

    const runRow = await tdb.appDb
      .selectFrom("reconcile_run")
      .select(["enforced", "account_found"])
      .where("id", "=", first.status === "done" ? first.runId : "")
      .executeTakeFirstOrThrow();
    expect(runRow).toEqual({ enforced: 2, account_found: 2 });

    const auditRows = await tdb.appDb
      .selectFrom("audit_event")
      .select(["action", "object_type", "object_id", "details"])
      .where("action", "=", AUDIT_ACTION.DRIFT_ENFORCE_ENQUEUED)
      .where("object_type", "=", AUDIT_OBJECT_TYPE.DRIFT_EVENT)
      .where("object_id", "in", [a2Drift.id, b2Drift.id])
      .orderBy("id")
      .execute();
    expect(auditRows).toHaveLength(2);
    expect(auditRows.map((row) => row.details)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          mode: "automatic",
          operation: "enable_account",
          accountId: Number(activeAccountId),
          personId: Number(activePersonId),
        }),
        expect.objectContaining({
          mode: "automatic",
          operation: "disable_account",
          accountId: Number(disabledAccountId),
          personId: Number(disabledPersonId),
        }),
      ]),
    );

    // Repeat run while tasks are queued: zero new tasks enqueued.
    const second = await run({ ceiling: "enforce" });
    expect({ ...second }).toMatchObject({ status: "done", enforced: 0 });
    const tasksAfter = await tdb.appDb
      .selectFrom("outbox_task")
      .select("id")
      .where("system_id", "=", systemId)
      .where("operation", "in", ["enable_account", "disable_account"])
      .execute();
    expect(tasksAfter).toHaveLength(2);
  });

  it("enqueues zero account tasks under observe or when the connector lacks enable/disable capabilities", async () => {
    const activePersonId = await seedPerson("observe.active", "active");
    await seedLinkedAccount({
      externalId: "kc-obs-a2",
      login: "observe.active",
      personId: activePersonId,
      snapshotAttrs: { email: "observe.active@example.com", enabled: false },
    });
    const disabledPersonId = await seedPerson("observe.disabled", "disabled");
    await seedLinkedAccount({
      externalId: "kc-obs-b2",
      login: "observe.disabled",
      personId: disabledPersonId,
      disabledAt: new Date("2026-10-01T09:00:00.000Z"),
      snapshotAttrs: { email: "observe.disabled@example.com", enabled: true },
    });

    const observeResult = await run({ ceiling: "observe" });
    expect({ ...observeResult }).toMatchObject({
      status: "done",
      accountFound: 2,
      newAccountFound: 2,
      enforced: 0,
    });
    expect(
      await tdb.appDb
        .selectFrom("outbox_task")
        .select("id")
        .where("system_id", "=", systemId)
        .where("operation", "in", ["enable_account", "disable_account"])
        .execute(),
    ).toEqual([]);

    // Unsupported connector (Google Workspace cannot enable or disable accounts) even under enforce.
    const unsupportedResult = await run({
      ceiling: "enforce",
      schema: getConnectorSchema("google-workspace"),
    });
    expect({ ...unsupportedResult }).toMatchObject({
      status: "done",
      accountFound: 2,
      enforced: 0,
    });
    expect(
      await tdb.appDb
        .selectFrom("outbox_task")
        .select("id")
        .where("system_id", "=", systemId)
        .where("operation", "in", ["enable_account", "disable_account"])
        .execute(),
    ).toEqual([]);
  });

  it("suppresses automatic re-enqueue while last_error is set for unchanged observation and resumes when observation changes", async () => {
    const personId = await seedPerson("err.suppress", "active");
    await seedLinkedAccount({
      externalId: "kc-err-sup",
      login: "err.suppress",
      personId,
      snapshotAttrs: { email: "err.suppress@example.com", enabled: false },
    });

    // Open the drift row under observe, then simulate a permanent worker failure recording last_error.
    await run({ ceiling: "observe" });
    const [drift] = await accountDriftRows();
    if (!drift) {
      throw new Error("Expected open account drift row");
    }
    await tdb.ownerDb
      .updateTable("drift_event")
      .set({ last_error: "account_ldap_blocked" })
      .where("id", "=", drift.id)
      .execute();

    // Unchanged observation under enforce -> suppressed, zero tasks, last_error preserved.
    const suppressed = await run({ ceiling: "enforce" });
    expect({ ...suppressed }).toMatchObject({
      status: "done",
      accountFound: 1,
      enforced: 0,
    });
    const [afterSuppress] = await accountDriftRows();
    expect(afterSuppress?.last_error).toBe("account_ldap_blocked");
    expect(
      await tdb.appDb
        .selectFrom("outbox_task")
        .select("id")
        .where("system_id", "=", systemId)
        .where("operation", "in", ["enable_account", "disable_account"])
        .execute(),
    ).toEqual([]);

    // Observation changes (person disabled, snapshot now enabled: true) -> clears last_error and enqueues disable_account.
    await tdb.ownerDb
      .updateTable("person")
      .set({ status: "disabled", disabled_at: clock.now() })
      .where("id", "=", personId)
      .execute();
    await tdb.ownerDb
      .updateTable("external_object")
      .set({
        attrs: JSON.stringify({ email: "err.suppress@example.com", enabled: true }),
        seen_at: new Date("2026-10-01T10:15:00.000Z"),
      })
      .where("system_id", "=", systemId)
      .where("external_id", "=", "kc-err-sup")
      .execute();

    clock.advanceBy(15 * 60_000);
    const resumed = await run({
      ceiling: "enforce",
      snapshotTime: new Date("2026-10-01T10:15:00.000Z"),
    });
    expect({ ...resumed }).toMatchObject({
      status: "done",
      accountFound: 1,
      enforced: 1,
    });
    const [afterResume] = await accountDriftRows();
    expect(afterResume?.last_error).toBeNull();
    const tasks = await tdb.appDb
      .selectFrom("outbox_task")
      .select(["operation", "person_id", "payload"])
      .where("system_id", "=", systemId)
      .where("operation", "in", ["enable_account", "disable_account"])
      .execute();
    expect(tasks).toEqual([
      {
        operation: "disable_account",
        person_id: personId,
        payload: { driftEventId: Number(drift.id) },
      },
    ]);
  });

  it("matches NFD and composite Unicode admin emails uniformly in loadActiveAdminProtection, matchesAccountIdentifierSet, and drift observation", async () => {
    const joseAdminId = await seedPerson("jose.admin", "active", "jos\u00E9@example.com");
    const tomAdminId = await seedPerson("tom.admin", "active", "\u1E97om@example.com");
    await tdb.ownerDb
      .insertInto("auth_user")
      .values([
        {
          id: `admin-jose-${fixtureNumber}`,
          person_id: joseAdminId,
          name: "Jose Admin",
          email: "Jose\u0301@Example.COM",
          locale: "en",
          role: "admin",
        },
        {
          id: `admin-tom-${fixtureNumber}`,
          person_id: tomAdminId,
          name: "Tom Admin",
          email: "T\u0308om@Example.COM",
          locale: "en",
          role: "admin",
        },
      ])
      .execute();

    const protection = await loadActiveAdminProtection(tdb.appDb, clock.now());
    expect(protection.adminEmails.has("jos\u00E9@example.com")).toBe(true);
    expect(protection.adminEmails.has("\u1E97om@example.com")).toBe(true);

    expect(
      matchesAccountIdentifierSet(
        { external_id: "kc-other-1", login: "other.1" },
        "Jose\u0301@Example.COM",
        protection.adminEmails,
      ),
    ).toBe(true);
    expect(
      matchesAccountIdentifierSet(
        { external_id: "kc-other-2", login: "other.2" },
        "T\u0308om@Example.COM",
        protection.adminEmails,
      ),
    ).toBe(true);

    const nfdProtectedSet = normalizeAccountIdentifiers([
      "Jose\u0301@Example.COM",
      "T\u0308om@Example.COM",
    ]);
    expect(
      matchesAccountIdentifierSet(
        { external_id: "kc-other-3", login: "other.3" },
        "jos\u00E9@example.com",
        nfdProtectedSet,
      ),
    ).toBe(true);
    expect(
      matchesAccountIdentifierSet(
        { external_id: "kc-other-4", login: "other.4" },
        "\u1E97om@example.com",
        nfdProtectedSet,
      ),
    ).toBe(true);

    // An account with NFD email matching an active admin's canonical NFC email is protected from account drift.
    const holderId = await seedPerson("jose.holder", "active", "jose.holder@example.com");
    await seedLinkedAccount({
      externalId: "kc-jose-nfd",
      login: "jose.holder",
      personId: holderId,
      snapshotAttrs: { email: "Jose\u0301@Example.COM", enabled: false },
    });
    const result = await run();
    expect({ ...result }).toMatchObject({ status: "done", accountFound: 0 });
    expect(await accountDriftRows()).toEqual([]);
  });
});
