import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import {
  type Connector,
  ConnectorError,
  type ConnectorPerson,
  type ConnectorSchema,
} from "@dopusk/connector-kit";
import { FAKE_CONNECTOR_SCHEMA, FakeConnector } from "@dopusk/connector-kit/testing";
import {
  type Actor,
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  createOutbox,
  decideRequestItemWithExtension,
} from "@dopusk/core";
import {
  createApiBoss,
  createWorkerBoss,
  grantAppRolePrivileges,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { createNotifier } from "@dopusk/notify";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { createWorker, type WorkerRuntime } from "../src/index";

// A non-sign-in system: account creation throws the queued failures one by one, then the refusal
// for as long as one is set, and creates the account when neither is left.
class AccountCreatingConnector extends FakeConnector {
  readonly failures: ConnectorError[] = [];
  refusal: ConnectorError | undefined;
  ensureCalls = 0;

  override describe(): ConnectorSchema<{ object: string }> {
    return { ...FAKE_CONNECTOR_SCHEMA, type: "fake-account", capabilities: ["ensureAccount"] };
  }

  async ensureAccount(person: ConnectorPerson) {
    this.ensureCalls += 1;
    const failure = this.failures.shift() ?? this.refusal;
    if (failure !== undefined) {
      throw failure;
    }
    const externalId = `u-${person.login}`;
    this.accounts.set(externalId, person.login);
    return { result: "changed" as const, account: { externalId, login: person.login } };
  }
}

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_APP_LANGUAGE: "en",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "worker-grants-account-secret-32-bytes",
  DOPUSK_OIDC_CLIENT_SECRET: "worker-grants-account-oidc-secret",
  DOPUSK_KEYCLOAK_CLIENT_SECRET: "worker-grants-account-kc-secret-value",
};

// An account task has two attempts (retryLimit: 1).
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
      clientId: dopusk-svc
    secrets:
      clientSecretEnv: DOPUSK_KEYCLOAK_CLIENT_SECRET
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://git.example.com
outbox:
  retryLimit: 1
  retryDelay: 1s
  retryDelayMax: 1s
notify:
  channels:
    - name: test-log
      adapter: log
  routes:
    "*": test-log
