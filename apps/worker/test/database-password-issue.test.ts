import { afterAll, beforeAll, expect, test } from "bun:test";
import { loadConfig } from "@dopusk/config";
import { openForRecipient, type SealedRecipient } from "@dopusk/connector-kit";
import type { PasswordIssuanceConnector } from "@dopusk/connector-postgres";
import { createPostgresConnectorSchema } from "@dopusk/connector-postgres/schema";
import {
  closePasswordOrdersForOtherMethods,
  createOutbox,
  createOutboxRegistry,
  expireGrants,
  offboardPerson,
  pickupDatabasePassword,
  revokeGrant,
} from "@dopusk/core";
import { createApiBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createNotifier } from "@dopusk/notify";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { registerDatabasePasswordHandler } from "../src/handlers/database-password";

type KemSubtle = SubtleCrypto & {
  generateKey(
    algorithm: "ML-KEM-768",
    extractable: false,
    usages: ["decapsulateBits"],
  ): Promise<CryptoKeyPair>;
  exportKey(format: "raw-public", key: CryptoKey): Promise<ArrayBuffer>;
};

async function recipient(): Promise<{ recipient: SealedRecipient; key: string }> {
  const subtle = crypto.subtle as KemSubtle;
  const mlKem = await subtle.generateKey("ML-KEM-768", false, ["decapsulateBits"]);
  const x25519 = await crypto.subtle.generateKey("X25519", false, ["deriveBits"]);
  const ml = new Uint8Array(await subtle.exportKey("raw-public", mlKem.publicKey));
  const x = new Uint8Array(await subtle.exportKey("raw", x25519.publicKey));
  const publicKey = new Uint8Array(ml.length + x.length);
  publicKey.set(ml);
  publicKey.set(x, ml.length);
  return {
    recipient: {
      publicKey,
      mlKemPrivateKey: mlKem.privateKey,
      x25519PrivateKey: x25519.privateKey,
    },
    key: Buffer.from(publicKey).toString("base64url"),
  };
}

let database: TestDatabase;
let boss: PgBoss;
beforeAll(async () => {
  database = await createTestDatabase();
  await migratePgBoss(database.url);
  await grantAppRolePrivileges(database.ownerDb);
  boss = createApiBoss(database.appUrl);
  await boss.start();
});
afterAll(async () => {
  await boss?.stop();
  await database?.stop();
});

