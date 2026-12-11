import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import {
  KEYCLOAK_CONNECTOR_SCHEMA,
  type KeycloakExternalRef,
} from "@dopusk/connector-keycloak/schema";
import {
  type AccountResult,
  type Connector,
  type ConnectorAccount,
  ConnectorError,
  type ConnectorErrorReason,
  type ConnectorPerson,
  type ConnectorSchema,
  type ExternalObject,
  type MutationResult,
} from "@dopusk/connector-kit";
import {
  type Actor,
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  createOutbox,
  decideRequestItemWithExtension,
  enqueueOutboxTask,
  getPersonCard,
  getRequestTimelineDetail,
  offboardPerson,
  retryOffboarding,
  retryRequestOffboarding,
} from "@dopusk/core";
import {
  createApiBoss,
  createWorkerBoss,
  type DopuskDatabase,
  grantAppRolePrivileges,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { createNotifier } from "@dopusk/notify";
import { initObservability, type ObservabilityRuntime } from "@dopusk/observability";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { createWorker, type WorkerRuntime } from "../src/index";

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_APP_LANGUAGE: "en",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "worker-offboard-session-secret-32b",
  DOPUSK_OIDC_CLIENT_SECRET: "worker-offboard-oidc-secret-val",
  KC_WORKER_OFFBOARD_SECRET: "test-kc-worker-offboard-secret",
  GL_WORKER_OFFBOARD_TOKEN: "test-gl-worker-offboard-token",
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
      clientSecret: KC_WORKER_OFFBOARD_SECRET
    reconcileCeiling: observe
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://git.example.com
    secrets:
      tokenEnv: GL_WORKER_OFFBOARD_TOKEN
    reconcileCeiling: observe
outbox:
  retryLimit: 1
  retryDelay: 1s
  retryDelayMax: 2s
notify:
  channels:
    - name: test-log
      adapter: log
  routes:
    "*": test-log
`;

class StubSystemConnector implements Connector {
  readonly schema: ConnectorSchema<KeycloakExternalRef>;
  readonly accounts = new Map<string, { externalId: string; login: string; disabled: boolean }>();
  readonly memberships = new Map<string, Set<string>>();
  // Direct roles held by external ID; the refused ones stay and are reported with a reason.
  readonly directRoles = new Map<string, string[]>();
  readonly refusedDirectRoles = new Set<string>();
  readonly directRoleRemovalAccountDisabledStates: boolean[] = [];
  failRevoke: ConnectorError | undefined;
  objects: ExternalObject[] = [];
  readonly failRevokeByObject = new Map<string, ConnectorError>();
  readonly failRevokeOnceByObject = new Map<string, ConnectorError>();
  failDisable: ConnectorError | undefined;
  // Accounts deleted in the system itself: the system answers "not found" for them.
  readonly goneAccountIds = new Set<string>();
  grantHook: (() => Promise<void>) | undefined;
  revokeHook: (() => Promise<void>) | undefined;
  disableHook: (() => Promise<void>) | undefined;
  ensureCalls = 0;
  disableCalls = 0;
  removeDirectRolesCalls = 0;

  constructor(type: "keycloak" | "gitlab") {
    this.schema = {
      ...KEYCLOAK_CONNECTOR_SCHEMA,
      type,
    };
  }

  describe(): ConnectorSchema<KeycloakExternalRef> {
    return this.schema;
  }

  async check() {
    return { reachable: true as const, missingPermissions: [], warnings: [] };
  }

  async listObjects() {
    return this.objects;
  }

  async listMembers(object: string) {
    const members = this.memberships.get(object) ?? new Set<string>();
    return [...members].map((id) => ({ account: { externalId: id }, attrs: {} }));
  }

  async grant(account: ConnectorAccount, ref: KeycloakExternalRef): Promise<MutationResult> {
    await this.grantHook?.();
    const set = this.memberships.get(ref.object) ?? new Set<string>();
    if (set.has(account.externalId)) {
      return { result: "already" };
    }
    set.add(account.externalId);
    this.memberships.set(ref.object, set);
    return { result: "changed" };
  }

  async revoke(account: ConnectorAccount, ref: KeycloakExternalRef): Promise<MutationResult> {
    await this.revokeHook?.();
    const onceFault = this.failRevokeOnceByObject.get(ref.object);
    if (onceFault) {
      this.failRevokeOnceByObject.delete(ref.object);
      throw onceFault;
    }
    const objectFault = this.failRevokeByObject.get(ref.object);
    if (objectFault) {
      throw objectFault;
    }
    if (this.failRevoke) {
      throw this.failRevoke;
    }
    const set = this.memberships.get(ref.object);
    if (!set?.has(account.externalId)) {
      return { result: "already" };
    }
    set.delete(account.externalId);
    return { result: "changed" };
  }

  async ensureAccount(person: ConnectorPerson): Promise<AccountResult> {
    this.ensureCalls += 1;
    const existing = this.accounts.get(person.login);
    if (existing) {
      return {
        result: "already",
        account: { externalId: existing.externalId, login: existing.login },
      };
    }
    const created = {
      externalId: `${this.schema.type}-${person.login}`,
      login: person.login,
      disabled: false,
    };
    this.accounts.set(person.login, created);
    return {
      result: "changed",
      account: { externalId: created.externalId, login: created.login },
    };
  }

  async disableAccount(account: ConnectorAccount): Promise<MutationResult> {
    this.disableCalls += 1;
    await this.disableHook?.();
    if (this.failDisable) {
      throw this.failDisable;
    }
    if (this.goneAccountIds.has(account.externalId)) {
      throw new ConnectorError("permanent", "account_missing", "Account not found");
    }
    for (const entry of this.accounts.values()) {
      if (entry.externalId === account.externalId) {
        if (entry.disabled) {
          return { result: "already" };
        }
        entry.disabled = true;
        return { result: "changed" };
      }
    }
    return { result: "already" };
  }

  async removeAccountDirectRoles(account: ConnectorAccount) {
    this.removeDirectRolesCalls += 1;
    const entry = [...this.accounts.values()].find(
      (item) => item.externalId === account.externalId,
    );
    const isDisabled = entry ? entry.disabled : true;
    this.directRoleRemovalAccountDisabledStates.push(isDisabled);
    if (!isDisabled) {
      throw new Error("removeAccountDirectRoles called before account was disabled");
    }
    const roles = this.directRoles.get(account.externalId) ?? [];
    const removed = roles.filter((role) => !this.refusedDirectRoles.has(role)).sort();
    const remainingRoles = roles.filter((role) => this.refusedDirectRoles.has(role));
    this.directRoles.set(account.externalId, remainingRoles);
    const reason: ConnectorErrorReason = "system_denied";
    return {
      removedDirectRoles: removed,
      remainingDirectRoles: remainingRoles
        .map((role) => ({ role, reason }))
        .sort((a, b) => a.role.localeCompare(b.role)),
      hasRetryableFailure: false,
    };
  }
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await Bun.sleep(50);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("Offboarding end-to-end (createApp + worker + fake connectors)", () => {
  let tdb: TestDatabase;
  let db: DopuskDatabase;
  let config: AppConfig;
  let apiBoss: PgBoss;
  let worker: WorkerRuntime;
  let observability: ObservabilityRuntime;

  const clock = new ManualClock("2026-10-20T09:00:00.000Z");
  const kcConnector = new StubSystemConnector("keycloak");
  const glConnector = new StubSystemConnector("gitlab");

  let kcSystemId: string;
  let glSystemId: string;
  let adminActor: Actor;
  let adminPersonId: string;

  const kcEntIds: string[] = [];
  const glEntIds: string[] = [];

  function makeConfig(): AppConfig {
    return loadConfig(TEST_ENV, { profile: "worker", yaml: TEST_YAML });
  }

  beforeAll(async () => {
    tdb = await createTestDatabase();
    db = tdb.appDb;
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);

    config = makeConfig();
    await syncTargetSystems(db, config.systems);

    kcSystemId = (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "keycloak")
        .executeTakeFirstOrThrow()
    ).id;
    glSystemId = (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "gitlab")
        .executeTakeFirstOrThrow()
    ).id;

    for (let i = 1; i <= 3; i += 1) {
      const ent = await db
        .insertInto("entitlement")
        .values({
          system_id: kcSystemId,
          code: `kc-group-${i}`,
          name: `KC Group ${i}`,
          external_ref: { object: `/kc-${i}` },
          approval_class: "standard",
          term_policy: "perpetual",
          reconcile_mode: "observe",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      kcEntIds.push(ent.id);
    }

    for (let i = 1; i <= 2; i += 1) {
      const ent = await db
        .insertInto("entitlement")
        .values({
          system_id: glSystemId,
          code: `gl-group-${i}`,
          name: `GL Group ${i}`,
          external_ref: { object: `/gl-${i}` },
          approval_class: "standard",
          term_policy: "perpetual",
          reconcile_mode: "observe",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      glEntIds.push(ent.id);
    }

    const admin = await db
      .insertInto("person")
      .values({
        login: "w.offboard.admin",
        full_name: "Worker Offboard Admin",
        email: "w.offboard.admin@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    adminPersonId = admin.id;
    await db
      .insertInto("auth_user")
      .values({
        id: "w-off-admin",
        name: "Worker Offboard Admin",
        email: "w.offboard.admin@example.com",
        email_verified: true,
        role: "admin",
        banned: false,
        person_id: admin.id,
        locale: "en",
      })
      .execute();

    adminActor = {
      kind: "user",
      userId: "w-off-admin",
      personId: Number(admin.id),
      login: "w.offboard.admin",
      role: "admin",
      locale: "en",
    };

    observability = await initObservability({
      component: "worker",
      config,
      enableMetricsServer: false,
    });

    apiBoss = createApiBoss(tdb.appUrl);
    await apiBoss.start();

    const workerBoss = createWorkerBoss(tdb.appUrl, {
      superviseIntervalSeconds: 1,
      monitorIntervalSeconds: 1,
    });

    worker = createWorker({
      config,
      db,
      clock,
      boss: workerBoss,
      port: 0,
      schedules: [],
      pollingIntervalSeconds: 0.5,
      localConcurrency: 4,
      observability,
      resolveConnector: (code) => {
        if (code === "keycloak") return kcConnector;
        if (code === "gitlab") return glConnector;
        throw new Error(`Unexpected system ${code}`);
      },
    });
    await worker.start();
  }, 120_000);

  afterAll(async () => {
    await worker?.stop().catch(() => {});
    await apiBoss?.stop().catch(() => {});
    await observability?.shutdown().catch(() => {});
    await tdb?.stop();
  }, 60_000);

  function offboardOptions() {
    const outbox = createOutbox({ boss: apiBoss, outboxConfig: config.outbox });
    const notifier = createNotifier({ boss: apiBoss, config });
    return {
      clock,
      outbox,
      connectorSchemas: {
        keycloak: kcConnector.describe(),
        gitlab: glConnector.describe(),
      },
      notify: (
        trx: Parameters<typeof notifier.notify>[0],
        event: Parameters<typeof notifier.notify>[1],
      ) => notifier.notify(trx, event),
    };
  }

  it("offboards a person with 5 grants across 2 systems via worker, disables accounts, revokes all grants with reason offboarding, completes request, notifies admins, and records metric", async () => {
    kcConnector.failRevoke = undefined;
    kcConnector.failDisable = undefined;
    glConnector.failRevoke = undefined;
    glConnector.failDisable = undefined;

    const person = await db
      .insertInto("person")
      .values({
        login: "alice.five",
        full_name: "Alice Five",
        email: "alice.five@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    kcConnector.accounts.set("alice.five", {
      externalId: "kc-alice-5",
      login: "alice.five",
      disabled: false,
    });
    glConnector.accounts.set("alice.five", {
      externalId: "gl-alice-5",
      login: "alice.five",
      disabled: false,
    });

    await db
      .insertInto("external_account")
      .values([
        {
          system_id: kcSystemId,
          external_id: "kc-alice-5",
          login: "alice.five",
          person_id: person.id,
        },
        {
          system_id: glSystemId,
          external_id: "gl-alice-5",
          login: "alice.five",
          person_id: person.id,
        },
      ])
      .execute();

    for (const [i, entitlementId] of kcEntIds.entries()) {
      kcConnector.memberships.set(`/kc-${i + 1}`, new Set(["kc-alice-5"]));
      await db
        .insertInto("access_grant")
        .values({
          person_id: person.id,
          entitlement_id: entitlementId,
          origin: "import",
          status: i === 2 ? "pending" : "active",
          valid_from: clock.now(),
        })
        .execute();
    }
    for (const [i, entitlementId] of glEntIds.entries()) {
      glConnector.memberships.set(`/gl-${i + 1}`, new Set(["gl-alice-5"]));
      await db
        .insertInto("access_grant")
        .values({
          person_id: person.id,
          entitlement_id: entitlementId,
          origin: "import",
          status: "active",
          valid_from: clock.now(),
        })
        .execute();
    }

    const reqDetail = await offboardPerson(
      db,
      adminActor,
      Number(person.id),
      { justification: "Employee left" },
      offboardOptions(),
    );
    expect(reqDetail.status).toBe("in_progress");

    await waitUntil(async () => {
      const row = await db
        .selectFrom("request")
        .select(["status"])
        .where("id", "=", String(reqDetail.id))
        .executeTakeFirst();
      return row?.status === "completed";
    });

    expect(kcConnector.accounts.get("alice.five")?.disabled).toBe(true);
    expect(glConnector.accounts.get("alice.five")?.disabled).toBe(true);
    for (let i = 0; i < 3; i += 1) {
      expect(kcConnector.memberships.get(`/kc-${i + 1}`)?.has("kc-alice-5")).toBe(false);
    }
    for (let i = 0; i < 2; i += 1) {
      expect(glConnector.memberships.get(`/gl-${i + 1}`)?.has("gl-alice-5")).toBe(false);
    }

    const grants = await db
      .selectFrom("access_grant")
      .select(["status", "revoke_reason"])
      .where("person_id", "=", person.id)
      .execute();
    expect(grants).toHaveLength(5);
    expect(grants.every((g) => g.status === "revoked" && g.revoke_reason === "offboarding")).toBe(
      true,
    );

    const card = await getPersonCard(db, adminActor, Number(person.id), { clock });
    expect(card.offboarding?.status).toBe("completed");
    expect(card.offboarding?.accounts).toHaveLength(2);
    expect(card.offboarding?.accounts.every((a) => a.status === "done")).toBe(true);
    expect(card.offboarding?.grants).toHaveLength(5);
    expect(card.offboarding?.grants.every((g) => g.status === "revoked")).toBe(true);

    const notif = await db
      .selectFrom("notification")
      .select(["event", "payload"])
      .where("dedupe_key", "=", `offboarding.completed:${reqDetail.id}:completed`)
      .executeTakeFirst();
    expect(notif?.event).toBe("offboarding.completed");
    expect(notif?.payload).toMatchObject({
      personId: Number(person.id),
      revokedCount: 5,
      failedCount: 0,
    });

    const metricsText = await observability.collectMetricsText();
    expect(metricsText).toContain("offboarding_to_revoked_duration_seconds");
  }, 30_000);

  it("completes the offboarding request when an account was deleted in the system", async () => {
    kcConnector.failRevoke = undefined;
    kcConnector.failDisable = undefined;
    glConnector.failRevoke = undefined;
    glConnector.failDisable = undefined;

    const person = await db
      .insertInto("person")
      .values({
        login: "carol.gone",
        full_name: "Carol Gone",
        email: "carol.gone@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    kcConnector.accounts.set("carol.gone", {
      externalId: "kc-carol-gone",
      login: "carol.gone",
      disabled: false,
    });
    glConnector.accounts.set("carol.gone", {
      externalId: "gl-carol-gone",
      login: "carol.gone",
      disabled: false,
    });
    kcConnector.goneAccountIds.add("kc-carol-gone");
    await db
      .insertInto("external_account")
      .values([
        {
          system_id: kcSystemId,
          external_id: "kc-carol-gone",
          login: "carol.gone",
          person_id: person.id,
        },
        {
          system_id: glSystemId,
          external_id: "gl-carol-gone",
          login: "carol.gone",
          person_id: person.id,
        },
      ])
      .execute();

    const reqDetail = await offboardPerson(
      db,
      adminActor,
      Number(person.id),
      { justification: "Employee left" },
      offboardOptions(),
    );

    await waitUntil(async () => {
      const row = await db
        .selectFrom("request")
        .select(["status"])
        .where("id", "=", String(reqDetail.id))
        .executeTakeFirst();
      return row?.status === "completed" || row?.status === "failed";
    });
    const request = await db
      .selectFrom("request")
      .select(["status"])
      .where("id", "=", String(reqDetail.id))
      .executeTakeFirstOrThrow();
    expect(request.status).toBe("completed");

    const card = await getPersonCard(db, adminActor, Number(person.id), { clock });
    expect(card.offboarding?.accounts).toHaveLength(2);
    expect(card.offboarding?.accounts.every((a) => a.status === "done")).toBe(true);
    const accounts = await db
      .selectFrom("external_account")
      .select(["disabled_at"])
      .where("person_id", "=", person.id)
      .execute();
    expect(accounts.every((a) => a.disabled_at !== null)).toBe(true);
  }, 30_000);

  it("revokes a grant approved moments before offboarding (including in-flight sync_grant), handles revoking without an account, and skips ensure_account for disabled people", async () => {
    const firstKcEntId = kcEntIds[0];
    const firstGlEntId = glEntIds[0];
    if (!firstKcEntId || !firstGlEntId) {
      throw new Error("Missing seeded entitlements");
    }

    const person = await db
      .insertInto("person")
      .values({
        login: "bob.race",
        full_name: "Bob Race",
        email: "bob.race@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    kcConnector.accounts.set("bob.race", {
      externalId: "kc-bob-race",
      login: "bob.race",
      disabled: false,
    });
    await db
      .insertInto("external_account")
      .values({
        system_id: kcSystemId,
        external_id: "kc-bob-race",
        login: "bob.race",
        person_id: person.id,
      })
      .execute();

    // Grant with NO external account in GitLab -> must become revoked immediately on offboard.
    await db
      .insertInto("access_grant")
      .values({
        person_id: person.id,
        entitlement_id: firstGlEntId,
        origin: "import",
        status: "active",
        valid_from: clock.now(),
      })
      .execute();

    // Pending request approved moments before offboarding.
    const req = await db
      .insertInto("request")
      .values({
        kind: "access",
        author_id: person.id,
        beneficiary_id: person.id,
        justification: "Need KC",
        status: "pending",
        created_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const item = await db
      .insertInto("request_item")
      .values({
        request_id: req.id,
        entitlement_id: firstKcEntId,
        kind: "grant",
        status: "pending",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    let signalGrantEntered!: () => void;
    const grantEntered = new Promise<void>((resolve) => {
      signalGrantEntered = resolve;
    });
    let releaseGrantGate!: () => void;
    const grantGate = new Promise<void>((resolve) => {
      releaseGrantGate = resolve;
    });
    kcConnector.grantHook = async () => {
      signalGrantEntered();
      await grantGate;
    };

    const outbox = createOutbox({ boss: apiBoss });
    await decideRequestItemWithExtension(
      db,
      adminActor,
      Number(item.id),
      { decision: "approved" },
      { clock, outbox, notify: async () => {} },
      async () => {},
    );

    await grantEntered;

    let offReq: Awaited<ReturnType<typeof offboardPerson>>;
    const gateTimer = setTimeout(() => {
      kcConnector.grantHook = undefined;
      releaseGrantGate();
    }, 200);
    try {
      offReq = await offboardPerson(
        db,
        adminActor,
        Number(person.id),
        { justification: "Immediate exit" },
        offboardOptions(),
      );
    } finally {
      clearTimeout(gateTimer);
      kcConnector.grantHook = undefined;
      releaseGrantGate();
    }

    await waitUntil(async () => {
      const row = await db
        .selectFrom("request")
        .select("status")
        .where("id", "=", String(offReq.id))
        .executeTakeFirst();
      return row?.status === "completed";
    });

    // Access does not remain granted in the connector.
    expect(kcConnector.memberships.get("/kc-1")?.has("kc-bob-race") ?? false).toBe(false);
    const grants = await db
      .selectFrom("access_grant")
      .select(["status", "revoke_reason"])
      .where("person_id", "=", person.id)
      .execute();
    expect(grants).toHaveLength(2);
    expect(grants.every((g) => g.status === "revoked" && g.revoke_reason === "offboarding")).toBe(
      true,
    );

    // ensure_account enqueued after offboarding must skip without creating an account.
    const ensureBefore = glConnector.ensureCalls;
    const ensureTask = await db.transaction().execute((trx) =>
      enqueueOutboxTask(trx, apiBoss, {
        operation: "ensure_account",
        personId: person.id,
        systemId: glSystemId,
        requestedBy: Number(adminPersonId),
      }),
    );
    await waitUntil(async () => {
      const row = await db
        .selectFrom("outbox_task")
        .select("status")
        .where("id", "=", ensureTask.id)
        .executeTakeFirst();
      return row?.status === "done";
    });
    expect(glConnector.ensureCalls).toBe(ensureBefore);
  }, 30_000);

  it("does not block healthy systems when another system is unavailable, transitions request to failed, and finishes on retry", async () => {
    const firstKcEntId = kcEntIds[0];
    const firstGlEntId = glEntIds[0];
    if (!firstKcEntId || !firstGlEntId) {
      throw new Error("Missing seeded entitlements");
    }

    kcConnector.failRevoke = undefined;
    kcConnector.failDisable = undefined;
    glConnector.failRevoke = new ConnectorError("retryable", "system_unavailable", "GitLab 503");
    glConnector.failDisable = new ConnectorError("retryable", "system_unavailable", "GitLab 503");

    const person = await db
      .insertInto("person")
      .values({
        login: "carol.partial",
        full_name: "Carol Partial",
        email: "carol.partial@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    kcConnector.accounts.set("carol.partial", {
      externalId: "kc-carol",
      login: "carol.partial",
      disabled: false,
    });
    glConnector.accounts.set("carol.partial", {
      externalId: "gl-carol",
      login: "carol.partial",
      disabled: false,
    });
    kcConnector.memberships.set("/kc-1", new Set(["kc-carol"]));
    glConnector.memberships.set("/gl-1", new Set(["gl-carol"]));

    await db
      .insertInto("external_account")
      .values([
        {
          system_id: kcSystemId,
          external_id: "kc-carol",
          login: "carol.partial",
          person_id: person.id,
        },
        {
          system_id: glSystemId,
          external_id: "gl-carol",
          login: "carol.partial",
          person_id: person.id,
        },
      ])
      .execute();

    await db
      .insertInto("access_grant")
      .values([
        {
          person_id: person.id,
          entitlement_id: firstKcEntId,
          origin: "import",
          status: "active",
          valid_from: clock.now(),
        },
        {
          person_id: person.id,
          entitlement_id: firstGlEntId,
          origin: "import",
          status: "active",
          valid_from: clock.now(),
        },
      ])
      .execute();

    let releaseGlRevokeGate!: () => void;
    const glRevokeGate = new Promise<void>((resolve) => {
      releaseGlRevokeGate = resolve;
    });
    glConnector.revokeHook = async () => {
      await glRevokeGate;
    };

    let reqDetail: Awaited<ReturnType<typeof offboardPerson>>;
    try {
      reqDetail = await offboardPerson(
        db,
        adminActor,
        Number(person.id),
        { justification: "Partial outage test" },
        offboardOptions(),
      );

      // Healthy Keycloak system completes first while GitLab is still held -> request is in_progress.
      await waitUntil(async () => {
        return (
          kcConnector.accounts.get("carol.partial")?.disabled === true &&
          !(kcConnector.memberships.get("/kc-1")?.has("kc-carol") ?? false)
        );
      }, 10_000);
      const inProgressRow = await db
        .selectFrom("request")
        .select("status")
        .where("id", "=", String(reqDetail.id))
        .executeTakeFirst();
      expect(inProgressRow?.status).toBe("in_progress");
    } finally {
      glConnector.revokeHook = undefined;
      releaseGlRevokeGate();
    }

    // Wait until request settles to failed once GitLab retries exhaust.
    await waitUntil(async () => {
      const row = await db
        .selectFrom("request")
        .select("status")
        .where("id", "=", String(reqDetail.id))
        .executeTakeFirst();
      return row?.status === "failed";
    }, 20_000);

    // Healthy Keycloak system already completed without being blocked by GitLab.
    expect(kcConnector.accounts.get("carol.partial")?.disabled).toBe(true);
    expect(kcConnector.memberships.get("/kc-1")?.has("kc-carol")).toBe(false);
    expect(glConnector.accounts.get("carol.partial")?.disabled).toBe(false);
    expect(glConnector.memberships.get("/gl-1")?.has("gl-carol")).toBe(true);

    const failedCard = await getPersonCard(db, adminActor, Number(person.id), { clock });
    expect(failedCard.offboarding?.status).toBe("failed");
    expect(failedCard.offboarding?.accounts.find((a) => a.system.code === "keycloak")?.status).toBe(
      "done",
    );
    expect(failedCard.offboarding?.accounts.find((a) => a.system.code === "gitlab")).toMatchObject({
      status: "failed",
      error: "system_unavailable",
    });

    // Recover GitLab and retry.
    glConnector.failRevoke = undefined;
    glConnector.failDisable = undefined;

    const retryRes = await retryOffboarding(db, adminActor, Number(person.id), offboardOptions());
    expect(retryRes.tasks).toHaveLength(2);

    await waitUntil(async () => {
      const row = await db
        .selectFrom("request")
        .select("status")
        .where("id", "=", String(reqDetail.id))
        .executeTakeFirst();
      return row?.status === "completed";
    }, 20_000);

    expect(glConnector.accounts.get("carol.partial")?.disabled).toBe(true);
    expect(glConnector.memberships.get("/gl-1")?.has("gl-carol")).toBe(false);

    const completedCard = await getPersonCard(db, adminActor, Number(person.id), { clock });
    expect(completedCard.offboarding?.status).toBe("completed");
    expect(completedCard.offboarding?.accounts.every((a) => a.status === "done")).toBe(true);
    expect(completedCard.offboarding?.grants.every((g) => g.status === "revoked")).toBe(true);
  }, 40_000);

  it("removes unmanaged snapshot memberships after disabling, surfaces partial failure with reason, retries remaining, and repeats as already", async () => {
    kcConnector.failRevoke = undefined;
    kcConnector.failDisable = undefined;
    kcConnector.failRevokeByObject.clear();

    const person = await db
      .insertInto("person")
      .values({
        login: "dana.offbmem",
        full_name: "Dana Offbmem",
        email: "dana.offbmem@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    kcConnector.accounts.set("dana.offbmem", {
      externalId: "kc-dana",
      login: "dana.offbmem",
      disabled: false,
    });
    kcConnector.memberships.set("/kc-extra-1", new Set(["kc-dana"]));
    kcConnector.memberships.set("/kc-extra-fail", new Set(["kc-dana"]));
    kcConnector.memberships.set("/kc-extra-2", new Set(["kc-dana"]));

    const ext = await db
      .insertInto("external_account")
      .values({
        system_id: kcSystemId,
        external_id: "kc-dana",
        login: "dana.offbmem",
        person_id: person.id,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    await db
      .insertInto("external_object")
      .values([
        {
          system_id: kcSystemId,
          kind: "group",
          external_id: "/kc-extra-1",
          parent_external_id: "",
          name: "Extra One",
          attrs: {},
          seen_at: clock.now(),
        },
        {
          system_id: kcSystemId,
          kind: "group",
          external_id: "/kc-extra-fail",
          parent_external_id: "",
          name: "Extra Fail",
          attrs: {},
          seen_at: clock.now(),
        },
        {
          system_id: kcSystemId,
          kind: "group",
          external_id: "/kc-extra-2",
          parent_external_id: "",
          name: "Extra Two",
          attrs: {},
          seen_at: clock.now(),
        },
        {
          system_id: kcSystemId,
          kind: "membership",
          external_id: "kc-dana",
          parent_external_id: "/kc-extra-1",
          name: "dana.offbmem",
          attrs: {},
          seen_at: clock.now(),
        },
        {
          system_id: kcSystemId,
          kind: "membership",
          external_id: "kc-dana",
          parent_external_id: "/kc-extra-fail",
          name: "dana.offbmem",
          attrs: {},
          seen_at: clock.now(),
        },
        {
          system_id: kcSystemId,
          kind: "membership",
          external_id: "kc-dana",
          parent_external_id: "/kc-extra-2",
          name: "dana.offbmem",
          attrs: {},
          seen_at: clock.now(),
        },
      ])
      .onConflict((oc) => oc.doNothing())
      .execute();

    kcConnector.failRevokeByObject.set(
      "/kc-extra-fail",
      new ConnectorError("permanent", "system_denied", "Group removal denied"),
    );

    try {
      const reqDetail = await offboardPerson(
        db,
        adminActor,
        Number(person.id),
        { justification: "Unmanaged membership cleanup" },
        offboardOptions(),
      );

      await waitUntil(async () => {
        const row = await db
          .selectFrom("request")
          .select("status")
          .where("id", "=", String(reqDetail.id))
          .executeTakeFirst();
        return row?.status === "failed" || row?.status === "completed";
      }, 20_000);

      // Account disabled and the two healthy groups were removed despite the failing one.
      expect(kcConnector.accounts.get("dana.offbmem")?.disabled).toBe(true);
      expect(kcConnector.memberships.get("/kc-extra-1")?.has("kc-dana")).toBe(false);
      expect(kcConnector.memberships.get("/kc-extra-2")?.has("kc-dana")).toBe(false);
      expect(kcConnector.memberships.get("/kc-extra-fail")?.has("kc-dana")).toBe(true);

      const failedCard = await getPersonCard(db, adminActor, Number(person.id), { clock });
      expect(failedCard.offboarding?.status).toBe("failed");
      expect(failedCard.offboarding?.accounts[0]).toMatchObject({
        status: "failed",
        removedMemberships: ["/kc-extra-1", "/kc-extra-2"],
        remainingMemberships: [
          { object: "/kc-extra-fail", name: "Extra Fail", reason: "system_denied" },
        ],
      });

      const firstAudit = await db
        .selectFrom("audit_event")
        .select("details")
        .where("object_type", "=", AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT)
        .where("object_id", "=", ext.id)
        .where("action", "=", AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP)
        .orderBy("id", "desc")
        .executeTakeFirstOrThrow();
      expect(firstAudit.details).toMatchObject({
        operation: "disable_account",
        removedMemberships: ["/kc-extra-1", "/kc-extra-2"],
        remainingMemberships: [
          { object: "/kc-extra-fail", name: "Extra Fail", reason: "system_denied" },
        ],
      });

      // Clear the fault and retry on the already-disabled account -> removes the remaining group.
      kcConnector.failRevokeByObject.clear();
      const disableCallsBeforeRetry = kcConnector.disableCalls;
      const retryRes = await retryOffboarding(db, adminActor, Number(person.id), offboardOptions());
      expect(retryRes.tasks).toHaveLength(1);

      await waitUntil(async () => {
        const row = await db
          .selectFrom("request")
          .select("status")
          .where("id", "=", String(reqDetail.id))
          .executeTakeFirst();
        return row?.status === "completed";
      }, 20_000);

      expect(kcConnector.memberships.get("/kc-extra-fail")?.has("kc-dana")).toBe(false);
      expect(kcConnector.disableCalls).toBe(disableCallsBeforeRetry);

      const retryTaskRow = await db
        .selectFrom("outbox_task")
        .select(["status", "result"])
        .where("id", "=", String(retryRes.tasks[0]))
        .executeTakeFirstOrThrow();
      expect(retryTaskRow.status).toBe("done");
      expect(retryTaskRow.result).toEqual({
        result: "changed",
        externalId: "kc-dana",
        removedMemberships: ["/kc-extra-fail"],
      });

      const completedCard = await getPersonCard(db, adminActor, Number(person.id), { clock });
      expect(completedCard.offboarding?.status).toBe("completed");
      expect(completedCard.offboarding?.accounts[0]).toMatchObject({
        status: "done",
        removedMemberships: ["/kc-extra-1", "/kc-extra-2", "/kc-extra-fail"],
      });
      expect(
        Object.getOwnPropertyDescriptor(
          completedCard.offboarding?.accounts[0],
          "remainingMemberships",
        )?.value,
      ).toBeUndefined();

      // Repeating disable_account when nothing remains returns already without calling disableAccount again.
      const repeatTask = await db.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "disable_account",
          personId: person.id,
          systemId: kcSystemId,
          payload: { requestId: reqDetail.id },
        }),
      );
      await waitUntil(async () => {
        const row = await db
          .selectFrom("outbox_task")
          .select("status")
          .where("id", "=", repeatTask.id)
          .executeTakeFirst();
        return row?.status === "done" || row?.status === "failed";
      }, 15_000);
      const repeatRow = await db
        .selectFrom("outbox_task")
        .select(["status", "result"])
        .where("id", "=", repeatTask.id)
        .executeTakeFirstOrThrow();
      expect(repeatRow.status).toBe("done");
      expect(repeatRow.result).toEqual({ result: "already", externalId: "kc-dana" });
      expect(kcConnector.disableCalls).toBe(disableCallsBeforeRetry);
    } finally {
      kcConnector.failRevokeByObject.clear();
    }
  }, 40_000);

  it("completes offboarding when concurrent disable_account tasks interleave before outbox marks done", async () => {
    kcConnector.failRevoke = undefined;
    kcConnector.failDisable = undefined;
    kcConnector.failRevokeByObject.clear();
    glConnector.failRevoke = undefined;
    glConnector.failDisable = undefined;
    glConnector.failRevokeByObject.clear();

    const person = await db
      .insertInto("person")
      .values({
        login: "irene.race",
        full_name: "Irene Race",
        email: "irene.race@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    kcConnector.accounts.set("irene.race", {
      externalId: "kc-irene",
      login: "irene.race",
      disabled: false,
    });
    glConnector.accounts.set("irene.race", {
      externalId: "gl-irene",
      login: "irene.race",
      disabled: false,
    });

    await db
      .insertInto("external_account")
      .values([
        {
          system_id: kcSystemId,
          external_id: "kc-irene",
          login: "irene.race",
          person_id: person.id,
        },
        {
          system_id: glSystemId,
          external_id: "gl-irene",
          login: "irene.race",
          person_id: person.id,
        },
      ])
      .execute();

    let releaseKcTaskLock!: () => void;
    const kcTaskLockRelease = new Promise<void>((resolve) => {
      releaseKcTaskLock = resolve;
    });
    let kcTaskLocked!: () => void;
    const kcTaskLockedPromise = new Promise<void>((resolve) => {
      kcTaskLocked = resolve;
    });
    let holdTxPromise: Promise<void> | undefined;

    // Hold FOR UPDATE on the Keycloak outbox_task row while kc disable finishes,
    // forcing GitLab to finish and mark done BEFORE Keycloak's outbox row turns done.
    kcConnector.disableHook = async () => {
      holdTxPromise = db.transaction().execute(async (trx) => {
        await trx
          .selectFrom("outbox_task")
          .select("id")
          .where("operation", "=", "disable_account")
          .where("person_id", "=", person.id)
          .where("system_id", "=", kcSystemId)
          .forUpdate()
          .executeTakeFirstOrThrow();
        kcTaskLocked();
        await kcTaskLockRelease;
      });
      await kcTaskLockedPromise;
    };

    // Wait until Keycloak's handler has committed disabled_at (and entered the blocked done update)
    // before letting GitLab finish its disable_account task.
    glConnector.disableHook = async () => {
      await waitUntil(async () => {
        const row = await db
          .selectFrom("external_account")
          .select("disabled_at")
          .where("person_id", "=", person.id)
          .where("system_id", "=", kcSystemId)
          .executeTakeFirst();
        return row?.disabled_at !== null;
      }, 15_000);
    };

    try {
      const reqDetail = await offboardPerson(
        db,
        adminActor,
        Number(person.id),
        { justification: "Concurrent disable_account completion race" },
        offboardOptions(),
      );

      // Wait until GitLab's disable_account task is done while Keycloak's outbox_task is still held queued.
      await waitUntil(async () => {
        const glTask = await db
          .selectFrom("outbox_task")
          .select("status")
          .where("operation", "=", "disable_account")
          .where("person_id", "=", person.id)
          .where("system_id", "=", glSystemId)
          .executeTakeFirst();
        return glTask?.status === "done";
      }, 20_000);

      // Release Keycloak's outbox_task row so it can commit status='done'.
      releaseKcTaskLock();
      await holdTxPromise;

      await waitUntil(async () => {
        const kcTask = await db
          .selectFrom("outbox_task")
          .select("status")
          .where("operation", "=", "disable_account")
          .where("person_id", "=", person.id)
          .where("system_id", "=", kcSystemId)
          .executeTakeFirst();
        return kcTask?.status === "done";
      }, 15_000);

      const finalReq = await db
        .selectFrom("request")
        .select(["status", "closed_at"])
        .where("id", "=", String(reqDetail.id))
        .executeTakeFirstOrThrow();
      expect(finalReq.status).toBe("completed");
      expect(finalReq.closed_at).not.toBeNull();
    } finally {
      kcConnector.disableHook = undefined;
      glConnector.disableHook = undefined;
      releaseKcTaskLock();
      await holdTxPromise?.catch(() => {});
    }
  }, 40_000);

  it("keeps offboarding in_progress during retryable membership failure and preserves priorRemoved across automatic retry", async () => {
    kcConnector.failRevoke = undefined;
    kcConnector.failDisable = undefined;
    kcConnector.failRevokeByObject.clear();
    kcConnector.failRevokeOnceByObject.clear();
    glConnector.failRevoke = undefined;
    glConnector.failDisable = undefined;

    const person = await db
      .insertInto("person")
      .values({
        login: "evan.retryable",
        full_name: "Evan Retryable",
        email: "evan.retryable@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    kcConnector.accounts.set("evan.retryable", {
      externalId: "kc-evan",
      login: "evan.retryable",
      disabled: false,
    });
    glConnector.accounts.set("evan.retryable", {
      externalId: "gl-evan",
      login: "evan.retryable",
      disabled: false,
    });
    kcConnector.memberships.set("/kc-ret-1", new Set(["kc-evan"]));
    kcConnector.memberships.set("/kc-ret-flaky", new Set(["kc-evan"]));
    kcConnector.memberships.set("/kc-ret-2", new Set(["kc-evan"]));

    await db
      .insertInto("external_account")
      .values([
        {
          system_id: kcSystemId,
          external_id: "kc-evan",
          login: "evan.retryable",
          person_id: person.id,
        },
        {
          system_id: glSystemId,
          external_id: "gl-evan",
          login: "evan.retryable",
          person_id: person.id,
        },
      ])
      .execute();

    await db
      .insertInto("external_object")
      .values([
        {
          system_id: kcSystemId,
          kind: "group",
          external_id: "/kc-ret-1",
          parent_external_id: "",
          name: "Ret One",
          attrs: {},
          seen_at: clock.now(),
        },
        {
          system_id: kcSystemId,
          kind: "group",
          external_id: "/kc-ret-flaky",
          parent_external_id: "",
          name: "Ret Flaky",
          attrs: {},
          seen_at: clock.now(),
        },
        {
          system_id: kcSystemId,
          kind: "group",
          external_id: "/kc-ret-2",
          parent_external_id: "",
          name: "Ret Two",
          attrs: {},
          seen_at: clock.now(),
        },
        {
          system_id: kcSystemId,
          kind: "membership",
          external_id: "kc-evan",
          parent_external_id: "/kc-ret-1",
          name: "evan.retryable",
          attrs: {},
          seen_at: clock.now(),
        },
        {
          system_id: kcSystemId,
          kind: "membership",
          external_id: "kc-evan",
          parent_external_id: "/kc-ret-flaky",
          name: "evan.retryable",
          attrs: {},
          seen_at: clock.now(),
        },
        {
          system_id: kcSystemId,
          kind: "membership",
          external_id: "kc-evan",
          parent_external_id: "/kc-ret-2",
          name: "evan.retryable",
          attrs: {},
          seen_at: clock.now(),
        },
      ])
      .onConflict((oc) => oc.doNothing())
      .execute();

    kcConnector.failRevokeOnceByObject.set(
      "/kc-ret-flaky",
      new ConnectorError("retryable", "system_unavailable", "Transient 503"),
    );

    try {
      const reqDetail = await offboardPerson(
        db,
        adminActor,
        Number(person.id),
        { justification: "Retryable membership cleanup test" },
        offboardOptions(),
      );

      // While Keycloak task is queued for retry after attempt 1 (with disabled_at set) and GitLab is done,
      // the offboarding request must stay in_progress.
      await waitUntil(async () => {
        const [kcTask, glTask] = await Promise.all([
          db
            .selectFrom("outbox_task")
            .select(["status", "last_error"])
            .where("operation", "=", "disable_account")
            .where("person_id", "=", person.id)
            .where("system_id", "=", kcSystemId)
            .executeTakeFirst(),
          db
            .selectFrom("outbox_task")
            .select(["status"])
            .where("operation", "=", "disable_account")
            .where("person_id", "=", person.id)
            .where("system_id", "=", glSystemId)
            .executeTakeFirst(),
        ]);
        return (
          glTask?.status === "done" && kcTask?.status === "queued" && kcTask.last_error !== null
        );
      }, 20_000);

      const midReq = await db
        .selectFrom("request")
        .select("status")
        .where("id", "=", String(reqDetail.id))
        .executeTakeFirstOrThrow();
      expect(midReq.status).toBe("in_progress");

      // Automatic retry of the same outbox_task succeeds and merges attempt 1's removedMemberships with attempt 2's.
      await waitUntil(async () => {
        const row = await db
          .selectFrom("request")
          .select("status")
          .where("id", "=", String(reqDetail.id))
          .executeTakeFirst();
        return row?.status === "completed";
      }, 25_000);

      const kcFinalTask = await db
        .selectFrom("outbox_task")
        .select(["status", "attempts", "result"])
        .where("operation", "=", "disable_account")
        .where("person_id", "=", person.id)
        .where("system_id", "=", kcSystemId)
        .executeTakeFirstOrThrow();
      expect(kcFinalTask.status).toBe("done");
      expect(kcFinalTask.attempts).toBe(2);
      expect(kcFinalTask.result).toEqual({
        result: "changed",
        externalId: "kc-evan",
        removedMemberships: ["/kc-ret-1", "/kc-ret-2", "/kc-ret-flaky"],
      });
    } finally {
      kcConnector.failRevokeOnceByObject.clear();
    }
  }, 40_000);

  it("removes direct roles after disabling, shows a refused role on the step, and finishes it on retry", async () => {
    kcConnector.failRevoke = undefined;
    kcConnector.failDisable = undefined;
    kcConnector.failRevokeByObject.clear();
    kcConnector.failRevokeOnceByObject.clear();
    kcConnector.directRoleRemovalAccountDisabledStates.length = 0;

    const person = await db
      .insertInto("person")
      .values({
        login: "gina.offbroles",
        full_name: "Gina Offbroles",
        email: "gina.offbroles@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    kcConnector.accounts.set("gina.offbroles", {
      externalId: "kc-gina",
      login: "gina.offbroles",
      disabled: false,
    });
    kcConnector.directRoles.set("kc-gina", [
      "realm:app-viewer",
      "client:sample-app:sample-reader",
      "realm:app-editor",
    ]);
    kcConnector.refusedDirectRoles.add("realm:app-editor");

    const ext = await db
      .insertInto("external_account")
      .values({
        system_id: kcSystemId,
        external_id: "kc-gina",
        login: "gina.offbroles",
        person_id: person.id,
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    try {
      const reqDetail = await offboardPerson(
        db,
        adminActor,
        Number(person.id),
        { justification: "Direct role cleanup" },
        offboardOptions(),
      );

      await waitUntil(async () => {
        const row = await db
          .selectFrom("request")
          .select("status")
          .where("id", "=", String(reqDetail.id))
          .executeTakeFirst();
        return row?.status === "failed" || row?.status === "completed";
      }, 20_000);

      // The account is disabled and the two allowed roles are removed despite the refused one.
      expect(kcConnector.accounts.get("gina.offbroles")?.disabled).toBe(true);
      expect(kcConnector.directRoles.get("kc-gina")).toEqual(["realm:app-editor"]);

      const failedCard = await getPersonCard(db, adminActor, Number(person.id), { clock });
      expect(failedCard.offboarding?.status).toBe("failed");
      expect(failedCard.offboarding?.accounts[0]).toMatchObject({
        status: "failed",
        error: "system_denied",
        removedDirectRoles: ["client:sample-app:sample-reader", "realm:app-viewer"],
        remainingDirectRoles: [{ role: "realm:app-editor", reason: "system_denied" }],
      });

      const firstAudit = await db
        .selectFrom("audit_event")
        .select("details")
        .where("object_type", "=", AUDIT_OBJECT_TYPE.EXTERNAL_ACCOUNT)
        .where("object_id", "=", ext.id)
        .where("action", "=", AUDIT_ACTION.CONNECTOR_SERVICE_ACCOUNT_OP)
        .orderBy("id", "desc")
        .executeTakeFirstOrThrow();
      expect(firstAudit.details).toMatchObject({
        operation: "disable_account",
        removedDirectRoles: ["client:sample-app:sample-reader", "realm:app-viewer"],
        remainingDirectRoles: [{ role: "realm:app-editor", reason: "system_denied" }],
      });

      // Retry on the already-disabled account removes the role that was refused.
      kcConnector.refusedDirectRoles.clear();
      const disableCallsBeforeRetry = kcConnector.disableCalls;
      const retryRes = await retryOffboarding(db, adminActor, Number(person.id), offboardOptions());
      expect(retryRes.tasks).toHaveLength(1);

      await waitUntil(async () => {
        const row = await db
          .selectFrom("request")
          .select("status")
          .where("id", "=", String(reqDetail.id))
          .executeTakeFirst();
        return row?.status === "completed";
      }, 20_000);

      expect(kcConnector.directRoles.get("kc-gina")).toEqual([]);
      expect(kcConnector.disableCalls).toBe(disableCallsBeforeRetry);
      expect(kcConnector.directRoleRemovalAccountDisabledStates).toEqual([true, true]);

      const retryTaskRow = await db
        .selectFrom("outbox_task")
        .select(["status", "result"])
        .where("id", "=", String(retryRes.tasks[0]))
        .executeTakeFirstOrThrow();
      expect(retryTaskRow.status).toBe("done");
      expect(retryTaskRow.result).toEqual({
        result: "changed",
        externalId: "kc-gina",
        removedDirectRoles: ["realm:app-editor"],
      });

      // The step lists every role removed across the attempts and nothing as remaining.
      const completedCard = await getPersonCard(db, adminActor, Number(person.id), { clock });
      expect(completedCard.offboarding?.status).toBe("completed");
      expect(completedCard.offboarding?.accounts[0]).toMatchObject({
        status: "done",
        removedDirectRoles: [
          "client:sample-app:sample-reader",
          "realm:app-editor",
          "realm:app-viewer",
        ],
      });
      expect(
        Object.getOwnPropertyDescriptor(
          completedCard.offboarding?.accounts[0],
          "remainingDirectRoles",
        )?.value,
      ).toBeUndefined();
    } finally {
      kcConnector.refusedDirectRoles.clear();
      kcConnector.directRoleRemovalAccountDisabledStates.length = 0;
    }
  }, 40_000);

  it("leaves a revocation refused as read-only to the admin: reconcile queues nothing, the retry finishes it under observe", async () => {
    const entitlementId = kcEntIds[0];
    if (!entitlementId) throw new Error("Missing seeded entitlements");
    kcConnector.failDisable = undefined;
    kcConnector.failRevoke = new ConnectorError(
      "permanent",
      "system_denied",
      "VPN agent rejected the request: read_only",
      { detail: "read_only" },
    );

    const person = await db
      .insertInto("person")
      .values({
        login: "erin.readonly",
        full_name: "Erin Readonly",
        email: "erin.readonly@example.com",
        kind: "employee",
        status: "active",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    kcConnector.accounts.set("erin.readonly", {
      externalId: "kc-erin",
      login: "erin.readonly",
      disabled: false,
    });
    kcConnector.memberships.set("/kc-1", new Set(["kc-erin"]));
    await db
      .insertInto("external_account")
      .values({
        system_id: kcSystemId,
        external_id: "kc-erin",
        login: "erin.readonly",
        person_id: person.id,
      })
      .execute();
    const grant = await db
      .insertInto("access_grant")
      .values({
        person_id: person.id,
        entitlement_id: entitlementId,
        origin: "import",
        status: "active",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const request = await offboardPerson(
      db,
      adminActor,
      Number(person.id),
      { justification: "Read-only endpoint" },
      offboardOptions(),
    );
    const requestStatus = async () =>
      (
        await db
          .selectFrom("request")
          .select("status")
          .where("id", "=", String(request.id))
          .executeTakeFirstOrThrow()
      ).status;
    const progress = async () =>
      (
        await getRequestTimelineDetail(db, adminActor, request.id, {
          clock,
          identitySystemCode: "keycloak",
        })
      ).offboarding;
    const revokeTasks = async () =>
      db
        .selectFrom("outbox_task")
        .select(["id", "status", "result"])
        .where("operation", "=", "sync_grant")
        .where("grant_id", "=", grant.id)
        .orderBy("id")
        .execute();

    await waitUntil(async () => (await requestStatus()) === "failed", 20_000);
    expect((await revokeTasks()).map((task) => task.result)).toEqual([
      { kind: "permanent", code: "system_denied", connectorDetail: "read_only" },
    ]);
    expect((await progress())?.grants).toMatchObject([
      {
        status: "failed",
        error: "system_denied",
        errorDetail: { code: "vpn_endpoint_read_only", source: "attempt" },
      },
    ]);

    // The endpoint allows changes now. A snapshot refresh reconciles and still queues no revocation.
    kcConnector.failRevoke = undefined;
    kcConnector.objects = [{ kind: "group", externalId: "/kc-1", name: "kc-1", attrs: {} }];
    try {
      const refresh = await db.transaction().execute((trx) =>
        enqueueOutboxTask(trx, apiBoss, {
          operation: "refresh_snapshot",
          systemId: kcSystemId,
          requestedBy: Number(adminPersonId),
        }),
      );
      await waitUntil(async () => {
        const row = await db
          .selectFrom("outbox_task")
          .select("status")
          .where("id", "=", refresh.id)
          .executeTakeFirst();
        return row?.status === "done";
      });
    } finally {
      kcConnector.objects = [];
    }
    const run = await db
      .selectFrom("reconcile_run")
      .select(["status", "ceiling"])
      .where("system_id", "=", kcSystemId)
      .orderBy("id", "desc")
      .limit(1)
      .executeTakeFirst();
    expect(run).toEqual({ status: "done", ceiling: "observe" });
    expect(await revokeTasks()).toHaveLength(1);
    expect(await requestStatus()).toBe("failed");

    const retried = await retryRequestOffboarding(db, adminActor, request.id, offboardOptions());
    expect(retried.tasks).toHaveLength(1);
    await waitUntil(async () => (await requestStatus()) === "completed", 20_000);

    expect(kcConnector.memberships.get("/kc-1")?.has("kc-erin")).toBe(false);
    const after = await progress();
    expect(after?.grants).toMatchObject([{ status: "revoked" }]);
    expect(after?.retries).toHaveLength(1);
    expect(after?.canRetry).toBe(false);
  }, 60_000);
});
