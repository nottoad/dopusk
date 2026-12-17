import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import {
  errorEnvelopeSchema,
  type GrantStatus,
  grantsMineResponseSchema,
  itemDecisionResponseSchema,
  requestDetailSchema,
  revokeGrantResponseSchema,
  taskAcceptedSchema,
  taskResponseSchema,
} from "@dopusk/contract";
import { type Actor, AUDIT_ACTION, AUDIT_OBJECT_TYPE } from "@dopusk/core";
import {
  createApiBoss,
  type DopuskDatabase,
  grantAppRolePrivileges,
  migratePgBoss,
  syncTargetSystems,
} from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import type { PgBoss } from "pg-boss";
import type { ApiApp } from "../src/index";
import { createTestApp } from "./app";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "api-grants-session-secret-32-bytes",
  DOPUSK_OIDC_CLIENT_SECRET: "api-grants-oidc-secret-value",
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
        federationNameId: yandexFederationNameId
    secrets:
      clientSecret: KC_GRANT_TEST_SECRET
    reconcileCeiling: enforce
  - code: kubernetes
    name: Kubernetes
    type: kubernetes
    connection:
      server: https://kubernetes.example.com
      subject: { prefix: "oidc:" }
      scope: { namespaces: [team-read, team-raise, team-lower, team-cap, team-cover, team-covered] }
      levels: [team-viewer, team-editor, team-admin]
    secrets:
      tokenEnv: KUBERNETES_GRANTS_TEST_TOKEN
  - code: pg-mdb-federated
    name: Federated PostgreSQL
    type: postgres
    connection:
      roles: [report_reader]
      auth:
        provider: yandex_mdb
        clusterId: c9q1234567890abcdef0
        federationId: dpgfedcba09876543210
        databases: [reporting, warehouse]
    secrets:
      urlEnv: PG_MDB_TEST_URL
      yandexSaKeyJsonEnv: PG_MDB_TEST_KEY
  - code: pg-mdb
    name: Managed PostgreSQL
    type: postgres
    connection:
      roles: [other_report, service_report, pending_report, revoking_report, expired_report, expiring_report, future_report, archived_report, optional_account_report]
      auth:
        provider: yandex_mdb
        clusterId: c9q1234567890abcdef0
    secrets:
      urlEnv: PG_MDB_TEST_URL
      yandexSaKeyJsonEnv: PG_MDB_TEST_KEY
  - code: pg-plain
    name: PostgreSQL
    type: postgres
    connection:
      roles: [plain_report]
    secrets:
      urlEnv: PG_PLAIN_TEST_URL
  - code: pg-rds
    name: RDS PostgreSQL
    type: postgres
    connection:
      roles: [rds_report]
      auth:
        provider: aws_rds_iam
        region: us-east-1
        endpoint: rds.example.com
    secrets:
      urlEnv: PG_RDS_TEST_URL
      awsAccessKeyIdEnv: PG_RDS_TEST_KEY_ID
      awsSecretAccessKeyEnv: PG_RDS_TEST_KEY
notify:
  channels:
    - name: test-log
      adapter: log
  routes:
    "*": test-log
