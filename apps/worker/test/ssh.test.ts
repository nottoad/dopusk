import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { createOutbox, getTaskStatus, requestSshCertificate, type UserActor } from "@dopusk/core";
import { createApiBoss, grantAppRolePrivileges, migratePgBoss } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { createWorker } from "../src/index";

const clock = new ManualClock("2026-06-01T12:00:00.000Z");
const defaultSystem = "ssh-lab";
const mismatchSystem = "ssh-mismatch";

async function newKey() {
  const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
  const publicBytes = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey));
  const prefix = Buffer.from("0000000b7373682d6564323535313900000020", "hex");
  const privateBytes = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  return {
    publicKey: `ssh-ed25519 ${Buffer.concat([prefix, publicBytes]).toString("base64")}`,
    privateKey: `-----BEGIN PRIVATE KEY-----\n${privateBytes.toString("base64")}\n-----END PRIVATE KEY-----`,
  };
}

describe("SSH certificate issuance", () => {
  let tdb: TestDatabase;
  let apiBoss: ReturnType<typeof createApiBoss>;
  let config: AppConfig;
  let publicKey: string;
  const systems = new Map<string, string>();

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    const [ca, other, user] = await Promise.all([newKey(), newKey(), newKey()]);
    publicKey = user.publicKey;
    for (const [code, mark] of [
      [defaultSystem, 0],
      [mismatchSystem, 1],
    ] as const) {
      const { id } = await tdb.appDb
        .insertInto("target_system")
        .values({
          code,
          name: code,
          connector_type: "ssh-ca",
          mark,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      systems.set(code, id);
    }
    config = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: defaultSystem,
        DOPUSK_DATABASE_URL: tdb.appUrl,
        SSH_CA_TEST_KEY: ca.privateKey,
      },
      {
        profile: "worker",
        yaml: JSON.stringify({
          auth: {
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
            [defaultSystem, ca.publicKey],
            [mismatchSystem, other.publicKey],
          ].map(([code, caPublicKey]) => ({
            code,
            name: code,
            type: "ssh-ca",
            reconcileCeiling: "off",
            connection: { caPublicKey, certTtl: "2h" },
            secrets: { caPrivateKeyEnv: "SSH_CA_TEST_KEY" },
          })),
          notify: {
            channels: [{ name: "ops", adapter: "log" }],
            routes: { "secret.rejected": "ops" },
          },
        }),
      },
    );
    apiBoss = createApiBoss(tdb.appUrl);
    await apiBoss.start();
  }, 120_000);

  afterAll(async () => {
    await apiBoss?.stop();
    await tdb?.stop();
  }, 60_000);

  async function person(login: string): Promise<UserActor> {
    const { id } = await tdb.appDb
      .insertInto("person")
      .values({
        login,
        full_name: login,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const userId = crypto.randomUUID();
    await tdb.appDb
      .insertInto("auth_user")
      .values({
        id: userId,
        person_id: id,
        name: login,
        email: login.includes("@") ? login : `${login}@example.com`,
        locale: "en",
      })
      .execute();
    return { kind: "user", userId, personId: Number(id), login, role: "user" };
  }

  async function grant(
    holder: UserActor,
    hostGroup: string,
    expiresAt: Date | null,
    system = defaultSystem,
  ) {
    const systemId = systems.get(system);
    if (!systemId) throw new Error("Missing SSH fixture system");
    const { id } = await tdb.appDb
      .insertInto("entitlement")
      .values({
        system_id: systemId,
        code: hostGroup,
        name: hostGroup,
        external_ref: { object: `${hostGroup}.deploy` },
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const grant = await tdb.appDb
      .insertInto("access_grant")
      .values({
        person_id: String(holder.personId),
        entitlement_id: id,
        origin: "bootstrap",
        status: "active",
        expires_at: expiresAt,
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return grant.id;
  }

  function request(actor: UserActor, grantIds?: string[], system = defaultSystem, key = publicKey) {
    return requestSshCertificate(
      tdb.appDb,
      actor,
      { system, publicKey: key, grantIds },
      {
        clock,
        outbox: createOutbox({ boss: apiBoss }),
      },
    );
  }

  function newWorker() {
    return createWorker({
      config,
      db: tdb.appDb,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      pollingIntervalSeconds: 0.5,
    });
  }

  async function awaitTask(actor: UserActor, taskId: number) {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const task = await getTaskStatus(tdb.appDb, actor, taskId);
      if (task.status !== "queued") return task;
      await Bun.sleep(50);
    }
    throw new Error("SSH task did not settle");
  }

  function certificate(taskId: number) {
    return tdb.appDb
      .selectFrom("ssh_certificate")
      .selectAll()
      .where("task_id", "=", String(taskId))
      .executeTakeFirst();
  }

  function issuedAudits(actor: UserActor) {
    return tdb.appDb
      .selectFrom("audit_event")
      .selectAll()
      .where("action", "=", "ssh_certificate.issued")
      .where("actor_id", "=", String(actor.personId))
      .execute();
  }

  it("rejects requests without owned active grants and strips comments from enqueued keys", async () => {
    const holder = await person("holder");
    const other = await person("other");
    const id = await grant(holder, "gate", null);
    await expect(request(other, [id])).rejects.toMatchObject({
      code: "forbidden",
      details: { reason: "holder_only" },
    });
    await expect(request(other)).rejects.toMatchObject({ code: "forbidden" });
    await expect(request(holder, [id], defaultSystem, "ssh-dss AAAA")).rejects.toMatchObject({
      code: "validation",
    });
    const queued = await request(holder, [id], defaultSystem, `${publicKey} key comment`);
    expect(await request(holder, [id, id])).toEqual(queued);
    const task = await tdb.appDb
      .selectFrom("outbox_task")
      .select("payload")
      .where("id", "=", String(queued.taskId))
      .executeTakeFirstOrThrow();
    expect(task.payload).toEqual({ publicKey, grantIds: [id] });
  });

  it("issues a certificate for a holder whose login is an email address", async () => {
    const holder = await person("alice@example.com");
    await grant(holder, "mailgroup", null);
    const { taskId } = await request(holder);

    const worker = newWorker();
    await worker.start();
    try {
      expect(await awaitTask(holder, taskId)).toMatchObject({
        status: "done",
        result: { principals: ["mailgroup.deploy"] },
      });
      const stored = await certificate(taskId);
      expect(stored?.key_id).toBe(`dopusk:alice@example.com:${stored?.serial}`);
    } finally {
      await worker.stop();
    }
  }, 30_000);

  it("rejects a foreign grant in a queued SSH certificate task", async () => {
    const holder = await person("queued-holder");
    const other = await person("queued-other");
    await grant(holder, "owned", null);
    const foreign = await grant(other, "foreign", null);
    const { taskId } = await request(holder);
    await tdb.appDb
      .updateTable("outbox_task")
      .set({ payload: { publicKey, grantIds: [foreign] } })
      .where("id", "=", String(taskId))
      .execute();

    const worker = newWorker();
    await worker.start();
    try {
      expect(await awaitTask(holder, taskId)).toMatchObject({
        status: "failed",
        attempts: 1,
        error: "ssh_grant_inactive",
      });
      expect(await certificate(taskId)).toBeUndefined();
      expect(await issuedAudits(holder)).toEqual([]);
    } finally {
      await worker.stop();
    }
  }, 30_000);

  it("rechecks grants and people after queueing, bounds validity, and alerts on a CA mismatch", async () => {
    const holder = await person("engineer");
    const revoked = await person("revoked");
    const disabled = await person("disabled");
    const wrongCa = await person("mismatch");
    const expiry = new Date("2026-06-01T12:30:00.000Z");
    const short = await grant(holder, "short", expiry);
    await grant(holder, "long", null);
    const revokedGrant = await grant(revoked, "revoked", null);
    await grant(disabled, "disabled", null);
    await grant(wrongCa, "mismatch", null, mismatchSystem);

    const [good, noGrant, noPerson, mismatch] = await Promise.all([
      request(holder),
      request(revoked),
      request(disabled),
      request(wrongCa, undefined, mismatchSystem),
    ]);
    await tdb.appDb
      .updateTable("access_grant")
      .set({ status: "revoked", revoked_at: clock.now() })
      .where("id", "=", revokedGrant)
      .execute();
    await tdb.appDb
      .updateTable("person")
      .set({ status: "disabled", disabled_at: clock.now() })
      .where("id", "=", String(disabled.personId))
      .execute();

    const worker = newWorker();
    await worker.start();
    try {
      const signed = await awaitTask(holder, good.taskId);
      expect(signed.status).toBe("done");
      const stored = await certificate(good.taskId);
      if (!stored) throw new Error("Completed SSH task has no certificate");
      expect(stored?.valid_before).toEqual(expiry);
      expect(stored?.valid_after.toISOString()).toBe("2026-06-01T11:55:00.000Z");
      expect(signed.result).toMatchObject({
        serial: stored?.serial,
        principals: ["long.deploy", "short.deploy"],
        certificate: stored?.certificate,
      });
      expect((await issuedAudits(holder))[0]).toMatchObject({ object_id: stored?.serial });
      expect(
        await tdb.appDb
          .selectFrom("ssh_certificate_grant")
          .select("grant_id")
          .where("serial", "=", stored.serial)
          .execute(),
      ).toContainEqual({ grant_id: short });

      for (const [actor, id, code] of [
        [revoked, noGrant.taskId, "ssh_grant_inactive"],
        [disabled, noPerson.taskId, "ssh_grant_inactive"],
        [wrongCa, mismatch.taskId, "system_denied"],
      ] as const) {
        expect(await awaitTask(actor, id)).toMatchObject({
          status: "failed",
          attempts: 1,
          error: code,
        });
        expect(await certificate(id)).toBeUndefined();
        expect(await issuedAudits(actor)).toEqual([]);
      }
      expect(
        await tdb.appDb
          .selectFrom("notification")
          .select("event")
          .where("event", "=", "secret.rejected")
          .execute(),
      ).toHaveLength(1);
    } finally {
      await worker.stop();
    }
  }, 30_000);

  it("fails a configured but unavailable signing algorithm without falling back", async () => {
    const holder = await person("hybrid-request");
    await grant(holder, "hybrid-request", null);
    const { taskId } = await request(holder);
    const worker = createWorker({
      config: {
        ...config,
        systems: config.systems.map((system) =>
          system.code === defaultSystem
            ? {
                ...system,
                connection: { ...system.connection, caAlgorithm: "ssh-mldsa44-ed25519" },
              }
            : system,
        ),
      },
      resolveConnector: () => {
        throw new Error("Unavailable algorithm reached the signer");
      },
      db: tdb.appDb,
      clock,
      port: 0,
      hostname: "127.0.0.1",
      pollingIntervalSeconds: 0.5,
    });
    await worker.start();
    try {
      expect(await awaitTask(holder, taskId)).toMatchObject({
        status: "failed",
        attempts: 1,
        error: "ssh_ca_algorithm_unavailable",
      });
      expect(await certificate(taskId)).toBeUndefined();
    } finally {
      await worker.stop();
    }
  }, 30_000);

  it("rolls back the certificate and audit when recording the task result fails and issues once on redelivery", async () => {
    const holder = await person("transaction");
    await grant(holder, "transaction", null);
    const { taskId } = await request(holder);
    const db = tdb.appDb;
    const row = await db
      .selectFrom("outbox_task")
      .selectAll()
      .where("id", "=", String(taskId))
      .executeTakeFirstOrThrow();
    const handler = newWorker().registry.getInternal("issue_ssh_certificate");
    if (!handler) throw new Error("SSH worker handler is missing");
    const ctx = {
      db,
      clock,
      signal: new AbortController().signal,
      attempt: row.attempts,
      retryCount: 0,
      retryLimit: 1,
    };
    await tdb.ownerPool.query(`ALTER TABLE outbox_task ADD CONSTRAINT test_block_ssh_completion
      CHECK (operation <> 'issue_ssh_certificate' OR status <> 'done') NOT VALID`);
    try {
      await expect(handler.execute(row, ctx)).rejects.toThrow("test_block_ssh_completion");
      expect(await certificate(taskId)).toBeUndefined();
      expect(await issuedAudits(holder)).toEqual([]);
      expect(await getTaskStatus(db, holder, taskId)).toMatchObject({ status: "queued" });
    } finally {
      await tdb.ownerPool.query(
        "ALTER TABLE outbox_task DROP CONSTRAINT test_block_ssh_completion",
      );
    }
    const result = await handler.execute(row, ctx);
    expect(result).toMatchObject({
      validBefore: "2026-06-01T14:00:00.000Z",
      principals: ["transaction.deploy"],
    });
    const issued = await certificate(taskId);
    expect(issued).toBeDefined();
    expect(await handler.execute(row, ctx)).toBeUndefined();
    expect(await certificate(taskId)).toEqual(issued);
    expect(await issuedAudits(holder)).toHaveLength(1);
    expect(await getTaskStatus(db, holder, taskId)).toMatchObject({ status: "done", result });
  });
});
