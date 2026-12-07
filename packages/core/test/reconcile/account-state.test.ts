import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { createApiBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { getConnectorSchema } from "../../src/connector-schemas";
import { createOutbox } from "../../src/outbox";
import { type ReconcileNotifierEvent, runSystemReconcile } from "../../src/reconcile";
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
});
