import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import {
  errorEnvelopeSchema,
  grantsMineResponseSchema,
  itemDecisionResponseSchema,
  type RequestDetail,
  requestDetailSchema,
  retireEntitlementResponseSchema,
} from "@dopusk/contract";
import {
  type Actor,
  AUDIT_ACTION,
  AUDIT_OBJECT_TYPE,
  getSettingsState,
  updateAdminSettings,
} from "@dopusk/core";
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
import { createExtensionHandlers } from "../src/extension";
import type { ApiApp } from "../src/index";
import { createTestApp } from "./app";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "api-extension-session-secret-32-bytes",
  DOPUSK_OIDC_CLIENT_SECRET: "api-extension-oidc-secret-value",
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
      personAttributes:
        yandexIamSubjectId: iamSubjectId
        federationNameId: yandexFederationNameId
    secrets:
      clientSecret: KC_EXTENSION_TEST_SECRET
    reconcileCeiling: enforce
  - code: pg-mdb
    name: Yandex MDB PG
    type: postgres
    connection:
      roles: [app_ro]
      auth:
        provider: yandex_mdb
        clusterId: c9q1234567890abcdef0
    secrets:
      urlEnv: PG_MDB_URL
      yandexSaKeyJsonEnv: PG_MDB_SA_KEY_JSON
    reconcileCeiling: enforce
  - code: pg-mdb-fed
    name: Yandex MDB Fed PG
    type: postgres
    connection:
      roles: [app_ro]
      auth:
        provider: yandex_mdb
        clusterId: c9q1234567890abcdef1
        federationId: dpgfedcba09876543210
    secrets:
      urlEnv: PG_MDB_FED_URL
      yandexSaKeyJsonEnv: PG_MDB_FED_SA_KEY_JSON
    reconcileCeiling: enforce
lifecycle:
  expiryEvery: 5m
notify:
  channels:
    - name: test-log
      adapter: log
  routes:
    "*": test-log
