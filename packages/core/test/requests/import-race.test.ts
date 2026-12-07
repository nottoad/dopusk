import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { grantAppRolePrivileges, migratePgBoss, syncTargetSystems } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { KyselyPlugin, QueryId } from "kysely";
import { type Actor, applyMemberImport, applySystemSnapshot, createRequest } from "../../src/index";
import { openNamedDb, waitForLockWait } from "../locks";

interface LockTarget {
  table: string;
  modifiers: readonly string[];
}

function pauseOnceOnLock(targets: readonly LockTarget[], hook: () => Promise<void>): KyselyPlugin {
  let triggered = false;
  const matched = new Set<QueryId>();
  return {
    transformQuery({ node, queryId }) {
      if (!triggered && node.kind === "SelectQueryNode") {
        const serialized = JSON.stringify(node);
        const hitsTarget = targets.some(
          ({ table, modifiers }) =>
            serialized.includes(`"name":"${table}"`) &&
            modifiers.some((modifier) => serialized.includes(`"modifier":"${modifier}"`)),
        );
        if (hitsTarget) {
          triggered = true;
          matched.add(queryId);
        }
      }
      return node;
    },
    async transformResult({ result, queryId }) {
      if (matched.delete(queryId)) {
        await hook();
      }
      return result;
    },
  };
}

function createGate() {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markPaused: () => void = () => {};
  const paused = new Promise<void>((resolve) => {
    markPaused = resolve;
  });
  return { gate, paused, markPaused, release };
}

