import { afterAll, beforeAll, expect, test } from "bun:test";
import { loadConfig } from "@dopusk/config";
import { type DatabasePasswordRefusedReason, grantsMineResponseSchema } from "@dopusk/contract";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { Actor } from "../src/actor";
import { requestDatabasePassword } from "../src/database-password/order";
import { listMyGrants } from "../src/grants/mine";

let database: TestDatabase;
beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(async () => {
  await database?.stop();
});

async function seedHolder(code: string) {
  const db = database.appDb;
  const clock = new ManualClock("2026-01-01T00:00:00Z");
  const person = await db
    .insertInto("person")
    .values({ login: `holder-${code}`, full_name: "Holder", status: "pending" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await db
    .insertInto("target_system")
    .values({ code, name: "Database", connector_type: "postgres", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const entitlement = await db
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "read",
      name: "Read",
      external_ref: JSON.stringify({ object: "app_ro" }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const grant = await db
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: entitlement.id,
      origin: "import",
      status: "active",
      valid_from: clock.now(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const config = loadConfig(
    { DOPUSK_ENV: "test" },
    {
      yaml: JSON.stringify({
        app: { baseUrl: "https://dopusk.example.com" },
        auth: {
          identitySystem: code,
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
        systems: [
          {
            code,
            name: "Database",
            type: "postgres",
            connection: {
              accounts: "jit",
              roles: ["app_ro"],
              auth: {
                provider: "yandex_mdb",
                clusterId: "cluster1",
                method: "password",
                reissue: "once",
              },
            },
          },
        ],
      }),
    },
  );
  const actor: Actor = {
    kind: "user",
    userId: code,
    personId: Number(person.id),
    login: `holder-${code}`,
    role: "user",
  };
  const readResponse = (emailEnabled: boolean) =>
    listMyGrants(db, actor, {}, { clock, systems: config.systems, emailEnabled });
  const readAuth = async (emailEnabled: boolean) =>
    grantsMineResponseSchema
      .parse(await readResponse(emailEnabled))
      .items.find((item) => item.id === Number(grant.id))?.databaseConnection?.auth;
  const order = (emailEnabled: boolean) =>
    requestDatabasePassword(
      db,
      actor,
      Number(grant.id),
      { recipientKey: Buffer.alloc(1216).toString("base64url") },
      {
        clock,
        systems: config.systems,
        emailEnabled,
        outbox: {
          enqueue: async () => {
            throw new Error("Unexpected enqueue");
          },
        },
      },
    );
  return { db, clock, person, system, grant, readResponse, readAuth, order };
}

test("the card names the refusal an order gets, and in the same priority", async () => {
  const { db, clock, person, system, grant, readAuth, order } = await seedHolder("ladder-db");
  const expectRefusal = async (reason: DatabasePasswordRefusedReason, emailEnabled: boolean) => {
    expect(await readAuth(emailEnabled)).toMatchObject({
      method: "password",
      canOrder: false,
      cannotOrderReason: reason,
    });
    await expect(order(emailEnabled)).rejects.toMatchObject({
      code: "conflict",
      details: { reason },
    });
  };

  // Every condition fails at first, and each step removes only the one named before it.
  await expectRefusal("account_missing", false);

  const account = await db
    .insertInto("external_account")
    .values({ system_id: system.id, person_id: person.id, external_id: "dopusk_holder" })
    .returning("id")
    .executeTakeFirstOrThrow();
  await expectRefusal("yandex_mdb_user_conflict", false);

  await db
    .insertInto("yandex_mdb_password_state")
    .values({
      external_account_id: account.id,
      cluster_id: "cluster1",
      name: "dopusk_holder",
      access_period: 1,
    })
    .execute();
  await expectRefusal("yandex_mdb_user_conflict", false);

  await db
    .updateTable("yandex_mdb_password_state")
    .set({ role_oid: 12345 })
    .where("external_account_id", "=", account.id)
    .execute();
  const addOrder = async (key: string, delivered: boolean) => {
    const task = await db
      .insertInto("outbox_task")
      .values({ operation: "issue_database_password", grant_id: grant.id, idempotency_key: key })
      .returning("id")
      .executeTakeFirstOrThrow();
    return db
      .insertInto("database_password_order")
      .values({
        external_account_id: account.id,
        person_id: person.id,
        grant_id: grant.id,
        task_id: task.id,
        access_period: 1,
        ordered_at: clock.now(),
        issued_at: delivered ? clock.now() : null,
        delivered_at: delivered ? clock.now() : null,
        reason: "password_first",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
  };
  const delivered = await addOrder("ladder-delivered", true);
  const open = await addOrder("ladder-open", false);
  await expectRefusal("grant_not_active", false);

  await db.updateTable("person").set({ status: "active" }).where("id", "=", person.id).execute();
  await expectRefusal("password_order_pending", false);

  await db
    .updateTable("database_password_order")
    .set({ closed_at: clock.now() })
    .where("id", "=", open.id)
    .execute();
  await expectRefusal("password_reissue_off", false);

  await db
    .updateTable("database_password_order")
    .set({ access_period: 0 })
    .where("id", "=", delivered.id)
    .execute();
  await expectRefusal("mail_not_configured", false);

  await expectRefusal("email_missing", true);

  await db
    .updateTable("person")
    .set({ email: "ladder@example.com" })
    .where("id", "=", person.id)
    .execute();
  const allowed = await readAuth(true);
  expect(allowed).toMatchObject({ canOrder: true });
  expect(allowed).not.toHaveProperty("cannotOrderReason");
});

test("the response schema requires a reason exactly when a password cannot be ordered", async () => {
  const { grant, readResponse } = await seedHolder("schema-db");
  const response = await readResponse(true);
  const withAuth = (patch: Record<string, unknown>, drop: string[] = []) => ({
    ...response,
    items: response.items.map((item) => {
      if (item.id !== Number(grant.id) || !item.databaseConnection) return item;
      const auth: Record<string, unknown> = { ...item.databaseConnection.auth, ...patch };
      for (const key of drop) delete auth[key];
      return { ...item, databaseConnection: { ...item.databaseConnection, auth } };
    }),
  });
  const accepts = (value: unknown) => grantsMineResponseSchema.safeParse(value).success;

  expect(accepts(response)).toBe(true);
  expect(accepts(withAuth({ canOrder: true }, ["cannotOrderReason"]))).toBe(true);
  expect(accepts(withAuth({ canOrder: false }, ["cannotOrderReason"]))).toBe(false);
  expect(accepts(withAuth({ canOrder: true, cannotOrderReason: "password_order_pending" }))).toBe(
    false,
  );
});
