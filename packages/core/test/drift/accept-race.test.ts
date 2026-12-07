import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { grantAppRolePrivileges, migratePgBoss, syncTargetSystems } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { KyselyPlugin, QueryId } from "kysely";
import {
  type Actor,
  acceptDrift,
  applySystemSnapshot,
  changeManualAccountLink,
  runSystemReconcile,
} from "../../src/index";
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

describe("acceptDrift concurrency", () => {
  let tdb: TestDatabase;
  let config: AppConfig;
  const clock = new ManualClock("2026-12-07T10:00:00.000Z");

  let kcSystemId: string;
  let glSystemId: string;
  let adminActor: Actor;
  let aliceId: string;
  let bobId: string;
  let carolId: string;
  let daveId: string;
  let aliceDriftId: number;
  let bobDriftId: number;
  let carolDriftId: number;
  let daveDriftId: number;
  let bobGlAccountId: string;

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
        DOPUSK_AUTH_SECRET: "accept-drift-race-session-secret-32",
        DOPUSK_OIDC_CLIENT_SECRET: "accept-drift-race-oidc-secret",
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
    reconcileCeiling: observe
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://gitlab.example.com
    reconcileCeiling: observe
`,
      },
    );
    await syncTargetSystems(tdb.ownerDb, config.systems);
    const systems = await tdb.ownerDb.selectFrom("target_system").select(["id", "code"]).execute();
    kcSystemId = systems.find((row) => row.code === "keycloak")?.id ?? "";
    glSystemId = systems.find((row) => row.code === "gitlab")?.id ?? "";

    const insertPerson = async (login: string, fullName: string) =>
      (
        await tdb.ownerDb
          .insertInto("person")
          .values({
            login,
            full_name: fullName,
            email: `${login}@example.com`,
            kind: "employee",
            status: "active",
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id;

    const adminId = await insertPerson("drift.race.admin", "Drift Race Admin");
    aliceId = await insertPerson("drift.race.alice", "Old Alice");
    bobId = await insertPerson("drift.race.bob", "Old Bob");
    carolId = await insertPerson("drift.race.carol", "Carol Person");
    daveId = await insertPerson("drift.race.dave", "Old Dave");
    adminActor = {
      kind: "user",
      userId: "u-drift-race-admin",
      personId: Number(adminId),
      login: "drift.race.admin",
      role: "admin",
      locale: "en",
    };

    const kcEnt1 = (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: kcSystemId,
          code: "kc-drift-race-1",
          name: "Keycloak Drift Race 1",
          external_ref: JSON.stringify({ object: "/drift/race-1" }),
          reconcile_mode: "observe",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const kcEnt2 = (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: kcSystemId,
          code: "kc-drift-race-2",
          name: "Keycloak Drift Race 2",
          external_ref: JSON.stringify({ object: "/drift/race-2" }),
          reconcile_mode: "observe",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
    const glEnt = (
      await tdb.ownerDb
        .insertInto("entitlement")
        .values({
          system_id: glSystemId,
          code: "gl-drift-race",
          name: "GitLab Drift Race",
          external_ref: JSON.stringify({
            object: "group:drift-race",
            level: "developer",
            maxLevel: "maintainer",
          }),
          reconcile_mode: "observe",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    await tdb.ownerDb
      .insertInto("external_account")
      .values([
        {
          system_id: kcSystemId,
          external_id: "kc-race-alice",
          login: "drift.race.alice",
          person_id: aliceId,
        },
        {
          system_id: kcSystemId,
          external_id: "kc-race-dave",
          login: "drift.race.dave",
          person_id: daveId,
        },
      ])
      .execute();

    await applySystemSnapshot(tdb.appDb, {
      systemId: kcSystemId,
      systemCode: "keycloak",
      identitySystemCode: "keycloak",
      clock,
      objects: [
        { kind: "group", externalId: "/drift/race-1", name: "race-1", attrs: {} },
        { kind: "group", externalId: "/drift/race-2", name: "race-2", attrs: {} },
        {
          kind: "account",
          externalId: "kc-race-alice",
          name: "drift.race.alice",
          attrs: {
            login: "drift.race.alice",
            email: "drift.race.alice@example.com",
            emailVerified: true,
            firstName: "Old",
            lastName: "Alice",
          },
        },
        {
          kind: "account",
          externalId: "kc-race-dave",
          name: "drift.race.dave",
          attrs: {
            login: "drift.race.dave",
            email: "drift.race.dave@example.com",
            emailVerified: true,
            firstName: "Old",
            lastName: "Dave",
          },
        },
        {
          kind: "account",
          externalId: "kc-race-carol",
          name: "drift.race.carol",
          attrs: {
            login: "drift.race.carol",
            email: "drift.race.carol@example.com",
            emailVerified: false,
          },
        },
      ],
      membersByGroup: new Map([
        [
          "/drift/race-1",
          [
            { account: { externalId: "kc-race-alice" }, attrs: {} },
            { account: { externalId: "kc-race-carol" }, attrs: {} },
          ],
        ],
        ["/drift/race-2", [{ account: { externalId: "kc-race-dave" }, attrs: {} }]],
      ]),
    });

    await applySystemSnapshot(tdb.appDb, {
      systemId: glSystemId,
      systemCode: "gitlab",
      identitySystemCode: "keycloak",
      clock,
      objects: [
        { kind: "group", externalId: "group:drift-race", name: "drift-race", attrs: {} },
        {
          kind: "account",
          externalId: "gl-race-bob",
          name: "gl.race.bob",
          attrs: { login: "gl.race.bob", enabled: true },
        },
      ],
      membersByGroup: new Map([
        [
          "group:drift-race",
          [{ account: { externalId: "gl-race-bob" }, attrs: { level: "developer" } }],
        ],
      ]),
    });

    bobGlAccountId = (
      await tdb.ownerDb
        .selectFrom("external_account")
        .select("id")
        .where("system_id", "=", glSystemId)
        .where("external_id", "=", "gl-race-bob")
        .executeTakeFirstOrThrow()
    ).id;

    await changeManualAccountLink(
      tdb.appDb,
      adminActor,
      Number(bobGlAccountId),
      Number(bobId),
      "link",
      { identitySystem: "keycloak", clock },
    );

    const kcRun = await runSystemReconcile(tdb.appDb, kcSystemId, { clock, ceiling: "observe" });
    if (kcRun.status !== "done") throw new Error("Expected keycloak reconcile to finish");
    const glRun = await runSystemReconcile(tdb.appDb, glSystemId, { clock, ceiling: "observe" });
    if (glRun.status !== "done") throw new Error("Expected gitlab reconcile to finish");

    const drifts = await tdb.ownerDb
      .selectFrom("drift_event")
      .innerJoin("external_account", "external_account.id", "drift_event.external_account_id")
      .select(["drift_event.id", "drift_event.entitlement_id", "external_account.external_id"])
      .where("drift_event.kind", "=", "extra")
      .where("drift_event.resolved_at", "is", null)
      .execute();

    const driftOf = (entId: string, extId: string) => {
      const found = drifts.find((row) => row.entitlement_id === entId && row.external_id === extId);
      if (!found) throw new Error(`Missing drift for ${entId} / ${extId}`);
      return Number(found.id);
    };

    aliceDriftId = driftOf(kcEnt1, "kc-race-alice");
    carolDriftId = driftOf(kcEnt1, "kc-race-carol");
    daveDriftId = driftOf(kcEnt2, "kc-race-dave");
    bobDriftId = driftOf(glEnt, "gl-race-bob");
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  it("locks person before external_account when acceptDrift runs alongside an identity snapshot", async () => {
    const acceptDb = openNamedDb(tdb.appUrl, "accept-drift-writer", { lockTimeoutMs: 5_000 });
    const snapshotDb = openNamedDb(tdb.appUrl, "accept-drift-snapshot", { lockTimeoutMs: 5_000 });
    const pause = createGate();
    let snapshotSettled = false;
    let acceptPromise: ReturnType<typeof acceptDrift> | undefined;
    let snapshotPromise: ReturnType<typeof applySystemSnapshot> | undefined;

    try {
      acceptPromise = acceptDrift(
        acceptDb.withPlugin(
          pauseOnceOnLock(
            [
              { table: "person", modifiers: ["ForUpdate", "ForNoKeyUpdate", "ForShare"] },
              { table: "external_account", modifiers: ["ForUpdate"] },
            ],
            async () => {
              pause.markPaused();
              await pause.gate;
            },
          ),
        ),
        adminActor,
        aliceDriftId,
        { config, clock },
      );
      const acceptOutcome = Promise.allSettled([acceptPromise]);
      await Promise.race([pause.paused, acceptOutcome]);

      snapshotPromise = applySystemSnapshot(snapshotDb, {
        systemId: kcSystemId,
        systemCode: "keycloak",
        identitySystemCode: "keycloak",
        clock,
        objects: [
          { kind: "group", externalId: "/drift/race-1", name: "race-1", attrs: {} },
          { kind: "group", externalId: "/drift/race-2", name: "race-2", attrs: {} },
          {
            kind: "account",
            externalId: "kc-race-alice",
            name: "drift.race.alice",
            attrs: {
              login: "drift.race.alice",
              email: "drift.race.alice@example.com",
              emailVerified: true,
              firstName: "New",
              lastName: "Alice",
            },
          },
          {
            kind: "account",
            externalId: "kc-race-dave",
            name: "drift.race.dave",
            attrs: {
              login: "drift.race.dave",
              email: "drift.race.dave@example.com",
              emailVerified: true,
              firstName: "Old",
              lastName: "Dave",
            },
          },
          {
            kind: "account",
            externalId: "kc-race-carol",
            name: "drift.race.carol",
            attrs: {
              login: "drift.race.carol",
              email: "drift.race.carol@example.com",
              emailVerified: false,
            },
          },
        ],
        membersByGroup: new Map([
          [
            "/drift/race-1",
            [
              { account: { externalId: "kc-race-alice" }, attrs: {} },
              { account: { externalId: "kc-race-carol" }, attrs: {} },
            ],
          ],
          ["/drift/race-2", [{ account: { externalId: "kc-race-dave" }, attrs: {} }]],
        ]),
      }).finally(() => {
        snapshotSettled = true;
      });
      const snapshotOutcome = Promise.allSettled([snapshotPromise]);

      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "accept-drift-snapshot",
          blocker: "accept-drift-writer",
          settled: () => snapshotSettled,
        }),
      ).toBe("waited");

      pause.release();
      expect(await acceptOutcome).toMatchObject([
        { status: "fulfilled", value: { drift: { resolution: "accepted" } } },
      ]);
      expect(await snapshotOutcome).toMatchObject([
        { status: "fulfilled", value: { counts: { peopleUpdated: 1 } } },
      ]);

      const person = await tdb.ownerDb
        .selectFrom("person")
        .select("full_name")
        .where("id", "=", aliceId)
        .executeTakeFirstOrThrow();
      expect(person.full_name).toBe("Alice New");
    } finally {
      pause.release();
      await Promise.allSettled([acceptPromise, snapshotPromise]);
      await Promise.all([acceptDb.destroy(), snapshotDb.destroy()]);
    }
  }, 30_000);

  it("waits behind an active identity snapshot without 40P01", async () => {
    const snapshotDb = openNamedDb(tdb.appUrl, "accept-after-snapshot", { lockTimeoutMs: 5_000 });
    const acceptDb = openNamedDb(tdb.appUrl, "accept-after-writer", { lockTimeoutMs: 5_000 });
    const pause = createGate();
    let acceptSettled = false;
    let snapshotPromise: ReturnType<typeof applySystemSnapshot> | undefined;
    let acceptPromise: ReturnType<typeof acceptDrift> | undefined;

    try {
      snapshotPromise = applySystemSnapshot(
        snapshotDb.withPlugin(
          pauseOnceOnLock(
            [{ table: "person", modifiers: ["ForNoKeyUpdate", "ForUpdate"] }],
            async () => {
              pause.markPaused();
              await pause.gate;
            },
          ),
        ),
        {
          systemId: kcSystemId,
          systemCode: "keycloak",
          identitySystemCode: "keycloak",
          clock,
          objects: [
            { kind: "group", externalId: "/drift/race-1", name: "race-1", attrs: {} },
            { kind: "group", externalId: "/drift/race-2", name: "race-2", attrs: {} },
            {
              kind: "account",
              externalId: "kc-race-alice",
              name: "drift.race.alice",
              attrs: {
                login: "drift.race.alice",
                email: "drift.race.alice@example.com",
                emailVerified: true,
                firstName: "New",
                lastName: "Alice",
              },
            },
            {
              kind: "account",
              externalId: "kc-race-dave",
              name: "drift.race.dave",
              attrs: {
                login: "drift.race.dave",
                email: "drift.race.dave@example.com",
                emailVerified: true,
                firstName: "New",
                lastName: "Dave",
              },
            },
            {
              kind: "account",
              externalId: "kc-race-carol",
              name: "drift.race.carol",
              attrs: {
                login: "drift.race.carol",
                email: "drift.race.carol@example.com",
                emailVerified: false,
              },
            },
          ],
          membersByGroup: new Map([
            [
              "/drift/race-1",
              [
                { account: { externalId: "kc-race-alice" }, attrs: {} },
                { account: { externalId: "kc-race-carol" }, attrs: {} },
              ],
            ],
            ["/drift/race-2", [{ account: { externalId: "kc-race-dave" }, attrs: {} }]],
          ]),
        },
      );
      const snapshotOutcome = Promise.allSettled([snapshotPromise]);
      await Promise.race([pause.paused, snapshotOutcome]);

      acceptPromise = acceptDrift(acceptDb, adminActor, daveDriftId, { config, clock }).finally(
        () => {
          acceptSettled = true;
        },
      );
      const acceptOutcome = Promise.allSettled([acceptPromise]);

      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "accept-after-writer",
          blocker: "accept-after-snapshot",
          settled: () => acceptSettled,
        }),
      ).toBe("waited");

      pause.release();
      expect(await snapshotOutcome).toMatchObject([{ status: "fulfilled" }]);
      expect(await acceptOutcome).toMatchObject([
        { status: "fulfilled", value: { drift: { resolution: "accepted" } } },
      ]);
    } finally {
      pause.release();
      await Promise.allSettled([snapshotPromise, acceptPromise]);
      await Promise.all([snapshotDb.destroy(), acceptDb.destroy()]);
    }
  }, 30_000);

  it("rejects acceptDrift with account_missing after a concurrent unlink commits", async () => {
    const unlinkDb = openNamedDb(tdb.appUrl, "accept-recheck-unlink", { lockTimeoutMs: 5_000 });
    const acceptDb = openNamedDb(tdb.appUrl, "accept-recheck-accept", { lockTimeoutMs: 5_000 });
    const pause = createGate();
    let acceptSettled = false;
    let unlinkPromise: ReturnType<typeof changeManualAccountLink> | undefined;
    let acceptPromise: ReturnType<typeof acceptDrift> | undefined;

    try {
      unlinkPromise = changeManualAccountLink(
        unlinkDb.withPlugin(
          pauseOnceOnLock(
            [
              { table: "person", modifiers: ["ForShare", "ForNoKeyUpdate", "ForUpdate"] },
              { table: "external_account", modifiers: ["ForUpdate"] },
            ],
            async () => {
              pause.markPaused();
              await pause.gate;
            },
          ),
        ),
        adminActor,
        Number(bobGlAccountId),
        Number(bobId),
        "unlink",
        { identitySystem: "keycloak", clock },
      );
      const unlinkOutcome = Promise.allSettled([unlinkPromise]);
      await Promise.race([pause.paused, unlinkOutcome]);

      acceptPromise = acceptDrift(acceptDb, adminActor, bobDriftId, { config, clock }).finally(
        () => {
          acceptSettled = true;
        },
      );
      const acceptOutcome = Promise.allSettled([acceptPromise]);

      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "accept-recheck-accept",
          blocker: "accept-recheck-unlink",
          settled: () => acceptSettled,
        }),
      ).toBe("waited");

      pause.release();
      expect(await unlinkOutcome).toMatchObject([{ status: "fulfilled" }]);
      const [rejectedAccept] = await acceptOutcome;
      expect(rejectedAccept).toMatchObject({
        status: "rejected",
        reason: { code: "conflict", details: { reason: "account_missing" } },
      });
    } finally {
      pause.release();
      await Promise.allSettled([unlinkPromise, acceptPromise]);
      await Promise.all([unlinkDb.destroy(), acceptDb.destroy()]);
    }
  }, 30_000);

  it("retries with the person lock if an unlinked account is linked before locking", async () => {
    const acceptDb = openNamedDb(tdb.appUrl, "accept-retry-writer", { lockTimeoutMs: 5_000 });
    const snapshotDb = openNamedDb(tdb.appUrl, "accept-retry-snapshot", { lockTimeoutMs: 5_000 });
    const pause = createGate();
    let driftEventLocks = 0;
    let acceptPromise: ReturnType<typeof acceptDrift> | undefined;

    const countAndPauseFirstDriftLock: KyselyPlugin = {
      transformQuery({ node }) {
        if (node.kind === "SelectQueryNode") {
          const serialized = JSON.stringify(node);
          if (
            serialized.includes('"name":"drift_event"') &&
            serialized.includes('"modifier":"ForUpdate"')
          ) {
            driftEventLocks += 1;
          }
        }
        return node;
      },
      async transformResult({ result }) {
        return result;
      },
    };

    try {
      acceptPromise = acceptDrift(
        acceptDb.withPlugin(countAndPauseFirstDriftLock).withPlugin(
          pauseOnceOnLock([{ table: "drift_event", modifiers: ["ForUpdate"] }], async () => {
            pause.markPaused();
            await pause.gate;
          }),
        ),
        adminActor,
        carolDriftId,
        { config, clock },
      );
      const acceptOutcome = Promise.allSettled([acceptPromise]);
      await Promise.race([pause.paused, acceptOutcome]);

      await applySystemSnapshot(snapshotDb, {
        systemId: kcSystemId,
        systemCode: "keycloak",
        identitySystemCode: "keycloak",
        clock,
        objects: [
          { kind: "group", externalId: "/drift/race-1", name: "race-1", attrs: {} },
          { kind: "group", externalId: "/drift/race-2", name: "race-2", attrs: {} },
          {
            kind: "account",
            externalId: "kc-race-alice",
            name: "drift.race.alice",
            attrs: {
              login: "drift.race.alice",
              email: "drift.race.alice@example.com",
              emailVerified: true,
              firstName: "New",
              lastName: "Alice",
            },
          },
          {
            kind: "account",
            externalId: "kc-race-dave",
            name: "drift.race.dave",
            attrs: {
              login: "drift.race.dave",
              email: "drift.race.dave@example.com",
              emailVerified: true,
              firstName: "New",
              lastName: "Dave",
            },
          },
          {
            kind: "account",
            externalId: "kc-race-carol",
            name: "drift.race.carol",
            attrs: {
              login: "drift.race.carol",
              email: "drift.race.carol@example.com",
              emailVerified: true,
            },
          },
        ],
        membersByGroup: new Map([
          [
            "/drift/race-1",
            [
              { account: { externalId: "kc-race-alice" }, attrs: {} },
              { account: { externalId: "kc-race-carol" }, attrs: {} },
            ],
          ],
          ["/drift/race-2", [{ account: { externalId: "kc-race-dave" }, attrs: {} }]],
        ]),
      });

      pause.release();
      expect(await acceptOutcome).toMatchObject([
        {
          status: "fulfilled",
          value: { drift: { person: { id: Number(carolId) }, resolution: "accepted" } },
        },
      ]);
      expect(driftEventLocks).toBe(2);
    } finally {
      pause.release();
      await Promise.allSettled([acceptPromise]);
      await Promise.all([acceptDb.destroy(), snapshotDb.destroy()]);
    }
  }, 30_000);
});
