import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { createGitLabConnector } from "@dopusk/connector-gitlab";
import { createGitLabStub, type GitLabStub } from "@dopusk/connector-gitlab/testing";
import { openServiceCredential, type SealedRecipient } from "@dopusk/connector-kit";
import {
  type Actor,
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  cleanUpCredentialPickups,
  createOutbox,
  createServiceIdentity,
  getTaskStatus,
  requestServiceCredential,
  updateAdminSettings,
} from "@dopusk/core";
import {
  createApiBoss,
  createWorkerBoss,
  type DopuskDatabase,
  grantAppRolePrivileges,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { createWorker, type WorkerRuntime } from "../src/index";

type UserActor = Extract<Actor, { kind: "user" }>;

type KemSubtle = SubtleCrypto & {
  generateKey(
    algorithm: "ML-KEM-768",
    extractable: false,
    usages: ["decapsulateBits"],
  ): Promise<CryptoKeyPair>;
  exportKey(format: "raw-public", key: CryptoKey): Promise<ArrayBuffer>;
};

async function createRecipient(): Promise<{ recipient: SealedRecipient; recipientKey: string }> {
  const subtle = crypto.subtle as KemSubtle;
  const mlKem = await subtle.generateKey("ML-KEM-768", false, ["decapsulateBits"]);
  const x25519 = await crypto.subtle.generateKey("X25519", false, ["deriveBits"]);
  const mlKemPub = new Uint8Array(await subtle.exportKey("raw-public", mlKem.publicKey));
  const x25519Pub = new Uint8Array(await subtle.exportKey("raw", x25519.publicKey));
  const publicKey = new Uint8Array(mlKemPub.length + x25519Pub.length);
  publicKey.set(mlKemPub);
  publicKey.set(x25519Pub, mlKemPub.length);
  return {
    recipient: {
      publicKey,
      mlKemPrivateKey: mlKem.privateKey,
      x25519PrivateKey: x25519.privateKey,
    },
    recipientKey: Buffer.from(publicKey).toString("base64url"),
  };
}

function buildConfig(gitlabUrl: string, gitlabToken: string): AppConfig {
  const env: Record<string, string> = {
    DOPUSK_ENV: "test",
    DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
    DOPUSK_APP_LANGUAGE: "en",
    DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
    DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
    DOPUSK_AUTH_SECRET: "worker-service-creds-session-secret-32b",
    DOPUSK_OIDC_CLIENT_SECRET: "worker-service-creds-oidc-secret",
    DOPUSK_KEYCLOAK_CLIENT_SECRET: "worker-service-creds-kc-secret",
    GITLAB_ADMIN_TOKEN: gitlabToken,
  };
  const yaml = `
env: test
app:
  baseUrl: https://dopusk.example.com
auth:
  providers:
    - id: keycloak
      name: Keycloak
      type: oidc
      issuer: https://idp.example.com/realms/main
      clientId: dopusk-web
      clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET
  identitySystem: keycloak
systems:
  - code: keycloak
    name: Keycloak
    type: keycloak
    connection:
      baseUrl: https://idp.example.com
      realm: main
      clientId: dopusk-svc
    secrets:
      clientSecretEnv: DOPUSK_KEYCLOAK_CLIENT_SECRET
    reconcileCeiling: enforce
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: ${gitlabUrl}
      oidcProvider: keycloak
      scope:
        projects:
          - platform/api
      serviceCredentials:
        enabled: true
        scopes:
          - read_api
        maxLevel: developer
        maxDays: 30
    secrets:
      tokenEnv: GITLAB_ADMIN_TOKEN
    reconcileCeiling: enforce
notify:
  channels:
    - name: test-log
      adapter: log
  routes:
    "*": test-log
outbox:
  retryLimit: 2
  retryDelay: 1s
  retryDelayMax: 1s
`;
  return loadConfig(env, { profile: "worker", yaml });
}

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 15_000,
  intervalMs = 50,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await Bun.sleep(intervalMs);
  }
  throw new Error(`Timed out waiting after ${timeoutMs}ms`);
}