`;

const DAY_MS = 86_400_000;

function makeTestConfig(): AppConfig {
  return loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML });
}

describe("Extension HTTP API (/api/grants/:id/extend, decision on an extension item)", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  let app: ApiApp;
  const clock = new ManualClock("2026-09-15T12:00:00.000Z");

  const actors: Record<string, Extract<Actor, { kind: "user" }>> = {};
  const entitlementIds: Record<string, number> = {};
  let mainGrantId: string;
  let mainRequest: RequestDetail;
  let queueAvailable = true;
  let queueChecks = 0;

  const plusDays = (days: number): Date => new Date(clock.now().getTime() + days * DAY_MS);

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);

    const config = makeTestConfig();
    await syncTargetSystems(db, config.systems);
    const systemId = (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "keycloak")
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
        userId: `api-ext-${key}`,
        personId: Number(person.id),
        login,
        role,
        locale: "en",
      };
      return person.id;
    };

    await seedActor("admin", "api.ext.admin", "Ext Admin", "admin");
    const ownerId = await seedActor("owner", "api.ext.owner", "Ext Owner", "user");
    await seedActor("holder", "api.ext.holder", "Ext Holder", "user");
    await seedActor("other", "api.ext.other", "Ext Other", "user");

    // One entitlement per scenario: a person holds at most one open grant per access.
    for (const name of [
      "main",
      "max",
      "window",
      "rejected",
      "revoked",
      "retire",
      "inactive",
      "other",
      "race",
      "setwin",
    ]) {
      const entitlement = await db
        .insertInto("entitlement")
        .values({
          system_id: systemId,
          code: `ext-${name}`,
          name: `Ext ${name}`,
          external_ref: JSON.stringify({ object: `/ext-${name}` }),
          term_policy: "fixed",
          default_term_days: 30,
          max_term_days: 90,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      entitlementIds[name] = Number(entitlement.id);
      await db
        .insertInto("entitlement_owner")
        .values({ entitlement_id: entitlement.id, person_id: ownerId })
        .execute();
    }
    const perpetual = await db
      .insertInto("entitlement")
      .values({
        system_id: systemId,
        code: "ext-perpetual",
        name: "Ext perpetual",
        external_ref: JSON.stringify({ object: "/ext-perpetual" }),
        term_policy: "perpetual",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    entitlementIds.perpetual = Number(perpetual.id);
    await db
      .insertInto("entitlement_owner")
      .values({ entitlement_id: perpetual.id, person_id: ownerId })
      .execute();

    boss = createApiBoss(testDb.appUrl);
    boss.on("error", () => {});
    let started: Promise<boolean> | undefined;
    const bossReady = () => {
      queueChecks += 1;
      if (!queueAvailable) return Promise.resolve(false);
      started ??= boss.start({ attempts: 3 }).then(
        () => true,
        () => false,
      );
      return started;
    };
    const resolveActor = async (request: Request): Promise<Actor | null> =>
      actors[request.headers.get("x-test-actor") ?? ""] ?? null;

    app = createTestApp({
      config,
      db,
      clock,
      boss,
      resolveActor,
      handlers: createExtensionHandlers({
        db,
        config,
        clock,
        resolveRequestActor: resolveActor,
        boss,
        bossReady,
      }),
    });
  }, 120_000);

  afterAll(async () => {
    await app?.stop().catch(() => {});
    await testDb?.stop();
  }, 60_000);

  async function call(
    method: string,
    path: string,
    actor?: string,
    body?: unknown,
  ): Promise<{ status: number; body: unknown }> {
    const res = await app.handle(
      new Request(`http://localhost${path}`, {
        method,
        headers: {
          ...(actor ? { "x-test-actor": actor } : {}),
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    );
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  async function seedActiveGrant(personKey: string, scenario: string, expiresAt: Date | null) {
    return (
      await db
        .insertInto("access_grant")
        .values({
          person_id: String(actors[personKey]?.personId ?? 0),
          entitlement_id: String(entitlementIds[scenario] ?? 0),
          origin: "import",
          status: "active",
          valid_from: clock.now(),
          expires_at: expiresAt,
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;
  }

  const extendBody = (days: number) => ({
    requestedUntil: plusDays(days).toISOString(),
    justification: "Extension needed for the project",
  });

  it("refuses extending the last root group owner before writing anything", async () => {
    const system = await db
      .insertInto("target_system")
      .values({ code: "gitlab-owner", name: "GitLab", connector_type: "gitlab", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    const holder = String(actors.holder?.personId ?? 0);
    await db
      .insertInto("external_account")
      .values({ system_id: system.id, external_id: "extend-owner", person_id: holder })
      .execute();
    const make = async (path: string) => {
      const object = `group:${path}`;
      const ent = await db
        .insertInto("entitlement")
        .values({
          system_id: system.id,
          code: path.replaceAll("/", "-"),
          name: "Group",
          external_ref: JSON.stringify({ object, level: "developer", maxLevel: "owner" }),
          term_policy: "fixed",
          default_term_days: 30,
          max_term_days: 90,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("external_object")
        .values([
          { system_id: system.id, kind: "group", external_id: object, attrs: "{}" },
          {
            system_id: system.id,
            kind: "membership",
            external_id: "extend-owner",
            parent_external_id: object,
            attrs: JSON.stringify({ accessLevelCode: 50 }),
          },
        ])
        .execute();
      return db
        .insertInto("access_grant")
        .values({
          entitlement_id: ent.id,
          person_id: holder,
          origin: "import",
          status: "active",
          level: "owner",
          valid_from: clock.now(),
          expires_at: plusDays(7),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
    };
    const root = await make("extend-root");
    const counts = async () => ({
      request: (await db.selectFrom("request").select("id").execute()).length,
      item: (await db.selectFrom("request_item").select("id").execute()).length,
      audit: (await db.selectFrom("audit_event").select("id").execute()).length,
      notification: (await db.selectFrom("notification").select("id").execute()).length,
      task: (await db.selectFrom("outbox_task").select("id").execute()).length,
      jobs: (
        await sql<{ count: string }>`SELECT count(*)::text AS count FROM pgboss.job`.execute(
          testDb.ownerDb,
        )
      ).rows[0]?.count,
    });
    queueAvailable = false;
    const checksBefore = queueChecks;
    const before = await counts();
    const denied = await call("POST", `/api/grants/${root.id}/extend`, "holder", extendBody(30));
    expect(denied.status).toBe(409);
    expect(denied.body).toMatchObject({ details: { reason: "last_group_owner" } });
    expect(queueChecks).toBe(checksBefore);
    expect(await counts()).toEqual(before);
    const subgroup = await make("extend-root/sub");
    const beforeAllowed = await counts();
    expect(
      (await call("POST", `/api/grants/${subgroup.id}/extend`, "holder", extendBody(30))).status,
    ).toBe(500);
    expect(queueChecks).toBeGreaterThan(checksBefore);
    expect(await counts()).toEqual(beforeAllowed);
    queueAvailable = true;
    expect(
      (await call("POST", `/api/grants/${subgroup.id}/extend`, "holder", extendBody(30))).status,
    ).toBe(201);
  });

  it("refuses extending yandex_mdb grants without a matching IAM subject ID before writing anything", async () => {
    const [kcSystem, mdbSystem, fedSystem] = await Promise.all([
      db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "keycloak")
        .executeTakeFirstOrThrow(),
      db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "pg-mdb")
        .executeTakeFirstOrThrow(),
      db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "pg-mdb-fed")
        .executeTakeFirstOrThrow(),
    ]);
    const holderId = String(actors.holder?.personId ?? 0);
    const otherId = String(actors.other?.personId ?? 0);

    await db
      .insertInto("external_account")
      .values([
        { system_id: kcSystem.id, external_id: "kc-holder", person_id: holderId },
        { system_id: kcSystem.id, external_id: "kc-other", person_id: otherId },
        { system_id: mdbSystem.id, external_id: "old.holder", person_id: holderId },
        { system_id: fedSystem.id, external_id: "fed-other", person_id: otherId },
      ])
      .execute();
    await db
      .insertInto("external_object")
      .values([
        {
          system_id: kcSystem.id,
          kind: "account",
          external_id: "kc-holder",
          attrs: JSON.stringify({ enabled: true }),
        },
        {
          system_id: kcSystem.id,
          kind: "account",
          external_id: "kc-other",
          attrs: JSON.stringify({ enabled: true }),
        },
      ])
      .execute();

    const [mdbEnt, fedEnt] = await Promise.all([
      db
        .insertInto("entitlement")
        .values({
          system_id: mdbSystem.id,
          code: "app_ro",
          name: "App RO",
          external_ref: JSON.stringify({ object: "app_ro" }),
          term_policy: "fixed",
          default_term_days: 30,
          max_term_days: 90,
        })
        .returning("id")
        .executeTakeFirstOrThrow(),
      db
        .insertInto("entitlement")
        .values({
          system_id: fedSystem.id,
          code: "app_ro",
          name: "Fed App RO",
          external_ref: JSON.stringify({ object: "app_ro" }),
          term_policy: "fixed",
          default_term_days: 30,
          max_term_days: 90,
        })
        .returning("id")
        .executeTakeFirstOrThrow(),
    ]);

    const [mdbGrant, fedGrant] = await Promise.all([
      db
        .insertInto("access_grant")
        .values({
          entitlement_id: mdbEnt.id,
          person_id: holderId,
          origin: "import",
          status: "active",
          valid_from: clock.now(),
          expires_at: plusDays(7),
        })
        .returning("id")
        .executeTakeFirstOrThrow(),
      db
        .insertInto("access_grant")
        .values({
          entitlement_id: fedEnt.id,
          person_id: otherId,
          origin: "import",
          status: "active",
          valid_from: clock.now(),
          expires_at: plusDays(7),
        })
        .returning("id")
        .executeTakeFirstOrThrow(),
    ]);

    const bundle = await db
      .insertInto("access_bundle")
      .values({ code: "ymdb-bundle", name: "Yandex Bundle" })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("access_bundle_item")
      .values({ bundle_id: bundle.id, entitlement_id: mdbEnt.id })
      .execute();
    const bundleRequest = await db
      .insertInto("request")
      .values({
        kind: "access",
        author_id: holderId,
        beneficiary_id: holderId,
        bundle_id: bundle.id,
        justification: "Seed bundle grant",
        status: "completed",
        created_at: clock.now(),
        closed_at: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const bundleGrant = await db
      .insertInto("bundle_grant")
      .values({
        bundle_id: bundle.id,
        person_id: holderId,
        request_id: bundleRequest.id,
        status: "active",
        valid_from: clock.now(),
        expires_at: plusDays(7),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("access_grant_source")
      .values({
        grant_id: mdbGrant.id,
        bundle_grant_id: bundleGrant.id,
        expires_at: plusDays(7),
      })
      .execute();

    const counts = async () => ({
      request: (await db.selectFrom("request").select("id").execute()).length,
      item: (await db.selectFrom("request_item").select("id").execute()).length,
      audit: (await db.selectFrom("audit_event").select("id").execute()).length,
      notification: (await db.selectFrom("notification").select("id").execute()).length,
      task: (await db.selectFrom("outbox_task").select("id").execute()).length,
      jobs: (
        await sql<{ count: string }>`SELECT count(*)::text AS count FROM pgboss.job`.execute(
          testDb.ownerDb,
        )
      ).rows[0]?.count,
    });

    // Missing IAM subject ID in attribute mode refuses bundle extension before writing anything.
    const beforeBundle = await counts();
    const deniedBundle = await call(
      "POST",
      `/api/bundle-grants/${bundleGrant.id}/extend`,
      "holder",
      extendBody(30),
    );
    expect(deniedBundle.status).toBe(409);
    expect(errorEnvelopeSchema.parse(deniedBundle.body).details).toMatchObject({
      reason: "yandex_mdb_iam_subject_missing",
    });
    expect(await counts()).toEqual(beforeBundle);

    // Release bundle hold so direct grant extension is reachable.
    await db
      .updateTable("access_grant_source")
      .set({ released_at: clock.now(), release_reason: "manual" })
      .where("bundle_grant_id", "=", bundleGrant.id)
      .execute();
    await db
      .insertInto("access_grant_source")
      .values({ grant_id: mdbGrant.id, expires_at: plusDays(7) })
      .execute();

    queueAvailable = false;
    const checksBefore = queueChecks;
    const beforeMissing = await counts();
    const deniedMissing = await call(
      "POST",
      `/api/grants/${mdbGrant.id}/extend`,
      "holder",
      extendBody(30),
    );
    expect(deniedMissing.status).toBe(409);
    expect(errorEnvelopeSchema.parse(deniedMissing.body).details).toMatchObject({
      reason: "yandex_mdb_iam_subject_missing",
    });
    expect(queueChecks).toBe(checksBefore);
    expect(await counts()).toEqual(beforeMissing);

    // Account stored under old login conflicts once IAM subject ID is set.
    await db
      .updateTable("external_object")
      .set({ attrs: JSON.stringify({ enabled: true, yandexIamSubjectId: "Aj3ValidSubject1" }) })
      .where("system_id", "=", kcSystem.id)
      .where("external_id", "=", "kc-holder")
      .execute();
    const beforeConflict = await counts();
    const deniedConflict = await call(
      "POST",
      `/api/grants/${mdbGrant.id}/extend`,
      "holder",
      extendBody(30),
    );
    expect(deniedConflict.status).toBe(409);
    expect(errorEnvelopeSchema.parse(deniedConflict.body).details).toMatchObject({
      reason: "yandex_mdb_iam_subject_conflict",
    });
    expect(queueChecks).toBe(checksBefore);
    expect(await counts()).toEqual(beforeConflict);

    // Matching IAM subject ID and federation mode succeed.
    queueAvailable = true;
    await db
      .updateTable("external_account")
      .set({ external_id: "Aj3ValidSubject1" })
      .where("system_id", "=", mdbSystem.id)
      .where("person_id", "=", holderId)
      .execute();
    expect(
      (await call("POST", `/api/grants/${mdbGrant.id}/extend`, "holder", extendBody(30))).status,
    ).toBe(201);
    expect(
      (await call("POST", `/api/grants/${fedGrant.id}/extend`, "other", extendBody(30))).status,
    ).toBe(201);
  });

  it("creates an access request with one extension item and refuses a second pending one", async () => {
    mainGrantId = await seedActiveGrant("holder", "main", plusDays(7));
    const holder = actors.holder?.personId ?? 0;

    const created = await call("POST", `/api/grants/${mainGrantId}/extend`, "holder", {
      ...extendBody(30),
      justification: "Project runs until October",
    });
    expect(created.status).toBe(201);
    mainRequest = requestDetailSchema.parse(created.body);
    expect(mainRequest.kind).toBe("access");
    expect(mainRequest.author.id).toBe(holder);
    expect(mainRequest.beneficiary.id).toBe(holder);
    expect(mainRequest.items).toHaveLength(1);
    const [item] = mainRequest.items;
    expect(item).toMatchObject({
      kind: "extension",
      grantId: Number(mainGrantId),
      entitlement: { id: entitlementIds.main },
      status: "pending",
      requestedUntil: plusDays(30).toISOString(),
    });

    const stored = await db
      .selectFrom("request_item")
      .innerJoin("request", "request.id", "request_item.request_id")
      .select(["request.kind as request_kind", "request_item.kind", "request_item.grant_id"])
      .where("request_item.id", "=", String(item?.id ?? 0))
      .executeTakeFirstOrThrow();
    expect(stored).toEqual({
      request_kind: "access",
      kind: "extension",
      grant_id: mainGrantId,
    });

    const approversNotified = await db
      .selectFrom("notification")
      .select("event")
      .where("dedupe_key", "=", `request.awaiting_approval:${item?.id}:1`)
      .executeTakeFirstOrThrow();
    expect(approversNotified.event).toBe("request.awaiting_approval");

    const mine = grantsMineResponseSchema.parse(
      (await call("GET", "/api/grants/mine", "holder")).body,
    );
    expect(mine.items.find((grant) => grant.id === Number(mainGrantId))).toMatchObject({
      pendingExtensionItemId: item?.id,
      pendingExtensionRequestId: mainRequest.id,
      canExtend: false,
    });

    const second = await call(
      "POST",
      `/api/grants/${mainGrantId}/extend`,
      "holder",
      extendBody(40),
    );
    expect(second.status).toBe(409);
    expect(errorEnvelopeSchema.parse(second.body).details).toMatchObject({
      grantId: Number(mainGrantId),
      pendingItemId: item?.id,
    });

    // Two concurrent submissions: the grant row lock lets exactly one through.
    const raceGrant = await seedActiveGrant("holder", "race", plusDays(7));
    const racers = await Promise.all([
      call("POST", `/api/grants/${raceGrant}/extend`, "holder", extendBody(30)),
      call("POST", `/api/grants/${raceGrant}/extend`, "holder", extendBody(30)),
    ]);
    expect(racers.map((racer) => racer.status).sort()).toEqual([201, 409]);
    const raceItems = await db
      .selectFrom("request_item")
      .select("id")
      .where("grant_id", "=", raceGrant)
      .execute();
    expect(raceItems).toHaveLength(1);
  }, 60_000);

  it("rejects someone else's grant, an inactive or perpetual grant, and an expiry beyond the maximum", async () => {
    const before = await db
      .selectFrom("request")
      .select((eb) => eb.fn.count<string>("id").as("cnt"))
      .executeTakeFirstOrThrow();

    const othersGrant = await seedActiveGrant("other", "other", plusDays(7));
    const foreign = await call(
      "POST",
      `/api/grants/${othersGrant}/extend`,
      "holder",
      extendBody(30),
    );
    expect(foreign.status).toBe(403);

    const unauthenticated = await call(
      "POST",
      `/api/grants/${othersGrant}/extend`,
      undefined,
      extendBody(30),
    );
    expect(unauthenticated.status).toBe(401);

    const perpetualGrant = await seedActiveGrant("holder", "perpetual", null);
    const noExpiry = await call(
      "POST",
      `/api/grants/${perpetualGrant}/extend`,
      "holder",
      extendBody(30),
    );
    expect(noExpiry.status).toBe(422);
    expect(errorEnvelopeSchema.parse(noExpiry.body).details).toMatchObject({
      issues: [{ path: "id", message: "Grant has no expiry" }],
    });

    const inactiveGrant = await seedActiveGrant("holder", "inactive", plusDays(7));
    await db
      .updateTable("access_grant")
      .set({ status: "revoked", revoked_at: clock.now(), revoke_reason: "manual" })
      .where("id", "=", inactiveGrant)
      .execute();
    const inactive = await call(
      "POST",
      `/api/grants/${inactiveGrant}/extend`,
      "holder",
      extendBody(30),
    );
    expect(inactive.status).toBe(422);
    expect(errorEnvelopeSchema.parse(inactive.body).details).toMatchObject({
      issues: [{ path: "id", message: "Grant is not active" }],
    });

    const maxGrant = await seedActiveGrant("holder", "max", plusDays(7));
    const beyondMax = await call(
      "POST",
      `/api/grants/${maxGrant}/extend`,
      "holder",
      extendBody(91),
    );
    expect(beyondMax.status).toBe(422);
    expect(errorEnvelopeSchema.parse(beyondMax.body).details).toMatchObject({
      issues: [{ path: "requestedUntil", message: "Duration exceeds the maximum of 90 days" }],
    });

    const earlyGrant = await seedActiveGrant("holder", "window", plusDays(20));
    const early = await call("POST", `/api/grants/${earlyGrant}/extend`, "holder", extendBody(30));
    expect(early.status).toBe(422);
    expect(errorEnvelopeSchema.parse(early.body).details).toMatchObject({
      issues: [{ path: "id", message: "Extension window is not open yet" }],
    });

    const unknown = await call("POST", "/api/grants/999999/extend", "holder", extendBody(30));
    expect(unknown.status).toBe(404);

    const after = await db
      .selectFrom("request")
      .select((eb) => eb.fn.count<string>("id").as("cnt"))
      .executeTakeFirstOrThrow();
    expect(Number(after.cnt)).toBe(Number(before.cnt));
  }, 60_000);

  it("takes the extension window from admin settings on every call, without a restart", async () => {
    const grantId = await seedActiveGrant("holder", "setwin", plusDays(20));
    const canExtend = async () =>
      grantsMineResponseSchema
        .parse((await call("GET", "/api/grants/mine", "holder")).body)
        .items.find((item) => item.id === Number(grantId))?.canExtend;
    const setWindow = async (days: number) => {
      const { revision } = await getSettingsState(db);
      await updateAdminSettings(
        db,
        actors.admin as Actor,
        { settings: { extensionWindowDays: days }, revision },
        { clock },
      );
    };

    // Default window is 14 days: a grant that expires in 20 days is not open for extension yet.
    expect(await canExtend()).toBe(false);
    const early = await call("POST", `/api/grants/${grantId}/extend`, "holder", extendBody(40));
    expect(early.status).toBe(422);
    expect(errorEnvelopeSchema.parse(early.body).details).toMatchObject({
      issues: [{ path: "id", message: "Extension window is not open yet" }],
    });

    await setWindow(30);
    expect(await canExtend()).toBe(true);
    const opened = await call("POST", `/api/grants/${grantId}/extend`, "holder", extendBody(40));
    expect(opened.status).toBe(201);

    // Narrowing the window closes it again for the next grant.
    await setWindow(5);
    const narrow = await seedActiveGrant("other", "setwin", plusDays(10));
    const tooEarly = await call("POST", `/api/grants/${narrow}/extend`, "other", extendBody(40));
    expect(tooEarly.status).toBe(422);
    await setWindow(14);
  }, 60_000);

  it("extends the existing grant after the last approval, without a second grant, and records both expiries", async () => {
    const itemId = mainRequest.items[0]?.id ?? 0;

    const own = await call("POST", `/api/request-items/${itemId}/decision`, "holder", {
      decision: "approved",
    });
    expect(own.status).toBe(403);
    expect(errorEnvelopeSchema.parse(own.body).details).toMatchObject({ reason: "own_request" });

    const approved = await call("POST", `/api/request-items/${itemId}/decision`, "owner", {
      decision: "approved",
    });
    expect(approved.status).toBe(200);
    expect(itemDecisionResponseSchema.parse(approved.body).item.status).toBe("provisioned");

    const grants = await db
      .selectFrom("access_grant")
      .select(["status", "expires_at"])
      .where("person_id", "=", String(actors.holder?.personId))
      .where("entitlement_id", "=", String(entitlementIds.main))
      .execute();
    expect(grants).toHaveLength(1);
    expect(grants[0]).toEqual({ status: "active", expires_at: plusDays(30) });

    const task = await db
      .selectFrom("outbox_task")
      .select(["status", "idempotency_key"])
      .where("operation", "=", "sync_grant")
      .where("grant_id", "=", mainGrantId)
      .executeTakeFirstOrThrow();
    expect(task).toEqual({
      status: "queued",
      idempotency_key: `sync_grant:${mainGrantId}:active:${plusDays(30).toISOString()}`,
    });

    const audits = await db
      .selectFrom("audit_event")
      .select("details")
      .where("action", "=", AUDIT_ACTION.GRANT_EXTENDED)
      .where("object_type", "=", AUDIT_OBJECT_TYPE.ACCESS_GRANT)
      .where("object_id", "=", mainGrantId)
      .execute();
    expect(audits).toHaveLength(1);
    expect(audits[0]?.details).toMatchObject({
      requestItemId: itemId,
      previousExpiresAt: plusDays(7).toISOString(),
      expiresAt: plusDays(30).toISOString(),
      approver: "Ext Owner",
    });

    const request = await db
      .selectFrom("request")
      .select(["status", "closed_at"])
      .where("id", "=", String(mainRequest.id))
      .executeTakeFirstOrThrow();
    expect(request.status).toBe("completed");
    expect(request.closed_at).not.toBeNull();

    const holderNotified = await db
      .selectFrom("notification")
      .select(["event", "recipient_id"])
      .where("dedupe_key", "=", `item.approved:${itemId}`)
      .executeTakeFirstOrThrow();
    expect(holderNotified).toEqual({
      event: "item.approved",
      recipient_id: String(actors.holder?.personId),
    });
  }, 60_000);

  it("keeps the expiry when rejected, answers conflict for a revoked grant, and cancels on retirement", async () => {
    const rejectedGrant = await seedActiveGrant("holder", "rejected", plusDays(5));
    const rejectedRequest = requestDetailSchema.parse(
      (await call("POST", `/api/grants/${rejectedGrant}/extend`, "holder", extendBody(30))).body,
    );
    const rejectedItemId = rejectedRequest.items[0]?.id ?? 0;
    const rejection = await call("POST", `/api/request-items/${rejectedItemId}/decision`, "owner", {
      decision: "rejected",
      comment: "Not needed for the project",
    });
    expect(rejection.status).toBe(200);
    expect(itemDecisionResponseSchema.parse(rejection.body).item.status).toBe("rejected");
    const afterRejection = await db
      .selectFrom("access_grant")
      .select("expires_at")
      .where("id", "=", rejectedGrant)
      .executeTakeFirstOrThrow();
    expect(afterRejection.expires_at?.toISOString()).toBe(plusDays(5).toISOString());

    const revokedGrant = await seedActiveGrant("holder", "revoked", plusDays(5));
    const pendingRequest = requestDetailSchema.parse(
      (await call("POST", `/api/grants/${revokedGrant}/extend`, "holder", extendBody(30))).body,
    );
    const pendingItemId = pendingRequest.items[0]?.id ?? 0;
    await db
      .updateTable("access_grant")
      .set({ status: "revoked", revoked_at: clock.now(), revoke_reason: "manual" })
      .where("id", "=", revokedGrant)
      .execute();
    const conflict = await call("POST", `/api/request-items/${pendingItemId}/decision`, "owner", {
      decision: "approved",
    });
    expect(conflict.status).toBe(409);
    expect(errorEnvelopeSchema.parse(conflict.body).details).toMatchObject({
      cancelReason: "grant_revoked",
      grantId: Number(revokedGrant),
    });
    const [item, request, decisions] = await Promise.all([
      db
        .selectFrom("request_item")
        .select(["status", "cancel_reason"])
        .where("id", "=", String(pendingItemId))
        .executeTakeFirstOrThrow(),
      db
        .selectFrom("request")
        .select("status")
        .where("id", "=", String(pendingRequest.id))
        .executeTakeFirstOrThrow(),
      db
        .selectFrom("approval")
        .select("id")
        .where("request_item_id", "=", String(pendingItemId))
        .execute(),
    ]);
    expect(item).toEqual({ status: "cancelled", cancel_reason: "grant_revoked" });
    expect(request.status).toBe("cancelled");
    expect(decisions).toHaveLength(0);
    const cancelledNotified = await db
      .selectFrom("notification")
      .select(["event", "recipient_id"])
      .where("dedupe_key", "=", `extension.cancelled_grant_revoked:${pendingItemId}`)
      .executeTakeFirstOrThrow();
    expect(cancelledNotified).toEqual({
      event: "extension.cancelled_grant_revoked",
      recipient_id: String(actors.holder?.personId),
    });

    const retireGrant = await seedActiveGrant("holder", "retire", plusDays(5));
    const retireRequest = requestDetailSchema.parse(
      (await call("POST", `/api/grants/${retireGrant}/extend`, "holder", extendBody(30))).body,
    );
    const retireItemId = retireRequest.items[0]?.id ?? 0;
    const retired = await call(
      "POST",
      `/api/admin/entitlements/${entitlementIds.retire}/retire`,
      "admin",
      { revision: 1 },
    );
    expect(retired.status).toBe(200);
    expect(retireEntitlementResponseSchema.parse(retired.body).cancelledItems).toBe(1);
    const [retiredItem, activeGrant, retiredNotified] = await Promise.all([
      db
        .selectFrom("request_item")
        .select(["status", "cancel_reason"])
        .where("id", "=", String(retireItemId))
        .executeTakeFirstOrThrow(),
      db
        .selectFrom("access_grant")
        .select("status")
        .where("id", "=", retireGrant)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom("notification")
        .select(["event", "payload"])
        .where("dedupe_key", "=", `extension.cancelled_retired:${retireItemId}`)
        .executeTakeFirstOrThrow(),
    ]);
    expect(retiredItem).toEqual({ status: "cancelled", cancel_reason: "retired" });
    expect(activeGrant.status).toBe("active");
    expect(retiredNotified.event).toBe("extension.cancelled_retired");
    expect(retiredNotified.payload).toMatchObject({ expiresAt: plusDays(5).toISOString() });
    const retiredAccess = await call(
      "POST",
      `/api/grants/${retireGrant}/extend`,
      "holder",
      extendBody(30),
    );
    expect(retiredAccess.status).toBe(422);
    expect(errorEnvelopeSchema.parse(retiredAccess.body).details).toMatchObject({
      issues: [{ path: "id", message: "Access is retired" }],
    });
  }, 60_000);
});
