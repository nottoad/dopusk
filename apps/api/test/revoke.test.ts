import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import {
  errorEnvelopeSchema,
  grantsMineResponseSchema,
  requestDetailSchema,
  revokeGrantResponseSchema,
} from "@dopusk/contract";
import type { Actor } from "@dopusk/core";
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
import { createGrantHandlers } from "../src/grants";
import type { ApiApp } from "../src/index";
import { createTestApp } from "./app";
import { blockOutboundNetwork } from "./offline";

blockOutboundNetwork();

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "api-revoke-session-secret-32-bytes",
  DOPUSK_OIDC_CLIENT_SECRET: "api-revoke-oidc-secret-value",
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
      clientSecret: KC_REVOKE_TEST_SECRET
    reconcileCeiling: enforce
  - code: gitlab
    name: GitLab
    type: gitlab
    connection:
      baseUrl: https://git.example.com
    secrets:
      tokenEnv: GL_REVOKE_TEST_TOKEN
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

function makeTestConfig(): AppConfig {
  return loadConfig(TEST_ENV, { profile: "api", yaml: TEST_YAML });
}

describe("Grants HTTP API (/api/grants/:id/revoke, /api/grants/mine)", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  let app: ApiApp;
  const clock = new ManualClock("2026-09-15T12:00:00.000Z");

  let adminId: string;
  let ownerId: string;
  let holderId: string;
  let otherId: string;

  let kcSystemId: string;
  let glSystemId: string;
  let kcEntId: string;
  let glEntId: string;

  let currentActor: Actor | null = null;
  let queueAvailable = true;
  let queueChecks = 0;
  const actors = {} as Record<"admin" | "owner" | "holder" | "other", Actor>;

  beforeAll(async () => {
    testDb = await createTestDatabase();
    db = testDb.appDb;
    await migratePgBoss(testDb.url);
    await grantAppRolePrivileges(testDb.ownerDb);

    const config = makeTestConfig();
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

    adminId = await insertPerson("api.rev.admin", "Revoke Admin");
    ownerId = await insertPerson("api.rev.owner", "Revoke Owner");
    holderId = await insertPerson("api.rev.holder", "Revoke Holder");
    otherId = await insertPerson("api.rev.other", "Revoke Other");

    actors.admin = {
      kind: "user",
      userId: "api-rev-admin",
      personId: Number(adminId),
      login: "api.rev.admin",
      role: "admin",
      locale: "en",
    };
    actors.owner = {
      kind: "user",
      userId: "api-rev-owner",
      personId: Number(ownerId),
      login: "api.rev.owner",
      role: "user",
      locale: "en",
    };
    actors.holder = {
      kind: "user",
      userId: "api-rev-holder",
      personId: Number(holderId),
      login: "api.rev.holder",
      role: "user",
      locale: "en",
    };
    actors.other = {
      kind: "user",
      userId: "api-rev-other",
      personId: Number(otherId),
      login: "api.rev.other",
      role: "user",
      locale: "en",
    };

    kcEntId = (
      await db
        .insertInto("entitlement")
        .values({
          system_id: kcSystemId,
          code: "kc-rev-ent",
          name: "KC Revoke Ent",
          external_ref: JSON.stringify({ object: "/kc-rev" }),
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    glEntId = (
      await db
        .insertInto("entitlement")
        .values({
          system_id: glSystemId,
          code: "gl-rev-ent",
          name: "GL Revoke Ent",
          external_ref: JSON.stringify({ object: "org/gl-rev" }),
          approval_class: "privileged",
        })
        .returning("id")
        .executeTakeFirstOrThrow()
    ).id;

    await db
      .insertInto("entitlement_owner")
      .values({ entitlement_id: kcEntId, person_id: ownerId })
      .execute();

    boss = createApiBoss(testDb.appUrl);
    boss.on("error", () => {});
    let started: Promise<boolean> | undefined;
    const resolveActor = async () => currentActor;
    const handlers = createGrantHandlers({
      db,
      config,
      clock,
      boss,
      resolveRequestActor: resolveActor,
      bossReady: () => {
        queueChecks += 1;
        if (!queueAvailable) return Promise.resolve(false);
        started ??= boss.start({ attempts: 3 }).then(
          () => true,
          () => false,
        );
        return started;
      },
    });
    app = createTestApp({
      config,
      db,
      clock,
      boss,
      resolveActor,
      handlers: { "grants.revoke": handlers["grants.revoke"] },
    });
  }, 60_000);

  afterAll(async () => {
    await app?.stop().catch(() => {});
    await boss?.stop().catch(() => {});
    await testDb?.stop();
  });

  async function clearOpenGrants(personId: string, entId: string) {
    await db
      .updateTable("access_grant")
      .set({ status: "revoked", revoked_at: clock.now(), revoke_reason: "manual" })
      .where("person_id", "=", personId)
      .where("entitlement_id", "=", entId)
      .where("status", "in", ["pending", "active", "revoking"])
      .execute();
  }

  async function seedActiveGrant(personId: string, entId: string, expiresAt: Date | null = null) {
    await clearOpenGrants(personId, entId);
    return db
      .insertInto("access_grant")
      .values({
        person_id: personId,
        entitlement_id: entId,
        origin: "import",
        status: "active",
        valid_from: clock.now(),
        expires_at: expiresAt,
      })
      .returning("id")
      .executeTakeFirstOrThrow();
  }

  function postRevoke(grantId: string, body: Record<string, unknown>) {
    return app.handle(
      new Request(`http://localhost/api/grants/${grantId}/revoke`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  }

  it("enforces caller permissions, giveUp rules, and reason codes on POST /api/grants/:id/revoke", async () => {
    const kcGrant = await seedActiveGrant(holderId, kcEntId);
    const glGrant = await seedActiveGrant(holderId, glEntId);

    currentActor = null;
    expect((await postRevoke(kcGrant.id, { giveUp: true })).status).toBe(401);

    // Other employee cannot revoke holder's grant.
    currentActor = actors.other;
    const otherRes = await postRevoke(kcGrant.id, { comment: "Not mine" });
    expect(otherRes.status).toBe(403);
    expect(errorEnvelopeSchema.parse(await otherRes.json()).code).toBe("forbidden");

    // Owner of kcEnt cannot revoke grant on glEnt.
    currentActor = actors.owner;
    const wrongOwnerRes = await postRevoke(glGrant.id, { comment: "Not my resource" });
    expect(wrongOwnerRes.status).toBe(403);
    expect(errorEnvelopeSchema.parse(await wrongOwnerRes.json()).code).toBe("forbidden");

    // Admin calling with giveUp: true on someone else's grant -> validation (422).
    currentActor = actors.admin;
    const adminGiveUpOther = await postRevoke(kcGrant.id, { giveUp: true });
    expect(adminGiveUpOther.status).toBe(422);
    expect(errorEnvelopeSchema.parse(await adminGiveUpOther.json()).code).toBe("validation");

    // Holder without admin/owner calling without giveUp -> forbidden (403).
    currentActor = actors.holder;
    const holderManualAttempt = await postRevoke(kcGrant.id, { comment: "Try manual" });
    expect(holderManualAttempt.status).toBe(403);

    // Holder gives up own grant without comment -> given_up.
    const holderGiveUp = await postRevoke(kcGrant.id, { giveUp: true });
    expect(holderGiveUp.status).toBe(200);
    expect(revokeGrantResponseSchema.parse(await holderGiveUp.json())).toEqual({
      id: Number(kcGrant.id),
      status: "revoking",
      revokeReason: "given_up",
    });

    // Owner revokes grant on their own resource with comment -> manual.
    const kcGrant2 = await seedActiveGrant(holderId, kcEntId);
    currentActor = actors.owner;
    const ownerMissingComment = await postRevoke(kcGrant2.id, {});
    expect(ownerMissingComment.status).toBe(422);
    const ownerRevoke = await postRevoke(kcGrant2.id, { comment: "Project completed" });
    expect(ownerRevoke.status).toBe(200);
    expect(revokeGrantResponseSchema.parse(await ownerRevoke.json())).toEqual({
      id: Number(kcGrant2.id),
      status: "revoking",
      revokeReason: "manual",
    });

    // Admin revokes own grant without giveUp -> manual (comment required).
    const adminOwnGrant = await seedActiveGrant(adminId, glEntId);
    currentActor = actors.admin;
    const adminOwnMissingComment = await postRevoke(adminOwnGrant.id, {});
    expect(adminOwnMissingComment.status).toBe(422);
    const adminOwnManual = await postRevoke(adminOwnGrant.id, { comment: "Cleaning up" });
    expect(adminOwnManual.status).toBe(200);
    expect(revokeGrantResponseSchema.parse(await adminOwnManual.json())).toEqual({
      id: Number(adminOwnGrant.id),
      status: "revoking",
      revokeReason: "manual",
    });

    // Conflict when revoking an already revoking grant.
    const againRes = await postRevoke(adminOwnGrant.id, { comment: "Repeat" });
    expect(againRes.status).toBe(409);
  }, 30_000);

  it("returns active grants and revoked history with reason codes via GET /api/grants/mine", async () => {
    currentActor = null;
    expect((await app.handle(new Request("http://localhost/api/grants/mine"))).status).toBe(401);

    const now = clock.now();
    const soonGrant = await seedActiveGrant(
      holderId,
      kcEntId,
      new Date(now.getTime() + 5 * 86_400_000),
    );
    await seedActiveGrant(holderId, glEntId, null);

    // Seed an expired revoked grant in history.
    await db
      .insertInto("access_grant")
      .values({
        person_id: holderId,
        entitlement_id: glEntId,
        origin: "import",
        status: "revoked",
        valid_from: new Date(now.getTime() - 20 * 86_400_000),
        expires_at: new Date(now.getTime() - 2 * 86_400_000),
        revoked_at: new Date(now.getTime() - 2 * 86_400_000),
        revoke_reason: "expired",
      })
      .execute();

    currentActor = actors.holder;
    const activeRes = await app.handle(new Request("http://localhost/api/grants/mine"));
    expect(activeRes.status).toBe(200);
    const activeBody = grantsMineResponseSchema.parse(await activeRes.json());
    expect(activeBody.serverTime).toBe(now.toISOString());
    expect(activeBody.items).toHaveLength(2);
    const soonItem = activeBody.items.find((item) => item.id === Number(soonGrant.id));
    expect(soonItem?.canExtend).toBe(true);

    // Revoke soonGrant with giveUp: true and complete it in DB, then check ?history=true.
    const giveUpRes = await postRevoke(soonGrant.id, { giveUp: true });
    expect(giveUpRes.status).toBe(200);
    await db
      .updateTable("access_grant")
      .set({ status: "revoked", revoked_at: now })
      .where("id", "=", soonGrant.id)
      .execute();

    const historyRes = await app.handle(
      new Request("http://localhost/api/grants/mine?history=true"),
    );
    expect(historyRes.status).toBe(200);
    const historyBody = grantsMineResponseSchema.parse(await historyRes.json());
    const revokedSoon = historyBody.items.find((item) => item.id === Number(soonGrant.id));
    expect(revokedSoon?.revokeReason).toBe("given_up");
    expect(revokedSoon?.revokedAt).toBe(now.toISOString());
    expect(historyBody.items.some((item) => item.revokeReason === "expired")).toBe(true);
    expect(historyBody.items.some((item) => item.revokeReason === "manual")).toBe(true);
  }, 30_000);

  it("closes the undelivered item when revoking a pending grant and cancels pending extensions when revoking an active grant", async () => {
    await clearOpenGrants(holderId, kcEntId);

    const { reqId, itemId, pendingGrantId } = await db.transaction().execute(async (trx) => {
      const req = await trx
        .insertInto("request")
        .values({
          kind: "access",
          author_id: holderId,
          beneficiary_id: holderId,
          justification: "Need KC access",
          status: "pending",
          created_at: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const item = await trx
        .insertInto("request_item")
        .values({
          request_id: req.id,
          entitlement_id: kcEntId,
          kind: "grant",
          status: "approved",
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      const grant = await trx
        .insertInto("access_grant")
        .values({
          person_id: holderId,
          entitlement_id: kcEntId,
          origin: "request",
          request_item_id: item.id,
          status: "pending",
          valid_from: clock.now(),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      return { reqId: req.id, itemId: item.id, pendingGrantId: grant.id };
    });

    currentActor = actors.owner;
    const revokePendingRes = await postRevoke(pendingGrantId, { comment: "Cancelled in queue" });
    expect(revokePendingRes.status).toBe(200);
    expect(revokeGrantResponseSchema.parse(await revokePendingRes.json())).toEqual({
      id: Number(pendingGrantId),
      status: "revoking",
      revokeReason: "manual",
    });

    const closedItem = await db
      .selectFrom("request_item")
      .select(["status", "cancel_reason"])
      .where("id", "=", itemId)
      .executeTakeFirstOrThrow();
    expect(closedItem).toEqual({ status: "cancelled", cancel_reason: "grant_revoked" });

    const closedRequest = await db
      .selectFrom("request")
      .select(["status", "closed_at"])
      .where("id", "=", reqId)
      .executeTakeFirstOrThrow();
    expect(closedRequest.status).toBe("cancelled");
    expect(closedRequest.closed_at).not.toBeNull();

    // Active grant with a pending extension -> revoking cancels the extension and notifies the author.
    const expiresAt = new Date(clock.now().getTime() + 5 * 86_400_000);
    const activeGrant = await seedActiveGrant(holderId, kcEntId, expiresAt);

    currentActor = actors.holder;
    const extendRes = await app.handle(
      new Request(`http://localhost/api/grants/${activeGrant.id}/extend`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          requestedUntil: new Date(clock.now().getTime() + 20 * 86_400_000).toISOString(),
          justification: "Extension needed",
        }),
      }),
    );
    expect(extendRes.status).toBe(201);
    const extDetail = requestDetailSchema.parse(await extendRes.json());
    const extItemId = extDetail.items[0]?.id ?? 0;

    currentActor = actors.owner;
    const revokeActiveRes = await postRevoke(activeGrant.id, { comment: "Role ended" });
    expect(revokeActiveRes.status).toBe(200);

    const closedExtItem = await db
      .selectFrom("request_item")
      .select(["status", "cancel_reason"])
      .where("id", "=", String(extItemId))
      .executeTakeFirstOrThrow();
    expect(closedExtItem).toEqual({ status: "cancelled", cancel_reason: "grant_revoked" });

    const closedExtReq = await db
      .selectFrom("request")
      .select(["status", "closed_at"])
      .where("id", "=", String(extDetail.id))
      .executeTakeFirstOrThrow();
    expect(closedExtReq.status).toBe("cancelled");
    expect(closedExtReq.closed_at).not.toBeNull();

    const extCancelledNotif = await db
      .selectFrom("notification")
      .select(["event", "recipient_id"])
      .where("dedupe_key", "=", `extension.cancelled_grant_revoked:${extItemId}`)
      .executeTakeFirst();
    expect(extCancelledNotif).toEqual({
      event: "extension.cancelled_grant_revoked",
      recipient_id: holderId,
    });
  }, 30_000);
  it("refuses revoking the last root group owner before writing anything", async () => {
    await db
      .insertInto("external_account")
      .values({ system_id: glSystemId, external_id: "revoke-owner", person_id: holderId })
      .execute();
    const make = async (path: string) => {
      const object = `group:${path}`;
      const ent = await db
        .insertInto("entitlement")
        .values({
          system_id: glSystemId,
          code: path.replaceAll("/", "-"),
          name: "Group",
          external_ref: JSON.stringify({ object, level: "developer", maxLevel: "owner" }),
        })
        .returning("id")
        .executeTakeFirstOrThrow();
      await db
        .insertInto("external_object")
        .values([
          { system_id: glSystemId, kind: "group", external_id: object, attrs: "{}" },
          {
            system_id: glSystemId,
            kind: "membership",
            external_id: "revoke-owner",
            parent_external_id: object,
            attrs: JSON.stringify({ accessLevelCode: 50 }),
          },
        ])
        .execute();
      return seedActiveGrant(holderId, ent.id);
    };
    const root = await make("revoke-root");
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
    currentActor = actors.admin;
    queueAvailable = false;
    const checksBefore = queueChecks;
    const before = await counts();
    const denied = await postRevoke(root.id, { comment: "Revoke" });
    expect(denied.status).toBe(409);
    expect(await denied.json()).toMatchObject({ details: { reason: "last_group_owner" } });
    expect(queueChecks).toBe(checksBefore);
    expect(await counts()).toEqual(before);
    const subgroup = await make("revoke-root/sub");
    const beforeAllowed = await counts();
    expect((await postRevoke(subgroup.id, { comment: "Revoke" })).status).toBe(500);
    expect(queueChecks).toBeGreaterThan(checksBefore);
    expect(await counts()).toEqual(beforeAllowed);
    queueAvailable = true;
    expect((await postRevoke(subgroup.id, { comment: "Revoke" })).status).toBe(200);
  });
});