describe("service credential worker rotation and sealing (R5)", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let apiBoss: PgBoss;
  let workerBoss: PgBoss | undefined;
  let worker: WorkerRuntime | undefined;
  let stub: GitLabStub;
  let config: AppConfig;
  let connector: ReturnType<typeof createGitLabConnector>;

  const clock = new ManualClock("2026-09-10T10:00:00.000Z");
  let gitlabSystemId: string;
  let projectEntId: string;
  let admin: UserActor;
  let owner: UserActor;
  const logLines: string[] = [];

  async function seedUser(login: string, role: "admin" | "user"): Promise<UserActor> {
    const person = await db
      .insertInto("person")
      .values({
        login,
        full_name: login,
        email: `${login}@example.com`,
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const userId = `u-${login}`;
    await db
      .insertInto("auth_user")
      .values({
        id: userId,
        name: login,
        email: `${login}@example.com`,
        email_verified: true,
        role,
        banned: false,
        person_id: person.id,
        locale: "en",
      })
      .execute();
    return { kind: "user", userId, personId: Number(person.id), login, role };
  }

  async function startTestWorker(): Promise<void> {
    workerBoss = createWorkerBoss(testDb.appUrl);
    workerBoss.on("error", () => {});
    const pushLog = (message: string, details?: unknown) => {
      logLines.push(`${message} ${JSON.stringify(details ?? {})}`);
    };
    const testLogger = {
      debug: pushLog,
      info: pushLog,
      warn: pushLog,
      error: pushLog,
      fatal: pushLog,
      child: () => testLogger,
    };
    worker = createWorker({
      config,
      db,
      clock,
      boss: workerBoss,
      port: 0,
      pollingIntervalSeconds: 0.5,
      resolveConnector: (code) => {
        if (code === "gitlab") return connector;
        throw new Error(`Unexpected connector: ${code}`);
      },
      schedules: [],
      logger: testLogger,
    });
    await worker.start();
  }

  async function provisionServiceGrant(login: string) {
    const svc = await createServiceIdentity(
      db,
      owner,
      { login, fullName: `Bot ${login}`, purpose: "R5 worker test" },
      { clock },
    );
    const grant = await db
      .insertInto("access_grant")
      .values({
        person_id: String(svc.id),
        entitlement_id: projectEntId,
        origin: "bootstrap",
        status: "pending",
        valid_from: clock.now(),
        expires_at: new Date(clock.now().getTime() + 20 * 86_400_000),
        level: "developer",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const outbox = createOutbox({ boss: apiBoss, outboxConfig: config.outbox });
    await db.transaction().execute((trx) =>
      outbox.enqueue(trx, {
        operation: "sync_grant",
        grantId: grant.id,
        grantStatus: "pending",
        expiresAt: new Date(clock.now().getTime() + 20 * 86_400_000),
      }),
    );

    await waitUntil(async () => {
      const row = await db
        .selectFrom("access_grant")
        .select("status")
        .where("id", "=", grant.id)
        .executeTakeFirst();
      return row?.status === "active";
    });

    const cred = await db
      .selectFrom("service_credential")
      .select(["id", "external_id", "external_account_id"])
      .where("grant_id", "=", grant.id)
      .where("revoked_at", "is", null)
      .executeTakeFirstOrThrow();
    return { serviceId: svc.id, grantId: grant.id, initialCred: cred };
  }

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);

    stub = createGitLabStub({
      token: "glpat-admin-r5-secret",
      projects: [
        {
          id: 20,
          name: "Service API",
          path: "api",
          path_with_namespace: "platform/api",
        },
      ],
    });
    config = buildConfig(stub.url, stub.state.token);
    await syncTargetSystems(testDb.ownerDb, config.systems);

    const glConfig = config.systems.find((s) => s.code === "gitlab");
    if (!glConfig) throw new Error("gitlab config missing");
    connector = createGitLabConnector(
      { connection: glConfig.connection, secrets: { tokenEnv: stub.state.token } },
      { now: () => clock.now().getTime() },
    );

    const glSystem = await db
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", "gitlab")
      .executeTakeFirstOrThrow();
    gitlabSystemId = glSystem.id;

    const ent = await db
      .insertInto("entitlement")
      .values({
        system_id: gitlabSystemId,
        code: "gl-platform-api",
        name: "Platform API",
        external_ref: JSON.stringify({ object: "project:platform/api", level: "developer" }),
        reconcile_mode: "enforce",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    projectEntId = ent.id;

    admin = await seedUser("admin", "admin");
    owner = await seedUser("owner", "user");
    await updateAdminSettings(
      db,
      admin,
      { settings: { serviceIdentitiesEnabled: true }, revision: 1 },
      { clock },
    );

    apiBoss = createApiBoss(testDb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();
    await startTestWorker();
  }, 60_000);

  afterEach(() => {
    stub.clearRequests();
    logLines.length = 0;
  });

  afterAll(async () => {
    await worker?.stop();
    await apiBoss?.stop();
    stub?.stop();
    await testDb?.stop();
  }, 30_000);

  it("criterion 2: rotates the GitLab token with explicit expiry, keeps the secret out of plaintext tables and logs, seals it only for the recipient key, and cleans up expired pickups without revoking", async () => {
    const { grantId, initialCred } = await provisionServiceGrant("svc-r5-c2");
    const { recipient, recipientKey } = await createRecipient();
    const { recipient: otherRecipient } = await createRecipient();
    const outbox = createOutbox({ boss: apiBoss, outboxConfig: config.outbox });
    const connectorSchemas = { gitlab: connector.describe() };

    stub.clearRequests();
    logLines.length = 0;

    const { taskId } = await requestServiceCredential(
      db,
      owner,
      Number(grantId),
      { recipientKey },
      { outbox, connectorSchemas, clock },
    );

    await waitUntil(async () => {
      const task = await db
        .selectFrom("outbox_task")
        .select("status")
        .where("id", "=", String(taskId))
        .executeTakeFirst();
      return task?.status === "done";
    });

    const taskStatus = await getTaskStatus(db, owner, taskId);
    expect(taskStatus.status).toBe("done");
    const newCredentialId = Number(taskStatus.result?.credentialId);
    expect(newCredentialId).toBeGreaterThan(Number(initialCred.id));

    // Verify GitLab rotate endpoint received an explicit expires_at and revoked the previous token.
    const rotateReqs = stub.requests.filter(
      (r) => r.method === "POST" && r.path.endsWith("/rotate"),
    );
    expect(rotateReqs).toHaveLength(1);
    expect((rotateReqs[0]?.body as { expires_at?: string })?.expires_at).toMatch(
      /^\d{4}-\d{2}-\d{2}$/,
    );

    const newCredRow = await db
      .selectFrom("service_credential")
      .select(["id", "external_id", "revoked_at", "issued_by"])
      .where("id", "=", String(newCredentialId))
      .executeTakeFirstOrThrow();
    expect(newCredRow.revoked_at).toBeNull();
    expect(newCredRow.issued_by).toBe(String(owner.personId));

    const stubRotatedToken = stub.state.accessTokens.get(Number(newCredRow.external_id));
    expect(stubRotatedToken?.active).toBe(true);
    const rawSecret = stubRotatedToken?.token ?? "";
    expect(rawSecret).toMatch(/^glpat-stub-/);

    // Zero plaintext secret in outbox_task, audit_event, notification, pgboss.job, and logs.
    const outboxDump = JSON.stringify(
      await db.selectFrom("outbox_task").select(["payload", "result", "last_error"]).execute(),
    );
    const auditDump = JSON.stringify(
      await db.selectFrom("audit_event").select(["action", "details"]).execute(),
    );
    const notifDump = JSON.stringify(
      await db.selectFrom("notification").select(["event", "payload"]).execute(),
    );
    const jobDump = JSON.stringify(
      (await testDb.ownerPool.query("SELECT data, output FROM pgboss.job")).rows,
    );
    const logsDump = logLines.join("\n");

    for (const haystack of [outboxDump, auditDump, notifDump, jobDump, logsDump]) {
      expect(haystack).not.toContain(rawSecret);
    }

    // Audit event service_credential.issued carries metadata without secrets.
    const issuedAudit = await db
      .selectFrom("audit_event")
      .select("details")
      .where("action", "=", AUDIT_ACTION.SERVICE_CREDENTIAL_ISSUED)
      .where("object_type", "=", AUDIT_OBJECT_TYPE.SERVICE_CREDENTIAL)
      .where("object_id", "=", String(newCredentialId))
      .executeTakeFirstOrThrow();
    expect(issuedAudit.details).toMatchObject({
      credentialId: newCredentialId,
      grantId: Number(grantId),
      systemCode: "gitlab",
      externalId: newCredRow.external_id,
      rotatedFrom: Number(initialCred.id),
    });

    // credential_pickup contains ciphertext (never plaintext secret) openable only by recipient key + context.
    const pickupRow = await db
      .selectFrom("credential_pickup")
      .select(["sealed", "owner_person_id", "expires_at"])
      .where("credential_id", "=", String(newCredentialId))
      .executeTakeFirstOrThrow();
    expect(pickupRow.owner_person_id).toBe(String(owner.personId));
    expect(pickupRow.sealed.includes(Buffer.from(rawSecret, "utf8"))).toBe(false);

    const sealCtx = {
      credentialId: String(newCredentialId),
      grantId,
      taskId: String(taskId),
      ownerPersonId: String(owner.personId),
    };
    expect(await openServiceCredential(pickupRow.sealed, recipient, sealCtx)).toBe(rawSecret);
    await expect(
      openServiceCredential(pickupRow.sealed, otherRecipient, sealCtx),
    ).rejects.toThrow();
    await expect(
      openServiceCredential(pickupRow.sealed, recipient, { ...sealCtx, taskId: "999999" }),
    ).rejects.toThrow();

    // Cleanup removes expired pickup without revoking the token in GitLab or service_credential.
    clock.advanceBy(5 * 60_000 + 1000);
    expect(await cleanUpCredentialPickups(db, { clock })).toBeGreaterThanOrEqual(1);
    const remainingPickup = await db
      .selectFrom("credential_pickup")
      .select("credential_id")
      .where("credential_id", "=", String(newCredentialId))
      .executeTakeFirst();
    expect(remainingPickup).toBeUndefined();
    expect(stub.state.accessTokens.get(Number(newCredRow.external_id))?.active).toBe(true);
    const afterCleanupCred = await db
      .selectFrom("service_credential")
      .select("revoked_at")
      .where("id", "=", String(newCredentialId))
      .executeTakeFirstOrThrow();
    expect(afterCleanupCred.revoked_at).toBeNull();
  }, 30_000);

  it("criterion 4: fails permanently with credential_inactive and creates no new bot when the GitLab token is inactive", async () => {
    const { grantId, initialCred } = await provisionServiceGrant("svc-r5-c4");
    const { recipientKey } = await createRecipient();
    const outbox = createOutbox({ boss: apiBoss, outboxConfig: config.outbox });
    const connectorSchemas = { gitlab: connector.describe() };

    // Revoke/deactivate the token directly in GitLab behind dopusk's back.
    const existingStubToken = stub.state.accessTokens.get(Number(initialCred.external_id));
    expect(existingStubToken).toBeDefined();
    if (existingStubToken) {
      existingStubToken.active = false;
      existingStubToken.revoked = true;
    }
    const usersBefore = stub.state.users.size;
    const tokensBefore = stub.state.accessTokens.size;
    stub.clearRequests();

    const { taskId } = await requestServiceCredential(
      db,
      owner,
      Number(grantId),
      { recipientKey },
      { outbox, connectorSchemas, clock },
    );

    await waitUntil(async () => {
      const task = await db
        .selectFrom("outbox_task")
        .select("status")
        .where("id", "=", String(taskId))
        .executeTakeFirst();
      return task?.status === "failed";
    });

    const taskStatus = await getTaskStatus(db, owner, taskId);
    expect(taskStatus.status).toBe("failed");
    expect(taskStatus.error).toBe("credential_inactive");
    expect(taskStatus.attempts).toBe(1);

    // No new bot user or access token created in GitLab.
    expect(stub.state.users.size).toBe(usersBefore);
    expect(stub.state.accessTokens.size).toBe(tokensBefore);
    expect(
      stub.requests.filter((r) => r.method === "POST" && r.path.endsWith("/access_tokens")),
    ).toHaveLength(0);
  }, 30_000);
});