describe("member import and createRequest concurrency", () => {
  let tdb: TestDatabase;
  let config: AppConfig;
  const clock = new ManualClock("2026-12-07T10:00:00.000Z");

  let kcSystemId: string;
  let adminActor: Actor;
  let aliceActor: Actor;
  let bobActor: Actor;
  let aliceId: string;
  let bobId: string;
  let ent1Id: number;
  let ent2Id: number;

  beforeAll(async () => {
    tdb = await createTestDatabase();
    await migratePgBoss(tdb.url);
    await grantAppRolePrivileges(tdb.ownerDb);

    config = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
        DOPUSK_DATABASE_URL: tdb.appUrl,
        DOPUSK_AUTH_SECRET: "import-request-race-session-secret-32",
        DOPUSK_OIDC_CLIENT_SECRET: "import-request-race-oidc-secret",
      },
      {
        profile: "api",
        yaml: `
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
`,
      },
    );
    await syncTargetSystems(tdb.ownerDb, config.systems);
    kcSystemId = (
      await tdb.ownerDb
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "keycloak")
        .executeTakeFirstOrThrow()
    ).id;

    const insertPerson = async (login: string) =>
      (
        await tdb.ownerDb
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

    const adminId = await insertPerson("imp.req.admin");
    aliceId = await insertPerson("imp.req.alice");
    bobId = await insertPerson("imp.req.bob");

    adminActor = {
      kind: "user",
      userId: "u-imp-req-admin",
      personId: Number(adminId),
      login: "imp.req.admin",
      role: "admin",
      locale: "en",
    };
    aliceActor = {
      kind: "user",
      userId: "u-imp-req-alice",
      personId: Number(aliceId),
      login: "imp.req.alice",
      role: "user",
      locale: "en",
    };
    bobActor = {
      kind: "user",
      userId: "u-imp-req-bob",
      personId: Number(bobId),
      login: "imp.req.bob",
      role: "user",
      locale: "en",
    };

    const insertEnt = async (code: string, object: string) =>
      Number(
        (
          await tdb.ownerDb
            .insertInto("entitlement")
            .values({
              system_id: kcSystemId,
              code,
              name: code,
              external_ref: JSON.stringify({ object }),
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id,
      );

    ent1Id = await insertEnt("imp-req-1", "/import/req-race-1");
    ent2Id = await insertEnt("imp-req-2", "/import/req-race-2");

    await tdb.ownerDb
      .insertInto("external_account")
      .values([
        {
          system_id: kcSystemId,
          external_id: "kc-imp-req-alice",
          login: "imp.req.alice",
          person_id: aliceId,
        },
        {
          system_id: kcSystemId,
          external_id: "kc-imp-req-bob",
          login: "imp.req.bob",
          person_id: bobId,
        },
      ])
      .execute();

    await applySystemSnapshot(tdb.appDb, {
      systemId: kcSystemId,
      systemCode: "keycloak",
      identitySystemCode: "keycloak",
      clock,
      objects: [
        { kind: "group", externalId: "/import/req-race-1", name: "req-race-1", attrs: {} },
        { kind: "group", externalId: "/import/req-race-2", name: "req-race-2", attrs: {} },
        {
          kind: "account",
          externalId: "kc-imp-req-alice",
          name: "imp.req.alice",
          attrs: {
            login: "imp.req.alice",
            email: "imp.req.alice@example.com",
            emailVerified: true,
          },
        },
        {
          kind: "account",
          externalId: "kc-imp-req-bob",
          name: "imp.req.bob",
          attrs: {
            login: "imp.req.bob",
            email: "imp.req.bob@example.com",
            emailVerified: true,
          },
        },
      ],
      membersByGroup: new Map([
        ["/import/req-race-1", [{ account: { externalId: "kc-imp-req-alice" }, attrs: {} }]],
        ["/import/req-race-2", [{ account: { externalId: "kc-imp-req-bob" }, attrs: {} }]],
      ]),
    });
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  it("locks person before entitlement when applyMemberImport runs alongside createRequest", async () => {
    const importDb = openNamedDb(tdb.appUrl, "req-import-first", { lockTimeoutMs: 5_000 });
    const reqDb = openNamedDb(tdb.appUrl, "req-create-second", { lockTimeoutMs: 5_000 });
    const pause = createGate();
    let reqSettled = false;
    let importPromise: ReturnType<typeof applyMemberImport> | undefined;
    let reqPromise: ReturnType<typeof createRequest> | undefined;

    try {
      importPromise = applyMemberImport(
        importDb.withPlugin(
          pauseOnceOnLock(
            [
              { table: "person", modifiers: ["ForNoKeyUpdate", "ForUpdate"] },
              { table: "entitlement", modifiers: ["ForUpdate"] },
            ],
            async () => {
              pause.markPaused();
              await pause.gate;
            },
          ),
        ),
        adminActor,
        [ent1Id],
        { config, clock },
      );
      const importOutcome = Promise.allSettled([importPromise]);
      await Promise.race([pause.paused, importOutcome]);

      reqPromise = createRequest(
        reqDb,
        aliceActor,
        {
          justification: "Need access for lock-order test",
          items: [{ entitlementId: ent1Id, perpetual: true }],
        },
        { config, clock, notify: async () => {} },
      ).finally(() => {
        reqSettled = true;
      });
      const reqOutcome = Promise.allSettled([reqPromise]);

      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "req-create-second",
          blocker: "req-import-first",
          settled: () => reqSettled,
        }),
      ).toBe("waited");

      pause.release();
      expect(await importOutcome).toMatchObject([{ status: "fulfilled", value: { created: 1 } }]);
      const [rejectedReq] = await reqOutcome;
      expect(rejectedReq).toMatchObject({
        status: "rejected",
        reason: { code: "conflict", details: { reason: "open_grant_exists" } },
      });
    } finally {
      pause.release();
      await Promise.allSettled([importPromise, reqPromise]);
      await Promise.all([importDb.destroy(), reqDb.destroy()]);
    }
  }, 30_000);

  it("completes createRequest alongside applyMemberImport without 40P01 when request locks person first", async () => {
    const reqDb = openNamedDb(tdb.appUrl, "req-create-first", { lockTimeoutMs: 5_000 });
    const importDb = openNamedDb(tdb.appUrl, "req-import-second", { lockTimeoutMs: 5_000 });
    const pause = createGate();
    let importSettled = false;
    let reqPromise: ReturnType<typeof createRequest> | undefined;
    let importPromise: ReturnType<typeof applyMemberImport> | undefined;

    try {
      reqPromise = createRequest(
        reqDb.withPlugin(
          pauseOnceOnLock([{ table: "person", modifiers: ["ForUpdate"] }], async () => {
            pause.markPaused();
            await pause.gate;
          }),
        ),
        bobActor,
        {
          justification: "Need access for lock-order test",
          items: [{ entitlementId: ent2Id, perpetual: true }],
        },
        { config, clock, notify: async () => {} },
      );
      const reqOutcome = Promise.allSettled([reqPromise]);
      await Promise.race([pause.paused, reqOutcome]);

      importPromise = applyMemberImport(importDb, adminActor, [ent2Id], {
        config,
        clock,
      }).finally(() => {
        importSettled = true;
      });
      const importOutcome = Promise.allSettled([importPromise]);

      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "req-import-second",
          blocker: "req-create-first",
          settled: () => importSettled,
        }),
      ).toBe("waited");

      pause.release();
      expect(await reqOutcome).toMatchObject([
        { status: "fulfilled", value: { status: "pending" } },
      ]);
      expect(await importOutcome).toMatchObject([{ status: "fulfilled", value: { created: 1 } }]);
    } finally {
      pause.release();
      await Promise.allSettled([reqPromise, importPromise]);
      await Promise.all([reqDb.destroy(), importDb.destroy()]);
    }
  }, 30_000);
});
