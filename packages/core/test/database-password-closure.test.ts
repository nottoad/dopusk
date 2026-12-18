import { afterAll, beforeAll, expect, test } from "bun:test";
import { loadConfig } from "@dopusk/config";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { closePasswordOrdersForOtherMethods } from "../src/database-password/close";
import { issueDatabasePassword } from "../src/database-password/issue";
import { pickupDatabasePassword } from "../src/database-password/pickup";
import { setExternalAccountPerson } from "../src/external-accounts/set-person";
import { transitionExpiredGrant } from "../src/grants/expiry";
import { setDirectTerms } from "../src/grants/sources";
import { createOutboxRegistry } from "../src/outbox";
import { mergePersons } from "../src/people/merge";

type KemSubtle = SubtleCrypto & {
  generateKey(
    algorithm: "ML-KEM-768",
    extractable: false,
    usages: ["decapsulateBits"],
  ): Promise<CryptoKeyPair>;
  exportKey(format: "raw-public", key: CryptoKey): Promise<ArrayBuffer>;
};

let database: TestDatabase;
const clock = new ManualClock("2026-01-02T00:00:00Z");
beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(async () => {
  await database?.stop();
});

async function fixture(label: string, expiresAt: Date | null, issued = true) {
  const db = database.appDb;
  const person = await db
    .insertInto("person")
    .values({ login: `user-${label}`, full_name: "User" })
    .returningAll()
    .executeTakeFirstOrThrow();
  const system = await db
    .insertInto("target_system")
    .values({ code: `db-${label}`, name: "Database", connector_type: "postgres", mark: 0 })
    .returningAll()
    .executeTakeFirstOrThrow();
  const entitlement = await db
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "read",
      name: "Read",
      external_ref: JSON.stringify({ object: "app_ro" }),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const account = await db
    .insertInto("external_account")
    .values({ system_id: system.id, person_id: person.id, external_id: `account-${label}` })
    .returning("id")
    .executeTakeFirstOrThrow();
  const grant = await db
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: entitlement.id,
      origin: "import",
      status: "active",
      valid_from: new Date(clock.now().getTime() - 172_800_000),
      expires_at: expiresAt,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  await db
    .insertInto("yandex_mdb_password_state")
    .values({
      external_account_id: account.id,
      cluster_id: `cluster-${label}`,
      name: `account-${label}`,
      role_oid: 12345,
      access_period: 4,
    })
    .execute();
  const task = await db
    .insertInto("outbox_task")
    .values({
      operation: "issue_database_password",
      grant_id: grant.id,
      requested_by: person.id,
      idempotency_key: `task-${label}`,
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const order = await db
    .insertInto("database_password_order")
    .values({
      external_account_id: account.id,
      person_id: person.id,
      grant_id: grant.id,
      task_id: task.id,
      access_period: 4,
      ordered_at: clock.now(),
      issued_at: issued ? clock.now() : null,
      reason: "password_first",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  if (issued)
    await db
      .insertInto("database_password_pickup")
      .values({
        order_id: order.id,
        owner_person_id: person.id,
        sealed: Buffer.alloc(1150, 3),
        expires_at: new Date(clock.now().getTime() + 60_000),
      })
      .execute();
  return { person, system, entitlement, account, grant, task, order };
}

async function closed(id: string): Promise<Date | null> {
  return (
    await database.appDb
      .selectFrom("database_password_order")
      .select("closed_at")
      .where("id", "=", id)
      .executeTakeFirstOrThrow()
  ).closed_at;
}

function passwordSystems(code: string) {
  return loadConfig(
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
              auth: { provider: "yandex_mdb", clusterId: "cluster1", method: "password" },
            },
          },
        ],
      }),
    },
  ).systems;
}

async function expectClosedPickup(row: Awaited<ReturnType<typeof fixture>>) {
  await expect(
    pickupDatabasePassword(
      database.appDb,
      {
        kind: "user",
        userId: row.person.login,
        personId: Number(row.person.id),
        login: row.person.login,
        role: "user",
      },
      Number(row.order.id),
      { systems: passwordSystems(row.system.code), clock },
    ),
  ).rejects.toMatchObject({ code: "not_found" });
}

