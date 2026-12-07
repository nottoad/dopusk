import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import { grantAppRolePrivileges, migratePgBoss, syncTargetSystems } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { KyselyPlugin, QueryId } from "kysely";
import {
  type Actor,
  applyMemberImport,
  applySystemSnapshot,
  changeManualAccountLink,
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

describe("manual external account linking concurrency", () => {
  let tdb: TestDatabase;
  let config: AppConfig;
  const clock = new ManualClock("2026-12-07T10:00:00.000Z");

  let gitlabSystemId: string;
  let adminActor: Actor;
  let aliceId: string;
  let bobId: string;
  let carolId: string;
  let aliceEntId: number;
  let bobEntId: number;
  let carolEntId: number;
  let aliceAccountId: string;
  let bobAccountId: string;
  let carolAccountId: string;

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
        DOPUSK_AUTH_SECRET: "manual-link-race-session-secret-32",
        DOPUSK_OIDC_CLIENT_SECRET: "manual-link-race-oidc-secret",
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
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://gitlab.example.com
      scope:
        groups: [ops-link, ops-unlink, ops-recheck]
`,
      },
    );
    await syncTargetSystems(tdb.ownerDb, config.systems);
    gitlabSystemId = (
      await tdb.ownerDb
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "gitlab")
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

    const adminId = await insertPerson("link.admin");
    bobId = await insertPerson("link.bob");
    adminActor = {
      kind: "user",
      userId: "u-link-admin",
      personId: Number(adminId),
      login: "link.admin",
      role: "admin",
      locale: "en",
    };

    const insertAccess = async (code: string, group: string) =>
      Number(
        (
          await tdb.ownerDb
            .insertInto("entitlement")
            .values({
              system_id: gitlabSystemId,
              code,
              name: code,
              external_ref: JSON.stringify({
                object: group,
                level: "developer",
                maxLevel: "maintainer",
              }),
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id,
      );

    aliceEntId = await insertAccess("ops-link", "group:ops-link");
    bobEntId = await insertAccess("ops-unlink", "group:ops-unlink");
    carolEntId = await insertAccess("ops-recheck", "group:ops-recheck");

    await applySystemSnapshot(tdb.appDb, {
      systemId: gitlabSystemId,
      systemCode: "gitlab",
      identitySystemCode: "keycloak",
      clock,
      objects: [
        { kind: "group", externalId: "group:ops-link", name: "ops-link", attrs: {} },
        { kind: "group", externalId: "group:ops-unlink", name: "ops-unlink", attrs: {} },
        { kind: "group", externalId: "group:ops-recheck", name: "ops-recheck", attrs: {} },
        {
          kind: "account",
          externalId: "gl-alice",
          name: "gl.alice",
          attrs: { login: "gl.alice", email: "link.alice@example.com", enabled: true },
        },
        {
          kind: "account",
          externalId: "gl-bob",
          name: "gl.bob",
          attrs: { login: "gl.bob", enabled: true },
        },
        {
          kind: "account",
          externalId: "gl-carol",
          name: "gl.carol",
          attrs: { login: "gl.carol", email: "link.carol@example.com", enabled: true },
        },
      ],
      membersByGroup: new Map([
        [
          "group:ops-link",
          [{ account: { externalId: "gl-alice" }, attrs: { level: "developer" } }],
        ],
        [
          "group:ops-unlink",
          [{ account: { externalId: "gl-bob" }, attrs: { level: "developer" } }],
        ],
        [
          "group:ops-recheck",
          [{ account: { externalId: "gl-carol" }, attrs: { level: "developer" } }],
        ],
      ]),
    });

    const accounts = await tdb.ownerDb
      .selectFrom("external_account")
      .select(["id", "external_id"])
      .where("system_id", "=", gitlabSystemId)
      .execute();
    const byExtId = new Map(accounts.map((row) => [row.external_id, row.id]));
    aliceAccountId = byExtId.get("gl-alice") ?? "";
    bobAccountId = byExtId.get("gl-bob") ?? "";
    carolAccountId = byExtId.get("gl-carol") ?? "";

    // Insert alice and carol after the snapshot so email matching stays unlinked until import/link.
    aliceId = await insertPerson("link.alice");
    carolId = await insertPerson("link.carol");

    await changeManualAccountLink(
      tdb.appDb,
      adminActor,
      Number(bobAccountId),
      Number(bobId),
      "link",
      {
        identitySystem: "keycloak",
        clock,
      },
    );
  }, 120_000);

  afterAll(async () => {
    await tdb?.stop();
  }, 60_000);

  it("completes manual link alongside member import without 40P01", async () => {
    const linkDb = openNamedDb(tdb.appUrl, "manual-link-writer", { lockTimeoutMs: 5_000 });
    const importDb = openNamedDb(tdb.appUrl, "manual-link-import", { lockTimeoutMs: 5_000 });
    const pause = createGate();
    let importSettled = false;
    let linkPromise: ReturnType<typeof changeManualAccountLink> | undefined;
    let importPromise: ReturnType<typeof applyMemberImport> | undefined;

    try {
      linkPromise = changeManualAccountLink(
        linkDb.withPlugin(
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
        Number(aliceAccountId),
        Number(aliceId),
        "link",
        { identitySystem: "keycloak", clock },
      );
      const linkSettled = Promise.allSettled([linkPromise]);
      await Promise.race([pause.paused, linkSettled]);

      importPromise = applyMemberImport(importDb, adminActor, [aliceEntId], {
        config,
        clock,
      }).finally(() => {
        importSettled = true;
      });
      const importOutcome = Promise.allSettled([importPromise]);

      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "manual-link-import",
          blocker: "manual-link-writer",
          settled: () => importSettled,
        }),
      ).toBe("waited");

      pause.release();
      expect(await linkSettled).toMatchObject([
        { status: "fulfilled", value: { id: Number(aliceAccountId) } },
      ]);
      expect(await importOutcome).toMatchObject([{ status: "fulfilled", value: { created: 1 } }]);

      const account = await tdb.ownerDb
        .selectFrom("external_account")
        .select("person_id")
        .where("id", "=", aliceAccountId)
        .executeTakeFirstOrThrow();
      expect(account.person_id).toBe(aliceId);
    } finally {
      pause.release();
      await Promise.allSettled([linkPromise, importPromise]);
      await Promise.all([linkDb.destroy(), importDb.destroy()]);
    }
  }, 30_000);

  it("re-checks external_account.person_id under lock when member import links first", async () => {
    const importDb = openNamedDb(tdb.appUrl, "manual-recheck-import", { lockTimeoutMs: 5_000 });
    const linkDb = openNamedDb(tdb.appUrl, "manual-recheck-link", { lockTimeoutMs: 5_000 });
    const pause = createGate();
    let linkSettled = false;
    let importPromise: ReturnType<typeof applyMemberImport> | undefined;
    let linkPromise: ReturnType<typeof changeManualAccountLink> | undefined;

    try {
      importPromise = applyMemberImport(
        importDb.withPlugin(
          pauseOnceOnLock(
            [{ table: "person", modifiers: ["ForNoKeyUpdate", "ForUpdate"] }],
            async () => {
              pause.markPaused();
              await pause.gate;
            },
          ),
        ),
        adminActor,
        [carolEntId],
        { config, clock },
      );
      const importOutcome = Promise.allSettled([importPromise]);
      await Promise.race([pause.paused, importOutcome]);

      linkPromise = changeManualAccountLink(
        linkDb,
        adminActor,
        Number(carolAccountId),
        Number(carolId),
        "link",
        { identitySystem: "keycloak", clock },
      ).finally(() => {
        linkSettled = true;
      });
      const linkOutcome = Promise.allSettled([linkPromise]);

      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "manual-recheck-link",
          blocker: "manual-recheck-import",
          settled: () => linkSettled,
        }),
      ).toBe("waited");

      pause.release();
      expect(await importOutcome).toMatchObject([{ status: "fulfilled", value: { created: 1 } }]);
      const [rejectedLink] = await linkOutcome;
      expect(rejectedLink).toMatchObject({
        status: "rejected",
        reason: { code: "conflict", details: { reason: "account_linked" } },
      });
    } finally {
      pause.release();
      await Promise.allSettled([importPromise, linkPromise]);
      await Promise.all([importDb.destroy(), linkDb.destroy()]);
    }
  }, 30_000);

  it("completes manual unlink alongside member import without 40P01", async () => {
    const unlinkDb = openNamedDb(tdb.appUrl, "manual-unlink-writer", { lockTimeoutMs: 5_000 });
    const importDb = openNamedDb(tdb.appUrl, "manual-unlink-import", { lockTimeoutMs: 5_000 });
    const pause = createGate();
    let importSettled = false;
    let unlinkPromise: ReturnType<typeof changeManualAccountLink> | undefined;
    let importPromise: ReturnType<typeof applyMemberImport> | undefined;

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
        Number(bobAccountId),
        Number(bobId),
        "unlink",
        { identitySystem: "keycloak", clock },
      );
      const unlinkOutcome = Promise.allSettled([unlinkPromise]);
      await Promise.race([pause.paused, unlinkOutcome]);

      importPromise = applyMemberImport(importDb, adminActor, [bobEntId], {
        config,
        clock,
      }).finally(() => {
        importSettled = true;
      });
      const importOutcome = Promise.allSettled([importPromise]);

      expect(
        await waitForLockWait({
          observer: tdb.ownerDb,
          waiter: "manual-unlink-import",
          blocker: "manual-unlink-writer",
          settled: () => importSettled,
        }),
      ).toBe("waited");

      pause.release();
      expect(await unlinkOutcome).toMatchObject([
        { status: "fulfilled", value: { id: Number(bobAccountId) } },
      ]);
      expect(await importOutcome).toMatchObject([{ status: "fulfilled" }]);
    } finally {
      pause.release();
      await Promise.allSettled([unlinkPromise, importPromise]);
      await Promise.all([unlinkDb.destroy(), importDb.destroy()]);
    }
  }, 30_000);
});
