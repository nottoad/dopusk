import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { openServiceCredential, type SealedRecipient } from "@dopusk/connector-kit";
import {
  grantServiceCredentialsResponseSchema,
  serviceCredentialPickupResponseSchema,
  taskAcceptedSchema,
  taskResponseSchema,
} from "@dopusk/contract";
import {
  type Actor,
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  issueServiceCredential,
  type OutboxTaskFor,
} from "@dopusk/core";
import { type DopuskDatabase, syncTargetSystems } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { createApiAuth, createApp } from "../src/index";
import { createTestBoss, prepareTestQueue } from "./boss";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const APP_ORIGIN = "https://dopusk.example.com";

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: APP_ORIGIN,
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "api-service-credentials-secret-32b",
  DOPUSK_OIDC_CLIENT_SECRET: "api-service-credentials-oidc-secret",
};

const TEST_YAML = `
env: test
app:
  baseUrl: ${APP_ORIGIN}
auth:
  providers:
    - id: keycloak
      name: Keycloak
      type: oidc
      issuer: https://idp.example.com/realms/main
      clientId: dopusk-web
      clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET
systems:
  - code: keycloak
    name: Keycloak
    type: keycloak
    connection:
      baseUrl: https://idp.example.com
      realm: main
    reconcileCeiling: observe
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://gitlab.example.com
      serviceCredentials:
        enabled: true
        scopes:
          - read_api
        maxLevel: developer
        maxDays: 30
    reconcileCeiling: observe
`;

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
  const x25519Pub = new Uint8Array(await crypto.subtle.exportKey("raw", x25519.publicKey));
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