test("changing terms closes an expired order but keeps a still-effective order open", async () => {
  const old = await fixture("old", new Date(clock.now().getTime() - 1000));
  const active = await fixture("active", new Date(clock.now().getTime() + 60_000));
  const extended = new Date(clock.now().getTime() + 120_000);
  await database.appDb
    .transaction()
    .execute((trx) => setDirectTerms(trx, old.grant.id, { expiresAt: extended }, clock.now()));
  await database.appDb
    .transaction()
    .execute((trx) => setDirectTerms(trx, active.grant.id, { expiresAt: extended }, clock.now()));
  expect(await closed(old.order.id)).toEqual(clock.now());
  expect(await closed(active.order.id)).toBeNull();
  await expectClosedPickup(old);
});

async function expectClosedOrder(row: Awaited<ReturnType<typeof fixture>>) {
  const db = database.appDb;
  const subtle = crypto.subtle as KemSubtle;
  const mlKem = await subtle.generateKey("ML-KEM-768", false, ["decapsulateBits"]);
  const x25519 = await crypto.subtle.generateKey("X25519", false, ["deriveBits"]);
  const recipientKey = Buffer.concat([
    new Uint8Array(await subtle.exportKey("raw-public", mlKem.publicKey)),
    new Uint8Array(await subtle.exportKey("raw", x25519.publicKey)),
  ]).toString("base64url");
  await db
    .updateTable("person")
    .set({ email: `${row.person.login}@example.com` })
    .where("id", "=", row.person.id)
    .execute();
  const task = await db
    .updateTable("outbox_task")
    .set({ payload: JSON.stringify({ recipientKey }) })
    .where("id", "=", row.task.id)
    .returningAll()
    .executeTakeFirstOrThrow();
  const pickups = () =>
    db
      .selectFrom("database_password_pickup")
      .select("order_id")
      .where("order_id", "=", row.order.id)
      .execute();
  const stored = await pickups();
  let writes = 0;
  const handler = createOutboxRegistry()
    .register("issue_database_password", {
      execute: (input, ctx) =>
        issueDatabasePassword(input, ctx, {
          systems: passwordSystems(row.system.code),
          emailEnabled: true,
          write: async ({ beforeWrite }) => {
            const refusal = await beforeWrite();
            if (refusal) return { refused: refusal };
            writes += 1;
            return { password: "FixturePassword0123456789abcdefgh", writeKey: "fixture-write" };
          },
          notifyIssued: async () => 1,
        }),
    })
    .getInternal("issue_database_password");
  if (!handler) throw new Error("Missing issue_database_password handler");
  await expect(
    handler.execute(task, {
      db,
      clock,
      signal: new AbortController().signal,
      attempt: 1,
      retryCount: 0,
      retryLimit: 2,
    }),
  ).rejects.toMatchObject({ kind: "permanent", code: "grant_not_active" });
  expect(writes).toBe(0);
  expect(await pickups()).toEqual(stored);
  await expectClosedPickup(row);
}

test("unlinking and linking the account closes its order and preserves its access period", async () => {
  for (const issued of [true, false]) {
    const row = await fixture(issued ? "relink" : "relink-queued", null, issued);
    await database.appDb
      .transaction()
      .execute((trx) => setExternalAccountPerson(trx, row.account.id, null, clock.now()));
    await database.appDb
      .transaction()
      .execute((trx) => setExternalAccountPerson(trx, row.account.id, row.person.id, clock.now()));
    expect(await closed(row.order.id)).toEqual(clock.now());
    const state = await database.appDb
      .selectFrom("yandex_mdb_password_state")
      .select(["role_oid", "access_period"])
      .where("external_account_id", "=", row.account.id)
      .executeTakeFirstOrThrow();
    expect(state).toEqual({ role_oid: null, access_period: "4" });
    await database.appDb
      .updateTable("yandex_mdb_password_state")
      .set({ role_oid: 12345 })
      .where("external_account_id", "=", row.account.id)
      .execute();
    await expectClosedOrder(row);
  }
});

for (const mode of ["enforce", "observe", "off"] as const) {
  test(`expiry in ${mode} records closure before external work`, async () => {
    const row = await fixture(`expiry-${mode}`, new Date(clock.now().getTime() - 1000));
    const status = await database.appDb.transaction().execute((trx) =>
      transitionExpiredGrant(
        trx,
        {
          grant: row.grant,
          person: row.person,
          entitlement: {
            ...row.entitlement,
            system_code: row.system.code,
            system_name: row.system.name,
          },
        },
        mode,
        { now: clock.now(), clock },
      ),
    );
    expect(status).toBe(mode === "enforce" ? "revoking" : "revoked");
    expect(await closed(row.order.id)).toEqual(clock.now());
  });
}

