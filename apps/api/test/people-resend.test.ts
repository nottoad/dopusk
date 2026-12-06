import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { errorEnvelopeSchema, taskAcceptedSchema } from "@dopusk/contract";
import { type Actor, createOutbox } from "@dopusk/core";
import {
  createApiBoss,
  type DopuskDatabase,
  grantAppRolePrivileges,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import { createPeopleHandlers } from "../src/people";
import { createTestApp } from "./app";
import { createIdleBoss } from "./boss";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "api-resend-session-secret-32-bytes",
  DOPUSK_OIDC_CLIENT_SECRET: "api-resend-oidc-secret-value",
};

const TEST_YAML = `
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
    secrets:
      clientSecret: KC_RESEND_TEST_SECRET
    reconcileCeiling: observe
`;

function makeTestConfig(): AppConfig {
  return loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML });
}

describe("POST /api/people/:id/resend-invite", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let apiBoss: ReturnType<typeof createApiBoss>;
  const clock = new ManualClock("2026-06-22T09:00:00.000Z");

  let adminActor: Actor;
  let regularActor: Actor;
  let adminPersonId: number;
  let invitedPersonId: number;
  let noAccountPersonId: number;
  let disabledPersonId: number;
  let identitySystemId: string;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);
    db = testDb.appDb;

    const config = makeTestConfig();
    await syncTargetSystems(db, config.systems);
    identitySystemId = (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "keycloak")
        .executeTakeFirstOrThrow()
    ).id;

    const insertPerson = (values: {
      login: string;
      fullName: string;
      email: string;
      status?: "active" | "disabled";
    }) =>
      db
        .insertInto("person")
        .values({
          login: values.login,
          full_name: values.fullName,
          email: values.email,
          kind: "employee",
          status: values.status ?? "active",
          ...(values.status === "disabled"
            ? { disabled_at: new Date("2026-06-21T09:00:00.000Z") }
            : {}),
        })
        .returning("id")
        .executeTakeFirstOrThrow();

    const pAdmin = await insertPerson({
      login: "resend.admin",
      fullName: "Resend Admin",
      email: "resend.admin@example.com",
    });
    const pUser = await insertPerson({
      login: "resend.user",
      fullName: "Resend User",
      email: "resend.user@example.com",
    });
    const pInvited = await insertPerson({
      login: "resend.invited",
      fullName: "Resend Invited",
      email: "resend.invited@example.com",
    });
    const pNoAccount = await insertPerson({
      login: "resend.noaccount",
      fullName: "Resend Noaccount",
      email: "resend.noaccount@example.com",
    });
    const pDisabled = await insertPerson({
      login: "resend.disabled",
      fullName: "Resend Disabled",
      email: "resend.disabled@example.com",
      status: "disabled",
    });
    adminPersonId = Number(pAdmin.id);
    invitedPersonId = Number(pInvited.id);
    noAccountPersonId = Number(pNoAccount.id);
    disabledPersonId = Number(pDisabled.id);

    for (const { person, login } of [
      { person: pInvited, login: "resend.invited" },
      { person: pDisabled, login: "resend.disabled" },
    ]) {
      await db
        .insertInto("external_account")
        .values({
          system_id: identitySystemId,
          external_id: `kc-${login}`,
          login,
          person_id: person.id,
          created_by_dopusk: true,
        })
        .execute();
    }

    adminActor = {
      kind: "user",
      userId: "resend-admin",
      personId: adminPersonId,
      login: "resend.admin",
      role: "admin",
      locale: "en",
    };
    regularActor = {
      kind: "user",
      userId: "resend-user",
      personId: Number(pUser.id),
      login: "resend.user",
      role: "user",
      locale: "en",
    };

    apiBoss = createApiBoss(testDb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();
  }, 120_000);

  afterAll(async () => {
    await apiBoss?.stop().catch(() => {});
    await testDb?.stop();
  }, 60_000);

  function createPeopleTestApp(actorMap: Record<string, Actor>) {
    const resolveActor = async (request: Request) => {
      const key = request.headers.get("x-test-actor");
      return key ? (actorMap[key] ?? null) : null;
    };
    return createTestApp({
      boss: createIdleBoss(),
      config: makeTestConfig(),
      db,
      clock,
      resolveActor,
      handlers: {
        ...createPeopleHandlers({
          db,
          config: makeTestConfig(),
          clock,
          outbox: createOutbox({ boss: apiBoss }),
          resolveRequestActor: resolveActor,
        }),
      },
    });
  }

  const post = (app: ReturnType<typeof createPeopleTestApp>, personId: number, actor?: string) =>
    app.handle(
      new Request(`http://localhost/api/people/${personId}/resend-invite`, {
        method: "POST",
        ...(actor ? { headers: { "x-test-actor": actor } } : {}),
      }),
    );

  it("answers 401 without a session and 403 to a non-admin", async () => {
    const app = createPeopleTestApp({ admin: adminActor, user: regularActor });

    const anonymous = await post(app, invitedPersonId);
    expect(anonymous.status).toBe(401);
    expect(errorEnvelopeSchema.parse(await anonymous.json()).code).toBe("unauthenticated");

    const user = await post(app, invitedPersonId, "user");
    expect(user.status).toBe(403);
    expect(errorEnvelopeSchema.parse(await user.json()).code).toBe("forbidden");
  }, 60_000);

  it("answers 409 with a reason for a disabled person and for a person without an identity account", async () => {
    const app = createPeopleTestApp({ admin: adminActor });

    const missing = await post(app, 999_999, "admin");
    expect(missing.status).toBe(404);
    expect(errorEnvelopeSchema.parse(await missing.json()).code).toBe("not_found");

    const disabled = await post(app, disabledPersonId, "admin");
    expect(disabled.status).toBe(409);
    expect(errorEnvelopeSchema.parse(await disabled.json())).toMatchObject({
      code: "conflict",
      details: { reason: "person_disabled" },
    });

    const noAccount = await post(app, noAccountPersonId, "admin");
    expect(noAccount.status).toBe(409);
    expect(errorEnvelopeSchema.parse(await noAccount.json())).toMatchObject({
      code: "conflict",
      details: { reason: "account_missing" },
    });

    const tasks = await db.selectFrom("outbox_task").select("id").execute();
    const events = await db.selectFrom("audit_event").select("id").execute();
    expect(tasks).toHaveLength(0);
    expect(events).toHaveLength(0);
  }, 60_000);

  it("queues the email-only ensure_account task and an audit event in one request, deduplicating while queued", async () => {
    const app = createPeopleTestApp({ admin: adminActor });

    const correlationId = "88888888-8888-4888-8888-888888888888";
    const res = await app.handle(
      new Request(`http://localhost/api/people/${invitedPersonId}/resend-invite`, {
        method: "POST",
        headers: { "x-test-actor": "admin", "x-correlation-id": correlationId },
      }),
    );
    expect(res.status).toBe(202);
    const { taskId } = taskAcceptedSchema.parse(await res.json());

    const task = await db
      .selectFrom("outbox_task")
      .selectAll()
      .where("id", "=", String(taskId))
      .executeTakeFirstOrThrow();
    expect(task).toMatchObject({
      operation: "ensure_account",
      person_id: String(invitedPersonId),
      system_id: identitySystemId,
      payload: { resendEmail: true },
      idempotency_key: `ensure_account:${invitedPersonId}:${identitySystemId}:invite`,
      requested_by: String(adminPersonId),
      status: "queued",
    });

    const jobs = await sql<{ count: string }>`SELECT count(*)::text AS count FROM pgboss.job
      WHERE name = 'ensure_account' AND data->>'taskId' = ${String(taskId)}`.execute(
      testDb.ownerDb,
    );
    expect(jobs.rows[0]?.count).toBe("1");

    const events = await db
      .selectFrom("audit_event")
      .selectAll()
      .where("correlation_id", "=", correlationId)
      .execute();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: "connector.service_account",
      object_type: "person",
      object_id: String(invitedPersonId),
      actor_kind: "user",
      actor_login: "resend.admin",
      details: {
        operation: "resend_invite",
        systemCode: "keycloak",
        personId: invitedPersonId,
        externalId: "kc-resend.invited",
        taskId,
      },
    });

    const again = await post(app, invitedPersonId, "admin");
    expect(again.status).toBe(202);
    expect(taskAcceptedSchema.parse(await again.json()).taskId).toBe(taskId);
    expect(await db.selectFrom("outbox_task").select("id").execute()).toHaveLength(1);
  }, 60_000);
});