`;

function makeTestConfig(): AppConfig {
  return loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML });
}

describe("Grants HTTP API (/api/grants/:id/retry, /api/grants/:id/close)", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  let app: ApiApp;
  const clock = new ManualClock("2026-08-15T12:00:00.000Z");

  let adminId: string;
  let ownerId: string;
  let userId: string;
  let systemId: string;
  let kubernetesSystemId: string;
  let entitlementId: string;
  let currentActor: Actor | null = null;

  const actors: Record<"admin" | "owner" | "user", Actor> = {} as Record<
    "admin" | "owner" | "user",
    Actor
  >;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);

    const config = makeTestConfig();
    await syncTargetSystems(db, config.systems);
    systemId = (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "keycloak")
        .executeTakeFirstOrThrow()
    ).id;
    kubernetesSystemId = (
      await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", "kubernetes")
        .executeTakeFirstOrThrow()
    ).id;

    const insertPerson = async (login: string, fullName: string) =>
      (
        await db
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

    adminId = await insertPerson("api.grants.admin", "Grants Admin");
    ownerId = await insertPerson("api.grants.owner", "Grants Owner");
    userId = await insertPerson("api.grants.user", "Grants User");

    actors.admin = {
      kind: "user",
      userId: "api-grants-admin",
      personId: Number(adminId),
      login: "api.grants.admin",
      role: "admin",
      locale: "en",
    };
    actors.owner = {
      kind: "user",
      userId: "api-grants-owner",
      personId: Number(ownerId),
      login: "api.grants.owner",
      role: "user",
      locale: "en",
    };
    actors.user = {
      kind: "user",
      userId: "api-grants-user",
      personId: Number(userId),
      login: "api.grants.user",
      role: "user",
      locale: "en",
    };

    const ent = await db
      .insertInto("entitlement")
      .values({
        system_id: systemId,
        code: "grants-api-ent",
        name: "Grants API Access",
        external_ref: JSON.stringify({ object: "/grants-api" }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    entitlementId = ent.id;

    await db
      .insertInto("entitlement_owner")
      .values({ entitlement_id: entitlementId, person_id: ownerId })
      .execute();

    boss = createApiBoss(testDb.appUrl);
    boss.on("error", () => {});
    app = createTestApp({
      config,
      db,
      clock,
      boss,
      resolveActor: async () => currentActor,
    });
  }, 60_000);

  afterAll(async () => {
    await app?.stop().catch(() => {});
    await boss?.stop().catch(() => {});
    await testDb?.stop();
  });

  async function seedManagedGrant(code: string, holderIsOwner: boolean) {
    const system = await db
      .insertInto("target_system")
      .values({
        code,
        name: "Managed Access",
        connector_type: "gitlab",
        mark: 0,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const entitlement = await db
      .insertInto("entitlement")
      .values({
        system_id: system.id,
        code,
        name: "Managed Access",
        external_ref: JSON.stringify({
          object: "group:managed-access",
          level: "developer",
          maxLevel: "maintainer",
        }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("system_owner")
      .values({ system_id: system.id, person_id: ownerId })
      .execute();
    if (holderIsOwner) {
      await db
        .insertInto("entitlement_owner")
        .values({ entitlement_id: entitlement.id, person_id: userId })
        .execute();
    }
    const grant = await db
      .insertInto("access_grant")
      .values({
        person_id: userId,
        entitlement_id: entitlement.id,
        origin: "import",
        status: "active",
        level: "developer",
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return { ...grant, systemId: system.id };
  }

  function post(path: string, body: Record<string, unknown>, actor: Actor) {
    currentActor = actor;
    return app.handle(
      new Request(`http://localhost/api/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  }

  async function seedKubernetesGrant(namespace: string, level: string) {
    const entitlement = await db
      .insertInto("entitlement")
      .values({
        system_id: kubernetesSystemId,
        code: namespace,
        name: namespace,
        external_ref: JSON.stringify({
          object: `ns:${namespace}`,
          level: "team-viewer",
          maxLevel: "team-editor",
        }),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const grant = await db
      .insertInto("access_grant")
      .values({
        person_id: userId,
        entitlement_id: entitlement.id,
        origin: "import",
        status: "active",
        level,
        valid_from: clock.now(),
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    return { ...grant, entitlementId: entitlement.id };
  }

  it("offers Kubernetes level changes and shows the linked username only on active Kubernetes grants", async () => {
    const kubernetes = await seedKubernetesGrant("team-read", "team-viewer");
    const gitlab = await seedManagedGrant("other-connector", false);
    await db
      .insertInto("external_account")
      .values([
        { system_id: kubernetesSystemId, external_id: "oidc:subject", person_id: userId },
        { system_id: gitlab.systemId, external_id: "gitlab-user", person_id: userId },
      ])
      .execute();

    currentActor = actors.user;
    const response = await app.handle(new Request("http://localhost/api/grants/mine"));
    expect(response.status).toBe(200);
    const { items } = grantsMineResponseSchema.parse(await response.json());
    expect(items.find(({ id }) => id === Number(kubernetes.id))).toMatchObject({
      canChangeLevel: true,
      kubernetesUsername: "oidc:subject",
    });
    const other = items.find(({ id }) => id === Number(gitlab.id));
    expect(other).toBeDefined();
    expect(other).not.toHaveProperty("kubernetesUsername");

    await db
      .updateTable("access_grant")
      .set({ status: "revoked", revoked_at: clock.now(), revoke_reason: "manual" })
      .where("id", "=", kubernetes.id)
      .execute();
    const historyResponse = await app.handle(
      new Request("http://localhost/api/grants/mine?history=true"),
    );
    expect(historyResponse.status).toBe(200);
    const history = grantsMineResponseSchema.parse(await historyResponse.json());
    const archived = history.items.find(({ id }) => id === Number(kubernetes.id));
    expect(archived).toMatchObject({ status: "revoked", canChangeLevel: false });
    expect(archived).not.toHaveProperty("kubernetesUsername");
  });

  describe("Yandex MDB connection for My grants", () => {
    async function systemIdFor(code: string): Promise<string> {
      const { id } = await db
        .selectFrom("target_system")
        .select("id")
        .where("code", "=", code)
        .executeTakeFirstOrThrow();
      return id;
    }

    async function seedDatabaseGrant(
      code: string,
      databaseSystemId: string,
      {
        personId = userId,
        status = "active",
        validFrom = clock.now(),
        expiresAt = null,
      }: {
        personId?: string;
        status?: GrantStatus;
        validFrom?: Date;
        expiresAt?: Date | null;
      } = {},
    ): Promise<number> {
      const entitlement = await db
        .insertInto("entitlement")
        .values({
          system_id: databaseSystemId,
          code,
          name: code,
          external_ref: JSON.stringify({ object: code.replaceAll("-", "_") }),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const { id } = await db
        .insertInto("access_grant")
        .values({
          person_id: personId,
          entitlement_id: entitlement.id,
          origin: "import",
          status,
          valid_from: validFrom,
          expires_at: expiresAt,
          ...(status === "revoked" ? { revoked_at: clock.now(), revoke_reason: "manual" } : {}),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return Number(id);
    }

    async function readMyGrants(actor = actors.user, history = false) {
      currentActor = actor;
      const response = await app.handle(
        new Request(`http://localhost/api/grants/mine?history=${history}`),
      );
      expect(response.status).toBe(200);
      return grantsMineResponseSchema.parse(await response.json()).items;
    }

    it("returns exact connection parameters and the linked login for each system", async () => {
      const federatedSystem = await systemIdFor("pg-mdb-federated");
      const otherSystem = await systemIdFor("pg-mdb");
      const federatedGrant = await seedDatabaseGrant("report-reader", federatedSystem);
      const otherGrant = await seedDatabaseGrant("other-report", otherSystem, {
        expiresAt: new Date(clock.now().getTime() + 1),
      });
      await db
        .insertInto("external_account")
        .values([
          { system_id: federatedSystem, person_id: userId, external_id: "AbC-123" },
          { system_id: otherSystem, person_id: userId, external_id: "XyZ-456" },
        ])
        .execute();

      const items = await readMyGrants();
      const connection = {
        provider: "yandex_mdb",
        clusterId: "c9q1234567890abcdef0",
        host: "c-c9q1234567890abcdef0.rw.mdb.yandexcloud.net",
        port: 6432,
        directTls: {
          mode: "verify-full",
          caUrl: "https://storage.yandexcloud.net/cloud-certs/CA.pem",
        },
        role: "report_reader",
      } as const;
      expect(items.find(({ id }) => id === federatedGrant)?.databaseConnection).toEqual({
        ...connection,
        databases: ["reporting", "warehouse"],
        auth: { method: "iam", login: "AbC-123", federationId: "dpgfedcba09876543210" },
      });
      expect(items.find(({ id }) => id === otherGrant)?.databaseConnection).toEqual({
        ...connection,
        role: "other_report",
        auth: { method: "iam", login: "XyZ-456" },
      });
    });

    it("omits connection parameters outside the holder, validity window, and provider", async () => {
      const managedSystem = await systemIdFor("pg-mdb");
      const { id: serviceId } = await db
        .insertInto("person")
        .values({
          login: "reports-service",
          full_name: "Reports Service",
          kind: "service",
          status: "active",
          owner_id: userId,
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const { id: missingSystem } = await db
        .insertInto("target_system")
        .values({
          code: "pg-unconfigured",
          name: "Unconfigured PostgreSQL",
          connector_type: "postgres",
          mark: 0,
        })
        .returning("id")
        .executeTakeFirstOrThrow();

      const serviceGrant = await seedDatabaseGrant("service-report", managedSystem, {
        personId: serviceId,
      });
      const now = clock.now().getTime();
      const grants = [
        await seedDatabaseGrant("pending-report", managedSystem, { status: "pending" }),
        await seedDatabaseGrant("revoking-report", managedSystem, { status: "revoking" }),
        await seedDatabaseGrant("expired-report", managedSystem, {
          validFrom: new Date(now - 2),
          expiresAt: new Date(now - 1),
        }),
        await seedDatabaseGrant("expiring-report", managedSystem, {
          validFrom: new Date(now - 1),
          expiresAt: new Date(now),
        }),
        await seedDatabaseGrant("future-report", managedSystem, { validFrom: new Date(now + 1) }),
        await seedDatabaseGrant("plain-report", await systemIdFor("pg-plain")),
        await seedDatabaseGrant("rds-report", await systemIdFor("pg-rds")),
        await seedDatabaseGrant("unconfigured-report", missingSystem),
      ];
      const archivedGrant = await seedDatabaseGrant("archived-report", managedSystem, {
        status: "revoked",
      });

      const items = await readMyGrants();
      const service = items.find(({ id }) => id === serviceGrant);
      expect(service?.holder?.id).toBe(Number(serviceId));
      expect(service).not.toHaveProperty("databaseConnection");
      for (const id of grants) {
        const grant = items.find((item) => item.id === id);
        expect(grant).toBeDefined();
        expect(grant).not.toHaveProperty("databaseConnection");
      }

      const archived = (await readMyGrants(actors.user, true)).find(
        ({ id }) => id === archivedGrant,
      );
      expect(archived?.status).toBe("revoked");
      expect(archived).not.toHaveProperty("databaseConnection");
    });

    it("returns connection parameters without a login for disabled or missing linked accounts", async () => {
      const managedSystem = await systemIdFor("pg-mdb");
      const grantId = await seedDatabaseGrant("optional-account-report", managedSystem, {
        personId: ownerId,
      });
      await db
        .insertInto("external_account")
        .values({
          system_id: managedSystem,
          person_id: ownerId,
          external_id: "Disabled-123",
          disabled_at: clock.now(),
        })
        .execute();

      const withDisabledAccount = (await readMyGrants(actors.owner)).find(
        ({ id }) => id === grantId,
      );
      expect(withDisabledAccount?.databaseConnection?.auth).toEqual({ method: "iam" });

      await db
        .updateTable("external_account")
        .set({ person_id: null, disabled_at: null })
        .where("system_id", "=", managedSystem)
        .where("person_id", "=", ownerId)
        .execute();

      const withoutAccount = (await readMyGrants(actors.owner)).find(({ id }) => id === grantId);
      expect(withoutAccount?.databaseConnection?.auth).toEqual({ method: "iam" });
    });
  });

  it.each([
    {
      namespace: "team-raise",
      currentLevel: "team-viewer",
      level: "team-editor",
      status: "pending",
    },
    {
      namespace: "team-lower",
      currentLevel: "team-admin",
      level: "team-viewer",
      status: "approved",
    },
  ])(
    "applies the configured Kubernetes ladder for $namespace",
    async ({ namespace, currentLevel, level, status }) => {
      const grant = await seedKubernetesGrant(namespace, currentLevel);
      const response = await post(
        `grants/${grant.id}/level`,
        { level, justification: "Adjust access" },
        actors.admin,
      );
      expect(response.status).toBe(201);
      const request = requestDetailSchema.parse(await response.json());
      expect(request.items[0]).toMatchObject({ kind: "level", level, currentLevel, status });
    },
  );

  it("rejects Kubernetes level changes above the catalog cap", async () => {
    const grant = await seedKubernetesGrant("team-cap", "team-viewer");
    const response = await post(`grants/${grant.id}/level`, { level: "team-admin" }, actors.user);
    expect(response.status).toBe(422);
    expect(errorEnvelopeSchema.parse(await response.json()).details?.reason).toBe(
      "level_not_allowed",
    );
  });

  it("rejects manual coverage between Kubernetes entitlements with a ladder", async () => {
    const covering = await seedKubernetesGrant("team-cover", "team-viewer");
    const covered = await seedKubernetesGrant("team-covered", "team-viewer");
    currentActor = actors.admin;
    const response = await app.handle(
      new Request(`http://localhost/api/admin/entitlements/${covering.entitlementId}/covers`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ entitlementIds: [Number(covered.entitlementId)] }),
      }),
    );
    expect(response.status).toBe(422);
    expect(errorEnvelopeSchema.parse(await response.json()).details?.issues).toEqual([
      { path: "entitlementIds.0", message: "cover_has_levels" },
    ]);
  });

  it.each([
    { code: "level-owner", caller: "owner", peer: false, level: "reporter", status: "approved" },
    { code: "level-peer", caller: "owner", peer: true, level: "reporter", status: "pending" },
    { code: "level-admin", caller: "admin", peer: true, level: "reporter", status: "approved" },
    { code: "level-holder", caller: "user", peer: false, level: "reporter", status: "pending" },
    {
      code: "level-holder-owner",
      caller: "user",
      peer: true,
      level: "reporter",
      status: "approved",
    },
    { code: "level-raise", caller: "admin", peer: false, level: "maintainer", status: "pending" },
  ] as const)(
    "applies the level-change approval policy for $code",
    async ({ code, caller, peer, level, status }) => {
      const grant = await seedManagedGrant(code, peer);
      const response = await post(
        `grants/${grant.id}/level`,
        { level, justification: "Adjust access" },
        actors[caller],
      );
      expect(response.status).toBe(201);
      const request = requestDetailSchema.parse(await response.json());
      const item = request.items[0];
      expect(item).toMatchObject({ kind: "level", status, level, currentLevel: "developer" });
      expect(request.beneficiary.id).toBe(Number(userId));
      expect(
        await db
          .selectFrom("access_grant")
          .select("level")
          .where("id", "=", grant.id)
          .executeTakeFirst(),
      ).toEqual({ level: "developer" });
      const jobs = await db
        .selectFrom("outbox_task")
        .select("idempotency_key")
        .where("grant_id", "=", grant.id)
        .execute();
      expect(jobs).toHaveLength(status === "approved" ? 1 : 0);
      if (status === "pending") {
        const own = await post(
          `request-items/${item?.id}/decision`,
          { decision: "approved" },
          actors[caller],
        );
        expect(own.status).toBe(403);
        expect(errorEnvelopeSchema.parse(await own.json()).details?.reason).toBe("own_request");
      }
    },
  );

  it.each([
    { code: "revoke-owner", caller: "owner", peer: false, queuedForApproval: false },
    { code: "revoke-peer", caller: "owner", peer: true, queuedForApproval: true },
    { code: "revoke-admin", caller: "admin", peer: true, queuedForApproval: false },
    { code: "revoke-holder-owner", caller: "user", peer: true, queuedForApproval: false },
  ] as const)(
    "applies the revocation approval policy for $code",
    async ({ code, caller, peer, queuedForApproval }) => {
      const grant = await seedManagedGrant(code, peer);
      const response = await post(
        `grants/${grant.id}/revoke`,
        { comment: "Adjust access" },
        actors[caller],
      );
      expect(response.status).toBe(200);
      const result = revokeGrantResponseSchema.parse(await response.json());
      expect(result.status).toBe(queuedForApproval ? "active" : "revoking");
      if (queuedForApproval) {
        expect(result.requestId).toBeDefined();
        const item = await db
          .selectFrom("request_item")
          .select(["id", "kind", "status"])
          .where("request_id", "=", String(result.requestId))
          .executeTakeFirstOrThrow();
        expect(item).toMatchObject({ kind: "revocation", status: "pending" });

        const path = `request-items/${item.id}/decision`;
        for (const actor of [actors.owner, actors.user]) {
          const denied = await post(path, { decision: "approved" }, actor);
          expect(denied.status).toBe(403);
          expect(errorEnvelopeSchema.parse(await denied.json()).details?.reason).toBe(
            "own_request",
          );
        }
        const third = await db
          .insertInto("person")
          .values({ login: "grants.third.owner", full_name: "Third Owner" })
          .returning("id")
          .executeTakeFirstOrThrow();
        await db
          .insertInto("system_owner")
          .values({ system_id: grant.systemId, person_id: third.id })
          .execute();
        const approved = await post(
          path,
          { decision: "approved" },
          {
            kind: "user",
            userId: "grants-third-owner",
            personId: Number(third.id),
            login: "grants.third.owner",
            role: "user",
            locale: "en",
          },
        );
        expect(approved.status).toBe(200);
        expect(itemDecisionResponseSchema.parse(await approved.json()).item.status).toBe(
          "provisioned",
        );
        expect(
          await db
            .selectFrom("access_grant")
            .select("status")
            .where("id", "=", grant.id)
            .executeTakeFirst(),
        ).toEqual({ status: "revoking" });
      } else {
        expect(result.requestId).toBeUndefined();
      }
    },
  );

  async function seedFailedRequestGrant() {
    return db.transaction().execute(async (trx) => {
      const req = await trx
        .insertInto("request")
        .values({
          kind: "access",
          author_id: userId,
          beneficiary_id: userId,
          justification: "Need grant",
          status: "failed",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const item = await trx
        .insertInto("request_item")
        .values({
          request_id: req.id,
          entitlement_id: entitlementId,
          kind: "grant",
          status: "failed",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const grant = await trx
        .insertInto("access_grant")
        .values({
          person_id: userId,
          entitlement_id: entitlementId,
          request_item_id: item.id,
          origin: "request",
          status: "failed",
          valid_from: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return { reqId: req.id, itemId: item.id, grantId: grant.id };
    });
  }

  it("enforces admin-only access and validates status transitions on retry and close", async () => {
    const { reqId, itemId, grantId } = await seedFailedRequestGrant();

    currentActor = null;
    const unauthRes = await app.handle(
      new Request(`http://localhost/api/grants/${grantId}/retry`, { method: "POST" }),
    );
    expect(unauthRes.status).toBe(401);

    for (const nonAdmin of [actors.user, actors.owner]) {
      currentActor = nonAdmin;
      const retryForbidden = await app.handle(
        new Request(`http://localhost/api/grants/${grantId}/retry`, { method: "POST" }),
      );
      expect(retryForbidden.status).toBe(403);
      expect(errorEnvelopeSchema.parse(await retryForbidden.json()).code).toBe("forbidden");

      const closeForbidden = await app.handle(
        new Request(`http://localhost/api/grants/${grantId}/close`, { method: "POST" }),
      );
      expect(closeForbidden.status).toBe(403);
      expect(errorEnvelopeSchema.parse(await closeForbidden.json()).code).toBe("forbidden");
    }

    currentActor = actors.admin;
    const missingRes = await app.handle(
      new Request("http://localhost/api/grants/999999/retry", { method: "POST" }),
    );
    expect(missingRes.status).toBe(404);

    // Retry failed grant -> 202 { taskId }, grant pending, item approved, request in_progress.
    const retryRes = await app.handle(
      new Request(`http://localhost/api/grants/${grantId}/retry`, { method: "POST" }),
    );
    expect(retryRes.status).toBe(202);
    const retryBody = taskAcceptedSchema.parse(await retryRes.json());

    const taskRow = await db
      .selectFrom("outbox_task")
      .select(["id", "operation", "grant_id", "status", "requested_by"])
      .where("id", "=", String(retryBody.taskId))
      .executeTakeFirstOrThrow();
    expect(taskRow).toMatchObject({
      operation: "sync_grant",
      grant_id: grantId,
      status: "queued",
      requested_by: adminId,
    });

    // Polling schema matches TaskResponse.
    const pollRes = await app.handle(new Request(`http://localhost/api/tasks/${retryBody.taskId}`));
    if (pollRes.status === 200) {
      expect(taskResponseSchema.parse(await pollRes.json()).operation).toBe("sync_grant");
    }

    const grantAfterRetry = await db
      .selectFrom("access_grant")
      .select("status")
      .where("id", "=", grantId)
      .executeTakeFirstOrThrow();
    expect(grantAfterRetry.status).toBe("pending");

    const itemAfterRetry = await db
      .selectFrom("request_item")
      .select("status")
      .where("id", "=", itemId)
      .executeTakeFirstOrThrow();
    expect(itemAfterRetry.status).toBe("approved");

    const reqAfterRetry = await db
      .selectFrom("request")
      .select("status")
      .where("id", "=", reqId)
      .executeTakeFirstOrThrow();
    expect(reqAfterRetry.status).toBe("in_progress");

    const retryAudit = await db
      .selectFrom("audit_event")
      .select(["action", "actor_id", "details"])
      .where("object_type", "=", AUDIT_OBJECT_TYPE.ACCESS_GRANT)
      .where("object_id", "=", grantId)
      .where("action", "=", AUDIT_ACTION.GRANT_RETRIED)
      .execute();
    expect(retryAudit).toHaveLength(1);
    expect(retryAudit[0]?.actor_id).toBe(adminId);

    // Cannot retry or close a pending grant.
    const pendingRetry = await app.handle(
      new Request(`http://localhost/api/grants/${grantId}/retry`, { method: "POST" }),
    );
    expect(pendingRetry.status).toBe(409);

    const pendingClose = await app.handle(
      new Request(`http://localhost/api/grants/${grantId}/close`, { method: "POST" }),
    );
    expect(pendingClose.status).toBe(409);

    // Move back to failed -> close -> 202 { taskId }, revoking with manual reason.
    await db
      .updateTable("access_grant")
      .set({ status: "failed" })
      .where("id", "=", grantId)
      .execute();

    const closeRes = await app.handle(
      new Request(`http://localhost/api/grants/${grantId}/close`, { method: "POST" }),
    );
    expect(closeRes.status).toBe(202);
    const closeBody = taskAcceptedSchema.parse(await closeRes.json());

    const grantAfterClose = await db
      .selectFrom("access_grant")
      .select(["status", "revoke_reason"])
      .where("id", "=", grantId)
      .executeTakeFirstOrThrow();
    expect(grantAfterClose.status).toBe("revoking");
    expect(grantAfterClose.revoke_reason).toBe("manual");

    const closeTask = await db
      .selectFrom("outbox_task")
      .select(["operation", "grant_id", "idempotency_key", "status"])
      .where("id", "=", String(closeBody.taskId))
      .executeTakeFirstOrThrow();
    expect(closeTask).toMatchObject({
      operation: "sync_grant",
      grant_id: grantId,
      idempotency_key: `sync_grant:${grantId}:revoking:perpetual`,
      status: "queued",
    });

    const closeAudit = await db
      .selectFrom("audit_event")
      .select(["action", "actor_id", "details"])
      .where("object_type", "=", AUDIT_OBJECT_TYPE.ACCESS_GRANT)
      .where("object_id", "=", grantId)
      .where("action", "=", AUDIT_ACTION.GRANT_CLOSED)
      .execute();
    expect(closeAudit).toHaveLength(1);
    expect(closeAudit[0]?.actor_id).toBe(adminId);

    // Retry on a revoking grant is allowed and deduplicates while queued.
    const revokingRetry = await app.handle(
      new Request(`http://localhost/api/grants/${grantId}/retry`, { method: "POST" }),
    );
    expect(revokingRetry.status).toBe(202);
    expect(taskAcceptedSchema.parse(await revokingRetry.json()).taskId).toBe(closeBody.taskId);
  }, 30_000);
});
