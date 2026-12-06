import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import { type AppConfig, loadConfig } from "@dopusk/config";
import {
  errorEnvelopeSchema,
  itemDecisionResponseSchema,
  requestDetailSchema,
  taskAcceptedSchema,
} from "@dopusk/contract";
import { type Actor, getRequestDetail, recalculateRequestStatuses } from "@dopusk/core";
import {
  createApiBoss,
  type DopuskDatabase,
  grantAppRolePrivileges,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import type { PgBoss } from "pg-boss";
import type { ApiApp } from "../src/index";
import { createTestApp } from "./app";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const DAY_MS = 86_400_000;

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "api-onb-wiring-session-secret-32b",
  DOPUSK_OIDC_CLIENT_SECRET: "api-onb-wiring-oidc-secret-value",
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
      clientSecret: KC_WIRING_TEST_SECRET
    reconcileCeiling: enforce
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://git.example.com
    secrets:
      token: GL_WIRING_TEST_SECRET
    reconcileCeiling: enforce
lifecycle:
  expiryEvery: 5m
notify:
  channels:
    - name: test-log
      adapter: log
  routes:
    "*": test-log
outbox:
  retryLimit: 5
  retryDelay: 1s
  retryDelayMax: 2s
`;

function makeApiConfig(): AppConfig {
  return loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML });
}

interface FakeWorkerState {
  accountsBySystem: Record<string, Record<string, { externalId: string; login: string }>>;
  membershipsBySystem: Record<string, Record<string, Record<string, { expiresAt?: string }>>>;
  ensureCalls: Array<{ systemCode: string; login: string }>;
  grantCalls: Array<{ systemCode: string; externalId: string; object: string; expiresAt?: string }>;
}

const WORKER_HARNESS_SCRIPT = `
import { loadConfig } from "@dopusk/config";
import { GITLAB_CONNECTOR_SCHEMA } from "@dopusk/connector-gitlab";
import { KEYCLOAK_CONNECTOR_SCHEMA } from "@dopusk/connector-keycloak";
import { ConnectorError } from "@dopusk/connector-kit";
import { createKysely, createServicePool, createWorkerBoss } from "@dopusk/db";
import { ManualClock } from "@dopusk/testing";
import { createWorker } from "./src/index";

const reader = Bun.stdin.stream().getReader();
const decoder = new TextDecoder();
let buffer = "";

async function readLine() {
  while (true) {
    const nl = buffer.indexOf("\\n");
    if (nl !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      return line;
    }
    const { value, done } = await reader.read();
    if (done) return null;
    buffer += decoder.decode(value, { stream: true });
  }
}

const initLine = await readLine();
if (!initLine) throw new Error("Missing worker init payload");
const init = JSON.parse(initLine);

const config = loadConfig(
  {
    DOPUSK_ENV: "test",
    DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
    DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
    DOPUSK_DATABASE_URL: init.dbUrl,
    DOPUSK_AUTH_SECRET: "wrk-onb-wiring-session-secret-32b",
    DOPUSK_OIDC_CLIENT_SECRET: "wrk-onb-wiring-oidc-secret-value",
    KC_WIRING_TEST_SECRET: "fake-kc-service-secret",
    GL_WIRING_TEST_SECRET: "fake-gl-service-secret",
  },
  {
    profile: "worker",
    yaml: init.workerYaml,
  },
);

const systemStates = new Map();
function getSystemState(systemCode) {
  let state = systemStates.get(systemCode);
  if (!state) {
    state = {
      accountsByLogin: new Map(),
      accountsById: new Map(),
      memberships: new Map(),
      seq: 0,
    };
    systemStates.set(systemCode, state);
  }
  return state;
}

const ensureCalls = [];
const grantCalls = [];
let smtpConfigured = true;

for (const seed of init.seedAccounts ?? []) {
  const st = getSystemState(seed.systemCode ?? "keycloak");
  st.accountsByLogin.set(seed.login, seed);
  st.accountsById.set(seed.externalId, seed);
}
for (const seed of init.seedMemberships ?? []) {
  const st = getSystemState(seed.systemCode ?? "keycloak");
  let group = st.memberships.get(seed.object);
  if (!group) {
    group = new Map();
    st.memberships.set(seed.object, group);
  }
  group.set(seed.externalId, seed.expiresAt ? { expiresAt: seed.expiresAt } : {});
}

function makeFakeConnector(systemCode) {
  const st = getSystemState(systemCode);
  const schema = systemCode === "gitlab" ? GITLAB_CONNECTOR_SCHEMA : KEYCLOAK_CONNECTOR_SCHEMA;
  return {
    describe: () => schema,
    check: async () => ({ reachable: true, missingPermissions: [], warnings: [] }),
    listObjects: async () => [],
    listMembers: async (object) => {
      const group = st.memberships.get(object);
      if (!group) return [];
      return [...group].map(([externalId, m]) => ({
        account: { externalId, login: st.accountsById.get(externalId)?.login },
        attrs: m.expiresAt ? { expiresAt: m.expiresAt } : {},
      }));
    },
    grant: async (account, ref, options) => {
      grantCalls.push({
        systemCode,
        externalId: account.externalId,
        object: ref.object,
        ...(options?.expiresAt ? { expiresAt: options.expiresAt.toISOString() } : {}),
      });
      if (!st.accountsById.has(account.externalId)) {
        throw new ConnectorError("permanent", "account_missing", "Account missing");
      }
      let group = st.memberships.get(ref.object);
      if (!group) {
        group = new Map();
        st.memberships.set(ref.object, group);
      }
      const existing = group.get(account.externalId);
      const nextExpires = options?.expiresAt?.toISOString();
      if (existing) {
        if (nextExpires === undefined || nextExpires === existing.expiresAt) {
          return { result: "already" };
        }
        group.set(account.externalId, { expiresAt: nextExpires });
        return { result: "changed" };
      }
      group.set(account.externalId, nextExpires ? { expiresAt: nextExpires } : {});
      return { result: "changed" };
    },
    revoke: async (account, ref) => {
      if (st.memberships.get(ref.object)?.delete(account.externalId)) {
        return { result: "changed" };
      }
      return { result: "already" };
    },
    ensureAccount: async (person) => {
      ensureCalls.push({ systemCode, login: person.login });
      if (systemCode === "keycloak" && !smtpConfigured) {
        throw new ConnectorError("permanent", "mail_not_configured", "SMTP not configured");
      }
      const existing = st.accountsByLogin.get(person.login);
      if (existing) {
        return {
          result: "already",
          account: { externalId: existing.externalId, login: existing.login },
        };
      }
      st.seq += 1;
      const state = { externalId: "fake-" + systemCode + "-" + st.seq, login: person.login };
      st.accountsByLogin.set(person.login, state);
      st.accountsById.set(state.externalId, state);
      return {
        result: "changed",
        account: { externalId: state.externalId, login: state.login },
      };
    },
  };
}

const pool = createServicePool({ connectionString: init.dbUrl });
const db = createKysely(pool);
const workerBoss = createWorkerBoss(init.dbUrl);
const clock = new ManualClock(init.nowIso);

const worker = createWorker({
  config,
  db,
  clock,
  boss: workerBoss,
  resolveConnector: (systemCode) => makeFakeConnector(systemCode),
  port: 0,
  hostname: "127.0.0.1",
  pollingIntervalSeconds: 0.5,
});

await worker.start();
console.log("READY");

while (true) {
  const line = await readLine();
  if (line === null) break;
  const cmd = JSON.parse(line);
  if (cmd.op === "state") {
    const accountsBySystem = {};
    const membershipsBySystem = {};
    for (const [sysCode, st] of systemStates) {
      accountsBySystem[sysCode] = Object.fromEntries(st.accountsByLogin);
      const memObj = {};
      for (const [obj, group] of st.memberships) {
        memObj[obj] = Object.fromEntries(group);
      }
      membershipsBySystem[sysCode] = memObj;
    }
    console.log("RES:" + JSON.stringify({
      id: cmd.id,
      data: {
        accountsBySystem,
        membershipsBySystem,
        ensureCalls,
        grantCalls,
      },
    }));
  } else if (cmd.op === "smtp") {
    smtpConfigured = Boolean(cmd.configured);
    console.log("RES:" + JSON.stringify({ id: cmd.id, data: { smtpConfigured } }));
  } else if (cmd.op === "stop") {
    await worker.stop().catch(() => {});
    await db.destroy().catch(() => {});
    console.log("RES:" + JSON.stringify({ id: cmd.id, data: { stopped: true } }));
    process.exit(0);
  }
}
`;

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await Bun.sleep(50);
  }
  throw new Error(`Timed out waiting after ${timeoutMs}ms`);
}

describe("createApp + createWorker wiring for onboarding and extension", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  let app: ApiApp;
  let workerProc: ReturnType<typeof Bun.spawn> | undefined;
  let stdoutReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let stdoutBuf = "";
  let cmdSeq = 0;

  const config = makeApiConfig();
  const clock = new ManualClock("2026-09-15T12:00:00.000Z");
  const actors: Record<string, Extract<Actor, { kind: "user" }>> = {};
  let systemId: string;
  let glSystemId: string;
  let stdEnt1Id: number;
  let stdEnt2Id: number;
  let glStdEnt1Id: number;
  let extEntId: number;
  let extGrantId: string;

  const plusDays = (days: number): Date => new Date(clock.now().getTime() + days * DAY_MS);

  async function readWorkerLine(timeoutMs = 20_000): Promise<string> {
    if (!stdoutReader) {
      throw new Error("Worker stdout reader is not initialized");
    }
    const decoder = new TextDecoder();
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const nl = stdoutBuf.indexOf("\n");
      if (nl !== -1) {
        const line = stdoutBuf.slice(0, nl);
        stdoutBuf = stdoutBuf.slice(nl + 1);
        return line;
      }
      const { value, done } = await stdoutReader.read();
      if (done) {
        const stderrText =
          workerProc?.stderr && typeof workerProc.stderr !== "number"
            ? await new Response(workerProc.stderr).text()
            : "";
        throw new Error(`Worker exited unexpectedly: ${stdoutBuf}\n${stderrText}`);
      }
      stdoutBuf += decoder.decode(value, { stream: true });
    }
    throw new Error(`Timed out reading worker output after ${timeoutMs}ms`);
  }

  async function sendWorkerCmd<T>(op: string, extra?: Record<string, unknown>): Promise<T> {
    if (!workerProc?.stdin || typeof workerProc.stdin === "number") {
      throw new Error("Worker stdin is not available");
    }
    cmdSeq += 1;
    const id = cmdSeq;
    workerProc.stdin.write(`${JSON.stringify({ id, op, ...extra })}\n`);
    while (true) {
      const line = await readWorkerLine();
      if (!line.startsWith("RES:")) {
        continue;
      }
      const payload = JSON.parse(line.slice(4)) as { id: number; data: T };
      if (payload.id === id) {
        return payload.data;
      }
    }
  }

  async function workerState(): Promise<FakeWorkerState> {
    return sendWorkerCmd<FakeWorkerState>("state");
  }

  async function setWorkerSmtp(configured: boolean): Promise<void> {
    await sendWorkerCmd("smtp", { configured });
  }

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);

    await syncTargetSystems(db, config.systems);
    systemId = (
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

    const seedActor = async (
      key: string,
      login: string,
      fullName: string,
      role: "admin" | "user",
    ) => {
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
      actors[key] = {
        kind: "user",
        userId: `wire-${key}`,
        personId: Number(person.id),
        login,
        role,
        locale: "en",
      };
      return person.id;
    };

    await seedActor("admin1", "wire.admin1", "Wire Admin 1", "admin");
    await seedActor("admin2", "wire.admin2", "Wire Admin 2", "admin");
    const ownerId = await seedActor("owner1", "wire.owner1", "Wire Owner 1", "user");
    const holderId = await seedActor("holder1", "wire.holder1", "Wire Holder 1", "user");

    const seedEnt = async (
      targetSystemId: string,
      code: string,
      name: string,
      extra?: { maxDays?: number },
    ) => {
      const ent = await db
        .insertInto("entitlement")
        .values({
          system_id: targetSystemId,
          code,
          name,
          external_ref: JSON.stringify({ object: `/${code}` }),
          approval_class: "standard",
          ...(extra?.maxDays
            ? { term_policy: "fixed", default_term_days: 30, max_term_days: extra.maxDays }
            : {}),
          is_requestable: true,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("entitlement_owner")
        .values({ entitlement_id: ent.id, person_id: ownerId })
        .execute();
      return Number(ent.id);
    };

    stdEnt1Id = await seedEnt(systemId, "wire-std-1", "Wire Standard 1");
    stdEnt2Id = await seedEnt(systemId, "wire-std-2", "Wire Standard 2");
    glStdEnt1Id = await seedEnt(glSystemId, "gl-wire-std-1", "GitLab Wire Standard 1");
    extEntId = await seedEnt(systemId, "wire-ext-1", "Wire Extendable 1", { maxDays: 90 });

    await db
      .insertInto("external_account")
      .values({
        system_id: systemId,
        external_id: "kc-wire-holder1",
        login: "wire.holder1",
        person_id: holderId,
        created_by_dopusk: true,
      })
      .execute();

    const initialExpires = plusDays(10);
    const grantRow = await db
      .insertInto("access_grant")
      .values({
        person_id: holderId,
        entitlement_id: String(extEntId),
        origin: "import",
        status: "active",
        valid_from: clock.now(),
        expires_at: initialExpires,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    extGrantId = grantRow.id;

    boss = createApiBoss(testDb.appUrl);
    app = createTestApp({
      config,
      db,
      clock,
      boss,
      resolveActor: async (request) => actors[request.headers.get("x-test-actor") ?? ""] ?? null,
    });

    const workerDir = resolve(import.meta.dir, "../../worker");
    const workerYaml = TEST_YAML.replace(
      "clientSecret: KC_WIRING_TEST_SECRET",
      "clientSecretEnv: KC_WIRING_TEST_SECRET",
    ).replace("token: GL_WIRING_TEST_SECRET", "tokenEnv: GL_WIRING_TEST_SECRET");
    const initPayload = JSON.stringify({
      dbUrl: testDb.appUrl,
      workerYaml,
      nowIso: clock.now().toISOString(),
      seedAccounts: [{ externalId: "kc-wire-holder1", login: "wire.holder1" }],
      seedMemberships: [
        {
          object: "/wire-ext-1",
          externalId: "kc-wire-holder1",
          expiresAt: initialExpires.toISOString(),
        },
      ],
    });

    workerProc = Bun.spawn(["bun", "-e", WORKER_HARNESS_SCRIPT], {
      cwd: workerDir,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });

    if (!workerProc.stdin || typeof workerProc.stdin === "number") {
      throw new Error("Missing worker stdin pipe");
    }
    workerProc.stdin.write(`${initPayload}\n`);

    const stdout = workerProc.stdout;
    if (!stdout || typeof stdout === "number") {
      throw new Error("Missing worker stdout pipe");
    }
    stdoutReader = stdout.getReader();
    while (true) {
      const line = await readWorkerLine();
      if (line.trim() === "READY") {
        break;
      }
    }
  }, 120_000);

  afterAll(async () => {
    if (workerProc) {
      await sendWorkerCmd("stop").catch(() => {});
      await Promise.race([workerProc.exited, Bun.sleep(3_000)]);
      workerProc.kill();
    }
    await app?.stop().catch(() => {});
    await testDb?.stop();
  }, 60_000);

  it("wires onboarding end-to-end: create -> awaiting_approval -> approve 1st non-identity item -> hook creates identity account -> active", async () => {
    const createRes = await app.handle(
      new Request("http://localhost/api/onboarding", {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-actor": "admin1" },
        body: JSON.stringify({
          login: "nina.wired",
          fullName: "Nina Wired",
          email: "nina.wired@example.com",
          kind: "employee",
          justification: "Wired onboarding test",
          items: [
            { entitlementId: glStdEnt1Id, perpetual: true },
            { entitlementId: stdEnt2Id, perpetual: true },
          ],
        }),
      }),
    );
    expect(createRes.status).toBe(201);
    const created = requestDetailSchema.parse(await createRes.json());
    expect(created.kind).toBe("onboarding");
    expect(created.status).toBe("pending");
    expect(created.beneficiary.status).toBe("pending");
    expect(created.accountStep).toEqual({ status: "awaiting_approval" });

    // Direct core getRequestDetail also reports awaiting_approval before any approval.
    const detailBefore = await getRequestDetail(
      db,
      actors.admin1 ?? null,
      created.id,
      config.auth.identitySystem,
    );
    expect(detailBefore.accountStep).toEqual({ status: "awaiting_approval" });

    const item1 = created.items.find((entry) => entry.entitlement.id === glStdEnt1Id);
    const item2 = created.items.find((entry) => entry.entitlement.id === stdEnt2Id);
    if (!item1 || !item2) throw new Error("Missing onboarding items");

    // Approve first item (GitLab, NOT the sign-in system) through real approvals route.
    const approve1Res = await app.handle(
      new Request(`http://localhost/api/request-items/${item1.id}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-actor": "owner1" },
        body: JSON.stringify({ decision: "approved" }),
      }),
    );
    expect(approve1Res.status).toBe(200);
    expect(itemDecisionResponseSchema.parse(await approve1Res.json()).item.status).toBe("approved");

    // onOnboardingFirstItemApproved must enqueue ensure_account in the sign-in system immediately.
    const kcEnsureTask = await db
      .selectFrom("outbox_task")
      .select(["id", "system_id"])
      .where("operation", "=", "ensure_account")
      .where("person_id", "=", String(created.beneficiary.id))
      .where("system_id", "=", systemId)
      .executeTakeFirst();
    expect(kcEnsureTask).toBeDefined();

    // Real worker processes identity ensure_account + GitLab sync_grant -> person active and grant1 active.
    await waitUntil(async () => {
      const person = await db
        .selectFrom("person")
        .select("status")
        .where("id", "=", String(created.beneficiary.id))
        .executeTakeFirst();
      const grant = await db
        .selectFrom("access_grant")
        .select("status")
        .where("request_item_id", "=", String(item1.id))
        .executeTakeFirst();
      return person?.status === "active" && grant?.status === "active";
    });

    const midDetailRes = await app.handle(
      new Request(`http://localhost/api/requests/${created.id}`, {
        headers: { "x-test-actor": "admin1" },
      }),
    );
    expect(midDetailRes.status).toBe(200);
    const midDetail = requestDetailSchema.parse(await midDetailRes.json());
    expect(midDetail.beneficiary.status).toBe("active");
    expect(midDetail.accountStep?.status).toBe("created");
    expect(midDetail.status).toBe("pending");

    // Approve second item (Keycloak) -> request reaches completed without a second ensure_account.
    const approve2Res = await app.handle(
      new Request(`http://localhost/api/request-items/${item2.id}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-actor": "owner1" },
        body: JSON.stringify({ decision: "approved" }),
      }),
    );
    expect(approve2Res.status).toBe(200);

    await waitUntil(async () => {
      const reqRow = await db
        .selectFrom("request")
        .select("status")
        .where("id", "=", String(created.id))
        .executeTakeFirst();
      return reqRow?.status === "completed";
    });

    const finalDetail = await getRequestDetail(
      db,
      actors.admin1 ?? null,
      created.id,
      config.auth.identitySystem,
    );
    expect(finalDetail.status).toBe("completed");
    expect(finalDetail.accountStep?.status).toBe("created");

    const state = await workerState();
    const kcAccount = state.accountsBySystem.keycloak?.["nina.wired"];
    const glAccount = state.accountsBySystem.gitlab?.["nina.wired"];
    expect(kcAccount).toBeDefined();
    expect(glAccount).toBeDefined();
    expect(
      state.ensureCalls.filter(
        (call) => call.systemCode === "keycloak" && call.login === "nina.wired",
      ),
    ).toHaveLength(1);
    expect(
      state.membershipsBySystem.gitlab?.["/gl-wire-std-1"]?.[glAccount?.externalId ?? ""],
    ).toBeDefined();
    expect(
      state.membershipsBySystem.keycloak?.["/wire-std-2"]?.[kcAccount?.externalId ?? ""],
    ).toBeDefined();
  }, 60_000);

  it("handles ensure_account failure, preserves failed request status across recalculateRequestStatuses, and recovers on retry-account", async () => {
    await setWorkerSmtp(false);
    try {
      const createRes = await app.handle(
        new Request("http://localhost/api/onboarding", {
          method: "POST",
          headers: { "content-type": "application/json", "x-test-actor": "admin1" },
          body: JSON.stringify({
            login: "fail.wired",
            fullName: "Fail Wired",
            email: "fail.wired@example.com",
            kind: "employee",
            justification: "Failure and retry wiring test",
            items: [
              { entitlementId: glStdEnt1Id, perpetual: true },
              { entitlementId: stdEnt1Id, perpetual: true },
            ],
          }),
        }),
      );
      expect(createRes.status).toBe(201);
      const created = requestDetailSchema.parse(await createRes.json());
      const item1 = created.items.find((entry) => entry.entitlement.id === glStdEnt1Id);
      const item2 = created.items.find((entry) => entry.entitlement.id === stdEnt1Id);
      if (!item1 || !item2) throw new Error("Missing onboarding items");

      const approve1Res = await app.handle(
        new Request(`http://localhost/api/request-items/${item1.id}/decision`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-test-actor": "owner1" },
          body: JSON.stringify({ decision: "approved" }),
        }),
      );
      expect(approve1Res.status).toBe(200);

      await waitUntil(async () => {
        const reqRow = await db
          .selectFrom("request")
          .select("status")
          .where("id", "=", String(created.id))
          .executeTakeFirst();
        const glGrant = await db
          .selectFrom("access_grant")
          .select("status")
          .where("request_item_id", "=", String(item1.id))
          .executeTakeFirst();
        return reqRow?.status === "failed" && glGrant?.status === "active";
      });

      // Recalculating statuses (e.g. after GitLab ensure_account/sync_grant settled) must keep "failed".
      await db
        .transaction()
        .execute((trx) => recalculateRequestStatuses(trx, [String(created.id)], clock.now()));

      const failedDetail = await getRequestDetail(
        db,
        actors.admin1 ?? null,
        created.id,
        config.auth.identitySystem,
      );
      expect(failedDetail.status).toBe("failed");
      expect(failedDetail.accountStep).toMatchObject({
        status: "failed",
        error: "mail_not_configured",
      });

      await setWorkerSmtp(true);
      const retryRes = await app.handle(
        new Request(`http://localhost/api/onboarding/${created.id}/retry-account`, {
          method: "POST",
          headers: { "x-test-actor": "admin1" },
        }),
      );
      expect(retryRes.status).toBe(202);
      const retryAccepted = taskAcceptedSchema.parse(await retryRes.json());

      await waitUntil(async () => {
        const taskRow = await db
          .selectFrom("outbox_task")
          .select("status")
          .where("id", "=", String(retryAccepted.taskId))
          .executeTakeFirst();
        const personRow = await db
          .selectFrom("person")
          .select("status")
          .where("id", "=", String(created.beneficiary.id))
          .executeTakeFirst();
        return taskRow?.status === "done" && personRow?.status === "active";
      });

      // Approve second item so onboarding completes cleanly.
      const approve2Res = await app.handle(
        new Request(`http://localhost/api/request-items/${item2.id}/decision`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-test-actor": "owner1" },
          body: JSON.stringify({ decision: "approved" }),
        }),
      );
      expect(approve2Res.status).toBe(200);

      await waitUntil(async () => {
        const reqRow = await db
          .selectFrom("request")
          .select("status")
          .where("id", "=", String(created.id))
          .executeTakeFirst();
        return reqRow?.status === "completed";
      });
    } finally {
      await setWorkerSmtp(true);
    }
  }, 60_000);

  it("wires extension end-to-end through createApp and worker, extending grant and fake connector membership", async () => {
    const schedules = await sql<{ name: string; cron: string }>`
      SELECT name, cron FROM pgboss.schedule WHERE name = 'grants.remind'
    `.execute(testDb.ownerDb);
    expect(schedules.rows).toEqual([{ name: "grants.remind", cron: "0 6 * * *" }]);

    const targetExpiry = plusDays(30);
    const extendRes = await app.handle(
      new Request(`http://localhost/api/grants/${extGrantId}/extend`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-actor": "holder1" },
        body: JSON.stringify({
          requestedUntil: targetExpiry.toISOString(),
          justification: "Project milestone extended",
        }),
      }),
    );
    expect(extendRes.status).toBe(201);
    const extRequest = requestDetailSchema.parse(await extendRes.json());
    expect(extRequest.kind).toBe("access");
    expect(extRequest.items).toHaveLength(1);
    const extItem = extRequest.items[0];
    if (!extItem) throw new Error("Missing extension item");
    expect(extItem.kind).toBe("extension");
    expect(extItem.grantId).toBe(Number(extGrantId));

    // Self-approval by holder is blocked.
    const selfDecision = await app.handle(
      new Request(`http://localhost/api/request-items/${extItem.id}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-actor": "holder1" },
        body: JSON.stringify({ decision: "approved" }),
      }),
    );
    expect(selfDecision.status).toBe(403);
    expect(errorEnvelopeSchema.parse(await selfDecision.json()).details).toMatchObject({
      reason: "own_request",
    });

    // Owner approves extension -> grant expires_at updates and worker syncs fake connector.
    const approveRes = await app.handle(
      new Request(`http://localhost/api/request-items/${extItem.id}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-actor": "owner1" },
        body: JSON.stringify({ decision: "approved" }),
      }),
    );
    expect(approveRes.status).toBe(200);
    const decided = itemDecisionResponseSchema.parse(await approveRes.json());
    expect(decided.item.status).toBe("provisioned");

    const updatedGrant = await db
      .selectFrom("access_grant")
      .select(["status", "expires_at"])
      .where("id", "=", extGrantId)
      .executeTakeFirstOrThrow();
    expect(updatedGrant.status).toBe("active");
    expect(updatedGrant.expires_at?.toISOString()).toBe(targetExpiry.toISOString());

    await waitUntil(async () => {
      const state = await workerState();
      const syncTask = await db
        .selectFrom("outbox_task")
        .select("status")
        .where("operation", "=", "sync_grant")
        .where("grant_id", "=", extGrantId)
        .orderBy("id", "desc")
        .limit(1)
        .executeTakeFirst();
      return (
        syncTask?.status === "done" &&
        state.membershipsBySystem.keycloak?.["/wire-ext-1"]?.["kc-wire-holder1"]?.expiresAt ===
          targetExpiry.toISOString()
      );
    });

    const syncTasks = await db
      .selectFrom("outbox_task")
      .select(["status", "result"])
      .where("operation", "=", "sync_grant")
      .where("grant_id", "=", extGrantId)
      .orderBy("id", "desc")
      .limit(1)
      .executeTakeFirstOrThrow();
    expect(syncTasks.status).toBe("done");
    expect(syncTasks.result).toMatchObject({ status: "active", result: "changed" });
  }, 60_000);
});