`;

// The grant's own task keeps retrying after the account task of the person has ended.
const GRANT_SYNC_RETRIES = 8;

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await Bun.sleep(100);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("worker sync_grant waiting for ensure_account", () => {
  let tdb: TestDatabase;
  let apiBoss: PgBoss;
  let worker: WorkerRuntime;
  let config: AppConfig;
  const clock = new ManualClock("2026-09-01T10:00:00.000Z");
  const gitlab = new AccountCreatingConnector({ groups: { "/team": "Team" } });

  let entitlementId: string;
  let requesterId: string;
  let approver: Actor;

  async function insertPerson(login: string): Promise<string> {
    return (
      await tdb.appDb
        .insertInto("person")
        .values({
          login,
          full_name: login,
          email: `${login}@example.com`,
          kind: "employee",
          status: "active",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
  }

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);

    config = loadConfig(TEST_ENV, { profile: "worker", yaml: TEST_YAML });
    await syncTargetSystems(tdb.appDb, config.systems);
    const gitlabSystemId = (
      await tdb.appDb
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "gitlab")
        .executeTakeFirstOrThrow()
    ).id;
    entitlementId = (
      await tdb.appDb
        .insertInto("entitlement")
        .values({
          system_id: gitlabSystemId,
          code: "team",
          name: "Team",
          external_ref: JSON.stringify({ object: "/team" }),
          approval_class: "standard",
          reconcile_mode: "observe",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    requesterId = await insertPerson("gaf.requester");
    const approverId = await insertPerson("gaf.approver");
    await tdb.appDb
      .insertInto("auth_user")
      .values({
        id: "gaf-approver-user",
        name: "gaf.approver",
        email: "gaf.approver@example.com",
        role: "admin",
        person_id: approverId,
        locale: "en",
      })
      .execute();
    approver = {
      kind: "user",
      userId: "gaf-approver-user",
      personId: Number(approverId),
      login: "gaf.approver",
      role: "admin",
      locale: "en",
    };

    apiBoss = createApiBoss(tdb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    const keycloak = new FakeConnector();
    const workerBoss = createWorkerBoss(tdb.appUrl, {
      superviseIntervalSeconds: 1,
      monitorIntervalSeconds: 1,
    });
    worker = createWorker({
      config,
      db: tdb.appDb,
      clock,
      boss: workerBoss,
      resolveConnector: (systemCode: string): Connector =>
        systemCode === "gitlab" ? gitlab : keycloak,
      schedules: [],
      port: 0,
      pollingIntervalSeconds: 0.5,
      logger: {
        info: () => {},
        error: () => {},
        warn: () => {},
        debug: () => {},
        fatal: () => {},
      },
    });
    await worker.start();
  }, 120_000);

  afterAll(async () => {
    await worker?.stop().catch(() => {});
    await apiBoss?.stop().catch(() => {});
    await tdb?.stop();
  }, 60_000);

  // An approved item for a person without an account in GitLab: its grant waits for ensure_account.
  async function approveGrantFor(login: string): Promise<{ grantId: string; personId: string }> {
    const personId = await insertPerson(login);
    const outbox = createOutbox({ boss: apiBoss, outboxConfig: config.outbox });
    const notifier = createNotifier({ boss: apiBoss, config, outboxConfig: config.outbox });
    const { itemId } = await tdb.appDb.transaction().execute(async (trx) => {
      const request = await trx
        .insertInto("request")
        .values({
          kind: "access",
          author_id: requesterId,
          beneficiary_id: personId,
          justification: "Need team",
          status: "pending",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const item = await trx
        .insertInto("request_item")
        .values({
          request_id: request.id,
          entitlement_id: entitlementId,
          kind: "grant",
          status: "pending",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return { itemId: item.id };
    });

    await decideRequestItemWithExtension(
      tdb.appDb,
      approver,
      Number(itemId),
      { decision: "approved" },
      {
        clock,
        outbox: {
          enqueue: (trx, task) =>
            outbox.enqueue(trx, {
              ...task,
              ...(task.operation === "sync_grant" ? { retryLimit: GRANT_SYNC_RETRIES } : {}),
            }),
        },
        notify: (trx, event) => notifier.notify(trx, event),
      },
      async () => {},
    );

    const grantId = (
      await tdb.appDb
        .selectFrom("access_grant")
        .select("id")
        .where("request_item_id", "=", itemId)
        .executeTakeFirstOrThrow()
    ).id;
    return { grantId, personId };
  }

  async function grantStatus(grantId: string): Promise<string | undefined> {
    return (
      await tdb.appDb
        .selectFrom("access_grant")
        .select("status")
        .where("id", "=", grantId)
        .executeTakeFirst()
    )?.status;
  }

  // No task of the grant or of the person's account is queued or retrying, and the grant has left `pending`.
  async function grantSettled(grantId: string, personId: string): Promise<boolean> {
    if ((await grantStatus(grantId)) === "pending") {
      return false;
    }
    const open = await tdb.appDb
      .selectFrom("outbox_task")
      .select("id")
      .where((eb) =>
        eb.or([
          eb("grant_id", "=", grantId),
          eb.and([eb("operation", "=", "ensure_account"), eb("person_id", "=", personId)]),
        ]),
      )
      .where("status", "=", "queued")
      .execute();
    return open.length === 0;
  }

  async function failedEvents(grantId: string) {
    const audit = await tdb.appDb
      .selectFrom("audit_event")
      .select("details")
      .where("object_type", "=", AUDIT_OBJECT_TYPE.ACCESS_GRANT)
      .where("object_id", "=", grantId)
      .where("action", "=", AUDIT_ACTION.GRANT_FAILED)
      .execute();
    const notifications = await tdb.appDb
      .selectFrom("notification")
      .select("payload")
      .where("event", "=", "grant.failed")
      .where("dedupe_key", "like", `grant.failed:${grantId}:%`)
      .execute();
    return { audit, notifications };
  }

  async function accountTasks(personId: string): Promise<{ status: string }[]> {
    return tdb.appDb
      .selectFrom("outbox_task")
      .select("status")
      .where("operation", "=", "ensure_account")
      .where("person_id", "=", personId)
      .orderBy("id", "asc")
      .execute();
  }

  it("fails the waiting grant with the reason of a permanently refused account creation, which runs once", async () => {
    gitlab.refusal = new ConnectorError("permanent", "system_denied", "Service account is denied");
    const callsBefore = gitlab.ensureCalls;
    const { grantId, personId } = await approveGrantFor("gaf.refused");

    await waitUntil(() => grantSettled(grantId, personId), 30_000);

    expect(await grantStatus(grantId)).toBe("failed");

    const { audit, notifications } = await failedEvents(grantId);
    expect(audit).toHaveLength(1);
    expect(audit[0]?.details).toMatchObject({ reason: "system_denied" });
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.payload).toMatchObject({ reasonCode: "system_denied" });

    expect(gitlab.ensureCalls - callsBefore).toBe(1);
    expect(await accountTasks(personId)).toEqual([{ status: "failed" }]);
  }, 60_000);

  it("keeps the grant waiting through a retryable account failure until a new account task succeeds", async () => {
    // More than the two attempts of an account task: the task fails for good, as an outage would end it.
    const unavailable = () =>
      new ConnectorError("retryable", "system_unavailable", "GitLab is unavailable");
    gitlab.refusal = undefined;
    gitlab.failures.push(unavailable(), unavailable());
    const callsBefore = gitlab.ensureCalls;
    const { grantId, personId } = await approveGrantFor("gaf.retryable");

    await waitUntil(() => grantSettled(grantId, personId), 30_000);

    expect(await grantStatus(grantId)).toBe("active");

    const { audit, notifications } = await failedEvents(grantId);
    expect(audit).toHaveLength(0);
    expect(notifications).toHaveLength(0);

    expect(gitlab.ensureCalls - callsBefore).toBe(3);
    expect(await accountTasks(personId)).toEqual([{ status: "failed" }, { status: "done" }]);
  }, 60_000);
});
