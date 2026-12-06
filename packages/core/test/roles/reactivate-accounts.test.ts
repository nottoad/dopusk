import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { ConnectorSchemaMap } from "@dopusk/connector-kit";
import { FAKE_CONNECTOR_SCHEMA } from "@dopusk/connector-kit/testing";
import {
  createApiBoss,
  type DopuskDatabase,
  grantAppRolePrivileges,
  migratePgBoss,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import {
  type Actor,
  cliReactivatePerson,
  createOutbox,
  type OutboxService,
  reactivatePerson,
} from "../../src/index";

describe("person reactivation enables the accounts dopusk disabled", () => {
  let tdb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  let outbox: OutboxService;
  const clock = new ManualClock("2026-12-01T10:00:00.000Z");

  let enableableSystemIds: string[];
  let plainSystemId: string;
  let unconfiguredSystemId: string;
  let adminActor: Actor;
  let adminPersonId: string;

  const plainSchema = {
    ...FAKE_CONNECTOR_SCHEMA,
    type: "tailscale",
    capabilities: ["ensureAccount", "disableAccount"],
  } as const;
  const connectorSchemas: ConnectorSchemaMap = {
    "kc-enable": {
      ...FAKE_CONNECTOR_SCHEMA,
      type: "keycloak",
      capabilities: ["ensureAccount", "disableAccount", "enableAccount"],
    },
    "gl-enable": {
      ...FAKE_CONNECTOR_SCHEMA,
      type: "gitlab",
      capabilities: ["ensureAccount", "disableAccount", "enableAccount"],
    },
    "vpn-plain": plainSchema,
  };

  async function insertSystem(code: string, type: string, mark: number): Promise<string> {
    const row = await tdb.ownerDb
      .insertInto("target_system")
      .values({ code, name: code, connector_type: type, mark })
      .returning("id")
      .executeTakeFirstOrThrow();
    return row.id;
  }

  // An offboarded person whose accounts in every system were disabled by dopusk.
  async function seedOffboarded(login: string): Promise<string> {
    const person = await db
      .insertInto("person")
      .values({
        login,
        full_name: login,
        email: `${login}@example.com`,
        kind: "employee",
        status: "disabled",
        disabled_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    for (const systemId of [...enableableSystemIds, plainSystemId, unconfiguredSystemId]) {
      await db
        .insertInto("external_account")
        .values({
          system_id: systemId,
          external_id: `${login}-${systemId}`,
          login,
          person_id: person.id,
          created_by_dopusk: true,
          disabled_at: clock.now(),
        })
        .execute();
    }
    return person.id;
  }

  async function enableTasks(personId: string) {
    return tdb.ownerDb
      .selectFrom("outbox_task")
      .select(["system_id", "status", "requested_by"])
      .where("operation", "=", "enable_account")
      .where("person_id", "=", personId)
      .orderBy("system_id", "asc")
      .execute();
  }

  async function disabledAtBySystem(personId: string): Promise<Map<string, Date | null>> {
    const rows = await db
      .selectFrom("external_account")
      .select(["system_id", "disabled_at"])
      .where("person_id", "=", personId)
      .execute();
    return new Map(rows.map((row) => [row.system_id, row.disabled_at]));
  }

  beforeAll(async () => {
    tdb = await createTestDatabase();
    db = tdb.appDb;
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    boss = createApiBoss(tdb.url);
    await boss.start();
    outbox = createOutbox({ boss });

    enableableSystemIds = [
      await insertSystem("kc-enable", "keycloak", 1),
      await insertSystem("gl-enable", "gitlab", 2),
    ];
    plainSystemId = await insertSystem("vpn-plain", "tailscale", 3);
    unconfiguredSystemId = await insertSystem("gone-from-config", "keycloak", 4);

    const admin = await db
      .insertInto("person")
      .values({
        login: "reactivate.admin",
        full_name: "Reactivate Admin",
        email: "reactivate.admin@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    adminPersonId = admin.id;
    adminActor = {
      kind: "user",
      userId: "reactivate-admin-user",
      personId: Number(admin.id),
      login: "reactivate.admin",
      role: "admin",
    };
  }, 120_000);

  afterAll(async () => {
    await boss?.stop();
    await tdb?.stop();
  }, 60_000);

  it("queues enable_account for each account the connector can enable and clears the rest at once (CLI)", async () => {
    const personId = await seedOffboarded("cli.returning");

    const result = await cliReactivatePerson(db, {
      login: "cli.returning",
      clock,
      outbox,
      connectorSchemas,
    });
    expect(result.accountsReenabled).toBe(4);

    const tasks = await enableTasks(personId);
    expect(tasks.map((task) => task.system_id).sort()).toEqual([...enableableSystemIds].sort());
    expect(tasks.every((task) => task.status === "queued" && task.requested_by === null)).toBe(
      true,
    );

    // The account stays marked disabled until the task succeeds; no task, no mark.
    const disabledAt = await disabledAtBySystem(personId);
    expect(disabledAt.get(enableableSystemIds[0] ?? "")).not.toBeNull();
    expect(disabledAt.get(enableableSystemIds[1] ?? "")).not.toBeNull();
    expect(disabledAt.get(plainSystemId)).toBeNull();
    expect(disabledAt.get(unconfiguredSystemId)).toBeNull();
  });

  it("queues the same tasks for the panel and records the admin as requester", async () => {
    const personId = await seedOffboarded("panel.returning");

    await reactivatePerson(db, adminActor, Number(personId), {
      clock,
      outbox,
      connectorSchemas,
    });

    const tasks = await enableTasks(personId);
    expect(tasks.map((task) => task.system_id).sort()).toEqual([...enableableSystemIds].sort());
    expect(tasks.every((task) => task.requested_by === adminPersonId)).toBe(true);
  });

  it("queues nothing when no connector can enable accounts", async () => {
    const personId = await seedOffboarded("plain.returning");

    await cliReactivatePerson(db, {
      login: "plain.returning",
      clock,
      outbox,
      connectorSchemas: { "vpn-plain": plainSchema },
    });

    expect(await enableTasks(personId)).toEqual([]);
    const disabledAt = await disabledAtBySystem(personId);
    expect([...disabledAt.values()].every((value) => value === null)).toBe(true);
  });

  it("rolls the tasks back together with the status change", async () => {
    const personId = await seedOffboarded("rollback.returning");

    await expect(
      cliReactivatePerson(db, {
        login: "rollback.returning",
        clock,
        outbox,
        connectorSchemas,
        notify: async () => {
          throw new Error("notify failed");
        },
      }),
    ).rejects.toThrow("notify failed");

    const person = await db
      .selectFrom("person")
      .select(["status"])
      .where("id", "=", personId)
      .executeTakeFirstOrThrow();
    expect(person.status).toBe("disabled");
    expect(await enableTasks(personId)).toEqual([]);
  });
});
