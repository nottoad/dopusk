import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type AppConfig, loadConfig } from "@dopusk/config";
import {
  errorEnvelopeSchema,
  requestDetailSchema,
  requestItemDetailSchema,
  requestsListResponseSchema,
} from "@dopusk/contract";
import { type Actor, AUDIT_ACTION } from "@dopusk/core";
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

const TEST_ENV: Record<string, string> = {
  DOPUSK_ENV: "test",
  DOPUSK_APP_BASE_URL: "https://dopusk.example.com",
  DOPUSK_AUTH_IDENTITY_SYSTEM: "keycloak",
  DOPUSK_DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/dopusk",
  DOPUSK_AUTH_SECRET: "api-requests-session-secret-32-bytes",
  DOPUSK_OIDC_CLIENT_SECRET: "api-requests-oidc-secret-value",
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
      clientSecret: KC_REQ_TEST_SECRET
    reconcileCeiling: enforce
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

interface AuditRow {
  id: string;
  action: string;
  actor_login: string;
  object_type: string;
  object_id: string | null;
  details: Record<string, unknown>;
}

describe("Requests HTTP API (/api/requests, /api/request-items)", () => {
  let testDb: TestDatabase;
  let db: DopuskDatabase;
  let boss: PgBoss;
  let app: ApiApp;
  const clock = new ManualClock("2026-07-10T09:00:00.000Z");

  const people: Record<string, number> = {};
  const actors: Record<string, Actor> = {};
  let stdEntId: number;
  let fixedEntId: number;
  let privEntId: number;
  let retiredEntId: number;
  let grantedEntId: number;
  let othersEntId: number;
  let existingGrantId: number;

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

    const insertPerson = async (
      login: string,
      fullName: string,
      status: "active" | "pending" | "disabled" = "active",
    ) =>
      Number(
        (
          await db
            .insertInto("person")
            .values({
              login,
              full_name: fullName,
              email: `${login}@example.com`,
              kind: "employee",
              status,
              ...(status === "disabled" ? { disabled_at: clock.now() } : {}),
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id,
      );

    people.admin = await insertPerson("api.admin", "Api Admin");
    people.owner = await insertPerson("api.owner", "Api Owner");
    people.privOwner = await insertPerson("api.privowner", "Priv Owner");
    people.user1 = await insertPerson("api.user1", "Elena Sokolova");
    people.user2 = await insertPerson("api.user2", "Dmitry Volkov");
    people.user3 = await insertPerson("api.user3", "Roman Grigoriev");
    people.pending = await insertPerson("api.pending", "Pending Hire", "pending");
    people.disabled = await insertPerson("api.disabled", "Disabled User", "disabled");

    for (const [key, role] of [
      ["admin", "admin"],
      ["owner", "user"],
      ["privOwner", "user"],
      ["user1", "user"],
      ["user2", "user"],
      ["user3", "user"],
    ] as const) {
      actors[key] = {
        kind: "user",
        userId: `req-api-${key}`,
        personId: people[key] ?? 0,
        login: `api.${key.toLowerCase()}`,
        role,
        locale: "en",
      };
    }

    const seedEnt = async (values: {
      code: string;
      name: string;
      approvalClass?: "standard" | "privileged";
      termPolicy?: "class" | "fixed" | "perpetual";
      defaultTermDays?: number;
      maxTermDays?: number;
      retired?: boolean;
    }) =>
      Number(
        (
          await db
            .insertInto("entitlement")
            .values({
              system_id: systemId,
              code: values.code,
              name: values.name,
              external_ref: JSON.stringify({ object: `/${values.code}` }),
              approval_class: values.approvalClass ?? "standard",
              term_policy: values.termPolicy ?? "class",
              default_term_days: values.defaultTermDays ?? null,
              max_term_days: values.maxTermDays ?? null,
              is_requestable: true,
              ...(values.retired ? { retired_at: clock.now() } : {}),
            })
            .returning("id")
            .executeTakeFirstOrThrow()
        ).id,
      );

    stdEntId = await seedEnt({ code: "grafana", name: "Grafana Editor" });
    fixedEntId = await seedEnt({
      code: "ci-runner",
      name: "CI Runner",
      termPolicy: "fixed",
      defaultTermDays: 10,
      maxTermDays: 30,
    });
    privEntId = await seedEnt({
      code: "prod-admin",
      name: "Production Admin",
      approvalClass: "privileged",
    });
    retiredEntId = await seedEnt({ code: "old-vpn", name: "Old VPN", retired: true });
    grantedEntId = await seedEnt({ code: "git-read", name: "Git Read" });
    othersEntId = await seedEnt({ code: "wiki-edit", name: "Wiki Editor" });

    await db
      .insertInto("entitlement_owner")
      .values([
        { entitlement_id: String(stdEntId), person_id: String(people.owner) },
        { entitlement_id: String(privEntId), person_id: String(people.privOwner) },
      ])
      .execute();

    existingGrantId = Number(
      (
        await db
          .insertInto("access_grant")
          .values({
            person_id: String(people.user1),
            entitlement_id: String(grantedEntId),
            origin: "import",
            status: "active",
          })
          .returning("id")
          .executeTakeFirstOrThrow()
      ).id,
    );

    boss = createApiBoss(testDb.appUrl);
    app = createTestApp({
      config,
      db,
      clock,
      boss,
      resolveActor: async (request) => actors[request.headers.get("x-test-actor") ?? ""] ?? null,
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

  async function auditRows(objectType: string, objectId: number): Promise<AuditRow[]> {
    const res = await sql<AuditRow>`
      SELECT id::text AS id, action, actor_login, object_type, object_id::text AS object_id, details
      FROM audit_event
      WHERE object_type = ${objectType} AND object_id = ${String(objectId)}::bigint
      ORDER BY id
    `.execute(db);
    return res.rows;
  }

  it("creates a multi-item request in one transaction and rolls back on failure of the third item", async () => {
    const anon = await call("POST", "/api/requests", undefined, {
      justification: "No auth",
      items: [{ entitlementId: stdEntId, perpetual: true }],
    });
    expect(anon.status).toBe(401);

    // 3rd item fails (retired): nothing persisted
    const failed = await call("POST", "/api/requests", "user1", {
      justification: "Three items",
      items: [
        { entitlementId: stdEntId, perpetual: true },
        { entitlementId: fixedEntId },
        { entitlementId: retiredEntId, perpetual: true },
      ],
    });
    expect(failed.status).toBe(422);
    expect(errorEnvelopeSchema.parse(failed.body).details).toMatchObject({
      issues: [{ path: "items.2.entitlementId" }],
    });
    expect((await db.selectFrom("request").select("id").execute()).length).toBe(0);

    // Valid 3-item request succeeds with default duration applied to fixedEntId
    const createdRes = await call("POST", "/api/requests", "user1", {
      justification: "Q3 observability work",
      items: [
        { entitlementId: stdEntId, perpetual: true },
        { entitlementId: fixedEntId },
        { entitlementId: privEntId },
      ],
    });
    expect(createdRes.status).toBe(201);
    const created = requestDetailSchema.parse(createdRes.body);
    expect(created.kind).toBe("access");
    expect(created.status).toBe("pending");
    expect(created.canCancel).toBe(true);
    expect(created.items).toHaveLength(3);
    expect(created.items[0]?.requestedUntil).toBeUndefined();
    expect(created.items[1]?.requestedUntil).toBe("2026-07-20T09:00:00.000Z");
    expect(created.items[2]?.requestedUntil).toBe("2026-08-09T09:00:00.000Z");

    const audits = await auditRows("request", created.id);
    expect(audits.map((a) => a.action)).toEqual([AUDIT_ACTION.REQUEST_SENT]);

    const notifs = await db
      .selectFrom("notification")
      .select(["event", "payload"])
      .orderBy("id", "asc")
      .execute();
    expect(notifs.filter((n) => n.event === "request.awaiting_approval")).toHaveLength(3);
  });

  it("rejects invalid durations, duplicates, active grants, and pending items with item references", async () => {
    // Duration > maxDays
    const overMax = await call("POST", "/api/requests", "user1", {
      justification: "Too long",
      items: [{ entitlementId: fixedEntId, requestedUntil: "2026-08-20T09:00:00Z" }],
    });
    expect(overMax.status).toBe(422);
    expect(errorEnvelopeSchema.parse(overMax.body).details).toMatchObject({
      issues: [{ path: "items.0.requestedUntil" }],
    });

    // Perpetual for duration-required entitlement
    const perpetualForFixed = await call("POST", "/api/requests", "user1", {
      justification: "No expiry",
      items: [{ entitlementId: fixedEntId, perpetual: true }],
    });
    expect(perpetualForFixed.status).toBe(422);
    expect(errorEnvelopeSchema.parse(perpetualForFixed.body).details).toMatchObject({
      issues: [{ path: "items.0.perpetual" }],
    });

    // Duration for perpetual entitlement
    const termForPerpetual = await call("POST", "/api/requests", "user1", {
      justification: "With expiry",
      items: [{ entitlementId: stdEntId, requestedUntil: "2026-08-01T09:00:00Z" }],
    });
    expect(termForPerpetual.status).toBe(422);
    expect(errorEnvelopeSchema.parse(termForPerpetual.body).details).toMatchObject({
      issues: [{ path: "items.0.requestedUntil" }],
    });

    // Duplicate entitlement in one request
    const dupInReq = await call("POST", "/api/requests", "user1", {
      justification: "Dup",
      items: [
        { entitlementId: stdEntId, perpetual: true },
        { entitlementId: stdEntId, perpetual: true },
      ],
    });
    expect(dupInReq.status).toBe(422);
    expect(errorEnvelopeSchema.parse(dupInReq.body).details).toMatchObject({
      issues: [{ path: "items.1.entitlementId" }],
    });

    // Active grant conflict
    const activeConflict = await call("POST", "/api/requests", "user1", {
      justification: "Already granted",
      items: [{ entitlementId: grantedEntId, perpetual: true }],
    });
    expect(activeConflict.status).toBe(409);
    expect(errorEnvelopeSchema.parse(activeConflict.body).details).toMatchObject({
      issues: [{ path: "items.0.entitlementId" }],
      items: [{ index: 0, entitlementId: grantedEntId, grantId: existingGrantId }],
    });

    // Pending item conflict (stdEntId is already pending from the previous test for user1)
    const pendingConflict = await call("POST", "/api/requests", "user1", {
      justification: "Already pending",
      items: [{ entitlementId: stdEntId, perpetual: true }],
    });
    expect(pendingConflict.status).toBe(409);
    expect(errorEnvelopeSchema.parse(pendingConflict.body).details).toMatchObject({
      issues: [{ path: "items.0.entitlementId" }],
      items: [{ index: 0, entitlementId: stdEntId, pendingItemId: expect.any(Number) }],
    });
  });

  it("enforces requestForOthers setting, inactive recipient validation, and justification policy", async () => {
    // Default requestForOthers = all -> user1 can request for user2
    const forOther = await call("POST", "/api/requests", "user1", {
      beneficiaryId: people.user2,
      justification: "For Dmitry",
      items: [{ entitlementId: stdEntId, perpetual: true }],
    });
    expect(forOther.status).toBe(201);
    const forOtherDetail = requestDetailSchema.parse(forOther.body);
    expect(forOtherDetail.beneficiary.id).toBe(people.user2 ?? 0);

    // Offboarded or pending recipient -> 422
    for (const badId of [people.disabled, people.pending]) {
      const res = await call("POST", "/api/requests", "admin", {
        beneficiaryId: badId,
        justification: "Check",
        items: [{ entitlementId: stdEntId, perpetual: true }],
      });
      expect(res.status).toBe(422);
      expect(errorEnvelopeSchema.parse(res.body).details).toMatchObject({
        issues: [{ path: "beneficiaryId" }],
      });
    }

    // Set requestForOthers = admins and justification = privileged
    const s1 = await call("GET", "/api/admin/settings", "admin");
    const rev = (s1.body as { revision: number }).revision;
    const upd = await call("PUT", "/api/admin/settings", "admin", {
      settings: { requestForOthers: "admins", justification: "privileged" },
      revision: rev,
    });
    expect(upd.status).toBe(200);

    // Employee gets 403 for another person; admin succeeds
    const empForbidden = await call("POST", "/api/requests", "user1", {
      beneficiaryId: people.user3,
      justification: "Not allowed",
      items: [{ entitlementId: stdEntId, perpetual: true }],
    });
    expect(empForbidden.status).toBe(403);

    // Switch requestForOthers = owners_admins -> user1 gets 403, owner succeeds
    const sOwners = await call("GET", "/api/admin/settings", "admin");
    await call("PUT", "/api/admin/settings", "admin", {
      settings: { requestForOthers: "owners_admins" },
      revision: (sOwners.body as { revision: number }).revision,
    });
    expect(
      (
        await call("POST", "/api/requests", "user1", {
          beneficiaryId: people.user3,
          justification: "Still forbidden",
          items: [{ entitlementId: stdEntId, perpetual: true }],
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call("POST", "/api/requests", "owner", {
          beneficiaryId: people.user2,
          justification: "Owner allowed",
          items: [{ entitlementId: grantedEntId, perpetual: true }],
        })
      ).status,
    ).toBe(201);

    const adminAllowed = await call("POST", "/api/requests", "admin", {
      beneficiaryId: people.user3,
      items: [{ entitlementId: stdEntId, perpetual: true }],
    });
    expect(adminAllowed.status).toBe(201);
    expect(requestDetailSchema.parse(adminAllowed.body).justification).toBe("");

    // Privileged item requires justification even when policy is "privileged"
    const privNoJust = await call("POST", "/api/requests", "user2", {
      items: [{ entitlementId: privEntId }],
    });
    expect(privNoJust.status).toBe(422);
    expect(errorEnvelopeSchema.parse(privNoJust.body).details).toMatchObject({
      issues: [{ path: "justification" }],
    });
  });

  it("enforces requestVisibility = all vs participants and supports list filters and cursor", async () => {
    const listAllRes = await call("GET", "/api/requests?scope=all", "user3");
    expect(listAllRes.status).toBe(200);
    const listAll = requestsListResponseSchema.parse(listAllRes.body);
    expect(listAll.items.length).toBeGreaterThanOrEqual(3);

    const firstId = listAll.items[listAll.items.length - 1]?.id ?? 0;
    const otherDetailRes = await call("GET", `/api/requests/${firstId}`, "user3");
    expect(otherDetailRes.status).toBe(200);
    const otherDetail = requestDetailSchema.parse(otherDetailRes.body);
    expect(otherDetail.canCancel).toBe(false);
    expect(otherDetail.items.every((i) => !i.canCancel && !i.canDecide)).toBe(true);

    // Case-insensitive search by author full name
    const searchRes = await call("GET", "/api/requests?scope=all&q=SOKOLOVA", "user3");
    expect(searchRes.status).toBe(200);
    const searched = requestsListResponseSchema.parse(searchRes.body);
    expect(searched.items.length).toBeGreaterThan(0);
    expect(searched.items.every((r) => r.author.id === people.user1)).toBe(true);

    // Cursor pagination without duplicates or skips
    const idsFromPages: number[] = [];
    let cursor: string | null = null;
    do {
      const pageRes = await call(
        "GET",
        `/api/requests?scope=all&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
        "admin",
      );
      expect(pageRes.status).toBe(200);
      const page = requestsListResponseSchema.parse(pageRes.body);
      idsFromPages.push(...page.items.map((i) => i.id));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(idsFromPages).toEqual(listAll.items.map((i) => i.id));

    // Switch requestVisibility to participants
    const s = await call("GET", "/api/admin/settings", "admin");
    const rev = (s.body as { revision: number }).revision;
    expect(
      (
        await call("PUT", "/api/admin/settings", "admin", {
          settings: { requestVisibility: "participants" },
          revision: rev,
        })
      ).status,
    ).toBe(200);

    // Non-participant user3 cannot read user1's request (firstId) or list scope=all / entitlement / other person
    const hiddenDetail = await call("GET", `/api/requests/${firstId}`, "user3");
    expect(hiddenDetail.status).toBe(403);
    expect(errorEnvelopeSchema.parse(hiddenDetail.body).details).toMatchObject({
      reason: "visibility",
    });

    for (const restrictedPath of [
      "/api/requests?scope=all",
      `/api/requests?entitlement=${stdEntId}`,
      `/api/requests?person=${people.user1}`,
    ]) {
      const res = await call("GET", restrictedPath, "user3");
      expect(res.status).toBe(403);
      expect(errorEnvelopeSchema.parse(res.body).details).toMatchObject({ reason: "visibility" });
    }

    // Own requests stay readable
    expect((await call("GET", "/api/requests", "user3")).status).toBe(200);
    expect((await call("GET", `/api/requests?person=${people.user3}`, "user3")).status).toBe(200);

    // Participants (author, standard owner, admin) can read firstId; owner of privileged-only item cannot
    expect((await call("GET", `/api/requests/${firstId}`, "user1")).status).toBe(200);
    expect((await call("GET", `/api/requests/${firstId}`, "owner")).status).toBe(200);
    expect((await call("GET", `/api/requests/${firstId}`, "admin")).status).toBe(200);
    expect((await call("GET", `/api/requests/${firstId}`, "privOwner")).status).toBe(403);
  });

  it("lets only an admin request for another person while request visibility is participants", async () => {
    const setSettings = async (settings: Record<string, string>) => {
      const current = await call("GET", "/api/admin/settings", "admin");
      const res = await call("PUT", "/api/admin/settings", "admin", {
        settings,
        revision: (current.body as { revision: number }).revision,
      });
      expect(res.status).toBe(200);
    };
    const refusal = (res: { status: number; body: unknown }) => ({
      status: res.status,
      reason: errorEnvelopeSchema.parse(res.body).details,
    });

    await setSettings({ requestForOthers: "all", requestVisibility: "participants" });
    try {
      // user1 holds an open grant on `grantedEntId` (a hidden conflict for user2); `othersEntId`
      // conflicts with nothing. Both must be refused alike, so the reply tells nothing about
      // the recipient.
      const hiddenConflict = await call("POST", "/api/requests", "user2", {
        beneficiaryId: people.user1,
        justification: "Probe",
        items: [{ entitlementId: grantedEntId, perpetual: true }],
      });
      const noConflict = await call("POST", "/api/requests", "user2", {
        beneficiaryId: people.user3,
        justification: "Probe",
        items: [{ entitlementId: othersEntId, perpetual: true }],
      });
      expect(refusal(hiddenConflict)).toEqual({
        status: 403,
        reason: { reason: "request_for_others_closed" },
      });
      expect(noConflict.body).toEqual(hiddenConflict.body);
      expect(noConflict.status).toBe(403);

      // The admin reads every request in this mode, so the admin may still request for others.
      const byAdmin = await call("POST", "/api/requests", "admin", {
        beneficiaryId: people.user3,
        items: [{ entitlementId: othersEntId, perpetual: true }],
      });
      expect(byAdmin.status).toBe(201);
      expect(requestDetailSchema.parse(byAdmin.body).beneficiary.id).toBe(people.user3 ?? 0);

      // A request for oneself is never closed.
      const forSelf = await call("POST", "/api/requests", "user2", {
        justification: "Mine",
        items: [{ entitlementId: othersEntId, perpetual: true }],
      });
      expect(forSelf.status).toBe(201);

      // Open visibility lifts the refusal.
      await setSettings({ requestVisibility: "all" });
      const reopened = await call("POST", "/api/requests", "user2", {
        beneficiaryId: people.user1,
        justification: "Probe",
        items: [{ entitlementId: grantedEntId, perpetual: true }],
      });
      expect(reopened.status).toBe(409);
      expect(errorEnvelopeSchema.parse(reopened.body).details).toMatchObject({
        reason: "open_grant_exists",
      });
    } finally {
      await setSettings({ requestVisibility: "all" });
    }
  });

  it("cancels a single item or whole request by author only, records author_cancelled, and blocks after decision", async () => {
    const s = await call("GET", "/api/admin/settings", "admin");
    const rev = (s.body as { revision: number }).revision;
    await call("PUT", "/api/admin/settings", "admin", {
      settings: { requestForOthers: "all", requestVisibility: "all", justification: "always" },
      revision: rev,
    });

    const createdRes = await call("POST", "/api/requests", "user2", {
      beneficiaryId: people.user3,
      justification: "Access for Roman",
      items: [{ entitlementId: fixedEntId }, { entitlementId: privEntId }],
    });
    expect(createdRes.status).toBe(201);
    const req = requestDetailSchema.parse(createdRes.body);
    const itemAId = req.items[0]?.id ?? 0;
    const itemBId = req.items[1]?.id ?? 0;

    // Recipient (user3) cannot cancel request or item
    const recipCancelReq = await call("POST", `/api/requests/${req.id}/cancel`, "user3", {});
    expect(recipCancelReq.status).toBe(403);
    expect(errorEnvelopeSchema.parse(recipCancelReq.body).details).toMatchObject({
      reason: "author_only",
    });
    const recipCancelItem = await call("POST", `/api/request-items/${itemAId}/cancel`, "user3", {});
    expect(recipCancelItem.status).toBe(403);
    expect(errorEnvelopeSchema.parse(recipCancelItem.body).details).toMatchObject({
      reason: "author_only",
    });

    // Author cancels single item A with comment -> item B stays pending
    const itemCancelRes = await call("POST", `/api/request-items/${itemAId}/cancel`, "user2", {
      comment: "Found another CI runner",
    });
    expect(itemCancelRes.status).toBe(200);
    const cancelledItem = requestItemDetailSchema.parse(itemCancelRes.body);
    expect(cancelledItem.status).toBe("cancelled");
    expect(cancelledItem.cancelReason).toBe("author_cancelled");
    expect(cancelledItem.canCancel).toBe(false);

    const itemAudits = await auditRows("request_item", itemAId);
    expect(itemAudits).toHaveLength(1);
    expect(itemAudits[0]).toMatchObject({
      action: AUDIT_ACTION.REQUEST_ITEM_CANCELLED,
      details: {
        requestId: req.id,
        reason: "author_cancelled",
        comment: "Found another CI runner",
      },
    });

    const afterOneItem = requestDetailSchema.parse(
      (await call("GET", `/api/requests/${req.id}`, "user2")).body,
    );
    expect(afterOneItem.status).toBe("pending");
    expect(afterOneItem.items[1]?.status).toBe("pending");

    // Cancelling an already-cancelled item -> 409
    expect((await call("POST", `/api/request-items/${itemAId}/cancel`, "user2", {})).status).toBe(
      409,
    );

    // Whole request cancel before any decision cancels remaining item B
    const wholeCancelRes = await call("POST", `/api/requests/${req.id}/cancel`, "user2", {
      comment: "Cancel remainder",
    });
    expect(wholeCancelRes.status).toBe(200);
    const cancelledReq = requestDetailSchema.parse(wholeCancelRes.body);
    expect(cancelledReq.status).toBe("cancelled");
    expect(cancelledReq.closedAt).toBeDefined();
    expect(cancelledReq.canCancel).toBe(false);
    expect(cancelledReq.items.every((i) => i.status === "cancelled")).toBe(true);
    expect(cancelledReq.items.every((i) => i.cancelReason === "author_cancelled")).toBe(true);

    // Create another request and record a decision on one item -> cancelling request or decided item fails with 409 already_decided
    const req2 = requestDetailSchema.parse(
      (
        await call("POST", "/api/requests", "user2", {
          justification: "Second request",
          items: [{ entitlementId: fixedEntId }, { entitlementId: privEntId }],
        })
      ).body,
    );
    const req2Item0 = req2.items[0]?.id ?? 0;
    await db
      .insertInto("approval")
      .values({
        request_item_id: String(req2Item0),
        step: 1,
        approver_id: String(people.admin),
        decision: "approved",
        decided_at: clock.now(),
      })
      .execute();

    const cancelDecidedReq = await call("POST", `/api/requests/${req2.id}/cancel`, "user2", {});
    expect(cancelDecidedReq.status).toBe(409);
    expect(errorEnvelopeSchema.parse(cancelDecidedReq.body).details).toMatchObject({
      reason: "already_decided",
      itemId: req2Item0,
    });

    const cancelDecidedItem = await call(
      "POST",
      `/api/request-items/${req2Item0}/cancel`,
      "user2",
      {},
    );
    expect(cancelDecidedItem.status).toBe(409);
    expect(errorEnvelopeSchema.parse(cancelDecidedItem.body).details).toMatchObject({
      reason: "already_decided",
      itemId: req2Item0,
    });

    // Undecided item 1 of req2 can still be cancelled individually while item 0 is decided
    const req2Item1 = req2.items[1]?.id ?? 0;
    const cancelUndecidedItem = await call(
      "POST",
      `/api/request-items/${req2Item1}/cancel`,
      "user2",
      {},
    );
    expect(cancelUndecidedItem.status).toBe(200);
    expect(requestItemDetailSchema.parse(cancelUndecidedItem.body).cancelReason).toBe(
      "author_cancelled",
    );

    const req2After = requestDetailSchema.parse(
      (await call("GET", `/api/requests/${req2.id}`, "user2")).body,
    );
    expect(req2After.canCancel).toBe(false);
    expect(req2After.items[0]?.canCancel).toBe(false);
    expect(req2After.items[0]?.decisions).toHaveLength(1);

    // Filter cancelled requests as admin under participants visibility
    const cancelledList = requestsListResponseSchema.parse(
      (
        await call(
          "GET",
          `/api/requests?scope=all&status=cancelled&kind=access&entitlement=${fixedEntId}`,
          "admin",
        )
      ).body,
    );
    expect(cancelledList.items.map((r) => r.id)).toContain(req.id);

    // Item B was not touched by req.id cancel after it became cancelled; unknown item -> 404
    expect(itemBId).toBeGreaterThan(0);
    expect((await call("POST", "/api/request-items/999999/cancel", "user2", {})).status).toBe(404);
    expect((await call("GET", "/api/requests/999999", "user2")).status).toBe(404);
  });

  it("lists the first two distinct systems in item order and counts all systems", async () => {
    const iconAt = clock.now();
    const [reporting, sourceControl] = await db
      .insertInto("target_system")
      .values([
        {
          code: "reporting",
          name: "Reporting",
          connector_type: "keycloak",
          mark: 3,
          icon: Buffer.from([1]),
          icon_type: "image/png",
          icon_at: iconAt,
        },
        { code: "source-control", name: "Source Control", connector_type: "gitlab", mark: 5 },
      ])
      .returning("id")
      .execute();
    if (!reporting || !sourceControl) {
      throw new Error("Missing test systems");
    }
    const entitlements = await db
      .insertInto("entitlement")
      .values([
        {
          system_id: reporting.id,
          code: "viewer",
          name: "Viewer",
          external_ref: '{"object":"/viewer"}',
        },
        {
          system_id: reporting.id,
          code: "editor",
          name: "Editor",
          external_ref: '{"object":"/editor"}',
        },
        {
          system_id: sourceControl.id,
          code: "reader",
          name: "Reader",
          external_ref: '{"object":"reader"}',
        },
      ])
      .returning("id")
      .execute();
    const request = await db
      .insertInto("request")
      .values({
        kind: "access",
        author_id: String(people.user3),
        beneficiary_id: String(people.user3),
        justification: "Access across systems",
      })
      .returning("id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("request_item")
      .values(
        [...entitlements.map((entitlement) => entitlement.id), String(stdEntId)].map(
          (entitlementId) => ({ request_id: request.id, entitlement_id: entitlementId }),
        ),
      )
      .execute();
    const offboarding = await db
      .insertInto("request")
      .values({
        kind: "offboarding",
        author_id: String(people.admin),
        beneficiary_id: String(people.user3),
        justification: "Offboarding without request items",
      })
      .returning("id")
      .executeTakeFirstOrThrow();

    const response = await call("GET", "/api/requests?scope=all", "admin");
    expect(response.status).toBe(200);
    const { items } = requestsListResponseSchema.parse(response.body);
    expect(items.find((item) => item.id === Number(request.id))).toMatchObject({
      itemsCount: 4,
      systems: [
        { code: "reporting", name: "Reporting", mark: 3, iconAt: iconAt.toISOString() },
        { code: "source-control", name: "Source Control", mark: 5 },
      ],
      systemsCount: 3,
    });
    expect(items.find((item) => item.id === Number(offboarding.id))).toMatchObject({
      itemsCount: 0,
      systems: [],
      systemsCount: 0,
    });
  });
});
