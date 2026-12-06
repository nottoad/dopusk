import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { KEYCLOAK_CONNECTOR_SCHEMA, type KeycloakExternalRef } from "@dopusk/connector-keycloak";
import {
  type Connector,
  type ConnectorAccount,
  ConnectorError,
  type ConnectorPerson,
  type ConnectorSchema,
  type ExternalMember,
  type ExternalObject,
  type GrantOptions,
  type MutationResult,
} from "@dopusk/connector-kit";
import {
  type Actor,
  createOnboarding,
  createOnboardingApprovalHook,
  createOutbox,
  createOutboxRegistry,
  decideRequestItemWithExtension,
  resolveOnboardingAccountStep,
  retryOnboardingAccount,
} from "@dopusk/core";
import {
  createApiBoss,
  type DopuskDatabase,
  grantAppRolePrivileges,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { createNotifier, createNotifyOutboxHandler } from "@dopusk/notify";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { registerGrantHandlers } from "../src/handlers/grants";
import { registerOnboardingAccountHandlers } from "../src/handlers/onboarding";
import { createWorker, type ResendEmailConnector, type WorkerRuntime } from "../src/index";

interface FakeAccountState {
  externalId: string;
  login: string;
  email: string;
  fullName: string;
  enabled: boolean;
  emailsSent: number;
}

class FakeOnboardingConnector implements ResendEmailConnector {
  readonly accountsByLogin = new Map<string, FakeAccountState>();
  readonly accountsById = new Map<string, FakeAccountState>();
  readonly memberships = new Map<string, Set<string>>();
  smtpConfigured = true;
  private seq = 0;

  describe(): ConnectorSchema<KeycloakExternalRef> {
    return KEYCLOAK_CONNECTOR_SCHEMA;
  }

  async check() {
    return { reachable: true as const, missingPermissions: [], warnings: [] };
  }

  async listObjects(): Promise<readonly ExternalObject[]> {
    return [];
  }

  async listMembers(object: string): Promise<readonly ExternalMember[]> {
    const ids = this.memberships.get(object);
    if (!ids) return [];
    return [...ids].map((externalId) => ({
      account: { externalId, login: this.accountsById.get(externalId)?.login },
      attrs: {},
    }));
  }

  async grant(
    account: ConnectorAccount,
    ref: KeycloakExternalRef,
    _options?: GrantOptions,
  ): Promise<MutationResult> {
    if (!this.accountsById.has(account.externalId)) {
      throw new ConnectorError("permanent", "account_missing", "Account missing");
    }
    const members = this.memberships.get(ref.object) ?? new Set<string>();
    if (members.has(account.externalId)) {
      return { result: "already" };
    }
    members.add(account.externalId);
    this.memberships.set(ref.object, members);
    return { result: "changed" };
  }

  async revoke(account: ConnectorAccount, ref: KeycloakExternalRef): Promise<MutationResult> {
    if (this.memberships.get(ref.object)?.delete(account.externalId)) {
      return { result: "changed" };
    }
    return { result: "already" };
  }

  async ensureAccount(person: ConnectorPerson) {
    if (!person.email?.trim()) {
      throw new ConnectorError("permanent", "email_missing", "Missing email");
    }
    if (!this.smtpConfigured) {
      throw new ConnectorError("permanent", "mail_not_configured", "SMTP not configured");
    }
    const existing = this.accountsByLogin.get(person.login);
    if (existing) {
      return {
        result: "already" as const,
        account: { externalId: existing.externalId, login: existing.login },
      };
    }
    this.seq += 1;
    const state: FakeAccountState = {
      externalId: `fake-kc-${this.seq}`,
      login: person.login,
      email: person.email.trim(),
      fullName: person.fullName,
      enabled: true,
      emailsSent: 1,
    };
    this.accountsByLogin.set(person.login, state);
    this.accountsById.set(state.externalId, state);
    return {
      result: "changed" as const,
      account: { externalId: state.externalId, login: state.login },
    };
  }

  async resendUpdatePasswordEmail(account: ConnectorAccount): Promise<void> {
    const state = this.accountsById.get(account.externalId);
    if (!state) {
      throw new ConnectorError("permanent", "account_missing", "Account missing");
    }
    state.emailsSent += 1;
  }

  async disableAccount(account: ConnectorAccount): Promise<MutationResult> {
    const state = this.accountsById.get(account.externalId);
    if (!state?.enabled) {
      return { result: "already" };
    }
    state.enabled = false;
    return { result: "changed" };
  }
}

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_APP_LANGUAGE: "en",
  DOPUSK_AUTH_REGISTRATION: "closed",
  DOPUSK_AUTH_ALLOWED_DOMAINS: "example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "worker-onboarding-session-secret-32b",
  DOPUSK_OIDC_CLIENT_SECRET: "worker-onboarding-oidc-secret-value",
  KC_WORKER_ONB_SECRET: "fake-kc-service-secret",
  ONB_WEBHOOK_URL: "https://notify.example.com/hook",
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
      clientSecret: KC_WORKER_ONB_SECRET
    reconcileCeiling: observe
outbox:
  retryLimit: 5
  retryDelay: 1000
  retryDelayMax: 2000
notify:
  channels:
    - name: admins
      adapter: webhook
      webhookUrlEnv: ONB_WEBHOOK_URL
  routes:
    "*": admins
`;

function makeWorkerConfig(): AppConfig {
  return loadConfig(TEST_ENV, { profile: "worker", yaml: TEST_YAML });
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await Bun.sleep(50);
  }
  throw new Error(`Timed out waiting after ${timeoutMs}ms`);
}

describe("worker onboarding end-to-end", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let apiBoss: PgBoss;
  let worker: WorkerRuntime;
  const clock = new ManualClock("2026-08-15T10:00:00.000Z");
  const connector = new FakeOnboardingConnector();
  const webhookCalls: Array<{ url: string; body: string }> = [];

  let admin1: Extract<Actor, { kind: "user" }>;
  let admin2: Extract<Actor, { kind: "user" }>;
  let admin3: Extract<Actor, { kind: "user" }>;
  let idpSystemId: string;
  let ent1Id: number;
  let ent2Id: number;
  let ent3PrivId: number;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);
    await testDb.ownerDb
      .insertInto("setting")
      .values({ key: "defaultLanguage", value: JSON.stringify("en"), revision: 1 })
      .execute();

    const config = makeWorkerConfig();
    await syncTargetSystems(db, config.systems);
    idpSystemId = (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "keycloak")
        .executeTakeFirstOrThrow()
    ).id;

    const seedAdmin = async (login: string, fullName: string) => {
      const person = await db
        .insertInto("person")
        .values({
          login,
          full_name: fullName,
          email: `${login}@example.com`,
          kind: "employee",
          status: "active",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const userId = `wrk-onb-${login}`;
      await db
        .insertInto("auth_user")
        .values({
          id: userId,
          name: fullName,
          email: `${login}@example.com`,
          role: "admin",
          person_id: person.id,
          locale: "en",
        })
        .execute();
      return {
        kind: "user" as const,
        userId,
        personId: Number(person.id),
        login,
        role: "admin" as const,
        locale: "en" as const,
      };
    };

    admin1 = await seedAdmin("wrk.onb.admin1", "Worker Admin 1");
    admin2 = await seedAdmin("wrk.onb.admin2", "Worker Admin 2");
    admin3 = await seedAdmin("wrk.onb.admin3", "Worker Admin 3");

    const seedEnt = async (
      code: string,
      name: string,
      approvalClass: "standard" | "privileged",
      approvalsRequired: 1 | 2 | null = null,
    ) =>
      Number(
        (
          await db
            .insertInto("entitlement")
            .values({
              system_id: idpSystemId,
              code,
              name,
              external_ref: JSON.stringify({ object: `/${code}` }),
              approval_class: approvalClass,
              approvals_required: approvalsRequired,
              is_requestable: true,
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id,
      );

    ent1Id = await seedEnt("group-alpha", "Group Alpha", "standard", 1);
    ent2Id = await seedEnt("group-beta", "Group Beta", "standard", 1);
    ent3PrivId = await seedEnt("group-gamma", "Group Gamma", "privileged", 2);

    apiBoss = createApiBoss(testDb.appUrl);
    apiBoss.on("error", () => {});
    await apiBoss.start();

    const workerBoss = createApiBoss(testDb.appUrl);
    const resolveConnector = (_code: string): Connector => connector;
    const registry = registerGrantHandlers(
      registerOnboardingAccountHandlers(
        createOutboxRegistry(),
        {
          config,
          resolveConnector,
          onSecretRejected: async () => {},
        },
        {
          config,
          boss: workerBoss,
        },
      ),
      {
        config,
        boss: workerBoss,
        resolveConnector,
        onSecretRejected: async () => {},
      },
    );
    registry.register(
      "notify",
      createNotifyOutboxHandler({
        config,
        fetch: async (input, init) => {
          webhookCalls.push({ url: String(input), body: String(init?.body ?? "") });
          return new Response(null, { status: 200 });
        },
      }),
    );

    worker = createWorker({
      config,
      db,
      clock,
      boss: workerBoss,
      registry,
      resolveConnector,
      schedules: [],
      port: 0,
      pollingIntervalSeconds: 0.5,
    });
    await worker.start();
  }, 120_000);

  afterAll(async () => {
    await worker?.stop().catch(() => {});
    await apiBoss?.stop().catch(() => {});
    await testDb?.stop();
  }, 60_000);

  it("completes 3-item onboarding with 1-of-3 then remaining 2 items without a second ensure_account", async () => {
    const config = makeWorkerConfig();
    const outbox = createOutbox({ boss: apiBoss, outboxConfig: config.outbox });
    const notifier = createNotifier({ boss: apiBoss, config });
    const onOnboardingFirstItemApproved = createOnboardingApprovalHook({ config, outbox });

    const created = await createOnboarding(
      db,
      admin1,
      {
        login: "alex.worker",
        fullName: "Alex Worker",
        email: "alex.worker@example.com",
        kind: "employee",
        justification: "Full stack onboarding",
        items: [
          { entitlementId: ent1Id, perpetual: true },
          { entitlementId: ent2Id, perpetual: true },
          { entitlementId: ent3PrivId },
        ],
      },
      { config, clock, notify: (trx, event) => notifier.notify(trx, event) },
    );

    const item1 = created.items.find((i) => i.entitlement.id === ent1Id);
    const item2 = created.items.find((i) => i.entitlement.id === ent2Id);
    const item3 = created.items.find((i) => i.entitlement.id === ent3PrivId);
    if (!item1 || !item2 || !item3) throw new Error("Missing items");

    // Before any approval: no account in connector.
    expect(connector.accountsByLogin.has("alex.worker")).toBe(false);

    // Step 1 of 2 on item3 does NOT create account.
    await decideRequestItemWithExtension(
      db,
      admin2,
      item3.id,
      { decision: "approved" },
      {
        clock,
        outbox,
        notify: (trx, event) => notifier.notify(trx, event),
        onOnboardingFirstItemApproved,
      },
      (trx, event) => notifier.notify(trx, event),
    );
    expect(connector.accountsByLogin.has("alex.worker")).toBe(false);

    // Approve item1 (1 of 3 fully approved) -> creates account, sends email, activates person & grant 1.
    await decideRequestItemWithExtension(
      db,
      admin2,
      item1.id,
      { decision: "approved" },
      {
        clock,
        outbox,
        notify: (trx, event) => notifier.notify(trx, event),
        onOnboardingFirstItemApproved,
      },
      (trx, event) => notifier.notify(trx, event),
    );

    await waitUntil(async () => {
      const grant1 = await db
        .selectFrom("access_grant")
        .select("status")
        .where("request_item_id", "=", String(item1.id))
        .executeTakeFirst();
      return grant1?.status === "active";
    });

    const personMid = await db
      .selectFrom("person")
      .select("status")
      .where("id", "=", String(created.beneficiary.id))
      .executeTakeFirstOrThrow();
    expect(personMid.status).toBe("active");

    const accountState = connector.accountsByLogin.get("alex.worker");
    expect(accountState).toBeDefined();
    expect(accountState?.emailsSent).toBe(1);
    expect(connector.memberships.get("/group-alpha")?.has(accountState?.externalId ?? "")).toBe(
      true,
    );

    // Items 2 and 3 are still pending; request is still pending.
    const reqMid = await db
      .selectFrom("request")
      .select("status")
      .where("id", "=", String(created.id))
      .executeTakeFirstOrThrow();
    expect(reqMid.status).toBe("pending");

    // Approve item2 and step 2 of item3 later -> grants appear without a second ensure_account.
    await decideRequestItemWithExtension(
      db,
      admin2,
      item2.id,
      { decision: "approved" },
      {
        clock,
        outbox,
        notify: (trx, event) => notifier.notify(trx, event),
        onOnboardingFirstItemApproved,
      },
      (trx, event) => notifier.notify(trx, event),
    );
    await decideRequestItemWithExtension(
      db,
      admin3,
      item3.id,
      { decision: "approved" },
      {
        clock,
        outbox,
        notify: (trx, event) => notifier.notify(trx, event),
        onOnboardingFirstItemApproved,
      },
      (trx, event) => notifier.notify(trx, event),
    );

    await waitUntil(async () => {
      const reqDone = await db
        .selectFrom("request")
        .select("status")
        .where("id", "=", String(created.id))
        .executeTakeFirstOrThrow();
      return reqDone.status === "completed";
    });

    const allGrants = await db
      .selectFrom("access_grant")
      .select("status")
      .where("person_id", "=", String(created.beneficiary.id))
      .execute();
    expect(allGrants).toHaveLength(3);
    expect(allGrants.every((g) => g.status === "active")).toBe(true);

    expect(connector.memberships.get("/group-beta")?.has(accountState?.externalId ?? "")).toBe(
      true,
    );
    expect(connector.memberships.get("/group-gamma")?.has(accountState?.externalId ?? "")).toBe(
      true,
    );
    expect(accountState?.emailsSent).toBe(1);

    const ensureTasks = await db
      .selectFrom("outbox_task")
      .select("id")
      .where("operation", "=", "ensure_account")
      .where("person_id", "=", String(created.beneficiary.id))
      .execute();
    expect(ensureTasks).toHaveLength(1);
  }, 60_000);

  it("marks onboarding failed and notifies admins when ensure_account fails, then completes on retry-account", async () => {
    const config = makeWorkerConfig();
    const outbox = createOutbox({ boss: apiBoss, outboxConfig: config.outbox });
    const notifier = createNotifier({ boss: apiBoss, config });
    const onOnboardingFirstItemApproved = createOnboardingApprovalHook({ config, outbox });

    connector.smtpConfigured = false;
    webhookCalls.length = 0;

    const created = await createOnboarding(
      db,
      admin1,
      {
        login: "fail.then.retry",
        fullName: "Fail Retry",
        email: "fail.retry@example.com",
        kind: "employee",
        justification: "Test account failure and retry",
        items: [{ entitlementId: ent1Id, perpetual: true }],
      },
      { config, clock, notify: (trx, event) => notifier.notify(trx, event) },
    );
    const item = created.items[0];
    if (!item) throw new Error("Missing item");

    // Use higher retryDelay on sync_grant in this test so ensure_account failure settles first.
    const slowGrantOutbox = {
      enqueue: (
        trx: Parameters<typeof outbox.enqueue>[0],
        task: Parameters<typeof outbox.enqueue>[1],
      ) =>
        outbox.enqueue(trx, {
          ...task,
          ...(task.operation === "sync_grant" ? { retryDelaySeconds: 60 } : {}),
        }),
    };
    await decideRequestItemWithExtension(
      db,
      admin2,
      item.id,
      { decision: "approved" },
      {
        clock,
        outbox: slowGrantOutbox,
        notify: (trx, event) => notifier.notify(trx, event),
        onOnboardingFirstItemApproved,
      },
      (trx, event) => notifier.notify(trx, event),
    );

    await waitUntil(async () => {
      const req = await db
        .selectFrom("request")
        .select("status")
        .where("id", "=", String(created.id))
        .executeTakeFirstOrThrow();
      return req.status === "failed";
    });

    await waitUntil(async () => {
      const notif = await db
        .selectFrom("notification")
        .select(["event", "status"])
        .where("event", "=", "account.failed")
        .where("dedupe_key", "like", `account.failed:${created.beneficiary.id}:%`)
        .executeTakeFirst();
      return notif?.status === "sent";
    });

    const stepFailed = await resolveOnboardingAccountStep(
      db,
      { kind: "onboarding", beneficiary_id: String(created.beneficiary.id) },
      config.auth.identitySystem,
    );
    expect(stepFailed?.status).toBe("failed");
    expect(stepFailed?.error).toBe("mail_not_configured");
    expect(webhookCalls.some((call) => call.body.includes("Account not created"))).toBe(true);

    // Fix SMTP and retry account creation.
    connector.smtpConfigured = true;
    const retryAccepted = await retryOnboardingAccount(db, admin1, created.id, {
      config,
      outbox,
      clock,
    });
    expect(retryAccepted.taskId).toBeGreaterThan(0);

    // Wait for retried ensure_account to finish, then trigger/wait for grant sync.
    await waitUntil(async () => {
      const task = await db
        .selectFrom("outbox_task")
        .select("status")
        .where("id", "=", String(retryAccepted.taskId))
        .executeTakeFirstOrThrow();
      return task.status === "done";
    });

    const personActive = await db
      .selectFrom("person")
      .select("status")
      .where("id", "=", String(created.beneficiary.id))
      .executeTakeFirstOrThrow();
    expect(personActive.status).toBe("active");
    expect(connector.accountsByLogin.has("fail.then.retry")).toBe(true);
  }, 60_000);
});
