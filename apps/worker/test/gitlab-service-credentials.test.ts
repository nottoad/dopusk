import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { createGitLabConnector, GITLAB_CONNECTOR_SCHEMA } from "@dopusk/connector-gitlab";
import { createGitLabStub, type GitLabStub } from "@dopusk/connector-gitlab/testing";
import {
  type Actor,
  createOutbox,
  createRequest,
  createServiceIdentity,
  executeSyncGrant,
  expireGrants,
  failSyncGrant,
  type OutboxHandlerContext,
  type OutboxTaskFor,
  retireMyServiceIdentity,
  revokeGrant,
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
import { createNotifier } from "@dopusk/notify";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import { createWorker, type WorkerRuntime } from "../src/index";

type UserActor = Extract<Actor, { kind: "user" }>;

const noopNotify = async () => {};

function buildConfig(gitlabUrl: string, gitlabToken: string): AppConfig {
  const env: Record<string, string> = {
    DOPUSK_ENV: "test",
    DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
    DOPUSK_APP_LANGUAGE: "en",
    DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
    DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
    DOPUSK_AUTH_SECRET: "gitlab-service-creds-session-secret-32b",
    DOPUSK_OIDC_CLIENT_SECRET: "gitlab-service-creds-oidc-secret",
    DOPUSK_KEYCLOAK_CLIENT_SECRET: "gitlab-service-creds-kc-secret",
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
        groups:
          - platform/core
        projects:
          - platform/api
        usernamePrefix: corp_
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
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("GitLab service credentials (R4)", () => {
  let tdb: TestDatabase;
  let db: DopuskDatabase;
  let apiBoss: PgBoss;
  let workerBoss: PgBoss;
  let stub: GitLabStub;
  let config: AppConfig;
  let worker: WorkerRuntime | undefined;
  const clock = new ManualClock("2026-12-12T10:00:00.000Z");

  let gitlabSystemId: string;
  let admin: UserActor;
  let owner: UserActor;
  let humanPersonId: string;

  let projectEntId: string;
  let groupEntId: string;
  let outOfScopeEntId: string;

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
        person_id: person.id,
        locale: "en",
      })
      .execute();
    return {
      kind: "user",
      userId,
      personId: Number(person.id),
      login,
      role,
      locale: "en",
    };
  }

  async function createPendingGrant(
    personId: string,
    entitlementId: string,
    options: { level?: string; expiresAt?: Date | null } = {},
  ): Promise<string> {
    const grant = await db
      .insertInto("access_grant")
      .values({
        person_id: personId,
        entitlement_id: entitlementId,
        origin: "import",
        status: "pending",
        valid_from: clock.now(),
        expires_at: options.expiresAt ?? null,
        level: options.level ?? null,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return grant.id;
  }

  async function runDirectSync(
    grantId: string,
    options: {
      logs?: string[];
      connector?: ReturnType<typeof createGitLabConnector>;
      failOnError?: boolean;
    } = {},
  ) {
    const outbox = createOutbox({ boss: apiBoss, outboxConfig: config.outbox });
    const notifier = createNotifier({
      boss: apiBoss,
      config,
      outboxConfig: config.outbox,
    });
    const connector =
      options.connector ??
      createGitLabConnector(
        {
          connection: config.systems.find((s) => s.code === "gitlab")?.connection ?? {},
          secrets: { tokenEnv: stub.state.token },
        },
        { now: () => clock.now().getTime() },
      );

    const taskRow = await db
      .insertInto("outbox_task")
      .values({
        operation: "sync_grant",
        grant_id: grantId,
        idempotency_key: `test:sync_grant:${grantId}:${crypto.randomUUID()}`,
        status: "queued",
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    const task: OutboxTaskFor<"sync_grant"> = {
      id: taskRow.id,
      operation: "sync_grant",
      grantId,
      personId: null,
      systemId: null,
      entitlementId: null,
      notificationId: null,
      driftEventId: null,
      payload: taskRow.payload,
      idempotencyKey: taskRow.idempotency_key,
      status: "queued",
      attempts: 1,
      lastError: null,
      result: null,
      requestedBy: null,
      createdAt: taskRow.created_at,
      finishedAt: null,
    };

    const ctx: OutboxHandlerContext = {
      db,
      clock,
      signal: new AbortController().signal,
      attempt: 1,
      retryCount: 0,
      retryLimit: 2,
    };

    const logger = options.logs
      ? {
          info: (msg: string, details?: unknown) => {
            options.logs?.push(JSON.stringify({ level: "info", msg, details }));
          },
          warn: (msg: string, details?: unknown) => {
            options.logs?.push(JSON.stringify({ level: "warn", msg, details }));
          },
          error: (msg: string, details?: unknown) => {
            options.logs?.push(JSON.stringify({ level: "error", msg, details }));
          },
        }
      : undefined;

    try {
      const result = await executeSyncGrant(ctx, task, {
        resolveConnector: () => connector,
        outbox,
        reconcileConfig: config,
        notify: (trx, event) => notifier.notify(trx, event),
        secretValues: [stub.state.token],
        logger,
      });
      await db
        .updateTable("outbox_task")
        .set({ status: "done", result: JSON.stringify(result), finished_at: clock.now() })
        .where("id", "=", task.id)
        .execute();
      return result;
    } catch (error) {
      if (options.failOnError) {
        const err = error as { kind?: "retryable" | "permanent"; code?: string; message?: string };
        await db.transaction().execute(async (trx) => {
          await trx
            .updateTable("outbox_task")
            .set({
              status: "failed",
              last_error: err.message ?? String(error),
              result: JSON.stringify({ kind: err.kind ?? "permanent", code: err.code }),
              finished_at: clock.now(),
            })
            .where("id", "=", task.id)
            .execute();
          await failSyncGrant(
            trx,
            task,
            {
              kind: err.kind ?? "permanent",
              code: err.code,
              message: err.message ?? String(error),
            },
            { notify: (t, event) => notifier.notify(t, event), secretValues: [stub.state.token] },
            { clock },
          );
        });
      }
      throw error;
    }
  }

  beforeAll(async () => {
    stub = createGitLabStub({
      projects: [
        {
          id: 20,
          name: "Service API",
          path: "api",
          path_with_namespace: "platform/api",
        },
        {
          id: 21,
          name: "Outside Repo",
          path: "repo",
          path_with_namespace: "other/repo",
        },
      ],
      projectMembers: {
        "platform/api": [{ userId: 101, level: 30, expiresAt: null }],
      },
    });
    config = buildConfig(stub.url, stub.state.token);

    tdb = await createTestDatabase();
    db = tdb.appDb;
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);
    await syncTargetSystems(tdb.ownerDb, config.systems);

    apiBoss = createApiBoss(tdb.appUrl);
    await apiBoss.start();
    workerBoss = createWorkerBoss(tdb.appUrl);
    await workerBoss.start();

    const glSys = await db
      .selectFrom("target_system")
      .select("id")
      .where("code", "=", "gitlab")
      .executeTakeFirstOrThrow();
    gitlabSystemId = glSys.id;

    admin = await seedUser("r4.admin", "admin");
    owner = await seedUser("r4.owner", "user");
    const alice = await seedUser("alice", "user");
    humanPersonId = String(alice.personId);

    await updateAdminSettings(
      db,
      admin,
      { settings: { serviceIdentitiesEnabled: true }, revision: 1 },
      { clock },
    );

    const seedEnt = async (code: string, object: string, level: string, maxLevel?: string) =>
      (
        await db
          .insertInto("entitlement")
          .values({
            system_id: gitlabSystemId,
            code,
            name: code,
            external_ref: JSON.stringify({
              object,
              level,
              ...(maxLevel ? { maxLevel } : {}),
            }),
            approval_class: "standard",
            reconcile_mode: "enforce",
            is_requestable: true,
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;

    projectEntId = await seedEnt("gl-api", "project:platform/api", "developer", "maintainer");
    groupEntId = await seedEnt("gl-core", "group:platform/core", "reporter", "developer");
    outOfScopeEntId = await seedEnt("gl-outside", "project:other/repo", "developer");
  }, 120_000);

  afterEach(async () => {
    if (worker) {
      await worker.stop();
      worker = undefined;
    }
    stub.clearRequests();
  });

  afterAll(async () => {
    await worker?.stop().catch(() => {});
    await workerBoss?.stop().catch(() => {});
    await apiBoss?.stop().catch(() => {});
    await tdb?.stop().catch(() => {});
    stub?.stop();
  }, 60_000);

  it("criterion 1: rejects out-of-scope target, level above maxLevel, and disallowed scope as permanent with zero GitLab requests", async () => {
    const svcScope = await createServiceIdentity(
      db,
      owner,
      { login: "bot-c1-scope", fullName: "Bot Scope", purpose: "Scope guard test" },
      { clock },
    );
    const outOfScopeGrantId = await createPendingGrant(String(svcScope.id), outOfScopeEntId, {
      level: "developer",
    });

    stub.clearRequests();
    await expect(runDirectSync(outOfScopeGrantId, { failOnError: true })).rejects.toMatchObject({
      kind: "permanent",
      code: "system_denied",
    });
    expect(stub.requests).toHaveLength(0);
    const failedScopeGrant = await db
      .selectFrom("access_grant")
      .select("status")
      .where("id", "=", outOfScopeGrantId)
      .executeTakeFirstOrThrow();
    expect(failedScopeGrant.status).toBe("failed");

    const svcLevel = await createServiceIdentity(
      db,
      owner,
      { login: "bot-c1-level", fullName: "Bot Level", purpose: "Level guard test" },
      { clock },
    );
    const tooHighGrantId = await createPendingGrant(String(svcLevel.id), projectEntId, {
      level: "maintainer",
    });

    stub.clearRequests();
    await expect(runDirectSync(tooHighGrantId, { failOnError: true })).rejects.toMatchObject({
      kind: "permanent",
      code: "level_not_allowed",
    });
    expect(stub.requests).toHaveLength(0);
    const failedLevelGrant = await db
      .selectFrom("access_grant")
      .select("status")
      .where("id", "=", tooHighGrantId)
      .executeTakeFirstOrThrow();
    expect(failedLevelGrant.status).toBe("failed");

    const connector = createGitLabConnector(
      {
        connection: config.systems.find((s) => s.code === "gitlab")?.connection ?? {},
        secrets: { tokenEnv: stub.state.token },
      },
      { now: () => clock.now().getTime() },
    );
    stub.clearRequests();
    await expect(
      connector.createServiceAccount(
        { object: "project:platform/api", level: "developer" },
        { name: "bot-c1-bad-scope", level: "developer", scopes: ["api"] },
      ),
    ).rejects.toMatchObject({
      kind: "permanent",
      reason: "system_denied",
    });
    expect(stub.requests).toHaveLength(0);
  });

  it("criterion 2: sync_grant creates a GitLab token with min(grant expiry, maxDays), links bot and service_credential, activates grant, and keeps secret out of PostgreSQL and logs", async () => {
    const svc = await createServiceIdentity(
      db,
      owner,
      { login: "bot-c2", fullName: "Bot C2", purpose: "CI pipeline token" },
      { clock },
    );

    // Criterion 8: request without a pre-linked account succeeds when serviceCredentials.enabled is true,
    // and fails with service_account_missing when serviceCredentials is disabled.
    await expect(
      createRequest(
        db,
        owner,
        {
          beneficiaryId: svc.id,
          justification: "Need GitLab token without credentials enabled",
          items: [{ entitlementId: Number(projectEntId) }],
        },
        {
          clock,
          notify: noopNotify,
          config: {
            systems: config.systems.map((sys) =>
              sys.code === "gitlab"
                ? {
                    ...sys,
                    connection: { ...sys.connection, serviceCredentials: { enabled: false } },
                  }
                : sys,
            ),
          },
        },
      ),
    ).rejects.toMatchObject({ code: "conflict", details: { reason: "service_account_missing" } });

    const req = await createRequest(
      db,
      owner,
      {
        beneficiaryId: svc.id,
        justification: "Need GitLab read_api token",
        items: [{ entitlementId: Number(projectEntId), level: "developer" }],
      },
      { clock, notify: noopNotify, config },
    );
    expect(req.items).toHaveLength(1);

    // Grant with expiry beyond maxDays (30d) must clamp to now + 30d = 2027-01-11.
    const longGrantId = await createPendingGrant(String(svc.id), projectEntId, {
      level: "developer",
      expiresAt: new Date("2027-06-01T10:00:00.000Z"),
    });
    const logs: string[] = [];
    const syncResult = await runDirectSync(longGrantId, { logs });
    expect(syncResult).toEqual({ status: "active", result: "changed" });

    const grantRow = await db
      .selectFrom("access_grant")
      .select(["status"])
      .where("id", "=", longGrantId)
      .executeTakeFirstOrThrow();
    expect(grantRow.status).toBe("active");

    const createdToken = [...stub.state.accessTokens.values()].find(
      (token) => token.name === `bot-c2-g${longGrantId}`,
    );
    expect(createdToken).toBeDefined();
    expect(createdToken?.accessLevel).toBe(30);
    expect(createdToken?.scopes).toEqual(["read_api"]);
    expect(createdToken?.expiresAt).toBe("2027-01-11");

    const accountRow = await db
      .selectFrom("external_account")
      .select(["id", "external_id", "login", "person_id", "created_by_dopusk"])
      .where("system_id", "=", gitlabSystemId)
      .where("person_id", "=", String(svc.id))
      .executeTakeFirstOrThrow();
    expect(accountRow.external_id).toBe(String(createdToken?.userId));
    expect(accountRow.created_by_dopusk).toBe(true);
    expect(accountRow.login).toMatch(/^project_20_bot_/);

    const credRow = await db
      .selectFrom("service_credential")
      .selectAll()
      .where("grant_id", "=", longGrantId)
      .executeTakeFirstOrThrow();
    expect(credRow.external_account_id).toBe(accountRow.id);
    expect(credRow.external_id).toBe(String(createdToken?.id));
    expect(credRow.expires_at.toISOString()).toBe("2027-01-11T00:00:00.000Z");
    expect(credRow.delivered_at).toBeNull();
    expect(credRow.revoked_at).toBeNull();
    expect(credRow.issued_by).toBeNull();

    // Criterion 5: ensure_account is never enqueued for a service identity.
    const ensureAccountTasks = await db
      .selectFrom("outbox_task")
      .select("id")
      .where("operation", "=", "ensure_account")
      .where("person_id", "=", String(svc.id))
      .execute();
    expect(ensureAccountTasks).toHaveLength(0);

    // Shorter grant expiry (< maxDays) uses grant end (+1 exclusive UTC day).
    const svcShort = await createServiceIdentity(
      db,
      owner,
      { login: "bot-c2-short", fullName: "Bot C2 Short", purpose: "Short grant" },
      { clock },
    );
    const shortGrantId = await createPendingGrant(String(svcShort.id), groupEntId, {
      level: "reporter",
      expiresAt: new Date("2026-12-20T10:00:00.000Z"),
    });
    const shortRes = await runDirectSync(shortGrantId, { logs });
    expect(shortRes).toEqual({ status: "active", result: "changed" });
    const shortToken = [...stub.state.accessTokens.values()].find(
      (token) => token.name === `bot-c2-short-g${shortGrantId}`,
    );
    expect(shortToken?.accessLevel).toBe(20);
    expect(shortToken?.expiresAt).toBe("2026-12-21");

    // Verify raw secrets from GitLab never appear in PostgreSQL tables or logs.
    const secretsToCheck = [createdToken?.token, shortToken?.token].filter(
      (value): value is string => typeof value === "string" && value.length > 0,
    );
    expect(secretsToCheck).toHaveLength(2);

    const [tasks, audits, notifications, credentials, accounts] = await Promise.all([
      db.selectFrom("outbox_task").selectAll().execute(),
      db.selectFrom("audit_event").selectAll().execute(),
      db.selectFrom("notification").selectAll().execute(),
      db.selectFrom("service_credential").selectAll().execute(),
      db.selectFrom("external_account").selectAll().execute(),
    ]);
    const serialized = JSON.stringify({
      tasks,
      audits,
      notifications,
      credentials,
      accounts,
      logs,
    });
    for (const secret of secretsToCheck) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("criterion 3: retry after failure between GitLab creation and DB commit finds token by name and returns already without creating a second bot", async () => {
    const svc = await createServiceIdentity(
      db,
      owner,
      { login: "bot-c3-retry", fullName: "Bot C3 Retry", purpose: "Idempotency test" },
      { clock },
    );
    const grantId = await createPendingGrant(String(svc.id), projectEntId, {
      level: "developer",
      expiresAt: new Date("2026-12-25T10:00:00.000Z"),
    });

    const usersBefore = stub.state.users.size;
    const tokensBefore = stub.state.accessTokens.size;
    stub.clearRequests();
    // Fault right after POST /access_tokens succeeds, before the sync_grant transaction commits.
    stub.queueFault({ method: "GET", pathPrefix: "/api/v4/users/", status: 500 });

    await expect(runDirectSync(grantId)).rejects.toMatchObject({
      kind: "retryable",
      code: "system_unavailable",
    });

    // GitLab created exactly one bot and one token, while DB rolled back cleanly.
    expect(stub.state.users.size).toBe(usersBefore + 1);
    expect(stub.state.accessTokens.size).toBe(tokensBefore + 1);
    const grantAfterFail = await db
      .selectFrom("access_grant")
      .select("status")
      .where("id", "=", grantId)
      .executeTakeFirstOrThrow();
    expect(grantAfterFail.status).toBe("pending");
    const credAfterFail = await db
      .selectFrom("service_credential")
      .select("id")
      .where("grant_id", "=", grantId)
      .executeTakeFirst();
    expect(credAfterFail).toBeUndefined();

    // Retry must find the active token by name `<login>-g<grantId>` and return `already`.
    const retryResult = await runDirectSync(grantId);
    expect(retryResult).toEqual({ status: "active", result: "already" });

    const postTokenRequests = stub.requests.filter(
      (r) => r.method === "POST" && r.path.endsWith("/access_tokens"),
    );
    expect(postTokenRequests).toHaveLength(1);
    expect(stub.state.users.size).toBe(usersBefore + 1);
    expect(stub.state.accessTokens.size).toBe(tokensBefore + 1);

    const credAfterRetry = await db
      .selectFrom("service_credential")
      .select(["external_id", "external_account_id"])
      .where("grant_id", "=", grantId)
      .executeTakeFirstOrThrow();
    const tokenInStub = [...stub.state.accessTokens.values()].find(
      (t) => t.name === `bot-c3-retry-g${grantId}`,
    );
    expect(credAfterRetry.external_id).toBe(String(tokenInStub?.id));
  });

  it("criterion 4: manual revoke, expiry, giveUp, and retirement revoke bot tokens, repeat gives already, drift stays silent, and human accounts are unaffected", async () => {
    // Seed an active human grant on project:platform/api to prove humans are unaffected.
    await db
      .insertInto("external_account")
      .values({
        system_id: gitlabSystemId,
        external_id: "101",
        login: "alice",
        person_id: humanPersonId,
        created_by_dopusk: false,
      })
      .execute();
    const humanGrant = await db
      .insertInto("access_grant")
      .values({
        person_id: humanPersonId,
        entitlement_id: projectEntId,
        origin: "import",
        status: "active",
        valid_from: clock.now(),
        level: "developer",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const provisionSvc = async (login: string, entId: string, expiresAt: Date | null) => {
      const svc = await createServiceIdentity(
        db,
        owner,
        { login, fullName: login, purpose: `Test ${login}` },
        { clock },
      );
      const grantId = await createPendingGrant(String(svc.id), entId, {
        level: "developer",
        expiresAt,
      });
      await runDirectSync(grantId);
      const token = [...stub.state.accessTokens.values()].find(
        (entry) => entry.name === `${login}-g${grantId}`,
      );
      if (!token) throw new Error(`Expected stub token for ${login}`);
      return { svc, grantId, token };
    };

    const manual = await provisionSvc("bot-c4-manual", projectEntId, null);
    const expiring = await provisionSvc(
      "bot-c4-expiry",
      projectEntId,
      new Date("2026-12-13T10:00:00.000Z"),
    );
    const givenUp = await provisionSvc("bot-c4-giveup", groupEntId, null);
    const retiring = await provisionSvc("bot-c4-retire", projectEntId, null);

    // Start the real worker to drain sync_grant and disable_account jobs end-to-end.
    worker = createWorker({
      config,
      db,
      boss: workerBoss,
      clock,
    });
    await worker.start();

    const outbox = createOutbox({ boss: apiBoss, outboxConfig: config.outbox });
    const connector = createGitLabConnector(
      {
        connection: config.systems.find((s) => s.code === "gitlab")?.connection ?? {},
        secrets: { tokenEnv: stub.state.token },
      },
      { now: () => clock.now().getTime() },
    );

    stub.clearRequests();

    // 1) Manual revocation by admin
    await revokeGrant(
      db,
      admin,
      Number(manual.grantId),
      { comment: "No longer needed" },
      { clock, outbox, notify: noopNotify },
    );

    // 2) Expiry
    clock.set("2026-12-14T10:00:00.000Z");
    await expireGrants(db, {
      clock,
      outbox,
      notify: noopNotify,
      reconcileConfig: config,
    });

    // 3) Owner giveUp
    await revokeGrant(
      db,
      owner,
      Number(givenUp.grantId),
      { giveUp: true },
      { clock, outbox, notify: noopNotify },
    );

    // 4) Service identity retirement (offboarding: revokes grant + runs disable_account on bot)
    await retireMyServiceIdentity(
      db,
      owner,
      retiring.svc.id,
      { justification: "Decommissioned" },
      {
        clock,
        outbox,
        connectorSchemas: { gitlab: GITLAB_CONNECTOR_SCHEMA },
      },
    );

    const allGrantIds = [manual.grantId, expiring.grantId, givenUp.grantId, retiring.grantId];
    await waitUntil(async () => {
      const grants = await db
        .selectFrom("access_grant")
        .select(["id", "status"])
        .where("id", "in", allGrantIds)
        .execute();
      const retiredAccount = await db
        .selectFrom("external_account")
        .select("disabled_at")
        .where("system_id", "=", gitlabSystemId)
        .where("person_id", "=", String(retiring.svc.id))
        .executeTakeFirst();
      return (
        grants.length === allGrantIds.length &&
        grants.every((g) => g.status === "revoked") &&
        retiredAccount?.disabled_at !== null
      );
    });

    // Every bot token is revoked in GitLab and recorded as revoked in service_credential.
    for (const item of [manual, expiring, givenUp, retiring]) {
      const stubToken = stub.state.accessTokens.get(item.token.id);
      expect(stubToken?.active).toBe(false);
      expect(stubToken?.revoked).toBe(true);
      const cred = await db
        .selectFrom("service_credential")
        .select("revoked_at")
        .where("grant_id", "=", item.grantId)
        .executeTakeFirstOrThrow();
      expect(cred.revoked_at).not.toBeNull();
    }

    // No DELETE /members/:botId or POST /users/:botId/block was called for any token bot.
    const botIds = new Set(
      [manual, expiring, givenUp, retiring].map((x) => String(x.token.userId)),
    );
    expect(
      stub.requests.filter(
        (r) =>
          r.method === "DELETE" &&
          r.path.includes("/members/") &&
          botIds.has(r.path.split("/").at(-1) ?? ""),
      ),
    ).toHaveLength(0);
    expect(
      stub.requests.filter((r) => r.method === "POST" && r.path.endsWith("/block")),
    ).toHaveLength(0);

    // Repeat revoke on a bot returns `already`.
    const botAccount = {
      externalId: String(manual.token.userId),
      login: stub.state.users.get(manual.token.userId)?.username,
    };
    await expect(
      connector.revoke(botAccount, { object: "project:platform/api", level: "developer" }),
    ).resolves.toEqual({ result: "already" });

    // Criterion 6: bots stay in GitLab projectMembers after revocation (30-day retention),
    // yet listMembers omits bots without an active token so reconciliation produces no extra drift.
    expect(stub.state.projectMembers.get("platform/api")?.has(manual.token.userId)).toBe(true);
    const visibleProjectMemberIds = (await connector.listMembers("project:platform/api")).map(
      (m) => m.account.externalId,
    );
    expect(visibleProjectMemberIds).toContain("101");
    for (const revokedBot of [manual, expiring, retiring]) {
      expect(visibleProjectMemberIds).not.toContain(String(revokedBot.token.userId));
    }

    // Human account (alice, id=101) is completely unaffected.
    expect(stub.state.projectMembers.get("platform/api")?.has(101)).toBe(true);
    const humanGrantRow = await db
      .selectFrom("access_grant")
      .select("status")
      .where("id", "=", humanGrant.id)
      .executeTakeFirstOrThrow();
    expect(humanGrantRow.status).toBe("active");
  }, 60_000);

  it("F1: refuses a second GitLab grant while an unrevoked token bot exists, and rebinds to a new bot after revocation without calling members mutations", async () => {
    const svc = await createServiceIdentity(
      db,
      owner,
      { login: "bot-f1-repeat", fullName: "Bot F1 Repeat", purpose: "Single token bot invariant" },
      { clock },
    );

    const firstGrantId = await createPendingGrant(String(svc.id), projectEntId, {
      level: "developer",
    });
    expect(await runDirectSync(firstGrantId)).toEqual({ status: "active", result: "changed" });

    const firstAccount = await db
      .selectFrom("external_account")
      .select(["id", "external_id"])
      .where("system_id", "=", gitlabSystemId)
      .where("person_id", "=", String(svc.id))
      .executeTakeFirstOrThrow();
    const firstCred = await db
      .selectFrom("service_credential")
      .select(["id", "external_id", "external_account_id"])
      .where("grant_id", "=", firstGrantId)
      .executeTakeFirstOrThrow();

    // (i) Second grant on another resource while the first token is active -> permanent refusal before HTTP.
    const secondGrantId = await createPendingGrant(String(svc.id), groupEntId, {
      level: "reporter",
    });
    stub.clearRequests();
    await expect(runDirectSync(secondGrantId, { failOnError: true })).rejects.toMatchObject({
      kind: "permanent",
      code: "service_credential_exists",
    });
    expect(stub.requests).toHaveLength(0);
    const secondGrantRow = await db
      .selectFrom("access_grant")
      .select("status")
      .where("id", "=", secondGrantId)
      .executeTakeFirstOrThrow();
    expect(secondGrantRow.status).toBe("failed");
    const secondCred = await db
      .selectFrom("service_credential")
      .select("id")
      .where("grant_id", "=", secondGrantId)
      .executeTakeFirst();
    expect(secondCred).toBeUndefined();

    // (ii) After revoking the first grant, a new grant on the same resource creates a new token & bot
    // and rebinds external_account without any POST/PUT members calls for a bot.
    const outbox = createOutbox({ boss: apiBoss, outboxConfig: config.outbox });
    await revokeGrant(
      db,
      admin,
      Number(firstGrantId),
      { comment: "Replace token" },
      { clock, outbox, notify: noopNotify },
    );
    expect(await runDirectSync(firstGrantId)).toEqual({ status: "revoked", result: "changed" });

    const thirdGrantId = await createPendingGrant(String(svc.id), projectEntId, {
      level: "developer",
    });
    stub.clearRequests();
    expect(await runDirectSync(thirdGrantId)).toEqual({ status: "active", result: "changed" });

    expect(
      stub.requests.filter(
        (r) => (r.method === "POST" || r.method === "PUT") && r.path.includes("/members"),
      ),
    ).toHaveLength(0);

    const oldAccount = await db
      .selectFrom("external_account")
      .select(["id", "person_id"])
      .where("id", "=", firstAccount.id)
      .executeTakeFirstOrThrow();
    expect(oldAccount.person_id).toBeNull();

    const newAccount = await db
      .selectFrom("external_account")
      .select(["id", "external_id", "created_by_dopusk"])
      .where("system_id", "=", gitlabSystemId)
      .where("person_id", "=", String(svc.id))
      .executeTakeFirstOrThrow();
    expect(newAccount.id).not.toBe(firstAccount.id);
    expect(newAccount.external_id).not.toBe(firstAccount.external_id);
    expect(newAccount.created_by_dopusk).toBe(true);

    const thirdCred = await db
      .selectFrom("service_credential")
      .select(["external_id", "external_account_id", "revoked_at"])
      .where("grant_id", "=", thirdGrantId)
      .executeTakeFirstOrThrow();
    expect(thirdCred.external_account_id).toBe(newAccount.id);
    expect(thirdCred.external_id).not.toBe(firstCred.external_id);
    expect(thirdCred.revoked_at).toBeNull();

    const thirdToken = stub.state.accessTokens.get(Number(thirdCred.external_id));
    expect(thirdToken?.active).toBe(true);
    expect(thirdToken?.name).toBe(`bot-f1-repeat-g${thirdGrantId}`);

    // (iii) Re-syncing the same active grant after its GitLab token expires creates a new bot
    // and updates the existing service_credential row in place (new external_id, account, expiry).
    if (thirdToken) {
      thirdToken.active = false;
    }
    clock.set("2026-08-15T12:00:00.000Z");
    expect(await runDirectSync(thirdGrantId)).toEqual({ status: "active", result: "changed" });

    const refreshedAccount = await db
      .selectFrom("external_account")
      .select(["id", "external_id"])
      .where("system_id", "=", gitlabSystemId)
      .where("person_id", "=", String(svc.id))
      .executeTakeFirstOrThrow();
    expect(refreshedAccount.id).not.toBe(newAccount.id);

    const refreshedCreds = await db
      .selectFrom("service_credential")
      .select(["external_id", "external_account_id", "expires_at", "revoked_at"])
      .where("grant_id", "=", thirdGrantId)
      .execute();
    expect(refreshedCreds).toHaveLength(1);
    expect(refreshedCreds[0]?.external_account_id).toBe(refreshedAccount.id);
    expect(refreshedCreds[0]?.external_id).not.toBe(thirdCred.external_id);
    expect(refreshedCreds[0]?.revoked_at).toBeNull();
    const refreshedToken = stub.state.accessTokens.get(Number(refreshedCreds[0]?.external_id));
    expect(refreshedToken?.active).toBe(true);
    expect(refreshedCreds[0]?.expires_at.toISOString().slice(0, 10)).toBe(
      refreshedToken?.expiresAt,
    );
  });
});