test("worker seals the last password and enqueues one email in the same commit", async () => {
  const db = database.appDb;
  const clock = new ManualClock("2026-01-01T00:00:00Z");
  const key = await recipient();
  const person = await db
    .insertInto("person")
    .values({ login: "sam", full_name: "Sam", email: "sam@example.com" })
    .returning("id")
    .executeTakeFirstOrThrow();
  const system = await db
    .insertInto("target_system")
    .values({ code: "database", name: "Database", connector_type: "postgres", mark: 0 })
    .returning("id")
    .executeTakeFirstOrThrow();
  const account = await db
    .insertInto("external_account")
    .values({ system_id: system.id, person_id: person.id, external_id: "dopusk_sam" })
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
  await db
    .insertInto("yandex_mdb_password_state")
    .values({
      external_account_id: account.id,
      cluster_id: "cluster1",
      name: "dopusk_sam",
      role_oid: 12345,
      access_period: 1,
    })
    .execute();
  const task = await db
    .insertInto("outbox_task")
    .values({
      operation: "issue_database_password",
      grant_id: grant.id,
      requested_by: person.id,
      payload: JSON.stringify({ recipientKey: key.key }),
      idempotency_key: "fixture-issue",
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const order = await db
    .insertInto("database_password_order")
    .values({
      external_account_id: account.id,
      person_id: person.id,
      grant_id: grant.id,
      task_id: task.id,
      access_period: 1,
      ordered_at: clock.now(),
      reason: "password_first",
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const connection = {
    accounts: "jit",
    roles: ["app_ro"],
    auth: { provider: "yandex_mdb", clusterId: "cluster1", method: "password" },
  };
  const config = loadConfig(
    { DOPUSK_ENV: "test" },
    {
      yaml: JSON.stringify({
        app: { baseUrl: "https://dopusk.example.com" },
        auth: {
          identitySystem: "database",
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
        systems: [{ code: "database", name: "Database", type: "postgres", connection }],
        notify: {
          email: { enabled: true, from: "dopusk@example.com", smtp: { host: "smtp.example.com" } },
        },
      }),
    },
  );
  const fixturePassword = "FixturePassword0123456789abcdefgh";
  let afterWrite: () => Promise<void> = async () => {};
  let beforePhase2: () => Promise<void> = async () => {};
  let writes = 0;
  let lastPassword = "";
  const connector: PasswordIssuanceConnector = {
    describe: () => createPostgresConnectorSchema(connection),
    check: async () => ({ reachable: true, warnings: [], missingPermissions: [] }),
    listObjects: async () => [],
    listMembers: async () => [],
    grant: async () => ({ result: "already" }),
    revoke: async () => ({ result: "already" }),
    ensurePasswordAccount: async () => {
      throw new Error("Unexpected ensure");
    },
    issuePassword: async ({ beforeWrite, onPasswordGenerated }) => {
      await beforePhase2();
      const refusal = await beforeWrite();
      if (refusal) return { refused: refusal };
      writes += 1;
      lastPassword = writes === 1 ? fixturePassword : `${fixturePassword}${writes}`;
      const writeKey = crypto.randomUUID();
      onPasswordGenerated(lastPassword);
      await db
        .updateTable("yandex_mdb_password_state")
        .set({
          write_key: writeKey,
          write_kind: "issue",
          write_login: null,
          write_outcome: "succeeded",
          operation_id: "fixture-operation",
        })
        .where("external_account_id", "=", account.id)
        .execute();
      await afterWrite();
      return { password: lastPassword, writeKey };
    },
  };
  const registry = createOutboxRegistry();
  const logged: unknown[] = [];
  const notifier = createNotifier({ boss, config });
  let simulateEmailFailure = false;
  registerDatabasePasswordHandler(registry, {
    config,
    logger: {
      info: (message, details) => {
        logged.push({ message, details });
      },
      error: (message, details) => {
        logged.push({ message, details });
      },
    },
    notifier: {
      notify: async (trx, event) => {
        const result = await notifier.notify(trx, event);
        return simulateEmailFailure ? { ...result, emails: 0 } : result;
      },
    },
    resolveConnector: () => connector,
    onSecretRejected: async () => {},
  });
  const handler = registry.getInternal("issue_database_password");
  if (!handler) throw new Error("Missing handler");
  const result = await handler.execute(task, {
    db,
    clock,
    signal: new AbortController().signal,
    attempt: 0,
    retryCount: 0,
    retryLimit: 2,
  });
  expect(result).toEqual({ credentialId: Number(order.id) });
  const pickup = await db
    .selectFrom("database_password_pickup")
    .select("sealed")
    .where("order_id", "=", order.id)
    .executeTakeFirstOrThrow();
  const opened = await openForRecipient(
    pickup.sealed,
    key.recipient,
    "dopusk/database-password/v1",
    [order.id, grant.id, task.id, person.id],
  );
  expect(opened === fixturePassword).toBe(true);
  const notifications = await db
    .selectFrom("notification")
    .select(["event", "channel", "payload"])
    .where("event", "=", "database_password.issued")
    .execute();
  expect(notifications).toHaveLength(1);
  expect(notifications[0]?.channel).toBe("email");
  const serialized = JSON.stringify({
    notifications,
    task: await db.selectFrom("outbox_task").selectAll().execute(),
    audit: await db.selectFrom("audit_event").selectAll().execute(),
    orders: await db.selectFrom("database_password_order").selectAll().execute(),
    state: await db.selectFrom("yandex_mdb_password_state").selectAll().execute(),
  });
  expect(serialized.includes(fixturePassword)).toBe(false);
  expect(JSON.stringify(logged).includes(fixturePassword)).toBe(false);

  await db.deleteFrom("database_password_pickup").where("order_id", "=", order.id).execute();
  await db
    .updateTable("database_password_order")
    .set({ delivered_at: clock.now() })
    .where("id", "=", order.id)
    .execute();
  const newOrder = async (label: string, grantId = grant.id) => {
    const nextTask = await db
      .insertInto("outbox_task")
      .values({
        operation: "issue_database_password",
        grant_id: grantId,
        requested_by: person.id,
        payload: JSON.stringify({ recipientKey: key.key }),
        idempotency_key: label,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    const nextOrder = await db
      .insertInto("database_password_order")
      .values({
        external_account_id: account.id,
        person_id: person.id,
        grant_id: grantId,
        task_id: nextTask.id,
        access_period: 1,
        ordered_at: clock.now(),
        reason: "password_reissue",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return { task: nextTask, order: nextOrder };
  };
  const ctx = {
    db,
    clock,
    signal: new AbortController().signal,
    attempt: 0,
    retryCount: 0,
    retryLimit: 2,
  };
  if (!config.notify.email) throw new Error("Missing fixture email config");
  const disabledConfig = {
    ...config,
    notify: { ...config.notify, email: { ...config.notify.email, enabled: false } },
  };
  const disabledRegistry = createOutboxRegistry();
  registerDatabasePasswordHandler(disabledRegistry, {
    config: disabledConfig,
    notifier: createNotifier({ boss, config: disabledConfig }),
    resolveConnector: () => connector,
    onSecretRejected: async () => {},
  });
  const disabledHandler = disabledRegistry.getInternal("issue_database_password");
  if (!disabledHandler) throw new Error("Missing disabled handler");
  const mailDisabled = await newOrder("mail-disabled-before-write");
  await expect(disabledHandler.execute(mailDisabled.task, ctx)).rejects.toMatchObject({
    kind: "permanent",
    code: "mail_not_configured",
  });
  expect(writes).toBe(1);

  const invalidKey = await newOrder("invalid-recipient");
  await db
    .updateTable("outbox_task")
    .set({ payload: JSON.stringify({ recipientKey: Buffer.alloc(1216).toString("base64url") }) })
    .where("id", "=", invalidKey.task.id)
    .execute();
  const invalidTask = await db
    .selectFrom("outbox_task")
    .selectAll()
    .where("id", "=", invalidKey.task.id)
    .executeTakeFirstOrThrow();
  await expect(handler.execute(invalidTask, ctx)).rejects.toMatchObject({
    kind: "permanent",
    code: "system_denied",
  });
  expect(writes).toBe(1);
  await db
    .updateTable("database_password_order")
    .set({ closed_at: clock.now() })
    .where("id", "=", invalidKey.order.id)
    .execute();

  const missingBeforeWrite = await newOrder("email-missing-before-write");
  await db.updateTable("person").set({ email: null }).where("id", "=", person.id).execute();
  await expect(handler.execute(missingBeforeWrite.task, ctx)).rejects.toMatchObject({
    kind: "permanent",
    code: "email_missing",
  });
  expect(writes).toBe(1);
  await db
    .updateTable("person")
    .set({ email: "sam@example.com" })
    .where("id", "=", person.id)
    .execute();

  const retried = await newOrder("lost-write-answer");
  let loseAnswer = true;
  let lostPassword = "";
  afterWrite = async () => {
    if (loseAnswer) {
      loseAnswer = false;
      lostPassword = lastPassword;
      throw new Error(`Fixture write response lost: ${lastPassword}`);
    }
  };
  try {
    await handler.execute(retried.task, ctx);
    throw new Error("Expected lost answer");
  } catch (error) {
    expect(error instanceof Error && !error.message.includes(lostPassword)).toBe(true);
  }
  expect(
    await db
      .selectFrom("database_password_pickup")
      .select("order_id")
      .where("order_id", "=", retried.order.id)
      .execute(),
  ).toHaveLength(0);
  await handler.execute(retried.task, ctx);
  const retryPickup = await db
    .selectFrom("database_password_pickup")
    .select("sealed")
    .where("order_id", "=", retried.order.id)
    .executeTakeFirstOrThrow();
  const retriedPassword = await openForRecipient(
    retryPickup.sealed,
    key.recipient,
    "dopusk/database-password/v1",
    [retried.order.id, grant.id, retried.task.id, person.id],
  );
  expect(retriedPassword === lastPassword && retriedPassword !== lostPassword).toBe(true);
  await db
    .deleteFrom("database_password_pickup")
    .where("order_id", "=", retried.order.id)
    .execute();
  await db
    .updateTable("database_password_order")
    .set({ delivered_at: clock.now() })
    .where("id", "=", retried.order.id)
    .execute();
  afterWrite = async () => {};

  const rolledBackEmail = await newOrder("email-rollback");
  simulateEmailFailure = true;
  await expect(handler.execute(rolledBackEmail.task, ctx)).rejects.toMatchObject({
    kind: "permanent",
    code: "email_missing",
  });
  simulateEmailFailure = false;
  expect(
    await db
      .selectFrom("database_password_pickup")
      .select("order_id")
      .where("order_id", "=", rolledBackEmail.order.id)
      .execute(),
  ).toHaveLength(0);
  expect(
    await db
      .selectFrom("notification")
      .select("id")
      .where("event", "=", "database_password.issued")
      .execute(),
  ).toHaveLength(2);
  const unavailable = await newOrder("email-disappears");
  afterWrite = async () => {
    await db.updateTable("person").set({ email: null }).where("id", "=", person.id).execute();
  };
  await expect(handler.execute(unavailable.task, ctx)).rejects.toMatchObject({
    kind: "permanent",
    code: "email_missing",
  });
  expect(
    await db
      .selectFrom("database_password_pickup")
      .select("order_id")
      .where("order_id", "=", unavailable.order.id)
      .execute(),
  ).toHaveLength(0);
  expect(
    await db
      .selectFrom("notification")
      .select("id")
      .where("event", "=", "database_password.issued")
      .execute(),
  ).toHaveLength(2);
  await db
    .updateTable("person")
    .set({ email: "sam@example.com" })
    .where("id", "=", person.id)
    .execute();

  const superseded = await newOrder("write-superseded");
  afterWrite = async () => {
    await db
      .updateTable("yandex_mdb_password_state")
      .set({ write_key: crypto.randomUUID() })
      .where("external_account_id", "=", account.id)
      .execute();
  };
  await expect(handler.execute(superseded.task, ctx)).rejects.toMatchObject({
    kind: "retryable",
    code: "system_unavailable",
  });
  expect(
    await db
      .selectFrom("database_password_pickup")
      .select("order_id")
      .where("order_id", "=", superseded.order.id)
      .execute(),
  ).toHaveLength(0);
  await db
    .updateTable("database_password_order")
    .set({ closed_at: clock.now() })
    .where("id", "=", superseded.order.id)
    .execute();

  const revoked = await newOrder("revoked-during-write");
  afterWrite = async () => {
    const client = await database.appPool.connect();
    let committed = false;
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL lock_timeout = '1s'");
      await client.query("UPDATE access_grant SET status = 'revoking' WHERE id = $1", [grant.id]);
      await client.query("UPDATE database_password_order SET closed_at = $1 WHERE id = $2", [
        clock.now(),
        revoked.order.id,
      ]);
      await client.query("COMMIT");
      committed = true;
    } finally {
      if (!committed) await client.query("ROLLBACK").catch(() => {});
      client.release();
    }
  };
  await expect(handler.execute(revoked.task, ctx)).rejects.toMatchObject({
    kind: "permanent",
    code: "grant_not_active",
  });
  expect(
    await db
      .selectFrom("database_password_pickup")
      .select("order_id")
      .where("order_id", "=", revoked.order.id)
      .execute(),
  ).toHaveLength(0);
  expect(
    await db
      .selectFrom("notification")
      .select("id")
      .where("event", "=", "database_password.issued")
      .execute(),
  ).toHaveLength(2);
  expect(writes).toBe(7);

  const nextEntitlement = await db
    .insertInto("entitlement")
    .values({
      system_id: system.id,
      code: "next",
      name: "Next",
      external_ref: JSON.stringify({ object: "app_next" }),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const nextGrant = await db
    .insertInto("access_grant")
    .values({
      person_id: person.id,
      entitlement_id: nextEntitlement.id,
      origin: "import",
      status: "active",
      valid_from: clock.now(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  const revokedBefore = await newOrder("revoked-before-write", nextGrant.id);
  beforePhase2 = async () => {
    await db.transaction().execute(async (trx) => {
      await trx
        .updateTable("access_grant")
        .set({ status: "revoking" })
        .where("id", "=", nextGrant.id)
        .execute();
      await trx
        .updateTable("database_password_order")
        .set({ closed_at: clock.now() })
        .where("id", "=", revokedBefore.order.id)
        .execute();
    });
  };
  await expect(handler.execute(revokedBefore.task, ctx)).rejects.toMatchObject({
    kind: "permanent",
    code: "grant_not_active",
  });
  expect(writes).toBe(7);
  expect(
    await db
      .selectFrom("database_password_pickup")
      .select("order_id")
      .where("order_id", "=", revokedBefore.order.id)
      .execute(),
  ).toHaveLength(0);
});

test("access endings before, during, and after a password write prevent pickup", async () => {
  const db = database.appDb;
  const key = await recipient();
  for (const ending of [
    "revoke",
    "clock",
    "observe",
    "off",
    "offboarding",
    "method",
    "method-config",
  ] as const) {
    for (const phase of ["before", "during", "after"] as const) {
      if (ending === "method-config" && phase !== "before") continue;
      const label = `${ending}-${phase}`;
      const clock = new ManualClock("2026-02-01T00:00:00Z");
      const person = await db
        .insertInto("person")
        .values({ login: `holder-${label}`, full_name: "Holder", email: `${label}@example.com` })
        .returning("id")
        .executeTakeFirstOrThrow();
      const adminRow = await db
        .insertInto("person")
        .values({ login: `admin-${label}`, full_name: "Admin" })
        .returning("id")
        .executeTakeFirstOrThrow();
      const holder = {
        kind: "user" as const,
        userId: label,
        personId: Number(person.id),
        login: `holder-${label}`,
        role: "user" as const,
      };
      const admin = {
        kind: "user" as const,
        userId: `admin-${label}`,
        personId: Number(adminRow.id),
        login: `admin-${label}`,
        role: "admin" as const,
      };
      const system = await db
        .insertInto("target_system")
        .values({ code: `db-${label}`, name: "Database", connector_type: "postgres", mark: 0 })
        .returning("id")
        .executeTakeFirstOrThrow();
      const account = await db
        .insertInto("external_account")
        .values({
          system_id: system.id,
          person_id: person.id,
          external_id: `dopusk_${label.replaceAll("-", "_")}`,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const entitlement = await db
        .insertInto("entitlement")
        .values({
          system_id: system.id,
          code: "read",
          name: "Read",
          reconcile_mode: ending === "off" ? "off" : ending === "observe" ? "observe" : "enforce",
          external_ref: JSON.stringify({ object: "app_ro" }),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const expiresAt = new Date(clock.now().getTime() + 1000);
      const grant = await db
        .insertInto("access_grant")
        .values({
          person_id: person.id,
          entitlement_id: entitlement.id,
          origin: "import",
          status: "active",
          valid_from: clock.now(),
          expires_at: expiresAt,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("access_grant_source")
        .values({ grant_id: grant.id, created_at: clock.now(), expires_at: expiresAt })
        .execute();
      await db
        .insertInto("yandex_mdb_password_state")
        .values({
          external_account_id: account.id,
          cluster_id: `cluster-${label}`,
          name: `dopusk_${label.replaceAll("-", "_")}`,
          role_oid: 12345,
          access_period: 1,
        })
        .execute();
      const task = await db
        .insertInto("outbox_task")
        .values({
          operation: "issue_database_password",
          grant_id: grant.id,
          requested_by: person.id,
          payload: JSON.stringify({ recipientKey: key.key }),
          idempotency_key: `password-${label}`,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      const order = await db
        .insertInto("database_password_order")
        .values({
          external_account_id: account.id,
          person_id: person.id,
          grant_id: grant.id,
          task_id: task.id,
          access_period: 1,
          ordered_at: clock.now(),
          reason: "password_first",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const connection = {
        accounts: "jit",
        roles: ["app_ro"],
        auth: { provider: "yandex_mdb", clusterId: `cluster-${label}`, method: "password" },
      };
      const config = loadConfig(
        { DOPUSK_ENV: "test" },
        {
          yaml: JSON.stringify({
            app: { baseUrl: "https://dopusk.example.com" },
            auth: {
              identitySystem: `db-${label}`,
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
                code: `db-${label}`,
                name: "Database",
                type: "postgres",
                reconcileCeiling: "enforce",
                connection,
              },
            ],
            notify: {
              email: {
                enabled: true,
                from: "dopusk@example.com",
                smtp: { host: "smtp.example.com" },
              },
            },
          }),
        },
      );
      const outbox = createOutbox({ boss });
      const endAccess = async () => {
        if (ending === "revoke")
          await revokeGrant(
            db,
            admin,
            Number(grant.id),
            { comment: "Access ended" },
            { clock, outbox, systems: config.systems, notify: async () => {} },
          );
        else if (ending === "offboarding")
          await offboardPerson(
            db,
            admin,
            Number(person.id),
            { justification: "Contract ended" },
            { clock, outbox, connectorSchemas: {} },
          );
        else if (ending === "method-config") return;
        else if (ending === "method")
          await closePasswordOrdersForOtherMethods(
            db,
            config.systems.map((system) => ({
              ...system,
              connection: { ...connection, auth: { ...connection.auth, method: "iam" } },
            })),
            clock,
          );
        else {
          clock.advanceBy(2000);
          if (ending !== "clock")
            await expireGrants(db, { clock, outbox, reconcileConfig: config });
        }
      };
      let writes = 0;
      const connector: PasswordIssuanceConnector = {
        describe: () => createPostgresConnectorSchema(connection),
        check: async () => ({ reachable: true, warnings: [], missingPermissions: [] }),
        listObjects: async () => [],
        listMembers: async () => [],
        grant: async () => ({ result: "already" }),
        revoke: async () => ({ result: "already" }),
        ensurePasswordAccount: async () => {
          throw new Error("Unexpected ensure");
        },
        issuePassword: async ({ beforeWrite, onPasswordGenerated }) => {
          const refusal = await beforeWrite();
          if (refusal) return { refused: refusal };
          writes += 1;
          const password = "FixturePassword0123456789abcdefgh";
          const writeKey = crypto.randomUUID();
          onPasswordGenerated(password);
          await db
            .updateTable("yandex_mdb_password_state")
            .set({
              write_key: writeKey,
              write_kind: "issue",
              write_outcome: "succeeded",
              operation_id: "fixture-operation",
            })
            .where("external_account_id", "=", account.id)
            .execute();
          if (phase === "during") await endAccess();
          return { password, writeKey };
        },
      };
      const registry = createOutboxRegistry();
      registerDatabasePasswordHandler(registry, {
        config:
          ending === "method-config"
            ? {
                ...config,
                systems: config.systems.map((system) => ({
                  ...system,
                  connection: { ...connection, auth: { ...connection.auth, method: "iam" } },
                })),
              }
            : config,
        notifier: createNotifier({ boss, config }),
        resolveConnector: () => connector,
        onSecretRejected: async () => {},
      });
      const handler = registry.getInternal("issue_database_password");
      if (!handler) throw new Error("Missing handler");
      const ctx = {
        db,
        clock,
        signal: new AbortController().signal,
        attempt: 1,
        retryCount: 0,
        retryLimit: 2,
      };
      if (phase === "before") await endAccess();
      if (phase === "after") {
        await handler.execute(task, ctx);
        await endAccess();
      } else {
        await expect(handler.execute(task, ctx)).rejects.toMatchObject(
          ending === "method-config"
            ? { kind: "permanent", code: "yandex_mdb_auth_method_mismatch" }
            : { kind: "permanent" },
        );
      }
      expect(writes).toBe(phase === "before" ? 0 : 1);
      await expect(
        pickupDatabasePassword(db, holder, Number(order.id), { clock, systems: config.systems }),
      ).rejects.toMatchObject({ code: "not_found" });
      const delivered = await db
        .selectFrom("database_password_order")
        .select(["closed_at", "delivered_at"])
        .where("id", "=", order.id)
        .executeTakeFirstOrThrow();
      expect(delivered.closed_at).not.toBeNull();
      expect(delivered.delivered_at).toBeNull();
      if (ending === "method-config") {
        expect(
          await db
            .selectFrom("database_password_pickup")
            .select("order_id")
            .where("order_id", "=", order.id)
            .execute(),
        ).toHaveLength(0);
      }
    }
  }
}, 60_000);