describe("service credential pickup HTTP API (R5)", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  let config: AppConfig;
  let app: ReturnType<typeof createApp>;
  const clock = new ManualClock("2026-09-10T10:00:00.000Z");

  let glSystemId: string;
  let glEntId: string;
  const actors = new Map<string, Actor>();
  let ownerPersonId: string;
  let otherOwnerPersonId: string;
  let adminPersonId: string;
  let strangerPersonId: string;

  async function seedUser(login: string, role: "admin" | "user"): Promise<string> {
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
    const userId = `au-${login}`;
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
    actors.set(login, {
      kind: "user",
      userId,
      personId: Number(person.id),
      login,
      role,
    });
    return person.id;
  }

  async function seedServiceGrant(login: string, ownerId: string) {
    const svc = await db
      .insertInto("person")
      .values({
        login,
        full_name: `Bot ${login}`,
        kind: "service",
        status: "active",
        owner_id: ownerId,
        purpose: "CI token delivery test",
        created_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    actors.set(login, {
      kind: "user",
      userId: `synthetic-${login}`,
      personId: Number(svc.id),
      login,
      role: "user",
    });
    const grant = await db
      .insertInto("access_grant")
      .values({
        person_id: svc.id,
        entitlement_id: glEntId,
        origin: "bootstrap",
        status: "active",
        valid_from: new Date(clock.now().getTime() - 86_400_000),
        expires_at: new Date(clock.now().getTime() + 20 * 86_400_000),
        level: "developer",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const account = await db
      .insertInto("external_account")
      .values({
        system_id: glSystemId,
        external_id: `90${svc.id}`,
        login: `project_20_bot_${login}`,
        person_id: svc.id,
        created_by_dopusk: true,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const credential = await db
      .insertInto("service_credential")
      .values({
        grant_id: grant.id,
        external_account_id: account.id,
        external_id: `tok-initial-${svc.id}`,
        issued_at: clock.now(),
        expires_at: new Date(clock.now().getTime() + 20 * 86_400_000),
        issued_by: null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return { serviceId: svc.id, grantId: grant.id, credentialId: credential.id };
  }

  function callApi(actorKey: string, method: string, path: string, body?: unknown) {
    return app.handle(
      new Request(`${APP_ORIGIN}${path}`, {
        method,
        headers: {
          origin: APP_ORIGIN,
          "x-test-actor": actorKey,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
  }

  async function loadIssueTask(taskId: number): Promise<OutboxTaskFor<"issue_credential">> {
    const row = await db
      .selectFrom("outbox_task")
      .selectAll()
      .where("id", "=", String(taskId))
      .executeTakeFirstOrThrow();
    return {
      id: row.id,
      operation: "issue_credential",
      grantId: row.grant_id ?? "",
      personId: row.person_id,
      systemId: row.system_id,
      entitlementId: row.entitlement_id,
      notificationId: row.notification_id,
      driftEventId: row.drift_event_id,
      payload: row.payload as OutboxTaskFor<"issue_credential">["payload"],
      idempotencyKey: row.idempotency_key,
      status: row.status as "queued" | "done" | "failed",
      attempts: row.attempts,
      lastError: row.last_error,
      result: row.result,
      requestedBy: row.requested_by,
      createdAt: row.created_at,
      finishedAt: row.finished_at,
    };
  }

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    await prepareTestQueue(testDb);
    config = loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML });
    await syncTargetSystems(testDb.ownerDb, config.systems);
    boss = createTestBoss(testDb);

    const glSystem = await db
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", "gitlab")
      .executeTakeFirstOrThrow();
    glSystemId = glSystem.id;

    const ent = await db
      .insertInto("entitlement")
      .values({
        system_id: glSystemId,
        code: "gl-platform-api",
        name: "Platform API",
        external_ref: JSON.stringify({ object: "project:platform/api", level: "developer" }),
        reconcile_mode: "off",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    glEntId = ent.id;

    ownerPersonId = await seedUser("owner", "user");
    otherOwnerPersonId = await seedUser("owner2", "user");
    adminPersonId = await seedUser("admin", "admin");
    strangerPersonId = await seedUser("stranger", "user");
    expect(adminPersonId).toBeTruthy();
    expect(strangerPersonId).toBeTruthy();

    app = createApp({
      config,
      db,
      boss,
      clock,
      auth: createApiAuth({ config, db, clock }),
      resolveActor: async (request) =>
        actors.get(request.headers.get("x-test-actor") ?? "") ?? null,
    });
  }, 60_000);

  afterAll(async () => {
    await boss?.stop();
    await testDb?.stop();
  }, 30_000);

  it("criterion 1: restricts ordering and pickup to the current owner (404 for admin, S, stranger) and fails with owner_changed without rotating if owner changes before execution", async () => {
    const { serviceId, grantId } = await seedServiceGrant("svc-c1", ownerPersonId);
    const { recipient, recipientKey } = await createRecipient();

    // Admin (non-owner), S itself, and stranger all receive 404 on order.
    for (const caller of ["admin", "svc-c1", "stranger"]) {
      const deniedOrder = await callApi(caller, "POST", `/api/grants/${grantId}/credential`, {
        recipientKey,
      });
      expect(deniedOrder.status).toBe(404);
    }

    // Metadata endpoint is accessible to current owner and admin, 404 to stranger.
    expect((await callApi("owner", "GET", `/api/grants/${grantId}/credentials`)).status).toBe(200);
    const adminMeta = await callApi("admin", "GET", `/api/grants/${grantId}/credentials`);
    expect(adminMeta.status).toBe(200);
    expect(grantServiceCredentialsResponseSchema.parse(await adminMeta.json()).items).toHaveLength(
      1,
    );
    expect((await callApi("stranger", "GET", `/api/grants/${grantId}/credentials`)).status).toBe(
      404,
    );

    // Owner orders rotation and executes issuance -> sealed pickup created.
    const orderRes = await callApi("owner", "POST", `/api/grants/${grantId}/credential`, {
      recipientKey,
    });
    expect(orderRes.status).toBe(202);
    const { taskId } = taskAcceptedSchema.parse(await orderRes.json());

    const rotatedSecret = "glpat-rotated-c1-secret-value";
    const task = await loadIssueTask(taskId);
    const issued = await issueServiceCredential(
      task,
      {
        db,
        clock,
        signal: new AbortController().signal,
        attempt: 1,
        retryCount: 0,
        retryLimit: 2,
      },
      {
        rotate: async () => ({
          credentialId: "tok-rot-1",
          expiresAt: new Date("2026-10-10T00:00:00.000Z"),
          secret: rotatedSecret,
        }),
      },
    );

    const taskRes = await callApi("owner", "GET", `/api/tasks/${taskId}`);
    expect(taskRes.status).toBe(200);
    expect(taskResponseSchema.parse(await taskRes.json())).toMatchObject({
      operation: "issue_credential",
      status: "done",
      result: { credentialId: issued.credentialId },
    });

    // Admin, S itself, and stranger all receive 404 on pickup.
    for (const caller of ["admin", "svc-c1", "stranger"]) {
      const deniedPickup = await callApi(
        caller,
        "POST",
        `/api/service-credentials/${issued.credentialId}/pickup`,
      );
      expect(deniedPickup.status).toBe(404);
    }

    // Current owner claims the pickup once with Cache-Control: no-store and opens the secret.
    const pickupRes = await callApi(
      "owner",
      "POST",
      `/api/service-credentials/${issued.credentialId}/pickup`,
    );
    expect(pickupRes.status).toBe(200);
    expect(pickupRes.headers.get("cache-control")).toBe("no-store");
    const { sealed } = serviceCredentialPickupResponseSchema.parse(await pickupRes.json());
    const decrypted = await openServiceCredential(Buffer.from(sealed, "base64url"), recipient, {
      credentialId: String(issued.credentialId),
      grantId,
      taskId: String(taskId),
      ownerPersonId,
    });
    expect(decrypted).toBe(rotatedSecret);

    // Second order: owner changes between order and worker execution -> permanent owner_changed, zero rotations.
    const secondOrderRes = await callApi("owner", "POST", `/api/grants/${grantId}/credential`, {
      recipientKey,
    });
    expect(secondOrderRes.status).toBe(202);
    const { taskId: secondTaskId } = taskAcceptedSchema.parse(await secondOrderRes.json());

    const changeOwnerRes = await callApi(
      "admin",
      "PUT",
      `/api/admin/service-identities/${serviceId}/owner`,
      { ownerId: Number(otherOwnerPersonId) },
    );
    expect(changeOwnerRes.status).toBe(200);

    let rotateCalls = 0;
    const secondTask = await loadIssueTask(secondTaskId);
    await expect(
      issueServiceCredential(
        secondTask,
        {
          db,
          clock,
          signal: new AbortController().signal,
          attempt: 1,
          retryCount: 0,
          retryLimit: 2,
        },
        {
          rotate: async () => {
            rotateCalls += 1;
            return {
              credentialId: "should-not-happen",
              expiresAt: new Date("2026-10-10T00:00:00.000Z"),
              secret: "glpat-never",
            };
          },
        },
      ),
    ).rejects.toMatchObject({ kind: "permanent", code: "owner_changed" });
    expect(rotateCalls).toBe(0);
  });

  it("criterion 3: allows exactly one winner among concurrent pickups, rejects expired pickups with 404, and writes delivered_at and audit only on success", async () => {
    const { grantId } = await seedServiceGrant("svc-c3", ownerPersonId);
    const { recipientKey } = await createRecipient();

    // (a) Concurrent pickups: exactly one succeeds, delivered_at and service_credential.delivered written once.
    const order1 = await callApi("owner", "POST", `/api/grants/${grantId}/credential`, {
      recipientKey,
    });
    const { taskId: task1Id } = taskAcceptedSchema.parse(await order1.json());
    const issued1 = await issueServiceCredential(
      await loadIssueTask(task1Id),
      {
        db,
        clock,
        signal: new AbortController().signal,
        attempt: 1,
        retryCount: 0,
        retryLimit: 2,
      },
      {
        rotate: async () => ({
          credentialId: "tok-c3-race",
          expiresAt: new Date("2026-10-10T00:00:00.000Z"),
          secret: "glpat-c3-race-secret",
        }),
      },
    );

    const raceResponses = await Promise.all([
      callApi("owner", "POST", `/api/service-credentials/${issued1.credentialId}/pickup`),
      callApi("owner", "POST", `/api/service-credentials/${issued1.credentialId}/pickup`),
      callApi("owner", "POST", `/api/service-credentials/${issued1.credentialId}/pickup`),
      callApi("owner", "POST", `/api/service-credentials/${issued1.credentialId}/pickup`),
    ]);
    const statuses = raceResponses.map((r) => r.status).sort((a, b) => a - b);
    expect(statuses).toEqual([200, 404, 404, 404]);

    const cred1Row = await db
      .selectFrom("service_credential")
      .select("delivered_at")
      .where("id", "=", String(issued1.credentialId))
      .executeTakeFirstOrThrow();
    expect(cred1Row.delivered_at).not.toBeNull();

    const deliveredAudits1 = await db
      .selectFrom("audit_event")
      .select("id")
      .where("action", "=", AUDIT_ACTION.SERVICE_CREDENTIAL_DELIVERED)
      .where("object_type", "=", AUDIT_OBJECT_TYPE.SERVICE_CREDENTIAL)
      .where("object_id", "=", String(issued1.credentialId))
      .execute();
    expect(deliveredAudits1).toHaveLength(1);

    // (b) Expired pickup: returns 404 and leaves delivered_at null with zero delivered audit rows.
    const order2 = await callApi("owner", "POST", `/api/grants/${grantId}/credential`, {
      recipientKey,
    });
    const { taskId: task2Id } = taskAcceptedSchema.parse(await order2.json());
    const issued2 = await issueServiceCredential(
      await loadIssueTask(task2Id),
      {
        db,
        clock,
        signal: new AbortController().signal,
        attempt: 1,
        retryCount: 0,
        retryLimit: 2,
      },
      {
        rotate: async () => ({
          credentialId: "tok-c3-expired",
          expiresAt: new Date("2026-10-10T00:00:00.000Z"),
          secret: "glpat-c3-expired-secret",
        }),
      },
    );

    clock.advanceBy(5 * 60_000 + 1000);
    const expiredRes = await callApi(
      "owner",
      "POST",
      `/api/service-credentials/${issued2.credentialId}/pickup`,
    );
    expect(expiredRes.status).toBe(404);

    const cred2Row = await db
      .selectFrom("service_credential")
      .select("delivered_at")
      .where("id", "=", String(issued2.credentialId))
      .executeTakeFirstOrThrow();
    expect(cred2Row.delivered_at).toBeNull();

    const deliveredAudits2 = await db
      .selectFrom("audit_event")
      .select("id")
      .where("action", "=", AUDIT_ACTION.SERVICE_CREDENTIAL_DELIVERED)
      .where("object_type", "=", AUDIT_OBJECT_TYPE.SERVICE_CREDENTIAL)
      .where("object_id", "=", String(issued2.credentialId))
      .execute();
    expect(deliveredAudits2).toHaveLength(0);
  });
});
