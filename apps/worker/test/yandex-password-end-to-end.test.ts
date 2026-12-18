import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { DB_APP_ROLE, loadConfig } from "@dopusk/config";
import { createPostgresConnector, type PostgresConnectorOptions } from "@dopusk/connector-postgres";
import { createPostgresConnectorSchema } from "@dopusk/connector-postgres/schema";
import {
  type Actor,
  changeManualAccountLink,
  createOutbox,
  createOutboxRegistry,
  expireGrants,
  runSystemReconcile,
} from "@dopusk/core";
import {
  createApiBoss,
  createServicePool,
  grantAppRolePrivileges,
  migratePgBoss,
} from "@dopusk/db";
import { createNotifier } from "@dopusk/notify";
import { createTestDatabase, ManualClock } from "@dopusk/testing";
import { registerAccountHandlers } from "../src/handlers/accounts";
import { registerResolveDriftHandler } from "../src/handlers/resolve-drift";

test("reconciliation completes an expired or interrupted password end after membership disappears", async () => {
  const tdb = await createTestDatabase();
  const db = tdb.appDb;
  const boss = createApiBoss(tdb.appUrl);
  boss.on("error", () => {});
  const clock = new ManualClock("2026-10-01T10:00:00Z");
  const sessions: Array<() => Promise<void>> = [];
  try {
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    await boss.start();
    await tdb.ownerPool.query(
      `CREATE ROLE app_ro NOLOGIN; CREATE ROLE dopusk_alice LOGIN PASSWORD 'fixture-session-password'; CREATE ROLE dopusk_bob LOGIN PASSWORD 'fixture-session-password'; CREATE ROLE dopusk_carol LOGIN PASSWORD 'fixture-session-password'; CREATE ROLE dopusk_dave LOGIN PASSWORD 'fixture-session-password'; GRANT pg_signal_backend TO ${DB_APP_ROLE}`,
    );
    const system = await db
      .insertInto("target_system")
      .values({ code: "password-db", name: "Database", connector_type: "postgres", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    const target = await db
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code: "app",
        name: "App",
        reconcile_mode: "observe",
        external_ref: { object: "app_ro" },
      })
      .returning(["id", "code", "name", "reconcile_mode"])
      .executeTakeFirstOrThrow();
    await db
      .insertInto("external_object")
      .values({
        system_id: system.id,
        kind: "group",
        external_id: "app_ro",
        name: "App",
        attrs: {},
        seen_at: clock.now(),
      })
      .execute();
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
            identitySystem: "password-db",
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
              code: "password-db",
              name: "Database",
              type: "postgres",
              reconcileCeiling: "enforce",
              connection,
            },
          ],
        }),
      },
    );
    const users: Record<string, { login: boolean; grants: string[]; writes: number }> = {
      dopusk_alice: { login: true, grants: [], writes: 0 },
      dopusk_bob: { login: true, grants: ["app_ro"], writes: 0 },
      dopusk_carol: { login: true, grants: ["app_ro"], writes: 0 },
      dopusk_dave: { login: true, grants: ["app_ro"], writes: 0 },
    };
    let failBobWrite = true;
    const dbName = new URL(tdb.appUrl).pathname.slice(1);
    const fetch: NonNullable<PostgresConnectorOptions["fetch"]> = async (url, init) => {
      if (url.endsWith("/iam/v1/tokens"))
        return Response.json({ iamToken: "fixture-token", expiresAt: "2027-01-01T00:00:00Z" });
      const name = url.split("/").at(-1) ?? "";
      const user = users[name];
      if (!user) return Response.json({}, { status: 404 });
      if (init?.method === "GET")
        return Response.json({
          name,
          login: user.login,
          grants: user.grants,
          permissions: [{ databaseName: dbName }],
          authMethod: "AUTH_METHOD_PASSWORD",
        });
      if (init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        if (typeof body.password === "string") {
          if (name === "dopusk_bob" && failBobWrite) {
            failBobWrite = false;
            return Response.json({}, { status: 500 });
          }
          user.writes += 1;
          user.login = body.login === true;
        }
        if (Array.isArray(body.grants)) user.grants = body.grants;
        return Response.json({ id: `operation-${name}-${user.writes}`, done: true });
      }
      return Response.json({}, { status: 500 });
    };
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const connector = createPostgresConnector(
      {
        connection,
        secrets: {
          urlEnv: tdb.appUrl,
          yandexSaKeyJsonEnv: JSON.stringify({
            id: "key",
            service_account_id: "account",
            private_key: privateKey,
          }),
        },
      },
      {
        yandexMdbLockUrl: tdb.appUrl,
        clock,
        fetch,
        clearPasswordPickup: async (client, accountId) => {
          await client.query(
            "DELETE FROM database_password_pickup WHERE order_id IN (SELECT id FROM database_password_order WHERE external_account_id = $1)",
            [accountId],
          );
        },
      },
    );
    const ctx = {
      db,
      clock,
      signal: new AbortController().signal,
      attempt: 1,
      retryCount: 0,
      retryLimit: 2,
    };
    const outbox = createOutbox({ boss });
    const recovery = registerAccountHandlers(createOutboxRegistry(), {
      config,
      resolveConnector: () => connector,
      onSecretRejected: async () => {},
    }).getInternal("remove_account_access");
    const driftHandler = registerResolveDriftHandler(createOutboxRegistry(), {
      config,
      resolveConnector: () => connector,
      notifier: createNotifier({ boss, config, outboxConfig: config.outbox }),
    }).getInternal("resolve_drift");
    if (!recovery || !driftHandler) throw new Error("missing handlers");
    const seed = async (login: "alice" | "bob" | "carol" | "dave") => {
      const person = await db
        .insertInto("person")
        .values({ login, full_name: login })
        .returning(["id", "login", "full_name"])
        .executeTakeFirstOrThrow();
      const name = `dopusk_${login}`;
      const account = await db
        .insertInto("external_account")
        .values({ system_id: system.id, person_id: person.id, external_id: name, login: name })
        .returning("id")
        .executeTakeFirstOrThrow();
      const oid = await tdb.ownerPool.query<{ oid: string }>(
        "SELECT oid::bigint AS oid FROM pg_roles WHERE rolname = $1",
        [name],
      );
      if (!oid.rows[0]) throw new Error("missing role");
      await db
        .insertInto("yandex_mdb_password_state")
        .values({
          external_account_id: account.id,
          cluster_id: "cluster1",
          name,
          role_oid: oid.rows[0].oid,
          access_period: 1,
          sessions_ended: false,
          write_key: crypto.randomUUID(),
          write_kind: "enable",
          write_login: true,
          write_outcome: "succeeded",
        })
        .execute();
      await db
        .insertInto("external_object")
        .values({
          system_id: system.id,
          kind: "account",
          external_id: name,
          name,
          attrs: {},
          seen_at: clock.now(),
        })
        .execute();
      const sessionUrl = new URL(tdb.url);
      sessionUrl.username = name;
      sessionUrl.password = "fixture-session-password";
      const pool = createServicePool({ connectionString: sessionUrl.href });
      pool.on("error", () => {});
      const session = await pool.connect();
      session.on("error", () => {});
      sessions.push(async () => {
        session.release(true);
        await pool.end();
      });
      return { person, account, name };
    };
    const alice = await seed("alice");
    await db
      .insertInto("access_grant")
      .values({
        person_id: alice.person.id,
        entitlement_id: target.id,
        origin: "import",
        status: "active",
        valid_from: new Date(clock.now().getTime() - 60_000),
        expires_at: clock.now(),
      })
      .execute();
    await expireGrants(db, { clock, outbox, reconcileConfig: config });
    expect(users.dopusk_alice).toEqual({ login: true, grants: [], writes: 0 });
    await db
      .updateTable("entitlement")
      .set({ reconcile_mode: "enforce" })
      .where("id", "=", target.id)
      .execute();
    const run = () =>
      runSystemReconcile(db, system.id, {
        clock,
        ceiling: "enforce",
        schema: createPostgresConnectorSchema(connection),
        outbox,
      });
    expect((await run()).status).toBe("done");
    const recoveryTask = async (accountId: string) => {
      const tasks = await db
        .selectFrom("outbox_task")
        .selectAll()
        .where("system_id", "=", system.id)
        .where("operation", "=", "remove_account_access")
        .orderBy("id", "desc")
        .execute();
      const task = tasks.find(
        (row) =>
          row.payload !== null &&
          typeof row.payload === "object" &&
          !Array.isArray(row.payload) &&
          String(row.payload.externalAccountId) === accountId,
      );
      if (!task) throw new Error("recovery task missing");
      return task;
    };
    await recovery.execute(await recoveryTask(alice.account.id), ctx);
    expect(users.dopusk_alice).toEqual({ login: false, grants: [], writes: 1 });
    expect(
      (
        await tdb.ownerPool.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM pg_stat_activity WHERE usename = $1",
          [alice.name],
        )
      ).rows[0]?.count,
    ).toBe("0");

    await db
      .updateTable("entitlement")
      .set({ reconcile_mode: "observe" })
      .where("id", "=", target.id)
      .execute();
    const carol = await seed("carol");
    await db
      .insertInto("external_object")
      .values({
        system_id: system.id,
        kind: "membership",
        external_id: carol.name,
        parent_external_id: "app_ro",
        attrs: {},
        seen_at: clock.now(),
      })
      .execute();
    await db
      .insertInto("access_grant")
      .values({
        person_id: carol.person.id,
        entitlement_id: target.id,
        origin: "import",
        status: "active",
        valid_from: new Date(clock.now().getTime() - 60_000),
        expires_at: clock.now(),
      })
      .execute();
    await expireGrants(db, { clock, outbox, reconcileConfig: config });
    expect(users.dopusk_carol).toEqual({ login: true, grants: ["app_ro"], writes: 0 });
    await db
      .updateTable("entitlement")
      .set({ reconcile_mode: "enforce" })
      .where("id", "=", target.id)
      .execute();
    expect((await run()).status).toBe("done");
    const carolDrift = await db
      .selectFrom("drift_event")
      .select("id")
      .where("external_account_id", "=", carol.account.id)
      .where("kind", "=", "extra")
      .where("resolved_at", "is", null)
      .executeTakeFirstOrThrow();
    const carolTask = await db
      .transaction()
      .execute((trx) =>
        outbox.enqueue(trx, { operation: "resolve_drift", driftEventId: carolDrift.id }),
      );
    await driftHandler.execute(
      await db
        .selectFrom("outbox_task")
        .selectAll()
        .where("id", "=", carolTask.id)
        .executeTakeFirstOrThrow(),
      ctx,
    );
    expect(users.dopusk_carol).toEqual({ login: false, grants: [], writes: 1 });
    expect(
      (
        await tdb.ownerPool.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM pg_stat_activity WHERE usename = $1",
          [carol.name],
        )
      ).rows[0]?.count,
    ).toBe("0");
    await db
      .deleteFrom("external_object")
      .where("system_id", "=", system.id)
      .where("kind", "=", "membership")
      .where("external_id", "=", carol.name)
      .execute();

    const bob = await seed("bob");
    await db
      .insertInto("external_object")
      .values({
        system_id: system.id,
        kind: "membership",
        external_id: bob.name,
        parent_external_id: "app_ro",
        attrs: {},
        seen_at: clock.now(),
      })
      .execute();
    const observed = await run();
    if (observed.status !== "done") throw new Error("reconcile failed");
    const drift = await db
      .selectFrom("drift_event")
      .select("id")
      .where("external_account_id", "=", bob.account.id)
      .where("kind", "=", "extra")
      .where("resolved_at", "is", null)
      .executeTakeFirstOrThrow();
    const task = await db
      .transaction()
      .execute((trx) =>
        outbox.enqueue(trx, { operation: "resolve_drift", driftEventId: drift.id }),
      );
    const driftTask = await db
      .selectFrom("outbox_task")
      .selectAll()
      .where("id", "=", task.id)
      .executeTakeFirstOrThrow();
    await expect(driftHandler.execute(driftTask, ctx)).rejects.toMatchObject({ kind: "retryable" });
    expect(users.dopusk_bob).toEqual({ login: true, grants: [], writes: 0 });
    await db
      .deleteFrom("external_object")
      .where("system_id", "=", system.id)
      .where("kind", "=", "membership")
      .where("external_id", "=", bob.name)
      .execute();
    expect((await run()).status).toBe("done");
    expect(
      (
        await db
          .selectFrom("drift_event")
          .select("resolution")
          .where("id", "=", drift.id)
          .executeTakeFirstOrThrow()
      ).resolution,
    ).toBe("disappeared");
    await recovery.execute(await recoveryTask(bob.account.id), ctx);
    expect(users.dopusk_bob).toEqual({ login: false, grants: [], writes: 1 });
    expect(
      (
        await tdb.ownerPool.query<{ count: string }>(
          "SELECT count(*)::text AS count FROM pg_stat_activity WHERE usename = $1",
          [bob.name],
        )
      ).rows[0]?.count,
    ).toBe("0");

    const dave = await seed("dave");
    await db
      .updateTable("external_account")
      .set({ person_id: null })
      .where("id", "=", dave.account.id)
      .execute();
    const admin = await db
      .insertInto("person")
      .values({ login: "admin", full_name: "Admin" })
      .returning("id")
      .executeTakeFirstOrThrow();
    const actor: Actor = {
      kind: "user",
      userId: "admin",
      personId: Number(admin.id),
      login: "admin",
      role: "admin",
      locale: "en",
    };
    const linkOptions = { identitySystem: "identity", clock };
    await changeManualAccountLink(
      db,
      actor,
      Number(dave.account.id),
      Number(dave.person.id),
      "link",
      linkOptions,
    );
    await expect(
      connector.grant({ externalId: dave.name }, { object: "app_ro" }),
    ).rejects.toMatchObject({ kind: "permanent", reason: "yandex_mdb_user_conflict" });
    await connector.revoke({ externalId: dave.name }, { object: "app_ro" });
    expect(users.dopusk_dave).toEqual({ login: true, grants: [], writes: 0 });
    if (!users.dopusk_dave) throw new Error("missing fixture user");
    users.dopusk_dave.grants = ["app_ro"];
    await connector.disableAccount({ externalId: dave.name });
    expect(users.dopusk_dave).toEqual({ login: true, grants: [], writes: 0 });
    await changeManualAccountLink(
      db,
      actor,
      Number(dave.account.id),
      Number(dave.person.id),
      "unlink",
      linkOptions,
    );
    await changeManualAccountLink(
      db,
      actor,
      Number(dave.account.id),
      Number(dave.person.id),
      "link",
      linkOptions,
    );
    await expect(
      connector.grant({ externalId: dave.name }, { object: "app_ro" }),
    ).rejects.toMatchObject({ kind: "permanent", reason: "yandex_mdb_user_conflict" });
  } finally {
    for (const close of sessions) await close().catch(() => {});
    await boss.stop().catch(() => {});
    await tdb.stop();
  }
}, 120_000);