test("startup closes orders when the system no longer uses passwords and never reopens them", async () => {
  const row = await fixture("method", null);
  const config = (method: "iam" | "password") =>
    loadConfig(
      { DOPUSK_ENV: "test" },
      {
        yaml: JSON.stringify({
          app: { baseUrl: "https://dopusk.example.com" },
          auth: {
            identitySystem: row.system.code,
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
              code: row.system.code,
              name: "Database",
              type: "postgres",
              connection: {
                accounts: "jit",
                roles: ["app_ro"],
                auth: { provider: "yandex_mdb", clusterId: "cluster1", method },
              },
            },
          ],
        }),
      },
    );
  await closePasswordOrdersForOtherMethods(database.appDb, config("iam").systems, clock);
  expect(await closed(row.order.id)).toEqual(clock.now());
  await closePasswordOrdersForOtherMethods(database.appDb, config("password").systems, clock);
  expect(await closed(row.order.id)).toEqual(clock.now());
  await expectClosedPickup(row);
});

test("merge is blocked by the password task and closes the source order after it finishes", async () => {
  const row = await fixture("merge", null);
  const db = database.appDb;
  const kept = await db
    .insertInto("person")
    .values({ login: "merge-kept", full_name: "Kept" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const adminRow = await db
    .insertInto("person")
    .values({ login: "merge-admin", full_name: "Admin" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const admin = {
    kind: "user" as const,
    userId: "admin",
    personId: Number(adminRow.id),
    login: "merge-admin",
    role: "admin" as const,
  };
  const options = { clock, connectorSchemas: {}, signInSystems: ["idp"] };
  const merge = () => mergePersons(db, admin, Number(kept.id), Number(row.person.id), options);
  await expect(merge()).rejects.toMatchObject({
    code: "conflict",
    details: { reason: "merge_blocked" },
  });
  expect(await closed(row.order.id)).toBeNull();
  await db
    .updateTable("outbox_task")
    .set({ status: "done" })
    .where("grant_id", "=", row.grant.id)
    .execute();
  await merge();
  expect(await closed(row.order.id)).toEqual(clock.now());
  expect(
    await db
      .selectFrom("database_password_pickup")
      .select("order_id")
      .where("order_id", "=", row.order.id)
      .executeTakeFirst(),
  ).toBeUndefined();
});

test("merging an offboarded source removes its remaining sealed pickup", async () => {
  const row = await fixture("disabled-merge", null);
  const db = database.appDb;
  const kept = await db
    .insertInto("person")
    .values({ login: "disabled-merge-kept", full_name: "Kept" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const adminRow = await db
    .insertInto("person")
    .values({ login: "disabled-merge-admin", full_name: "Admin" })
    .returning("id")
    .executeTakeFirstOrThrow();
  await db
    .updateTable("outbox_task")
    .set({ status: "done" })
    .where("grant_id", "=", row.grant.id)
    .execute();
  await db
    .updateTable("database_password_order")
    .set({ closed_at: clock.now() })
    .where("id", "=", row.order.id)
    .execute();
  await db
    .updateTable("access_grant")
    .set({ status: "revoked", revoked_at: clock.now(), revoke_reason: "offboarding" })
    .where("id", "=", row.grant.id)
    .execute();
  await db
    .updateTable("person")
    .set({ status: "disabled", disabled_at: clock.now() })
    .where("id", "=", row.person.id)
    .execute();
  await mergePersons(
    db,
    {
      kind: "user",
      userId: "admin",
      personId: Number(adminRow.id),
      login: "disabled-merge-admin",
      role: "admin",
    },
    Number(kept.id),
    Number(row.person.id),
    { clock, connectorSchemas: {}, signInSystems: ["idp"] },
  );
  expect(
    await db
      .selectFrom("database_password_pickup")
      .select("order_id")
      .where("order_id", "=", row.order.id)
      .executeTakeFirst(),
  ).toBeUndefined();
  expect(
    await db
      .selectFrom("external_account")
      .select("person_id")
      .where("id", "=", row.account.id)
      .executeTakeFirstOrThrow(),
  ).toEqual({ person_id: row.person.id });
});
