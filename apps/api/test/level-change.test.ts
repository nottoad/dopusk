import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { loadConfig } from "@dopusk/config";
import { itemDecisionResponseSchema, requestDetailSchema } from "@dopusk/contract";
import {
  type Actor,
  createOutbox,
  expireGrants,
  getSettingsState,
  updateAdminSettings,
} from "@dopusk/core";
import { type DopuskDatabase, syncTargetSystems } from "@dopusk/db";
import { createTestDatabase, ManualClock, type TestDatabase } from "@dopusk/testing";
import { sql } from "kysely";
import type { PgBoss } from "pg-boss";
import { createGrantHandlers } from "../src/grants";
import type { ApiApp } from "../src/index";
import { createTestApp } from "./app";
import { createTestBoss, prepareTestQueue } from "./boss";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

describe("grant level change transitions", () => {
  const clock = new ManualClock("2026-09-10T12:00:00.000Z");
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  let app: ApiApp;
  let systemId: string;
  let holder: Actor & { kind: "user" };
  let owner: Actor & { kind: "user" };
  let admin: Actor & { kind: "user" };
  let currentActor: Actor | null = null;
  let queueAvailable = true;
  let queueChecks = 0;

  async function seedActor(login: string, fullName: string, role: "user" | "admin") {
    const email = `${login}@example.com`;
    const person = await db
      .insertInto("person")
      .values({ login, full_name: fullName, email })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("auth_user")
      .values({ id: login, name: fullName, email, role, person_id: person.id, locale: "en" })
      .execute();
    return {
      kind: "user",
      userId: login,
      personId: Number(person.id),
      login,
      role,
      locale: "en",
    } as const;
  }

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    await prepareTestQueue(testDb);
    boss = createTestBoss(testDb);
    await boss.start();

    const config = loadConfig(
      {
        DOPUSK_ENV: "test",
        DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
        DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
        DOPUSK_DATABASE_URL: testDb.appUrl,
        DOPUSK_AUTH_SECRET: crypto.randomUUID(),
        DOPUSK_OIDC_CLIENT_SECRET: crypto.randomUUID(),
      },
      {
        profile: "api",
        yaml: `
auth: { providers: [{ id: keycloak, name: Keycloak, type: oidc, issuer: https://idp.example.com/realms/main, clientId: dopusk-web, clientSecretEnv: DOPUSK_OIDC_CLIENT_SECRET }] }
systems:
  - code: keycloak
    name: Keycloak
    type: keycloak
    connection:
      baseUrl: https://idp.example.com
      realm: main
    secrets:
      clientSecret: KC_LEVEL_CHANGE_TEST_SECRET
`,
      },
    );
    await syncTargetSystems(db, config.systems);
    holder = await seedActor("level.holder", "Level Holder", "user");
    owner = await seedActor("level.owner", "Level Owner", "user");
    admin = await seedActor("level.admin", "Level Admin", "admin");
    const system = await db
      .insertInto("target_system")
      .values({ code: "gitlab", name: "GitLab", connector_type: "gitlab", mark: 0 })
      .returning("id")
      .executeTakeFirstOrThrow();
    systemId = system.id;
    const { revision } = await getSettingsState(db);
    await updateAdminSettings(
      db,
      admin,
      { revision, settings: { approvals: { standardMode: "owner_only" } } },
      { clock },
    );
    const resolveActor = async () => currentActor;
    app = createTestApp({
      config,
      db,
      clock,
      boss,
      resolveActor,
      handlers: createGrantHandlers({
        db,
        config,
        clock,
        boss,
        resolveRequestActor: resolveActor,
        bossReady: async () => {
          queueChecks += 1;
          return queueAvailable;
        },
      }),
    });
  }, 60_000);

  afterAll(async () => {
    await app?.stop().catch(() => {});
    await boss?.stop().catch(() => {});
    await testDb?.stop();
  });

  afterEach(() => {
    queueAvailable = true;
  });

  async function call(actor: Actor, path: string, body?: Record<string, unknown>) {
    currentActor = actor;
    return app.handle(
      new Request(
        `http://localhost/api/${path}`,
        body === undefined
          ? undefined
          : {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            },
      ),
    );
  }

  async function requestChange(code: string, approvals: 1 | 2, expiresAt: Date | null = null) {
    const entitlement = await db
      .insertInto("entitlement")
      .values({
        system_id: systemId,
        code,
        name: "Project access",
        external_ref: JSON.stringify({
          object: `project:${code}`,
          level: "developer",
          maxLevel: "maintainer",
        }),
        approvals_required: approvals,
        reconcile_mode: "enforce",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("entitlement_owner")
      .values({ entitlement_id: entitlement.id, person_id: String(owner.personId) })
      .execute();
    const grant = await db
      .insertInto("access_grant")
      .values({
        entitlement_id: entitlement.id,
        person_id: String(holder.personId),
        origin: "import",
        status: "active",
        level: "developer",
        valid_from: clock.now(),
        expires_at: expiresAt,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    const response = await call(holder, `grants/${grant.id}/level`, {
      level: "maintainer",
      justification: "Maintain the project",
    });
    expect(response.status).toBe(201);
    const request = requestDetailSchema.parse(await response.json());
    const [item] = request.items;
    if (!item) throw new Error("Missing level change item");
    expect(item).toMatchObject({ kind: "level", status: "pending" });
    return { grantId: grant.id, requestId: request.id, itemId: item.id };
  }

  async function approve(actor: Actor, itemId: number) {
    const response = await call(actor, `request-items/${itemId}/decision`, {
      decision: "approved",
    });
    expect(response.status).toBe(200);
    return itemDecisionResponseSchema.parse(await response.json());
  }

  function grantState(grantId: string) {
    return db
      .selectFrom("access_grant")
      .select(["status", "revoke_reason", "level"])
      .where("id", "=", grantId)
      .executeTakeFirstOrThrow();
  }

  function syncTasks(grantId: string) {
    return db
      .selectFrom("outbox_task")
      .select(["idempotency_key", "status"])
      .where("operation", "=", "sync_grant")
      .where("grant_id", "=", grantId)
      .execute();
  }

  async function readRequest(requestId: number) {
    const response = await call(holder, `requests/${requestId}`);
    expect(response.status).toBe(200);
    return requestDetailSchema.parse(await response.json());
  }

  it("rejects lowering the last root group owner before writing anything", async () => {
    await db
      .insertInto("external_account")
      .values({
        system_id: systemId,
        external_id: "owner-1",
        person_id: String(holder.personId),
        login: "owner-1",
      })
      .execute();
    const makeGroup = async (path: string, other?: "human" | "bot") => {
      const object = `group:${path}`;
      const entitlement = await db
        .insertInto("entitlement")
        .values({
          system_id: systemId,
          code: `group-${path.replaceAll("/", "-")}`,
          name: "Group access",
          external_ref: JSON.stringify({ object, level: "developer", maxLevel: "owner" }),
          approvals_required: 1,
          reconcile_mode: "enforce",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("external_object")
        .values([
          { system_id: systemId, kind: "group", external_id: object, attrs: "{}" },
          {
            system_id: systemId,
            kind: "membership",
            external_id: "owner-1",
            parent_external_id: object,
            attrs: JSON.stringify({ accessLevelCode: 50 }),
          },
          ...(other
            ? [
                {
                  system_id: systemId,
                  kind: "membership",
                  external_id: `other-${path}`,
                  parent_external_id: object,
                  attrs: JSON.stringify({ accessLevelCode: 50 }),
                },
                {
                  system_id: systemId,
                  kind: "account",
                  external_id: `other-${path}`,
                  attrs: JSON.stringify({ bot: other === "bot" }),
                },
              ]
            : []),
        ])
        .execute();
      const grant = await db
        .insertInto("access_grant")
        .values({
          entitlement_id: entitlement.id,
          person_id: String(holder.personId),
          origin: "import",
          status: "active",
          level: "owner",
          valid_from: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return grant.id;
    };
    const counts = async () => ({
      requests: (await db.selectFrom("request").select("id").execute()).length,
      items: (await db.selectFrom("request_item").select("id").execute()).length,
      audits: (await db.selectFrom("audit_event").select("id").execute()).length,
      notifications: (await db.selectFrom("notification").select("id").execute()).length,
      tasks: (await db.selectFrom("outbox_task").select("id").execute()).length,
      jobs: (
        await sql<{ count: string }>`SELECT count(*)::text AS count FROM pgboss.job`.execute(
          testDb.ownerDb,
        )
      ).rows[0]?.count,
    });
    queueAvailable = false;
    const lastOwner = await makeGroup("root-offline");
    const beforeOffline = await counts();
    const checksBefore = queueChecks;
    const offline = await call(admin, `grants/${lastOwner}/level`, {
      level: "maintainer",
      justification: "Change level",
    });
    expect(offline.status).toBe(409);
    expect(await offline.json()).toMatchObject({ details: { reason: "last_group_owner" } });
    expect(queueChecks).toBe(checksBefore);
    expect(await counts()).toEqual(beforeOffline);
    const allowedOffline = await makeGroup("safe-offline/sub");
    const beforeAllowed = await counts();
    expect(
      (
        await call(admin, `grants/${allowedOffline}/level`, {
          level: "maintainer",
          justification: "Change level",
        })
      ).status,
    ).toBe(500);
    expect(queueChecks).toBeGreaterThan(checksBefore);
    expect(await counts()).toEqual(beforeAllowed);
    const pendingOffline = await makeGroup("safe-pending/sub");
    const beforePending = await counts();
    expect(
      (
        await call(holder, `grants/${pendingOffline}/level`, {
          level: "maintainer",
          justification: "Change level",
        })
      ).status,
    ).toBe(500);
    expect(await counts()).toEqual(beforePending);
    queueAvailable = true;
    expect(
      (
        await call(admin, `grants/${allowedOffline}/level`, {
          level: "maintainer",
          justification: "Change level",
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await call(holder, `grants/${pendingOffline}/level`, {
          level: "maintainer",
          justification: "Change level",
        })
      ).status,
    ).toBe(201);
    for (const [path, actor, other] of [
      ["root-one", admin, undefined],
      ["root-two", holder, undefined],
      ["root-bot", admin, "bot"],
    ] as const) {
      const id = await makeGroup(path, other);
      const before = await counts();
      const response = await call(actor, `grants/${id}/level`, {
        level: "maintainer",
        justification: "Change level",
      });
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ details: { reason: "last_group_owner" } });
      expect(await counts()).toEqual(before);
    }
    const staleGrant = await makeGroup("root-stale");
    await db
      .updateTable("access_grant")
      .set({ level: "developer" })
      .where("id", "=", staleGrant)
      .execute();
    const before = await counts();
    const staleResponse = await call(holder, `grants/${staleGrant}/level`, {
      level: "maintainer",
      justification: "Change level",
    });
    expect(staleResponse.status).toBe(409);
    expect(await counts()).toEqual(before);
    const ownerPromotion = await call(holder, `grants/${staleGrant}/level`, {
      level: "owner",
      justification: "Change level",
    });
    expect(ownerPromotion.status).toBe(201);
    for (const [path, other] of [
      ["root-human", "human"],
      ["root/sub", undefined],
    ] as const) {
      const id = await makeGroup(path, other);
      const response = await call(admin, `grants/${id}/level`, {
        level: "maintainer",
        justification: "Change level",
      });
      expect(response.status).toBe(201);
    }
    const missingGroup = await makeGroup("root-no-group");
    await db
      .deleteFrom("external_object")
      .where("system_id", "=", systemId)
      .where("kind", "=", "group")
      .where("external_id", "=", "group:root-no-group")
      .execute();
    expect(
      (
        await call(admin, `grants/${missingGroup}/level`, {
          level: "maintainer",
          justification: "Change level",
        })
      ).status,
    ).toBe(201);
    const missingMembership = await makeGroup("root-no-member");
    await db
      .deleteFrom("external_object")
      .where("system_id", "=", systemId)
      .where("kind", "=", "membership")
      .where("parent_external_id", "=", "group:root-no-member")
      .execute();
    expect(
      (
        await call(admin, `grants/${missingMembership}/level`, {
          level: "maintainer",
          justification: "Change level",
        })
      ).status,
    ).toBe(201);
  });

  it("reports the escalated step and queues one level change only on final approval", async () => {
    const { grantId, requestId, itemId } = await requestChange("final-approval", 2);

    const first = await approve(owner, itemId);
    expect(first.item).toMatchObject({ status: "pending", currentStep: 2 });
    const detail = await readRequest(requestId);
    expect(detail.items[0]?.currentApprovers).toMatchObject({
      kind: "admins",
      escalation: "no_other_owner",
      escalationReason: "no_other_owner",
    });
    expect(first.item.currentApprovers).toEqual(detail.items[0]?.currentApprovers);
    expect(await syncTasks(grantId)).toEqual([]);

    const final = await approve(admin, itemId);
    expect(final.item).toMatchObject({
      status: "approved",
      level: "maintainer",
      currentLevel: "developer",
    });
    expect(await grantState(grantId)).toMatchObject({ status: "active", level: "developer" });
    expect((await readRequest(requestId)).status).toBe("in_progress");

    const repeat = await call(admin, `request-items/${itemId}/decision`, { decision: "approved" });
    expect(repeat.status).toBe(409);
    expect(await syncTasks(grantId)).toEqual([
      { idempotency_key: `sync_grant:${grantId}:level:${itemId}`, status: "queued" },
    ]);
  });

  it.each([
    ["observe", "revoked", 1],
    ["enforce", "revoking", 2],
  ] as const)(
    "cancels the approved level change on scheduled expiry in %s",
    async (ceiling, status, taskCount) => {
      const expiresAt = new Date(clock.now().getTime() + 60_000);
      const { grantId, requestId, itemId } = await requestChange(`expiry-${ceiling}`, 1, expiresAt);
      expect((await approve(owner, itemId)).item.status).toBe("approved");

      clock.set(expiresAt);
      expect(
        await expireGrants(db, {
          clock,
          outbox: createOutbox({ boss }),
          reconcileConfig: { systems: [{ code: "gitlab", reconcileCeiling: ceiling }] },
        }),
      ).toMatchObject({ transitioned: 1 });

      expect(await readRequest(requestId)).toMatchObject({
        status: "cancelled",
        items: [{ id: itemId, status: "cancelled", cancelReason: "grant_revoked" }],
      });
      expect(await grantState(grantId)).toEqual({
        status,
        revoke_reason: "expired",
        level: "developer",
      });
      expect(await syncTasks(grantId)).toHaveLength(taskCount);
    },
  );
});
